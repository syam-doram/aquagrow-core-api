/**
 * procurementSyncService.ts — Single Canonical Chronological GRN -> Product Master Sync Engine (Phase 4)
 * ───────────────────────────────────────────────────────────────────────────────────────────────────
 * Deterministic rules:
 * 1. Derives Product procurement snapshot strictly from non-reversed GoodsReceipts ordered
 *    chronologically by effective purchase date (supplierInvoiceDate || receiptDate || createdAt).
 * 2. Backdated GRNs NEVER overwrite newer procurement metadata (latest supplier, rate, landed cost,
 *    received MRP, or procurement reference); they take their proper chronological slot (e.g. becoming
 *    `previousPurchaseRatePaise` if immediately preceding the newest receipt).
 * 3. Preserves multi-supplier history via additive `supplierIds` merging (no single-supplier overwrite).
 * 4. Preserves approved selling configuration (`mrpPaise`, `approvedSellingRatePaise`,
 *    `cashSellingRatePaise`, `cashSellingDiscountPercent`, `creditSellingRatePaise`,
 *    `creditSellingDiscountPercent`, `taxVerified`, `taxClassificationStatus`) untouched during GRN sync.
 * 5. Keeps missing or unconfirmed GST/HSN strictly `unverified` (never defaults missing GST to zero-rated).
 * 6. Runs in integer paise throughout using `utils/money.ts`.
 */
import mongoose from 'mongoose';
import { Batch, Product } from '../db.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { Supplier } from '../models/supplier.js';
import {
  computePurchaseDiscountPercentPaise,
  convertTaxBasisPaise,
  fromPaise,
} from '../utils/money.js';
import { computeBaseUnitsPerPackage } from '../utils/packageConversion.js';

export interface ProcurementObservation {
  goodsReceiptId: mongoose.Types.ObjectId;
  purchaseOrderId?: mongoose.Types.ObjectId;
  supplierId?: mongoose.Types.ObjectId;
  supplierName?: string;
  purchaseDate: Date;
  sortTimeMs: number;
  createdAtMs: number;
  procurementRef: string;
  ratePerPkgPaise: number | null;
  taxBasis: 'inclusive' | 'exclusive';
  gstPercent: number | null;
  hsnCode: string | null;
  discountPercent: number | null;
  discountPaise: number;
  receivedMrpPaise: number | null;
  allocatedExpensePerPackagePaise: number;
  landedCostPerPkgPaise: number | null;
  landedCostPerUnitPaise: number | null;
}

function isQueryReady(model: any): boolean {
  return Boolean(model && typeof model.find === 'function');
}

function attachSession<T>(query: any, session?: mongoose.ClientSession | null): Promise<T> {
  if (session && query && typeof query.session === 'function') {
    return query.session(session);
  }
  return query;
}

/**
 * Recompute Product procurement snapshot & mirror fields chronologically from all active (non-reversed)
 * GoodsReceipts and their linked Batches / PurchaseOrders.
 */
