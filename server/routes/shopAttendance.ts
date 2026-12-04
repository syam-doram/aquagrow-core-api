import express from 'express';
import { authenticate, requireErpAccess, requirePermission } from '../middleware/auth.js';
import { ShopAttendance, ShopLeaveRequest } from '../models/shopAttendance.js';
import {
  correctStaffAttendance,
  createLeaveRequest,
  getMonthlyAttendanceSummary,
  markStaffAttendance,
  reviewLeaveRequest,
} from '../services/hrmsShopService.js';
import { sendErpError } from '../services/erpErrors.js';
import { getIstMonthBounds, getIstMonthKey } from '../services/sequenceService.js';

const router = express.Router();
router.use(authenticate, requireErpAccess);

// ── GET /summary — monthly IST calendar summary + staff counts ───────────────
router.get('/summary', requirePermission('attendance:view'), async (req, res) => {
  try {
    const summary = await getMonthlyAttendanceSummary(
      (req.query.month as string | undefined) || getIstMonthKey(),
      req.query.staffId as string | undefined
    );
    res.json(summary);
  } catch (e) {
    sendErpError(res, e, '[ShopAttendance] GET /summary');
  }
});

// ── GET / — paginated attendance log records ─────────────────────────────────
router.get('/', requirePermission('attendance:view'), async (req, res) => {
  try {
    const filter: any = {};
    if (req.query.month) {
      filter.monthKey = String(req.query.month).trim().slice(0, 7);
    } else if (req.query.dateKey) {
      filter.dateKey = String(req.query.dateKey).trim().slice(0, 10);
    } else if (req.query.from || req.query.to) {
      filter.dateKey = {};
      if (req.query.from) filter.dateKey.$gte = String(req.query.from).trim().slice(0, 10);
      if (req.query.to) filter.dateKey.$lte = String(req.query.to).trim().slice(0, 10);
    } else {
      filter.monthKey = getIstMonthKey();
    }

    if (req.query.staffId) filter.staffId = req.query.staffId;
    if (req.query.status && req.query.status !== 'all') filter.status = req.query.status;

    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit || '100'), 10) || 100));
    const skip = (page - 1) * limit;

    const [records, total] = await Promise.all([
      ShopAttendance.find(filter)
        .sort({ dateKey: -1, staffName: 1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      ShopAttendance.countDocuments(filter),
    ]);

    res.json({
      records,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (e) {
    sendErpError(res, e, '[ShopAttendance] GET /');
  }
});

// ── POST / — mark daily attendance (409 duplicate guard) ─────────────────────
router.post('/', requirePermission('attendance:manage'), async (req: any, res) => {
  try {
    const record = await markStaffAttendance({
      tenantId: req.user?.tenantId || 'shop',
      staffId: req.body?.staffId,
      dateKey: req.body?.dateKey,
      status: req.body?.status,
      checkInAt: req.body?.checkInAt,
      checkOutAt: req.body?.checkOutAt,
      workingHours: req.body?.workingHours,
      notes: req.body?.notes,
      markedBy: req.user.id,
    });
    res.status(201).json({ record });
  } catch (e) {
    sendErpError(res, e, '[ShopAttendance] POST /');
  }
});

// ── PUT /:id/correct — mandatory audit reason correction ─────────────────────
router.put('/:id/correct', requirePermission('attendance:manage'), async (req: any, res) => {
  try {
    const record = await correctStaffAttendance({
      tenantId: req.user?.tenantId || 'shop',
      attendanceId: req.params.id,
      status: req.body?.status,
      checkInAt: req.body?.checkInAt,
      checkOutAt: req.body?.checkOutAt,
      workingHours: req.body?.workingHours,
      notes: req.body?.notes,
      reason: req.body?.reason,
      correctedBy: req.user.id,
    });
    res.json({ record });
  } catch (e) {
    sendErpError(res, e, '[ShopAttendance] PUT /:id/correct');
  }
});

// ── GET /leaves — list leave requests ────────────────────────────────────────
router.get('/leaves', requirePermission('attendance:view'), async (req, res) => {
  try {
    const filter: any = {};
    if (req.query.staffId) filter.staffId = req.query.staffId;
    if (req.query.status && req.query.status !== 'all') filter.status = req.query.status;
    if (req.query.month) {
      const b = getIstMonthBounds(String(req.query.month));
      filter.fromDateKey = { $lte: b.to };
      filter.toDateKey = { $gte: b.from };
    }

    const leaves = await ShopLeaveRequest.find(filter).sort({ createdAt: -1 }).limit(200).lean();
    res.json({ leaves });
  } catch (e) {
    sendErpError(res, e, '[ShopAttendance] GET /leaves');
  }
});

// ── POST /leaves — create leave request ──────────────────────────────────────
router.post('/leaves', requirePermission('attendance:manage'), async (req: any, res) => {
  try {
    const leave = await createLeaveRequest({
      tenantId: req.user?.tenantId || 'shop',
      staffId: req.body?.staffId,
      fromDateKey: req.body?.fromDateKey,
      toDateKey: req.body?.toDateKey,
      leaveType: req.body?.leaveType,
      reason: req.body?.reason,
      createdBy: req.user.id,
    });
    res.status(201).json({ leave });
  } catch (e) {
    sendErpError(res, e, '[ShopAttendance] POST /leaves');
  }
});

// ── PUT /leaves/:id/review — approve or reject leave (syncs attendance) ──────
router.put('/leaves/:id/review', requirePermission('attendance:manage'), async (req: any, res) => {
  try {
    const approve =
      req.body?.approve === true || req.body?.action === 'approve' || req.body?.status === 'approved';
    const leave = await reviewLeaveRequest({
      tenantId: req.user?.tenantId || 'shop',
      leaveId: req.params.id,
      approve,
      reviewNotes: req.body?.reviewNotes || req.body?.reason,
      reviewedBy: req.user.id,
    });
    res.json({ leave });
  } catch (e) {
    sendErpError(res, e, '[ShopAttendance] PUT /leaves/:id/review');
  }
});

export default router;
