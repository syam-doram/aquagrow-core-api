/**
 * Canonical Farmer Cash Advance Model (Phase D)
 * Tracks working-capital / operational cash advances paid by Kakatiya to a Farmer.
 * Staff requests enter strictly as PENDING_VERIFICATION; Financial Admin approval
 * atomically debits Farmer Receivable Ledger & posts MONEY_OUT in Cash & Bank.
 */
import mongoose from 'mongoose';

export const FARMER_ADVANCE_PURPOSES = [
  'HARVEST_LABOUR',
  'POND_EXPENSE',
  'PERSONAL_NEED',
  'FEED_SUPPORT',
  'OTHER',
] as const;

export const FARMER_ADVANCE_METHODS = [
  'Cash',
  'UPI',
  'NEFT',
  'RTGS',
  'IMPS',
  'Bank Transfer',
  'Cheque',
] as const;

export const FARMER_ADVANCE_STATUSES = [
  'PENDING_VERIFICATION',
  'APPROVED',
  'REJECTED',
  'REVERSED',
] as const;

const FarmerCashAdvanceSchema = new mongoose.Schema(
  {
    tenantId: { type: String, default: 'shop', index: true },
    advanceNumber: { type: String, required: true, unique: true, trim: true }, // FCA-YYYYMMDD-XXXX
    farmerId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShopFarmer', required: true, index: true },
    cultureId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShopCulture', index: true },
    advanceDate: { type: Date, required: true, default: Date.now },
    dateKey: { type: String, required: true, index: true }, // YYYY-MM-DD (IST)
    amountPaise: { type: Number, required: true, min: 1 },
    amount: { type: Number, required: true, min: 0.01 },
    paymentMethod: { type: String, enum: FARMER_ADVANCE_METHODS, default: 'Cash' },
    financialAccountId: { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialAccount' },
    financialAccountName: { type: String, trim: true },
    utrReference: { type: String, trim: true },
    chequeNumber: { type: String, trim: true },
    purposeCategory: { type: String, enum: FARMER_ADVANCE_PURPOSES, default: 'OTHER' },
    purpose: { type: String, required: true, trim: true },
    notes: { type: String, trim: true },
    status: { type: String, enum: FARMER_ADVANCE_STATUSES, default: 'PENDING_VERIFICATION', index: true },
    requestedBy: { type: String, required: true },
    requestedByName: { type: String, trim: true },
    requestedAt: { type: Date, default: Date.now },
    approvedBy: { type: String },
    approvedByName: { type: String, trim: true },
    approvedAt: { type: Date },
    financialTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialTransaction' },
    ledgerEntryId: { type: mongoose.Schema.Types.ObjectId, ref: 'LedgerEntry' },
    rejectedBy: { type: String },
    rejectedByName: { type: String, trim: true },
    rejectedAt: { type: Date },
    rejectedReason: { type: String, trim: true },
    reversalReason: { type: String, trim: true },
    reversedBy: { type: String },
    reversedByName: { type: String, trim: true },
    reversedAt: { type: Date },
    reversalFinancialTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialTransaction' },
    reversalLedgerEntryId: { type: mongoose.Schema.Types.ObjectId, ref: 'LedgerEntry' },
    idempotencyKey: { type: String, sparse: true, unique: true },
  },
  { timestamps: true, collection: 'farmercashadvances' }
);

FarmerCashAdvanceSchema.index({ farmerId: 1, cultureId: 1, advanceDate: -1 });
FarmerCashAdvanceSchema.index({ status: 1, dateKey: -1 });

export const FarmerCashAdvance =
  mongoose.models['FarmerCashAdvance'] ??
  mongoose.model('FarmerCashAdvance', FarmerCashAdvanceSchema);
