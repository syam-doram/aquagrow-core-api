/**
 * Field-level security and response serializer
 * ─────────────────────────────────────────────────────────────────────────────
 * Enforces role-based field redaction directly at the backend API layer.
 *
 * Non-financial roles (billing_staff, stock_staff, shop_manager, etc.) must NEVER receive:
 *  - purchaseRate / purchaseRatePaise / purchaseCost / unitCost / purchaseCostDetails
 *  - landedCost / landedCostPerUnit / landedCostPaise / allocatedCosts
 *  - supplierPricing / supplierId on batches / purchaseDiscountPercent / gstAmount on cost
 *  - profit / margin / grossProfitPaise / costSnapshotPaise / transportCharges
 *  - confidential farmer notes/documents unless permitted
 */
import { ADMIN_ROLES, FINANCIAL_AUTHORIZED_ROLES } from '../constants/roles.js';
import { computeProfitMetricsPaise, fromPaise } from './money.js';
import { evaluateProductBillingReadiness } from './productReadiness.js';
import { computeBaseUnitsPerPackage, normalizePackageType, validateProductUnitConfig } from './packageConversion.js';
import { evaluateAgreementStatus } from '../services/farmerCreditService.js';

export const FINANCIAL_ROLES = FINANCIAL_AUTHORIZED_ROLES;

export function isFinancialAuthorized(role?: string): boolean {
  if (!role) return false;
  return FINANCIAL_AUTHORIZED_ROLES.has(role);
}

function toPlainObject(input: any): Record<string, any> {
  if (!input) return input;
  return typeof input.toObject === 'function' ? input.toObject() : { ...input };
}

