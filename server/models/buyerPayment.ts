/**
 * BuyerPayment — Canonical Phase 4 Buyer Payment Management & Verified Money Transfer Tracking
 *
 * Tracks registered and external buyer transfers separately by receiving party ('KAKATIYA' vs 'FARMER'),
 * verification workflow ('PENDING_VERIFICATION' -> 'VERIFIED' / 'REJECTED' / 'REVERSED'),
 * cheque clearance, multi-harvest / partial allocation with integer paise arithmetic,
 * unallocated advances, and immutable reversal & status audit trails.
 *
 * NOTE (Phase 4 Financial Boundary):
 * - Verified buyer payments NEVER automatically reduce ShopFarmer.totalCreditPaise,
 *   post to LedgerEntry, settle HarvestSettlement, or close ShopCulture.
 */
import mongoose from 'mongoose';

const BuyerPaymentProofSchema = new mongoose.Schema(
  {
    proofType: {
      type: String,
      enum: [
        'BANK_STATEMENT',
        'CASH_RECEIPT',
        'CLEARED_CHEQUE',
        'UPI_RECEIPT',
        'DIRECT_TRANSFER_SLIP',
        'FARMER_CONFIRMATION',
        'SCREENSHOT',
        'OTHER',
      ],
      default: 'SCREENSHOT',
    },
    proofUrl: { type: String, trim: true },
    proofRef: { type: String, trim: true },
    notes: { type: String, trim: true },
    bankEntryConfirmed: { type: Boolean, default: false },
    farmerConfirmed: { type: Boolean, default: false },
    farmerConfirmationBy: { type: String, trim: true },
    uploadedBy: { type: String },
    uploadedByName: { type: String, trim: true },
    uploadedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const BuyerPaymentAllocationItemSchema = new mongoose.Schema(
  {
    allocationEntryId: { type: String, required: true, trim: true }, // BPA-01
    harvestSettlementId: { type: mongoose.Schema.Types.ObjectId, ref: 'HarvestSettlement' },
    harvestDraftId: { type: mongoose.Schema.Types.ObjectId, ref: 'HarvestDraft' },
    harvestReference: { type: String, required: true, trim: true }, // HARV-YYYYMMDD-XXXX
    buyerAllocationId: { type: String, required: true, trim: true }, // BAL-01
    farmerId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShopFarmer', required: false },
    externalFarmerId: { type: mongoose.Schema.Types.ObjectId, ref: 'ExternalHarvestCustomer' },
    externalFarmerName: { type: String, trim: true },
    cultureId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShopCulture' },
    purpose: {
      type: String,
      enum: [
        'HARVEST_PROCEEDS',
        'FARMER_CREDIT_RECOVERY',
        'BUYER_COMMISSION',
        'OTHER_APPROVED_CHARGE',
      ],
      required: true,
    },
    allocatedAmountPaise: { type: Number, required: true, min: 1 },
    allocatedAmount: { type: Number, required: true, min: 0.01 },
    status: { type: String, enum: ['ACTIVE', 'REVERSED'], default: 'ACTIVE' },
    notes: { type: String, trim: true },
    allocatedBy: { type: String },
    allocatedByName: { type: String, trim: true },
    allocatedAt: { type: Date, default: Date.now },
    reversedBy: { type: String },
    reversedByName: { type: String, trim: true },
    reversedAt: { type: Date },
    reversalReason: { type: String, trim: true },
  },
  { _id: false }
);

const BuyerPaymentHistorySchema = new mongoose.Schema(
  {
    fromStatus: { type: String },
    toStatus: { type: String, required: true },
    action: { type: String, required: true },
    actorId: { type: String, required: true },
    actorName: { type: String, trim: true },
    actorRole: { type: String, trim: true },
    reason: { type: String, trim: true },
    notes: { type: String, trim: true },
    timestamp: { type: Date, default: Date.now },
  },
  { _id: false }
);

const BuyerPaymentSchema = new mongoose.Schema(
  {
    tenantId: { type: String, default: 'shop', index: true },
    paymentReference: { type: String, required: true, unique: true }, // BPAY-YYYYMMDD-XXXX

    // Payer identity (registered or external snapshot — never auto-registers external buyers)
    buyerSource: {
      type: String,
      enum: ['registered_master', 'external_farmer_buyer', 'legacy_manual'],
      default: 'registered_master',
    },
    buyerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Buyer', index: true },
    buyerCodeSnapshot: { type: String, trim: true, uppercase: true },
    payerName: { type: String, required: true, trim: true },
    payerMobile: { type: String, trim: true },
    payerCompany: { type: String, trim: true },
    payerLocation: { type: String, trim: true },
    payerAccountRef: { type: String, trim: true }, // Masked display ref only (e.g., HDFC ****4321)

    // Receiving channel & payment metadata
    receivingParty: {
      type: String,
      enum: ['KAKATIYA', 'FARMER'],
      required: true,
      index: true,
    },
    receivingAccountRef: { type: String, trim: true },
    farmerId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShopFarmer', index: true }, // Helpful when receivingParty='FARMER' or single-farmer receipt
    externalFarmerId: { type: mongoose.Schema.Types.ObjectId, ref: 'ExternalHarvestCustomer', index: true },
    paymentDate: { type: Date, required: true, default: Date.now, index: true },
    amountPaise: { type: Number, required: true, min: 1 },
    amount: { type: Number, required: true, min: 0.01 },
    method: {
      type: String,
      enum: ['CASH', 'UPI', 'NEFT', 'RTGS', 'IMPS', 'CHEQUE', 'OTHER'],
      required: true,
    },
    utrReference: { type: String, trim: true, uppercase: true },
    utrNormalized: { type: String, trim: true, uppercase: true },

    // Cheque tracking (separate clearance gate)
    chequeNumber: { type: String, trim: true },
    chequeDate: { type: Date },
    chequeBankName: { type: String, trim: true },
    chequeClearanceStatus: {
      type: String,
      enum: ['NOT_APPLICABLE', 'PENDING_CLEARANCE', 'CLEARED', 'BOUNCED'],
      default: 'NOT_APPLICABLE',
    },
    chequeClearedAt: { type: Date },
    chequeBounceReason: { type: String, trim: true },

    proofEvidence: { type: BuyerPaymentProofSchema, default: () => ({ proofType: 'SCREENSHOT' }) },
    notes: { type: String, trim: true },

    // Lifecycle & verification
    verificationStatus: {
      type: String,
      enum: ['PENDING_VERIFICATION', 'VERIFIED', 'REJECTED', 'REVERSED'],
      default: 'PENDING_VERIFICATION',
      index: true,
    },
    recordedBy: { type: String, required: true },
    recordedByName: { type: String, trim: true },
    recordedAt: { type: Date, default: Date.now },
    submittedForVerificationAt: { type: Date, default: Date.now },
    verifiedBy: { type: String },
    verifiedByName: { type: String, trim: true },
    verifiedAt: { type: Date },
    rejectedBy: { type: String },
    rejectedByName: { type: String, trim: true },
    rejectedAt: { type: Date },
    rejectionReason: { type: String, trim: true },
    reversedBy: { type: String },
    reversedByName: { type: String, trim: true },
    reversedAt: { type: Date },
    reversalReason: { type: String, trim: true },
    reversalEntryRef: { type: String, trim: true },

    // Allocation balances & rows (integer paise)
    allocatedAmountPaise: { type: Number, default: 0, min: 0 },
    allocatedAmount: { type: Number, default: 0, min: 0 },
    unallocatedAmountPaise: { type: Number, default: 0, min: 0 },
    unallocatedAmount: { type: Number, default: 0, min: 0 },
    requestedAllocations: [BuyerPaymentAllocationItemSchema], // Staff/initial suggested split (non-authoritative until verified)
    allocations: [BuyerPaymentAllocationItemSchema],          // Verified active/reversed allocations

    statusHistory: [BuyerPaymentHistorySchema],
    idempotencyKey: { type: String, sparse: true, unique: true },
  },
  { timestamps: true, collection: 'buyerpayments' }
);

BuyerPaymentSchema.index({ tenantId: 1, paymentDate: -1 });
BuyerPaymentSchema.index({ tenantId: 1, buyerId: 1, paymentDate: -1 });
BuyerPaymentSchema.index({ tenantId: 1, verificationStatus: 1, paymentDate: -1 });
BuyerPaymentSchema.index({ tenantId: 1, utrNormalized: 1 }, { sparse: true });
BuyerPaymentSchema.index({ 'allocations.harvestSettlementId': 1 });
BuyerPaymentSchema.index({ 'allocations.harvestDraftId': 1 });
BuyerPaymentSchema.index({ 'allocations.farmerId': 1 });
BuyerPaymentSchema.index({ 'allocations.cultureId': 1 });

export const BuyerPayment =
  mongoose.models['BuyerPayment'] ?? mongoose.model('BuyerPayment', BuyerPaymentSchema);
