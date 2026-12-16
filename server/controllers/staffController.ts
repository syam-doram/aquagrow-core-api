import { AdminUser } from '../models/adminUser.js';
import bcrypt from 'bcryptjs';
import { ROLES } from '../constants/roles.js';
import { resolveRolePermissions } from '../middleware/auth.js';
import { signAccess, signRefresh, saveRefreshToken } from '../utils/auth.js';

// Helper to hash passwords
const hashPassword = async (plain: string) => {
  const salt = await bcrypt.genSalt(10);
  return bcrypt.hash(plain, salt);
};

const ELEVATED_ADMIN_ROLES = new Set<string>([
  ROLES.OWNER,
  ROLES.SUPER_ADMIN,
  ROLES.ADMIN,
  ROLES.FINANCE_ADMIN,
]);
const TOP_AUTHORITY_CALLERS = new Set<string>([ROLES.OWNER, ROLES.SUPER_ADMIN, ROLES.ADMIN]);

/** Staff login — returns JWT with staff role */
export const staffLogin = async (req: any, res: any) => {
  try {
    const { email, password } = req.body;
    if (!email || !password)
      return res.status(400).json({ error: 'email and password are required' });

    const user = await AdminUser.findOne({ email: email.toLowerCase().trim() });
    if (!user)
      return res.status(401).json({ error: 'Invalid credentials' });

    if (!user.active)
      return res.status(403).json({ error: 'Your account has been deactivated. Contact your manager.' });

    const passwordValid = await bcrypt.compare(password, user.password);
    if (!passwordValid)
      return res.status(401).json({ error: 'Invalid credentials' });

    // Only shop-level staff roles may use the staff portal
    const staffRoles = [ROLES.STOCK_STAFF, ROLES.BILLING_STAFF, ROLES.SHOP_MANAGER,
      ROLES.OWNER, ROLES.INVENTORY_ADMIN, ROLES.SALES_ADMIN, ROLES.FINANCE_ADMIN,
      ROLES.OPERATIONS_ADMIN, ROLES.SUPPORT_ADMIN, ROLES.HR_ADMIN, ROLES.TECHNICAL_ADMIN];
    if (!staffRoles.includes(user.role as any))
      return res.status(403).json({ error: 'Access denied for this portal' });

    const id = user._id.toString();
    const access = signAccess({ id, role: user.role, tenantId: user.tenantId, col: 'staff' });
    const refresh = signRefresh({ id, col: 'staff' });
    await saveRefreshToken(id, refresh);

    const { password: _, ...safeUser } = user.toObject();
    const resolvedPermissions = Array.from(await resolveRolePermissions(user.role, user.permissions));
    return res.json({
      user: { ...safeUser, permissions: resolvedPermissions },
      access_token: access,
      refresh_token: refresh,
    });
  } catch (e: any) {
    console.error('[staffLogin]', e);
    res.status(500).json({ error: 'Server error' });
  }
};

/** GET /api/staff/me — return current staff user from JWT */
export const getStaffMe = async (req: any, res: any) => {
  try {
    const user: any = await AdminUser.findById(req.user.id).select('-password').lean();
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (!user.active) return res.status(403).json({ error: 'Account deactivated' });
    const resolvedPermissions = Array.from(await resolveRolePermissions(user.role, user.permissions));
    res.json({ ...user, permissions: resolvedPermissions });
  } catch (e: any) {
    res.status(500).json({ error: 'Server error' });
  }
};

/** Create a new shop staff user – owner/admin only */
export const createStaff = async (req: any, res: any) => {
  try {
    const { name, email, password, role, tenantId, active } = req.body;
    if (!name || !email || !password || !role)
      return res.status(400).json({ error: 'name, email, password, role are required' });
    if (!Object.values(ROLES).includes(role as any))
      return res.status(400).json({ error: 'Invalid role: ' + role });
    if (ELEVATED_ADMIN_ROLES.has(role) && !TOP_AUTHORITY_CALLERS.has(req.user?.role)) {
      return res.status(403).json({ error: 'Only owner or super_admin can provision owner/financial admin roles' });
    }

    const existing = await AdminUser.findOne({ email: email.toLowerCase().trim() });
    if (existing) return res.status(409).json({ error: 'Email already in use' });

    const hashed = await hashPassword(password);
    const newUser = await AdminUser.create({
      name,
      email: email.toLowerCase().trim(),
      password: hashed,
      role,
      tenantId,
      active: active ?? true,
    });

    const { password: _, ...sanitized } = newUser.toObject();
    res.status(201).json(sanitized);
  } catch (e: any) {
    console.error('[createStaff]', e);
    res.status(500).json({ error: 'Server error' });
  }
};

/** List staff users */
export const listStaff = async (req: any, res: any) => {
  try {
    const filter: any = {};
    if (req.query.role) filter.role = req.query.role;
    if (req.query.tenantId) filter.tenantId = req.query.tenantId;
    const staff = await AdminUser.find(filter).select('-password').sort({ createdAt: -1 });
    res.json(staff);
  } catch (e: any) {
    console.error('[listStaff]', e);
    res.status(500).json({ error: 'Server error' });
  }
};