/** Strip cost/purchase/margin fields from Product docs for non-financial roles & compute review flags. */
export function serializeProduct(product: any, userRole?: string): any {
  if (!product) return null;
  const doc = toPlainObject(product);
  const readiness = evaluateProductBillingReadiness(doc);
  const financialAuthorized = isFinancialAuthorized(userRole);
  const isAdminViewer = Boolean(userRole && ADMIN_ROLES.has(userRole));
  const pNorm = readiness.pricing;
  doc.baseUnitsPerPackage = pNorm.baseUnitsPerPackage;
  doc.packagesInStock =
    pNorm.baseUnitsPerPackage > 0
      ? Math.round((Number(doc.stockQuantity || 0) / pNorm.baseUnitsPerPackage) * 1_000_000) / 1_000_000
      : Number(doc.stockQuantity || 0);

  if (!financialAuthorized) {
    delete doc.purchaseRate;
    delete doc.purchaseRatePaise;
    delete doc.purchaseRateInclGst;
    delete doc.purchaseRateInclGstPaise;
    delete doc.purchaseDiscountPercent;
    delete doc.rateTaxBasis;
    delete doc.totalPurchaseCost;
    delete doc.totalPurchaseCostPaise;
    delete doc.landedCostPerUnit;
    delete doc.landedCostPerUnitPaise;
    delete doc.landedCostInclGstPerPackagePaise;
    delete doc.landedCostNetExclGstPerPackagePaise;
    delete doc.discountAmount;
    delete doc.discountAmountPaise;
    delete doc.discountPercentage;
    delete doc.gstAmount;
    delete doc.gstAmountPaise;
    delete doc.preferredSupplierId;
    delete doc.supplierIds;
    delete doc.grossProfitPaise;
    delete doc.profitMarginPercent;
    delete doc.markupPercent;
    delete doc.cashNetRevenueExclGstPaise;
    delete doc.cashOutputGstPaise;
    delete doc.cashGrossProfitPaise;
    delete doc.cashGrossMarginPercent;
    delete doc.creditNetRevenueExclGstPaise;
    delete doc.creditOutputGstPaise;
    delete doc.creditGrossProfitPaise;
    delete doc.creditGrossMarginPercent;
    delete doc.belowCostCash;
    delete doc.belowCostCredit;
    delete doc.belowCostWarning;
    delete doc.purchaseRatePerPackagePaise;
    delete doc.purchaseRateInclGstPerPackagePaise;
    delete doc.purchaseRateExclGstPerPackagePaise;
    delete doc.wholesaleExceedsMrp;
    delete doc.latestPurchaseRate;
    delete doc.latestPurchaseRatePaise;
    delete doc.previousPurchaseRate;
    delete doc.previousPurchaseRatePaise;
    delete doc.latestPurchaseRateTaxBasis;
    delete doc.latestPurchaseGstPercent;
    delete doc.latestPurchaseDiscountPercent;
    delete doc.latestPurchaseDiscountPaise;
    delete doc.latestSupplierId;
    delete doc.latestSupplierName;
    delete doc.latestPurchaseDate;
    delete doc.latestReceivedMrp;
    delete doc.latestReceivedMrpPaise;
    delete doc.latestAllocatedExpensePerPackagePaise;
    delete doc.latestBatchLandedCostPerPackage;
    delete doc.latestBatchLandedCostPerPackagePaise;
    delete doc.latestProcurementRef;
    delete doc.latestProcurementGoodsReceiptId;
    delete doc.latestProcurementPurchaseOrderId;
    delete doc.purchaseDiscountAmountPaise;
    delete doc.cashMarkupPercent;
    delete doc.creditMarkupPercent;
    if (doc.pendingPriceReview && typeof doc.pendingPriceReview === 'object') {
      doc.pendingPriceReview = {
        ...doc.pendingPriceReview,
        belowCostWarning: undefined,
        warnings: Array.isArray(doc.pendingPriceReview.warnings)
          ? doc.pendingPriceReview.warnings.filter((w: string) => !/below.*cost|purchase|wholesale/i.test(w))
          : [],
      };
    }
    // Ordinary billing / shop staff must never see discount percentages, profit, or margins.
    if (!isAdminViewer) {
      delete doc.sellingDiscountPercent;
      delete doc.cashSellingDiscountPercent;
      delete doc.creditSellingDiscountPercent;
      delete doc.pendingPriceReview;
      delete doc.creditBelowCashWarning;
    }
  } else {
    doc.purchaseRatePerPackagePaise = pNorm.purchaseRatePerPackagePaise;
    doc.purchaseRateInclGstPerPackagePaise = pNorm.purchaseRateInclGstPerPackagePaise;
    doc.purchaseRateExclGstPerPackagePaise = pNorm.purchaseRateExclGstPerPackagePaise;
    doc.purchaseRateInclGst = pNorm.purchaseRateInclGstPerPackagePaise != null
      ? fromPaise(pNorm.purchaseRateInclGstPerPackagePaise)
      : undefined;
    doc.purchaseDiscountPercent = pNorm.purchaseDiscountPercent;
    doc.purchaseDiscountAmountPaise =
      pNorm.mrpPerPackagePaise != null && pNorm.purchaseRateInclGstPerPackagePaise != null
        ? Math.max(0, pNorm.mrpPerPackagePaise - pNorm.purchaseRateInclGstPerPackagePaise)
        : null;
    doc.landedCostInclGstPerPackagePaise = pNorm.landedCostInclGstPerPackagePaise;
    doc.landedCostNetExclGstPerPackagePaise = pNorm.landedCostNetExclGstPerPackagePaise;
    doc.wholesaleExceedsMrp = pNorm.wholesaleExceedsMrp;
    doc.belowCostCash = pNorm.belowCostCash;
    doc.belowCostCredit = pNorm.belowCostCredit;
    doc.belowCostWarning = pNorm.belowCostWarning;

    if (pNorm.cashProfit) {
      doc.cashNetRevenueExclGstPaise = pNorm.cashProfit.netRevenuePaise;
      doc.cashOutputGstPaise = pNorm.cashProfit.outputGstPaise;
      doc.cashGrossProfitPaise = pNorm.cashProfit.grossProfitPaise;
      doc.cashGrossMarginPercent = pNorm.cashProfit.grossMarginPercent;
      doc.cashMarkupPercent = pNorm.cashProfit.markupPercent;
      doc.grossProfitPaise = pNorm.cashProfit.grossProfitPaise;
      doc.profitMarginPercent = pNorm.cashProfit.grossMarginPercent;
      doc.markupPercent = pNorm.cashProfit.markupPercent;
    }
    if (pNorm.creditProfit) {
      doc.creditNetRevenueExclGstPaise = pNorm.creditProfit.netRevenuePaise;
      doc.creditOutputGstPaise = pNorm.creditProfit.outputGstPaise;
      doc.creditGrossProfitPaise = pNorm.creditProfit.grossProfitPaise;
      doc.creditGrossMarginPercent = pNorm.creditProfit.grossMarginPercent;
      doc.creditMarkupPercent = pNorm.creditProfit.markupPercent;
    }

    // Legacy fallback when only raw cost & selling rate exist
    if (doc.grossProfitPaise == null) {
      const batchUnitCostPaise = doc.landedCostPerUnitPaise != null ? Number(doc.landedCostPerUnitPaise) : null;
      const costPerPkgPaise =
        batchUnitCostPaise != null && batchUnitCostPaise > 0
          ? (pNorm.pricingBasis === 'per_package' && pNorm.baseUnitsPerPackage > 0
              ? Math.round(batchUnitCostPaise * pNorm.baseUnitsPerPackage)
              : batchUnitCostPaise)
          : pNorm.purchaseRateInclGstPerPackagePaise;
      const sellForComparePaise =
        costPerPkgPaise != null && costPerPkgPaise > 0
          ? (pNorm.sellingRateInclGstPerPackagePaise ?? readiness.approvedSellingRatePaise)
          : null;
      if (sellForComparePaise != null && costPerPkgPaise != null && costPerPkgPaise > 0) {
        const metrics = computeProfitMetricsPaise({
          sellingPricePaise: sellForComparePaise,
          landedCostPaise: costPerPkgPaise,
        });
        doc.grossProfitPaise = metrics.grossProfitPaise;
        doc.profitMarginPercent = metrics.profitMarginPercent;
        doc.markupPercent = metrics.markupPercent;
      }
    }
  }

  doc.packageType = doc.packageType || normalizePackageType(undefined, doc.unit || doc.baseStockUnit);
  doc.baseUnitsPerPackage = pNorm.baseUnitsPerPackage;
  doc.pricingBasis = pNorm.pricingBasis;
  doc.sellingTaxBasis = pNorm.sellingTaxBasis;
  doc.mrpPerPackagePaise = pNorm.mrpPerPackagePaise;
  doc.sellingRatePerPackagePaise = pNorm.sellingRatePerPackagePaise;
  doc.sellingRateInclGstPerPackagePaise = pNorm.sellingRateInclGstPerPackagePaise;
  doc.sellingRateExclGstPerPackagePaise = pNorm.sellingRateExclGstPerPackagePaise;
  doc.sellingRatePerBaseUnitPaise = pNorm.sellingRatePerBaseUnitPaise;

  // Cash & Credit approved selling rates (available to billing staff & admins; discounts redacted for staff above)
  doc.cashSellingRatePerPackagePaise = pNorm.cashSellingRatePerPackagePaise;
  doc.cashSellingRateInclGstPerPackagePaise = pNorm.cashSellingRateInclGstPerPackagePaise;
  doc.cashSellingRateExclGstPerPackagePaise = pNorm.cashSellingRateExclGstPerPackagePaise;
  doc.cashSellingRatePerBaseUnitPaise = pNorm.cashSellingRatePerBaseUnitPaise;
  doc.creditSellingRatePerPackagePaise = pNorm.creditSellingRatePerPackagePaise;
  doc.creditSellingRateInclGstPerPackagePaise = pNorm.creditSellingRateInclGstPerPackagePaise;
  doc.creditSellingRateExclGstPerPackagePaise = pNorm.creditSellingRateExclGstPerPackagePaise;
  doc.creditSellingRatePerBaseUnitPaise = pNorm.creditSellingRatePerBaseUnitPaise;
  if (isAdminViewer || financialAuthorized) {
    doc.cashSellingDiscountPercent = pNorm.cashSellingDiscountPercent;
    doc.creditSellingDiscountPercent = pNorm.creditSellingDiscountPercent;
    doc.creditBelowCashWarning = pNorm.creditBelowCashWarning;
  }

  const unitValidation = validateProductUnitConfig(doc);
  doc.unitConfigValid = unitValidation.valid;
  doc.unitConfigReason = unitValidation.reason;
  doc.effectiveBaseStockUnit = unitValidation.effectiveBaseUnit;
  doc.suggestedBaseStockUnit = unitValidation.suggestedBaseStockUnit;
  doc.allowLooseSale = Boolean(doc.allowLooseSale);
  doc.billingEligible = readiness.billingEligible;
  doc.sellableNow = readiness.sellableNow;
  doc.billingErrors = readiness.billingErrors;
  doc.primaryErrorCode = readiness.primaryErrorCode;
  doc.primaryErrorMessage = readiness.primaryErrorMessage;
  doc.adminReviewFlags = financialAuthorized
    ? readiness.adminReviewFlags
    : readiness.adminReviewFlags.filter(
        (f) => f !== 'MISSING_PURCHASE_RATE' && f !== 'BELOW_COST_SELLING' && f !== 'WHOLESALE_EXCEEDS_MRP'
      );
  doc.adminReviewRequired = doc.adminReviewFlags.length > 0;

  return doc;
}

