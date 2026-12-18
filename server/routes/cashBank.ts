/**
 * Cash & Bank Management, Transfers & Capital/Loan Register Routes
 * Mounted at /api/shop/finance, /api/finance, /api/v1/shop/finance
 */
import express from 'express';
import mongoose from 'mongoose';
import {
  authenticate,
  requireAnyAdmin,
  requireAnyPermission,
  requireFinancialAccess,
  requirePermission,
} from '../middleware/auth.js';
import { FinancialAccount } from '../models/financialAccount.js';
import { FinancialTransaction } from '../models/financialTransaction.js';
import { AuditLog } from '../utils/auditLog.js';
import {
  adjustFinancialAccountBalance,
  approveAccountOpeningBalance,
  createCapitalOrLoanEntry,
  createFinancialAccount,
  createInternalAccountTransfer,
  getCashBankDashboardSummary,
  listFinancialTransactions,
  listReconciliationQueue,
  recordExternalStatementReconciliation,
  resolveReconciliationQueueItem,
  updateFinancialAccount,
} from '../services/cashBankService.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate, requireAnyAdmin, requireFinancialAccess);

const READ_PERMS = [
  'finance:accounts:view',
  'finance:reports:view',
  'finance:ledger:view',
  'finance:profit:view',
  'finance:expenses:manage',
] as const;

// ── GET /accounts — dashboard summary + active/inactive accounts ───────────
router.get('/accounts', requireAnyPermission(...READ_PERMS), async (req: any, res) => {
  try {
    const data = await getCashBankDashboardSummary(req.user?.tenantId || 'shop');
    const includeInactive = req.query.includeInactive === 'true';
    const accounts = includeInactive
      ? data.accounts
      : data.accounts.filter((a: any) => a.isActive !== false);
    res.json({
      ...data,
      accounts,
    });
  } catch (err) {
    sendErpError(res, err, '[finance/accounts GET]');
  }
});

// ── GET /accounts/:id — single account detail + recent audit & txs ───────────
router.get('/accounts/:id', requireAnyPermission(...READ_PERMS), async (req: any, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid account ID' });
    }
    const acc: any = await FinancialAccount.findById(req.params.id).lean();
    if (!acc) return res.status(404).json({ error: 'Financial account not found' });
    const [txRes, auditLogs] = await Promise.all([
      listFinancialTransactions({
        tenantId: req.user?.tenantId || 'shop',
        accountId: String(acc._id),
        from: req.query.from as string | undefined,
        to: req.query.to as string | undefined,
        page: Number(req.query.page || 1),
        limit: Number(req.query.limit || 50),
      }),
      mongoose.connection.readyState === 1 || Boolean((AuditLog.find as any)?.mock)
        ? AuditLog.find({ collection: 'financialaccounts', documentId: acc._id })
            .sort({ createdAt: -1 })
            .limit(25)
            .lean()
        : Promise.resolve([]),
    ]);
    res.json({
      account: {
        ...acc,
        bookBalancePaise: Number(acc.currentBalancePaise || 0),
        reconciledVariancePaise:
          acc.externalReconciledBalancePaise != null
            ? Number(acc.externalReconciledBalancePaise) - Number(acc.currentBalancePaise || 0)
            : null,
      },
      transactions: txRes.items,
      pagination: txRes.pagination,
      auditHistory: auditLogs,
    });
  } catch (err) {
    sendErpError(res, err, '[finance/accounts/:id GET]');
  }
});

// ── POST /accounts — create Cash Counter, Bank, or UPI Clearing account ───────
router.post('/accounts', requirePermission('finance:accounts:manage'), async (req: any, res) => {
  try {
    const account = await createFinancialAccount({
      tenantId: req.user?.tenantId || 'shop',
      accountCode: req.body?.accountCode,
      accountName: req.body?.accountName,
      accountType: req.body?.accountType,
      isDefaultCashCounter: Boolean(req.body?.isDefaultCashCounter),
      isDefaultBank: Boolean(req.body?.isDefaultBank),
      isDefaultUpi: Boolean(req.body?.isDefaultUpi),
      directToLinkedBank: Boolean(req.body?.directToLinkedBank),
      linkedBankAccountId: req.body?.linkedBankAccountId,
      openingBalance: req.body?.openingBalance,
      openingBalancePaise: req.body?.openingBalancePaise,
      openingBalanceDate: req.body?.openingBalanceDate,
      openingBalanceMode: req.body?.openingBalanceMode,
      openingCutoffDate: req.body?.openingCutoffDate,
      approveOpeningImmediately: Boolean(req.body?.approveOpeningImmediately),
      openingBalanceNotes: req.body?.openingBalanceNotes,
      bankName: req.body?.bankName,
      branchName: req.body?.branchName,
      accountHolderName: req.body?.accountHolderName,
      accountNumber: req.body?.accountNumber,
      maskedAccountNumber: req.body?.maskedAccountNumber,
      ifscCode: req.body?.ifscCode,
      upiId: req.body?.upiId,
      notes: req.body?.notes,
      actorId: req.user.id,
      actorName: req.user.name || req.user.email,
    });
    res.status(201).json({ account });
  } catch (err) {
    sendErpError(res, err, '[finance/accounts POST]');
  }
});

