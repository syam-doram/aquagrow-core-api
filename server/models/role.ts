// role.ts — Dynamic Roles and Role-Based Permissions
import mongoose from 'mongoose';
import { ROLES } from '../constants/roles.js';

const RolePermissionSchema = new mongoose.Schema(
  {
    name:        { type: String, required: true, unique: true },
    roleKey:     { type: String, required: true, unique: true },
    description: { type: String },
    permissions: [{ type: String }],
    isSystem:    { type: Boolean, default: false },
    isActive:    { type: Boolean, default: true },
  },
  { timestamps: true, collection: 'shoproles' }
);

export const ALL_SYSTEM_PERMISSIONS = [
  // Products & Pricing
  'products:view',
  'products:create',
  'products:edit',
  'products:delete',
  'products:rates:view',     // sensitive purchase rate & landed cost
  'products:pricing:manage', // approve selling rates
  // Sales / Billing
  'sales:view',
  'sales:create',
  'sales:discount:override',
  'sales:return',
  'sales:return:request',
  'sales:return:approve',
  'sales:cancel',
  'inventory:quarantine:writeoff',
  // Wholesale / Purchases
  'purchases:view',
  'purchases:create',
  'purchases:receive',
  'purchases:expenses',
  'purchases:rates:view',    // sensitive wholesale supplier rates
  'purchases:logistics:manage', // vehicle, driver, loaded/arrived/unloaded shipment lifecycle
  'purchases:payments:submit',  // explicit permission allowing staff submission as PENDING_VERIFICATION only
  'purchases:payments:verify',  // financial admin verification & cheque clearance of supplier payments
  'purchases:payments:reverse', // financial admin audited supplier payment & GRN reversal
  // Farmers & Cultures
  'farmers:view',
  'farmers:create',
  'farmers:edit',
  'farmers:credit:manage',
  'farmers:advances:request',
  'farmers:advances:approve',
  'farmers:advances:reverse',
  'cultures:manage',
  // Orders, Day Close & Harvest Operations
  'orders:view',
  'orders:manage',
  'dayclose:submit',
  'dayclose:approve',
  'harvests:view',
  'harvests:create',
  'harvests:update',
  'harvests:submit',
  'harvests:assign',
  'harvests:review',
  'harvests:approve',
  'harvests:cancel',
  // Buyer Payments (Phase 4)
  'buyer_payments:view',
  'buyer_payments:create',
  'buyer_payments:verify',
  'buyer_payments:reject',
  'buyer_payments:allocate',
  'buyer_payments:reverse',
  // Buyers / Buyer Master
  'buyers:view',
  'buyers:create',
  'buyers:edit',
  'buyers:finance:manage',
  // Finance, Cash/Bank, Expenses & Reports
  'finance:ledger:view',
  'finance:reports:view',
  'finance:profit:view',
  'finance:expenses:manage',
  'finance:accounts:view',
  'finance:accounts:manage',
  'finance:transfers:manage',
  'finance:entries:manage',
  'dayclose:reopen',
  // Administration & Shop HRMS
  'staff:manage',
  'attendance:view',
  'attendance:manage',
  'payroll:view',
  'payroll:manage',
  'roles:manage',
  'audit:view',
  'whatsapp:manage',
] as const;

export type SystemPermission = typeof ALL_SYSTEM_PERMISSIONS[number];

