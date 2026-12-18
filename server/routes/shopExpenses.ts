import express from 'express';
import {
  authenticate,
  requireAnyPermission,
  requireErpAccess,
  requirePermission,
  resolveRolePermissions,
} from '../middleware/auth.js';
import { ShopGeneralExpense } from '../models/shopGeneralExpense.js';
import {
  approveGeneralExpense,
  buildGeneralExpenseReport,
  buildPrintableExpenseStatement,
  createExpenseCategory,
  createGeneralExpense,
  listExpenseCategories,
  recordGeneralExpensePayment,
  rejectGeneralExpense,
  reverseOrAdjustGeneralExpense,
} from '../services/expenseService.js';
import { sendErpError } from '../services/erpErrors.js';
import { getIstMonthBounds, parseIstDateRange } from '../services/sequenceService.js';

const router = express.Router();
router.use(authenticate, requireErpAccess);

// ── GET /categories ──────────────────────────────────────────────────────────
router.get(
  '/categories',
  requireAnyPermission('finance:expenses:manage', 'finance:reports:view', 'dayclose:view'),
  async (req: any, res) => {
    try {
      const categories = await listExpenseCategories(req.user?.tenantId || 'shop');
      res.json({ categories });
    } catch (e) {
      sendErpError(res, e, '[ShopExpenses] GET /categories');
    }
  }
);

// ── POST /categories ─────────────────────────────────────────────────────────
router.post('/categories', requirePermission('finance:expenses:manage'), async (req: any, res) => {
  try {
    const category = await createExpenseCategory({
      tenantId: req.user?.tenantId || 'shop',
      key: req.body?.key,
      label: req.body?.label,
      description: req.body?.description,
      createdBy: req.user.id,
    });
    res.status(201).json({ category });
  } catch (e) {
    sendErpError(res, e, '[ShopExpenses] POST /categories');
  }
});

// ── GET /reports/summary ─────────────────────────────────────────────────────
router.get(
  '/reports/summary',
  requireAnyPermission('finance:expenses:manage', 'finance:reports:view', 'dayclose:view'),
  async (req: any, res) => {
    try {
      const report = await buildGeneralExpenseReport({
        from: req.query.from as string | undefined,
        to: req.query.to as string | undefined,
        month: req.query.month as string | undefined,
        categoryKey: req.query.categoryKey as string | undefined,
      });
      res.json(report);
    } catch (e) {
      sendErpError(res, e, '[ShopExpenses] GET /reports/summary');
    }
  }
);

// ── GET /reports/statement — printable operating expense statement ───────────
router.get(
  '/reports/statement',
  requireAnyPermission('finance:expenses:manage', 'finance:reports:view'),
  async (req: any, res) => {
    try {
      const statement = await buildPrintableExpenseStatement({
        from: req.query.from as string | undefined,
        to: req.query.to as string | undefined,
        categoryKey: req.query.categoryKey as string | undefined,
      });
      res.json(statement);
    } catch (e) {
      sendErpError(res, e, '[ShopExpenses] GET /reports/statement');
    }
  }
);

// ── GET / — paginated general expenses list ──────────────────────────────────
router.get(
  '/',
  requireAnyPermission('finance:expenses:manage', 'finance:reports:view', 'dayclose:view'),
  async (req: any, res) => {
    try {
      const range = req.query.month
        ? (() => {
            const b = getIstMonthBounds(String(req.query.month));
            return { fromStr: b.from, toStr: b.to };
          })()
        : parseIstDateRange(
            req.query.from as string | undefined,
            req.query.to as string | undefined,
            60
          );

      const filter: any = {
        dateKey: { $gte: range.fromStr, $lte: range.toStr },
      };
      if (req.query.categoryKey) {
        filter.categoryKey = String(req.query.categoryKey).trim().toLowerCase();
      }
      if (req.query.approvalStatus && req.query.approvalStatus !== 'all') {
        filter.approvalStatus = String(req.query.approvalStatus).trim();
      }
      if (req.query.paymentMethod && req.query.paymentMethod !== 'all') {
        filter.paymentMethod = String(req.query.paymentMethod).trim();
      }
      const q = String(req.query.search || '').trim();
      if (q) {
        const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        filter.$or = [
          { expenseNumber: rx },
          { description: rx },
          { paidTo: rx },
          { categoryLabel: rx },
          { receiptReference: rx },
        ];
      }

      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit || '50'), 10) || 50));
      const skip = (page - 1) * limit;

      const [expenses, total] = await Promise.all([
        ShopGeneralExpense.find(filter)
          .sort({ dateKey: -1, createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        ShopGeneralExpense.countDocuments(filter),
      ]);

      res.json({
        from: range.fromStr,
        to: range.toStr,
        expenses,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      });
    } catch (e) {
      sendErpError(res, e, '[ShopExpenses] GET /');
    }
  }
);

