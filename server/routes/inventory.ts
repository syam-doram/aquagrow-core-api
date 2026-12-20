/**
 * Inventory Route — Batches, Opening Stock, Adjustments, Movements, Alerts, Daily Report & Reconciliation
 * Mounted at /api/inventory, /api/shop/inventory, and /api/v1/shop/inventory
 */
import express from 'express';
import mongoose from 'mongoose';
import { Batch, Product } from '../db.js';
import { StockMovement } from '../models/stockMovement.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { PhysicalStockVerification } from '../models/physicalStockVerification.js';
import { AuditLog } from '../utils/auditLog.js';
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
import {
  computeBaseUnitsPerPackage,
  isPackageContainerUnit,
  baseQtyToPackages,
  formatPackageAndBaseDisplay,
  roundQtyPrecision,
} from '../utils/packageConversion.js';
import { withTransaction } from '../utils/transaction.js';
import { logAudit } from '../utils/auditLog.js';
import {
  adjustBatchAndProductStock,
  buildInventoryReconciliationSummary,
  computeInventoryValuationSummary,
  correctBatchFinancials,
  editBatchDetails,
  receiveStockIntoBatch,
} from '../services/inventoryService.js';
import {
  listQuarantinedInventory,
  writeOffQuarantinedItem,
} from '../services/saleReturnWorkflowService.js';
import {
  buildDailyStockReport,
  buildEnhancedStockMovementsLedger,
  reviewPhysicalStockVerification,
  submitPhysicalStockCount,
} from '../services/stockLedgerService.js';
import { sendErpError } from '../services/erpErrors.js';
import { WhatsAppAlertSetting } from '../models/whatsapp.js';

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
      .populate('productId', 'name code company baseStockUnit category packageType packSize unit pricingBasis allowLooseSale unitConversions gstRate rateTaxBasis mrp mrpPaise')
      .populate('supplierId', 'name code')
      .populate('purchaseOrderId', 'poNumber supplierInvoiceNumber orderDate')
      .populate('goodsReceiptId', 'receiptNumber receiptDate supplierInvoiceNumber purchaseOrderId')
      .sort({ expiryDate: 1, createdAt: 1 })
      .limit(Math.min(500, Number(req.query.limit) || 200));

    res.json(serializeBatches(batches, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[inventory batches GET]');
  }
});

// ── GET /batches/:id — full batch details (PO/GRN/supplier/audit refs) ──────

router.get('/batches/:id', requirePermission('products:view'), async (req: any, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid batchId' });
    }
    const batch: any = await Batch.findById(req.params.id)
      .populate('productId', 'name code company baseStockUnit category packageType packSize unit pricingBasis allowLooseSale unitConversions gstRate rateTaxBasis mrp mrpPaise')
      .populate('supplierId', 'name')
      .populate('goodsReceiptId', 'receiptNumber receiptDate supplierInvoiceNumber purchaseOrderId');

    if (!batch) return res.status(404).json({ error: 'Batch not found' });

    const serialized = serializeBatch(batch, req.user?.role);
    let poMeta: { poId: string; poNumber: string; orderDate?: any } | null = null;
    if (batch.goodsReceiptId?.purchaseOrderId) {
      const po: any = await PurchaseOrder.findById(batch.goodsReceiptId.purchaseOrderId).select('poNumber orderDate').lean();
      if (po) {
        poMeta = { poId: String(po._id), poNumber: po.poNumber, orderDate: po.orderDate };
      }
    }
    serialized.purchaseOrder = poMeta;

    res.json(serialized);
  } catch (err) {
    sendErpError(res, err, '[inventory batches/:id GET]');
  }
});

// ── PUT /batches/:id — edit batch non-financial details with mandatory audit ──

