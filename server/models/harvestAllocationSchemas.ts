/**
 * Shared subdocument schema definitions for Phase 3B Multi-Buyer, Count-wise Pricing,
 * Multi-Vehicle Allocation, and Scoped Harvest Expenses.
 * Reused across HarvestDraft (`db.ts`) and HarvestSettlement (`models/harvestSettlement.ts`).
 */
import mongoose from 'mongoose';

export const SupportingDocDef = {
  docType: {
    type: String,
    enum: ['weight_slip', 'grade_sheet', 'vehicle_challan', 'gate_pass', 'photo', 'other'],
    default: 'weight_slip',
  },
  title: { type: String, required: true, trim: true },
  referenceNumber: { type: String, trim: true },
  fileUrl: { type: String, trim: true },
  notes: { type: String, trim: true },
  uploadedBy: { type: String },
  uploadedByName: { type: String, trim: true },
  uploadedAt: { type: Date, default: Date.now },
};

export const SharedExpenseShareDef = {
  party: { type: String, enum: ['FARMER', 'BUYER', 'KAKATIYA'], required: true },
  buyerAllocationId: { type: String, trim: true },
  percent: { type: Number, min: 0, max: 100 },
  amountPaise: { type: Number, min: 0 },
  amount: { type: Number, min: 0 },
};

export const OperationalExpenseDef = {
  expenseId: { type: String, trim: true },
  scope: { type: String, enum: ['HARVEST', 'BUYER', 'VEHICLE'], default: 'HARVEST' },
  scopeId: { type: String, trim: true },
  description: { type: String, required: true, trim: true },
  category: {
    type: String,
    enum: ['transport', 'ice', 'labour', 'crates', 'loading', 'loading_unloading', 'other'],
    default: 'other',
  },
  amountPaise: { type: Number, required: true, min: 0 },
  amount: { type: Number, required: true, min: 0 },
  responsibleParty: { type: String, enum: ['KAKATIYA', 'FARMER', 'BUYER', 'SHARED'], default: 'KAKATIYA' },
  sharedAllocations: [SharedExpenseShareDef],
  notes: { type: String, trim: true },
  recordedBy: { type: String },
  recordedAt: { type: Date, default: Date.now },
};

export const CountLineDef = {
  lineId: { type: String, trim: true },
  allocationId: { type: String, trim: true },
  countPerKg: { type: Number, required: true, min: 0 },
  grossWeightKg: { type: Number, min: 0 },
  tareWeightKg: { type: Number, min: 0 },
  netWeightKg: { type: Number, min: 0 },
  rejectedWeightKg: { type: Number, min: 0, default: 0 },
  acceptedWeightKg: { type: Number, required: true, min: 0 },
  ratePerKgPaise: { type: Number, required: true, min: 0 },
  ratePerKg: { type: Number, required: true, min: 0 },
  lineValuePaise: { type: Number, required: true, min: 0 },
  lineValue: { type: Number, required: true, min: 0 },
  buyerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Buyer' },
  notes: { type: String, trim: true },
};

