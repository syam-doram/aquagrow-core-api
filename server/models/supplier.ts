// supplier.ts — ERP wholesale supplier entity
import mongoose from 'mongoose';

const SupplierContactPersonSchema = new mongoose.Schema(
  {
    name:        { type: String, required: true, trim: true },
    designation: { type: String, trim: true },
    phoneNumber: { type: String, trim: true },
    email:       { type: String, trim: true, lowercase: true },
    isPrimary:   { type: Boolean, default: false },
  },
  { _id: true }
);

const SupplierSchema = new mongoose.Schema(
  {
    tenantId:                { type: String, default: 'shop', index: true },
    code:                    { type: String, trim: true, uppercase: true, sparse: true, unique: true },
    name:                    { type: String, required: true, trim: true },
    supplierType:            { type: String, enum: ['manufacturer', 'distributor', 'wholesaler', 'dealer', 'other'], default: 'wholesaler', index: true },
    companyIds:              [{ type: mongoose.Schema.Types.ObjectId, ref: 'CompanyMaster' }],
    contactPersons:          [SupplierContactPersonSchema],
    phoneNumber:             { type: String, trim: true, index: true },
    email:                   { type: String, trim: true, lowercase: true },
    address:                 { type: String, trim: true },
    city:                    { type: String, trim: true },
    state:                   { type: String, trim: true },
    pincode:                 { type: String, trim: true },
    gstin:                   { type: String, trim: true, uppercase: true, sparse: true, index: true },
    stateCode:               { type: String, trim: true },
    paymentTermsDays:        { type: Number, default: 0, min: 0 },
    creditLimitPaise:        { type: Number, default: 0, min: 0 },
    outstandingPayablePaise: { type: Number, default: 0 },
    unallocatedAdvancePaise: { type: Number, default: 0, min: 0 },
    openPoCommitmentPaise:   { type: Number, default: 0, min: 0 },
    documents: [
      {
        title:        { type: String, required: true, trim: true },
        documentType: { type: String, trim: true, default: 'agreement' },
        url:          { type: String, trim: true },
        notes:        { type: String, trim: true },
        uploadedBy:   { type: String },
        uploadedAt:   { type: Date, default: Date.now },
      },
    ],
    bankDetails: {
      accountName:   { type: String, trim: true },
      bankName:      { type: String, trim: true },
      accountNumber: { type: String, trim: true },
      ifsc:          { type: String, trim: true, uppercase: true },
      upiId:         { type: String, trim: true },
    },
    notes:                   { type: String },
    isActive:                { type: Boolean, default: true },
    createdBy:               { type: String },
  },
  { timestamps: true, collection: 'suppliers' }
);

SupplierSchema.index({ isActive: 1, name: 1 });
SupplierSchema.index({ companyIds: 1, isActive: 1 });

export const Supplier =
  mongoose.models['Supplier'] ?? mongoose.model('Supplier', SupplierSchema);
