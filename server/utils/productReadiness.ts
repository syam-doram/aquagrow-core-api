import {
  computeAccountingGrossProfitPaise,
  computePurchaseDiscountPercentPaise,
  convertTaxBasisPaise,
  toPaiseOptional,
  type AccountingGrossProfitResult,
} from './money.js';
import { computeBaseUnitsPerPackage, validateProductUnitConfig } from './packageConversion.js';

export type PricingBasis = 'per_package' | 'per_base_unit';

export interface NormalizedProductPricing {
  pricingBasis: PricingBasis;
  baseUnitsPerPackage: number;
  gstRate: number;
  purchaseTaxBasis: 'inclusive' | 'exclusive';
  sellingTaxBasis: 'inclusive' | 'exclusive';
  mrpPerPackagePaise: number | null;
  mrpPerBaseUnitPaise: number | null;
  purchaseRatePerPackagePaise: number | null;
  purchaseRateInclGstPerPackagePaise: number | null;
  purchaseRateExclGstPerPackagePaise: number | null;
  purchaseDiscountPercent: number | null;
  landedCostInclGstPerPackagePaise: number | null;
  landedCostNetExclGstPerPackagePaise: number | null;
  sellingRatePerPackagePaise: number | null;
  sellingRateInclGstPerPackagePaise: number | null;
  sellingRateExclGstPerPackagePaise: number | null;
  sellingRatePerBaseUnitPaise: number | null;
  cashSellingDiscountPercent: number | null;
  cashSellingRatePerPackagePaise: number | null;
  cashSellingRateInclGstPerPackagePaise: number | null;
  cashSellingRateExclGstPerPackagePaise: number | null;
  cashSellingRatePerBaseUnitPaise: number | null;
  creditSellingDiscountPercent: number | null;
  creditSellingRatePerPackagePaise: number | null;
  creditSellingRateInclGstPerPackagePaise: number | null;
  creditSellingRateExclGstPerPackagePaise: number | null;
  creditSellingRatePerBaseUnitPaise: number | null;
  cashProfit: AccountingGrossProfitResult | null;
  creditProfit: AccountingGrossProfitResult | null;
  belowCostCash: boolean;
  belowCostCredit: boolean;
  belowCostWarning: boolean;
  creditBelowCashWarning: boolean;
  wholesaleExceedsMrp: boolean;
}

/**
 * Normalizes MRP, wholesale purchase rate, and approved selling rate onto the
 * SAME package and tax basis so comparisons, margin math, and billing remain consistent.
 *
 * Package-based pricing ('per_package') is the default across Shop ERP unless explicitly 'per_base_unit'.
 */
