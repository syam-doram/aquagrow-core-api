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

export default router;
