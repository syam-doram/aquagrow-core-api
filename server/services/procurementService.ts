import mongoose from 'mongoose';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { Supplier } from '../models/supplier.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import { Batch, Product, Receipt } from '../db.js';
import {
  allocateProRataPaise,
  computeLinePricingPaise,
  fromPaise,
  toPaise,
  toPaiseOptional,
} from '../utils/money.js';
import { normaliseQuantity } from '../utils/unitConversion.js';
import { withTransaction } from '../utils/transaction.js';
import { logAudit } from '../utils/auditLog.js';
import { receiveStockIntoBatch } from './inventoryService.js';
import { nextSequenceNumber } from './sequenceService.js';
import { ErpError } from './erpErrors.js';

export async function createPurchaseOrder(params: {
  tenantId?: string;
  supplierId: string;
  items: Array<{
    productId: string;
    productName?: string;
    brandName?: string;
    unit?: string;
    orderedQty: number;
    rate?: number;
    ratePaise?: number;
    discountPercent?: number;
    gstPercent?: number;
    batchNumber?: string;
    expiryDate?: string | Date;
  }>;
  expectedDeliveryDate?: string | Date;
  notes?: string;
  idempotencyKey?: string;
  createdBy: string;
}) {
  const { tenantId = 'shop', supplierId, items, expectedDeliveryDate, notes, idempotencyKey, createdBy } = params;
  if (!supplierId) throw new ErpError(400, 'SUPPLIER_ID_REQUIRED', 'supplierId is required');
  if (!Array.isArray(items) || items.length === 0) {
    throw new ErpError(400, 'ITEMS_REQUIRED', 'items array is required');
  }

  const cleanKey = idempotencyKey ? String(idempotencyKey).trim() : undefined;

  return withTransaction(async (session) => {
    if (cleanKey) {
      const existing: any = await PurchaseOrder.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existing) return { purchaseOrder: existing, _idempotent: true };
    }

    const supplier: any = await Supplier.findById(supplierId).session(session);
    if (!supplier || supplier.isActive === false) {
      throw new ErpError(404, 'SUPPLIER_NOT_FOUND', 'Supplier not found or inactive');
    }

    const poNumber = await nextSequenceNumber('PO', { tenantId, dateScope: 'day', session });
    const enrichedItems: any[] = [];
    let totalExpectedAmountPaise = 0;

    for (const item of items) {
      const orderedQty = Number(item.orderedQty);
      if (!item.productId || !Number.isFinite(orderedQty) || orderedQty <= 0) {
        throw new ErpError(400, 'INVALID_PO_ITEM', 'Each PO item requires a productId and positive orderedQty');
      }

      const product: any = await Product.findById(item.productId)
        .select('name company baseStockUnit gstRate gstInclusive')
        .session(session);
      if (!product) {
        throw new ErpError(404, 'PRODUCT_NOT_FOUND', `Product not found: ${item.productId}`);
      }

      const ratePaise =
        item.ratePaise != null ? Math.round(Number(item.ratePaise)) : toPaiseOptional(item.rate) ?? 0;
      const pricing = computeLinePricingPaise({
        ratePaise,
        quantity: orderedQty,
        discountPercent: Number(item.discountPercent) || 0,
        gstPercent: Number(item.gstPercent ?? product.gstRate ?? 0),
        gstInclusive: false,
      });

      totalExpectedAmountPaise += pricing.totalPaise;
      enrichedItems.push({
        productId: product._id,
        productName: product.name || item.productName || '',
        brandName: product.company || item.brandName || '',
        unit: item.unit || product.baseStockUnit,
        orderedQty,
        rate: fromPaise(ratePaise),
        ratePaise,
        discountPercent: Number(item.discountPercent) || 0,
        discountAmountPaise: pricing.discountPaise,
        taxableAmountPaise: pricing.taxablePaise,
        gstPercent: Number(item.gstPercent ?? product.gstRate ?? 0),
        gstAmountPaise: pricing.gstPaise,
        totalAmount: fromPaise(pricing.totalPaise),
        totalAmountPaise: pricing.totalPaise,
        batchNumber: item.batchNumber,
        expiryDate: item.expiryDate ? new Date(item.expiryDate) : undefined,
      });
    }

    const [po] = await PurchaseOrder.create(
      [
        {
          tenantId,
          poNumber,
          supplierId: supplier._id,
          supplierName: supplier.name,
          items: enrichedItems,
          totalExpectedAmount: fromPaise(totalExpectedAmountPaise),
          totalExpectedAmountPaise,
          balancePaise: totalExpectedAmountPaise,
          expectedDeliveryDate: expectedDeliveryDate ? new Date(expectedDeliveryDate) : undefined,
          notes,
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
          createdBy,
        },
      ],
      { session }
    );

    await logAudit({
      tenantId,
      action: 'PO_CREATE',
      userId: createdBy,
      collection: 'purchaseorders',
      documentId: po._id,
      before: null,
      after: po.toObject(),
      session,
    });

    return { purchaseOrder: po, _idempotent: false };
  });
}