export function computeNormalizedProductPricing(product: any): NormalizedProductPricing {
  const baseUnitsPerPackage = computeBaseUnitsPerPackage({
    packageType: product?.packageType,
    packSize: product?.packSize,
    unit: product?.unit || product?.baseStockUnit,
    baseStockUnit: product?.baseStockUnit,
    unitConversions: product?.unitConversions,
  });
  const pricingBasis: PricingBasis =
    product?.pricingBasis === 'per_base_unit' ? 'per_base_unit' : 'per_package';

  const gstNum = product?.gstRate != null && Number.isFinite(Number(product.gstRate))
    ? Math.max(0, Number(product.gstRate))
    : 0;
  const purchaseTaxBasis: 'inclusive' | 'exclusive' =
    product?.rateTaxBasis === 'exclusive' ? 'exclusive' : 'inclusive';
  const sellingTaxBasis: 'inclusive' | 'exclusive' =
    product?.gstInclusive === false ? 'exclusive' : 'inclusive';

  const rawMrpPaise =
    product?.mrpPaise != null ? Number(product.mrpPaise) : toPaiseOptional(product?.mrp) ?? null;
  const rawSellPaise =
    product?.approvedSellingRatePaise != null
      ? Number(product.approvedSellingRatePaise)
      : toPaiseOptional(product?.approvedSellingRate) ?? null;
  const rawCashPaise =
    product?.cashSellingRatePaise != null
      ? Number(product.cashSellingRatePaise)
      : toPaiseOptional(product?.cashSellingRate) ?? null;
  const rawCreditPaise =
    product?.creditSellingRatePaise != null
      ? Number(product.creditSellingRatePaise)
      : toPaiseOptional(product?.creditSellingRate) ?? null;
  const rawPurchasePaise =
    product?.purchaseRatePaise != null
      ? Number(product.purchaseRatePaise)
      : toPaiseOptional(product?.purchaseRate) ?? null;
  const rawLandedUnitPaise =
    product?.landedCostPerUnitPaise != null
      ? Number(product.landedCostPerUnitPaise)
      : toPaiseOptional(product?.landedCostPerUnit) ?? null;

  const mrpPerPackagePaise = rawMrpPaise;
  const mrpPerBaseUnitPaise =
    rawMrpPaise != null && baseUnitsPerPackage > 0 ? Math.round(rawMrpPaise / baseUnitsPerPackage) : rawMrpPaise;

  const scaleSellingRate = (paise: number | null): { pkg: number | null; unit: number | null } => {
    if (paise == null) return { pkg: null, unit: null };
    if (pricingBasis === 'per_base_unit') {
      return { pkg: Math.round(paise * baseUnitsPerPackage), unit: paise };
    }
    return {
      pkg: paise,
      unit: baseUnitsPerPackage > 0 ? Math.round(paise / baseUnitsPerPackage) : paise,
    };
  };

  const legacySellScaled = scaleSellingRate(rawSellPaise);
  let sellingRatePerPackagePaise: number | null = legacySellScaled.pkg;
  let sellingRatePerBaseUnitPaise: number | null = legacySellScaled.unit;

  const cashScaled = scaleSellingRate(rawCashPaise);
  const creditScaled = scaleSellingRate(rawCreditPaise);

  let purchaseRatePerPackagePaise: number | null = null;
  if (rawPurchasePaise != null) {
    purchaseRatePerPackagePaise =
      pricingBasis === 'per_base_unit'
        ? Math.round(rawPurchasePaise * baseUnitsPerPackage)
        : rawPurchasePaise;
  }

  const sellingRateInclGstPerPackagePaise =
    sellingRatePerPackagePaise != null
      ? convertTaxBasisPaise(sellingRatePerPackagePaise, gstNum, sellingTaxBasis, 'inclusive')
      : null;
  const sellingRateExclGstPerPackagePaise =
    sellingRatePerPackagePaise != null
      ? convertTaxBasisPaise(sellingRatePerPackagePaise, gstNum, sellingTaxBasis, 'exclusive')
      : null;

  // Cash & Credit rates derived via MRP discount are always GST-inclusive; fallback to raw legacy selling rate so gstInclusive=false is not double-taxed.
  const cashRateExplicit = cashScaled.pkg != null;
  const creditRateExplicit = creditScaled.pkg != null;
  const cashSellingRatePerPackagePaise = cashRateExplicit
    ? cashScaled.pkg!
    : sellingRatePerPackagePaise;
  const creditSellingRatePerPackagePaise = creditRateExplicit
    ? creditScaled.pkg!
    : sellingRatePerPackagePaise;

  if (sellingRatePerPackagePaise == null && cashSellingRatePerPackagePaise != null) {
    sellingRatePerPackagePaise = cashSellingRatePerPackagePaise;
    sellingRatePerBaseUnitPaise =
      baseUnitsPerPackage > 0
        ? Math.round(cashSellingRatePerPackagePaise / baseUnitsPerPackage)
        : cashSellingRatePerPackagePaise;
  }

  const cashSellingRateInclGstPerPackagePaise =
    cashSellingRatePerPackagePaise != null
      ? (cashRateExplicit
          ? cashSellingRatePerPackagePaise
          : (sellingRateInclGstPerPackagePaise ?? cashSellingRatePerPackagePaise))
      : null;
  const cashSellingRateExclGstPerPackagePaise =
    cashSellingRateInclGstPerPackagePaise != null
      ? convertTaxBasisPaise(cashSellingRateInclGstPerPackagePaise, gstNum, 'inclusive', 'exclusive')
      : null;
  const cashSellingRatePerBaseUnitPaise =
    cashScaled.unit != null
      ? cashScaled.unit
      : cashSellingRatePerPackagePaise != null && baseUnitsPerPackage > 0
        ? Math.round(cashSellingRatePerPackagePaise / baseUnitsPerPackage)
        : cashSellingRatePerPackagePaise;

  const creditSellingRateInclGstPerPackagePaise =
    creditSellingRatePerPackagePaise != null
      ? (creditRateExplicit
          ? creditSellingRatePerPackagePaise
          : (sellingRateInclGstPerPackagePaise ?? creditSellingRatePerPackagePaise))
      : null;
  const creditSellingRateExclGstPerPackagePaise =
    creditSellingRateInclGstPerPackagePaise != null
      ? convertTaxBasisPaise(creditSellingRateInclGstPerPackagePaise, gstNum, 'inclusive', 'exclusive')
      : null;
  const creditSellingRatePerBaseUnitPaise =
    creditScaled.unit != null
      ? creditScaled.unit
      : creditSellingRatePerPackagePaise != null && baseUnitsPerPackage > 0
        ? Math.round(creditSellingRatePerPackagePaise / baseUnitsPerPackage)
        : creditSellingRatePerPackagePaise;

  const effectiveSellingTaxBasis: 'inclusive' | 'exclusive' =
    cashRateExplicit || creditRateExplicit ? 'inclusive' : sellingTaxBasis;

  const deriveDiscountOnMrp = (
    explicitDisc: any,
    rateInclPaise: number | null,
    explicitRatePresent: boolean
  ): number | null => {
    const hasConfiguredRate = explicitRatePresent || sellingRatePerPackagePaise != null;
    if (!hasConfiguredRate && (explicitDisc == null || Number(explicitDisc) === 0)) {
      return null;
    }
    if (explicitDisc != null && explicitDisc !== '' && Number.isFinite(Number(explicitDisc))) {
      return Number(explicitDisc);
    }
    if (mrpPerPackagePaise != null && mrpPerPackagePaise > 0 && rateInclPaise != null) {
      return Math.round(((mrpPerPackagePaise - rateInclPaise) / mrpPerPackagePaise) * 10000) / 100;
    }
    return null;
  };
  const cashSellingDiscountPercent = deriveDiscountOnMrp(
    product?.cashSellingDiscountPercent,
    cashSellingRateInclGstPerPackagePaise,
    cashRateExplicit
  );
  const creditSellingDiscountPercent = deriveDiscountOnMrp(
    product?.creditSellingDiscountPercent,
    creditSellingRateInclGstPerPackagePaise,
    creditRateExplicit
  );

  const purchaseRateInclGstPerPackagePaise =
    purchaseRatePerPackagePaise != null
      ? convertTaxBasisPaise(purchaseRatePerPackagePaise, gstNum, purchaseTaxBasis, 'inclusive')
      : null;
  const purchaseRateExclGstPerPackagePaise =
    purchaseRatePerPackagePaise != null
      ? convertTaxBasisPaise(purchaseRatePerPackagePaise, gstNum, purchaseTaxBasis, 'exclusive')
      : null;

  const purchaseDiscountPercent =
    mrpPerPackagePaise != null && mrpPerPackagePaise > 0 && purchaseRateInclGstPerPackagePaise != null
      ? computePurchaseDiscountPercentPaise(mrpPerPackagePaise, purchaseRateInclGstPerPackagePaise)
      : null;

  const landedCostInclGstPerPackagePaise =
    rawLandedUnitPaise != null && rawLandedUnitPaise > 0
      ? (pricingBasis === 'per_base_unit'
          ? rawLandedUnitPaise
          : (baseUnitsPerPackage > 0 ? Math.round(rawLandedUnitPaise * baseUnitsPerPackage) : rawLandedUnitPaise))
      : purchaseRateInclGstPerPackagePaise;

  let landedCostNetExclGstPerPackagePaise: number | null = null;
  if (rawLandedUnitPaise != null && rawLandedUnitPaise > 0 && landedCostInclGstPerPackagePaise != null) {
    if (gstNum > 0 && purchaseRateInclGstPerPackagePaise != null && landedCostInclGstPerPackagePaise >= purchaseRateInclGstPerPackagePaise) {
      const allocatedFreightPaise = landedCostInclGstPerPackagePaise - purchaseRateInclGstPerPackagePaise;
      landedCostNetExclGstPerPackagePaise = (purchaseRateExclGstPerPackagePaise ?? 0) + allocatedFreightPaise;
    } else if (gstNum > 0) {
      landedCostNetExclGstPerPackagePaise = convertTaxBasisPaise(landedCostInclGstPerPackagePaise, gstNum, 'inclusive', 'exclusive');
    } else {
      landedCostNetExclGstPerPackagePaise = landedCostInclGstPerPackagePaise;
    }
  } else {
    landedCostNetExclGstPerPackagePaise = purchaseRateExclGstPerPackagePaise;
  }

  const cashProfit =
    cashSellingRateInclGstPerPackagePaise != null && landedCostNetExclGstPerPackagePaise != null && landedCostNetExclGstPerPackagePaise > 0
      ? computeAccountingGrossProfitPaise({
          sellingPricePaise: cashSellingRateInclGstPerPackagePaise,
          landedCostNetPaise: landedCostNetExclGstPerPackagePaise,
          gstPercent: gstNum,
          gstInclusive: true,
        })
      : null;

  const creditProfit =
    creditSellingRateInclGstPerPackagePaise != null && landedCostNetExclGstPerPackagePaise != null && landedCostNetExclGstPerPackagePaise > 0
      ? computeAccountingGrossProfitPaise({
          sellingPricePaise: creditSellingRateInclGstPerPackagePaise,
          landedCostNetPaise: landedCostNetExclGstPerPackagePaise,
          gstPercent: gstNum,
          gstInclusive: true,
        })
      : null;

  const belowCostCash = Boolean(cashProfit && cashProfit.grossProfitPaise < 0);
  const belowCostCredit = Boolean(creditProfit && creditProfit.grossProfitPaise < 0);
  const belowCostWarning = belowCostCash || belowCostCredit;
  const creditBelowCashWarning = Boolean(
    cashSellingRateInclGstPerPackagePaise != null &&
      creditSellingRateInclGstPerPackagePaise != null &&
      creditSellingRateInclGstPerPackagePaise < cashSellingRateInclGstPerPackagePaise
  );

  const wholesaleExceedsMrp = Boolean(
    mrpPerPackagePaise != null &&
      mrpPerPackagePaise > 0 &&
      purchaseRateInclGstPerPackagePaise != null &&
      purchaseRateInclGstPerPackagePaise > mrpPerPackagePaise
  );

  return {
    pricingBasis,
    baseUnitsPerPackage,
    gstRate: gstNum,
    purchaseTaxBasis,
    sellingTaxBasis: effectiveSellingTaxBasis,
    mrpPerPackagePaise,
    mrpPerBaseUnitPaise,
    purchaseRatePerPackagePaise,
    purchaseRateInclGstPerPackagePaise,
    purchaseRateExclGstPerPackagePaise,
    purchaseDiscountPercent,
    landedCostInclGstPerPackagePaise,
    landedCostNetExclGstPerPackagePaise,
    sellingRatePerPackagePaise,
    sellingRateInclGstPerPackagePaise: sellingRateInclGstPerPackagePaise ?? cashSellingRateInclGstPerPackagePaise,
    sellingRateExclGstPerPackagePaise: sellingRateExclGstPerPackagePaise ?? cashSellingRateExclGstPerPackagePaise,
    sellingRatePerBaseUnitPaise,
    cashSellingDiscountPercent,
    cashSellingRatePerPackagePaise,
    cashSellingRateInclGstPerPackagePaise,
    cashSellingRateExclGstPerPackagePaise,
    cashSellingRatePerBaseUnitPaise,
    creditSellingDiscountPercent,
    creditSellingRatePerPackagePaise,
    creditSellingRateInclGstPerPackagePaise,
    creditSellingRateExclGstPerPackagePaise,
    creditSellingRatePerBaseUnitPaise,
    cashProfit,
    creditProfit,
    belowCostCash,
    belowCostCredit,
    belowCostWarning,
    creditBelowCashWarning,
    wholesaleExceedsMrp,
  };
}

