// unitConversion.ts — deterministic unit conversion to baseStockUnit

const DIRECT_METRIC_CONVERSIONS: Record<string, Record<string, number>> = {
  kg: { g: 0.001, gram: 0.001, grams: 0.001, kg: 1, kgs: 1 },
  g: { kg: 1000, kgs: 1000, g: 1, gram: 1, grams: 1 },
  l: { ml: 0.001, l: 1, ltr: 1, litre: 1, litres: 1, liter: 1, liters: 1 },
  ml: { l: 1000, ltr: 1000, litre: 1000, litres: 1000, ml: 1 },
};

/**
 * Normalise a quantity expressed in `enteredUnit` into the product's `baseStockUnit`.
 * Example:
 * - enteredQuantity = 4, enteredUnit = 'bag', packSize = 25, baseStockUnit = 'kg' -> 100
 * - enteredQuantity = 5, enteredUnit = 'kg', packSize = 25, baseStockUnit = 'kg' -> 5
 * - enteredQuantity = 500, enteredUnit = 'g', packSize = 1, baseStockUnit = 'kg' -> 0.5
 */
export interface CustomUnitConversion {
  unit: string;
  factorToBase: number;
}

export function normaliseQuantity(
  enteredQuantity: number,
  enteredUnit: string,
  packSize?: number,
  baseStockUnit?: string,
  customConversions?: ReadonlyArray<CustomUnitConversion>
): number {
  const qty = Number(enteredQuantity);
  if (!Number.isFinite(qty) || qty < 0) {
    throw new RangeError(`Invalid quantity: ${enteredQuantity}`);
  }

  const unit = (enteredUnit || '').trim().toLowerCase();
  const base = (baseStockUnit || '').trim().toLowerCase();

  if (base && unit === base) {
    return qty;
  }

  if (Array.isArray(customConversions)) {
    const customMatch = customConversions.find(
      (c) => String(c?.unit || '').trim().toLowerCase() === unit && Number(c?.factorToBase) > 0
    );
    if (customMatch) {
      return Math.round(qty * Number(customMatch.factorToBase) * 1_000_000) / 1_000_000;
    }
  }

  if (base && DIRECT_METRIC_CONVERSIONS[base]?.[unit]) {
    return Math.round(qty * DIRECT_METRIC_CONVERSIONS[base][unit] * 1_000_000) / 1_000_000;
  }

  // Legacy behaviour when baseStockUnit is omitted: kg/g/l/ml represent direct units
  if (!base && (!packSize || ['kg', 'g', 'l', 'ml'].includes(unit))) {
    return qty;
  }

  if (!packSize || packSize <= 0) {
    return qty;
  }

  return Math.round(qty * packSize * 1_000_000) / 1_000_000;
}
