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
import { computeNormalizedProductPricing } from '../utils/productReadiness.js';
import { validateSafeAttachmentInput } from '../utils/attachmentValidation.js';
import { withTransaction } from '../utils/transaction.js';
import { logAudit } from '../utils/auditLog.js';
import { receiveStockIntoBatch } from './inventoryService.js';
import { getIstDateKey, nextSequenceNumber } from './sequenceService.js';
import { ErpError } from './erpErrors.js';
import { recomputeProductProcurementSync } from './procurementSyncService.js';
import { postFinancialTransaction } from './cashBankService.js';
import {
  computeDueDateFromAnchor,
  inspectPurchaseOrderDependencies,
  isQueryReady,
  recalculatePurchaseOrderPayableState,
  recalculateSupplierPayableState,
  recordSupplierPaymentCanonical,
  resolveExpensePayableParty,
} from './supplierPayableService.js';

export const PO_CANCELLATION_REASONS = [
  'Incorrect Product / Quantity',
  'Incorrect Purchase Rates',
  'Supplier Stock Unavailable',
  'Supplier Delivery Delay',
  'Duplicate Order',
  'Order No Longer Required',
  'Other',
] as const;

export type PoCancellationReason = (typeof PO_CANCELLATION_REASONS)[number];

export const CLONEABLE_PO_STATUSES = new Set<CanonicalPoStatus>([
  'APPROVED',
  'ORDERED',
  'DISPATCHED',
  'PARTIALLY_RECEIVED',
  'RECEIVED',
  'CLOSED',
]);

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

export interface PoLineInput {
  _id?: string;
  purchaseItemId?: string;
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
}

