import mongoose from 'mongoose';

const StaffDiscountOverrideSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, trim: true },
    userType: { type: String, enum: ['staff', 'admin'], default: 'staff' },
    staffName: { type: String, trim: true },
    staffEmail: { type: String, trim: true },
    discountEnabled: { type: Boolean, default: true },
    cashDiscountLimitPercent: { type: Number, min: 0, max: 100 },
    creditDiscountLimitPercent: { type: Number, min: 0, max: 100 },
    maxDiscountAmountPerInvoicePaise: { type: Number, min: 0 },
    updatedBy: { type: String },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const DiscountSettingsSchema = new mongoose.Schema(
  {
    tenantId: { type: String, required: true, default: 'shop' },
    enableStaffAdditionalDiscount: { type: Boolean, default: true },
    cashDiscountLimitPercent: { type: Number, default: 3, min: 0, max: 100 },
    creditDiscountLimitPercent: { type: Number, default: 1, min: 0, max: 100 },
    maxDiscountAmountPerInvoicePaise: { type: Number, default: 50000, min: 0 }, // ₹500 default
    requireAdminApprovalAboveLimit: { type: Boolean, default: true },
    preventUnauthorizedBelowCost: { type: Boolean, default: true },
    mandatoryDiscountReason: { type: Boolean, default: true },
    minProfitMarginPercent: { type: Number, min: 0, max: 100, default: null },
    staffOverrides: [StaffDiscountOverrideSchema],
    restrictedProductIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Product' }],
    restrictedCategories: [{ type: String, trim: true }],
    updatedBy: { type: String },
    updatedByName: { type: String },
  },
  {
    timestamps: true,
    collection: 'discountsettings',
    autoIndex: false,
  }
);

export const DiscountSettings =
  mongoose.models['DiscountSettings'] ?? mongoose.model('DiscountSettings', DiscountSettingsSchema);
