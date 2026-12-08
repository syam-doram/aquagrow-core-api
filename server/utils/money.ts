/**
 * money.ts — Deterministic integer-paise currency math helpers.
 * All Shop ERP financial calculations MUST run in integer paise (1 INR = 100 paise)
 * to prevent IEEE-754 floating-point drift across GST, discounts, splits, and ledgers.
 */

const SCALE_TEN = 10n;

function assertFiniteInput(value: number | string, label = 'amount'): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RangeError(`Invalid ${label}: expected finite number`);
    }
    // Avoid scientific notation edge cases cleanly
    return value.toString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || !/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(trimmed)) {
      throw new RangeError(`Invalid ${label}: "${value}" is not a valid decimal number`);
    }
    return trimmed;
  }
  throw new TypeError(`Invalid ${label}: unsupported type ${typeof value}`);
}

/**
 * Parse a decimal string/number into an exact { scaled: bigint, scalePow: number }.
 */
function parseDecimalToScaled(value: number | string, label = 'number'): { scaled: bigint; scalePow: number } {
  const raw = assertFiniteInput(value, label);
  const numCheck = Number(raw);
  if (!Number.isFinite(numCheck)) {
    throw new RangeError(`Invalid ${label}: overflow`);
  }

  // Handle exponential form like 1e-7 cleanly
  const normalized = raw.includes('e') || raw.includes('E') ? numCheck.toFixed(10).replace(/0+$/, '').replace(/\.$/, '') : raw;
  const negative = normalized.startsWith('-');
  const unsigned = normalized.replace(/^[+-]/, '');
  const [intPart = '0', fracPart = ''] = unsigned.split('.');
  const cleanFrac = fracPart.replace(/0+$/, '');
  const digits = `${intPart}${cleanFrac}` || '0';
  const magnitude = BigInt(digits);
  return {
    scaled: negative ? -magnitude : magnitude,
    scalePow: cleanFrac.length,
  };
}

/** Round BigInt numerator / denominator half-away-from-zero to safe integer number. */
export function divideBigIntHalfAway(numerator: bigint, denominator: bigint): number {
  if (denominator <= 0n) throw new RangeError('Denominator must be positive');
  const negative = numerator < 0n;
  const absNum = negative ? -numerator : numerator;
  const q = absNum / denominator;
  const r = absNum % denominator;
  const rounded = r * 2n >= denominator ? q + 1n : q;
  const signed = negative ? -rounded : rounded;
  const asNum = Number(signed);
  if (!Number.isSafeInteger(asNum)) {
    throw new RangeError(`Integer paise overflow: ${signed.toString()}`);
  }
  return asNum;
}

/** Validate that a value is a safe integer paise amount. */
export function assertSafeIntegerPaise(paise: number, label = 'amountPaise'): number {
  if (typeof paise !== 'number' || !Number.isSafeInteger(paise)) {
    throw new RangeError(`${label} must be a safe integer paise value (got ${String(paise)})`);
  }
  return paise;
}

export function assertNonNegativePaise(paise: number, label = 'amountPaise'): number {
  assertSafeIntegerPaise(paise, label);
  if (paise < 0) {
    throw new RangeError(`${label} must be >= 0 (got ${paise})`);
  }
  return paise;
}

/** Convert rupees (number or decimal string) to exact integer paise (rounded half-away-from-zero). */
export function toPaise(rupees: number | string): number {
  const { scaled, scalePow } = parseDecimalToScaled(rupees, 'rupees');
  if (scalePow <= 2) {
    const factor = SCALE_TEN ** BigInt(2 - scalePow);
    const val = Number(scaled * factor);
    return assertSafeIntegerPaise(val, 'paise');
  }
  const divisor = SCALE_TEN ** BigInt(scalePow - 2);
  return divideBigIntHalfAway(scaled, divisor);
}

export function toPaiseOptional(rupees: number | string | null | undefined): number | undefined {
  if (rupees === null || rupees === undefined || rupees === '') return undefined;
  return toPaise(rupees);
}

