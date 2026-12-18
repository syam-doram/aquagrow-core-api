/**
 * Invoices Route — Shop ERP billing endpoints consolidated on billingService
 * Mounted at /api/invoices and /api/shop/invoices
 */
import express from 'express';
import { Invoice, Payment } from '../db.js';
import { authenticate, requireAnyAdmin, requirePermission } from '../middleware/auth.js';
import { serializeInvoice, serializeInvoices } from '../utils/serializer.js';
import { fromPaise, toPaise } from '../utils/money.js';
import {
  buildInvoicePrintContract,
  cancelSaleInvoice,
  createSaleInvoice,
  recordPaymentOrCreditCollection,
} from '../services/billingService.js';
import { generateInvoicePdfBuffer } from '../services/invoicePdfService.js';
import { WhatsAppService } from '../services/whatsappService.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

router.get('/summary', requirePermission('sales:view'), async (req, res) => {
  try {
    const dateStr = (req.query.date as string) || new Date().toISOString().slice(0, 10);
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const start = new Date(new Date(dateStr).getTime() - IST_OFFSET_MS);
    const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);

    const invoices = await Invoice.find({
      createdAt: { $gte: start, $lt: end },
      status: { $ne: 'cancelled' },
    });

    const totalRevenuePaise = invoices.reduce(
      (s, inv) => s + ((inv as any).totalAmountPaise ?? toPaise(inv.totalAmount || 0)),
      0
    );

    res.json({
      date: dateStr,
      invoiceCount: invoices.length,
      totalRevenue: fromPaise(totalRevenuePaise),
      totalRevenuePaise,
      paidCount: invoices.filter((i) => i.status === 'paid').length,
      draftCount: invoices.filter((i) => i.status === 'draft').length,
      finalizedCount: invoices.filter((i) => i.status === 'finalized').length,
    });
  } catch (err) {
    sendErpError(res, err, '[invoices/summary]');
  }
});

router.get('/', requirePermission('sales:view'), async (req: any, res) => {
  try {
    const filter: any = {};
    if (req.query.farmerId) filter.farmerId = req.query.farmerId;
    if (req.query.cultureId) filter.cultureId = req.query.cultureId;
    if (req.query.status) filter.status = req.query.status;
    if (req.query.date) {
      const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
      const start = new Date(new Date(req.query.date as string).getTime() - IST_OFFSET_MS);
      const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
      filter.createdAt = { $gte: start, $lt: end };
    }
    if (req.query.from || req.query.to) {
      filter.createdAt = {};
      if (req.query.from) filter.createdAt.$gte = new Date(req.query.from as string);
      if (req.query.to) filter.createdAt.$lte = new Date(req.query.to as string);
    }

    const invoices = await Invoice.find(filter)
      .populate('items.productId', 'name code unit baseStockUnit')
      .sort({ createdAt: -1 });

    const invoiceIds = invoices.map((inv) => inv._id);
    const allPayments = await Payment.find({ invoiceId: { $in: invoiceIds } }).sort({ createdAt: 1 });
    const paymentsByInvoice: Record<string, any[]> = {};
    for (const p of allPayments) {
      const key = String(p.invoiceId);
      if (!paymentsByInvoice[key]) paymentsByInvoice[key] = [];
      paymentsByInvoice[key].push(p.toObject());
    }

    const safeInvoices = serializeInvoices(invoices, req.user?.role);
    const result = safeInvoices.map((inv: any) => ({
      ...inv,
      payments: paymentsByInvoice[String(inv._id)] ?? [],
    }));

    res.json(result);
  } catch (err) {
    sendErpError(res, err, '[invoices GET]');
  }
});

router.get('/:id/print', requirePermission('sales:view'), async (req: any, res) => {
  try {
    const contract = await buildInvoicePrintContract(req.params.id, req.user?.role);
    res.json(contract);
  } catch (err) {
    sendErpError(res, err, '[invoices print GET]');
  }
});

router.get('/:id/pdf', requirePermission('sales:view'), async (req: any, res) => {
  try {
    const { buffer, filename } = await generateInvoicePdfBuffer(req.params.id);
    const disposition = req.query.download === '1' || req.query.download === 'true' ? 'attachment' : 'inline';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disposition}; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.send(buffer);
  } catch (err) {
    sendErpError(res, err, '[invoices pdf GET]');
  }
});

