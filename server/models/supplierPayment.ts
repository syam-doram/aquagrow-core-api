// supplierPayment.ts — ERP wholesale supplier payment ledger records (paise-canonical)
import mongoose from 'mongoose';

const PoPaymentAllocationSchema = new mongoose.Schema(
  {
    purchaseOrderId:      { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseOrder', required: true },
    allocatedAmountPaise: { type: Number, required: true, min: 1 },
    allocatedAmount:      { type: Number, required: true, min: 0.01 },
  },
  { _id: false }
);

const SupplierPaymentSchema = new mongoose.Schema(
  {
    tenantId:        { type: String, default: 'shop', index: true },
    paymentNumber:   { type: String, sparse: true, unique: true }, // SPAY-YYYYMMDD-XXXX
    supplierId:      { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier', required: true, index: true },
    purchaseOrderId: { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseOrder', index: true },
    poAllocations:   [PoPaymentAllocationSchema],
    amountPaise:     { type: Number, required: true, min: 1 },
    amount:          { type: Number, required: true, min: 0.01 },
    method:          { type: String, enum: ['Cash', 'UPI', 'Bank', 'Cheque', 'Credit Adjustment'], required: true },
    referenceNumber: { type: String, trim: true },
    paidAt:          { type: Date, default: Date.now },
    notes:           { type: String, trim: true },
    idempotencyKey:  { type: String, sparse: true, unique: true },
    createdBy:       { type: String, required: true },
  },
  { timestamps: true, collection: 'supplierpayments' }
);

SupplierPaymentSchema.index({ supplierId: 1, paidAt: -1 });
SupplierPaymentSchema.index({ tenantId: 1, paidAt: -1 });

export const SupplierPayment =
  mongoose.models['SupplierPayment'] ?? mongoose.model('SupplierPayment', SupplierPaymentSchema);
