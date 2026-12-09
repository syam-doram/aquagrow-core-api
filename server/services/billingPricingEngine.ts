import crypto from 'node:crypto';
import {
  allocateProRataPaise,
  applyDiscountPercentPaise,
  computeLinePricingPaise,
  computeProfitMetricsPaise,
  convertTaxBasisPaise,
  divideBigIntHalfAway,
  fromPaise,
  multiplyRatePaiseByQty,
  toPaise,
  toPaiseOptional,
} from '../utils/money.js';
import { isPackageContainerUnit } from '../utils/packageConversion.js';
import { evaluateProductBillingReadiness } from '../utils/productReadiness.js';
import { ErpError } from './erpErrors.js';

export type AdditionalDiscountMode = 'none' | 'percent' | 'amount';

export interface BillingLineDiscountInput {
  productId: string;
  batchId?: string;
  quantity: number;
  unit?: string;
  discountMode?: AdditionalDiscountMode;
  discountPercent?: number;
  discountAmount?: number;
  discountAmountPaise?: number;
}

export interface OverallBillDiscountInput {
  mode?: AdditionalDiscountMode;
  value?: number;
  percent?: number;
  amount?: number;
  amountPaise?: number;
}

export interface CalculatedBillingLine {
  productId: string;
  product: any;
  unit: string;
  pricingQty: number;
  quantity: number;
  baseQuantity: number;
  appliedRateMode: 'cash' | 'credit';
  mrpPerPackagePaise: number;
  approvedRatePaise: number;
  sellingTaxBasis: 'inclusive' | 'exclusive';
  gstInclusive: boolean;
  gstPercent: number;
  originalRatePaise: number;
  originalTaxablePaise: number;
  originalGstPaise: number;
  originalTotalPaise: number;
  productDiscountMode: AdditionalDiscountMode;
  productDiscountValue: number;
  productDiscountPaise: number;
  allocatedBillDiscountPaise: number;
  totalDiscountPaise: number;
  effectiveDiscountPercent: number;
  finalUnitPricePaise: number;
  taxableAmountPaise: number;
  gstAmountPaise: number;
  totalPaise: number;
}

export interface CalculatedBillingSummary {
  billingMode: 'cash' | 'credit';
  lines: CalculatedBillingLine[];
  originalTaxablePaise: number;
  originalGstPaise: number;
  originalSubtotalPaise: number;
  productDiscountTotalPaise: number;
  overallDiscountMode: AdditionalDiscountMode;
  overallDiscountValue: number;
  overallDiscountPaise: number;
  discountTotalPaise: number;
  additionalDiscountPercent: number;
  subtotalPaise: number;
  gstTotalPaise: number;
  totalAmountPaise: number;
}

/** Normalize optional line-level additional discount ensuring strictly single mode (percent OR amount) & non-negative bounds. */
export function parseLineDiscountInput(item: BillingLineDiscountInput): {
  mode: AdditionalDiscountMode;
  percent: number;
  amountPaise: number;
} {
  const hasPct = item.discountPercent != null && Number(item.discountPercent) !== 0;
  const hasAmt =
    (item.discountAmountPaise != null && Number(item.discountAmountPaise) !== 0) ||
    (item.discountAmount != null && Number(item.discountAmount) !== 0);

  if (item.discountPercent != null && (!Number.isFinite(Number(item.discountPercent)) || Number(item.discountPercent) < 0 || Number(item.discountPercent) > 100)) {
    throw new ErpError(400, 'INVALID_DISCOUNT_INPUT', 'Product additional discount percentage must be between 0 and 100.');
  }
  const rawAmtPaise =
    item.discountAmountPaise != null
      ? Number(item.discountAmountPaise)
      : item.discountAmount != null
        ? toPaiseOptional(item.discountAmount)
        : 0;
  if (rawAmtPaise == null || !Number.isFinite(rawAmtPaise) || rawAmtPaise < 0) {
    throw new ErpError(400, 'INVALID_DISCOUNT_INPUT', 'Product additional discount amount cannot be negative.');
  }

  if (hasPct && hasAmt) {
    throw new ErpError(400, 'AMBIGUOUS_DISCOUNT_MODE', 'Use either percentage or fixed amount discount at product level, not both.');
  }
  if (item.discountMode === 'percent' || (!item.discountMode && hasPct)) {
    return { mode: Number(item.discountPercent || 0) > 0 ? 'percent' : 'none', percent: Number(item.discountPercent || 0), amountPaise: 0 };
  }
  if (item.discountMode === 'amount' || (!item.discountMode && hasAmt)) {
    const roundedAmt = Math.round(rawAmtPaise);
    return { mode: roundedAmt > 0 ? 'amount' : 'none', percent: 0, amountPaise: roundedAmt };
  }
  return { mode: 'none', percent: 0, amountPaise: 0 };
}

