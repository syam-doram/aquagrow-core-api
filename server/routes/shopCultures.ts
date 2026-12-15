/**
 * Shop Cultures Route — Crop / Culture Cycle Management
 * Mounted at /api/shop/cultures and /api/cultures
 * Supports multiple cycles per ShopFarmer; pond-level tracking is optional (Req 13).
 */
import express from 'express';
import { ShopCulture } from '../models/culture.js';
import { HarvestDraft, Invoice, LedgerEntry, Payment } from '../db.js';
import { SaleReturn } from '../models/saleReturn.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { authenticate, requireAnyAdmin, requirePermission } from '../middleware/auth.js';
import { logAudit } from '../utils/auditLog.js';
import { fromPaise, toPaise } from '../utils/money.js';
import { serializeHarvestSettlements, serializeInvoices } from '../utils/serializer.js';
import { withTransaction } from '../utils/transaction.js';
import {
  completeCultureSafely,
  computeCultureFinancialSnapshot,
  getCultureDetailsFull,
  listEnrichedCultures,
} from '../services/cultureLifecycleService.js';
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

// ── GET / — list enriched cultures (filter, search & optional pagination) ───────
router.get('/', requirePermission('cultures:manage'), async (req: any, res) => {
  try {
    const paginate = req.query.paginate === 'true' || req.query.page !== undefined;
    const result = await listEnrichedCultures({
      farmerId: req.query.farmerId ? String(req.query.farmerId) : undefined,
      status: req.query.status ? String(req.query.status) : undefined,
      q: req.query.q ? String(req.query.q) : undefined,
      from: req.query.from ? String(req.query.from) : undefined,
      to: req.query.to ? String(req.query.to) : undefined,
      paginate,
      page: Number(req.query.page) || 1,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
      userRole: req.user?.role,
    });
    res.setHeader('X-Total-Count', String(result.total));
    if (paginate) {
      return res.json(result);
    }
    res.json(result.items);
  } catch (err) {
    sendErpError(res, err, '[shopCultures GET]');
  }
});

// ── GET /:id/details — full 6-tab Culture Details & Closure Readiness ─────────
router.get('/:id/details', requirePermission('cultures:manage'), async (req: any, res) => {
  try {
    const details = await getCultureDetailsFull(req.params.id, req.user?.role);
    res.json(details);
  } catch (err) {
    sendErpError(res, err, '[shopCultures GET/:id/details]');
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
    const { endDate, actualCompletionDate, completionNotes, notes } = req.body || {};
    const updated = await completeCultureSafely({
      tenantId: req.user.tenantId || 'shop',
      cultureId: req.params.id,
      actualCompletionDate: actualCompletionDate || endDate,
      completionNotes,
      notes,
      actorId: req.user.id,
      actorName: req.user?.name || req.user?.email || req.user?.id,
    });
    res.json(updated);
  } catch (err: any) {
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

    const [invoices, payments, returns, settlements, drafts, ledgerEntries] = await Promise.all([
      Invoice.find({ cultureId: culture._id, status: { $ne: 'cancelled' } })
        .populate('items.productId', 'name code category baseStockUnit')
        .sort({ createdAt: 1 }),
      Payment.find({ cultureId: culture._id }).sort({ createdAt: 1 }),
      SaleReturn.find({ cultureId: culture._id }),
      HarvestSettlement.find({ cultureId: culture._id }),
      HarvestDraft.find({ cultureId: culture._id }),
      LedgerEntry.find({ cultureId: culture._id }),
    ]);

    const snapshot = computeCultureFinancialSnapshot({
      culture,
      invoices: invoices as any[],
      payments: payments as any[],
      returns: returns as any[],
      settlements: settlements as any[],
      drafts: drafts as any[],
      ledgerEntries: ledgerEntries as any[],
      userRole: req.user?.role,
    });

    res.json({
      culture,
      billCount: snapshot.billCount,
      totalPurchasedPaise: snapshot.totalPurchasesPaise,
      totalPurchased: fromPaise(snapshot.totalPurchasesPaise),
      cashPurchasesPaise: snapshot.cashPurchasesPaise,
      creditPurchasesPaise: snapshot.creditPurchasesPaise,
      totalRepaidPaise: snapshot.totalAllPaymentsPaise,
      totalRepaid: fromPaise(snapshot.totalAllPaymentsPaise),
      confirmedRepaymentsPaise: snapshot.confirmedRepaymentsPaise,
      totalReturnsCreditPaise: snapshot.totalReturnsCreditPaise,
      totalReturnsCredit: fromPaise(snapshot.totalReturnsCreditPaise),
      totalHarvestCreditDeductedPaise: snapshot.confirmedHarvestRecoveryPaise,
      totalHarvestCreditDeducted: fromPaise(snapshot.confirmedHarvestRecoveryPaise),
      proposedHarvestRecoveryPaise: snapshot.proposedHarvestRecoveryPaise,
      outstandingCultureCreditPaise: snapshot.outstandingCreditPaise,
      outstandingCultureCredit: fromPaise(snapshot.outstandingCreditPaise),
      closureReadiness: {
        closureReady: snapshot.closureReady,
        closureBlockers: snapshot.closureBlockers,
        incompleteOperationalDraftsCount: snapshot.incompleteOperationalDraftsCount,
        pendingHarvestReviewsCount: snapshot.pendingHarvestReviewsCount,
      },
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
