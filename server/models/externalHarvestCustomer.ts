import mongoose from 'mongoose';

const ExternalHarvestCustomerSchema = new mongoose.Schema(
  {
    tenantId: { type: String, default: 'shop', index: true },
    customerCode: { type: String, required: true, unique: true, trim: true, uppercase: true }, // OHC-YYYY-XXXX
    name: { type: String, required: true, trim: true },
    mobileNumber: { type: String, required: true, trim: true },
    normalizedMobile: { type: String, required: true, unique: true, index: true },
    village: { type: String, required: true, trim: true },
    address: { type: String, trim: true },
    notes: { type: String, trim: true },

    // Authorized linkage to ShopFarmer when an outside farmer later becomes a regular shop farmer
    linkedFarmerId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShopFarmer', index: true },
    linkedFarmerCode: { type: String, trim: true, uppercase: true },
    linkedAt: { type: Date },
    linkedBy: { type: String },
    linkedByName: { type: String, trim: true },

    isActive: { type: Boolean, default: true, index: true },
    createdBy: { type: String },
    createdByName: { type: String, trim: true },
    updatedBy: { type: String },
  },
  { timestamps: true, collection: 'externalharvestcustomers' }
);

ExternalHarvestCustomerSchema.index({ name: 'text', mobileNumber: 'text', village: 'text', customerCode: 'text' });

export const ExternalHarvestCustomer =
  mongoose.models['ExternalHarvestCustomer'] ??
  mongoose.model('ExternalHarvestCustomer', ExternalHarvestCustomerSchema);