export async function receivePurchaseOrderGoods(params: {
  tenantId?: string;
  purchaseOrderId: string;
  items: Array<{
    purchaseItemIndex?: number;
    productId?: string;
    acceptedQty: number;
    damagedQty?: number;
    missingQty?: number;
    unit?: string;
    batchNumber?: string;
    expiryDate?: string | Date;
  }>;
  supplierInvoiceNumber?: string;
  notes?: string;
  idempotencyKey?: string;
  receivedBy: string;
}) {
  const {
    tenantId = 'shop',
    purchaseOrderId,
    items,
    supplierInvoiceNumber,
    notes,
    idempotencyKey,
    receivedBy,
  } = params;

  if (!Array.isArray(items) || items.length === 0) {
    throw new ErpError(400, 'ITEMS_REQUIRED', 'items array is required');
  }

  const cleanKey = idempotencyKey ? String(idempotencyKey).trim() : undefined;

  return withTransaction(async (session) => {
    if (cleanKey) {
      const existingGr: any = await GoodsReceipt.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existingGr) {
        const po = await PurchaseOrder.findById(existingGr.purchaseOrderId)
          .populate('supplierId', 'name phoneNumber')
          .session(session);
        return { goodsReceipt: existingGr, updatedPO: po, _idempotent: true };
      }
    }

    const po: any = await PurchaseOrder.findById(purchaseOrderId).session(session);
    if (!po) throw new ErpError(404, 'PO_NOT_FOUND', 'Purchase order not found');
    if (po.status === 'cancelled') {
      throw new ErpError(400, 'PO_CANCELLED', 'Cannot receive goods for a cancelled PO');
    }
    if (po.status === 'received') {
      throw new ErpError(400, 'PO_ALREADY_RECEIVED', 'PO is already fully received');
    }

    const grId = new mongoose.Types.ObjectId();
    const receiptNumber = await nextSequenceNumber('GR', { tenantId, dateScope: 'day', session });
    const grItems: any[] = [];
    let totalAcceptedQty = 0;
    let grCostPaise = 0;

    for (const incoming of items) {
      let poItem: any = null;
      if (incoming.purchaseItemIndex !== undefined) {
        poItem = po.items[incoming.purchaseItemIndex];
      } else if (incoming.productId) {
        poItem = po.items.find((it: any) => String(it.productId) === String(incoming.productId));
      }

      if (!poItem) {
        throw new ErpError(400, 'PO_ITEM_NOT_FOUND', `PO item not found for product ${incoming.productId}`);
      }

      const acceptedQty = Number(incoming.acceptedQty) || 0;
      const damagedQty = Number(incoming.damagedQty) || 0;
      const missingQty = Number(incoming.missingQty) || 0;
      if (acceptedQty < 0 || damagedQty < 0 || missingQty < 0) {
        throw new ErpError(400, 'INVALID_RECEIPT_QTY', 'Quantities cannot be negative.');
      }

      const product: any = await Product.findById(poItem.productId).session(session);
      if (!product) {
        throw new ErpError(404, 'PRODUCT_NOT_FOUND', `Product not found: ${poItem.productId}`);
      }

      const unitToUse = incoming.unit || poItem.unit || product.baseStockUnit;
      const acceptedBaseQty =
        acceptedQty > 0
          ? normaliseQuantity(acceptedQty, unitToUse, product.packSize ?? undefined, product.baseStockUnit)
          : 0;
      const damagedBaseQty =
        damagedQty > 0
          ? normaliseQuantity(damagedQty, unitToUse, product.packSize ?? undefined, product.baseStockUnit)
          : 0;

      const batchNum =
        String(incoming.batchNumber || poItem.batchNumber || `${receiptNumber}-${product.code}`).trim();
      const expiryDate = incoming.expiryDate || poItem.expiryDate;
      const ratePaise = poItem.ratePaise ?? toPaiseOptional(poItem.rate) ?? 0;

      let createdBatchId: mongoose.Types.ObjectId | undefined;
      if (acceptedBaseQty > 0) {
        const received = await receiveStockIntoBatch({
          tenantId,
          productId: product._id,
          supplierId: po.supplierId,
          batchNumber: batchNum,
          expiryDate,
          purchaseDate: po.orderDate || new Date(),
          acceptedQtyBase: acceptedBaseQty,
          damagedQtyBase: damagedBaseQty,
          purchaseRatePaise: ratePaise,
          gstPaise: poItem.gstAmountPaise,
          landedCostPaise: ratePaise,
          goodsReceiptId: grId,
          referenceType: 'GoodsReceipt',
          referenceId: grId,
          reason: 'goods_receipt',
          createdBy: receivedBy,
          notes: `PO ${po.poNumber} / GR ${receiptNumber}`,
          session,
        });
        createdBatchId = received.batch._id;
      }

      const itemLinePricing = computeLinePricingPaise({
        ratePaise,
        quantity: acceptedQty,
        discountPercent: poItem.discountPercent || 0,
        gstPercent: poItem.gstPercent || 0,
        gstInclusive: false,
      });

      totalAcceptedQty += acceptedQty;
      grCostPaise += itemLinePricing.totalPaise;

      poItem.receivedQty = (poItem.receivedQty || 0) + acceptedQty;
      if (damagedQty) poItem.damagedQty = (poItem.damagedQty || 0) + damagedQty;
      if (missingQty) poItem.missingQty = (poItem.missingQty || 0) + missingQty;

      grItems.push({
        purchaseItemId: poItem._id,
        productId: product._id,
        productName: product.name || poItem.productName || '',
        batchId: createdBatchId,
        acceptedQty,
        acceptedBaseQty,
        damagedQty,
        missingQty,
        pendingQty: Math.max(0, (poItem.orderedQty || 0) - poItem.receivedQty),
        unit: product.baseStockUnit,
        batchNumber: batchNum,
        expiryDate: expiryDate ? new Date(expiryDate) : undefined,
        purchaseRatePaise: ratePaise,
        unitCostPaise: ratePaise,
        landedCostPaise: ratePaise,
      });
    }

    if (grItems.length === 0) {
      throw new ErpError(400, 'NO_ITEMS_PROCESSED', 'At least one item must be provided.');
    }

    const [goodsReceipt] = await GoodsReceipt.create(
      [
        {
          _id: grId,
          tenantId,
          purchaseOrderId: po._id,
          supplierId: po.supplierId,
          supplierInvoiceNumber: supplierInvoiceNumber || po.supplierInvoiceNumber,
          receiptNumber,
          receivedBy,
          items: grItems,
          totalAcceptedQty,
          totalExpectedCostPaise: grCostPaise,
          notes,
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
        },
      ],
      { session }
    );

    const allReceived = po.items.every((it: any) => (it.receivedQty || 0) >= (it.orderedQty || 0));
    po.status = allReceived ? 'received' : 'partially_received';
    po.receivedDate = new Date();
    const prevRecPaise = po.totalReceivedAmountPaise ?? toPaise(po.totalReceivedAmount || 0);
    const nextRecPaise = prevRecPaise + grCostPaise;
    po.totalReceivedAmountPaise = nextRecPaise;
    po.totalReceivedAmount = fromPaise(nextRecPaise);
    if (supplierInvoiceNumber) po.supplierInvoiceNumber = supplierInvoiceNumber;
    await po.save({ session });

    if (grCostPaise > 0) {
      await Supplier.findByIdAndUpdate(
        po.supplierId,
        { $inc: { outstandingPayablePaise: grCostPaise } },
        { session }
      );
    }

    await logAudit({
      tenantId,
      action: 'GOODS_RECEIPT_CREATE',
      userId: receivedBy,
      collection: 'goodsreceipts',
      documentId: goodsReceipt._id,
      before: null,
      after: goodsReceipt.toObject(),
      session,
    });

    const updatedPO = await PurchaseOrder.findById(po._id)
      .populate('supplierId', 'name phoneNumber')
      .session(session);

    return { goodsReceipt, updatedPO, _idempotent: false };
  });
}

