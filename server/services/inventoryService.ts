import mongoose from 'mongoose';
import { Product, Batch } from '../db.js';
import { StockMovement } from '../models/stockMovement.js';
import { normaliseQuantity } from '../utils/unitConversion.js';
import {
  computeBaseUnitsPerPackage,
  isPackageContainerUnit,
  baseQtyToPackages,
  packagesToBaseQty,
  isWholePackageQty,
  validateProductUnitConfig,
  roundQtyPrecision,
} from '../utils/packageConversion.js';
import { AuditLog } from '../utils/auditLog.js';
import { convertTaxBasisPaise, fromPaise, multiplyRatePaiseByQty, toPaiseOptional } from '../utils/money.js';
import { computeNormalizedProductPricing } from '../utils/productReadiness.js';
import { withTransaction } from '../utils/transaction.js';
import { logAudit } from '../utils/auditLog.js';
import { ErpError } from './erpErrors.js';
import { recomputeProductProcurementSync } from './procurementSyncService.js';

export interface BatchCandidate {
  _id: any;
  batchNumber: string;
  expiryDate?: Date | string | null;
  purchaseDate?: Date | string | null;
  createdAt?: Date | string | null;
  availableQuantity?: number;
  quantity: number;
  unitCostPaise?: number;
  unitCost?: number;
  landedCostPaise?: number;
  landedCost?: number;
  purchaseRatePaise?: number;
  purchaseRate?: number;
  gstPercent?: number;
  status: string;
}

export interface BatchAllocationSlice {
  batchId: mongoose.Types.ObjectId;
  batchNumber: string;
  expiryDate?: Date;
  quantity: number;
  unitCostPaise: number;
  purchaseRatePaise?: number;
  gstPercent?: number;
}

export interface FefoPlanResult {
  allocations: BatchAllocationSlice[];
  totalAllocated: number;
  shortage: number;
}

function getBatchAvailableQty(batch: BatchCandidate): number {
  const val = batch.availableQuantity != null ? Number(batch.availableQuantity) : Number(batch.quantity);
  return Number.isFinite(val) ? Math.max(0, val) : 0;
}

function getBatchUnitCostPaise(batch: BatchCandidate): number {
  if (batch.landedCostPaise != null && Number.isSafeInteger(batch.landedCostPaise)) {
    return batch.landedCostPaise;
  }
  if (batch.unitCostPaise != null && Number.isSafeInteger(batch.unitCostPaise)) {
    return batch.unitCostPaise;
  }
  if (batch.landedCost != null) return toPaiseOptional(batch.landedCost) ?? 0;
  if (batch.unitCost != null) return toPaiseOptional(batch.unitCost) ?? 0;
  if (batch.purchaseRatePaise != null) return batch.purchaseRatePaise;
  if (batch.purchaseRate != null) return toPaiseOptional(batch.purchaseRate) ?? 0;
  return 0;
}

/**
 * Pure deterministic FEFO allocation selector:
 * - Excludes inactive/depleted/expired/quarantined batches.
 * - Orders earliest expiry date first (null expiry after dated batches), then FIFO purchase/created date.
 */
export function planFefoBatchAllocations(
  batches: ReadonlyArray<BatchCandidate>,
  requestedBaseQty: number,
  now = new Date()
): FefoPlanResult {
  if (!Number.isFinite(requestedBaseQty) || requestedBaseQty <= 0) {
    throw new RangeError('requestedBaseQty must be positive');
  }

  const nowMs = now.getTime();
  const eligible = batches
    .filter((b) => {
      if (b.status !== 'active') return false;
      if (getBatchAvailableQty(b) <= 0) return false;
      if (b.expiryDate) {
        const expMs = new Date(b.expiryDate).getTime();
        if (Number.isFinite(expMs) && expMs <= nowMs) return false;
      }
      return true;
    })
    .slice()
    .sort((a, b) => {
      const aExp = a.expiryDate ? new Date(a.expiryDate).getTime() : Number.MAX_SAFE_INTEGER;
      const bExp = b.expiryDate ? new Date(b.expiryDate).getTime() : Number.MAX_SAFE_INTEGER;
      if (aExp !== bExp) return aExp - bExp;

      const aRec = a.purchaseDate
        ? new Date(a.purchaseDate).getTime()
        : a.createdAt
          ? new Date(a.createdAt).getTime()
          : 0;
      const bRec = b.purchaseDate
        ? new Date(b.purchaseDate).getTime()
        : b.createdAt
          ? new Date(b.createdAt).getTime()
          : 0;
      if (aRec !== bRec) return aRec - bRec;

      return String(a._id).localeCompare(String(b._id));
    });

  let remaining = requestedBaseQty;
  const allocations: BatchAllocationSlice[] = [];

  for (const batch of eligible) {
    if (remaining <= 1e-9) break;
    const avail = getBatchAvailableQty(batch);
    const take = Math.min(avail, remaining);
    const cleanTake = Math.round(take * 1_000_000) / 1_000_000;
    if (cleanTake <= 0) continue;

    allocations.push({
      batchId: batch._id,
      batchNumber: batch.batchNumber,
      expiryDate: batch.expiryDate ? new Date(batch.expiryDate) : undefined,
      quantity: cleanTake,
      unitCostPaise: getBatchUnitCostPaise(batch),
      purchaseRatePaise: batch.purchaseRatePaise != null ? Number(batch.purchaseRatePaise) : undefined,
      gstPercent: batch.gstPercent != null ? Number(batch.gstPercent) : undefined,
    });
    remaining = Math.round((remaining - cleanTake) * 1_000_000) / 1_000_000;
  }

  const totalAllocated = Math.round((requestedBaseQty - remaining) * 1_000_000) / 1_000_000;
  return {
    allocations,
    totalAllocated,
    shortage: Math.max(0, remaining),
  };
}

export interface DeductStockFefoParams {
  tenantId?: string;
  productId: string | mongoose.Types.ObjectId;
  requestedQuantity: number;
  requestedUnit?: string;
  preferredBatchId?: string | mongoose.Types.ObjectId;
  referenceType: 'Invoice' | 'ShopErpOrder' | 'DayClose' | 'Manual';
  referenceId: mongoose.Types.ObjectId;
  reason?: 'sale_invoice' | 'order_delivery' | 'dayclose_adjustment' | 'expiry_writeoff' | 'manual_adjustment';
  createdBy: string;
  notes?: string;
  session: mongoose.ClientSession;
  now?: Date;
}

