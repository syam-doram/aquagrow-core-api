// shopExpenseCategory.ts — Configurable General Shop Expense Categories
import mongoose from 'mongoose';

export const DEFAULT_SHOP_EXPENSE_CATEGORIES = [
  { key: 'shop_rent', label: 'Shop Rent', description: 'Monthly premises & godown rent', isSystem: true },
  { key: 'electricity', label: 'Electricity', description: 'Shop electricity & generator power bills', isSystem: true },
  { key: 'staff_salaries', label: 'Staff Salaries', description: 'Direct salary expense recognition (keep distinct from Shop Payroll runs to avoid double counting)', isSystem: true },
  { key: 'internet_telephone', label: 'Internet & Telephone', description: 'Broadband, Wi-Fi, mobile & billing connectivity', isSystem: true },
  { key: 'internet', label: 'Internet', description: 'Legacy alias for Internet & Telephone', isSystem: true },
  { key: 'water', label: 'Water', description: 'Water supply & drinking utilities', isSystem: true },
  { key: 'office_expenses', label: 'Office Expenses', description: 'Thermal paper, stationery & billing consumables', isSystem: true },
  { key: 'office_supplies', label: 'Office Supplies', description: 'Legacy alias for Office Expenses', isSystem: true },
  { key: 'marketing', label: 'Marketing', description: 'Farmer meets, banners, printing & promotional expenses', isSystem: true },
  { key: 'repairs_maintenance', label: 'Repairs & Maintenance', description: 'Shop repairs, electrical, equipment & cleaning upkeep', isSystem: true },
  { key: 'maintenance', label: 'Maintenance', description: 'Legacy alias for Repairs & Maintenance', isSystem: true },
  { key: 'bank_charges', label: 'Bank Charges', description: 'NEFT/RTGS/cheque clearing & bank account fees', isSystem: true },
  { key: 'loan_interest', label: 'Loan Interest', description: 'Interest on working capital or business loans (principal excluded)', isSystem: true },
  { key: 'staff_related', label: 'Staff-Related Expenses', description: 'Tea, meals, uniforms & welfare (excludes Payroll)', isSystem: true },
  { key: 'other', label: 'Other Authorized Expenses', description: 'Other authorized shop operating expenses', isSystem: true },
  { key: 'miscellaneous', label: 'Miscellaneous Expenses', description: 'Legacy alias for Other Authorized Expenses', isSystem: true },
] as const;

const ShopExpenseCategorySchema = new mongoose.Schema(
  {
    tenantId:    { type: String, default: 'shop', index: true },
    key:         { type: String, required: true, trim: true, lowercase: true },
    label:       { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    isSystem:    { type: Boolean, default: false },
    isActive:    { type: Boolean, default: true },
    createdBy:   { type: String },
  },
  { timestamps: true, collection: 'shopexpensecategories', autoIndex: false }
);

ShopExpenseCategorySchema.index({ tenantId: 1, key: 1 }, { unique: true });

export const ShopExpenseCategory =
  mongoose.models['ShopExpenseCategory'] ?? mongoose.model('ShopExpenseCategory', ShopExpenseCategorySchema);