/** Normalize overall invoice discount input ensuring single mode & valid bounds. */
export function parseOverallBillDiscountInput(input?: OverallBillDiscountInput): {
  mode: AdditionalDiscountMode;
  percent: number;
  amountPaise: number;
  displayValue: number;
} {
  if (!input) return { mode: 'none', percent: 0, amountPaise: 0, displayValue: 0 };

  const pctNum =
    input.percent != null
      ? Number(input.percent)
      : input.mode === 'percent' && input.value != null
        ? Number(input.value)
        : 0;
  const rawAmtPaise =
    input.amountPaise != null
      ? Number(input.amountPaise)
      : input.amount != null
        ? toPaiseOptional(input.amount) ?? -1
        : input.mode === 'amount' && input.value != null
          ? toPaiseOptional(input.value) ?? -1
          : 0;

  if (!Number.isFinite(pctNum) || pctNum < 0 || pctNum > 100) {
    throw new ErpError(400, 'INVALID_DISCOUNT_INPUT', 'Overall bill discount percentage must be between 0 and 100.');
  }
  if (!Number.isFinite(rawAmtPaise) || rawAmtPaise < 0) {
    throw new ErpError(400, 'INVALID_DISCOUNT_INPUT', 'Overall bill discount amount cannot be negative.');
  }

  const hasPct = pctNum > 0;
  const hasAmt = rawAmtPaise > 0;
  if (hasPct && hasAmt) {
    throw new ErpError(400, 'AMBIGUOUS_DISCOUNT_MODE', 'Use either percentage or fixed amount for overall bill discount, not both.');
  }
  if (input.mode === 'percent' || (!input.mode && hasPct)) {
    return { mode: pctNum > 0 ? 'percent' : 'none', percent: pctNum, amountPaise: 0, displayValue: pctNum };
  }
  if (input.mode === 'amount' || (!input.mode && hasAmt)) {
    const amt = Math.round(rawAmtPaise);
    return { mode: amt > 0 ? 'amount' : 'none', percent: 0, amountPaise: amt, displayValue: fromPaise(amt) };
  }
  return { mode: 'none', percent: 0, amountPaise: 0, displayValue: 0 };
}

/**
 * Resolves the authoritative selling rate, pricing quantity, and GST basis for a single line.
 * Selling tax basis is strictly independent from purchase tax basis.
 */
export function resolveProductRateForLine(params: {
  product: any;
  billingMode: 'cash' | 'credit';
  billedUnit: string;
  quantity: number;
  baseQuantity: number;
}) {
  const { product: prod, billingMode, billedUnit, quantity, baseQuantity } = params;
  const readiness = evaluateProductBillingReadiness(prod);
  if (!readiness.billingEligible || !readiness.approvedSellingRatePaise) {
    throw new ErpError(
      422,
      readiness.primaryErrorCode || 'SELLING_RATE_NOT_APPROVED',
      readiness.primaryErrorMessage || `Product "${prod.name}" has no approved selling rate. Owner approval required.`
    );
  }

  const normPricing = readiness.pricing;
  const approvedRatePaise = readiness.approvedSellingRatePaise;
  const isExplicitBaseRate = prod.pricingBasis === 'per_base_unit';
  const isLegacyUnpackedFixture =
    prod.pricingBasis == null &&
    prod.packageType == null &&
    !isPackageContainerUnit(billedUnit, prod.packageType);

  let pricingRatePaise: number;
  let pricingQty: number;
  if (isExplicitBaseRate) {
    pricingRatePaise =
      billingMode === 'credit'
        ? (normPricing.creditSellingRatePerBaseUnitPaise ?? normPricing.sellingRatePerBaseUnitPaise ?? approvedRatePaise)
        : (normPricing.cashSellingRatePerBaseUnitPaise ?? normPricing.sellingRatePerBaseUnitPaise ?? approvedRatePaise);
    pricingQty = baseQuantity;
  } else if (isLegacyUnpackedFixture) {
    pricingRatePaise =
      billingMode === 'credit'
        ? (prod.creditSellingRatePaise ?? approvedRatePaise)
        : (prod.cashSellingRatePaise ?? approvedRatePaise);
    pricingQty = quantity;
  } else {
    pricingRatePaise =
      billingMode === 'credit'
        ? (normPricing.creditSellingRatePerPackagePaise ?? normPricing.sellingRatePerPackagePaise ?? approvedRatePaise)
        : (normPricing.cashSellingRatePerPackagePaise ?? normPricing.sellingRatePerPackagePaise ?? approvedRatePaise);
    pricingQty =
      normPricing.baseUnitsPerPackage > 0
        ? Math.round((baseQuantity / normPricing.baseUnitsPerPackage) * 1_000_000) / 1_000_000
        : quantity;
  }

  // Strictly determine selling GST basis from selling pricing metadata, NEVER purchase rateTaxBasis.
  const lineGstInclusive = normPricing.sellingTaxBasis !== 'exclusive';

  return {
    readiness,
    normPricing,
    pricingRatePaise,
    pricingQty,
    gstPercent: Number(prod.gstRate ?? 0),
    gstInclusive: lineGstInclusive,
    sellingTaxBasis: (lineGstInclusive ? 'inclusive' : 'exclusive') as 'inclusive' | 'exclusive',
  };
}

