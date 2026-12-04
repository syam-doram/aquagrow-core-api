/**
 * Sales & Billing Route — Atomic FEFO Billing, Mixed Payments, Returns & Cancellation
 * Mounted at /api/shop/sales and /api/sales
 */
import express from 'express';
import { Invoice, Payment } from '../db.js';
import { SaleReturn } from '../models/saleReturn.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { authenticate, requireAnyAdmin, requirePermission } from '../middleware/auth.js';
import { serializeInvoice, serializeInvoices } from '../utils/serializer.js';
import { fromPaise, toPaise } from '../utils/money.js';
import {
  buildInvoicePrintContract,
  cancelSaleInvoice,
  createSaleInvoice,
  createSaleReturn,
  recordPaymentOrCreditCollection,
} from '../services/billingService.js';
import { logAudit } from '../utils/auditLog.js';
import { sendErpError } from '../services/erpErrors.js';
import {
  getIstDateKey,
  getIstDayBounds,
  getIstMonthBounds,
  getIstMonthKey,
  parseIstDateRange,
} from '../services/sequenceService.js';

const router = express.Router();
router.use(authenticate);

// ── GET /calendar — IST daily sales calendar breakdown (paise exact, zero recovery double-counting) ─
router.get('/calendar', requirePermission('sales:view'), async (req, res) => {
  try {
    const monthParam = req.query.month ? String(req.query.month).trim() : undefined;
    const yearParam = req.query.year ? String(req.query.year).trim() : undefined;

    let fromStr: string;
    let toStr: string;
    let fromDate: Date;
    let toDate: Date;
    let monthKey = getIstMonthKey();
    let emptyDateKeys: string[] = [];

    if (yearParam && monthParam && /^\d{4}$/.test(yearParam)) {
      const mPadded = monthParam.padStart(2, '0');
      const b = getIstMonthBounds(`${yearParam}-${mPadded}`);
      monthKey = b.monthKey;
      fromStr = b.from;
      toStr = b.to;
      fromDate = b.start;
      toDate = b.end;
      emptyDateKeys = b.dateKeys;
    } else if (monthParam && /^\d{4}-\d{2}$/.test(monthParam)) {
      const b = getIstMonthBounds(monthParam);
      monthKey = b.monthKey;
      fromStr = b.from;
      toStr = b.to;
      fromDate = b.start;
      toDate = b.end;
      emptyDateKeys = b.dateKeys;
    } else {
      const r = parseIstDateRange(req.query.from as string | undefined, req.query.to as string | undefined, 30);
      fromStr = r.fromStr;
      toStr = r.toStr;
      fromDate = r.start;
      toDate = r.end;
      monthKey = toStr.slice(0, 7);
    }

    const [invoices, payments, returns] = await Promise.all([
      Invoice.find({ createdAt: { $gte: fromDate, $lte: toDate }, status: { $ne: 'cancelled' } }).lean(),
      Payment.find({ createdAt: { $gte: fromDate, $lte: toDate } }).lean(),
      SaleReturn.find({ createdAt: { $gte: fromDate, $lte: toDate }, refundStatus: { $ne: 'rejected' } }).lean(),
    ]);

    const invoiceMetaById = new Map<string, { istDay: string; paymentMode: string }>();
    for (const inv of invoices as any[]) {
      invoiceMetaById.set(String(inv._id), {
        istDay: getIstDateKey(new Date(inv.createdAt)),
        paymentMode: inv.paymentMode || inv.paymentType || 'Cash',
      });
    }

    const createEmptyDay = (date: string) => ({
      date,
      cashSalesPaise: 0,
      upiSalesPaise: 0,
      bankSalesPaise: 0,
      creditSalesPaise: 0,
      mixedSalesPaise: 0,
      mixedInvoiceCount: 0,
      totalSalesPaise: 0,
      collectionReceivedPaise: 0,
      creditRecoveredPaise: 0,
      recoveryCashPaise: 0,
      recoveryUpiPaise: 0,
      recoveryBankPaise: 0,
      returnsPaise: 0,
      billCount: 0,
    });

    const calendar: Record<string, ReturnType<typeof createEmptyDay>> = {};
    for (const dk of emptyDateKeys) calendar[dk] = createEmptyDay(dk);

    const ensureDay = (day: string) => {
      if (!calendar[day]) calendar[day] = createEmptyDay(day);
      return calendar[day];
    };

    for (const inv of invoices as any[]) {
      const day = getIstDateKey(new Date(inv.createdAt));
      const bucket = ensureDay(day);
      const totalP = Number(inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0));
      const creditP = Number(inv.creditAmountPaise ?? toPaise(inv.creditAmount || 0));
      bucket.totalSalesPaise += totalP;
      bucket.creditSalesPaise += creditP;
      bucket.billCount += 1;
      if (inv.paymentMode === 'Mixed') {
        bucket.mixedInvoiceCount += 1;
        bucket.mixedSalesPaise += totalP;
      }
    }

    for (const pmt of payments as any[]) {
      const day = getIstDateKey(new Date(pmt.createdAt));
      const bucket = ensureDay(day);
      const pmtPaise = Number(pmt.amountPaise ?? toPaise(pmt.amount || 0));
      const invMeta = pmt.invoiceId ? invoiceMetaById.get(String(pmt.invoiceId)) : undefined;
      const isRecovery =
        pmt.paymentType === 'credit_recovery' ||
        !pmt.invoiceId ||
        (invMeta && invMeta.istDay !== day);

      const slices =
        Array.isArray(pmt.allocations) && pmt.allocations.length > 0
          ? pmt.allocations
          : [{ method: pmt.method, amountPaise: pmtPaise }];

      if (isRecovery) {
        bucket.creditRecoveredPaise += pmtPaise;
        for (const s of slices) {
          const sp = Number(s.amountPaise ?? toPaise(s.amount || 0));
          if (s.method === 'Cash') bucket.recoveryCashPaise += sp;
          else if (s.method === 'UPI') bucket.recoveryUpiPaise += sp;
          else if (s.method === 'Bank') bucket.recoveryBankPaise += sp;
        }
      } else {
        for (const s of slices) {
          const sp = Number(s.amountPaise ?? toPaise(s.amount || 0));
          if (s.method === 'Cash') bucket.cashSalesPaise += sp;
          else if (s.method === 'UPI') bucket.upiSalesPaise += sp;
          else if (s.method === 'Bank') bucket.bankSalesPaise += sp;
        }
      }

      bucket.collectionReceivedPaise += pmtPaise;
    }

    for (const ret of returns as any[]) {
      const day = getIstDateKey(new Date(ret.createdAt));
      const bucket = ensureDay(day);
      bucket.returnsPaise += Number(ret.totalRefundPaise ?? toPaise(ret.totalRefund || 0));
    }

    const days = Object.values(calendar)
      .map((c) => {
        const netSalesPaise = c.totalSalesPaise - c.returnsPaise;
        return {
          date: c.date,
          dateKey: c.date,
          cashSales: fromPaise(c.cashSalesPaise),
          upiSales: fromPaise(c.upiSalesPaise),
          bankSales: fromPaise(c.bankSalesPaise),
          creditSales: fromPaise(c.creditSalesPaise),
          mixedSales: fromPaise(c.mixedSalesPaise),
          totalSales: fromPaise(c.totalSalesPaise),
          collectionReceived: fromPaise(c.collectionReceivedPaise),
          creditRecovered: fromPaise(c.creditRecoveredPaise),
          returns: fromPaise(c.returnsPaise),
          netSales: fromPaise(netSalesPaise),
          cashSalesPaise: c.cashSalesPaise,
          upiSalesPaise: c.upiSalesPaise,
          bankSalesPaise: c.bankSalesPaise,
          creditSalesPaise: c.creditSalesPaise,
          mixedSalesPaise: c.mixedSalesPaise,
          mixedInvoiceCount: c.mixedInvoiceCount,
          totalSalesPaise: c.totalSalesPaise,
          collectionReceivedPaise: c.collectionReceivedPaise,
          creditRecoveredPaise: c.creditRecoveredPaise,
          recoveryByMethod: {
            cashPaise: c.recoveryCashPaise,
            upiPaise: c.recoveryUpiPaise,
            bankPaise: c.recoveryBankPaise,
          },
          returnsPaise: c.returnsPaise,
          netSalesPaise,
          billCount: c.billCount,
        };
      })
      .sort((a, b) => b.date.localeCompare(a.date));

    if (req.query.format === 'calendar' || (req.query.month && req.query.format !== 'array')) {
      const summary = days.reduce(
        (acc, d) => {
          acc.billCount += d.billCount;
          acc.totalSalesPaise += d.totalSalesPaise;
          acc.cashSalesPaise += d.cashSalesPaise;
          acc.upiSalesPaise += d.upiSalesPaise;
          acc.bankSalesPaise += d.bankSalesPaise;
          acc.creditSalesPaise += d.creditSalesPaise;
          acc.mixedSalesPaise += d.mixedSalesPaise;
          acc.creditRecoveredPaise += d.creditRecoveredPaise;
          acc.collectionReceivedPaise += d.collectionReceivedPaise;
          acc.returnsPaise += d.returnsPaise;
          acc.netSalesPaise += d.netSalesPaise;
          return acc;
        },
        {
          billCount: 0,
          totalSalesPaise: 0,
          cashSalesPaise: 0,
          upiSalesPaise: 0,
          bankSalesPaise: 0,
          creditSalesPaise: 0,
          mixedSalesPaise: 0,
          creditRecoveredPaise: 0,
          collectionReceivedPaise: 0,
          returnsPaise: 0,
          netSalesPaise: 0,
        }
      );
      return res.json({
        monthKey,
        from: fromStr,
        to: toStr,
        summary,
        days,
      });
    }

    res.json(days);
  } catch (err) {
    sendErpError(res, err, '[sales/calendar]');
  }
});

