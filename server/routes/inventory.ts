/**
 * Inventory Route — Batches, Opening Stock, Adjustments, Movements, Alerts, Daily Report & Reconciliation
 * Mounted at /api/inventory, /api/shop/inventory, and /api/v1/shop/inventory
 */
import express from 'express';
import mongoose from 'mongoose';
import { Batch, Product } from '../db.js';
import { StockMovement } from '../models/stockMovement.js';
import { CompanyMaster } from '../models/companyMaster.js';
import {
  authenticate,
  requireAnyAdmin,
  requireAnyPermission,
  requireFinancialAccess,
  requirePermission,
} from '../middleware/auth.js';
import {
  isFinancialAuthorized,
  serializeBatches,
  serializeBatch,
  serializeProducts,
  serializeStockMovements,
} from '../utils/serializer.js';
import { fromPaise, multiplyRatePaiseByQty, toPaise, toPaiseOptional } from '../utils/money.js';
import { normaliseQuantity } from '../utils/unitConversion.js';
import { computeBaseUnitsPerPackage, isPackageContainerUnit } from '../utils/packageConversion.js';
import { withTransaction } from '../utils/transaction.js';
import { logAudit } from '../utils/auditLog.js';
import {
  adjustBatchAndProductStock,
  buildInventoryReconciliationSummary,
  receiveStockIntoBatch,
} from '../services/inventoryService.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

// ── GET /batches — list/filter inventory batches (owned vs consignment) ─────

router.get('/batches', requirePermission('products:view'), async (req: any, res) => {
  try {
    const filter: any = {};
    if (req.query.productId) filter.productId = req.query.productId;
    if (req.query.ownershipType) filter.ownershipType = req.query.ownershipType;
    if (req.query.status) filter.status = req.query.status;
    if (req.query.supplierId && isFinancialAuthorized(req.user?.role)) {
      filter.supplierId = req.query.supplierId;
    }
    if (req.query.expiringWithinDays) {
      const days = Math.max(1, Number(req.query.expiringWithinDays));
      filter.expiryDate = { $gte: new Date(), $lte: new Date(Date.now() + days * 24 * 3600 * 1000) };
      filter.availableQuantity = { $gt: 0 };
      filter.status = 'active';
    }

    const batches = await Batch.find(filter)
      .populate('productId', 'name code company baseStockUnit category packageType packSize unit pricingBasis allowLooseSale unitConversions')
      .sort({ expiryDate: 1, createdAt: 1 })
      .limit(Math.min(500, Number(req.query.limit) || 200));

    res.json(serializeBatches(batches, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[inventory batches GET]');
  }
});

// ── POST /opening-stock — Admin-approved opening stock entry ─────────────────

router.post('/opening-stock', requireAnyAdmin, requirePermission('products:create'), async (req: any, res) => {
  try {
    const {
      productId,
      batchNumber,
      manufactureDate,
      expiryDate,
      quantity,
      unit,
      mrp,
      purchaseRate,
      ownershipType,
      supplierId,
      notes,
    } = req.body;

    if (!productId || !batchNumber || quantity == null || Number(quantity) <= 0) {
      return res.status(400).json({ error: 'productId, batchNumber, and positive quantity are required' });
    }

    const isFinancial = isFinancialAuthorized(req.user?.role);

    const { batch, product } = await withTransaction(async (session) => {
      const prod: any = await Product.findById(productId).session(session);
      if (!prod) throw Object.assign(new Error('Product not found'), { statusCode: 404 });

      const factor = computeBaseUnitsPerPackage(prod);
      const effUnit = unit || prod.packageType || prod.baseStockUnit;
      const isPkgUnit = isPackageContainerUnit(effUnit, prod.packageType);
      const baseQty = isPkgUnit
        ? Math.round(Number(quantity) * factor * 1_000_000) / 1_000_000
        : normaliseQuantity(
            Number(quantity),
            effUnit,
            prod.packSize ?? undefined,
            prod.baseStockUnit,
            prod.unitConversions
          );
      const mrpPaise = toPaiseOptional(mrp) ?? prod.mrpPaise;
      const rawPurchasePaise = isFinancial ? toPaiseOptional(purchaseRate) : undefined;
      const purchaseRateBasis = req.body.rateBasis === 'per_base_unit' ? 'per_base_unit' : 'per_package';
      const purchaseRatePaise =
        rawPurchasePaise != null && (purchaseRateBasis === 'per_package' || isPkgUnit) && factor > 0
          ? Math.round(rawPurchasePaise / factor)
          : rawPurchasePaise;
      const refId = new mongoose.Types.ObjectId();

      const resBatch = await receiveStockIntoBatch({
        tenantId: req.user.tenantId || 'shop',
        productId: prod._id,
        supplierId: isFinancial && supplierId ? supplierId : undefined,
        ownershipType: ownershipType === 'consignment' ? 'consignment' : 'owned',
        batchNumber,
        manufactureDate,
        expiryDate,
        mrpPaise,
        acceptedQtyBase: baseQty,
        purchaseRatePaise,
        landedCostPaise: purchaseRatePaise,
        referenceType: 'OpeningStock',
        referenceId: refId,
        reason: 'opening_stock',
        createdBy: req.user.id,
        notes: notes || `Admin Opening Stock Entry (${unit || prod.baseStockUnit})`,
        session,
      });

      await logAudit({
        tenantId: req.user.tenantId || 'shop',
        action: 'OPENING_STOCK_CREATE',
        userId: req.user.id,
        collection: 'batches',
        documentId: resBatch.batch._id,
        before: null,
        after: resBatch.batch.toObject(),
        session,
      });

      return resBatch;
    });

    res.status(201).json({
      batch: serializeBatch(batch, req.user?.role),
      productStockQuantity: product.stockQuantity,
    });
  } catch (err: any) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message });
    sendErpError(res, err, '[inventory opening-stock POST]');
  }
});