/** Canonical default permissions used when ShopRole collection is unseeded or offline. */
export const DEFAULT_ROLE_PERMISSIONS: Record<string, string[]> = {
  [ROLES.SUPER_ADMIN]: [...ALL_SYSTEM_PERMISSIONS],
  [ROLES.ADMIN]:       [...ALL_SYSTEM_PERMISSIONS],
  [ROLES.OWNER]:       [...ALL_SYSTEM_PERMISSIONS],
  shop_admin:          ALL_SYSTEM_PERMISSIONS.filter(p => p !== 'roles:manage'),
  [ROLES.FINANCE_ADMIN]: [
    'products:view', 'products:rates:view', 'products:pricing:manage',
    'sales:view', 'sales:return', 'sales:return:request', 'sales:return:approve', 'sales:cancel',
    'inventory:quarantine:writeoff',
    'purchases:view', 'purchases:rates:view', 'purchases:expenses',
    'purchases:payments:submit', 'purchases:payments:verify', 'purchases:payments:reverse',
    'farmers:view', 'farmers:credit:manage', 'farmers:advances:request', 'farmers:advances:approve', 'farmers:advances:reverse', 'cultures:manage',
    'orders:view', 'dayclose:approve', 'harvests:view', 'harvests:review',
    'buyer_payments:view', 'buyer_payments:create', 'buyer_payments:verify',
    'buyer_payments:reject', 'buyer_payments:allocate', 'buyer_payments:reverse',
    'buyers:view', 'buyers:edit', 'buyers:finance:manage',
    'finance:ledger:view', 'finance:reports:view', 'finance:profit:view', 'finance:expenses:manage',
    'finance:accounts:view', 'finance:accounts:manage', 'finance:transfers:manage', 'finance:entries:manage',
    'dayclose:reopen',
    'attendance:view', 'payroll:view', 'payroll:manage',
    'audit:view',
  ],
  [ROLES.INVENTORY_ADMIN]: [
    'products:view', 'products:create', 'products:edit', 'products:pricing:manage',
    'purchases:view', 'purchases:create', 'purchases:receive', 'purchases:logistics:manage',
    'farmers:view', 'orders:view', 'orders:manage',
    'buyers:view',
    'dayclose:submit', 'dayclose:approve', 'harvests:view', 'harvests:review',
  ],
  [ROLES.SALES_ADMIN]: [
    'products:view',
    'sales:view', 'sales:create', 'sales:discount:override', 'sales:return', 'sales:return:request', 'sales:cancel',
    'farmers:view', 'farmers:create', 'farmers:edit', 'farmers:credit:manage', 'farmers:advances:request', 'cultures:manage',
    'orders:view', 'orders:manage', 'dayclose:approve', 'harvests:view', 'harvests:review',
    'buyer_payments:view', 'buyer_payments:create',
    'buyers:view', 'buyers:create', 'buyers:edit',
    'finance:ledger:view', 'finance:reports:view',
    'whatsapp:manage',
  ],
  [ROLES.OPERATIONS_ADMIN]: [
    'products:view', 'products:create', 'products:edit',
    'sales:view', 'sales:create', 'sales:return', 'sales:return:request',
    'purchases:view', 'purchases:create', 'purchases:receive', 'purchases:logistics:manage',
    'farmers:view', 'farmers:create', 'farmers:edit', 'farmers:credit:manage', 'farmers:advances:request', 'cultures:manage',
    'orders:view', 'orders:manage', 'dayclose:submit', 'dayclose:approve',
    'harvests:view', 'harvests:create', 'harvests:update', 'harvests:submit',
    'harvests:assign', 'harvests:review', 'harvests:approve', 'harvests:cancel',
    'buyer_payments:view', 'buyer_payments:create',
    'buyers:view', 'buyers:create', 'buyers:edit',
    'finance:ledger:view', 'finance:reports:view',
    'staff:manage', 'attendance:view', 'attendance:manage', 'whatsapp:manage',
  ],
  [ROLES.SHOP_MANAGER]: [
    'products:view', 'products:create', 'products:edit',
    'sales:view', 'sales:create', 'sales:return', 'sales:return:request',
    'purchases:view', 'purchases:receive', 'purchases:logistics:manage',
    'farmers:view', 'farmers:create', 'farmers:edit', 'farmers:credit:manage', 'farmers:advances:request', 'cultures:manage',
    'orders:view', 'orders:manage', 'dayclose:submit',
    'harvests:view', 'harvests:create', 'harvests:update', 'harvests:submit', 'harvests:assign',
    'buyer_payments:view', 'buyer_payments:create',
    'buyers:view',
    'finance:ledger:view', 'attendance:view',
  ],
  [ROLES.BILLING_STAFF]: [
    'products:view',
    'sales:view', 'sales:create', 'sales:return:request',
    'farmers:view', 'farmers:create', 'farmers:credit:manage', 'farmers:advances:request', 'cultures:manage',
    'orders:view', 'dayclose:submit',
    'harvests:view',
    'buyer_payments:view', 'buyer_payments:create',
    'buyers:view',
    'finance:ledger:view',
  ],
  [ROLES.STOCK_STAFF]: [
    'products:view',
    'purchases:view',
    'purchases:receive',
    'purchases:logistics:manage',
    'dayclose:submit',
    'harvests:view',
    'orders:view',
    'buyers:view',
  ],
  [ROLES.SUPPORT_ADMIN]: ['farmers:view', 'buyers:view', 'orders:view'],
  [ROLES.HR_ADMIN]: ['staff:manage', 'attendance:view', 'attendance:manage'],
  [ROLES.TECHNICAL_ADMIN]: ['audit:view'],
};

export const ShopRole =
  mongoose.models['ShopRole'] ?? mongoose.model('ShopRole', RolePermissionSchema);
