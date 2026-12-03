/**
 * Day Close Route — Transactional Daily Cash/Stock Reconciliation
 * Mounted at /api/dayclose and /api/shop/dayclose
 */
import express from 'express';
import { DayClose, Product, Batch } from '../db.js';
import { StockMovement } from '../models/stockMovement.js';
import { authenticate, requireAnyAdmin, requirePermission } from '../middleware/auth.js';
import { withTransaction } from '../utils/transaction.js';
import { logAudit } from '../utils/auditLog.js';
import { getIstDateKey } from '../services/sequenceService.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

function toPlainNumberRecord(raw: any): Record<string, number> {
  const out: Record<string, number> = {};
  if (raw instanceof Map) {
    raw.forEach((v: number, k: string) => { out[k] = v; });
  } else if (raw && typeof raw === 'object') {
    Object.assign(out, raw);
  }
  return out;
}

// ── Helper: normalize a DayClose doc to the shape the admin frontend expects ──
async function normalize(doc: any) {
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  obj.status = obj.isRejected ? 'rejected' : obj.isApproved ? 'approved' : 'pending';
  obj.submittedAt = obj.submittedAt ?? obj.createdAt;

  const variancesMap = toPlainNumberRecord(obj.variances);
  const physicalMap = toPlainNumberRecord(obj.physicalCount);
  const openingMap = toPlainNumberRecord(obj.openingSnapshot);
  const salesMap = toPlainNumberRecord(obj.salesSnapshot);
  const receiptMap = toPlainNumberRecord(obj.receiptSnapshot);

  const productIds = [...new Set([...Object.keys(variancesMap), ...Object.keys(physicalMap)])];

  const products: Record<string, any> = {};
  if (productIds.length) {
    const prods = await Product.find({ _id: { $in: productIds } }).select('name baseStockUnit');
    for (const p of prods) products[(p._id as any).toString()] = p;
  }

  obj.variances = productIds.map((pid) => {
    const p = products[pid];
    const actualQty = physicalMap[pid] ?? 0;
    const opening = openingMap[pid] ?? 0;
    const received = receiptMap[pid] ?? 0;
    const sold = salesMap[pid] ?? 0;
    const expectedQty = opening + received - sold;
    const variance = variancesMap[pid] ?? (actualQty - expectedQty);
    return {
      productId: pid,
      productName: p?.name ?? pid,
      unit: p?.baseStockUnit ?? 'kg',
      expectedQty,
      actualQty,
      variance,
    };
  });

  return obj;
}

// ── GET /pending – MUST be before /:id ──────────────────────────────────────
router.get('/pending', requireAnyAdmin, requirePermission('dayclose:approve'), async (_req, res) => {
  try {
    const docs = await DayClose.find({ isApproved: false, isRejected: { $ne: true } }).sort({ date: -1 });
    const result = await Promise.all(docs.map(normalize));
    res.json(result);
  } catch (err) {
    sendErpError(res, err, '[dayclose/pending]');
  }
});

// ── GET / ───────────────────────────────────────────────────────────────────
router.get('/', requireAnyAdmin, requirePermission('dayclose:approve'), async (req, res) => {
  try {
    const filter: any = {};
    if (req.query.isApproved !== undefined) filter.isApproved = req.query.isApproved === 'true';
    if (req.query.from || req.query.to) {
      filter.date = {};
      if (req.query.from) filter.date.$gte = new Date(req.query.from as string);
      if (req.query.to) filter.date.$lte = new Date(req.query.to as string);
    }
    const docs = await DayClose.find(filter).sort({ date: -1 });
    const result = await Promise.all(docs.map(normalize));
    res.json(result);
  } catch (err) {
    sendErpError(res, err, '[dayclose GET]');
  }
});

// ── POST / – staff submits day close ────────────────────────────────────────
router.post('/', requirePermission('dayclose:submit'), async (req: any, res) => {
  try {
    const {
      date,
      physicalCount,
      openingSnapshot,
      salesSnapshot,
      receiptSnapshot,
      staffNotes,
      idempotencyKey,
    } = req.body;

    if (!date) return res.status(400).json({ error: 'date is required (YYYY-MM-DD)' });
    if (!physicalCount || typeof physicalCount !== 'object') {
      return res.status(400).json({ error: 'physicalCount is required as an object' });
    }

    const dayDate = new Date(date);
    const dateKey = /^\d{4}-\d{2}-\d{2}/.test(String(date)) ? String(date).slice(0, 10) : getIstDateKey(dayDate);

    if (idempotencyKey) {
      const existingByKey = await DayClose.findOne({ idempotencyKey });
      if (existingByKey) return res.status(200).json({ ...existingByKey.toObject(), _idempotent: true });
    }

    const existing = await DayClose.findOne({ $or: [{ dateKey }, { date: dayDate }] });
    if (existing) {
      if (!existing.isApproved) return res.status(200).json({ ...existing.toObject(), _idempotent: true });
      return res.status(409).json({ error: 'Day close for this date has already been approved' });
    }

    const variances: Record<string, number> = {};
    for (const [productId, actualQty] of Object.entries(physicalCount)) {
      const opening = (openingSnapshot as any)?.[productId] ?? 0;
      const received = (receiptSnapshot as any)?.[productId] ?? 0;
      const sold = (salesSnapshot as any)?.[productId] ?? 0;
      const expected = opening + received - sold;
      variances[productId] = Number(actualQty) - expected;
    }

    const dayClose = await DayClose.create({
      tenantId: req.user.tenantId || 'shop',
      dateKey,
      date: dayDate,
      openingSnapshot: openingSnapshot ?? {},
      receiptSnapshot: receiptSnapshot ?? {},
      salesSnapshot: salesSnapshot ?? {},
      physicalCount,
      variances,
      staffNotes: staffNotes ?? '',
      submittedBy: req.user.id,
      submittedByName: req.user.name ?? req.user.email ?? '',
      isApproved: false,
      isRejected: false,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });

    res.status(201).json(dayClose);
  } catch (err) {
    sendErpError(res, err, '[dayclose POST]');
  }
});

