import mongoose from 'mongoose';
import { CompanyMaster } from '../models/companyMaster.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { PurchaseShipment, type LogisticsStage } from '../models/purchaseShipment.js';
import { SupplierPurchaseInvoice } from '../models/supplierPurchaseInvoice.js';
import { Supplier } from '../models/supplier.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import { Batch, Product, Receipt } from '../db.js';
import {
  allocateProRataPaise,
  applyDiscountPercentPaise,
  computePurchaseLineCostPaise,
  fromPaise,
  toPaise,
  toPaiseOptional,
} from '../utils/money.js';
import { computeBaseUnitsPerPackage, normalizePackageType } from '../utils/packageConversion.js';
import { normaliseQuantity } from '../utils/unitConversion.js';
import { validateSafeAttachmentInput } from '../utils/attachmentValidation.js';
import { withTransaction } from '../utils/transaction.js';
import { logAudit } from '../utils/auditLog.js';
import { receiveStockIntoBatch } from './inventoryService.js';
import { nextSequenceNumber } from './sequenceService.js';
import { ErpError } from './erpErrors.js';

export type CanonicalPoStatus =
  | 'DRAFT'
  | 'APPROVED'
  | 'ORDERED'
  | 'DISPATCHED'
  | 'PARTIALLY_RECEIVED'
  | 'RECEIVED'
  | 'CLOSED'
  | 'CANCELLED';

const LEGACY_STATUS_MAP: Record<string, CanonicalPoStatus> = {
  draft: 'DRAFT',
  DRAFT: 'DRAFT',
  approved: 'APPROVED',
  APPROVED: 'APPROVED',
  sent: 'ORDERED',
  ordered: 'ORDERED',
  ORDERED: 'ORDERED',
  dispatched: 'DISPATCHED',
  DISPATCHED: 'DISPATCHED',
  partially_received: 'PARTIALLY_RECEIVED',
  PARTIALLY_RECEIVED: 'PARTIALLY_RECEIVED',
  received: 'RECEIVED',
  RECEIVED: 'RECEIVED',
  closed: 'CLOSED',
  CLOSED: 'CLOSED',
  cancelled: 'CANCELLED',
  CANCELLED: 'CANCELLED',
};

export const PO_ALLOWED_TRANSITIONS: Record<CanonicalPoStatus, CanonicalPoStatus[]> = {
  DRAFT: ['APPROVED', 'CANCELLED'],
  APPROVED: ['ORDERED', 'CANCELLED'],
  ORDERED: ['DISPATCHED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELLED'],
  DISPATCHED: ['PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELLED'],
  PARTIALLY_RECEIVED: ['PARTIALLY_RECEIVED', 'RECEIVED', 'CLOSED'],
  RECEIVED: ['CLOSED'],
  CLOSED: [],
  CANCELLED: [],
};

const RECEIVABLE_PO_STATUSES = new Set<CanonicalPoStatus>([
  'APPROVED',
  'ORDERED',
  'DISPATCHED',
  'PARTIALLY_RECEIVED',
]);

export function normalizePoStatus(status: string): CanonicalPoStatus {
  const mapped = LEGACY_STATUS_MAP[String(status || '').trim()];
  if (!mapped) {
    throw new ErpError(400, 'INVALID_PO_STATUS', `Unsupported purchase order status: ${status}`);
  }
  return mapped;
}

export function isValidPoTransition(fromRaw: string, toRaw: string): boolean {
  const from = normalizePoStatus(fromRaw);
  const to = normalizePoStatus(toRaw);
  return (PO_ALLOWED_TRANSITIONS[from] || []).includes(to);
}

