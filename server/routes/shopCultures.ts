/**
 * Shop Cultures Route — Crop / Culture Cycle Management
 * Mounted at /api/shop/cultures and /api/cultures
 * Supports multiple cycles per ShopFarmer; pond-level tracking is optional (Req 13).
 */
import express from 'express';
import { ShopCulture } from '../models/culture.js';
import { Invoice } from '../db.js';
import { authenticate, requireAnyAdmin, requirePermission } from '../middleware/auth.js';
import { logAudit } from '../utils/auditLog.js';
import { fromPaise, toPaise } from '../utils/money.js';
import { serializeInvoices } from '../utils/serializer.js';
import { withTransaction } from '../utils/transaction.js';
import { requireShopFarmer } from '../services/farmerCreditService.js';
import { nextSequenceNumber } from '../services/sequenceService.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

// ── POST / — start new culture cycle (multiple active cycles permitted; pondId optional) ─
router.post('/', requirePermission('cultures:manage'), async (req: any, res) => {
  try {
    const {
      farmerId,
      pondId,
      pondLabel,
      cropType,
      areaAcres,
      startDate,
      notes,
      allowMultiple = true,
    } = req.body;

    if (!farmerId) return res.status(400).json({ error: 'farmerId is required' });

    const culture = await withTransaction(async (session) => {
      await requireShopFarmer(farmerId, session);

      if (allowMultiple === false) {
        const activeCulture = await ShopCulture.findOne({ farmerId, status: 'active' }).session(session);
        if (activeCulture) {
          return { conflict: activeCulture };
        }
      }

      const cultureId = await nextSequenceNumber('CULT', {
        tenantId: req.user.tenantId || 'shop',
        dateScope: 'year',
        padDigits: 4,
        session,
      });

      const [created] = await ShopCulture.create(
        [
          {
            tenantId: req.user.tenantId || 'shop',
            cultureId,
            farmerId,
            pondId: pondId ? String(pondId).trim() : undefined,
            pondLabel: pondLabel ? String(pondLabel).trim() : undefined,
            cropType: cropType ? String(cropType).trim() : 'Vannamei',
            areaAcres: areaAcres != null ? Number(areaAcres) : undefined,
            startDate: startDate ? new Date(startDate) : new Date(),
            status: 'active',
            notes,
            createdBy: req.user.id,
          },
        ],
        { session }
      );

      await logAudit({
        tenantId: req.user.tenantId || 'shop',
        action: 'CULTURE_START',
        userId: req.user.id,
        collection: 'shopculturecycles',
        documentId: created._id,
        before: null,
        after: created.toObject(),
        session,
      });

      return { created };
    });

    if ((culture as any).conflict) {
      const existing = (culture as any).conflict;
      return res.status(409).json({
        error: `Farmer already has an active culture (${existing.cultureId}).`,
        existingCultureId: existing._id,
      });
    }

    res.status(201).json((culture as any).created);
  } catch (err) {
    sendErpError(res, err, '[shopCultures POST]');
  }
});

// ── GET / — list cultures ─────────────────────────────────────────────────────
router.get('/', requirePermission('cultures:manage'), async (req, res) => {
  try {
    const filter: any = {};
    if (req.query.farmerId) filter.farmerId = req.query.farmerId;
    if (req.query.status) filter.status = req.query.status;

    const cultures = await ShopCulture.find(filter)
      .populate('farmerId', 'name phoneNumber village')
      .sort({ startDate: -1 });
    res.json(cultures);
  } catch (err) {
    sendErpError(res, err, '[shopCultures GET]');
  }
});

// ── GET /:id — single culture ─────────────────────────────────────────────────
router.get('/:id', requirePermission('cultures:manage'), async (req, res) => {
  try {
    const culture = await ShopCulture.findById(req.params.id)
      .populate('farmerId', 'name phoneNumber village address');
    if (!culture) return res.status(404).json({ error: 'Culture not found' });
    res.json(culture);
  } catch (err) {
    sendErpError(res, err, '[shopCultures GET/:id]');
  }
});

// ── PUT /:id/close — close culture ────────────────────────────────────────────
router.put('/:id/close', requireAnyAdmin, requirePermission('cultures:manage'), async (req: any, res) => {
  try {
    const updated = await withTransaction(async (session) => {
      const culture: any = await ShopCulture.findById(req.params.id).session(session);
      if (!culture) return null;
      if (culture.status === 'closed') {
        throw Object.assign(new Error('Culture is already closed'), { statusCode: 400 });
      }

      const { endDate, notes } = req.body;
      const before = culture.toObject();

      culture.status = 'closed';
      culture.endDate = endDate ? new Date(endDate) : new Date();
      if (notes) culture.notes = (culture.notes ? culture.notes + ' | ' : '') + notes;
      await culture.save({ session });

      await logAudit({
        tenantId: req.user.tenantId || 'shop',
        action: 'CULTURE_CLOSE',
        userId: req.user.id,
        collection: 'shopculturecycles',
        documentId: culture._id,
        before,
        after: culture.toObject(),
        session,
      });

      return culture;
    });

    if (!updated) return res.status(404).json({ error: 'Culture not found' });
    res.json(updated);
  } catch (err: any) {
    if (err?.statusCode === 400) return res.status(400).json({ error: err.message });
    sendErpError(res, err, '[shopCultures close]');
  }
});

// ── GET /:id/purchases — culture-wise purchase history ────────────────────────
router.get('/:id/purchases', requirePermission('cultures:manage'), async (req: any, res) => {
  try {
    const culture: any = await ShopCulture.findById(req.params.id);
    if (!culture) return res.status(404).json({ error: 'Culture not found' });

    const startDate = culture.startDate;
    const endDate = culture.endDate || new Date();

    const invoices = await Invoice.find({
      status: { $ne: 'cancelled' },
      $or: [
        { cultureId: culture._id },
        {
          cultureId: { $exists: false },
          farmerId: culture.farmerId.toString(),
          createdAt: { $gte: startDate, $lte: endDate },
        },
      ],
    })
      .populate('items.productId', 'name code unit baseStockUnit category')
      .sort({ createdAt: 1 });

    const totalPurchasedPaise = invoices.reduce(
      (sum, inv: any) => sum + (inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0)),
      0
    );

    res.json({
      cultureId: culture.cultureId,
      status: culture.status,
      startDate: culture.startDate,
      endDate: culture.endDate,
      invoices: serializeInvoices(invoices, req.user?.role),
      totalPurchased: fromPaise(totalPurchasedPaise),
      totalPurchasedPaise,
      billCount: invoices.length,
    });
  } catch (err) {
    sendErpError(res, err, '[shopCultures purchases GET]');
  }
});

export default router;
