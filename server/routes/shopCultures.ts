/**
 * Shop Cultures Route — Crop / Culture Cycle Management
 * Mounted at /api/shop/cultures and /api/cultures
 * Supports multiple cycles per ShopFarmer; pond-level tracking is optional (Req 13).
 */
import express from 'express';
import { ShopCulture } from '../models/culture.js';
import { Invoice, Payment } from '../db.js';
import { SaleReturn } from '../models/saleReturn.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { authenticate, requireAnyAdmin, requirePermission } from '../middleware/auth.js';
import { logAudit } from '../utils/auditLog.js';
import { fromPaise, toPaise } from '../utils/money.js';
import { serializeHarvestSettlements, serializeInvoices } from '../utils/serializer.js';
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
      expectedHarvestDate,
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
            expectedHarvestDate: expectedHarvestDate ? new Date(expectedHarvestDate) : undefined,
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

// ── GET / — list cultures (filter & optional pagination) ───────────────────────
router.get('/', requirePermission('cultures:manage'), async (req, res) => {
  try {
    const filter: any = {};
    if (req.query.farmerId) filter.farmerId = req.query.farmerId;
    if (req.query.status) filter.status = req.query.status;

    const paginate = req.query.paginate === 'true' || req.query.page !== undefined;
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || (paginate ? 50 : 200)));

    const [cultures, total] = await Promise.all([
      ShopCulture.find(filter)
        .populate('farmerId', 'name farmerCode phoneNumber village')
        .sort({ startDate: -1 })
        .skip(paginate ? (page - 1) * limit : 0)
        .limit(limit),
      ShopCulture.countDocuments(filter),
    ]);
    res.setHeader('X-Total-Count', String(total));
    if (paginate) {
      return res.json({ items: cultures, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) });
    }
    res.json(cultures);
  } catch (err) {
    sendErpError(res, err, '[shopCultures GET]');
  }
});

// ── GET /:id — single culture ─────────────────────────────────────────────────
router.get('/:id', requirePermission('cultures:manage'), async (req, res) => {
  try {
    const culture = await ShopCulture.findById(req.params.id)
      .populate('farmerId', 'name farmerCode phoneNumber village address');
    if (!culture) return res.status(404).json({ error: 'Culture not found' });
    res.json(culture);
  } catch (err) {
    sendErpError(res, err, '[shopCultures GET/:id]');
  }
});

// ── PUT /:id — update culture cycle metadata ──────────────────────────────────
router.put('/:id', requireAnyAdmin, requirePermission('cultures:manage'), async (req: any, res) => {
  try {
    const before = await ShopCulture.findById(req.params.id);
    if (!before) return res.status(404).json({ error: 'Culture not found' });

    const updates: Record<string, any> = {};
    if (req.body.pondId !== undefined) updates.pondId = req.body.pondId ? String(req.body.pondId).trim() : undefined;
    if (req.body.pondLabel !== undefined) updates.pondLabel = req.body.pondLabel ? String(req.body.pondLabel).trim() : undefined;
    if (req.body.cropType !== undefined) updates.cropType = String(req.body.cropType).trim();
    if (req.body.areaAcres !== undefined) updates.areaAcres = Number(req.body.areaAcres);
    if (req.body.expectedHarvestDate !== undefined) {
      updates.expectedHarvestDate = req.body.expectedHarvestDate ? new Date(req.body.expectedHarvestDate) : undefined;
    }
    if (req.body.notes !== undefined) updates.notes = req.body.notes;

    const updated = await ShopCulture.findByIdAndUpdate(req.params.id, { $set: updates }, { new: true });
    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'CULTURE_UPDATE',
      userId: req.user.id,
      collection: 'shopculturecycles',
      documentId: updated!._id,
      before: before.toObject(),
      after: updated!.toObject(),
    });
    res.json(updated);
  } catch (err) {
    sendErpError(res, err, '[shopCultures PUT]');
  }
});

