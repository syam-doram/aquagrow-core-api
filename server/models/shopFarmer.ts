// shopFarmer.ts — Shop ERP Farmer (strictly separate from AquaGrow mobile User)
import mongoose from 'mongoose';

const AgreementDocSchema = new mongoose.Schema(
  {
    documentType:   { type: String, enum: ['credit_agreement', 'kyc_aadhaar', 'passbook', 'cheque', 'promissory_note', 'other'], required: true },
    documentNumber: { type: String, trim: true },
    title:          { type: String, trim: true },
    fileUrl:        { type: String, trim: true },
    signedAt:       { type: Date },
    validUntil:     { type: Date },
    uploadedBy:     { type: String },
    verifiedBy:     { type: String },
    verifiedAt:     { type: Date },
    status:         { type: String, enum: ['pending', 'verified', 'rejected', 'expired'], default: 'pending' },
    notes:          { type: String },
  },
  { _id: true, timestamps: true }
);

const ChequeReferenceSchema = new mongoose.Schema(
  {
    chequeNumber: { type: String, required: true, trim: true },
    bankName:     { type: String, trim: true },
    branchName:   { type: String, trim: true },
    accountLast4: { type: String, trim: true },
    chequeDate:   { type: Date },
    amountPaise:  { type: Number, min: 0 },
    status:       { type: String, enum: ['held', 'cleared', 'returned', 'cancelled'], default: 'held' },
    notes:        { type: String, trim: true },
    recordedBy:   { type: String },
    recordedAt:   { type: Date, default: Date.now },
  },
  { _id: true, timestamps: true }
);

const CreditApprovalSchema = new mongoose.Schema(
  {
    status:               { type: String, enum: ['not_requested', 'pending', 'approved', 'rejected', 'suspended'], default: 'not_requested' },
    requestedLimitPaise:  { type: Number, default: 0, min: 0 },
    approvedLimitPaise:   { type: Number, default: 0, min: 0 },
    approvedBy:           { type: String },
    approvedAt:           { type: Date },
    reviewedBy:           { type: String },
    reviewedAt:           { type: Date },
    agreementNumber:      { type: String, trim: true },
    agreementDocumentUrl: { type: String, trim: true },
    agreementValidUntil:  { type: Date },
    remarks:              { type: String },
  },
  { _id: false }
);

const ShopFarmerSchema = new mongoose.Schema(
  {
    tenantId:              { type: String, default: 'shop', index: true },
    farmerCode:            { type: String, trim: true, uppercase: true, sparse: true, unique: true },
    name:                  { type: String, required: true, trim: true },
    phoneNumber:           { type: String, required: true, trim: true, unique: true },
    normalizedPhone:       { type: String, trim: true, sparse: true, index: true },
    alternatePhone:        { type: String, trim: true },
    whatsappNumber:        { type: String, trim: true },
    email:                 { type: String, trim: true },
    address:               { type: String },
    village:               { type: String },
    district:              { type: String },
    notes:                 { type: String },
    creditDueDays:         { type: Number, default: 30, min: 0 },
    customerCategory:      { type: String, enum: ['shop_farmer', 'cash_customer'], default: 'shop_farmer' },
    whatsappOptIn:         { type: Boolean, default: false },
    // Financial credit tracking (integer paise source of truth + rupee mirror)
    totalCreditPaise:      { type: Number, default: 0 },
    totalCredit:           { type: Number, default: 0 }, // outstanding balance in ₹
    creditLimitPaise:      { type: Number, default: 0, min: 0 },
    creditLimit:           { type: Number, default: 0, min: 0 },
    creditStatus: {
      type: String,
      enum: ['none', 'pending', 'approved', 'suspended', 'blocked', 'rejected'],
      default: 'none',
    },
    creditApproval:        { type: CreditApprovalSchema, default: () => ({ status: 'not_requested' }) },
    agreementDocs:         [AgreementDocSchema],
    chequeReferences:      [ChequeReferenceSchema],
    creditSuspendedReason: { type: String, trim: true },
    creditSuspendedAt:     { type: Date },
    creditSuspendedBy:     { type: String },
    creditReactivatedAt:   { type: Date },
    creditReactivatedBy:   { type: String },
    // Optional explicit link if farmer later opts into mobile app (kept isolated by default)
    linkedMobileUserId:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', sparse: true },
    isActive:              { type: Boolean, default: true },
    createdBy:             { type: String }, // staff/admin user id who registered them
  },
  { timestamps: true, collection: 'shopfarmers' }
);

ShopFarmerSchema.index({ tenantId: 1, isActive: 1, name: 1 });
ShopFarmerSchema.index({ creditStatus: 1, totalCreditPaise: -1 });

export const ShopFarmer =
  mongoose.models['ShopFarmer'] ?? mongoose.model('ShopFarmer', ShopFarmerSchema);
