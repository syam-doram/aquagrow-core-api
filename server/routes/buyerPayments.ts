/**
 * Buyer Payments Route — Phase 4 Verified Money Transfer Tracking
 * Mounted at /api/shop/buyer-payments, /api/buyer-payments, and /api/v1/shop/buyer-payments
 *
 * Strictly scoped to recording, cheque clearance tracking, verification, allocation,
 * rejection, and auditable reversal of buyer money transfers.
 * Phase 4 Financial Boundaries: NEVER reduces ShopFarmer credit, NEVER creates LedgerEntry rows,
 * NEVER marks HarvestSettlement as settled, and NEVER closes ShopCulture.
 */
import express from 'express';
import {
  authenticate,
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission,
} from '../middleware/auth.js';
import { sendErpError } from '../services/erpErrors.js';
import {
  allocateVerifiedBuyerPaymentBalance,
  getBuyerPaymentDetail,
  getBuyerPaymentsDashboard,
  listBuyerPaymentReceivables,
  listBuyerPaymentsQuery,
  recordBuyerPayment,
  rejectBuyerPayment,
  reverseBuyerPayment,
  updateBuyerPaymentChequeStatus,
  verifyAndAllocateBuyerPayment,
} from '../services/buyerPaymentService.js';
import { serializeBuyerPayment } from '../utils/serializer.js';

const router = express.Router();
router.use(authenticate);

function actorFromReq(req: any) {
  return {
    actorId: String(req.user?.id || 'system'),
    actorName: String(req.user?.name || req.user?.fullName || req.user?.email || req.user?.id || 'System'),
    actorRole: req.user?.role ? String(req.user.role) : undefined,
  };
}

// ── GET /dashboard — receivables & verified money transfer KPIs ───────────────
router.get('/dashboard', requirePermission('buyer_payments:view'), async (req: any, res) => {
  try {
    const dashboard = await getBuyerPaymentsDashboard(req.user?.role);
    res.json(dashboard);
  } catch (err) {
    sendErpError(res, err, '[buyerPayments dashboard]');
  }
});

// ── GET /receivables — harvest buyer allocation receivables with due dates ────
router.get('/receivables', requirePermission('buyer_payments:view'), async (req: any, res) => {
  try {
    const items = await listBuyerPaymentReceivables({
      q: req.query.q ? String(req.query.q) : undefined,
      buyerId: req.query.buyerId ? String(req.query.buyerId) : undefined,
      farmerId: req.query.farmerId ? String(req.query.farmerId) : undefined,
      cultureId: req.query.cultureId ? String(req.query.cultureId) : undefined,
      harvestReference: req.query.harvestReference ? String(req.query.harvestReference) : undefined,
      paymentStatus: req.query.paymentStatus ? String(req.query.paymentStatus) : undefined,
      overdueOnly: req.query.overdueOnly === 'true',
      arrangement: req.query.arrangement ? String(req.query.arrangement) : undefined,
      userRole: req.user?.role,
    });
    res.json({ items, total: items.length });
  } catch (err) {
    sendErpError(res, err, '[buyerPayments receivables]');
  }
});

// ── GET / — paginated buyer payment transactions with filters ─────────────────
router.get('/', requirePermission('buyer_payments:view'), async (req: any, res) => {
  try {
    const result = await listBuyerPaymentsQuery({
      q: req.query.q ? String(req.query.q) : undefined,
      buyerId: req.query.buyerId ? String(req.query.buyerId) : undefined,
      farmerId: req.query.farmerId ? String(req.query.farmerId) : undefined,
      cultureId: req.query.cultureId ? String(req.query.cultureId) : undefined,
      harvestReference: req.query.harvestReference ? String(req.query.harvestReference) : undefined,
      from: req.query.from ? String(req.query.from) : undefined,
      to: req.query.to ? String(req.query.to) : undefined,
      method: req.query.method ? String(req.query.method) : undefined,
      receivingParty: req.query.receivingParty ? String(req.query.receivingParty) : undefined,
      verificationStatus: req.query.verificationStatus ? String(req.query.verificationStatus) : undefined,
      hasUnallocated: req.query.hasUnallocated === 'true',
      page: req.query.page ? Number(req.query.page) : 1,
      limit: req.query.limit ? Number(req.query.limit) : 50,
      userRole: req.user?.role,
    });
    res.json(result);
  } catch (err) {
    sendErpError(res, err, '[buyerPayments list]');
  }
});

// ── GET /:id — single buyer payment transaction + audit trail ─────────────────
router.get('/:id', requirePermission('buyer_payments:view'), async (req: any, res) => {
  try {
    const detail = await getBuyerPaymentDetail(req.params.id, req.user?.role);
    res.json(detail);
  } catch (err) {
    sendErpError(res, err, '[buyerPayments detail]');
  }
});

