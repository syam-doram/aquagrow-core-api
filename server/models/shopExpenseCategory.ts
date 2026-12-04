// shopExpenseCategory.ts — Configurable General Shop Expense Categories
import mongoose from 'mongoose';

export const DEFAULT_SHOP_EXPENSE_CATEGORIES = [
  { key: 'shop_rent', label: 'Shop Rent', description: 'Monthly premises & godown rent', isSystem: true },
  { key: 'electricity', label: 'Electricity', description: 'Shop electricity & generator power bills', isSystem: true },
  { key: 'internet', label: 'Internet', description: 'Broadband, Wi-Fi & billing connectivity', isSystem: true },
  { key: 'water', label: 'Water', description: 'Water supply & drinking utilities', isSystem: true },
  { key: 'maintenance', label: 'Maintenance', description: 'Shop repairs, electrical & cleaning upkeep', isSystem: true },
  { key: 'office_supplies', label: 'Office Supplies', description: 'Thermal paper, stationery & billing consumables', isSystem: true },
  { key: 'staff_related', label: 'Staff-Related Expenses', description: 'Tea, meals, uniforms & welfare (excludes Payroll)', isSystem: true },
  { key: 'miscellaneous', label: 'Miscellaneous Expenses', description: 'Authorized incidental shop operating expenses', isSystem: true },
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