export function serializeProducts(products: any[], userRole?: string): any[] {
  return products.map((p) => serializeProduct(p, userRole));
}

/** Strip unitCost / landedCost / supplierId from Batch docs for non-financial roles. */
export function serializeBatch(batch: any, userRole?: string): any {
  if (!batch) return null;
  const doc = toPlainObject(batch);

  const prod = doc.productId && typeof doc.productId === 'object' ? doc.productId : null;
  if (prod) {
    const factor = computeBaseUnitsPerPackage(prod);
    const availBase = Number(doc.availableQuantity ?? doc.quantity ?? 0);
    const recBase = Number(doc.receivedQuantity ?? doc.purchasedQuantity ?? doc.quantity ?? 0);
    const soldBase = Number(doc.soldQuantity ?? 0);
    const uInfo = validateProductUnitConfig(prod);
    doc.baseUnitsPerPackage = factor;
    doc.effectiveBaseStockUnit = uInfo.effectiveBaseUnit || prod.baseStockUnit || prod.unit || '';
    doc.packagesAvailable = factor > 0 ? Math.round((availBase / factor) * 1_000_000) / 1_000_000 : availBase;
    doc.packagesReceived = factor > 0 ? Math.round((recBase / factor) * 1_000_000) / 1_000_000 : recBase;
    doc.packagesSold = factor > 0 ? Math.round((soldBase / factor) * 1_000_000) / 1_000_000 : soldBase;
    doc.mrpPerPackagePaise = doc.mrpPaise ?? prod.mrpPaise ?? null;
    doc.manufacturerBatchNumber = doc.manufacturerBatchNumber || doc.batchNumber;
    if (isFinancialAuthorized(userRole)) {
      const unitPurchase = doc.purchaseRatePaise ?? doc.unitCostPaise ?? null;
      const unitLanded = doc.landedCostPaise ?? unitPurchase ?? null;
      doc.purchaseRatePerPackagePaise = unitPurchase != null ? Math.round(Number(unitPurchase) * factor) : null;
      doc.landedCostPerPackagePaise = unitLanded != null ? Math.round(Number(unitLanded) * factor) : null;
      doc.allocatedExpensePerPackagePaise =
        doc.allocatedExpensePaise != null && Number(doc.allocatedExpensePaise) > 0 && recBase > 0
          ? Math.round((Number(doc.allocatedExpensePaise) * factor) / recBase)
          : 0;
      doc.batchMissingCost = (Number(doc.landedCostPaise ?? doc.unitCostPaise ?? doc.purchaseRatePaise ?? 0) <= 0);
    }
  }

  if (!isFinancialAuthorized(userRole)) {
    delete doc.unitCost;
    delete doc.unitCostPaise;
    delete doc.purchaseRate;
    delete doc.purchaseRatePaise;
    delete doc.purchaseRatePerPackagePaise;
    delete doc.landedCost;
    delete doc.landedCostPaise;
    delete doc.landedCostPerPackagePaise;
    delete doc.allocatedExpensePerPackagePaise;
    delete doc.gst;
    delete doc.gstPaise;
    delete doc.gstPercent;
    delete doc.taxBasis;
    delete doc.purchaseDiscountPercent;
    delete doc.purchaseDiscountPaise;
    delete doc.supplierId;
    delete doc.purchaseOrderId;
    delete doc.allocatedExpensePaise;
    delete doc.allocationMethod;
    delete doc.companyDealId;
    delete doc.settledQuantity;
    delete doc.batchMissingCost;
  }

  return doc;
}