export async function deductStockFEFO(params: DeductStockFefoParams) {
  const {
    tenantId = 'shop',
    productId,
    requestedQuantity,
    requestedUnit,
    preferredBatchId,
    referenceType,
    referenceId,
    reason = 'sale_invoice',
    createdBy,
    notes,
    session,
    now = new Date(),
  } = params;

  const product: any = await Product.findById(productId).session(session);
  if (!product || !product.isActive) {
    throw new ErpError(404, 'PRODUCT_NOT_FOUND', `Product not found or inactive: ${productId}`);
  }

  const baseUnitsPerPackage = computeBaseUnitsPerPackage(product);
  const effUnit = requestedUnit || product.baseStockUnit;
  const baseQty = isPackageContainerUnit(effUnit, product.packageType)
    ? Math.round(requestedQuantity * baseUnitsPerPackage * 1_000_000) / 1_000_000
    : normaliseQuantity(
        requestedQuantity,
        effUnit,
        product.packSize ?? undefined,
        product.baseStockUnit,
        product.unitConversions
      );
  if (baseQty <= 0) {
    throw new ErpError(400, 'INVALID_QUANTITY', `Quantity must be positive for ${product.name}`);
  }

  const currentStock = Number(product.stockQuantity || 0);
  if (currentStock < baseQty) {
    throw new ErpError(
      409,
      'INSUFFICIENT_STOCK',
      `Insufficient stock for "${product.name}". Available: ${currentStock} ${product.baseStockUnit}, requested: ${baseQty} ${product.baseStockUnit}.`
    );
  }

  const existingBatches: any[] = await Batch.find({
    productId: product._id,
    status: 'active',
    availableQuantity: { $gt: 0 },
  })
    .sort({ expiryDate: 1, purchaseDate: 1, createdAt: 1 })
    .session(session);

  const mustUseBatches = Boolean(product.batchTracking || preferredBatchId || existingBatches.length > 0);
  const batchAllocations: BatchAllocationSlice[] = [];
  let totalCostSnapshotPaise = 0;

  if (mustUseBatches) {
    let candidates: BatchCandidate[] = existingBatches;
    if (preferredBatchId) {
      const explicitBatch = existingBatches.find((b) => String(b._id) === String(preferredBatchId));
      if (!explicitBatch) {
        const rawBatch: any = await Batch.findById(preferredBatchId).session(session);
        if (!rawBatch || String(rawBatch.productId) !== String(product._id)) {
          throw new ErpError(404, 'BATCH_NOT_FOUND', `Batch not found for product ${product.name}`);
        }
        if (rawBatch.expiryDate && new Date(rawBatch.expiryDate).getTime() <= now.getTime()) {
          throw new ErpError(409, 'BATCH_EXPIRED', `Selected batch ${rawBatch.batchNumber} has expired.`);
        }
        throw new ErpError(409, 'INSUFFICIENT_BATCH_STOCK', `Batch ${rawBatch.batchNumber} does not have enough active stock.`);
      }
      candidates = [explicitBatch];
    }

    const plan = planFefoBatchAllocations(candidates, baseQty, now);
    if (plan.shortage > 0) {
      const expiredCount = await Batch.countDocuments({
        productId: product._id,
        status: 'active',
        availableQuantity: { $gt: 0 },
        expiryDate: { $lte: now },
      }).session(session);
      if (expiredCount > 0) {
        const nonExpiredAvail = Math.max(0, Math.round((plan.totalAllocated) * 1_000_000) / 1_000_000);
        throw new ErpError(
          409,
          'EXPIRED_BATCH_STOCK',
          nonExpiredAvail <= 0
            ? `Available batch stock for "${product.name}" has expired and cannot be sold (FEFO).`
            : `Insufficient non-expired batch stock for "${product.name}" (${nonExpiredAvail} ${product.baseStockUnit} valid; remaining stock is expired).`
        );
      }
      throw new ErpError(
        409,
        'INSUFFICIENT_BATCH_STOCK',
        `Insufficient non-expired batch stock for "${product.name}" (FEFO). Short by ${plan.shortage} ${product.baseStockUnit}.`
      );
    }

    let runningProductBalance = currentStock;

    for (const slice of plan.allocations) {
      const updatedBatch: any = await Batch.findOneAndUpdate(
        {
          _id: slice.batchId,
          productId: product._id,
          status: 'active',
          availableQuantity: { $gte: slice.quantity },
          $or: [{ expiryDate: null }, { expiryDate: { $gt: now } }],
        },
        {
          $inc: {
            availableQuantity: -slice.quantity,
            quantity: -slice.quantity,
            soldQuantity: slice.quantity,
          },
        },
        { session, new: true }
      );

      if (!updatedBatch) {
        throw new ErpError(
          409,
          'CONCURRENT_STOCK_CONFLICT',
          `Concurrent stock update conflict for batch ${slice.batchNumber}. Please retry.`
        );
      }

      if ((updatedBatch.availableQuantity ?? updatedBatch.quantity) <= 0) {
        updatedBatch.availableQuantity = 0;
        updatedBatch.quantity = 0;
        updatedBatch.status = 'depleted';
        await updatedBatch.save({ session });
      }

      const prevBal = runningProductBalance;
      runningProductBalance = Math.round((runningProductBalance - slice.quantity) * 1_000_000) / 1_000_000;
      totalCostSnapshotPaise += multiplyRatePaiseByQty(slice.unitCostPaise, slice.quantity);

      await StockMovement.create(
        [
          {
            tenantId,
            productId: product._id,
            batchId: slice.batchId,
            quantity: -slice.quantity,
            type: 'OUT',
            reason,
            referenceType,
            referenceId,
            unit: validateProductUnitConfig(product).effectiveBaseUnit || product.baseStockUnit,
            balanceBefore: prevBal,
            balanceAfter: runningProductBalance,
            batchBalanceAfter: updatedBatch.availableQuantity,
            unitCostPaise: slice.unitCostPaise,
            notes,
            createdBy,
          },
        ],
        { session }
      );

      batchAllocations.push(slice);
    }
  } else {
    const unitCostPaise =
      product.landedCostPerUnitPaise ??
      toPaiseOptional(product.landedCostPerUnit) ??
      product.purchaseRatePaise ??
      toPaiseOptional(product.purchaseRate) ??
      0;
    totalCostSnapshotPaise = multiplyRatePaiseByQty(unitCostPaise, baseQty);

    await StockMovement.create(
      [
        {
          tenantId,
          productId: product._id,
          quantity: -baseQty,
          type: 'OUT',
          reason,
          referenceType,
          referenceId,
          unit: product.baseStockUnit,
          balanceBefore: currentStock,
          balanceAfter: Math.round((currentStock - baseQty) * 1_000_000) / 1_000_000,
          unitCostPaise,
          notes,
          createdBy,
        },
      ],
      { session }
    );
  }

  const updatedProduct: any = await Product.findOneAndUpdate(
    { _id: product._id, stockQuantity: { $gte: baseQty } },
    { $inc: { stockQuantity: -baseQty } },
    { session, new: true }
  );

  if (!updatedProduct) {
    throw new ErpError(
      409,
      'CONCURRENT_STOCK_CONFLICT',
      `Stock changed concurrently for "${product.name}". Transaction aborted cleanly.`
    );
  }

  return {
    product: updatedProduct,
    baseQuantity: baseQty,
    baseUnitsPerPackage,
    allocations: batchAllocations,
    costSnapshotPaise: totalCostSnapshotPaise,
    balanceBefore: currentStock,
    balanceAfter: updatedProduct.stockQuantity,
  };
}

export interface ReceiveStockBatchParams {
  tenantId?: string;
  productId: string | mongoose.Types.ObjectId;
  supplierId?: string | mongoose.Types.ObjectId;
  companyDealId?: string | mongoose.Types.ObjectId;
  ownershipType?: 'owned' | 'consignment';
  batchNumber: string;
  manufacturerBatchNumber?: string;
  purchaseOrderId?: mongoose.Types.ObjectId;
  manufactureDate?: Date | string | null;
  expiryDate?: Date | string | null;
  purchaseDate?: Date | string | null;
  mrpPaise?: number;
  acceptedQtyBase: number;
  freeQtyBase?: number;
  damagedQtyBase?: number;
  rejectedQtyBase?: number;
  purchaseRatePaise?: number;
  taxBasis?: 'inclusive' | 'exclusive';
  gstPercent?: number;
  purchaseDiscountPercent?: number;
  purchaseDiscountPaise?: number;
  gstPaise?: number;
  landedCostPaise?: number;
  goodsReceiptId?: mongoose.Types.ObjectId;
  receiptId?: mongoose.Types.ObjectId;
  referenceType: 'GoodsReceipt' | 'Receipt' | 'OpeningStock' | 'DayClose' | 'Manual' | 'Batch';
  referenceId: mongoose.Types.ObjectId;
  reason?: 'opening_stock' | 'purchase_receipt' | 'goods_receipt' | 'dayclose_adjustment' | 'manual_adjustment';
  allowExpiredQuarantine?: boolean;
  createdBy: string;
  notes?: string;
  session: mongoose.ClientSession;
}

