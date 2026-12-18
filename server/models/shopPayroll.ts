// shopPayroll.ts — Shop ERP Staff Salary Profiles, Advances, Payroll & Partial Salary Payments
import mongoose from 'mongoose';

export const SALARY_CALCULATION_POLICIES = [
  'actual_month_days',             // Monthly salary / actual days in calendar month (28/29/30/31)
  'working_days_excluding_holidays', // Monthly salary / (calendar days - weekly holidays in month)
  'fixed_30_days',                 // Explicitly configured 30-day denominator if owner chooses
  'custom_days',                   // Explicitly configured customMonthDays denominator
] as const;

export type SalaryCalculationPolicy = typeof SALARY_CALCULATION_POLICIES[number];

const ShopStaffSalaryProfileSchema = new mongoose.Schema(
  {
    tenantId:              { type: String, default: 'shop', index: true },
    staffId:               { type: mongoose.Schema.Types.ObjectId, ref: 'StaffUser', required: true },
    staffName:             { type: String, required: true, trim: true },
    staffRole:             { type: String, trim: true },
    monthlySalaryPaise:    { type: Number, required: true, min: 1 },
    monthlySalary:         { type: Number, required: true, min: 0.01 },
    effectiveFrom:         { type: String, required: true }, // YYYY-MM-DD (IST)
    effectiveTo:           { type: String },                 // optional end date
    salaryPolicy:          { type: String, enum: SALARY_CALCULATION_POLICIES, default: 'actual_month_days' },
    customMonthDays:       { type: Number, min: 1, max: 31 },
    standardDailyHours:    { type: Number, default: 8, min: 1, max: 24 },
    halfDayFactor:         { type: Number, default: 0.5, min: 0, max: 1 },
    weeklyHolidayPaid:     { type: Boolean, default: true },
    defaultUnmarkedAsAbsent:{ type: Boolean, default: false },
    bankSummary:           { type: String, trim: true }, // e.g., masked SBI ****4321 or UPI handle
    notes:                 { type: String, trim: true },
    isActive:              { type: Boolean, default: true },
    createdBy:             { type: String, required: true },
    updatedBy:             { type: String },
  },
  { timestamps: true, collection: 'shopsalaryprofiles', autoIndex: false }
);

ShopStaffSalaryProfileSchema.index({ staffId: 1, isActive: 1, effectiveFrom: -1 });

export const ShopStaffSalaryProfile =
  mongoose.models['ShopStaffSalaryProfile'] ?? mongoose.model('ShopStaffSalaryProfile', ShopStaffSalaryProfileSchema);

const ShopSalaryAdvanceSchema = new mongoose.Schema(
  {
    tenantId:           { type: String, default: 'shop', index: true },
    advanceNumber:      { type: String, required: true }, // ADV-YYYYMMDD-XXXX
    staffId:            { type: mongoose.Schema.Types.ObjectId, ref: 'StaffUser', required: true },
    staffName:          { type: String, required: true, trim: true },
    dateKey:            { type: String, required: true }, // YYYY-MM-DD (IST)
    advanceDate:        { type: Date, required: true, default: Date.now },
    amountPaise:        { type: Number, required: true, min: 1 },
    amount:             { type: Number, required: true, min: 0.01 },
    recoveredPaise:     { type: Number, default: 0, min: 0 },
    remainingPaise:     { type: Number, required: true, min: 0 },
    paymentMethod:      { type: String, enum: ['Cash', 'UPI', 'Bank', 'Cheque'], default: 'Cash' },
    financialAccountId:   { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialAccount' },
    financialAccountName: { type: String, trim: true },
    referenceNumber:    { type: String, trim: true },
    notes:              { type: String, trim: true },
    status:             { type: String, enum: ['pending_recovery', 'partially_recovered', 'recovered', 'cancelled'], default: 'pending_recovery' },
    recoveredInPayrolls:[{
      payrollId:  { type: mongoose.Schema.Types.ObjectId, ref: 'ShopPayrollRecord', required: true },
      monthKey:   { type: String, required: true },
      amountPaise:{ type: Number, required: true, min: 1 },
      deductedAt: { type: Date, required: true, default: Date.now },
    }],
    idempotencyKey:     { type: String },
    createdBy:          { type: String, required: true },
  },
  { timestamps: true, collection: 'shopsalaryadvances', autoIndex: false }
);

ShopSalaryAdvanceSchema.index({ advanceNumber: 1 }, { unique: true });
ShopSalaryAdvanceSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });
ShopSalaryAdvanceSchema.index({ staffId: 1, status: 1, dateKey: -1 });

export const ShopSalaryAdvance =
  mongoose.models['ShopSalaryAdvance'] ?? mongoose.model('ShopSalaryAdvance', ShopSalaryAdvanceSchema);