async function normalizePoLinesAndTotals(params: {
  items: PoLineInput[];
  orderDiscountPercent?: number;
  orderDiscountAmount?: number;
  orderDiscountPaise?: number;
  stripOperationalBatchFields?: boolean;
  existingItems?: any[];
  preserveExistingFinancials?: boolean;
  session: mongoose.ClientSession;
}) {
  const {
    items,
    orderDiscountPercent = 0,
    orderDiscountAmount,
    orderDiscountPaise: rawOrderDiscPaise,
    stripOperationalBatchFields = false,
    existingItems = [],
    preserveExistingFinancials = false,
    session,
  } = params;

  const existingByItemId = new Map<string, any>();
  const existingByProductId = new Map<string, any>();
  for (const prev of existingItems) {
    if (prev?._id) existingByItemId.set(String(prev._id), prev);
    if (prev?.productId) existingByProductId.set(String(prev.productId), prev);
  }

  const enrichedItems: any[] = [];
  let subtotalPaise = 0;
  let itemDiscountTotalPaise = 0;
  let gstTotalPaise = 0;
  let linesTotalPaise = 0;

  for (const item of items) {
    const rawPackages = item.orderedPackages != null ? Number(item.orderedPackages) : null;
    const orderedQty =
      rawPackages != null && Number.isFinite(rawPackages) && rawPackages > 0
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

    const prevLine =
      (item._id && existingByItemId.get(String(item._id))) ||
      (item.purchaseItemId && existingByItemId.get(String(item.purchaseItemId))) ||
      existingByProductId.get(String(product._id));

    const resolvedPackageType = normalizePackageType(
      item.packageType || product.packageType,
      product.unit || product.baseStockUnit
    );
    const resolvedPackSize = Number(item.packSize ?? product.packSize ?? 1);
    const resolvedMeasurementUnit = item.measurementUnit || product.unit || product.baseStockUnit;
    const baseUnitsPerPackage = computeBaseUnitsPerPackage({
      packageType: resolvedPackageType,
      packSize: resolvedPackSize,
      unit: resolvedMeasurementUnit,
      baseStockUnit: product.baseStockUnit,
      unitConversions: product.unitConversions,
    });

    const explicitRateProvided =
      item.ratePerPackagePaise != null ||
      item.ratePerPackage != null ||
      item.ratePaise != null ||
      item.rate != null;

    let ratePaise =
      item.ratePerPackagePaise != null
        ? Math.round(Number(item.ratePerPackagePaise))
        : item.ratePerPackage != null
          ? toPaiseOptional(item.ratePerPackage) ?? 0
          : item.ratePaise != null
            ? Math.round(Number(item.ratePaise))
            : toPaiseOptional(item.rate) ?? 0;

    if (preserveExistingFinancials && !explicitRateProvided && prevLine) {
      ratePaise = Number(prevLine.ratePerPackagePaise ?? prevLine.ratePaise ?? toPaiseOptional(prevLine.ratePerPackage ?? prevLine.rate) ?? 0);
    }

    const discountPercent =
      preserveExistingFinancials && item.discountPercent == null && prevLine
        ? Number(prevLine.discountPercent ?? 0)
        : Number(item.discountPercent) || 0;

    const itemFlatDiscPaise =
      item.discountAmountPaise != null
        ? Math.round(Number(item.discountAmountPaise))
        : toPaiseOptional(item.discountAmount) ?? 0;

    const taxBasis =
      preserveExistingFinancials && !item.taxBasis && prevLine
        ? (prevLine.taxBasis || product.rateTaxBasis || 'exclusive')
        : (item.taxBasis || product.rateTaxBasis || 'exclusive');

    const gstPercent =
      preserveExistingFinancials && item.gstPercent == null && prevLine
        ? Number(prevLine.gstPercent ?? product.gstRate ?? 0)
        : Number(item.gstPercent ?? product.gstRate ?? 0);

    if (!Number.isFinite(ratePaise) || ratePaise < 0) {
      throw new ErpError(400, 'INVALID_RATE', `Purchase rate cannot be negative for ${product.name}`);
    }
    if (!Number.isFinite(gstPercent) || gstPercent < 0 || gstPercent > 100) {
      throw new ErpError(400, 'INVALID_GST_RATE', `GST percentage must be between 0 and 100 for ${product.name}`);
    }
    if (!Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100) {
      throw new ErpError(400, 'INVALID_DISCOUNT', `Discount percentage must be between 0 and 100 for ${product.name}`);
    }

    const lineCost = computePurchaseLineCostPaise({
      ratePaise,
      billedQty: orderedQty,
      freeQty,
      discountPercent,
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
      discountPercent,
      discountAmountPaise: lineCost.discountPaise,
      taxableAmountPaise: lineCost.taxablePaise,
      gstPercent,
      gstAmountPaise: lineCost.gstPaise,
      totalAmount: fromPaise(lineCost.totalPayablePaise),
      totalAmountPaise: lineCost.totalPayablePaise,
      ...(stripOperationalBatchFields
        ? {}
        : {
            batchNumber: item.batchNumber,
            manufactureDate: item.manufactureDate ? new Date(item.manufactureDate) : undefined,
            expiryDate: item.expiryDate ? new Date(item.expiryDate) : undefined,
          }),
      mrpPaise: itemMrpPaise,
    });
  }

  const normalizedOrderDiscPct = Number(orderDiscountPercent) || 0;
  if (!Number.isFinite(normalizedOrderDiscPct) || normalizedOrderDiscPct < 0 || normalizedOrderDiscPct > 100) {
    throw new ErpError(400, 'INVALID_DISCOUNT', 'Order discount percentage must be between 0 and 100');
  }
  const { discountPaise: pctOrderDisc } = applyDiscountPercentPaise(linesTotalPaise, normalizedOrderDiscPct);
  const flatOrderDisc =
    rawOrderDiscPaise != null ? Math.max(0, Math.round(Number(rawOrderDiscPaise))) : toPaiseOptional(orderDiscountAmount) ?? 0;
  const orderDiscountPaise = Math.min(linesTotalPaise, pctOrderDisc + flatOrderDisc);
  const totalExpectedAmountPaise = Math.max(0, linesTotalPaise - orderDiscountPaise);

  return {
    enrichedItems,
    subtotalPaise,
    itemDiscountTotalPaise,
    orderDiscountPercent: normalizedOrderDiscPct,
    orderDiscountPaise,
    gstTotalPaise,
    totalExpectedAmountPaise,
  };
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
  items: PoLineInput[];
  expectedDeliveryDate?: string | Date;
  orderDate?: string | Date;
  notes?: string;
  sourcePoId?: string;
  sourceAction?: 'reorder' | 'clone';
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
    sourcePoId,
    sourceAction,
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

    let resolvedSourcePo: any = null;
    let resolvedSourceAction: 'reorder' | 'clone' | undefined = undefined;
    if (sourcePoId) {
      if (!mongoose.Types.ObjectId.isValid(sourcePoId)) {
        throw new ErpError(400, 'INVALID_SOURCE_PO', 'Invalid sourcePoId');
      }
      resolvedSourcePo = await PurchaseOrder.findById(sourcePoId).session(session);
      if (!resolvedSourcePo) {
        throw new ErpError(404, 'SOURCE_PO_NOT_FOUND', 'Source Purchase Order not found');
      }
      const sourceStatus = normalizePoStatus(resolvedSourcePo.status);
      resolvedSourceAction = sourceAction || (sourceStatus === 'CANCELLED' ? 'reorder' : 'clone');
      if (resolvedSourceAction === 'reorder' && sourceStatus !== 'CANCELLED') {
        throw new ErpError(
          409,
          'PO_REORDER_REQUIRES_CANCELLED',
          `Reorder is only allowed from CANCELLED Purchase Orders (source ${resolvedSourcePo.poNumber} is ${sourceStatus}).`
        );
      }
      if (resolvedSourceAction === 'clone' && !CLONEABLE_PO_STATUSES.has(sourceStatus)) {
        throw new ErpError(
          409,
          'PO_NOT_CLONEABLE',
          `Clone Order is available for approved, in-progress, partially received, and completed POs (source ${resolvedSourcePo.poNumber} is ${sourceStatus}).`
        );
      }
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

    const computed = await normalizePoLinesAndTotals({
      items,
      orderDiscountPercent,
      orderDiscountAmount,
      orderDiscountPaise: rawOrderDiscPaise,
      stripOperationalBatchFields: Boolean(resolvedSourcePo),
      session,
    });

    const poNumber = await nextSequenceNumber('PO', { tenantId, dateScope: 'day', session });

    const [po] = await PurchaseOrder.create(
      [
        {
          tenantId,
          poNumber,
          status: 'DRAFT',
          reconciliationStatus: 'Pending',
          hasUnresolvedDiscrepancies: false,
          companyId: resolvedCompany?._id,
          companyName: resolvedCompany?.name || computed.enrichedItems[0]?.brandName,
          companyDealId: companyDealId && mongoose.Types.ObjectId.isValid(companyDealId) ? companyDealId : undefined,
          supplierId: supplier._id,
          supplierName: supplier.name,
          purchaseType,
          paymentType,
          paymentTermsDays: paymentTermsDays ?? supplier.paymentTermsDays ?? 0,
          supplierInvoiceNumber: resolvedSourcePo ? undefined : supplierInvoiceNumber?.trim(),
          supplierInvoiceDate: resolvedSourcePo ? undefined : supplierInvoiceDate ? new Date(supplierInvoiceDate) : undefined,
          items: computed.enrichedItems,
          subtotalPaise: computed.subtotalPaise,
          itemDiscountTotalPaise: computed.itemDiscountTotalPaise,
          orderDiscountPercent: computed.orderDiscountPercent,
          orderDiscountPaise: computed.orderDiscountPaise,
          gstTotalPaise: computed.gstTotalPaise,
          allocatedExpenseTotalPaise: 0,
          totalExpectedAmount: fromPaise(computed.totalExpectedAmountPaise),
          totalExpectedAmountPaise: computed.totalExpectedAmountPaise,
          totalReceivedAmount: 0,
          totalReceivedAmountPaise: 0,
          confirmedPayablePaise: 0,
          committedAmountPaise: 0,
          supplierReimbursableExpensePaise: 0,
          totalLandedCostPaise: computed.totalExpectedAmountPaise,
          creditNoteAdjustedPaise: 0,
          paidAmount: 0,
          paidAmountPaise: 0,
          balancePaise: 0,
          orderDate: orderDate ? new Date(orderDate) : new Date(),
          expectedDeliveryDate: expectedDeliveryDate ? new Date(expectedDeliveryDate) : undefined,
          notes,
          ...(resolvedSourcePo
            ? {
                sourcePoId: resolvedSourcePo._id,
                sourcePoNumber: resolvedSourcePo.poNumber,
                sourceAction: resolvedSourceAction,
              }
            : {}),
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
          createdBy,
        },
      ],
      { session }
    );

    const auditAction =
      resolvedSourceAction === 'reorder'
        ? 'PO_REORDER'
        : resolvedSourceAction === 'clone'
          ? 'PO_CLONE'
          : 'PO_CREATE';

    await logAudit({
      tenantId,
      action: auditAction,
      userId: createdBy,
      collection: 'purchaseorders',
      documentId: po._id,
      before: null,
      after: po.toObject(),
      ...(resolvedSourcePo
        ? {
            reason: `Created draft PO ${poNumber} via ${resolvedSourceAction} from ${resolvedSourcePo.poNumber}`,
            metadata: {
              sourcePoId: String(resolvedSourcePo._id),
              sourcePoNumber: resolvedSourcePo.poNumber,
              sourceAction: resolvedSourceAction,
            },
          }
        : {}),
      session,
    });

    return { purchaseOrder: po, _idempotent: false };
  });
}

