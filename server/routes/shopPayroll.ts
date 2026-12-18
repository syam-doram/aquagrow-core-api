import express from 'express';
import {
  authenticate,
  requireErpAccess,
  requireFinancialAccess,
  requirePermission,
} from '../middleware/auth.js';
import { AdminUser as StaffUser } from '../models/adminUser.js';
import {
  SALARY_CALCULATION_POLICIES,
  ShopPayrollPayment,
  ShopPayrollRecord,
  ShopSalaryAdvance,
  ShopStaffSalaryProfile,
} from '../models/shopPayroll.js';
import {
  approvePayrollRecord,
  buildSalarySlipData,
  generateMonthlyPayroll,
  recordPayrollPayment,
  recordSalaryAdvance,
  upsertStaffSalaryProfile,
} from '../services/hrmsShopService.js';
import { sendErpError } from '../services/erpErrors.js';
import { fromPaise } from '../utils/money.js';
import { getIstMonthKey } from '../services/sequenceService.js';

const router = express.Router();
// Strict isolation: all payroll endpoints require ERP access AND financial role authorization.
router.use(authenticate, requireErpAccess, requireFinancialAccess);

// ── GET /profiles — staff salary profiles + policies ─────────────────────────
router.get('/profiles', requirePermission('payroll:view'), async (_req, res) => {
  try {
    const [profiles, staffUsers] = await Promise.all([
      ShopStaffSalaryProfile.find({ isActive: true }).sort({ staffName: 1 }).lean(),
      StaffUser.find({ role: { $nin: ['farmer', 'provider'] } })
        .select('-password')
        .sort({ name: 1 })
        .lean(),
    ]);
    res.json({
      policies: SALARY_CALCULATION_POLICIES,
      profiles,
      staffUsers,
    });
  } catch (e) {
    sendErpError(res, e, '[ShopPayroll] GET /profiles');
  }
});

// ── POST /profiles — configure staff salary structure & policy ───────────────
router.post('/profiles', requirePermission('payroll:manage'), async (req: any, res) => {
  try {
    const profile = await upsertStaffSalaryProfile({
      tenantId: req.user?.tenantId || 'shop',
      staffId: req.body?.staffId,
      monthlySalary: req.body?.monthlySalary,
      monthlySalaryPaise: req.body?.monthlySalaryPaise,
      effectiveFrom: req.body?.effectiveFrom,
      effectiveTo: req.body?.effectiveTo,
      salaryPolicy: req.body?.salaryPolicy,
      customMonthDays: req.body?.customMonthDays,
      standardDailyHours: req.body?.standardDailyHours,
      halfDayFactor: req.body?.halfDayFactor,
      weeklyHolidayPaid: req.body?.weeklyHolidayPaid,
      bankSummary: req.body?.bankSummary,
      notes: req.body?.notes,
      actedBy: req.user.id,
    });
    res.status(201).json({ profile });
  } catch (e) {
    sendErpError(res, e, '[ShopPayroll] POST /profiles');
  }
});

// ── GET /advances — list salary advances ─────────────────────────────────────
router.get('/advances', requirePermission('payroll:view'), async (req, res) => {
  try {
    const filter: any = {};
    if (req.query.staffId) filter.staffId = req.query.staffId;
    if (req.query.status && req.query.status !== 'all') filter.status = req.query.status;
    if (req.query.month) {
      filter.dateKey = { $regex: `^${String(req.query.month).trim().slice(0, 7)}` };
    }
    const advances = await ShopSalaryAdvance.find(filter).sort({ createdAt: -1 }).limit(200).lean();
    res.json({ advances });
  } catch (e) {
    sendErpError(res, e, '[ShopPayroll] GET /advances');
  }
});

// ── POST /advances — record salary advance ───────────────────────────────────
router.post('/advances', requirePermission('payroll:manage'), async (req: any, res) => {
  try {
    const result = await recordSalaryAdvance({
      tenantId: req.user?.tenantId || 'shop',
      staffId: req.body?.staffId,
      amount: req.body?.amount,
      amountPaise: req.body?.amountPaise,
      dateKey: req.body?.dateKey,
      paymentMethod: req.body?.paymentMethod,
      financialAccountId: req.body?.financialAccountId,
      referenceNumber: req.body?.referenceNumber,
      notes: req.body?.notes,
      idempotencyKey: req.body?.idempotencyKey || req.get('Idempotency-Key'),
      createdBy: req.user.id,
    });
    res.status(result._idempotent ? 200 : 201).json(result);
  } catch (e) {
    sendErpError(res, e, '[ShopPayroll] POST /advances');
  }
});