const ShopPayrollRecordSchema = new mongoose.Schema(
  {
    tenantId:              { type: String, default: 'shop', index: true },
    payrollNumber:         { type: String, required: true }, // PAY-YYYYMM-XXXX
    staffId:               { type: mongoose.Schema.Types.ObjectId, ref: 'StaffUser', required: true },
    staffName:             { type: String, required: true, trim: true },
    staffRole:             { type: String, trim: true },
    monthKey:              { type: String, required: true }, // YYYY-MM
    salaryProfileId:       { type: mongoose.Schema.Types.ObjectId, ref: 'ShopStaffSalaryProfile' },
    monthlySalaryPaise:    { type: Number, required: true, min: 0 },
    salaryPolicy:          { type: String, enum: SALARY_CALCULATION_POLICIES, required: true },
    calendarDaysInMonth:   { type: Number, required: true },
    denominatorDays:       { type: Number, required: true, min: 1 },
    presentDays:           { type: Number, default: 0, min: 0 },
    halfDays:              { type: Number, default: 0, min: 0 },
    paidLeaveDays:         { type: Number, default: 0, min: 0 },
    unpaidLeaveDays:       { type: Number, default: 0, min: 0 },
    absentDays:            { type: Number, default: 0, min: 0 },
    weeklyHolidayDays:     { type: Number, default: 0, min: 0 },
    payableDays:           { type: Number, required: true, min: 0 },
    baseEarnedPaise:       { type: Number, required: true, min: 0 },
    bonusPaise:            { type: Number, default: 0, min: 0 },
    incentivesPaise:       { type: Number, default: 0, min: 0 },
    otherDeductionsPaise:  { type: Number, default: 0, min: 0 },
    advanceDeductedPaise:  { type: Number, default: 0, min: 0 },
    grossCompensationPaise:{ type: Number, required: true, min: 0 }, // baseEarned + bonus + incentives - otherDeductions
    netPayablePaise:       { type: Number, required: true, min: 0 }, // max(0, grossCompensation - advanceDeducted)
    paidAmountPaise:       { type: Number, default: 0, min: 0 },
    pendingBalancePaise:   { type: Number, required: true, min: 0 },
    deductedAdvances:      [{
      advanceId:    { type: mongoose.Schema.Types.ObjectId, ref: 'ShopSalaryAdvance', required: true },
      advanceNumber:{ type: String },
      amountPaise:  { type: Number, required: true, min: 1 },
    }],
    status:                { type: String, enum: ['draft', 'approved', 'partially_paid', 'paid', 'cancelled'], default: 'draft' },
    notes:                 { type: String, trim: true },
    createdBy:             { type: String, required: true },
    approvedBy:            { type: String },
    approvedAt:            { type: Date },
    idempotencyKey:        { type: String },
  },
  { timestamps: true, collection: 'shoppayrollrecords', autoIndex: false }
);

ShopPayrollRecordSchema.index({ payrollNumber: 1 }, { unique: true });
ShopPayrollRecordSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });
ShopPayrollRecordSchema.index(
  { staffId: 1, monthKey: 1 },
  { unique: true, partialFilterExpression: { status: { $in: ['draft', 'approved', 'partially_paid', 'paid'] } } }
);
ShopPayrollRecordSchema.index({ monthKey: -1, status: 1 });

export const ShopPayrollRecord =
  mongoose.models['ShopPayrollRecord'] ?? mongoose.model('ShopPayrollRecord', ShopPayrollRecordSchema);

const ShopPayrollPaymentSchema = new mongoose.Schema(
  {
    tenantId:        { type: String, default: 'shop', index: true },
    paymentNumber:   { type: String, required: true }, // SPAYROLL-YYYYMMDD-XXXX
    payrollId:       { type: mongoose.Schema.Types.ObjectId, ref: 'ShopPayrollRecord', required: true },
    staffId:         { type: mongoose.Schema.Types.ObjectId, ref: 'StaffUser', required: true },
    staffName:       { type: String, required: true, trim: true },
    monthKey:        { type: String, required: true },
    dateKey:         { type: String, required: true }, // YYYY-MM-DD IST actual payout date
    paidAt:          { type: Date, required: true, default: Date.now },
    amountPaise:     { type: Number, required: true, min: 1 },
    amount:          { type: Number, required: true, min: 0.01 },
    paymentMethod:   { type: String, enum: ['Cash', 'UPI', 'Bank', 'Cheque'], default: 'Bank' },
    financialAccountId:   { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialAccount' },
    financialAccountName: { type: String, trim: true },
    referenceNumber: { type: String, trim: true },
    notes:           { type: String, trim: true },
    idempotencyKey:  { type: String },
    createdBy:       { type: String, required: true },
  },
  { timestamps: true, collection: 'shoppayrollpayments', autoIndex: false }
);

ShopPayrollPaymentSchema.index({ paymentNumber: 1 }, { unique: true });
ShopPayrollPaymentSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });
ShopPayrollPaymentSchema.index({ payrollId: 1, paidAt: -1 });
ShopPayrollPaymentSchema.index({ dateKey: -1, paymentMethod: 1 });

export const ShopPayrollPayment =
  mongoose.models['ShopPayrollPayment'] ?? mongoose.model('ShopPayrollPayment', ShopPayrollPaymentSchema);
