import { normaliseQuantity } from './unitConversion.js';

export const PACKAGE_TYPES = ['Bag', 'Bottle', 'Packet', 'Box', 'Can', 'Piece'] as const;
export type PackageType = (typeof PACKAGE_TYPES)[number];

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

/**
 * Computes how many base stock units equal ONE package of a product.
 * Examples:
 * - Bag, 25 kg, baseStockUnit='kg' -> 25
 * - Bottle, 500 ml, baseStockUnit='L' -> 0.5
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
  const base = String(product?.baseStockUnit || '').trim().toLowerCase();
  const pkgTypeLower = normalizePackageType(product?.packageType, product?.unit).toLowerCase();
  const packUnit = String(product?.unit || product?.baseStockUnit || '').trim().toLowerCase();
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

export function formatPackageLabel(product: {
  packageType?: string | null;
  packSize?: number | null;
  unit?: string | null;
  baseStockUnit?: string | null;
}): string {
  const pkg = normalizePackageType(product?.packageType, product?.unit);
  const size = product?.packSize != null && Number(product.packSize) > 0 ? Number(product.packSize) : null;
  const mUnit = String(product?.unit || product?.baseStockUnit || '').trim();
  if (size && mUnit) return `${pkg} (${size} ${mUnit})`;
  return pkg;
}