// ── POST /adjustments — audited, non-negative Admin stock adjustment ──────────

router.post(
  '/adjustments',
  requireAnyAdmin,
  requireAnyPermission('products:edit', 'dayclose:approve'),
  async (req: any, res) => {
    try {
      const { productId, batchId, deltaQuantity, unit, reason, notes, idempotencyKey } = req.body;
      if (!productId || deltaQuantity == null || !reason || !notes) {
        return res.status(400).json({ error: 'productId, deltaQuantity, reason, and notes are required' });
      }

      const result = await adjustBatchAndProductStock({
        tenantId: req.user.tenantId || 'shop',
        productId,
        batchId,
        deltaQuantity: Number(deltaQuantity),
        unit,
        reason,
        notes,
        idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
        createdBy: req.user.id,
      });

      const payload: any = {
        movement: isFinancialAuthorized(req.user?.role)
          ? result.movement
          : serializeStockMovements([result.movement], req.user?.role)[0],
        productStockQuantity: result.product?.stockQuantity,
        batch: serializeBatch(result.batch, req.user?.role),
      };
      if (result._idempotent) payload._idempotent = true;

      res.status(result._idempotent ? 200 : 201).json(payload);
    } catch (err) {
      sendErpError(res, err, '[inventory adjustments POST]');
    }
  }
);

// ── GET /movements — paginated stock ledger (cost stripped for staff) ─────────

router.get('/movements', requirePermission('products:view'), async (req: any, res) => {
  try {
    const filter: any = {};
    if (req.query.productId) filter.productId = req.query.productId;
    if (req.query.batchId) filter.batchId = req.query.batchId;
    if (req.query.type) filter.type = req.query.type;
    if (req.query.reason) filter.reason = req.query.reason;
    if (req.query.from || req.query.to) {
      filter.createdAt = {};
      if (req.query.from) filter.createdAt.$gte = new Date(String(req.query.from));
      if (req.query.to) filter.createdAt.$lte = new Date(String(req.query.to));
    }

    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const page = Math.max(1, Number(req.query.page) || 1);
    const paginate = req.query.paginate === 'true' || req.query.page !== undefined;

    const [movements, total] = await Promise.all([
      StockMovement.find(filter)
        .populate('productId', 'name code baseStockUnit')
        .populate('batchId', 'batchNumber expiryDate ownershipType')
        .sort({ createdAt: -1 })
        .skip(paginate ? (page - 1) * limit : 0)
        .limit(limit),
      StockMovement.countDocuments(filter),
    ]);

    const items = serializeStockMovements(movements, req.user?.role);
    res.setHeader('X-Total-Count', String(total));
    if (paginate) {
      return res.json({ items, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) });
    }
    res.json(items);
  } catch (err) {
    sendErpError(res, err, '[inventory movements GET]');
  }
});

// ── GET /alerts — low stock, near expiry & expired stock alerts ──────────────