export async function createDirectReceipt(params: {
  tenantId?: string;
  supplier: string;
  supplierId?: string;
  invoiceNumber: string;
  receiptDate?: string | Date;
  items: Array<{
    productId: string;
    batchId?: string;
    batchNumber?: string;
    expiryDate?: string | Date;
    quantity: number;
    packSize?: number;
    unit?: string;
  }>;
  idempotencyKey?: string;
  createdBy: string;
}) {
  const { tenantId = 'shop', supplier, supplierId, invoiceNumber, receiptDate, items, idempotencyKey, createdBy } = params;
  if (!supplier || !invoiceNumber || !Array.isArray(items) || items.length === 0) {
    throw new ErpError(400, 'INVALID_RECEIPT', 'supplier, invoiceNumber, and items are required');
  }

  const cleanKey = idempotencyKey ? String(idempotencyKey).trim() : undefined;

  return withTransaction(async (session) => {
    const existingByInv: any = await Receipt.findOne({ invoiceNumber }).session(session);
    if (existingByInv) return { receipt: existingByInv, _idempotent: true };
    if (cleanKey) {
      const existingByKey: any = await Receipt.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existingByKey) return { receipt: existingByKey, _idempotent: true };
    }

    const receiptId = new mongoose.Types.ObjectId();
    const receiptItems: any[] = [];

    for (const it of items) {
      if (!it.productId || !it.quantity || Number(it.quantity) <= 0) {
        throw new ErpError(400, 'INVALID_RECEIPT_ITEM', 'Each item requires productId and positive quantity');
      }
      const prod: any = await Product.findById(it.productId).session(session);
      if (!prod) throw new ErpError(404, 'PRODUCT_NOT_FOUND', `Product not found: ${it.productId}`);

      const qtyBase = normaliseQuantity(
        Number(it.quantity),
        it.unit || prod.baseStockUnit,
        it.packSize ?? prod.packSize ?? undefined,
        prod.baseStockUnit
      );

      const batchNumber = String(it.batchNumber || `REC-${invoiceNumber}-${prod.code}`).trim();
      const { batch } = await receiveStockIntoBatch({
        tenantId,
        productId: prod._id,
        supplierId,
        batchNumber,
        expiryDate: it.expiryDate,
        purchaseDate: receiptDate || new Date(),
        acceptedQtyBase: qtyBase,
        receiptId,
        referenceType: 'Receipt',
        referenceId: receiptId,
        reason: 'purchase_receipt',
        createdBy,
        notes: `Direct Receipt ${invoiceNumber}`,
        session,
      });

      receiptItems.push({
        productId: prod._id,
        batchId: batch._id,
        batchNumber: batch.batchNumber,
        expiryDate: batch.expiryDate,
        quantity: qtyBase,
        packSize: it.packSize ?? prod.packSize,
        unit: prod.baseStockUnit,
      });
    }

    const [receipt] = await Receipt.create(
      [
        {
          _id: receiptId,
          tenantId,
          supplierId: supplierId && mongoose.Types.ObjectId.isValid(supplierId) ? supplierId : undefined,
          supplier,
          invoiceNumber,
          receiptDate: receiptDate ? new Date(receiptDate) : new Date(),
          items: receiptItems,
          purchaseCostPending: true,
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
          createdBy,
        },
      ],
      { session }
    );

    await logAudit({
      tenantId,
      action: 'RECEIPT_CREATE',
      userId: createdBy,
      collection: 'receipts',
      documentId: receipt._id,
      before: null,
      after: receipt.toObject(),
      session,
    });

    return { receipt, _idempotent: false };
  });
}

