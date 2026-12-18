import mongoose from 'mongoose';
import { Supplier } from '../models/supplier.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import { SupplierReturn } from '../models/supplierReturn.js';
import { ConsignmentSettlement } from '../models/consignmentSettlement.js';
import { StockMovement } from '../models/stockMovement.js';
import { Batch, Product } from '../db.js';
import { fromPaise, multiplyRatePaiseByQty, toPaiseOptional } from '../utils/money.js';
import { normaliseQuantity } from '../utils/unitConversion.js';
import { withTransaction } from '../utils/transaction.js';
import { logAudit } from '../utils/auditLog.js';
import { nextSequenceNumber } from './sequenceService.js';
import { ErpError } from './erpErrors.js';
import {
  recalculatePurchaseOrderPayableState,
  recalculateSupplierPayableState,
} from './supplierPayableService.js';
import { postFinancialTransaction } from './cashBankService.js';

/**
 * Creates a draft Supplier Return after validating supplier, batches, returnability, and available quantities.
 */
export async function createSupplierReturn(params: {
  tenantId?: string;
  supplierId: string;
  companyId?: string;
  purchaseOrderId?: string;
  goodsReceiptId?: string;
  reasonCategory: 'expired' | 'damaged' | 'unsold_returnable' | 'unsold_consignment' | 'defective' | 'other';
  settlementMode?: 'payable_adjustment' | 'cash_refund' | 'replacement' | 'consignment_closure';
  creditNoteNumber?: string;
  creditNoteDate?: string | Date;
  reason?: string;
  notes?: string;
  items: Array<{
    productId: string;
    batchId: string;
    quantity: number;
    unit?: string;
    condition: 'expired' | 'damaged' | 'unsold_good' | 'consignment_unsold';
    stockPool?: 'sellable' | 'damaged';
    unitCostPaise?: number;
    unitCost?: number;
  }>;
  idempotencyKey?: string;
  createdBy: string;
}) {
  const {
    tenantId = 'shop',
    supplierId,
    companyId,
    purchaseOrderId,
    goodsReceiptId,
    reasonCategory,
    settlementMode = 'payable_adjustment',
    creditNoteNumber,
    creditNoteDate,
    reason,
    notes,
    items,
    idempotencyKey,
    createdBy,
  } = params;

  if (!supplierId || !Array.isArray(items) || items.length === 0) {
    throw new ErpError(400, 'INVALID_SUPPLIER_RETURN', 'supplierId and non-empty items array are required.');
  }

  const cleanKey = idempotencyKey ? String(idempotencyKey).trim() : undefined;

  return withTransaction(async (session) => {
    if (cleanKey) {
      const existing: any = await SupplierReturn.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existing) return { supplierReturn: existing, _idempotent: true };
    }

    const supplier: any = await Supplier.findById(supplierId).session(session);
    if (!supplier) throw new ErpError(404, 'SUPPLIER_NOT_FOUND', 'Supplier not found.');

    const returnNumber = await nextSequenceNumber('SRET', { tenantId, dateScope: 'day', session });
    const resolvedItems: any[] = [];
    let totalCreditAmountPaise = 0;

    for (const item of items) {
      const qty = Number(item.quantity);
      if (!item.productId || !item.batchId || !Number.isFinite(qty) || qty <= 0) {
        throw new ErpError(400, 'INVALID_RETURN_ITEM', 'Each return line requires productId, batchId, and positive quantity.');
      }

      const [product, batch] = await Promise.all([
        Product.findById(item.productId).session(session) as Promise<any>,
        Batch.findById(item.batchId).session(session) as Promise<any>,
      ]);
      if (!product) throw new ErpError(404, 'PRODUCT_NOT_FOUND', `Product not found: ${item.productId}`);
      if (!batch || String(batch.productId) !== String(product._id)) {
        throw new ErpError(404, 'BATCH_NOT_FOUND', `Batch not found for product ${product.name}`);
      }

      if (reasonCategory === 'unsold_returnable' && product.isReturnable === false) {
        throw new ErpError(
          422,
          'PRODUCT_NOT_RETURNABLE',
          `Product "${product.name}" is configured as non-returnable for unsold stock returns.`
        );
      }
      if (reasonCategory === 'unsold_consignment' && batch.ownershipType !== 'consignment') {
        throw new ErpError(
          400,
          'NOT_CONSIGNMENT_BATCH',
          `Batch ${batch.batchNumber} is owned stock, not consignment stock.`
        );
      }

      const baseQuantity = normaliseQuantity(
        qty,
        item.unit || product.baseStockUnit,
        product.packSize ?? undefined,
        product.baseStockUnit,
        product.unitConversions
      );

      const stockPool = item.stockPool === 'damaged' ? 'damaged' : 'sellable';
      const eligibleQty =
        stockPool === 'damaged'
          ? Number(batch.damagedQuantity || 0)
          : Number(batch.availableQuantity ?? batch.quantity ?? 0);
      if (baseQuantity > eligibleQty + 0.0001) {
        throw new ErpError(
          409,
          'RETURN_EXCEEDS_ELIGIBLE_STOCK',
          `Return qty (${baseQuantity}) exceeds eligible ${stockPool} batch stock (${eligibleQty}) on batch ${batch.batchNumber}.`
        );
      }

      const unitCostPaise =
        item.unitCostPaise != null
          ? Math.round(Number(item.unitCostPaise))
          : toPaiseOptional(item.unitCost) ?? batch.landedCostPaise ?? batch.unitCostPaise ?? batch.purchaseRatePaise ?? 0;
      const lineCreditPaise =
        batch.ownershipType === 'consignment'
          ? 0
          : multiplyRatePaiseByQty(unitCostPaise, baseQuantity);

      totalCreditAmountPaise += lineCreditPaise;

      resolvedItems.push({
        productId: product._id,
        productName: product.name,
        batchId: batch._id,
        batchNumber: batch.batchNumber,
        quantity: qty,
        unit: item.unit || product.baseStockUnit,
        baseQuantity,
        condition: item.condition,
        stockPool,
        ownershipType: batch.ownershipType || 'owned',
        unitCostPaise,
        lineCreditPaise,
      });
    }

    const effectiveSettlement =
      resolvedItems.every((i) => i.ownershipType === 'consignment') ? 'consignment_closure' : settlementMode;

    const [supplierReturn] = await SupplierReturn.create(
      [
        {
          tenantId,
          returnNumber,
          supplierId: supplier._id,
          companyId: companyId && mongoose.Types.ObjectId.isValid(companyId) ? companyId : undefined,
          purchaseOrderId: purchaseOrderId && mongoose.Types.ObjectId.isValid(purchaseOrderId) ? purchaseOrderId : undefined,
          goodsReceiptId: goodsReceiptId && mongoose.Types.ObjectId.isValid(goodsReceiptId) ? goodsReceiptId : undefined,
          status: 'DRAFT',
          reasonCategory,
          items: resolvedItems,
          creditNoteNumber: creditNoteNumber?.trim(),
          creditNoteDate: creditNoteDate ? new Date(creditNoteDate) : undefined,
          totalCreditAmountPaise,
          totalCreditAmount: fromPaise(totalCreditAmountPaise),
          settlementMode: effectiveSettlement,
          reason,
          notes,
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
          createdBy,
        },
      ],
      { session }
    );

    await logAudit({
      tenantId,
      action: 'SUPPLIER_RETURN_CREATE',
      userId: createdBy,
      collection: 'supplierreturns',
      documentId: supplierReturn._id,
      before: null,
      after: supplierReturn.toObject(),
      session,
    });

    return { supplierReturn, _idempotent: false };
  });
}