// ── POST / — record buyer payment or advance (starts PENDING_VERIFICATION) ────
router.post('/', requirePermission('buyer_payments:create'), async (req: any, res) => {
  try {
    const actor = actorFromReq(req);
    const idempotencyKey =
      req.body?.idempotencyKey ||
      (req.headers['idempotency-key'] ? String(req.headers['idempotency-key']) : undefined);

    const result = await recordBuyerPayment({
      tenantId: req.user?.tenantId || 'shop',
      buyerId: req.body?.buyerId,
      externalBuyerName: req.body?.externalBuyerName,
      externalBuyerMobile: req.body?.externalBuyerMobile,
      externalBuyerCompany: req.body?.externalBuyerCompany,
      externalBuyerLocation: req.body?.externalBuyerLocation,
      payerAccountRef: req.body?.payerAccountRef,
      receivingParty: req.body?.receivingParty,
      receivingAccountRef: req.body?.receivingAccountRef,
      farmerId: req.body?.farmerId,
      externalFarmerId: req.body?.externalFarmerId,
      paymentDate: req.body?.paymentDate,
      amount: req.body?.amount,
      amountPaise: req.body?.amountPaise,
      method: req.body?.method,
      utrReference: req.body?.utrReference,
      chequeNumber: req.body?.chequeNumber,
      chequeDate: req.body?.chequeDate,
      chequeBankName: req.body?.chequeBankName,
      chequeClearanceStatus: req.body?.chequeClearanceStatus,
      proofEvidence: req.body?.proofEvidence,
      notes: req.body?.notes,
      requestedAllocations: req.body?.requestedAllocations,
      idempotencyKey,
      ...actor,
    });

    res.status(result._idempotent ? 200 : 201).json({
      payment: serializeBuyerPayment(result.payment, req.user?.role),
      _idempotent: result._idempotent,
    });
  } catch (err) {
    sendErpError(res, err, '[buyerPayments create]');
  }
});

// ── PUT /:id/cheque-status — update cheque clearance prior to verification ────
router.put(
  '/:id/cheque-status',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('buyer_payments:verify'),
  async (req: any, res) => {
    try {
      const actor = actorFromReq(req);
      const updated = await updateBuyerPaymentChequeStatus({
        paymentId: req.params.id,
        chequeClearanceStatus: req.body?.chequeClearanceStatus,
        chequeClearedAt: req.body?.chequeClearedAt,
        chequeBounceReason: req.body?.chequeBounceReason,
        ...actor,
      });
      res.json({ payment: serializeBuyerPayment(updated, req.user?.role) });
    } catch (err) {
      sendErpError(res, err, '[buyerPayments cheque-status]');
    }
  }
);

// ── POST /:id/verify — verify receipt with evidence & allocate transactionally ─
router.post(
  '/:id/verify',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('buyer_payments:verify'),
  async (req: any, res) => {
    try {
      const actor = actorFromReq(req);
      const verified = await verifyAndAllocateBuyerPayment({
        paymentId: req.params.id,
        proofEvidence: req.body?.proofEvidence,
        allocations: req.body?.allocations,
        verificationNotes: req.body?.verificationNotes,
        ...actor,
      });
      res.json({ payment: serializeBuyerPayment(verified, req.user?.role) });
    } catch (err) {
      sendErpError(res, err, '[buyerPayments verify]');
    }
  }
);

// ── POST /:id/allocate — allocate unallocated balance of a VERIFIED payment ───
router.post(
  '/:id/allocate',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('buyer_payments:allocate'),
  async (req: any, res) => {
    try {
      const actor = actorFromReq(req);
      const allocated = await allocateVerifiedBuyerPaymentBalance({
        paymentId: req.params.id,
        allocations: req.body?.allocations,
        notes: req.body?.notes,
        ...actor,
      });
      res.json({ payment: serializeBuyerPayment(allocated, req.user?.role) });
    } catch (err) {
      sendErpError(res, err, '[buyerPayments allocate]');
    }
  }
);

// ── POST /:id/reject — reject PENDING_VERIFICATION payment with reason ────────
router.post(
  '/:id/reject',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('buyer_payments:reject'),
  async (req: any, res) => {
    try {
      const actor = actorFromReq(req);
      const rejected = await rejectBuyerPayment({
        paymentId: req.params.id,
        reason: req.body?.reason,
        ...actor,
      });
      res.json({ payment: serializeBuyerPayment(rejected, req.user?.role) });
    } catch (err) {
      sendErpError(res, err, '[buyerPayments reject]');
    }
  }
);

// ── POST /:id/reverse — auditable reversal of VERIFIED payment with reason ────
router.post(
  '/:id/reverse',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('buyer_payments:reverse'),
  async (req: any, res) => {
    try {
      const actor = actorFromReq(req);
      const reversed = await reverseBuyerPayment({
        paymentId: req.params.id,
        reason: req.body?.reason,
        ...actor,
      });
      res.json({ payment: serializeBuyerPayment(reversed, req.user?.role) });
    } catch (err) {
      sendErpError(res, err, '[buyerPayments reverse]');
    }
  }
);

export default router;