// ── GET /daily/:date — IST daily sales detail & printable report ───────────────
router.get('/daily/:date', requirePermission('sales:view'), async (req: any, res) => {
  try {
    const { dateKey, start, end } = getIstDayBounds(String(req.params.date).slice(0, 10));

    const [invoices, dayPayments, returns, shopEntity] = await Promise.all([
      Invoice.find({ createdAt: { $gte: start, $lte: end } })
        .populate('items.productId', 'name code unit baseStockUnit category company')
        .sort({ createdAt: -1 }),
      Payment.find({ createdAt: { $gte: start, $lte: end } }).sort({ createdAt: -1 }).lean(),
      SaleReturn.find({ createdAt: { $gte: start, $lte: end }, refundStatus: { $ne: 'rejected' } }).lean(),
      CompanyMaster.findOne({ recordType: 'shop_entity', isActive: true }).sort({ isDefault: -1 }).lean(),
    ]);

    const activeInvoices = invoices.filter((i: any) => i.status !== 'cancelled');
    const invoiceDayIds = new Set(activeInvoices.map((i: any) => String(i._id)));

    let totalSalesPaise = 0;
    let creditSalesPaise = 0;
    let mixedSalesPaise = 0;
    let cashSalesPaise = 0;
    let upiSalesPaise = 0;
    let bankSalesPaise = 0;
    let totalCollectedPaise = 0;
    let creditRecoveredPaise = 0;
    let recoveryCashPaise = 0;
    let recoveryUpiPaise = 0;
    let recoveryBankPaise = 0;
    const productMix = new Map<string, { name: string; quantity: number; revenuePaise: number; count: number }>();

    for (const inv of activeInvoices as any[]) {
      const tp = Number(inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0));
      totalSalesPaise += tp;
      creditSalesPaise += Number(inv.creditAmountPaise ?? toPaise(inv.creditAmount || 0));
      if (inv.paymentMode === 'Mixed') mixedSalesPaise += tp;
      for (const it of inv.items || []) {
        const name = it.productName || it.productId?.name || 'Product';
        const cur = productMix.get(name) || { name, quantity: 0, revenuePaise: 0, count: 0 };
        cur.quantity += Number(it.quantity || 0);
        cur.revenuePaise += Number(it.totalPaise ?? toPaise(it.total || 0));
        cur.count += 1;
        productMix.set(name, cur);
      }
    }

    const salePayments: any[] = [];
    const recoveries: any[] = [];
    for (const pmt of dayPayments as any[]) {
      const pmtP = Number(pmt.amountPaise ?? toPaise(pmt.amount || 0));
      totalCollectedPaise += pmtP;
      const isRecovery =
        pmt.paymentType === 'credit_recovery' ||
        !pmt.invoiceId ||
        !invoiceDayIds.has(String(pmt.invoiceId));
      const slices =
        Array.isArray(pmt.allocations) && pmt.allocations.length > 0
          ? pmt.allocations
          : [{ method: pmt.method, amountPaise: pmtP }];
      if (isRecovery) {
        creditRecoveredPaise += pmtP;
        recoveries.push(pmt);
        for (const s of slices) {
          const sp = Number(s.amountPaise ?? toPaise(s.amount || 0));
          if (s.method === 'Cash') recoveryCashPaise += sp;
          else if (s.method === 'UPI') recoveryUpiPaise += sp;
          else if (s.method === 'Bank') recoveryBankPaise += sp;
        }
      } else {
        salePayments.push(pmt);
        for (const s of slices) {
          const sp = Number(s.amountPaise ?? toPaise(s.amount || 0));
          if (s.method === 'Cash') cashSalesPaise += sp;
          else if (s.method === 'UPI') upiSalesPaise += sp;
          else if (s.method === 'Bank') bankSalesPaise += sp;
        }
      }
    }

    const totalReturnsPaise = returns.reduce(
      (s, r: any) => s + Number(r.totalRefundPaise ?? toPaise(r.totalRefund || 0)),
      0
    );
    const netSalesPaise = totalSalesPaise - totalReturnsPaise;
    const topProducts = [...productMix.values()].sort((a, b) => b.revenuePaise - a.revenuePaise).slice(0, 20);

    res.json({
      date: dateKey,
      dateKey,
      documentType: 'DAILY_SALES_REPORT',
      generatedAt: new Date().toISOString(),
      shop: shopEntity || { name: 'Kakatiya Aqua Needs' },
      billCount: activeInvoices.length,
      totalSales: fromPaise(totalSalesPaise),
      totalCollected: fromPaise(totalCollectedPaise),
      totalReturns: fromPaise(totalReturnsPaise),
      netSales: fromPaise(netSalesPaise),
      totalSalesPaise,
      cashSalesPaise,
      upiSalesPaise,
      bankSalesPaise,
      creditSalesPaise,
      mixedSalesPaise,
      totalCollectedPaise,
      creditRecoveredPaise,
      recoveryByMethod: {
        cashPaise: recoveryCashPaise,
        upiPaise: recoveryUpiPaise,
        bankPaise: recoveryBankPaise,
      },
      totalReturnsPaise,
      netSalesPaise,
      topProducts,
      invoices: serializeInvoices(invoices, req.user?.role),
      payments: dayPayments,
      salePayments,
      recoveries,
      returns,
    });
  } catch (err) {
    sendErpError(res, err, '[sales/daily/:date]');
  }
});