/** Extract taxable and GST amounts from a GST-inclusive total or add GST on a GST-exclusive amount. */
function computeTaxSplitForTargetInclusivePaise(
  targetInclusivePaise: number,
  gstPercent: number,
  gstInclusive: boolean
): { taxablePaise: number; gstPaise: number; totalPaise: number } {
  const safeTarget = Math.max(0, Math.round(targetInclusivePaise));
  if (gstPercent <= 0 || safeTarget === 0) {
    return { taxablePaise: safeTarget, gstPaise: 0, totalPaise: safeTarget };
  }
  if (gstInclusive) {
    const taxablePaise = convertTaxBasisPaise(safeTarget, gstPercent, 'inclusive', 'exclusive');
    return {
      taxablePaise,
      gstPaise: safeTarget - taxablePaise,
      totalPaise: safeTarget,
    };
  }
  // For GST-exclusive items where targetInclusivePaise is the final payable amount,
  // derive the implied discounted taxable base and recompute GST so taxable + gst == safeTarget.
  const taxablePaise = convertTaxBasisPaise(safeTarget, gstPercent, 'inclusive', 'exclusive');
  return {
    taxablePaise,
    gstPaise: safeTarget - taxablePaise,
    totalPaise: safeTarget,
  };
}

/**
 * Authoritative invoice pricing, additional discount, pro-rata overall discount & GST engine.
 * Step 1: Resolve approved Cash/Credit selling rates & pre-discount GST.
 * Step 2: Apply product-level additional discount first (% or ₹).
 * Step 3: Apply overall invoice-level additional discount afterward proportionally across lines.
 * Step 4: Extract (inclusive) or calculate (exclusive) GST on the discounted amounts.
 */
