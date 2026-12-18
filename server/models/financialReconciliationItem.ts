// financialReconciliationItem.ts — Historical Financial Register & Anomaly Reconciliation Queue (Phase 6)
import mongoose from 'mongoose';

export const RECONCILIATION_ITEM_CATEGORIES = [
  'HISTORICAL_MONEY_MOVEMENT',
  'PROCUREMENT_EXPENSE_ANOMALY',
  'ORPHAN_GRN_DISCREPANCY',
  'DELETED_AUDIT_PAYMENT_CLUE',
  'DAYCLOSE_UNRESOLVED',
  'PRODUCT_TAX_PRICING_REVIEW',
] as const;

export const RECONCILIATION_STATUSES = [
  'RECONCILIATION_REQUIRED',
  'POSTED_TO_ACCOUNT',
  'MARKED_PRE_CUTOFF',
  'DISMISSED_AUDITED',
] as const;

const ReconciliationAuditSchema = new mongoose.Schema(
  {
    action: { type: String, required: true, trim: true },
    actorId: { type: String, required: true },
    actorName: { type: String, trim: true },
    at: { type: Date, required: true, default: Date.now },
    reason: { type: String, trim: true },
    metadata: { type: mongoose.Schema.Types.Mixed },
  },
  { _id: false }
);

const FinancialReconciliationItemSchema = new mongoose.Schema(
  {
    tenantId: { type: String, default: 'shop', index: true },
    queueKey: { type: String, required: true, trim: true },
    category: {
      type: String,
      enum: RECONCILIATION_ITEM_CATEGORIES,
      required: true,
      index: true,
    },
    sourceModule: { type: String, required: true, trim: true },
    sourceId: { type: String, required: true, trim: true },
    sourceNumber: { type: String, trim: true },
    transactionDate: { type: Date },
    transactionDateKey: { type: String, trim: true },
    direction: {
      type: String,
      enum: ['MONEY_IN', 'MONEY_OUT', 'NONE'],
      default: 'NONE',
    },
    amountPaise: { type: Number, default: 0, min: 0 },
    amount: { type: Number, default: 0, min: 0 },
    paymentMethod: { type: String, trim: true },
    suggestedAccountType: {
      type: String,
      enum: ['CASH_COUNTER', 'BANK', 'UPI_CLEARING', 'NONE'],
      default: 'NONE',
    },
    counterpartyName: { type: String, trim: true },
    counterpartyId: { type: String, trim: true },
    reasonCode: { type: String, required: true, trim: true },
    summary: { type: String, required: true, trim: true },
    evidence: { type: mongoose.Schema.Types.Mixed },
    status: {
      type: String,
      enum: RECONCILIATION_STATUSES,
      default: 'RECONCILIATION_REQUIRED',
      index: true,
    },
    resolvedAccountId: { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialAccount' },
    resolvedAccountName: { type: String, trim: true },
    resolvedTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialTransaction' },
    resolvedTransactionRef: { type: String, trim: true },
    resolutionNotes: { type: String, trim: true },
    resolvedBy: { type: String },
    resolvedByName: { type: String, trim: true },
    resolvedAt: { type: Date },
    auditHistory: [ReconciliationAuditSchema],
  },
  { timestamps: true, collection: 'financialreconciliationitems', autoIndex: false }
);

FinancialReconciliationItemSchema.index({ tenantId: 1, queueKey: 1 }, { unique: true });
FinancialReconciliationItemSchema.index({ tenantId: 1, status: 1, transactionDateKey: -1 });

export const FinancialReconciliationItem =
  mongoose.models['FinancialReconciliationItem'] ??
  mongoose.model('FinancialReconciliationItem', FinancialReconciliationItemSchema);
