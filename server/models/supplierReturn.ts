// supplierReturn.ts — Batch-wise wholesale returns & supplier credit notes
import mongoose from 'mongoose';

const SupplierReturnItemSchema = new mongoose.Schema(
  {
    productId:       { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    productName:     { type: String },
    batchId:         { type: mongoose.Schema.Types.ObjectId, ref: 'Batch', required: true },
    batchNumber:     { type: String },
    quantity:        { type: Number, required: true, min: 0.0001 },
    unit:            { type: String },
    baseQuantity:    { type: Number, required: true, min: 0.0001 },
    condition: {
      type: String,
      enum: ['expired', 'damaged', 'unsold_good', 'consignment_unsold'],
      required: true,
    },
    stockPool:       { type: String, enum: ['sellable', 'damaged'], default: 'sellable' },
    ownershipType:   { type: String, enum: ['owned', 'consignment'], default: 'owned' },
    unitCostPaise:   { type: Number, default: 0, min: 0 },
    lineCreditPaise: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

const SupplierReturnSchema = new mongoose.Schema(
  {
    tenantId:               { type: String, required: true, default: 'shop', index: true },
    returnNumber:           { type: String, unique: true, required: true }, // SRET-YYYYMMDD-XXXX
    supplierId:             { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier', required: true, index: true },
    companyId:              { type: mongoose.Schema.Types.ObjectId, ref: 'CompanyMaster' },
    purchaseOrderId:        { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseOrder' },
    goodsReceiptId:         { type: mongoose.Schema.Types.ObjectId, ref: 'GoodsReceipt' },
    status: {
      type: String,
      enum: ['DRAFT', 'APPROVED', 'DISPATCHED', 'SETTLED', 'CANCELLED'],
      default: 'DRAFT',
      index: true,
    },
    reasonCategory: {
      type: String,
      enum: ['expired', 'damaged', 'unsold_returnable', 'unsold_consignment', 'defective', 'other'],
      required: true,
    },
    items:                  [SupplierReturnItemSchema],
    creditNoteNumber:       { type: String, trim: true, sparse: true },
    creditNoteDate:         { type: Date },
    totalCreditAmountPaise: { type: Number, default: 0, min: 0 },
    totalCreditAmount:      { type: Number, default: 0, min: 0 },
    settlementMode: {
      type: String,
      enum: ['payable_adjustment', 'cash_refund', 'replacement', 'consignment_closure'],
      default: 'payable_adjustment',
    },
    refundAmountPaise:      { type: Number, default: 0, min: 0 },
    adjustedPayablePaise:   { type: Number, default: 0, min: 0 },
    approvedBy:             { type: String },
    approvedAt:             { type: Date },
    dispatchedAt:           { type: Date },
    settledAt:              { type: Date },
    cancelledBy:            { type: String },
    cancelledAt:            { type: Date },
    reason:                 { type: String },
    notes:                  { type: String },
    idempotencyKey:         { type: String, sparse: true, unique: true },
    createdBy:              { type: String, required: true },
  },
  { timestamps: true, collection: 'supplierreturns' }
);

SupplierReturnSchema.index({ supplierId: 1, createdAt: -1 });

export const SupplierReturn =
  mongoose.models['SupplierReturn'] ??
  mongoose.model('SupplierReturn', SupplierReturnSchema);