export function serializeBatches(batches: any[], userRole?: string): any[] {
  return batches.map((b) => serializeBatch(b, userRole));
}

/** Strip purchase costing & attachment details from inward Receipts for non-financial roles. */
export function serializeReceipt(receipt: any, userRole?: string): any {
  if (!receipt) return null;
  const doc = toPlainObject(receipt);

  if (!isFinancialAuthorized(userRole)) {
    delete doc.purchaseCostDetails;
    delete doc.attachmentUrl;
  }

  return doc;
}

export function serializeReceipts(receipts: any[], userRole?: string): any[] {
  return receipts.map((r) => serializeReceipt(r, userRole));
}

/** Strip PO item costs & totals from GoodsReceipt responses for non-financial roles. */
export function serializeGoodsReceipt(gr: any, userRole?: string): any {
  if (!gr) return null;
  const doc = toPlainObject(gr);

  if (!isFinancialAuthorized(userRole)) {
    delete doc.totalExpectedCostPaise;
    if (Array.isArray(doc.items)) {
      doc.items = doc.items.map((item: any) => {
        const clean = { ...item };
        delete clean.unitCostPaise;
        delete clean.landedCostPaise;
        delete clean.purchaseRatePaise;
        delete clean.purchaseRatePerPackagePaise;
        delete clean.taxBasis;
        delete clean.gstPercent;
        delete clean.discountPercent;
        delete clean.discountPaise;
        return clean;
      });
    }
  }

  return doc;
}

/** Strip purchase financials & confidential terms from PurchaseOrder docs for non-financial roles. */
export function serializePurchaseOrder(po: any, userRole?: string): any {
  if (!po) return null;
  const doc = toPlainObject(po);
  const isCancelled = ['CANCELLED', 'cancelled'].includes(String(doc.status || ''));

  if (isCancelled) {
    doc.reconciliationStatus = 'Not Applicable';
    doc.hasUnresolvedDiscrepancies = false;
  }

  if (!isFinancialAuthorized(userRole)) {
    delete doc.subtotalPaise;
    delete doc.itemDiscountTotalPaise;
    delete doc.orderDiscountPercent;
    delete doc.orderDiscountPaise;
    delete doc.gstTotalPaise;
    delete doc.allocatedExpenseTotalPaise;
    delete doc.supplierReimbursableExpensePaise;
    delete doc.confirmedPayablePaise;
    delete doc.committedAmountPaise;
    delete doc.totalExpectedAmount;
    delete doc.totalExpectedAmountPaise;
    delete doc.totalReceivedAmount;
    delete doc.totalReceivedAmountPaise;
    delete doc.totalLandedCostPaise;
    delete doc.creditNoteAdjustedPaise;
    delete doc.paidAmount;
    delete doc.paidAmountPaise;
    delete doc.balancePaise;
    delete doc.paymentStatus;
    delete doc.paymentTermsDays;
    delete doc.paymentDueDate;
    delete doc.companyDealId;
    if (Array.isArray(doc.items)) {
      doc.items = doc.items.map((item: any) => {
        const i = { ...item };
        const orderedPkgs = Number(i.orderedPackages ?? i.orderedQty ?? 0);
        const receivedPkgs = Number(i.receivedPackages ?? i.receivedQty ?? 0);
        i.orderedPackages = orderedPkgs;
        i.receivedPackages = receivedPkgs;
        i.pendingPackages = isCancelled ? 0 : Math.max(0, Math.round((orderedPkgs - receivedPkgs) * 1_000_000) / 1_000_000);
        delete i.rate;
        delete i.ratePaise;
        delete i.ratePerPackage;
        delete i.ratePerPackagePaise;
        delete i.taxBasis;
        delete i.discountPercent;
        delete i.discountAmountPaise;
        delete i.taxableAmountPaise;
        delete i.gstPercent;
        delete i.gstAmountPaise;
        delete i.totalAmount;
        delete i.totalAmountPaise;
        return i;
      });
    }
  } else if (Array.isArray(doc.items)) {
    doc.items = doc.items.map((item: any) => {
      const i = { ...item };
      const orderedPkgs = Number(i.orderedPackages ?? i.orderedQty ?? 0);
      const receivedPkgs = Number(i.receivedPackages ?? i.receivedQty ?? 0);
      i.orderedPackages = orderedPkgs;
      i.receivedPackages = receivedPkgs;
      i.pendingPackages = isCancelled ? 0 : Math.max(0, Math.round((orderedPkgs - receivedPkgs) * 1_000_000) / 1_000_000);
      return i;
    });
  }

  return doc;
}

