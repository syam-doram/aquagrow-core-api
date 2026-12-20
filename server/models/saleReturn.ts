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
    returnedBatchId:        { type: mongoose.Schema.Types.ObjectId, ref: 'Batch' },
    batchNumber:            { type: String, trim: true },
    mfgDateSnapshot:        { type: Date },
    expiryDateSnapshot:     { type: Date },
    appliedDiscountSharePaise: { type: Number, default: 0, min: 0 },
    condition:              { type: String, enum: ['resalable', 'damaged', 'expired'], default: 'resalable' },
    conditionGrade:         { type: String, enum: ['SEALED_SALEABLE', 'OPENED', 'DAMAGED', 'EXPIRED', 'BATCH_UNCERTAIN'], default: 'SEALED_SALEABLE' },
    stockDisposition:       { type: String, enum: ['PENDING_INSPECTION', 'RESTOCK_ORIGINAL_BATCH', 'QUARANTINED_NON_SALEABLE'], default: 'RESTOCK_ORIGINAL_BATCH' },
    unitCostSnapshotPaise:  { type: Number, min: 0 }, // Confidential landed cost per base unit at sale
    returnedCostPaise:      { type: Number, default: 0, min: 0 }, // Confidential COGS restored or quarantined
    quarantineId:           { type: mongoose.Schema.Types.ObjectId, ref: 'InventoryQuarantine' },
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
    returnDate:            { type: Date, default: Date.now },
    dateKey:               { type: String, index: true },
    approvalStatus:        { type: String, enum: ['PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'REVERSED'], default: 'APPROVED', index: true },
    refundStatus:          { type: String, enum: ['pending_approval', 'processed', 'rejected'], default: 'processed' },
    excessRefundPaise:     { type: Number, default: 0, min: 0 },
    settlementHandling:    { type: String, enum: ['REDUCE_CULTURE_DEBT', 'POST_RECOVERY_EXCESS_PAYABLE', 'CASH_REFUND', 'UPI_REFUND', 'BANK_REFUND'] },
    cultureCompletedAtReturn: { type: Boolean, default: false },
    requiresAdminApproval: { type: Boolean, default: false },
    submittedBy:           { type: String },
    submittedByName:       { type: String, trim: true },
    submittedAt:           { type: Date },
    approvedBy:            { type: String },
    approvedAt:            { type: Date },
    inspectedBy:           { type: String },
    inspectedByName:       { type: String, trim: true },
    inspectedAt:           { type: Date },
    inspectionNotes:       { type: String, trim: true },
    rejectedBy:            { type: String },
    rejectedAt:            { type: Date },
    rejectionReason:       { type: String, trim: true },
    reversedBy:            { type: String },
    reversedAt:            { type: Date },
    reversalReason:        { type: String, trim: true },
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