/**
 * Approves and atomically executes a Supplier Return: deducts batch & product stock,
 * creates StockMovement OUT, applies credit note to supplier/PO payable balance, and logs audit.
 */
export async function approveAndExecuteSupplierReturn(params: {
  tenantId?: string;
  returnId: string;
  creditNoteNumber?: string;
  creditNoteDate?: string | Date;
  refundAmount?: number;
  refundMethod?: 'Cash' | 'UPI' | 'Bank' | 'Cheque' | 'Credit Adjustment';
  financialAccountId?: string;
  approvedBy: string;
}) {
  const tenantId = params.tenantId || 'shop';

  return withTransaction(async (session) => {
    const ret: any = await SupplierReturn.findById(params.returnId).session(session);
    if (!ret) throw new ErpError(404, 'SUPPLIER_RETURN_NOT_FOUND', 'Supplier return not found.');
    if (ret.status === 'APPROVED' || ret.status === 'SETTLED') {
      return { supplierReturn: ret, _idempotent: true };
    }
    if (ret.status !== 'DRAFT') {
      throw new ErpError(409, 'INVALID_RETURN_STATUS', `Cannot approve return in status ${ret.status}`);
    }

    const before = ret.toObject();

    for (const item of ret.items || []) {
      const pool = item.stockPool === 'damaged' ? 'damaged' : 'sellable';
      if (pool === 'damaged') {
        const batch: any = await Batch.findOneAndUpdate(
          {
            _id: item.batchId,
            damagedQuantity: { $gte: item.baseQuantity },
          },
          {
            $inc: {
              damagedQuantity: -item.baseQuantity,
              returnedQuantity: item.baseQuantity,
            },
          },
          { session, new: true }
        );
        if (!batch) {
          throw new ErpError(
            409,
            'INSUFFICIENT_BATCH_STOCK',
            `Insufficient damaged stock pool on batch ${item.batchNumber} to execute supplier return.`
          );
        }
        continue;
      }

      const batch: any = await Batch.findOneAndUpdate(
        {
          _id: item.batchId,
          availableQuantity: { $gte: item.baseQuantity },
        },
        {
          $inc: {
            availableQuantity: -item.baseQuantity,
            quantity: -item.baseQuantity,
            returnedQuantity: item.baseQuantity,
          },
        },
        { session, new: true }
      );
      if (!batch) {
        throw new ErpError(
          409,
          'INSUFFICIENT_BATCH_STOCK',
          `Insufficient stock on batch ${item.batchNumber} to execute supplier return.`
        );
      }
      if ((batch.availableQuantity ?? 0) <= 0) {
        batch.availableQuantity = 0;
        batch.quantity = 0;
        batch.status = batch.expiryDate && new Date(batch.expiryDate).getTime() <= Date.now() ? 'expired' : 'depleted';
        await batch.save({ session });
      }

      const prevProd: any = await Product.findById(item.productId).session(session);
      const prevBal = Number(prevProd?.stockQuantity || 0);
      const updatedProd: any = await Product.findOneAndUpdate(
        { _id: item.productId, stockQuantity: { $gte: item.baseQuantity } },
        { $inc: { stockQuantity: -item.baseQuantity } },
        { session, new: true }
      );
      if (!updatedProd) {
        throw new ErpError(409, 'CONCURRENT_STOCK_CONFLICT', 'Product stock changed concurrently during supplier return.');
      }

      await StockMovement.create(
        [
          {
            tenantId,
            productId: item.productId,
            batchId: batch._id,
            quantity: -item.baseQuantity,
            type: 'OUT',
            reason: 'supplier_return',
            referenceType: 'SupplierReturn',
            referenceId: ret._id,
            unit: prevProd?.baseStockUnit || item.unit,
            balanceBefore: prevBal,
            balanceAfter: updatedProd.stockQuantity,
            batchBalanceAfter: batch.availableQuantity,
            unitCostPaise: item.unitCostPaise || 0,
            notes: `Supplier Return ${ret.returnNumber} (${ret.reasonCategory})`,
            createdBy: params.approvedBy,
          },
        ],
        { session }
      );
    }

    const totalCreditPaise = ret.totalCreditAmountPaise || 0;
    let adjustedPayablePaise = 0;
    let refundPaise = toPaiseOptional(params.refundAmount) ?? 0;

    if (totalCreditPaise > 0) {
      if (ret.settlementMode === 'payable_adjustment') {
        adjustedPayablePaise = totalCreditPaise;
        const sup: any = await Supplier.findById(ret.supplierId).session(session);
        if (sup) {
          sup.outstandingPayablePaise = Math.max(0, (sup.outstandingPayablePaise || 0) - adjustedPayablePaise);
          await sup.save({ session });
        }
        if (ret.purchaseOrderId) {
          const po: any = await PurchaseOrder.findById(ret.purchaseOrderId).session(session);
          if (po) {
            po.creditNoteAdjustedPaise = (po.creditNoteAdjustedPaise || 0) + adjustedPayablePaise;
            const payableBase = po.confirmedPayablePaise ?? po.totalReceivedAmountPaise ?? po.totalExpectedAmountPaise ?? 0;
            const netDue = Math.max(0, payableBase - po.creditNoteAdjustedPaise - (po.paidAmountPaise || 0));
            po.balancePaise = netDue;
            if (netDue === 0 && payableBase > 0) po.paymentStatus = 'paid';
            await po.save({ session });
            await recalculatePurchaseOrderPayableState(po, session);
            if (mongoose.connection.readyState === 1) {
              await recalculateSupplierPayableState(po.supplierId, session);
            }
          }
        }
      } else if (ret.settlementMode === 'cash_refund') {
        refundPaise = refundPaise > 0 ? refundPaise : totalCreditPaise;
      }
    }

    ret.status = adjustedPayablePaise > 0 || refundPaise > 0 || ret.settlementMode === 'consignment_closure'
      ? 'SETTLED'
      : 'APPROVED';
    ret.creditNoteNumber = params.creditNoteNumber?.trim() || ret.creditNoteNumber || `CN-${ret.returnNumber}`;
    ret.creditNoteDate = params.creditNoteDate ? new Date(params.creditNoteDate) : new Date();
    ret.adjustedPayablePaise = adjustedPayablePaise;
    ret.refundAmountPaise = refundPaise;
    ret.approvedBy = params.approvedBy;
    ret.approvedAt = new Date();
    if (ret.status === 'SETTLED') ret.settledAt = new Date();
    await ret.save({ session });

    if (
      ret.settlementMode === 'cash_refund' &&
      refundPaise > 0 &&
      ['Cash', 'UPI', 'Bank'].includes(String(params.refundMethod || 'Cash'))
    ) {
      const supDoc: any = await Supplier.findById(ret.supplierId).select('name').session(session);
      await postFinancialTransaction(
        {
          tenantId,
          transactionDate: ret.creditNoteDate || new Date(),
          postingDate: new Date(),
          sourceModule: 'SUPPLIER_REFUND',
          sourceId: String(ret._id),
          sourceNumber: ret.returnNumber,
          sourceEventKey: 'supplier_return:cash_refund',
          financialAccountId: params.financialAccountId,
          direction: 'MONEY_IN',
          amountPaise: refundPaise,
          paymentMethod: (params.refundMethod || 'Cash') as 'Cash' | 'UPI' | 'Bank',
          referenceNumber: ret.creditNoteNumber,
          counterpartyType: 'SUPPLIER',
          counterpartyId: String(ret.supplierId),
          counterpartyName: supDoc?.name || 'Supplier Refund',
          notes: `Supplier Return ${ret.returnNumber} cash/bank refund`,
          recordedBy: params.approvedBy,
          verifiedBy: params.approvedBy,
        },
        session
      );
    }

    await logAudit({
      tenantId,
      action: 'SUPPLIER_RETURN_APPROVE',
      userId: params.approvedBy,
      collection: 'supplierreturns',
      documentId: ret._id,
      before,
      after: ret.toObject(),
      session,
    });

    return { supplierReturn: ret, _idempotent: false };
  });
}