export async function completeReceiptCosting(params: {
  tenantId?: string;
  receiptId: string;
  purchaseDiscountPercent?: number;
  purchaseCost?: number;
  taxAmount?: number;
  transportCharges?: number;
  totalEffectiveCost: number;
  productId?: string;
  approvedSellingRate?: number;
  maxDiscountPercent?: number;
  updatedBy: string;
}) {
  return withTransaction(async (session) => {
    const receipt: any = await Receipt.findById(params.receiptId).session(session);
    if (!receipt) throw new ErpError(404, 'RECEIPT_NOT_FOUND', 'Receipt not found');
    if (!receipt.purchaseCostPending) {
      throw new ErpError(400, 'COSTING_ALREADY_COMPLETED', 'Costing already completed for this receipt');
    }

    const before = receipt.toObject();
    const purchaseCostPaise = toPaise(params.purchaseCost ?? 0);
    const taxAmountPaise = toPaise(params.taxAmount ?? 0);
    const transportChargesPaise = toPaise(params.transportCharges ?? 0);
    const totalEffectiveCostPaise = toPaise(params.totalEffectiveCost);

    receipt.purchaseCostPending = false;
    receipt.purchaseCostDetails = {
      purchaseDiscountPercent: params.purchaseDiscountPercent ?? 0,
      purchaseCost: fromPaise(purchaseCostPaise),
      purchaseCostPaise,
      taxAmount: fromPaise(taxAmountPaise),
      taxAmountPaise,
      transportCharges: fromPaise(transportChargesPaise),
      transportChargesPaise,
      totalEffectiveCost: fromPaise(totalEffectiveCostPaise),
      totalEffectiveCostPaise,
    };
    await receipt.save({ session });

    // Allocate effective cost across receipt batches proportionally by base quantity
    const weights = (receipt.items || []).map((it: any) => Number(it.quantity || 0));
    const allocatedCosts = allocateProRataPaise(totalEffectiveCostPaise, weights);

    for (let i = 0; i < (receipt.items || []).length; i++) {
      const it = receipt.items[i];
      const qtyBase = Number(it.quantity || 0);
      if (qtyBase <= 0 || !it.batchId) continue;
      const batchTotalPaise = allocatedCosts[i] || 0;
      const unitLandedPaise = Math.round(batchTotalPaise / qtyBase);

      await Batch.findByIdAndUpdate(
        it.batchId,
        {
          $set: {
            landedCostPaise: unitLandedPaise,
            landedCost: fromPaise(unitLandedPaise),
            unitCostPaise: unitLandedPaise,
            unitCost: fromPaise(unitLandedPaise),
          },
        },
        { session }
      );
    }

    if (params.productId && params.approvedSellingRate != null) {
      const sellingPaise = toPaise(params.approvedSellingRate);
      if (sellingPaise <= 0) {
        throw new ErpError(400, 'INVALID_SELLING_RATE', 'approvedSellingRate must be positive');
      }
      await Product.findByIdAndUpdate(
        params.productId,
        {
          $set: {
            approvedSellingRate: fromPaise(sellingPaise),
            approvedSellingRatePaise: sellingPaise,
            ...(params.maxDiscountPercent != null
              ? { sellingDiscountPercent: Number(params.maxDiscountPercent) }
              : {}),
          },
        },
        { session }
      );
    }

    await logAudit({
      tenantId: params.tenantId || 'shop',
      action: 'RECEIPT_COSTING_UPDATE',
      userId: params.updatedBy,
      collection: 'receipts',
      documentId: receipt._id,
      before,
      after: receipt.toObject(),
      session,
    });

    const populated = await Receipt.findById(receipt._id)
      .populate('items.productId', 'name code unit baseStockUnit')
      .session(session);
    return populated || receipt;
  });
}

