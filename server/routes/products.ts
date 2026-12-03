/**
 * Products Route — Paise-synced catalog & transactional batch additions
 * Mounted at /api/products and /api/shop/products
 */
import express from 'express';
import mongoose from 'mongoose';
import { Product, Batch } from '../db.js';
import {
  authenticate,
  requireAnyAdmin,
  requirePermission,
} from '../middleware/auth.js';
import {
  serializeProduct,
  serializeProducts,
  serializeBatch,
  serializeBatches,
  isFinancialAuthorized,
} from '../utils/serializer.js';
import { logAudit } from '../utils/auditLog.js';
import { fromPaise, toPaise, toPaiseOptional } from '../utils/money.js';
import { withTransaction } from '../utils/transaction.js';
import { receiveStockIntoBatch } from '../services/inventoryService.js';
import { sendErpError } from '../services/erpErrors.js';
import { evaluateProductBillingReadiness } from '../utils/productReadiness.js';

const router = express.Router();
router.use(authenticate);

// ── GET /admin-review — non-mutating pricing & tax completeness review ─────────
router.get('/admin-review', requireAnyAdmin, requirePermission('products:view'), async (req, res) => {
  try {
    const products = await Product.find({ isActive: true }).select('-__v').sort({ code: 1 });
    const items = products.map((p) => {
      const readiness = evaluateProductBillingReadiness(p);
      return {
        ...serializeProduct(p, req.user?.role),
        billingErrors: readiness.billingErrors,
      };
    });
    res.json({
      totalProducts: items.length,
      billingEligibleCount: items.filter((i) => i.billingEligible).length,
      billingBlockedCount: items.filter((i) => !i.billingEligible).length,
      reviewRequiredCount: items.filter((i) => i.adminReviewRequired).length,
      items,
    });
  } catch (err) {
    sendErpError(res, err, '[products admin-review]');
  }
});

