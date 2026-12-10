// buyer.ts — Canonical Shop ERP Buyer Master (harvest purchasers & trading entities)
// Strict Phase 1 Buyer Master entity (independent of AquaGrow platform mock pages & ponds).
import mongoose from 'mongoose';

const BuyerAgreementDocSchema = new mongoose.Schema(
  {
    documentType: {
      type: String,
      enum: ['procurement_agreement', 'kyc_aadhaar', 'gst_certificate', 'pan_card', 'bank_proof', 'other'],
      default: 'procurement_agreement',
    },
    documentNumber: { type: String, trim: true },
    title:          { type: String, required: true, trim: true },
    fileUrl:        { type: String, trim: true },
    signedAt:       { type: Date },
    validUntil:     { type: Date },
    status:         { type: String, enum: ['pending', 'verified', 'expired'], default: 'verified' },
    notes:          { type: String, trim: true },
    uploadedBy:     { type: String },
    uploadedAt:     { type: Date, default: Date.now },
  },
  { _id: true, timestamps: true }
);

const BuyerBankDetailsSchema = new mongoose.Schema(
  {
    accountHolderName: { type: String, trim: true },
    bankName:          { type: String, trim: true },
    accountNumber:     { type: String, trim: true },
    ifscCode:          { type: String, trim: true, uppercase: true },
  },
  { _id: false }
);

const BuyerSchema = new mongoose.Schema(
  {
    tenantId:                  { type: String, default: 'shop', index: true },
    buyerCode:                 { type: String, required: true, trim: true, uppercase: true, unique: true },
    buyerName:                 { type: String, required: true, trim: true },
    companyName:               { type: String, trim: true },
    mobileNumber:              { type: String, required: true, trim: true },
    normalizedMobile:          { type: String, trim: true, sparse: true },
    alternateMobileNumber:     { type: String, trim: true },
    normalizedAlternateMobile: { type: String, trim: true, sparse: true },
    contactPerson:             { type: String, trim: true },
    location:                  { type: String, trim: true },
    officeAddress:             { type: String, trim: true },
    factoryAddress:            { type: String, trim: true },
    gstin:                     { type: String, trim: true, uppercase: true },
    defaultCommissionPercent:  { type: Number, min: 0, max: 100 },
    paymentDueDays:            { type: Number, default: 0, min: 0, max: 3650 },
    bankDetails:               { type: BuyerBankDetailsSchema, default: undefined },
    agreementDocuments:        [BuyerAgreementDocSchema],
    notes:                     { type: String, trim: true },
    isActive:                  { type: Boolean, default: true, index: true },
    statusReason:              { type: String, trim: true },
    deactivatedAt:             { type: Date },
    deactivatedBy:             { type: String },
    createdBy:                 { type: String },
    updatedBy:                 { type: String },
  },
  { timestamps: true, collection: 'buyers' }
);

BuyerSchema.index({ tenantId: 1, normalizedMobile: 1 }, { unique: true, sparse: true });
BuyerSchema.index({ tenantId: 1, isActive: 1, buyerName: 1 });
BuyerSchema.index({ tenantId: 1, gstin: 1 }, { sparse: true });
BuyerSchema.index({ tenantId: 1, companyName: 1, location: 1 });

export const Buyer =
  mongoose.models['Buyer'] ?? mongoose.model('Buyer', BuyerSchema);
