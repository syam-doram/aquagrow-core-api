/**
 * Inventory Quarantine Model
 * Holds non-saleable returned goods (OPENED, DAMAGED, EXPIRED, BATCH_UNCERTAIN)
 * isolated from sellable FEFO inventory until Financial Admin writes off,
 * disposes, or settles a supplier claim.
 */
import mongoose from 'mongoose';

export const QUARANTINE_GRADES = [
  'OPENED',
  'DAMAGED',
  'EXPIRED',
  'BATCH_UNCERTAIN',
] as const;

export const QUARANTINE_STATUSES = [
  'QUARANTINED',
  'WRITTEN_OFF',
  'SUPPLIER_RETURNED',
] as const;

const InventoryQuarantineSchema = new mongoose.Schema(
  {
    tenantId: { type: String, default: 'shop', index: true },
    quarantineCode: { type: String, required: true, unique: true, trim: true }, // QRN-YYYYMMDD-XXXX
    saleReturnId: { type: mongoose.Schema.Types.ObjectId, ref: 'SaleReturn', required: true, index: true },
    returnNumber: { type: String, trim: true },
    invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice', required: true },
    invoiceNumber: { type: String, trim: true },
    farmerId: { type: String, index: true },
    cultureId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShopCulture' },
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true, index: true },
    productName: { type: String, required: true, trim: true },
    productCode: { type: String, trim: true },
    sourceBatchId: { type: mongoose.Schema.Types.ObjectId, ref: 'Batch' },
    batchNumber: { type: String, trim: true },
    mfgDateSnapshot: { type: Date },
    expiryDateSnapshot: { type: Date },
    quantity: { type: Number, required: true, min: 0.001 },
    baseQuantity: { type: Number, required: true, min: 0.001 },
    unit: { type: String, default: 'kg' },
    conditionGrade: { type: String, enum: QUARANTINE_GRADES, required: true },
    unitCostPaise: { type: Number, default: 0, min: 0 },
    totalCostLossPaise: { type: Number, default: 0, min: 0 },
    status: { type: String, enum: QUARANTINE_STATUSES, default: 'QUARANTINED', index: true },
    disposalMethod: { type: String, trim: true }, // e.g. SPOILAGE_WRITEOFF, EXPIRED_DISPOSAL, SUPPLIER_CLAIM
    dispositionNotes: { type: String, trim: true },
    disposedBy: { type: String },
    disposedByName: { type: String, trim: true },
    disposedAt: { type: Date },
    createdBy: { type: String, required: true },
  },
  { timestamps: true, collection: 'inventoryquarantines' }
);

InventoryQuarantineSchema.index({ status: 1, productId: 1, createdAt: -1 });

export const InventoryQuarantine =
  mongoose.models['InventoryQuarantine'] ??
  mongoose.model('InventoryQuarantine', InventoryQuarantineSchema);
