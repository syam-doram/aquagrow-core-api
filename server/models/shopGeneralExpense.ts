// shopGeneralExpense.ts — General Operating Expenses (distinct from PurchaseExpense & Payroll)
// expenseNumber format: EXP-YYYYMMDD-XXXX
import mongoose from 'mongoose';

const GeneralExpensePaymentSchema = new mongoose.Schema(
  {
    paymentEntryId:       { type: String, required: true, trim: true },
    amountPaise:          { type: Number, required: true, min: 1 },
    amount:               { type: Number, required: true, min: 0.01 },
    paymentMethod:        { type: String, enum: ['Cash', 'UPI', 'Bank', 'Cheque'], required: true },
    financialAccountId:   { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialAccount' },
    financialAccountName: { type: String, trim: true },
    referenceNumber:      { type: String, trim: true },
    paidAt:               { type: Date, default: Date.now },
    dateKey:              { type: String, trim: true },
    paidBy:               { type: String, required: true },
    notes:                { type: String, trim: true },
    status:               { type: String, enum: ['POSTED', 'REVERSED'], default: 'POSTED' },
  },
  { _id: false }
);

const ExpenseAdjustmentEventSchema = new mongoose.Schema(
  {
    action:         { type: String, enum: ['approved', 'rejected', 'reversed', 'adjusted'], required: true },
    by:             { type: String, required: true },
    at:             { type: Date, required: true, default: Date.now },
    reason:         { type: String, trim: true },
    previousPaise:  { type: Number },
    newPaise:       { type: Number },
  },
  { _id: false }
);

const ShopGeneralExpenseSchema = new mongoose.Schema(
  {
    tenantId:              { type: String, default: 'shop', index: true },
    expenseNumber:         { type: String, required: true },
    dateKey:               { type: String, required: true }, // YYYY-MM-DD IST
    expenseDate:           { type: Date, required: true },
    categoryKey:           { type: String, required: true, trim: true, lowercase: true },
    categoryLabel:         { type: String, required: true, trim: true },
    description:           { type: String, required: true, trim: true },
    amountPaise:           { type: Number, required: true, min: 1 },
    amount:                { type: Number, required: true, min: 0.01 },
    paidAmountPaise:       { type: Number, default: 0, min: 0 },
    paidAmount:            { type: Number, default: 0, min: 0 },
    balancePaise:          { type: Number, default: 0, min: 0 },
    paymentMethod:         { type: String, enum: ['Cash', 'UPI', 'Bank', 'Cheque'], default: 'Cash' },
    paymentStatus:         { type: String, enum: ['paid', 'partial', 'unpaid'], default: 'paid' },
    financialAccountId:    { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialAccount' },
    financialAccountName:  { type: String, trim: true },
    expensePayments:       [GeneralExpensePaymentSchema],
    paidTo:                { type: String, required: true, trim: true },
    receiptReference:      { type: String, trim: true },
    notes:                 { type: String, trim: true },
    approvalStatus:        { type: String, enum: ['pending', 'approved', 'rejected', 'reversed'], default: 'pending' },
    createdBy:             { type: String, required: true },
    createdByName:         { type: String, trim: true },
    approvedBy:            { type: String },
    approvedAt:            { type: Date },
    rejectedBy:            { type: String },
    rejectedAt:            { type: Date },
    rejectionReason:       { type: String, trim: true },
    reversedBy:            { type: String },
    reversedAt:            { type: Date },
    reversalReason:        { type: String, trim: true },
    reversalOfExpenseId:   { type: mongoose.Schema.Types.ObjectId, ref: 'ShopGeneralExpense' },
    adjustmentOfExpenseId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShopGeneralExpense' },
    auditHistory:          [ExpenseAdjustmentEventSchema],
    idempotencyKey:        { type: String },
  },
  { timestamps: true, collection: 'shopgeneralexpenses', autoIndex: false }
);

ShopGeneralExpenseSchema.index({ expenseNumber: 1 }, { unique: true });
ShopGeneralExpenseSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });
ShopGeneralExpenseSchema.index({ tenantId: 1, dateKey: -1, approvalStatus: 1 });
ShopGeneralExpenseSchema.index({ categoryKey: 1, dateKey: -1 });

export const ShopGeneralExpense =
  mongoose.models['ShopGeneralExpense'] ?? mongoose.model('ShopGeneralExpense', ShopGeneralExpenseSchema);
