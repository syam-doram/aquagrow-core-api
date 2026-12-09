/**
 * WhatsApp Integration Route
 * Mounted at /api/shop/whatsapp, /api/whatsapp, and /api/v1/shop/whatsapp
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import mongoose from 'mongoose';
import { Invoice } from '../db.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import {
  WhatsAppAlertSetting,
  WhatsAppMessage,
  WhatsAppTemplate,
  WhatsAppWebhookEvent,
} from '../models/whatsapp.js';
import { buildInvoiceShareText, WhatsAppService } from '../services/whatsappService.js';
import { authenticate, requireAnyAdmin, requirePermission, requireSuperAdmin } from '../middleware/auth.js';
import { logAudit } from '../utils/auditLog.js';

const router = express.Router();
router.use(authenticate);

const sandboxTestLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 5,
  skip: () => process.env.NODE_ENV === 'test',
  message: { error: 'Rate limit exceeded for WhatsApp Sandbox test messages. Please wait 10 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

async function resolveGlobalSettingsAuditObjectId(): Promise<mongoose.Types.ObjectId> {
  const doc: any = await WhatsAppAlertSetting.findOne({ alertType: 'whatsapp_global' }).select('_id').lean();
  if (doc?._id && mongoose.Types.ObjectId.isValid(String(doc._id))) {
    return new mongoose.Types.ObjectId(String(doc._id));
  }
  return new mongoose.Types.ObjectId();
}

function serializeMessageForDashboard(msg: any, farmerNameMap: Map<string, string>) {
  const resolvedName =
    msg.farmerName ||
    (msg.farmerId && farmerNameMap.get(String(msg.farmerId))) ||
    (msg.farmerId === 'WALK_IN' ? 'Walk-in Customer' : msg.farmerId || 'Customer');
  return {
    ...msg,
    farmerName: resolvedName,
    phone: msg.phoneNumber || '',
    templateName: msg.templateName || msg.messageType || 'invoice',
    canRetrySafely: msg.canRetrySafely !== false && !msg.ambiguousFailure,
  };
}

async function queryMessagesWithFarmerNames(query: any) {
  const filter: any = {};
  if (query.status) filter.status = query.status;
  if (query.from || query.to) {
    filter.createdAt = {};
    if (query.from) filter.createdAt.$gte = new Date(String(query.from));
    if (query.to) {
      const end = new Date(String(query.to));
      end.setHours(23, 59, 59, 999);
      filter.createdAt.$lte = end;
    }
  }
  if (query.farmerId) {
    const q = String(query.farmerId).trim();
    filter.$or = [
      { farmerId: q },
      { farmerName: { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } },
      { invoiceNumber: { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } },
      { phoneNumber: { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } },
    ];
  }

  const logs = await WhatsAppMessage.find(filter)
    .sort({ createdAt: -1 })
    .limit(Math.min(200, Number(query.limit) || 100))
    .lean();

  const fIds = [...new Set(logs.map((l: any) => l.farmerId).filter((id: string) => id && id !== 'WALK_IN' && /^[a-f0-9]{24}$/i.test(id)))];
  const farmers = fIds.length ? await ShopFarmer.find({ _id: { $in: fIds } }).select('name').lean() : [];
  const nameMap = new Map<string, string>((farmers as any[]).map((f) => [String(f._id), f.name]));

  return logs.map((m: any) => serializeMessageForDashboard(m, nameMap));
}

router.get('/logs', requireAnyAdmin, requirePermission('whatsapp:manage'), async (req, res) => {
  try {
    res.json(await queryMessagesWithFarmerNames(req.query));
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/messages', requireAnyAdmin, requirePermission('whatsapp:manage'), async (req, res) => {
  try {
    res.json(await queryMessagesWithFarmerNames(req.query));
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/webhook-events', requireAnyAdmin, requirePermission('whatsapp:manage'), async (req, res) => {
  try {
    const limit = Math.min(100, Number(req.query.limit) || 30);
    const events = await WhatsAppWebhookEvent.find().sort({ createdAt: -1 }).limit(limit).lean();
    res.json(events);
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/settings', requireAnyAdmin, requirePermission('whatsapp:manage'), async (_req, res) => {
  try {
    const [settings, configSummary] = await Promise.all([
      WhatsAppService.getGlobalAutomationSettings(),
      WhatsAppService.getSafeConfigSummaryWithDbState(),
    ]);
    res.json({
      ...settings,
      configSummary,
    });
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.put('/settings', requireAnyAdmin, requirePermission('whatsapp:manage'), async (req: any, res) => {
  try {
    const before = await WhatsAppService.getGlobalAutomationSettings();
    const updated = await WhatsAppService.updateGlobalAutomationSettings(req.body, String(req.user.id));

    const documentId = await resolveGlobalSettingsAuditObjectId();
    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'WHATSAPP_SETTINGS_UPDATE',
      userId: String(req.user.id),
      collection: 'whatsappalertsettings',
      documentId,
      before,
      after: updated,
    });

    res.json({
      ...updated,
      configSummary: await WhatsAppService.getSafeConfigSummaryWithDbState(),
    });
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/settings/expiry-alerts', requireAnyAdmin, requirePermission('whatsapp:manage'), async (_req, res) => {
  try {
    const settings = await WhatsAppService.getAlertSettings();
    res.json(settings);
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.put('/settings/expiry-alerts', requireAnyAdmin, requirePermission('whatsapp:manage'), async (req: any, res) => {
  try {
    const updated = await WhatsAppService.updateGlobalAutomationSettings(
      {
        expiryAlerts: {
          enabled: req.body?.enabled,
          days: {
            d30: Array.isArray(req.body?.daysBeforeExpiry) ? req.body.daysBeforeExpiry.includes(30) : false,
            d15: Array.isArray(req.body?.daysBeforeExpiry) ? req.body.daysBeforeExpiry.includes(15) : false,
            d7: Array.isArray(req.body?.daysBeforeExpiry) ? req.body.daysBeforeExpiry.includes(7) : false,
          },
          sendTime: req.body?.sendTime || '09:00',
        },
      },
      String(req.user.id)
    );
    res.json(updated.expiryAlerts);
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/alert-settings', requireAnyAdmin, requirePermission('whatsapp:manage'), async (_req, res) => {
  try {
    const settings = await WhatsAppService.getGlobalAutomationSettings();
    res.json(settings);
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.put('/alert-settings', requireAnyAdmin, requirePermission('whatsapp:manage'), async (req: any, res) => {
  try {
    const before = await WhatsAppService.getGlobalAutomationSettings();
    const updated = await WhatsAppService.updateGlobalAutomationSettings(req.body, String(req.user.id));

    const documentId = await resolveGlobalSettingsAuditObjectId();
    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'WHATSAPP_ALERT_SETTINGS_UPDATE',
      userId: String(req.user.id),
      collection: 'whatsappalertsettings',
      documentId,
      before,
      after: updated,
    });

    res.json(updated);
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/invoices/:id/history', requirePermission('sales:view'), async (req: any, res) => {
  try {
    const history = await WhatsAppService.getInvoiceDeliveryHistory(req.params.id);
    res.json(history);
  } catch (e: any) {
    res.status(500).json({ error: e.message || 'Server error' });
  }
});

router.post('/invoices/:id', requirePermission('sales:create'), async (req: any, res) => {
  try {
    const result = await WhatsAppService.sendInvoiceById(req.params.id, {
      phoneNumber: req.body?.phoneNumber,
      farmerName: req.body?.farmerName,
      pdfUrl: req.body?.pdfUrl,
      confirmAmbiguousOverride: Boolean(req.body?.confirmAmbiguousOverride && req.user?.userType === 'admin'),
      triggeredBy: req.user?.id || 'staff',
    });
    res.json(result);
  } catch (e: any) {
    if (e?.message === 'Invoice not found') return res.status(404).json({ error: 'Invoice not found' });
    console.error('[whatsapp invoice send]', e);
    res.status(500).json({ error: 'Server error: ' + e.message });
  }
});

router.post('/invoices/:id/retry', requirePermission('sales:create'), async (req: any, res) => {
  try {
    const allowOverride = Boolean(req.body?.confirmAmbiguousOverride && (req.userPermissions?.has('whatsapp:manage') || req.user?.userType === 'admin'));
    const existing: any = await WhatsAppMessage.findOne(
      req.body?.messageId ? { _id: req.body.messageId } : { referenceId: req.params.id, messageType: 'invoice' }
    )
      .sort({ createdAt: -1 })
      .lean();
    if (existing && (existing.ambiguousFailure || existing.status === 'ambiguous_review_required') && !allowOverride) {
      return res.status(409).json({
        error: 'Previous Meta API attempt had an ambiguous outcome and may have already been accepted. Verify delivery before overriding.',
        code: 'AMBIGUOUS_SEND_LOCKED',
        status: existing.status,
      });
    }

    const result = await WhatsAppService.retryInvoiceMessage(req.params.id, {
      messageId: req.body?.messageId,
      confirmAmbiguousOverride: allowOverride,
      triggeredBy: req.user?.id || 'staff',
    });
    res.json(result);
  } catch (e: any) {
    console.error('[whatsapp invoice retry]', e);
    res.status(500).json({ error: 'Server error: ' + e.message });
  }
});

router.post('/retry/:id', requireAnyAdmin, requirePermission('whatsapp:manage'), async (req: any, res) => {
  try {
    const msg: any = await WhatsAppMessage.findById(req.params.id).lean();
    if (!msg) return res.status(404).json({ error: 'Message not found' });

    if (['sent', 'delivered', 'read'].includes(msg.status)) {
      return res.status(409).json({ error: `Message already ${msg.status}; duplicate retry prevented.`, code: 'ALREADY_SENT' });
    }
    const allowOverride = Boolean(req.body?.confirmAmbiguousOverride);
    if ((msg.ambiguousFailure || msg.status === 'ambiguous_review_required') && !allowOverride) {
      return res.status(409).json({
        error: 'Previous Meta API attempt had an ambiguous outcome. Pass confirmAmbiguousOverride after verifying delivery.',
        code: 'AMBIGUOUS_SEND_LOCKED',
      });
    }

    if (msg.messageType === 'invoice' && msg.referenceId) {
      const result = await WhatsAppService.retryInvoiceMessage(String(msg.referenceId), {
        messageId: String(msg._id),
        confirmAmbiguousOverride: allowOverride,
        triggeredBy: String(req.user.id),
      });
      return res.json(result);
    }

    const updated = await WhatsAppMessage.findByIdAndUpdate(
      req.params.id,
      { $set: { status: 'queued' }, $inc: { retryCount: 1 } },
      { new: true }
    );
    res.json({ success: true, message: 'Queued for retry', item: updated });
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/templates', requireAnyAdmin, requirePermission('whatsapp:manage'), async (_req, res) => {
  try {
    const templates = await WhatsAppTemplate.find().sort({ createdAt: -1 }).lean();
    res.json(
      templates.map((t: any) => ({
        ...t,
        body: t.content || '',
        status: t.isActive !== false ? 'active' : 'inactive',
      }))
    );
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/templates', requireAnyAdmin, requirePermission('whatsapp:manage'), async (req: any, res) => {
  try {
    const { name, content, body, type, language, category, headerFormat, metaApprovalStatus, isActive } = req.body;
    const finalContent = content ?? body;
    if (!name || !finalContent) return res.status(400).json({ error: 'name and content are required' });
    const allowedManualApproval = ['local_draft', 'pending', 'rejected'].includes(String(metaApprovalStatus || ''))
      ? metaApprovalStatus
      : 'local_draft';
    const tmpl = new WhatsAppTemplate({
      name: String(name).trim(),
      content: String(finalContent),
      type: type ? String(type).trim() : 'invoice',
      language: language ? String(language).trim() : 'en',
      category: category || 'UTILITY',
      headerFormat: headerFormat || 'DOCUMENT',
      metaApprovalStatus: allowedManualApproval,
      isActive: isActive !== undefined ? Boolean(isActive) : true,
    });
    await tmpl.save();
    res.status(201).json({ ...tmpl.toObject(), body: tmpl.content, status: tmpl.isActive ? 'active' : 'inactive' });
  } catch (e: any) {
    if (e.code === 11000) return res.status(409).json({ error: 'Template name already exists' });
    res.status(500).json({ error: 'Server error' });
  }
});

router.put('/templates/:id', requireAnyAdmin, requirePermission('whatsapp:manage'), async (req: any, res) => {
  try {
    const { name, content, body, type, language, category, headerFormat, metaApprovalStatus, isActive } = req.body;
    const updates: Record<string, any> = {};
    if (name !== undefined) updates.name = String(name).trim();
    if (content !== undefined || body !== undefined) updates.content = String(content ?? body);
    if (type !== undefined) updates.type = String(type).trim();
    if (language !== undefined) updates.language = String(language).trim();
    if (category !== undefined) updates.category = category;
    if (headerFormat !== undefined) updates.headerFormat = headerFormat;
    if (metaApprovalStatus !== undefined && ['local_draft', 'pending', 'rejected'].includes(String(metaApprovalStatus))) {
      updates.metaApprovalStatus = metaApprovalStatus;
    }
    if (isActive !== undefined) updates.isActive = Boolean(isActive);

    const tmpl = await WhatsAppTemplate.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );
    if (!tmpl) return res.status(404).json({ error: 'Template not found' });
    res.json({ ...tmpl.toObject(), body: tmpl.content, status: tmpl.isActive ? 'active' : 'inactive' });
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.delete('/templates/:id', requireAnyAdmin, requirePermission('whatsapp:manage'), async (req, res) => {
  try {
    const tmpl = await WhatsAppTemplate.findByIdAndDelete(req.params.id);
    if (!tmpl) return res.status(404).json({ error: 'Template not found' });
    res.status(204).send();
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/config', requireAnyAdmin, requirePermission('whatsapp:manage'), async (_req, res) => {
  try {
    res.json(await WhatsAppService.getSafeConfigSummaryWithDbState());
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

// ── Live Meta Cloud API Diagnostics (Super Admin + whatsapp:manage only) ───────
router.get('/meta/diagnostics', requireSuperAdmin, requirePermission('whatsapp:manage'), async (req: any, res) => {
  try {
    const templateName = req.query?.templateName ? String(req.query.templateName) : undefined;
    const result = await WhatsAppService.runMetaDiagnostics({
      templateName,
      updatedBy: String(req.user.id),
    });
    const documentId = await resolveGlobalSettingsAuditObjectId();
    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'WHATSAPP_META_DIAGNOSTICS',
      userId: String(req.user.id),
      collection: 'whatsappalertsettings',
      documentId,
      before: null,
      after: {
        overallStatus: result.overallStatus,
        checkedAt: result.checkedAt,
        templateStatus: result.checks?.template?.status,
      },
    }).catch(() => {});
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Meta diagnostics failed' });
  }
});

// ── Isolated Sandbox Test Message Send (Super Admin + whatsapp:manage only) ───
router.post(
  '/meta/sandbox-test',
  requireSuperAdmin,
  requirePermission('whatsapp:manage'),
  sandboxTestLimiter,
  async (req: any, res) => {
    try {
      const result = await WhatsAppService.sendSandboxTestTemplate({
        recipient: req.body?.recipient,
        templateName: req.body?.templateName,
        templateLanguage: req.body?.templateLanguage,
        confirmSandboxSend: Boolean(req.body?.confirmSandboxSend),
        idempotencyKey: req.body?.idempotencyKey || req.headers['idempotency-key'],
        triggeredBy: String(req.user.id),
      });

      const docId =
        result?.logId && mongoose.Types.ObjectId.isValid(String(result.logId))
          ? new mongoose.Types.ObjectId(String(result.logId))
          : new mongoose.Types.ObjectId();

      await logAudit({
        tenantId: req.user.tenantId || 'shop',
        action: 'WHATSAPP_SANDBOX_TEST_SEND',
        userId: String(req.user.id),
        collection: 'whatsappmessages',
        documentId: docId,
        before: null,
        after: {
          status: result.status,
          templateName: result.templateName,
          providerMessageId: result.providerMessageId,
          duplicatePrevented: result.duplicatePrevented,
        },
      }).catch(() => {});

      res.json(result);
    } catch (e: any) {
      const codeNum = Number(e?.statusCode) || 500;
      res.status(codeNum).json({
        error: e?.message || 'Sandbox test send failed',
        code: e?.code,
        metaErrorCode: e?.metaErrorCode,
        actionableHint: e?.actionableHint,
      });
    }
  }
);

router.get('/stats', requireAnyAdmin, requirePermission('whatsapp:manage'), async (_req, res) => {
  try {
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);

    const [total, sent, delivered, read, failed, ambiguous, pending, sentThisMonth] = await Promise.all([
      WhatsAppMessage.countDocuments({}),
      WhatsAppMessage.countDocuments({ status: 'sent' }),
      WhatsAppMessage.countDocuments({ status: 'delivered' }),
      WhatsAppMessage.countDocuments({ status: 'read' }),
      WhatsAppMessage.countDocuments({ status: 'failed' }),
      WhatsAppMessage.countDocuments({ status: 'ambiguous_review_required' }),
      WhatsAppMessage.countDocuments({ status: { $in: ['queued', 'dispatching', 'pending'] } }),
      WhatsAppMessage.countDocuments({ createdAt: { $gte: monthStart }, status: { $in: ['sent', 'delivered', 'read'] } }),
    ]);
    const deliveredOrRead = delivered + read;
    const totalAttempted = sent + deliveredOrRead + failed + ambiguous;
    const deliveryRate = totalAttempted > 0 ? Math.round(((sent + deliveredOrRead) / totalAttempted) * 1000) / 10 : 0;

    res.json({
      total,
      sent,
      delivered: deliveredOrRead,
      read,
      failed,
      ambiguous,
      pending,
      totalSentThisMonth: sentThisMonth,
      failedMessages: failed + ambiguous,
      deliveryRate,
    });
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

// ── POST /prepare/invoice/:id — stable non-sending WhatsApp invoice share contract ─
router.post('/prepare/invoice/:id', requirePermission('sales:create'), async (req: any, res) => {
  try {
    const invoice: any = await Invoice.findById(req.params.id)
      .populate('items.productId', 'name unit baseStockUnit usageInstructions')
      .lean();
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });

    let farmerName = invoice.walkInCustomer?.name || req.body?.farmerName || 'Customer';
    let phoneNumber = invoice.walkInCustomer?.whatsappNumber || invoice.walkInCustomer?.phoneNumber || req.body?.phoneNumber || '';
    let outstandingPaise = 0;

    if (invoice.farmerId && invoice.farmerId !== 'WALK_IN') {
      const farmer: any = await ShopFarmer.findById(invoice.farmerId)
        .select('name phoneNumber whatsappNumber totalCreditPaise totalCredit')
        .lean();
      if (farmer) {
        farmerName = invoice.farmerSnapshot?.name || farmer.name;
        phoneNumber = phoneNumber || farmer.whatsappNumber || farmer.phoneNumber || '';
        outstandingPaise = farmer.totalCreditPaise ?? Math.round((farmer.totalCredit || 0) * 100);
      }
    }

    const totalRupees = Number((invoice.totalAmountPaise != null ? invoice.totalAmountPaise / 100 : invoice.totalAmount) || 0);
    const items = (invoice.items || []).map((it: any) => ({
      name: it.productName || it.productId?.name || 'Item',
      quantity: it.quantity,
      unit: it.unit || it.productId?.baseStockUnit || 'unit',
      total: Number((it.totalPaise ?? 0) / 100) || Number(it.total || 0),
      discount: Number((it.discountAmountPaise ?? 0) / 100),
    }));
    const usageInstructions = (invoice.items || [])
      .map((it: any) => {
        const u = it.usageInstructions || it.productId?.usageInstructions;
        if (!u) return null;
        return {
          productName: it.productName || it.productId?.name || 'Item',
          dosage: u.dosage,
          timing: u.timing,
          applicationMethod: u.applicationMethod,
          precautions: u.precautions,
        };
      })
      .filter(Boolean);

    const messageText = buildInvoiceShareText({
      invoiceNumber: invoice.invoiceNumber,
      invoiceId: String(invoice._id),
      customerName: farmerName,
      originalSubtotal: invoice.originalSubtotalPaise != null ? invoice.originalSubtotalPaise / 100 : undefined,
      discountTotal: invoice.discountTotalPaise != null ? invoice.discountTotalPaise / 100 : undefined,
      taxableTotal: invoice.subtotalPaise != null ? invoice.subtotalPaise / 100 : undefined,
      gstTotal: invoice.gstTotalPaise != null ? invoice.gstTotalPaise / 100 : undefined,
      totalAmount: totalRupees,
      paidAmount: Number((invoice.paidAmountPaise ?? 0) / 100),
      creditAmount: Number((invoice.creditAmountPaise ?? 0) / 100),
      creditBalance: invoice.farmerId !== 'WALK_IN' ? outstandingPaise / 100 : undefined,
      items,
      usageInstructions,
      pdfUrl: req.body?.pdfUrl,
    });
    const cleanDigits = String(phoneNumber || '').replace(/\D/g, '');
    const waDigits = cleanDigits.length === 10 ? `91${cleanDigits}` : cleanDigits;

    res.json({
      channel: 'whatsapp',
      dispatchMode: 'PREPARED_NO_SEND',
      messageType: 'invoice',
      invoiceId: invoice._id,
      invoiceNumber: invoice.invoiceNumber,
      recipient: { farmerId: invoice.farmerId, farmerName, phoneNumber },
      outstandingCreditPaise: outstandingPaise,
      usageInstructionsIncluded: usageInstructions.length > 0,
      messageText,
      waMeUrl: waDigits ? `https://wa.me/${waDigits}?text=${encodeURIComponent(messageText)}` : `https://wa.me/?text=${encodeURIComponent(messageText)}`,
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message || 'Server error' });
  }
});

// ── POST /prepare/thank-you — stable non-sending Thank-You SMS/WhatsApp payload ─
router.post('/prepare/thank-you', requirePermission('sales:create'), async (req: any, res) => {
  try {
    const { farmerId, invoiceId, phoneNumber, farmerName, amountPaid } = req.body;
    let name = farmerName || 'Customer';
    let phone = phoneNumber || '';
    let invoiceNumber = '';
    let paidRs = Number(amountPaid || 0);

    if (invoiceId) {
      const inv: any = await Invoice.findById(invoiceId).lean();
      if (inv) {
        invoiceNumber = inv.invoiceNumber || '';
        if (!paidRs) paidRs = Number((inv.paidAmountPaise ?? 0) / 100);
        if (inv.walkInCustomer) {
          name = inv.walkInCustomer.name || name;
          phone = phone || inv.walkInCustomer.phoneNumber || '';
        }
      }
    }
    if (farmerId && farmerId !== 'WALK_IN') {
      const f: any = await ShopFarmer.findById(farmerId).select('name phoneNumber whatsappNumber').lean();
      if (f) {
        name = f.name;
        phone = phone || f.whatsappNumber || f.phoneNumber;
      }
    }

    res.json({
      channel: 'sms_and_whatsapp',
      dispatchMode: 'PREPARED_NO_SEND',
      messageType: 'thank_you',
      recipient: { farmerId: farmerId || null, farmerName: name, phoneNumber: phone },
      smsText: `Thank you ${name} for visiting Kakatiya Aqua Needs!${invoiceNumber ? ` Bill ${invoiceNumber}` : ''} Amount Rs.${paidRs}.`,
      whatsappText: `Namaste *${name}*, thank you for shopping at *Kakatiya Aqua Needs*!${invoiceNumber ? `\nBill: ${invoiceNumber}` : ''}\nReceived: Rs.${paidRs}.`,
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message || 'Server error' });
  }
});

// ── POST /prepare/credit-reminder — stable non-sending credit reminder payload ─
router.post('/prepare/credit-reminder', requireAnyAdmin, requirePermission('whatsapp:manage'), async (req: any, res) => {
  try {
    const { farmerId } = req.body;
    if (!farmerId) return res.status(400).json({ error: 'farmerId is required' });
    const f: any = await ShopFarmer.findById(farmerId)
      .select('name farmerCode phoneNumber whatsappNumber totalCreditPaise totalCredit creditLimitPaise creditStatus creditDueDays')
      .lean();
    if (!f) return res.status(404).json({ error: 'Farmer not found' });

    const outP = f.totalCreditPaise ?? Math.round((f.totalCredit || 0) * 100);
    const outRs = outP / 100;
    res.json({
      channel: 'whatsapp_and_sms',
      dispatchMode: 'PREPARED_NO_SEND',
      messageType: 'payment_reminder',
      recipient: {
        farmerId: f._id,
        farmerCode: f.farmerCode,
        farmerName: f.name,
        phoneNumber: f.whatsappNumber || f.phoneNumber,
      },
      outstandingCreditPaise: outP,
      creditDueDays: f.creditDueDays ?? 30,
      smsText: `Reminder from Kakatiya Aqua Needs: ${f.name}, your outstanding balance is Rs.${outRs}. Kindly settle at your convenience.`,
      whatsappText: `Namaste *${f.name}* (${f.farmerCode || ''}), gentle payment reminder from *Kakatiya Aqua Needs*.\nOutstanding Balance: *Rs.${outRs}*.\nThank you!`,
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message || 'Server error' });
  }
});

export default router;