// ── PUT /accounts/:id — update metadata / active status / linked bank ─────────
router.put('/accounts/:id', requirePermission('finance:accounts:manage'), async (req: any, res) => {
  try {
    const account = await updateFinancialAccount({
      tenantId: req.user?.tenantId || 'shop',
      accountId: req.params.id,
      accountName: req.body?.accountName,
      isDefaultCashCounter: req.body?.isDefaultCashCounter,
      isDefaultBank: req.body?.isDefaultBank,
      isDefaultUpi: req.body?.isDefaultUpi,
      directToLinkedBank: req.body?.directToLinkedBank,
      linkedBankAccountId: req.body?.linkedBankAccountId,
      bankName: req.body?.bankName,
      branchName: req.body?.branchName,
      accountHolderName: req.body?.accountHolderName,
      accountNumber: req.body?.accountNumber,
      maskedAccountNumber: req.body?.maskedAccountNumber,
      ifscCode: req.body?.ifscCode,
      upiId: req.body?.upiId,
      notes: req.body?.notes,
      isActive: req.body?.isActive,
      reason: req.body?.reason,
      actorId: req.user.id,
      actorName: req.user.name || req.user.email,
    });
    res.json({ account });
  } catch (err) {
    sendErpError(res, err, '[finance/accounts PUT]');
  }
});

// ── POST /accounts/:id/approve-opening — authorized opening balance approval ──
router.post('/accounts/:id/approve-opening', requirePermission('finance:accounts:manage'), async (req: any, res) => {
  try {
    const account = await approveAccountOpeningBalance({
      tenantId: req.user?.tenantId || 'shop',
      accountId: req.params.id,
      openingBalance: req.body?.openingBalance,
      openingBalancePaise: req.body?.openingBalancePaise,
      openingBalanceDate: req.body?.openingBalanceDate,
      openingBalanceMode: req.body?.openingBalanceMode,
      openingCutoffDate: req.body?.openingCutoffDate,
      reason: req.body?.reason,
      actorId: req.user.id,
      actorName: req.user.name || req.user.email,
    });
    res.json({ account });
  } catch (err) {
    sendErpError(res, err, '[finance/accounts approve-opening]');
  }
});

// ── POST /accounts/:id/adjust — audited balance adjustment entry ──────────────
router.post('/accounts/:id/adjust', requirePermission('finance:accounts:manage'), async (req: any, res) => {
  try {
    const result = await adjustFinancialAccountBalance({
      tenantId: req.user?.tenantId || 'shop',
      accountId: req.params.id,
      direction: req.body?.direction,
      amount: req.body?.amount,
      amountPaise: req.body?.amountPaise,
      adjustmentDate: req.body?.adjustmentDate,
      reason: req.body?.reason,
      referenceNumber: req.body?.referenceNumber,
      idempotencyKey: req.body?.idempotencyKey || req.get('Idempotency-Key'),
      actorId: req.user.id,
      actorName: req.user.name || req.user.email,
    });
    res.status(result._idempotent ? 200 : 201).json(result);
  } catch (err) {
    sendErpError(res, err, '[finance/accounts adjust]');
  }
});

// ── POST /accounts/:id/reconcile-statement — external statement vs book ───────
router.post('/accounts/:id/reconcile-statement', requirePermission('finance:accounts:manage'), async (req: any, res) => {
  try {
    const account = await recordExternalStatementReconciliation({
      tenantId: req.user?.tenantId || 'shop',
      accountId: req.params.id,
      externalReconciledBalance: req.body?.externalReconciledBalance,
      externalReconciledBalancePaise: req.body?.externalReconciledBalancePaise,
      externalStatementDate: req.body?.externalStatementDate,
      externalStatementNote: req.body?.externalStatementNote,
      actorId: req.user.id,
      actorName: req.user.name || req.user.email,
    });
    res.json({ account });
  } catch (err) {
    sendErpError(res, err, '[finance/accounts reconcile-statement]');
  }
});

// ── GET /transactions — canonical Money Movement Register ─────────────────────
router.get('/transactions', requireAnyPermission(...READ_PERMS), async (req: any, res) => {
  try {
    const data = await listFinancialTransactions({
      tenantId: req.user?.tenantId || 'shop',
      accountId: req.query.accountId as string | undefined,
      accountType: req.query.accountType as string | undefined,
      sourceModule: req.query.sourceModule as string | undefined,
      direction: req.query.direction as string | undefined,
      paymentMethod: req.query.paymentMethod as string | undefined,
      verificationStatus: req.query.verificationStatus as string | undefined,
      from: req.query.from as string | undefined,
      to: req.query.to as string | undefined,
      search: req.query.search as string | undefined,
      page: Number(req.query.page || 1),
      limit: Number(req.query.limit || 50),
    });
    res.json(data);
  } catch (err) {
    sendErpError(res, err, '[finance/transactions GET]');
  }
});

