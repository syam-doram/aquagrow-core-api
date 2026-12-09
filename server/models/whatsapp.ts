// whatsapp.ts — WhatsApp Cloud API Messaging, Dispatch Locks, Templates & Settings for Shop ERP
//
// NOTE: `WhatsAppJob` (for legacy AquaGrow mobile PDF delivery) remains isolated in db.ts.
// All indexes are declared with `autoIndex: false` so no unapproved staging DB index mutations occur.
import mongoose from 'mongoose';

export type WhatsAppMessageStatus =
  | 'queued'
  | 'dispatching'
  | 'pending'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'failed'
  | 'ambiguous_review_required'
  | 'skipped';

const VALID_STATUSES: WhatsAppMessageStatus[] = [
  'queued',
  'dispatching',
  'pending',
  'sent',
  'delivered',
  'read',
  'failed',
  'ambiguous_review_required',
  'skipped',
];

const WhatsAppRetryAttemptSchema = new mongoose.Schema(
  {
    attemptAt:         { type: Date, default: Date.now },
    status:            { type: String, enum: VALID_STATUSES, required: true },
    failureReason:     { type: String },
    providerMessageId: { type: String },
    triggeredBy:       { type: String },
    ambiguousFailure:  { type: Boolean, default: false },
    errorCode:         { type: String },
  },
  { _id: false }
);

const WhatsAppStatusTimelineSchema = new mongoose.Schema(
  {
    status:    { type: String, enum: VALID_STATUSES, required: true },
    at:        { type: Date, default: Date.now },
    source:    { type: String, default: 'system' }, // 'api' | 'webhook' | 'admin' | 'system'
    note:      { type: String },
    errorCode: { type: String },
    eventKey:  { type: String }, // idempotent webhook event dedup key
  },
  { _id: false }
);

const WhatsAppMessageSchema = new mongoose.Schema(
  {
    farmerId:                  { type: String },
    farmerName:                { type: String },
    customerType:              { type: String },
    phoneNumber:               { type: String },
    direction:                 { type: String, enum: ['outbound', 'inbound'], default: 'outbound' },
    messageType: {
      type: String,
      enum: ['invoice', 'expiry_alert', 'payment_reminder', 'thank_you', 'dosage_instructions', 'sandbox_test'],
    },
    referenceId:               { type: mongoose.Schema.Types.ObjectId },
    invoiceNumber:             { type: String },
    dispatchKey:               { type: String }, // unique active/completed job key for atomic duplicate prevention
    dispatchMode: {
      type: String,
      enum: [
        'utility_template_pdf',
        'csw_document_pdf',
        'text_fallback',
        'manual_fallback',
        'disabled_by_admin',
        'skipped_no_consent',
      ],
    },
    autoTriggered:             { type: Boolean, default: false },
    consentVerified:           { type: Boolean, default: false },
    templateName:              { type: String },
    templateLanguage:          { type: String },
    templateCategory:          { type: String },
    mediaId:                   { type: String },
    pdfIncluded:               { type: Boolean, default: false },
    pdfGenerated:              { type: Boolean, default: false },
    pdfSizeBytes:              { type: Number, min: 0 },
    usageInstructionsIncluded: { type: Boolean, default: false },
    status: {
      type: String,
      enum: VALID_STATUSES,
      default: 'pending',
    },
    ambiguousFailure:          { type: Boolean, default: false },
    canRetrySafely:            { type: Boolean, default: true },
    metaErrorCode:             { type: String },
    metaErrorMessage:          { type: String },
    retryCount:                { type: Number, default: 0 },
    retryHistory:              [WhatsAppRetryAttemptSchema],
    statusTimeline:            [WhatsAppStatusTimelineSchema],
    providerMessageId:         { type: String },
    failureReason:             { type: String },
    sentAt:                    { type: Date },
    deliveredAt:               { type: Date },
    readAt:                    { type: Date },
    failedAt:                  { type: Date },
    payload:                   { type: mongoose.Schema.Types.Mixed },
    content:                   { type: String },
  },
  { timestamps: true, collection: 'whatsappmessages', autoIndex: false }
);

// Declared metadata indexes (managed manually / via migration script because autoIndex: false)
WhatsAppMessageSchema.index(
  { dispatchKey: 1 },
  { unique: true, partialFilterExpression: { dispatchKey: { $type: 'string' } } }
);
WhatsAppMessageSchema.index({ providerMessageId: 1 }, { sparse: true });
WhatsAppMessageSchema.index({ referenceId: 1, messageType: 1, createdAt: -1 });

