// saleReturn.ts — Sales Returns & Stock Inward Reversal (paise-canonical + batch-exact)
import mongoose from 'mongoose';

const SaleReturnItemSchema = new mongoose.Schema(
  {
    productId:              { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    productName:            { type: String, required: true },
    hsnCode:                { type: String, trim: true },
    quantity:               { type: Number, required: true, min: 0.001 },
    baseQuantity:           { type: Number, min: 0.001 },
    unit:                   { type: String, default: 'kg' },
    rate:                   { type: Number, required: true, min: 0 },
    ratePaise:              { type: Number, min: 0 },
    taxableAdjustmentPaise: { type: Number, default: 0, min: 0 },
    gstPercent:             { type: Number, default: 0, min: 0, max: 100 },
    gstAdjustmentPaise:     { type: Number, default: 0, min: 0 },
    refundAmount:           { type: Number, required: true, min: 0 },
    refundAmountPaise:      { type: Number, min: 0 },
    batchId:                { type: mongoose.Schema.Types.ObjectId, ref: 'Batch' },
    condition:              { type: String, enum: ['resalable', 'damaged', 'expired'], default: 'resalable' },
  },
  { _id: true }
);

const SaleReturnSchema = new mongoose.Schema(
  {
    tenantId:              { type: String, default: 'shop', index: true },
    invoiceId:             { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice', required: true, index: true },
    farmerId:              { type: String, required: true, index: true },
    cultureId:             { type: mongoose.Schema.Types.ObjectId, ref: 'ShopCulture' },
    returnNumber:          { type: String, unique: true, required: true }, // RET-YYYYMMDD-XXXX
    creditNoteNumber:      { type: String, unique: true, sparse: true }, // CN-YYYYMMDD-XXXX
    items:                 [SaleReturnItemSchema],
    subtotalRefundPaise:   { type: Number, default: 0, min: 0 },
    gstAdjustmentPaise:    { type: Number, default: 0, min: 0 },
    totalRefund:           { type: Number, required: true, min: 0 },
    totalRefundPaise:      { type: Number, min: 0 },
    refundMethod:          { type: String, enum: ['Cash', 'Credit Adjustment', 'UPI', 'Bank'], default: 'Credit Adjustment' },
    financialAccountId:    { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialAccount' },
    financialAccountName:  { type: String, trim: true },
    refundStatus:          { type: String, enum: ['pending_approval', 'processed', 'rejected'], default: 'processed' },
    requiresAdminApproval: { type: Boolean, default: false },
    approvedBy:            { type: String },
    approvedAt:            { type: Date },
    reason:                { type: String },
    ledgerEntryId:         { type: mongoose.Schema.Types.ObjectId, ref: 'LedgerEntry' },
    idempotencyKey:        { type: String, sparse: true, unique: true },
    createdBy:             { type: String, required: true },
  },
  { timestamps: true, collection: 'salereturns' }
);

SaleReturnSchema.index({ invoiceId: 1, createdAt: -1 });
SaleReturnSchema.index({ farmerId: 1, createdAt: -1 });

export const SaleReturn =
  mongoose.models['SaleReturn'] ?? mongoose.model('SaleReturn', SaleReturnSchema);