// ── GET /transactions/:id — register detail + transfer/reversal links ─────────
router.get('/transactions/:id', requireAnyPermission(...READ_PERMS), async (req: any, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid transaction ID' });
    }
    const tx: any = await FinancialTransaction.findById(req.params.id).lean();
    if (!tx) return res.status(404).json({ error: 'Financial transaction not found' });

    const [pairedTransfer, linkedReversal, auditLogs] = await Promise.all([
      tx.transferGroupId
        ? FinancialTransaction.find({ transferGroupId: tx.transferGroupId, _id: { $ne: tx._id } }).lean()
        : Promise.resolve([]),
      tx.reversalTransactionId
        ? FinancialTransaction.findById(tx.reversalTransactionId).lean()
        : tx.reversalOfTransactionId
          ? FinancialTransaction.findById(tx.reversalOfTransactionId).lean()
          : Promise.resolve(null),
      mongoose.connection.readyState === 1 || Boolean((AuditLog.find as any)?.mock)
        ? AuditLog.find({ collection: 'financialtransactions', documentId: tx._id })
            .sort({ createdAt: -1 })
            .limit(20)
            .lean()
        : Promise.resolve([]),
    ]);

    res.json({
      transaction: tx,
      pairedTransferTransactions: pairedTransfer,
      linkedReversalTransaction: linkedReversal,
      auditLogs,
    });
  } catch (err) {
    sendErpError(res, err, '[finance/transactions/:id GET]');
  }
});

// ── POST /transfers — internal Cash <-> Bank <-> UPI account transfer ─────────
router.post('/transfers', requirePermission('finance:transfers:manage'), async (req: any, res) => {
  try {
    const result = await createInternalAccountTransfer({
      tenantId: req.user?.tenantId || 'shop',
      fromAccountId: req.body?.fromAccountId,
      toAccountId: req.body?.toAccountId,
      amount: req.body?.amount,
      amountPaise: req.body?.amountPaise,
      transferDate: req.body?.transferDate,
      transferType: req.body?.transferType,
      referenceNumber: req.body?.referenceNumber,
      notes: req.body?.notes,
      allowOverdraft: Boolean(req.body?.allowOverdraft),
      idempotencyKey: req.body?.idempotencyKey || req.get('Idempotency-Key'),
      actorId: req.user.id,
      actorName: req.user.name || req.user.email,
    });
    res.status(result._idempotent ? 200 : 201).json(result);
  } catch (err) {
    sendErpError(res, err, '[finance/transfers POST]');
  }
});

// ── POST /entries — capital contribution/drawing & loan receipt/repayment ─────
router.post('/entries', requirePermission('finance:entries:manage'), async (req: any, res) => {
  try {
    const result = await createCapitalOrLoanEntry({
      tenantId: req.user?.tenantId || 'shop',
      entryType: req.body?.entryType,
      financialAccountId: req.body?.financialAccountId,
      amount: req.body?.amount,
      amountPaise: req.body?.amountPaise,
      entryDate: req.body?.entryDate,
      paymentMethod: req.body?.paymentMethod,
      counterpartyName: req.body?.counterpartyName,
      referenceNumber: req.body?.referenceNumber,
      notes: req.body?.notes,
      idempotencyKey: req.body?.idempotencyKey || req.get('Idempotency-Key'),
      actorId: req.user.id,
      actorName: req.user.name || req.user.email,
    });
    res.status(result._idempotent ? 200 : 201).json(result);
  } catch (err) {
    sendErpError(res, err, '[finance/entries POST]');
  }
});

// ── GET /reconciliation-queue — historical unmapped & anomaly review queue ───
router.get('/reconciliation-queue', requireAnyPermission(...READ_PERMS), async (req: any, res) => {
  try {
    const result = await listReconciliationQueue({
      tenantId: req.user?.tenantId || 'shop',
      status: req.query.status as string | undefined,
      category: req.query.category as string | undefined,
      page: req.query.page ? Number(req.query.page) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json(result);
  } catch (err) {
    sendErpError(res, err, '[finance/reconciliation-queue GET]');
  }
});

// ── POST /reconciliation-queue/:id/resolve — map/post/pre-cutoff/dismiss ─────
router.post('/reconciliation-queue/:id/resolve', requirePermission('finance:accounts:manage'), async (req: any, res) => {
  try {
    const item = await resolveReconciliationQueueItem({
      tenantId: req.user?.tenantId || 'shop',
      itemId: req.params.id,
      action: req.body?.action,
      financialAccountId: req.body?.financialAccountId,
      reason: req.body?.reason,
      actorId: req.user.id,
      actorName: req.user.name || req.user.email,
    });
    res.json({ item });
  } catch (err) {
    sendErpError(res, err, '[finance/reconciliation-queue resolve POST]');
  }
});

export default router;
