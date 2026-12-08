import { normaliseQuantity } from './unitConversion.js';

export const PACKAGE_TYPES = ['Bag', 'Bottle', 'Packet', 'Box', 'Can', 'Piece'] as const;
export type PackageType = (typeof PACKAGE_TYPES)[number];

export const ALLOWED_BASE_STOCK_UNITS = [
  'kg',
  'g',
  'L',
  'ml',
  'pcs',
  'Bag',
  'Bottle',
  'Packet',
  'Box',
  'Can',
  'Piece',
] as const;

const METRIC_UNIT_CANONICAL: Record<string, string> = {
  kg: 'kg',
  kgs: 'kg',
  g: 'g',
  gram: 'g',
  grams: 'g',
  l: 'L',
  ltr: 'L',
  litre: 'L',
  litres: 'L',
  liter: 'L',
  liters: 'L',
  ml: 'ml',
};

const CONTAINER_UNIT_CANONICAL: Record<string, string> = {
  bag: 'Bag',
  bags: 'Bag',
  bottle: 'Bottle',
  bottles: 'Bottle',
  packet: 'Packet',
  packets: 'Packet',
  pkt: 'Packet',
  box: 'Box',
  boxes: 'Box',
  can: 'Can',
  cans: 'Can',
  piece: 'Piece',
  pieces: 'Piece',
  pcs: 'pcs',
  pc: 'pcs',
  unit: 'Piece',
  units: 'Piece',
  jar: 'Bottle',
  jars: 'Bottle',
  tin: 'Can',
  tins: 'Can',
  sachet: 'Packet',
  sachets: 'Packet',
};

const CONTAINER_UNITS = new Set([
  'bag',
  'bags',
  'bottle',
  'bottles',
  'packet',
  'packets',
  'pkt',
  'box',
  'boxes',
  'can',
  'cans',
  'piece',
  'pieces',
  'pcs',
  'pc',
  'unit',
  'units',
  'jar',
  'jars',
  'tin',
  'tins',
  'sachet',
  'sachets',
]);

export function canonicalizeStockUnit(raw?: string | null): string | null {
  const clean = String(raw || '').trim();
  if (!clean || /^\d+(\.\d+)?$/.test(clean)) return null;
  const lower = clean.toLowerCase();
  if (METRIC_UNIT_CANONICAL[lower]) return METRIC_UNIT_CANONICAL[lower];
  if (CONTAINER_UNIT_CANONICAL[lower]) return CONTAINER_UNIT_CANONICAL[lower];
  return null;
}

export function isValidStockUnit(raw?: string | null): boolean {
  return canonicalizeStockUnit(raw) !== null;
}

export function normalizePackageType(raw?: string | null, fallbackUnit?: string | null): PackageType {
  const input = String(raw || fallbackUnit || '').trim().toLowerCase();
  if (input.startsWith('bag')) return 'Bag';
  if (input.startsWith('bottle')) return 'Bottle';
  if (input.startsWith('packet') || input === 'pkt' || input.startsWith('sachet')) return 'Packet';
  if (input.startsWith('box')) return 'Box';
  if (input.startsWith('can') || input.startsWith('tin')) return 'Can';
  if (input.startsWith('piece') || input === 'pcs' || input === 'pc' || input === 'unit') return 'Piece';
  return 'Bag';
}

export function isValidPackageType(raw?: string | null): raw is PackageType {
  if (!raw) return false;
  return (PACKAGE_TYPES as readonly string[]).includes(String(raw).trim());
}

export function isPackageContainerUnit(unit?: string | null, productPackageType?: string | null): boolean {
  const clean = String(unit || '').trim().toLowerCase();
  if (!clean) return false;
  if (CONTAINER_UNITS.has(clean)) return true;
  if (productPackageType && clean === String(productPackageType).trim().toLowerCase()) return true;
  return false;
}

export function normalizeInvoiceNumberKey(raw: string): string {
  return String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
}

