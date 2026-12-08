import express from 'express';
import {
  authenticate,
  requireAnyAdmin,
  requireAnyPermission,
  requireFinancialAccess,
  requirePermission,
  resolveRolePermissions,
} from '../middleware/auth.js';
import { DiscountSettings } from '../models/discountSettings.js';
import { DiscountApprovalRequest } from '../models/discountApprovalRequest.js';
import { AuditLog, logAudit } from '../utils/auditLog.js';
import { isFinancialAuthorized } from '../utils/serializer.js';
import { sendErpError } from '../services/erpErrors.js';
import {
  buildDiscountHistoryReport,
  createDiscountApprovalRequest,
  getEffectiveDiscountSettings,
  resolveCallerDiscountLimits,
  serializeDiscountApproval,
  updateDiscountSettings,
} from '../services/discountService.js';

const router = express.Router();
router.use(authenticate);

// ── GET /my-limits — Non-confidential discount cap limits for billing Staff & Admin ──
router.get('/my-limits', requirePermission('sales:view'), async (req: any, res) => {
  try {
    const tenantId = req.user.tenantId || 'shop';
    const settings = await getEffectiveDiscountSettings(tenantId);
    const resolved = resolveCallerDiscountLimits(settings, req.user.id);
    const perms = req.userPermissions || (await resolveRolePermissions(req.user.role));
    const canOverride = Boolean(perms.has('sales:discount:override'));
    const financialAuthorized = isFinancialAuthorized(req.user?.role);

    res.json({
      discountEnabled: resolved.discountEnabled,
      canOverrideDiscount: canOverride,
      canOverrideBelowCost: canOverride && financialAuthorized,
      cashDiscountLimitPercent: resolved.cashDiscountLimitPercent,
      creditDiscountLimitPercent: resolved.creditDiscountLimitPercent,
      maxDiscountAmountPerInvoicePaise: resolved.maxDiscountAmountPerInvoicePaise,
      requireAdminApprovalAboveLimit: resolved.requireAdminApprovalAboveLimit,
      mandatoryDiscountReason: resolved.mandatoryDiscountReason,
      restrictedProductIds: resolved.restrictedProductIds,
      restrictedCategories: resolved.restrictedCategories,
      hasStaffOverride: resolved.hasStaffOverride,
    });
  } catch (err) {
    sendErpError(res, err, '[discounts my-limits GET]');
  }
});

// ── GET /settings — Admin views configured discount rules ─────────────────────
router.get('/settings', requireAnyAdmin, requirePermission('products:view'), async (req: any, res) => {
  try {
    const tenantId = req.user.tenantId || 'shop';
    const settings = await getEffectiveDiscountSettings(tenantId);
    res.json(settings);
  } catch (err) {
    sendErpError(res, err, '[discounts settings GET]');
  }
});

// ── PUT /settings — Authorized Owner / Financial Admin edits discount rules ───
router.put(
  '/settings',
  requireAnyAdmin,
  requireAnyPermission('products:pricing:manage', 'sales:discount:override', 'roles:manage'),
  requireFinancialAccess,
  async (req: any, res) => {
    try {
      const saved = await updateDiscountSettings({
        tenantId: req.user.tenantId || 'shop',
        body: req.body || {},
        userId: req.user.id,
        userName: req.user.name || req.user.email || req.user.id,
      });
      res.json(saved);
    } catch (err) {
      sendErpError(res, err, '[discounts settings PUT]');
    }
  }
);

// ── GET /settings/audit — Audit history of Discount Settings changes ──────────
router.get('/settings/audit', requireAnyAdmin, requirePermission('products:view'), async (req: any, res) => {
  try {
    const logs = await AuditLog.find({
      collection: 'discountsettings',
      action: 'DISCOUNT_SETTINGS_UPDATE',
    })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    res.json(logs);
  } catch (err) {
    sendErpError(res, err, '[discounts settings/audit GET]');
  }
});

// ── GET /approvals — Admin Approval Queue OR Staff's own requests ─────────────
router.get('/approvals', requirePermission('sales:view'), async (req: any, res) => {
  try {
    const isAdmin = Boolean(req.userPermissions?.has('sales:discount:override')) || isFinancialAuthorized(req.user?.role);
    const filter: any = {};
    if (!isAdmin && req.user?.userType !== 'admin') {
      filter.staffId = String(req.user.id);
    } else if (req.query.mine === 'true') {
      filter.staffId = String(req.user.id);
    }
    if (req.query.status && req.query.status !== 'all') {
      filter.status = String(req.query.status).toUpperCase();
    }

    const docs = await DiscountApprovalRequest.find(filter)
      .sort({ createdAt: -1 })
      .limit(Math.min(200, Number(req.query.limit) || 100));

    res.json(docs.map((d) => serializeDiscountApproval(d, req.user?.role)));
  } catch (err) {
    sendErpError(res, err, '[discounts approvals GET]');
  }
});

