// culture.ts — Shop ERP farmer crop/culture cycle (supports multiple cycles; pondId optional)
//
// NOTE: `Culture` in db.ts remains isolated for AquaGrow Mobile Pond tracking.
// `ShopCulture` uses collection `shopculturecycles` linked strictly to `ShopFarmer`.
import mongoose from 'mongoose';

const ShopCultureSchema = new mongoose.Schema(
  {
    tenantId:                { type: String, default: 'shop', index: true },
    cultureId:               { type: String, unique: true, required: true }, // human-readable: CULT-2026-0001
    farmerId:                { type: mongoose.Schema.Types.ObjectId, ref: 'ShopFarmer', required: true },
    // Pond-level tracking is OPTIONAL for Shop ERP (Req 13)
    pondId:                  { type: String, trim: true },
    pondLabel:               { type: String, trim: true },
    cropType:                { type: String, trim: true, default: 'Vannamei' },
    areaAcres:               { type: Number, min: 0 },
    startDate:                { type: Date, required: true, default: Date.now },
    expectedHarvestDate:      { type: Date },
    actualCompletionDate:     { type: Date },
    endDate:                  { type: Date },
    completionNotes:          { type: String, trim: true },
    closedBy:                 { type: String },
    closedByName:             { type: String, trim: true },
    closedAt:                 { type: Date },
    status:                   { type: String, enum: ['active', 'completed', 'cancelled', 'closed'], default: 'active' },
    cancellationReason:       { type: String, trim: true },
    cancelledAt:              { type: Date },
    cancelledBy:              { type: String },
    notes:                    { type: String },
    // Integer paise canonical totals + rupee mirrors
    totalPurchasedPaise:      { type: Number, default: 0 },
    totalPurchased:           { type: Number, default: 0 },
    totalPaidPaise:           { type: Number, default: 0 },
    totalPaid:                { type: Number, default: 0 },
    totalReturnsPaise:        { type: Number, default: 0, min: 0 },
    totalDiscountPaise:       { type: Number, default: 0 },
    totalHarvestSettledPaise: { type: Number, default: 0 },
    statementRevision:        { type: Number, default: 0, min: 0 },
    lastStatementRevisionAt:  { type: Date },
    lastReturnAdjustedAt:     { type: Date },
    createdBy:               { type: String },
  },
  { timestamps: true, collection: 'shopculturecycles' }
);

ShopCultureSchema.index({ farmerId: 1, status: 1 });
ShopCultureSchema.index({ farmerId: 1, startDate: -1 });

export const ShopCulture =
  mongoose.models['ShopCulture'] ?? mongoose.model('ShopCulture', ShopCultureSchema);