export function serializePurchaseOrders(pos: any[], userRole?: string): any[] {
  return pos.map((p) => serializePurchaseOrder(p, userRole));
}

/** Strip confidential supplier financial/tax fields for non-financial roles. */
export function serializeSupplier(supplier: any, userRole?: string): any {
  if (!supplier) return null;
  const doc = toPlainObject(supplier);

  if (!isFinancialAuthorized(userRole)) {
    delete doc.gstin;
    delete doc.notes;
    delete doc.email;
    delete doc.bankDetails;
    delete doc.creditLimitPaise;
    delete doc.outstandingPayablePaise;
    delete doc.unallocatedAdvancePaise;
    delete doc.openPoCommitmentPaise;
    delete doc.overduePayablePaise;
    delete doc.paymentTermsDays;
  }

  return doc;
}

export function serializeSuppliers(suppliers: any[], userRole?: string): any[] {
  return suppliers.map((s) => serializeSupplier(s, userRole));
}

/**
 * Serialize Buyer Master document with strict API-level confidentiality enforcement.
 * - Non-financial roles (including sales/operations admins & all shop staff) NEVER receive
 *   bankDetails, defaultCommissionPercent, or paymentDueDays.
 * - Non-admin Staff roles receive only permitted general operational buyer fields.
 */
export function serializeBuyer(buyer: any, userRole?: string, allowFinance = true): any {
  if (!buyer) return null;
  const doc = toPlainObject(buyer);
  delete doc.normalizedMobile;
  delete doc.normalizedAlternateMobile;

  const isFinancial = isFinancialAuthorized(userRole) && allowFinance;
  const isAdminViewer = Boolean(userRole && ADMIN_ROLES.has(userRole));

  if (!isFinancial) {
    delete doc.defaultCommissionPercent;
    delete doc.paymentDueDays;
    delete doc.bankDetails;
    doc.financeRestricted = true;
  } else if (doc.bankDetails && doc.bankDetails.accountNumber) {
    const rawAcct = String(doc.bankDetails.accountNumber);
    doc.bankDetails = {
      ...doc.bankDetails,
      accountNumberMasked: rawAcct.length >= 4 ? `••••${rawAcct.slice(-4)}` : '••••',
    };
  }

  if (!isAdminViewer) {
    delete doc.gstin;
    delete doc.agreementDocuments;
    delete doc.notes;
    delete doc.statusReason;
    delete doc.deactivatedAt;
    delete doc.deactivatedBy;
    delete doc.createdBy;
    delete doc.updatedBy;
  }

  return doc;
}

export function serializeBuyers(buyers: any[], userRole?: string, allowFinance = true): any[] {
  return buyers.map((b) => serializeBuyer(b, userRole, allowFinance));
}

/**
 * Strip confidential profit margins and batch purchase cost snapshots from Invoice docs
 * when viewed by non-financial staff.
 */
export function serializeInvoice(invoice: any, userRole?: string): any {
  if (!invoice) return null;
  const doc = toPlainObject(invoice);

  if (!isFinancialAuthorized(userRole)) {
    delete doc.grossProfitPaise;
    delete doc.preDiscountProfitPaise;
    delete doc.costOfGoodsPaise;
    delete doc.marginPercent;
    delete doc.hasMissingCostBatches;
    if (Array.isArray(doc.items)) {
      doc.items = doc.items.map((item: any) => {
        const clean = { ...item };
        delete clean.costSnapshotPaise;
        delete clean.costExclGstSnapshotPaise;
        delete clean.hasMissingCostSnapshot;
        delete clean.unitCostPaise;
        delete clean.purchaseRatePaise;
        delete clean.landedCostPaise;
        delete clean.grossProfitPaise;
        if (Array.isArray(clean.batchAllocations)) {
          clean.batchAllocations = clean.batchAllocations.map((alloc: any) => {
            const safeAlloc = { ...alloc };
            delete safeAlloc.unitCostPaise;
            delete safeAlloc.purchaseRatePaise;
            return safeAlloc;
          });
        }
        return clean;
      });
    }
  }

  return doc;
}

export function serializeInvoices(invoices: any[], userRole?: string): any[] {
  return invoices.map((inv) => serializeInvoice(inv, userRole));
}

/**
 * Serialize a ShopFarmer record; redacts confidential notes, email, and agreement documents
 * for unauthorized staff, and hides credit balances unless explicitly permitted.
 */
