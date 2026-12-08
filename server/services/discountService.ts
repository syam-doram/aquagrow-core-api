import mongoose from 'mongoose';
import { Batch, Invoice, Product } from '../db.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { DiscountSettings } from '../models/discountSettings.js';
import { DiscountApprovalRequest } from '../models/discountApprovalRequest.js';
import { AuditLog, logAudit } from '../utils/auditLog.js';
import { applyDiscountPercentPaise, fromPaise, toPaiseOptional } from '../utils/money.js';
import { computeBaseUnitsPerPackage, isPackageContainerUnit } from '../utils/packageConversion.js';
import { normaliseQuantity } from '../utils/unitConversion.js';
import { isFinancialAuthorized } from '../utils/serializer.js';
import {
  BillingLineDiscountInput,
  CalculatedBillingSummary,
  OverallBillDiscountInput,
  calculateBillingTotalsAndDiscounts,
  computeAccountingInvoiceProfit,
  computeAllocationsCostExclGst,
  computeDraftFingerprint,
} from './billingPricingEngine.js';
import { ErpError } from './erpErrors.js';
import { nextSequenceNumber, parseIstDateRange } from './sequenceService.js';

export interface ResolvedCallerDiscountLimits {
  discountEnabled: boolean;
  cashDiscountLimitPercent: number;
  creditDiscountLimitPercent: number;
  maxDiscountAmountPerInvoicePaise: number;
  requireAdminApprovalAboveLimit: boolean;
  preventUnauthorizedBelowCost: boolean;
  mandatoryDiscountReason: boolean;
  minProfitMarginPercent: number | null;
  restrictedProductIds: string[];
  restrictedCategories: string[];
  hasStaffOverride: boolean;
}

export async function getEffectiveDiscountSettings(tenantId = 'shop'): Promise<any> {
  const isMocked = Boolean((DiscountSettings.findOne as any)?.mock);
  if (mongoose.connection.readyState === 1 || isMocked) {
    const existing = await DiscountSettings.findOne({ tenantId }).lean();
    if (existing) return existing;
  }
  return {
    tenantId,
    enableStaffAdditionalDiscount: true,
    cashDiscountLimitPercent: 3,
    creditDiscountLimitPercent: 1,
    maxDiscountAmountPerInvoicePaise: 50000,
    requireAdminApprovalAboveLimit: true,
    preventUnauthorizedBelowCost: true,
    mandatoryDiscountReason: true,
    minProfitMarginPercent: null,
    staffOverrides: [],
    restrictedProductIds: [],
    restrictedCategories: [],
    isDefaultFallback: true,
  };
}

export function resolveCallerDiscountLimits(
  settings: any,
  userId?: string
): ResolvedCallerDiscountLimits {
  const overrides = Array.isArray(settings?.staffOverrides) ? settings.staffOverrides : [];
  const staffOv = userId
    ? overrides.find((o: any) => String(o.userId) === String(userId))
    : undefined;

  const globalEnabled = settings?.enableStaffAdditionalDiscount !== false;
  const discountEnabled = globalEnabled && (staffOv ? staffOv.discountEnabled !== false : true);

  return {
    discountEnabled,
    cashDiscountLimitPercent:
      staffOv?.cashDiscountLimitPercent != null
        ? Number(staffOv.cashDiscountLimitPercent)
        : Number(settings?.cashDiscountLimitPercent ?? 3),
    creditDiscountLimitPercent:
      staffOv?.creditDiscountLimitPercent != null
        ? Number(staffOv.creditDiscountLimitPercent)
        : Number(settings?.creditDiscountLimitPercent ?? 1),
    maxDiscountAmountPerInvoicePaise:
      staffOv?.maxDiscountAmountPerInvoicePaise != null
        ? Number(staffOv.maxDiscountAmountPerInvoicePaise)
        : Number(settings?.maxDiscountAmountPerInvoicePaise ?? 50000),
    requireAdminApprovalAboveLimit: settings?.requireAdminApprovalAboveLimit !== false,
    preventUnauthorizedBelowCost: settings?.preventUnauthorizedBelowCost !== false,
    mandatoryDiscountReason: settings?.mandatoryDiscountReason !== false,
    minProfitMarginPercent:
      settings?.minProfitMarginPercent != null ? Number(settings.minProfitMarginPercent) : null,
    restrictedProductIds: (settings?.restrictedProductIds || []).map((id: any) => String(id)),
    restrictedCategories: (settings?.restrictedCategories || []).map((c: any) => String(c).toLowerCase()),
    hasStaffOverride: Boolean(staffOv),
  };
}