export interface ProductBillingError {
  code:
    | 'INVALID_UNIT_CONFIGURATION'
    | 'SELLING_RATE_NOT_APPROVED'
    | 'MISSING_MRP'
    | 'SELLING_RATE_EXCEEDS_MRP'
    | 'INVALID_GST_RATE'
    | 'TAX_CLASSIFICATION_UNVERIFIED'
    | 'MISSING_HSN_CODE'
    | 'INSUFFICIENT_STOCK';
  message: string;
}

export interface ProductConfigReadiness {
  mrpPaise: number | null;
  approvedSellingRatePaise: number | null;
  purchaseRatePaise: number | null;
  pricing: NormalizedProductPricing;
  billingEligible: boolean;
  sellableNow: boolean;
  billingErrors: ProductBillingError[];
  primaryErrorCode: ProductBillingError['code'] | null;
  primaryErrorMessage: string | null;
  adminReviewRequired: boolean;
  adminReviewFlags: string[];
}

const APPROVED_ZERO_GST_STATUSES = new Set(['exempt', 'nil_rated', 'zero_rated']);

/**
 * Evaluates whether a Product has valid, complete required pricing & verified tax config
 * for billing and computes non-mutating Admin review flags.
 *
 * Strictly compares MRP and approved selling rate on the SAME package + GST-inclusive basis,
 * and does NOT treat unverified default gstRate=0 as an approved tax classification.
 */
