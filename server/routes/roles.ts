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
import { ShopRole, ALL_SYSTEM_PERMISSIONS, DEFAULT_ROLE_PERMISSIONS } from '../models/role.js';
import { AdminUser } from '../models/adminUser.js';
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

// ── POST / — create custom role ───────────────────────────────────────────────
router.post('/', requireSuperAdmin, async (req: any, res) => {
  try {
    const { name, roleKey, description, permissions } = req.body;
    if (!name || !roleKey) return res.status(400).json({ error: 'name and roleKey are required' });

    const cleanPerms = permissions !== undefined ? sanitizePermissions(permissions) : [];
    if (permissions !== undefined && cleanPerms === null) {
      return res.status(400).json({ error: 'permissions must be an array of valid permission strings' });
    }

    const role = await ShopRole.create({
      name: String(name).trim(),
      roleKey: String(roleKey).trim(),
      description: description ? String(description).trim() : undefined,
      permissions: cleanPerms || [],
      isSystem: false,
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
    const { name, description, permissions, isActive } = req.body;
    const updates: Record<string, any> = {};
    if (name !== undefined) updates.name = String(name).trim();
    if (description !== undefined) updates.description = String(description).trim();
    if (isActive !== undefined) updates.isActive = Boolean(isActive);
    if (permissions !== undefined) {
      const cleanPerms = sanitizePermissions(permissions);
      if (cleanPerms === null) {
        return res.status(400).json({ error: 'permissions must be an array' });
      }
      updates.permissions = cleanPerms;
    }

    const role = await ShopRole.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );
    if (!role) return res.status(404).json({ error: 'Role not found' });

    invalidateRolePermissionCache();
    res.json(role);
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

// ── PUT /users/:id/roles — assign role to staff user ──────────────────────────
router.put('/users/:id/roles', requireSuperAdmin, async (req: any, res) => {
  try {
    const { role } = req.body;
    if (!role) return res.status(400).json({ error: 'Role is required' });
    if (!Object.values(ROLES).includes(role)) {
      return res.status(400).json({ error: 'Invalid role: ' + role });
    }

    const user = await AdminUser.findByIdAndUpdate(
      req.params.id,
      { $set: { role } },
      { new: true, runValidators: true }
    ).select('-password');
    if (!user) return res.status(404).json({ error: 'User not found' });

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'USER_ROLE_ASSIGN',
      userId: req.user.id,
      collection: 'staffusers',
      documentId: user._id,
      before: null,
      after: { userId: user._id, newRole: role },
    });

    res.json({ message: 'User role updated', user });
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
