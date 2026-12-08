/**
 * WhatsApp Business API Provider Abstraction
 * ─────────────────────────────────────────────────────────────────────────────
 * Safe provider service for invoice delivery and expiry alerts.
 * If credentials are not configured, it records message logs with status 'unconfigured'
 * without throwing or blocking operations.
 */
import { Invoice } from '../db.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { WhatsAppMessage, WhatsAppAlertSetting } from '../models/whatsapp.js';
import { fromPaise } from '../utils/money.js';

export interface SendInvoiceMessageParams {
  farmerId: string;
  phoneNumber: string;
  farmerName: string;
  invoiceId: string;
  invoiceNumber?: string;
  originalSubtotal?: number;
  discountTotal?: number;
  taxableTotal?: number;
  gstTotal?: number;
  totalAmount: number;
  paidAmount?: number;
  creditAmount?: number;
  items: Array<{ name: string; quantity: number; unit?: string; total: number; discount?: number }>;
  usageInstructions?: Array<{ productName: string; dosage?: string; timing?: string; applicationMethod?: string; precautions?: string }>;
  pdfUrl?: string;
  creditBalance?: number;
  triggeredBy?: string;
}

function formatWaPhone(rawPhone?: string): string {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `91${digits}`;
  return digits;
}

export function buildInvoiceShareText(params: {
  invoiceNumber?: string;
  invoiceId: string;
  customerName: string;
  dateLabel?: string;
  originalSubtotal?: number;
  discountTotal?: number;
  taxableTotal?: number;
  gstTotal?: number;
  totalAmount: number;
  paidAmount?: number;
  creditAmount?: number;
  creditBalance?: number;
  items: Array<{ name: string; quantity: number; unit?: string; total: number; discount?: number }>;
  usageInstructions?: Array<{ productName: string; dosage?: string; timing?: string; applicationMethod?: string; precautions?: string }>;
  pdfUrl?: string;
}) {
  const itemsSummary = (params.items || [])
    .map(
      (i) =>
        `• ${i.name}: ${i.quantity} ${i.unit || 'units'} = ₹${Number(i.total || 0).toFixed(2)}${i.discount && i.discount > 0 ? ` (Disc ₹${Number(i.discount).toFixed(2)})` : ''}`
    )
    .join('\n');

  const realDosage = (params.usageInstructions || []).filter(
    (u) => u.dosage || u.timing || u.applicationMethod || u.precautions
  );
  const usageBlock = realDosage.length
    ? '\n\n*Usage Instructions (Approved Master):*\n' +
      realDosage
        .map((u) => {
          const parts = [
            u.dosage ? `Dosage: ${u.dosage}` : '',
            u.timing ? `Timing: ${u.timing}` : '',
            u.applicationMethod ? `Method: ${u.applicationMethod}` : '',
            u.precautions ? `Precautions: ${u.precautions}` : '',
          ].filter(Boolean);
          return `- *${u.productName}*: ${parts.join(' | ')}`;
        })
        .join('\n')
    : '';

  const discountLine =
    params.discountTotal && params.discountTotal > 0
      ? `\nOriginal Subtotal: ₹${Number(params.originalSubtotal ?? (params.totalAmount + params.discountTotal)).toFixed(2)}\nDiscount Applied: -₹${Number(params.discountTotal).toFixed(2)}`
      : '';
  const gstLine =
    params.gstTotal && params.gstTotal > 0 && params.taxableTotal != null
      ? `\nTaxable Value: ₹${Number(params.taxableTotal).toFixed(2)} | GST: ₹${Number(params.gstTotal).toFixed(2)}`
      : '';

  return `*KAKATIYA AQUA NEEDS*
Invoice: ${params.invoiceNumber || params.invoiceId}${params.dateLabel ? `\nDate: ${params.dateLabel}` : ''}
Customer: ${params.customerName}${discountLine}${gstLine}
Net Payable: ₹${Number(params.totalAmount || 0).toFixed(2)}${params.paidAmount != null ? `\nPaid: ₹${Number(params.paidAmount).toFixed(2)}` : ''}${params.creditAmount != null && params.creditAmount > 0 ? `\nBill Credit: ₹${Number(params.creditAmount).toFixed(2)}` : ''}${params.creditBalance != null ? `\nTotal Outstanding: ₹${Number(params.creditBalance).toFixed(2)}` : ''}

*Items:*
${itemsSummary}${usageBlock}${params.pdfUrl ? `\n\nInvoice PDF / Print Link: ${params.pdfUrl}` : ''}
Thank you for choosing KAKATIYA AQUA NEEDS!`;
}