export async function simulateBatchAllocationsFEFO(
  product: any,
  baseQty: number,
  preferredBatchId?: string
): Promise<{
  allocations: Array<{ batchId?: any; batchNumber?: string; quantity: number; unitCostPaise?: number; purchaseRatePaise?: number }>;
  batchCostLookup: Map<string, { purchaseRatePaise?: number; landedCostPaise?: number; gstPercent?: number; taxBasis?: string }>;
}> {
  const batchCostLookup = new Map<
    string,
    { purchaseRatePaise?: number; landedCostPaise?: number; gstPercent?: number; taxBasis?: string }
  >();

  if (mongoose.connection.readyState !== 1 && !(Batch.find as any)?.mock) {
    return { allocations: [], batchCostLookup };
  }

  if (!product.batchTracking) {
    const batches: any[] = await Batch.find({
      productId: product._id,
      status: 'active',
      availableQuantity: { $gt: 0 },
    })
      .sort({ expiryDate: 1, createdAt: 1 })
      .lean();
    if (batches.length === 0) return { allocations: [], batchCostLookup };
    const allocations: any[] = [];
    let rem = baseQty;
    for (const b of batches) {
      batchCostLookup.set(String(b._id), {
        purchaseRatePaise: b.purchaseRatePaise,
        landedCostPaise: b.landedCostPaise,
        gstPercent: b.gstPercent,
        taxBasis: b.taxBasis,
      });
      if (rem <= 0) break;
      const avail = Number(b.availableQuantity ?? b.quantity ?? 0);
      if (avail <= 0) continue;
      const take = Math.min(rem, avail);
      allocations.push({
        batchId: b._id,
        batchNumber: b.batchNumber,
        quantity: take,
        unitCostPaise: b.landedCostPaise ?? b.unitCostPaise ?? b.purchaseRatePaise ?? 0,
        purchaseRatePaise: b.purchaseRatePaise,
      });
      rem = Math.round((rem - take) * 1_000_000) / 1_000_000;
    }
    return { allocations, batchCostLookup };
  }

  const now = new Date();
  const nonExpiredBatches: any[] = await Batch.find({
    productId: product._id,
    status: 'active',
    availableQuantity: { $gt: 0 },
    $or: [{ expiryDate: { $gt: now } }, { expiryDate: null }, { expiryDate: { $exists: false } }],
  })
    .sort({ expiryDate: 1, createdAt: 1 })
    .lean();

  let ordered = nonExpiredBatches;
  if (preferredBatchId) {
    const idx = nonExpiredBatches.findIndex((b) => String(b._id) === String(preferredBatchId));
    if (idx > 0) {
      ordered = [nonExpiredBatches[idx], ...nonExpiredBatches.slice(0, idx), ...nonExpiredBatches.slice(idx + 1)];
    }
  }

  const withExp = ordered.filter((b) => b.expiryDate != null);
  const noExp = ordered.filter((b) => b.expiryDate == null);
  ordered = preferredBatchId
    ? ordered
    : [...withExp.sort((a, b) => new Date(a.expiryDate).getTime() - new Date(b.expiryDate).getTime()), ...noExp];

  const allocations: any[] = [];
  let remaining = baseQty;
  for (const b of ordered) {
    batchCostLookup.set(String(b._id), {
      purchaseRatePaise: b.purchaseRatePaise,
      landedCostPaise: b.landedCostPaise,
      gstPercent: b.gstPercent,
      taxBasis: b.taxBasis,
    });
    if (remaining <= 0) break;
    const avail = Number(b.availableQuantity ?? b.quantity ?? 0);
    if (avail <= 0) continue;
    const take = Math.min(remaining, avail);
    allocations.push({
      batchId: b._id,
      batchNumber: b.batchNumber,
      quantity: take,
      unitCostPaise: b.landedCostPaise ?? b.unitCostPaise ?? b.purchaseRatePaise ?? 0,
      purchaseRatePaise: b.purchaseRatePaise,
    });
    remaining = Math.round((remaining - take) * 1_000_000) / 1_000_000;
  }
  return { allocations, batchCostLookup };
}

export function evaluateDiscountGovernance(params: {
  summary: CalculatedBillingSummary;
  limits: ResolvedCallerDiscountLimits;
  profitInfo: ReturnType<typeof computeAccountingInvoiceProfit>;
  discountReason?: string;
}) {
  const { summary, limits, profitInfo, discountReason } = params;
  const maxPct =
    summary.billingMode === 'credit' ? limits.creditDiscountLimitPercent : limits.cashDiscountLimitPercent;
  const percentCapPaise = limits.discountEnabled
    ? applyDiscountPercentPaise(summary.originalSubtotalPaise, maxPct).discountPaise
    : 0;
  const invoiceCapPaise = limits.discountEnabled
    ? Math.max(0, Math.round(limits.maxDiscountAmountPerInvoicePaise))
    : 0;
  const effectiveCapPaise = limits.discountEnabled ? Math.min(percentCapPaise, invoiceCapPaise) : 0;

  const exceededReasons: string[] = [];
  const requestedDiscountPaise = summary.discountTotalPaise;

  if (requestedDiscountPaise > 0) {
    if (!limits.discountEnabled) {
      exceededReasons.push('STAFF_DISCOUNT_DISABLED');
    }
    const restrictedSet = new Set(limits.restrictedProductIds);
    const restrictedCatSet = new Set(limits.restrictedCategories);
    const hitRestriction = summary.lines.some(
      (l) =>
        l.totalDiscountPaise > 0 &&
        (restrictedSet.has(l.productId) || restrictedCatSet.has(String(l.product?.category || '').toLowerCase()))
    );
    if (hitRestriction) {
      exceededReasons.push('RESTRICTED_PRODUCT_OR_CATEGORY');
    }
    if (requestedDiscountPaise > percentCapPaise && limits.discountEnabled) {
      exceededReasons.push(
        summary.billingMode === 'credit' ? 'CREDIT_PERCENT_LIMIT_EXCEEDED' : 'CASH_PERCENT_LIMIT_EXCEEDED'
      );
    }
    if (requestedDiscountPaise > invoiceCapPaise && limits.discountEnabled) {
      exceededReasons.push('INVOICE_CAP_500_EXCEEDED');
    }
    if (profitInfo.hasMissingCostBatches) {
      exceededReasons.push('MISSING_BATCH_COST_REQUIRES_APPROVAL');
    }
    if (limits.preventUnauthorizedBelowCost && profitInfo.belowCost) {
      exceededReasons.push('BELOW_COST_DISCOUNT_NOT_ALLOWED');
    }
    if (
      limits.minProfitMarginPercent != null &&
      !profitInfo.hasMissingCostBatches &&
      profitInfo.postDiscountMarginPercent < limits.minProfitMarginPercent
    ) {
      exceededReasons.push('BELOW_MIN_PROFIT_MARGIN');
    }
  }

  const missingReason = Boolean(
    limits.mandatoryDiscountReason && requestedDiscountPaise > 0 && !String(discountReason || '').trim()
  );

  const uniqueReasons = [...new Set(exceededReasons)];
  const requiresFinancialAdminApproval =
    uniqueReasons.includes('MISSING_BATCH_COST_REQUIRES_APPROVAL') ||
    uniqueReasons.includes('BELOW_COST_DISCOUNT_NOT_ALLOWED') ||
    uniqueReasons.includes('BELOW_MIN_PROFIT_MARGIN');

  return {
    discountEnabled: limits.discountEnabled,
    maxPercent: maxPct,
    percentCapPaise,
    invoiceCapPaise,
    effectiveCapPaise,
    requestedDiscountPaise,
    exceededReasons: uniqueReasons,
    withinStandardLimit: uniqueReasons.length === 0,
    requiresFinancialAdminApproval,
    missingReason,
  };
}