export function serializeShopFarmer(farmer: any, userRole?: string, allowCreditView = false): any {
  if (!farmer) return null;
  const doc = toPlainObject(farmer);

  // Strict confidentiality: agreement documents, notes, and private identifiers are restricted to authorized Admins only;
  // cheque security references are restricted strictly to Financial-Authorized Admin roles.
  const canSeeExtendedProfile =
    isFinancialAuthorized(userRole) ||
    ['sales_admin', 'operations_admin'].includes(userRole || '');

  if (!isFinancialAuthorized(userRole)) {
    delete doc.chequeReferences;
  }

  const agreementSummary = evaluateAgreementStatus(doc);
  const currentCreditPaise =
    doc.totalCreditPaise != null ? Number(doc.totalCreditPaise) : Math.round(Number(doc.totalCredit || 0) * 100);
  const approvedLimitPaise =
    doc.creditApproval?.status === 'approved' && doc.creditApproval?.approvedLimitPaise > 0
      ? Number(doc.creditApproval.approvedLimitPaise)
      : (doc.creditLimitPaise != null ? Number(doc.creditLimitPaise) : Math.round(Number(doc.creditLimit || 0) * 100));
  const availableCreditPaise = doc.creditStatus === 'approved' ? Math.max(0, approvedLimitPaise - currentCreditPaise) : 0;

  if (!canSeeExtendedProfile) {
    delete doc.notes;
    delete doc.email;
    delete doc.agreementDocs;
    delete doc.creditSuspendedReason;
    delete doc.linkedMobileUserId;
    if (doc.creditApproval) {
      doc.creditApproval = {
        status: doc.creditApproval.status,
        approvedLimitPaise: doc.creditApproval.approvedLimitPaise,
      };
    }
    if (!allowCreditView) {
      delete doc.totalCredit;
      delete doc.totalCreditPaise;
      delete doc.creditLimit;
      delete doc.creditLimitPaise;
      delete doc.creditStatus;
      delete doc.creditApproval;
    } else {
      doc.availableCreditPaise = availableCreditPaise;
      doc.availableCredit = fromPaise(availableCreditPaise);
      doc.agreementStatusSummary = agreementSummary;
    }
  } else {
    doc.availableCreditPaise = availableCreditPaise;
    doc.availableCredit = fromPaise(availableCreditPaise);
    doc.agreementStatusSummary = agreementSummary;
  }

  return doc;
}

export function serializeShopFarmers(farmers: any[], userRole?: string, allowCreditView = false): any[] {
  return farmers.map((f) => serializeShopFarmer(f, userRole, allowCreditView));
}

/** Serialize CompanyMaster without leaking GSTIN, licenses, bank details, or commercial terms to staff. */
export function serializeCompanyMaster(company: any, userRole?: string): any {
  if (!company) return null;
  const doc = toPlainObject(company);
  if (!isFinancialAuthorized(userRole)) {
    delete doc.bankDetails;
    delete doc.gstin;
    delete doc.licenses;
    delete doc.enforceFarmerCreditApproval;
    delete doc.defaultCreditLimitPaise;
    delete doc.paymentTermsDays;
    delete doc.notes;
    delete doc.supplierIds;
  }
  return doc;
}

/** Serialize StockMovement cleanly, stripping cost fields for non-financial staff. */
export function serializeStockMovement(movement: any, userRole?: string): any {
  if (!movement) return null;
  const doc = toPlainObject(movement);
  if (!isFinancialAuthorized(userRole)) {
    delete doc.unitCostPaise;
    delete doc.unitCostPerPackagePaise;
    delete doc.lineCostPaise;
    delete doc.supplierId;
    delete doc.supplierName;
  }
  return doc;
}

export function serializeStockMovements(movements: any[], userRole?: string): any[] {
  return movements.map((m) => serializeStockMovement(m, userRole));
}

/** Serialize SupplierReturn cleanly, stripping unitCostPaise, credit notes, and refunds for non-financial staff. */
export function serializeSupplierReturn(ret: any, userRole?: string): any {
  if (!ret) return null;
  const doc = toPlainObject(ret);
  if (!isFinancialAuthorized(userRole)) {
    delete doc.creditNoteNumber;
    delete doc.creditNoteDate;
    delete doc.totalCreditAmountPaise;
    delete doc.totalCreditAmount;
    delete doc.refundAmountPaise;
    delete doc.adjustedPayablePaise;
    if (Array.isArray(doc.items)) {
      doc.items = doc.items.map((it: any) => {
        const clean = { ...it };
        delete clean.unitCostPaise;
        delete clean.lineCreditPaise;
        return clean;
      });
    }
  }
  return doc;
}

/** Serialize CompanyDeal cleanly, stripping rebate/commission financials for non-financial staff. */
export function serializeCompanyDeal(deal: any, userRole?: string): any {
  if (!deal) return null;
  const doc = toPlainObject(deal);
  if (!isFinancialAuthorized(userRole) && doc.rules) {
    doc.rules = {
      productIds: doc.rules.productIds,
      buyQty: doc.rules.buyQty,
      freeQty: doc.rules.freeQty,
      minOrderQty: doc.rules.minOrderQty,
    };
  }
  return doc;
}

/** Strip operational cost exposure from PurchaseExpense if ever serialized for non-financial view. */
export function serializePurchaseExpense(exp: any, userRole?: string): any {
  if (!exp) return null;
  const doc = toPlainObject(exp);
  if (!isFinancialAuthorized(userRole)) {
    delete doc.amount;
    delete doc.amountPaise;
    delete doc.paidAmountPaise;
    delete doc.balancePaise;
    delete doc.payableParty;
    delete doc.expensePayments;
    delete doc.paymentMethod;
    delete doc.paymentStatus;
    delete doc.referenceNumber;
    delete doc.attachmentUrl;
  }
  return doc;
}