export async function receiveStockIntoBatch(params: ReceiveStockBatchParams) {
  const {
    tenantId = 'shop',
    productId,
    supplierId,
    companyDealId,
    ownershipType = 'owned',
    batchNumber,
    manufacturerBatchNumber,
    purchaseOrderId,
    manufactureDate,
    expiryDate,
    purchaseDate,
    mrpPaise,
    acceptedQtyBase,
    freeQtyBase = 0,
    damagedQtyBase = 0,
    rejectedQtyBase = 0,
    purchaseRatePaise,
    taxBasis,
    gstPercent,
    purchaseDiscountPercent,
    purchaseDiscountPaise,
    gstPaise,
    landedCostPaise,
    goodsReceiptId,
    receiptId,
    referenceType,
    referenceId,
    reason = 'purchase_receipt',
    allowExpiredQuarantine = false,
    createdBy,
    notes,
    session,
  } = params;

  if (!batchNumber || !String(batchNumber).trim()) {
    throw new ErpError(400, 'BATCH_NUMBER_REQUIRED', 'batchNumber is required for inward stock.');
  }
  if (!Number.isFinite(acceptedQtyBase) || acceptedQtyBase <= 0) {
    throw new ErpError(400, 'INVALID_QUANTITY', 'acceptedQtyBase must be positive.');
  }

  const product: any = await Product.findById(productId).session(session);
  if (!product) {
    throw new ErpError(404, 'PRODUCT_NOT_FOUND', `Product not found: ${productId}`);
  }

  const expDateObj = expiryDate ? new Date(expiryDate) : undefined;
  if (expDateObj && Number.isNaN(expDateObj.getTime())) {
    throw new ErpError(400, 'INVALID_EXPIRY_DATE', 'Invalid expiryDate provided.');
  }
  const mfgDateObj = manufactureDate ? new Date(manufactureDate) : undefined;
  if (mfgDateObj && Number.isNaN(mfgDateObj.getTime())) {
    throw new ErpError(400, 'INVALID_MANUFACTURE_DATE', 'Invalid manufactureDate provided.');
  }
  if (mfgDateObj && expDateObj && expDateObj.getTime() <= mfgDateObj.getTime()) {
    throw new ErpError(400, 'INVALID_BATCH_DATES', 'expiryDate must be later than manufactureDate.');
  }
  const isExpired = Boolean(expDateObj && expDateObj.getTime() <= Date.now());
  if (isExpired && !allowExpiredQuarantine) {
    throw new ErpError(
      400,
      'EXPIRED_BATCH_NOT_ALLOWED',
      `Batch ${String(batchNumber).trim()} is already expired and cannot be added to sellable inventory.`
    );
  }

  const cleanBatchNo = String(batchNumber).trim();
  const cleanMfgBatchNo = String(manufacturerBatchNumber || cleanBatchNo).trim();
  const unitCostPaise = landedCostPaise ?? purchaseRatePaise ?? 0;

  let targetBatchNo = cleanBatchNo;
  let batch: any = await Batch.findOne({ productId: product._id, batchNumber: cleanBatchNo }).session(session);
  const canSafelyMergeIntoExisting =
    batch &&
    !goodsReceiptId &&
    !batch.goodsReceiptId &&
    String(batch.supplierId || '') === String(supplierId || '') &&
    (batch.purchaseRatePaise ?? null) === (purchaseRatePaise ?? null);

  if (batch && !canSafelyMergeIntoExisting) {
    // Preserve immutable historical Batch snapshot: assign collision-safe unique internal batchNumber
    // while retaining the printed `manufacturerBatchNumber`.
    const suffixBase = goodsReceiptId
      ? String(goodsReceiptId).slice(-6).toUpperCase()
      : purchaseOrderId
        ? String(purchaseOrderId).slice(-6).toUpperCase()
        : String(Date.now()).slice(-6);
    let candidate = `${cleanBatchNo} [${suffixBase}]`;
    let attempt = 1;
    while (await Batch.findOne({ productId: product._id, batchNumber: candidate }).session(session)) {
      attempt += 1;
      candidate = `${cleanBatchNo} [${suffixBase}-${attempt}]`;
    }
    targetBatchNo = candidate;
    batch = null;
  }

  if (batch && canSafelyMergeIntoExisting) {
    batch.quantity = (batch.quantity || 0) + acceptedQtyBase;
    batch.availableQuantity = (batch.availableQuantity ?? 0) + acceptedQtyBase;
    batch.receivedQuantity = (batch.receivedQuantity || 0) + acceptedQtyBase;
    batch.freeQuantity = (batch.freeQuantity || 0) + (freeQtyBase || 0);
    batch.damagedQuantity = (batch.damagedQuantity || 0) + (damagedQtyBase || 0);
    batch.rejectedQuantity = (batch.rejectedQuantity || 0) + (rejectedQtyBase || 0);
    if (!batch.manufacturerBatchNumber) batch.manufacturerBatchNumber = cleanMfgBatchNo;
    if (ownershipType) batch.ownershipType = ownershipType;
    if (companyDealId) batch.companyDealId = companyDealId;
    if (mfgDateObj) batch.manufactureDate = mfgDateObj;
    if (expDateObj) batch.expiryDate = expDateObj;
    if (mrpPaise != null) {
      batch.mrpPaise = mrpPaise;
      batch.mrp = fromPaise(mrpPaise);
    }
    if (supplierId) batch.supplierId = supplierId;
    if (purchaseOrderId) batch.purchaseOrderId = purchaseOrderId;
    if (goodsReceiptId) batch.goodsReceiptId = goodsReceiptId;
    if (receiptId) batch.receiptId = receiptId;
    if (taxBasis) batch.taxBasis = taxBasis;
    if (gstPercent != null) batch.gstPercent = gstPercent;
    if (purchaseDiscountPercent != null) batch.purchaseDiscountPercent = purchaseDiscountPercent;
    if (purchaseDiscountPaise != null) batch.purchaseDiscountPaise = purchaseDiscountPaise;
    if (purchaseRatePaise != null) {
      batch.purchaseRatePaise = purchaseRatePaise;
      batch.purchaseRate = purchaseRatePaise / 100;
      batch.unitCostPaise = purchaseRatePaise;
      batch.unitCost = purchaseRatePaise / 100;
    }
    if (landedCostPaise != null) {
      batch.landedCostPaise = landedCostPaise;
      batch.landedCost = landedCostPaise / 100;
    }
    if (gstPaise != null) {
      batch.gstPaise = gstPaise;
      batch.gst = gstPaise / 100;
    }
    batch.status = isExpired ? 'expired' : 'active';
    await batch.save({ session });
  } else {
    const [created] = await Batch.create(
      [
        {
          tenantId,
          productId: product._id,
          batchNumber: targetBatchNo,
          manufacturerBatchNumber: cleanMfgBatchNo,
          supplierId: supplierId || undefined,
          purchaseOrderId: purchaseOrderId || undefined,
          companyDealId: companyDealId || undefined,
          ownershipType,
          goodsReceiptId,
          receiptId,
          manufactureDate: mfgDateObj,
          purchaseDate: purchaseDate ? new Date(purchaseDate) : new Date(),
          receivedDate: new Date(),
          expiryDate: expDateObj,
          mrpPaise,
          mrp: mrpPaise != null ? fromPaise(mrpPaise) : undefined,
          quantity: acceptedQtyBase,
          purchasedQuantity: acceptedQtyBase + (damagedQtyBase || 0) + (rejectedQtyBase || 0),
          receivedQuantity: acceptedQtyBase,
          freeQuantity: freeQtyBase || 0,
          availableQuantity: acceptedQtyBase,
          damagedQuantity: damagedQtyBase || 0,
          rejectedQuantity: rejectedQtyBase || 0,
          purchaseRatePaise,
          purchaseRate: purchaseRatePaise != null ? purchaseRatePaise / 100 : undefined,
          unitCostPaise: purchaseRatePaise,
          unitCost: purchaseRatePaise != null ? purchaseRatePaise / 100 : undefined,
          taxBasis,
          gstPercent,
          purchaseDiscountPercent,
          purchaseDiscountPaise,
          gstPaise,
          gst: gstPaise != null ? gstPaise / 100 : undefined,
          landedCostPaise,
          landedCost: landedCostPaise != null ? landedCostPaise / 100 : undefined,
          status: isExpired ? 'expired' : 'active',
        },
      ],
      { session }
    );
    batch = created;
  }

  const prevBalance = Number(product.stockQuantity || 0);
  const updatedProduct: any = await Product.findByIdAndUpdate(
    product._id,
    { $inc: { stockQuantity: acceptedQtyBase } },
    { session, new: true }
  );

  await StockMovement.create(
    [
      {
        tenantId,
        productId: product._id,
        batchId: batch._id,
        quantity: acceptedQtyBase,
        type: 'IN',
        reason,
        referenceType,
        referenceId,
        unit: validateProductUnitConfig(product).effectiveBaseUnit || product.baseStockUnit,
        balanceBefore: prevBalance,
        balanceAfter: updatedProduct.stockQuantity,
        batchBalanceAfter: batch.availableQuantity,
        unitCostPaise,
        notes,
        createdBy,
      },
    ],
    { session }
  );

  return { product: updatedProduct, batch };
}

export interface RestoreStockParams {
  tenantId?: string;
  productId: mongoose.Types.ObjectId;
  quantityBase: number;
  batchAllocations?: ReadonlyArray<{ batchId: any; quantity: number }>;
  fallbackBatchId?: any;
  condition?: 'resalable' | 'damaged';
  referenceType: 'SaleReturn' | 'Invoice' | 'Manual';
  referenceId: mongoose.Types.ObjectId;
  reason: 'sale_return' | 'sale_cancel' | 'manual_adjustment';
  createdBy: string;
  notes?: string;
  session: mongoose.ClientSession;
}

