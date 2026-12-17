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
  resolveRolePermissions,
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
import {
  computePurchaseDiscountPercentPaise,
  computeSellingRateFromMrpDiscountPaise,
  convertTaxBasisPaise,
  fromPaise,
  toPaise,
  toPaiseOptional,
} from '../utils/money.js';
import { normaliseQuantity } from '../utils/unitConversion.js';
import { withTransaction } from '../utils/transaction.js';
import { receiveStockIntoBatch } from '../services/inventoryService.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { canonicalizeStockUnit, isValidPackageType, normalizePackageType } from '../utils/packageConversion.js';
import { ErpError, sendErpError } from '../services/erpErrors.js';
import { evaluateProductBillingReadiness, computeNormalizedProductPricing } from '../utils/productReadiness.js';

function validateDiscountPercentField(val: any, label: string): number {
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    throw new ErpError(400, 'INVALID_DISCOUNT_PERCENT', `${label} must be between 0 and 100.`);
  }
  return Math.round(num * 100) / 100;
}

function buildPricingWarnings(docLike: any): { belowCostWarning: boolean; warnings: string[] } {
  const pricing = computeNormalizedProductPricing(docLike);
  const warnings: string[] = [];
  if (pricing.wholesaleExceedsMrp) {
    warnings.push('WHOLESALE_EXCEEDS_MRP: GST-inclusive Purchase Rate exceeds MRP.');
  }
  if (pricing.belowCostCash) {
    warnings.push('BELOW_COST_SELLING: Cash Selling net revenue (excl. GST) is below landed inventory cost.');
  }
  if (pricing.belowCostCredit) {
    warnings.push('BELOW_COST_SELLING: Credit Selling net revenue (excl. GST) is below landed inventory cost.');
  }
  if (pricing.creditBelowCashWarning) {
    warnings.push('Credit Selling Rate is lower than Cash Selling Rate.');
  }
  return { belowCostWarning: pricing.belowCostWarning, warnings };
}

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
      missingGstOrHsnCount: items.filter(
        (i) =>
          Array.isArray(i.billingErrors) &&
          i.billingErrors.some((e: any) => /HSN|TAX|GST/i.test(String(e?.code || e?.message || e || '')))
      ).length,
      pendingPriceSyncCount: items.filter(
        (i) => !i.billingEligible && ((i.latestPurchaseRatePaise || 0) > 0 || (i.stockQuantity || 0) > 0)
      ).length,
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
      .select('name code category packageType unit baseStockUnit packSize pricingBasis stockQuantity minStockAlert mrp mrpPaise approvedSellingRate approvedSellingRatePaise cashSellingRate cashSellingRatePaise cashSellingDiscountPercent creditSellingRate creditSellingRatePaise creditSellingDiscountPercent gstRate gstInclusive rateTaxBasis purchaseRate purchaseRatePaise landedCostPerUnitPaise')
      .sort({ name: 1 });

    res.json(serializeProducts(products, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[products inventory/stock]');
  }
});