/** Settle sold quantities of consignment stock batches cleanly and record optional payout. */
export async function settleConsignmentStock(params: {
  tenantId?: string;
  supplierId: string;
  companyId?: string;
  companyDealId?: string;
  items: Array<{ batchId: string; settleQty?: number; unitPayoutPaise?: number; unitPayout?: number }>;
  recordImmediatePayment?: boolean;
  paymentMethod?: 'Cash' | 'UPI' | 'Bank' | 'Cheque';
  financialAccountId?: string;
  referenceNumber?: string;
  notes?: string;
  idempotencyKey?: string;
  createdBy: string;
}) {
  const tenantId = params.tenantId || 'shop';
  const cleanKey = params.idempotencyKey ? String(params.idempotencyKey).trim() : undefined;

  if (!params.supplierId || !Array.isArray(params.items) || params.items.length === 0) {
    throw new ErpError(400, 'INVALID_CONSIGNMENT_SETTLEMENT', 'supplierId and non-empty items array required.');
  }

  return withTransaction(async (session) => {
    if (cleanKey) {
      const existing: any = await ConsignmentSettlement.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existing) return { settlement: existing, _idempotent: true };
    }

    const supplier: any = await Supplier.findById(params.supplierId).session(session);
    if (!supplier) throw new ErpError(404, 'SUPPLIER_NOT_FOUND', 'Supplier not found.');

    const settlementNumber = await nextSequenceNumber('CSET', { tenantId, dateScope: 'day', session });
    const resolvedItems: any[] = [];
    let totalSettledQty = 0;
    let totalPayablePaise = 0;

    for (const reqItem of params.items) {
      const batch: any = await Batch.findById(reqItem.batchId).session(session);
      if (!batch) throw new ErpError(404, 'BATCH_NOT_FOUND', `Batch not found: ${reqItem.batchId}`);
      if (batch.ownershipType !== 'consignment') {
        throw new ErpError(400, 'NOT_CONSIGNMENT_BATCH', `Batch ${batch.batchNumber} is not consignment inventory.`);
      }
      if (batch.supplierId && String(batch.supplierId) !== String(supplier._id)) {
        throw new ErpError(400, 'SUPPLIER_BATCH_MISMATCH', `Batch ${batch.batchNumber} belongs to another supplier.`);
      }

      const soldQty = Number(batch.soldQuantity || 0);
      const alreadySettled = Number(batch.settledQuantity || 0);
      const unsettledSold = Math.max(0, Math.round((soldQty - alreadySettled) * 1_000_000) / 1_000_000);
      const qtyToSettle = reqItem.settleQty != null ? Number(reqItem.settleQty) : unsettledSold;

      if (!Number.isFinite(qtyToSettle) || qtyToSettle <= 0) {
        throw new ErpError(400, 'INVALID_SETTLE_QTY', `Batch ${batch.batchNumber} has no unsettled sold consignment units.`);
      }
      if (qtyToSettle > unsettledSold + 0.0001) {
        throw new ErpError(
          409,
          'EXCEEDS_SOLD_CONSIGNMENT_QTY',
          `Cannot settle ${qtyToSettle} units on batch ${batch.batchNumber}; only ${unsettledSold} sold units remain unsettled.`
        );
      }

      const unitPayoutPaise =
        reqItem.unitPayoutPaise != null
          ? Math.round(Number(reqItem.unitPayoutPaise))
          : toPaiseOptional(reqItem.unitPayout) ?? batch.purchaseRatePaise ?? batch.unitCostPaise ?? 0;
      const linePayablePaise = multiplyRatePaiseByQty(unitPayoutPaise, qtyToSettle);

      batch.settledQuantity = Math.round((alreadySettled + qtyToSettle) * 1_000_000) / 1_000_000;
      await batch.save({ session });

      totalSettledQty += qtyToSettle;
      totalPayablePaise += linePayablePaise;

      resolvedItems.push({
        productId: batch.productId,
        batchId: batch._id,
        batchNumber: batch.batchNumber,
        settledQty: qtyToSettle,
        unitPayoutPaise,
        linePayablePaise,
      });
    }

    let supplierPaymentId: mongoose.Types.ObjectId | undefined;
    if (params.recordImmediatePayment && totalPayablePaise > 0) {
      const paymentNumber = await nextSequenceNumber('SPAY', { tenantId, dateScope: 'day', session });
      const [pmt] = await SupplierPayment.create(
        [
          {
            tenantId,
            paymentNumber,
            supplierId: supplier._id,
            allocationMode: 'consignment',
            verificationStatus: 'VERIFIED',
            allocatedAmountPaise: totalPayablePaise,
            allocatedAmount: fromPaise(totalPayablePaise),
            unallocatedAmountPaise: 0,
            unallocatedAmount: 0,
            amountPaise: totalPayablePaise,
            amount: fromPaise(totalPayablePaise),
            method: params.paymentMethod || 'Bank',
            ...(params.financialAccountId ? { financialAccountId: params.financialAccountId } : {}),
            referenceNumber: params.referenceNumber,
            notes: `Consignment Settlement ${settlementNumber}`,
            createdBy: params.createdBy,
          },
        ],
        { session }
      );
      supplierPaymentId = pmt._id;

      const payMethod = params.paymentMethod || 'Bank';
      if (payMethod !== 'Cheque') {
        await postFinancialTransaction(
          {
            tenantId,
            transactionDate: pmt.paidAt || new Date(),
            postingDate: new Date(),
            sourceModule: 'CONSIGNMENT_SETTLEMENT',
            sourceId: String(pmt._id),
            sourceNumber: paymentNumber,
            sourceEventKey: 'consignment:payout',
            financialAccountId: params.financialAccountId,
            direction: 'MONEY_OUT',
            amountPaise: totalPayablePaise,
            paymentMethod: payMethod,
            referenceNumber: params.referenceNumber,
            counterpartyType: 'SUPPLIER',
            counterpartyId: String(supplier._id),
            counterpartyName: supplier.name,
            notes: `Consignment Settlement ${settlementNumber} (${paymentNumber})`,
            recordedBy: params.createdBy,
            verifiedBy: params.createdBy,
          },
          session
        );
      }
    } else if (totalPayablePaise > 0) {
      supplier.outstandingPayablePaise = (supplier.outstandingPayablePaise || 0) + totalPayablePaise;
      await supplier.save({ session });
    }

    const [settlement] = await ConsignmentSettlement.create(
      [
        {
          tenantId,
          settlementNumber,
          supplierId: supplier._id,
          companyId: params.companyId && mongoose.Types.ObjectId.isValid(params.companyId) ? params.companyId : undefined,
          companyDealId: params.companyDealId && mongoose.Types.ObjectId.isValid(params.companyDealId) ? params.companyDealId : undefined,
          items: resolvedItems,
          totalSettledQty,
          totalPayablePaise,
          totalPayable: fromPaise(totalPayablePaise),
          supplierPaymentId,
          status: 'settled',
          notes: params.notes,
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
          createdBy: params.createdBy,
        },
      ],
      { session }
    );

    await logAudit({
      tenantId,
      action: 'CONSIGNMENT_SETTLEMENT',
      userId: params.createdBy,
      collection: 'consignmentsettlements',
      documentId: settlement._id,
      before: null,
      after: settlement.toObject(),
      session,
    });

    return { settlement, _idempotent: false };
  });
}