/** Dry-run preview for Staff & Admin billing screens + Approval Queue request validation. */
export async function previewBillingDraft(params: {
  tenantId?: string;
  userId: string;
  userRole?: string;
  canOverrideDiscount?: boolean;
  billingMode?: 'cash' | 'credit';
  customerType?: 'shop_farmer' | 'walk_in';
  farmerId?: string;
  items: BillingLineDiscountInput[];
  overallDiscount?: OverallBillDiscountInput;
  discountReason?: string;
  discountApprovalId?: string;
}) {
  const {
    tenantId = 'shop',
    userId,
    userRole,
    canOverrideDiscount = false,
    billingMode = 'cash',
    customerType = 'shop_farmer',
    farmerId,
    items,
    overallDiscount,
    discountReason,
    discountApprovalId,
  } = params;

  if (!Array.isArray(items) || items.length === 0) {
    throw new ErpError(400, 'EMPTY_CART', 'Add at least one product to preview billing.');
  }

  const prodIds = [...new Set(items.map((i) => String(i.productId)))];
  const prods: any[] = await Product.find({ _id: { $in: prodIds } }).lean();
  const prodMap = new Map<string, any>(prods.map((p) => [String(p._id), p]));

  const preparedItems: Array<{
    product: any;
    unit: string;
    quantity: number;
    baseQuantity: number;
    discount: BillingLineDiscountInput;
    simAllocations: any[];
    batchCostLookup: Map<string, any>;
  }> = [];

  for (const item of items) {
    const prod = prodMap.get(String(item.productId));
    if (!prod || prod.isActive === false) {
      throw new ErpError(404, 'PRODUCT_NOT_FOUND', `Product ${item.productId} not found.`);
    }
    const qty = Number(item.quantity);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new ErpError(400, 'INVALID_QUANTITY', `Quantity for "${prod.name}" must be positive.`);
    }
    const effUnit =
      item.unit ||
      (prod.pricingBasis === 'per_package' || prod.packageType
        ? prod.packageType || prod.baseStockUnit
        : prod.baseStockUnit);

    const baseUnitsPerPackage = computeBaseUnitsPerPackage(prod);
    if (!prod.allowLooseSale) {
      const requestedIsPackage = isPackageContainerUnit(effUnit, prod.packageType);
      const isSingleUnitProduct =
        effUnit.trim().toLowerCase() === String(prod.baseStockUnit || '').trim().toLowerCase() &&
        Math.abs(baseUnitsPerPackage - 1) < 1e-6;
      if (!Number.isInteger(qty)) {
        throw new ErpError(422, 'LOOSE_SALE_DISABLED', `"${prod.name}" is sealed-pack only.`);
      }
      if (!requestedIsPackage && !isSingleUnitProduct) {
        throw new ErpError(422, 'LOOSE_SALE_DISABLED', `"${prod.name}" must be billed in packages.`);
      }
    }

    const baseQty = isPackageContainerUnit(effUnit, prod.packageType)
      ? Math.round(qty * baseUnitsPerPackage * 1_000_000) / 1_000_000
      : normaliseQuantity(qty, effUnit, prod.packSize ?? undefined, prod.baseStockUnit, prod.unitConversions);
    const sim = await simulateBatchAllocationsFEFO(prod, baseQty, item.batchId);

    preparedItems.push({
      product: prod,
      unit: effUnit,
      quantity: qty,
      baseQuantity: baseQty,
      discount: item,
      simAllocations: sim.allocations,
      batchCostLookup: sim.batchCostLookup,
    });
  }

  const summary = calculateBillingTotalsAndDiscounts({
    billingMode,
    items: preparedItems.map((p) => ({
      product: p.product,
      unit: p.unit,
      quantity: p.quantity,
      baseQuantity: p.baseQuantity,
      discount: p.discount,
    })),
    overallDiscount,
  });

  const lineCosts = preparedItems.map((p, idx) => {
    const line = summary.lines[idx];
    return computeAllocationsCostExclGst({
      allocations: p.simAllocations,
      batchCostLookup: p.batchCostLookup,
      gstPercent: line.gstPercent,
      taxClassificationStatus: p.product.taxClassificationStatus,
      fallbackUnitCostPaise: p.product.landedCostPerUnitPaise ?? p.product.purchaseRatePaise ?? 0,
      totalBaseQuantity: line.baseQuantity,
    });
  });

  const profitInfo = computeAccountingInvoiceProfit({ summary, lineCosts });
  const settings = await getEffectiveDiscountSettings(tenantId);
  const limits = resolveCallerDiscountLimits(settings, userId);
  const governance = evaluateDiscountGovernance({
    summary,
    limits,
    profitInfo,
    discountReason,
  });

  const draftFingerprint = computeDraftFingerprint({
    billingMode,
    customerType,
    farmerId,
    lines: summary.lines,
    overallDiscountMode: summary.overallDiscountMode,
    overallDiscountValue: summary.overallDiscountValue,
    totalDiscountPaise: summary.discountTotalPaise,
  });

  let approvalMatch: any = null;
  if (discountApprovalId && mongoose.Types.ObjectId.isValid(String(discountApprovalId))) {
    const appDoc: any = await DiscountApprovalRequest.findById(discountApprovalId).lean();
    if (appDoc) {
      approvalMatch = {
        _id: String(appDoc._id),
        requestNumber: appDoc.requestNumber,
        status: appDoc.status,
        matchesDraft: appDoc.draftFingerprint === draftFingerprint,
        isUsable: appDoc.status === 'APPROVED' && appDoc.draftFingerprint === draftFingerprint && String(appDoc.staffId) === String(userId),
        rejectionReason: appDoc.rejectionReason,
      };
    }
  }

  const financialAuthorized = isFinancialAuthorized(userRole);
  const canAutoPassProfit = !governance.requiresFinancialAdminApproval || financialAuthorized;
  const requiresAdminApproval =
    summary.discountTotalPaise > 0 &&
    (!governance.withinStandardLimit || !canAutoPassProfit) &&
    !(canOverrideDiscount && canAutoPassProfit);

  return {
    billingMode,
    draftFingerprint,
    originalTaxablePaise: summary.originalTaxablePaise,
    originalGstPaise: summary.originalGstPaise,
    originalSubtotalPaise: summary.originalSubtotalPaise,
    productDiscountTotalPaise: summary.productDiscountTotalPaise,
    overallDiscountMode: summary.overallDiscountMode,
    overallDiscountValue: summary.overallDiscountValue,
    overallDiscountPaise: summary.overallDiscountPaise,
    discountTotalPaise: summary.discountTotalPaise,
    additionalDiscountPercent: summary.additionalDiscountPercent,
    subtotalPaise: summary.subtotalPaise,
    gstTotalPaise: summary.gstTotalPaise,
    totalAmountPaise: summary.totalAmountPaise,
    lines: summary.lines.map((l, idx) => ({
      productId: l.productId,
      productName: l.product.name,
      productCode: l.product.code,
      category: l.product.category,
      hsnCode: l.product.hsnCode,
      packageType: l.product.packageType,
      packSize: l.product.packSize,
      unit: l.unit,
      quantity: l.quantity,
      baseQuantity: l.baseQuantity,
      mrpPerPackagePaise: l.mrpPerPackagePaise,
      approvedRatePaise: l.approvedRatePaise,
      sellingTaxBasis: l.sellingTaxBasis,
      gstInclusive: l.gstInclusive,
      gstPercent: l.gstPercent,
      originalRatePaise: l.originalRatePaise,
      originalTotalPaise: l.originalTotalPaise,
      productDiscountMode: l.productDiscountMode,
      productDiscountValue: l.productDiscountValue,
      productDiscountPaise: l.productDiscountPaise,
      allocatedBillDiscountPaise: l.allocatedBillDiscountPaise,
      totalDiscountPaise: l.totalDiscountPaise,
      effectiveDiscountPercent: l.effectiveDiscountPercent,
      finalUnitPricePaise: l.finalUnitPricePaise,
      taxableAmountPaise: l.taxableAmountPaise,
      gstAmountPaise: l.gstAmountPaise,
      totalPaise: l.totalPaise,
      ...(financialAuthorized
        ? {
            costExclGstSnapshotPaise: lineCosts[idx].costExclGstPaise,
            hasMissingCostSnapshot: lineCosts[idx].hasMissingCost,
          }
        : {}),
    })),
    discountGovernance: {
      discountEnabled: governance.discountEnabled,
      maxPercent: governance.maxPercent,
      percentCapPaise: governance.percentCapPaise,
      invoiceCapPaise: governance.invoiceCapPaise,
      effectiveCapPaise: governance.effectiveCapPaise,
      requestedDiscountPaise: governance.requestedDiscountPaise,
      exceededReasons: governance.exceededReasons,
      withinStandardLimit: governance.withinStandardLimit,
      requiresAdminApproval,
      requiresFinancialAdminApproval: governance.requiresFinancialAdminApproval,
      missingReason: governance.missingReason,
      mandatoryDiscountReason: limits.mandatoryDiscountReason,
      approvalMatch,
      ...(financialAuthorized
        ? {
            totalCostExclGstPaise: profitInfo.totalCostExclGstPaise,
            hasMissingCostBatches: profitInfo.hasMissingCostBatches,
            preDiscountProfitPaise: profitInfo.preDiscountProfitPaise,
            postDiscountProfitPaise: profitInfo.postDiscountProfitPaise,
            postDiscountMarginPercent: profitInfo.postDiscountMarginPercent,
            belowCost: profitInfo.belowCost,
          }
        : {}),
    },
    _internal: {
      summary,
      lineCosts,
      profitInfo,
      governance,
      preparedItems,
      requiresAdminApproval,
    },
  };
}

