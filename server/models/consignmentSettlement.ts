// consignmentSettlement.ts — Periodic supplier settlement for sold consignment stock
import mongoose from 'mongoose';

const ConsignmentSettlementItemSchema = new mongoose.Schema(
  {
    productId:        { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    batchId:          { type: mongoose.Schema.Types.ObjectId, ref: 'Batch', required: true },
    batchNumber:      { type: String },
    settledQty:       { type: Number, required: true, min: 0.0001 },
    unitPayoutPaise:  { type: Number, required: true, min: 0 },
    linePayablePaise: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const ConsignmentSettlementSchema = new mongoose.Schema(
  {
    tenantId:          { type: String, required: true, default: 'shop', index: true },
    settlementNumber:  { type: String, unique: true, required: true }, // CSET-YYYYMMDD-XXXX
    supplierId:        { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier', required: true, index: true },
    companyId:         { type: mongoose.Schema.Types.ObjectId, ref: 'CompanyMaster' },
    companyDealId:     { type: mongoose.Schema.Types.ObjectId, ref: 'CompanyDeal' },
    settlementDate:    { type: Date, default: Date.now },
    items:             [ConsignmentSettlementItemSchema],
    totalSettledQty:   { type: Number, required: true, min: 0 },
    totalPayablePaise: { type: Number, required: true, min: 0 },
    totalPayable:      { type: Number, required: true, min: 0 },
    supplierPaymentId: { type: mongoose.Schema.Types.ObjectId, ref: 'SupplierPayment' },
    status:            { type: String, enum: ['settled', 'cancelled'], default: 'settled' },
    notes:             { type: String },
    idempotencyKey:    { type: String, sparse: true, unique: true },
    createdBy:         { type: String, required: true },
  },
  { timestamps: true, collection: 'consignmentsettlements' }
);

ConsignmentSettlementSchema.index({ supplierId: 1, settlementDate: -1 });

export const ConsignmentSettlement =
  mongoose.models['ConsignmentSettlement'] ??
  mongoose.model('ConsignmentSettlement', ConsignmentSettlementSchema);