export async function addPurchaseOrderExpense(params: {
  tenantId?: string;
  purchaseOrderId: string;
  category: 'transport' | 'own_vehicle_fuel' | 'vehicle_rental' | 'loading' | 'unloading' | 'other';
  amount: number;
  expenseDate?: string | Date;
  notes?: string;
  vehicleDetails?: any;
  attachmentUrl?: string;
  idempotencyKey?: string;
  createdBy: string;
}) {
  const cleanKey = params.idempotencyKey ? String(params.idempotencyKey).trim() : undefined;

  return withTransaction(async (session) => {
    if (cleanKey) {
      const existing: any = await PurchaseExpense.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existing) return { expense: existing, _idempotent: true };
    }

    const po = await PurchaseOrder.findById(params.purchaseOrderId).session(session);
    if (!po) throw new ErpError(404, 'PO_NOT_FOUND', 'Purchase order not found');

    const amountPaise = toPaise(params.amount);
    if (amountPaise < 0) throw new ErpError(400, 'INVALID_EXPENSE_AMOUNT', 'Expense amount must be >= 0');

    const [expense] = await PurchaseExpense.create(
      [
        {
          tenantId: params.tenantId || 'shop',
          purchaseOrderId: po._id,
          category: params.category,
          amountPaise,
          amount: fromPaise(amountPaise),
          expenseDate: params.expenseDate ? new Date(params.expenseDate) : new Date(),
          notes: params.notes,
          vehicleDetails: params.vehicleDetails,
          attachmentUrl: params.attachmentUrl,
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
          createdBy: params.createdBy,
        },
      ],
      { session }
    );

    await logAudit({
      tenantId: params.tenantId || 'shop',
      action: 'PO_EXPENSE_ADD',
      userId: params.createdBy,
      collection: 'purchaseexpenses',
      documentId: expense._id,
      before: null,
      after: expense.toObject(),
      session,
    });

    return { expense, _idempotent: false };
  });
}