export const WhatsAppMessage =
  mongoose.models['WhatsAppMessage'] ?? mongoose.model('WhatsAppMessage', WhatsAppMessageSchema);

// ── WhatsAppTemplate ──────────────────────────────────────────────────────────
const WhatsAppTemplateSchema = new mongoose.Schema(
  {
    name:               { type: String, unique: true },
    content:            { type: String },
    type:               { type: String, default: 'invoice' },
    language:           { type: String, default: 'en' },
    category:           { type: String, enum: ['UTILITY', 'MARKETING', 'AUTHENTICATION', 'CUSTOM'], default: 'UTILITY' },
    headerFormat:       { type: String, enum: ['NONE', 'DOCUMENT', 'TEXT'], default: 'DOCUMENT' },
    metaApprovalStatus: { type: String, enum: ['pending', 'approved', 'rejected', 'local_draft'], default: 'local_draft' },
    lastUsed:           { type: Date },
    isActive:           { type: Boolean, default: true },
  },
  { timestamps: true, collection: 'whatsapptemplates', autoIndex: false }
);

export const WhatsAppTemplate =
  mongoose.models['WhatsAppTemplate'] ?? mongoose.model('WhatsAppTemplate', WhatsAppTemplateSchema);

// ── WhatsAppAlertSetting ──────────────────────────────────────────────────────
// Preserves legacy 'batch_expiry' doc while storing 'whatsapp_global' automation settings.
const WhatsAppAlertSettingSchema = new mongoose.Schema(
  {
    alertType:                     { type: String, unique: true },
    enabled:                       { type: Boolean, default: false },
    daysBeforeExpiry:              { type: [Number], default: [30, 15, 7] },
    sendTime:                      { type: String, default: '09:00' },
    autoSendInvoiceOnBilling:      { type: Boolean, default: false }, // STRICTLY disabled by default
    sendPaymentConfirmation:       { type: Boolean, default: false },
    requireCustomerConsent:        { type: Boolean, default: true },
    utilityTemplateName:           { type: String, default: 'kakatiya_invoice_utility' },
    utilityTemplateLanguage:       { type: String, default: 'en' },
    utilityTemplateApproved:       { type: Boolean, default: false },
    metaTemplateVerifiedApproved:  { type: Boolean, default: false },
    metaTemplateVerifiedName:      { type: String, default: '' },
    metaTemplateVerifiedLanguage:  { type: String, default: '' },
    metaTemplateStatus:            { type: String, default: 'NOT_CHECKED' },
    metaTokenStatus: {
      type: String,
      enum: ['unconfigured', 'not_checked', 'verified', 'auth_failed'],
      default: 'not_checked',
    },
    metaLastCheckedAt:             { type: Date },
    metaDiagnosticsSnapshot:       { type: mongoose.Schema.Types.Mixed },
    useDocumentCswFallback:        { type: Boolean, default: false },
    creditRemindersEnabled:        { type: Boolean, default: false },
    creditDaysAfterDue:            { type: Number, default: 7 },
    invoiceTemplateId:             { type: String, default: '' },
    creditTemplateId:              { type: String, default: '' },
    updatedBy:                     { type: String },
  },
  { timestamps: true, collection: 'whatsappalertsettings', autoIndex: false }
);

export const WhatsAppAlertSetting =
  mongoose.models['WhatsAppAlertSetting'] ??
  mongoose.model('WhatsAppAlertSetting', WhatsAppAlertSettingSchema);

// ── WhatsAppWebhookEvent (Sanitized Status & Coexistence Audit Trail) ─────────
// Explicitly skips historical chat import while logging statuses and echo acks safely.
const WhatsAppWebhookEventSchema = new mongoose.Schema(
  {
    eventType:     { type: String, required: true }, // 'status' | 'incoming_message' | 'smb_message_echo' | 'smb_app_state_sync' | 'account_update' | 'history_skipped'
    wamid:         { type: String },
    phoneNumberId: { type: String },
    wabaId:        { type: String },
    statusValue:   { type: String },
    summary:       { type: String },
    receivedAt:    { type: Date, default: Date.now },
  },
  { timestamps: true, collection: 'whatsappwebhookevents', autoIndex: false }
);

export const WhatsAppWebhookEvent =
  mongoose.models['WhatsAppWebhookEvent'] ??
  mongoose.model('WhatsAppWebhookEvent', WhatsAppWebhookEventSchema);
