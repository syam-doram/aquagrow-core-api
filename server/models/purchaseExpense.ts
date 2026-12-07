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

const PurchaseExpenseSchema = new mongoose.Schema(
  {
    tenantId:           { type: String, default: 'shop', index: true },
    purchaseOrderId:    { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseOrder', required: true, index: true },
    shipmentId:         { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseShipment', sparse: true, index: true },
    category: {
      type: String,
      enum: ['freight', 'transport', 'truck_rent', 'own_vehicle_fuel', 'vehicle_rental', 'loading', 'unloading', 'labour', 'other'],
      required: true,
    },
    amountPaise:        { type: Number, min: 0 },
    amount:             { type: Number, required: true, min: 0 },
    expenseDate:        { type: Date, default: Date.now },
    paymentMethod:      { type: String, enum: ['Cash', 'UPI', 'Bank', 'Cheque', 'Credit', 'Paid by Supplier'], default: 'Cash' },
    paymentStatus:      { type: String, enum: ['paid', 'unpaid', 'partial'], default: 'paid' },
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
    idempotencyKey:     { type: String, sparse: true, unique: true },
    createdBy:          { type: String, required: true },
  },
  { timestamps: true, collection: 'purchaseexpenses', autoIndex: false }
);

PurchaseExpenseSchema.index({ purchaseOrderId: 1, expenseDate: -1 });

export const PurchaseExpense =
  mongoose.models['PurchaseExpense'] ?? mongoose.model('PurchaseExpense', PurchaseExpenseSchema);