export async function restoreStockToBatches(params: RestoreStockParams) {
  const {
    tenantId = 'shop',
    productId,
    quantityBase,
    batchAllocations = [],
    fallbackBatchId,
    condition = 'resalable',
    referenceType,
    referenceId,
    reason,
    createdBy,
    notes,
    session,
  } = params;

  const product: any = await Product.findById(productId).session(session);
  if (!product) {
    throw new ErpError(404, 'PRODUCT_NOT_FOUND', `Product not found: ${productId}`);
  }

  if (condition === 'damaged') {
    const targetBatchId = fallbackBatchId || batchAllocations[0]?.batchId;
    if (targetBatchId) {
      await Batch.findByIdAndUpdate(
        targetBatchId,
        { $inc: { damagedQuantity: quantityBase } },
        { session }
      );
    }
    return { restoredQuantity: 0, damagedQuantity: quantityBase, product };
  }

  let remainingToRestore = quantityBase;
  let runningStock = Number(product.stockQuantity || 0);

  const targetSlices: Array<{ batchId: any; qty: number }> = [];
  if (batchAllocations.length > 0) {
    for (const slice of batchAllocations) {
      if (remainingToRestore <= 1e-9) break;
      const take = Math.min(Number(slice.quantity || 0), remainingToRestore);
      if (take > 0) {
        targetSlices.push({ batchId: slice.batchId, qty: take });
        remainingToRestore = Math.round((remainingToRestore - take) * 1_000_000) / 1_000_000;
      }
    }
  } else if (fallbackBatchId) {
    targetSlices.push({ batchId: fallbackBatchId, qty: remainingToRestore });
    remainingToRestore = 0;
  }

  const restoredSlices: any[] = [];
  for (const slice of targetSlices) {
    const incPatch: Record<string, number> = { availableQuantity: slice.qty, quantity: slice.qty };
    if (reason === 'sale_return' || reason === 'sale_cancel') {
      incPatch.soldQuantity = -slice.qty;
    }
    const updatedBatch: any = await Batch.findByIdAndUpdate(
      slice.batchId,
      { $inc: incPatch },
      { session, new: true }
    );
    if (updatedBatch) {
      if ((updatedBatch.soldQuantity ?? 0) < 0) {
        updatedBatch.soldQuantity = 0;
      }
      const notExpired = !updatedBatch.expiryDate || new Date(updatedBatch.expiryDate).getTime() > Date.now();
      if (updatedBatch.status === 'depleted' && notExpired && updatedBatch.availableQuantity > 0) {
        updatedBatch.status = 'active';
      }
      await updatedBatch.save({ session });
      restoredSlices.push({
        batchId: updatedBatch._id,
        batchNumber: updatedBatch.batchNumber,
        quantity: slice.qty,
        manufactureDate: updatedBatch.manufactureDate,
        expiryDate: updatedBatch.expiryDate,
        unitCostPaise: updatedBatch.landedCostPaise ?? updatedBatch.unitCostPaise ?? updatedBatch.purchaseRatePaise,
      });
    }

    const prevBal = runningStock;
    runningStock = Math.round((runningStock + slice.qty) * 1_000_000) / 1_000_000;

    await StockMovement.create(
      [
        {
          tenantId,
          productId: product._id,
          batchId: slice.batchId,
          quantity: slice.qty,
          type: 'IN',
          reason,
          referenceType,
          referenceId,
          unit: validateProductUnitConfig(product).effectiveBaseUnit || product.baseStockUnit,
          balanceBefore: prevBal,
          balanceAfter: runningStock,
          batchBalanceAfter: updatedBatch?.availableQuantity,
          notes,
          createdBy,
        },
      ],
      { session }
    );
  }

  // Handle non-batch tracked residual if no batches were assigned originally
  if (remainingToRestore > 0) {
    const prevBal = runningStock;
    runningStock = Math.round((runningStock + remainingToRestore) * 1_000_000) / 1_000_000;
    await StockMovement.create(
      [
        {
          tenantId,
          productId: product._id,
          quantity: remainingToRestore,
          type: 'IN',
          reason,
          referenceType,
          referenceId,
          unit: validateProductUnitConfig(product).effectiveBaseUnit || product.baseStockUnit,
          balanceBefore: prevBal,
          balanceAfter: runningStock,
          notes,
          createdBy,
        },
      ],
      { session }
    );
  }

  const updatedProduct: any = await Product.findByIdAndUpdate(
    product._id,
    { $inc: { stockQuantity: quantityBase } },
    { session, new: true }
  );

  return { restoredQuantity: quantityBase, damagedQuantity: 0, restoredSlices, product: updatedProduct };
}

/**
 * Transactional Admin stock adjustment (manual correction, damage write-off, expiry write-off, audit correction).
 * Prevents negative stock across both Product and Batch and logs immutable StockMovement + AuditLog.
 */
