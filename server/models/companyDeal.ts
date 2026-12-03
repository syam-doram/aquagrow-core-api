// companyDeal.ts — Company promotional schemes, free qty offers & consignment deals
import mongoose from 'mongoose';

const CompanyDealSchema = new mongoose.Schema(
  {
    tenantId:   { type: String, required: true, default: 'shop', index: true },
    code:       { type: String, trim: true, uppercase: true, sparse: true, unique: true },
    title:      { type: String, required: true, trim: true },
    dealType: {
      type: String,
      enum: ['promotional_scheme', 'consignment', 'volume_rebate', 'price_support'],
      required: true,
      index: true,
    },
    companyId:  { type: mongoose.Schema.Types.ObjectId, ref: 'CompanyMaster', index: true },
    supplierId: { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier', index: true },
    validFrom:  { type: Date },
    validTo:    { type: Date },
    status: {
      type: String,
      enum: ['active', 'paused', 'closed'],
      default: 'active',
      index: true,
    },
    rules: {
      productIds:                   [{ type: mongoose.Schema.Types.ObjectId, ref: 'Product' }],
      buyQty:                       { type: Number, min: 0 },
      freeQty:                      { type: Number, min: 0 },
      minOrderQty:                  { type: Number, min: 0 },
      discountPercent:              { type: Number, min: 0, max: 100 },
      discountAmountPaise:          { type: Number, min: 0 },
      consignmentCommissionPercent: { type: Number, min: 0, max: 100 },
      settlementTerms:              { type: String, trim: true },
    },
    notes:     { type: String },
    createdBy: { type: String, required: true },
  },
  { timestamps: true, collection: 'companydeals' }
);

CompanyDealSchema.index({ tenantId: 1, status: 1, dealType: 1 });
CompanyDealSchema.index({ supplierId: 1, status: 1 });

export const CompanyDeal =
  mongoose.models['CompanyDeal'] ?? mongoose.model('CompanyDeal', CompanyDealSchema);
