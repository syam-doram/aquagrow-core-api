import express from 'express';
import { authLimiter, authenticate, requireAnyAdmin, requirePermission } from '../middleware/auth.js';
import {
  staffLogin,
  getStaffMe,
  createStaff,
  listStaff,
  getStaff,
  updateStaff,
  deactivateStaff,
  resetStaffPassword,
} from '../controllers/staffController.js';

const router = express.Router();

// Public: staff portal login (rate-limited)
router.post('/login', authLimiter, staffLogin);

// Authenticated: get own profile
router.get('/me', authenticate, getStaffMe);

// Admin CRUD — owner / admin with staff:manage permission
router.post('/',                   authenticate, requireAnyAdmin, requirePermission('staff:manage'), createStaff);
router.get('/',                    authenticate, requireAnyAdmin, requirePermission('staff:manage'), listStaff);
router.get('/:id',                 authenticate, requireAnyAdmin, requirePermission('staff:manage'), getStaff);
router.put('/:id',                 authenticate, requireAnyAdmin, requirePermission('staff:manage'), updateStaff);
router.delete('/:id',              authenticate, requireAnyAdmin, requirePermission('staff:manage'), deactivateStaff);
router.post('/:id/reset-password', authenticate, requireAnyAdmin, requirePermission('staff:manage'), resetStaffPassword);

export default router;
