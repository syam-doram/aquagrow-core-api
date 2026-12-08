// physicalStockVerification.ts — Audited Daily Physical Stock Verification submissions (zero unapproved indexes)
import mongoose from 'mongoose';

const PhysicalStockVerificationSchema = new mongoose.Schema(
  {
    tenantId:            { type: String, required: true, default: 'shop' },
    dateKey:             { type: String, required: true, trim: true }, // YYYY-MM-DD IST
    productId:           { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    batchId:             { type: mongoose.Schema.Types.ObjectId, ref: 'Batch' },
    packageType:         { type: String, trim: true },
    packSize:            { type: Number },
    physicalPackages:    { type: Number, required: true, min: 0 },
    physicalBaseQty:     { type: Number, required: true, min: 0 },
    systemPackages:      { type: Number, required: true },
    systemBaseQty:       { type: Number, required: true },
    differencePackages:  { type: Number, required: true },
    differenceBaseQty:   { type: Number, required: true },
    remarks:             { type: String, trim: true },
    status: {
      type: String,
      enum: ['no_discrepancy', 'pending_review', 'approved', 'rejected'],
      default: 'pending_review',
    },
    submittedBy:         { type: String, required: true },
    submittedByName:     { type: String },
    submittedAt:         { type: Date, default: Date.now },
    reviewedBy:          { type: String },
    reviewedByName:      { type: String },
    reviewedAt:          { type: Date },
    reviewNotes:         { type: String, trim: true },
    adjustmentMovementId:{ type: mongoose.Schema.Types.ObjectId, ref: 'StockMovement' },
  },
  {
    timestamps: true,
    autoIndex: false,
    collection: 'physicalstockverifications',
  }
);

export const PhysicalStockVerification =
  mongoose.models['PhysicalStockVerification'] ??
  mongoose.model('PhysicalStockVerification', PhysicalStockVerificationSchema);