// ── GET /inventory/stock — MUST be before /:id ────────────────────────────────
router.get('/inventory/stock', requirePermission('products:view'), async (req, res) => {
  try {
    const products = await Product.find({ isActive: true })
      .select('name code category unit baseStockUnit packSize stockQuantity minStockAlert mrp mrpPaise approvedSellingRate approvedSellingRatePaise purchaseRate purchaseRatePaise')
      .sort({ name: 1 });

    res.json(serializeProducts(products, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[products inventory/stock]');
  }
});

// ── GET /inventory/expiry — MUST be before /:id ───────────────────────────────
router.get('/inventory/expiry', requirePermission('products:view'), async (req, res) => {
  try {
    const days = Number(req.query.days) || 60;
    const cutoff = new Date(Date.now() + days * 24 * 3600 * 1000);

    const batches = await Batch.find({
      expiryDate: { $lte: cutoff, $gte: new Date() },
      availableQuantity: { $gt: 0 },
      status: 'active',
    })
      .populate('productId', 'name code unit baseStockUnit')
      .sort({ expiryDate: 1 });

    res.json(serializeBatches(batches, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[products inventory/expiry]');
  }
});

// ── GET / — list products ─────────────────────────────────────────────────────
router.get('/', requirePermission('products:view'), async (req, res) => {
  try {
    const filter: any = {};
    if (req.query.category) filter.category = req.query.category;
    if (req.query.isActive !== 'false') filter.isActive = true;

    if (req.query.q) {
      const regex = new RegExp(String(req.query.q).trim(), 'i');
      filter.$or = [{ name: regex }, { code: regex }, { company: regex }, { brand: regex }];
    }

    const products = await Product.find(filter)
      .select('-__v')
      .sort({ category: 1, name: 1 });

    res.json(serializeProducts(products, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[products GET]');
  }
});

// ── GET /:id — single product ─────────────────────────────────────────────────
router.get('/:id', requirePermission('products:view'), async (req, res) => {
  try {
    const product = await Product.findById(req.params.id).select('-__v');
    if (!product) return res.status(404).json({ error: 'Product not found' });

    res.json(serializeProduct(product, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[products GET/:id]');
  }
});

// ── GET /:id/batches — list batches for a product ─────────────────────────────
router.get('/:id/batches', requirePermission('products:view'), async (req, res) => {
  try {
    const batches = await Batch.find({ productId: req.params.id })
      .populate('supplierId', 'name')
      .sort({ expiryDate: 1, createdAt: 1 });

    res.json(serializeBatches(batches, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[products batches GET]');
  }
});

// ── POST /:id/batches — transactionally add batch & StockMovement IN ──────────
router.post('/:id/batches', requireAnyAdmin, requirePermission('products:create'), async (req: any, res) => {
  try {
    const {
      batchNumber,
      supplierId,
      purchaseDate,
      expiryDate,
      quantity,
      purchaseRate,
      gst,
      landedCost,
    } = req.body;

    if (!batchNumber || quantity == null || Number(quantity) <= 0) {
      return res.status(400).json({ error: 'batchNumber and positive quantity are required' });
    }

    const numQty = Number(quantity);
    const isFinancial = isFinancialAuthorized(req.user?.role);

    const { batch } = await withTransaction(async (session) => {
      const refId = new mongoose.Types.ObjectId();
      const result = await receiveStockIntoBatch({
        tenantId: req.user.tenantId || 'shop',
        productId: req.params.id,
        supplierId: isFinancial && supplierId ? supplierId : undefined,
        batchNumber,
        expiryDate,
        purchaseDate,
        acceptedQtyBase: numQty,
        purchaseRatePaise: isFinancial && purchaseRate != null ? toPaise(purchaseRate) : undefined,
        gstPaise: isFinancial && gst != null ? toPaise(gst) : undefined,
        landedCostPaise: isFinancial && landedCost != null ? toPaise(landedCost) : undefined,
        referenceType: 'Batch',
        referenceId: refId,
        reason: 'opening_stock',
        createdBy: req.user.id,
        notes: `Direct batch addition ${batchNumber}`,
        session,
      });

      await logAudit({
        tenantId: req.user.tenantId || 'shop',
        action: 'BATCH_CREATE',
        userId: req.user.id,
        collection: 'batches',
        documentId: result.batch._id,
        before: null,
        after: result.batch.toObject(),
        session,
      });

      return result;
    });

    res.status(201).json(serializeBatch(batch, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[products batches POST]');
  }
});

// ── POST / — create product (admin) ───────────────────────────────────────────
router.post('/', requireAnyAdmin, requirePermission('products:create'), async (req: any, res) => {
  try {
    const {
      company,
      companyId,
      brand,
      name,
      code,
      category,
      productType,
      hsnCode,
      packSize,
      unit,
      baseStockUnit,
      batchTracking,
      expiryTracking,
      minStockAlert,
      mrp,
      purchaseRate,
      rateTaxBasis,
      gstRate,
      gstInclusive,
      discountAmount,
      discountPercentage,
      gstAmount,
      totalPurchaseCost,
      landedCostPerUnit,
      image,
      usageInstructions,
      approvedSellingRate,
      sellingDiscountPercent,
    } = req.body;

    if (!company || !name || !code || !category || !baseStockUnit) {
      return res.status(400).json({ error: 'company, name, code, category, baseStockUnit are required' });
    }

    const existing = await Product.findOne({ code: String(code).trim() });
    if (existing) return res.status(409).json({ error: 'Product code already exists' });

    const isFinancial = isFinancialAuthorized(req.user?.role);

    const mrpPaise = toPaiseOptional(mrp);
    const purchaseRatePaise = isFinancial ? toPaiseOptional(purchaseRate) : undefined;
    const discountAmountPaise = isFinancial ? toPaiseOptional(discountAmount) ?? 0 : 0;
    const gstAmountPaise = isFinancial ? toPaiseOptional(gstAmount) ?? 0 : 0;
    const totalPurchaseCostPaise = isFinancial ? toPaiseOptional(totalPurchaseCost) : undefined;
    const landedCostPerUnitPaise = isFinancial ? toPaiseOptional(landedCostPerUnit) : undefined;
    const approvedSellingRatePaise = toPaiseOptional(approvedSellingRate);

    // Note: Opening stock must be initialized via explicit approved Batch/DayClose workflow, not arbitrary field overwrite.
    const product = await Product.create({
      tenantId: req.user.tenantId || 'shop',
      companyId: companyId && mongoose.Types.ObjectId.isValid(companyId) ? companyId : undefined,
      company: String(company).trim(),
      brand: brand ? String(brand).trim() : undefined,
      name: String(name).trim(),
      code: String(code).trim(),
      category,
      productType,
      hsnCode,
      packSize,
      unit,
      baseStockUnit,
      batchTracking: batchTracking ?? false,
      expiryTracking: expiryTracking ?? false,
      minStockAlert: minStockAlert != null ? Number(minStockAlert) : 0,
      mrp: mrpPaise != null ? fromPaise(mrpPaise) : undefined,
      mrpPaise,
      purchaseRate: purchaseRatePaise != null ? fromPaise(purchaseRatePaise) : undefined,
      purchaseRatePaise,
      rateTaxBasis: isFinancial && rateTaxBasis ? rateTaxBasis : 'inclusive',
      gstRate: gstRate != null ? Number(gstRate) : 0,
      gstInclusive: gstInclusive ?? true,
      discountAmount: fromPaise(discountAmountPaise),
      discountAmountPaise,
      discountPercentage: isFinancial && discountPercentage != null ? Number(discountPercentage) : 0,
      gstAmount: fromPaise(gstAmountPaise),
      gstAmountPaise,
      totalPurchaseCost: totalPurchaseCostPaise != null ? fromPaise(totalPurchaseCostPaise) : undefined,
      totalPurchaseCostPaise,
      landedCostPerUnit: landedCostPerUnitPaise != null ? fromPaise(landedCostPerUnitPaise) : undefined,
      landedCostPerUnitPaise,
      stockQuantity: 0,
      image,
      usageInstructions: usageInstructions || {},
      approvedSellingRate: approvedSellingRatePaise != null ? fromPaise(approvedSellingRatePaise) : undefined,
      approvedSellingRatePaise,
      sellingDiscountPercent: sellingDiscountPercent != null ? Number(sellingDiscountPercent) : 0,
      isActive: true,
    });

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'PRODUCT_CREATE',
      userId: req.user.id,
      collection: 'products',
      documentId: product._id,
      before: null,
      after: product.toObject(),
    });

    res.status(201).json(serializeProduct(product, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[products POST]');
  }
});

// ── PUT /:id — update product (validated allowlist + integer paise sync) ───────
router.put('/:id', requireAnyAdmin, requirePermission('products:edit'), async (req: any, res) => {
  try {
    const before = await Product.findById(req.params.id);
    if (!before) return res.status(404).json({ error: 'Product not found' });

    const allowedCatalogFields = [
      'company', 'companyId', 'brand', 'name', 'code', 'category', 'productType', 'hsnCode',
      'packSize', 'unit', 'baseStockUnit', 'batchTracking', 'expiryTracking', 'minStockAlert',
      'gstRate', 'gstInclusive', 'image', 'usageInstructions',
      'sellingDiscountPercent', 'isActive',
    ] as const;

    const updates: Record<string, any> = {};
    for (const field of allowedCatalogFields) {
      if (req.body[field] !== undefined) updates[field] = req.body[field];
    }

    if (req.body.mrp !== undefined) {
      const p = toPaiseOptional(req.body.mrp);
      updates.mrpPaise = p;
      updates.mrp = p != null ? fromPaise(p) : undefined;
    }
    if (req.body.approvedSellingRate !== undefined) {
      const p = toPaiseOptional(req.body.approvedSellingRate);
      updates.approvedSellingRatePaise = p;
      updates.approvedSellingRate = p != null ? fromPaise(p) : undefined;
    }

    if (isFinancialAuthorized(req.user?.role)) {
      if (req.body.rateTaxBasis !== undefined) updates.rateTaxBasis = req.body.rateTaxBasis;
      if (req.body.discountPercentage !== undefined) updates.discountPercentage = req.body.discountPercentage;

      const paiseSyncMap = [
        ['purchaseRate', 'purchaseRatePaise'],
        ['totalPurchaseCost', 'totalPurchaseCostPaise'],
        ['landedCostPerUnit', 'landedCostPerUnitPaise'],
        ['discountAmount', 'discountAmountPaise'],
        ['gstAmount', 'gstAmountPaise'],
      ] as const;

      for (const [rupeeField, paiseField] of paiseSyncMap) {
        if (req.body[rupeeField] !== undefined) {
          const p = toPaiseOptional(req.body[rupeeField]);
          updates[paiseField] = p;
          updates[rupeeField] = p != null ? fromPaise(p) : undefined;
        }
      }
    }

    const product = await Product.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'PRODUCT_UPDATE',
      userId: req.user.id,
      collection: 'products',
      documentId: product!._id,
      before: before.toObject(),
      after: product!.toObject(),
    });

    res.json(serializeProduct(product, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[products PUT]');
  }
});

// ── PUT /:id/selling-price — owner sets approved rate ─────────────────────────
router.put('/:id/selling-price', requireAnyAdmin, requirePermission('products:pricing:manage'), async (req: any, res) => {
  try {
    const { approvedSellingRate, sellingDiscountPercent, mrp } = req.body;
    if (approvedSellingRate == null) {
      return res.status(400).json({ error: 'approvedSellingRate is required' });
    }
    const sellingPaise = toPaise(approvedSellingRate);
    if (sellingPaise <= 0) {
      return res.status(400).json({ error: 'approvedSellingRate must be positive' });
    }

    const existing: any = await Product.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Product not found' });

    const effectiveMrpPaise =
      mrp != null
        ? toPaise(mrp)
        : (existing.mrpPaise ?? toPaiseOptional(existing.mrp) ?? 0);

    if (!effectiveMrpPaise || effectiveMrpPaise <= 0) {
      return res.status(400).json({ error: 'A positive MRP is required before approving selling price' });
    }
    if (sellingPaise > effectiveMrpPaise) {
      return res.status(400).json({
        error: 'approvedSellingRate cannot exceed MRP',
        code: 'SELLING_RATE_EXCEEDS_MRP',
      });
    }

    const updates: any = {
      approvedSellingRate: fromPaise(sellingPaise),
      approvedSellingRatePaise: sellingPaise,
    };
    if (sellingDiscountPercent != null) updates.sellingDiscountPercent = Number(sellingDiscountPercent);
    if (mrp != null) {
      updates.mrp = fromPaise(effectiveMrpPaise);
      updates.mrpPaise = effectiveMrpPaise;
    }

    const before = existing.toObject();
    const product = await Product.findByIdAndUpdate(req.params.id, { $set: updates }, { new: true });

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'PRODUCT_PRICE_UPDATE',
      userId: req.user.id,
      collection: 'products',
      documentId: product!._id,
      before,
      after: product!.toObject(),
    });

    res.json(serializeProduct(product, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[products selling-price]');
  }
});

export default router;
