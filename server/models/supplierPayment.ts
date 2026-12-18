// supplierPayment.ts — ERP wholesale supplier payment ledger records (paise-canonical)
import mongoose from 'mongoose';

const PoPaymentAllocationSchema = new mongoose.Schema(
  {
    allocationEntryId:    { type: String, trim: true },
    purchaseOrderId:      { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseOrder', required: true },
    poNumber:             { type: String, trim: true },
    allocatedAmountPaise: { type: Number, required: true, min: 1 },
    allocatedAmount:      { type: Number, required: true, min: 0.01 },
    status:               { type: String, enum: ['ACTIVE', 'REVERSED'], default: 'ACTIVE' },
    notes:                { type: String, trim: true },
    allocatedBy:          { type: String },
    allocatedAt:          { type: Date, default: Date.now },
    reversedBy:           { type: String },
    reversedAt:           { type: Date },
    reversalReason:       { type: String, trim: true },
  },
  { _id: false }
);

const SupplierPaymentHistorySchema = new mongoose.Schema(
  {
    fromStatus: { type: String },
    toStatus:   { type: String, required: true },
    action:     { type: String, required: true },
    actorId:    { type: String, required: true },
    actorName:  { type: String, trim: true },
    actorRole:  { type: String, trim: true },
    reason:     { type: String, trim: true },
    notes:      { type: String, trim: true },
    timestamp:  { type: Date, default: Date.now },
  },
  { _id: false }
);

const SupplierPaymentSchema = new mongoose.Schema(
  {
    tenantId:              { type: String, default: 'shop', index: true },
    paymentNumber:         { type: String, sparse: true, unique: true }, // SPAY-YYYYMMDD-XXXX
    supplierId:            { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier', required: true, index: true },
    purchaseOrderId:       { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseOrder', index: true },
    allocationMode: {
      type: String,
      enum: ['single_po', 'manual_multi_po', 'fifo', 'advance', 'consignment'],
      default: 'single_po',
    },
    requestedAllocations:  [PoPaymentAllocationSchema],
    poAllocations:         [PoPaymentAllocationSchema],
    amountPaise:           { type: Number, required: true, min: 1 },
    amount:                { type: Number, required: true, min: 0.01 },
    allocatedAmountPaise:  { type: Number, default: 0, min: 0 },
    allocatedAmount:       { type: Number, default: 0, min: 0 },
    unallocatedAmountPaise:{ type: Number, default: 0, min: 0 },
    unallocatedAmount:     { type: Number, default: 0, min: 0 },
    method:                { type: String, enum: ['Cash', 'UPI', 'Bank', 'Cheque', 'Credit Adjustment'], required: true },
    financialAccountId:    { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialAccount' },
    financialAccountName:  { type: String, trim: true },
    referenceNumber:       { type: String, trim: true },
    chequeNumber:          { type: String, trim: true },
    chequeDate:            { type: Date },
    chequeBankName:        { type: String, trim: true },
    chequeClearanceStatus: {
      type: String,
      enum: ['NOT_APPLICABLE', 'PENDING_CLEARANCE', 'CLEARED', 'BOUNCED'],
      default: 'NOT_APPLICABLE',
    },
    chequeClearedAt:       { type: Date },
    chequeBounceReason:    { type: String, trim: true },
    proofType:             { type: String, enum: ['BANK_STATEMENT', 'UPI_RECEIPT', 'CASH_RECEIPT', 'CLEARED_CHEQUE', 'SCREENSHOT', 'OTHER'] },
    proofUrl:              { type: String, trim: true },
    proofName:             { type: String, trim: true },
    verificationStatus: {
      type: String,
      enum: ['PENDING_VERIFICATION', 'VERIFIED', 'REJECTED', 'REVERSED'],
      default: 'VERIFIED',
      index: true,
    },
    paidAt:                { type: Date, default: Date.now },
    notes:                 { type: String, trim: true },
    statusHistory:         [SupplierPaymentHistorySchema],
    idempotencyKey:        { type: String, sparse: true, unique: true },
    createdBy:             { type: String, required: true },
    createdByName:         { type: String, trim: true },
    verifiedBy:            { type: String },
    verifiedByName:        { type: String, trim: true },
    verifiedAt:            { type: Date },
    rejectedBy:            { type: String },
    rejectedAt:            { type: Date },
    rejectionReason:       { type: String, trim: true },
    reversedBy:            { type: String },
    reversedByName:        { type: String, trim: true },
    reversedAt:            { type: Date },
    reversalReason:        { type: String, trim: true },
    reversalEntryRef:      { type: String, trim: true },
  },
  { timestamps: true, collection: 'supplierpayments' }
);

SupplierPaymentSchema.index({ supplierId: 1, paidAt: -1 });
SupplierPaymentSchema.index({ tenantId: 1, paidAt: -1 });
SupplierPaymentSchema.index({ tenantId: 1, verificationStatus: 1, paidAt: -1 });
SupplierPaymentSchema.index({ 'poAllocations.purchaseOrderId': 1 });

export const SupplierPayment =
  mongoose.models['SupplierPayment'] ?? mongoose.model('SupplierPayment', SupplierPaymentSchema);
