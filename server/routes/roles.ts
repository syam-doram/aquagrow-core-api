/**
 * Dynamic Roles & Permissions Route
 * Mounted at /api/shop/roles
 *
 * GET /api/shop/roles             — list configurable roles
 * POST /api/shop/roles            — create custom role (super_admin/owner)
 * PUT  /api/shop/roles/:id        — update role permissions (super_admin/owner)
 * GET  /api/shop/permissions      — list all available permission keys
 * PUT  /api/shop/users/:id/roles  — assign role to staff user
 */
import express from 'express';
import mongoose from 'mongoose';
import { ShopRole, ALL_SYSTEM_PERMISSIONS, DEFAULT_ROLE_PERMISSIONS } from '../models/role.js';
import { AdminUser } from '../models/adminUser.js';
import { AdminUser as CoreAdminUser, ADMIN_ROLES_ENUM } from '../db.js';
import { ROLES } from '../constants/roles.js';
import {
  authenticate,
  invalidateRolePermissionCache,
  requireAnyAdmin,
  requireSuperAdmin,
} from '../middleware/auth.js';
import { logAudit } from '../utils/auditLog.js';

const router = express.Router();
router.use(authenticate);

const VALID_PERMISSION_SET = new Set<string>(ALL_SYSTEM_PERMISSIONS);
const CANONICAL_ROLE_KEYS = new Set<string>(Object.values(ROLES));
const ADMIN_PORTAL_ROLES = new Set<string>(ADMIN_ROLES_ENUM as readonly string[]);
const FINANCIAL_ONLY_PERMISSIONS = new Set<string>([
  'products:rates:view',
  'purchases:rates:view',
  'purchases:expenses',
  'purchases:payments:verify',
  'purchases:payments:reverse',
  'buyers:finance:manage',
  'buyer_payments:verify',
  'buyer_payments:reject',
  'buyer_payments:allocate',
  'buyer_payments:reverse',
  'finance:profit:view',
  'finance:expenses:manage',
  'payroll:view',
  'payroll:manage',
]);
const NON_FINANCIAL_STAFF_KEYS = new Set<string>([
  ROLES.SHOP_MANAGER,
  ROLES.BILLING_STAFF,
  ROLES.STOCK_STAFF,
]);

function sanitizePermissions(input: unknown): string[] | null {
  if (!Array.isArray(input)) return null;
  const filtered = input
    .map(p => String(p).trim())
    .filter(p => VALID_PERMISSION_SET.has(p));
  return [...new Set(filtered)];
}

