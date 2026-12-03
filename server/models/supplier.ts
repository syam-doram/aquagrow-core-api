// supplier.ts — ERP wholesale supplier entity
import mongoose from 'mongoose';

const SupplierSchema = new mongoose.Schema(
  {
    tenantId:                { type: String, default: 'shop', index: true },
    code:                    { type: String, trim: true, uppercase: true, sparse: true, unique: true },
    name:                    { type: String, required: true, trim: true },
    phoneNumber:             { type: String, trim: true, index: true },
    email:                   { type: String, trim: true, lowercase: true },
    address:                 { type: String, trim: true },
    gstin:                   { type: String, trim: true, uppercase: true, sparse: true, index: true },
    stateCode:               { type: String, trim: true },
    paymentTermsDays:        { type: Number, default: 0, min: 0 },
    creditLimitPaise:        { type: Number, default: 0, min: 0 },
    outstandingPayablePaise: { type: Number, default: 0 },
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

export const Supplier =
  mongoose.models['Supplier'] ?? mongoose.model('Supplier', SupplierSchema);