export function serializeSupplierPayment(payment: any, userRole?: string): any {
  if (!payment) return null;
  const doc = toPlainObject(payment);
  if (!isFinancialAuthorized(userRole)) {
    delete doc.poAllocations;
    delete doc.requestedAllocations;
    delete doc.allocatedAmountPaise;
    delete doc.allocatedAmount;
    delete doc.unallocatedAmountPaise;
    delete doc.unallocatedAmount;
    delete doc.proofUrl;
  }
  return doc;
}

/** Serialize logistics shipment operationally (zero wholesale cost/margin leakage). */
export function serializePurchaseShipment(shipment: any): any {
  if (!shipment) return null;
  return toPlainObject(shipment);
}

/** Serialize SupplierPurchaseInvoice with full financial variance for authorized roles and stripped rates/variances for staff. */
export function serializeSupplierPurchaseInvoice(invoice: any, userRole?: string): any {
  if (!invoice) return null;
  const doc = toPlainObject(invoice);
  const financial = isFinancialAuthorized(userRole);

  if (!financial) {
    delete doc.actualSubtotalPaise;
    delete doc.actualDiscountTotalPaise;
    delete doc.actualGstTotalPaise;
    delete doc.actualInvoiceTotalPaise;
    delete doc.expectedComparableTotalPaise;
    delete doc.totalVariancePaise;
    // Supplier invoice attachments expose confidential wholesale rates & commercial totals
    doc.hasAttachment = Boolean(doc.attachmentUrl);
    delete doc.attachmentUrl;
  } else {
    doc.hasAttachment = Boolean(doc.attachmentUrl);
  }

  if (Array.isArray(doc.items)) {
    doc.items = doc.items.map((item: any) => {
      const i = { ...item };
      const flags = new Set<string>(Array.isArray(i.discrepancyFlags) ? i.discrepancyFlags : []);
      i.hasRateMismatch = flags.has('RATE_MISMATCH');
      i.hasGstMismatch = flags.has('GST_MISMATCH');
      i.hasDiscountMismatch = flags.has('DISCOUNT_MISMATCH');
      i.hasMrpMismatch = flags.has('MRP_MISMATCH');
      i.hasHsnMismatch = flags.has('HSN_MISMATCH');
      i.hasExcessQty = flags.has('EXCESS_RECEIPT');
      i.hasStaffFlaggedRateMismatch = flags.has('STAFF_FLAGGED_RATE_MISMATCH');

      if (!financial) {
        delete i.wholesaleRatePerPackage;
        delete i.wholesaleRatePerPackagePaise;
        delete i.agreedRatePerPackagePaise;
        delete i.rateVariancePerPackagePaise;
        delete i.expectedGstPercent;
        delete i.expectedTaxBasis;
        delete i.expectedGstAmountPaise;
        delete i.gstVariancePaise;
        delete i.expectedDiscountAmountPaise;
        delete i.discountVariancePaise;
        delete i.expectedLineTotalPaise;
        delete i.lineTotalVariancePaise;
        delete i.taxableAmountPaise;
        delete i.gstAmountPaise;
        delete i.lineTotalAmount;
        delete i.lineTotalAmountPaise;
        delete i.discountAmount;
        delete i.discountAmountPaise;
        delete i.discountPercent;
        delete i.approvedRatePerPackagePaise;
      }
      return i;
    });
  }

  return doc;
}

export function serializeSupplierPurchaseInvoices(invoices: any[], userRole?: string): any[] {
  return invoices.map((inv) => serializeSupplierPurchaseInvoice(inv, userRole));
}

/**
 * Serialize HarvestSettlement with strict API confidentiality for Buyer commission & financial terms.
 * Non-financial roles never receive commission percentages, commission amounts, override audit,
 * or paymentDueDaysSnapshot, while operational buyer snapshots remain intact.
 */