router.put('/batches/:id', requireAnyAdmin, requirePermission('products:edit'), async (req: any, res) => {
  try {
    const blockedFields: string[] = [];
    for (const f of ['availableQuantity', 'quantity', 'receivedQuantity', 'soldQuantity', 'purchasedQuantity', 'purchaseRate', 'purchaseRatePaise', 'landedCost', 'landedCostPaise', 'unitCost', 'unitCostPaise', 'productId']) {
      if (req.body[f] !== undefined) blockedFields.push(f);
    }

    const result = await editBatchDetails({
      tenantId: req.user.tenantId || 'shop',
      batchId: req.params.id,
      batchNumber: req.body.batchNumber,
      manufactureDate: req.body.manufactureDate,
      expiryDate: req.body.expiryDate,
      mrp: req.body.mrp,
      mrpPaise: req.body.mrpPaise,
      notes: req.body.notes,
      reason: req.body.reason,
      editedBy: req.user.id,
      editedByName: req.user.name || req.user.email || req.user.id,
      blockedAttemptedFields: blockedFields,
    });

    res.json({
      batch: serializeBatch(result.batch, req.user?.role),
      changedFields: result.changedFields,
    });
  } catch (err) {
    sendErpError(res, err, '[inventory batches/:id PUT]');
  }
});

// ── POST /batches/:id/financial-correction — authorized batch cost correction ──

router.post(
  '/batches/:id/financial-correction',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('products:pricing:manage'),
  async (req: any, res) => {
    try {
      const result = await correctBatchFinancials({
        tenantId: req.user.tenantId || 'shop',
        batchId: req.params.id,
        purchaseRatePerPackage: req.body.purchaseRatePerPackage,
        purchaseRatePerPackagePaise: req.body.purchaseRatePerPackagePaise,
        gstPercent: req.body.gstPercent,
        taxBasis: req.body.taxBasis,
        allocatedExpensePerPackage: req.body.allocatedExpensePerPackage,
        landedCostPerPackage: req.body.landedCostPerPackage,
        landedCostPerPackagePaise: req.body.landedCostPerPackagePaise,
        purchaseDiscountPercent: req.body.purchaseDiscountPercent,
        reason: req.body.reason,
        editedBy: req.user.id,
        editedByName: req.user.name || req.user.email || req.user.id,
      });

      res.json({
        batch: serializeBatch(result.batch, req.user?.role),
        changedFields: result.changedFields,
      });
    } catch (err) {
      sendErpError(res, err, '[inventory batches/:id financial-correction POST]');
    }
  }
);

// ── GET /batches/:id/history — batch edit & stock adjustment audit timeline ──