// ── GET /approvals/:id — Single approval request status (redacted for Staff) ─
router.get('/approvals/:id', requirePermission('sales:view'), async (req: any, res) => {
  try {
    const doc: any = await DiscountApprovalRequest.findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'Discount approval request not found' });

    const isOwnerOrQueueAdmin =
      isFinancialAuthorized(req.user?.role) || Boolean(req.userPermissions?.has('sales:discount:override'));
    if (!isOwnerOrQueueAdmin && String(doc.staffId) !== String(req.user.id)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    res.json(serializeDiscountApproval(doc, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[discounts approvals GET/:id]');
  }
});

// ── POST /approvals — Staff submits discount approval request linked to exact draft ─
router.post('/approvals', requirePermission('sales:create'), async (req: any, res) => {
  try {
    const {
      billingMode,
      customerType,
      farmerId,
      walkInCustomer,
      items,
      overallDiscount,
      discountReason,
      reason,
    } = req.body || {};

    const created = await createDiscountApprovalRequest({
      tenantId: req.user.tenantId || 'shop',
      userId: String(req.user.id),
      userName: req.user.name || req.user.email || String(req.user.id),
      userRole: req.user.role,
      billingMode: billingMode === 'credit' ? 'credit' : 'cash',
      customerType: customerType === 'walk_in' ? 'walk_in' : 'shop_farmer',
      farmerId,
      walkInCustomer,
      items,
      overallDiscount,
      discountReason: discountReason ?? reason,
    });
    res.status(201).json(created);
  } catch (err) {
    sendErpError(res, err, '[discounts approvals POST]');
  }
});

// ── POST /approvals/:id/approve — Authorized Admin approves request ───────────
router.post(
  '/approvals/:id/approve',
  requireAnyAdmin,
  requirePermission('sales:discount:override'),
  async (req: any, res) => {
    try {
      const doc: any = await DiscountApprovalRequest.findById(req.params.id);
      if (!doc) return res.status(404).json({ error: 'Discount approval request not found' });
      if (doc.status !== 'PENDING') {
        return res.status(409).json({
          error: `Discount request is already ${doc.status} and cannot be approved again.`,
          code: 'APPROVAL_NOT_PENDING',
        });
      }

      const needsFinancial =
        doc.belowCostWarning ||
        doc.hasMissingBatchCost ||
        doc.belowMinMarginWarning ||
        (Array.isArray(doc.exceededReasons) &&
          doc.exceededReasons.some((r: string) =>
            r === 'BELOW_COST_DISCOUNT_NOT_ALLOWED' ||
            r === 'MISSING_BATCH_COST_REQUIRES_APPROVAL' ||
            r === 'BELOW_MIN_PROFIT_MARGIN'
          ));
      if (needsFinancial && !isFinancialAuthorized(req.user?.role)) {
        return res.status(403).json({
          error: 'Below-cost, missing batch cost, or margin-protected discount approvals require Owner or Finance Admin authorization.',
          code: 'FINANCIAL_APPROVAL_REQUIRED',
        });
      }

      doc.status = 'APPROVED';
      doc.reviewedBy = req.user.id;
      doc.reviewedByName = req.user.name || req.user.email || req.user.id;
      doc.reviewedByRole = req.user.role;
      doc.reviewedAt = new Date();
      if (req.body?.reviewNotes) doc.reviewNotes = String(req.body.reviewNotes).trim();
      await doc.save();

      await logAudit({
        tenantId: req.user.tenantId || 'shop',
        action: 'DISCOUNT_APPROVAL_APPROVED',
        userId: req.user.id,
        collection: 'discountapprovalrequests',
        documentId: doc._id,
        before: { status: 'PENDING' },
        after: {
          status: 'APPROVED',
          requestNumber: doc.requestNumber,
          reviewedByName: doc.reviewedByName,
          reviewNotes: doc.reviewNotes,
        },
      });

      res.json(serializeDiscountApproval(doc, req.user?.role));
    } catch (err) {
      sendErpError(res, err, '[discounts approvals approve POST]');
    }
  }
);

// ── POST /approvals/:id/reject — Authorized Admin rejects request ─────────────
router.post(
  '/approvals/:id/reject',
  requireAnyAdmin,
  requirePermission('sales:discount:override'),
  async (req: any, res) => {
    try {
      const reason = String(req.body?.reason || req.body?.rejectionReason || '').trim();
      if (!reason) {
        return res.status(400).json({ error: 'Rejection reason is required.', code: 'REJECTION_REASON_REQUIRED' });
      }
      const doc: any = await DiscountApprovalRequest.findById(req.params.id);
      if (!doc) return res.status(404).json({ error: 'Discount approval request not found' });
      if (doc.status !== 'PENDING') {
        return res.status(409).json({
          error: `Discount request is already ${doc.status}.`,
          code: 'APPROVAL_NOT_PENDING',
        });
      }

      doc.status = 'REJECTED';
      doc.reviewedBy = req.user.id;
      doc.reviewedByName = req.user.name || req.user.email || req.user.id;
      doc.reviewedByRole = req.user.role;
      doc.reviewedAt = new Date();
      doc.rejectionReason = reason;
      await doc.save();

      await logAudit({
        tenantId: req.user.tenantId || 'shop',
        action: 'DISCOUNT_APPROVAL_REJECTED',
        userId: req.user.id,
        collection: 'discountapprovalrequests',
        documentId: doc._id,
        before: { status: 'PENDING' },
        after: { status: 'REJECTED', requestNumber: doc.requestNumber, rejectionReason: reason },
      });

      res.json(serializeDiscountApproval(doc, req.user?.role));
    } catch (err) {
      sendErpError(res, err, '[discounts approvals reject POST]');
    }
  }
);

// ── GET /history — Admin Discount History Analytics Report ────────────────────
router.get('/history', requireAnyAdmin, requirePermission('finance:reports:view'), async (req: any, res) => {
  try {
    const report = await buildDiscountHistoryReport({ query: req.query, userRole: req.user?.role });
    res.setHeader('X-Total-Count', String(report.total));
    res.json(report);
  } catch (err) {
    sendErpError(res, err, '[discounts history GET]');
  }
});

export default router;