export async function recordSupplierPayment(params: {
  tenantId?: string;
  supplierId: string;
  purchaseOrderId?: string;
  amount: number | string;
  method: 'Cash' | 'UPI' | 'Bank' | 'Cheque' | 'Credit Adjustment';
  referenceNumber?: string;
  paidAt?: string | Date;
  notes?: string;
  idempotencyKey?: string;
  createdBy: string;
}) {
  const tenantId = params.tenantId || 'shop';
  const cleanKey = params.idempotencyKey ? String(params.idempotencyKey).trim() : undefined;

  return withTransaction(async (session) => {
    if (cleanKey) {
      const existing: any = await SupplierPayment.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existing) return { supplierPayment: existing, _idempotent: true };
    }

    const supplier: any = await Supplier.findById(params.supplierId).session(session);
    if (!supplier) throw new ErpError(404, 'SUPPLIER_NOT_FOUND', 'Supplier not found');

    const amountPaise = toPaise(params.amount);
    if (amountPaise <= 0) throw new ErpError(400, 'INVALID_PAYMENT_AMOUNT', 'Positive payment amount is required');

    let po: any = null;
    if (params.purchaseOrderId) {
      po = await PurchaseOrder.findById(params.purchaseOrderId).session(session);
      if (!po) throw new ErpError(404, 'PO_NOT_FOUND', 'Purchase order not found');
      if (String(po.supplierId) !== String(supplier._id)) {
        throw new ErpError(400, 'SUPPLIER_PO_MISMATCH', 'Purchase order belongs to a different supplier');
      }

      const expectedPaise = po.totalExpectedAmountPaise ?? toPaise(po.totalExpectedAmount || 0);
      const prevPaidPaise = po.paidAmountPaise ?? toPaise(po.paidAmount || 0);
      const nextPaidPaise = prevPaidPaise + amountPaise;
      po.paidAmountPaise = nextPaidPaise;
      po.paidAmount = fromPaise(nextPaidPaise);
      po.balancePaise = Math.max(0, expectedPaise - nextPaidPaise);
      po.paymentStatus = nextPaidPaise >= expectedPaise && expectedPaise > 0 ? 'paid' : 'partial';
      await po.save({ session });
    }

    const paymentNumber = await nextSequenceNumber('SPAY', { tenantId, dateScope: 'day', session });
    const [supplierPayment] = await SupplierPayment.create(
      [
        {
          tenantId,
          paymentNumber,
          supplierId: supplier._id,
          purchaseOrderId: po?._id,
          amountPaise,
          amount: fromPaise(amountPaise),
          method: params.method,
          referenceNumber: params.referenceNumber,
          paidAt: params.paidAt ? new Date(params.paidAt) : new Date(),
          notes: params.notes,
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
          createdBy: params.createdBy,
        },
      ],
      { session }
    );

    supplier.outstandingPayablePaise = Math.max(0, (supplier.outstandingPayablePaise || 0) - amountPaise);
    await supplier.save({ session });

    await logAudit({
      tenantId,
      action: 'SUPPLIER_PAYMENT',
      userId: params.createdBy,
      collection: 'supplierpayments',
      documentId: supplierPayment._id,
      before: null,
      after: supplierPayment.toObject(),
      session,
    });

    return { supplierPayment, updatedSupplierPayablePaise: supplier.outstandingPayablePaise, _idempotent: false };
  });
}