export async function recomputeProductProcurementSync(params: {
  productId: string | mongoose.Types.ObjectId;
  session?: mongoose.ClientSession | null;
}) {
  const { productId, session = null } = params;
  const product: any = await attachSession(Product.findById(productId), session);
  if (!product) return null;

  if (!isQueryReady(GoodsReceipt)) {
    return product;
  }

  const baseUnitsPerPkg = Math.max(1, computeBaseUnitsPerPackage(product));

  const grns: any[] = await attachSession(
    GoodsReceipt.find({
      'items.productId': product._id,
      status: { $nin: ['REVERSED', 'VOIDED'] },
    }),
    session
  );

  if (!grns || grns.length === 0) {
    product.latestPurchaseRate = undefined;
    product.latestPurchaseRatePaise = undefined;
    product.previousPurchaseRate = undefined;
    product.previousPurchaseRatePaise = undefined;
    product.latestPurchaseRateTaxBasis = undefined;
    product.latestPurchaseGstPercent = undefined;
    product.latestPurchaseDiscountPercent = undefined;
    product.latestPurchaseDiscountPaise = undefined;
    product.latestSupplierId = undefined;
    product.latestSupplierName = undefined;
    product.latestPurchaseDate = undefined;
    product.latestReceivedMrp = undefined;
    product.latestReceivedMrpPaise = undefined;
    product.latestAllocatedExpensePerPackagePaise = undefined;
    product.latestBatchLandedCostPerPackage = undefined;
    product.latestBatchLandedCostPerPackagePaise = undefined;
    product.latestProcurementRef = undefined;
    product.latestProcurementGoodsReceiptId = undefined;
    product.latestProcurementPurchaseOrderId = undefined;
    await product.save(session ? { session } : undefined);
    return product;
  }

  const grIds = grns.map((g) => g._id);
  const poIds = [...new Set(grns.map((g) => (g.purchaseOrderId ? String(g.purchaseOrderId) : '')).filter(Boolean))];
  const supIds = [...new Set(grns.map((g) => (g.supplierId ? String(g.supplierId) : '')).filter(Boolean))];

  const [pos, batches, suppliers] = await Promise.all([
    poIds.length > 0 && isQueryReady(PurchaseOrder)
      ? attachSession<any[]>(PurchaseOrder.find({ _id: { $in: poIds } }), session)
      : Promise.resolve([]),
    isQueryReady(Batch)
      ? attachSession<any[]>(Batch.find({ goodsReceiptId: { $in: grIds }, productId: product._id }), session)
      : Promise.resolve([]),
    supIds.length > 0 && isQueryReady(Supplier)
      ? attachSession<any[]>(Supplier.find({ _id: { $in: supIds } }).select('name code'), session)
      : Promise.resolve([]),
  ]);

  const poById = new Map<string, any>((pos || []).map((p) => [String(p._id), p]));
  const batchById = new Map<string, any>((batches || []).map((b) => [String(b._id), b]));
  const supplierById = new Map<string, any>((suppliers || []).map((s) => [String(s._id), s]));

  // Sort oldest -> newest chronologically using supplierInvoiceDate || receiptDate || createdAt
  const sortedGrns = [...grns].sort((a, b) => {
    const tA = new Date(a.supplierInvoiceDate || a.receiptDate || a.createdAt || 0).getTime();
    const tB = new Date(b.supplierInvoiceDate || b.receiptDate || b.createdAt || 0).getTime();
    if (tA !== tB) return tA - tB;
    const cA = new Date(a.createdAt || 0).getTime();
    const cB = new Date(b.createdAt || 0).getTime();
    if (cA !== cB) return cA - cB;
    return String(a._id).localeCompare(String(b._id));
  });

  const observations: ProcurementObservation[] = [];
  const mergedSupplierIds = new Set<string>(
    Array.isArray(product.supplierIds) ? product.supplierIds.map((id: any) => String(id)) : []
  );

  for (const gr of sortedGrns) {
    const po = gr.purchaseOrderId ? poById.get(String(gr.purchaseOrderId)) : null;
    const supIdStr = gr.supplierId ? String(gr.supplierId) : po?.supplierId ? String(po.supplierId) : '';
    const supDoc = supIdStr ? supplierById.get(supIdStr) : null;
    if (supIdStr && mongoose.isValidObjectId(supIdStr)) {
      mergedSupplierIds.add(supIdStr);
    }

    const effectiveDate = new Date(gr.supplierInvoiceDate || gr.receiptDate || gr.createdAt || Date.now());
    const createdMs = new Date(gr.createdAt || effectiveDate).getTime();

    for (const grIt of gr.items || []) {
      if (String(grIt.productId) !== String(product._id)) continue;

      const acceptedPkgs = Number(grIt.acceptedPackages ?? grIt.acceptedQty ?? 0);
      const freePkgs = Number(grIt.freeAcceptedPackages ?? grIt.freeAcceptedQty ?? 0);
      if (acceptedPkgs <= 0 && freePkgs <= 0) continue;

      const poItem = po
        ? (po.items || []).find(
            (x: any) =>
              (grIt.purchaseItemId && String(x._id) === String(grIt.purchaseItemId)) ||
              String(x.productId) === String(product._id)
          )
        : null;

      const batch =
        (grIt.batchId ? batchById.get(String(grIt.batchId)) : null) ||
        (batches || []).find(
          (b: any) =>
            String(b.goodsReceiptId) === String(gr._id) &&
            String(b.productId) === String(product._id) &&
            (!grIt.batchNumber ||
              b.batchNumber === grIt.batchNumber ||
              b.manufacturerBatchNumber === grIt.batchNumber)
        ) ||
        null;

      let ratePerPkgPaise: number | null = null;
      if (grIt.purchaseRatePerPackagePaise != null && Number(grIt.purchaseRatePerPackagePaise) > 0) {
        ratePerPkgPaise = Number(grIt.purchaseRatePerPackagePaise);
      } else if (poItem?.ratePerPackagePaise != null && Number(poItem.ratePerPackagePaise) > 0) {
        ratePerPkgPaise = Number(poItem.ratePerPackagePaise);
      } else if (poItem?.ratePaise != null && Number(poItem.ratePaise) > 0) {
        ratePerPkgPaise = Number(poItem.ratePaise);
      } else if (batch?.purchaseRatePaise != null && Number(batch.purchaseRatePaise) > 0) {
        ratePerPkgPaise = Math.round(Number(batch.purchaseRatePaise) * baseUnitsPerPkg);
      } else if (grIt.purchaseRatePaise != null && Number(grIt.purchaseRatePaise) > 0) {
        ratePerPkgPaise = Math.round(Number(grIt.purchaseRatePaise) * baseUnitsPerPkg);
      }

      const taxBasis: 'inclusive' | 'exclusive' =
        grIt.taxBasis === 'inclusive' || grIt.taxBasis === 'exclusive'
          ? grIt.taxBasis
          : batch?.taxBasis === 'inclusive' || batch?.taxBasis === 'exclusive'
            ? batch.taxBasis
            : poItem?.taxBasis === 'inclusive' || poItem?.taxBasis === 'exclusive'
              ? poItem.taxBasis
              : product.rateTaxBasis === 'exclusive'
                ? 'exclusive'
                : 'inclusive';

      const gstPercent: number | null =
        grIt.gstPercent != null && Number.isFinite(Number(grIt.gstPercent))
          ? Number(grIt.gstPercent)
          : batch?.gstPercent != null && Number.isFinite(Number(batch.gstPercent))
            ? Number(batch.gstPercent)
            : poItem?.gstPercent != null && Number.isFinite(Number(poItem.gstPercent))
              ? Number(poItem.gstPercent)
              : null;

      const hsnCode: string | null =
        String(grIt.hsnCode || poItem?.hsnCode || '').trim() || null;

      const discountPercent: number | null =
        grIt.discountPercent != null && Number.isFinite(Number(grIt.discountPercent))
          ? Number(grIt.discountPercent)
          : batch?.purchaseDiscountPercent != null && Number.isFinite(Number(batch.purchaseDiscountPercent))
            ? Number(batch.purchaseDiscountPercent)
            : poItem?.discountPercent != null && Number.isFinite(Number(poItem.discountPercent))
              ? Number(poItem.discountPercent)
              : 0;

      const discountPaise: number =
        grIt.discountPaise != null && Number.isFinite(Number(grIt.discountPaise))
          ? Math.max(0, Math.round(Number(grIt.discountPaise)))
          : batch?.purchaseDiscountPaise != null && Number.isFinite(Number(batch.purchaseDiscountPaise))
            ? Math.max(0, Math.round(Number(batch.purchaseDiscountPaise)))
            : 0;

      const receivedMrpPaise: number | null =
        grIt.mrpPaise != null && Number(grIt.mrpPaise) > 0
          ? Number(grIt.mrpPaise)
          : batch?.mrpPaise != null && Number(batch.mrpPaise) > 0
            ? Number(batch.mrpPaise)
            : null;

      const batchReceivedBaseQty = Number(batch?.receivedQuantity ?? batch?.quantity ?? 0);
      const batchTotalAllocExp = Number(batch?.allocatedExpensePaise ?? 0);
      const allocatedExpensePerPackagePaise =
        batchTotalAllocExp > 0 && batchReceivedBaseQty > 0
          ? Math.round((batchTotalAllocExp * baseUnitsPerPkg) / batchReceivedBaseQty)
          : 0;

      let landedCostPerUnitPaise: number | null = null;
      let landedCostPerPkgPaise: number | null = null;
      if (batch?.landedCostPaise != null && Number(batch.landedCostPaise) > 0) {
        landedCostPerUnitPaise = Number(batch.landedCostPaise);
        landedCostPerPkgPaise = Math.round(landedCostPerUnitPaise * baseUnitsPerPkg);
      } else if (grIt.landedCostPaise != null && Number(grIt.landedCostPaise) > 0) {
        landedCostPerUnitPaise = Number(grIt.landedCostPaise);
        landedCostPerPkgPaise = Math.round(landedCostPerUnitPaise * baseUnitsPerPkg);
      } else if (ratePerPkgPaise != null) {
        landedCostPerPkgPaise = ratePerPkgPaise + allocatedExpensePerPackagePaise;
        landedCostPerUnitPaise = Math.round(landedCostPerPkgPaise / baseUnitsPerPkg);
      }

      const procurementRef = po?.poNumber
        ? `${po.poNumber} / ${gr.receiptNumber}`
        : String(gr.receiptNumber || '');

      observations.push({
        goodsReceiptId: gr._id,
        purchaseOrderId: gr.purchaseOrderId || po?._id,
        supplierId: supIdStr && mongoose.isValidObjectId(supIdStr) ? new mongoose.Types.ObjectId(supIdStr) : undefined,
        supplierName: supDoc?.name || po?.supplierName || undefined,
        purchaseDate: effectiveDate,
        sortTimeMs: effectiveDate.getTime(),
        createdAtMs: createdMs,
        procurementRef,
        ratePerPkgPaise,
        taxBasis,
        gstPercent,
        hsnCode,
        discountPercent,
        discountPaise,
        receivedMrpPaise,
        allocatedExpensePerPackagePaise,
        landedCostPerPkgPaise,
        landedCostPerUnitPaise,
      });
    }
  }

  if (observations.length === 0) {
    product.supplierIds = [...mergedSupplierIds]
      .filter((id) => mongoose.isValidObjectId(id))
      .map((id) => new mongoose.Types.ObjectId(id));
    product.latestPurchaseRate = undefined;
    product.latestPurchaseRatePaise = undefined;
    product.previousPurchaseRate = undefined;
    product.previousPurchaseRatePaise = undefined;
    product.latestPurchaseRateTaxBasis = undefined;
    product.latestPurchaseGstPercent = undefined;
    product.latestPurchaseDiscountPercent = undefined;
    product.latestPurchaseDiscountPaise = undefined;
    product.latestSupplierId = undefined;
    product.latestSupplierName = undefined;
    product.latestPurchaseDate = undefined;
    product.latestReceivedMrp = undefined;
    product.latestReceivedMrpPaise = undefined;
    product.latestAllocatedExpensePerPackagePaise = undefined;
    product.latestBatchLandedCostPerPackage = undefined;
    product.latestBatchLandedCostPerPackagePaise = undefined;
    product.latestProcurementRef = undefined;
    product.latestProcurementGoodsReceiptId = undefined;
    product.latestProcurementPurchaseOrderId = undefined;
    await product.save(session ? { session } : undefined);
    return product;
  }

  // Ensure deterministic chronological ordering across receipt items
  observations.sort((a, b) => {
    if (a.sortTimeMs !== b.sortTimeMs) return a.sortTimeMs - b.sortTimeMs;
    if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
    return String(a.goodsReceiptId).localeCompare(String(b.goodsReceiptId));
  });

  const latest = observations[observations.length - 1];
  const prev = observations.length > 1 ? observations[observations.length - 2] : null;

  // Additive supplier list merge — never drops existing suppliers for multi-supplier SKUs
  product.supplierIds = [...mergedSupplierIds]
    .filter((id) => mongoose.isValidObjectId(id))
    .map((id) => new mongoose.Types.ObjectId(id));

  product.latestSupplierId = latest.supplierId;
  product.latestSupplierName = latest.supplierName;
  product.latestPurchaseDate = latest.purchaseDate;
  product.latestProcurementRef = latest.procurementRef;
  product.latestProcurementGoodsReceiptId = latest.goodsReceiptId;
  product.latestProcurementPurchaseOrderId = latest.purchaseOrderId;

  product.latestPurchaseRatePaise = latest.ratePerPkgPaise ?? undefined;
  product.latestPurchaseRate = latest.ratePerPkgPaise != null ? fromPaise(latest.ratePerPkgPaise) : undefined;
  product.previousPurchaseRatePaise = prev?.ratePerPkgPaise ?? undefined;
  product.previousPurchaseRate = prev?.ratePerPkgPaise != null ? fromPaise(prev.ratePerPkgPaise) : undefined;

  product.latestPurchaseRateTaxBasis = latest.taxBasis;
  product.latestPurchaseGstPercent = latest.gstPercent ?? undefined;
  product.latestPurchaseDiscountPercent = latest.discountPercent ?? 0;
  product.latestPurchaseDiscountPaise = latest.discountPaise ?? 0;

  const latestReceivedMrpObs = [...observations]
    .reverse()
    .find((o) => o.receivedMrpPaise != null && o.receivedMrpPaise > 0);
  product.latestReceivedMrpPaise =
    latest.receivedMrpPaise ?? latestReceivedMrpObs?.receivedMrpPaise ?? undefined;
  product.latestReceivedMrp =
    product.latestReceivedMrpPaise != null ? fromPaise(product.latestReceivedMrpPaise) : undefined;

  product.latestAllocatedExpensePerPackagePaise = latest.allocatedExpensePerPackagePaise ?? 0;
  product.latestBatchLandedCostPerPackagePaise = latest.landedCostPerPkgPaise ?? undefined;
  product.latestBatchLandedCostPerPackage =
    latest.landedCostPerPkgPaise != null ? fromPaise(latest.landedCostPerPkgPaise) : undefined;

  // Populate missing HSN or positive GST hint while preserving `taxVerified` & `taxClassificationStatus`
  // NEVER auto-verify or treat missing/0 GST as verified exempt/zero-rated!
  if (!String(product.hsnCode || '').trim() && latest.hsnCode) {
    product.hsnCode = latest.hsnCode;
  }
  if ((product.gstRate == null || Number(product.gstRate) === 0) && latest.gstPercent != null && latest.gstPercent > 0 && product.taxVerified !== true) {
    product.gstRate = latest.gstPercent;
  }

  // Keep canonical product purchaseRatePaise & landedCostPerUnitPaise aligned with latest chronological GRN
  if (latest.ratePerPkgPaise != null && latest.ratePerPkgPaise > 0) {
    const pricingBasis = product.pricingBasis === 'per_base_unit' ? 'per_base_unit' : 'per_package';
    const canonicalPurchasePaise =
      pricingBasis === 'per_base_unit'
        ? Math.round(latest.ratePerPkgPaise / baseUnitsPerPkg)
        : latest.ratePerPkgPaise;
    product.purchaseRatePaise = canonicalPurchasePaise;
    product.purchaseRate = fromPaise(canonicalPurchasePaise);
    product.rateTaxBasis = latest.taxBasis;

    const effectiveGstForCalc =
      product.gstRate != null && Number.isFinite(Number(product.gstRate))
        ? Number(product.gstRate)
        : (latest.gstPercent ?? 0);
    const inclGstPkgPaise = convertTaxBasisPaise(
      latest.ratePerPkgPaise,
      effectiveGstForCalc,
      latest.taxBasis,
      'inclusive'
    );
    product.purchaseRateInclGstPaise = inclGstPkgPaise;
    product.purchaseRateInclGst = fromPaise(inclGstPkgPaise);

    const refMrpPaise =
      product.mrpPaise != null && Number(product.mrpPaise) > 0
        ? Number(product.mrpPaise)
        : latest.receivedMrpPaise;
    if (refMrpPaise != null && refMrpPaise > 0) {
      product.purchaseDiscountPercent = computePurchaseDiscountPercentPaise(refMrpPaise, inclGstPkgPaise);
    }
  }

  if (latest.landedCostPerUnitPaise != null && latest.landedCostPerUnitPaise > 0) {
    product.landedCostPerUnitPaise = latest.landedCostPerUnitPaise;
    product.landedCostPerUnit = fromPaise(latest.landedCostPerUnitPaise);
  }

  // Notice: product.mrpPaise, product.approvedSellingRatePaise, product.cashSellingRatePaise,
  // product.cashSellingDiscountPercent, product.creditSellingRatePaise,
  // product.creditSellingDiscountPercent, product.taxVerified, and product.taxClassificationStatus
  // are NEVER automatically overwritten by GRN sync.

  await product.save(session ? { session } : undefined);
  return product;
}