export function calculateBillingTotalsAndDiscounts(params: {
  billingMode: 'cash' | 'credit';
  items: Array<{
    product: any;
    unit: string;
    quantity: number;
    baseQuantity: number;
    discount?: BillingLineDiscountInput;
  }>;
  overallDiscount?: OverallBillDiscountInput;
}): CalculatedBillingSummary {
  const { billingMode, items, overallDiscount } = params;
  const overallParsed = parseOverallBillDiscountInput(overallDiscount);

  const stageLines = items.map((entry) => {
    const resolved = resolveProductRateForLine({
      product: entry.product,
      billingMode,
      billedUnit: entry.unit,
      quantity: entry.quantity,
      baseQuantity: entry.baseQuantity,
    });

    const originalPricing = computeLinePricingPaise({
      ratePaise: resolved.pricingRatePaise,
      quantity: resolved.pricingQty,
      discountPercent: 0,
      gstPercent: resolved.gstPercent,
      gstInclusive: resolved.gstInclusive,
    });

    const discIn = parseLineDiscountInput(
      entry.discount || { productId: String(entry.product._id), quantity: entry.quantity }
    );

    let postProductPricing = originalPricing;
    let productDiscountPaise = 0; // Always expressed as GST-inclusive payable reduction for unified capping
    let productDiscountValue = 0;

    if (discIn.mode === 'percent') {
      productDiscountValue = discIn.percent;
      if (resolved.gstInclusive) {
        postProductPricing = computeLinePricingPaise({
          ratePaise: resolved.pricingRatePaise,
          quantity: resolved.pricingQty,
          discountPercent: discIn.percent,
          gstPercent: resolved.gstPercent,
          gstInclusive: true,
        });
        productDiscountPaise = originalPricing.totalPaise - postProductPricing.totalPaise;
      } else {
        postProductPricing = computeLinePricingPaise({
          ratePaise: resolved.pricingRatePaise,
          quantity: resolved.pricingQty,
          discountPercent: discIn.percent,
          gstPercent: resolved.gstPercent,
          gstInclusive: false,
        });
        productDiscountPaise = originalPricing.totalPaise - postProductPricing.totalPaise;
      }
    } else if (discIn.mode === 'amount') {
      productDiscountValue = fromPaise(discIn.amountPaise);
      if (resolved.gstInclusive) {
        if (discIn.amountPaise > originalPricing.totalPaise) {
          throw new ErpError(
            400,
            'DISCOUNT_EXCEEDS_AMOUNT',
            `Discount ₹${fromPaise(discIn.amountPaise).toFixed(2)} exceeds line amount ₹${fromPaise(originalPricing.totalPaise).toFixed(2)} for "${entry.product.name}".`
          );
        }
        const netIncl = originalPricing.totalPaise - discIn.amountPaise;
        const taxSplit = computeTaxSplitForTargetInclusivePaise(netIncl, resolved.gstPercent, true);
        postProductPricing = {
          unitPricePaise: originalPricing.unitPricePaise,
          grossPaise: originalPricing.grossPaise,
          discountPaise: discIn.amountPaise,
          netBeforeGstPaise: netIncl,
          taxablePaise: taxSplit.taxablePaise,
          gstPaise: taxSplit.gstPaise,
          totalPaise: taxSplit.totalPaise,
        };
        productDiscountPaise = discIn.amountPaise;
      } else {
        // GST-exclusive product: discount amount applies to taxable base, then GST is computed on discounted taxable
        if (discIn.amountPaise > originalPricing.taxablePaise) {
          throw new ErpError(
            400,
            'DISCOUNT_EXCEEDS_AMOUNT',
            `Taxable discount ₹${fromPaise(discIn.amountPaise).toFixed(2)} exceeds taxable amount ₹${fromPaise(originalPricing.taxablePaise).toFixed(2)} for "${entry.product.name}".`
          );
        }
        const netTaxable = originalPricing.taxablePaise - discIn.amountPaise;
        const lineGst =
          resolved.gstPercent > 0 && netTaxable > 0
            ? convertTaxBasisPaise(netTaxable, resolved.gstPercent, 'exclusive', 'inclusive') - netTaxable
            : 0;
        const netTotal = netTaxable + lineGst;
        postProductPricing = {
          unitPricePaise: originalPricing.unitPricePaise,
          grossPaise: originalPricing.grossPaise,
          discountPaise: discIn.amountPaise,
          netBeforeGstPaise: netTaxable,
          taxablePaise: netTaxable,
          gstPaise: lineGst,
          totalPaise: netTotal,
        };
        productDiscountPaise = originalPricing.totalPaise - netTotal;
      }
    }

    return {
      entry,
      resolved,
      originalPricing,
      postProductPricing,
      productDiscountMode: discIn.mode,
      productDiscountValue,
      productDiscountPaise,
    };
  });

  const postProductPayableTotal = stageLines.reduce((s, l) => s + l.postProductPricing.totalPaise, 0);

  let targetOverallPayableReductionPaise = 0;
  let allocatedOverallReductions = stageLines.map(() => 0);

  if (overallParsed.mode === 'percent' && overallParsed.percent > 0 && postProductPayableTotal > 0) {
    const pctRes = applyDiscountPercentPaise(postProductPayableTotal, overallParsed.percent);
    targetOverallPayableReductionPaise = pctRes.discountPaise;
    allocatedOverallReductions = allocateProRataPaise(
      targetOverallPayableReductionPaise,
      stageLines.map((l) => l.postProductPricing.totalPaise)
    );
  } else if (overallParsed.mode === 'amount' && overallParsed.amountPaise > 0) {
    if (overallParsed.amountPaise > postProductPayableTotal) {
      throw new ErpError(
        400,
        'DISCOUNT_EXCEEDS_AMOUNT',
        `Overall bill discount ₹${fromPaise(overallParsed.amountPaise).toFixed(2)} exceeds remaining bill total ₹${fromPaise(postProductPayableTotal).toFixed(2)}.`
      );
    }
    targetOverallPayableReductionPaise = overallParsed.amountPaise;
    allocatedOverallReductions = allocateProRataPaise(
      targetOverallPayableReductionPaise,
      stageLines.map((l) => l.postProductPricing.totalPaise)
    );
  }

  let originalTaxablePaise = 0;
  let originalGstPaise = 0;
  let originalSubtotalPaise = 0;
  let productDiscountTotalPaise = 0;
  let overallDiscountPaise = 0;
  let subtotalPaise = 0;
  let gstTotalPaise = 0;
  let totalAmountPaise = 0;

  const lines: CalculatedBillingLine[] = stageLines.map((s, idx) => {
    const allocatedReduction = allocatedOverallReductions[idx] || 0;
    const preOverall = s.postProductPricing;
    let finalTaxablePaise = preOverall.taxablePaise;
    let finalGstPaise = preOverall.gstPaise;
    let finalTotalPaise = preOverall.totalPaise;

    if (allocatedReduction > 0) {
      if (s.resolved.gstInclusive) {
        const netTarget = Math.max(0, preOverall.totalPaise - allocatedReduction);
        const split = computeTaxSplitForTargetInclusivePaise(netTarget, s.resolved.gstPercent, true);
        finalTaxablePaise = split.taxablePaise;
        finalGstPaise = split.gstPaise;
        finalTotalPaise = split.totalPaise;
      } else if (overallParsed.mode === 'percent') {
        const pctTaxDisc = applyDiscountPercentPaise(preOverall.taxablePaise, overallParsed.percent);
        const netTaxable = pctTaxDisc.netPaise;
        const gstP =
          s.resolved.gstPercent > 0 && netTaxable > 0
            ? convertTaxBasisPaise(netTaxable, s.resolved.gstPercent, 'exclusive', 'inclusive') - netTaxable
            : 0;
        finalTaxablePaise = netTaxable;
        finalGstPaise = gstP;
        finalTotalPaise = netTaxable + gstP;
      } else {
        const netTarget = Math.max(0, preOverall.totalPaise - allocatedReduction);
        const split = computeTaxSplitForTargetInclusivePaise(netTarget, s.resolved.gstPercent, false);
        finalTaxablePaise = split.taxablePaise;
        finalGstPaise = split.gstPaise;
        finalTotalPaise = split.totalPaise;
      }
    }

    const lineOrigTotal = s.originalPricing.totalPaise;
    const lineOverallReduction = Math.max(0, preOverall.totalPaise - finalTotalPaise);
    const totalLineDiscountPaise = Math.max(0, lineOrigTotal - finalTotalPaise);
    const effDiscPct = lineOrigTotal > 0 ? Math.round((totalLineDiscountPaise / lineOrigTotal) * 10000) / 100 : 0;
    const origRateDisplay =
      s.entry.quantity > 0 ? Math.round(lineOrigTotal / s.entry.quantity) : s.resolved.pricingRatePaise;
    const finalUnitPricePaise =
      s.entry.quantity > 0 ? Math.round(finalTotalPaise / s.entry.quantity) : finalTotalPaise;

    originalTaxablePaise += s.originalPricing.taxablePaise;
    originalGstPaise += s.originalPricing.gstPaise;
    originalSubtotalPaise += lineOrigTotal;
    productDiscountTotalPaise += s.productDiscountPaise;
    overallDiscountPaise += lineOverallReduction;
    subtotalPaise += finalTaxablePaise;
    gstTotalPaise += finalGstPaise;
    totalAmountPaise += finalTotalPaise;

    return {
      productId: String(s.entry.product._id),
      product: s.entry.product,
      unit: s.entry.unit,
      pricingQty: s.resolved.pricingQty,
      quantity: s.entry.quantity,
      baseQuantity: s.entry.baseQuantity,
      appliedRateMode: billingMode,
      mrpPerPackagePaise: s.resolved.normPricing.mrpPerPackagePaise ?? 0,
      approvedRatePaise: s.resolved.pricingRatePaise,
      sellingTaxBasis: s.resolved.sellingTaxBasis,
      gstInclusive: s.resolved.gstInclusive,
      gstPercent: s.resolved.gstPercent,
      originalRatePaise: origRateDisplay,
      originalTaxablePaise: s.originalPricing.taxablePaise,
      originalGstPaise: s.originalPricing.gstPaise,
      originalTotalPaise: lineOrigTotal,
      productDiscountMode: s.productDiscountMode,
      productDiscountValue: s.productDiscountValue,
      productDiscountPaise: s.productDiscountPaise,
      allocatedBillDiscountPaise: lineOverallReduction,
      totalDiscountPaise: totalLineDiscountPaise,
      effectiveDiscountPercent: effDiscPct,
      finalUnitPricePaise,
      taxableAmountPaise: finalTaxablePaise,
      gstAmountPaise: finalGstPaise,
      totalPaise: finalTotalPaise,
    };
  });

  const discountTotalPaise = Math.max(0, originalSubtotalPaise - totalAmountPaise);
  const additionalDiscountPercent =
    originalSubtotalPaise > 0
      ? Math.round((discountTotalPaise / originalSubtotalPaise) * 10000) / 100
      : 0;

  return {
    billingMode,
    lines,
    originalTaxablePaise,
    originalGstPaise,
    originalSubtotalPaise,
    productDiscountTotalPaise,
    overallDiscountMode: overallParsed.mode,
    overallDiscountValue: overallParsed.displayValue,
    overallDiscountPaise,
    discountTotalPaise,
    additionalDiscountPercent,
    subtotalPaise,
    gstTotalPaise,
    totalAmountPaise,
  };
}