/** Convert integer paise back to rupee number for display / legacy mirror compatibility. */
export function fromPaise(paise: number): number {
  if (!Number.isFinite(paise)) return 0;
  return Math.round(paise) / 100;
}

/** Sum integer paise values strictly. */
export function sumPaise(values: ReadonlyArray<number>): number {
  let total = 0;
  for (const v of values) {
    total += assertSafeIntegerPaise(v, 'sum item paise');
    assertSafeIntegerPaise(total, 'sum total paise');
  }
  return total;
}

/**
 * Exact multiplication: ratePaise * quantity (supports decimal quantities e.g. 30.01 kg or 0.5 kg).
 */
export function multiplyRatePaiseByQty(ratePaise: number, quantity: number | string): number {
  assertNonNegativePaise(ratePaise, 'ratePaise');
  const { scaled, scalePow } = parseDecimalToScaled(quantity, 'quantity');
  if (scaled < 0n) throw new RangeError('quantity cannot be negative');
  const divisor = SCALE_TEN ** BigInt(scalePow);
  return divideBigIntHalfAway(BigInt(ratePaise) * scaled, divisor);
}

/**
 * Percentage calculation in integer paise: returns discountPaise and netPaise summing exactly to amountPaise.
 */
export function applyDiscountPercentPaise(
  amountPaise: number,
  discountPercent: number | string = 0
): { grossPaise: number; discountPaise: number; netPaise: number } {
  assertNonNegativePaise(amountPaise, 'amountPaise');
  const { scaled, scalePow } = parseDecimalToScaled(discountPercent, 'discountPercent');
  if (scaled < 0n || Number(discountPercent) > 100) {
    throw new RangeError(`discountPercent must be between 0 and 100 (got ${discountPercent})`);
  }
  const divisor = 100n * (SCALE_TEN ** BigInt(scalePow));
  const discountPaise = divideBigIntHalfAway(BigInt(amountPaise) * scaled, divisor);
  const clampedDiscount = Math.min(amountPaise, Math.max(0, discountPaise));
  return {
    grossPaise: amountPaise,
    discountPaise: clampedDiscount,
    netPaise: amountPaise - clampedDiscount,
  };
}

export interface LinePricingPaiseInput {
  ratePaise: number;
  quantity: number | string;
  discountPercent?: number | string;
  gstPercent?: number | string;
  gstInclusive?: boolean;
}

export interface LinePricingPaiseResult {
  unitPricePaise: number;
  grossPaise: number;
  discountPaise: number;
  netBeforeGstPaise: number;
  taxablePaise: number;
  gstPaise: number;
  totalPaise: number;
}

/**
 * Computes complete line-item pricing (gross, discount, GST inclusive/exclusive, taxable, total)
 * exclusively using exact integer paise math.
 */
export function computeLinePricingPaise(input: LinePricingPaiseInput): LinePricingPaiseResult {
  const unitPricePaise = assertNonNegativePaise(input.ratePaise, 'ratePaise');
  const grossPaise = multiplyRatePaiseByQty(unitPricePaise, input.quantity);
  const { discountPaise, netPaise } = applyDiscountPercentPaise(grossPaise, input.discountPercent ?? 0);

  const gstPctNum = Number(input.gstPercent ?? 0);
  if (!Number.isFinite(gstPctNum) || gstPctNum < 0 || gstPctNum > 100) {
    throw new RangeError(`Invalid gstPercent: ${input.gstPercent}`);
  }

  if (gstPctNum === 0 || netPaise === 0) {
    return {
      unitPricePaise,
      grossPaise,
      discountPaise,
      netBeforeGstPaise: netPaise,
      taxablePaise: netPaise,
      gstPaise: 0,
      totalPaise: netPaise,
    };
  }

  const { scaled: gstScaled, scalePow } = parseDecimalToScaled(gstPctNum, 'gstPercent');
  const scaleFactor = SCALE_TEN ** BigInt(scalePow);
  const hundredScaled = 100n * scaleFactor;
  const inclusive = input.gstInclusive !== false;

  if (inclusive) {
    // taxable = net * 100 / (100 + gst)
    const taxablePaise = divideBigIntHalfAway(BigInt(netPaise) * hundredScaled, hundredScaled + gstScaled);
    const gstPaise = netPaise - taxablePaise;
    return {
      unitPricePaise,
      grossPaise,
      discountPaise,
      netBeforeGstPaise: netPaise,
      taxablePaise,
      gstPaise,
      totalPaise: netPaise,
    };
  }

  // exclusive: gst = net * gst / 100; total = net + gst
  const gstPaise = divideBigIntHalfAway(BigInt(netPaise) * gstScaled, hundredScaled);
  return {
    unitPricePaise,
    grossPaise,
    discountPaise,
    netBeforeGstPaise: netPaise,
    taxablePaise: netPaise,
    gstPaise,
    totalPaise: netPaise + gstPaise,
  };
}