export function serializeDiscountApproval(doc: any, userRole?: string): any {
  if (!doc) return null;
  const plain = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  const reasons = Array.isArray(plain.exceededReasons) ? plain.exceededReasons : [];
  plain.requiresFinancialAdminApproval = Boolean(
    plain.belowCostWarning ||
      plain.hasMissingBatchCost ||
      plain.belowMinMarginWarning ||
      reasons.some(
        (r: string) =>
          r === 'MISSING_BATCH_COST_REQUIRES_APPROVAL' ||
          r === 'BELOW_COST_DISCOUNT_NOT_ALLOWED' ||
          r === 'BELOW_MIN_PROFIT_MARGIN'
      )
  );
  if (!isFinancialAuthorized(userRole)) {
    delete plain.estimatedCostExclGstPaise;
    delete plain.hasMissingBatchCost;
    delete plain.expectedProfitBeforeDiscountPaise;
    delete plain.expectedProfitAfterDiscountPaise;
    delete plain.expectedMarginAfterDiscountPercent;
    delete plain.belowCostWarning;
    delete plain.belowMinMarginWarning;
    if (Array.isArray(plain.items)) {
      plain.items = plain.items.map((it: any) => {
        const clean = { ...it };
        delete clean.costExclGstSnapshotPaise;
        delete clean.hasMissingCostSnapshot;
        return clean;
      });
    }
  }
  return plain;
}