router.get('/alerts', requirePermission('products:view'), async (req: any, res) => {
  try {
    const days = Math.max(1, Number(req.query.days) || 60);
    const now = new Date();
    const cutoff = new Date(now.getTime() + days * 24 * 3600 * 1000);

    const [products, nearExpiryBatches, expiredBatches] = await Promise.all([
      Product.find({ isActive: true, $expr: { $lte: ['$stockQuantity', '$minStockAlert'] } }).sort({ stockQuantity: 1 }),
      Batch.find({
        status: 'active',
        availableQuantity: { $gt: 0 },
        expiryDate: { $gt: now, $lte: cutoff },
      })
        .populate('productId', 'name code baseStockUnit')
        .sort({ expiryDate: 1 }),
      Batch.find({
        availableQuantity: { $gt: 0 },
        expiryDate: { $lte: now },
      })
        .populate('productId', 'name code baseStockUnit')
        .sort({ expiryDate: 1 }),
    ]);

    res.json({
      daysWindow: days,
      lowStockCount: products.length,
      nearExpiryCount: nearExpiryBatches.length,
      expiredWithStockCount: expiredBatches.length,
      lowStock: serializeProducts(products, req.user?.role),
      nearExpiryBatches: serializeBatches(nearExpiryBatches, req.user?.role),
      expiredBatches: serializeBatches(expiredBatches, req.user?.role),
    });
  } catch (err) {
    sendErpError(res, err, '[inventory alerts GET]');
  }
});

// ── GET /daily-report — daily movement & closing snapshot per product ────────

router.get('/daily-report', requirePermission('products:view'), async (req: any, res) => {
  try {
    const dateStr = String(req.query.date || new Date().toISOString().slice(0, 10));
    const start = new Date(`${dateStr}T00:00:00.000Z`);
    const end = new Date(`${dateStr}T23:59:59.999Z`);

    const [products, dayMovements] = await Promise.all([
      Product.find({ isActive: true }).select('name code company category baseStockUnit stockQuantity minStockAlert').sort({ name: 1 }),
      StockMovement.find({ createdAt: { $gte: start, $lte: end } }),
    ]);

    const byProd = new Map<string, { inward: number; sales: number; returnsIn: number; adjustments: number; supplierReturnsOut: number }>();
    for (const m of dayMovements as any[]) {
      const pid = String(m.productId);
      const b = byProd.get(pid) || { inward: 0, sales: 0, returnsIn: 0, adjustments: 0, supplierReturnsOut: 0 };
      const q = Number(m.quantity || 0);
      if (['opening_stock', 'purchase_receipt', 'goods_receipt'].includes(m.reason)) b.inward += Math.abs(q);
      else if (['sale_invoice', 'order_delivery'].includes(m.reason)) b.sales += Math.abs(q);
      else if (['sale_return', 'sale_cancel'].includes(m.reason)) b.returnsIn += Math.abs(q);
      else if (m.reason === 'supplier_return') b.supplierReturnsOut += Math.abs(q);
      else b.adjustments += q;
      byProd.set(pid, b);
    }

    const rows = products.map((p: any) => {
      const stats = byProd.get(String(p._id)) || { inward: 0, sales: 0, returnsIn: 0, adjustments: 0, supplierReturnsOut: 0 };
      return {
        productId: p._id,
        code: p.code,
        name: p.name,
        company: p.company,
        category: p.category,
        unit: p.baseStockUnit,
        closingStock: p.stockQuantity || 0,
        minStockAlert: p.minStockAlert || 0,
        ...stats,
      };
    });

    res.json({ date: dateStr, totalProducts: rows.length, rows });
  } catch (err) {
    sendErpError(res, err, '[inventory daily-report GET]');
  }
});

// ── GET /by-company — company-wise stock breakdown (valuation restricted) ────

