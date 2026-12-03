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
  'sales:cancel',
  // Wholesale / Purchases
  'purchases:view',
  'purchases:create',
  'purchases:receive',
  'purchases:expenses',
  'purchases:rates:view',    // sensitive wholesale supplier rates
  // Farmers & Cultures
  'farmers:view',
  'farmers:create',
  'farmers:edit',
  'farmers:credit:manage',
  'cultures:manage',
  // Orders, Day Close & Harvest Drafts
  'orders:view',
  'orders:manage',
  'dayclose:submit',
  'dayclose:approve',
  'harvests:submit',
  'harvests:review',
  // Finance & Reports
  'finance:ledger:view',
  'finance:reports:view',
  'finance:profit:view',
  // Administration
  'staff:manage',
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
    'sales:view', 'sales:return', 'sales:cancel',
    'purchases:view', 'purchases:rates:view', 'purchases:expenses',
    'farmers:view', 'farmers:credit:manage', 'cultures:manage',
    'orders:view', 'dayclose:approve', 'harvests:review',
    'finance:ledger:view', 'finance:reports:view', 'finance:profit:view',
    'audit:view',
  ],
  [ROLES.INVENTORY_ADMIN]: [
    'products:view', 'products:create', 'products:edit', 'products:pricing:manage',
    'purchases:view', 'purchases:create', 'purchases:receive',
    'farmers:view', 'orders:view', 'orders:manage',
    'dayclose:submit', 'dayclose:approve', 'harvests:review',
  ],
  [ROLES.SALES_ADMIN]: [
    'products:view',
    'sales:view', 'sales:create', 'sales:discount:override', 'sales:return', 'sales:cancel',
    'farmers:view', 'farmers:create', 'farmers:edit', 'farmers:credit:manage', 'cultures:manage',
    'orders:view', 'orders:manage', 'dayclose:approve', 'harvests:review',
    'finance:ledger:view', 'finance:reports:view',
    'whatsapp:manage',
  ],
  [ROLES.OPERATIONS_ADMIN]: [
    'products:view', 'products:create', 'products:edit',
    'sales:view', 'sales:create', 'sales:return',
    'purchases:view', 'purchases:create', 'purchases:receive',
    'farmers:view', 'farmers:create', 'farmers:edit', 'farmers:credit:manage', 'cultures:manage',
    'orders:view', 'orders:manage', 'dayclose:submit', 'dayclose:approve',
    'harvests:submit', 'harvests:review',
    'finance:ledger:view', 'finance:reports:view',
    'staff:manage', 'whatsapp:manage',
  ],
  [ROLES.SHOP_MANAGER]: [
    'products:view', 'products:create', 'products:edit',
    'sales:view', 'sales:create', 'sales:return',
    'purchases:view', 'purchases:receive',
    'farmers:view', 'farmers:create', 'farmers:edit', 'farmers:credit:manage', 'cultures:manage',
    'orders:view', 'orders:manage', 'dayclose:submit', 'harvests:submit',
    'finance:ledger:view',
  ],
  [ROLES.BILLING_STAFF]: [
    'products:view',
    'sales:view', 'sales:create',
    'farmers:view', 'farmers:create', 'farmers:credit:manage', 'cultures:manage',
    'orders:view', 'dayclose:submit',
    'finance:ledger:view',
  ],
  [ROLES.STOCK_STAFF]: [
    'products:view',
    'purchases:view',
    'purchases:receive',
    'dayclose:submit',
    'orders:view',
  ],
  [ROLES.SUPPORT_ADMIN]: ['farmers:view', 'orders:view'],
  [ROLES.HR_ADMIN]: ['staff:manage'],
  [ROLES.TECHNICAL_ADMIN]: ['audit:view'],
};

export const ShopRole =
  mongoose.models['ShopRole'] ?? mongoose.model('ShopRole', RolePermissionSchema);