export function serializeHarvestSettlement(settlement: any, userRole?: string): any {
  if (!settlement) return null;
  const doc = toPlainObject(settlement);
  const financial = isFinancialAuthorized(userRole);

  if (doc.buyerId && typeof doc.buyerId === 'object') {
    const cleanBuyer: any = { ...doc.buyerId };
    delete cleanBuyer.normalizedMobile;
    delete cleanBuyer.normalizedAlternateMobile;
    if (!financial) {
      delete cleanBuyer.defaultCommissionPercent;
      delete cleanBuyer.paymentDueDays;
      delete cleanBuyer.bankDetails;
    }
    doc.buyerId = cleanBuyer;
  }

  if (!financial) {
    delete doc.commissionApplicable;
    delete doc.commissionWaived;
    delete doc.defaultCommissionPercentSnapshot;
    delete doc.appliedCommissionPercent;
    delete doc.commissionPercent;
    delete doc.commissionAmountPaise;
    delete doc.buyerCommissionPaise;
    delete doc.buyerCommission;
    delete doc.totalBuyerObligationPaise;
    delete doc.totalBuyerObligation;
    delete doc.combinedBuyerObligationPaise;
    delete doc.combinedBuyerObligation;
    delete doc.kakatiyaEarningsPaise;
    delete doc.verifiedCommissionPaidPaise;
    delete doc.expectedBuyerPaymentToKakatiyaPaise;
    delete doc.pendingKakatiyaReceivablePaise;
    delete doc.commissionOverridden;
    delete doc.commissionOverrideReason;
    delete doc.commissionAuthorizedBy;
    delete doc.commissionAuthorizedByName;
    delete doc.commissionOverriddenAt;
    delete doc.paymentDueDaysSnapshot;
    doc.commissionRestricted = true;
  }

  if (Array.isArray(doc.buyerAllocations)) {
    doc.buyerAllocations = doc.buyerAllocations.map((alloc: any) => {
      if (!alloc || typeof alloc !== 'object') return alloc;
      const a: any = { ...alloc };
      if (a.buyerId && typeof a.buyerId === 'object') {
        const cleanB: any = { ...a.buyerId };
        delete cleanB.normalizedMobile;
        delete cleanB.normalizedAlternateMobile;
        if (!financial) {
          delete cleanB.defaultCommissionPercent;
          delete cleanB.paymentDueDays;
          delete cleanB.bankDetails;
        }
        a.buyerId = cleanB;
      }
      if (!financial) {
        delete a.commissionApplicable;
        delete a.commissionWaived;
        delete a.defaultCommissionPercentSnapshot;
        delete a.appliedCommissionPercent;
        delete a.commissionOverridden;
        delete a.commissionOverrideReason;
        delete a.commissionAuthorizedBy;
        delete a.commissionAuthorizedByName;
        delete a.commissionOverriddenAt;
        delete a.paymentDueDaysSnapshot;
        delete a.buyerCommissionPaise;
        delete a.buyerCommission;
        delete a.totalBuyerObligationPaise;
        delete a.totalBuyerObligation;
        delete a.verifiedCommissionPaidPaise;
        delete a.pendingTotalObligationPaise;
        delete a.pendingKakatiyaReceivablePaise;
        delete a.expectedBuyerPaymentToKakatiyaPaise;
        a.commissionRestricted = true;
      }
      return a;
    });
  }

  return doc;
}

/**
 * Serialize BuyerPayment with confidentiality for buyer commission allocations & bank credentials.
 * Staff and non-financial roles never receive buyer bank details, commission percentages, or
 * internal commission allocation breakdowns while retaining operational verification & tracking info.
 */
export function serializeBuyerPayment(payment: any, userRole?: string): any {
  if (!payment) return null;
  const doc = toPlainObject(payment);
  const financial = isFinancialAuthorized(userRole);

  const isPopulatedBuyer =
    Boolean(doc.buyerId) &&
    typeof doc.buyerId === 'object' &&
    !doc.buyerId._bsontype &&
    typeof doc.buyerId.toHexString !== 'function' &&
    ('buyerName' in doc.buyerId || 'buyerCode' in doc.buyerId);
  if (isPopulatedBuyer) {
    const cleanB: any = { ...doc.buyerId };
    delete cleanB.normalizedMobile;
    delete cleanB.normalizedAlternateMobile;
    if (!financial) {
      delete cleanB.defaultCommissionPercent;
      delete cleanB.paymentDueDays;
      delete cleanB.bankDetails;
    }
    doc.buyerId = cleanB;
  } else if (doc.buyerId && typeof doc.buyerId === 'object') {
    doc.buyerId = doc.buyerId._id ? String(doc.buyerId._id) : typeof doc.buyerId.toString === 'function' && !String(doc.buyerId).includes('[object') ? String(doc.buyerId) : undefined;
  }

  if (!financial) {
    delete doc.payerAccountRef;
    delete doc.receivingAccountRef;
    if (Array.isArray(doc.allocations)) {
      doc.allocations = doc.allocations.map((a: any) => {
        if (a?.purpose === 'BUYER_COMMISSION') {
          return {
            ...a,
            purpose: 'APPROVED_FEE',
            commissionRestricted: true,
          };
        }
        return a;
      });
    }
    if (Array.isArray(doc.requestedAllocations)) {
      doc.requestedAllocations = doc.requestedAllocations.filter((a: any) => a?.purpose !== 'BUYER_COMMISSION');
    }
    doc.commissionRestricted = true;
  }
  return doc;
}

export function serializeBuyerPayments(payments: any[], userRole?: string): any[] {
  return payments.map((p) => serializeBuyerPayment(p, userRole));
}

export function serializeHarvestSettlements(settlements: any[], userRole?: string): any[] {
  return settlements.map((s) => serializeHarvestSettlement(s, userRole));
}

export function serializeOperationalHarvest(record: any, userRole?: string): any {
  if (!record) return null;
  const doc = serializeHarvestSettlement(record, userRole);
  const financial = isFinancialAuthorized(userRole);
  if (doc.farmerId && typeof doc.farmerId === 'object') {
    const f = { ...doc.farmerId };
    if (!financial) {
      delete f.notes;
      delete f.totalCredit;
      delete f.totalCreditPaise;
      delete f.creditLimit;
      delete f.creditLimitPaise;
    }
    doc.farmerId = f;
  }
  return doc;
}

export function serializeOperationalHarvests(records: any[], userRole?: string): any[] {
  return records.map((r) => serializeOperationalHarvest(r, userRole));
}