export async function adjustBatchAndProductStock(params: {
  tenantId?: string;
  productId: string;
  batchId?: string;
  deltaQuantity?: number;
  quantityPackages?: number;
  action?: 'add' | 'remove';
  unit?: string;
  reason: 'manual_adjustment' | 'expiry_writeoff' | 'damage_writeoff' | 'audit_correction';
  notes: string;
  idempotencyKey?: string;
  createdBy: string;
  editedByName?: string;
}) {
  const {
    tenantId = 'shop',
    productId,
    batchId,
    deltaQuantity,
    quantityPackages,
    action,
    unit,
    reason,
    notes,
    idempotencyKey,
    createdBy,
    editedByName,
  } = params;

  if (!notes?.trim()) {
    throw new ErpError(400, 'ADJUSTMENT_REASON_REQUIRED', 'Mandatory notes/reason explanation is required.');
  }
  const cleanKey = idempotencyKey ? String(idempotencyKey).trim() : undefined;

  return withTransaction(async (session) => {
    if (cleanKey) {
      const existing: any = await StockMovement.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existing) {
        const prod = await Product.findById(existing.productId).session(session);
        const batch = existing.batchId ? await Batch.findById(existing.batchId).session(session) : null;
        return { movement: existing, product: prod, batch, _idempotent: true };
      }
    }

    const prod: any = await Product.findById(productId).session(session);
    if (!prod) throw new ErpError(404, 'PRODUCT_NOT_FOUND', 'Product not found.');

    const factor = computeBaseUnitsPerPackage(prod);
    const unitInfo = validateProductUnitConfig(prod);
    const effectiveBaseUnit = unitInfo.effectiveBaseUnit || prod.baseStockUnit || prod.unit || 'kg';

    let absBase = 0;
    let isNegativeAdjustment = false;

    if (quantityPackages != null) {
      const pkgs = Number(quantityPackages);
      if (!Number.isFinite(pkgs) || pkgs <= 0) {
        throw new ErpError(400, 'INVALID_ADJUSTMENT_QTY', 'Adjustment package quantity must be greater than zero.');
      }
      if (!prod.allowLooseSale && !isWholePackageQty(pkgs)) {
        throw new ErpError(
          400,
          'FRACTIONAL_PACKAGE_NOT_ALLOWED',
          `Fractional package adjustment (${pkgs}) is not allowed for sealed-pack product "${prod.name}". Enable loose sale or enter a whole package count.`
        );
      }
      absBase = packagesToBaseQty(pkgs, factor);
      isNegativeAdjustment = action === 'remove';
    } else {
      const rawDelta = Number(deltaQuantity ?? 0);
      if (!Number.isFinite(rawDelta) || rawDelta === 0) {
        throw new ErpError(400, 'INVALID_ADJUSTMENT_QTY', 'Non-zero adjustment quantity is required.');
      }
      const effUnit = unit || effectiveBaseUnit;
      const isPkgUnit = isPackageContainerUnit(effUnit, prod.packageType);
      if (isPkgUnit) {
        if (!prod.allowLooseSale && !isWholePackageQty(Math.abs(rawDelta))) {
          throw new ErpError(
            400,
            'FRACTIONAL_PACKAGE_NOT_ALLOWED',
            `Fractional package adjustment (${Math.abs(rawDelta)}) is not allowed for sealed-pack product "${prod.name}".`
          );
        }
        absBase = packagesToBaseQty(Math.abs(rawDelta), factor);
      } else {
        if (!prod.allowLooseSale) {
          const equivPkgs = baseQtyToPackages(
            normaliseQuantity(Math.abs(rawDelta), effUnit, prod.packSize ?? undefined, effectiveBaseUnit, prod.unitConversions),
            factor
          );
          if (!isWholePackageQty(equivPkgs)) {
            throw new ErpError(
              400,
              'FRACTIONAL_PACKAGE_NOT_ALLOWED',
              `Stock adjustment for sealed-pack product "${prod.name}" must be a whole multiple of ${factor} ${effectiveBaseUnit}.`
            );
          }
        }
        absBase = normaliseQuantity(
          Math.abs(rawDelta),
          effUnit,
          prod.packSize ?? undefined,
          effectiveBaseUnit,
          prod.unitConversions
        );
      }
      isNegativeAdjustment = rawDelta < 0 || action === 'remove';
    }

    if (absBase <= 0) {
      throw new ErpError(400, 'INVALID_ADJUSTMENT_QTY', 'Non-zero adjustment quantity is required.');
    }
    const signedBase = isNegativeAdjustment ? -absBase : absBase;

    const prevProdQty = Number(prod.stockQuantity || 0);
    if (prevProdQty + signedBase < 0) {
      throw new ErpError(
        409,
        'NEGATIVE_STOCK_PREVENTED',
        `Adjustment would drop "${prod.name}" stock below zero (available: ${prevProdQty}).`
      );
    }

    let updatedBatch: any = null;
    if (batchId) {
      const batch: any = await Batch.findById(batchId).session(session);
      if (!batch || String(batch.productId) !== String(prod._id)) {
        throw new ErpError(404, 'BATCH_NOT_FOUND', 'Batch not found for selected product.');
      }
      const prevBatchAvail = Number(batch.availableQuantity ?? batch.quantity ?? 0);
      if (prevBatchAvail + signedBase < 0) {
        throw new ErpError(
          409,
          'NEGATIVE_BATCH_STOCK_PREVENTED',
          `Adjustment would drop batch ${batch.batchNumber} stock below zero (available: ${prevBatchAvail}).`
        );
      }
      batch.availableQuantity = Math.round((prevBatchAvail + signedBase) * 1_000_000) / 1_000_000;
      batch.quantity = Math.max(0, Math.round(((batch.quantity || 0) + signedBase) * 1_000_000) / 1_000_000);
      if (signedBase < 0 && reason === 'damage_writeoff') {
        batch.damagedQuantity = (batch.damagedQuantity || 0) + absBase;
      }
      if (reason === 'expiry_writeoff' && batch.availableQuantity <= 0) {
        batch.status = 'expired';
      } else if (batch.availableQuantity <= 0) {
        batch.status = 'depleted';
      } else if (batch.status === 'depleted' && (!batch.expiryDate || new Date(batch.expiryDate).getTime() > Date.now())) {
        batch.status = 'active';
      }
      await batch.save({ session });
      updatedBatch = batch;
    } else if (prod.batchTracking) {
      throw new ErpError(400, 'BATCH_ID_REQUIRED', 'batchId is required to adjust batch-tracked products.');
    }

    const updatedProd: any = await Product.findOneAndUpdate(
      { _id: prod._id, ...(signedBase < 0 ? { stockQuantity: { $gte: absBase } } : {}) },
      { $inc: { stockQuantity: signedBase } },
      { session, new: true }
    );
    if (!updatedProd) {
      throw new ErpError(409, 'CONCURRENT_STOCK_CONFLICT', 'Product stock changed concurrently. Retry.');
    }

    const [movement] = await StockMovement.create(
      [
        {
          tenantId,
          productId: prod._id,
          batchId: updatedBatch?._id,
          quantity: signedBase,
          type: signedBase >= 0 ? 'IN' : 'OUT',
          reason,
          referenceType: 'Manual',
          referenceId: updatedBatch?._id || prod._id,
          unit: effectiveBaseUnit,
          balanceBefore: prevProdQty,
          balanceAfter: updatedProd.stockQuantity,
          batchBalanceAfter: updatedBatch?.availableQuantity,
          unitCostPaise: updatedBatch?.landedCostPaise ?? updatedBatch?.unitCostPaise ?? prod.landedCostPerUnitPaise ?? prod.purchaseRatePaise ?? 0,
          notes: notes.trim(),
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
          createdBy,
        },
      ],
      { session }
    );

    await logAudit({
      tenantId,
      action: `STOCK_${reason.toUpperCase()}`,
      userId: createdBy,
      collection: 'products',
      documentId: prod._id,
      before: { stockQuantity: prevProdQty, batchAvailable: updatedBatch ? roundQtyPrecision((updatedBatch.availableQuantity || 0) - signedBase) : undefined },
      after: { stockQuantity: updatedProd.stockQuantity, batchAvailable: updatedBatch?.availableQuantity },
      reason: notes.trim(),
      metadata: {
        batchId: updatedBatch ? String(updatedBatch._id) : undefined,
        batchNumber: updatedBatch?.batchNumber,
        packagesDelta: factor > 0 ? baseQtyToPackages(signedBase, factor) : signedBase,
        baseDelta: signedBase,
        unit: effectiveBaseUnit,
        editedByName: editedByName || createdBy,
      },
      session,
    });

    return { movement, product: updatedProd, batch: updatedBatch, _idempotent: false };
  });
}

/**
 * Edit Batch non-financial metadata (Manufacturer Batch #, Manufacturing Date, Expiry Date, MRP, Notes)
 * with mandatory reason, duplicate batch prevention, FEFO expiry status recalculation, and audit log.
 * Explicitly blocks direct quantity or wholesale cost mutations.
 */