/**
 * Proportionally allocate `totalPaise` across integer/numeric `weights` with zero remainder loss.
 */
export function allocateProRataPaise(totalPaise: number, weights: ReadonlyArray<number>): number[] {
  assertNonNegativePaise(totalPaise, 'totalPaise');
  if (!weights.length) return [];

  const cleanWeights = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const weightSum = cleanWeights.reduce((acc, w) => acc + w, 0);

  if (weightSum <= 0) {
    // Fallback equal split when all weights are zero
    const base = Math.floor(totalPaise / weights.length);
    let rem = totalPaise - base * weights.length;
    return weights.map(() => {
      const add = rem > 0 ? 1 : 0;
      if (rem > 0) rem -= 1;
      return base + add;
    });
  }

  const scaledTotal = BigInt(totalPaise);
  const scaledWeights = cleanWeights.map((w) => BigInt(Math.round(w * 10000)));
  const scaledWeightSum = scaledWeights.reduce((acc, w) => acc + w, 0n);

  const allocations = scaledWeights.map((w) => Number((scaledTotal * w) / scaledWeightSum));
  let remainder = totalPaise - allocations.reduce((a, b) => a + b, 0);

  // Largest weight index first for deterministic remainder distribution
  const order = cleanWeights
    .map((w, idx) => ({ w, idx }))
    .sort((a, b) => b.w - a.w)
    .map((x) => x.idx);

  let cursor = 0;
  while (remainder > 0) {
    allocations[order[cursor % order.length]] += 1;
    remainder -= 1;
    cursor += 1;
  }
  return allocations;
}

export interface PurchaseLineCostInput {
  ratePaise: number;
  billedQty: number | string;
  freeQty?: number | string;
  discountPercent?: number | string;
  discountAmountPaise?: number;
  gstPercent?: number | string;
  rateTaxBasis?: 'inclusive' | 'exclusive';
}

export interface PurchaseLineCostResult {
  grossPaise: number;
  discountPaise: number;
  taxablePaise: number;
  gstPaise: number;
  totalPayablePaise: number;
  billedQty: number;
  freeQty: number;
  totalUnitsReceived: number;
  effectiveUnitCostPaise: number;
}

/**
 * Exact integer-paise wholesale purchase cost calculation supporting % or flat discounts,
 * inclusive/exclusive GST, and supplier free scheme quantities diluting per-unit landed cost.
 */
