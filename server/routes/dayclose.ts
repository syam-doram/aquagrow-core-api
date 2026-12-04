/**
 * Day Close Route — Transactional Daily Cash/Stock Reconciliation
 * Mounted at /api/dayclose and /api/shop/dayclose
 */
import express from 'express';
import { DayClose, Invoice, Payment, Product, Batch } from '../db.js';
import { SaleReturn } from '../models/saleReturn.js';
import { StockMovement } from '../models/stockMovement.js';
import { authenticate, requireAnyAdmin, requirePermission } from '../middleware/auth.js';
import { withTransaction } from '../utils/transaction.js';
import { logAudit } from '../utils/auditLog.js';
import { fromPaise, toPaise, toPaiseOptional } from '../utils/money.js';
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

/** Aggregates authoritative daily cash/UPI/bank/credit sales, recoveries, and cash refunds from DB records. */
import { getApprovedCashGeneralExpensesForDay } from '../services/expenseService.js';
import { getApprovedCashSalaryOutflowsForDay } from '../services/hrmsShopService.js';

export async function computeDailyCashSummary(dateKey: string) {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const start = new Date(new Date(`${dateKey}T00:00:00.000Z`).getTime() - IST_OFFSET_MS);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);

  const [invoices, payments, returns, cashGeneral, cashSalary] = await Promise.all([
    Invoice.find({ createdAt: { $gte: start, $lt: end }, status: { $ne: 'cancelled' } }).lean(),
    Payment.find({ createdAt: { $gte: start, $lt: end } }).lean(),
    SaleReturn.find({ createdAt: { $gte: start, $lt: end }, refundStatus: { $ne: 'rejected' } }).lean(),
    getApprovedCashGeneralExpensesForDay(dateKey),
    getApprovedCashSalaryOutflowsForDay(dateKey),
  ]);

  let salesTotalPaise = 0;
  let creditSalesPaise = 0;
  for (const inv of invoices as any[]) {
    salesTotalPaise += Number(inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0));
    creditSalesPaise += Number(inv.creditAmountPaise ?? toPaise(inv.creditAmount || 0));
  }

  let cashSalesPaise = 0;
  let upiSalesPaise = 0;
  let bankSalesPaise = 0;
  let creditRecoveriesPaise = 0;
  let cashCreditRecoveriesPaise = 0;

  for (const pmt of payments as any[]) {
    const isRecovery = pmt.paymentType === 'credit_recovery' || !pmt.invoiceId;
    const totalP = Number(pmt.amountPaise ?? toPaise(pmt.amount || 0));
    if (isRecovery) creditRecoveriesPaise += totalP;

    const slices =
      Array.isArray(pmt.allocations) && pmt.allocations.length > 0
        ? pmt.allocations
        : [{ method: pmt.method, amountPaise: totalP }];

    for (const s of slices) {
      const sp = Number(s.amountPaise ?? toPaise(s.amount || 0));
      if (isRecovery) {
        if (s.method === 'Cash') cashCreditRecoveriesPaise += sp;
      } else {
        if (s.method === 'Cash') cashSalesPaise += sp;
        else if (s.method === 'UPI') upiSalesPaise += sp;
        else if (s.method === 'Bank') bankSalesPaise += sp;
      }
    }
  }

  let cashRefundsPaise = 0;
  for (const ret of returns as any[]) {
    if (ret.refundMethod === 'Cash') {
      cashRefundsPaise += Number(ret.totalRefundPaise ?? toPaise(ret.totalRefund || 0));
    }
  }

  return {
    dateKey,
    billCount: invoices.length,
    salesTotalPaise,
    cashSalesPaise,
    upiSalesPaise,
    bankSalesPaise,
    creditSalesPaise,
    creditRecoveriesPaise,
    cashCreditRecoveriesPaise,
    cashRefundsPaise,
    generalCashExpensesPaise: cashGeneral.totalPaise,
    generalCashExpenses: cashGeneral.items,
    salaryCashPayoutsPaise: cashSalary.totalPaise,
    salaryCashAdvancesPaise: cashSalary.advanceCashPaise,
    salaryCashPaymentsPaise: cashSalary.salaryPaymentCashPaise,
    salaryCashPayouts: {
      advances: cashSalary.advances,
      payments: cashSalary.payments,
    },
  };
}

