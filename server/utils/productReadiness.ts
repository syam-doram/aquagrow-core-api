import { toPaiseOptional } from './money.js';

export interface ProductBillingError {
  code:
    | 'SELLING_RATE_NOT_APPROVED'
    | 'MISSING_MRP'
    | 'SELLING_RATE_EXCEEDS_MRP'
    | 'INVALID_GST_RATE';
  message: string;
}

export interface ProductConfigReadiness {
  mrpPaise: number | null;
  approvedSellingRatePaise: number | null;
  purchaseRatePaise: number | null;
  billingEligible: boolean;
  billingErrors: ProductBillingError[];
  primaryErrorCode: ProductBillingError['code'] | null;
  primaryErrorMessage: string | null;
  adminReviewRequired: boolean;
  adminReviewFlags: string[];
}

/**
 * Evaluates whether a Product has valid, complete required pricing for billing
 * and computes non-mutating Admin review flags for missing/anomalous fields
 * (e.g. missing rates/HSN/GST confirmation or `approvedSellingRate > mrp` on CPF-12).
 */
export function evaluateProductBillingReadiness(product: any): ProductConfigReadiness {
  const name = product?.name || product?.code || 'Product';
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
    mrpPaise != null &&
    mrpPaise > 0 &&
    approvedSellingRatePaise != null &&
    approvedSellingRatePaise > mrpPaise
  ) {
    billingErrors.push({
      code: 'SELLING_RATE_EXCEEDS_MRP',
      message: `Product "${name}" (${product?.code || product?._id}) has approved selling rate above MRP. Admin pricing correction required.`,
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
    adminReviewFlags.push('ZERO_OR_UNCONFIRMED_GST');
  }

  if (!product?.hsnCode || !String(product.hsnCode).trim()) {
    adminReviewFlags.push('MISSING_HSN_CODE');
  }

  if (purchaseRatePaise == null || purchaseRatePaise <= 0) {
    adminReviewFlags.push('MISSING_PURCHASE_RATE');
  }

  if (product?.batchTracking && Number(product?.stockQuantity || 0) <= 0) {
    adminReviewFlags.push('NO_OPENING_STOCK_BATCHES');
  }

  return {
    mrpPaise,
    approvedSellingRatePaise,
    purchaseRatePaise,
    billingEligible: billingErrors.length === 0,
    billingErrors,
    primaryErrorCode: billingErrors[0]?.code ?? null,
    primaryErrorMessage: billingErrors[0]?.message ?? null,
    adminReviewRequired: adminReviewFlags.length > 0,
    adminReviewFlags,
  };
}
