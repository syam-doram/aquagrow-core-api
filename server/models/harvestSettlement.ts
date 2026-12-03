// harvestSettlement.ts — Shop ERP farmer harvest settlement & optional credit offset
// Strictly tied to ShopFarmer (`shopfarmers`); optional `ShopCulture`, optional `pondId`.
import mongoose from 'mongoose';

const HarvestSettlementSchema = new mongoose.Schema(
  {
    tenantId:                { type: String, default: 'shop', index: true },
    settlementNumber:        { type: String, required: true, unique: true }, // HARV-YYYYMMDD-XXXX
    farmerId:                { type: mongoose.Schema.Types.ObjectId, ref: 'ShopFarmer', required: true, index: true },
    farmerName:              { type: String, required: true, trim: true },
    cultureId:               { type: mongoose.Schema.Types.ObjectId, ref: 'ShopCulture', index: true },
    harvestDraftId:          { type: mongoose.Schema.Types.ObjectId, ref: 'HarvestDraft' },
    pondId:                  { type: String }, // Optional: pond-level tracking is not mandatory for Shop ERP
    pondLabel:               { type: String },
    harvestDate:             { type: Date, required: true, default: Date.now },
    species:                 { type: String, trim: true },
    countPerKg:              { type: Number, min: 0 },
    weightKg:                { type: Number, required: true, min: 0.01 },
    ratePerKgPaise:          { type: Number, required: true, min: 0 },
    ratePerKg:               { type: Number, required: true, min: 0 },
    grossValuePaise:         { type: Number, required: true, min: 0 },
    grossValue:              { type: Number, required: true, min: 0 },
    creditDeductedPaise:     { type: Number, default: 0, min: 0 },
    creditDeducted:          { type: Number, default: 0, min: 0 },
    netPayableToFarmerPaise: { type: Number, required: true, min: 0 },
    netPayableToFarmer:      { type: Number, required: true, min: 0 },
    payoutMethod:            { type: String, enum: ['Cash', 'UPI', 'Bank', 'Credit Adjustment', 'Pending'], default: 'Pending' },
    payoutReference:         { type: String, trim: true },
    buyerName:               { type: String, trim: true },
    status:                  { type: String, enum: ['draft', 'approved', 'settled', 'cancelled'], default: 'draft' },
    notes:                   { type: String, trim: true },
    idempotencyKey:          { type: String, sparse: true, unique: true },
    approvedBy:              { type: String },
    approvedAt:              { type: Date },
    settledBy:               { type: String },
    settledAt:               { type: Date },
    createdBy:               { type: String, required: true },
  },
  { timestamps: true, collection: 'harvestsettlements' }
);

HarvestSettlementSchema.index({ farmerId: 1, harvestDate: -1 });
HarvestSettlementSchema.index({ status: 1, createdAt: -1 });

export const HarvestSettlement =
  mongoose.models['HarvestSettlement'] ?? mongoose.model('HarvestSettlement', HarvestSettlementSchema);
