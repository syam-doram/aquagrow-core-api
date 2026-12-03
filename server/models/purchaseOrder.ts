// purchaseOrder.ts — ERP purchase order (paise-canonical with dual rupee mirrors)
// poNumber format: PO-YYYYMMDD-XXXX
import mongoose from 'mongoose';

const PurchaseOrderItemSchema = new mongoose.Schema(
  {
    productId:          { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    productName:        { type: String },
    brandName:          { type: String },
    unit:               { type: String },
    orderedQty:         { type: Number, required: true, min: 0.001 },
    freeQty:            { type: Number, default: 0, min: 0 },
    schemeDescription:  { type: String },
    receivedQty:        { type: Number, default: 0, min: 0 },
    receivedFreeQty:    { type: Number, default: 0, min: 0 },
    missingQty:         { type: Number, default: 0, min: 0 },
    damagedQty:         { type: Number, default: 0, min: 0 },
    rejectedQty:        { type: Number, default: 0, min: 0 },
    rate:               { type: Number },
    ratePaise:          { type: Number, min: 0 },
    taxBasis:           { type: String, enum: ['inclusive', 'exclusive'], default: 'exclusive' },
    discountPercent:    { type: Number, default: 0, min: 0, max: 100 },
    discountAmountPaise:{ type: Number, default: 0, min: 0 },
    taxableAmountPaise: { type: Number, default: 0, min: 0 },
    gstPercent:         { type: Number, default: 0, min: 0, max: 100 },
    gstAmountPaise:     { type: Number, default: 0, min: 0 },
    totalAmount:        { type: Number },
    totalAmountPaise:   { type: Number, min: 0 },
    batchNumber:        { type: String },
    manufactureDate:    { type: Date },
    expiryDate:         { type: Date },
    mrpPaise:           { type: Number, min: 0 },
  },
  { _id: true }
);

const PurchaseOrderSchema = new mongoose.Schema(
  {
    tenantId:                 { type: String, default: 'shop', index: true },
    poNumber:                 { type: String, unique: true, required: true },
    companyId:                { type: mongoose.Schema.Types.ObjectId, ref: 'CompanyMaster', index: true },
    companyName:              { type: String },
    companyDealId:            { type: mongoose.Schema.Types.ObjectId, ref: 'CompanyDeal' },
    supplierId:               { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier', required: true, index: true },
    supplierName:             { type: String, required: true },
    purchaseType:             { type: String, enum: ['owned', 'consignment'], default: 'owned' },
    paymentType:              { type: String, enum: ['cash', 'credit'], default: 'credit' },
    paymentTermsDays:         { type: Number, default: 0, min: 0 },
    supplierInvoiceNumber:    { type: String },
    supplierInvoiceDate:      { type: Date },
    orderDate:                { type: Date, default: Date.now },
    expectedDeliveryDate:     { type: Date },
    dispatchedAt:             { type: Date },
    receivedDate:             { type: Date },
    approvedBy:               { type: String },
    approvedAt:               { type: Date },
    orderedAt:                { type: Date },
    closedBy:                 { type: String },
    closedAt:                 { type: Date },
    cancelledBy:              { type: String },
    cancelledAt:              { type: Date },
    cancellationReason:       { type: String },
    createdBy:                { type: String, required: true },
    status: {
      type: String,
      enum: [
        'DRAFT',
        'APPROVED',
        'ORDERED',
        'DISPATCHED',
        'PARTIALLY_RECEIVED',
        'RECEIVED',
        'CLOSED',
        'CANCELLED',
        'draft',
        'sent',
        'partially_received',
        'received',
        'cancelled',
      ],
      default: 'DRAFT',
    },
    paymentStatus: {
      type: String,
      enum: ['unpaid', 'partial', 'paid'],
      default: 'unpaid',
    },
    items:                    [PurchaseOrderItemSchema],
    notes:                    { type: String },
    subtotalPaise:            { type: Number, default: 0, min: 0 },
    itemDiscountTotalPaise:   { type: Number, default: 0, min: 0 },
    orderDiscountPercent:     { type: Number, default: 0, min: 0, max: 100 },
    orderDiscountPaise:       { type: Number, default: 0, min: 0 },
    gstTotalPaise:            { type: Number, default: 0, min: 0 },
    allocatedExpenseTotalPaise:{ type: Number, default: 0, min: 0 },
    totalExpectedAmount:      { type: Number, default: 0 },
    totalExpectedAmountPaise: { type: Number, default: 0, min: 0 },
    totalReceivedAmount:      { type: Number, default: 0 },
    totalReceivedAmountPaise: { type: Number, default: 0, min: 0 },
    totalLandedCostPaise:     { type: Number, default: 0, min: 0 },
    creditNoteAdjustedPaise:  { type: Number, default: 0, min: 0 },
    paidAmount:               { type: Number, default: 0 },
    paidAmountPaise:          { type: Number, default: 0, min: 0 },
    balancePaise:             { type: Number, default: 0, min: 0 },
    idempotencyKey:           { type: String, sparse: true, unique: true },
  },
  { timestamps: true, collection: 'purchaseorders' }
);

PurchaseOrderSchema.index({ supplierId: 1, orderDate: -1 });
PurchaseOrderSchema.index({ companyId: 1, orderDate: -1 });
PurchaseOrderSchema.index({ status: 1, createdAt: -1 });

export const PurchaseOrder =
  mongoose.models['PurchaseOrder'] ?? mongoose.model('PurchaseOrder', PurchaseOrderSchema);
