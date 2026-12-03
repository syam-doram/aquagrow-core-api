import mongoose from 'mongoose';
import { Product, Batch } from '../db.js';
import { StockMovement } from '../models/stockMovement.js';
import { normaliseQuantity } from '../utils/unitConversion.js';
import { multiplyRatePaiseByQty, toPaiseOptional } from '../utils/money.js';
import { ErpError } from './erpErrors.js';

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
  status: string;
}

export interface BatchAllocationSlice {
  batchId: mongoose.Types.ObjectId;
  batchNumber: string;
  expiryDate?: Date;
  quantity: number;
  unitCostPaise: number;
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

  const baseQty = normaliseQuantity(
    requestedQuantity,
    requestedUnit || product.baseStockUnit,
    product.packSize ?? undefined,
    product.baseStockUnit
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
            unit: product.baseStockUnit,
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
  batchNumber: string;
  expiryDate?: Date | string | null;
  purchaseDate?: Date | string | null;
  acceptedQtyBase: number;
  damagedQtyBase?: number;
  purchaseRatePaise?: number;
  gstPaise?: number;
  landedCostPaise?: number;
  goodsReceiptId?: mongoose.Types.ObjectId;
  receiptId?: mongoose.Types.ObjectId;
  referenceType: 'GoodsReceipt' | 'Receipt' | 'OpeningStock' | 'DayClose' | 'Manual' | 'Batch';
  referenceId: mongoose.Types.ObjectId;
  reason?: 'opening_stock' | 'purchase_receipt' | 'goods_receipt' | 'dayclose_adjustment' | 'manual_adjustment';
  createdBy: string;
  notes?: string;
  session: mongoose.ClientSession;
}

export async function receiveStockIntoBatch(params: ReceiveStockBatchParams) {
  const {
    tenantId = 'shop',
    productId,
    supplierId,
    batchNumber,
    expiryDate,
    purchaseDate,
    acceptedQtyBase,
    damagedQtyBase = 0,
    purchaseRatePaise,
    gstPaise,
    landedCostPaise,
    goodsReceiptId,
    receiptId,
    referenceType,
    referenceId,
    reason = 'purchase_receipt',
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

  const cleanBatchNo = String(batchNumber).trim();
  const unitCostPaise = landedCostPaise ?? purchaseRatePaise ?? 0;

  let batch: any = await Batch.findOne({ productId: product._id, batchNumber: cleanBatchNo }).session(session);
  if (batch) {
    batch.quantity = (batch.quantity || 0) + acceptedQtyBase;
    batch.availableQuantity = (batch.availableQuantity ?? 0) + acceptedQtyBase;
    batch.receivedQuantity = (batch.receivedQuantity || 0) + acceptedQtyBase;
    batch.damagedQuantity = (batch.damagedQuantity || 0) + (damagedQtyBase || 0);
    if (expDateObj) batch.expiryDate = expDateObj;
    if (supplierId) batch.supplierId = supplierId;
    if (goodsReceiptId) batch.goodsReceiptId = goodsReceiptId;
    if (receiptId) batch.receiptId = receiptId;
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
    batch.status = expDateObj && expDateObj.getTime() <= Date.now() ? 'expired' : 'active';
    await batch.save({ session });
  } else {
    const [created] = await Batch.create(
      [
        {
          tenantId,
          productId: product._id,
          batchNumber: cleanBatchNo,
          supplierId: supplierId || undefined,
          goodsReceiptId,
          receiptId,
          purchaseDate: purchaseDate ? new Date(purchaseDate) : new Date(),
          receivedDate: new Date(),
          expiryDate: expDateObj,
          quantity: acceptedQtyBase,
          purchasedQuantity: acceptedQtyBase + (damagedQtyBase || 0),
          receivedQuantity: acceptedQtyBase,
          availableQuantity: acceptedQtyBase,
          damagedQuantity: damagedQtyBase || 0,
          purchaseRatePaise,
          purchaseRate: purchaseRatePaise != null ? purchaseRatePaise / 100 : undefined,
          unitCostPaise: purchaseRatePaise,
          unitCost: purchaseRatePaise != null ? purchaseRatePaise / 100 : undefined,
          gstPaise,
          gst: gstPaise != null ? gstPaise / 100 : undefined,
          landedCostPaise,
          landedCost: landedCostPaise != null ? landedCostPaise / 100 : undefined,
          status: expDateObj && expDateObj.getTime() <= Date.now() ? 'expired' : 'active',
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
        unit: product.baseStockUnit,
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

  for (const slice of targetSlices) {
    const updatedBatch: any = await Batch.findByIdAndUpdate(
      slice.batchId,
      { $inc: { availableQuantity: slice.qty, quantity: slice.qty } },
      { session, new: true }
    );
    if (updatedBatch) {
      const notExpired = !updatedBatch.expiryDate || new Date(updatedBatch.expiryDate).getTime() > Date.now();
      if (updatedBatch.status === 'depleted' && notExpired && updatedBatch.availableQuantity > 0) {
        updatedBatch.status = 'active';
        await updatedBatch.save({ session });
      }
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
          unit: product.baseStockUnit,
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
          unit: product.baseStockUnit,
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

  return { restoredQuantity: quantityBase, damagedQuantity: 0, product: updatedProduct };
}