// ── GET /returns & /returns/:returnId/credit-note — MUST precede /:id ─────────
router.get('/returns', requirePermission('sales:view'), async (req, res) => {
  try {
    const filter: any = {};
    if (req.query.invoiceId) filter.invoiceId = req.query.invoiceId;
    if (req.query.farmerId) filter.farmerId = req.query.farmerId;
    const returns = await SaleReturn.find(filter)
      .populate('invoiceId', 'invoiceNumber createdAt')
      .sort({ createdAt: -1 })
      .limit(Math.min(500, Number(req.query.limit) || 100));
    res.json(returns);
  } catch (err) {
    sendErpError(res, err, '[sales/returns GET]');
  }
});

router.get('/returns/:returnId/credit-note', requirePermission('sales:view'), async (req, res) => {
  try {
    const ret: any = await SaleReturn.findById(req.params.returnId)
      .populate('invoiceId', 'invoiceNumber createdAt totalAmountPaise')
      .lean();
    if (!ret) return res.status(404).json({ error: 'Sales return not found' });
    res.json({
      documentType: 'SALES_RETURN_CREDIT_NOTE',
      generatedAt: new Date().toISOString(),
      returnNumber: ret.returnNumber,
      creditNoteNumber: ret.creditNoteNumber || `CN-${ret.returnNumber}`,
      invoiceNumber: ret.invoiceId?.invoiceNumber,
      farmerId: ret.farmerId,
      refundMethod: ret.refundMethod,
      refundStatus: ret.refundStatus || 'processed',
      subtotalRefundPaise: ret.subtotalRefundPaise ?? ret.totalRefundPaise,
      gstAdjustmentPaise: ret.gstAdjustmentPaise ?? 0,
      totalRefundPaise: ret.totalRefundPaise,
      totalRefund: ret.totalRefund,
      items: ret.items,
      reason: ret.reason,
      createdAt: ret.createdAt,
    });
  } catch (err) {
    sendErpError(res, err, '[sales/returns credit-note GET]');
  }
});

