export const ROLES = {
  // Admin / Owner roles
  OWNER: 'owner',
  SUPER_ADMIN: 'super_admin',
  ADMIN: 'admin',
  INVENTORY_ADMIN: 'inventory_admin',
  SALES_ADMIN: 'sales_admin',
  FINANCE_ADMIN: 'finance_admin',
  OPERATIONS_ADMIN: 'operations_admin',
  SUPPORT_ADMIN: 'support_admin',
  HR_ADMIN: 'hr_admin',
  TECHNICAL_ADMIN: 'technical_admin',

  // Shop staff roles
  STOCK_STAFF: 'stock_staff',
  BILLING_STAFF: 'billing_staff',
  SHOP_MANAGER: 'shop_manager',

  // External mobile roles (explicitly denied from Shop ERP)
  FARMER: 'farmer',
  PROVIDER: 'provider',
} as const;

export type Role = typeof ROLES[keyof typeof ROLES];

export const ADMIN_ROLES = new Set<string>([
  ROLES.OWNER,
  ROLES.SUPER_ADMIN,
  ROLES.ADMIN,
  ROLES.FINANCE_ADMIN,
  ROLES.OPERATIONS_ADMIN,
  ROLES.SALES_ADMIN,
  ROLES.SUPPORT_ADMIN,
  ROLES.INVENTORY_ADMIN,
  ROLES.TECHNICAL_ADMIN,
  ROLES.HR_ADMIN,
]);

export const SHOP_STAFF_ROLES = new Set<string>([
  ROLES.SHOP_MANAGER,
  ROLES.BILLING_STAFF,
  ROLES.STOCK_STAFF,
]);

export const ERP_ALLOWED_ROLES = new Set<string>([
  ...ADMIN_ROLES,
  ...SHOP_STAFF_ROLES,
]);

export const EXTERNAL_MOBILE_ROLES = new Set<string>([
  ROLES.FARMER,
  ROLES.PROVIDER,
]);

export const FINANCIAL_AUTHORIZED_ROLES = new Set<string>([
  ROLES.OWNER,
  ROLES.SUPER_ADMIN,
  ROLES.FINANCE_ADMIN,
  ROLES.ADMIN,
]);
