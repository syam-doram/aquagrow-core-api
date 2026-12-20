// financialTransaction.ts — Canonical Money Movement Register (immutable, integer paise)
import mongoose from 'mongoose';

export const MONEY_MOVEMENT_SOURCES = [
  'SALE_PAYMENT',
  'FARMER_CREDIT_RECOVERY',
  'SALE_REFUND',
  'SALE_REFUND_REVERSAL',
  'SUPPLIER_PAYMENT',
  'SUPPLIER_ADVANCE',
  'SUPPLIER_REFUND',
  'CONSIGNMENT_SETTLEMENT',
  'PROCUREMENT_EXPENSE',
  'OPERATING_EXPENSE',
  'PAYROLL_SALARY',
  'PAYROLL_ADVANCE',
  'CAPITAL_CONTRIBUTION',
  'CAPITAL_DRAWING',
  'LOAN_RECEIPT',
  'LOAN_REPAYMENT',
  'INTERNAL_TRANSFER',
  'OPENING_BALANCE',
  'BALANCE_ADJUSTMENT',
  'FARMER_CASH_ADVANCE',
  'FARMER_CASH_ADVANCE_REVERSAL',
  'BUYER_PAYMENT_HOOK',
] as const;

export type MoneyMovementSource = (typeof MONEY_MOVEMENT_SOURCES)[number];

export const FINANCIAL_COUNTERPARTY_TYPES = [
  'FARMER',
  'SUPPLIER',
  'TRANSPORTER_OR_VENDOR',
  'STAFF',
  'OWNER_CAPITAL',
  'LENDER',
  'INTERNAL_ACCOUNT',
  'BUYER',
  'OTHER',
] as const;

export type FinancialCounterpartyType = (typeof FINANCIAL_COUNTERPARTY_TYPES)[number];

const TxAuditEventSchema = new mongoose.Schema(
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

const FinancialTransactionSchema = new mongoose.Schema(
  {
    tenantId: { type: String, default: 'shop', index: true },
    transactionRef: { type: String, required: true, trim: true }, // FTX-YYYYMMDD-XXXX

    transactionDate: { type: Date, required: true },
    transactionDateKey: { type: String, required: true, trim: true }, // YYYY-MM-DD IST
    postingDate: { type: Date, required: true, default: Date.now },
    postingDateKey: { type: String, required: true, trim: true }, // YYYY-MM-DD IST

    sourceModule: { type: String, enum: MONEY_MOVEMENT_SOURCES, required: true, index: true },
    sourceId: { type: String, required: true, trim: true },
    sourceNumber: { type: String, trim: true },
    sourceEventKey: { type: String, required: true, trim: true, default: 'default' },

    accountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'FinancialAccount',
      required: true,
      index: true,
    },
    accountName: { type: String, required: true, trim: true },
    accountType: { type: String, required: true, trim: true },

    direction: { type: String, enum: ['MONEY_IN', 'MONEY_OUT'], required: true, index: true },
    amountPaise: { type: Number, required: true, min: 1 },
    amount: { type: Number, required: true, min: 0.01 },

    paymentMethod: {
      type: String,
      enum: ['Cash', 'UPI', 'Bank', 'Cheque', 'Internal Transfer', 'Other'],
      required: true,
    },
    referenceNumber: { type: String, trim: true },
    utrNumber: { type: String, trim: true },

    counterpartyType: { type: String, enum: FINANCIAL_COUNTERPARTY_TYPES, default: 'OTHER' },
    counterpartyId: { type: String, trim: true },
    counterpartyName: { type: String, trim: true },

    verificationStatus: {
      type: String,
      enum: ['POSTED', 'REVERSED'],
      default: 'POSTED',
      index: true,
    },

    // Linked internal transfers
    transferGroupId: { type: String, trim: true, index: true },
    linkedAccountId: { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialAccount' },
    linkedAccountName: { type: String, trim: true },

    // Audit-safe reversals (never silent deletion)
    isReversal: { type: Boolean, default: false },
    reversalOfTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialTransaction' },
    reversalTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialTransaction' },
    reversalReason: { type: String, trim: true },

    notes: { type: String, trim: true },
    attachmentUrl: { type: String, trim: true },

    recordedBy: { type: String, required: true },
    recordedByName: { type: String, trim: true },
    verifiedBy: { type: String },
    verifiedByName: { type: String, trim: true },
    verifiedAt: { type: Date },

    auditHistory: [TxAuditEventSchema],
    idempotencyKey: { type: String },
  },
  { timestamps: true, collection: 'financialtransactions', autoIndex: false }
);

FinancialTransactionSchema.index({ transactionRef: 1 }, { unique: true });
FinancialTransactionSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });
FinancialTransactionSchema.index(
  { tenantId: 1, sourceModule: 1, sourceId: 1, sourceEventKey: 1 },
  { unique: true }
);
FinancialTransactionSchema.index({ tenantId: 1, accountId: 1, transactionDateKey: 1, createdAt: 1 });
FinancialTransactionSchema.index({ tenantId: 1, transactionDateKey: -1, sourceModule: 1 });

export const FinancialTransaction =
  mongoose.models['FinancialTransaction'] ??
  mongoose.model('FinancialTransaction', FinancialTransactionSchema);
