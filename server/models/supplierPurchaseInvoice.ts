// supplierPurchaseInvoice.ts — Multi-product, multi-batch supplier invoice submission & PO reconciliation
// submissionNumber format: SINV-YYYYMMDD-XXXX
import mongoose from 'mongoose';

export type ReconciliationStatus =
  | 'Pending'
  | 'Partially Received'
  | 'Matched'
  | 'Discrepancy'
  | 'Completed';

export type InvoiceReviewStatus =
  | 'PENDING_REVIEW'
  | 'DISCREPANCY_REVIEW'
  | 'RESOLVED_READY_TO_POST'
  | 'GRN_POSTED'
  | 'REJECTED';

export type LineResolutionAction =
  | 'NONE'
  | 'ACCEPT_AS_BILLED'
  | 'ACCEPT_UP_TO_PO'
  | 'RETURN_EXCESS'
  | 'CREDIT_NOTE_PENDING'
  | 'ADD_TO_GRN'
  | 'REJECT_LINE';

const SupplierInvoiceItemSchema = new mongoose.Schema(
  {
    companyId:                    { type: mongoose.Schema.Types.ObjectId, ref: 'CompanyMaster' },
    brandName:                    { type: String },
    category:                     { type: String },
    productId:                    { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    productCode:                  { type: String },
    productName:                  { type: String },
    packageType:                  { type: String, enum: ['Bag', 'Bottle', 'Packet', 'Box', 'Can', 'Piece'], default: 'Bag' },
    packSize:                     { type: Number, min: 0.0001 },
    measurementUnit:              { type: String },
    baseStockUnit:                { type: String },
    baseUnitsPerPackage:          { type: Number, min: 0.0001, default: 1 },
    purchaseOrderItemId:          { type: mongoose.Schema.Types.ObjectId },
    isUnexpectedProduct:          { type: Boolean, default: false },

    // Submitted physical invoice entry (in packages & per-package paise)
    receivedPackages:             { type: Number, required: true, min: 0 },
    freeQtyPackages:              { type: Number, default: 0, min: 0 },
    damagedQtyPackages:           { type: Number, default: 0, min: 0 },
    rejectedQtyPackages:          { type: Number, default: 0, min: 0 },
    missingQtyPackages:           { type: Number, default: 0, min: 0 },
    batchNumber:                  { type: String, required: true, trim: true },
    manufactureDate:              { type: Date },
    expiryDate:                   { type: Date },
    printedMrpPerPackage:         { type: Number, min: 0 },
    printedMrpPerPackagePaise:    { type: Number, min: 0 },
    wholesaleRatePerPackage:      { type: Number, min: 0 },
    wholesaleRatePerPackagePaise: { type: Number, min: 0 },
    hsnCode:                      { type: String, trim: true },
    gstPercent:                   { type: Number, default: 0, min: 0, max: 100 },
    taxBasis:                     { type: String, enum: ['inclusive', 'exclusive'], default: 'exclusive' },
    discountPercent:              { type: Number, default: 0, min: 0, max: 100 },
    discountAmount:               { type: Number, default: 0, min: 0 },
    discountAmountPaise:          { type: Number, default: 0, min: 0 },
    taxableAmountPaise:           { type: Number, default: 0, min: 0 },
    gstAmountPaise:               { type: Number, default: 0, min: 0 },
    lineTotalAmount:              { type: Number, default: 0 },
    lineTotalAmountPaise:         { type: Number, default: 0, min: 0 },
    staffFlaggedRateMismatch:     { type: Boolean, default: false },
    staffCommercialNote:          { type: String, trim: true },
    remarks:                      { type: String, trim: true },

    // Computed reconciliation vs PO & Product Master (never mutates original PO or Product Master)
    orderedPackages:              { type: Number, default: 0, min: 0 },
    previouslyReceivedPackages:   { type: Number, default: 0, min: 0 },
    cumulativeReceivedPackages:   { type: Number, default: 0, min: 0 },
    pendingPackagesAfter:         { type: Number, default: 0, min: 0 },
    excessPackages:               { type: Number, default: 0, min: 0 },

    agreedRatePerPackagePaise:    { type: Number },
    rateVariancePerPackagePaise:  { type: Number },
    expectedGstPercent:           { type: Number },
    expectedTaxBasis:             { type: String },
    expectedGstAmountPaise:       { type: Number },
    gstVariancePaise:             { type: Number },
    expectedDiscountAmountPaise:  { type: Number },
    discountVariancePaise:        { type: Number },
    expectedLineTotalPaise:       { type: Number },
    lineTotalVariancePaise:       { type: Number },
    masterMrpPerPackagePaise:     { type: Number },
    mrpVariancePaise:             { type: Number },

    discrepancyFlags:             [{ type: String }],
    lineStatus: {
      type: String,
      enum: ['Pending', 'Partially Received', 'Matched', 'Discrepancy', 'Completed'],
      default: 'Pending',
    },

    // Authorized Admin discrepancy resolution
    resolutionAction: {
      type: String,
      enum: [
        'NONE',
        'ACCEPT_AS_BILLED',
        'ACCEPT_UP_TO_PO',
        'RETURN_EXCESS',
        'CREDIT_NOTE_PENDING',
        'ADD_TO_GRN',
        'REJECT_LINE',
      ],
      default: 'NONE',
    },
    approvedPackages:             { type: Number, min: 0 },
    approvedFreePackages:         { type: Number, min: 0 },
    approvedRatePerPackagePaise:  { type: Number, min: 0 },
    updateProductMasterMrp:       { type: Boolean, default: false },
    resolutionNote:               { type: String, trim: true },
    resolvedBy:                   { type: String },
    resolvedAt:                   { type: Date },
  },
  { _id: true }
);

const MissingPoItemSchema = new mongoose.Schema(
  {
    purchaseOrderItemId:        { type: mongoose.Schema.Types.ObjectId },
    productId:                  { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
    productName:                { type: String },
    packageType:                { type: String },
    packSize:                   { type: Number },
    measurementUnit:            { type: String },
    orderedPackages:            { type: Number, default: 0 },
    previouslyReceivedPackages: { type: Number, default: 0 },
    remainingPackages:          { type: Number, default: 0 },
  },
  { _id: false }
);

const SupplierPurchaseInvoiceSchema = new mongoose.Schema(
  {
    tenantId:               { type: String, default: 'shop', index: true },
    submissionNumber:       { type: String, unique: true, required: true },
    supplierId:             { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier', required: true, index: true },
    supplierName:           { type: String, required: true },
    purchaseOrderId:        { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseOrder', required: true, index: true },
    poNumber:               { type: String, required: true },
    invoiceNumber:          { type: String, required: true, trim: true },
    normalizedInvoiceNumber:{ type: String, required: true, trim: true },
    invoiceDate:            { type: Date, required: true },
    receivedDate:           { type: Date, required: true },
    attachmentUrl:          { type: String, trim: true },
    attachmentName:         { type: String, trim: true },
    invoiceNotes:           { type: String, trim: true },

    items:                  [SupplierInvoiceItemSchema],
    missingProductsSummary: [MissingPoItemSchema],

    actualSubtotalPaise:         { type: Number, default: 0, min: 0 },
    actualDiscountTotalPaise:    { type: Number, default: 0, min: 0 },
    actualGstTotalPaise:         { type: Number, default: 0, min: 0 },
    actualInvoiceTotalPaise:     { type: Number, default: 0, min: 0 },
    expectedComparableTotalPaise:{ type: Number, default: 0, min: 0 },
    totalVariancePaise:          { type: Number, default: 0 },

    reconciliationStatus: {
      type: String,
      enum: ['Pending', 'Partially Received', 'Matched', 'Discrepancy', 'Completed'],
      default: 'Pending',
    },
    reviewStatus: {
      type: String,
      enum: ['PENDING_REVIEW', 'DISCREPANCY_REVIEW', 'RESOLVED_READY_TO_POST', 'GRN_POSTED', 'REJECTED'],
      default: 'PENDING_REVIEW',
      index: true,
    },
    discrepancyCount:       { type: Number, default: 0, min: 0 },
    discrepancySummary:     [{ type: String }],
    staffFlaggedCommercialIssue: { type: Boolean, default: false },
    staffCommercialIssueNote:    { type: String, trim: true },
    adminResolutionNotes:   { type: String, trim: true },
    reviewedBy:             { type: String },
    reviewedAt:             { type: Date },
    rejectionReason:        { type: String, trim: true },

    goodsReceiptId:         { type: mongoose.Schema.Types.ObjectId, ref: 'GoodsReceipt' },
    grnNumber:              { type: String },
    grnPostedBy:            { type: String },
    grnPostedAt:            { type: Date },

    submittedBy:            { type: String, required: true },
    submittedAt:            { type: Date, default: Date.now },
    idempotencyKey:         { type: String, sparse: true, unique: true },
  },
  {
    timestamps: true,
    collection: 'supplierpurchaseinvoices',
    autoIndex: false,
  }
);

export const SupplierPurchaseInvoice =
  mongoose.models['SupplierPurchaseInvoice'] ??
  mongoose.model('SupplierPurchaseInvoice', SupplierPurchaseInvoiceSchema);
