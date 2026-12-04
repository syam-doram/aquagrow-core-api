/**
 * WhatsApp Integration Route
 * Mounted at /api/shop/whatsapp and /api/whatsapp
 */
import express from 'express';
import { Invoice } from '../db.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { WhatsAppMessage, WhatsAppAlertSetting, WhatsAppTemplate } from '../models/whatsapp.js';
import { WhatsAppService } from '../services/whatsappService.js';
import { authenticate, requireAnyAdmin, requirePermission } from '../middleware/auth.js';

const router = express.Router();
router.use(authenticate);

router.get('/logs', requireAnyAdmin, requirePermission('whatsapp:manage'), async (req, res) => {
  try {
    const filter: any = {};
    if (req.query.status)   filter.status = req.query.status;
    if (req.query.farmerId) filter.farmerId = req.query.farmerId;

    const logs = await WhatsAppMessage.find(filter)
      .sort({ createdAt: -1 })
      .limit(Number(req.query.limit) || 100);

    res.json(logs);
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
    const { enabled, daysBeforeExpiry } = req.body;
    let settings = await WhatsAppAlertSetting.findOne({ alertType: 'batch_expiry' });
    if (!settings) {
      settings = new WhatsAppAlertSetting({ alertType: 'batch_expiry' });
    }

    if (enabled != null) settings.enabled = Boolean(enabled);
    if (Array.isArray(daysBeforeExpiry)) settings.daysBeforeExpiry = daysBeforeExpiry;
    settings.updatedBy = req.user.id;
    await settings.save();

    res.json(settings);
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/invoices/:id', requirePermission('sales:create'), async (req: any, res) => {
  try {
    const invoice = await Invoice.findById(req.params.id).populate('items.productId', 'name unit');
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });

    let farmerPhone = req.body.phoneNumber;
    let farmerName = req.body.farmerName || 'Farmer';
    let creditBalance = 0;

    if (!farmerPhone) {
      const farmer = await ShopFarmer.findById(invoice.farmerId);
      if (farmer) {
        farmerPhone = farmer.phoneNumber;
        farmerName = farmer.name;
        creditBalance = farmer.totalCredit || 0;
      }
    }

    if (!farmerPhone) {
      return res.status(400).json({ error: 'Farmer phone number is required to send WhatsApp' });
    }

    const itemsSummary = invoice.items.map((it: any) => ({
      name: it.productId?.name || 'Item',
      quantity: it.quantity,
      unit: it.productId?.unit || 'units',
      total: it.total,
    }));

    const result = await WhatsAppService.sendInvoiceNotification({
      farmerId: invoice.farmerId,
      phoneNumber: farmerPhone,
      farmerName,
      invoiceId: invoice._id.toString(),
      totalAmount: invoice.totalAmount,
      items: itemsSummary,
      creditBalance,
    });

    res.json(result);
  } catch (e: any) {
    console.error('[whatsapp invoice send]', e);
    res.status(500).json({ error: 'Server error: ' + e.message });
  }
});

router.get('/messages', requireAnyAdmin, requirePermission('whatsapp:manage'), async (req, res) => {
  try {
    const filter: any = {};
    if (req.query.status)   filter.status = req.query.status;
    if (req.query.farmerId) filter.farmerId = req.query.farmerId;
    const logs = await WhatsAppMessage.find(filter)
      .sort({ createdAt: -1 })
      .limit(Number(req.query.limit) || 100);
    res.json(logs);
  } catch { res.status(500).json({ error: 'Server error' }); }
});

router.post('/retry/:id', requireAnyAdmin, requirePermission('whatsapp:manage'), async (req: any, res) => {
  try {
    const msg = await WhatsAppMessage.findById(req.params.id);
    if (!msg) return res.status(404).json({ error: 'Message not found' });
    msg.status = 'pending';
    msg.retryCount = (msg.retryCount || 0) + 1;
    msg.updatedAt = new Date();
    await msg.save();
    res.json({ success: true, message: 'Queued for retry' });
  } catch { res.status(500).json({ error: 'Server error' }); }
});

router.get('/templates', requireAnyAdmin, requirePermission('whatsapp:manage'), async (_req, res) => {
  try {
    const templates = await WhatsAppTemplate.find().sort({ createdAt: -1 });
    res.json(templates);
  } catch { res.status(500).json({ error: 'Server error' }); }
});

router.post('/templates', requireAnyAdmin, requirePermission('whatsapp:manage'), async (req: any, res) => {
  try {
    const { name, content, type, isActive } = req.body;
    if (!name || !content) return res.status(400).json({ error: 'name and content are required' });
    const tmpl = new WhatsAppTemplate({
      name: String(name).trim(),
      content: String(content),
      type: type ? String(type).trim() : undefined,
      isActive: isActive !== undefined ? Boolean(isActive) : true,
    });
    await tmpl.save();
    res.status(201).json(tmpl);
  } catch (e: any) {
    if (e.code === 11000) return res.status(409).json({ error: 'Template name already exists' });
    res.status(500).json({ error: 'Server error' });
  }
});

router.put('/templates/:id', requireAnyAdmin, requirePermission('whatsapp:manage'), async (req: any, res) => {
  try {
    const { name, content, type, isActive } = req.body;
    const updates: Record<string, any> = {};
    if (name !== undefined) updates.name = String(name).trim();
    if (content !== undefined) updates.content = String(content);
    if (type !== undefined) updates.type = String(type).trim();
    if (isActive !== undefined) updates.isActive = Boolean(isActive);

    const tmpl = await WhatsAppTemplate.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );
    if (!tmpl) return res.status(404).json({ error: 'Template not found' });
    res.json(tmpl);
  } catch { res.status(500).json({ error: 'Server error' }); }
});