// ── POST / — create general shop expense (pending or immediate approve) ──────
router.post(
  '/',
  requireAnyPermission('finance:expenses:manage', 'dayclose:create'),
  async (req: any, res) => {
    try {
      const perms =
        req.userPermissions || (await resolveRolePermissions(req.user?.role, req.user?.permissions));
      const canManageExpenses = perms.has('finance:expenses:manage');
      const result: any = await createGeneralExpense({
        tenantId: req.user?.tenantId || 'shop',
        expenseDate: req.body?.expenseDate || req.body?.dateKey,
        categoryKey: req.body?.categoryKey,
        description: req.body?.description,
        amount: req.body?.amount,
        amountPaise: req.body?.amountPaise,
        paymentMethod: req.body?.paymentMethod,
        financialAccountId: req.body?.financialAccountId,
        chequeCleared: Boolean(req.body?.chequeCleared),
        paymentStatus: req.body?.paymentStatus,
        paidAmount: req.body?.paidAmount,
        paidAmountPaise: req.body?.paidAmountPaise,
        paidTo: req.body?.paidTo,
        receiptReference: req.body?.receiptReference,
        notes: req.body?.notes,
        approveImmediately: canManageExpenses && Boolean(req.body?.approveImmediately),
        idempotencyKey: req.body?.idempotencyKey || req.get('Idempotency-Key'),
        createdBy: req.user.id,
        createdByName: req.user.name,
      });

      res.status(result._idempotent ? 200 : 201).json({
        expense: result.expense,
        _idempotent: Boolean(result._idempotent),
      });
    } catch (e) {
      sendErpError(res, e, '[ShopExpenses] POST /');
    }
  }
);

// ── POST /:id/pay — partial/full follow-up settlement of approved expense ─────
router.post('/:id/pay', requirePermission('finance:expenses:manage'), async (req: any, res) => {
  try {
    const result = await recordGeneralExpensePayment({
      tenantId: req.user?.tenantId || 'shop',
      expenseId: req.params.id,
      amount: req.body?.amount,
      amountPaise: req.body?.amountPaise,
      paymentMethod: req.body?.paymentMethod,
      financialAccountId: req.body?.financialAccountId,
      chequeCleared: Boolean(req.body?.chequeCleared),
      paymentDate: req.body?.paymentDate,
      referenceNumber: req.body?.referenceNumber,
      notes: req.body?.notes,
      idempotencyKey: req.body?.idempotencyKey || req.get('Idempotency-Key'),
      paidBy: req.user.id,
      paidByName: req.user.name,
    });
    res.json(result);
  } catch (e) {
    sendErpError(res, e, '[ShopExpenses] POST /:id/pay');
  }
});

// ── PUT /:id/approve ─────────────────────────────────────────────────────────
router.put('/:id/approve', requirePermission('finance:expenses:manage'), async (req: any, res) => {
  try {
    const expense = await approveGeneralExpense({
      tenantId: req.user?.tenantId || 'shop',
      expenseId: req.params.id,
      approvedBy: req.user.id,
      notes: req.body?.notes,
    });
    res.json({ expense });
  } catch (e) {
    sendErpError(res, e, '[ShopExpenses] PUT /:id/approve');
  }
});

// ── PUT /:id/reject ──────────────────────────────────────────────────────────
router.put('/:id/reject', requirePermission('finance:expenses:manage'), async (req: any, res) => {
  try {
    const expense = await rejectGeneralExpense({
      tenantId: req.user?.tenantId || 'shop',
      expenseId: req.params.id,
      rejectedBy: req.user.id,
      reason: req.body?.reason,
    });
    res.json({ expense });
  } catch (e) {
    sendErpError(res, e, '[ShopExpenses] PUT /:id/reject');
  }
});

// ── POST /:id/reverse — audited reversal & optional replacement entry ────────
router.post('/:id/reverse', requirePermission('finance:expenses:manage'), async (req: any, res) => {
  try {
    const result = await reverseOrAdjustGeneralExpense({
      tenantId: req.user?.tenantId || 'shop',
      expenseId: req.params.id,
      actedBy: req.user.id,
      actedByName: req.user.name,
      reason: req.body?.reason,
      replacement: req.body?.replacement,
    });
    res.json(result);
  } catch (e) {
    sendErpError(res, e, '[ShopExpenses] POST /:id/reverse');
  }
});

// ── DELETE /:id — explicitly disabled for financial audit integrity ──────────
router.delete('/:id', requirePermission('finance:expenses:manage'), (_req, res) => {
  res.status(405).json({
    error: 'Direct deletion of general expenses is disabled for accounting integrity. Use POST /:id/reverse with an audit reason.',
    code: 'EXPENSE_DELETE_DISABLED',
  });
});

export default router;