// ── GET /inventory/expiry — MUST be before /:id ───────────────────────────────
router.get('/inventory/expiry', requirePermission('products:view'), async (req, res) => {
  try {
    const days = Math.max(1, Number(req.query.days) || 30);
    const cutoff = new Date(Date.now() + days * 24 * 3600 * 1000);

    const batches = await Batch.find({
      expiryDate: { $lte: cutoff, $gte: new Date() },
      availableQuantity: { $gt: 0 },
      status: 'active',
    })
      .populate('productId', 'name code company packageType packSize unit baseStockUnit unitConversions')
      .populate('supplierId', 'name code')
      .populate('goodsReceiptId', 'receiptNumber purchaseOrderId')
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
      cashSellingDiscountPercent,
      creditSellingDiscountPercent,
      cashSellingRate,
      creditSellingRate,
      submitForReview,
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

    const rawUnit = unit != null && String(unit).trim() !== '' ? String(unit).trim() : '';
    const canonicalPackUnit = rawUnit ? canonicalizeStockUnit(rawUnit) : null;
    if (rawUnit && !canonicalPackUnit) {
      return res.status(400).json({
        error: `Invalid measurement unit "${rawUnit}". Expected one of: kg, g, L, ml, pcs, Bag, Bottle, Packet, Box, Can, Piece.`,
        code: 'INVALID_UNIT_CONFIGURATION',
      });
    }

    const rawBaseStockUnit =
      (baseStockUnit && String(baseStockUnit).trim()) ||
      canonicalPackUnit ||
      resolvedPackageType.toLowerCase();
    const canonicalBaseStockUnit = canonicalizeStockUnit(rawBaseStockUnit);
    if (!canonicalBaseStockUnit) {
      return res.status(400).json({
        error: `Invalid Base Stock Unit "${rawBaseStockUnit}". Expected one of: kg, g, L, ml, pcs, Bag, Bottle, Packet, Box, Can, Piece.`,
        code: 'INVALID_UNIT_CONFIGURATION',
      });
    }
    const resolvedBaseStockUnit = canonicalBaseStockUnit;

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
    const canManagePricing = (await resolveRolePermissions(req.user?.role)).has('products:pricing:manage');

    const mrpPaise = toPaiseOptional(mrp);
    const purchaseRatePaise = isFinancial ? toPaiseOptional(purchaseRate) : undefined;
    const discountAmountPaise = isFinancial ? toPaiseOptional(discountAmount) ?? 0 : 0;
    const gstAmountPaise = isFinancial ? toPaiseOptional(gstAmount) ?? 0 : 0;
    const totalPurchaseCostPaise = isFinancial ? toPaiseOptional(totalPurchaseCost) : undefined;
    const landedCostPerUnitPaise = isFinancial ? toPaiseOptional(landedCostPerUnit) : undefined;
    const resolvedGstRate = gstRate != null ? Number(gstRate) : 0;
    if (!Number.isFinite(resolvedGstRate) || resolvedGstRate < 0 || resolvedGstRate > 28) {
      return res.status(400).json({ error: 'gstRate must be between 0 and 28', code: 'INVALID_GST_RATE' });
    }
    const resolvedRateTaxBasis: 'inclusive' | 'exclusive' =
      isFinancial && rateTaxBasis === 'exclusive' ? 'exclusive' : 'inclusive';
    const purchaseRateInclGstPaise =
      purchaseRatePaise != null
        ? convertTaxBasisPaise(purchaseRatePaise, resolvedGstRate, resolvedRateTaxBasis, 'inclusive')
        : undefined;
    const purchaseDiscountPercent =
      mrpPaise != null && mrpPaise > 0 && purchaseRateInclGstPaise != null
        ? computePurchaseDiscountPercentPaise(mrpPaise, purchaseRateInclGstPaise) ?? undefined
        : undefined;

    const hasCashCreditDiscountInput =
      cashSellingDiscountPercent !== undefined || creditSellingDiscountPercent !== undefined;

    let resolvedCashDisc: number | undefined;
    let resolvedCreditDisc: number | undefined;
    let resolvedCashRatePaise: number | undefined;
    let resolvedCreditRatePaise: number | undefined;
    let resolvedApprovedSellPaise = toPaiseOptional(approvedSellingRate);
    let resolvedGstInclusive = gstInclusive ?? true;

    if (hasCashCreditDiscountInput) {
      resolvedCashDisc = validateDiscountPercentField(cashSellingDiscountPercent ?? 0, 'Cash Selling Disc %');
      resolvedCreditDisc = validateDiscountPercentField(creditSellingDiscountPercent ?? 0, 'Credit Selling Disc %');
      if (mrpPaise != null && mrpPaise > 0) {
        resolvedCashRatePaise = computeSellingRateFromMrpDiscountPaise(mrpPaise, resolvedCashDisc);
        resolvedCreditRatePaise = computeSellingRateFromMrpDiscountPaise(mrpPaise, resolvedCreditDisc);
        resolvedApprovedSellPaise = resolvedCashRatePaise;
        resolvedGstInclusive = true;
      } else if (cashSellingDiscountPercent !== undefined || creditSellingDiscountPercent !== undefined) {
        if (mrp != null || mrpPaise === 0) {
          return res.status(400).json({ error: 'Positive MRP is required when setting selling discount %', code: 'MISSING_MRP' });
        }
      }
    } else {
      if (cashSellingRate !== undefined) resolvedCashRatePaise = toPaiseOptional(cashSellingRate);
      if (creditSellingRate !== undefined) resolvedCreditRatePaise = toPaiseOptional(creditSellingRate);
      if (resolvedApprovedSellPaise != null && mrpPaise != null && mrpPaise > 0) {
        if (resolvedCashRatePaise == null && resolvedGstInclusive) {
          resolvedCashRatePaise = resolvedApprovedSellPaise;
          resolvedCashDisc = computePurchaseDiscountPercentPaise(mrpPaise, resolvedCashRatePaise) ?? 0;
        }
        if (resolvedCreditRatePaise == null && resolvedGstInclusive) {
          resolvedCreditRatePaise = resolvedApprovedSellPaise;
          resolvedCreditDisc = computePurchaseDiscountPercentPaise(mrpPaise, resolvedCreditRatePaise) ?? 0;
        }
      }
    }

    if (mrpPaise != null && mrpPaise > 0) {
      if ((resolvedCashRatePaise != null && resolvedCashRatePaise > mrpPaise) ||
          (resolvedCreditRatePaise != null && resolvedCreditRatePaise > mrpPaise)) {
        return res.status(400).json({
          error: 'Cash and Credit GST-inclusive selling rates cannot exceed MRP',
          code: 'SELLING_RATE_EXCEEDS_MRP',
        });
      }
    }

    const queueInitialToReview = Boolean(
      (resolvedCashRatePaise != null || resolvedCreditRatePaise != null || resolvedApprovedSellPaise != null) &&
        (!canManagePricing || submitForReview === true)
    );

    const resolvedTax = resolveProductTaxState({
      gstRate: resolvedGstRate,
      hsnCode,
      taxClassificationStatus,
      taxVerified,
    });

    const initialWarn = buildPricingWarnings({
      packageType: resolvedPackageType,
      packSize: packSize != null && Number(packSize) > 0 ? Number(packSize) : undefined,
      unit: canonicalPackUnit || resolvedBaseStockUnit,
      baseStockUnit: resolvedBaseStockUnit,
      pricingBasis: req.body.pricingBasis === 'per_base_unit' ? 'per_base_unit' : 'per_package',
      gstRate: resolvedGstRate,
      rateTaxBasis: resolvedRateTaxBasis,
      gstInclusive: resolvedGstInclusive,
      mrpPaise,
      purchaseRatePaise,
      landedCostPerUnitPaise,
      cashSellingDiscountPercent: resolvedCashDisc,
      cashSellingRatePaise: resolvedCashRatePaise,
      creditSellingDiscountPercent: resolvedCreditDisc,
      creditSellingRatePaise: resolvedCreditRatePaise,
      approvedSellingRatePaise: resolvedApprovedSellPaise,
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
      unit: canonicalPackUnit || resolvedBaseStockUnit,
      baseStockUnit: resolvedBaseStockUnit,
      unitConversions: Array.isArray(unitConversions) ? unitConversions : [],
      batchTracking: batchTracking ?? false,
      expiryTracking: expiryTracking ?? false,
      minStockAlert: minStockAlert != null ? Number(minStockAlert) : 0,
      mrp: mrpPaise != null ? fromPaise(mrpPaise) : undefined,
      mrpPaise,
      purchaseRate: purchaseRatePaise != null ? fromPaise(purchaseRatePaise) : undefined,
      purchaseRatePaise,
      purchaseRateInclGst: purchaseRateInclGstPaise != null ? fromPaise(purchaseRateInclGstPaise) : undefined,
      purchaseRateInclGstPaise,
      purchaseDiscountPercent,
      pricingBasis: req.body.pricingBasis === 'per_base_unit' ? 'per_base_unit' : 'per_package',
      rateTaxBasis: resolvedRateTaxBasis,
      gstRate: resolvedGstRate,
      gstInclusive: resolvedGstInclusive,
      allowLooseSale: Boolean(allowLooseSale),
      taxClassificationStatus: resolvedTax.taxClassificationStatus,
      taxVerified: resolvedTax.taxVerified,
      discountAmount: fromPaise(discountAmountPaise),
      discountAmountPaise,
      discountPercentage:
        isFinancial && purchaseDiscountPercent != null
          ? purchaseDiscountPercent
          : (isFinancial && discountPercentage != null ? Number(discountPercentage) : 0),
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
      approvedSellingRate: !queueInitialToReview && resolvedApprovedSellPaise != null ? fromPaise(resolvedApprovedSellPaise) : undefined,
      approvedSellingRatePaise: !queueInitialToReview ? resolvedApprovedSellPaise : undefined,
      sellingDiscountPercent: sellingDiscountPercent != null ? Number(sellingDiscountPercent) : 0,
      cashSellingDiscountPercent: !queueInitialToReview ? (resolvedCashDisc ?? 0) : 0,
      cashSellingRate: !queueInitialToReview && resolvedCashRatePaise != null ? fromPaise(resolvedCashRatePaise) : undefined,
      cashSellingRatePaise: !queueInitialToReview ? resolvedCashRatePaise : undefined,
      creditSellingDiscountPercent: !queueInitialToReview ? (resolvedCreditDisc ?? 0) : 0,
      creditSellingRate: !queueInitialToReview && resolvedCreditRatePaise != null ? fromPaise(resolvedCreditRatePaise) : undefined,
      creditSellingRatePaise: !queueInitialToReview ? resolvedCreditRatePaise : undefined,
      ...(queueInitialToReview
        ? {
            pendingPriceReview: {
              hasPending: true,
              mrp: mrpPaise != null ? fromPaise(mrpPaise) : undefined,
              mrpPaise,
              gstRate: resolvedGstRate,
              cashSellingDiscountPercent: resolvedCashDisc ?? 0,
              cashSellingRate: resolvedCashRatePaise != null ? fromPaise(resolvedCashRatePaise) : undefined,
              cashSellingRatePaise: resolvedCashRatePaise,
              creditSellingDiscountPercent: resolvedCreditDisc ?? 0,
              creditSellingRate: resolvedCreditRatePaise != null ? fromPaise(resolvedCreditRatePaise) : undefined,
              creditSellingRatePaise: resolvedCreditRatePaise,
              belowCostWarning: initialWarn.belowCostWarning,
              warnings: initialWarn.warnings,
              submittedBy: req.user.id,
              submittedAt: new Date(),
            },
          }
        : {}),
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

// ── PUT /:id — update product (validated allowlist + integer paise sync + pending price review) ─
router.put('/:id', requireAnyAdmin, requirePermission('products:edit'), async (req: any, res) => {
  try {
    const before: any = await Product.findById(req.params.id);
    if (!before) return res.status(404).json({ error: 'Product not found' });

    const isFinancial = isFinancialAuthorized(req.user?.role);
    const canManagePricing = (await resolveRolePermissions(req.user?.role)).has('products:pricing:manage');

    const allowedCatalogFields = [
      'company', 'companyId', 'brand', 'brandId', 'name', 'code', 'category', 'subcategory',
      'productType', 'hsnCode', 'packageType', 'packSize', 'unit', 'baseStockUnit', 'unitConversions',
      'batchTracking', 'expiryTracking', 'minStockAlert', 'pricingBasis', 'allowLooseSale',
      'defaultScheme', 'isReturnable', 'returnPolicyNotes', 'image', 'usageInstructions',
      'isActive',
    ] as const;

    if (req.body.packageType !== undefined && !isValidPackageType(String(req.body.packageType).trim())) {
      return res.status(400).json({ error: 'packageType must be one of: Bag, Bottle, Packet, Box, Can, Piece' });
    }
    if (req.body.unit !== undefined && String(req.body.unit).trim() !== '') {
      const cUnit = canonicalizeStockUnit(String(req.body.unit).trim());
      if (!cUnit) {
        return res.status(400).json({
          error: `Invalid measurement unit "${req.body.unit}". Expected one of: kg, g, L, ml, pcs, Bag, Bottle, Packet, Box, Can, Piece.`,
          code: 'INVALID_UNIT_CONFIGURATION',
        });
      }
      req.body.unit = cUnit;
    }
    if (req.body.baseStockUnit !== undefined) {
      const cBase = canonicalizeStockUnit(String(req.body.baseStockUnit || '').trim());
      if (!cBase) {
        return res.status(400).json({
          error: `Invalid Base Stock Unit "${req.body.baseStockUnit}". Numeric codes like "1" or "2" are not allowed; choose kg, g, L, ml, pcs, or a valid container unit.`,
          code: 'INVALID_UNIT_CONFIGURATION',
        });
      }
      req.body.baseStockUnit = cBase;
    }

    const updates: Record<string, any> = {};
    for (const field of allowedCatalogFields) {
      if (req.body[field] !== undefined) updates[field] = req.body[field];
    }

    const nextGstRate = req.body.gstRate !== undefined ? Number(req.body.gstRate) : Number(before.gstRate ?? 0);
    if (!Number.isFinite(nextGstRate) || nextGstRate < 0 || nextGstRate > 28) {
      return res.status(400).json({ error: 'gstRate must be between 0 and 28', code: 'INVALID_GST_RATE' });
    }

    if (req.body.gstRate !== undefined || req.body.taxClassificationStatus !== undefined || req.body.taxVerified !== undefined || req.body.hsnCode !== undefined) {
      const nextHsn = req.body.hsnCode !== undefined ? req.body.hsnCode : before.hsnCode;
      const nextStatus = req.body.taxClassificationStatus !== undefined
        ? req.body.taxClassificationStatus
        : (req.body.gstRate !== undefined && nextGstRate === 0 ? 'unverified' : before.taxClassificationStatus);
      const nextVerified = req.body.taxVerified !== undefined
        ? Boolean(req.body.taxVerified)
        : (req.body.gstRate !== undefined ? undefined : before.taxVerified);
      const resolvedTax = resolveProductTaxState({
        gstRate: nextGstRate,
        hsnCode: nextHsn,
        taxClassificationStatus: nextStatus,
        taxVerified: nextVerified,
      });
      updates.taxClassificationStatus = resolvedTax.taxClassificationStatus;
      updates.taxVerified = resolvedTax.taxVerified;
    }

    const reqMrpPaise = req.body.mrp !== undefined ? toPaiseOptional(req.body.mrp) : undefined;
    const effectiveProposedMrpPaise =
      reqMrpPaise !== undefined ? reqMrpPaise : (before.mrpPaise ?? toPaiseOptional(before.mrp));

    if (isFinancial) {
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

      const effPurchasePaise =
        updates.purchaseRatePaise !== undefined ? updates.purchaseRatePaise : before.purchaseRatePaise;
      const effTaxBasis: 'inclusive' | 'exclusive' =
        (updates.rateTaxBasis ?? before.rateTaxBasis) === 'exclusive' ? 'exclusive' : 'inclusive';
      if (effPurchasePaise != null) {
        const pkgFactor = computeNormalizedProductPricing({ ...before.toObject(), ...updates }).baseUnitsPerPackage;
        const rawPkgPurchase =
          (updates.pricingBasis ?? before.pricingBasis) === 'per_base_unit'
            ? Math.round(effPurchasePaise * pkgFactor)
            : effPurchasePaise;
        const inclPaise = convertTaxBasisPaise(rawPkgPurchase, nextGstRate, effTaxBasis, 'inclusive');
        updates.purchaseRateInclGstPaise = inclPaise;
        updates.purchaseRateInclGst = fromPaise(inclPaise);
        if (effectiveProposedMrpPaise && effectiveProposedMrpPaise > 0) {
          const pDisc = computePurchaseDiscountPercentPaise(effectiveProposedMrpPaise, inclPaise);
          updates.purchaseDiscountPercent = pDisc;
          if (pDisc != null) updates.discountPercentage = Math.max(0, Math.min(100, pDisc));
        }
      }
    }

    const beforeNorm = computeNormalizedProductPricing(before);
    const hasExistingApproved = Boolean(
      (before.approvedSellingRatePaise != null && before.approvedSellingRatePaise > 0) ||
      (before.cashSellingRatePaise != null && before.cashSellingRatePaise > 0) ||
      (before.creditSellingRatePaise != null && before.creditSellingRatePaise > 0)
    );

    const hasCashCreditDiscountEdit =
      req.body.cashSellingDiscountPercent !== undefined ||
      req.body.creditSellingDiscountPercent !== undefined;
    const hasSellingFieldEdit =
      hasCashCreditDiscountEdit ||
      req.body.cashSellingRate !== undefined ||
      req.body.creditSellingRate !== undefined ||
      req.body.approvedSellingRate !== undefined ||
      req.body.sellingDiscountPercent !== undefined ||
      req.body.mrp !== undefined;

    if (hasSellingFieldEdit) {
      let propCashDisc: number | undefined =
        req.body.cashSellingDiscountPercent !== undefined
          ? validateDiscountPercentField(req.body.cashSellingDiscountPercent, 'Cash Selling Disc %')
          : (beforeNorm.cashSellingDiscountPercent ?? undefined);
      let propCreditDisc: number | undefined =
        req.body.creditSellingDiscountPercent !== undefined
          ? validateDiscountPercentField(req.body.creditSellingDiscountPercent, 'Credit Selling Disc %')
          : (beforeNorm.creditSellingDiscountPercent ?? undefined);

      let propCashPaise: number | undefined;
      let propCreditPaise: number | undefined;
      let propSellPaise: number | undefined;

      if (hasCashCreditDiscountEdit) {
        if (!effectiveProposedMrpPaise || effectiveProposedMrpPaise <= 0) {
          return res.status(400).json({ error: 'Positive MRP is required when calculating Cash/Credit selling rates', code: 'MISSING_MRP' });
        }
        propCashPaise =
          propCashDisc != null
            ? computeSellingRateFromMrpDiscountPaise(effectiveProposedMrpPaise, propCashDisc)
            : (beforeNorm.cashSellingRatePerPackagePaise ?? undefined);
        propCreditPaise =
          propCreditDisc != null
            ? computeSellingRateFromMrpDiscountPaise(effectiveProposedMrpPaise, propCreditDisc)
            : (beforeNorm.creditSellingRatePerPackagePaise ?? undefined);
        propSellPaise = propCashPaise;
      } else {
        propCashPaise =
          req.body.cashSellingRate !== undefined
            ? toPaiseOptional(req.body.cashSellingRate)
            : beforeNorm.cashSellingRatePerPackagePaise ?? undefined;
        propCreditPaise =
          req.body.creditSellingRate !== undefined
            ? toPaiseOptional(req.body.creditSellingRate)
            : beforeNorm.creditSellingRatePerPackagePaise ?? undefined;
        propSellPaise =
          req.body.approvedSellingRate !== undefined
            ? toPaiseOptional(req.body.approvedSellingRate)
            : before.approvedSellingRatePaise;
        if (effectiveProposedMrpPaise && effectiveProposedMrpPaise > 0 && reqMrpPaise !== undefined && !hasExistingApproved) {
          // Only re-evaluate existing discounts cleanly if explicitly changed
        }
      }

      if (effectiveProposedMrpPaise != null && effectiveProposedMrpPaise > 0) {
        if ((propCashPaise != null && propCashPaise > effectiveProposedMrpPaise) ||
            (propCreditPaise != null && propCreditPaise > effectiveProposedMrpPaise)) {
          return res.status(400).json({
            error: 'Cash and Credit GST-inclusive selling rates cannot exceed MRP',
            code: 'SELLING_RATE_EXCEEDS_MRP',
          });
        }
      }

      const mrpChanged = reqMrpPaise !== undefined && reqMrpPaise !== before.mrpPaise;
      const gstChanged = req.body.gstRate !== undefined && nextGstRate !== Number(before.gstRate ?? 0);
      const cashChanged =
        (propCashDisc !== beforeNorm.cashSellingDiscountPercent) ||
        (propCashPaise !== undefined && propCashPaise !== beforeNorm.cashSellingRatePerPackagePaise);
      const creditChanged =
        (propCreditDisc !== beforeNorm.creditSellingDiscountPercent) ||
        (propCreditPaise !== undefined && propCreditPaise !== beforeNorm.creditSellingRatePerPackagePaise);
      const legacySellChanged =
        req.body.approvedSellingRate !== undefined && propSellPaise !== before.approvedSellingRatePaise;

      const priceChanged = mrpChanged || cashChanged || creditChanged || legacySellChanged || (gstChanged && hasExistingApproved);

      // Requirement 10: Preserve existing approved prices until Admin reviews and approves new rates.
      const mustQueuePending =
        priceChanged &&
        (hasExistingApproved || !canManagePricing || req.body.submitForReview === true);

      if (mustQueuePending) {
        if (isFinancial && updates.purchaseRatePaise !== undefined && before.mrpPaise && before.mrpPaise > 0) {
          const liveIncl = updates.purchaseRateInclGstPaise ?? before.purchaseRateInclGstPaise;
          if (liveIncl != null) {
            const pDiscLive = computePurchaseDiscountPercentPaise(before.mrpPaise, liveIncl);
            updates.purchaseDiscountPercent = pDiscLive;
            if (pDiscLive != null) updates.discountPercentage = Math.max(0, Math.min(100, pDiscLive));
          }
        }
        const warnInfo = buildPricingWarnings({
          ...before.toObject(),
          ...updates,
          gstRate: nextGstRate,
          mrpPaise: effectiveProposedMrpPaise,
          gstInclusive: hasCashCreditDiscountEdit
            ? true
            : req.body.gstInclusive !== undefined
              ? Boolean(req.body.gstInclusive)
              : before.gstInclusive,
          cashSellingDiscountPercent: propCashDisc,
          cashSellingRatePaise: propCashPaise,
          creditSellingDiscountPercent: propCreditDisc,
          creditSellingRatePaise: propCreditPaise,
          approvedSellingRatePaise: propSellPaise,
        });
        updates.pendingPriceReview = {
          hasPending: true,
          mrp: effectiveProposedMrpPaise != null ? fromPaise(effectiveProposedMrpPaise) : undefined,
          mrpPaise: effectiveProposedMrpPaise,
          gstRate: nextGstRate,
          cashSellingDiscountPercent: propCashDisc,
          cashSellingRate: propCashPaise != null ? fromPaise(propCashPaise) : undefined,
          cashSellingRatePaise: propCashPaise,
          creditSellingDiscountPercent: propCreditDisc,
          creditSellingRate: propCreditPaise != null ? fromPaise(propCreditPaise) : undefined,
          creditSellingRatePaise: propCreditPaise,
          belowCostWarning: warnInfo.belowCostWarning,
          warnings: warnInfo.warnings,
          submittedBy: req.user.id,
          submittedAt: new Date(),
        };
      } else {
        if (req.body.gstRate !== undefined) updates.gstRate = nextGstRate;
        if (req.body.gstInclusive !== undefined) updates.gstInclusive = hasCashCreditDiscountEdit ? true : Boolean(req.body.gstInclusive);
        else if (hasCashCreditDiscountEdit) updates.gstInclusive = true;

        if (reqMrpPaise !== undefined) {
          updates.mrpPaise = reqMrpPaise;
          updates.mrp = reqMrpPaise != null ? fromPaise(reqMrpPaise) : undefined;
        }
        if (hasCashCreditDiscountEdit) {
          if (propCashDisc !== undefined) updates.cashSellingDiscountPercent = propCashDisc;
          if (propCashPaise !== undefined) {
            updates.cashSellingRatePaise = propCashPaise;
            updates.cashSellingRate = fromPaise(propCashPaise);
            updates.approvedSellingRatePaise = propCashPaise;
            updates.approvedSellingRate = fromPaise(propCashPaise);
          }
          if (propCreditDisc !== undefined) updates.creditSellingDiscountPercent = propCreditDisc;
          if (propCreditPaise !== undefined) {
            updates.creditSellingRatePaise = propCreditPaise;
            updates.creditSellingRate = fromPaise(propCreditPaise);
          }
        } else if (req.body.approvedSellingRate !== undefined) {
          updates.approvedSellingRatePaise = propSellPaise;
          updates.approvedSellingRate = propSellPaise != null ? fromPaise(propSellPaise) : undefined;
        }
        if (req.body.sellingDiscountPercent !== undefined) {
          updates.sellingDiscountPercent = Number(req.body.sellingDiscountPercent);
        }
      }
    } else if (req.body.gstRate !== undefined) {
      updates.gstRate = nextGstRate;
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

// ── PUT /:id/selling-price — Admin reviews & approves Cash/Credit selling rates ─
router.put('/:id/selling-price', requireAnyAdmin, requirePermission('products:pricing:manage'), async (req: any, res) => {
  try {
    const existing: any = await Product.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Product not found' });

    const {
      approvePending,
      approvedSellingRate,
      sellingDiscountPercent,
      cashSellingDiscountPercent,
      creditSellingDiscountPercent,
      mrp,
      hsnCode,
      gstRate,
      gstInclusive,
      allowLooseSale,
      taxClassificationStatus,
      taxVerified,
    } = req.body;

    const pending = existing.pendingPriceReview?.hasPending ? existing.pendingPriceReview : null;

    const effectiveMrpPaise =
      mrp != null
        ? toPaise(mrp)
        : approvePending && pending?.mrpPaise
          ? Number(pending.mrpPaise)
          : (existing.mrpPaise ?? toPaiseOptional(existing.mrp) ?? 0);

    if (!effectiveMrpPaise || effectiveMrpPaise <= 0) {
      return res.status(400).json({ error: 'A positive MRP is required before approving selling price', code: 'MISSING_MRP' });
    }

    const effectiveGstRate =
      gstRate !== undefined
        ? Number(gstRate)
        : approvePending && pending?.gstRate != null
          ? Number(pending.gstRate)
          : Number(existing.gstRate ?? 0);
    if (!Number.isFinite(effectiveGstRate) || effectiveGstRate < 0 || effectiveGstRate > 28) {
      return res.status(400).json({ error: 'gstRate must be between 0 and 28', code: 'INVALID_GST_RATE' });
    }

    const useDualDiscountFlow =
      approvePending === true ||
      cashSellingDiscountPercent !== undefined ||
      creditSellingDiscountPercent !== undefined;

    const updates: any = {
      ...(req.body.pricingBasis === 'per_base_unit' || req.body.pricingBasis === 'per_package'
        ? { pricingBasis: req.body.pricingBasis }
        : {}),
      mrp: fromPaise(effectiveMrpPaise),
      mrpPaise: effectiveMrpPaise,
      gstRate: effectiveGstRate,
      pendingPriceReview: {
        hasPending: false,
        reviewedBy: req.user.id,
        reviewedAt: new Date(),
      },
    };

    if (useDualDiscountFlow) {
      const cashDisc = validateDiscountPercentField(
        cashSellingDiscountPercent ?? pending?.cashSellingDiscountPercent ?? existing.cashSellingDiscountPercent ?? 0,
        'Cash Selling Disc %'
      );
      const creditDisc = validateDiscountPercentField(
        creditSellingDiscountPercent ?? pending?.creditSellingDiscountPercent ?? existing.creditSellingDiscountPercent ?? 0,
        'Credit Selling Disc %'
      );

      const cashRatePaise = computeSellingRateFromMrpDiscountPaise(effectiveMrpPaise, cashDisc);
      const creditRatePaise = computeSellingRateFromMrpDiscountPaise(effectiveMrpPaise, creditDisc);
      if (cashRatePaise <= 0 || creditRatePaise <= 0) {
        return res.status(400).json({ error: 'Approved Cash and Credit selling rates must be positive' });
      }
      if (cashRatePaise > effectiveMrpPaise || creditRatePaise > effectiveMrpPaise) {
        return res.status(400).json({
          error: 'Approved Cash and Credit selling rates cannot exceed MRP',
          code: 'SELLING_RATE_EXCEEDS_MRP',
        });
      }

      updates.cashSellingDiscountPercent = cashDisc;
      updates.cashSellingRatePaise = cashRatePaise;
      updates.cashSellingRate = fromPaise(cashRatePaise);
      updates.creditSellingDiscountPercent = creditDisc;
      updates.creditSellingRatePaise = creditRatePaise;
      updates.creditSellingRate = fromPaise(creditRatePaise);
      updates.approvedSellingRatePaise = cashRatePaise;
      updates.approvedSellingRate = fromPaise(cashRatePaise);
      updates.gstInclusive = true;
    } else {
      if (approvedSellingRate == null) {
        return res.status(400).json({ error: 'approvedSellingRate or cashSellingDiscountPercent/creditSellingDiscountPercent is required' });
      }
      const sellingPaise = toPaise(approvedSellingRate);
      if (sellingPaise <= 0) {
        return res.status(400).json({ error: 'approvedSellingRate must be positive' });
      }

      const effGstIncl = gstInclusive !== undefined ? Boolean(gstInclusive) : existing.gstInclusive;
      const candidateDoc = {
        ...(typeof existing.toObject === 'function' ? existing.toObject() : existing),
        mrpPaise: effectiveMrpPaise,
        mrp: fromPaise(effectiveMrpPaise),
        approvedSellingRatePaise: sellingPaise,
        approvedSellingRate: fromPaise(sellingPaise),
        ...(req.body.pricingBasis !== undefined ? { pricingBasis: req.body.pricingBasis } : {}),
        gstRate: effectiveGstRate,
        gstInclusive: effGstIncl,
        cashSellingRatePaise: undefined,
        creditSellingRatePaise: undefined,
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

      updates.approvedSellingRate = fromPaise(sellingPaise);
      updates.approvedSellingRatePaise = sellingPaise;
      if (effGstIncl !== false) {
        updates.cashSellingRatePaise = sellingPaise;
        updates.cashSellingRate = fromPaise(sellingPaise);
        updates.cashSellingDiscountPercent = computePurchaseDiscountPercentPaise(effectiveMrpPaise, sellingPaise) ?? 0;
        updates.creditSellingRatePaise = sellingPaise;
        updates.creditSellingRate = fromPaise(sellingPaise);
        updates.creditSellingDiscountPercent = updates.cashSellingDiscountPercent;
      }
      if (gstInclusive !== undefined) updates.gstInclusive = Boolean(gstInclusive);
    }

    if (existing.purchaseRateInclGstPaise != null || existing.purchaseRatePaise != null) {
      const pNorm = computeNormalizedProductPricing({ ...existing.toObject(), ...updates });
      if (pNorm.purchaseDiscountPercent != null) {
        updates.purchaseDiscountPercent = pNorm.purchaseDiscountPercent;
      }
    }

    if (sellingDiscountPercent != null) updates.sellingDiscountPercent = Number(sellingDiscountPercent);
    if (allowLooseSale !== undefined) updates.allowLooseSale = Boolean(allowLooseSale);
    if (hsnCode !== undefined) updates.hsnCode = hsnCode ? String(hsnCode).trim() : undefined;
    if (
      hsnCode !== undefined ||
      gstRate !== undefined ||
      approvePending ||
      taxClassificationStatus !== undefined ||
      taxVerified !== undefined
    ) {
      const resolvedTax = resolveProductTaxState({
        gstRate: effectiveGstRate,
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

// ── POST /:id/reject-pending-pricing — Discard pending proposed rates while keeping approved ─
router.post('/:id/reject-pending-pricing', requireAnyAdmin, requirePermission('products:pricing:manage'), async (req: any, res) => {
  try {
    const existing: any = await Product.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Product not found' });

    const before = existing.toObject();
    const product = await Product.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          pendingPriceReview: {
            hasPending: false,
            reviewedBy: req.user.id,
            reviewedAt: new Date(),
          },
        },
      },
      { new: true }
    );

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'PRODUCT_PRICE_REVIEW_REJECT',
      userId: req.user.id,
      collection: 'products',
      documentId: product!._id,
      before,
      after: product!.toObject(),
    });

    res.json(serializeProduct(product, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[products reject-pending-pricing]');
  }
});

export default router;
