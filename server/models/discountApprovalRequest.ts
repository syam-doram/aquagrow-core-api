import mongoose from 'mongoose';

const DiscountApprovalItemSchema = new mongoose.Schema(
  {
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    productName: { type: String, required: true },
    productCode: { type: String },
    category: { type: String },
    hsnCode: { type: String },
    packageType: { type: String },
    packSize: { type: Number },
    unit: { type: String },
    quantity: { type: Number, required: true, min: 0.001 },
    baseQuantity: { type: Number, required: true, min: 0.001 },
    gstPercent: { type: Number, default: 0, min: 0, max: 100 },
    gstInclusive: { type: Boolean, default: true },
    sellingTaxBasis: { type: String, enum: ['inclusive', 'exclusive'], default: 'inclusive' },
    approvedRatePaise: { type: Number, required: true, min: 0 },
    originalLineTotalPaise: { type: Number, required: true, min: 0 },
    discountMode: { type: String, enum: ['none', 'percent', 'amount'], default: 'none' },
    discountValue: { type: Number, default: 0, min: 0 },
    productDiscountPaise: { type: Number, default: 0, min: 0 },
    allocatedBillDiscountPaise: { type: Number, default: 0, min: 0 },
    finalLineTotalPaise: { type: Number, required: true, min: 0 },
    taxableAmountPaise: { type: Number, required: true, min: 0 },
    gstAmountPaise: { type: Number, required: true, min: 0 },
    costExclGstSnapshotPaise: { type: Number, default: 0, min: 0 },
    hasMissingCostSnapshot: { type: Boolean, default: false },
  },
  { _id: false }
);

const DiscountApprovalRequestSchema = new mongoose.Schema(
  {
    tenantId: { type: String, required: true, default: 'shop' },
    requestNumber: { type: String, required: true },
    status: {
      type: String,
      enum: ['PENDING', 'APPROVED', 'REJECTED', 'CONSUMED', 'INVALIDATED'],
      default: 'PENDING',
    },
    draftFingerprint: { type: String, required: true },
    billingMode: { type: String, enum: ['cash', 'credit'], required: true },
    customerType: { type: String, enum: ['shop_farmer', 'walk_in'], default: 'shop_farmer' },
    farmerId: { type: String },
    customerName: { type: String },
    customerPhone: { type: String },
    farmerCode: { type: String },
    staffId: { type: String, required: true },
    staffName: { type: String, required: true },
    staffRole: { type: String },
    items: [DiscountApprovalItemSchema],
    overallDiscountMode: { type: String, enum: ['none', 'percent', 'amount'], default: 'none' },
    overallDiscountValue: { type: Number, default: 0, min: 0 },
    originalSubtotalPaise: { type: Number, required: true, min: 0 },
    productDiscountTotalPaise: { type: Number, default: 0, min: 0 },
    overallDiscountPaise: { type: Number, default: 0, min: 0 },
    totalAdditionalDiscountPaise: { type: Number, required: true, min: 0 },
    additionalDiscountPercent: { type: Number, default: 0, min: 0 },
    finalTaxablePaise: { type: Number, required: true, min: 0 },
    finalGstPaise: { type: Number, required: true, min: 0 },
    finalPayablePaise: { type: Number, required: true, min: 0 },
    discountReason: { type: String, required: true, trim: true },
    exceededReasons: [{ type: String }],
    permittedLimitSummary: {
      discountEnabled: { type: Boolean },
      maxPercent: { type: Number },
      percentCapPaise: { type: Number },
      invoiceCapPaise: { type: Number },
      effectiveCapPaise: { type: Number },
      requestedDiscountPaise: { type: Number },
    },
    // Financial-only fields (stripped for non-financial roles)
    estimatedCostExclGstPaise: { type: Number, default: 0, min: 0 },
    hasMissingBatchCost: { type: Boolean, default: false },
    expectedProfitBeforeDiscountPaise: { type: Number },
    expectedProfitAfterDiscountPaise: { type: Number },
    expectedMarginAfterDiscountPercent: { type: Number },
    belowCostWarning: { type: Boolean, default: false },
    belowMinMarginWarning: { type: Boolean, default: false },
    // Decision audit metadata
    reviewedBy: { type: String },
    reviewedByName: { type: String },
    reviewedByRole: { type: String },
    reviewedAt: { type: Date },
    reviewNotes: { type: String, trim: true },
    rejectionReason: { type: String, trim: true },
    consumedInvoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice' },
    consumedInvoiceNumber: { type: String },
    consumedAt: { type: Date },
  },
  {
    timestamps: true,
    collection: 'discountapprovalrequests',
    autoIndex: false,
  }
);

export const DiscountApprovalRequest =
  mongoose.models['DiscountApprovalRequest'] ??
  mongoose.model('DiscountApprovalRequest', DiscountApprovalRequestSchema);
