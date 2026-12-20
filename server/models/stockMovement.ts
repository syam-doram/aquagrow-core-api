// stockMovement.ts — Immutable inventory ledger entries across all stock changes
import mongoose from 'mongoose';

const StockMovementSchema = new mongoose.Schema(
  {
    tenantId:          { type: String, required: true, default: 'shop', index: true },
    productId:         { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true, index: true },
    batchId:           { type: mongoose.Schema.Types.ObjectId, ref: 'Batch', index: true },
    quantity:          { type: Number, required: true }, // change in baseStockUnit (+IN, -OUT)
    type:              { type: String, enum: ['IN', 'OUT'], required: true },
    reason: {
      type: String,
      enum: [
        'opening_stock',
        'purchase_receipt',
        'goods_receipt',
        'sale_invoice',
        'sale_cancel',
        'sale_return',
        'order_delivery',
        'dayclose_adjustment',
        'expiry_writeoff',
        'damage_writeoff',
        'quarantine_in',
        'sale_return_reversal',
        'audit_correction',
        'supplier_return',
        'consignment_settlement',
        'manual_adjustment',
      ],
      default: 'manual_adjustment',
    },
    referenceType:     { type: String, enum: ['GoodsReceipt', 'Receipt', 'Invoice', 'SaleReturn', 'InventoryQuarantine', 'SupplierReturn', 'ConsignmentSettlement', 'DayClose', 'ShopErpOrder', 'Batch', 'OpeningStock', 'Manual'] },
    referenceId:       { type: mongoose.Schema.Types.ObjectId },
    unit:              { type: String },
    balanceBefore:     { type: Number },
    balanceAfter:      { type: Number },
    batchBalanceAfter: { type: Number },
    unitCostPaise:     { type: Number, min: 0 },
    notes:             { type: String },
    idempotencyKey:    { type: String, sparse: true, unique: true },
    createdBy:         { type: String, required: true },
  },
  { timestamps: true, collection: 'stockmovements' }
);

StockMovementSchema.index({ productId: 1, createdAt: -1 });
StockMovementSchema.index({ batchId: 1, createdAt: -1 });
StockMovementSchema.index({ referenceId: 1, referenceType: 1 });

export const StockMovement =
  mongoose.models['StockMovement'] ?? mongoose.model('StockMovement', StockMovementSchema);
