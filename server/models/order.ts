// order.ts — Shop ERP Farmer Orders and Partial Deliveries
// Uses distinct model identity `ShopErpOrder` and distinct collection `shoperporders`
// so Mobile AquaShop `ShopOrder` (`shoporders` collection) never collides.
import mongoose from 'mongoose';

export type OrderStatus = 'Pending' | 'Confirmed' | 'Partially Delivered' | 'Delivered' | 'Cancelled';

const OrderItemSchema = new mongoose.Schema(
  {
    productId:         { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    productName:       { type: String, required: true },
    unit:              { type: String, default: 'kg' },
    orderedQuantity:   { type: Number, required: true, min: 0.001 },
    deliveredQuantity: { type: Number, default: 0, min: 0 },
    remainingQuantity: { type: Number, default: 0, min: 0 },
    batchId:           { type: mongoose.Schema.Types.ObjectId, ref: 'Batch' },
    rate:              { type: Number, required: true, min: 0 },
    ratePaise:         { type: Number, min: 0 },
    total:             { type: Number, required: true, min: 0 },
    totalPaise:        { type: Number, min: 0 },
  },
  { _id: true }
);

const DeliveryRecordSchema = new mongoose.Schema(
  {
    deliveryNumber: { type: String },
    deliveryDate:   { type: Date, default: Date.now },
    deliveredBy:    { type: String, required: true },
    idempotencyKey: { type: String },
    items: [
      {
        productId:        { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
        batchId:          { type: mongoose.Schema.Types.ObjectId, ref: 'Batch' },
        quantity:         { type: Number, required: true, min: 0.001 },
        batchAllocations: [{
          batchId:     { type: mongoose.Schema.Types.ObjectId, ref: 'Batch' },
          batchNumber: { type: String },
          quantity:    { type: Number },
        }],
      },
    ],
    notes: { type: String },
  },
  { _id: true, timestamps: true }
);

const OrderPaymentSchema = new mongoose.Schema(
  {
    amount:         { type: Number, required: true, min: 0 },
    amountPaise:    { type: Number, min: 0 },
    method:         { type: String, enum: ['Cash', 'UPI', 'Bank', 'Credit'], default: 'Cash' },
    date:           { type: Date, default: Date.now },
    idempotencyKey: { type: String },
    details:        { type: Map, of: String },
    createdBy:      { type: String, required: true },
  },
  { _id: true, timestamps: true }
);

const ShopErpOrderSchema = new mongoose.Schema(
  {
    tenantId:             { type: String, default: 'shop', index: true },
    orderId:              { type: String, unique: true, required: true }, // ORD-YYYYMMDD-XXXX
    farmerId:             { type: String, required: true, index: true },
    cultureId:            { type: mongoose.Schema.Types.ObjectId, ref: 'ShopCulture' },
    farmerName:           { type: String, required: true },
    farmerPhone:          { type: String },
    orderDate:            { type: Date, default: Date.now },
    expectedDeliveryDate: { type: Date },
    status: {
      type: String,
      enum: ['Pending', 'Confirmed', 'Partially Delivered', 'Delivered', 'Cancelled'],
      default: 'Pending',
    },
    items:               [OrderItemSchema],
    totalAmount:         { type: Number, required: true, min: 0 },
    totalAmountPaise:    { type: Number, min: 0 },
    advancePaid:         { type: Number, default: 0, min: 0 },
    advancePaidPaise:    { type: Number, default: 0, min: 0 },
    paymentBalance:      { type: Number, default: 0, min: 0 },
    paymentBalancePaise: { type: Number, default: 0, min: 0 },
    deliveries:          [DeliveryRecordSchema],
    payments:            [OrderPaymentSchema],
    notes:               { type: String },
    idempotencyKey:      { type: String, sparse: true, unique: true },
    createdBy:           { type: String, required: true },
  },
  { timestamps: true, collection: 'shoperporders' }
);

ShopErpOrderSchema.index({ farmerId: 1, status: 1 });
ShopErpOrderSchema.index({ orderDate: -1 });

export const ShopErpOrder =
  mongoose.models['ShopErpOrder'] ?? mongoose.model('ShopErpOrder', ShopErpOrderSchema);