export function computePurchaseLineCostPaise(input: PurchaseLineCostInput): PurchaseLineCostResult {
  const ratePaise = assertNonNegativePaise(input.ratePaise, 'ratePaise');
  const billedQtyNum = Number(input.billedQty);
  const freeQtyNum = Math.max(0, Number(input.freeQty ?? 0));
  if (!Number.isFinite(billedQtyNum) || billedQtyNum < 0) {
    throw new RangeError(`Invalid billedQty: ${input.billedQty}`);
  }

  const grossPaise = multiplyRatePaiseByQty(ratePaise, billedQtyNum);
  const { discountPaise: pctDiscountPaise } = applyDiscountPercentPaise(grossPaise, input.discountPercent ?? 0);
  const flatDiscountPaise = input.discountAmountPaise != null
    ? assertNonNegativePaise(Math.round(input.discountAmountPaise), 'discountAmountPaise')
    : 0;
  const discountPaise = Math.min(grossPaise, pctDiscountPaise + flatDiscountPaise);
  const netAfterDiscPaise = grossPaise - discountPaise;

  const gstPctNum = Number(input.gstPercent ?? 0);
  if (!Number.isFinite(gstPctNum) || gstPctNum < 0 || gstPctNum > 100) {
    throw new RangeError(`Invalid gstPercent: ${input.gstPercent}`);
  }

  let taxablePaise = netAfterDiscPaise;
  let gstPaise = 0;
  let totalPayablePaise = netAfterDiscPaise;

  if (gstPctNum > 0 && netAfterDiscPaise > 0) {
    const { scaled: gstScaled, scalePow } = parseDecimalToScaled(gstPctNum, 'gstPercent');
    const scaleFactor = SCALE_TEN ** BigInt(scalePow);
    const hundredScaled = 100n * scaleFactor;
    if (input.rateTaxBasis === 'inclusive') {
      taxablePaise = divideBigIntHalfAway(BigInt(netAfterDiscPaise) * hundredScaled, hundredScaled + gstScaled);
      gstPaise = netAfterDiscPaise - taxablePaise;
      totalPayablePaise = netAfterDiscPaise;
    } else {
      gstPaise = divideBigIntHalfAway(BigInt(netAfterDiscPaise) * gstScaled, hundredScaled);
      totalPayablePaise = netAfterDiscPaise + gstPaise;
    }
  }

  const totalUnitsReceived = Math.round((billedQtyNum + freeQtyNum) * 1_000_000) / 1_000_000;
  let effectiveUnitCostPaise = 0;
  if (totalUnitsReceived > 0 && totalPayablePaise > 0) {
    const { scaled: unitsScaled, scalePow: unitsScale } = parseDecimalToScaled(totalUnitsReceived, 'totalUnitsReceived');
    const scaleMul = SCALE_TEN ** BigInt(unitsScale);
    effectiveUnitCostPaise = divideBigIntHalfAway(BigInt(totalPayablePaise) * scaleMul, unitsScaled);
  }

  return {
    grossPaise,
    discountPaise,
    taxablePaise,
    gstPaise,
    totalPayablePaise,
    billedQty: billedQtyNum,
    freeQty: freeQtyNum,
    totalUnitsReceived,
    effectiveUnitCostPaise,
  };
}

export interface ProfitMetricsResult {
  sellingPricePaise: number;
  landedCostPaise: number;
  grossProfitPaise: number;
  /** Gross profit as % of selling price: ((sell - cost) / sell) * 100 */
  profitMarginPercent: number;
  /** Markup as % over landed cost: ((sell - cost) / cost) * 100 */
  markupPercent: number | null;
}

export interface AccountingGrossProfitResult {
  grossSellingPaise: number;
  outputGstPaise: number;
  netRevenuePaise: number;
  landedCostNetPaise: number;
  grossProfitPaise: number;
  grossMarginPercent: number;
  markupPercent: number | null;
}

/** Convert integer paise cleanly between GST-inclusive and GST-exclusive basis using exact BigInt division. */
export function convertTaxBasisPaise(
  amountPaise: number,
  gstPercent: number | string = 0,
  fromBasis: 'inclusive' | 'exclusive',
  toBasis: 'inclusive' | 'exclusive'
): number {
  const clean = assertNonNegativePaise(amountPaise, 'amountPaise');
  if (fromBasis === toBasis || clean === 0) return clean;
  const gstPctNum = Number(gstPercent ?? 0);
  if (!Number.isFinite(gstPctNum) || gstPctNum < 0 || gstPctNum > 100) {
    throw new RangeError(`Invalid gstPercent: ${gstPercent}`);
  }
  if (gstPctNum === 0) return clean;

  const { scaled: gstScaled, scalePow } = parseDecimalToScaled(gstPctNum, 'gstPercent');
  const hundredScaled = 100n * (SCALE_TEN ** BigInt(scalePow));
  if (fromBasis === 'exclusive' && toBasis === 'inclusive') {
    const gstPaise = divideBigIntHalfAway(BigInt(clean) * gstScaled, hundredScaled);
    return clean + gstPaise;
  }
  return divideBigIntHalfAway(BigInt(clean) * hundredScaled, hundredScaled + gstScaled);
}