/** Get single staff */
export const getStaff = async (req: any, res: any) => {
  try {
    const user = await AdminUser.findById(req.params.id).select('-password');
    if (!user) return res.status(404).json({ error: 'Staff not found' });
    res.json(user);
  } catch (e: any) {
    res.status(500).json({ error: 'Server error' });
  }
};

/** Update staff */
export const updateStaff = async (req: any, res: any) => {
  try {
    const before = await AdminUser.findById(req.params.id);
    if (!before) return res.status(404).json({ error: 'Staff not found' });

    if (ELEVATED_ADMIN_ROLES.has(before.role) && !TOP_AUTHORITY_CALLERS.has(req.user?.role)) {
      return res.status(403).json({ error: 'Only owner or super_admin can modify owner or financial admin accounts' });
    }

    const { name, email, role, tenantId, active, password } = req.body;
    const updates: Record<string, any> = {};

    if (name !== undefined) {
      if (!String(name).trim()) return res.status(400).json({ error: 'name cannot be empty' });
      updates.name = String(name).trim();
    }
    if (email !== undefined) {
      const normalized = String(email).toLowerCase().trim();
      if (!normalized) return res.status(400).json({ error: 'email cannot be empty' });
      updates.email = normalized;
    }
    if (role !== undefined) {
      const allowedStaffModelRoles = [
        ROLES.OWNER, ROLES.STOCK_STAFF, ROLES.BILLING_STAFF, ROLES.SHOP_MANAGER,
        ROLES.INVENTORY_ADMIN, ROLES.SALES_ADMIN, ROLES.FINANCE_ADMIN,
        ROLES.OPERATIONS_ADMIN, ROLES.SUPPORT_ADMIN, ROLES.HR_ADMIN, ROLES.TECHNICAL_ADMIN,
        ROLES.SUPER_ADMIN,
      ];
      if (!allowedStaffModelRoles.includes(role)) {
        return res.status(400).json({ error: 'Invalid role: ' + role });
      }
      if (before._id.toString() === req.user?.id && role !== before.role && !TOP_AUTHORITY_CALLERS.has(req.user?.role)) {
        return res.status(403).json({ error: 'Cannot escalate or modify your own role' });
      }
      // Prevent privilege escalation to owner/super_admin/finance_admin from non-owner callers
      if (ELEVATED_ADMIN_ROLES.has(role) && !TOP_AUTHORITY_CALLERS.has(req.user?.role)) {
        return res.status(403).json({ error: 'Only owner or super_admin can assign this role' });
      }
      updates.role = role;
    }
    if (tenantId !== undefined) {
      updates.tenantId = tenantId ? String(tenantId).trim() : undefined;
    }
    if (active !== undefined) {
      updates.active = Boolean(active);
    }
    if (password !== undefined && String(password).length > 0) {
      if (String(password).length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters' });
      }
      updates.password = await hashPassword(String(password));
    }

    const after = await AdminUser.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    ).select('-password');
    res.json(after);
  } catch (e: any) {
    console.error('[updateStaff]', e);
    if (e.code === 11000) return res.status(409).json({ error: 'Email already in use' });
    res.status(500).json({ error: 'Server error' });
  }
};

/** Deactivate (soft-delete) staff */
export const deactivateStaff = async (req: any, res: any) => {
  try {
    const before = await AdminUser.findById(req.params.id);
    if (!before) return res.status(404).json({ error: 'Staff not found' });
    // Prevent deactivating self
    if (before._id.toString() === req.user.id)
      return res.status(400).json({ error: 'Cannot deactivate your own account' });
    const after = await AdminUser.findByIdAndUpdate(req.params.id, { active: false }, { new: true }).select('-password');
    res.json({ message: 'Staff deactivated', staff: after });
  } catch (e: any) {
    res.status(500).json({ error: 'Server error' });
  }
};

/** Reset staff password — owner only */
export const resetStaffPassword = async (req: any, res: any) => {
  try {
    const existing = await AdminUser.findById(req.params.id).select('role');
    if (!existing) return res.status(404).json({ error: 'Staff not found' });
    if (ELEVATED_ADMIN_ROLES.has(existing.role) && !TOP_AUTHORITY_CALLERS.has(req.user?.role)) {
      return res.status(403).json({ error: 'Only owner or super_admin can reset passwords for elevated admin accounts' });
    }
    const { newPassword } = req.body;
    if (!newPassword || newPassword.length < 6)
      return res.status(400).json({ error: 'New password must be at least 6 characters' });
    const hashed = await hashPassword(newPassword);
    const user = await AdminUser.findByIdAndUpdate(req.params.id, { password: hashed }, { new: true }).select('-password');
    if (!user) return res.status(404).json({ error: 'Staff not found' });
    res.json({ message: 'Password updated', staff: user });
  } catch (e: any) {
    res.status(500).json({ error: 'Server error' });
  }
};
