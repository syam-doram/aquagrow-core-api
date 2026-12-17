// goodsReceipt.ts — ERP goods receipt note (updates batch + stock atomically via service)
// receiptNumber format: GR-YYYYMMDD-XXXX
import mongoose from 'mongoose';

const GoodsReceiptItemSchema = new mongoose.Schema(
  {
    purchaseItemId:    { type: mongoose.Schema.Types.ObjectId },
    productId:         { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    productName:       { type: String },
    batchId:           { type: mongoose.Schema.Types.ObjectId, ref: 'Batch' },
    ownershipType:     { type: String, enum: ['owned', 'consignment'], default: 'owned' },
    acceptedQty:       { type: Number, required: true, min: 0 },
    freeAcceptedQty:   { type: Number, default: 0, min: 0 },
    acceptedPackages:  { type: Number, min: 0 },
    freeAcceptedPackages: { type: Number, default: 0, min: 0 },
    acceptedBaseQty:   { type: Number, min: 0 },
    packageType:       { type: String },
    packSize:          { type: Number },
    measurementUnit:   { type: String },
    damagedQty:        { type: Number, default: 0, min: 0 },
    rejectedQty:       { type: Number, default: 0, min: 0 },
    missingQty:        { type: Number, default: 0, min: 0 },
    pendingQty:        { type: Number, default: 0, min: 0 },
    unit:              { type: String },
    batchNumber:       { type: String },
    manufactureDate:   { type: Date },
    expiryDate:        { type: Date },
    mrpPaise:          { type: Number, min: 0 },
    purchaseRatePaise: { type: Number, min: 0 },
    purchaseRatePerPackagePaise: { type: Number, min: 0 },
    taxBasis:          { type: String, enum: ['inclusive', 'exclusive'] },
    gstPercent:        { type: Number, min: 0, max: 100 },
    discountPercent:   { type: Number, min: 0, max: 100 },
    discountPaise:     { type: Number, min: 0 },
    hsnCode:           { type: String, trim: true },
    unitCostPaise:     { type: Number, min: 0 },
    landedCostPaise:   { type: Number, min: 0 },
    inwardDate:        { type: Date, default: Date.now },
  },
  { _id: true }
);

const GoodsReceiptSchema = new mongoose.Schema(
  {
    tenantId:              { type: String, default: 'shop', index: true },
    purchaseOrderId:       { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseOrder', required: true, index: true },
    supplierPurchaseInvoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'SupplierPurchaseInvoice' },
    companyId:             { type: mongoose.Schema.Types.ObjectId, ref: 'CompanyMaster' },
    supplierId:            { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier', index: true },
    ownershipType:         { type: String, enum: ['owned', 'consignment'], default: 'owned' },
    supplierInvoiceNumber: { type: String },
    supplierInvoiceDate:   { type: Date },
    receiptNumber:         { type: String, unique: true, required: true },
    receiptDate:           { type: Date, default: Date.now },
    receivedBy:            { type: String, required: true },
    items:                 [GoodsReceiptItemSchema],
    totalAcceptedQty:      { type: Number, default: 0, min: 0 },
    totalExpectedCostPaise:{ type: Number, default: 0, min: 0 },
    status: {
      type: String,
      enum: ['POSTED', 'REVERSED', 'VOIDED'],
      default: 'POSTED',
      index: true,
    },
    reversedBy:            { type: String },
    reversedByName:        { type: String, trim: true },
    reversedAt:            { type: Date },
    reversalReason:        { type: String, trim: true },
    voidedBy:              { type: String },
    voidedAt:              { type: Date },
    voidReason:            { type: String, trim: true },
    notes:                 { type: String },
    idempotencyKey:        { type: String, sparse: true, unique: true },
  },
  { timestamps: true, collection: 'goodsreceipts' }
);

GoodsReceiptSchema.index({ purchaseOrderId: 1, receiptDate: -1 });

export const GoodsReceipt =
  mongoose.models['GoodsReceipt'] ?? mongoose.model('GoodsReceipt', GoodsReceiptSchema);