export async function createDiscountApprovalRequest(params: {
  tenantId?: string;
  userId: string;
  userName: string;
  userRole?: string;
  billingMode?: 'cash' | 'credit';
  customerType?: 'shop_farmer' | 'walk_in';
  farmerId?: string;
  walkInCustomer?: { name?: string; phoneNumber?: string };
  items: BillingLineDiscountInput[];
  overallDiscount?: OverallBillDiscountInput;
  discountReason: string;
}) {
  const {
    tenantId = 'shop',
    userId,
    userName,
    userRole,
    billingMode = 'cash',
    customerType = 'shop_farmer',
    farmerId,
    walkInCustomer,
    items,
    overallDiscount,
    discountReason,
  } = params;

  const cleanReason = String(discountReason || '').trim();
  if (!cleanReason) {
    throw new ErpError(400, 'DISCOUNT_REASON_REQUIRED', 'Discount reason is required when requesting Admin approval.');
  }

  const preview = await previewBillingDraft({
    tenantId,
    userId,
    userRole,
    canOverrideDiscount: false,
    billingMode,
    customerType,
    farmerId,
    items,
    overallDiscount,
    discountReason: cleanReason,
  });

  if (preview.discountTotalPaise <= 0) {
    throw new ErpError(400, 'NO_DISCOUNT_REQUESTED', 'Enter an additional discount before requesting Admin approval.');
  }

  let customerName = walkInCustomer?.name?.trim() || 'Walk-in Customer';
  let customerPhone = walkInCustomer?.phoneNumber?.trim() || '';
  let farmerCode = '';
  if (customerType === 'shop_farmer' && farmerId) {
    const f: any = await ShopFarmer.findById(farmerId).select('name phoneNumber farmerCode').lean();
    if (!f) throw new ErpError(404, 'FARMER_NOT_FOUND', 'Farmer not found.');
    customerName = f.name;
    customerPhone = f.phoneNumber || '';
    farmerCode = f.farmerCode || '';
  }

  const requestNumber = await nextSequenceNumber('DAP', { tenantId, dateScope: 'day' });
  const { summary, lineCosts, profitInfo, governance } = preview._internal;

  const doc = await DiscountApprovalRequest.create({
    tenantId,
    requestNumber,
    status: 'PENDING',
    draftFingerprint: preview.draftFingerprint,
    billingMode,
    customerType,
    farmerId: customerType === 'walk_in' ? 'WALK_IN' : String(farmerId || ''),
    customerName,
    customerPhone,
    farmerCode,
    staffId: userId,
    staffName: userName,
    staffRole: userRole,
    items: summary.lines.map((l, idx) => ({
      productId: l.product._id,
      productName: l.product.name,
      productCode: l.product.code,
      category: l.product.category,
      hsnCode: l.product.hsnCode,
      packageType: l.product.packageType,
      packSize: l.product.packSize,
      unit: l.unit,
      quantity: l.quantity,
      baseQuantity: l.baseQuantity,
      gstPercent: l.gstPercent,
      gstInclusive: l.gstInclusive,
      sellingTaxBasis: l.sellingTaxBasis,
      approvedRatePaise: l.approvedRatePaise,
      originalLineTotalPaise: l.originalTotalPaise,
      discountMode: l.productDiscountMode,
      discountValue: l.productDiscountValue,
      productDiscountPaise: l.productDiscountPaise,
      allocatedBillDiscountPaise: l.allocatedBillDiscountPaise,
      finalLineTotalPaise: l.totalPaise,
      taxableAmountPaise: l.taxableAmountPaise,
      gstAmountPaise: l.gstAmountPaise,
      costExclGstSnapshotPaise: lineCosts[idx].costExclGstPaise,
      hasMissingCostSnapshot: lineCosts[idx].hasMissingCost,
    })),
    overallDiscountMode: summary.overallDiscountMode,
    overallDiscountValue: summary.overallDiscountValue,
    originalSubtotalPaise: summary.originalSubtotalPaise,
    productDiscountTotalPaise: summary.productDiscountTotalPaise,
    overallDiscountPaise: summary.overallDiscountPaise,
    totalAdditionalDiscountPaise: summary.discountTotalPaise,
    additionalDiscountPercent: summary.additionalDiscountPercent,
    finalTaxablePaise: summary.subtotalPaise,
    finalGstPaise: summary.gstTotalPaise,
    finalPayablePaise: summary.totalAmountPaise,
    discountReason: cleanReason,
    exceededReasons: governance.exceededReasons,
    permittedLimitSummary: {
      discountEnabled: governance.discountEnabled,
      maxPercent: governance.maxPercent,
      percentCapPaise: governance.percentCapPaise,
      invoiceCapPaise: governance.invoiceCapPaise,
      effectiveCapPaise: governance.effectiveCapPaise,
      requestedDiscountPaise: governance.requestedDiscountPaise,
    },
    estimatedCostExclGstPaise: profitInfo.totalCostExclGstPaise,
    hasMissingBatchCost: profitInfo.hasMissingCostBatches,
    expectedProfitBeforeDiscountPaise: profitInfo.preDiscountProfitPaise,
    expectedProfitAfterDiscountPaise: profitInfo.postDiscountProfitPaise,
    expectedMarginAfterDiscountPercent: profitInfo.postDiscountMarginPercent,
    belowCostWarning: profitInfo.belowCost,
    belowMinMarginWarning: governance.exceededReasons.includes('BELOW_MIN_PROFIT_MARGIN'),
  });

  await logAudit({
    tenantId,
    action: 'DISCOUNT_APPROVAL_REQUEST',
    userId,
    collection: 'discountapprovalrequests',
    documentId: doc._id,
    before: null,
    after: {
      requestNumber: doc.requestNumber,
      billingMode,
      customerName,
      originalSubtotalPaise: doc.originalSubtotalPaise,
      totalAdditionalDiscountPaise: doc.totalAdditionalDiscountPaise,
      exceededReasons: doc.exceededReasons,
      discountReason: cleanReason,
    },
  });

  return serializeDiscountApproval(doc, userRole);
}