export async function editBatchDetails(params: {
  tenantId?: string;
  batchId: string;
  batchNumber?: string;
  manufactureDate?: string | Date | null;
  expiryDate?: string | Date | null;
  mrp?: number | string | null;
  mrpPaise?: number | null;
  notes?: string | null;
  reason: string;
  editedBy: string;
  editedByName?: string;
  blockedAttemptedFields?: string[];
}) {
  const {
    tenantId = 'shop',
    batchId,
    batchNumber,
    manufactureDate,
    expiryDate,
    mrp,
    mrpPaise,
    notes,
    reason,
    editedBy,
    editedByName,
    blockedAttemptedFields = [],
  } = params;

  if (!reason || !String(reason).trim()) {
    throw new ErpError(400, 'EDIT_REASON_REQUIRED', 'Mandatory reason is required when editing batch details.');
  }
  if (blockedAttemptedFields.length > 0) {
    throw new ErpError(
      400,
      'RESTRICTED_BATCH_FIELD',
      `Direct modification of [${blockedAttemptedFields.join(', ')}] is blocked in Edit Batch. Use Stock Adjustment for quantities or Authorized Financial Correction for costs.`
    );
  }

  return withTransaction(async (session) => {
    const batch: any = await Batch.findById(batchId).session(session);
    if (!batch) throw new ErpError(404, 'BATCH_NOT_FOUND', 'Batch not found.');

    const before = batch.toObject();
    const updates: Record<string, any> = {};

    if (batchNumber !== undefined) {
      const cleanBatchNo = String(batchNumber).trim();
      if (!cleanBatchNo) {
        throw new ErpError(400, 'BATCH_NUMBER_REQUIRED', 'Manufacturer Batch Number cannot be empty.');
      }
      if (cleanBatchNo !== batch.batchNumber) {
        const dup = await Batch.findOne({
          _id: { $ne: batch._id },
          productId: batch.productId,
          batchNumber: cleanBatchNo,
        }).session(session);
        if (dup) {
          throw new ErpError(
            409,
            'DUPLICATE_BATCH_NUMBER',
            `Batch Number "${cleanBatchNo}" already exists for this product.`
          );
        }
      }
      updates.batchNumber = cleanBatchNo;
      updates.manufacturerBatchNumber = cleanBatchNo;
    }

    let nextMfg: Date | null | undefined = undefined;
    if (manufactureDate !== undefined) {
      if (manufactureDate === null || String(manufactureDate).trim() === '') {
        nextMfg = null;
      } else {
        const d = new Date(manufactureDate);
        if (Number.isNaN(d.getTime())) {
          throw new ErpError(400, 'INVALID_MANUFACTURE_DATE', 'Invalid manufacturing date provided.');
        }
        nextMfg = d;
      }
      updates.manufactureDate = nextMfg;
    }

    let nextExp: Date | null | undefined = undefined;
    if (expiryDate !== undefined) {
      if (expiryDate === null || String(expiryDate).trim() === '') {
        nextExp = null;
      } else {
        const d = new Date(expiryDate);
        if (Number.isNaN(d.getTime())) {
          throw new ErpError(400, 'INVALID_EXPIRY_DATE', 'Invalid expiry date provided.');
        }
        nextExp = d;
      }
      updates.expiryDate = nextExp;
    }

    const effMfg = nextMfg !== undefined ? nextMfg : batch.manufactureDate ? new Date(batch.manufactureDate) : null;
    const effExp = nextExp !== undefined ? nextExp : batch.expiryDate ? new Date(batch.expiryDate) : null;
    if (effMfg && effExp && effExp.getTime() <= effMfg.getTime()) {
      throw new ErpError(400, 'INVALID_BATCH_DATES', 'Expiry date must be later than manufacturing date.');
    }

    if (mrpPaise !== undefined || mrp !== undefined) {
      const nextMrpP = mrpPaise != null ? Math.round(Number(mrpPaise)) : toPaiseOptional(mrp);
      if (nextMrpP == null || nextMrpP <= 0) {
        throw new ErpError(400, 'INVALID_MRP', 'MRP per package must be greater than zero.');
      }
      updates.mrpPaise = nextMrpP;
      updates.mrp = fromPaise(nextMrpP);
    }

    if (notes !== undefined) {
      updates.notes = notes ? String(notes).trim() : '';
    }

    // Recalculate expiry status cleanly for FEFO without letting expired batches become sellable
    const avail = Number(batch.availableQuantity ?? batch.quantity ?? 0);
    const now = new Date();
    const isNowExpired = Boolean(effExp && effExp.getTime() <= now.getTime());
    if (avail <= 0) {
      updates.status = isNowExpired && batch.status === 'expired' ? 'expired' : 'depleted';
    } else if (isNowExpired) {
      updates.status = 'expired';
    } else if (batch.status === 'expired' && !isNowExpired) {
      updates.status = 'active';
    }

    updates.lastModifiedBy = editedBy;
    updates.lastModifiedAt = now;

    Object.assign(batch, updates);
    await batch.save({ session });

    const after = batch.toObject();
    const trackFields = ['batchNumber', 'manufactureDate', 'expiryDate', 'mrpPaise', 'notes', 'status'];
    const changedFields = trackFields
      .filter((f) => String(before[f] ?? '') !== String(after[f] ?? ''))
      .map((f) => ({ field: f, oldValue: before[f] ?? null, newValue: after[f] ?? null }));

    await logAudit({
      tenantId,
      action: 'BATCH_EDIT',
      userId: editedBy,
      collection: 'batches',
      documentId: batch._id,
      before,
      after,
      reason: String(reason).trim(),
      metadata: {
        batchId: String(batch._id),
        batchNumber: batch.batchNumber,
        changedFields,
        editedByName: editedByName || editedBy,
        editedAt: now.toISOString(),
      },
      session,
    });

    const populated = await Batch.findById(batch._id)
      .populate('productId', 'name code company baseStockUnit category packageType packSize unit pricingBasis allowLooseSale unitConversions gstRate mrp mrpPaise')
      .populate('supplierId', 'name')
      .populate('goodsReceiptId', 'receiptNumber receiptDate supplierInvoiceNumber purchaseOrderId')
      .session(session);

    return { batch: populated || batch, changedFields };
  });
}

/**
 * Authorized financial correction for a Batch's wholesale purchase rate, tax basis, GST %,
 * allocated expenses, or landed cost per package. Preserves posted invoice & GRN snapshots.
 */
export async function correctBatchFinancials(params: {
  tenantId?: string;
  batchId: string;
  purchaseRatePerPackage?: number | string | null;
  purchaseRatePerPackagePaise?: number | null;
  gstPercent?: number | string | null;
  taxBasis?: 'inclusive' | 'exclusive';
  allocatedExpensePerPackage?: number | string | null;
  landedCostPerPackage?: number | string | null;
  landedCostPerPackagePaise?: number | null;
  purchaseDiscountPercent?: number | string | null;
  reason: string;
  editedBy: string;
  editedByName?: string;
}) {
  const {
    tenantId = 'shop',
    batchId,
    purchaseRatePerPackage,
    purchaseRatePerPackagePaise,
    gstPercent,
    taxBasis = 'inclusive',
    allocatedExpensePerPackage,
    landedCostPerPackage,
    landedCostPerPackagePaise,
    purchaseDiscountPercent,
    reason,
    editedBy,
    editedByName,
  } = params;

  if (!reason || !String(reason).trim()) {
    throw new ErpError(400, 'CORRECTION_REASON_REQUIRED', 'Mandatory audit explanation is required for financial cost corrections.');
  }

  return withTransaction(async (session) => {
    const batch: any = await Batch.findById(batchId).session(session);
    if (!batch) throw new ErpError(404, 'BATCH_NOT_FOUND', 'Batch not found.');
    const prod: any = await Product.findById(batch.productId).session(session);
    if (!prod) throw new ErpError(404, 'PRODUCT_NOT_FOUND', 'Product not found for batch.');

    const before = batch.toObject();
    const factor = computeBaseUnitsPerPackage(prod);
    const gstPct = gstPercent != null && gstPercent !== '' ? Number(gstPercent) : Number(batch.gstPercent ?? prod.gstRate ?? 0);
    if (!Number.isFinite(gstPct) || gstPct < 0 || gstPct > 28) {
      throw new ErpError(400, 'INVALID_GST_RATE', 'GST % must be between 0 and 28.');
    }

    const effTaxBasis: 'inclusive' | 'exclusive' = taxBasis === 'exclusive' ? 'exclusive' : 'inclusive';
    const rawPurchPkgPaise =
      purchaseRatePerPackagePaise != null
        ? Math.round(Number(purchaseRatePerPackagePaise))
        : purchaseRatePerPackage !== undefined && purchaseRatePerPackage !== ''
          ? toPaiseOptional(purchaseRatePerPackage)
          : null;

    if (rawPurchPkgPaise != null && rawPurchPkgPaise < 0) {
      throw new ErpError(400, 'INVALID_PURCHASE_RATE', 'Purchase rate cannot be negative.');
    }

    const allocPerPkgPaise =
      allocatedExpensePerPackage !== undefined && allocatedExpensePerPackage !== ''
        ? Math.max(0, toPaiseOptional(allocatedExpensePerPackage) ?? 0)
        : 0;

    const purchInclPkgPaise =
      rawPurchPkgPaise != null
        ? convertTaxBasisPaise(rawPurchPkgPaise, gstPct, effTaxBasis, 'inclusive')
        : batch.purchaseRatePaise != null
          ? Math.round(Number(batch.purchaseRatePaise) * factor)
          : 0;

    const explicitLandedPkgPaise =
      landedCostPerPackagePaise != null
        ? Math.round(Number(landedCostPerPackagePaise))
        : landedCostPerPackage !== undefined && landedCostPerPackage !== ''
          ? toPaiseOptional(landedCostPerPackage)
          : null;

    const finalLandedPkgPaise =
      explicitLandedPkgPaise != null
        ? Math.max(0, explicitLandedPkgPaise)
        : purchInclPkgPaise + allocPerPkgPaise;

    if (purchInclPkgPaise <= 0 && finalLandedPkgPaise <= 0) {
      throw new ErpError(400, 'COST_REQUIRED', 'Enter a positive purchase rate per package or landed cost per package.');
    }

    const unitPurchaseBasePaise = factor > 0 ? Math.round((purchInclPkgPaise || finalLandedPkgPaise) / factor) : purchInclPkgPaise;
    const unitLandedBasePaise = factor > 0 ? Math.round(finalLandedPkgPaise / factor) : finalLandedPkgPaise;
    const recBase = Number(batch.receivedQuantity ?? batch.purchasedQuantity ?? batch.quantity ?? 0);
    const recPkgs = factor > 0 ? baseQtyToPackages(recBase, factor) : recBase;
    const batchGstTotalPaise =
      gstPct > 0 && recPkgs > 0
        ? Math.round((purchInclPkgPaise - convertTaxBasisPaise(purchInclPkgPaise, gstPct, 'inclusive', 'exclusive')) * recPkgs)
        : 0;

    batch.purchaseRatePaise = unitPurchaseBasePaise;
    batch.purchaseRate = fromPaise(unitPurchaseBasePaise);
    batch.unitCostPaise = unitPurchaseBasePaise;
    batch.unitCost = fromPaise(unitPurchaseBasePaise);
    batch.landedCostPaise = unitLandedBasePaise;
    batch.landedCost = fromPaise(unitLandedBasePaise);
    batch.gstPercent = gstPct;
    batch.taxBasis = effTaxBasis;
    batch.gstPaise = batchGstTotalPaise;
    batch.gst = fromPaise(batchGstTotalPaise);
    if (allocPerPkgPaise > 0 && recPkgs > 0) {
      batch.allocatedExpensePaise = Math.round(allocPerPkgPaise * recPkgs);
    }
    if (purchaseDiscountPercent !== undefined && purchaseDiscountPercent !== '') {
      batch.purchaseDiscountPercent = Number(purchaseDiscountPercent);
    } else if ((batch.mrpPaise || prod.mrpPaise) && purchInclPkgPaise > 0) {
      const refMrp = Number(batch.mrpPaise || prod.mrpPaise);
      if (refMrp > 0) {
        batch.purchaseDiscountPercent = Math.round(((refMrp - purchInclPkgPaise) / refMrp) * 10000) / 100;
      }
    }
    const now = new Date();
    batch.lastModifiedBy = editedBy;
    batch.lastModifiedAt = now;
    await batch.save({ session });

    if (batch.goodsReceiptId) {
      await recomputeProductProcurementSync({ productId: prod._id, session });
    }

    const after = batch.toObject();
    const changedFields = ['purchaseRatePaise', 'landedCostPaise', 'gstPercent', 'taxBasis', 'allocatedExpensePaise', 'purchaseDiscountPercent']
      .filter((f) => String(before[f] ?? '') !== String(after[f] ?? ''))
      .map((f) => ({ field: f, oldValue: before[f] ?? null, newValue: after[f] ?? null }));

    await logAudit({
      tenantId,
      action: 'BATCH_FINANCIAL_CORRECTION',
      userId: editedBy,
      collection: 'batches',
      documentId: batch._id,
      before,
      after,
      reason: String(reason).trim(),
      metadata: {
        batchId: String(batch._id),
        batchNumber: batch.batchNumber,
        factor,
        purchaseRatePerPackagePaise: purchInclPkgPaise,
        landedCostPerPackagePaise: finalLandedPkgPaise,
        historicalInvoicesPreserved: true,
        changedFields,
        editedByName: editedByName || editedBy,
        editedAt: now.toISOString(),
      },
      session,
    });

    const populated = await Batch.findById(batch._id)
      .populate('productId', 'name code company baseStockUnit category packageType packSize unit pricingBasis allowLooseSale unitConversions gstRate mrp mrpPaise')
      .populate('supplierId', 'name')
      .populate('goodsReceiptId', 'receiptNumber receiptDate supplierInvoiceNumber purchaseOrderId')
      .session(session);

    return { batch: populated || batch, changedFields };
  });
}

