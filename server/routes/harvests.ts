/**
 * ERP Harvest Drafts & Harvest Settlements Route
 * Mounted at /api/harvests and /api/shop/harvests
 * Pond-level tracking (`pondId`) is optional for Shop ERP (Req 13).
 */
import express from 'express';
import { HarvestDraft } from '../db.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { authenticate, requireAnyAdmin, requirePermission } from '../middleware/auth.js';
import { requireShopFarmer } from '../services/farmerCreditService.js';
import { approveAndSettleHarvest, createHarvestSettlement } from '../services/harvestSettlementService.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

// ── Harvest Settlement Subroutes (MUST precede /:id) ──────────────────────────
router.get('/settlements', requireAnyAdmin, requirePermission('harvests:review'), async (req, res) => {
  try {
    const filter: any = {};
    if (req.query.farmerId) filter.farmerId = req.query.farmerId;
    if (req.query.cultureId) filter.cultureId = req.query.cultureId;
    if (req.query.status) filter.status = req.query.status;
    const rows = await HarvestSettlement.find(filter)
      .populate('farmerId', 'name phoneNumber village')
      .populate('cultureId', 'cultureId status')
      .sort({ harvestDate: -1, createdAt: -1 });
    res.json(rows);
  } catch (err) {
    sendErpError(res, err, '[harvests/settlements GET]');
  }
});

router.get('/settlements/:id', requireAnyAdmin, requirePermission('harvests:review'), async (req, res) => {
  try {
    const doc = await HarvestSettlement.findById(req.params.id)
      .populate('farmerId', 'name phoneNumber village')
      .populate('cultureId', 'cultureId status');
    if (!doc) return res.status(404).json({ error: 'Harvest settlement not found' });
    res.json(doc);
  } catch (err) {
    sendErpError(res, err, '[harvests/settlements GET/:id]');
  }
});

router.post('/settlements', requireAnyAdmin, requirePermission('harvests:review'), async (req: any, res) => {
  try {
    const result = await createHarvestSettlement({
      tenantId: req.user.tenantId || 'shop',
      ...req.body,
      idempotencyKey: req.body?.idempotencyKey || req.headers['idempotency-key'],
      createdBy: req.user.id,
    });
    res.status(result._idempotent ? 200 : 201).json(result.settlement);
  } catch (err) {
    sendErpError(res, err, '[harvests/settlements POST]');
  }
});

router.put('/settlements/:id/approve', requireAnyAdmin, requirePermission('harvests:review'), async (req: any, res) => {
  try {
    const result = await approveAndSettleHarvest({
      tenantId: req.user.tenantId || 'shop',
      settlementId: req.params.id,
      payoutMethod: req.body?.payoutMethod,
      payoutReference: req.body?.payoutReference,
      approvedBy: req.user.id,
    });
    res.json(result.settlement);
  } catch (err) {
    sendErpError(res, err, '[harvests/settlements approve]');
  }
});

// ── POST / — staff submits harvest draft (pondId OPTIONAL) ───────────────────
router.post('/', requirePermission('harvests:submit'), async (req: any, res) => {
  try {
    const { farmerId, farmerName, pondId, cultureId, weightKg, date, notes } = req.body;

    if (!farmerId) return res.status(400).json({ error: 'farmerId is required' });
    if (weightKg == null || Number(weightKg) <= 0) {
      return res.status(400).json({ error: 'weightKg must be a positive number' });
    }

    const farmer = await requireShopFarmer(farmerId);

    const draft = await HarvestDraft.create({
      tenantId: req.user.tenantId || 'shop',
      farmerId: String(farmer._id),
      farmerName: farmerName ?? farmer.name ?? '',
      ...(pondId ? { pondId: String(pondId).trim() } : {}),
      ...(cultureId ? { cultureId } : {}),
      weightKg: Number(weightKg),
      date: date ? new Date(date) : new Date(),
      notes: notes ?? '',
      status: 'draft',
      submittedBy: req.user.id,
      submittedByName: req.user.name ?? req.user.email ?? '',
    });

    res.status(201).json(draft);
  } catch (err) {
    sendErpError(res, err, '[harvests POST]');
  }
});

// ── GET / — owner lists all harvest drafts ────────────────────────────────────
router.get('/', requireAnyAdmin, requirePermission('harvests:review'), async (req, res) => {
  try {
    const filter: any = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.farmerId) filter.farmerId = req.query.farmerId;
    if (req.query.from || req.query.to) {
      filter.date = {};
      if (req.query.from) filter.date.$gte = new Date(req.query.from as string);
      if (req.query.to) filter.date.$lte = new Date(req.query.to as string);
    }
    const drafts = await HarvestDraft.find(filter).sort({ date: -1 });
    res.json(drafts);
  } catch (err) {
    sendErpError(res, err, '[harvests GET]');
  }
});

// ── GET /:id ──────────────────────────────────────────────────────────────────
router.get('/:id', requireAnyAdmin, requirePermission('harvests:review'), async (req, res) => {
  try {
    const draft = await HarvestDraft.findById(req.params.id);
    if (!draft) return res.status(404).json({ error: 'Harvest draft not found' });
    res.json(draft);
  } catch (err) {
    sendErpError(res, err, '[harvests GET/:id]');
  }
});

// ── PUT /:id/review — owner marks reviewed ────────────────────────────────────
router.put('/:id/review', requireAnyAdmin, requirePermission('harvests:review'), async (req: any, res) => {
  try {
    const { reviewNotes, status, cultureId } = req.body;
    const allowedStatus = ['draft', 'reviewed', 'settled'];
    const newStatus = allowedStatus.includes(status) ? status : 'reviewed';

    const draft = await HarvestDraft.findByIdAndUpdate(
      req.params.id,
      {
        status: newStatus,
        reviewedBy: req.user.id,
        reviewNotes: reviewNotes ?? '',
        ...(cultureId ? { cultureId } : {}),
      },
      { new: true }
    );
    if (!draft) return res.status(404).json({ error: 'Harvest draft not found' });
    res.json(draft);
  } catch (err) {
    sendErpError(res, err, '[harvests review]');
  }
});

export default router;