/** Calculate Purchase Discount % = ((MRP - GST-inclusive Purchase Rate) / MRP) * 100 using integer paise. */
export function computePurchaseDiscountPercentPaise(
  mrpPaise: number,
  purchaseRateInclGstPaise: number
): number | null {
  assertNonNegativePaise(mrpPaise, 'mrpPaise');
  assertNonNegativePaise(purchaseRateInclGstPaise, 'purchaseRateInclGstPaise');
  if (mrpPaise <= 0) return null;
  return Math.round(((mrpPaise - purchaseRateInclGstPaise) / mrpPaise) * 10000) / 100;
}

/** Calculate GST-inclusive Selling Rate = MRP * (1 - Discount % / 100) strictly in integer paise. */
export function computeSellingRateFromMrpDiscountPaise(
  mrpPaise: number,
  discountPercent: number | string = 0
): number {
  return applyDiscountPercentPaise(mrpPaise, discountPercent).netPaise;
}

/** Calculates exact gross profit and clearly separates Profit Margin % from Markup %. */
export function computeProfitMetricsPaise(params: {
  sellingPricePaise: number;
  landedCostPaise: number;
}): ProfitMetricsResult {
  const sellingPricePaise = assertNonNegativePaise(params.sellingPricePaise, 'sellingPricePaise');
  const landedCostPaise = assertNonNegativePaise(params.landedCostPaise, 'landedCostPaise');
  const grossProfitPaise = sellingPricePaise - landedCostPaise;

  const profitMarginPercent =
    sellingPricePaise > 0 ? Math.round((grossProfitPaise / sellingPricePaise) * 10000) / 100 : 0;
  const markupPercent =
    landedCostPaise > 0 ? Math.round((grossProfitPaise / landedCostPaise) * 10000) / 100 : null;

  return {
    sellingPricePaise,
    landedCostPaise,
    grossProfitPaise,
    profitMarginPercent,
    markupPercent,
  };
}

/**
 * Actual accounting gross profit comparing Net Revenue (excl. Output GST)
 * against Landed Inventory Cost (excl. recoverable Input GST) using integer paise.
 */
export function computeAccountingGrossProfitPaise(params: {
  sellingPricePaise: number;
  landedCostNetPaise: number;
  gstPercent?: number | string;
  gstInclusive?: boolean;
}): AccountingGrossProfitResult {
  const rawSell = assertNonNegativePaise(params.sellingPricePaise, 'sellingPricePaise');
  const landedCostNetPaise = assertNonNegativePaise(params.landedCostNetPaise, 'landedCostNetPaise');
  const gstPctNum = Number(params.gstPercent ?? 0);
  const inclusive = params.gstInclusive !== false;
  const netRevenuePaise = inclusive
    ? convertTaxBasisPaise(rawSell, gstPctNum, 'inclusive', 'exclusive')
    : rawSell;
  const grossSellingPaise = inclusive
    ? rawSell
    : convertTaxBasisPaise(rawSell, gstPctNum, 'exclusive', 'inclusive');
  const outputGstPaise = Math.max(0, grossSellingPaise - netRevenuePaise);
  const metrics = computeProfitMetricsPaise({
    sellingPricePaise: netRevenuePaise,
    landedCostPaise: landedCostNetPaise,
  });

  return {
    grossSellingPaise,
    outputGstPaise,
    netRevenuePaise,
    landedCostNetPaise,
    grossProfitPaise: metrics.grossProfitPaise,
    grossMarginPercent: metrics.profitMarginPercent,
    markupPercent: metrics.markupPercent,
  };
}