// ── GET / — list payroll records for month / filters ─────────────────────────
router.get('/', requirePermission('payroll:view'), async (req, res) => {
  try {
    const filter: any = {};
    const monthKey = req.query.month ? String(req.query.month).trim().slice(0, 7) : undefined;
    if (monthKey && monthKey !== 'all') filter.monthKey = monthKey;
    else if (!req.query.staffId && !req.query.status) filter.monthKey = getIstMonthKey();

    if (req.query.staffId) filter.staffId = req.query.staffId;
    if (req.query.status && req.query.status !== 'all') filter.status = req.query.status;

    const [records, recentPayments] = await Promise.all([
      ShopPayrollRecord.find(filter).sort({ monthKey: -1, staffName: 1 }).limit(200).lean(),
      ShopPayrollPayment.find(monthKey && monthKey !== 'all' ? { monthKey } : {})
        .sort({ paidAt: -1 })
        .limit(100)
        .lean(),
    ]);

    let totalAccruedPaise = 0;
    let totalPaidPaise = 0;
    let totalPendingPaise = 0;
    let totalAdvanceRecoveredPaise = 0;

    for (const r of records as any[]) {
      if (r.status === 'cancelled') continue;
      totalAccruedPaise += Number(r.netPayablePaise || 0);
      totalPaidPaise += Number(r.paidAmountPaise || 0);
      totalPendingPaise += Number(r.pendingBalancePaise || 0);
      totalAdvanceRecoveredPaise += Number(r.advanceDeductedPaise || 0);
    }

    res.json({
      monthKey: filter.monthKey || 'all',
      summary: {
        totalAccruedPaise,
        totalAccrued: fromPaise(totalAccruedPaise),
        totalPaidPaise,
        totalPaid: fromPaise(totalPaidPaise),
        totalPendingPaise,
        totalPending: fromPaise(totalPendingPaise),
        totalAdvanceRecoveredPaise,
        totalAdvanceRecovered: fromPaise(totalAdvanceRecoveredPaise),
      },
      records,
      payments: recentPayments,
    });
  } catch (e) {
    sendErpError(res, e, '[ShopPayroll] GET /');
  }
});

// ── POST /generate — generate monthly payroll (atomic advance lock + 409 dup) ──
router.post('/generate', requirePermission('payroll:manage'), async (req: any, res) => {
  try {
    const result = await generateMonthlyPayroll({
      tenantId: req.user?.tenantId || 'shop',
      staffId: req.body?.staffId,
      monthKey: req.body?.monthKey || getIstMonthKey(),
      bonus: req.body?.bonus,
      bonusPaise: req.body?.bonusPaise,
      incentives: req.body?.incentives,
      incentivesPaise: req.body?.incentivesPaise,
      otherDeductions: req.body?.otherDeductions,
      otherDeductionsPaise: req.body?.otherDeductionsPaise,
      recoverAdvanceIds: req.body?.recoverAdvanceIds,
      notes: req.body?.notes,
      idempotencyKey: req.body?.idempotencyKey || req.get('Idempotency-Key'),
      createdBy: req.user.id,
    });
    res.status(result._idempotent ? 200 : 201).json(result);
  } catch (e) {
    sendErpError(res, e, '[ShopPayroll] POST /generate');
  }
});

// ── PUT /:id/approve — approve draft payroll ─────────────────────────────────
router.put('/:id/approve', requirePermission('payroll:manage'), async (req: any, res) => {
  try {
    const payroll = await approvePayrollRecord({
      tenantId: req.user?.tenantId || 'shop',
      payrollId: req.params.id,
      approvedBy: req.user.id,
    });
    res.json({ payroll });
  } catch (e) {
    sendErpError(res, e, '[ShopPayroll] PUT /:id/approve');
  }
});

// ── POST /:id/payments — record full or partial salary payout ────────────────
router.post('/:id/payments', requirePermission('payroll:manage'), async (req: any, res) => {
  try {
    const result = await recordPayrollPayment({
      tenantId: req.user?.tenantId || 'shop',
      payrollId: req.params.id,
      amount: req.body?.amount,
      amountPaise: req.body?.amountPaise,
      paymentMethod: req.body?.paymentMethod,
      financialAccountId: req.body?.financialAccountId,
      dateKey: req.body?.dateKey,
      referenceNumber: req.body?.referenceNumber,
      notes: req.body?.notes,
      idempotencyKey: req.body?.idempotencyKey || req.get('Idempotency-Key'),
      createdBy: req.user.id,
    });
    res.status(result._idempotent ? 200 : 201).json(result);
  } catch (e) {
    sendErpError(res, e, '[ShopPayroll] POST /:id/payments');
  }
});

// ── GET /:id/slip — printable salary slip data ───────────────────────────────
router.get('/:id/slip', requirePermission('payroll:view'), async (req, res) => {
  try {
    const slip = await buildSalarySlipData(req.params.id);
    res.json(slip);
  } catch (e) {
    sendErpError(res, e, '[ShopPayroll] GET /:id/slip');
  }
});

export default router;
