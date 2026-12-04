// purchaseShipment.ts — Separate wholesale logistics/shipment tracking (never alters inventory)
// shipmentNumber format: SHIP-YYYYMMDD-XXXX
import mongoose from 'mongoose';

export const LOGISTICS_STAGES = [
  'awaiting_loading',
  'loaded_at_supplier',
  'dispatched',
  'arrived_at_shop',
  'unloaded',
  'grn_completed',
] as const;

export type LogisticsStage = typeof LOGISTICS_STAGES[number];

const ShipmentStatusEventSchema = new mongoose.Schema(
  {
    status:   { type: String, enum: LOGISTICS_STAGES, required: true },
    eventAt:  { type: Date, required: true, default: Date.now },
    updatedBy:{ type: String, required: true },
    notes:    { type: String, trim: true },
  },
  { _id: false }
);

const PurchaseShipmentSchema = new mongoose.Schema(
  {
    tenantId:                { type: String, default: 'shop', index: true },
    shipmentNumber:          { type: String, required: true },
    purchaseOrderId:         { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseOrder', required: true },
    supplierId:              { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier', required: true },
    logisticsStatus:         { type: String, enum: LOGISTICS_STAGES, default: 'awaiting_loading' },
    ownership:               { type: String, enum: ['own', 'hired'], default: 'hired' },
    vehicleType:             { type: String, enum: ['auto', 'mini_lorry', 'lorry', 'truck', 'pickup', 'other'], default: 'lorry' },
    vehicleNumber:           { type: String, trim: true },
    driverName:              { type: String, trim: true },
    driverPhone:             { type: String, trim: true },
    supplierLoadingLocation: { type: String, trim: true },
    shopUnloadingLocation:   { type: String, trim: true, default: 'Kakatiya Aqua Needs Main Godown' },
    loadingAt:               { type: Date },
    dispatchedAt:            { type: Date },
    arrivedAt:               { type: Date },
    unloadedAt:              { type: Date },
    grnCompletedAt:          { type: Date },
    linkedGrnIds:            [{ type: mongoose.Schema.Types.ObjectId, ref: 'GoodsReceipt' }],
    statusHistory:           [ShipmentStatusEventSchema],
    notes:                   { type: String, trim: true },
    createdBy:               { type: String, required: true },
    updatedBy:               { type: String },
  },
  { timestamps: true, collection: 'purchaseshipments', autoIndex: false }
);

PurchaseShipmentSchema.index({ purchaseOrderId: 1, createdAt: -1 });
PurchaseShipmentSchema.index({ shipmentNumber: 1 }, { unique: true });
PurchaseShipmentSchema.index({ logisticsStatus: 1, updatedAt: -1 });

export const PurchaseShipment =
  mongoose.models['PurchaseShipment'] ?? mongoose.model('PurchaseShipment', PurchaseShipmentSchema);