router.delete('/templates/:id', requireAnyAdmin, requirePermission('whatsapp:manage'), async (req, res) => {
  try {
    const tmpl = await WhatsAppTemplate.findByIdAndDelete(req.params.id);
    if (!tmpl) return res.status(404).json({ error: 'Template not found' });
    res.status(204).send();
  } catch { res.status(500).json({ error: 'Server error' }); }
});

router.get('/config', requireAnyAdmin, requirePermission('whatsapp:manage'), async (_req, res) => {
  try {
    const configured = Boolean(
      (process.env.WHATSAPP_API_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID) ||
      process.env.WHATSAPP_API_KEY ||
      process.env.TWILIO_SID ||
      process.env.WA_TOKEN
    );
    res.json({ configured, provider: configured ? 'configured' : 'not_configured' });
  } catch { res.status(500).json({ error: 'Server error' }); }
});

router.get('/stats', requireAnyAdmin, requirePermission('whatsapp:manage'), async (_req, res) => {
  try {
    const [total, delivered, failed, pending] = await Promise.all([
      WhatsAppMessage.countDocuments({}),
      WhatsAppMessage.countDocuments({ status: 'delivered' }),
      WhatsAppMessage.countDocuments({ status: 'failed' }),
      WhatsAppMessage.countDocuments({ status: 'pending' }),
    ]);
    res.json({ total, delivered, failed, pending, deliveryRate: total > 0 ? Math.round((delivered / total) * 100) : 0 });
  } catch { res.status(500).json({ error: 'Server error' }); }
});

router.get('/alert-settings', requireAnyAdmin, requirePermission('whatsapp:manage'), async (_req, res) => {
  try {
    const settings = await WhatsAppService.getAlertSettings();
    res.json(settings);
  } catch { res.status(500).json({ error: 'Server error' }); }
});

router.put('/alert-settings', requireAnyAdmin, requirePermission('whatsapp:manage'), async (req: any, res) => {
  try {
    const { enabled, daysBeforeExpiry } = req.body;
    let settings = await WhatsAppAlertSetting.findOne({ alertType: 'batch_expiry' });
    if (!settings) settings = new WhatsAppAlertSetting({ alertType: 'batch_expiry' });
    if (enabled != null) settings.enabled = Boolean(enabled);
    if (Array.isArray(daysBeforeExpiry)) settings.daysBeforeExpiry = daysBeforeExpiry;
    settings.updatedBy = req.user.id;
    await settings.save();
    res.json(settings);
  } catch { res.status(500).json({ error: 'Server error' }); }
});

// ── POST /prepare/invoice/:id — stable non-sending WhatsApp invoice share contract ─
router.post('/prepare/invoice/:id', requirePermission('sales:create'), async (req: any, res) => {
  try {
    const invoice: any = await Invoice.findById(req.params.id)
      .populate('items.productId', 'name unit baseStockUnit usageInstructions')
      .lean();
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });

    let farmerName = invoice.walkInCustomer?.name || req.body?.farmerName || 'Customer';
    let phoneNumber = invoice.walkInCustomer?.phoneNumber || req.body?.phoneNumber || '';
    let outstandingPaise = 0;

    if (invoice.farmerId && invoice.farmerId !== 'WALK_IN') {
      const farmer: any = await ShopFarmer.findById(invoice.farmerId).select('name phoneNumber totalCreditPaise totalCredit').lean();
      if (farmer) {
        farmerName = farmer.name;
        phoneNumber = phoneNumber || farmer.phoneNumber;
        outstandingPaise = farmer.totalCreditPaise ?? Math.round((farmer.totalCredit || 0) * 100);
      }
    }

    const totalRupees = Number((invoice.totalAmountPaise != null ? invoice.totalAmountPaise / 100 : invoice.totalAmount) || 0);
    const itemsLines = (invoice.items || [])
      .map((it: any) => `- ${it.productName || it.productId?.name}: ${it.quantity} ${it.unit || 'unit'} = Rs.${Number((it.totalPaise ?? 0) / 100)}`)
      .join('\n');

    res.json({
      channel: 'whatsapp',
      dispatchMode: 'PREPARED_NO_SEND',
      messageType: 'invoice',
      invoiceId: invoice._id,
      invoiceNumber: invoice.invoiceNumber,
      recipient: { farmerId: invoice.farmerId, farmerName, phoneNumber },
      outstandingCreditPaise: outstandingPaise,
      messageText: `*KAKATIYA AQUA NEEDS*\nInvoice: ${invoice.invoiceNumber}\nCustomer: ${farmerName}\nTotal: Rs.${totalRupees}\nPaid: Rs.${Number((invoice.paidAmountPaise ?? 0) / 100)}\nCredit Due: Rs.${Number((invoice.creditAmountPaise ?? 0) / 100)}\n\nItems:\n${itemsLines}`,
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
      const f: any = await ShopFarmer.findById(farmerId).select('name phoneNumber').lean();
      if (f) {
        name = f.name;
        phone = phone || f.phoneNumber;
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
      .select('name farmerCode phoneNumber totalCreditPaise totalCredit creditLimitPaise creditStatus creditDueDays')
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
        phoneNumber: f.phoneNumber,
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
