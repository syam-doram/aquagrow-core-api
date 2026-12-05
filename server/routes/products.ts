/**
 * Products Route — Paise-synced catalog & transactional batch additions
 * Mounted at /api/products and /api/shop/products
 */
import express from 'express';
import mongoose from 'mongoose';
import { Product, Batch } from '../db.js';
import { StockMovement } from '../models/stockMovement.js';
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
  serializeStockMovements,
  isFinancialAuthorized,
} from '../utils/serializer.js';
import { logAudit } from '../utils/auditLog.js';
import { fromPaise, toPaise, toPaiseOptional } from '../utils/money.js';
import { normaliseQuantity } from '../utils/unitConversion.js';
import { withTransaction } from '../utils/transaction.js';
import { receiveStockIntoBatch } from '../services/inventoryService.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { isValidPackageType, normalizePackageType } from '../utils/packageConversion.js';
import { sendErpError } from '../services/erpErrors.js';
import { evaluateProductBillingReadiness, computeNormalizedProductPricing } from '../utils/productReadiness.js';

const TAX_CLASSIFICATION_VALUES = ['unverified', 'taxable', 'exempt', 'nil_rated', 'zero_rated'] as const;

function resolveProductTaxState(input: {
  gstRate: number;
  hsnCode?: string;
  taxClassificationStatus?: string;
  taxVerified?: boolean;
}) {
  const gst = Number(input.gstRate ?? 0);
  const rawStatus = input.taxClassificationStatus ? String(input.taxClassificationStatus).trim() : '';
  const hasHsn = Boolean(input.hsnCode && String(input.hsnCode).trim());

  if (gst > 0) {
    return {
      taxClassificationStatus: rawStatus === 'taxable' || !rawStatus ? 'taxable' : (TAX_CLASSIFICATION_VALUES.includes(rawStatus as any) ? rawStatus : 'taxable'),
      taxVerified: input.taxVerified !== undefined ? Boolean(input.taxVerified) : hasHsn,
    };
  }

  // Zero GST MUST remain unverified unless explicitly classified as exempt / nil_rated / zero_rated and verified.
  if (rawStatus === 'exempt' || rawStatus === 'nil_rated' || rawStatus === 'zero_rated') {
    return {
      taxClassificationStatus: rawStatus,
      taxVerified: input.taxVerified !== undefined ? Boolean(input.taxVerified) : false,
    };
  }

  return {
    taxClassificationStatus: 'unverified',
    taxVerified: false,
  };
}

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
router.get('/', requirePermission('products:view'), async (req: any, res) => {
  try {
    const isFinancial = isFinancialAuthorized(req.user?.role);
    const filter: any = {};
    if (req.query.category) filter.category = req.query.category;
    if (req.query.subcategory) filter.subcategory = req.query.subcategory;
    if (req.query.companyId && mongoose.Types.ObjectId.isValid(String(req.query.companyId))) {
      filter.companyId = req.query.companyId;
    }
    if (req.query.brandId && mongoose.Types.ObjectId.isValid(String(req.query.brandId))) {
      filter.brandId = req.query.brandId;
    }
    if (req.query.supplierId && isFinancial && mongoose.Types.ObjectId.isValid(String(req.query.supplierId))) {
      filter.$or = [
        { preferredSupplierId: req.query.supplierId },
        { supplierIds: req.query.supplierId },
      ];
    }

    if (req.query.isActive === 'all') {
      // No isActive filter
    } else if (req.query.isActive === 'false') {
      filter.isActive = false;
    } else {
      filter.isActive = true;
    }

    if (req.query.q) {
      const escaped = String(req.query.q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      const searchOr = [
        { name: regex },
        { code: regex },
        { company: regex },
        { brand: regex },
        { subcategory: regex },
      ];
      if (filter.$or) {
        filter.$and = [{ $or: filter.$or }, { $or: searchOr }];
        delete filter.$or;
      } else {
        filter.$or = searchOr;
      }
    }

    const products = await Product.find(filter)
      .select('-__v')
      .sort({ category: 1, name: 1 });

    const productIds = products.map((p) => p._id);
    const activeBatches = productIds.length
      ? await Batch.find({
          productId: { $in: productIds },
          status: 'active',
          availableQuantity: { $gt: 0 },
        })
          .select('productId availableQuantity quantity expiryDate')
          .lean()
      : [];

    const nowMs = Date.now();
    const batchSummaryByProduct = new Map<string, { sellable: number; expired: number; nearestExpiry: Date | null; hasBatches: boolean }>();
    for (const b of activeBatches as any[]) {
      const pid = String(b.productId);
      const q = Number(b.availableQuantity ?? b.quantity ?? 0);
      const entry = batchSummaryByProduct.get(pid) || { sellable: 0, expired: 0, nearestExpiry: null, hasBatches: true };
      entry.hasBatches = true;
      const exp = b.expiryDate ? new Date(b.expiryDate) : null;
      if (exp && exp.getTime() <= nowMs) {
        entry.expired += q;
      } else {
        entry.sellable += q;
        if (exp && (!entry.nearestExpiry || exp.getTime() < entry.nearestExpiry.getTime())) {
          entry.nearestExpiry = exp;
        }
      }
      batchSummaryByProduct.set(pid, entry);
    }

    let serialized = serializeProducts(products, req.user?.role).map((p: any) => {
      const bSum = batchSummaryByProduct.get(String(p._id));
      const rawStock = Number(p.stockQuantity || 0);
      const sellableStock = bSum ? Math.min(rawStock, Math.round(bSum.sellable * 1_000_000) / 1_000_000) : rawStock;
      const expiredStock = bSum ? Math.round(bSum.expired * 1_000_000) / 1_000_000 : 0;
      return {
        ...p,
        sellableStockQuantity: sellableStock,
        expiredStockQuantity: expiredStock,
        nearestExpiryDate: bSum?.nearestExpiry ? bSum.nearestExpiry.toISOString() : null,
      };
    });

    if (req.query.billingEligible === 'true' || req.query.billingEligible === 'false') {
      const wantEligible = req.query.billingEligible === 'true';
      serialized = serialized.filter((p) => Boolean(p.billingEligible) === wantEligible);
    }

    const paginate = req.query.paginate === 'true' || req.query.page !== undefined;
    if (paginate) {
      const total = serialized.length;
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 50));
      const items = serialized.slice((page - 1) * limit, page * limit);
      return res
        .set('X-Total-Count', String(total))
        .json({ items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
    }

    res.json(serialized);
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

// ── GET /:id/dosage-sheet — stable PDF-ready usage & dosage instructions contract ─
router.get('/:id/dosage-sheet', requirePermission('products:view'), async (req, res) => {
  try {
    const product: any = await Product.findById(req.params.id)
      .select('name code company brand category subcategory packSize unit baseStockUnit usageInstructions')
      .lean();
    if (!product) return res.status(404).json({ error: 'Product not found' });

    res.json({
      documentType: 'PRODUCT_DOSAGE_SHEET',
      generatedAt: new Date().toISOString(),
      productId: product._id,
      code: product.code,
      name: product.name,
      company: product.company,
      brand: product.brand,
      category: product.category,
      subcategory: product.subcategory,
      packSize: product.packSize,
      unit: product.unit || product.baseStockUnit,
      baseStockUnit: product.baseStockUnit,
      usageInstructions: product.usageInstructions || {},
    });
  } catch (err) {
    sendErpError(res, err, '[products dosage-sheet GET]');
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

// ── GET /:id/movements — stock movement history (cost stripped for staff) ─────
router.get('/:id/movements', requirePermission('products:view'), async (req, res) => {
  try {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const movements = await StockMovement.find({ productId: req.params.id })
      .sort({ createdAt: -1 })
      .limit(limit);
    res.json(serializeStockMovements(movements, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[products movements GET]');
  }
});

// ── POST /:id/opening-stock — transactional Admin opening stock entry ─────────
router.post('/:id/opening-stock', requireAnyAdmin, requirePermission('products:create'), async (req: any, res) => {
  try {
    const {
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

    if (!batchNumber || quantity == null || Number(quantity) <= 0) {
      return res.status(400).json({ error: 'batchNumber and positive quantity are required' });
    }

    const isFinancial = isFinancialAuthorized(req.user?.role);

    const { batch, product } = await withTransaction(async (session) => {
      const prod: any = await Product.findById(req.params.id).session(session);
      if (!prod) {
        const err: any = new Error('Product not found');
        err.statusCode = 404;
        throw err;
      }

      const baseQty = normaliseQuantity(
        Number(quantity),
        unit || prod.baseStockUnit,
        prod.packSize ?? undefined,
        prod.baseStockUnit,
        prod.unitConversions
      );
      const mrpPaise = toPaiseOptional(mrp) ?? prod.mrpPaise;
      const purchaseRatePaise = isFinancial ? toPaiseOptional(purchaseRate) : undefined;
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
    sendErpError(res, err, '[products opening-stock POST]');
  }
});

// ── POST / — create product (admin) ───────────────────────────────────────────
router.post('/', requireAnyAdmin, requirePermission('products:create'), async (req: any, res) => {
  try {
    const {
      company,
      companyId,
      brand,
      brandId,
      preferredSupplierId,
      supplierIds,
      name,
      code,
      category,
      subcategory,
      productType,
      hsnCode,
      packageType,
      packSize,
      unit,
      baseStockUnit,
      unitConversions,
      batchTracking,
      expiryTracking,
      minStockAlert,
      mrp,
      purchaseRate,
      rateTaxBasis,
      gstRate,
      gstInclusive,
      allowLooseSale,
      taxClassificationStatus,
      taxVerified,
      discountAmount,
      discountPercentage,
      gstAmount,
      totalPurchaseCost,
      landedCostPerUnit,
      defaultScheme,
      isReturnable,
      returnPolicyNotes,
      image,
      usageInstructions,
      approvedSellingRate,
      sellingDiscountPercent,
    } = req.body;

    let resolvedCompanyName = company ? String(company).trim() : '';
    const validCompanyId = companyId && mongoose.Types.ObjectId.isValid(companyId) ? companyId : undefined;
    const validBrandId = brandId && mongoose.Types.ObjectId.isValid(brandId) ? brandId : undefined;
    if (!resolvedCompanyName && (validBrandId || validCompanyId)) {
      const compDoc: any = await CompanyMaster.findById(validBrandId || validCompanyId).select('name').lean();
      if (compDoc?.name) resolvedCompanyName = String(compDoc.name).trim();
    }

    const resolvedPackageType = packageType ? String(packageType).trim() : normalizePackageType(undefined, unit || baseStockUnit);
    if (packageType && !isValidPackageType(resolvedPackageType)) {
      return res.status(400).json({ error: 'packageType must be one of: Bag, Bottle, Packet, Box, Can, Piece' });
    }

    const resolvedBaseStockUnit =
      (baseStockUnit && String(baseStockUnit).trim()) ||
      (unit && String(unit).trim()) ||
      resolvedPackageType.toLowerCase();

    const resolvedName = name ? String(name).trim() : '';
    if (!resolvedCompanyName || !resolvedName || !category) {
      return res.status(400).json({ error: 'company (or companyId/brandId), name, and category are required' });
    }

    const generatedCode =
      code && String(code).trim()
        ? String(code).trim().toUpperCase()
        : `${resolvedCompanyName.replace(/[^A-Za-z0-9]/g, '').slice(0, 4).toUpperCase() || 'SKU'}-${resolvedName
            .replace(/[^A-Za-z0-9]/g, '')
            .slice(0, 6)
            .toUpperCase()}-${Date.now().toString(36).toUpperCase().slice(-4)}`;

    const existing = await Product.findOne({ code: generatedCode });
    if (existing) return res.status(409).json({ error: 'Product code already exists' });

    const isFinancial = isFinancialAuthorized(req.user?.role);

    const mrpPaise = toPaiseOptional(mrp);
    const purchaseRatePaise = isFinancial ? toPaiseOptional(purchaseRate) : undefined;
    const discountAmountPaise = isFinancial ? toPaiseOptional(discountAmount) ?? 0 : 0;
    const gstAmountPaise = isFinancial ? toPaiseOptional(gstAmount) ?? 0 : 0;
    const totalPurchaseCostPaise = isFinancial ? toPaiseOptional(totalPurchaseCost) : undefined;
    const landedCostPerUnitPaise = isFinancial ? toPaiseOptional(landedCostPerUnit) : undefined;
    const approvedSellingRatePaise = toPaiseOptional(approvedSellingRate);
    const resolvedGstRate = gstRate != null ? Number(gstRate) : 0;
    const resolvedTax = resolveProductTaxState({
      gstRate: resolvedGstRate,
      hsnCode,
      taxClassificationStatus,
      taxVerified,
    });

    // Note: Opening stock must be initialized via explicit approved Batch/OpeningStock workflow, not arbitrary field overwrite.
    const product = await Product.create({
      tenantId: req.user.tenantId || 'shop',
      companyId: validCompanyId,
      company: resolvedCompanyName,
      brand: brand ? String(brand).trim() : undefined,
      brandId: validBrandId,
      preferredSupplierId:
        isFinancial && preferredSupplierId && mongoose.Types.ObjectId.isValid(preferredSupplierId)
          ? preferredSupplierId
          : undefined,
      supplierIds:
        isFinancial && Array.isArray(supplierIds)
          ? supplierIds.filter((s: any) => mongoose.Types.ObjectId.isValid(String(s)))
          : [],
      name: resolvedName,
      code: generatedCode,
      category,
      subcategory: subcategory ? String(subcategory).trim() : undefined,
      productType,
      hsnCode: hsnCode ? String(hsnCode).trim() : undefined,
      packageType: resolvedPackageType,
      packSize: packSize != null && Number(packSize) > 0 ? Number(packSize) : undefined,
      unit: unit ? String(unit).trim() : resolvedBaseStockUnit,
      baseStockUnit: resolvedBaseStockUnit,
      unitConversions: Array.isArray(unitConversions) ? unitConversions : [],
      batchTracking: batchTracking ?? false,
      expiryTracking: expiryTracking ?? false,
      minStockAlert: minStockAlert != null ? Number(minStockAlert) : 0,
      mrp: mrpPaise != null ? fromPaise(mrpPaise) : undefined,
      mrpPaise,
      purchaseRate: purchaseRatePaise != null ? fromPaise(purchaseRatePaise) : undefined,
      purchaseRatePaise,
      pricingBasis: req.body.pricingBasis === 'per_base_unit' ? 'per_base_unit' : 'per_package',
      rateTaxBasis: isFinancial && rateTaxBasis ? rateTaxBasis : 'inclusive',
      gstRate: resolvedGstRate,
      gstInclusive: gstInclusive ?? true,
      allowLooseSale: Boolean(allowLooseSale),
      taxClassificationStatus: resolvedTax.taxClassificationStatus,
      taxVerified: resolvedTax.taxVerified,
      discountAmount: fromPaise(discountAmountPaise),
      discountAmountPaise,
      discountPercentage: isFinancial && discountPercentage != null ? Number(discountPercentage) : 0,
      gstAmount: fromPaise(gstAmountPaise),
      gstAmountPaise,
      totalPurchaseCost: totalPurchaseCostPaise != null ? fromPaise(totalPurchaseCostPaise) : undefined,
      totalPurchaseCostPaise,
      landedCostPerUnit: landedCostPerUnitPaise != null ? fromPaise(landedCostPerUnitPaise) : undefined,
      landedCostPerUnitPaise,
      defaultScheme: defaultScheme ? String(defaultScheme).trim() : undefined,
      isReturnable: isReturnable !== undefined ? Boolean(isReturnable) : true,
      returnPolicyNotes: returnPolicyNotes ? String(returnPolicyNotes).trim() : undefined,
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
      'company', 'companyId', 'brand', 'brandId', 'name', 'code', 'category', 'subcategory',
      'productType', 'hsnCode', 'packageType', 'packSize', 'unit', 'baseStockUnit', 'unitConversions',
      'batchTracking', 'expiryTracking', 'minStockAlert', 'pricingBasis', 'gstRate', 'gstInclusive', 'allowLooseSale',
      'defaultScheme', 'isReturnable', 'returnPolicyNotes', 'image', 'usageInstructions',
      'sellingDiscountPercent', 'isActive',
    ] as const;

    if (req.body.packageType !== undefined && !isValidPackageType(String(req.body.packageType).trim())) {
      return res.status(400).json({ error: 'packageType must be one of: Bag, Bottle, Packet, Box, Can, Piece' });
    }

    const updates: Record<string, any> = {};
    for (const field of allowedCatalogFields) {
      if (req.body[field] !== undefined) updates[field] = req.body[field];
    }

    if (req.body.gstRate !== undefined || req.body.taxClassificationStatus !== undefined || req.body.taxVerified !== undefined || req.body.hsnCode !== undefined) {
      const nextGst = req.body.gstRate !== undefined ? Number(req.body.gstRate) : Number((before as any).gstRate ?? 0);
      const nextHsn = req.body.hsnCode !== undefined ? req.body.hsnCode : (before as any).hsnCode;
      const nextStatus = req.body.taxClassificationStatus !== undefined
        ? req.body.taxClassificationStatus
        : (req.body.gstRate !== undefined && nextGst === 0 ? 'unverified' : (before as any).taxClassificationStatus);
      const nextVerified = req.body.taxVerified !== undefined
        ? Boolean(req.body.taxVerified)
        : (req.body.gstRate !== undefined ? undefined : (before as any).taxVerified);
      const resolvedTax = resolveProductTaxState({
        gstRate: nextGst,
        hsnCode: nextHsn,
        taxClassificationStatus: nextStatus,
        taxVerified: nextVerified,
      });
      updates.taxClassificationStatus = resolvedTax.taxClassificationStatus;
      updates.taxVerified = resolvedTax.taxVerified;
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
      if (req.body.preferredSupplierId !== undefined) {
        updates.preferredSupplierId =
          req.body.preferredSupplierId && mongoose.Types.ObjectId.isValid(req.body.preferredSupplierId)
            ? req.body.preferredSupplierId
            : undefined;
      }
      if (req.body.supplierIds !== undefined && Array.isArray(req.body.supplierIds)) {
        updates.supplierIds = req.body.supplierIds.filter((s: any) => mongoose.Types.ObjectId.isValid(String(s)));
      }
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
    const {
      approvedSellingRate,
      sellingDiscountPercent,
      mrp,
      hsnCode,
      gstRate,
      gstInclusive,
      allowLooseSale,
      taxClassificationStatus,
      taxVerified,
    } = req.body;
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
    const candidateDoc = {
      ...(typeof existing.toObject === 'function' ? existing.toObject() : existing),
      mrpPaise: effectiveMrpPaise,
      mrp: fromPaise(effectiveMrpPaise),
      approvedSellingRatePaise: sellingPaise,
      approvedSellingRate: fromPaise(sellingPaise),
      ...(req.body.pricingBasis !== undefined ? { pricingBasis: req.body.pricingBasis } : {}),
      ...(gstRate !== undefined ? { gstRate: Number(gstRate) } : {}),
      ...(gstInclusive !== undefined ? { gstInclusive: Boolean(gstInclusive) } : {}),
    };
    const normCheck = computeNormalizedProductPricing(candidateDoc);
    if (
      normCheck.mrpPerPackagePaise != null &&
      normCheck.sellingRateInclGstPerPackagePaise != null &&
      normCheck.sellingRateInclGstPerPackagePaise > normCheck.mrpPerPackagePaise
    ) {
      return res.status(400).json({
        error: 'Approved GST-inclusive selling rate per package cannot exceed MRP',
        code: 'SELLING_RATE_EXCEEDS_MRP',
      });
    }

    const updates: any = {
      approvedSellingRate: fromPaise(sellingPaise),
      approvedSellingRatePaise: sellingPaise,
      ...(req.body.pricingBasis === 'per_base_unit' || req.body.pricingBasis === 'per_package'
        ? { pricingBasis: req.body.pricingBasis }
        : {}),
    };
    if (sellingDiscountPercent != null) updates.sellingDiscountPercent = Number(sellingDiscountPercent);
    if (mrp != null) {
      updates.mrp = fromPaise(effectiveMrpPaise);
      updates.mrpPaise = effectiveMrpPaise;
    }
    if (hsnCode !== undefined) updates.hsnCode = hsnCode ? String(hsnCode).trim() : undefined;
    if (gstRate !== undefined) updates.gstRate = Number(gstRate);
    if (gstInclusive !== undefined) updates.gstInclusive = Boolean(gstInclusive);
    if (
      hsnCode !== undefined ||
      gstRate !== undefined ||
      taxClassificationStatus !== undefined ||
      taxVerified !== undefined
    ) {
      const resolvedTax = resolveProductTaxState({
        gstRate: gstRate !== undefined ? Number(gstRate) : Number(existing.gstRate ?? 0),
        hsnCode: hsnCode !== undefined ? hsnCode : existing.hsnCode,
        taxClassificationStatus: taxClassificationStatus ?? existing.taxClassificationStatus,
        taxVerified: taxVerified !== undefined ? Boolean(taxVerified) : existing.taxVerified,
      });
      updates.taxClassificationStatus = resolvedTax.taxClassificationStatus;
      updates.taxVerified = resolvedTax.taxVerified;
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
