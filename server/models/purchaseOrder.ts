// purchaseOrder.ts — ERP purchase order (paise-canonical with dual rupee mirrors)
// poNumber format: PO-YYYYMMDD-XXXX
import mongoose from 'mongoose';

const PurchaseOrderItemSchema = new mongoose.Schema(
  {
    companyId:          { type: mongoose.Schema.Types.ObjectId, ref: 'CompanyMaster' },
    brandId:            { type: mongoose.Schema.Types.ObjectId, ref: 'CompanyMaster' },
    productId:          { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    productCode:        { type: String },
    productName:        { type: String },
    brandName:          { type: String },
    category:           { type: String },
    packageType:        { type: String, enum: ['Bag', 'Bottle', 'Packet', 'Box', 'Can', 'Piece'], default: 'Bag' },
    packSize:           { type: Number },
    measurementUnit:    { type: String },
    baseUnitsPerPackage:{ type: Number, default: 1 },
    unit:               { type: String },
    orderedPackages:    { type: Number, min: 0.001 },
    receivedPackages:   { type: Number, default: 0, min: 0 },
    orderedQty:         { type: Number, required: true, min: 0.001 },
    freeQty:            { type: Number, default: 0, min: 0 },
    schemeDescription:  { type: String },
    receivedQty:        { type: Number, default: 0, min: 0 },
    receivedFreeQty:    { type: Number, default: 0, min: 0 },
    missingQty:         { type: Number, default: 0, min: 0 },
    damagedQty:         { type: Number, default: 0, min: 0 },
    rejectedQty:        { type: Number, default: 0, min: 0 },
    rate:               { type: Number },
    ratePaise:          { type: Number, min: 0 },
    ratePerPackage:     { type: Number },
    ratePerPackagePaise:{ type: Number, min: 0 },
    taxBasis:           { type: String, enum: ['inclusive', 'exclusive'], default: 'exclusive' },
    discountPercent:    { type: Number, default: 0, min: 0, max: 100 },
    discountAmountPaise:{ type: Number, default: 0, min: 0 },
    taxableAmountPaise: { type: Number, default: 0, min: 0 },
    gstPercent:         { type: Number, default: 0, min: 0, max: 100 },
    gstAmountPaise:     { type: Number, default: 0, min: 0 },
    totalAmount:        { type: Number },
    totalAmountPaise:   { type: Number, min: 0 },
    batchNumber:        { type: String },
    manufactureDate:    { type: Date },
    expiryDate:         { type: Date },
    mrpPaise:           { type: Number, min: 0 },
  },
  { _id: true }
);

const PurchaseOrderSchema = new mongoose.Schema(
  {
    tenantId:                 { type: String, default: 'shop', index: true },
    poNumber:                 { type: String, unique: true, required: true },
    companyId:                { type: mongoose.Schema.Types.ObjectId, ref: 'CompanyMaster', index: true },
    companyName:              { type: String },
    companyDealId:            { type: mongoose.Schema.Types.ObjectId, ref: 'CompanyDeal' },
    supplierId:               { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier', required: true, index: true },
    supplierName:             { type: String, required: true },
    purchaseType:             { type: String, enum: ['owned', 'consignment'], default: 'owned' },
    paymentType:              { type: String, enum: ['cash', 'credit'], default: 'credit' },
    paymentTermsDays:         { type: Number, default: 0, min: 0 },
    paymentDueDate:           { type: Date },
    supplierInvoiceNumber:    { type: String },
    supplierInvoiceDate:      { type: Date },
    orderDate:                { type: Date, default: Date.now },
    expectedDeliveryDate:     { type: Date },
    dispatchedAt:             { type: Date },
    receivedDate:             { type: Date },
    logisticsStatus: {
      type: String,
      enum: ['awaiting_loading', 'loaded_at_supplier', 'dispatched', 'arrived_at_shop', 'unloaded', 'grn_completed'],
      default: 'awaiting_loading',
    },
    supplierLoadingLocation:  { type: String, trim: true },
    shopUnloadingLocation:    { type: String, trim: true },
    loadedAt:                 { type: Date },
    arrivedAt:                { type: Date },
    unloadedAt:               { type: Date },
    grnCompletedAt:           { type: Date },
    vehicleDetails: {
      ownership:     { type: String, enum: ['own', 'hired'] },
      vehicleType:   { type: String },
      vehicleNumber: { type: String, trim: true },
      driverName:    { type: String, trim: true },
      driverPhone:   { type: String, trim: true },
    },
    approvedBy:               { type: String },
    approvedAt:               { type: Date },
    orderedAt:                { type: Date },
    closedBy:                 { type: String },
    closedAt:                 { type: Date },
    cancelledBy:              { type: String },
    cancelledByName:          { type: String, trim: true },
    cancelledAt:              { type: Date },
    cancellationReason:       { type: String },
    cancellationExplanation:  { type: String, trim: true },
    sourcePoId:               { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseOrder' },
    sourcePoNumber:           { type: String, trim: true },
    sourceAction:             { type: String, enum: ['reorder', 'clone'] },
    updatedBy:                { type: String },
    createdBy:                { type: String, required: true },
    status: {
      type: String,
      enum: [
        'DRAFT',
        'APPROVED',
        'ORDERED',
        'DISPATCHED',
        'PARTIALLY_RECEIVED',
        'RECEIVED',
        'CLOSED',
        'CANCELLED',
        'draft',
        'sent',
        'partially_received',
        'received',
        'cancelled',
      ],
      default: 'DRAFT',
    },
    paymentStatus: {
      type: String,
      enum: ['unpaid', 'partial', 'paid'],
      default: 'unpaid',
    },
    items:                    [PurchaseOrderItemSchema],
    notes:                    { type: String },
    subtotalPaise:            { type: Number, default: 0, min: 0 },
    itemDiscountTotalPaise:   { type: Number, default: 0, min: 0 },
    orderDiscountPercent:     { type: Number, default: 0, min: 0, max: 100 },
    orderDiscountPaise:       { type: Number, default: 0, min: 0 },
    gstTotalPaise:            { type: Number, default: 0, min: 0 },
    allocatedExpenseTotalPaise:{ type: Number, default: 0, min: 0 },
    totalExpectedAmount:      { type: Number, default: 0 },
    totalExpectedAmountPaise: { type: Number, default: 0, min: 0 },
    totalReceivedAmount:      { type: Number, default: 0 },
    totalReceivedAmountPaise: { type: Number, default: 0, min: 0 },
    confirmedPayablePaise:    { type: Number, min: 0 },
    committedAmountPaise:     { type: Number, default: 0, min: 0 },
    supplierReimbursableExpensePaise: { type: Number, default: 0, min: 0 },
    totalLandedCostPaise:     { type: Number, default: 0, min: 0 },
    creditNoteAdjustedPaise:  { type: Number, default: 0, min: 0 },
    paidAmount:               { type: Number, default: 0 },
    paidAmountPaise:          { type: Number, default: 0, min: 0 },
    balancePaise:             { type: Number, default: 0, min: 0 },
    reconciliationStatus: {
      type: String,
      enum: ['Pending', 'Partially Received', 'Matched', 'Discrepancy', 'Completed', 'Not Applicable'],
      default: 'Pending',
    },
    hasUnresolvedDiscrepancies: { type: Boolean, default: false },
    idempotencyKey:           { type: String, sparse: true, unique: true },
  },
  { timestamps: true, collection: 'purchaseorders' }
);

PurchaseOrderSchema.index({ supplierId: 1, orderDate: -1 });
PurchaseOrderSchema.index({ companyId: 1, orderDate: -1 });
PurchaseOrderSchema.index({ status: 1, createdAt: -1 });

// Mandatory hard-delete safeguard: block direct Mongoose deletion if PO has any GRNs,
// batches, stock movements, invoices, expenses, payments, shipments, returns, or is non-DRAFT.
async function guardPurchaseOrderHardDelete(poIds: any[], poDocs: any[], session?: any) {
  if (!poIds.length) return;
  const nonDraft = poDocs.find((p) => !['DRAFT', 'draft'].includes(String(p?.status || '')));
  if (nonDraft) {
    const err: any = new Error(
      `Hard deletion blocked: Purchase Order ${nonDraft.poNumber || nonDraft._id} is in status ${nonDraft.status}. Use Cancel or Reversal workflow instead.`
    );
    err.statusCode = 409;
    err.code = 'PO_HARD_DELETE_FORBIDDEN';
    throw err;
  }

  const checkCount = async (modelName: string, filter: Record<string, any>) => {
    const M = mongoose.models[modelName];
    if (!M) return 0;
    const ready = mongoose.connection.readyState === 1 || Boolean((M.countDocuments as any)?.mock) || Boolean((M.find as any)?.mock);
    if (!ready) return 0;
    if (typeof M.countDocuments === 'function') {
      const q = M.countDocuments(filter);
      return Number(await (session && typeof q?.session === 'function' ? q.session(session) : q)) || 0;
    }
    return 0;
  };

  const grModel = mongoose.models['GoodsReceipt'];
  let grIds: any[] = [];
  if (grModel && (mongoose.connection.readyState === 1 || Boolean((grModel.find as any)?.mock))) {
    const q = grModel.find({ purchaseOrderId: { $in: poIds } });
    const grs: any[] = await (session && typeof q?.session === 'function' ? q.session(session) : q);
    grIds = grs.map((g) => g._id).filter(Boolean);
  }

  const [grCount, invCount, expCount, shipCount, payCount, retCount, batchCount, moveCount] = await Promise.all([
    checkCount('GoodsReceipt', { purchaseOrderId: { $in: poIds } }),
    checkCount('SupplierPurchaseInvoice', { purchaseOrderId: { $in: poIds } }),
    checkCount('PurchaseExpense', { purchaseOrderId: { $in: poIds } }),
    checkCount('PurchaseShipment', { purchaseOrderId: { $in: poIds } }),
    checkCount('SupplierPayment', {
      $or: [
        { purchaseOrderId: { $in: poIds } },
        { 'poAllocations.purchaseOrderId': { $in: poIds } },
        { 'requestedAllocations.purchaseOrderId': { $in: poIds } },
      ],
    }),
    checkCount('SupplierReturn', { purchaseOrderId: { $in: poIds } }),
    grIds.length > 0 ? checkCount('Batch', { goodsReceiptId: { $in: grIds } }) : Promise.resolve(0),
    grIds.length > 0 ? checkCount('StockMovement', { referenceType: 'GoodsReceipt', referenceId: { $in: grIds } }) : Promise.resolve(0),
  ]);

  if (grCount + invCount + expCount + shipCount + payCount + retCount + batchCount + moveCount > 0) {
    const err: any = new Error(
      'Hard deletion blocked: Purchase Order has dependent GRNs, batches, invoices, expenses, shipments, returns, or payments.'
    );
    err.statusCode = 409;
    err.code = 'PO_HAS_DEPENDENCIES';
    throw err;
  }
}

PurchaseOrderSchema.pre('deleteOne', { document: true, query: false }, async function (this: any) {
  const session = typeof this.$session === 'function' ? this.$session() : undefined;
  await guardPurchaseOrderHardDelete([this._id], [this], session);
});

PurchaseOrderSchema.pre(['deleteOne', 'deleteMany', 'findOneAndDelete'] as any, { query: true, document: false }, async function (this: any) {
  const M = this.model;
  const session = typeof this.getOptions === 'function' ? this.getOptions()?.session : undefined;
  const ready = mongoose.connection.readyState === 1 || Boolean((M.find as any)?.mock);
  if (!ready) return;
  const q = M.find(this.getFilter());
  const docs: any[] = await (session && typeof q?.session === 'function' ? q.session(session) : q);
  if (!docs.length) return;
  await guardPurchaseOrderHardDelete(docs.map((d) => d._id), docs, session);
});

export const PurchaseOrder =
  mongoose.models['PurchaseOrder'] ?? mongoose.model('PurchaseOrder', PurchaseOrderSchema);