/**
 * Build a sanitized editable Draft PO prefill payload for Reorder (CANCELLED PO) or
 * Clone (completed / approved / partially received PO), comparing previous agreed rates
 * alongside live Product Master purchase rates for financial roles.
 */
export async function buildPoCopyDraft(params: {
  purchaseOrderId: string;
  mode: 'reorder' | 'clone';
  isFinancial: boolean;
}) {
  const { purchaseOrderId, mode, isFinancial } = params;
  const po: any = await PurchaseOrder.findById(purchaseOrderId)
    .populate('supplierId', 'name isActive paymentTermsDays')
    .lean();
  if (!po) {
    throw new ErpError(404, 'PO_NOT_FOUND', 'Purchase order not found');
  }

  const canonicalStatus = normalizePoStatus(po.status);
  if (mode === 'reorder' && canonicalStatus !== 'CANCELLED') {
    throw new ErpError(
      409,
      'PO_REORDER_REQUIRES_CANCELLED',
      `Reorder is only allowed for cancelled Purchase Orders (current status: ${canonicalStatus}).`
    );
  }
  if (mode === 'clone' && !CLONEABLE_PO_STATUSES.has(canonicalStatus)) {
    throw new ErpError(
      409,
      'PO_NOT_CLONEABLE',
      `Clone Order is available for completed, approved, ordered, or partially received Purchase Orders (current status: ${canonicalStatus}).`
    );
  }

  const productIds = [
    ...new Set((po.items || []).map((it: any) => String(it.productId)).filter((id: string) => mongoose.Types.ObjectId.isValid(id))),
  ];
  const products: any[] = productIds.length
    ? await Product.find({ _id: { $in: productIds } })
        .select('name code company companyId brand brandId category packageType packSize unit baseStockUnit unitConversions pricingBasis gstRate gstInclusive rateTaxBasis purchaseRate purchaseRatePaise mrp mrpPaise isActive')
        .lean()
    : [];
  const productMap = new Map<string, any>();
  for (const p of products) productMap.set(String(p._id), p);

  const items = (po.items || []).map((it: any) => {
    const pid = String(it.productId?._id || it.productId || '');
    const prod = productMap.get(pid);
    const orderedPkgs = Number(it.orderedPackages ?? it.orderedQty ?? 0);
    const prevRatePaise =
      it.ratePerPackagePaise != null
        ? Math.round(Number(it.ratePerPackagePaise))
        : it.ratePaise != null
          ? Math.round(Number(it.ratePaise))
          : toPaiseOptional(it.ratePerPackage ?? it.rate) ?? 0;

    const normMaster = prod ? computeNormalizedProductPricing(prod) : null;
    const masterRatePaise = normMaster?.purchaseRatePerPackagePaise ?? null;

    return {
      companyId: it.companyId ? String(it.companyId) : prod?.companyId ? String(prod.companyId) : '',
      brandId: it.brandId ? String(it.brandId) : prod?.brandId ? String(prod.brandId) : '',
      productId: pid,
      productCode: it.productCode || prod?.code || '',
      productName: prod?.name || it.productName || '',
      brandName: it.brandName || prod?.brand || prod?.company || po.companyName || '',
      category: it.category || prod?.category || '',
      packageType: normalizePackageType(it.packageType || prod?.packageType, prod?.unit || prod?.baseStockUnit),
      packSize: Number(it.packSize ?? prod?.packSize ?? 1),
      measurementUnit: it.measurementUnit || prod?.unit || prod?.baseStockUnit || it.unit || 'kg',
      orderedPackages: orderedPkgs,
      freeQty: Number(it.freeQty || 0),
      isProductActive: prod ? prod.isActive !== false : false,
      ...(isFinancial
        ? {
            rate: fromPaise(prevRatePaise),
            ratePerPackage: fromPaise(prevRatePaise),
            ratePerPackagePaise: prevRatePaise,
            gstPercent: Number(it.gstPercent ?? prod?.gstRate ?? 0),
            discountPercent: Number(it.discountPercent ?? 0),
            taxBasis: (it.taxBasis || prod?.rateTaxBasis || 'exclusive') as 'inclusive' | 'exclusive',
            previousRatePerPackage: fromPaise(prevRatePaise),
            previousRatePerPackagePaise: prevRatePaise,
            previousGstPercent: Number(it.gstPercent ?? 0),
            previousDiscountPercent: Number(it.discountPercent ?? 0),
            previousTaxBasis: (it.taxBasis || 'exclusive') as 'inclusive' | 'exclusive',
            currentMasterPurchaseRate: masterRatePaise != null ? fromPaise(masterRatePaise) : null,
            currentMasterPurchaseRatePaise: masterRatePaise,
            currentMasterRateTaxBasis: normMaster?.purchaseTaxBasis || prod?.rateTaxBasis || 'inclusive',
            currentMasterGstPercent: Number(prod?.gstRate ?? 0),
          }
        : {}),
    };
  });

  const supObj = po.supplierId && typeof po.supplierId === 'object' ? po.supplierId : null;
  return {
    sourcePoId: String(po._id),
    sourcePoNumber: po.poNumber,
    sourceStatus: canonicalStatus,
    sourceAction: mode,
    redactedFinancials: !isFinancial,
    supplierId: supObj?._id ? String(supObj._id) : String(po.supplierId || ''),
    supplierName: supObj?.name || po.supplierName || '',
    supplierActive: supObj ? supObj.isActive !== false : true,
    companyId: po.companyId ? String(po.companyId) : '',
    companyName: po.companyName || '',
    companyDealId: isFinancial && po.companyDealId ? String(po.companyDealId) : '',
    purchaseType: po.purchaseType || 'owned',
    paymentType: po.paymentType || 'credit',
    paymentTermsDays: isFinancial ? Number(po.paymentTermsDays ?? supObj?.paymentTermsDays ?? 0) : 0,
    orderDiscountPercent: isFinancial ? Number(po.orderDiscountPercent || 0) : 0,
    orderDate: getIstDateKey(new Date()),
    expectedDeliveryDate: '',
    notes: '',
    items,
  };
}

