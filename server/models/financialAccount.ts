// financialAccount.ts — Cash Counter, Bank & UPI Clearing Account Master (integer paise)
import mongoose from 'mongoose';

export const FINANCIAL_ACCOUNT_TYPES = [
  'CASH_COUNTER',
  'BANK',
  'UPI_CLEARING',
  'OTHER',
] as const;

export type FinancialAccountType = (typeof FINANCIAL_ACCOUNT_TYPES)[number];

const AccountAuditEventSchema = new mongoose.Schema(
  {
    action: { type: String, required: true, trim: true },
    actorId: { type: String, required: true },
    actorName: { type: String, trim: true },
    at: { type: Date, required: true, default: Date.now },
    reason: { type: String, trim: true },
    previousBalancePaise: { type: Number },
    newBalancePaise: { type: Number },
    metadata: { type: mongoose.Schema.Types.Mixed },
  },
  { _id: false }
);

const FinancialAccountSchema = new mongoose.Schema(
  {
    tenantId: { type: String, default: 'shop', index: true },
    accountCode: { type: String, required: true, trim: true, uppercase: true },
    accountName: { type: String, required: true, trim: true },
    accountType: {
      type: String,
      enum: FINANCIAL_ACCOUNT_TYPES,
      required: true,
      index: true,
    },
    isDefaultCashCounter: { type: Boolean, default: false },
    isDefaultBank: { type: Boolean, default: false },
    isDefaultUpi: { type: Boolean, default: false },
    // When UPI credits settle directly into a linked bank account, do not track a duplicate UPI asset balance.
    directToLinkedBank: { type: Boolean, default: false },
    linkedBankAccountId: { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialAccount' },
    linkedBankAccountName: { type: String, trim: true },

    openingBalancePaise: { type: Number, default: 0 },
    openingBalance: { type: Number, default: 0 },
    openingBalanceDate: { type: String, trim: true }, // YYYY-MM-DD IST
    openingBalanceMode: {
      type: String,
      enum: ['UNCONFIGURED', 'CUTOFF_DATE', 'FULL_HISTORICAL_BACKFILL'],
      default: 'UNCONFIGURED',
    },
    openingCutoffDate: { type: String, trim: true }, // YYYY-MM-DD IST when openingBalanceMode === 'CUTOFF_DATE'
    openingBalanceApproved: { type: Boolean, default: false },
    openingBalanceApprovedBy: { type: String },
    openingBalanceApprovedByName: { type: String, trim: true },
    openingBalanceApprovedAt: { type: Date },
    openingBalanceNotes: { type: String, trim: true },

    currentBalancePaise: { type: Number, default: 0 },
    currentBalance: { type: Number, default: 0 },

    // Externally reconciled bank/cash statement figure (strictly separate from book balance; never auto-synced).
    externalReconciledBalancePaise: { type: Number },
    externalReconciledBalance: { type: Number },
    externalReconciledAt: { type: Date },
    externalStatementDate: { type: String, trim: true },
    externalStatementNote: { type: String, trim: true },

    // Masked bank & UPI details (raw full account numbers are never stored).
    bankName: { type: String, trim: true },
    branchName: { type: String, trim: true },
    accountHolderName: { type: String, trim: true },
    maskedAccountNumber: { type: String, trim: true },
    ifscCode: { type: String, trim: true, uppercase: true },
    upiId: { type: String, trim: true },
    notes: { type: String, trim: true },
    isActive: { type: Boolean, default: true, index: true },
    isSystem: { type: Boolean, default: false },
    auditHistory: [AccountAuditEventSchema],
    createdBy: { type: String, required: true },
    createdByName: { type: String, trim: true },
    updatedBy: { type: String },
  },
  { timestamps: true, collection: 'financialaccounts', autoIndex: false }
);

FinancialAccountSchema.index({ tenantId: 1, accountCode: 1 }, { unique: true });
FinancialAccountSchema.index({ tenantId: 1, accountType: 1, isActive: 1 });

export const FinancialAccount =
  mongoose.models['FinancialAccount'] ??
  mongoose.model('FinancialAccount', FinancialAccountSchema);