export interface ProductUnitValidationResult {
  valid: boolean;
  baseStockUnitValid: boolean;
  measurementUnitValid: boolean;
  packageTypeValid: boolean;
  rawBaseStockUnit: string;
  rawMeasurementUnit: string;
  effectiveBaseUnit: string | null;
  effectivePackUnit: string | null;
  suggestedBaseStockUnit: string | null;
  reason: string | null;
}

export function validateProductUnitConfig(product: {
  packageType?: string | null;
  packSize?: number | null;
  unit?: string | null;
  baseStockUnit?: string | null;
}): ProductUnitValidationResult {
  const rawBase = String(product?.baseStockUnit || '').trim();
  const rawUnit = String(product?.unit || '').trim();
  const baseCanonical = canonicalizeStockUnit(rawBase);
  const unitCanonical = canonicalizeStockUnit(rawUnit);
  const pkgValid = !product?.packageType || isValidPackageType(String(product.packageType).trim());

  const baseStockUnitValid = Boolean(baseCanonical);
  const measurementUnitValid = rawUnit ? Boolean(unitCanonical) : true;
  const packSizeNum = Number(product?.packSize ?? 1);
  const packSizeValid = product?.packSize == null || (Number.isFinite(packSizeNum) && packSizeNum > 0);

  // Suggest expected valid base unit when legacy numeric junk like "2" / "5" / "1" is stored in baseStockUnit
  const suggestedBaseStockUnit =
    baseCanonical ||
    unitCanonical ||
    (pkgValid && product?.packageType ? normalizePackageType(product.packageType) : 'kg');

  const reasons: string[] = [];
  if (!pkgValid) {
    reasons.push(`Invalid package type "${product?.packageType}"`);
  }
  if (!packSizeValid) {
    reasons.push(`Invalid pack size "${product?.packSize}" (must be positive)`);
  }
  if (!rawBase) {
    if (!rawUnit && !product?.packageType) {
      reasons.push('Missing baseStockUnit and measurement unit');
    } else if (rawUnit && !unitCanonical) {
      reasons.push(`Invalid measurement unit "${rawUnit}"`);
    }
  } else if (!baseCanonical) {
    reasons.push(
      `Invalid Base Stock Unit "${rawBase}" — expected "${suggestedBaseStockUnit}" (update in Admin Product Master)`
    );
  }
  if (rawUnit && !unitCanonical) {
    reasons.push(`Invalid measurement unit "${rawUnit}" — expected kg, g, L, ml, or pcs`);
  }

  return {
    valid: reasons.length === 0,
    baseStockUnitValid: rawBase ? baseStockUnitValid : Boolean(unitCanonical || product?.packageType),
    measurementUnitValid,
    packageTypeValid: pkgValid,
    rawBaseStockUnit: rawBase,
    rawMeasurementUnit: rawUnit,
    effectiveBaseUnit: baseCanonical || unitCanonical || null,
    effectivePackUnit: unitCanonical || baseCanonical || null,
    suggestedBaseStockUnit,
    reason: reasons.length > 0 ? reasons.join('; ') : null,
  };
}

/**
 * Computes how many base stock units equal ONE package of a product.
 * Examples:
 * - Bag, 25 kg, baseStockUnit='kg' -> 25
 * - Bottle, 500 ml, baseStockUnit='L' -> 0.5
 * - Bottle, 500 g, unit='g', malformed baseStockUnit='2' -> 500 (falls back cleanly to validated unit)
 * - Bottle, 500 ml, baseStockUnit='bottle' -> 1
 * - Box, 10 pcs, baseStockUnit='pcs' -> 10 (or 1 if baseStockUnit='box')
 */