// ── PUT /:id/approve — owner approves + optional transactional stock variance adjustment ─
router.put('/:id/approve', requireAnyAdmin, requirePermission('dayclose:approve'), async (req: any, res) => {
  try {
    const approvedDoc = await withTransaction(async (session) => {
      const doc: any = await DayClose.findById(req.params.id).session(session);
      if (!doc) return null;
      if (doc.isApproved) throw Object.assign(new Error('Already approved'), { statusCode: 400 });

      const before = doc.toObject();
      doc.isApproved = true;
      doc.isRejected = false;
      doc.approvedBy = req.user.id;
      doc.ownerNotes = req.body.ownerNotes ?? '';

      if (req.body.applyStockAdjustment === true && !doc.adjustmentApplied) {
        const variancesMap = toPlainNumberRecord(doc.variances);
        for (const [productId, varianceVal] of Object.entries(variancesMap)) {
          const delta = Number(varianceVal);
          if (!Number.isFinite(delta) || delta === 0) continue;
          const prod: any = await Product.findById(productId).session(session);
          if (!prod) continue;

          const prevQty = Number(prod.stockQuantity || 0);
          const nextQty = prevQty + delta;
          if (nextQty < 0) {
            throw Object.assign(
              new Error(`Cannot apply negative variance adjustment bringing "${prod.name}" stock below 0`),
              { statusCode: 409 }
            );
          }

          prod.stockQuantity = nextQty;
          await prod.save({ session });

          // Keep earliest active batch synchronized if batch-tracked & positive or bounded negative variance
          const activeBatch: any = await Batch.findOne({ productId: prod._id, status: 'active' })
            .sort({ expiryDate: 1, createdAt: 1 })
            .session(session);
          if (activeBatch && (delta > 0 || (activeBatch.availableQuantity ?? 0) >= Math.abs(delta))) {
            activeBatch.availableQuantity = (activeBatch.availableQuantity ?? 0) + delta;
            activeBatch.quantity = (activeBatch.quantity || 0) + delta;
            if (activeBatch.availableQuantity <= 0) activeBatch.status = 'depleted';
            await activeBatch.save({ session });
          }

          await StockMovement.create(
            [
              {
                tenantId: req.user.tenantId || 'shop',
                productId: prod._id,
                batchId: activeBatch?._id,
                quantity: delta,
                type: delta >= 0 ? 'IN' : 'OUT',
                reason: 'dayclose_adjustment',
                referenceType: 'DayClose',
                referenceId: doc._id,
                unit: prod.baseStockUnit,
                balanceBefore: prevQty,
                balanceAfter: nextQty,
                notes: `DayClose variance adjustment (${doc.dateKey || doc._id})`,
                createdBy: req.user.id,
              },
            ],
            { session }
          );
        }
        doc.adjustmentApplied = true;
        doc.adjustedAt = new Date();
      }

      await doc.save({ session });

      await logAudit({
        tenantId: req.user.tenantId || 'shop',
        action: 'DAYCLOSE_APPROVE',
        userId: req.user.id,
        collection: 'daycloses',
        documentId: doc._id,
        before,
        after: doc.toObject(),
        session,
      });

      return doc;
    });

    if (!approvedDoc) return res.status(404).json({ error: 'Day close not found' });
    res.json(await normalize(approvedDoc));
  } catch (err: any) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message });
    sendErpError(res, err, '[dayclose approve]');
  }
});

// ── PUT /:id/reject ──────────────────────────────────────────────────────────
router.put('/:id/reject', requireAnyAdmin, requirePermission('dayclose:approve'), async (req: any, res) => {
  try {
    const doc: any = await DayClose.findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'Day close not found' });
    if (doc.isApproved) return res.status(400).json({ error: 'Cannot reject an approved day close' });

    doc.isRejected = true;
    doc.ownerNotes = req.body.ownerNotes ?? '';
    await doc.save();

    res.json(await normalize(doc));
  } catch (err) {
    sendErpError(res, err, '[dayclose reject]');
  }
});

export default router;
