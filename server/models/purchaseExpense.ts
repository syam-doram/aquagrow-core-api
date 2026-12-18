// purchaseExpense.ts — Wholesale landed-cost expenses per Purchase Order
import mongoose from 'mongoose';

const VehicleDetailsSchema = new mongoose.Schema(
  {
    ownership:     { type: String, enum: ['own', 'hired'] },
    vehicleType:   { type: String, enum: ['auto', 'mini_lorry', 'lorry', 'truck', 'pickup', 'other'] },
    vehicleNumber: { type: String },
    driverName:    { type: String },
    driverPhone:   { type: String },
    from:          { type: String },
    to:            { type: String },
  },
  { _id: false }
);

const ExpensePaymentEntrySchema = new mongoose.Schema(
  {
    paymentEntryId:  { type: String, required: true, trim: true },
    amountPaise:     { type: Number, required: true, min: 1 },
    amount:          { type: Number, required: true, min: 0.01 },
    method:          { type: String, enum: ['Cash', 'UPI', 'Bank', 'Cheque'], required: true },
    financialAccountId:   { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialAccount' },
    financialAccountName: { type: String, trim: true },
    referenceNumber: { type: String, trim: true },
    paidAt:          { type: Date, default: Date.now },
    paidBy:          { type: String, required: true },
    notes:           { type: String, trim: true },
    status:          { type: String, enum: ['POSTED', 'REVERSED'], default: 'POSTED' },
    reversedBy:      { type: String },
    reversedAt:      { type: Date },
    reversalReason:  { type: String, trim: true },
  },
  { _id: false }
);

const PurchaseExpenseSchema = new mongoose.Schema(
  {
    tenantId:           { type: String, default: 'shop', index: true },
    purchaseOrderId:    { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseOrder', required: true, index: true },
    shipmentId:         { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseShipment', sparse: true, index: true },
    category: {
      type: String,
      enum: [
        'freight',
        'transport',
        'truck_rent',
        'own_vehicle_fuel',
        'vehicle_rental',
        'loading',
        'unloading',
        'labour',
        'other',
        'reclassified_non_logistics',
        'misclassified_product_purchase',
      ],
      required: true,
    },
    reclassificationStatus: {
      type: String,
      enum: ['NORMAL', 'RECLASSIFIED_PRODUCT_PURCHASE', 'RECONCILIATION_REQUIRED'],
      default: 'NORMAL',
    },
    excludedFromLogisticsCost: { type: Boolean, default: false, index: true },
    correctionReason:   { type: String, trim: true },
    correctedBy:        { type: String },
    correctedAt:        { type: Date },
    payableParty: {
      type: String,
      enum: ['THIRD_PARTY', 'SUPPLIER', 'SELF'],
      default: 'THIRD_PARTY',
    },
    amountPaise:        { type: Number, min: 0 },
    amount:             { type: Number, required: true, min: 0 },
    paidAmountPaise:    { type: Number, min: 0 },
    balancePaise:       { type: Number, min: 0 },
    expenseDate:        { type: Date, default: Date.now },
    paymentMethod:      { type: String, enum: ['Cash', 'UPI', 'Bank', 'Cheque', 'Credit', 'Paid by Supplier'], default: 'Cash' },
    financialAccountId:   { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialAccount' },
    financialAccountName: { type: String, trim: true },
    paymentStatus:      { type: String, enum: ['paid', 'unpaid', 'partial'], default: 'paid' },
    expensePayments:    [ExpensePaymentEntrySchema],
    referenceNumber:    { type: String, trim: true },
    paidBy:             { type: String, trim: true },
    notes:              { type: String },
    vehicleDetails:     { type: VehicleDetailsSchema },
    attachmentUrl:      { type: String },
    allocatedToBatches: { type: Boolean, default: false, index: true },
    allocationMethod:   { type: String, enum: ['by_value', 'by_quantity'] },
    allocatedAt:        { type: Date },
    allocatedBy:        { type: String },
    allocatedBatchIds:  [{ type: mongoose.Schema.Types.ObjectId, ref: 'Batch' }],
    status:             { type: String, enum: ['ACTIVE', 'REVERSED'], default: 'ACTIVE', index: true },
    reversedBy:         { type: String },
    reversedAt:         { type: Date },
    reversalReason:     { type: String, trim: true },
    idempotencyKey:     { type: String, sparse: true, unique: true },
    createdBy:          { type: String, required: true },
  },
  { timestamps: true, collection: 'purchaseexpenses', autoIndex: false }
);

PurchaseExpenseSchema.index({ purchaseOrderId: 1, expenseDate: -1 });

export const PurchaseExpense =
  mongoose.models['PurchaseExpense'] ?? mongoose.model('PurchaseExpense', PurchaseExpenseSchema);