const completeOrCloseCultureHandler = async (req: any, res: any) => {
  try {
    const updated = await withTransaction(async (session) => {
      const culture: any = await ShopCulture.findById(req.params.id).session(session);
      if (!culture) return null;
      if (['closed', 'completed', 'cancelled'].includes(culture.status)) {
        throw Object.assign(new Error(`Culture is already ${culture.status}`), { statusCode: 400 });
      }

      const { endDate, actualCompletionDate, notes } = req.body;
      const before = culture.toObject();
      const completionDt = actualCompletionDate || endDate ? new Date(actualCompletionDate || endDate) : new Date();

      culture.status = 'completed';
      culture.actualCompletionDate = completionDt;
      culture.endDate = completionDt;
      if (notes) culture.notes = (culture.notes ? culture.notes + ' | ' : '') + notes;
      await culture.save({ session });

      await logAudit({
        tenantId: req.user.tenantId || 'shop',
        action: 'CULTURE_COMPLETE',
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
    sendErpError(res, err, '[shopCultures complete]');
  }
};

// ── PUT /:id/complete & /:id/close (preserve backward compatibility; never wipe unpaid debt) ─
router.put('/:id/complete', requireAnyAdmin, requirePermission('cultures:manage'), completeOrCloseCultureHandler);
router.put('/:id/close', requireAnyAdmin, requirePermission('cultures:manage'), completeOrCloseCultureHandler);

// ── PUT /:id/cancel — cancel culture cycle (retains invoices & debt intact) ───
router.put('/:id/cancel', requireAnyAdmin, requirePermission('cultures:manage'), async (req: any, res) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Cancellation reason is required' });

    const updated = await withTransaction(async (session) => {
      const culture: any = await ShopCulture.findById(req.params.id).session(session);
      if (!culture) return null;
      if (['closed', 'completed', 'cancelled'].includes(culture.status)) {
        throw Object.assign(new Error(`Cannot cancel culture in status ${culture.status}`), { statusCode: 400 });
      }
      const before = culture.toObject();
      culture.status = 'cancelled';
      culture.cancellationReason = reason;
      culture.cancelledAt = new Date();
      culture.cancelledBy = req.user.id;
      culture.endDate = new Date();
      await culture.save({ session });

      await logAudit({
        tenantId: req.user.tenantId || 'shop',
        action: 'CULTURE_CANCEL',
        userId: req.user.id,
        collection: 'shopculturecycles',
        documentId: culture._id,
        before,
        after: culture.toObject(),
        reason,
        session,
      });
      return culture;
    });

    if (!updated) return res.status(404).json({ error: 'Culture not found' });
    res.json(updated);
  } catch (err: any) {
    if (err?.statusCode === 400) return res.status(400).json({ error: err.message });
    sendErpError(res, err, '[shopCultures cancel]');
  }
});

// ── GET /:id/summary — culture purchases, repayments, returns, settlements & credit ─
router.get('/:id/summary', requirePermission('cultures:manage'), async (req: any, res) => {
  try {
    const culture: any = await ShopCulture.findById(req.params.id).populate('farmerId', 'name farmerCode phoneNumber');
    if (!culture) return res.status(404).json({ error: 'Culture not found' });

    const [invoices, payments, returns, settlements] = await Promise.all([
      Invoice.find({ cultureId: culture._id, status: { $ne: 'cancelled' } })
        .populate('items.productId', 'name code category baseStockUnit')
        .sort({ createdAt: 1 }),
      Payment.find({ cultureId: culture._id }).sort({ createdAt: 1 }),
      SaleReturn.find({ cultureId: culture._id }),
      HarvestSettlement.find({ cultureId: culture._id, status: 'settled' }),
    ]);

    const totalPurchasedPaise = invoices.reduce((s, inv: any) => s + (inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0)), 0);
    const totalRepaidPaise = payments.reduce((s, p: any) => s + (p.amountPaise ?? toPaise(p.amount || 0)), 0);
    const totalReturnsCreditPaise = returns
      .filter((r: any) => r.refundMethod === 'Credit Adjustment' && r.refundStatus !== 'rejected')
      .reduce((s, r: any) => s + (r.totalRefundPaise ?? toPaise(r.totalRefund || 0)), 0);
    const totalHarvestCreditDeductedPaise = settlements.reduce((s, h: any) => s + (h.creditDeductedPaise || 0), 0);
    const outstandingCultureCreditPaise = invoices.reduce(
      (s, inv: any) => s + (inv.creditAmountPaise ?? Math.max(0, (inv.totalAmountPaise ?? 0) - (inv.paidAmountPaise ?? 0))),
      0
    );

    res.json({
      culture,
      billCount: invoices.length,
      totalPurchasedPaise,
      totalPurchased: fromPaise(totalPurchasedPaise),
      totalRepaidPaise,
      totalRepaid: fromPaise(totalRepaidPaise),
      totalReturnsCreditPaise,
      totalReturnsCredit: fromPaise(totalReturnsCreditPaise),
      totalHarvestCreditDeductedPaise,
      totalHarvestCreditDeducted: fromPaise(totalHarvestCreditDeductedPaise),
      outstandingCultureCreditPaise,
      outstandingCultureCredit: fromPaise(outstandingCultureCreditPaise),
      invoices: serializeInvoices(invoices, req.user?.role),
      payments,
      settlements: serializeHarvestSettlements(settlements, req.user?.role),
    });
  } catch (err) {
    sendErpError(res, err, '[shopCultures summary GET]');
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