export function computeBaseUnitsPerPackage(product: {
  packageType?: string | null;
  packSize?: number | null;
  unit?: string | null;
  baseStockUnit?: string | null;
  unitConversions?: ReadonlyArray<{ unit: string; factorToBase: number }>;
}): number {
  const unitInfo = validateProductUnitConfig(product);
  const rawBase = String(product?.baseStockUnit || '').trim().toLowerCase();
  const base = (unitInfo.baseStockUnitValid
    ? rawBase
    : (unitInfo.effectiveBaseUnit || '')).toLowerCase();
  const pkgTypeLower = normalizePackageType(product?.packageType, product?.unit).toLowerCase();
  const packUnit = String(unitInfo.effectivePackUnit || product?.unit || base || '').trim().toLowerCase();
  const packSize = Number(product?.packSize ?? 1);
  const safePackSize = Number.isFinite(packSize) && packSize > 0 ? packSize : 1;

  if (!base) return safePackSize;
  if (base === pkgTypeLower || CONTAINER_UNITS.has(base)) {
    // Stock is counted in whole containers/pieces unless packUnit matches base cleanly (e.g. Box of 10 pcs with base='pcs')
    if (base === 'pcs' || base === 'pc' || base === 'piece' || base === 'pieces') {
      if (packUnit === 'pcs' || packUnit === 'pc' || packUnit === 'piece' || packUnit === 'pieces') {
        return safePackSize;
      }
    }
    return 1;
  }

  try {
    const converted = normaliseQuantity(safePackSize, packUnit || base, undefined, base, product?.unitConversions);
    return Number.isFinite(converted) && converted > 0 ? converted : 1;
  } catch {
    return 1;
  }
}

export function roundQtyPrecision(val: number): number {
  return Math.round((Number(val) || 0) * 1_000_000) / 1_000_000;
}

export function baseQtyToPackages(baseQty: number, baseUnitsPerPackage: number): number {
  const qty = Number(baseQty) || 0;
  const factor = Number(baseUnitsPerPackage) > 0 ? Number(baseUnitsPerPackage) : 1;
  return roundQtyPrecision(qty / factor);
}

export function packagesToBaseQty(packages: number, baseUnitsPerPackage: number): number {
  const pkgs = Number(packages) || 0;
  const factor = Number(baseUnitsPerPackage) > 0 ? Number(baseUnitsPerPackage) : 1;
  return roundQtyPrecision(pkgs * factor);
}

export function isWholePackageQty(packages: number): boolean {
  const p = Number(packages);
  return Number.isFinite(p) && Math.abs(p - Math.round(p)) < 1e-6;
}

export function formatPackageLabel(product: {
  packageType?: string | null;
  packSize?: number | null;
  unit?: string | null;
  baseStockUnit?: string | null;
}): string {
  const pkg = normalizePackageType(product?.packageType, product?.unit);
  const size = product?.packSize != null && Number(product.packSize) > 0 ? Number(product.packSize) : null;
  const unitInfo = validateProductUnitConfig(product);
  const mUnit = unitInfo.effectivePackUnit || unitInfo.effectiveBaseUnit || '';
  if (size && mUnit) return `${pkg} (${size} ${mUnit})`;
  return pkg;
}

export function formatPackageAndBaseDisplay(
  baseQty: number,
  product: {
    packageType?: string | null;
    packSize?: number | null;
    unit?: string | null;
    baseStockUnit?: string | null;
    unitConversions?: ReadonlyArray<{ unit: string; factorToBase: number }>;
  }
): {
  packages: number;
  baseQty: number;
  packageType: PackageType;
  baseUnitLabel: string;
  packageLabel: string;
  secondaryLabel: string;
  formatted: string;
} {
  const factor = computeBaseUnitsPerPackage(product);
  const pkgType = normalizePackageType(product?.packageType, product?.unit);
  const unitInfo = validateProductUnitConfig(product);
  const baseUnitLabel = unitInfo.effectiveBaseUnit || pkgType;
  const packages = baseQtyToPackages(baseQty, factor);
  const roundedBase = roundQtyPrecision(baseQty);
  const pkgWord = Math.abs(packages) === 1 ? pkgType : `${pkgType}${pkgType === 'Box' ? 'es' : 's'}`;
  const packageLabel = `${packages} ${pkgWord}`;
  const secondaryLabel = `${roundedBase} ${baseUnitLabel}`;
  const formatted = factor === 1 && baseUnitLabel.toLowerCase() === pkgType.toLowerCase()
    ? packageLabel
    : `${packageLabel} (${secondaryLabel})`;
  return {
    packages,
    baseQty: roundedBase,
    packageType: pkgType,
    baseUnitLabel,
    packageLabel,
    secondaryLabel,
    formatted,
  };
}