/**
 * Pure non-mutating reconciliation report comparing Product.stockQuantity, Batch sums, and StockMovement net sums,
 * separating owned inventory from consignment inventory.
 */
export function buildInventoryReconciliationSummary(
  products: ReadonlyArray<any>,
  batches: ReadonlyArray<any>,
  movements: ReadonlyArray<any>
) {
  const batchesByProduct = new Map<string, { ownedAvail: number; consignmentAvail: number; totalAvail: number }>();
  for (const b of batches) {
    const pid = String(b.productId);
    const entry = batchesByProduct.get(pid) || { ownedAvail: 0, consignmentAvail: 0, totalAvail: 0 };
    const avail = Number(b.availableQuantity ?? b.quantity ?? 0);
    if (avail > 0) {
      if (b.ownershipType === 'consignment') entry.consignmentAvail += avail;
      else entry.ownedAvail += avail;
      entry.totalAvail += avail;
    }
    batchesByProduct.set(pid, entry);
  }

  const movementNetByProduct = new Map<string, number>();
  for (const m of movements) {
    const pid = String(m.productId);
    const q = Number(m.quantity || 0);
    const signed = m.type === 'OUT' && q > 0 ? -q : q;
    movementNetByProduct.set(pid, (movementNetByProduct.get(pid) || 0) + signed);
  }

  const rows = products.map((p) => {
    const pid = String(p._id);
    const bStats = batchesByProduct.get(pid) || { ownedAvail: 0, consignmentAvail: 0, totalAvail: 0 };
    const movNet = Math.round((movementNetByProduct.get(pid) || 0) * 1_000_000) / 1_000_000;
    const prodQty = Math.round(Number(p.stockQuantity || 0) * 1_000_000) / 1_000_000;
    const batchSum = Math.round(bStats.totalAvail * 1_000_000) / 1_000_000;
    const batchDelta = Math.round((prodQty - batchSum) * 1_000_000) / 1_000_000;
    const movementDelta = Math.round((prodQty - movNet) * 1_000_000) / 1_000_000;

    return {
      productId: pid,
      code: p.code,
      name: p.name,
      company: p.company,
      unit: p.baseStockUnit,
      productStockQuantity: prodQty,
      ownedBatchQuantity: Math.round(bStats.ownedAvail * 1_000_000) / 1_000_000,
      consignmentBatchQuantity: Math.round(bStats.consignmentAvail * 1_000_000) / 1_000_000,
      batchAvailableTotal: batchSum,
      movementNetTotal: movNet,
      batchDelta,
      movementDelta,
      isReconciled:
        (!p.batchTracking || Math.abs(batchDelta) <= 0.0001) &&
        (movements.length === 0 || Math.abs(movementDelta) <= 0.0001),
    };
  });

  return {
    totalProducts: rows.length,
    discrepancyCount: rows.filter((r) => !r.isReconciled).length,
    rows,
  };
}

export interface MissingCostBatchNotice {
  batchId: string;
  batchNumber: string;
  productId: string;
  productCode: string;
  productName: string;
  status: string;
  availableQuantity: number;
  receivedQuantity: number;
  packagesAvailable: number;
}