// ── Helper: normalize a DayClose doc to the shape the admin frontend expects ──
async function normalize(doc: any) {
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  obj.status = obj.status || (obj.isRejected ? 'rejected' : obj.isApproved ? 'approved' : 'pending');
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

// ── GET /preview — authoritative server-computed daily cash/credit summary ────
router.get('/preview', requirePermission('dayclose:submit'), async (req, res) => {
  try {
    const dateKey = String(req.query.date || getIstDateKey(new Date())).slice(0, 10);
    const summary = await computeDailyCashSummary(dateKey);
    res.json({
      ...summary,
      salesTotal: fromPaise(summary.salesTotalPaise),
      cashSales: fromPaise(summary.cashSalesPaise),
      upiSales: fromPaise(summary.upiSalesPaise),
      bankSales: fromPaise(summary.bankSalesPaise),
      creditSales: fromPaise(summary.creditSalesPaise),
      creditRecoveries: fromPaise(summary.creditRecoveriesPaise),
      cashCreditRecoveries: fromPaise(summary.cashCreditRecoveriesPaise),
      cashRefunds: fromPaise(summary.cashRefundsPaise),
      generalCashExpenses: fromPaise(summary.generalCashExpensesPaise),
      salaryCashPayouts: fromPaise(summary.salaryCashPayoutsPaise),
    });
  } catch (err) {
    sendErpError(res, err, '[dayclose/preview]');
  }
});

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
      openingCash,
      openingCashPaise,
      actualCashBalance,
      actualCashBalancePaise,
      dailyExpenses,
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

    const existing: any = await DayClose.findOne({ $or: [{ dateKey }, { date: dayDate }] });
    if (existing && existing.status !== 'reopened') {
      if (!existing.isApproved) return res.status(200).json({ ...existing.toObject(), _idempotent: true });
      return res.status(409).json({ error: 'Day close for this date has already been approved' });
    }

    const cashSummary = await computeDailyCashSummary(dateKey);
    const openCashP = openingCashPaise != null ? Math.max(0, Math.round(Number(openingCashPaise))) : toPaiseOptional(openingCash) ?? 0;
    const normExpenses = Array.isArray(dailyExpenses)
      ? dailyExpenses.map((e: any) => ({
          category: e.category ? String(e.category).trim() : 'misc',
          description: String(e.description || 'Shop Expense').trim(),
          amountPaise: e.amountPaise != null ? Math.max(0, Math.round(Number(e.amountPaise))) : toPaise(e.amount ?? 0),
          paidFromCash: e.paidFromCash !== false,
          authorizedBy: e.authorizedBy || req.user.id,
        }))
      : [];
    const totalExpensesP = normExpenses.reduce((s, e) => s + e.amountPaise, 0);
    const cashExpensesP = normExpenses
      .filter((e: any) => e.paidFromCash && e.source !== 'general_expense' && e.source !== 'payroll')
      .reduce((s, e) => s + e.amountPaise, 0);

    const expectedCashP =
      openCashP +
      cashSummary.cashSalesPaise +
      cashSummary.cashCreditRecoveriesPaise -
      cashSummary.cashRefundsPaise -
      cashExpensesP -
      cashSummary.generalCashExpensesPaise -
      cashSummary.salaryCashPayoutsPaise;
    const actualCashP =
      actualCashBalancePaise != null
        ? Math.max(0, Math.round(Number(actualCashBalancePaise)))
        : toPaiseOptional(actualCashBalance) ?? expectedCashP;
    const cashVarP = actualCashP - expectedCashP;

    const variances: Record<string, number> = {};
    for (const [productId, actualQty] of Object.entries(physicalCount)) {
      const opening = (openingSnapshot as any)?.[productId] ?? 0;
      const received = (receiptSnapshot as any)?.[productId] ?? 0;
      const sold = (salesSnapshot as any)?.[productId] ?? 0;
      const expected = opening + received - sold;
      variances[productId] = Number(actualQty) - expected;
    }

    if (existing && existing.status === 'reopened') {
      const before = existing.toObject();
      existing.openingSnapshot = openingSnapshot ?? existing.openingSnapshot;
      existing.receiptSnapshot = receiptSnapshot ?? existing.receiptSnapshot;
      existing.salesSnapshot = salesSnapshot ?? existing.salesSnapshot;
      existing.physicalCount = physicalCount;
      existing.variances = variances;
      existing.salesTotalPaise = cashSummary.salesTotalPaise;
      existing.cashTotalPaise = cashSummary.cashSalesPaise;
      existing.upiTotalPaise = cashSummary.upiSalesPaise;
      existing.bankTotalPaise = cashSummary.bankSalesPaise;
      existing.creditTotalPaise = cashSummary.creditSalesPaise;
      existing.openingCashPaise = openCashP;
      existing.creditRecoveriesPaise = cashSummary.creditRecoveriesPaise;
      existing.cashCreditRecoveriesPaise = cashSummary.cashCreditRecoveriesPaise;
      existing.cashRefundsPaise = cashSummary.cashRefundsPaise;
      existing.authorizedExpensesPaise = totalExpensesP;
      existing.dailyExpenses = normExpenses;
      existing.expectedCashBalancePaise = expectedCashP;
      existing.generalCashExpensesPaise = cashSummary.generalCashExpensesPaise;
      existing.salaryCashPayoutsPaise = cashSummary.salaryCashPayoutsPaise;
      existing.actualCashBalancePaise = actualCashP;
      existing.cashVariancePaise = cashVarP;
      existing.staffNotes = staffNotes ?? existing.staffNotes;
      existing.submittedBy = req.user.id;
      existing.submittedByName = req.user.name ?? req.user.email ?? '';
      existing.status = 'pending';
      existing.isApproved = false;
      existing.isRejected = false;
      await existing.save();
      await logAudit({
        tenantId: req.user.tenantId || 'shop',
        action: 'DAYCLOSE_RESUBMIT',
        userId: req.user.id,
        collection: 'daycloses',
        documentId: existing._id,
        before,
        after: existing.toObject(),
      });
      return res.status(200).json(await normalize(existing));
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
      salesTotalPaise: cashSummary.salesTotalPaise,
      cashTotalPaise: cashSummary.cashSalesPaise,
      upiTotalPaise: cashSummary.upiSalesPaise,
      bankTotalPaise: cashSummary.bankSalesPaise,
      creditTotalPaise: cashSummary.creditSalesPaise,
      openingCashPaise: openCashP,
      creditRecoveriesPaise: cashSummary.creditRecoveriesPaise,
      cashCreditRecoveriesPaise: cashSummary.cashCreditRecoveriesPaise,
      cashRefundsPaise: cashSummary.cashRefundsPaise,
      authorizedExpensesPaise: totalExpensesP,
      generalCashExpensesPaise: cashSummary.generalCashExpensesPaise,
      salaryCashPayoutsPaise: cashSummary.salaryCashPayoutsPaise,
      dailyExpenses: normExpenses,
      expectedCashBalancePaise: expectedCashP,
      actualCashBalancePaise: actualCashP,
      cashVariancePaise: cashVarP,
      status: 'pending',
      staffNotes: staffNotes ?? '',
      submittedBy: req.user.id,
      submittedByName: req.user.name ?? req.user.email ?? '',
      isApproved: false,
      isRejected: false,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'DAYCLOSE_SUBMIT',
      userId: req.user.id,
      collection: 'daycloses',
      documentId: dayClose._id,
      before: null,
      after: dayClose.toObject(),
    });

    res.status(201).json(await normalize(dayClose));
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
      doc.status = 'approved';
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

    doc.status = 'rejected';
    doc.isRejected = true;
    doc.ownerNotes = req.body.ownerNotes ?? '';
    await doc.save();

    res.json(await normalize(doc));
  } catch (err) {
    sendErpError(res, err, '[dayclose reject]');
  }
});

// ── POST /:id/reopen — Admin reopens closed/rejected DayClose with audit reason ─
router.post('/:id/reopen', requireAnyAdmin, requirePermission('dayclose:approve'), async (req: any, res) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Mandatory reason is required to reopen day close' });

    const doc: any = await DayClose.findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'Day close not found' });

    const before = doc.toObject();
    doc.status = 'reopened';
    doc.isApproved = false;
    doc.isRejected = false;
    doc.reopenHistory = doc.reopenHistory || [];
    doc.reopenHistory.push({
      reopenedBy: req.user.id,
      reopenedAt: new Date(),
      reason,
    });
    await doc.save();

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'DAYCLOSE_REOPEN',
      userId: req.user.id,
      collection: 'daycloses',
      documentId: doc._id,
      before,
      after: doc.toObject(),
      reason,
    });

    res.json(await normalize(doc));
  } catch (err) {
    sendErpError(res, err, '[dayclose reopen]');
  }
});

export default router;