/**
 * Edit an existing Purchase Order. Full item, quantity, supplier, rate, GST, and discount
 * edits are permitted strictly in DRAFT status; metadata-only updates preserve historical rules.
 */
export async function updateDraftPurchaseOrder(params: {
  tenantId?: string;
  purchaseOrderId: string;
  isFinancial: boolean;
  updatedBy: string;
  body: Record<string, any>;
}) {
  const { tenantId = 'shop', purchaseOrderId, isFinancial, updatedBy, body } = params;

  return withTransaction(async (session) => {
    const po: any = await PurchaseOrder.findById(purchaseOrderId).session(session);
    if (!po) throw new ErpError(404, 'PO_NOT_FOUND', 'Purchase order not found');

    const current = normalizePoStatus(po.status);
    if (current === 'CANCELLED' || current === 'CLOSED') {
      throw new ErpError(409, 'PO_NOT_EDITABLE', `Cannot update a PO in status ${current}`);
    }

    const structuralKeys = [
      'items',
      'supplierId',
      'companyId',
      'companyDealId',
      'purchaseType',
      'paymentType',
      'orderDiscountPercent',
      'orderDiscountAmount',
      'orderDiscountPaise',
      'orderDate',
    ];
    const hasStructuralChanges = structuralKeys.some((k) => body[k] !== undefined);

    if (current !== 'DRAFT') {
      if (hasStructuralChanges) {
        throw new ErpError(
          409,
          'PO_NOT_EDITABLE',
          `Only DRAFT Purchase Orders can edit products, quantities, supplier, rates, GST, or discounts (current status: ${current}).`
        );
      }
      const allowedMetadata = ['expectedDeliveryDate', 'notes', 'supplierInvoiceNumber', 'supplierInvoiceDate', 'paymentTermsDays'];
      const before = po.toObject();
      let changed = false;
      for (const field of allowedMetadata) {
        if (body[field] !== undefined) {
          po[field] =
            field === 'expectedDeliveryDate' || field === 'supplierInvoiceDate'
              ? (body[field] ? new Date(body[field]) : undefined)
              : body[field];
          changed = true;
        }
      }
      if (changed) {
        po.updatedBy = updatedBy;
        await po.save({ session });
        await logAudit({
          tenantId,
          action: 'PO_UPDATE',
          userId: updatedBy,
          collection: 'purchaseorders',
          documentId: po._id,
          before,
          after: po.toObject(),
          session,
        });
      }
      return po;
    }

    // Enforce zero GRN / receipt / invoice side effects on DRAFT before structural edit
    const [grCount, invCount] = await Promise.all([
      GoodsReceipt.countDocuments({ purchaseOrderId: po._id }).session(session),
      SupplierPurchaseInvoice.countDocuments({
        purchaseOrderId: po._id,
        reviewStatus: { $ne: 'REJECTED' },
      }).session(session),
    ]);
    const hasReceivedQty = (po.items || []).some(
      (it: any) => Number(it.receivedPackages ?? it.receivedQty ?? 0) > 0
    );
    if (grCount > 0 || invCount > 0 || hasReceivedQty) {
      throw new ErpError(
        409,
        'PO_HAS_RECEIPTS',
        `Draft PO ${po.poNumber} cannot be edited while linked receipts or supplier invoices exist.`
      );
    }

    if (!isFinancial) {
      const hasRateMutation =
        body.orderDiscountPercent != null && Number(body.orderDiscountPercent) !== Number(po.orderDiscountPercent || 0) ||
        body.orderDiscountAmount != null ||
        body.orderDiscountPaise != null ||
        (Array.isArray(body.items) &&
          body.items.some(
            (it: any) =>
              it.rate != null ||
              it.ratePaise != null ||
              it.ratePerPackage != null ||
              it.ratePerPackagePaise != null ||
              it.discountPercent != null ||
              it.discountAmount != null ||
              it.discountAmountPaise != null
          ));
      if (hasRateMutation) {
        throw new ErpError(
          403,
          'FINANCIAL_ACCESS_REQUIRED',
          'Financial authorization is required to set or modify wholesale purchase rates or discounts.'
        );
      }
    }

    const before = po.toObject();

    if (body.supplierId && String(body.supplierId) !== String(po.supplierId)) {
      const supplier: any = await Supplier.findById(body.supplierId).session(session);
      if (!supplier || supplier.isActive === false) {
        throw new ErpError(404, 'SUPPLIER_NOT_FOUND', 'Supplier not found or inactive');
      }
      po.supplierId = supplier._id;
      po.supplierName = supplier.name;
    }

    if (body.companyId !== undefined) {
      if (body.companyId) {
        const comp: any = await CompanyMaster.findById(body.companyId).session(session);
        if (!comp || comp.isActive === false) {
          throw new ErpError(404, 'COMPANY_NOT_FOUND', 'Company master record not found or inactive');
        }
        po.companyId = comp._id;
        po.companyName = comp.name;
      } else {
        po.companyId = undefined;
      }
    }

    if (body.companyDealId !== undefined) {
      po.companyDealId =
        body.companyDealId && mongoose.Types.ObjectId.isValid(body.companyDealId)
          ? body.companyDealId
          : undefined;
    }
    if (body.purchaseType === 'owned' || body.purchaseType === 'consignment') {
      po.purchaseType = body.purchaseType;
    }
    if (body.paymentType === 'cash' || body.paymentType === 'credit') {
      po.paymentType = body.paymentType;
    }
    if (body.paymentTermsDays !== undefined && isFinancial) {
      po.paymentTermsDays = Math.max(0, Number(body.paymentTermsDays || 0));
    }
    if (body.orderDate !== undefined) {
      po.orderDate = body.orderDate ? new Date(body.orderDate) : new Date();
    }
    if (body.expectedDeliveryDate !== undefined) {
      po.expectedDeliveryDate = body.expectedDeliveryDate ? new Date(body.expectedDeliveryDate) : undefined;
    }
    if (body.notes !== undefined) {
      po.notes = body.notes;
    }

    const incomingItems: PoLineInput[] = Array.isArray(body.items)
      ? body.items
      : (po.items || []).map((it: any) => ({
          _id: it._id ? String(it._id) : undefined,
          companyId: it.companyId ? String(it.companyId) : undefined,
          brandId: it.brandId ? String(it.brandId) : undefined,
          productId: String(it.productId),
          productName: it.productName,
          brandName: it.brandName,
          category: it.category,
          packageType: it.packageType,
          packSize: it.packSize,
          measurementUnit: it.measurementUnit,
          unit: it.unit,
          orderedPackages: it.orderedPackages ?? it.orderedQty,
          orderedQty: it.orderedQty,
          freeQty: it.freeQty,
          ratePerPackagePaise: it.ratePerPackagePaise ?? it.ratePaise,
          taxBasis: it.taxBasis,
          discountPercent: it.discountPercent,
          discountAmountPaise: it.discountAmountPaise,
          gstPercent: it.gstPercent,
          mrpPaise: it.mrpPaise,
        }));

    if (incomingItems.length === 0) {
      throw new ErpError(400, 'ITEMS_REQUIRED', 'Draft Purchase Order must include at least one item.');
    }

    const computed = await normalizePoLinesAndTotals({
      items: incomingItems,
      orderDiscountPercent: isFinancial
        ? (body.orderDiscountPercent !== undefined ? body.orderDiscountPercent : po.orderDiscountPercent || 0)
        : (po.orderDiscountPercent || 0),
      orderDiscountAmount: isFinancial ? body.orderDiscountAmount : undefined,
      orderDiscountPaise: isFinancial ? body.orderDiscountPaise : undefined,
      stripOperationalBatchFields: true,
      existingItems: po.items || [],
      preserveExistingFinancials: !isFinancial,
      session,
    });

    po.items = computed.enrichedItems;
    if (!po.companyId && computed.enrichedItems[0]?.brandName) {
      po.companyName = computed.enrichedItems[0].brandName;
    }
    po.subtotalPaise = computed.subtotalPaise;
    po.itemDiscountTotalPaise = computed.itemDiscountTotalPaise;
    po.orderDiscountPercent = computed.orderDiscountPercent;
    po.orderDiscountPaise = computed.orderDiscountPaise;
    po.gstTotalPaise = computed.gstTotalPaise;
    po.totalExpectedAmount = fromPaise(computed.totalExpectedAmountPaise);
    po.totalExpectedAmountPaise = computed.totalExpectedAmountPaise;
    po.totalLandedCostPaise = computed.totalExpectedAmountPaise;
    po.confirmedPayablePaise = 0;
    po.committedAmountPaise = 0;
    po.balancePaise = 0;
    po.status = 'DRAFT';
    po.reconciliationStatus = 'Pending';
    po.updatedBy = updatedBy;

    await po.save({ session });

    await logAudit({
      tenantId,
      action: 'PO_DRAFT_UPDATE',
      userId: updatedBy,
      collection: 'purchaseorders',
      documentId: po._id,
      before,
      after: po.toObject(),
      reason: `Edited Draft PO ${po.poNumber}`,
      session,
    });

    return po;
  });
}