export class WhatsAppService {
  static isConfigured(): boolean {
    return Boolean(process.env.WHATSAPP_API_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);
  }

  private static async dispatchAttempt(phoneNumber: string, content: string): Promise<{
    ok: boolean;
    status: 'sent' | 'failed';
    providerMessageId?: string;
    failureReason?: string;
  }> {
    const cleanPhone = formatWaPhone(phoneNumber);
    if (!cleanPhone) {
      return { ok: false, status: 'failed', failureReason: 'Customer WhatsApp mobile number is missing.' };
    }
    if (!this.isConfigured()) {
      return {
        ok: false,
        status: 'failed',
        failureReason: 'WhatsApp Business API credentials not configured (manual share fallback ready).',
      };
    }

    try {
      const res = await fetch(`https://graph.facebook.com/v19.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.WHATSAPP_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: cleanPhone,
          type: 'text',
          text: { body: content },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        return { ok: true, status: 'sent', providerMessageId: data.messages?.[0]?.id };
      }
      return { ok: false, status: 'failed', failureReason: data.error?.message || 'WhatsApp API request rejected' };
    } catch (err: any) {
      return { ok: false, status: 'failed', failureReason: err?.message || 'WhatsApp transport failure' };
    }
  }

  static async sendInvoiceNotification(params: SendInvoiceMessageParams): Promise<any> {
    const {
      farmerId,
      phoneNumber,
      farmerName,
      invoiceId,
      invoiceNumber,
      originalSubtotal,
      discountTotal,
      taxableTotal,
      gstTotal,
      totalAmount,
      paidAmount,
      creditAmount,
      items,
      usageInstructions = [],
      creditBalance,
      pdfUrl,
      triggeredBy = 'system',
    } = params;

    const content = buildInvoiceShareText({
      invoiceNumber,
      invoiceId,
      customerName: farmerName,
      originalSubtotal,
      discountTotal,
      taxableTotal,
      gstTotal,
      totalAmount,
      paidAmount,
      creditAmount,
      creditBalance,
      items,
      usageInstructions,
      pdfUrl,
    });

    const attempt = await this.dispatchAttempt(phoneNumber, content);
    const attemptEntry = {
      attemptAt: new Date(),
      status: attempt.status,
      failureReason: attempt.failureReason,
      providerMessageId: attempt.providerMessageId,
      triggeredBy,
    };

    const message = await WhatsAppMessage.create({
      farmerId,
      phoneNumber,
      messageType: 'invoice',
      referenceId: invoiceId,
      invoiceNumber,
      pdfIncluded: true,
      usageInstructionsIncluded: usageInstructions.some(
        (u) => Boolean(u.dosage || u.timing || u.applicationMethod || u.precautions)
      ),
      content,
      status: attempt.status,
      providerMessageId: attempt.providerMessageId,
      failureReason: attempt.failureReason,
      retryCount: 0,
      retryHistory: [attemptEntry],
      sentAt: attempt.ok ? new Date() : undefined,
    });

    const digits = formatWaPhone(phoneNumber);
    return {
      success: attempt.ok,
      configured: this.isConfigured(),
      status: message.status,
      failureReason: message.failureReason,
      logId: String(message._id),
      retryCount: message.retryCount,
      retryHistory: message.retryHistory,
      manualShareText: content,
      waMeUrl: digits ? `https://wa.me/${digits}?text=${encodeURIComponent(content)}` : `https://wa.me/?text=${encodeURIComponent(content)}`,
      message: attempt.ok
        ? 'WhatsApp invoice sent successfully.'
        : attempt.failureReason || 'WhatsApp delivery failed; use manual share fallback.',
    };
  }

  static async sendInvoiceById(invoiceId: string, opts: { phoneNumber?: string; farmerName?: string; pdfUrl?: string; triggeredBy?: string } = {}) {
    const invoice: any = await Invoice.findById(invoiceId)
      .populate('items.productId', 'name unit baseStockUnit usageInstructions')
      .lean();
    if (!invoice) throw new Error('Invoice not found');

    let customerName = invoice.walkInCustomer?.name || opts.farmerName || 'Customer';
    let phoneNumber = opts.phoneNumber || invoice.walkInCustomer?.phoneNumber || '';
    let creditBalance: number | undefined;

    if (invoice.farmerId && invoice.farmerId !== 'WALK_IN') {
      const farmer: any = await ShopFarmer.findById(invoice.farmerId)
        .select('name phoneNumber whatsappNumber totalCreditPaise totalCredit')
        .lean();
      if (farmer) {
        customerName = farmer.name;
        phoneNumber = phoneNumber || farmer.whatsappNumber || farmer.phoneNumber || '';
        creditBalance = fromPaise(farmer.totalCreditPaise ?? Math.round((farmer.totalCredit || 0) * 100));
      }
    }

    const items = (invoice.items || []).map((it: any) => ({
      name: it.productName || it.productId?.name || 'Item',
      quantity: it.quantity,
      unit: it.unit || it.productId?.baseStockUnit || 'unit',
      total: it.totalPaise != null ? fromPaise(it.totalPaise) : Number(it.total || 0),
      discount: it.discountAmountPaise != null ? fromPaise(it.discountAmountPaise) : 0,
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

    return this.sendInvoiceNotification({
      farmerId: String(invoice.farmerId || 'WALK_IN'),
      phoneNumber,
      farmerName: customerName,
      invoiceId: String(invoice._id),
      invoiceNumber: invoice.invoiceNumber,
      originalSubtotal:
        invoice.originalSubtotalPaise != null
          ? fromPaise(invoice.originalSubtotalPaise)
          : undefined,
      discountTotal:
        invoice.discountTotalPaise != null ? fromPaise(invoice.discountTotalPaise) : undefined,
      taxableTotal: invoice.subtotalPaise != null ? fromPaise(invoice.subtotalPaise) : undefined,
      gstTotal: invoice.gstTotalPaise != null ? fromPaise(invoice.gstTotalPaise) : undefined,
      totalAmount: invoice.totalAmountPaise != null ? fromPaise(invoice.totalAmountPaise) : Number(invoice.totalAmount || 0),
      paidAmount: invoice.paidAmountPaise != null ? fromPaise(invoice.paidAmountPaise) : Number(invoice.paidAmount || 0),
      creditAmount: invoice.creditAmountPaise != null ? fromPaise(invoice.creditAmountPaise) : Number(invoice.creditAmount || 0),
      creditBalance,
      items,
      usageInstructions,
      pdfUrl: opts.pdfUrl,
      triggeredBy: opts.triggeredBy || 'staff',
    });
  }

  static async retryInvoiceMessage(invoiceId: string, opts: { messageId?: string; triggeredBy?: string } = {}) {
    const query: any = opts.messageId ? { _id: opts.messageId } : { referenceId: invoiceId, messageType: 'invoice' };
    const existing: any = await WhatsAppMessage.findOne(query).sort({ createdAt: -1 });
    if (!existing) {
      return this.sendInvoiceById(invoiceId, { triggeredBy: opts.triggeredBy || 'retry' });
    }

    const attempt = await this.dispatchAttempt(existing.phoneNumber || '', existing.content || '');
    existing.retryCount = Number(existing.retryCount || 0) + 1;
    existing.status = attempt.status;
    existing.failureReason = attempt.failureReason;
    if (attempt.providerMessageId) existing.providerMessageId = attempt.providerMessageId;
    if (attempt.ok) existing.sentAt = new Date();
    existing.retryHistory = existing.retryHistory || [];
    existing.retryHistory.push({
      attemptAt: new Date(),
      status: attempt.status,
      failureReason: attempt.failureReason,
      providerMessageId: attempt.providerMessageId,
      triggeredBy: opts.triggeredBy || 'retry',
    });
    await existing.save();

    const digits = formatWaPhone(existing.phoneNumber || '');
    return {
      success: attempt.ok,
      configured: this.isConfigured(),
      status: existing.status,
      failureReason: existing.failureReason,
      logId: String(existing._id),
      retryCount: existing.retryCount,
      retryHistory: existing.retryHistory,
      manualShareText: existing.content,
      waMeUrl: digits ? `https://wa.me/${digits}?text=${encodeURIComponent(existing.content || '')}` : `https://wa.me/?text=${encodeURIComponent(existing.content || '')}`,
      message: attempt.ok
        ? 'WhatsApp invoice resent successfully.'
        : existing.failureReason || 'Retry failed; manual share fallback available.',
    };
  }

  static async getInvoiceDeliveryHistory(invoiceId: string) {
    const logs = await WhatsAppMessage.find({ referenceId: invoiceId, messageType: 'invoice' })
      .sort({ createdAt: -1 })
      .lean();
    return {
      configured: this.isConfigured(),
      invoiceId,
      latest: logs[0] || null,
      logs,
    };
  }

  /**
   * Check alert settings for batch expiry notifications
   */
  static async getAlertSettings(): Promise<any> {
    let settings = await WhatsAppAlertSetting.findOne({ alertType: 'batch_expiry' });
    if (!settings) {
      settings = await WhatsAppAlertSetting.create({
        alertType: 'batch_expiry',
        enabled: true,
        daysBeforeExpiry: [30, 15, 7],
      });
    }
    return settings;
  }
}