export function evaluateProductBillingReadiness(
  product: any,
  options: { checkStock?: boolean } = {}
): ProductConfigReadiness {
  const name = product?.name || product?.code || 'Product';
  const pricing = computeNormalizedProductPricing(product);
  const mrpPaise =
    product?.mrpPaise != null ? Number(product.mrpPaise) : toPaiseOptional(product?.mrp) ?? null;
  const approvedSellingRatePaise =
    pricing.cashSellingRatePerPackagePaise ??
    pricing.creditSellingRatePerPackagePaise ??
    (product?.approvedSellingRatePaise != null
      ? Number(product.approvedSellingRatePaise)
      : toPaiseOptional(product?.approvedSellingRate) ?? null);
  const purchaseRatePaise =
    product?.purchaseRatePaise != null
      ? Number(product.purchaseRatePaise)
      : toPaiseOptional(product?.purchaseRate) ?? null;

  const gstNum = product?.gstRate == null ? null : Number(product.gstRate);
  const taxStatus = String(product?.taxClassificationStatus || '').trim();
  const hasHsn = Boolean(product?.hsnCode && String(product.hsnCode).trim());
  const stockQty = Number(product?.stockQuantity || 0);

  const billingErrors: ProductBillingError[] = [];
  const adminReviewFlags: string[] = [];

  const unitValidation = validateProductUnitConfig(product);
  if (!unitValidation.valid) {
    billingErrors.push({
      code: 'INVALID_UNIT_CONFIGURATION',
      message: `Product "${name}" configuration invalid: ${unitValidation.reason}.`,
    });
    adminReviewFlags.push('INVALID_UNIT_CONFIGURATION');
  }

  if (approvedSellingRatePaise == null || approvedSellingRatePaise <= 0) {
    billingErrors.push({
      code: 'SELLING_RATE_NOT_APPROVED',
      message: `Product "${name}" has no approved selling rate. Owner/Admin configuration required before billing.`,
    });
    adminReviewFlags.push('MISSING_APPROVED_SELLING_RATE');
  }

  if (mrpPaise == null || mrpPaise <= 0) {
    billingErrors.push({
      code: 'MISSING_MRP',
      message: `Product "${name}" is missing a valid MRP. Admin pricing configuration required before billing.`,
    });
    adminReviewFlags.push('MISSING_MRP');
  }

  if (
    pricing.mrpPerPackagePaise != null &&
    pricing.mrpPerPackagePaise > 0 &&
    ((pricing.sellingRateInclGstPerPackagePaise != null &&
      pricing.sellingRateInclGstPerPackagePaise > pricing.mrpPerPackagePaise) ||
      (pricing.cashSellingRateInclGstPerPackagePaise != null &&
        pricing.cashSellingRateInclGstPerPackagePaise > pricing.mrpPerPackagePaise) ||
      (pricing.creditSellingRateInclGstPerPackagePaise != null &&
        pricing.creditSellingRateInclGstPerPackagePaise > pricing.mrpPerPackagePaise))
  ) {
    billingErrors.push({
      code: 'SELLING_RATE_EXCEEDS_MRP',
      message: `Product "${name}" (${product?.code || product?._id}) has GST-inclusive package selling rate above MRP. Admin pricing correction required.`,
    });
    adminReviewFlags.push('SELLING_RATE_EXCEEDS_MRP');
  }

  if (gstNum == null || !Number.isFinite(gstNum) || gstNum < 0 || gstNum > 28) {
    billingErrors.push({
      code: 'INVALID_GST_RATE',
      message: `Product "${name}" has invalid GST tax configuration.`,
    });
    adminReviewFlags.push('INVALID_GST_RATE');
  } else if (gstNum === 0) {
    const isExplicitlyApprovedZero =
      APPROVED_ZERO_GST_STATUSES.has(taxStatus) || product?.taxVerified === true;
    if (!isExplicitlyApprovedZero) {
      billingErrors.push({
        code: 'TAX_CLASSIFICATION_UNVERIFIED',
        message: `Product "${name}" has unverified default 0% GST. Admin tax classification (taxable slab or verified exempt/nil/zero-rated) is required before billing.`,
      });
      adminReviewFlags.push('UNVERIFIED_TAX_CLASSIFICATION');
    }
  }

  if (!hasHsn) {
    billingErrors.push({
      code: 'MISSING_HSN_CODE',
      message: `Product "${name}" is missing an HSN code. Admin tax configuration required before billing.`,
    });
    adminReviewFlags.push('MISSING_HSN_CODE');
  }

  if (purchaseRatePaise == null || purchaseRatePaise <= 0) {
    adminReviewFlags.push('MISSING_PURCHASE_RATE');
  }
  if (pricing.wholesaleExceedsMrp) {
    adminReviewFlags.push('WHOLESALE_EXCEEDS_MRP');
  }
  if (pricing.belowCostWarning) {
    adminReviewFlags.push('BELOW_COST_SELLING');
  }
  if (product?.pendingPriceReview?.hasPending) {
    adminReviewFlags.push('PENDING_PRICE_APPROVAL');
  }

  if (stockQty <= 0) {
    adminReviewFlags.push('NO_OPENING_STOCK_BATCHES');
    if (options.checkStock) {
      billingErrors.push({
        code: 'INSUFFICIENT_STOCK',
        message: `Product "${name}" has no available sellable stock.`,
      });
    }
  }

  return {
    mrpPaise,
    approvedSellingRatePaise,
    purchaseRatePaise,
    pricing,
    billingEligible: billingErrors.length === 0,
    sellableNow: billingErrors.length === 0 && stockQty > 0,
    billingErrors,
    primaryErrorCode: billingErrors[0]?.code ?? null,
    primaryErrorMessage: billingErrors[0]?.message ?? null,
    adminReviewRequired: adminReviewFlags.length > 0,
    adminReviewFlags,
  };
}