/** Create a wholesale Purchase Order in DRAFT status (never modifies sellable inventory). */
export async function createPurchaseOrder(params: {
  tenantId?: string;
  companyId?: string;
  companyDealId?: string;
  supplierId: string;
  purchaseType?: 'owned' | 'consignment';
  paymentType?: 'cash' | 'credit';
  paymentTermsDays?: number;
  supplierInvoiceNumber?: string;
  supplierInvoiceDate?: string | Date;
  orderDiscountPercent?: number;
  orderDiscountAmount?: number;
  orderDiscountPaise?: number;
  items: Array<{
    companyId?: string;
    brandId?: string;
    productId: string;
    productName?: string;
    brandName?: string;
    category?: string;
    packageType?: string;
    packSize?: number;
    measurementUnit?: string;
    unit?: string;
    orderedPackages?: number;
    orderedQty?: number;
    freeQty?: number;
    schemeDescription?: string;
    rate?: number;
    ratePaise?: number;
    ratePerPackage?: number;
    ratePerPackagePaise?: number;
    taxBasis?: 'inclusive' | 'exclusive';
    discountPercent?: number;
    discountAmount?: number;
    discountAmountPaise?: number;
    gstPercent?: number;
    batchNumber?: string;
    manufactureDate?: string | Date;
    expiryDate?: string | Date;
    mrp?: number;
    mrpPaise?: number;
  }>;
  expectedDeliveryDate?: string | Date;
  orderDate?: string | Date;
  notes?: string;
  idempotencyKey?: string;
  createdBy: string;
}) {
  const {
    tenantId = 'shop',
    companyId,
    companyDealId,
    supplierId,
    purchaseType = 'owned',
    paymentType = 'credit',
    paymentTermsDays,
    supplierInvoiceNumber,
    supplierInvoiceDate,
    orderDiscountPercent = 0,
    orderDiscountAmount,
    orderDiscountPaise: rawOrderDiscPaise,
    items,
    expectedDeliveryDate,
    orderDate,
    notes,
    idempotencyKey,
    createdBy,
  } = params;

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

    let resolvedCompany: any = null;
    if (companyId) {
      resolvedCompany = await CompanyMaster.findById(companyId).session(session);
      if (!resolvedCompany || resolvedCompany.isActive === false) {
        throw new ErpError(404, 'COMPANY_NOT_FOUND', 'Company master record not found or inactive');
      }
    }

    const poNumber = await nextSequenceNumber('PO', { tenantId, dateScope: 'day', session });
    const enrichedItems: any[] = [];
    let subtotalPaise = 0;
    let itemDiscountTotalPaise = 0;
    let gstTotalPaise = 0;
    let linesTotalPaise = 0;

    for (const item of items) {
      const rawPackages = item.orderedPackages != null ? Number(item.orderedPackages) : null;
      const orderedQty = rawPackages != null && Number.isFinite(rawPackages) && rawPackages > 0
        ? rawPackages
        : Number(item.orderedQty);
      const freeQty = Math.max(0, Number(item.freeQty ?? 0));
      if (!item.productId || !Number.isFinite(orderedQty) || orderedQty <= 0) {
        throw new ErpError(400, 'INVALID_PO_ITEM', 'Each PO item requires a productId and positive ordered quantity');
      }

      const product: any = await Product.findById(item.productId)
        .select('name code category company companyId brand brandId packageType packSize unit baseStockUnit unitConversions gstRate gstInclusive rateTaxBasis mrp mrpPaise')
        .session(session);
      if (!product) {
        throw new ErpError(404, 'PRODUCT_NOT_FOUND', `Product not found: ${item.productId}`);
      }

      const resolvedPackageType = normalizePackageType(item.packageType || product.packageType, product.unit || product.baseStockUnit);
      const resolvedPackSize = Number(item.packSize ?? product.packSize ?? 1);
      const resolvedMeasurementUnit = item.measurementUnit || product.unit || product.baseStockUnit;
      const baseUnitsPerPackage = computeBaseUnitsPerPackage({
        packageType: resolvedPackageType,
        packSize: resolvedPackSize,
        unit: resolvedMeasurementUnit,
        baseStockUnit: product.baseStockUnit,
        unitConversions: product.unitConversions,
      });

      const ratePaise =
        item.ratePerPackagePaise != null
          ? Math.round(Number(item.ratePerPackagePaise))
          : item.ratePerPackage != null
            ? toPaiseOptional(item.ratePerPackage) ?? 0
            : item.ratePaise != null
              ? Math.round(Number(item.ratePaise))
              : toPaiseOptional(item.rate) ?? 0;
      const itemFlatDiscPaise =
        item.discountAmountPaise != null
          ? Math.round(Number(item.discountAmountPaise))
          : toPaiseOptional(item.discountAmount) ?? 0;
      const taxBasis = item.taxBasis || product.rateTaxBasis || 'exclusive';
      const gstPercent = Number(item.gstPercent ?? product.gstRate ?? 0);

      const lineCost = computePurchaseLineCostPaise({
        ratePaise,
        billedQty: orderedQty,
        freeQty,
        discountPercent: Number(item.discountPercent) || 0,
        discountAmountPaise: itemFlatDiscPaise,
        gstPercent,
        rateTaxBasis: taxBasis,
      });

      subtotalPaise += lineCost.taxablePaise;
      itemDiscountTotalPaise += lineCost.discountPaise;
      gstTotalPaise += lineCost.gstPaise;
      linesTotalPaise += lineCost.totalPayablePaise;

      const itemMrpPaise =
        item.mrpPaise != null
          ? Math.round(Number(item.mrpPaise))
          : toPaiseOptional(item.mrp) ?? product.mrpPaise ?? toPaiseOptional(product.mrp);

      const orderedPackages = rawPackages != null && rawPackages > 0 ? rawPackages : orderedQty;

      enrichedItems.push({
        companyId:
          item.companyId && mongoose.Types.ObjectId.isValid(item.companyId)
            ? item.companyId
            : product.companyId,
        brandId:
          item.brandId && mongoose.Types.ObjectId.isValid(item.brandId)
            ? item.brandId
            : product.brandId,
        productId: product._id,
        productCode: product.code,
        productName: product.name || item.productName || '',
        brandName: item.brandName || product.brand || product.company || '',
        category: item.category || product.category,
        packageType: resolvedPackageType,
        packSize: resolvedPackSize,
        measurementUnit: resolvedMeasurementUnit,
        baseUnitsPerPackage,
        unit: item.unit || (rawPackages != null ? resolvedPackageType.toLowerCase() : product.baseStockUnit),
        orderedPackages,
        receivedPackages: 0,
        orderedQty,
        freeQty,
        schemeDescription: item.schemeDescription,
        rate: fromPaise(ratePaise),
        ratePaise,
        ratePerPackage: fromPaise(ratePaise),
        ratePerPackagePaise: ratePaise,
        taxBasis,
        discountPercent: Number(item.discountPercent) || 0,
        discountAmountPaise: lineCost.discountPaise,
        taxableAmountPaise: lineCost.taxablePaise,
        gstPercent,
        gstAmountPaise: lineCost.gstPaise,
        totalAmount: fromPaise(lineCost.totalPayablePaise),
        totalAmountPaise: lineCost.totalPayablePaise,
        batchNumber: item.batchNumber,
        manufactureDate: item.manufactureDate ? new Date(item.manufactureDate) : undefined,
        expiryDate: item.expiryDate ? new Date(item.expiryDate) : undefined,
        mrpPaise: itemMrpPaise,
      });
    }

    const { discountPaise: pctOrderDisc } = applyDiscountPercentPaise(linesTotalPaise, orderDiscountPercent || 0);
    const flatOrderDisc =
      rawOrderDiscPaise != null ? Math.max(0, Math.round(Number(rawOrderDiscPaise))) : toPaiseOptional(orderDiscountAmount) ?? 0;
    const orderDiscountPaise = Math.min(linesTotalPaise, pctOrderDisc + flatOrderDisc);
    const totalExpectedAmountPaise = Math.max(0, linesTotalPaise - orderDiscountPaise);

    const [po] = await PurchaseOrder.create(
      [
        {
          tenantId,
          poNumber,
          status: 'DRAFT',
          companyId: resolvedCompany?._id,
          companyName: resolvedCompany?.name || enrichedItems[0]?.brandName,
          companyDealId: companyDealId && mongoose.Types.ObjectId.isValid(companyDealId) ? companyDealId : undefined,
          supplierId: supplier._id,
          supplierName: supplier.name,
          purchaseType,
          paymentType,
          paymentTermsDays: paymentTermsDays ?? supplier.paymentTermsDays ?? 0,
          supplierInvoiceNumber: supplierInvoiceNumber?.trim(),
          supplierInvoiceDate: supplierInvoiceDate ? new Date(supplierInvoiceDate) : undefined,
          items: enrichedItems,
          subtotalPaise,
          itemDiscountTotalPaise,
          orderDiscountPercent: Number(orderDiscountPercent) || 0,
          orderDiscountPaise,
          gstTotalPaise,
          totalExpectedAmount: fromPaise(totalExpectedAmountPaise),
          totalExpectedAmountPaise,
          totalLandedCostPaise: totalExpectedAmountPaise,
          balancePaise: purchaseType === 'consignment' ? 0 : totalExpectedAmountPaise,
          orderDate: orderDate ? new Date(orderDate) : new Date(),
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

/** Validate and execute a Purchase Order lifecycle state transition atomically. */
export async function transitionPurchaseOrderStatus(params: {
  tenantId?: string;
  purchaseOrderId: string;
  targetStatus: string;
  reason?: string;
  allowCloseShort?: boolean;
  supplierInvoiceNumber?: string;
  supplierInvoiceDate?: string | Date;
  updatedBy: string;
}) {
  const target = normalizePoStatus(params.targetStatus);

  return withTransaction(async (session) => {
    const po: any = await PurchaseOrder.findById(params.purchaseOrderId).session(session);
    if (!po) throw new ErpError(404, 'PO_NOT_FOUND', 'Purchase order not found');

    const current = normalizePoStatus(po.status);
    if (current === target) {
      return po;
    }
    if (!isValidPoTransition(current, target)) {
      throw new ErpError(
        409,
        'INVALID_PO_TRANSITION',
        `Cannot transition PO ${po.poNumber} from ${current} to ${target}`
      );
    }

    if (target === 'CLOSED' || target === 'RECEIVED') {
      const openInvoices = await SupplierPurchaseInvoice.countDocuments({
        purchaseOrderId: po._id,
        reviewStatus: { $in: ['PENDING_REVIEW', 'DISCREPANCY_REVIEW', 'RESOLVED_READY_TO_POST'] },
      }).session(session);
      if (openInvoices > 0) {
        throw new ErpError(
          409,
          'PO_RECONCILIATION_INCOMPLETE',
          `Cannot mark PO ${po.poNumber} completed/closed while ${openInvoices} supplier invoice(s) remain unposted or have unresolved discrepancies.`
        );
      }

      if (target === 'CLOSED' && !params.allowCloseShort) {
        const hasPendingQty = (po.items || []).some(
          (it: any) =>
            Number(it.receivedPackages ?? it.receivedQty ?? 0) + 0.0001 <
            Number(it.orderedPackages ?? it.orderedQty ?? 0)
        );
        if (hasPendingQty) {
          throw new ErpError(
            409,
            'PO_PENDING_QTY_REMAINING',
            `Cannot close PO ${po.poNumber}: ordered quantities are still pending. Resolve remaining quantities or authorize a documented close-short reason.`
          );
        }
      }
      po.reconciliationStatus = 'Completed';
      po.hasUnresolvedDiscrepancies = false;
    }

    const before = po.toObject();
    const now = new Date();
    po.status = target;
    if (target === 'APPROVED') {
      po.approvedBy = params.updatedBy;
      po.approvedAt = now;
    } else if (target === 'ORDERED') {
      po.orderedAt = now;
    } else if (target === 'DISPATCHED') {
      po.dispatchedAt = now;
    } else if (target === 'CLOSED') {
      po.closedBy = params.updatedBy;
      po.closedAt = now;
    } else if (target === 'CANCELLED') {
      po.cancelledBy = params.updatedBy;
      po.cancelledAt = now;
      if (params.reason) po.cancellationReason = params.reason;
      po.balancePaise = 0;
    }

    if (params.supplierInvoiceNumber) po.supplierInvoiceNumber = params.supplierInvoiceNumber.trim();
    if (params.supplierInvoiceDate) po.supplierInvoiceDate = new Date(params.supplierInvoiceDate);

    await po.save({ session });

    await logAudit({
      tenantId: params.tenantId || 'shop',
      action: `PO_${target}`,
      userId: params.updatedBy,
      collection: 'purchaseorders',
      documentId: po._id,
      before,
      after: po.toObject(),
      reason: params.reason,
      session,
    });

    return po;
  });
}

/** Receive goods against an approved/ordered/dispatched PO (creates Batch + StockMovement IN + GRN atomically). */
export async function receivePurchaseOrderGoods(params: {
  tenantId?: string;
  purchaseOrderId: string;
  items: Array<{
    purchaseItemIndex?: number;
    productId?: string;
    acceptedQty: number;
    freeAcceptedQty?: number;
    damagedQty?: number;
    rejectedQty?: number;
    missingQty?: number;
    unit?: string;
    batchNumber?: string;
    manufactureDate?: string | Date;
    expiryDate?: string | Date;
    mrp?: number;
    mrpPaise?: number;
  }>;
  supplierInvoiceNumber?: string;
  supplierInvoiceDate?: string | Date;
  notes?: string;
  idempotencyKey?: string;
  receivedBy: string;
}) {
  const {
    tenantId = 'shop',
    purchaseOrderId,
    items,
    supplierInvoiceNumber,
    supplierInvoiceDate,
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

    const normalizedStatus = normalizePoStatus(po.status);
    if (normalizedStatus === 'CANCELLED') {
      throw new ErpError(400, 'PO_CANCELLED', 'Cannot receive goods for a cancelled PO');
    }
    if (normalizedStatus === 'RECEIVED' || normalizedStatus === 'CLOSED') {
      throw new ErpError(400, 'PO_ALREADY_RECEIVED', `PO is already ${normalizedStatus}`);
    }
    if (!RECEIVABLE_PO_STATUSES.has(normalizedStatus)) {
      throw new ErpError(
        409,
        'PO_NOT_APPROVED_FOR_RECEIPT',
        `PO ${po.poNumber} must be APPROVED, ORDERED, DISPATCHED, or PARTIALLY_RECEIVED before goods receipt (current: ${normalizedStatus}).`
      );
    }

    const grId = new mongoose.Types.ObjectId();
    const receiptNumber = await nextSequenceNumber('GR', { tenantId, dateScope: 'day', session });
    const ownershipType: 'owned' | 'consignment' = po.purchaseType === 'consignment' ? 'consignment' : 'owned';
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
      const freeAcceptedQty = Number(incoming.freeAcceptedQty) || 0;
      const damagedQty = Number(incoming.damagedQty) || 0;
      const rejectedQty = Number(incoming.rejectedQty) || 0;
      const missingQty = Number(incoming.missingQty) || 0;
      if (acceptedQty < 0 || freeAcceptedQty < 0 || damagedQty < 0 || rejectedQty < 0 || missingQty < 0) {
        throw new ErpError(400, 'INVALID_RECEIPT_QTY', 'Quantities cannot be negative.');
      }
      if (acceptedQty + freeAcceptedQty + damagedQty + rejectedQty + missingQty <= 0) {
        throw new ErpError(400, 'INVALID_RECEIPT_QTY', 'Receipt line must include at least one positive quantity.');
      }

      const remainingOrdered = Math.max(0, (poItem.orderedQty || 0) - (poItem.receivedQty || 0));
      if (acceptedQty > remainingOrdered + 0.0001) {
        throw new ErpError(
          409,
          'OVER_RECEIPT_NOT_ALLOWED',
          `Accepted quantity (${acceptedQty}) exceeds remaining ordered quantity (${remainingOrdered}) for ${poItem.productName}.`
        );
      }

      const remainingFree = Math.max(0, (poItem.freeQty || 0) - (poItem.receivedFreeQty || 0));
      if (poItem.freeQty > 0 && freeAcceptedQty > remainingFree + 0.0001) {
        throw new ErpError(
          409,
          'OVER_RECEIPT_NOT_ALLOWED',
          `Free quantity (${freeAcceptedQty}) exceeds remaining scheme free quantity (${remainingFree}) for ${poItem.productName}.`
        );
      }

      const product: any = await Product.findById(poItem.productId).session(session);
      if (!product) {
        throw new ErpError(404, 'PRODUCT_NOT_FOUND', `Product not found: ${poItem.productId}`);
      }

      const unitToUse = incoming.unit || poItem.unit || product.baseStockUnit;
      const pkgLower = String(poItem.packageType || '').trim().toLowerCase();
      const usePackageFactor =
        Number(poItem.baseUnitsPerPackage) > 0 &&
        (!unitToUse || String(unitToUse).trim().toLowerCase() === pkgLower);

      const acceptedBaseQty =
        acceptedQty > 0
          ? usePackageFactor
            ? Math.round(acceptedQty * Number(poItem.baseUnitsPerPackage) * 1_000_000) / 1_000_000
            : normaliseQuantity(acceptedQty, unitToUse, product.packSize ?? undefined, product.baseStockUnit, product.unitConversions)
          : 0;
      const freeBaseQty =
        freeAcceptedQty > 0
          ? usePackageFactor
            ? Math.round(freeAcceptedQty * Number(poItem.baseUnitsPerPackage) * 1_000_000) / 1_000_000
            : normaliseQuantity(freeAcceptedQty, unitToUse, product.packSize ?? undefined, product.baseStockUnit, product.unitConversions)
          : 0;
      const damagedBaseQty =
        damagedQty > 0
          ? usePackageFactor
            ? Math.round(damagedQty * Number(poItem.baseUnitsPerPackage) * 1_000_000) / 1_000_000
            : normaliseQuantity(damagedQty, unitToUse, product.packSize ?? undefined, product.baseStockUnit, product.unitConversions)
          : 0;
      const rejectedBaseQty =
        rejectedQty > 0
          ? usePackageFactor
            ? Math.round(rejectedQty * Number(poItem.baseUnitsPerPackage) * 1_000_000) / 1_000_000
            : normaliseQuantity(rejectedQty, unitToUse, product.packSize ?? undefined, product.baseStockUnit, product.unitConversions)
          : 0;

      const batchNum =
        String(incoming.batchNumber || poItem.batchNumber || `${receiptNumber}-${product.code}`).trim();
      const manufactureDate = incoming.manufactureDate || poItem.manufactureDate;
      const expiryDate = incoming.expiryDate || poItem.expiryDate;
      const ratePaise = poItem.ratePaise ?? toPaiseOptional(poItem.rate) ?? 0;

      const itemLinePricing = computePurchaseLineCostPaise({
        ratePaise,
        billedQty: acceptedQty,
        freeQty: freeAcceptedQty,
        discountPercent: poItem.discountPercent || 0,
        discountAmountPaise:
          poItem.orderedQty > 0 && poItem.discountAmountPaise > 0
            ? Math.round((poItem.discountAmountPaise * acceptedQty) / poItem.orderedQty)
            : 0,
        gstPercent: poItem.gstPercent || 0,
        rateTaxBasis: poItem.taxBasis || 'exclusive',
      });

      const totalSellableBaseQty = Math.round((acceptedBaseQty + freeBaseQty) * 1_000_000) / 1_000_000;
      const unitBaseCostPaise =
        totalSellableBaseQty > 0 && itemLinePricing.totalPayablePaise > 0
          ? Math.round(itemLinePricing.totalPayablePaise / totalSellableBaseQty)
          : 0;

      const batchMrpPaise =
        incoming.mrpPaise != null
          ? Math.round(Number(incoming.mrpPaise))
          : toPaiseOptional(incoming.mrp) ?? poItem.mrpPaise ?? product.mrpPaise;

      let createdBatchId: mongoose.Types.ObjectId | undefined;
      if (totalSellableBaseQty > 0) {
        const received = await receiveStockIntoBatch({
          tenantId,
          productId: product._id,
          supplierId: po.supplierId,
          companyDealId: po.companyDealId,
          ownershipType,
          batchNumber: batchNum,
          manufactureDate,
          expiryDate,
          purchaseDate: po.orderDate || new Date(),
          mrpPaise: batchMrpPaise,
          acceptedQtyBase: totalSellableBaseQty,
          freeQtyBase: freeBaseQty,
          damagedQtyBase: damagedBaseQty,
          rejectedQtyBase: rejectedBaseQty,
          purchaseRatePaise: unitBaseCostPaise,
          gstPaise: itemLinePricing.gstPaise,
          landedCostPaise: unitBaseCostPaise,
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

      totalAcceptedQty += acceptedQty + freeAcceptedQty;
      grCostPaise += itemLinePricing.totalPayablePaise;

      poItem.receivedQty = (poItem.receivedQty || 0) + acceptedQty;
      poItem.receivedPackages = (poItem.receivedPackages || 0) + acceptedQty;
      if (freeAcceptedQty) poItem.receivedFreeQty = (poItem.receivedFreeQty || 0) + freeAcceptedQty;
      if (damagedQty) poItem.damagedQty = (poItem.damagedQty || 0) + damagedQty;
      if (rejectedQty) poItem.rejectedQty = (poItem.rejectedQty || 0) + rejectedQty;
      if (missingQty) poItem.missingQty = (poItem.missingQty || 0) + missingQty;

      grItems.push({
        purchaseItemId: poItem._id,
        productId: product._id,
        productName: product.name || poItem.productName || '',
        batchId: createdBatchId,
        ownershipType,
        acceptedQty,
        freeAcceptedQty,
        acceptedBaseQty: totalSellableBaseQty,
        damagedQty,
        rejectedQty,
        missingQty,
        pendingQty: Math.max(0, (poItem.orderedQty || 0) - poItem.receivedQty),
        unit: product.baseStockUnit,
        batchNumber: batchNum,
        manufactureDate: manufactureDate ? new Date(manufactureDate) : undefined,
        expiryDate: expiryDate ? new Date(expiryDate) : undefined,
        mrpPaise: batchMrpPaise,
        purchaseRatePaise: unitBaseCostPaise,
        unitCostPaise: unitBaseCostPaise,
        landedCostPaise: unitBaseCostPaise,
      });
    }

    const [goodsReceipt] = await GoodsReceipt.create(
      [
        {
          _id: grId,
          tenantId,
          purchaseOrderId: po._id,
          companyId: po.companyId,
          supplierId: po.supplierId,
          ownershipType,
          supplierInvoiceNumber: supplierInvoiceNumber || po.supplierInvoiceNumber,
          supplierInvoiceDate: supplierInvoiceDate ? new Date(supplierInvoiceDate) : po.supplierInvoiceDate,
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
    po.status = allReceived ? 'RECEIVED' : 'PARTIALLY_RECEIVED';
    po.receivedDate = new Date();
    const prevRecPaise = po.totalReceivedAmountPaise ?? toPaise(po.totalReceivedAmount || 0);
    const nextRecPaise = prevRecPaise + grCostPaise;
    po.totalReceivedAmountPaise = nextRecPaise;
    po.totalReceivedAmount = fromPaise(nextRecPaise);
    if (po.allocatedExpenseTotalPaise != null) {
      po.totalLandedCostPaise = nextRecPaise + (po.allocatedExpenseTotalPaise || 0);
    }
    if (supplierInvoiceNumber) po.supplierInvoiceNumber = supplierInvoiceNumber;
    if (supplierInvoiceDate) po.supplierInvoiceDate = new Date(supplierInvoiceDate);
    if (allReceived) {
      po.logisticsStatus = 'grn_completed';
      po.grnCompletedAt = new Date();
    }
    await po.save({ session });

    // Link GRN cleanly to active shipments; only mark shipment grn_completed when full PO received
    const shipments: any[] = await PurchaseShipment.find({
      purchaseOrderId: po._id,
      logisticsStatus: { $ne: 'grn_completed' },
    }).session(session);
    for (const sh of shipments) {
      sh.linkedGrnIds = sh.linkedGrnIds || [];
      sh.linkedGrnIds.push(goodsReceipt._id);
      if (allReceived) {
        sh.logisticsStatus = 'grn_completed';
        sh.grnCompletedAt = new Date();
        sh.statusHistory = sh.statusHistory || [];
        sh.statusHistory.push({
          status: 'grn_completed',
          eventAt: new Date(),
          updatedBy: receivedBy,
          notes: `Completed via GRN ${receiptNumber}`,
        });
      }
      await sh.save({ session });
    }

    // Owned inward accrues supplier payable; consignment payable accrues only when sold units settle
    if (ownershipType === 'owned' && grCostPaise > 0) {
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
    manufactureDate?: string | Date;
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
        prod.baseStockUnit,
        prod.unitConversions
      );

      const batchNumber = String(it.batchNumber || `REC-${invoiceNumber}-${prod.code}`).trim();
      const { batch } = await receiveStockIntoBatch({
        tenantId,
        productId: prod._id,
        supplierId,
        batchNumber,
        manufactureDate: it.manufactureDate,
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
  shipmentId?: string;
  category:
    | 'freight'
    | 'transport'
    | 'truck_rent'
    | 'own_vehicle_fuel'
    | 'vehicle_rental'
    | 'loading'
    | 'unloading'
    | 'labour'
    | 'other';
  amount: number;
  expenseDate?: string | Date;
  paymentMethod?: 'Cash' | 'UPI' | 'Bank' | 'Cheque' | 'Credit' | 'Paid by Supplier';
  paymentStatus?: 'paid' | 'unpaid' | 'partial';
  referenceNumber?: string;
  paidBy?: string;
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
    const safeAttachment = validateSafeAttachmentInput({ attachmentUrl: params.attachmentUrl });
    const rawPaymentMethod = params.paymentMethod as any;
    const normalizedPaymentMethod =
      rawPaymentMethod === 'Bank Transfer' ? 'Bank' : (rawPaymentMethod || 'Cash');

    const rawVehicle = params.vehicleDetails;
    const normalizedVehicleDetails =
      typeof rawVehicle === 'string'
        ? (rawVehicle.trim() ? { vehicleNumber: rawVehicle.trim() } : undefined)
        : rawVehicle && typeof rawVehicle === 'object'
          ? {
              ...(rawVehicle.ownership ? { ownership: rawVehicle.ownership } : {}),
              ...(rawVehicle.vehicleType ? { vehicleType: rawVehicle.vehicleType } : {}),
              ...(rawVehicle.vehicleNumber ? { vehicleNumber: String(rawVehicle.vehicleNumber).trim() } : {}),
              ...(rawVehicle.driverName ? { driverName: String(rawVehicle.driverName).trim() } : {}),
              ...(rawVehicle.driverPhone ? { driverPhone: String(rawVehicle.driverPhone).trim() } : {}),
              ...(rawVehicle.from ? { from: String(rawVehicle.from).trim() } : {}),
              ...(rawVehicle.to ? { to: String(rawVehicle.to).trim() } : {}),
            }
          : undefined;
    const safeVehicleDetails =
      normalizedVehicleDetails && Object.keys(normalizedVehicleDetails).length > 0
        ? normalizedVehicleDetails
        : undefined;

    const [expense] = await PurchaseExpense.create(
      [
        {
          tenantId: params.tenantId || 'shop',
          purchaseOrderId: po._id,
          ...(params.shipmentId && mongoose.Types.ObjectId.isValid(params.shipmentId) ? { shipmentId: params.shipmentId } : {}),
          category: params.category,
          amountPaise,
          amount: fromPaise(amountPaise),
          expenseDate: params.expenseDate ? new Date(params.expenseDate) : new Date(),
          paymentMethod: normalizedPaymentMethod,
          paymentStatus: params.paymentStatus || 'paid',
          referenceNumber: params.referenceNumber,
          paidBy: params.paidBy,
          notes: params.notes,
          vehicleDetails: safeVehicleDetails,
          attachmentUrl: safeAttachment.attachmentUrl,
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

/**
 * Allocates unallocated PO transport/loading/labour expenses across PO GoodsReceipt batches
 * using `by_value` or `by_quantity` pro-rata math. Guards against duplicate allocation.
 */
export async function allocatePurchaseOrderExpenses(params: {
  tenantId?: string;
  purchaseOrderId: string;
  expenseIds?: string[];
  allocationMethod?: 'by_value' | 'by_quantity';
  idempotencyKey?: string;
  allocatedBy: string;
}) {
  const {
    tenantId = 'shop',
    purchaseOrderId,
    expenseIds,
    allocationMethod = 'by_value',
    allocatedBy,
  } = params;

  return withTransaction(async (session) => {
    const po: any = await PurchaseOrder.findById(purchaseOrderId).session(session);
    if (!po) throw new ErpError(404, 'PO_NOT_FOUND', 'Purchase order not found');

    const grs: any[] = await GoodsReceipt.find({ purchaseOrderId: po._id }).session(session);
    const batchIds = [...new Set(
      grs.flatMap((gr) => (gr.items || []).map((it: any) => it.batchId).filter(Boolean).map(String))
    )];

    if (batchIds.length === 0) {
      throw new ErpError(
        409,
        'NO_BATCHES_FOR_ALLOCATION',
        'No goods receipt stock batches exist on this PO yet to absorb landed cost expenses.'
      );
    }

    const batches: any[] = await Batch.find({ _id: { $in: batchIds } }).session(session);
    if (batches.length === 0) {
      throw new ErpError(404, 'BATCHES_NOT_FOUND', 'Linked batches not found for expense allocation.');
    }

    const expFilter: any = { purchaseOrderId: po._id };
    if (Array.isArray(expenseIds) && expenseIds.length > 0) {
      expFilter._id = { $in: expenseIds };
    } else {
      expFilter.allocatedToBatches = { $ne: true };
    }

    const candidateExpenses: any[] = await PurchaseExpense.find(expFilter).session(session);
    if (candidateExpenses.length === 0) {
      throw new ErpError(409, 'NO_UNALLOCATED_EXPENSES', 'No unallocated purchase expenses found on this PO.');
    }

    const alreadyAllocated = candidateExpenses.filter((e) => e.allocatedToBatches === true);
    if (alreadyAllocated.length > 0) {
      throw new ErpError(
        409,
        'EXPENSES_ALREADY_ALLOCATED',
        'One or more expenses have already been allocated to batches (duplicate allocation blocked).'
      );
    }

    const totalExpensePaise = candidateExpenses.reduce(
      (s, e) => s + (e.amountPaise ?? toPaise(e.amount || 0)),
      0
    );

    const weights = batches.map((b) => {
      const qty = Number(b.receivedQuantity ?? b.quantity ?? 0);
      if (allocationMethod === 'by_quantity') return qty;
      const baseCost = b.purchaseRatePaise ?? b.unitCostPaise ?? 0;
      return qty * Math.max(1, baseCost);
    });

    const allocatedPerBatch = allocateProRataPaise(totalExpensePaise, weights);
    const batchAllocResults: any[] = [];

    for (let i = 0; i < batches.length; i++) {
      const b = batches[i];
      const addExpensePaise = allocatedPerBatch[i] || 0;
      const qty = Number(b.receivedQuantity ?? b.quantity ?? 0);
      const totalExpForBatch = (b.allocatedExpensePaise || 0) + addExpensePaise;
      const unitPurchaseCostPaise = b.purchaseRatePaise ?? b.unitCostPaise ?? 0;
      const perUnitExpPaise = qty > 0 ? Math.round(totalExpForBatch / qty) : 0;
      const newLandedUnitPaise = unitPurchaseCostPaise + perUnitExpPaise;

      b.allocatedExpensePaise = totalExpForBatch;
      b.allocationMethod = allocationMethod;
      b.landedCostPaise = newLandedUnitPaise;
      b.landedCost = fromPaise(newLandedUnitPaise);
      b.unitCostPaise = newLandedUnitPaise;
      b.unitCost = fromPaise(newLandedUnitPaise);
      await b.save({ session });

      await Product.findByIdAndUpdate(
        b.productId,
        {
          $set: {
            landedCostPerUnitPaise: newLandedUnitPaise,
            landedCostPerUnit: fromPaise(newLandedUnitPaise),
          },
        },
        { session }
      );

      batchAllocResults.push({
        batchId: b._id,
        batchNumber: b.batchNumber,
        allocatedExpensePaise: addExpensePaise,
        totalAllocatedExpensePaise: totalExpForBatch,
        newLandedCostPerUnitPaise: newLandedUnitPaise,
      });
    }

    const now = new Date();
    const allocatedBatchObjIds = batches.map((b) => b._id);
    for (const exp of candidateExpenses) {
      const updated = await PurchaseExpense.findOneAndUpdate(
        { _id: exp._id, allocatedToBatches: { $ne: true } },
        {
          $set: {
            allocatedToBatches: true,
            allocationMethod,
            allocatedAt: now,
            allocatedBy,
            allocatedBatchIds: allocatedBatchObjIds,
          },
        },
        { session, new: true }
      );
      if (!updated) {
        throw new ErpError(
          409,
          'EXPENSES_ALREADY_ALLOCATED',
          `Concurrent duplicate allocation detected on expense ${exp._id}`
        );
      }
    }

    const nextAllocatedTotal = (po.allocatedExpenseTotalPaise || 0) + totalExpensePaise;
    const baseRecOrExp = po.totalReceivedAmountPaise || po.totalExpectedAmountPaise || 0;
    po.allocatedExpenseTotalPaise = nextAllocatedTotal;
    po.totalLandedCostPaise = baseRecOrExp + nextAllocatedTotal;
    await po.save({ session });

    await logAudit({
      tenantId,
      action: 'PO_EXPENSE_ALLOCATE',
      userId: allocatedBy,
      collection: 'purchaseorders',
      documentId: po._id,
      before: null,
      after: {
        allocationMethod,
        totalExpensePaise,
        expenseIds: candidateExpenses.map((e) => String(e._id)),
        batches: batchAllocResults,
      },
      session,
    });

    return {
      purchaseOrderId: po._id,
      allocationMethod,
      allocatedExpenseCount: candidateExpenses.length,
      totalExpensePaise,
      batches: batchAllocResults,
    };
  });
}

/**
 * Record supplier payment with multi-PO / partial / FIFO allocation inside an atomic transaction.
 */
export async function recordSupplierPayment(params: {
  tenantId?: string;
  supplierId: string;
  purchaseOrderId?: string;
  poAllocations?: Array<{ purchaseOrderId: string; amount?: number | string; amountPaise?: number }>;
  autoAllocateFifo?: boolean;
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

    const appliedAllocations: Array<{ purchaseOrderId: mongoose.Types.ObjectId; allocatedAmountPaise: number; allocatedAmount: number }> = [];

    const applyToPo = async (poId: string, allocPaise: number) => {
      const po: any = await PurchaseOrder.findById(poId).session(session);
      if (!po) throw new ErpError(404, 'PO_NOT_FOUND', `Purchase order not found: ${poId}`);
      if (String(po.supplierId) !== String(supplier._id)) {
        throw new ErpError(400, 'SUPPLIER_PO_MISMATCH', 'Purchase order belongs to a different supplier');
      }
      if (normalizePoStatus(po.status) === 'CANCELLED') {
        throw new ErpError(400, 'PO_CANCELLED', `Cannot allocate payment to cancelled PO ${po.poNumber}`);
      }
      const expectedPaise = po.totalExpectedAmountPaise ?? toPaise(po.totalExpectedAmount || 0);
      const prevPaidPaise = po.paidAmountPaise ?? toPaise(po.paidAmount || 0);
      const creditAdj = po.creditNoteAdjustedPaise || 0;
      const netTotal = Math.max(0, expectedPaise - creditAdj);
      const nextPaidPaise = prevPaidPaise + allocPaise;
      po.paidAmountPaise = nextPaidPaise;
      po.paidAmount = fromPaise(nextPaidPaise);
      po.balancePaise = Math.max(0, netTotal - nextPaidPaise);
      po.paymentStatus = netTotal > 0 && nextPaidPaise >= netTotal ? 'paid' : 'partial';
      await po.save({ session });

      appliedAllocations.push({
        purchaseOrderId: po._id,
        allocatedAmountPaise: allocPaise,
        allocatedAmount: fromPaise(allocPaise),
      });
    };

    if (Array.isArray(params.poAllocations) && params.poAllocations.length > 0) {
      let allocSum = 0;
      for (const a of params.poAllocations) {
        const pPaise =
          a.amountPaise != null ? Math.round(Number(a.amountPaise)) : toPaise(a.amount ?? 0);
        if (pPaise <= 0) throw new ErpError(400, 'INVALID_ALLOCATION', 'Each PO allocation amount must be positive');
        allocSum += pPaise;
      }
      if (allocSum > amountPaise) {
        throw new ErpError(400, 'ALLOCATION_EXCEEDS_PAYMENT', 'Sum of PO allocations exceeds payment amount');
      }
      for (const a of params.poAllocations) {
        const pPaise =
          a.amountPaise != null ? Math.round(Number(a.amountPaise)) : toPaise(a.amount ?? 0);
        await applyToPo(a.purchaseOrderId, pPaise);
      }
    } else if (params.purchaseOrderId) {
      await applyToPo(params.purchaseOrderId, amountPaise);
    } else if (params.autoAllocateFifo !== false) {
      const openPos: any[] = await PurchaseOrder.find({
        supplierId: supplier._id,
        purchaseType: { $ne: 'consignment' },
        status: { $nin: ['CANCELLED', 'cancelled', 'DRAFT', 'draft'] },
        paymentStatus: { $in: ['unpaid', 'partial'] },
      })
        .sort({ orderDate: 1, createdAt: 1 })
        .session(session);

      let remaining = amountPaise;
      for (const po of openPos) {
        if (remaining <= 0) break;
        const expected = po.totalExpectedAmountPaise ?? toPaise(po.totalExpectedAmount || 0);
        const creditAdj = po.creditNoteAdjustedPaise || 0;
        const paid = po.paidAmountPaise ?? toPaise(po.paidAmount || 0);
        const due = Math.max(0, expected - creditAdj - paid);
        if (due <= 0) continue;
        const take = Math.min(remaining, due);
        await applyToPo(String(po._id), take);
        remaining -= take;
      }
    }

    const paymentNumber = await nextSequenceNumber('SPAY', { tenantId, dateScope: 'day', session });
    const [supplierPayment] = await SupplierPayment.create(
      [
        {
          tenantId,
          paymentNumber,
          supplierId: supplier._id,
          purchaseOrderId: appliedAllocations[0]?.purchaseOrderId,
          poAllocations: appliedAllocations,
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

    return {
      supplierPayment,
      poAllocations: appliedAllocations,
      updatedSupplierPayablePaise: supplier.outstandingPayablePaise,
      _idempotent: false,
    };
  });
}

// ── Phase 3B Logistics & Shipment Lifecycle (strictly separate from inventory qty) ─

const LOGISTICS_TRANSITIONS: Record<LogisticsStage, LogisticsStage[]> = {
  awaiting_loading: ['loaded_at_supplier', 'dispatched', 'arrived_at_shop', 'unloaded'],
  loaded_at_supplier: ['dispatched', 'arrived_at_shop', 'unloaded'],
  dispatched: ['arrived_at_shop', 'unloaded'],
  arrived_at_shop: ['unloaded'],
  unloaded: [],
  grn_completed: [],
};

/** Create or update a PO shipment/vehicle record without increasing sellable stock. */
export async function upsertPurchaseShipmentLogistics(params: {
  tenantId?: string;
  purchaseOrderId: string;
  shipmentId?: string;
  logisticsStatus?: LogisticsStage;
  ownership?: 'own' | 'hired';
  vehicleType?: 'auto' | 'mini_lorry' | 'lorry' | 'truck' | 'pickup' | 'other';
  vehicleNumber?: string;
  driverName?: string;
  driverPhone?: string;
  supplierLoadingLocation?: string;
  shopUnloadingLocation?: string;
  loadingAt?: string | Date;
  dispatchedAt?: string | Date;
  arrivedAt?: string | Date;
  unloadedAt?: string | Date;
  notes?: string;
  actedBy: string;
}) {
  const { tenantId = 'shop', purchaseOrderId, shipmentId, actedBy } = params;
  const targetStage = params.logisticsStatus;
  if (targetStage === 'grn_completed') {
    throw new ErpError(
      422,
      'GRN_REQUIRED_FOR_STOCK',
      'grn_completed status is set automatically upon accepted Goods Receipt (stock cannot increase on arrival/unloading alone)'
    );
  }

  return withTransaction(async (session) => {
    const po: any = await PurchaseOrder.findById(purchaseOrderId).session(session);
    if (!po) throw new ErpError(404, 'PO_NOT_FOUND', 'Purchase order not found');
    if (po.status === 'CANCELLED' || po.status === 'cancelled') {
      throw new ErpError(409, 'PO_CANCELLED', 'Cannot update logistics on a cancelled Purchase Order');
    }

    let shipment: any = shipmentId
      ? await PurchaseShipment.findOne({ _id: shipmentId, purchaseOrderId: po._id }).session(session)
      : await PurchaseShipment.findOne({ purchaseOrderId: po._id, logisticsStatus: { $ne: 'grn_completed' } })
          .sort({ createdAt: -1 })
          .session(session);

    const now = new Date();
    const nextStage: LogisticsStage = targetStage || shipment?.logisticsStatus || 'awaiting_loading';

    if (shipment && targetStage && targetStage !== shipment.logisticsStatus) {
      const allowed = LOGISTICS_TRANSITIONS[shipment.logisticsStatus as LogisticsStage] || [];
      if (!allowed.includes(targetStage)) {
        throw new ErpError(
          409,
          'INVALID_LOGISTICS_TRANSITION',
          `Cannot move shipment ${shipment.shipmentNumber} from ${shipment.logisticsStatus} to ${targetStage}`
        );
      }
    }

    const before = shipment ? shipment.toObject() : null;
    if (!shipment) {
      const shipmentNumber = await nextSequenceNumber('SHIP', { tenantId, dateScope: 'day', session });
      const createdArr = await PurchaseShipment.create(
        [
          {
            tenantId,
            shipmentNumber,
            purchaseOrderId: po._id,
            supplierId: po.supplierId,
            logisticsStatus: nextStage,
            ownership: params.ownership || 'hired',
            vehicleType: params.vehicleType || 'lorry',
            vehicleNumber: params.vehicleNumber?.trim(),
            driverName: params.driverName?.trim(),
            driverPhone: params.driverPhone?.trim(),
            supplierLoadingLocation: params.supplierLoadingLocation?.trim(),
            shopUnloadingLocation: params.shopUnloadingLocation?.trim() || 'Kakatiya Aqua Needs Main Godown',
            loadingAt: params.loadingAt ? new Date(params.loadingAt) : nextStage === 'loaded_at_supplier' ? now : undefined,
            dispatchedAt: params.dispatchedAt ? new Date(params.dispatchedAt) : nextStage === 'dispatched' ? now : undefined,
            arrivedAt: params.arrivedAt ? new Date(params.arrivedAt) : nextStage === 'arrived_at_shop' ? now : undefined,
            unloadedAt: params.unloadedAt ? new Date(params.unloadedAt) : nextStage === 'unloaded' ? now : undefined,
            statusHistory: [{ status: nextStage, eventAt: now, updatedBy: actedBy, notes: params.notes?.trim() }],
            notes: params.notes?.trim(),
            createdBy: actedBy,
          },
        ],
        { session }
      );
      shipment = createdArr[0];
    } else {
      if (params.ownership) shipment.ownership = params.ownership;
      if (params.vehicleType) shipment.vehicleType = params.vehicleType;
      if (params.vehicleNumber !== undefined) shipment.vehicleNumber = params.vehicleNumber.trim();
      if (params.driverName !== undefined) shipment.driverName = params.driverName.trim();
      if (params.driverPhone !== undefined) shipment.driverPhone = params.driverPhone.trim();
      if (params.supplierLoadingLocation !== undefined) shipment.supplierLoadingLocation = params.supplierLoadingLocation.trim();
      if (params.shopUnloadingLocation !== undefined) shipment.shopUnloadingLocation = params.shopUnloadingLocation.trim();
      if (params.loadingAt) shipment.loadingAt = new Date(params.loadingAt);
      if (params.dispatchedAt) shipment.dispatchedAt = new Date(params.dispatchedAt);
      if (params.arrivedAt) shipment.arrivedAt = new Date(params.arrivedAt);
      if (params.unloadedAt) shipment.unloadedAt = new Date(params.unloadedAt);
      if (params.notes !== undefined) shipment.notes = params.notes.trim();
      if (targetStage && targetStage !== shipment.logisticsStatus) {
        shipment.logisticsStatus = targetStage;
        if (targetStage === 'loaded_at_supplier' && !shipment.loadingAt) shipment.loadingAt = now;
        if (targetStage === 'dispatched' && !shipment.dispatchedAt) shipment.dispatchedAt = now;
        if (targetStage === 'arrived_at_shop' && !shipment.arrivedAt) shipment.arrivedAt = now;
        if (targetStage === 'unloaded' && !shipment.unloadedAt) shipment.unloadedAt = now;
        shipment.statusHistory.push({ status: targetStage, eventAt: now, updatedBy: actedBy, notes: params.notes?.trim() });
      }
      shipment.updatedBy = actedBy;
      await shipment.save({ session });
    }

    // Mirror non-inventory summary on PO without disturbing PO financial status transitions
    po.logisticsStatus = shipment.logisticsStatus;
    if (shipment.supplierLoadingLocation) po.supplierLoadingLocation = shipment.supplierLoadingLocation;
    if (shipment.shopUnloadingLocation) po.shopUnloadingLocation = shipment.shopUnloadingLocation;
    if (shipment.loadingAt) po.loadedAt = shipment.loadingAt;
    if (shipment.arrivedAt) po.arrivedAt = shipment.arrivedAt;
    if (shipment.unloadedAt) po.unloadedAt = shipment.unloadedAt;
    if (shipment.dispatchedAt && !po.dispatchedAt) po.dispatchedAt = shipment.dispatchedAt;
    po.vehicleDetails = {
      ownership: shipment.ownership,
      vehicleType: shipment.vehicleType,
      vehicleNumber: shipment.vehicleNumber,
      driverName: shipment.driverName,
      driverPhone: shipment.driverPhone,
    };
    await po.save({ session });

    await logAudit({
      tenantId,
      action: 'PO_LOGISTICS_UPDATE',
      userId: actedBy,
      collection: 'purchaseshipments',
      documentId: shipment._id,
      before,
      after: shipment.toObject(),
      session,
    });

    return { shipment, po };
  });
}
