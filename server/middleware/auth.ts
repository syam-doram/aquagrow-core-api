import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import mongoose from 'mongoose';
import { verifyAccessToken } from '../utils/auth.js';
import { AdminUser as AdminUserMongo, Subscription as SubscriptionMongo, User as UserMongo } from '../db.js';
import { AdminUser as StaffUserMongo } from '../models/adminUser.js';
import { ShopRole, DEFAULT_ROLE_PERMISSIONS } from '../models/role.js';
import {
  ADMIN_ROLES as ADMIN_ROLE_SET,
  ERP_ALLOWED_ROLES,
  EXTERNAL_MOBILE_ROLES,
  FINANCIAL_AUTHORIZED_ROLES,
  SHOP_STAFF_ROLES as STAFF_ROLE_SET,
} from '../constants/roles.js';

export const ADMIN_ROLES = ADMIN_ROLE_SET;
export const SHOP_STAFF_ROLES = STAFF_ROLE_SET;
export const SHOP_ERP_ROLES = ERP_ALLOWED_ROLES;

export const isAdminRole = (role?: string): boolean => Boolean(role && ADMIN_ROLE_SET.has(role));
export const isShopStaffRole = (role?: string): boolean => Boolean(role && STAFF_ROLE_SET.has(role));
export const isErpRole = (role?: string): boolean => Boolean(role && ERP_ALLOWED_ROLES.has(role));

export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Too many attempts. Try again in 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

export const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  // Allow multi-terminal shop counters + Admin SPAs behind one shop NAT IP without spurious 429s
  max: 600,
  skip: () => process.env.NODE_ENV === 'test',
  message: { error: 'Rate limit exceeded.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// ── Short-lived cache for ShopRole permissions in DB ──────────────────────────
const rolePermCache = new Map<string, { perms: Set<string>; expiresAt: number; isErp?: boolean }>();
const CACHE_TTL_MS = 30 * 1000;

export function invalidateRolePermissionCache(): void {
  rolePermCache.clear();
}

export async function resolveRolePermissions(
  role?: string,
  extraPermissions?: string[],
): Promise<Set<string>> {
  const result = new Set<string>();
  if (!role || EXTERNAL_MOBILE_ROLES.has(role)) {
    return result;
  }

  // Fallback baseline from static role matrix
  for (const p of DEFAULT_ROLE_PERMISSIONS[role] ?? []) {
    result.add(p);
  }

  // Overlay ShopRole definition when MongoDB is connected or ShopRole.findOne is mocked
  if (mongoose.connection.readyState === 1 || Boolean((ShopRole.findOne as any)?.mock)) {
    const cached = rolePermCache.get(role);
    if (cached && cached.expiresAt > Date.now()) {
      result.clear();
      for (const p of cached.perms) result.add(p);
    } else {
      try {
        const lookupKey = role === 'admin' ? 'super_admin' : role;
        const dbRole = await ShopRole.findOne({ roleKey: lookupKey, isActive: true }).lean() as any;
        if (dbRole && Array.isArray(dbRole.permissions)) {
          const merged = new Set<string>(dbRole.permissions);
          // Preserve baseline permissions if existing seeded system role lacks newer Phase 1 keys
          if (dbRole.isSystem) {
            for (const p of DEFAULT_ROLE_PERMISSIONS[role] ?? []) {
              merged.add(p);
            }
          }
          rolePermCache.set(role, { perms: merged, expiresAt: Date.now() + CACHE_TTL_MS });
          result.clear();
          for (const p of merged) result.add(p);
        }
      } catch {
        // Fallback silently to DEFAULT_ROLE_PERMISSIONS if lookup fails
      }
    }
  }

  if (Array.isArray(extraPermissions)) {
    for (const p of extraPermissions) result.add(p);
  }

  return result;
}

/**
 * authenticate — validates HS256 JWT signature, expiry, issuer, and audience.
 * When database is connected, also verifies live account active status and syncs current role.
 */
export const authenticate = async (req: any, res: any, next: any) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing Authorization header' });
  }

  const rawToken = header.split(' ')[1];
  try {
    const payload: any = verifyAccessToken(rawToken);
    req.user = { ...payload };

    // Derive tenantId strictly from verified token claims (never trust req.body/req.query)
    if (payload.shopId) req.user.tenantId = payload.shopId;
    else if (payload.branchId) req.user.tenantId = payload.branchId;
    else if (payload.tenantId) req.user.tenantId = payload.tenantId;

    // Live account status check when database is online (or model findById is mocked in test suites)
    const dbOnline = mongoose.connection.readyState === 1;
    const canQueryStaff = dbOnline || Boolean((StaffUserMongo.findById as any)?.mock);
    const canQueryAdmin = dbOnline || Boolean((AdminUserMongo.findById as any)?.mock);

    if (payload.id && mongoose.Types.ObjectId.isValid(payload.id)) {
      if (payload.col === 'staff' && canQueryStaff) {
        const staff = await StaffUserMongo.findById(payload.id).select('active role name email tenantId permissions').lean() as any;
        if (!staff) {
          if (dbOnline) return res.status(403).json({ error: 'Staff account is deactivated or missing.' });
        } else {
          if (!staff.active) return res.status(403).json({ error: 'Staff account is deactivated or missing.' });
          req.user.role = staff.role;
          if (staff.name) req.user.name = staff.name;
          if (staff.email) req.user.email = staff.email;
          if (staff.tenantId) req.user.tenantId = staff.tenantId;
          req.user.permissions = staff.permissions;
        }
      } else if (payload.col === 'admin' && canQueryAdmin) {
        const admin = await AdminUserMongo.findById(payload.id).select('isActive role name email permissions').lean() as any;
        if (!admin) {
          if (dbOnline) return res.status(403).json({ error: 'Admin account is disabled or missing.' });
        } else {
          if (!admin.isActive) return res.status(403).json({ error: 'Admin account is disabled or missing.' });
          req.user.role = admin.role;
          if (admin.name) req.user.name = admin.name;
          if (admin.email) req.user.email = admin.email;
          req.user.permissions = admin.permissions;
        }
      } else if (payload.col === 'user' && dbOnline) {
        const mobileUser = await UserMongo.findById(payload.id).select('_id role').lean() as any;
        if (!mobileUser) {
          return res.status(401).json({ error: 'User account not found.' });
        }
        req.user.role = mobileUser.role;
      }
    }

    next();
  } catch (e: any) {
    if (e instanceof jwt.TokenExpiredError) {
      return res.status(401).json({ error: 'Token expired' });
    }
    return res.status(401).json({ error: 'Invalid token' });
  }
};

