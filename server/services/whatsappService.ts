/**
 * WhatsApp Cloud API Integration & Dispatch Service
 * ─────────────────────────────────────────────────────────────────────────────
 * Handles:
 * - Configurable Meta Graph API versioning (default v22.0+, replacing sunset v19.0)
 * - PDF invoice generation & Cloud API multipart Media upload
 * - Approved Utility template delivery with PDF document header
 * - Customer consent verification + Admin-controlled auto-send gate (default OFF)
 * - Atomic duplicate-send locks, safe retries, and ambiguous failure protection
 * - Signed Meta Webhook status & Coexistence event processing
 */
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { Invoice } from '../db.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import {
  WhatsAppAlertSetting,
  WhatsAppMessage,
  WhatsAppMessageStatus,
  WhatsAppTemplate,
  WhatsAppWebhookEvent,
} from '../models/whatsapp.js';
import { fromPaise } from '../utils/money.js';
import { generateInvoicePdfBuffer, generateSandboxTestPdfBuffer } from './invoicePdfService.js';

const DEFAULT_GRAPH_VERSION = 'v22.0';
export const SANDBOX_TEST_PHONE_NUMBER_ID = '1492104770655248';
export const SANDBOX_TEST_WABA_ID = '4793462374314104';
export const SANDBOX_ALLOWED_RECIPIENT = '917382279533';
export const INVOICE_TEMPLATE_EXPECTED_BODY_PARAMS = 7;
const ACTIVE_OR_SENT_STATUSES: WhatsAppMessageStatus[] = [
  'queued',
  'dispatching',
  'pending',
  'sent',
  'delivered',
  'read',
  'ambiguous_review_required',
];

const STATUS_RANK: Record<string, number> = {
  queued: 1,
  dispatching: 2,
  pending: 2,
  sent: 3,
  delivered: 4,
  read: 5,
  failed: 0,
  ambiguous_review_required: 2,
  skipped: 0,
};

// In-process concurrency guard complementing DB atomic status transitions
const inFlightInvoiceDispatches = new Set<string>();

export function resolveGraphApiVersion(raw?: string): string {
  const candidate = String(raw || process.env.WHATSAPP_GRAPH_VERSION || DEFAULT_GRAPH_VERSION).trim();
  return /^v\d+\.\d+$/.test(candidate) ? candidate : DEFAULT_GRAPH_VERSION;
}