export async function updateDiscountSettings(params: {
  tenantId?: string;
  body: any;
  userId: string;
  userName: string;
}) {
  const { tenantId = 'shop', body, userId, userName } = params;
  const before = await getEffectiveDiscountSettings(tenantId);

  const cashLim = body.cashDiscountLimitPercent != null ? Number(body.cashDiscountLimitPercent) : Number(before.cashDiscountLimitPercent ?? 3);
  const creditLim = body.creditDiscountLimitPercent != null ? Number(body.creditDiscountLimitPercent) : Number(before.creditDiscountLimitPercent ?? 1);
  if (!Number.isFinite(cashLim) || cashLim < 0 || cashLim > 100 || !Number.isFinite(creditLim) || creditLim < 0 || creditLim > 100) {
    throw new ErpError(400, 'INVALID_DISCOUNT_LIMIT', 'Cash and Credit discount limit percentages must be between 0 and 100.');
  }

  let maxInvoicePaise = Number(before.maxDiscountAmountPerInvoicePaise ?? 50000);
  if (body.maxDiscountAmountPerInvoicePaise != null) {
    maxInvoicePaise = Math.round(Number(body.maxDiscountAmountPerInvoicePaise));
  } else if (body.maxDiscountAmountPerInvoice != null) {
    const parsed = toPaiseOptional(body.maxDiscountAmountPerInvoice);
    if (parsed == null) throw new ErpError(400, 'INVALID_DISCOUNT_LIMIT', 'Invalid maximum invoice discount amount.');
    maxInvoicePaise = parsed;
  }
  if (!Number.isFinite(maxInvoicePaise) || maxInvoicePaise < 0) {
    throw new ErpError(400, 'INVALID_DISCOUNT_LIMIT', 'Maximum invoice discount amount cannot be negative.');
  }

  let minMargin = before.minProfitMarginPercent ?? null;
  if (body.minProfitMarginPercent !== undefined) {
    if (body.minProfitMarginPercent === null || body.minProfitMarginPercent === '') {
      minMargin = null;
    } else {
      const m = Number(body.minProfitMarginPercent);
      if (!Number.isFinite(m) || m < 0 || m > 100) {
        throw new ErpError(400, 'INVALID_MARGIN_THRESHOLD', 'Minimum profit margin must be between 0 and 100.');
      }
      minMargin = m;
    }
  }

  const staffOverrides = Array.isArray(body.staffOverrides)
    ? body.staffOverrides
        .filter((o: any) => o && o.userId)
        .map((o: any) => ({
          userId: String(o.userId),
          userType: o.userType === 'admin' ? 'admin' : 'staff',
          staffName: o.staffName ? String(o.staffName).trim() : undefined,
          staffEmail: o.staffEmail ? String(o.staffEmail).trim() : undefined,
          discountEnabled: o.discountEnabled !== false,
          cashDiscountLimitPercent:
            o.cashDiscountLimitPercent != null && o.cashDiscountLimitPercent !== ''
              ? Math.max(0, Math.min(100, Number(o.cashDiscountLimitPercent)))
              : undefined,
          creditDiscountLimitPercent:
            o.creditDiscountLimitPercent != null && o.creditDiscountLimitPercent !== ''
              ? Math.max(0, Math.min(100, Number(o.creditDiscountLimitPercent)))
              : undefined,
          maxDiscountAmountPerInvoicePaise:
            o.maxDiscountAmountPerInvoicePaise != null && o.maxDiscountAmountPerInvoicePaise !== ''
              ? Math.max(0, Math.round(Number(o.maxDiscountAmountPerInvoicePaise)))
              : o.maxDiscountAmountPerInvoice != null && o.maxDiscountAmountPerInvoice !== ''
                ? Math.max(0, toPaiseOptional(o.maxDiscountAmountPerInvoice) ?? 0)
                : undefined,
          updatedBy: userId,
          updatedAt: new Date(),
        }))
    : before.staffOverrides || [];

  const restrictedProductIds = Array.isArray(body.restrictedProductIds)
    ? body.restrictedProductIds.filter((id: any) => mongoose.Types.ObjectId.isValid(String(id)))
    : before.restrictedProductIds || [];

  const restrictedCategories = Array.isArray(body.restrictedCategories)
    ? [...new Set(body.restrictedCategories.map((c: any) => String(c).trim()).filter(Boolean))]
    : before.restrictedCategories || [];

  const updateDoc = {
    tenantId,
    enableStaffAdditionalDiscount:
      body.enableStaffAdditionalDiscount !== undefined
        ? Boolean(body.enableStaffAdditionalDiscount)
        : before.enableStaffAdditionalDiscount !== false,
    cashDiscountLimitPercent: cashLim,
    creditDiscountLimitPercent: creditLim,
    maxDiscountAmountPerInvoicePaise: maxInvoicePaise,
    requireAdminApprovalAboveLimit:
      body.requireAdminApprovalAboveLimit !== undefined
        ? Boolean(body.requireAdminApprovalAboveLimit)
        : before.requireAdminApprovalAboveLimit !== false,
    preventUnauthorizedBelowCost:
      body.preventUnauthorizedBelowCost !== undefined
        ? Boolean(body.preventUnauthorizedBelowCost)
        : before.preventUnauthorizedBelowCost !== false,
    mandatoryDiscountReason:
      body.mandatoryDiscountReason !== undefined
        ? Boolean(body.mandatoryDiscountReason)
        : before.mandatoryDiscountReason !== false,
    minProfitMarginPercent: minMargin,
    staffOverrides,
    restrictedProductIds,
    restrictedCategories,
    updatedBy: userId,
    updatedByName: userName,
  };

  const saved = await DiscountSettings.findOneAndUpdate(
    { tenantId },
    { $set: updateDoc },
    { new: true, upsert: true }
  ).lean();

  await logAudit({
    tenantId,
    action: 'DISCOUNT_SETTINGS_UPDATE',
    userId,
    collection: 'discountsettings',
    documentId: (saved as any)?._id,
    before,
    after: saved,
    metadata: { updatedByName: userName },
  });

  return saved;
}