/** Deterministic SHA-256 fingerprint binding an approval request to exact draft inputs. */
export function computeDraftFingerprint(params: {
  billingMode: 'cash' | 'credit';
  customerType: 'shop_farmer' | 'walk_in';
  farmerId?: string;
  lines: Array<{
    productId: string;
    unit: string;
    quantity: number;
    baseQuantity: number;
    approvedRatePaise: number;
    sellingTaxBasis: string;
    gstPercent: number;
    productDiscountMode: string;
    productDiscountValue: number;
    productDiscountPaise: number;
  }>;
  overallDiscountMode: string;
  overallDiscountValue: number;
  totalDiscountPaise: number;
}): string {
  const normalized = {
    billingMode: params.billingMode,
    customerType: params.customerType,
    farmerId: params.customerType === 'walk_in' ? 'WALK_IN' : String(params.farmerId || ''),
    overallDiscountMode: params.overallDiscountMode || 'none',
    overallDiscountValue: Number(params.overallDiscountValue || 0),
    totalDiscountPaise: Number(params.totalDiscountPaise || 0),
    lines: params.lines.map((l) => ({
      productId: String(l.productId),
      unit: String(l.unit),
      quantity: Number(l.quantity),
      baseQuantity: Number(l.baseQuantity),
      approvedRatePaise: Number(l.approvedRatePaise),
      sellingTaxBasis: l.sellingTaxBasis,
      gstPercent: Number(l.gstPercent),
      productDiscountMode: l.productDiscountMode || 'none',
      productDiscountValue: Number(l.productDiscountValue || 0),
      productDiscountPaise: Number(l.productDiscountPaise || 0),
    })),
  };
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

/**
 * Computes tax-exclusive landed inventory cost across batch allocations, accounting for
 * recoverable input GST when GST > 0 and tax classification is regular taxable (unless batch/shop marks non-recoverable).
 */
export function computeAllocationsCostExclGst(params: {
  allocations: Array<{ batchId?: any; quantity: number; unitCostPaise?: number; purchaseRatePaise?: number }>;
  batchCostLookup?: Map<string, { purchaseRatePaise?: number; landedCostPaise?: number; gstPercent?: number; taxBasis?: string }>;
  gstPercent: number;
  taxClassificationStatus?: string;
  inputGstRecoverable?: boolean;
  fallbackUnitCostPaise?: number;
  totalBaseQuantity: number;
}): { costExclGstPaise: number; grossLandedCostPaise: number; hasMissingCost: boolean } {
  const {
    allocations,
    batchCostLookup,
    gstPercent,
    taxClassificationStatus,
    inputGstRecoverable = true,
    fallbackUnitCostPaise = 0,
    totalBaseQuantity,
  } = params;

  const recoverable =
    inputGstRecoverable &&
    gstPercent > 0 &&
    taxClassificationStatus !== 'exempt' &&
    taxClassificationStatus !== 'nil_rated' &&
    taxClassificationStatus !== 'zero_rated';

  if (!allocations || allocations.length === 0) {
    if (fallbackUnitCostPaise <= 0) {
      return { costExclGstPaise: 0, grossLandedCostPaise: 0, hasMissingCost: true };
    }
    const gross = multiplyRatePaiseByQty(fallbackUnitCostPaise, totalBaseQuantity);
    const net = recoverable ? convertTaxBasisPaise(gross, gstPercent, 'inclusive', 'exclusive') : gross;
    return { costExclGstPaise: net, grossLandedCostPaise: gross, hasMissingCost: false };
  }

  let grossLandedCostPaise = 0;
  let costExclGstPaise = 0;
  let hasMissingCost = false;

  for (const slice of allocations) {
    const bMeta = slice.batchId ? batchCostLookup?.get(String(slice.batchId)) : undefined;
    const rawLandedUnit = Number(slice.unitCostPaise ?? bMeta?.landedCostPaise ?? bMeta?.purchaseRatePaise ?? 0);
    if (rawLandedUnit <= 0) {
      hasMissingCost = true;
      continue;
    }
    const rawPurchUnit = Number(slice.purchaseRatePaise ?? bMeta?.purchaseRatePaise ?? rawLandedUnit);
    const sliceLandedTotal = multiplyRatePaiseByQty(rawLandedUnit, slice.quantity);
    const slicePurchTotal = rawPurchUnit > 0 ? multiplyRatePaiseByQty(rawPurchUnit, slice.quantity) : sliceLandedTotal;
    const allocatedExtra = Math.max(0, sliceLandedTotal - slicePurchTotal);
    const sliceGstPct = Number(bMeta?.gstPercent ?? gstPercent ?? 0);
    const isSliceRecoverable = recoverable && sliceGstPct > 0;
    const sliceNet = isSliceRecoverable
      ? convertTaxBasisPaise(slicePurchTotal, sliceGstPct, 'inclusive', 'exclusive') + allocatedExtra
      : sliceLandedTotal;

    grossLandedCostPaise += sliceLandedTotal;
    costExclGstPaise += sliceNet;
  }

  return { costExclGstPaise, grossLandedCostPaise, hasMissingCost };
}

export function computeAccountingInvoiceProfit(params: {
  summary: CalculatedBillingSummary;
  lineCosts: Array<{ costExclGstPaise: number; hasMissingCost: boolean }>;
}) {
  const { summary, lineCosts } = params;
  const hasMissingCostBatches = lineCosts.some((c) => c.hasMissingCost);
  const totalCostExclGstPaise = lineCosts.reduce((s, c) => s + c.costExclGstPaise, 0);

  const preDiscountMetrics = computeProfitMetricsPaise({
    sellingPricePaise: summary.originalTaxablePaise,
    landedCostPaise: totalCostExclGstPaise,
  });
  const postDiscountMetrics = computeProfitMetricsPaise({
    sellingPricePaise: summary.subtotalPaise,
    landedCostPaise: totalCostExclGstPaise,
  });

  return {
    totalCostExclGstPaise,
    hasMissingCostBatches,
    preDiscountProfitPaise: preDiscountMetrics.grossProfitPaise,
    preDiscountMarginPercent: preDiscountMetrics.profitMarginPercent,
    postDiscountProfitPaise: postDiscountMetrics.grossProfitPaise,
    postDiscountMarginPercent: postDiscountMetrics.profitMarginPercent,
    belowCost: !hasMissingCostBatches && postDiscountMetrics.grossProfitPaise < 0,
  };
}

export interface ReceiptDisplayLine {
  item: any;
  productDiscPaise: number;
  billAllocPaise: number;
  displayTotalPaise: number;
  displayTaxablePaise: number;
  displayGstPaise: number;
}

export interface ReceiptDisplaySummary {
  lines: ReceiptDisplayLine[];
  hasAnyProductDiscount: boolean;
  itemsSubtotalPaise: number;
  billDiscountPaise: number;
  grandTotalPaise: number;
}

/**
 * Computes consistent customer-facing receipt line & summary totals matching Print / PDF / WhatsApp.
 * Separates product-specific additional discounts from pro-rata overall bill discounts so the
 * overall bill discount is shown cleanly in the summary and never deducted twice.
 */
export function computeReceiptDisplaySummary(invoice: any, discountSummary?: any): ReceiptDisplaySummary {
  const items: any[] = Array.isArray(invoice?.items) ? invoice.items : [];
  const dSum = discountSummary || {};
  const totalDiscPaise = Math.max(0, Math.round(Number(invoice?.discountTotalPaise ?? dSum.discountTotalPaise ?? 0)));
  const explicitProdTotal = invoice?.productDiscountTotalPaise ?? dSum.productDiscountTotalPaise;
  const explicitOverall = invoice?.overallDiscountPaise ?? dSum.overallDiscountPaise;

  const productDiscTotal = explicitProdTotal != null ? Math.max(0, Math.round(Number(explicitProdTotal))) : 0;
  const overallDisc =
    explicitOverall != null
      ? Math.max(0, Math.round(Number(explicitOverall)))
      : productDiscTotal === 0 && totalDiscPaise > 0
        ? totalDiscPaise
        : 0;

  const lines: ReceiptDisplayLine[] = items.map((it) => {
    const rawLineDisc = Math.max(0, Math.round(Number(it?.discountAmountPaise ?? 0)));
    const rawLineTotal = Math.max(
      0,
      Math.round(Number(it?.totalPaise ?? Math.round(Number(it?.total ?? 0) * 100)))
    );

    let productDiscPaise = 0;
    let billAllocPaise = 0;

    if (it?.productDiscountPaise != null || it?.allocatedBillDiscountPaise != null) {
      productDiscPaise = Math.max(0, Math.round(Number(it?.productDiscountPaise ?? 0)));
      billAllocPaise = Math.max(0, Math.round(Number(it?.allocatedBillDiscountPaise ?? 0)));
      if (it?.productDiscountPaise == null && it?.allocatedBillDiscountPaise != null) {
        productDiscPaise = Math.max(0, rawLineDisc - billAllocPaise);
      } else if (it?.allocatedBillDiscountPaise == null && it?.productDiscountPaise != null) {
        billAllocPaise = Math.max(0, rawLineDisc - productDiscPaise);
      }
    } else if (productDiscTotal === 0 && overallDisc > 0) {
      productDiscPaise = 0;
      billAllocPaise = rawLineDisc;
    } else if (overallDisc === 0) {
      productDiscPaise = rawLineDisc;
      billAllocPaise = 0;
    } else {
      const gstPct = Math.max(0, Number(it?.gstPercent ?? 0));
      if (it?.discountMode === 'amount' && Number(it?.discountAmount || 0) > 0) {
        const enteredPaise = Math.round(Number(it.discountAmount) * 100);
        const isExclusive = it?.sellingTaxBasis === 'exclusive' || it?.gstInclusive === false;
        const inclReduction =
          isExclusive && gstPct > 0
            ? convertTaxBasisPaise(enteredPaise, gstPct, 'exclusive', 'inclusive')
            : enteredPaise;
        productDiscPaise = Math.min(rawLineDisc, inclReduction);
      } else if (
        it?.discountMode === 'percent' &&
        Number(it?.discountPercent || 0) > 0 &&
        it?.originalTotalPaise != null
      ) {
        const origPaise = Math.max(0, Math.round(Number(it.originalTotalPaise)));
        const discScaled = BigInt(Math.round(Number(it.discountPercent) * 100));
        productDiscPaise = Math.min(rawLineDisc, divideBigIntHalfAway(BigInt(origPaise) * discScaled, 10000n));
      } else {
        productDiscPaise = 0;
      }
      billAllocPaise = Math.max(0, rawLineDisc - productDiscPaise);
    }

    const displayTotalPaise =
      it?.originalTotalPaise != null && productDiscPaise === 0
        ? Math.max(0, Math.round(Number(it.originalTotalPaise)))
        : rawLineTotal + billAllocPaise;

    let displayTaxablePaise = displayTotalPaise;
    let displayGstPaise = 0;
    const gstPct = Math.max(0, Number(it?.gstPercent ?? 0));

    if (billAllocPaise === 0 && it?.taxableAmountPaise != null && it?.gstAmountPaise != null) {
      displayTaxablePaise = Math.max(0, Math.round(Number(it.taxableAmountPaise)));
      displayGstPaise = Math.max(0, Math.round(Number(it.gstAmountPaise)));
    } else if (productDiscPaise === 0 && it?.originalTaxablePaise != null && it?.originalGstPaise != null) {
      displayTaxablePaise = Math.max(0, Math.round(Number(it.originalTaxablePaise)));
      displayGstPaise = Math.max(0, Math.round(Number(it.originalGstPaise)));
    } else if (gstPct > 0 && displayTotalPaise > 0) {
      displayTaxablePaise = convertTaxBasisPaise(displayTotalPaise, gstPct, 'inclusive', 'exclusive');
      displayGstPaise = displayTotalPaise - displayTaxablePaise;
    }

    return {
      item: it,
      productDiscPaise,
      billAllocPaise,
      displayTotalPaise,
      displayTaxablePaise,
      displayGstPaise,
    };
  });

  const hasAnyProductDiscount = lines.some((l) => l.productDiscPaise > 0);
  const itemsSubtotalPaise = lines.reduce((sum, l) => sum + l.displayTotalPaise, 0);
  const grandTotalPaise =
    invoice?.totalAmountPaise != null
      ? Math.max(0, Math.round(Number(invoice.totalAmountPaise)))
      : Math.max(0, Math.round(Number(invoice?.totalAmount || 0) * 100));
  const billDiscountPaise = overallDisc > 0 ? overallDisc : Math.max(0, itemsSubtotalPaise - grandTotalPaise);

  return {
    lines,
    hasAnyProductDiscount,
    itemsSubtotalPaise,
    billDiscountPaise,
    grandTotalPaise,
  };
}