// ── GET / — list bills (with pagination & filtering) ─────────────────────────
router.get('/', requirePermission('sales:view'), async (req: any, res) => {
  try {
    const filter: any = {};
    if (req.query.farmerId) filter.farmerId = req.query.farmerId;
    if (req.query.cultureId) filter.cultureId = req.query.cultureId;
    if (req.query.status) filter.status = req.query.status;
    if (req.query.customerType) filter.customerType = req.query.customerType;
    if (req.query.paymentMode) filter.paymentMode = req.query.paymentMode;
    if (req.query.from || req.query.to) {
      filter.createdAt = {};
      if (req.query.from) filter.createdAt.$gte = new Date(req.query.from as string);
      if (req.query.to) filter.createdAt.$lte = new Date(req.query.to as string);
    }

    const paginate = req.query.paginate === 'true' || req.query.page !== undefined;
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || (paginate ? 50 : 250)));

    const [invoices, total] = await Promise.all([
      Invoice.find(filter)
        .populate('items.productId', 'name code hsnCode unit baseStockUnit category company usageInstructions')
        .sort({ createdAt: -1 })
        .skip(paginate ? (page - 1) * limit : 0)
        .limit(limit),
      Invoice.countDocuments(filter),
    ]);

    const safe = serializeInvoices(invoices, req.user?.role);
    res.setHeader('X-Total-Count', String(total));
    if (paginate) {
      return res.json({ items: safe, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) });
    }
    res.json(safe);
  } catch (err) {
    sendErpError(res, err, '[sales GET]');
  }
});