router.get('/:id', requirePermission('sales:view'), async (req: any, res) => {
  try {
    const invoice = await Invoice.findById(req.params.id)
      .populate('items.productId', 'name code unit baseStockUnit');
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });

    const payments = await Payment.find({ invoiceId: req.params.id }).sort({ createdAt: 1 });
    res.json({ ...serializeInvoice(invoice, req.user?.role), payments });
  } catch (err) {
    sendErpError(res, err, '[invoices GET/:id]');
  }
});

router.post('/', requirePermission('sales:create'), async (req: any, res) => {
  try {
    const {
      customerType,
      billingMode,
      farmerId,
      walkInCustomer,
      customerAcknowledgement,
      cultureId,
      pondId,
      items,
      overallDiscount,
      discountReason,
      discountApprovalId,
      whatsappOptIn,
      payment,
      idempotencyKey,
      pdfUrl,
    } = req.body;
    const { invoice, payments, _idempotent } = await createSaleInvoice({
      tenantId: req.user.tenantId || 'shop',
      customerType,
      billingMode,
      whatsappOptIn: whatsappOptIn !== undefined ? Boolean(whatsappOptIn) : undefined,
      farmerId,
      walkInCustomer,
      customerAcknowledgement,
      cultureId,
      pondId,
      items,
      overallDiscount,
      discountReason,
      discountApprovalId,
      payment,
      idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
      canOverrideDiscount: Boolean(req.userPermissions?.has('sales:discount:override')),
      userRole: req.user?.role,
      createdBy: req.user.id,
    });

    const safeInv = serializeInvoice(invoice, req.user?.role);
    if (_idempotent) {
      return res.status(200).json({
        ...safeInv,
        payments,
        _idempotent: true,
      });
    }

    let whatsappDelivery: any = { status: 'skipped_not_opted_in', configured: WhatsAppService.isConfigured() };
    try {
      whatsappDelivery = await WhatsAppService.triggerAutoInvoiceIfEligible(String(invoice._id), {
        pdfUrl,
        triggeredBy: `auto:${req.user.id}`,
      });
    } catch (waErr: any) {
      whatsappDelivery = {
        success: false,
        configured: WhatsAppService.isConfigured(),
        status: 'failed',
        failureReason: waErr?.message || 'WhatsApp dispatch failed post-sale; invoice remains completed.',
      };
    }

    res.status(201).json({
      ...safeInv,
      payments,
      whatsappDelivery,
    });
  } catch (err) {
    sendErpError(res, err, '[invoices POST]');
  }
});

router.post('/:id/payment', requirePermission('sales:create'), async (req: any, res) => {
  try {
    const { amount, amountPaise, method, financialAccountId, allocations, details, notes, idempotencyKey } = req.body;
    const result = await recordPaymentOrCreditCollection({
      tenantId: req.user.tenantId || 'shop',
      invoiceId: req.params.id,
      amount,
      amountPaise,
      method,
      financialAccountId,
      allocations,
      details,
      notes,
      idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
      createdBy: req.user.id,
    });
    const allPayments = await Payment.find({ invoiceId: req.params.id }).sort({ createdAt: 1 });
    const totalPaidPaise = allPayments.reduce(
      (s, p) => s + ((p as any).amountPaise ?? toPaise(p.amount || 0)),
      0
    );
    const { invoice: _rawInvoice, ...restResult } = result;
    res.status(result._idempotent ? 200 : 201).json({
      ...restResult,
      invoice: serializeInvoice(result.invoice, req.user?.role),
      payments: allPayments,
      totalPaid: fromPaise(totalPaidPaise),
      totalPaidPaise,
    });
  } catch (err) {
    sendErpError(res, err, '[invoices payment]');
  }
});

router.put('/:id/cancel', requireAnyAdmin, requirePermission('sales:cancel'), async (req: any, res) => {
  try {
    const invoice = await cancelSaleInvoice({
      tenantId: req.user.tenantId || 'shop',
      invoiceId: req.params.id,
      reason: req.body?.reason,
      cancelledBy: req.user.id,
    });
    res.json(serializeInvoice(invoice, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[invoices cancel]');
  }
});

export default router;