export function computeInventoryValuationSummary(
  products: any[],
  batches: any[],
  now = new Date()
) {
  const prodMap = new Map<string, any>();
  const pricingByProduct = new Map<string, ReturnType<typeof computeNormalizedProductPricing>>();
  for (const p of products) {
    const pid = String(p._id);
    prodMap.set(pid, p);
    pricingByProduct.set(pid, computeNormalizedProductPricing(p));
  }

  let ownedCostPaise = 0;
  let consignmentCostPaise = 0;
  let ownedCashRetailPaise = 0;
  let ownedCreditRetailPaise = 0;
  let consignmentCashRetailPaise = 0;
  let consignmentCreditRetailPaise = 0;

  let physicalCostPaise = 0;
  let physicalCashRetailPaise = 0;
  let physicalCreditRetailPaise = 0;
  let sellableCostPaise = 0;
  let sellableCashRetailPaise = 0;
  let sellableCreditRetailPaise = 0;
  let expiredQuarantinedCostPaise = 0;
  let expiredQuarantinedRetailPaise = 0;

  // Accounting Gross Profit (Net Revenue Excl GST minus Net Landed Cost Excl GST)
  // Computed STRICTLY over sellable batches that have both valid positive cost and valid selling rate
  let costedNetCashRevenuePaise = 0;
  let costedNetCreditRevenuePaise = 0;
  let costedNetLandedCostPaise = 0;

  const activeMissingCostBatches: MissingCostBatchNotice[] = [];
  const allMissingCostBatches: MissingCostBatchNotice[] = [];

  const byProductMap = new Map<
    string,
    {
      ownedAvailBase: number;
      consignmentAvailBase: number;
      sellableAvailBase: number;
      physicalCostPaise: number;
      sellableCostPaise: number;
      ownedCostPaise: number;
      consignmentCostPaise: number;
      cashRetailPaise: number;
      creditRetailPaise: number;
    }
  >();

  for (const b of batches) {
    const pid = String(b.productId?._id || b.productId);
    const prod = prodMap.get(pid);
    if (!prod) continue;

    const avail = Number(b.availableQuantity ?? b.quantity ?? 0);
    const received = Number(b.receivedQuantity ?? b.quantity ?? 0);
    const pricing = pricingByProduct.get(pid)!;
    const factor = pricing.baseUnitsPerPackage > 0 ? pricing.baseUnitsPerPackage : 1;
    const pkgsAvail = baseQtyToPackages(avail, factor);

    const rawUnitCost =
      b.landedCostPaise != null && Number(b.landedCostPaise) > 0
        ? Number(b.landedCostPaise)
        : b.unitCostPaise != null && Number(b.unitCostPaise) > 0
          ? Number(b.unitCostPaise)
          : b.purchaseRatePaise != null && Number(b.purchaseRatePaise) > 0
            ? Number(b.purchaseRatePaise)
            : 0;
    const hasMissingCost = rawUnitCost <= 0;

    if (hasMissingCost && (avail > 0 || received > 0)) {
      const notice: MissingCostBatchNotice = {
        batchId: String(b._id),
        batchNumber: String(b.batchNumber || ''),
        productId: pid,
        productCode: String(prod.code || ''),
        productName: String(prod.name || ''),
        status: String(b.status || 'active'),
        availableQuantity: roundQtyPrecision(avail),
        receivedQuantity: roundQtyPrecision(received),
        packagesAvailable: pkgsAvail,
      };
      allMissingCostBatches.push(notice);
      if (avail > 0) activeMissingCostBatches.push(notice);
    }

    if (avail <= 0) continue;

    const isExpiredDate = Boolean(b.expiryDate && new Date(b.expiryDate).getTime() <= now.getTime());
    const isSellableBatch = b.status === 'active' && !isExpiredDate;

    const batchCostPaise = rawUnitCost > 0 ? multiplyRatePaiseByQty(rawUnitCost, avail) : 0;
    const cashPkgRatePaise = pricing.cashSellingRateInclGstPerPackagePaise ?? pricing.sellingRateInclGstPerPackagePaise ?? 0;
    const creditPkgRatePaise = pricing.creditSellingRateInclGstPerPackagePaise ?? cashPkgRatePaise;
    const batchCashRetailPaise = cashPkgRatePaise > 0 ? Math.round(pkgsAvail * cashPkgRatePaise) : 0;
    const batchCreditRetailPaise = creditPkgRatePaise > 0 ? Math.round(pkgsAvail * creditPkgRatePaise) : 0;

    physicalCostPaise += batchCostPaise;
    physicalCashRetailPaise += batchCashRetailPaise;
    physicalCreditRetailPaise += batchCreditRetailPaise;

    if (isSellableBatch) {
      sellableCostPaise += batchCostPaise;
      sellableCashRetailPaise += batchCashRetailPaise;
      sellableCreditRetailPaise += batchCreditRetailPaise;

      if (b.ownershipType === 'consignment') {
        consignmentCostPaise += batchCostPaise;
        consignmentCashRetailPaise += batchCashRetailPaise;
        consignmentCreditRetailPaise += batchCreditRetailPaise;
      } else {
        ownedCostPaise += batchCostPaise;
        ownedCashRetailPaise += batchCashRetailPaise;
        ownedCreditRetailPaise += batchCreditRetailPaise;
      }

      if (!hasMissingCost && cashPkgRatePaise > 0) {
        const gstPct = Number(prod.gstRate || 0);
        const netCashRev = convertTaxBasisPaise(batchCashRetailPaise, gstPct, pricing.sellingTaxBasis || 'inclusive', 'exclusive');
        const netCreditRev = convertTaxBasisPaise(batchCreditRetailPaise, gstPct, pricing.sellingTaxBasis || 'inclusive', 'exclusive');
        const basePurchasePortion =
          b.purchaseRatePaise != null && Number(b.purchaseRatePaise) > 0
            ? multiplyRatePaiseByQty(Number(b.purchaseRatePaise), avail)
            : batchCostPaise;
        const allocatedExtra = Math.max(0, batchCostPaise - basePurchasePortion);
        const netCost =
          gstPct > 0
            ? convertTaxBasisPaise(basePurchasePortion, gstPct, 'inclusive', 'exclusive') + allocatedExtra
            : batchCostPaise;
        costedNetCashRevenuePaise += netCashRev;
        costedNetCreditRevenuePaise += netCreditRev;
        costedNetLandedCostPaise += netCost;
      }
    } else {
      expiredQuarantinedCostPaise += batchCostPaise;
      expiredQuarantinedRetailPaise += batchCashRetailPaise;
    }

    const pEntry = byProductMap.get(pid) || {
      ownedAvailBase: 0,
      consignmentAvailBase: 0,
      sellableAvailBase: 0,
      physicalCostPaise: 0,
      sellableCostPaise: 0,
      ownedCostPaise: 0,
      consignmentCostPaise: 0,
      cashRetailPaise: 0,
      creditRetailPaise: 0,
    };
    pEntry.physicalCostPaise += batchCostPaise;
    if (isSellableBatch) {
      pEntry.sellableAvailBase += avail;
      pEntry.sellableCostPaise += batchCostPaise;
      pEntry.cashRetailPaise += batchCashRetailPaise;
      pEntry.creditRetailPaise += batchCreditRetailPaise;
      if (b.ownershipType === 'consignment') {
        pEntry.consignmentAvailBase += avail;
        pEntry.consignmentCostPaise += batchCostPaise;
      } else {
        pEntry.ownedAvailBase += avail;
        pEntry.ownedCostPaise += batchCostPaise;
      }
    }
    byProductMap.set(pid, pEntry);
  }

  const expectedCashGrossProfitPaise = costedNetCashRevenuePaise - costedNetLandedCostPaise;
  const expectedCreditGrossProfitPaise = costedNetCreditRevenuePaise - costedNetLandedCostPaise;
  const expectedCashGrossMarginPercent =
    costedNetCashRevenuePaise > 0
      ? Math.round((expectedCashGrossProfitPaise / costedNetCashRevenuePaise) * 10000) / 100
      : 0;
  const expectedCreditGrossMarginPercent =
    costedNetCreditRevenuePaise > 0
      ? Math.round((expectedCreditGrossProfitPaise / costedNetCreditRevenuePaise) * 10000) / 100
      : 0;

  return {
    ownedCostPaise,
    ownedCost: fromPaise(ownedCostPaise),
    consignmentCostPaise,
    consignmentCost: fromPaise(consignmentCostPaise),
    totalCostPaise: ownedCostPaise + consignmentCostPaise,
    totalCost: fromPaise(ownedCostPaise + consignmentCostPaise),

    ownedRetailPaise: ownedCashRetailPaise,
    ownedRetail: fromPaise(ownedCashRetailPaise),
    consignmentRetailPaise: consignmentCashRetailPaise,
    consignmentRetail: fromPaise(consignmentCashRetailPaise),
    totalRetailPaise: ownedCashRetailPaise + consignmentCashRetailPaise,
    totalRetail: fromPaise(ownedCashRetailPaise + consignmentCashRetailPaise),

    expectedCashSellingValuePaise: sellableCashRetailPaise,
    expectedCashSellingValue: fromPaise(sellableCashRetailPaise),
    expectedCreditSellingValuePaise: sellableCreditRetailPaise,
    expectedCreditSellingValue: fromPaise(sellableCreditRetailPaise),

    expectedCashGrossProfitPaise,
    expectedCashGrossProfit: fromPaise(expectedCashGrossProfitPaise),
    expectedCashGrossMarginPercent,
    expectedCreditGrossProfitPaise,
    expectedCreditGrossProfit: fromPaise(expectedCreditGrossProfitPaise),
    expectedCreditGrossMarginPercent,
    costedNetCashRevenuePaise,
    costedNetCreditRevenuePaise,
    costedNetLandedCostPaise,

    physicalCostPaise,
    physicalCost: fromPaise(physicalCostPaise),
    physicalCashRetailPaise,
    physicalCashRetail: fromPaise(physicalCashRetailPaise),
    physicalCreditRetailPaise,
    physicalCreditRetail: fromPaise(physicalCreditRetailPaise),
    sellableCostPaise,
    sellableCost: fromPaise(sellableCostPaise),
    sellableCashRetailPaise,
    sellableCashRetail: fromPaise(sellableCashRetailPaise),
    sellableCreditRetailPaise,
    sellableCreditRetail: fromPaise(sellableCreditRetailPaise),
    expiredQuarantinedCostPaise,
    expiredQuarantinedRetailPaise,

    activeMissingCostBatches,
    missingCostBatches: allMissingCostBatches,
    missingCostBatchCount: allMissingCostBatches.length,
    activeMissingCostBatchCount: activeMissingCostBatches.length,

    byProductMap,
  };
}