// ── GET /:id/print — PDF-ready invoice contract (costs stripped for staff) ────
router.get('/:id/print', requirePermission('sales:view'), async (req: any, res) => {
  try {
    const contract = await buildInvoicePrintContract(req.params.id, req.user?.role);
    res.json(contract);
  } catch (err) {
    sendErpError(res, err, '[sales print GET]');
  }
});

// ── POST /:id/acknowledge — record customer receipt/acknowledgement ref ───────
router.post('/:id/acknowledge', requirePermission('sales:create'), async (req: any, res) => {
  try {
    const inv: any = await Invoice.findById(req.params.id);
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    const before = inv.toObject();
    inv.customerAcknowledgement = {
      acknowledged: true,
      reference: req.body?.reference ? String(req.body.reference).trim() : undefined,
      acknowledgedBy: req.body?.acknowledgedBy ? String(req.body.acknowledgedBy).trim() : req.user.name,
      acknowledgedAt: new Date(),
      notes: req.body?.notes ? String(req.body.notes).trim() : undefined,
    };
    await inv.save();
    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'BILL_ACKNOWLEDGE',
      userId: req.user.id,
      collection: 'invoices',
      documentId: inv._id,
      before,
      after: inv.toObject(),
    });
    res.json(serializeInvoice(inv, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[sales acknowledge POST]');
  }
});