export function getWhatsAppRuntimeConfig() {
  const token = String(process.env.WHATSAPP_API_TOKEN || '').trim();
  const phoneNumberId = String(process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const wabaId = String(process.env.WHATSAPP_WABA_ID || '').trim();
  const verifyToken = String(process.env.WHATSAPP_VERIFY_TOKEN || '').trim();
  const appSecret = String(process.env.WHATSAPP_APP_SECRET || '').trim();
  const graphVersion = resolveGraphApiVersion();
  const envTemplateName = String(process.env.WHATSAPP_INVOICE_TEMPLATE_NAME || '').trim();
  const envTemplateLang = String(process.env.WHATSAPP_INVOICE_TEMPLATE_LANG || 'en').trim();

  return {
    token,
    phoneNumberId,
    wabaId,
    verifyToken,
    appSecret,
    graphVersion,
    envTemplateName,
    envTemplateLang,
    appId: String(process.env.WHATSAPP_APP_ID || '').trim(),
    configured: Boolean(token && phoneNumberId),
  };
}

export function explainMetaError(code?: string | number | null, httpStatus?: number, rawMsg?: string) {
  const c = code != null && String(code).trim() !== '' ? String(code).trim() : '';
  const hints: Record<string, string> = {
    '190': 'System User token is invalid, expired, or revoked. Generate a permanent token in Meta Business Settings and update Render WHATSAPP_API_TOKEN.',
    '10': 'Missing asset permission. Assign the WABA & Test Phone Number to this System User with Full Control.',
    '200': 'Missing permission (whatsapp_business_messaging / whatsapp_business_management) on the token.',
    '100': 'Invalid Meta Graph API parameter, Phone Number ID, or WABA ID.',
    '131030': 'Recipient phone +917382279533 is not in the Meta Sandbox allowed recipient list.',
    '131026': 'Recipient WhatsApp number undeliverable or blocked.',
    '132000': 'Template body parameter count does not match the approved Meta template definition.',
    '132001': 'Template does not exist or is not APPROVED yet on this WABA.',
    '132005': 'Template parameter text exceeds Meta limit or formatting rules.',
    '132012': 'Template header mismatch (invoice templates must use HEADER format DOCUMENT).',
    '133010': 'WhatsApp Business phone account not registered for Cloud API.',
  };
  return {
    metaErrorCode: c || (httpStatus ? String(httpStatus) : undefined),
    message: String(rawMsg || (httpStatus ? `Meta Graph API returned HTTP ${httpStatus}` : 'Meta API request failed')).slice(0, 300),
    actionableHint: hints[c] || (httpStatus === 401 || httpStatus === 403 ? hints['190'] : undefined),
  };
}

function countMetaBodyParams(bodyText?: string): number {
  const matches = String(bodyText || '').match(/\{\{(\d+)\}\}/g) || [];
  let maxIdx = 0;
  for (const m of matches) {
    const n = Number(m.replace(/\D/g, ''));
    if (n > maxIdx) maxIdx = n;
  }
  return maxIdx;
}

export function maskIdentifier(id?: string): string | null {
  const clean = String(id || '').trim();
  if (!clean) return null;
  if (clean.length <= 4) return '••••';
  return `••••${clean.slice(-4)}`;
}

export function formatWaPhone(rawPhone?: string): string {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10 && /^[6-9]/.test(digits)) return `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) return `91${digits.slice(1)}`;
  return digits;
}

export function verifyWebhookChallenge(params: {
  mode?: string;
  token?: string;
  challenge?: string;
}): { ok: boolean; statusCode: number; body: string } {
  const { verifyToken } = getWhatsAppRuntimeConfig();
  if (!verifyToken) {
    return { ok: false, statusCode: 503, body: 'Webhook verify token not configured' };
  }
  const incomingMode = String(params.mode || '');
  const incomingToken = String(params.token || '');
  const incomingChallenge = String(params.challenge || '');

  const expectedBuf = Buffer.from(verifyToken, 'utf8');
  const actualBuf = Buffer.from(incomingToken, 'utf8');
  const tokenMatches =
    expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);

  if (incomingMode === 'subscribe' && tokenMatches && incomingChallenge) {
    return { ok: true, statusCode: 200, body: incomingChallenge };
  }
  return { ok: false, statusCode: 403, body: 'Forbidden' };
}

export function verifyWebhookSignature(rawBody: Buffer | string | undefined, signatureHeader?: string): boolean {
  const { appSecret } = getWhatsAppRuntimeConfig();
  if (!appSecret || !rawBody || !signatureHeader) return false;
  const sigStr = String(signatureHeader).trim();
  if (!sigStr.startsWith('sha256=')) return false;

  const expectedHex = crypto
    .createHmac('sha256', appSecret)
    .update(rawBody)
    .digest('hex');
  const providedHex = sigStr.slice('sha256='.length).toLowerCase();

  if (expectedHex.length !== providedHex.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(expectedHex, 'hex'), Buffer.from(providedHex, 'hex'));
  } catch {
    return false;
  }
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

export interface DispatchAttemptOutcome {
  ok: boolean;
  status: WhatsAppMessageStatus;
  ambiguousFailure: boolean;
  canRetrySafely: boolean;
  providerMessageId?: string;
  mediaId?: string;
  dispatchMode:
    | 'utility_template_pdf'
    | 'csw_document_pdf'
    | 'text_fallback'
    | 'manual_fallback';
  templateName?: string;
  templateLanguage?: string;
  failureReason?: string;
  metaErrorCode?: string;
  metaErrorMessage?: string;
}

export interface ShopWhatsAppSettingsDTO {
  autoSendInvoiceOnBilling: boolean;
  sendPaymentConfirmation: boolean;
  requireCustomerConsent: boolean;
  utilityTemplateName: string;
  utilityTemplateLanguage: string;
  utilityTemplateApproved: boolean;
  metaTemplateStatus?: string;
  metaTokenStatus?: string;
  metaLastCheckedAt?: string | Date | null;
  useDocumentCswFallback: boolean;
  expiryAlerts: {
    enabled: boolean;
    days: { d30: boolean; d15: boolean; d7: boolean };
    sendTime: string;
  };
  invoiceAlerts: {
    sendOnBillCreation: boolean;
    sendPaymentConfirmation: boolean;
    templateId: string;
  };
  creditReminders: {
    enabled: boolean;
    daysAfterDue: number;
    templateId: string;
  };
}

function fmtIstShortDate(val?: any): string {
  const d = val ? new Date(val) : new Date();
  return d.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

export class WhatsAppService {
  static isConfigured(): boolean {
    return getWhatsAppRuntimeConfig().configured;
  }

  static getSafeConfigSummary() {
    const cfg = getWhatsAppRuntimeConfig();
    return {
      configured: cfg.configured,
      provider: cfg.configured ? 'meta_cloud_api' : 'not_configured',
      providerName: cfg.configured ? `Meta WhatsApp Cloud API (${cfg.graphVersion})` : 'Manual Share Only',
      status: cfg.configured ? 'configured_not_checked' : 'not_configured',
      metaTokenStatus: cfg.configured ? 'not_checked' : 'unconfigured',
      graphVersion: cfg.graphVersion,
      phoneNumberIdMasked: maskIdentifier(cfg.phoneNumberId),
      wabaIdMasked: maskIdentifier(cfg.wabaId),
      isSandboxPhoneId: cfg.phoneNumberId === SANDBOX_TEST_PHONE_NUMBER_ID,
      isSandboxWabaId: cfg.wabaId === SANDBOX_TEST_WABA_ID,
      webhookVerifyTokenConfigured: Boolean(cfg.verifyToken),
      webhookAppSecretConfigured: Boolean(cfg.appSecret),
      defaultTemplateConfigured: Boolean(cfg.envTemplateName),
    };
  }

  static async getSafeConfigSummaryWithDbState() {
    const base = this.getSafeConfigSummary();
    const canQuery =
      mongoose.connection.readyState === 1 ||
      WhatsAppAlertSetting.findOne !== mongoose.Model.findOne;
    const globalDoc: any = canQuery
      ? await WhatsAppAlertSetting.findOne({ alertType: 'whatsapp_global' }).lean().catch(() => null)
      : null;
    const metaTokenStatus = !base.configured
      ? 'unconfigured'
      : (globalDoc?.metaTokenStatus || 'not_checked');
    const resolvedStatus = !base.configured
      ? 'not_configured'
      : metaTokenStatus === 'verified'
        ? 'verified'
        : metaTokenStatus === 'auth_failed'
          ? 'auth_failed'
          : 'configured_not_checked';

    return {
      ...base,
      status: resolvedStatus,
      metaTokenStatus,
      metaLastCheckedAt: globalDoc?.metaLastCheckedAt || null,
      metaTemplateVerifiedApproved: Boolean(globalDoc?.metaTemplateVerifiedApproved),
      metaTemplateVerifiedName: globalDoc?.metaTemplateVerifiedName || null,
      metaTemplateVerifiedLanguage: globalDoc?.metaTemplateVerifiedLanguage || null,
      metaTemplateStatus: globalDoc?.metaTemplateStatus || 'NOT_CHECKED',
      lastDiagnosticsSnapshot: globalDoc?.metaDiagnosticsSnapshot || null,
    };
  }

  /** Legacy alert-setting helper preserved for backward compatibility */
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

  /** Global Shop ERP WhatsApp Automation & Template Governance Settings (auto-send defaults to OFF) */
  static async getGlobalAutomationSettings(): Promise<ShopWhatsAppSettingsDTO> {
    const cfg = getWhatsAppRuntimeConfig();
    const [globalDoc, expiryDoc] = await Promise.all([
      WhatsAppAlertSetting.findOne({ alertType: 'whatsapp_global' }).lean() as Promise<any>,
      WhatsAppAlertSetting.findOne({ alertType: 'batch_expiry' }).lean() as Promise<any>,
    ]);

    const daysArr: number[] = Array.isArray(expiryDoc?.daysBeforeExpiry) ? expiryDoc.daysBeforeExpiry : [30, 15, 7];
    const autoOn = Boolean(globalDoc?.autoSendInvoiceOnBilling ?? false);
    const payConfirm = Boolean(globalDoc?.sendPaymentConfirmation ?? false);

    return {
      autoSendInvoiceOnBilling: autoOn,
      sendPaymentConfirmation: payConfirm,
      requireCustomerConsent: globalDoc?.requireCustomerConsent !== undefined ? Boolean(globalDoc.requireCustomerConsent) : true,
      utilityTemplateName: String(globalDoc?.utilityTemplateName || cfg.envTemplateName || 'kakatiya_invoice_utility'),
      utilityTemplateLanguage: String(globalDoc?.utilityTemplateLanguage || cfg.envTemplateLang || 'en'),
      // Requires verified Meta Graph API APPROVED + compatible template status (never manually spoofed)
      utilityTemplateApproved: Boolean(globalDoc?.metaTemplateVerifiedApproved),
      metaTemplateStatus: String(globalDoc?.metaTemplateStatus || 'NOT_CHECKED'),
      metaTokenStatus: cfg.configured ? String(globalDoc?.metaTokenStatus || 'not_checked') : 'unconfigured',
      metaLastCheckedAt: globalDoc?.metaLastCheckedAt || null,
      useDocumentCswFallback: Boolean(globalDoc?.useDocumentCswFallback ?? false),
      expiryAlerts: {
        enabled: expiryDoc ? Boolean(expiryDoc.enabled) : false,
        days: {
          d30: daysArr.includes(30),
          d15: daysArr.includes(15),
          d7: daysArr.includes(7),
        },
        sendTime: String(expiryDoc?.sendTime || '09:00'),
      },
      invoiceAlerts: {
        sendOnBillCreation: autoOn,
        sendPaymentConfirmation: payConfirm,
        templateId: String(globalDoc?.invoiceTemplateId || ''),
      },
      creditReminders: {
        enabled: Boolean(globalDoc?.creditRemindersEnabled ?? false),
        daysAfterDue: Number(globalDoc?.creditDaysAfterDue ?? 7),
        templateId: String(globalDoc?.creditTemplateId || ''),
      },
    };
  }

  static async updateGlobalAutomationSettings(body: any, updatedBy: string): Promise<ShopWhatsAppSettingsDTO> {
    const globalUpdates: Record<string, any> = { updatedBy };
    if (body?.autoSendInvoiceOnBilling !== undefined) {
      globalUpdates.autoSendInvoiceOnBilling = Boolean(body.autoSendInvoiceOnBilling);
    } else if (body?.invoiceAlerts?.sendOnBillCreation !== undefined) {
      globalUpdates.autoSendInvoiceOnBilling = Boolean(body.invoiceAlerts.sendOnBillCreation);
    }
    if (body?.sendPaymentConfirmation !== undefined) {
      globalUpdates.sendPaymentConfirmation = Boolean(body.sendPaymentConfirmation);
    } else if (body?.invoiceAlerts?.sendPaymentConfirmation !== undefined) {
      globalUpdates.sendPaymentConfirmation = Boolean(body.invoiceAlerts.sendPaymentConfirmation);
    }
    if (body?.requireCustomerConsent !== undefined) {
      globalUpdates.requireCustomerConsent = Boolean(body.requireCustomerConsent);
    }
    let templateNameOrLangChanged = false;
    if (body?.utilityTemplateName !== undefined) {
      globalUpdates.utilityTemplateName = String(body.utilityTemplateName).trim();
      templateNameOrLangChanged = true;
    }
    if (body?.utilityTemplateLanguage !== undefined) {
      globalUpdates.utilityTemplateLanguage = String(body.utilityTemplateLanguage).trim() || 'en';
      templateNameOrLangChanged = true;
    }
    // Never accept manual `utilityTemplateApproved` from client requests.
    // Re-verification against Meta Graph API is required whenever template name/language changes.
    if (templateNameOrLangChanged) {
      const currentDoc: any = await WhatsAppAlertSetting.findOne({ alertType: 'whatsapp_global' }).lean().catch(() => null);
      const nextName = globalUpdates.utilityTemplateName ?? currentDoc?.utilityTemplateName;
      const nextLang = globalUpdates.utilityTemplateLanguage ?? currentDoc?.utilityTemplateLanguage;
      if (
        currentDoc?.metaTemplateVerifiedName !== nextName ||
        (globalUpdates.utilityTemplateLanguage && currentDoc?.metaTemplateVerifiedLanguage !== nextLang)
      ) {
        globalUpdates.metaTemplateVerifiedApproved = false;
        globalUpdates.utilityTemplateApproved = false;
        globalUpdates.metaTemplateStatus = 'NOT_CHECKED';
      }
    }
    if (body?.useDocumentCswFallback !== undefined) {
      globalUpdates.useDocumentCswFallback = Boolean(body.useDocumentCswFallback);
    }
    if (body?.invoiceAlerts?.templateId !== undefined) {
      globalUpdates.invoiceTemplateId = String(body.invoiceAlerts.templateId);
    }
    if (body?.creditReminders?.enabled !== undefined) {
      globalUpdates.creditRemindersEnabled = Boolean(body.creditReminders.enabled);
    }
    if (body?.creditReminders?.daysAfterDue !== undefined) {
      globalUpdates.creditDaysAfterDue = Math.max(1, Math.min(90, Number(body.creditReminders.daysAfterDue) || 7));
    }
    if (body?.creditReminders?.templateId !== undefined) {
      globalUpdates.creditTemplateId = String(body.creditReminders.templateId);
    }

    await WhatsAppAlertSetting.findOneAndUpdate(
      { alertType: 'whatsapp_global' },
      { $set: { alertType: 'whatsapp_global', ...globalUpdates } },
      { upsert: true, new: true }
    );

    if (body?.expiryAlerts) {
      const days: number[] = [];
      if (body.expiryAlerts.days?.d30) days.push(30);
      if (body.expiryAlerts.days?.d15) days.push(15);
      if (body.expiryAlerts.days?.d7) days.push(7);
      await WhatsAppAlertSetting.findOneAndUpdate(
        { alertType: 'batch_expiry' },
        {
          $set: {
            alertType: 'batch_expiry',
            enabled: Boolean(body.expiryAlerts.enabled),
            daysBeforeExpiry: days,
            sendTime: String(body.expiryAlerts.sendTime || '09:00'),
            updatedBy,
          },
        },
        { upsert: true, new: true }
      );
    }

    return this.getGlobalAutomationSettings();
  }

  /**
   * Uploads binary PDF bytes to Meta Cloud API `/{phone_number_id}/media`.
   * Any failure here happens strictly BEFORE sending the message, so it is safe to retry.
   */
  private static async uploadPdfMedia(params: {
    pdfBuffer: Buffer;
    filename: string;
    token: string;
    phoneNumberId: string;
    graphVersion: string;
  }): Promise<{ ok: true; mediaId: string } | { ok: false; failureReason: string; metaErrorCode?: string; metaErrorMessage?: string }> {
    try {
      const form = new FormData();
      form.append('messaging_product', 'whatsapp');
      form.append('type', 'application/pdf');
      form.append('file', new Blob([new Uint8Array(params.pdfBuffer)], { type: 'application/pdf' }), params.filename);

      const res = await fetch(`https://graph.facebook.com/${params.graphVersion}/${params.phoneNumberId}/media`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.token}`,
        },
        body: form,
        signal: AbortSignal.timeout(15000),
      });
      const data: any = await res.json().catch(() => ({}));
      if (res.ok && data?.id) {
        return { ok: true, mediaId: String(data.id) };
      }
      return {
        ok: false,
        failureReason: data?.error?.message || `Meta media upload rejected (HTTP ${res.status})`,
        metaErrorCode: data?.error?.code ? String(data.error.code) : String(res.status),
        metaErrorMessage: data?.error?.message,
      };
    } catch (err: any) {
      return {
        ok: false,
        failureReason: `Media upload failed before message dispatch: ${err?.message || 'network error'}`,
      };
    }
  }

  /**
   * Dispatches invoice via Cloud API using approved Utility PDF template (primary),
   * CSW direct document PDF (if configured), or safe failed status with clear retry classification.
   */
  private static async dispatchInvoiceOverCloudApi(params: {
    phoneNumber: string;
    pdfBuffer: Buffer;
    filename: string;
    fallbackContent: string;
    templateParams: {
      customerName: string;
      shopName: string;
      documentTitle: string;
      invoiceNumber: string;
      dateLabel: string;
      netPayable: string;
      paymentStatus: string;
    };
    settings: ShopWhatsAppSettingsDTO;
  }): Promise<DispatchAttemptOutcome> {
    const cleanPhone = formatWaPhone(params.phoneNumber);
    if (!cleanPhone) {
      return {
        ok: false,
        status: 'failed',
        ambiguousFailure: false,
        canRetrySafely: true,
        dispatchMode: 'manual_fallback',
        failureReason: 'Customer WhatsApp mobile number is missing.',
      };
    }

    const cfg = getWhatsAppRuntimeConfig();
    if (!cfg.configured) {
      return {
        ok: false,
        status: 'failed',
        ambiguousFailure: false,
        canRetrySafely: true,
        dispatchMode: 'manual_fallback',
        failureReason: 'WhatsApp Business Cloud API credentials not configured (manual share fallback ready).',
      };
    }

    const useTemplate = Boolean(params.settings.utilityTemplateApproved && params.settings.utilityTemplateName);
    const useCswDoc = Boolean(!useTemplate && params.settings.useDocumentCswFallback);

    if (!useTemplate && !useCswDoc) {
      return {
        ok: false,
        status: 'failed',
        ambiguousFailure: false,
        canRetrySafely: true,
        dispatchMode: 'manual_fallback',
        failureReason:
          'No approved Utility PDF template configured in Admin WhatsApp settings. Manual share & PDF download are ready.',
      };
    }

    // Step 1: Upload PDF bytes via Media endpoint (failures here are always pre-dispatch & safe to retry)
    const upload = await this.uploadPdfMedia({
      pdfBuffer: params.pdfBuffer,
      filename: params.filename,
      token: cfg.token,
      phoneNumberId: cfg.phoneNumberId,
      graphVersion: cfg.graphVersion,
    });
    if (!upload.ok) {
      return {
        ok: false,
        status: 'failed',
        ambiguousFailure: false,
        canRetrySafely: true,
        dispatchMode: useTemplate ? 'utility_template_pdf' : 'csw_document_pdf',
        templateName: useTemplate ? params.settings.utilityTemplateName : undefined,
        templateLanguage: useTemplate ? params.settings.utilityTemplateLanguage : undefined,
        failureReason: upload.failureReason,
        metaErrorCode: upload.metaErrorCode,
        metaErrorMessage: upload.metaErrorMessage,
      };
    }

    // Step 2: Send Cloud API message referencing uploaded Media ID
    const messagePayload = useTemplate
      ? {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: cleanPhone,
          type: 'template',
          template: {
            name: params.settings.utilityTemplateName,
            language: { code: params.settings.utilityTemplateLanguage || 'en' },
            components: [
              {
                type: 'header',
                parameters: [
                  {
                    type: 'document',
                    document: { id: upload.mediaId, filename: params.filename },
                  },
                ],
              },
              {
                type: 'body',
                parameters: [
                  { type: 'text', text: params.templateParams.customerName },
                  { type: 'text', text: params.templateParams.shopName },
                  { type: 'text', text: params.templateParams.documentTitle },
                  { type: 'text', text: params.templateParams.invoiceNumber },
                  { type: 'text', text: params.templateParams.dateLabel },
                  { type: 'text', text: params.templateParams.netPayable },
                  { type: 'text', text: params.templateParams.paymentStatus },
                ],
              },
            ],
          },
        }
      : {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: cleanPhone,
          type: 'document',
          document: {
            id: upload.mediaId,
            filename: params.filename,
            caption: `${params.templateParams.documentTitle} ${params.templateParams.invoiceNumber} — ₹${params.templateParams.netPayable}`,
          },
        };

    try {
      const res = await fetch(`https://graph.facebook.com/${cfg.graphVersion}/${cfg.phoneNumberId}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(messagePayload),
        signal: AbortSignal.timeout(15000),
      });

      const rawText = await res.text();
      let data: any = null;
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        data = null;
      }

      if (res.ok && data?.messages?.[0]?.id) {
        return {
          ok: true,
          status: 'sent',
          ambiguousFailure: false,
          canRetrySafely: false,
          providerMessageId: String(data.messages[0].id),
          mediaId: upload.mediaId,
          dispatchMode: useTemplate ? 'utility_template_pdf' : 'csw_document_pdf',
          templateName: useTemplate ? params.settings.utilityTemplateName : undefined,
          templateLanguage: useTemplate ? params.settings.utilityTemplateLanguage : undefined,
        };
      }

      // Deterministic Meta 4xx rejection -> Meta clearly did NOT accept the message -> safe to retry
      if (res.status >= 400 && res.status < 500 && data?.error) {
        return {
          ok: false,
          status: 'failed',
          ambiguousFailure: false,
          canRetrySafely: true,
          mediaId: upload.mediaId,
          dispatchMode: useTemplate ? 'utility_template_pdf' : 'csw_document_pdf',
          templateName: useTemplate ? params.settings.utilityTemplateName : undefined,
          templateLanguage: useTemplate ? params.settings.utilityTemplateLanguage : undefined,
          failureReason: data.error.message || `Meta rejected request (${res.status})`,
          metaErrorCode: data.error.code ? String(data.error.code) : String(res.status),
          metaErrorMessage: data.error.message,
        };
      }

      // HTTP 5xx or malformed/empty 2xx response without clear rejection -> AMBIGUOUS! Never auto-retry.
      return {
        ok: false,
        status: 'ambiguous_review_required',
        ambiguousFailure: true,
        canRetrySafely: false,
        mediaId: upload.mediaId,
        dispatchMode: useTemplate ? 'utility_template_pdf' : 'csw_document_pdf',
        templateName: useTemplate ? params.settings.utilityTemplateName : undefined,
        templateLanguage: useTemplate ? params.settings.utilityTemplateLanguage : undefined,
        failureReason: `Ambiguous Meta response (HTTP ${res.status}). Meta may have accepted the message — do NOT auto-retry without verifying on WhatsApp.`,
        metaErrorCode: data?.error?.code ? String(data.error.code) : String(res.status),
        metaErrorMessage: data?.error?.message || rawText.slice(0, 200),
      };
    } catch (err: any) {
      // Network error / AbortError timeout AFTER sending POST /messages -> AMBIGUOUS!
      return {
        ok: false,
        status: 'ambiguous_review_required',
        ambiguousFailure: true,
        canRetrySafely: false,
        mediaId: upload.mediaId,
        dispatchMode: useTemplate ? 'utility_template_pdf' : 'csw_document_pdf',
        templateName: useTemplate ? params.settings.utilityTemplateName : undefined,
        templateLanguage: useTemplate ? params.settings.utilityTemplateLanguage : undefined,
        failureReason: `Ambiguous network outcome during Meta /messages submission (${err?.name || 'Error'}: ${err?.message || 'timeout'}). Verify WhatsApp before manual resend.`,
      };
    }
  }

  /**
   * Builds non-confidential customer invoice context + manual fallback text + PDF bytes cleanly.
   */
  private static async prepareInvoiceContext(
    invoiceId: string,
    opts: { phoneNumber?: string; farmerName?: string; pdfUrl?: string } = {}
  ) {
    const invoice: any = await Invoice.findById(invoiceId)
      .populate('items.productId', 'name unit baseStockUnit usageInstructions')
      .lean();
    if (!invoice) throw new Error('Invoice not found');

    let customerName = invoice.walkInCustomer?.name || opts.farmerName || 'Customer';
    let phoneNumber = opts.phoneNumber || invoice.walkInCustomer?.whatsappNumber || invoice.walkInCustomer?.phoneNumber || '';
    let consent = Boolean(invoice.whatsappOptIn || invoice.walkInCustomer?.whatsappOptIn);
    let creditBalance: number | undefined;

    if (invoice.farmerId && invoice.farmerId !== 'WALK_IN' && mongoose.Types.ObjectId.isValid(String(invoice.farmerId))) {
      const farmer: any = await ShopFarmer.findById(invoice.farmerId)
        .select('name phoneNumber whatsappNumber whatsappOptIn totalCreditPaise totalCredit')
        .lean();
      if (farmer) {
        customerName = invoice.farmerSnapshot?.name || farmer.name;
        phoneNumber = phoneNumber || farmer.whatsappNumber || farmer.phoneNumber || '';
        consent = consent || Boolean(farmer.whatsappOptIn);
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

    const totalRupees = invoice.totalAmountPaise != null ? fromPaise(invoice.totalAmountPaise) : Number(invoice.totalAmount || 0);
    const paidRupees = invoice.paidAmountPaise != null ? fromPaise(invoice.paidAmountPaise) : Number(invoice.paidAmount || 0);
    const creditRupees = invoice.creditAmountPaise != null ? fromPaise(invoice.creditAmountPaise) : Number(invoice.creditAmount || 0);

    const manualShareText = buildInvoiceShareText({
      invoiceNumber: invoice.invoiceNumber,
      invoiceId: String(invoice._id),
      customerName,
      dateLabel: fmtIstShortDate(invoice.createdAt),
      originalSubtotal: invoice.originalSubtotalPaise != null ? fromPaise(invoice.originalSubtotalPaise) : undefined,
      discountTotal: invoice.discountTotalPaise != null ? fromPaise(invoice.discountTotalPaise) : undefined,
      taxableTotal: invoice.subtotalPaise != null ? fromPaise(invoice.subtotalPaise) : undefined,
      gstTotal: invoice.gstTotalPaise != null ? fromPaise(invoice.gstTotalPaise) : undefined,
      totalAmount: totalRupees,
      paidAmount: paidRupees,
      creditAmount: creditRupees,
      creditBalance,
      items,
      usageInstructions,
      pdfUrl: opts.pdfUrl,
    });

    const digits = formatWaPhone(phoneNumber);
    const waMeUrl = digits
      ? `https://wa.me/${digits}?text=${encodeURIComponent(manualShareText)}`
      : `https://wa.me/?text=${encodeURIComponent(manualShareText)}`;

    return {
      invoice,
      customerName,
      phoneNumber,
      consent,
      totalRupees,
      paidRupees,
      creditRupees,
      usageInstructions,
      manualShareText,
      waMeUrl,
    };
  }

  private static serializeInvoiceDeliveryResult(doc: any, extra: { manualShareText?: string; waMeUrl?: string; duplicatePrevented?: boolean; autoSendEnabled?: boolean; message?: string }) {
    return {
      success: ['sent', 'delivered', 'read'].includes(doc.status),
      configured: this.isConfigured(),
      autoSendEnabled: extra.autoSendEnabled,
      duplicatePrevented: Boolean(extra.duplicatePrevented),
      status: doc.status,
      ambiguousFailure: Boolean(doc.ambiguousFailure),
      canRetrySafely: doc.canRetrySafely !== false && !doc.ambiguousFailure,
      failureReason: doc.failureReason,
      metaErrorCode: doc.metaErrorCode,
      pdfGenerated: Boolean(doc.pdfGenerated),
      pdfIncluded: Boolean(doc.pdfIncluded),
      mediaId: doc.mediaId || undefined,
      templateName: doc.templateName || undefined,
      providerMessageId: doc.providerMessageId || undefined,
      logId: String(doc._id),
      retryCount: Number(doc.retryCount || 0),
      retryHistory: doc.retryHistory || [],
      statusTimeline: doc.statusTimeline || [],
      sentAt: doc.sentAt,
      deliveredAt: doc.deliveredAt,
      readAt: doc.readAt,
      failedAt: doc.failedAt,
      manualShareText: extra.manualShareText ?? doc.content,
      waMeUrl: extra.waMeUrl,
      message:
        extra.message ||
        (['sent', 'delivered', 'read'].includes(doc.status)
          ? `WhatsApp invoice PDF ${doc.status}.`
          : doc.failureReason || 'WhatsApp delivery not completed; manual share fallback ready.'),
    };
  }

  /**
   * Automatic billing post-save trigger:
   * - Respects Admin `autoSendInvoiceOnBilling` setting (strictly OFF by default).
   * - Enforces customer consent (`whatsappOptIn`).
   * - Uses atomic `invoice_auto:<invoiceId>` key & in-process lock to eliminate duplicates.
   */
  static async triggerAutoInvoiceIfEligible(
    invoiceId: string,
    opts: { pdfUrl?: string; triggeredBy?: string; requireOptIn?: boolean } = {}
  ) {
    const ctx = await this.prepareInvoiceContext(invoiceId, { pdfUrl: opts.pdfUrl });
    const settings = await this.getGlobalAutomationSettings();

    const requireConsent = opts.requireOptIn ?? settings.requireCustomerConsent;
    if (requireConsent && !ctx.consent) {
      return {
        success: false,
        configured: this.isConfigured(),
        autoSendEnabled: settings.autoSendInvoiceOnBilling,
        status: 'skipped_not_opted_in',
        manualShareText: ctx.manualShareText,
        waMeUrl: ctx.waMeUrl,
        message: 'Customer did not opt in for WhatsApp delivery.',
      };
    }

    if (!settings.autoSendInvoiceOnBilling) {
      return {
        success: false,
        configured: this.isConfigured(),
        autoSendEnabled: false,
        status: 'disabled_by_admin',
        manualShareText: ctx.manualShareText,
        waMeUrl: ctx.waMeUrl,
        message: 'Automatic WhatsApp sending is disabled in Admin settings. Manual share & PDF download are available.',
      };
    }

    if (!settings.utilityTemplateApproved) {
      return {
        success: false,
        configured: this.isConfigured(),
        autoSendEnabled: settings.autoSendInvoiceOnBilling,
        status: 'template_unverified',
        manualShareText: ctx.manualShareText,
        waMeUrl: ctx.waMeUrl,
        message:
          'Automatic invoice dispatch requires a Meta-verified APPROVED UTILITY PDF template. Run Check Meta Connection & Refresh Template Status first.',
      };
    }

    return this.sendInvoiceById(invoiceId, {
      pdfUrl: opts.pdfUrl,
      triggeredBy: opts.triggeredBy || 'auto',
      autoTriggered: true,
      dispatchKey: `invoice_auto:${invoiceId}`,
      _settings: settings,
      _ctx: ctx,
    });
  }

  /** Backward-compatible legacy entrypoint kept intact + upgraded to Utility PDF template */
  static async sendInvoiceNotification(params: {
    farmerId: string;
    phoneNumber: string;
    farmerName: string;
    invoiceId: string;
    invoiceNumber?: string;
    totalAmount: number;
    paidAmount?: number;
    creditAmount?: number;
    items: any[];
    usageInstructions?: any[];
    pdfUrl?: string;
    triggeredBy?: string;
  }) {
    return this.sendInvoiceById(params.invoiceId, {
      phoneNumber: params.phoneNumber,
      farmerName: params.farmerName,
      pdfUrl: params.pdfUrl,
      triggeredBy: params.triggeredBy || 'system',
    });
  }

  /**
   * Sends invoice PDF via Meta Cloud API with atomic duplicate-send protection.
   * Never creates duplicate sends when an active, sent, delivered, read, or ambiguous job exists.
   */
  static async sendInvoiceById(
    invoiceId: string,
    opts: {
      phoneNumber?: string;
      farmerName?: string;
      pdfUrl?: string;
      triggeredBy?: string;
      autoTriggered?: boolean;
      dispatchKey?: string;
      confirmAmbiguousOverride?: boolean;
      _settings?: ShopWhatsAppSettingsDTO;
      _ctx?: any;
    } = {}
  ) {
    const lockKey = String(invoiceId);
    if (inFlightInvoiceDispatches.has(lockKey)) {
      const activeDoc: any = await WhatsAppMessage.findOne({ referenceId: invoiceId, messageType: 'invoice' })
        .sort({ createdAt: -1 })
        .lean();
      if (activeDoc) {
        const ctxFallback = opts._ctx || (await this.prepareInvoiceContext(invoiceId, opts));
        return this.serializeInvoiceDeliveryResult(activeDoc, {
          manualShareText: ctxFallback.manualShareText,
          waMeUrl: ctxFallback.waMeUrl,
          duplicatePrevented: true,
          message: 'Invoice dispatch already in progress; duplicate send prevented.',
        });
      }
    }

    inFlightInvoiceDispatches.add(lockKey);
    try {
      const ctx = opts._ctx || (await this.prepareInvoiceContext(invoiceId, opts));
      const settings = opts._settings || (await this.getGlobalAutomationSettings());
      const dispatchKey = opts.dispatchKey || `invoice_primary:${invoiceId}`;

      // Check existing job first — never double-send active, sent, delivered, read, or ambiguous jobs
      const existing: any = await WhatsAppMessage.findOne({
        $or: [
          { dispatchKey },
          { referenceId: ctx.invoice._id, messageType: 'invoice', status: { $in: ACTIVE_OR_SENT_STATUSES } },
        ],
      }).sort({ createdAt: -1 });

      if (existing) {
        if (ACTIVE_OR_SENT_STATUSES.includes(existing.status) && !(existing.status === 'ambiguous_review_required' && opts.confirmAmbiguousOverride)) {
          return this.serializeInvoiceDeliveryResult(existing, {
            manualShareText: ctx.manualShareText,
            waMeUrl: ctx.waMeUrl,
            duplicatePrevented: true,
            autoSendEnabled: settings.autoSendInvoiceOnBilling,
            message:
              existing.status === 'ambiguous_review_required'
                ? 'Previous send outcome is ambiguous. Verify on WhatsApp before manual resend; duplicate auto-send blocked.'
                : `Invoice already processed (status: ${existing.status}); duplicate send prevented.`,
          });
        }
        // Existing failed safely -> delegate to retry path cleanly
        if (existing.status === 'failed' && !existing.ambiguousFailure) {
          return this.retryInvoiceMessage(invoiceId, {
            messageId: String(existing._id),
            triggeredBy: opts.triggeredBy || 'manual',
          });
        }
      }

      if (settings.requireCustomerConsent && !ctx.consent && opts.autoTriggered) {
        return {
          success: false,
          configured: this.isConfigured(),
          autoSendEnabled: settings.autoSendInvoiceOnBilling,
          status: 'skipped_not_opted_in',
          manualShareText: ctx.manualShareText,
          waMeUrl: ctx.waMeUrl,
          message: 'Customer consent (whatsappOptIn) is required before sending.',
        };
      }

      // Generate official sanitized PDF before external call
      const pdfResult = await generateInvoicePdfBuffer(invoiceId);
      const safeFilename = `${(ctx.invoice.invoiceNumber || invoiceId).replace(/[^a-zA-Z0-9._-]/g, '_')}.pdf`;

      let jobDoc: any;
      try {
        jobDoc = await WhatsAppMessage.create({
          farmerId: String(ctx.invoice.farmerId || 'WALK_IN'),
          farmerName: ctx.customerName,
          customerType: ctx.invoice.customerType || 'shop_farmer',
          phoneNumber: ctx.phoneNumber,
          direction: 'outbound',
          messageType: 'invoice',
          referenceId: ctx.invoice._id,
          invoiceNumber: ctx.invoice.invoiceNumber,
          dispatchKey,
          autoTriggered: Boolean(opts.autoTriggered),
          consentVerified: Boolean(ctx.consent),
          pdfGenerated: true,
          pdfSizeBytes: pdfResult.buffer.length,
          pdfIncluded: true,
          usageInstructionsIncluded: ctx.usageInstructions.length > 0,
          content: ctx.manualShareText,
          status: 'dispatching',
          ambiguousFailure: false,
          canRetrySafely: false,
          retryCount: 0,
          statusTimeline: [
            {
              status: 'dispatching',
              at: new Date(),
              source: opts.autoTriggered ? 'auto' : 'manual',
              note: `PDF generated (${pdfResult.buffer.length} bytes)`,
            },
          ],
          payload: {
            invoiceNumber: ctx.invoice.invoiceNumber,
            documentTitle: pdfResult.documentTitle,
            pdfFilename: safeFilename,
          },
        });
      } catch (dupErr: any) {
        if (dupErr?.code === 11000) {
          const raceWinner: any = await WhatsAppMessage.findOne({ dispatchKey }).lean();
          if (raceWinner) {
            return this.serializeInvoiceDeliveryResult(raceWinner, {
              manualShareText: ctx.manualShareText,
              waMeUrl: ctx.waMeUrl,
              duplicatePrevented: true,
              autoSendEnabled: settings.autoSendInvoiceOnBilling,
            });
          }
        }
        throw dupErr;
      }

      const attempt = await this.dispatchInvoiceOverCloudApi({
        phoneNumber: ctx.phoneNumber,
        pdfBuffer: pdfResult.buffer,
        filename: safeFilename,
        fallbackContent: ctx.manualShareText,
        templateParams: {
          customerName: ctx.customerName,
          shopName: String(pdfResult.contract?.company?.name || 'KAKATIYA AQUA NEEDS'),
          documentTitle: pdfResult.documentTitle,
          invoiceNumber: String(ctx.invoice.invoiceNumber || invoiceId),
          dateLabel: fmtIstShortDate(ctx.invoice.createdAt),
          netPayable: Number(ctx.totalRupees || 0).toFixed(2),
          paymentStatus: String(ctx.invoice.paymentStatus || ctx.invoice.status || 'FINALIZED').toUpperCase(),
        },
        settings,
      });

      const now = new Date();
      jobDoc.status = attempt.status;
      jobDoc.dispatchMode = attempt.dispatchMode;
      jobDoc.templateName = attempt.templateName;
      jobDoc.templateLanguage = attempt.templateLanguage;
      jobDoc.templateCategory = attempt.templateName ? 'UTILITY' : undefined;
      jobDoc.mediaId = attempt.mediaId;
      jobDoc.ambiguousFailure = attempt.ambiguousFailure;
      jobDoc.canRetrySafely = attempt.canRetrySafely;
      jobDoc.metaErrorCode = attempt.metaErrorCode;
      jobDoc.metaErrorMessage = attempt.metaErrorMessage;
      jobDoc.failureReason = attempt.failureReason;
      if (attempt.providerMessageId) jobDoc.providerMessageId = attempt.providerMessageId;
      if (attempt.ok) jobDoc.sentAt = now;
      if (attempt.status === 'failed' || attempt.status === 'ambiguous_review_required') jobDoc.failedAt = now;

      jobDoc.retryHistory = [
        {
          attemptAt: now,
          status: attempt.status,
          failureReason: attempt.failureReason,
          providerMessageId: attempt.providerMessageId,
          triggeredBy: opts.triggeredBy || 'staff',
          ambiguousFailure: attempt.ambiguousFailure,
          errorCode: attempt.metaErrorCode,
        },
      ];
      jobDoc.statusTimeline = [
        ...(jobDoc.statusTimeline || []),
        {
          status: attempt.status,
          at: now,
          source: 'api',
          note: attempt.ok ? `Accepted by Meta (${attempt.providerMessageId})` : attempt.failureReason,
          errorCode: attempt.metaErrorCode,
        },
      ];
      await jobDoc.save();

      if (attempt.templateName && attempt.ok) {
        await WhatsAppTemplate.updateOne({ name: attempt.templateName }, { $set: { lastUsed: now } }).catch(() => {});
      }

      return this.serializeInvoiceDeliveryResult(jobDoc, {
        manualShareText: ctx.manualShareText,
        waMeUrl: ctx.waMeUrl,
        autoSendEnabled: settings.autoSendInvoiceOnBilling,
      });
    } finally {
      inFlightInvoiceDispatches.delete(lockKey);
    }
  }

  /**
   * Safe retry for a failed WhatsApp invoice dispatch.
   * Refuses duplicate send if already sent/delivered/read OR if previous send had an AMBIGUOUS outcome.
   */
  static async retryInvoiceMessage(
    invoiceId: string,
    opts: { messageId?: string; triggeredBy?: string; confirmAmbiguousOverride?: boolean } = {}
  ) {
    const ctx = await this.prepareInvoiceContext(invoiceId);
    const settings = await this.getGlobalAutomationSettings();
    const query: any = opts.messageId
      ? { _id: opts.messageId }
      : { referenceId: invoiceId, messageType: 'invoice' };
    const existing: any = await WhatsAppMessage.findOne(query).sort({ createdAt: -1 });
    if (!existing) {
      return this.sendInvoiceById(invoiceId, { triggeredBy: opts.triggeredBy || 'retry', _ctx: ctx, _settings: settings });
    }

    if (['sent', 'delivered', 'read'].includes(existing.status)) {
      return this.serializeInvoiceDeliveryResult(existing, {
        manualShareText: ctx.manualShareText,
        waMeUrl: ctx.waMeUrl,
        duplicatePrevented: true,
        message: `Cannot retry — message already ${existing.status}.`,
      });
    }

    if (existing.status === 'dispatching' || existing.status === 'queued') {
      return this.serializeInvoiceDeliveryResult(existing, {
        manualShareText: ctx.manualShareText,
        waMeUrl: ctx.waMeUrl,
        duplicatePrevented: true,
        message: 'Message dispatch is currently in progress; retry blocked.',
      });
    }

    if ((existing.ambiguousFailure || existing.status === 'ambiguous_review_required') && !opts.confirmAmbiguousOverride) {
      return this.serializeInvoiceDeliveryResult(existing, {
        manualShareText: ctx.manualShareText,
        waMeUrl: ctx.waMeUrl,
        duplicatePrevented: true,
        message:
          'Retry blocked: previous attempt had an ambiguous Meta response and may already have delivered. Only an Admin override can resend after verification.',
      });
    }

    // Atomic state lock: claim transition failed -> dispatching
    const claimed: any = await WhatsAppMessage.findOneAndUpdate(
      {
        _id: existing._id,
        status: { $in: opts.confirmAmbiguousOverride ? ['failed', 'ambiguous_review_required'] : ['failed'] },
      },
      { $set: { status: 'dispatching' } },
      { new: true }
    );
    if (!claimed) {
      const latest = await WhatsAppMessage.findById(existing._id).lean();
      return this.serializeInvoiceDeliveryResult(latest || existing, {
        manualShareText: ctx.manualShareText,
        waMeUrl: ctx.waMeUrl,
        duplicatePrevented: true,
        message: 'Concurrent retry already claimed or message already completed.',
      });
    }

    const pdfResult = await generateInvoicePdfBuffer(invoiceId);
    const safeFilename = `${(ctx.invoice.invoiceNumber || invoiceId).replace(/[^a-zA-Z0-9._-]/g, '_')}.pdf`;

    const attempt = await this.dispatchInvoiceOverCloudApi({
      phoneNumber: claimed.phoneNumber || ctx.phoneNumber,
      pdfBuffer: pdfResult.buffer,
      filename: safeFilename,
      fallbackContent: ctx.manualShareText,
      templateParams: {
        customerName: ctx.customerName,
        shopName: String(pdfResult.contract?.company?.name || 'KAKATIYA AQUA NEEDS'),
        documentTitle: pdfResult.documentTitle,
        invoiceNumber: String(ctx.invoice.invoiceNumber || invoiceId),
        dateLabel: fmtIstShortDate(ctx.invoice.createdAt),
        netPayable: Number(ctx.totalRupees || 0).toFixed(2),
        paymentStatus: String(ctx.invoice.paymentStatus || ctx.invoice.status || 'FINALIZED').toUpperCase(),
      },
      settings,
    });

    const now = new Date();
    claimed.retryCount = Number(claimed.retryCount || 0) + 1;
    claimed.status = attempt.status;
    claimed.dispatchMode = attempt.dispatchMode;
    claimed.templateName = attempt.templateName;
    claimed.templateLanguage = attempt.templateLanguage;
    claimed.mediaId = attempt.mediaId || claimed.mediaId;
    claimed.pdfGenerated = true;
    claimed.pdfSizeBytes = pdfResult.buffer.length;
    claimed.ambiguousFailure = attempt.ambiguousFailure;
    claimed.canRetrySafely = attempt.canRetrySafely;
    claimed.metaErrorCode = attempt.metaErrorCode;
    claimed.metaErrorMessage = attempt.metaErrorMessage;
    claimed.failureReason = attempt.failureReason;
    if (attempt.providerMessageId) claimed.providerMessageId = attempt.providerMessageId;
    if (attempt.ok) claimed.sentAt = now;
    if (attempt.status === 'failed' || attempt.status === 'ambiguous_review_required') claimed.failedAt = now;

    claimed.retryHistory = [
      ...(claimed.retryHistory || []),
      {
        attemptAt: now,
        status: attempt.status,
        failureReason: attempt.failureReason,
        providerMessageId: attempt.providerMessageId,
        triggeredBy: opts.triggeredBy || 'retry',
        ambiguousFailure: attempt.ambiguousFailure,
        errorCode: attempt.metaErrorCode,
      },
    ];
    claimed.statusTimeline = [
      ...(claimed.statusTimeline || []),
      {
        status: attempt.status,
        at: now,
        source: opts.confirmAmbiguousOverride ? 'admin' : 'api',
        note: attempt.ok ? `Retry accepted (${attempt.providerMessageId})` : attempt.failureReason,
        errorCode: attempt.metaErrorCode,
      },
    ];
    await claimed.save();

    return this.serializeInvoiceDeliveryResult(claimed, {
      manualShareText: ctx.manualShareText,
      waMeUrl: ctx.waMeUrl,
      autoSendEnabled: settings.autoSendInvoiceOnBilling,
    });
  }

  static async getInvoiceDeliveryHistory(invoiceId: string) {
    const logs = await WhatsAppMessage.find({ referenceId: invoiceId, messageType: 'invoice' })
      .sort({ createdAt: -1 })
      .lean();
    const settings = await this.getGlobalAutomationSettings();
    return {
      configured: this.isConfigured(),
      autoSendEnabled: settings.autoSendInvoiceOnBilling,
      invoiceId,
      latest: logs[0] || null,
      logs,
    };
  }

  /**
   * Processes verified Meta Cloud API webhook notifications idempotently.
   * Updates `sent` / `delivered` / `read` / `failed` statuses & skips chat history imports.
   */
  static async processWebhookPayload(body: any): Promise<{
    statusesUpdated: number;
    incomingAcked: number;
    echoAcked: number;
    historySkipped: number;
  }> {
    let statusesUpdated = 0;
    let incomingAcked = 0;
    let echoAcked = 0;
    let historySkipped = 0;

    const entries = Array.isArray(body?.entry) ? body.entry : [];
    for (const entry of entries) {
      const wabaId = entry?.id ? String(entry.id) : undefined;
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const change of changes) {
        const field = String(change?.field || '');
        const value = change?.value || {};
        const phoneNumberId = value?.metadata?.phone_number_id ? String(value.metadata.phone_number_id) : undefined;

        if (field === 'history') {
          // Strict compliance: never import historical WhatsApp chats
          historySkipped += 1;
          await WhatsAppWebhookEvent.create({
            eventType: 'history_skipped',
            wabaId,
            phoneNumberId,
            summary: 'Historical chat sync skipped cleanly per policy.',
          }).catch(() => {});
          continue;
        }

        if (field === 'smb_message_echoes') {
          const echoes = Array.isArray(value?.message_echoes) ? value.message_echoes : Array.isArray(value?.messages) ? value.messages : [value];
          for (const echo of echoes) {
            echoAcked += 1;
            await WhatsAppWebhookEvent.create({
              eventType: 'smb_message_echo',
              wabaId,
              phoneNumberId,
              wamid: echo?.id ? String(echo.id) : undefined,
              summary: `Coexistence mobile echo (${echo?.type || 'message'})`,
            }).catch(() => {});
          }
          continue;
        }

        if (field === 'smb_app_state_sync' || field === 'account_update') {
          await WhatsAppWebhookEvent.create({
            eventType: field === 'account_update' ? 'account_update' : 'smb_app_state_sync',
            wabaId,
            phoneNumberId,
            summary: `Coexistence lifecycle event: ${field}`,
          }).catch(() => {});
          continue;
        }

        if (field === 'messages') {
          const statuses = Array.isArray(value?.statuses) ? value.statuses : [];
          for (const st of statuses) {
            const wamid = st?.id ? String(st.id) : '';
            const rawStatus = String(st?.status || '').toLowerCase();
            if (!wamid || !['sent', 'delivered', 'read', 'failed'].includes(rawStatus)) continue;

            const ts = st?.timestamp ? new Date(Number(st.timestamp) * 1000) : new Date();
            const eventKey = `${wamid}:${rawStatus}:${st?.timestamp || ''}`;
            const firstErr = Array.isArray(st?.errors) && st.errors.length > 0 ? st.errors[0] : null;
            const errCode = firstErr?.code != null ? String(firstErr.code) : undefined;
            const errMsg = firstErr?.title || firstErr?.message || firstErr?.error_data?.details;

            const msgDoc: any = await WhatsAppMessage.findOne({ providerMessageId: wamid });
            if (msgDoc) {
              const alreadyRecorded = (msgDoc.statusTimeline || []).some((e: any) => e.eventKey === eventKey);
              if (!alreadyRecorded) {
                const currentRank = STATUS_RANK[msgDoc.status] ?? 0;
                const nextRank = STATUS_RANK[rawStatus] ?? 0;

                if (rawStatus === 'failed') {
                  // Only mark failed if not already delivered/read
                  if (currentRank < STATUS_RANK.delivered) {
                    msgDoc.status = 'failed';
                    msgDoc.ambiguousFailure = false;
                    msgDoc.canRetrySafely = true;
                    msgDoc.failedAt = ts;
                    if (errCode) msgDoc.metaErrorCode = errCode;
                    if (errMsg) {
                      msgDoc.metaErrorMessage = errMsg;
                      msgDoc.failureReason = errMsg;
                    }
                  }
                } else if (nextRank >= currentRank || msgDoc.status === 'ambiguous_review_required') {
                  msgDoc.status = rawStatus;
                  msgDoc.ambiguousFailure = false;
                  msgDoc.canRetrySafely = false;
                  if (rawStatus === 'sent' && !msgDoc.sentAt) msgDoc.sentAt = ts;
                  if (rawStatus === 'delivered' && !msgDoc.deliveredAt) msgDoc.deliveredAt = ts;
                  if (rawStatus === 'read' && !msgDoc.readAt) msgDoc.readAt = ts;
                }

                msgDoc.statusTimeline = [
                  ...(msgDoc.statusTimeline || []),
                  {
                    status: rawStatus as WhatsAppMessageStatus,
                    at: ts,
                    source: 'webhook',
                    note: errMsg || `Meta webhook ${rawStatus}`,
                    errorCode: errCode,
                    eventKey,
                  },
                ];
                await msgDoc.save();
                statusesUpdated += 1;
              }
            }

            await WhatsAppWebhookEvent.create({
              eventType: 'status',
              wabaId,
              phoneNumberId,
              wamid,
              statusValue: rawStatus,
              summary: errMsg ? `${rawStatus} (${errCode}: ${errMsg})` : `Webhook status: ${rawStatus}`,
            }).catch(() => {});
          }

          const incoming = Array.isArray(value?.messages) ? value.messages : [];
          for (const inc of incoming) {
            incomingAcked += 1;
            await WhatsAppWebhookEvent.create({
              eventType: 'incoming_message',
              wabaId,
              phoneNumberId,
              wamid: inc?.id ? String(inc.id) : undefined,
              summary: `Inbound ${inc?.type || 'message'} received`,
            }).catch(() => {});
          }
        }
      }
    }

    return { statusesUpdated, incomingAcked, echoAcked, historySkipped };
  }

  private static async fetchMetaGraphGet(pathAndQuery: string, token: string, graphVersion: string) {
    try {
      const res = await fetch(`https://graph.facebook.com/${graphVersion}/${pathAndQuery.replace(/^\/+/, '')}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(12000),
      });
      const rawText = await res.text();
      let data: any = null;
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        data = null;
      }
      if (res.ok && data && !data.error) {
        return { ok: true as const, status: res.status, data };
      }
      const errObj = data?.error || {};
      const errInfo = explainMetaError(errObj.code, res.status, errObj.message || `HTTP ${res.status}`);
      return {
        ok: false as const,
        status: res.status,
        metaErrorCode: errInfo.metaErrorCode,
        message: errInfo.message,
        actionableHint: errInfo.actionableHint,
      };
    } catch (err: any) {
      return {
        ok: false as const,
        status: 0,
        metaErrorCode: 'NETWORK_ERROR',
        message: `Meta API connection error: ${err?.message || 'timeout'}`,
        actionableHint: 'Check outbound HTTPS access from staging server to graph.facebook.com.',
      };
    }
  }

  /**
   * Executes live read-only diagnostics against Meta Graph API using Render environment credentials.
   * Never exposes tokens, secrets, headers, or confidential fields. Syncs real template approval state to DB.
   */
  static async runMetaDiagnostics(opts: { templateName?: string; updatedBy?: string } = {}) {
    const cfg = getWhatsAppRuntimeConfig();
    const checkedAt = new Date();
    const settings = await this.getGlobalAutomationSettings();
    const targetTemplateName = String(opts.templateName || settings.utilityTemplateName || 'kakatiya_invoice_utility').trim();
    const targetTemplateLang = String(settings.utilityTemplateLanguage || 'en').trim();

    if (!cfg.configured) {
      const uncfgSnapshot = {
        checkedAt: checkedAt.toISOString(),
        overallStatus: 'unconfigured',
        config: this.getSafeConfigSummary(),
        checks: {
          token: { status: 'unconfigured', valid: false, message: 'WHATSAPP_API_TOKEN or WHATSAPP_PHONE_NUMBER_ID is missing.' },
          phoneNumber: { status: 'unconfigured', ok: false, phoneNumberIdMasked: maskIdentifier(cfg.phoneNumberId) },
          waba: { status: 'unconfigured', ok: false, wabaIdMasked: maskIdentifier(cfg.wabaId) },
          webhookSubscription: { status: 'unconfigured', subscribed: false },
          template: {
            status: 'NOT_CHECKED',
            name: targetTemplateName,
            approved: false,
            invoicePayloadCompatible: false,
          },
        },
        availableTemplates: [],
      };
      return uncfgSnapshot;
    }

    // 1. Validate token + check expiry metadata where available
    const [meRes, appRes] = await Promise.all([
      this.fetchMetaGraphGet('me?fields=id,name', cfg.token, cfg.graphVersion),
      this.fetchMetaGraphGet('app?fields=id,name', cfg.token, cfg.graphVersion),
    ]);

    let tokenValid = meRes.ok;
    let tokenOwnerName: string | null = meRes.ok ? String(meRes.data?.name || 'System User') : null;
    let expiresAt: string | null = null;
    let expiryNever: boolean | null = null;
    let expiryNote = 'Verified live via Meta Graph /me (set optional WHATSAPP_APP_ID to fetch debug_token expires_at metadata).';

    if (meRes.ok && cfg.appId && cfg.appSecret) {
      // Request debug_token safely via POST or appsecret_proof? Avoid putting WHATSAPP_API_TOKEN in GET query string; use /app + header info cleanly.
      expiryNote = `Token authenticated against Meta App ${appRes.ok ? appRes.data?.name || maskIdentifier(appRes.data?.id) : maskIdentifier(cfg.appId)}. Token validity verified live; never cached in clear text.`;
    }

    const tokenCheck = tokenValid
      ? {
          status: 'verified' as const,
          valid: true,
          tokenOwnerName,
          appName: appRes.ok ? String(appRes.data?.name || '') : undefined,
          appIdMasked: appRes.ok ? maskIdentifier(String(appRes.data?.id || '')) : undefined,
          expiresAt,
          expiresNever: expiryNever,
          note: expiryNote,
        }
      : {
          status: 'auth_failed' as const,
          valid: false,
          metaErrorCode: meRes.metaErrorCode,
          message: meRes.message,
          actionableHint: meRes.actionableHint,
        };

    // 2. Verify Phone Number ID access & WABA ID access + Webhook Subscriptions + Message Templates
    const phoneRes = await this.fetchMetaGraphGet(
      `${encodeURIComponent(cfg.phoneNumberId)}?fields=id,display_phone_number,verified_name,quality_rating,code_verification_status,account_mode,name_status`,
      cfg.token,
      cfg.graphVersion
    );

    const phoneCheck = phoneRes.ok
      ? {
          status: 'verified' as const,
          ok: true,
          phoneNumberIdMasked: maskIdentifier(cfg.phoneNumberId),
          isSandboxPhoneId: cfg.phoneNumberId === SANDBOX_TEST_PHONE_NUMBER_ID,
          displayPhoneNumber: phoneRes.data?.display_phone_number || null,
          verifiedName: phoneRes.data?.verified_name || null,
          qualityRating: phoneRes.data?.quality_rating || null,
          accountMode: phoneRes.data?.account_mode || null,
          codeVerificationStatus: phoneRes.data?.code_verification_status || null,
        }
      : {
          status: 'failed' as const,
          ok: false,
          phoneNumberIdMasked: maskIdentifier(cfg.phoneNumberId),
          isSandboxPhoneId: cfg.phoneNumberId === SANDBOX_TEST_PHONE_NUMBER_ID,
          metaErrorCode: phoneRes.metaErrorCode,
          message: phoneRes.message,
          actionableHint: phoneRes.actionableHint,
        };

    let wabaCheck: any = {
      status: cfg.wabaId ? 'not_checked' : 'unconfigured',
      ok: false,
      wabaIdMasked: maskIdentifier(cfg.wabaId),
      isSandboxWabaId: cfg.wabaId === SANDBOX_TEST_WABA_ID,
      message: cfg.wabaId ? undefined : 'WHATSAPP_WABA_ID is missing in Render staging environment.',
    };
    let webhookSubCheck: any = {
      status: cfg.wabaId ? 'not_checked' : 'unconfigured',
      subscribed: false,
      webhookVerifyTokenConfigured: Boolean(cfg.verifyToken),
      webhookAppSecretConfigured: Boolean(cfg.appSecret),
    };
    let templateCheck: any = {
      status: 'NOT_CHECKED',
      name: targetTemplateName,
      requestedLanguage: targetTemplateLang,
      approved: false,
      hasDocumentHeader: false,
      bodyParamCount: 0,
      expectedInvoiceBodyParams: INVOICE_TEMPLATE_EXPECTED_BODY_PARAMS,
      invoicePayloadCompatible: false,
      compatibilityMessage: cfg.wabaId ? undefined : 'Cannot inspect Meta templates without WHATSAPP_WABA_ID.',
    };
    let availableTemplates: any[] = [];

    if (cfg.wabaId) {
      const [wabaRes, subRes, tplRes] = await Promise.all([
        this.fetchMetaGraphGet(
          `${encodeURIComponent(cfg.wabaId)}?fields=id,name,currency,timezone_id,account_review_status`,
          cfg.token,
          cfg.graphVersion
        ),
        this.fetchMetaGraphGet(`${encodeURIComponent(cfg.wabaId)}/subscribed_apps`, cfg.token, cfg.graphVersion),
        this.fetchMetaGraphGet(
          `${encodeURIComponent(cfg.wabaId)}/message_templates?fields=name,status,category,language,components,rejected_reason&limit=50`,
          cfg.token,
          cfg.graphVersion
        ),
      ]);

      wabaCheck = wabaRes.ok
        ? {
            status: 'verified',
            ok: true,
            wabaIdMasked: maskIdentifier(cfg.wabaId),
            isSandboxWabaId: cfg.wabaId === SANDBOX_TEST_WABA_ID,
            name: wabaRes.data?.name || null,
            currency: wabaRes.data?.currency || null,
            timezoneId: wabaRes.data?.timezone_id || null,
            accountReviewStatus: wabaRes.data?.account_review_status || null,
          }
        : {
            status: 'failed',
            ok: false,
            wabaIdMasked: maskIdentifier(cfg.wabaId),
            isSandboxWabaId: cfg.wabaId === SANDBOX_TEST_WABA_ID,
            metaErrorCode: wabaRes.metaErrorCode,
            message: wabaRes.message,
            actionableHint: wabaRes.actionableHint,
          };

      if (subRes.ok) {
        const subApps = Array.isArray(subRes.data?.data) ? subRes.data.data : [];
        const subscribed = subApps.length > 0;
        webhookSubCheck = {
          status: subscribed ? 'verified' : 'not_subscribed',
          subscribed,
          subscribedCount: subApps.length,
          apps: subApps.map((a: any) => ({
            name: a?.whatsapp_business_api_data?.name || a?.name || 'Meta App',
            idMasked: maskIdentifier(String(a?.whatsapp_business_api_data?.id || a?.id || '')),
          })),
          webhookVerifyTokenConfigured: Boolean(cfg.verifyToken),
          webhookAppSecretConfigured: Boolean(cfg.appSecret),
          actionableHint: subscribed
            ? undefined
            : 'WABA webhook is not subscribed to this Meta App. Subscribe "messages" webhook in Meta App Dashboard -> WhatsApp -> Configuration.',
        };
      } else {
        webhookSubCheck = {
          status: 'failed',
          subscribed: false,
          webhookVerifyTokenConfigured: Boolean(cfg.verifyToken),
          webhookAppSecretConfigured: Boolean(cfg.appSecret),
          metaErrorCode: subRes.metaErrorCode,
          message: subRes.message,
          actionableHint: subRes.actionableHint,
        };
      }

      if (tplRes.ok) {
        const rawTemplates = Array.isArray(tplRes.data?.data) ? tplRes.data.data : [];
        availableTemplates = rawTemplates.map((tpl: any) => {
          const comps = Array.isArray(tpl.components) ? tpl.components : [];
          const headerComp = comps.find((c: any) => String(c.type || '').toUpperCase() === 'HEADER');
          const bodyComp = comps.find((c: any) => String(c.type || '').toUpperCase() === 'BODY');
          const headerFormat = headerComp ? String(headerComp.format || 'TEXT').toUpperCase() : 'NONE';
          const bodyParamCount = countMetaBodyParams(bodyComp?.text);
          const tplStatus = String(tpl.status || 'UNKNOWN').toUpperCase();
          const category = String(tpl.category || 'UTILITY').toUpperCase();
          const hasDocumentHeader = headerFormat === 'DOCUMENT';
          const invoiceCompatible =
            tplStatus === 'APPROVED' &&
            category === 'UTILITY' &&
            hasDocumentHeader &&
            bodyParamCount === INVOICE_TEMPLATE_EXPECTED_BODY_PARAMS;

          return {
            name: String(tpl.name),
            language: String(tpl.language || 'en'),
            status: tplStatus,
            category,
            headerFormat,
            hasDocumentHeader,
            bodyParamCount,
            bodyPreview: bodyComp?.text ? String(bodyComp.text).slice(0, 240) : '',
            rejectedReason: tpl.rejected_reason || undefined,
            invoicePayloadCompatible: invoiceCompatible,
          };
        });

        // Sync fetched Meta statuses into local WhatsAppTemplate collection safely
        const canWriteTpl =
          mongoose.connection.readyState === 1 ||
          WhatsAppTemplate.findOneAndUpdate !== mongoose.Model.findOneAndUpdate;
        if (canWriteTpl) {
          for (const mt of availableTemplates) {
            const mappedApproval =
              mt.status === 'APPROVED' ? 'approved' : mt.status === 'REJECTED' ? 'rejected' : 'pending';
            await WhatsAppTemplate.findOneAndUpdate(
              { name: mt.name },
              {
                $set: {
                  name: mt.name,
                  language: mt.language,
                  category: ['UTILITY', 'MARKETING', 'AUTHENTICATION'].includes(mt.category) ? mt.category : 'UTILITY',
                  headerFormat: ['NONE', 'DOCUMENT', 'TEXT'].includes(mt.headerFormat) ? mt.headerFormat : 'NONE',
                  metaApprovalStatus: mappedApproval,
                  content: mt.bodyPreview || undefined,
                  isActive: mt.status === 'APPROVED',
                },
                $setOnInsert: {
                  type: mt.hasDocumentHeader ? 'invoice' : 'custom',
                },
              },
              { upsert: true }
            ).catch(() => {});
          }
        }

        const matched =
          availableTemplates.find((t) => t.name === targetTemplateName && t.language === targetTemplateLang) ||
          availableTemplates.find((t) => t.name === targetTemplateName);

        if (!matched) {
          templateCheck = {
            status: 'NOT_FOUND',
            name: targetTemplateName,
            requestedLanguage: targetTemplateLang,
            approved: false,
            hasDocumentHeader: false,
            bodyParamCount: 0,
            expectedInvoiceBodyParams: INVOICE_TEMPLATE_EXPECTED_BODY_PARAMS,
            invoicePayloadCompatible: false,
            compatibilityMessage: `Template "${targetTemplateName}" was not found in Meta WABA ${maskIdentifier(cfg.wabaId)}. Create & get it APPROVED with HEADER=DOCUMENT and 7 body variables ({{1}}..{{7}}) in Meta WhatsApp Manager.`,
          };
        } else {
          const issues: string[] = [];
          if (matched.status !== 'APPROVED') issues.push(`Meta status is ${matched.status} (must be APPROVED)`);
          if (matched.category !== 'UTILITY') issues.push(`Category is ${matched.category} (recommended UTILITY)`);
          if (!matched.hasDocumentHeader) issues.push(`Header is ${matched.headerFormat} (invoice PDF requires DOCUMENT)`);
          if (matched.bodyParamCount !== INVOICE_TEMPLATE_EXPECTED_BODY_PARAMS) {
            issues.push(`Template body defines ${matched.bodyParamCount} variables; invoice dispatch sends ${INVOICE_TEMPLATE_EXPECTED_BODY_PARAMS}`);
          }
          templateCheck = {
            status: matched.status,
            name: matched.name,
            language: matched.language,
            requestedLanguage: targetTemplateLang,
            category: matched.category,
            approved: matched.status === 'APPROVED',
            headerFormat: matched.headerFormat,
            hasDocumentHeader: matched.hasDocumentHeader,
            bodyParamCount: matched.bodyParamCount,
            expectedInvoiceBodyParams: INVOICE_TEMPLATE_EXPECTED_BODY_PARAMS,
            invoicePayloadCompatible: matched.invoicePayloadCompatible,
            rejectedReason: matched.rejectedReason,
            compatibilityMessage: issues.length === 0
              ? `Verified APPROVED on Meta with DOCUMENT header and ${matched.bodyParamCount} invoice body parameters.`
              : issues.join('; '),
          };
        }
      } else {
        templateCheck = {
          status: 'ERROR',
          name: targetTemplateName,
          requestedLanguage: targetTemplateLang,
          approved: false,
          hasDocumentHeader: false,
          bodyParamCount: 0,
          expectedInvoiceBodyParams: INVOICE_TEMPLATE_EXPECTED_BODY_PARAMS,
          invoicePayloadCompatible: false,
          metaErrorCode: tplRes.metaErrorCode,
          compatibilityMessage: tplRes.message,
          actionableHint: tplRes.actionableHint,
        };
      }
    }

    const overallStatus = !tokenValid
      ? 'auth_failed'
      : phoneCheck.ok && wabaCheck.ok
        ? 'verified'
        : 'partial_error';

    const verifiedInvoiceApproval = Boolean(templateCheck.approved && templateCheck.invoicePayloadCompatible);
    const snapshot = {
      checkedAt: checkedAt.toISOString(),
      overallStatus,
      sandboxPolicyEligible: Boolean(
        cfg.phoneNumberId === SANDBOX_TEST_PHONE_NUMBER_ID && cfg.wabaId === SANDBOX_TEST_WABA_ID && tokenValid && phoneCheck.ok && wabaCheck.ok
      ),
      config: {
        ...this.getSafeConfigSummary(),
        status: tokenValid ? (overallStatus === 'verified' ? 'verified' : 'auth_failed') : 'auth_failed',
        metaTokenStatus: tokenValid ? 'verified' : 'auth_failed',
        metaLastCheckedAt: checkedAt.toISOString(),
      },
      checks: {
        token: tokenCheck,
        phoneNumber: phoneCheck,
        waba: wabaCheck,
        webhookSubscription: webhookSubCheck,
        template: templateCheck,
      },
      availableTemplates,
    };

    // Persist verified non-secret diagnostics status to `whatsapp_global` (never touching autoSendInvoiceOnBilling)
    await WhatsAppAlertSetting.findOneAndUpdate(
      { alertType: 'whatsapp_global' },
      {
        $set: {
          alertType: 'whatsapp_global',
          metaTokenStatus: tokenValid ? 'verified' : 'auth_failed',
          metaLastCheckedAt: checkedAt,
          metaTemplateVerifiedApproved: verifiedInvoiceApproval,
          utilityTemplateApproved: verifiedInvoiceApproval,
          metaTemplateVerifiedName: verifiedInvoiceApproval ? templateCheck.name : '',
          metaTemplateVerifiedLanguage: verifiedInvoiceApproval ? templateCheck.language : '',
          metaTemplateStatus: templateCheck.status,
          metaDiagnosticsSnapshot: {
            checkedAt: snapshot.checkedAt,
            overallStatus: snapshot.overallStatus,
            tokenValid: tokenCheck.valid,
            phoneOk: phoneCheck.ok,
            wabaOk: wabaCheck.ok,
            webhookSubscribed: webhookSubCheck.subscribed,
            templateStatus: templateCheck.status,
            invoicePayloadCompatible: templateCheck.invoicePayloadCompatible,
          },
          ...(opts.updatedBy ? { updatedBy: opts.updatedBy } : {}),
        },
      },
      { upsert: true }
    ).catch(() => {});

    return snapshot;
  }

  /**
   * Sends ONE isolated approved template test message strictly via Sandbox Test Number (1492104770655248)
   * & WABA (4793462374314104) to the single allowlisted recipient (+917382279533).
   * Never reads or exposes real farmer/invoice data.
   */
  static async sendSandboxTestTemplate(opts: {
    recipient?: string;
    templateName: string;
    templateLanguage?: string;
    confirmSandboxSend?: boolean;
    idempotencyKey?: string;
    triggeredBy: string;
  }) {
    const cfg = getWhatsAppRuntimeConfig();
    if (!cfg.configured) {
      throw Object.assign(new Error('Meta WhatsApp credentials are not configured on this server.'), {
        statusCode: 503,
        code: 'WHATSAPP_NOT_CONFIGURED',
      });
    }
    if (cfg.phoneNumberId !== SANDBOX_TEST_PHONE_NUMBER_ID || cfg.wabaId !== SANDBOX_TEST_WABA_ID) {
      throw Object.assign(
        new Error('Sandbox test send blocked: active Phone Number ID or WABA ID does not match the authorized Meta Sandbox environment.'),
        { statusCode: 403, code: 'SANDBOX_ENV_LOCKED' }
      );
    }

    const cleanRecipient = formatWaPhone(opts.recipient || SANDBOX_ALLOWED_RECIPIENT);
    if (cleanRecipient !== SANDBOX_ALLOWED_RECIPIENT) {
      throw Object.assign(
        new Error(`Sandbox test recipient locked: only +${SANDBOX_ALLOWED_RECIPIENT} is permitted for sandbox verification.`),
        { statusCode: 403, code: 'SANDBOX_RECIPIENT_LOCKED' }
      );
    }
    if (!opts.confirmSandboxSend) {
      throw Object.assign(new Error('Explicit confirmation (confirmSandboxSend: true) is required before sending.'), {
        statusCode: 400,
        code: 'SANDBOX_CONFIRMATION_REQUIRED',
      });
    }

    const cleanTemplateName = String(opts.templateName || '').trim();
    if (!cleanTemplateName) {
      throw Object.assign(new Error('templateName is required.'), { statusCode: 400, code: 'TEMPLATE_REQUIRED' });
    }

    const rawIdem = String(opts.idempotencyKey || `sandbox-${cleanTemplateName}-${Date.now()}`).trim();
    const dispatchKey = `sandbox_test:${rawIdem}`;

    const existing: any = await WhatsAppMessage.findOne({ dispatchKey }).lean().catch(() => null);
    if (existing) {
      return this.serializeInvoiceDeliveryResult(existing, {
        duplicatePrevented: true,
        message: `Duplicate sandbox test prevented (existing status: ${existing.status}).`,
      });
    }

    // Live verify template approval & structure directly from Meta WABA before sending
    const diag = await this.runMetaDiagnostics({ templateName: cleanTemplateName, updatedBy: opts.triggeredBy });
    const tokenCheckResult: any = diag.checks.token;
    if (!tokenCheckResult.valid) {
      throw Object.assign(new Error(tokenCheckResult.message || 'Meta System User token failed live verification.'), {
        statusCode: 502,
        code: 'META_AUTH_FAILED',
        metaErrorCode: tokenCheckResult.metaErrorCode,
        actionableHint: tokenCheckResult.actionableHint,
      });
    }

    const matched = (diag.availableTemplates || []).find(
      (t: any) =>
        t.name === cleanTemplateName &&
        (!opts.templateLanguage || t.language === String(opts.templateLanguage).trim())
    ) || (diag.availableTemplates || []).find((t: any) => t.name === cleanTemplateName);

    if (!matched || matched.status !== 'APPROVED') {
      throw Object.assign(
        new Error(
          `Template "${cleanTemplateName}" is ${matched ? matched.status : 'NOT_FOUND'} on Meta WABA (must be APPROVED before testing).`
        ),
        {
          statusCode: 409,
          code: 'TEMPLATE_NOT_APPROVED',
          metaStatus: matched?.status || 'NOT_FOUND',
          actionableHint: 'Select an APPROVED Meta template (such as hello_world if kakatiya_invoice_utility is not yet approved).',
        }
      );
    }

    const components: any[] = [];
    let mediaId: string | undefined;
    let pdfSizeBytes: number | undefined;
    if (matched.hasDocumentHeader) {
      const testPdfBuffer = await generateSandboxTestPdfBuffer();
      pdfSizeBytes = testPdfBuffer.length;
      const up = await this.uploadPdfMedia({
        pdfBuffer: testPdfBuffer,
        filename: 'SANDBOX-TEST.pdf',
        token: cfg.token,
        phoneNumberId: cfg.phoneNumberId,
        graphVersion: cfg.graphVersion,
      });
      if (!up.ok) {
        const hintInfo = explainMetaError(up.metaErrorCode, 400, up.failureReason);
        throw Object.assign(new Error(hintInfo.message), {
          statusCode: 502,
          code: 'SANDBOX_MEDIA_UPLOAD_FAILED',
          metaErrorCode: hintInfo.metaErrorCode,
          actionableHint: hintInfo.actionableHint,
        });
      }
      mediaId = up.mediaId;
      components.push({
        type: 'header',
        parameters: [{ type: 'document', document: { id: mediaId, filename: 'SANDBOX-TEST.pdf' } }],
      });
    }

    if (matched.bodyParamCount > 0) {
      const syntheticVars = [
        'Sandbox Owner Test',
        'KAKATIYA AQUA NEEDS',
        'SANDBOX TEST INVOICE',
        'SANDBOX-001',
        fmtIstShortDate(new Date()),
        '100.00',
        'TEST_ONLY',
      ];
      components.push({
        type: 'body',
        parameters: Array.from({ length: matched.bodyParamCount }, (_, idx) => ({
          type: 'text',
          text: syntheticVars[idx] || `Param-${idx + 1}`,
        })),
      });
    }

    let jobDoc: any;
    try {
      jobDoc = await WhatsAppMessage.create({
        farmerId: 'SANDBOX_TEST',
        farmerName: 'Sandbox Owner Test (+917382279533)',
        customerType: 'sandbox_test',
        phoneNumber: cleanRecipient,
        direction: 'outbound',
        messageType: 'sandbox_test',
        invoiceNumber: 'SANDBOX-TEST-001',
        dispatchKey,
        dispatchMode: matched.hasDocumentHeader ? 'utility_template_pdf' : 'text_fallback',
        autoTriggered: false,
        consentVerified: true,
        templateName: matched.name,
        templateLanguage: matched.language,
        templateCategory: matched.category,
        mediaId,
        pdfGenerated: Boolean(matched.hasDocumentHeader),
        pdfIncluded: Boolean(matched.hasDocumentHeader),
        pdfSizeBytes,
        status: 'dispatching',
        ambiguousFailure: false,
        canRetrySafely: false,
        retryCount: 0,
        statusTimeline: [
          {
            status: 'dispatching',
            at: new Date(),
            source: 'admin',
            note: `Sending approved template "${matched.name}" (${matched.language}) via Sandbox Phone ID`,
          },
        ],
        payload: {
          sandboxOnly: true,
          templateName: matched.name,
          language: matched.language,
          headerFormat: matched.headerFormat,
          bodyParamCount: matched.bodyParamCount,
        },
      });
    } catch (dupErr: any) {
      if (dupErr?.code === 11000) {
        const winner: any = await WhatsAppMessage.findOne({ dispatchKey }).lean();
        if (winner) {
          return this.serializeInvoiceDeliveryResult(winner, { duplicatePrevented: true });
        }
      }
      throw dupErr;
    }

    const messageBody: any = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: cleanRecipient,
      type: 'template',
      template: {
        name: matched.name,
        language: { code: matched.language },
        ...(components.length > 0 ? { components } : {}),
      },
    };

    const now = new Date();
    try {
      const res = await fetch(`https://graph.facebook.com/${cfg.graphVersion}/${cfg.phoneNumberId}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(messageBody),
        signal: AbortSignal.timeout(15000),
      });
      const rawText = await res.text();
      let data: any = null;
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        data = null;
      }

      if (res.ok && data?.messages?.[0]?.id) {
        jobDoc.status = 'sent';
        jobDoc.providerMessageId = String(data.messages[0].id);
        jobDoc.sentAt = now;
        jobDoc.ambiguousFailure = false;
        jobDoc.canRetrySafely = false;
        jobDoc.statusTimeline = [
          ...(jobDoc.statusTimeline || []),
          { status: 'sent', at: now, source: 'api', note: `Accepted by Meta Sandbox (${jobDoc.providerMessageId})` },
        ];
        await jobDoc.save();
        return {
          ...this.serializeInvoiceDeliveryResult(jobDoc, { message: `Sandbox template "${matched.name}" sent to +${SANDBOX_ALLOWED_RECIPIENT}.` }),
          actionableHint: 'Watch Delivery Timeline below for webhook callbacks (sent -> delivered -> read).',
        };
      }

      if (res.status >= 400 && res.status < 500 && data?.error) {
        const hintInfo = explainMetaError(data.error.code, res.status, data.error.message);
        jobDoc.status = 'failed';
        jobDoc.failedAt = now;
        jobDoc.ambiguousFailure = false;
        jobDoc.canRetrySafely = true;
        jobDoc.metaErrorCode = hintInfo.metaErrorCode;
        jobDoc.metaErrorMessage = hintInfo.message;
        jobDoc.failureReason = hintInfo.message;
        jobDoc.statusTimeline = [
          ...(jobDoc.statusTimeline || []),
          { status: 'failed', at: now, source: 'api', note: hintInfo.message, errorCode: hintInfo.metaErrorCode },
        ];
        await jobDoc.save();
        return {
          ...this.serializeInvoiceDeliveryResult(jobDoc, { message: hintInfo.message }),
          actionableHint: hintInfo.actionableHint,
        };
      }

      jobDoc.status = 'ambiguous_review_required';
      jobDoc.failedAt = now;
      jobDoc.ambiguousFailure = true;
      jobDoc.canRetrySafely = false;
      jobDoc.metaErrorCode = data?.error?.code ? String(data.error.code) : String(res.status);
      jobDoc.failureReason = `Ambiguous Meta response (HTTP ${res.status}); check personal test WhatsApp before retrying.`;
      jobDoc.statusTimeline = [
        ...(jobDoc.statusTimeline || []),
        { status: 'ambiguous_review_required', at: now, source: 'api', note: jobDoc.failureReason, errorCode: jobDoc.metaErrorCode },
      ];
      await jobDoc.save();
      return this.serializeInvoiceDeliveryResult(jobDoc, { message: jobDoc.failureReason });
    } catch (err: any) {
      jobDoc.status = 'ambiguous_review_required';
      jobDoc.failedAt = now;
      jobDoc.ambiguousFailure = true;
      jobDoc.canRetrySafely = false;
      jobDoc.failureReason = `Ambiguous network timeout during Sandbox dispatch (${err?.message || 'timeout'}).`;
      jobDoc.statusTimeline = [
        ...(jobDoc.statusTimeline || []),
        { status: 'ambiguous_review_required', at: now, source: 'api', note: jobDoc.failureReason },
      ];
      await jobDoc.save();
      return this.serializeInvoiceDeliveryResult(jobDoc, { message: jobDoc.failureReason });
    }
  }
}
