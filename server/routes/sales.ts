/**
 * Sales & Billing Route — Atomic FEFO Billing, Mixed Payments, Returns & Cancellation
 * Mounted at /api/shop/sales and /api/sales
 */
import express from 'express';
import { Invoice, Payment } from '../db.js';
import { SaleReturn } from '../models/saleReturn.js';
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

const router = express.Router();
router.use(authenticate);

// ── GET /calendar — daily sales calendar breakdown (integer paise precision) ─
router.get('/calendar', requirePermission('sales:view'), async (req, res) => {
  try {
    const fromStr = (req.query.from as string) || new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const toStr = (req.query.to as string) || new Date().toISOString().slice(0, 10);

    const fromDate = new Date(`${fromStr}T00:00:00.000Z`);
    const toDate = new Date(`${toStr}T23:59:59.999Z`);

    const [invoices, payments, returns] = await Promise.all([
      Invoice.find({ createdAt: { $gte: fromDate, $lte: toDate }, status: { $ne: 'cancelled' } }),
      Payment.find({ createdAt: { $gte: fromDate, $lte: toDate } }),
      SaleReturn.find({ createdAt: { $gte: fromDate, $lte: toDate } }),
    ]);

    const invoiceDayById = new Map<string, string>();
    for (const inv of invoices) {
      invoiceDayById.set(String(inv._id), inv.createdAt.toISOString().slice(0, 10));
    }

    const calendar: Record<string, {
      date: string;
      cashSalesPaise: number;
      upiSalesPaise: number;
      creditSalesPaise: number;
      totalSalesPaise: number;
      collectionReceivedPaise: number;
      creditRecoveredPaise: number;
      returnsPaise: number;
      billCount: number;
    }> = {};

    const ensureDay = (day: string) => {
      if (!calendar[day]) {
        calendar[day] = {
          date: day,
          cashSalesPaise: 0,
          upiSalesPaise: 0,
          creditSalesPaise: 0,
          totalSalesPaise: 0,
          collectionReceivedPaise: 0,
          creditRecoveredPaise: 0,
          returnsPaise: 0,
          billCount: 0,
        };
      }
      return calendar[day];
    };

    for (const inv of invoices) {
      const bucket = ensureDay(inv.createdAt.toISOString().slice(0, 10));
      bucket.totalSalesPaise += (inv as any).totalAmountPaise ?? toPaise(inv.totalAmount || 0);
      bucket.billCount += 1;
    }

    for (const pmt of payments) {
      const day = pmt.createdAt.toISOString().slice(0, 10);
      const bucket = ensureDay(day);
      const pmtPaise = (pmt as any).amountPaise ?? toPaise(pmt.amount || 0);

      if (Array.isArray((pmt as any).allocations) && (pmt as any).allocations.length > 0) {
        for (const slice of (pmt as any).allocations) {
          const sp = slice.amountPaise ?? toPaise(slice.amount || 0);
          if (slice.method === 'Cash') bucket.cashSalesPaise += sp;
          else if (slice.method === 'UPI') bucket.upiSalesPaise += sp;
        }
      } else {
        if (pmt.method === 'Cash') bucket.cashSalesPaise += pmtPaise;
        else if (pmt.method === 'UPI') bucket.upiSalesPaise += pmtPaise;
      }

      bucket.collectionReceivedPaise += pmtPaise;
      const isRecovery =
        (pmt as any).paymentType === 'credit_recovery' ||
        !pmt.invoiceId ||
        invoiceDayById.get(String(pmt.invoiceId)) !== day;
      if (isRecovery) {
        bucket.creditRecoveredPaise += pmtPaise;
      }
    }

    for (const ret of returns) {
      const day = ret.createdAt.toISOString().slice(0, 10);
      const bucket = ensureDay(day);
      bucket.returnsPaise += (ret as any).totalRefundPaise ?? toPaise(ret.totalRefund || 0);
    }

    const result = Object.values(calendar)
      .map((c) => {
        const creditSalesPaise = Math.max(0, c.totalSalesPaise - (c.cashSalesPaise + c.upiSalesPaise));
        const netSalesPaise = c.totalSalesPaise - c.returnsPaise;
        return {
          date: c.date,
          cashSales: fromPaise(c.cashSalesPaise),
          upiSales: fromPaise(c.upiSalesPaise),
          creditSales: fromPaise(creditSalesPaise),
          totalSales: fromPaise(c.totalSalesPaise),
          collectionReceived: fromPaise(c.collectionReceivedPaise),
          creditRecovered: fromPaise(c.creditRecoveredPaise),
          returns: fromPaise(c.returnsPaise),
          netSales: fromPaise(netSalesPaise),
          totalSalesPaise: c.totalSalesPaise,
          netSalesPaise,
          creditSalesPaise,
          billCount: c.billCount,
        };
      })
      .sort((a, b) => b.date.localeCompare(a.date));

    res.json(result);
  } catch (err) {
    sendErpError(res, err, '[sales/calendar]');
  }
});

// ── GET /daily/:date ──────────────────────────────────────────────────────────
router.get('/daily/:date', requirePermission('sales:view'), async (req: any, res) => {
  try {
    const { date } = req.params;
    const start = new Date(`${date}T00:00:00.000Z`);
    const end = new Date(`${date}T23:59:59.999Z`);

    const invoices = await Invoice.find({ createdAt: { $gte: start, $lte: end } })
      .populate('items.productId', 'name code unit baseStockUnit category company')
      .sort({ createdAt: -1 });

    const invoiceIds = invoices.map((i) => i._id);
    const [payments, returns] = await Promise.all([
      Payment.find({ $or: [{ invoiceId: { $in: invoiceIds } }, { createdAt: { $gte: start, $lte: end } }] }),
      SaleReturn.find({ createdAt: { $gte: start, $lte: end } }),
    ]);

    const totalSalesPaise = invoices
      .filter((i) => i.status !== 'cancelled')
      .reduce((s, i) => s + ((i as any).totalAmountPaise ?? toPaise(i.totalAmount || 0)), 0);
    const totalCollectedPaise = payments.reduce((s, p) => s + ((p as any).amountPaise ?? toPaise(p.amount || 0)), 0);
    const totalReturnsPaise = returns.reduce((s, r) => s + ((r as any).totalRefundPaise ?? toPaise(r.totalRefund || 0)), 0);

    res.json({
      date,
      totalSales: fromPaise(totalSalesPaise),
      totalCollected: fromPaise(totalCollectedPaise),
      totalReturns: fromPaise(totalReturnsPaise),
      netSales: fromPaise(totalSalesPaise - totalReturnsPaise),
      totalSalesPaise,
      totalCollectedPaise,
      totalReturnsPaise,
      invoices: serializeInvoices(invoices, req.user?.role),
      payments,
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