export async function buildDiscountHistoryReport(params: {
  query: any;
  userRole?: string;
}) {
  const { query, userRole } = params;
  const financialAuthorized = isFinancialAuthorized(userRole);
  const { fromStr, toStr, start, end } = parseIstDateRange(query.from, query.to, 30);

  const filter: any = {
    createdAt: { $gte: start, $lte: end },
    status: { $ne: 'cancelled' },
    $or: [
      { discountTotalPaise: { $gt: 0 } },
      { overallDiscountPaise: { $gt: 0 } },
      { productDiscountTotalPaise: { $gt: 0 } },
      { discountApprovalId: { $exists: true, $ne: null } },
    ],
  };

  if (query.billingMode === 'cash' || query.billingMode === 'credit') {
    filter.billingMode = query.billingMode;
  }
  if (query.farmerId) filter.farmerId = String(query.farmerId);
  if (query.staffId) filter.createdBy = String(query.staffId);
  if (query.approvalStatus && query.approvalStatus !== 'all') {
    filter.discountApprovalStatus = String(query.approvalStatus);
  }

  const invoices: any[] = await Invoice.find(filter)
    .sort({ createdAt: -1 })
    .limit(1000)
    .lean();

  const farmerIds = [...new Set(invoices.map((i) => i.farmerId).filter((id) => id && id !== 'WALK_IN' && mongoose.Types.ObjectId.isValid(String(id))))];
  const validUserIds = [
    ...new Set(
      invoices
        .flatMap((i) => [String(i.createdBy || ''), String(i.discountApprovedBy || '')])
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
    ),
  ];
  const { AdminUser: StaffUserModel } = await import('../models/adminUser.js');
  const { AdminUser: CoreAdminModel } = await import('../db.js');

  const [farmers, staffDocs, adminDocs] = await Promise.all([
    farmerIds.length ? ShopFarmer.find({ _id: { $in: farmerIds } }).select('name farmerCode phoneNumber').lean() : Promise.resolve([]),
    validUserIds.length ? StaffUserModel.find({ _id: { $in: validUserIds } }).select('name role').lean() : Promise.resolve([]),
    validUserIds.length ? CoreAdminModel.find({ _id: { $in: validUserIds } }).select('name role').lean() : Promise.resolve([]),
  ]);

  const farmerMap = new Map<string, any>((farmers as any[]).map((f) => [String(f._id), f]));
  const userMap = new Map<string, any>([...(staffDocs as any[]), ...(adminDocs as any[])].map((u) => [String(u._id), u]));

  let totalOriginalPaise = 0;
  let totalProductDiscountPaise = 0;
  let totalOverallDiscountPaise = 0;
  let totalDiscountPaise = 0;
  let totalFinalPaise = 0;
  let approvedCount = 0;
  let totalProfitBeforePaise = 0;
  let totalProfitAfterPaise = 0;

  const rows = invoices.map((inv) => {
    const f = inv.farmerId && inv.farmerId !== 'WALK_IN' ? farmerMap.get(String(inv.farmerId)) : null;
    const u = userMap.get(String(inv.createdBy));
    const approverUser = inv.discountApprovedBy ? userMap.get(String(inv.discountApprovedBy)) : null;
    const finalTotalP = Number(inv.totalAmountPaise ?? Math.round((inv.totalAmount || 0) * 100));
    const discP = Number(inv.discountTotalPaise ?? 0);
    const prodDiscP = Number(inv.productDiscountTotalPaise ?? 0);
    const ovDiscP = Number(inv.overallDiscountPaise ?? 0);
    const origTotalP = Number(inv.originalSubtotalPaise ?? finalTotalP + discP);
    const discPct =
      inv.additionalDiscountPercent != null
        ? Number(inv.additionalDiscountPercent)
        : origTotalP > 0
          ? Math.round((discP / origTotalP) * 10000) / 100
          : 0;

    totalOriginalPaise += origTotalP;
    totalProductDiscountPaise += prodDiscP;
    totalOverallDiscountPaise += ovDiscP;
    totalDiscountPaise += discP;
    totalFinalPaise += finalTotalP;
    if (inv.discountApprovalId) approvedCount += 1;

    const pBefore = inv.preDiscountProfitPaise != null ? Number(inv.preDiscountProfitPaise) : null;
    const pAfter = inv.grossProfitPaise != null ? Number(inv.grossProfitPaise) : null;
    if (pBefore != null) totalProfitBeforePaise += pBefore;
    if (pAfter != null) totalProfitAfterPaise += pAfter;
    const marginAfter =
      inv.postDiscountMarginPercent != null
        ? Number(inv.postDiscountMarginPercent)
        : inv.grossMarginPercent != null
          ? Number(inv.grossMarginPercent)
          : pAfter != null && Number(inv.subtotalPaise || 0) > 0
            ? Math.round((pAfter / Number(inv.subtotalPaise)) * 10000) / 100
            : null;

    return {
      _id: String(inv._id),
      invoiceNumber: inv.invoiceNumber,
      createdAt: inv.createdAt,
      customerName: inv.farmerSnapshot?.name || f?.name || inv.walkInCustomer?.name || 'Walk-in Customer',
      farmerCode: inv.farmerSnapshot?.farmerCode || f?.farmerCode || null,
      staffId: String(inv.createdBy || ''),
      staffName: u?.name || String(inv.createdBy || 'Unknown'),
      staffRole: u?.role || '',
      billingMode: inv.billingMode || (inv.paymentMode === 'Credit' || inv.paymentMode === 'Mixed' ? 'credit' : 'cash'),
      paymentMode: inv.paymentMode,
      originalSubtotalPaise: origTotalP,
      productDiscountTotalPaise: prodDiscP,
      overallDiscountPaise: ovDiscP,
      discountTotalPaise: discP,
      additionalDiscountPercent: discPct,
      finalAmountPaise: finalTotalP,
      discountReason: inv.discountReason || '',
      approvalStatus: inv.discountApprovalId ? 'approved_request' : (inv.discountApprovalStatus || 'within_limit'),
      approvedByName:
        approverUser?.name ||
        (inv.discountApprovedBy || (inv.discountApprovalStatus === 'admin_override' ? u?.name || 'Admin' : '—')),
      ...(financialAuthorized
        ? {
            profitBeforeDiscountPaise: pBefore,
            profitAfterDiscountPaise: pAfter,
            postDiscountMarginPercent: marginAfter,
            hasMissingCostBatches: Boolean(inv.hasMissingCostBatches),
          }
        : {}),
    };
  });

  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(500, Math.max(1, Number(query.limit) || 50));
  const paginate = query.paginate === 'true' || query.page !== undefined;
  const pagedItems = paginate ? rows.slice((page - 1) * limit, page * limit) : rows;

  return {
    from: fromStr,
    to: toStr,
    total: rows.length,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(rows.length / limit)),
    items: pagedItems,
    summary: {
      totalBills: rows.length,
      discountedBillCount: rows.length,
      totalOriginalPaise,
      totalProductDiscountPaise,
      totalOverallDiscountPaise,
      totalDiscountPaise,
      totalFinalPaise,
      approvedCount,
      ...(financialAuthorized
        ? {
            totalProfitBeforePaise,
            totalProfitAfterPaise,
          }
        : {}),
    },
  };
}

export { AuditLog };