export const BuyerAllocationDef = {
  allocationId: { type: String, required: true, trim: true },
  harvestArrangementType: {
    type: String,
    enum: ['KAKATIYA_ARRANGED', 'FARMER_ARRANGED'],
    default: 'KAKATIYA_ARRANGED',
  },
  buyerSource: {
    type: String,
    enum: ['registered_master', 'external_farmer_buyer', 'legacy_manual'],
    default: 'external_farmer_buyer',
  },
  buyerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Buyer' },
  buyerCodeSnapshot: { type: String, trim: true, uppercase: true },
  buyerName: { type: String, trim: true },
  buyerPhone: { type: String, trim: true },
  buyerCompanyNameSnapshot: { type: String, trim: true },
  buyerLocationSnapshot: { type: String, trim: true },
  externalBuyerName: { type: String, trim: true },
  externalBuyerMobile: { type: String, trim: true },
  externalBuyerCompany: { type: String, trim: true },
  externalBuyerLocation: { type: String, trim: true },
  countLines: [CountLineDef],
  acceptedWeightKg: { type: Number, default: 0, min: 0 },
  rejectedWeightKg: { type: Number, default: 0, min: 0 },
  grossValuePaise: { type: Number, default: 0, min: 0 },
  grossValue: { type: Number, default: 0, min: 0 },
  commissionApplicable: { type: Boolean, default: false },
  commissionWaived: { type: Boolean, default: false },
  defaultCommissionPercentSnapshot: { type: Number, min: 0, max: 100 },
  appliedCommissionPercent: { type: Number, default: 0, min: 0, max: 100 },
  commissionOverridden: { type: Boolean, default: false },
  commissionOverrideReason: { type: String, trim: true },
  commissionAuthorizedBy: { type: String },
  commissionAuthorizedByName: { type: String, trim: true },
  commissionOverriddenAt: { type: Date },
  paymentDueDaysSnapshot: { type: Number, min: 0, max: 3650 },
  dueDate: { type: Date },
  buyerCommissionPaise: { type: Number, default: 0, min: 0 },
  buyerCommission: { type: Number, default: 0, min: 0 },
  totalBuyerObligationPaise: { type: Number, default: 0, min: 0 },
  totalBuyerObligation: { type: Number, default: 0, min: 0 },
  paymentArrangement: {
    type: String,
    enum: ['FULL_VIA_KAKATIYA', 'CREDIT_RECOVERY_ONLY', 'DIRECT_TO_FARMER'],
    default: 'FULL_VIA_KAKATIYA',
  },
  proposedCreditRecoveryPaise: { type: Number, default: 0, min: 0 },
  expectedBuyerPaymentToKakatiyaPaise: { type: Number, default: 0, min: 0 },
  expectedBuyerPaymentToFarmerPaise: { type: Number, default: 0, min: 0 },
  expectedKakatiyaPayoutToFarmerPaise: { type: Number, default: 0, min: 0 },
  verifiedPaidToKakatiyaPaise: { type: Number, default: 0, min: 0 },
  verifiedPaidDirectToFarmerPaise: { type: Number, default: 0, min: 0 },
  verifiedCommissionPaidPaise: { type: Number, default: 0, min: 0 },
  verifiedRecoveryEarmarkedPaise: { type: Number, default: 0, min: 0 },
  verifiedTotalPaidPaise: { type: Number, default: 0, min: 0 },
  pendingVerificationPaise: { type: Number, default: 0, min: 0 },
  pendingKakatiyaReceivablePaise: { type: Number, default: 0, min: 0 },
  pendingDirectFarmerPaise: { type: Number, default: 0, min: 0 },
  pendingTotalObligationPaise: { type: Number, default: 0, min: 0 },
  buyerPaymentStatus: {
    type: String,
    enum: ['UNPAID', 'PARTIALLY_PAID', 'PAID'],
    default: 'UNPAID',
  },
  lastPaymentVerifiedAt: { type: Date },
  assignedVehicleIds: [{ type: String, trim: true }],
  supportingDocuments: [SupportingDocDef],
  notes: { type: String, trim: true },
};

export const VehicleBuyerItemDef = {
  allocationId: { type: String, required: true, trim: true },
  buyerName: { type: String, trim: true },
  countLineIds: [{ type: String, trim: true }],
  allocatedWeightKg: { type: Number, required: true, min: 0 },
  notes: { type: String, trim: true },
};

export const VehicleAllocationDef = {
  vehicleAllocationId: { type: String, required: true, trim: true },
  vehicleNumber: { type: String, required: true, trim: true, uppercase: true },
  driverName: { type: String, trim: true },
  driverPhone: { type: String, trim: true },
  transporterName: { type: String, trim: true },
  vehicleOwnership: { type: String, enum: ['OWN', 'HIRED'], default: 'HIRED' },
  loadingLocation: { type: String, trim: true },
  deliveryDestination: { type: String, trim: true },
  dispatchTime: { type: Date },
  deliveryTime: { type: Date },
  buyerAllocations: [VehicleBuyerItemDef],
  allocatedWeightKg: { type: Number, default: 0, min: 0 },
  freightChargesPaise: { type: Number, default: 0, min: 0 },
  freightCharges: { type: Number, default: 0, min: 0 },
  expenseResponsibleParty: { type: String, enum: ['FARMER', 'BUYER', 'KAKATIYA', 'SHARED'], default: 'KAKATIYA' },
  sharedAllocations: [SharedExpenseShareDef],
  supportingDocuments: [SupportingDocDef],
  notes: { type: String, trim: true },
};

export const WeightReconciliationDef = {
  totalAcceptedWeightKg: { type: Number, default: 0, min: 0 },
  totalRejectedWeightKg: { type: Number, default: 0, min: 0 },
  totalVehicleAllocatedWeightKg: { type: Number, default: 0, min: 0 },
  unallocatedVehicleWeightKg: { type: Number, default: 0, min: 0 },
  reconciled: { type: Boolean, default: true },
};

export const ExpenseBreakdownDef = {
  operationalExpensesPaise: { type: Number, default: 0, min: 0 },
  vehicleFreightPaise: { type: Number, default: 0, min: 0 },
  totalExpensesPaise: { type: Number, default: 0, min: 0 },
  farmerBorneExpensesPaise: { type: Number, default: 0, min: 0 },
  buyerBorneExpensesPaise: { type: Number, default: 0, min: 0 },
  kakatiyaBorneExpensesPaise: { type: Number, default: 0, min: 0 },
};
