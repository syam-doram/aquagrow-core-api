// harvestSettlement.ts — Shop ERP farmer harvest settlement & optional credit offset
// Strictly tied to ShopFarmer (`shopfarmers`); optional `ShopCulture`, optional `pondId`.
import mongoose from 'mongoose';

const HarvestSettlementSchema = new mongoose.Schema(
  {
    tenantId:                { type: String, default: 'shop', index: true },
    settlementNumber:               { type: String, required: true, unique: true }, // HARV-YYYYMMDD-XXXX
    settlementType:                 { type: String, enum: ['partial', 'final'], default: 'partial' },
    shopAuthorizedToHandleProceeds: { type: Boolean, default: true },
    farmerId:                       { type: mongoose.Schema.Types.ObjectId, ref: 'ShopFarmer', required: true, index: true },
    farmerName:                     { type: String, required: true, trim: true },
    cultureId:                      { type: mongoose.Schema.Types.ObjectId, ref: 'ShopCulture', index: true },
    harvestDraftId:                 { type: mongoose.Schema.Types.ObjectId, ref: 'HarvestDraft' },
    pondId:                         { type: String }, // Optional: pond-level tracking is not mandatory for Shop ERP
    pondLabel:                      { type: String },
    harvestDate:                    { type: Date, required: true, default: Date.now },
    species:                        { type: String, trim: true },
    countPerKg:                     { type: Number, min: 0 },
    weightKg:                       { type: Number, required: true, min: 0.01 },
    ratePerKgPaise:                 { type: Number, required: true, min: 0 },
    ratePerKg:                      { type: Number, required: true, min: 0 },
    grossValuePaise:                { type: Number, required: true, min: 0 },
    grossValue:                     { type: Number, required: true, min: 0 },
    // Category & credit context snapshots (never double-subtracted)
    medicineTotalPaise:             { type: Number, default: 0, min: 0 },
    feedTotalPaise:                 { type: Number, default: 0, min: 0 },
    otherCategoryTotalPaise:        { type: Number, default: 0, min: 0 },
    totalPurchasedPaise:            { type: Number, default: 0, min: 0 },
    previousRepaymentsPaise:        { type: Number, default: 0, min: 0 },
    approvedReturnsPaise:           { type: Number, default: 0, min: 0 },
    // Optional commission & authorized additional expenses
    commissionPercent:              { type: Number, default: 0, min: 0, max: 100 },
    commissionAmountPaise:          { type: Number, default: 0, min: 0 },
    authorizedExpenses: [{
      description:  { type: String, trim: true },
      category:     { type: String, trim: true },
      amountPaise:  { type: Number, min: 0, required: true },
      authorizedBy: { type: String },
    }],
    totalExpensesPaise:             { type: Number, default: 0, min: 0 },
    netProceedsAfterChargesPaise:   { type: Number, default: 0, min: 0 },
    creditDeductedPaise:            { type: Number, default: 0, min: 0 },
    creditDeducted:                 { type: Number, default: 0, min: 0 },
    netPayableToFarmerPaise:        { type: Number, required: true, min: 0 },
    netPayableToFarmer:             { type: Number, required: true, min: 0 },
    remainingRecoverableCreditPaise:{ type: Number, default: 0, min: 0 },
    payoutMethod:                   { type: String, enum: ['Cash', 'UPI', 'Bank', 'Credit Adjustment', 'Pending'], default: 'Pending' },
    settlementPaymentStatus:        { type: String, enum: ['pending', 'partial', 'paid', 'credit_adjusted'], default: 'paid' },
    payoutReference:                { type: String, trim: true },
    harvestArrangementType:         { type: String, enum: ['KAKATIYA_ARRANGED', 'FARMER_ARRANGED'], index: true },
    buyerSource:                    { type: String, enum: ['registered_master', 'external_farmer_buyer', 'legacy_manual'] },
    buyerId:                        { type: mongoose.Schema.Types.ObjectId, ref: 'Buyer', index: true },
    buyerCodeSnapshot:              { type: String, trim: true, uppercase: true },
    buyerCompanyNameSnapshot:       { type: String, trim: true },
    buyerName:                      { type: String, trim: true },
    buyerPhone:                     { type: String, trim: true },
    buyerLocationSnapshot:          { type: String, trim: true },
    buyerReference:                 { type: String, trim: true },
    externalBuyerName:              { type: String, trim: true },
    externalBuyerMobile:            { type: String, trim: true },
    externalBuyerCompany:           { type: String, trim: true },
    externalBuyerLocation:          { type: String, trim: true },
    paymentDueDaysSnapshot:         { type: Number, min: 0, max: 3650 },
    commissionApplicable:           { type: Boolean, default: false },
    commissionWaived:               { type: Boolean, default: false },
    defaultCommissionPercentSnapshot: { type: Number, min: 0, max: 100 },
    appliedCommissionPercent:       { type: Number, min: 0, max: 100 },
    commissionOverridden:           { type: Boolean, default: false },
    commissionOverrideReason:       { type: String, trim: true },
    commissionAuthorizedBy:         { type: String },
    commissionAuthorizedByName:     { type: String, trim: true },
    commissionOverriddenAt:         { type: Date },
    paymentArrangement:             { type: String, enum: ['FULL_VIA_KAKATIYA', 'CREDIT_RECOVERY_ONLY', 'DIRECT_TO_FARMER'], index: true },
    buyerCommissionPaise:           { type: Number, min: 0, default: 0 },
    buyerCommission:                { type: Number, min: 0, default: 0 },
    totalBuyerObligationPaise:      { type: Number, min: 0, default: 0 },
    totalBuyerObligation:           { type: Number, min: 0, default: 0 },
    farmerCreditOutstandingPaise:   { type: Number, min: 0, default: 0 },
    proposedCreditRecoveryPaise:    { type: Number, min: 0, default: 0 },
    expectedBuyerPaymentToKakatiyaPaise: { type: Number, min: 0, default: 0 },
    expectedBuyerPaymentToFarmerPaise:   { type: Number, min: 0, default: 0 },
    expectedKakatiyaPayoutToFarmerPaise: { type: Number, min: 0, default: 0 },
    lastRecalculatedAt:             { type: Date },
    lastRecalculatedBy:             { type: String },
    lastRecalculatedByName:         { type: String, trim: true },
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
HarvestSettlementSchema.index({ buyerId: 1, harvestDate: -1 });
HarvestSettlementSchema.index({ settlementType: 1, harvestDate: -1 });

export const HarvestSettlement =
  mongoose.models['HarvestSettlement'] ?? mongoose.model('HarvestSettlement', HarvestSettlementSchema);