router.get('/batches/:id/history', requirePermission('products:view'), async (req: any, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid batchId' });
    }
    const batchId = String(req.params.id);
    const logs = await AuditLog.find({
      $or: [{ documentId: new mongoose.Types.ObjectId(batchId) }, { 'metadata.batchId': batchId }],
    })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    const isFinancial = isFinancialAuthorized(req.user?.role);
    const safeLogs = logs.map((l: any) => {
      if (isFinancial) return l;
      if (l.action === 'BATCH_FINANCIAL_CORRECTION') {
        return {
          _id: l._id,
          action: l.action,
          createdAt: l.createdAt,
          reason: l.reason,
          restricted: true,
          metadata: {
            editedByName: l.metadata?.editedByName,
            editedAt: l.metadata?.editedAt,
          },
        };
      }
      const stripCostKeys = (obj: any) => {
        if (!obj || typeof obj !== 'object') return obj;
        const c = { ...obj };
        for (const k of ['purchaseRate', 'purchaseRatePaise', 'landedCost', 'landedCostPaise', 'unitCost', 'unitCostPaise', 'gstPaise', 'allocatedExpensePaise', 'supplierId']) {
          delete c[k];
        }
        return c;
      };
      return {
        ...l,
        before: stripCostKeys(l.before),
        after: stripCostKeys(l.after),
      };
    });

    res.json({ batchId, total: safeLogs.length, logs: safeLogs });
  } catch (err) {
    sendErpError(res, err, '[inventory batches/:id/history GET]');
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
      const { productId, batchId, deltaQuantity, quantityPackages, action, unit, reason, notes, idempotencyKey } = req.body;
      if (!productId || (quantityPackages == null && deltaQuantity == null) || !reason || !notes) {
        return res.status(400).json({ error: 'productId, quantityPackages (or deltaQuantity), reason, and notes are required' });
      }

      const result = await adjustBatchAndProductStock({
        tenantId: req.user.tenantId || 'shop',
        productId,
        batchId,
        deltaQuantity: deltaQuantity != null ? Number(deltaQuantity) : undefined,
        quantityPackages: quantityPackages != null ? Number(quantityPackages) : undefined,
        action: action === 'remove' ? 'remove' : action === 'add' ? 'add' : undefined,
        unit,
        reason,
        notes,
        idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
        createdBy: req.user.id,
        editedByName: req.user.name || req.user.email || req.user.id,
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

// ── GET /movements — paginated package-context stock ledger (cost stripped for staff) ─

router.get('/movements', requirePermission('products:view'), async (req: any, res) => {
  try {
    const result = await buildEnhancedStockMovementsLedger(req.query, req.user?.role);
    res.setHeader('X-Total-Count', String(result.total));
    if (result.paginate) {
      return res.json({
        items: result.items,
        total: result.total,
        page: result.page,
        limit: result.limit,
        totalPages: result.totalPages,
      });
    }
    res.json(result.items);
  } catch (err) {
    sendErpError(res, err, '[inventory movements GET]');
  }
});

// ── GET /alerts — low stock, near expiry & expired stock alerts ──────────────

router.get('/alerts', requirePermission('products:view'), async (req: any, res) => {
  try {
    const days = Math.max(1, Number(req.query.days) || 30);
    const now = new Date();
    const cutoff = new Date(now.getTime() + days * 24 * 3600 * 1000);

    const [products, nearExpiryBatches, expiredBatches] = await Promise.all([
      Product.find({ isActive: true, $expr: { $lte: ['$stockQuantity', '$minStockAlert'] } }).sort({ stockQuantity: 1 }),
      Batch.find({
        status: 'active',
        availableQuantity: { $gt: 0 },
        expiryDate: { $gt: now, $lte: cutoff },
      })
        .populate('productId', 'name code company category packageType packSize unit baseStockUnit unitConversions')
        .populate('supplierId', 'name code')
        .populate('goodsReceiptId', 'receiptNumber supplierInvoiceNumber purchaseOrderId')
        .populate('purchaseOrderId', 'poNumber')
        .sort({ expiryDate: 1 }),
      Batch.find({
        availableQuantity: { $gt: 0 },
        expiryDate: { $lte: now },
      })
        .populate('productId', 'name code company category packageType packSize unit baseStockUnit unitConversions')
        .populate('supplierId', 'name code')
        .populate('goodsReceiptId', 'receiptNumber supplierInvoiceNumber purchaseOrderId')
        .populate('purchaseOrderId', 'poNumber')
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

// ── GET /alerts/whatsapp-preview — dry-run Office WhatsApp Expiry Summary (zero live send) ─
router.get('/alerts/whatsapp-preview', requirePermission('products:view'), async (req: any, res) => {
  try {
    const days = Math.max(1, Number(req.query.days) || 30);
    const now = new Date();
    const cutoff = new Date(now.getTime() + days * 24 * 3600 * 1000);
    const isFinancial = isFinancialAuthorized(req.user?.role);

    const [nearExpiryBatches, expiredBatches, waSettings] = await Promise.all([
      Batch.find({
        status: 'active',
        availableQuantity: { $gt: 0 },
        expiryDate: { $gt: now, $lte: cutoff },
      })
        .populate('productId', 'name code company packageType packSize unit baseStockUnit unitConversions')
        .populate('supplierId', 'name code')
        .populate('goodsReceiptId', 'receiptNumber purchaseOrderId')
        .sort({ expiryDate: 1 }),
      Batch.find({
        availableQuantity: { $gt: 0 },
        expiryDate: { $lte: now },
      })
        .populate('productId', 'name code company packageType packSize unit baseStockUnit unitConversions')
        .populate('supplierId', 'name code')
        .populate('goodsReceiptId', 'receiptNumber purchaseOrderId')
        .sort({ expiryDate: 1 }),
      WhatsAppAlertSetting.find({
        alertType: { $in: ['batch_expiry', 'whatsapp_global'] },
      }).lean(),
    ]);

    const globalSetting = (waSettings as any[]).find((s) => s.alertType === 'whatsapp_global');
    const expirySetting = (waSettings as any[]).find((s) => s.alertType === 'batch_expiry');

    const mapAlertRow = (b: any, kind: 'EXPIRED' | 'NEAR_EXPIRY') => {
      const prod = b.productId && typeof b.productId === 'object' ? b.productId : null;
      const factor = prod ? computeBaseUnitsPerPackage(prod) : 1;
      const availBase = Number(b.availableQuantity ?? b.quantity ?? 0);
      const pkgs = factor > 0 ? Math.round((availBase / factor) * 100) / 100 : availBase;
      const expDate = b.expiryDate ? new Date(b.expiryDate) : null;
      const daysRemaining = expDate ? Math.ceil((expDate.getTime() - now.getTime()) / (24 * 3600 * 1000)) : null;
      const supObj = b.supplierId && typeof b.supplierId === 'object' ? b.supplierId : null;
      const grnObj = b.goodsReceiptId && typeof b.goodsReceiptId === 'object' ? b.goodsReceiptId : null;

      return {
        kind,
        batchId: String(b._id),
        productName: prod?.name || 'Unknown Product',
        sku: prod?.code || '',
        batchNumber: b.batchNumber,
        manufacturerBatchNumber: b.manufacturerBatchNumber || b.batchNumber,
        expiryDate: expDate ? expDate.toISOString().slice(0, 10) : null,
        daysRemaining,
        packagesAvailable: pkgs,
        packageType: prod?.packageType || 'Pkg',
        baseQtyAvailable: availBase,
        baseStockUnit: prod?.baseStockUnit || '',
        grnRef: grnObj?.receiptNumber || null,
        ...(isFinancial && supObj?.name ? { supplierName: supObj.name, supplierCode: supObj.code } : {}),
      };
    };

    const expiredRows = (expiredBatches as any[]).map((b) => mapAlertRow(b, 'EXPIRED'));
    const nearExpiryRows = (nearExpiryBatches as any[]).map((b) => mapAlertRow(b, 'NEAR_EXPIRY'));

    const lines: string[] = [
      `KAKATIYA AQUA NEEDS — Inventory Expiry Alert Summary (${days}-Day Window)`,
      `Date: ${now.toISOString().slice(0, 10)}`,
      '',
    ];
    if (expiredRows.length > 0) {
      lines.push(`EXPIRED WITH REMAINING STOCK (${expiredRows.length}):`);
      for (const r of expiredRows) {
        lines.push(
          `- ${r.productName} (${r.sku}) | Batch: ${r.manufacturerBatchNumber} | Expired: ${r.expiryDate} | Stock: ${r.packagesAvailable} ${r.packageType}(s)${r.grnRef ? ` | GRN: ${r.grnRef}` : ''}`
        );
      }
      lines.push('');
    }
    if (nearExpiryRows.length > 0) {
      lines.push(`EXPIRING WITHIN ${days} DAYS (${nearExpiryRows.length}):`);
      for (const r of nearExpiryRows) {
        lines.push(
          `- ${r.productName} (${r.sku}) | Batch: ${r.manufacturerBatchNumber} | Expiry: ${r.expiryDate} (${r.daysRemaining}d left) | Stock: ${r.packagesAvailable} ${r.packageType}(s)${r.grnRef ? ` | GRN: ${r.grnRef}` : ''}`
        );
      }
      lines.push('');
    }
    if (expiredRows.length === 0 && nearExpiryRows.length === 0) {
      lines.push(`No expired or <=${days}-day near-expiry batches with remaining stock.`);
    }

    res.json({
      dryRunOnly: true,
      autoSendEnabled: Boolean(expirySetting?.enabled === true && globalSetting?.autoSendInvoiceOnBilling === true),
      expiryAutomationEnabled: Boolean(expirySetting?.enabled === true),
      windowDays: days,
      generatedAt: now.toISOString(),
      expiredCount: expiredRows.length,
      nearExpiryCount: nearExpiryRows.length,
      expiredItems: expiredRows,
      nearExpiryItems: nearExpiryRows,
      previewText: lines.join('\n'),
    });
  } catch (err) {
    sendErpError(res, err, '[inventory alerts whatsapp-preview GET]');
  }
});

// ── GET /daily-report — package-based daily reconciliation report (IST) ──────

router.get('/daily-report', requirePermission('products:view'), async (req: any, res) => {
  try {
    const report = await buildDailyStockReport(req.query, req.user?.role);
    res.json(report);
  } catch (err) {
    sendErpError(res, err, '[inventory daily-report GET]');
  }
});

// ── GET /daily-report/physical-count — list physical stock count verifications ─

router.get('/daily-report/physical-count', requirePermission('products:view'), async (req: any, res) => {
  try {
    const filter: any = {};
    if (req.query.date) filter.dateKey = String(req.query.date);
    if (req.query.status) filter.status = String(req.query.status);
    if (req.query.productId) filter.productId = String(req.query.productId);
    const items = await PhysicalStockVerification.find(filter)
      .populate('productId', 'name code company packageType packSize unit baseStockUnit')
      .sort({ createdAt: -1 })
      .limit(300)
      .lean();
    res.json({ items });
  } catch (err) {
    sendErpError(res, err, '[inventory physical-count GET]');
  }
});

// ── POST /daily-report/physical-count — submit physical counts (no direct stock mutation) ─

router.post(
  '/daily-report/physical-count',
  requireAnyPermission('dayclose:create', 'dayclose:approve', 'products:edit', 'sales:create', 'products:view'),
  async (req: any, res) => {
    try {
      const result = await submitPhysicalStockCount({
        tenantId: req.user.tenantId || 'shop',
        dateKey: req.body.dateKey || req.body.date,
        entries: Array.isArray(req.body.entries) ? req.body.entries : [req.body],
        submittedBy: req.user.id,
        submittedByName: req.user.name || req.user.email || req.user.id,
      });
      res.status(201).json(result);
    } catch (err) {
      sendErpError(res, err, '[inventory physical-count POST]');
    }
  }
);

// ── POST /daily-report/physical-count/:id/review — Admin approves explicit adjustment or rejects ─

router.post(
  '/daily-report/physical-count/:id/review',
  requireAnyAdmin,
  requireAnyPermission('products:edit', 'dayclose:approve'),
  async (req: any, res) => {
    try {
      const action = req.body.action === 'reject' ? 'reject' : 'approve_adjustment';
      const result = await reviewPhysicalStockVerification({
        tenantId: req.user.tenantId || 'shop',
        verificationId: req.params.id,
        action,
        batchId: req.body.batchId,
        reviewNotes: req.body.reviewNotes || req.body.remarks,
        reviewedBy: req.user.id,
        reviewedByName: req.user.name || req.user.email || req.user.id,
      });
      res.json(result);
    } catch (err) {
      sendErpError(res, err, '[inventory physical-count review POST]');
    }
  }
);

// ── GET /by-company — company-wise stock breakdown (valuation restricted) ────

router.get('/by-company', requirePermission('products:view'), async (req: any, res) => {
  try {
    const isFinancial = isFinancialAuthorized(req.user?.role);
    const [products, batches, companies] = await Promise.all([
      Product.find({ isActive: true }),
      Batch.find({}),
      CompanyMaster.find({ isActive: true, recordType: { $in: ['manufacturer', 'brand'] } }),
    ]);

    const companyMap = new Map<string, any>();
    for (const c of companies as any[]) {
      companyMap.set(String(c._id), c.name);
    }

    const summary = computeInventoryValuationSummary(products as any[], batches as any[]);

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
        totalPackages: 0,
        ownedPackages: 0,
        consignmentPackages: 0,
        ...(isFinancial
          ? {
              purchaseValuationPaise: 0,
              retailValuationPaise: 0,
              creditRetailValuationPaise: 0,
              consignmentValuationPaise: 0,
            }
          : {}),
      };
      const stock = Number(p.stockQuantity || 0);
      const factor = computeBaseUnitsPerPackage(p);
      const pStats = summary.byProductMap.get(String(p._id));
      const ownedBase = pStats ? pStats.ownedAvailBase : stock;
      const consignmentBase = pStats ? pStats.consignmentAvailBase : 0;

      existing.skuCount += 1;
      existing.totalStockQty = roundQtyPrecision(existing.totalStockQty + stock);
      existing.ownedStockQty = roundQtyPrecision(existing.ownedStockQty + ownedBase);
      existing.consignmentStockQty = roundQtyPrecision(existing.consignmentStockQty + consignmentBase);
      existing.totalPackages = roundQtyPrecision(existing.totalPackages + baseQtyToPackages(stock, factor));
      existing.ownedPackages = roundQtyPrecision(existing.ownedPackages + baseQtyToPackages(ownedBase, factor));
      existing.consignmentPackages = roundQtyPrecision(existing.consignmentPackages + baseQtyToPackages(consignmentBase, factor));

      if (isFinancial && pStats) {
        existing.purchaseValuationPaise += pStats.ownedCostPaise + pStats.consignmentCostPaise;
        existing.retailValuationPaise += pStats.cashRetailPaise;
        existing.creditRetailValuationPaise += pStats.creditRetailPaise;
        existing.consignmentValuationPaise += pStats.consignmentCostPaise;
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
      const [products, allBatches] = await Promise.all([
        Product.find({ isActive: true }),
        Batch.find({}),
      ]);

      const { byProductMap: _omit, ...valuation } = computeInventoryValuationSummary(
        products as any[],
        allBatches as any[]
      );

      res.json(valuation);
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

// ── GET /quarantine & POST /quarantine/:id/write-off — Non-saleable return quarantine ─
router.get('/quarantine', requirePermission('products:view'), async (req: any, res) => {
  try {
    const items = await listQuarantinedInventory({
      status: req.query.status ? String(req.query.status) : undefined,
      productId: req.query.productId ? String(req.query.productId) : undefined,
      userRole: req.user?.role,
    });
    res.json(items);
  } catch (err) {
    sendErpError(res, err, '[inventory quarantine GET]');
  }
});

router.post(
  '/quarantine/:id/write-off',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('inventory:quarantine:writeoff'),
  async (req: any, res) => {
    try {
      const qDoc = await writeOffQuarantinedItem({
        tenantId: req.user.tenantId || 'shop',
        quarantineId: req.params.id,
        disposalMethod: req.body?.disposalMethod || 'SPOILAGE_WRITEOFF',
        notes: req.body?.notes || req.body?.reason,
        actorId: req.user.id,
        actorName: req.user.name || req.user.email || req.user.id,
        actorRole: req.user.role,
      });
      res.status(200).json({ quarantine: qDoc });
    } catch (err) {
      sendErpError(res, err, '[inventory quarantine write-off POST]');
    }
  }
);

export default router;