router.get('/by-company', requirePermission('products:view'), async (req: any, res) => {
  try {
    const isFinancial = isFinancialAuthorized(req.user?.role);
    const [products, batches, companies] = await Promise.all([
      Product.find({ isActive: true }),
      Batch.find({ availableQuantity: { $gt: 0 } }),
      CompanyMaster.find({ isActive: true, recordType: { $in: ['manufacturer', 'brand'] } }),
    ]);

    const companyMap = new Map<string, any>();
    for (const c of companies as any[]) {
      companyMap.set(String(c._id), c.name);
    }

    const batchesByProduct = new Map<string, { owned: number; consignment: number }>();
    for (const b of batches as any[]) {
      const pid = String(b.productId);
      const entry = batchesByProduct.get(pid) || { owned: 0, consignment: 0 };
      const qty = Number(b.availableQuantity ?? b.quantity ?? 0);
      if (b.ownershipType === 'consignment') entry.consignment += qty;
      else entry.owned += qty;
      batchesByProduct.set(pid, entry);
    }

    const grouped = new Map<string, any>();
    for (const p of products as any[]) {
      const key = p.company || 'Unassigned';
      const existing = grouped.get(key) || {
        company: key,
        companyId: p.companyId || null,
        skuCount: 0,
        totalStockQty: 0,
        ownedStockQty: 0,
        consignmentStockQty: 0,
        ...(isFinancial ? { purchaseValuationPaise: 0, retailValuationPaise: 0 } : {}),
      };
      const stock = Number(p.stockQuantity || 0);
      const bStats = batchesByProduct.get(String(p._id)) || { owned: stock, consignment: 0 };
      existing.skuCount += 1;
      existing.totalStockQty += stock;
      existing.ownedStockQty += bStats.owned;
      existing.consignmentStockQty += bStats.consignment;
      if (isFinancial) {
        const unitCost = p.landedCostPerUnitPaise ?? p.purchaseRatePaise ?? toPaise(p.purchaseRate || 0);
        const sellRate = p.approvedSellingRatePaise ?? toPaise(p.approvedSellingRate || 0);
        existing.purchaseValuationPaise += multiplyRatePaiseByQty(unitCost, stock);
        existing.retailValuationPaise += multiplyRatePaiseByQty(sellRate, stock);
      }
      grouped.set(key, existing);
    }

    res.json({ companies: [...grouped.values()] });
  } catch (err) {
    sendErpError(res, err, '[inventory by-company GET]');
  }
});

// ── GET /valuation — owned vs consignment financial valuation (Financial only) ─

router.get(
  '/valuation',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('finance:profit:view'),
  async (_req, res) => {
    try {
      const [products, activeBatches] = await Promise.all([
        Product.find({ isActive: true }),
        Batch.find({ availableQuantity: { $gt: 0 } }),
      ]);

      const prodMap = new Map<string, any>(products.map((p: any) => [String(p._id), p]));

      let ownedCostPaise = 0;
      let ownedRetailPaise = 0;
      let consignmentCostPaise = 0;
      let consignmentRetailPaise = 0;

      for (const b of activeBatches as any[]) {
        const prod = prodMap.get(String(b.productId));
        const avail = Number(b.availableQuantity ?? b.quantity ?? 0);
        const unitCost = b.landedCostPaise ?? b.unitCostPaise ?? b.purchaseRatePaise ?? prod?.purchaseRatePaise ?? 0;
        const sellRate = prod?.approvedSellingRatePaise ?? toPaiseOptional(prod?.approvedSellingRate) ?? 0;

        const costVal = multiplyRatePaiseByQty(unitCost, avail);
        const retailVal = multiplyRatePaiseByQty(sellRate, avail);
        if (b.ownershipType === 'consignment') {
          consignmentCostPaise += costVal;
          consignmentRetailPaise += retailVal;
        } else {
          ownedCostPaise += costVal;
          ownedRetailPaise += retailVal;
        }
      }

      res.json({
        ownedCostPaise,
        ownedCost: fromPaise(ownedCostPaise),
        ownedRetailPaise,
        ownedRetail: fromPaise(ownedRetailPaise),
        consignmentCostPaise,
        consignmentCost: fromPaise(consignmentCostPaise),
        consignmentRetailPaise,
        consignmentRetail: fromPaise(consignmentRetailPaise),
        totalCostPaise: ownedCostPaise + consignmentCostPaise,
        totalRetailPaise: ownedRetailPaise + consignmentRetailPaise,
      });
    } catch (err) {
      sendErpError(res, err, '[inventory valuation GET]');
    }
  }
);

// ── GET /reconcile — non-mutating Product vs Batch vs Movement reconciliation ─

router.get('/reconcile', requireAnyAdmin, requirePermission('dayclose:approve'), async (_req, res) => {
  try {
    const [products, batches, movements] = await Promise.all([
      Product.find({ isActive: true }).sort({ code: 1 }),
      Batch.find({}),
      StockMovement.find({}),
    ]);

    res.json(buildInventoryReconciliationSummary(products, batches, movements));
  } catch (err) {
    sendErpError(res, err, '[inventory reconcile GET]');
  }
});

export default router;