// ── GET /:id — single bill ────────────────────────────────────────────────────
router.get('/:id', requirePermission('sales:view'), async (req: any, res) => {
  try {
    const invoice = await Invoice.findById(req.params.id)
      .populate('items.productId', 'name code unit baseStockUnit category company');
    if (!invoice) return res.status(404).json({ error: 'Bill not found' });

    const [payments, returns] = await Promise.all([
      Payment.find({ invoiceId: req.params.id }).sort({ createdAt: 1 }),
      SaleReturn.find({ invoiceId: req.params.id }),
    ]);

    res.json({ ...serializeInvoice(invoice, req.user?.role), payments, returns });
  } catch (err) {
    sendErpError(res, err, '[sales GET/:id]');
  }
});

// ── POST / — create bill atomically (FEFO + paise + idempotency + ledger) ─────
router.post('/', requirePermission('sales:create'), async (req: any, res) => {
  try {
    const {
      customerType,
      farmerId,
      walkInCustomer,
      customerAcknowledgement,
      cultureId,
      pondId,
      items,
      payment,
      idempotencyKey,
    } = req.body;
    const { invoice, payments, _idempotent } = await createSaleInvoice({
      tenantId: req.user.tenantId || 'shop',
      customerType,
      farmerId,
      walkInCustomer,
      customerAcknowledgement,
      cultureId,
      pondId,
      items,
      payment,
      idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
      canOverrideDiscount: Boolean(req.userPermissions?.has('sales:discount:override')),
      createdBy: req.user.id,
    });

    const safeInv = serializeInvoice(invoice, req.user?.role);
    if (_idempotent) {
      return res.status(200).json({ ...safeInv, payments, _idempotent: true });
    }
    res.status(201).json({ ...safeInv, payments });
  } catch (err) {
    sendErpError(res, err, '[sales POST]');
  }
});

// ── POST /:id/payments — record payment against invoice ───────────────────────
router.post('/:id/payments', requirePermission('sales:create'), async (req: any, res) => {
  try {
    const { amount, amountPaise, method, allocations, details, notes, idempotencyKey } = req.body;
    const result = await recordPaymentOrCreditCollection({
      tenantId: req.user.tenantId || 'shop',
      invoiceId: req.params.id,
      amount,
      amountPaise,
      method,
      allocations,
      details,
      notes,
      idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
      createdBy: req.user.id,
    });
    res.status(result._idempotent ? 200 : 201).json(result);
  } catch (err) {
    sendErpError(res, err, '[sales payments POST]');
  }
});

// ── POST /:id/returns — atomic sales return with batch restoration ────────────
router.post('/:id/returns', requireAnyAdmin, requirePermission('sales:return'), async (req: any, res) => {
  try {
    const { items, refundMethod, reason, idempotencyKey } = req.body;
    const { saleReturn, _idempotent } = await createSaleReturn({
      tenantId: req.user.tenantId || 'shop',
      invoiceId: req.params.id,
      items,
      refundMethod,
      reason,
      idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
      createdBy: req.user.id,
    });
    res.status(_idempotent ? 200 : 201).json(_idempotent ? { ...saleReturn.toObject(), _idempotent: true } : saleReturn);
  } catch (err) {
    sendErpError(res, err, '[sales returns POST]');
  }
});

// ── POST /:id/cancel — cancel bill with full batch & credit reversal ──────────
router.post('/:id/cancel', requireAnyAdmin, requirePermission('sales:cancel'), async (req: any, res) => {
  try {
    const invoice = await cancelSaleInvoice({
      tenantId: req.user.tenantId || 'shop',
      invoiceId: req.params.id,
      reason: req.body?.reason,
      cancelledBy: req.user.id,
    });
    res.json({
      message: 'Bill cancelled and stock restored successfully',
      invoice: serializeInvoice(invoice, req.user?.role),
    });
  } catch (err) {
    sendErpError(res, err, '[sales cancel POST]');
  }
});

export default router;