// ── GET / — list roles ────────────────────────────────────────────────────────
router.get('/', requireAnyAdmin, async (_req, res) => {
  try {
    let roles = await ShopRole.find().sort({ name: 1 });
    if (!roles.length) {
      const defaultRoles = [
        { name: 'Super Admin', roleKey: 'super_admin', isSystem: true, permissions: DEFAULT_ROLE_PERMISSIONS.super_admin },
        { name: 'Owner', roleKey: 'owner', isSystem: true, permissions: DEFAULT_ROLE_PERMISSIONS.owner },
        { name: 'Shop Admin', roleKey: 'shop_admin', isSystem: true, permissions: DEFAULT_ROLE_PERMISSIONS.shop_admin },
        { name: 'Accountant', roleKey: 'finance_admin', isSystem: true, permissions: DEFAULT_ROLE_PERMISSIONS.finance_admin },
        { name: 'Shop Manager', roleKey: 'shop_manager', isSystem: true, permissions: DEFAULT_ROLE_PERMISSIONS.shop_manager },
        { name: 'Billing Staff / Cashier', roleKey: 'billing_staff', isSystem: true, permissions: DEFAULT_ROLE_PERMISSIONS.billing_staff },
        { name: 'Stock Staff / Warehouse', roleKey: 'stock_staff', isSystem: true, permissions: DEFAULT_ROLE_PERMISSIONS.stock_staff },
      ];
      roles = await ShopRole.insertMany(defaultRoles);
    }
    res.json(roles);
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

// ── GET /permissions — list system permissions ────────────────────────────────
router.get('/permissions', requireAnyAdmin, async (_req, res) => {
  res.json({ permissions: ALL_SYSTEM_PERMISSIONS });
});

// ── GET /assignable-users — list StaffUser + AdminUser accounts for RBAC assignment ─
router.get('/assignable-users', requireSuperAdmin, async (_req, res) => {
  try {
    const [staffUsers, adminUsers] = await Promise.all([
      AdminUser.find().select('-password').sort({ name: 1 }).lean(),
      CoreAdminUser.find().select('-password').sort({ name: 1 }).lean(),
    ]);

    const users = [
      ...(staffUsers as any[]).map((u) => ({
        _id: u._id,
        name: u.name,
        email: u.email,
        phoneNumber: u.phoneNumber,
        role: u.role,
        active: u.active !== false,
        userType: 'staff' as const,
        collection: 'staffusers',
        permissions: u.permissions || [],
      })),
      ...(adminUsers as any[]).map((u) => ({
        _id: u._id,
        name: u.name,
        email: u.email,
        phoneNumber: u.phoneNumber,
        role: u.role,
        active: u.isActive !== false,
        userType: 'admin' as const,
        collection: 'adminusers',
        permissions: u.permissions || [],
      })),
    ];

    res.json({ users });
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

// ── GET /:id — role detail, permissions & assigned users ──────────────────────
router.get('/:id', requireSuperAdmin, async (req, res) => {
  try {
    const keyOrId = String(req.params.id || '').trim();
    const role: any = mongoose.Types.ObjectId.isValid(keyOrId)
      ? await ShopRole.findById(keyOrId).lean()
      : await ShopRole.findOne({ roleKey: keyOrId }).lean();
    if (!role) return res.status(404).json({ error: 'Role not found' });

    const [staffAssigned, adminAssigned] = await Promise.all([
      AdminUser.find({ role: role.roleKey }).select('name email role active').lean(),
      CoreAdminUser.find({ role: role.roleKey }).select('name email phoneNumber role isActive').lean(),
    ]);

    res.json({
      role,
      allPermissions: ALL_SYSTEM_PERMISSIONS,
      assignedUsers: [
        ...(staffAssigned as any[]).map((u) => ({ ...u, userType: 'staff' })),
        ...(adminAssigned as any[]).map((u) => ({ ...u, active: u.isActive, userType: 'admin' })),
      ],
    });
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

// ── POST / — create custom role ───────────────────────────────────────────────
router.post('/', requireSuperAdmin, async (req: any, res) => {
  try {
    const { name, roleKey, description, permissions } = req.body;
    if (!name || !roleKey) return res.status(400).json({ error: 'name and roleKey are required' });

    const cleanKey = String(roleKey).trim().toLowerCase();
    if (!/^[a-z][a-z0-9_]{2,31}$/.test(cleanKey)) {
      return res.status(400).json({
        error: 'roleKey must be 3-32 lowercase letters, numbers, or underscores starting with a letter',
        code: 'INVALID_ROLE_KEY',
      });
    }
    if (CANONICAL_ROLE_KEYS.has(cleanKey)) {
      return res.status(409).json({
        error: `Cannot overwrite canonical system roleKey: ${cleanKey}`,
        code: 'CANONICAL_ROLE_PROTECTED',
      });
    }

    const cleanPerms = permissions !== undefined ? sanitizePermissions(permissions) : [];
    if (permissions !== undefined && cleanPerms === null) {
      return res.status(400).json({ error: 'permissions must be an array of valid permission strings' });
    }

    // Reject unknown permission keys explicitly so privilege injections fail loudly
    if (Array.isArray(permissions)) {
      const unknown = permissions.map((p: any) => String(p).trim()).filter((p) => !VALID_PERMISSION_SET.has(p));
      if (unknown.length > 0) {
        return res.status(400).json({ error: `Unknown permissions: ${unknown.join(', ')}`, code: 'INVALID_PERMISSION' });
      }
    }

    const role = await ShopRole.create({
      name: String(name).trim(),
      roleKey: cleanKey,
      description: description ? String(description).trim() : undefined,
      permissions: cleanPerms || [],
      isSystem: false,
      isActive: true,
    });

    invalidateRolePermissionCache();

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'ROLE_CREATE',
      userId: req.user.id,
      collection: 'shoproles',
      documentId: role._id,
      before: null,
      after: role.toObject(),
    });

    res.status(201).json(role);
  } catch (e: any) {
    if (e.code === 11000) return res.status(409).json({ error: 'Role name or key already exists' });
    res.status(500).json({ error: 'Server error' });
  }
});

// ── PUT /:id — update role permissions ────────────────────────────────────────
router.put('/:id', requireSuperAdmin, async (req: any, res) => {
  try {
    const existing: any = await ShopRole.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Role not found' });

    const { name, description, permissions, isActive } = req.body;
    if (existing.isSystem && isActive === false) {
      return res.status(400).json({
        error: `Canonical system role '${existing.roleKey}' cannot be deactivated`,
        code: 'CANONICAL_ROLE_PROTECTED',
      });
    }

    const updates: Record<string, any> = {};
    if (name !== undefined && !existing.isSystem) updates.name = String(name).trim();
    if (description !== undefined) updates.description = String(description).trim();
    if (isActive !== undefined) updates.isActive = Boolean(isActive);
    if (permissions !== undefined) {
      if (Array.isArray(permissions)) {
        const unknown = permissions.map((p: any) => String(p).trim()).filter((p) => !VALID_PERMISSION_SET.has(p));
        if (unknown.length > 0) {
          return res.status(400).json({ error: `Unknown permissions: ${unknown.join(', ')}`, code: 'INVALID_PERMISSION' });
        }
      }
      const cleanPerms = sanitizePermissions(permissions);
      if (cleanPerms === null) {
        return res.status(400).json({ error: 'permissions must be an array' });
      }
      if (NON_FINANCIAL_STAFF_KEYS.has(existing.roleKey)) {
        const forbiddenFin = cleanPerms.filter((p) => FINANCIAL_ONLY_PERMISSIONS.has(p));
        if (forbiddenFin.length > 0) {
          return res.status(403).json({
            error: `Staff roles cannot receive financial permissions (${forbiddenFin.join(', ')}).`,
            code: 'FINANCIAL_PERMISSION_RESTRICTED',
          });
        }
      }
      updates.permissions = cleanPerms;
    }

    const before = existing.toObject();
    const role = await ShopRole.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );
    if (!role) return res.status(404).json({ error: 'Role not found' });

    invalidateRolePermissionCache();

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'ROLE_UPDATE',
      userId: req.user.id,
      collection: 'shoproles',
      documentId: role._id,
      before,
      after: role.toObject(),
    });

    res.json(role);
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

// ── PUT /users/:id/roles — assign role to staff or admin user ─────────────────
router.put('/users/:id/roles', requireSuperAdmin, async (req: any, res) => {
  try {
    const targetId = String(req.params.id || '');
    if (targetId === String(req.user?.id || '')) {
      return res.status(403).json({
        error: 'You cannot change your own role',
        code: 'SELF_ROLE_CHANGE_FORBIDDEN',
      });
    }

    const { role: rawRole, userType } = req.body;
    const role = String(rawRole || '').trim();
    if (!role) return res.status(400).json({ error: 'Role is required' });

    // Non-owner super_admins cannot assign owner or super_admin privilege
    if ((role === ROLES.OWNER || role === ROLES.SUPER_ADMIN) && req.user?.role !== ROLES.OWNER) {
      return res.status(403).json({
        error: 'Only the Shop Owner can assign owner or super_admin roles',
        code: 'OWNER_ESCALATION_FORBIDDEN',
      });
    }

    // Validate role against canonical ROLES or active ShopRole documents
    let isValidRole = CANONICAL_ROLE_KEYS.has(role);
    if (!isValidRole) {
      const dbRole = await ShopRole.findOne({ roleKey: role, isActive: true }).select('_id roleKey').lean();
      if (dbRole) isValidRole = true;
    }
    if (!isValidRole) {
      return res.status(400).json({ error: `Invalid or inactive role: ${role}`, code: 'INVALID_ROLE' });
    }

    let updatedUser: any = null;
    let targetCollection: 'staffusers' | 'adminusers' = 'staffusers';
    let previousRole: string | undefined;

    if (userType !== 'admin') {
      const existingStaff: any = await AdminUser.findById(targetId).select('-password');
      if (existingStaff) {
        if (
          (existingStaff.role === ROLES.OWNER || existingStaff.role === ROLES.SUPER_ADMIN) &&
          req.user?.role !== ROLES.OWNER
        ) {
          return res.status(403).json({
            error: 'Only the Shop Owner can modify an owner or super_admin account',
            code: 'OWNER_ESCALATION_FORBIDDEN',
          });
        }
        previousRole = existingStaff.role;
        existingStaff.role = role;
        await existingStaff.save();
        const obj = existingStaff.toObject();
        delete obj.password;
        updatedUser = { ...obj, userType: 'staff' };
      }
    }

    if (!updatedUser) {
      const existingAdmin: any = await CoreAdminUser.findById(targetId).select('-password');
      if (existingAdmin) {
        if (!ADMIN_PORTAL_ROLES.has(role)) {
          return res.status(400).json({
            error: `Admin portal accounts support canonical admin roles only (${[...ADMIN_PORTAL_ROLES].join(', ')}). Assign custom Shop ERP roles to shop staff users.`,
            code: 'UNSUPPORTED_ADMIN_ROLE',
          });
        }
        if (
          (existingAdmin.role === ROLES.OWNER || existingAdmin.role === ROLES.SUPER_ADMIN) &&
          req.user?.role !== ROLES.OWNER
        ) {
          return res.status(403).json({
            error: 'Only the Shop Owner can modify a super_admin account',
            code: 'OWNER_ESCALATION_FORBIDDEN',
          });
        }
        targetCollection = 'adminusers';
        previousRole = existingAdmin.role;
        existingAdmin.role = role;
        await existingAdmin.save();
        const obj = existingAdmin.toObject();
        delete obj.password;
        updatedUser = { ...obj, active: obj.isActive, userType: 'admin' };
      }
    }

    if (!updatedUser) return res.status(404).json({ error: 'User not found' });

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'USER_ROLE_ASSIGN',
      userId: req.user.id,
      collection: targetCollection,
      documentId: updatedUser._id,
      before: { role: previousRole },
      after: { userId: updatedUser._id, previousRole, newRole: role, userType: updatedUser.userType },
    });

    res.json({ message: 'User role updated', user: updatedUser });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Server error' });
  }
});

// ── PUT /users/:id/permissions — Owner assigns granular operational permissions to manager/staff ─
router.put('/users/:id/permissions', requireSuperAdmin, async (req: any, res) => {
  try {
    const targetId = String(req.params.id || '');
    const { permissions, userType } = req.body || {};
    if (!Array.isArray(permissions)) {
      return res.status(400).json({ error: 'permissions must be an array of valid permission strings' });
    }
    const unknown = permissions.map((p: any) => String(p).trim()).filter((p) => !VALID_PERMISSION_SET.has(p));
    if (unknown.length > 0) {
      return res.status(400).json({ error: `Unknown permissions: ${unknown.join(', ')}`, code: 'INVALID_PERMISSION' });
    }
    const cleanPerms = sanitizePermissions(permissions) || [];

    let updatedUser: any = null;
    let targetCollection: 'staffusers' | 'adminusers' = 'staffusers';
    let beforePerms: string[] = [];

    if (userType !== 'admin') {
      const existingStaff: any = await AdminUser.findById(targetId).select('-password');
      if (existingStaff) {
        if (NON_FINANCIAL_STAFF_KEYS.has(existingStaff.role)) {
          const forbiddenFin = cleanPerms.filter((p) => FINANCIAL_ONLY_PERMISSIONS.has(p));
          if (forbiddenFin.length > 0) {
            return res.status(403).json({
              error: `Staff accounts cannot be granted financial permissions (${forbiddenFin.join(', ')}).`,
              code: 'FINANCIAL_PERMISSION_RESTRICTED',
            });
          }
        }
        beforePerms = Array.isArray(existingStaff.permissions) ? [...existingStaff.permissions] : [];
        existingStaff.permissions = cleanPerms;
        await existingStaff.save();
        const obj = existingStaff.toObject();
        delete obj.password;
        updatedUser = { ...obj, userType: 'staff' };
      }
    }

    if (!updatedUser) {
      const existingAdmin: any = await CoreAdminUser.findById(targetId).select('-password');
      if (existingAdmin) {
        if (
          ![ROLES.OWNER, ROLES.SUPER_ADMIN, ROLES.ADMIN, ROLES.FINANCE_ADMIN].includes(existingAdmin.role)
        ) {
          const forbiddenFin = cleanPerms.filter((p) => FINANCIAL_ONLY_PERMISSIONS.has(p));
          if (forbiddenFin.length > 0) {
            return res.status(403).json({
              error: `Non-financial admin roles cannot be granted financial permissions (${forbiddenFin.join(', ')}).`,
              code: 'FINANCIAL_PERMISSION_RESTRICTED',
            });
          }
        }
        targetCollection = 'adminusers';
        beforePerms = Array.isArray(existingAdmin.permissions) ? [...existingAdmin.permissions] : [];
        existingAdmin.permissions = cleanPerms;
        await existingAdmin.save();
        const obj = existingAdmin.toObject();
        delete obj.password;
        updatedUser = { ...obj, active: obj.isActive, userType: 'admin' };
      }
    }

    if (!updatedUser) return res.status(404).json({ error: 'User not found' });

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'USER_PERMISSIONS_UPDATE',
      userId: req.user.id,
      collection: targetCollection,
      documentId: updatedUser._id,
      before: { permissions: beforePerms },
      after: { userId: updatedUser._id, permissions: cleanPerms, userType: updatedUser.userType },
    });

    res.json({ message: 'User permissions updated', user: updatedUser });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Server error' });
  }
});

export default router;