/** requireRole('finance_admin', 'super_admin') — exact role match */
export const requireRole = (...roles: string[]) => (req: any, res: any, next: any) => {
  if (!req.user || !roles.includes(req.user.role)) {
    return res.status(403).json({ error: 'Access denied. Required role: ' + roles.join(' | ') });
  }
  next();
};

/**
 * requireAnyAdmin — passes if the user has ANY admin-variant role (including owner).
 */
export const requireAnyAdmin = (req: any, res: any, next: any) => {
  if (!req.user || !isAdminRole(req.user.role)) {
    return res.status(403).json({ error: 'Admin access required.' });
  }
  next();
};

/**
 * requireSuperAdmin — passes only for super_admin, owner, or legacy admin.
 */
export const requireSuperAdmin = (req: any, res: any, next: any) => {
  if (!req.user || !['admin', 'super_admin', 'owner'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Super Admin access required.' });
  }
  next();
};

/**
 * requireOwner — passes only for owner.
 */
export const requireOwner = (req: any, res: any, next: any) => {
  if (!req.user || req.user.role !== 'owner') {
    return res.status(403).json({ error: 'Owner access required.' });
  }
  next();
};

async function checkCustomErpRole(req: any): Promise<boolean> {
  if (!req.user || !req.user.role || EXTERNAL_MOBILE_ROLES.has(req.user.role) || req.user.col === 'user') {
    return false;
  }
  if (isErpRole(req.user.role)) return true;
  if (mongoose.connection.readyState !== 1) return false;
  const cached = rolePermCache.get(req.user.role);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.perms.size > 0 || cached.isErp === true;
  }
  const dbRole = await ShopRole.findOne({ roleKey: req.user.role, isActive: true }).select('permissions').lean() as any;
  if (!dbRole) return false;
  const perms = new Set<string>(Array.isArray(dbRole.permissions) ? dbRole.permissions : []);
  rolePermCache.set(req.user.role, { perms, isErp: true, expiresAt: Date.now() + CACHE_TTL_MS } as any);
  return true;
}

/**
 * requireErpAccess — blocks external mobile users (farmer / provider) from ALL private Shop ERP routes.
 */
export const requireErpAccess = async (req: any, res: any, next: any) => {
  if (!await checkCustomErpRole(req)) {
    return res.status(403).json({ error: 'Shop ERP access required. Mobile farmer and provider accounts are not permitted.' });
  }
  next();
};

/**
 * requireFinancialAccess — restricts purchase rates, landed cost, supplier financials, and profit margins.
 */
export const requireFinancialAccess = (req: any, res: any, next: any) => {
  if (!req.user || !FINANCIAL_AUTHORIZED_ROLES.has(req.user.role)) {
    return res.status(403).json({ error: 'Access denied: financial authorization required.' });
  }
  next();
};

/**
 * requirePermission — enforces ShopRole granular permissions on Shop ERP routes.
 */
export const requirePermission = (...requiredPermissions: string[]) => async (req: any, res: any, next: any) => {
  if (!await checkCustomErpRole(req)) {
    return res.status(403).json({ error: 'Shop ERP access required.' });
  }

  const perms = await resolveRolePermissions(req.user.role, req.user.permissions);
  req.userPermissions = perms;

  const missing = requiredPermissions.filter(p => !perms.has(p));
  if (missing.length > 0) {
    return res.status(403).json({
      error: `Access denied. Missing required permission: ${missing.join(', ')}`,
    });
  }

  next();
};

/**
 * requireAnyPermission — passes if caller holds at least one of the listed Shop ERP permissions.
 */
export const requireAnyPermission = (...allowedPermissions: string[]) => async (req: any, res: any, next: any) => {
  if (!await checkCustomErpRole(req)) {
    return res.status(403).json({ error: 'Shop ERP access required.' });
  }

  const perms = await resolveRolePermissions(req.user.role, req.user.permissions);
  req.userPermissions = perms;

  const hasOne = allowedPermissions.some(p => perms.has(p));
  if (!hasOne) {
    return res.status(403).json({
      error: `Access denied. Requires one of: ${allowedPermissions.join(', ')}`,
    });
  }

  next();
};

export const requireSelf = (req: any, res: any, next: any) => {
  const id = req.params.userId || req.body?.userId;
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  if (req.user.id !== id && !isAdminRole(req.user.role)) {
    return res.status(403).json({ error: 'Cannot access another user data' });
  }
  next();
};

export const checkFeature = (feature: string) => async (req: any, res: any, next: any) => {
  const sub = await SubscriptionMongo.findOne({ userId: req.user.id });
  if (!sub || sub.status !== 'active' || !sub.features.includes(feature)) {
    return res.status(403).json({ error: 'Feature requires higher plan: ' + feature });
  }
  next();
};
