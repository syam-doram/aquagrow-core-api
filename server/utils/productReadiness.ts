import { toPaiseOptional } from './money.js';
import { computeBaseUnitsPerPackage } from './packageConversion.js';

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
  sellingRatePerPackagePaise: number | null;
  sellingRateInclGstPerPackagePaise: number | null;
  sellingRateExclGstPerPackagePaise: number | null;
  sellingRatePerBaseUnitPaise: number | null;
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
  const rawPurchasePaise =
    product?.purchaseRatePaise != null
      ? Number(product.purchaseRatePaise)
      : toPaiseOptional(product?.purchaseRate) ?? null;

  const mrpPerPackagePaise = rawMrpPaise;
  const mrpPerBaseUnitPaise =
    rawMrpPaise != null && baseUnitsPerPackage > 0 ? Math.round(rawMrpPaise / baseUnitsPerPackage) : rawMrpPaise;

  const convertToInclusive = (paise: number, basis: 'inclusive' | 'exclusive') => {
    if (basis === 'exclusive' && gstNum > 0) {
      return Math.round((paise * (100 + gstNum)) / 100);
    }
    return paise;
  };
  const convertToExclusive = (paise: number, basis: 'inclusive' | 'exclusive') => {
    if (basis === 'inclusive' && gstNum > 0) {
      return Math.round((paise * 100) / (100 + gstNum));
    }
    return paise;
  };

  let sellingRatePerPackagePaise: number | null = null;
  let sellingRatePerBaseUnitPaise: number | null = null;
  if (rawSellPaise != null) {
    if (pricingBasis === 'per_base_unit') {
      sellingRatePerBaseUnitPaise = rawSellPaise;
      sellingRatePerPackagePaise = Math.round(rawSellPaise * baseUnitsPerPackage);
    } else {
      sellingRatePerPackagePaise = rawSellPaise;
      sellingRatePerBaseUnitPaise =
        baseUnitsPerPackage > 0 ? Math.round(rawSellPaise / baseUnitsPerPackage) : rawSellPaise;
    }
  }

  let purchaseRatePerPackagePaise: number | null = null;
  if (rawPurchasePaise != null) {
    purchaseRatePerPackagePaise =
      pricingBasis === 'per_base_unit'
        ? Math.round(rawPurchasePaise * baseUnitsPerPackage)
        : rawPurchasePaise;
  }

  const sellingRateInclGstPerPackagePaise =
    sellingRatePerPackagePaise != null ? convertToInclusive(sellingRatePerPackagePaise, sellingTaxBasis) : null;
  const sellingRateExclGstPerPackagePaise =
    sellingRatePerPackagePaise != null ? convertToExclusive(sellingRatePerPackagePaise, sellingTaxBasis) : null;

  const purchaseRateInclGstPerPackagePaise =
    purchaseRatePerPackagePaise != null ? convertToInclusive(purchaseRatePerPackagePaise, purchaseTaxBasis) : null;
  const purchaseRateExclGstPerPackagePaise =
    purchaseRatePerPackagePaise != null ? convertToExclusive(purchaseRatePerPackagePaise, purchaseTaxBasis) : null;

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
    sellingTaxBasis,
    mrpPerPackagePaise,
    mrpPerBaseUnitPaise,
    purchaseRatePerPackagePaise,
    purchaseRateInclGstPerPackagePaise,
    purchaseRateExclGstPerPackagePaise,
    sellingRatePerPackagePaise,
    sellingRateInclGstPerPackagePaise,
    sellingRateExclGstPerPackagePaise,
    sellingRatePerBaseUnitPaise,
    wholesaleExceedsMrp,
  };
}

export interface ProductBillingError {
  code:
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
    product?.approvedSellingRatePaise != null
      ? Number(product.approvedSellingRatePaise)
      : toPaiseOptional(product?.approvedSellingRate) ?? null;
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
    pricing.sellingRateInclGstPerPackagePaise != null &&
    pricing.sellingRateInclGstPerPackagePaise > pricing.mrpPerPackagePaise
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
