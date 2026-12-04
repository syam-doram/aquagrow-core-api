// companyMaster.ts — Normalized Shop Tenant & Manufacturer/Brand Master
import mongoose from 'mongoose';

const LicenseSchema = new mongoose.Schema(
  {
    type:          { type: String, enum: ['pesticide', 'fertilizer', 'seed', 'aquaculture', 'gst', 'trade', 'other'], default: 'other' },
    licenseNumber: { type: String, required: true, trim: true },
    validUntil:    { type: Date },
  },
  { _id: false }
);

const ContactPersonSchema = new mongoose.Schema(
  {
    name:        { type: String, required: true, trim: true },
    designation: { type: String, trim: true },
    phoneNumber: { type: String, trim: true },
    email:       { type: String, trim: true, lowercase: true },
    isPrimary:   { type: Boolean, default: false },
  },
  { _id: true }
);

const CompanyMasterSchema = new mongoose.Schema(
  {
    tenantId:                     { type: String, required: true, default: 'shop', index: true },
    recordType:                   { type: String, enum: ['shop_entity', 'manufacturer', 'brand', 'distributor'], required: true, default: 'shop_entity' },
    parentCompanyId:              { type: mongoose.Schema.Types.ObjectId, ref: 'CompanyMaster', index: true },
    code:                         { type: String, trim: true, uppercase: true, sparse: true, unique: true },
    name:                         { type: String, required: true, trim: true },
    legalName:                    { type: String, trim: true },
    gstin:                        { type: String, trim: true, uppercase: true },
    stateCode:                    { type: String, trim: true },
    invoicePrefix:                { type: String, trim: true, default: 'KAN' },
    address:                      { type: String, trim: true },
    phoneNumber:                  { type: String, trim: true },
    email:                        { type: String, trim: true, lowercase: true },
    website:                      { type: String, trim: true },
    contactPersons:               [ContactPersonSchema],
    supplierIds:                  [{ type: mongoose.Schema.Types.ObjectId, ref: 'Supplier' }],
    paymentTermsDays:             { type: Number, default: 0, min: 0 },
    notes:                        { type: String },
    licenses:                     [LicenseSchema],
    bankDetails: {
      accountName:   { type: String, trim: true },
      bankName:      { type: String, trim: true },
      accountNumber: { type: String, trim: true },
      ifsc:          { type: String, trim: true, uppercase: true },
      upiId:         { type: String, trim: true },
    },
    enforceFarmerCreditApproval:  { type: Boolean, default: true },
    defaultCreditLimitPaise:      { type: Number, default: 0, min: 0 },
    isDefault:                    { type: Boolean, default: false },
    isActive:                     { type: Boolean, default: true },
    createdBy:                    { type: String },
  },
  { timestamps: true, collection: 'companymasters' }
);

CompanyMasterSchema.index({ tenantId: 1, recordType: 1, isActive: 1 });
CompanyMasterSchema.index({ name: 1, recordType: 1 });
CompanyMasterSchema.index({ supplierIds: 1 });

export const CompanyMaster =
  mongoose.models['CompanyMaster'] ?? mongoose.model('CompanyMaster', CompanyMasterSchema);