/** Validate and execute a Purchase Order lifecycle state transition atomically. */
export async function transitionPurchaseOrderStatus(params: {
  tenantId?: string;
  purchaseOrderId: string;
  targetStatus: string;
  reason?: string;
  cancellationReason?: string;
  cancellationExplanation?: string;
  allowCloseShort?: boolean;
  supplierInvoiceNumber?: string;
  supplierInvoiceDate?: string | Date;
  updatedBy: string;
  updatedByName?: string;
}) {
  const target = normalizePoStatus(params.targetStatus);

  return withTransaction(async (session) => {
    const po: any = await PurchaseOrder.findById(params.purchaseOrderId).session(session);
    if (!po) throw new ErpError(404, 'PO_NOT_FOUND', 'Purchase order not found');

    const current = normalizePoStatus(po.status);
    if (current === target) {
      if (target === 'CANCELLED') {
        throw new ErpError(409, 'PO_ALREADY_CANCELLED', `Purchase Order ${po.poNumber} is already cancelled.`);
      }
      return po;
    }
    if (!isValidPoTransition(current, target)) {
      throw new ErpError(
        409,
        'INVALID_PO_TRANSITION',
        `Cannot transition PO ${po.poNumber} from ${current} to ${target}`
      );
    }

    if (target === 'CANCELLED') {
      const reasonVal = String(params.cancellationReason ?? params.reason ?? '').trim();
      if (!PO_CANCELLATION_REASONS.includes(reasonVal as PoCancellationReason)) {
        throw new ErpError(
          400,
          'CANCELLATION_REASON_REQUIRED',
          `Cancellation reason is mandatory and must be selected from: ${PO_CANCELLATION_REASONS.join(', ')}.`
        );
      }
      const explanationVal = String(params.cancellationExplanation ?? '').trim();
      if (reasonVal === 'Other' && !explanationVal) {
        throw new ErpError(
          400,
          'CANCELLATION_EXPLANATION_REQUIRED',
          'Additional explanation is mandatory when cancellation reason is "Other".'
        );
      }

      // Guard 1: Mandatory dependency checks — never cancel if active GRNs, batches,
      // unreversed financial transactions, supplier returns, or open invoices exist.
      const [depReport, pendingInvCount] = await Promise.all([
        inspectPurchaseOrderDependencies(String(po._id), session),
        SupplierPurchaseInvoice.countDocuments({
          purchaseOrderId: po._id,
          reviewStatus: { $in: ['PENDING_REVIEW', 'DISCREPANCY_REVIEW', 'RESOLVED_READY_TO_POST'] },
        }).session(session),
      ]);

      const hasReceivedQty = (po.items || []).some(
        (it: any) =>
          Number(it.receivedPackages ?? it.receivedQty ?? 0) > 0 ||
          Number(it.receivedFreeQty ?? 0) > 0
      );
      if (
        depReport.counts.activeGrns > 0 ||
        hasReceivedQty ||
        Number(po.totalReceivedAmountPaise || 0) > 0
      ) {
        throw new ErpError(
          409,
          'PO_HAS_POSTED_GRN',
          `Cannot cancel PO ${po.poNumber} because posted Goods Receipts (GRNs) exist. Reverse eligible GRNs or record a Supplier Return / credit note instead.`
        );
      }

      if (
        depReport.counts.activePayments > 0 ||
        depReport.counts.activeExpenses > 0 ||
        depReport.counts.supplierReturns > 0 ||
        Number(po.paidAmountPaise || 0) > 0 ||
        Number(po.creditNoteAdjustedPaise || 0) > 0 ||
        Number(po.allocatedExpenseTotalPaise || 0) > 0
      ) {
        throw new ErpError(
          409,
          'PO_HAS_FINANCIAL_TRANSACTIONS',
          `Cannot cancel PO ${po.poNumber} because unreversed supplier payments, supplier returns, or procurement expense transactions exist on this order.`
        );
      }

      if (pendingInvCount > 0) {
        throw new ErpError(
          409,
          'PO_HAS_PENDING_INVOICES',
          `Cannot cancel PO ${po.poNumber} while ${pendingInvCount} submitted supplier invoice(s) remain under review. Reject those invoices first.`
        );
      }

      const before = po.toObject();
      const now = new Date();
      po.status = 'CANCELLED';
      po.cancellationReason = reasonVal;
      po.cancellationExplanation = explanationVal || undefined;
      po.cancelledBy = params.updatedBy;
      if (params.updatedByName) po.cancelledByName = params.updatedByName;
      po.cancelledAt = now;
      po.reconciliationStatus = 'Not Applicable';
      po.hasUnresolvedDiscrepancies = false;
      po.confirmedPayablePaise = 0;
      po.committedAmountPaise = 0;
      po.balancePaise = 0;

      await po.save({ session });

      await logAudit({
        tenantId: params.tenantId || 'shop',
        action: 'PO_CANCELLED',
        userId: params.updatedBy,
        collection: 'purchaseorders',
        documentId: po._id,
        before,
        after: po.toObject(),
        reason: explanationVal ? `${reasonVal} — ${explanationVal}` : reasonVal,
        metadata: {
          poNumber: po.poNumber,
          cancellationReason: reasonVal,
          cancellationExplanation: explanationVal || null,
          cancelledBy: params.updatedBy,
          ...(params.updatedByName ? { cancelledByName: params.updatedByName } : {}),
          cancelledAt: now.toISOString(),
        },
        session,
      });

      return po;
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
    }

    if (params.supplierInvoiceNumber) po.supplierInvoiceNumber = params.supplierInvoiceNumber.trim();
    if (params.supplierInvoiceDate) po.supplierInvoiceDate = new Date(params.supplierInvoiceDate);

    await recalculatePurchaseOrderPayableState(po, session);
    if (isQueryReady(PurchaseOrder, 'find') && isQueryReady(GoodsReceipt, 'find') && isQueryReady(SupplierPayment, 'find')) {
      await recalculateSupplierPayableState(po.supplierId, session);
    }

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
          purchaseOrderId: po._id,
          companyDealId: po.companyDealId,
          ownershipType,
          batchNumber: batchNum,
          manufacturerBatchNumber: batchNum,
          manufactureDate,
          expiryDate,
          purchaseDate: supplierInvoiceDate ? new Date(supplierInvoiceDate) : po.orderDate || new Date(),
          mrpPaise: batchMrpPaise,
          acceptedQtyBase: totalSellableBaseQty,
          freeQtyBase: freeBaseQty,
          damagedQtyBase: damagedBaseQty,
          rejectedQtyBase: rejectedBaseQty,
          purchaseRatePaise: unitBaseCostPaise,
          taxBasis: poItem.taxBasis === 'inclusive' ? 'inclusive' : 'exclusive',
          gstPercent: Number(poItem.gstPercent || 0),
          purchaseDiscountPercent: Number(poItem.discountPercent || 0),
          purchaseDiscountPaise: itemLinePricing.discountPaise,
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
        acceptedPackages: acceptedQty,
        freeAcceptedPackages: freeAcceptedQty,
        acceptedBaseQty: totalSellableBaseQty,
        packageType: poItem.packageType || product.packageType,
        packSize: poItem.packSize ?? product.packSize,
        measurementUnit: poItem.measurementUnit || poItem.unit || product.unit,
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
        purchaseRatePerPackagePaise: ratePaise,
        taxBasis: poItem.taxBasis === 'inclusive' ? 'inclusive' : 'exclusive',
        gstPercent: Number(poItem.gstPercent || 0),
        discountPercent: Number(poItem.discountPercent || 0),
        discountPaise: itemLinePricing.discountPaise,
        hsnCode: poItem.hsnCode || product.hsnCode || undefined,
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

    const receivedProdIds = [...new Set(grItems.map((it) => String(it.productId)))];
    for (const pid of receivedProdIds) {
      await recomputeProductProcurementSync({ productId: pid, session });
    }

    const allReceived = po.items.every((it: any) => (it.receivedQty || 0) >= (it.orderedQty || 0));
    po.status = allReceived ? 'RECEIVED' : 'PARTIALLY_RECEIVED';
    po.receivedDate = new Date();
    const prevRecPaise = po.totalReceivedAmountPaise ?? toPaise(po.totalReceivedAmount || 0);
    const nextRecPaise = prevRecPaise + grCostPaise;
    po.totalReceivedAmountPaise = nextRecPaise;
    po.totalReceivedAmount = fromPaise(nextRecPaise);
    po.confirmedPayablePaise = ownershipType === 'consignment' ? 0 : nextRecPaise;
    if (po.allocatedExpenseTotalPaise != null) {
      po.totalLandedCostPaise = nextRecPaise + (po.allocatedExpenseTotalPaise || 0);
    }
    if (supplierInvoiceNumber) po.supplierInvoiceNumber = supplierInvoiceNumber;
    if (supplierInvoiceDate) po.supplierInvoiceDate = new Date(supplierInvoiceDate);
    if (!po.paymentDueDate && ownershipType === 'owned') {
      const supForTerms: any = await Supplier.findById(po.supplierId).session(session);
      const termsDays = po.paymentTermsDays ?? supForTerms?.paymentTermsDays ?? 0;
      po.paymentDueDate = computeDueDateFromAnchor(po.supplierInvoiceDate || po.receivedDate || po.orderDate, termsDays);
    }
    if (allReceived) {
      po.logisticsStatus = 'grn_completed';
      po.grnCompletedAt = new Date();
    }
    await recalculatePurchaseOrderPayableState(po, session);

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
      if (isQueryReady(GoodsReceipt, 'find') && isQueryReady(SupplierPayment, 'find')) {
        await recalculateSupplierPayableState(po.supplierId, session);
      } else {
        await Supplier.findByIdAndUpdate(
          po.supplierId,
          { $inc: { outstandingPayablePaise: grCostPaise } },
          { session }
        );
      }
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
  payableParty?: 'THIRD_PARTY' | 'SUPPLIER' | 'SELF';
  paymentMethod?: 'Cash' | 'UPI' | 'Bank' | 'Cheque' | 'Credit' | 'Paid by Supplier';
  financialAccountId?: string;
  paymentStatus?: 'paid' | 'unpaid' | 'partial';
  paidAmount?: number | string;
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
    if (normalizePoStatus(po.status) === 'CANCELLED') {
      throw new ErpError(409, 'PO_CANCELLED', `Cannot add expenses to cancelled Purchase Order ${po.poNumber}.`);
    }

    const amountPaise = toPaise(params.amount);
    if (amountPaise < 0) throw new ErpError(400, 'INVALID_EXPENSE_AMOUNT', 'Expense amount must be >= 0');
    const safeAttachment = validateSafeAttachmentInput({ attachmentUrl: params.attachmentUrl });
    const rawPaymentMethod = params.paymentMethod as any;
    const normalizedPaymentMethod =
      rawPaymentMethod === 'Bank Transfer' ? 'Bank' : (rawPaymentMethod || 'Cash');

    const resolvedPayableParty =
      params.payableParty || resolveExpensePayableParty({ paymentMethod: normalizedPaymentMethod });
    if (normalizedPaymentMethod === 'Paid by Supplier' && resolvedPayableParty !== 'SUPPLIER' && !params.payableParty) {
      throw new ErpError(400, 'PAYABLE_PARTY_REQUIRED', 'Specify payableParty classification for Paid by Supplier expense');
    }

    let paidAmountPaise = 0;
    if (params.paidAmount != null) {
      paidAmountPaise = toPaise(params.paidAmount);
      if (paidAmountPaise < 0 || paidAmountPaise > amountPaise) {
        throw new ErpError(400, 'INVALID_PAID_AMOUNT', 'paidAmount must be between 0 and total expense amount');
      }
    } else if (params.paymentStatus === 'unpaid' || normalizedPaymentMethod === 'Credit' || resolvedPayableParty === 'SUPPLIER') {
      paidAmountPaise = 0;
    } else if (params.paymentStatus === 'partial') {
      throw new ErpError(400, 'PARTIAL_AMOUNT_REQUIRED', 'paidAmount is required when paymentStatus is partial');
    } else {
      paidAmountPaise = amountPaise;
    }

    const balancePaise = Math.max(0, amountPaise - paidAmountPaise);
    const derivedPaymentStatus: 'paid' | 'unpaid' | 'partial' =
      balancePaise === 0 ? (amountPaise === 0 ? (params.paymentStatus || 'paid') : 'paid') : paidAmountPaise > 0 ? 'partial' : 'unpaid';

    const expDate = params.expenseDate ? new Date(params.expenseDate) : new Date();
    const initialPayments =
      paidAmountPaise > 0 && ['Cash', 'UPI', 'Bank', 'Cheque'].includes(normalizedPaymentMethod)
        ? [
            {
              paymentEntryId: cleanKey ? `${cleanKey}:init` : `EXP-PAY-INIT-${Date.now()}`,
              amountPaise: paidAmountPaise,
              amount: fromPaise(paidAmountPaise),
              method: normalizedPaymentMethod,
              ...(params.financialAccountId ? { financialAccountId: params.financialAccountId } : {}),
              referenceNumber: params.referenceNumber,
              paidAt: expDate,
              paidBy: params.createdBy,
              notes: params.notes,
              status: 'POSTED',
            },
          ]
        : [];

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
          payableParty: resolvedPayableParty,
          amountPaise,
          amount: fromPaise(amountPaise),
          paidAmountPaise,
          balancePaise,
          expenseDate: expDate,
          paymentMethod: normalizedPaymentMethod,
          ...(params.financialAccountId ? { financialAccountId: params.financialAccountId } : {}),
          paymentStatus: derivedPaymentStatus,
          expensePayments: initialPayments,
          referenceNumber: params.referenceNumber,
          paidBy: params.paidBy,
          notes: params.notes,
          vehicleDetails: safeVehicleDetails,
          attachmentUrl: safeAttachment.attachmentUrl,
          status: 'ACTIVE',
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
          createdBy: params.createdBy,
        },
      ],
      { session }
    );

    if (
      initialPayments.length > 0 &&
      paidAmountPaise > 0 &&
      ['Cash', 'UPI', 'Bank'].includes(normalizedPaymentMethod)
    ) {
      await postFinancialTransaction(
        {
          tenantId: params.tenantId || 'shop',
          transactionDate: expDate,
          postingDate: new Date(),
          sourceModule: 'PROCUREMENT_EXPENSE',
          sourceId: String(expense._id),
          sourceNumber: `${po.poNumber} (${params.category})`,
          sourceEventKey: initialPayments[0].paymentEntryId,
          financialAccountId: params.financialAccountId,
          direction: 'MONEY_OUT',
          amountPaise: paidAmountPaise,
          paymentMethod: normalizedPaymentMethod as 'Cash' | 'UPI' | 'Bank',
          referenceNumber: params.referenceNumber,
          counterpartyType: resolvedPayableParty === 'SUPPLIER' ? 'SUPPLIER' : 'TRANSPORTER_OR_VENDOR',
          counterpartyId: resolvedPayableParty === 'SUPPLIER' ? String(po.supplierId) : undefined,
          counterpartyName:
            params.paidBy ||
            safeVehicleDetails?.driverName ||
            (resolvedPayableParty === 'SUPPLIER' ? po.supplierName : 'Logistics / Transport'),
          notes: params.notes || `${po.poNumber} ${params.category} expense payment`,
          recordedBy: params.createdBy,
          verifiedBy: params.createdBy,
        },
        session
      );
    }

    if (resolvedPayableParty === 'SUPPLIER') {
      await recalculatePurchaseOrderPayableState(po, session);
      await recalculateSupplierPayableState(po.supplierId, session);
    }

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
    if (normalizePoStatus(po.status) === 'CANCELLED') {
      throw new ErpError(409, 'PO_CANCELLED', `Cannot allocate expenses on cancelled Purchase Order ${po.poNumber}.`);
    }

    const grs: any[] = await GoodsReceipt.find({ purchaseOrderId: po._id, status: { $nin: ['REVERSED', 'VOIDED'] } }).session(session);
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

    const expFilter: any = { purchaseOrderId: po._id, status: { $ne: 'REVERSED' } };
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

    const allocatedProductIds = new Set<string>();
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
      allocatedProductIds.add(String(b.productId));

      batchAllocResults.push({
        batchId: b._id,
        batchNumber: b.batchNumber,
        allocatedExpensePaise: addExpensePaise,
        totalAllocatedExpensePaise: totalExpForBatch,
        newLandedCostPerUnitPaise: newLandedUnitPaise,
      });
    }

    // Recompute canonical chronological procurement snapshot (respects newer GRNs & updates latest landed cost; never touches historical sold Invoice COGS)
    for (const pid of allocatedProductIds) {
      await recomputeProductProcurementSync({ productId: pid, session });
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
 * Record supplier payment with multi-PO / partial / FIFO / advance allocation inside an atomic transaction.
 * Delegates to canonical `recordSupplierPaymentCanonical` so PO-level & Supplier-level share one engine.
 */
export async function recordSupplierPayment(params: Parameters<typeof recordSupplierPaymentCanonical>[0]) {
  return recordSupplierPaymentCanonical(params);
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
    if (normalizePoStatus(po.status) === 'CANCELLED') {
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
