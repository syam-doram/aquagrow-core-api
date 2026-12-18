import mongoose from 'mongoose';
import {
  DEFAULT_SHOP_EXPENSE_CATEGORIES,
  ShopExpenseCategory,
} from '../models/shopExpenseCategory.js';
import { ShopGeneralExpense } from '../models/shopGeneralExpense.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { DayClose } from '../db.js';
import { fromPaise, toPaise, toPaiseOptional } from '../utils/money.js';
import { logAudit } from '../utils/auditLog.js';
import { withTransaction } from '../utils/transaction.js';
import {
  getIstDateKey,
  getIstMonthBounds,
  nextSequenceNumber,
  parseIstDateRange,
} from './sequenceService.js';
import { ErpError } from './erpErrors.js';
import {
  postFinancialTransaction,
  reverseFinancialTransactionsBySource,
} from './cashBankService.js';

const DEFAULT_CAT_MAP = new Map<string, { key: string; label: string; description: string; isSystem: boolean }>(
  DEFAULT_SHOP_EXPENSE_CATEGORIES.map((c) => [c.key, { ...c }])
);

/** Lists all active categories merging defaults safely even before persistent seeding. */
export async function listExpenseCategories(tenantId = 'shop') {
  const rows: any[] = await ShopExpenseCategory.find({ tenantId, isActive: { $ne: false } })
    .sort({ isSystem: -1, label: 1 })
    .lean();
  const byKey = new Map<string, any>();
  for (const d of DEFAULT_SHOP_EXPENSE_CATEGORIES) {
    byKey.set(d.key, { ...d, isActive: true, fromSeedDefault: true });
  }
  for (const r of rows) {
    byKey.set(r.key, { ...r, fromSeedDefault: false });
  }
  return [...byKey.values()];
}

export async function createExpenseCategory(params: {
  tenantId?: string;
  key?: string;
  label: string;
  description?: string;
  createdBy: string;
}) {
  const { tenantId = 'shop', label, description, createdBy } = params;
  const cleanLabel = String(label || '').trim();
  if (!cleanLabel) throw new ErpError(400, 'LABEL_REQUIRED', 'Category label is required');

  const rawKey = (params.key || cleanLabel)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!rawKey) throw new ErpError(400, 'KEY_REQUIRED', 'Valid category key is required');

  const existing = await ShopExpenseCategory.findOne({ tenantId, key: rawKey });
  if (existing) throw new ErpError(409, 'CATEGORY_EXISTS', `Expense category "${rawKey}" already exists`);

  const doc = await ShopExpenseCategory.create({
    tenantId,
    key: rawKey,
    label: cleanLabel,
    description: description?.trim(),
    isSystem: DEFAULT_CAT_MAP.has(rawKey),
    isActive: true,
    createdBy,
  });

  await logAudit({
    tenantId,
    action: 'EXPENSE_CATEGORY_CREATE',
    userId: createdBy,
    collection: 'shopexpensecategories',
    documentId: doc._id as mongoose.Types.ObjectId,
    before: null,
    after: doc.toObject(),
  });

  return doc;
}

async function resolveCategoryMeta(tenantId: string, categoryKeyRaw: string, session?: mongoose.ClientSession) {
  const cleanKey = String(categoryKeyRaw || '').trim().toLowerCase();
  if (!cleanKey) throw new ErpError(400, 'CATEGORY_REQUIRED', 'Expense category is required');

  const dbCat: any = await ShopExpenseCategory.findOne({ tenantId, key: cleanKey, isActive: { $ne: false } })
    .session(session || null)
    .lean();
  if (dbCat) return { key: dbCat.key, label: dbCat.label };

  const def = DEFAULT_CAT_MAP.get(cleanKey);
  if (def) return { key: def.key, label: def.label };

  throw new ErpError(400, 'INVALID_EXPENSE_CATEGORY', `Unknown or inactive expense category: ${cleanKey}`);
}

export async function createGeneralExpense(params: {
  tenantId?: string;
  expenseDate?: string | Date;
  categoryKey: string;
  description: string;
  amount?: number;
  amountPaise?: number;
  paymentMethod?: 'Cash' | 'UPI' | 'Bank' | 'Cheque';
  financialAccountId?: string;
  chequeCleared?: boolean;
  paymentStatus?: 'paid' | 'partial' | 'unpaid';
  paidAmount?: number;
  paidAmountPaise?: number;
  paidTo: string;
  receiptReference?: string;
  notes?: string;
  approveImmediately?: boolean;
  idempotencyKey?: string;
  createdBy: string;
  createdByName?: string;
}) {
  const {
    tenantId = 'shop',
    expenseDate,
    categoryKey,
    description,
    paymentMethod = 'Cash',
    financialAccountId,
    chequeCleared,
    paymentStatus = 'paid',
    paidTo,
    receiptReference,
    notes,
    approveImmediately = false,
    idempotencyKey,
    createdBy,
    createdByName,
  } = params;

  const cleanDesc = String(description || '').trim();
  const cleanPaidTo = String(paidTo || '').trim();
  if (!cleanDesc) throw new ErpError(400, 'DESCRIPTION_REQUIRED', 'Expense description is required');
  if (!cleanPaidTo) throw new ErpError(400, 'PAID_TO_REQUIRED', 'paidTo payee name is required');

  const amtP =
    params.amountPaise != null ? Math.round(Number(params.amountPaise)) : toPaiseOptional(params.amount) ?? 0;
  if (!Number.isFinite(amtP) || amtP <= 0) {
    throw new ErpError(400, 'INVALID_AMOUNT', 'Expense amount must be greater than 0');
  }

  let paidP = amtP;
  if (paymentStatus === 'unpaid') paidP = 0;
  else if (paymentStatus === 'partial') {
    paidP =
      params.paidAmountPaise != null
        ? Math.max(0, Math.min(amtP, Math.round(Number(params.paidAmountPaise))))
        : Math.max(0, Math.min(amtP, toPaiseOptional(params.paidAmount) ?? 0));
  }

  const dt = expenseDate ? new Date(expenseDate) : new Date();
  if (Number.isNaN(dt.getTime())) throw new ErpError(400, 'INVALID_DATE', 'Invalid expenseDate');
  const dateKey =
    typeof expenseDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(expenseDate.trim())
      ? expenseDate.trim()
      : getIstDateKey(dt);

  const cleanKey = idempotencyKey ? String(idempotencyKey).trim() : undefined;

  return withTransaction(async (session) => {
    if (cleanKey) {
      const existing: any = await ShopGeneralExpense.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existing) return { expense: existing, _idempotent: true };
    }

    const cat = await resolveCategoryMeta(tenantId, categoryKey, session);
    const expenseNumber = await nextSequenceNumber('EXP', { tenantId, dateScope: 'day', session });
    const now = new Date();

    const balanceP = Math.max(0, amtP - paidP);
    const derivedPayStatus: 'paid' | 'partial' | 'unpaid' =
      balanceP === 0 ? 'paid' : paidP > 0 ? 'partial' : 'unpaid';
    const initEntryId = paidP > 0 ? `GEXP-PAY-${expenseNumber}-01` : undefined;

    const [created] = await ShopGeneralExpense.create(
      [
        {
          tenantId,
          expenseNumber,
          dateKey,
          expenseDate: dt,
          categoryKey: cat.key,
          categoryLabel: cat.label,
          description: cleanDesc,
          amountPaise: amtP,
          amount: fromPaise(amtP),
          paidAmountPaise: paidP,
          paidAmount: fromPaise(paidP),
          balancePaise: balanceP,
          paymentMethod,
          paymentStatus: derivedPayStatus,
          ...(financialAccountId ? { financialAccountId } : {}),
          ...(initEntryId
            ? {
                expensePayments: [
                  {
                    paymentEntryId: initEntryId,
                    amountPaise: paidP,
                    amount: fromPaise(paidP),
                    paymentMethod,
                    ...(financialAccountId ? { financialAccountId } : {}),
                    referenceNumber: receiptReference?.trim(),
                    paidAt: dt,
                    dateKey,
                    paidBy: createdBy,
                    notes: notes?.trim(),
                    status: 'POSTED',
                  },
                ],
              }
            : { expensePayments: [] }),
          paidTo: cleanPaidTo,
          receiptReference: receiptReference?.trim(),
          notes: notes?.trim(),
          approvalStatus: approveImmediately ? 'approved' : 'pending',
          createdBy,
          createdByName,
          ...(approveImmediately ? { approvedBy: createdBy, approvedAt: now } : {}),
          auditHistory: approveImmediately
            ? [{ action: 'approved', by: createdBy, at: now, reason: 'Approved on creation', newPaise: amtP }]
            : [],
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
        },
      ],
      { session }
    );

    if (
      approveImmediately &&
      paidP > 0 &&
      initEntryId &&
      (['Cash', 'UPI', 'Bank'].includes(paymentMethod) || (paymentMethod === 'Cheque' && chequeCleared === true))
    ) {
      await postFinancialTransaction(
        {
          tenantId,
          transactionDate: dt,
          postingDate: now,
          sourceModule: 'OPERATING_EXPENSE',
          sourceId: String(created._id),
          sourceNumber: expenseNumber,
          sourceEventKey: initEntryId,
          financialAccountId,
          direction: 'MONEY_OUT',
          amountPaise: paidP,
          paymentMethod,
          referenceNumber: receiptReference,
          counterpartyType: 'TRANSPORTER_OR_VENDOR',
          counterpartyName: cleanPaidTo,
          notes: `${cat.label}: ${cleanDesc}`,
          recordedBy: createdBy,
          recordedByName: createdByName,
          verifiedBy: createdBy,
          verifiedByName: createdByName,
          verifiedAt: now,
        },
        session
      );
    }

    await logAudit({
      tenantId,
      action: approveImmediately ? 'SHOP_EXPENSE_CREATE_APPROVED' : 'SHOP_EXPENSE_CREATE',
      userId: createdBy,
      collection: 'shopgeneralexpenses',
      documentId: created._id as mongoose.Types.ObjectId,
      before: null,
      after: created.toObject(),
      session,
    });

    return { expense: created, _idempotent: false };
  });
}

export async function approveGeneralExpense(params: {
  tenantId?: string;
  expenseId: string;
  approvedBy: string;
  notes?: string;
}) {
  const { tenantId = 'shop', expenseId, approvedBy, notes } = params;
  return withTransaction(async (session) => {
    const exp: any = await ShopGeneralExpense.findById(expenseId).session(session);
    if (!exp) throw new ErpError(404, 'EXPENSE_NOT_FOUND', 'General expense not found');
    if (exp.approvalStatus === 'approved') return exp;
    if (exp.approvalStatus === 'reversed' || exp.approvalStatus === 'rejected') {
      throw new ErpError(409, 'INVALID_EXPENSE_STATE', `Cannot approve ${exp.approvalStatus} expense`);
    }

    const before = exp.toObject();
    const now = new Date();
    exp.approvalStatus = 'approved';
    exp.approvedBy = approvedBy;
    exp.approvedAt = now;
    exp.auditHistory = exp.auditHistory || [];
    exp.auditHistory.push({
      action: 'approved',
      by: approvedBy,
      at: now,
      reason: notes?.trim() || 'Admin approved',
      newPaise: exp.amountPaise,
    });
    await exp.save({ session });

    const paidP = Number(exp.paidAmountPaise || 0);
    if (paidP > 0 && ['Cash', 'UPI', 'Bank'].includes(String(exp.paymentMethod || 'Cash'))) {
      const eventKey =
        Array.isArray(exp.expensePayments) && exp.expensePayments[0]?.paymentEntryId
          ? exp.expensePayments[0].paymentEntryId
          : `GEXP-PAY-${exp.expenseNumber}-01`;
      await postFinancialTransaction(
        {
          tenantId,
          transactionDate: exp.expenseDate || now,
          postingDate: now,
          sourceModule: 'OPERATING_EXPENSE',
          sourceId: String(exp._id),
          sourceNumber: exp.expenseNumber,
          sourceEventKey: eventKey,
          financialAccountId: exp.financialAccountId ? String(exp.financialAccountId) : undefined,
          direction: 'MONEY_OUT',
          amountPaise: paidP,
          paymentMethod: exp.paymentMethod,
          referenceNumber: exp.receiptReference,
          counterpartyType: 'TRANSPORTER_OR_VENDOR',
          counterpartyName: exp.paidTo,
          notes: `${exp.categoryLabel}: ${exp.description}`,
          recordedBy: exp.createdBy,
          recordedByName: exp.createdByName,
          verifiedBy: approvedBy,
          verifiedAt: now,
        },
        session
      );
    }

    await logAudit({
      tenantId,
      action: 'SHOP_EXPENSE_APPROVE',
      userId: approvedBy,
      collection: 'shopgeneralexpenses',
      documentId: exp._id,
      before,
      after: exp.toObject(),
      reason: notes?.trim(),
      session,
    });

    return exp;
  });
}

export async function rejectGeneralExpense(params: {
  tenantId?: string;
  expenseId: string;
  rejectedBy: string;
  reason: string;
}) {
  const { tenantId = 'shop', expenseId, rejectedBy, reason } = params;
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) throw new ErpError(400, 'REASON_REQUIRED', 'Rejection reason is required');

  return withTransaction(async (session) => {
    const exp: any = await ShopGeneralExpense.findById(expenseId).session(session);
    if (!exp) throw new ErpError(404, 'EXPENSE_NOT_FOUND', 'General expense not found');
    if (exp.approvalStatus !== 'pending') {
      throw new ErpError(409, 'INVALID_EXPENSE_STATE', `Only pending expenses can be rejected (status: ${exp.approvalStatus})`);
    }

    const before = exp.toObject();
    const now = new Date();
    exp.approvalStatus = 'rejected';
    exp.rejectedBy = rejectedBy;
    exp.rejectedAt = now;
    exp.rejectionReason = cleanReason;
    exp.auditHistory.push({ action: 'rejected', by: rejectedBy, at: now, reason: cleanReason, previousPaise: exp.amountPaise });
    await exp.save({ session });

    await logAudit({
      tenantId,
      action: 'SHOP_EXPENSE_REJECT',
      userId: rejectedBy,
      collection: 'shopgeneralexpenses',
      documentId: exp._id,
      before,
      after: exp.toObject(),
      reason: cleanReason,
      session,
    });

    return exp;
  });
}

/** Reverses an approved/posted expense atomically, optionally posting a corrected adjusted expense entry. */
export async function reverseOrAdjustGeneralExpense(params: {
  tenantId?: string;
  expenseId: string;
  actedBy: string;
  actedByName?: string;
  reason: string;
  replacement?: {
    categoryKey?: string;
    description?: string;
    amount?: number;
    amountPaise?: number;
    paymentMethod?: 'Cash' | 'UPI' | 'Bank' | 'Cheque';
    paymentStatus?: 'paid' | 'partial' | 'unpaid';
    paidAmount?: number;
    paidAmountPaise?: number;
    paidTo?: string;
    receiptReference?: string;
    dateKey?: string;
  };
}) {
  const { tenantId = 'shop', expenseId, actedBy, actedByName, reason, replacement } = params;
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) throw new ErpError(400, 'REASON_REQUIRED', 'Mandatory audit reason is required to reverse/adjust a posted expense');

  return withTransaction(async (session) => {
    const orig: any = await ShopGeneralExpense.findById(expenseId).session(session);
    if (!orig) throw new ErpError(404, 'EXPENSE_NOT_FOUND', 'Expense not found');
    if (orig.approvalStatus === 'reversed') {
      throw new ErpError(409, 'ALREADY_REVERSED', `Expense ${orig.expenseNumber} has already been reversed`);
    }

    const before = orig.toObject();
    const now = new Date();
    orig.approvalStatus = 'reversed';
    orig.reversedBy = actedBy;
    orig.reversedAt = now;
    orig.reversalReason = cleanReason;
    orig.auditHistory = orig.auditHistory || [];
    orig.auditHistory.push({
      action: 'reversed',
      by: actedBy,
      at: now,
      reason: cleanReason,
      previousPaise: orig.amountPaise,
      newPaise: 0,
    });

    let adjustedExpense: any = null;
    if (replacement) {
      const cat = await resolveCategoryMeta(tenantId, replacement.categoryKey || orig.categoryKey, session);
      const newAmtP =
        replacement.amountPaise != null
          ? Math.round(Number(replacement.amountPaise))
          : replacement.amount != null
            ? toPaise(replacement.amount)
            : orig.amountPaise;
      if (!Number.isFinite(newAmtP) || newAmtP <= 0) {
        throw new ErpError(400, 'INVALID_AMOUNT', 'Replacement expense amount must be > 0');
      }
      const payStatus = replacement.paymentStatus || orig.paymentStatus;
      const newPaidP =
        payStatus === 'unpaid'
          ? 0
          : payStatus === 'partial'
            ? (replacement.paidAmountPaise ?? (replacement.paidAmount != null ? toPaise(replacement.paidAmount) : orig.paidAmountPaise))
            : newAmtP;

      const expNumber = await nextSequenceNumber('EXP', { tenantId, dateScope: 'day', session });
      const [created] = await ShopGeneralExpense.create(
        [
          {
            tenantId,
            expenseNumber: expNumber,
            dateKey: replacement.dateKey || orig.dateKey,
            expenseDate: orig.expenseDate,
            categoryKey: cat.key,
            categoryLabel: cat.label,
            description: String(replacement.description || orig.description).trim(),
            amountPaise: newAmtP,
            amount: fromPaise(newAmtP),
            paidAmountPaise: newPaidP,
            paidAmount: fromPaise(newPaidP),
            paymentMethod: replacement.paymentMethod || orig.paymentMethod,
            paymentStatus: payStatus,
            paidTo: String(replacement.paidTo || orig.paidTo).trim(),
            receiptReference: replacement.receiptReference ?? orig.receiptReference,
            notes: `Adjusted replacement for ${orig.expenseNumber}: ${cleanReason}`,
            approvalStatus: 'approved',
            createdBy: actedBy,
            createdByName: actedByName,
            approvedBy: actedBy,
            approvedAt: now,
            adjustmentOfExpenseId: orig._id,
            auditHistory: [
              {
                action: 'adjusted',
                by: actedBy,
                at: now,
                reason: cleanReason,
                previousPaise: orig.amountPaise,
                newPaise: newAmtP,
              },
            ],
          },
        ],
        { session }
      );
      adjustedExpense = created;
      orig.reversalEntryId = created._id;
    }

    await orig.save({ session });
    await reverseFinancialTransactionsBySource({
      tenantId,
      sourceId: String(orig._id),
      sourceModule: 'OPERATING_EXPENSE',
      reason: cleanReason,
      reversedBy: actedBy,
      reversedByName: actedByName,
      session,
    });
    if (
      adjustedExpense &&
      Number(adjustedExpense.paidAmountPaise || 0) > 0 &&
      ['Cash', 'UPI', 'Bank'].includes(String(adjustedExpense.paymentMethod || 'Cash'))
    ) {
      await postFinancialTransaction(
        {
          tenantId,
          transactionDate: adjustedExpense.expenseDate || now,
          postingDate: now,
          sourceModule: 'OPERATING_EXPENSE',
          sourceId: String(adjustedExpense._id),
          sourceNumber: adjustedExpense.expenseNumber,
          sourceEventKey: `GEXP-ADJ-${adjustedExpense.expenseNumber}`,
          financialAccountId: adjustedExpense.financialAccountId
            ? String(adjustedExpense.financialAccountId)
            : undefined,
          direction: 'MONEY_OUT',
          amountPaise: adjustedExpense.paidAmountPaise,
          paymentMethod: adjustedExpense.paymentMethod,
          referenceNumber: adjustedExpense.receiptReference,
          counterpartyType: 'TRANSPORTER_OR_VENDOR',
          counterpartyName: adjustedExpense.paidTo,
          notes: adjustedExpense.notes,
          recordedBy: actedBy,
          recordedByName: actedByName,
          verifiedBy: actedBy,
          verifiedByName: actedByName,
          verifiedAt: now,
        },
        session
      );
    }

    await logAudit({
      tenantId,
      action: adjustedExpense ? 'SHOP_EXPENSE_ADJUST' : 'SHOP_EXPENSE_REVERSE',
      userId: actedBy,
      collection: 'shopgeneralexpenses',
      documentId: orig._id,
      before,
      after: orig.toObject(),
      reason: cleanReason,
      metadata: adjustedExpense ? { replacementExpenseId: adjustedExpense._id } : undefined,
      session,
    });

    return { reversedExpense: orig, adjustedExpense };
  });
}

/** Records a follow-up partial or full payment against an approved unpaid/partial operating expense. */
export async function recordGeneralExpensePayment(params: {
  tenantId?: string;
  expenseId: string;
  amount?: number;
  amountPaise?: number;
  paymentMethod?: 'Cash' | 'UPI' | 'Bank' | 'Cheque';
  financialAccountId?: string;
  chequeCleared?: boolean;
  paymentDate?: string | Date;
  referenceNumber?: string;
  notes?: string;
  idempotencyKey?: string;
  paidBy: string;
  paidByName?: string;
}) {
  const {
    tenantId = 'shop',
    expenseId,
    paymentMethod = 'Cash',
    financialAccountId,
    chequeCleared,
    paymentDate,
    referenceNumber,
    notes,
    idempotencyKey,
    paidBy,
    paidByName,
  } = params;
  const cleanKey = idempotencyKey ? String(idempotencyKey).trim() : undefined;
  const payP = params.amountPaise != null ? Math.round(Number(params.amountPaise)) : toPaiseOptional(params.amount) ?? 0;
  if (!Number.isFinite(payP) || payP <= 0) {
    throw new ErpError(400, 'INVALID_PAYMENT_AMOUNT', 'Positive expense payment amount is required');
  }

  return withTransaction(async (session) => {
    const exp: any = await ShopGeneralExpense.findById(expenseId).session(session);
    if (!exp || exp.tenantId !== tenantId) throw new ErpError(404, 'EXPENSE_NOT_FOUND', 'General expense not found');
    if (exp.approvalStatus !== 'approved') {
      throw new ErpError(409, 'EXPENSE_NOT_APPROVED', `Expense must be approved before recording payment (status: ${exp.approvalStatus})`);
    }
    if (cleanKey && Array.isArray(exp.expensePayments)) {
      const existing = exp.expensePayments.find((ep: any) => ep.paymentEntryId === cleanKey);
      if (existing) return { expense: exp, _idempotent: true };
    }

    const totalP = Number(exp.amountPaise || 0);
    const prevPaidP = Number(exp.paidAmountPaise || 0);
    const balBefore = Math.max(0, totalP - prevPaidP);
    if (payP > balBefore) {
      throw new ErpError(409, 'EXPENSE_OVERPAYMENT', `Payment ₹${fromPaise(payP)} exceeds unpaid expense balance ₹${fromPaise(balBefore)}.`);
    }

    const before = exp.toObject();
    const dt = paymentDate ? new Date(paymentDate) : new Date();
    const payDateKey =
      typeof paymentDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(paymentDate.trim())
        ? paymentDate.trim()
        : getIstDateKey(dt);
    const nextIdx = (Array.isArray(exp.expensePayments) ? exp.expensePayments.length : 0) + 1;
    const entryId = cleanKey || `GEXP-PAY-${exp.expenseNumber}-${String(nextIdx).padStart(2, '0')}`;

    exp.expensePayments = exp.expensePayments || [];
    exp.expensePayments.push({
      paymentEntryId: entryId,
      amountPaise: payP,
      amount: fromPaise(payP),
      paymentMethod,
      ...(financialAccountId ? { financialAccountId } : {}),
      referenceNumber: referenceNumber?.trim(),
      paidAt: dt,
      dateKey: payDateKey,
      paidBy,
      notes: notes?.trim(),
      status: 'POSTED',
    });

    const nextPaidP = prevPaidP + payP;
    const nextBalP = Math.max(0, totalP - nextPaidP);
    exp.paidAmountPaise = nextPaidP;
    exp.paidAmount = fromPaise(nextPaidP);
    exp.balancePaise = nextBalP;
    exp.paymentStatus = nextBalP === 0 ? 'paid' : 'partial';
    exp.paymentMethod = paymentMethod;
    if (financialAccountId) exp.financialAccountId = financialAccountId;
    await exp.save({ session });

    if (['Cash', 'UPI', 'Bank'].includes(paymentMethod) || (paymentMethod === 'Cheque' && chequeCleared === true)) {
      await postFinancialTransaction(
        {
          tenantId,
          transactionDate: dt,
          postingDate: new Date(),
          sourceModule: 'OPERATING_EXPENSE',
          sourceId: String(exp._id),
          sourceNumber: exp.expenseNumber,
          sourceEventKey: entryId,
          financialAccountId,
          direction: 'MONEY_OUT',
          amountPaise: payP,
          paymentMethod,
          referenceNumber,
          counterpartyType: 'TRANSPORTER_OR_VENDOR',
          counterpartyName: exp.paidTo,
          notes: notes || `${exp.categoryLabel} settlement (${exp.expenseNumber})`,
          recordedBy: paidBy,
          recordedByName: paidByName,
          verifiedBy: paidBy,
          verifiedByName: paidByName,
        },
        session
      );
    }

    await logAudit({
      tenantId,
      action: 'SHOP_EXPENSE_PAYMENT',
      userId: paidBy,
      collection: 'shopgeneralexpenses',
      documentId: exp._id,
      before,
      after: exp.toObject(),
      reason: notes?.trim(),
      session,
    });

    return { expense: exp, _idempotent: false };
  });
}

/** Returns approved cash general expenses paid on an IST dateKey cleanly for DayClose cash reconciliation. */
export async function getApprovedCashGeneralExpensesForDay(dateKey: string) {
  const rows: any[] = await ShopGeneralExpense.find({
    approvalStatus: 'approved',
    $or: [
      { dateKey, paymentMethod: 'Cash', paymentStatus: { $in: ['paid', 'partial'] } },
      { 'expensePayments.dateKey': dateKey, 'expensePayments.paymentMethod': 'Cash' },
    ],
  })
    .select('expenseNumber dateKey categoryKey categoryLabel description paidAmountPaise amountPaise paidTo receiptReference paymentMethod expensePayments')
    .lean();

  let totalPaise = 0;
  const items: any[] = [];
  for (const r of rows) {
    const subPays: any[] = Array.isArray(r.expensePayments) ? r.expensePayments : [];
    if (subPays.length > 0) {
      const cashOnDayP = subPays
        .filter((ep) => ep.status === 'POSTED' && ep.paymentMethod === 'Cash' && (ep.dateKey || r.dateKey) === dateKey)
        .reduce((s, ep) => s + Number(ep.amountPaise || 0), 0);
      if (cashOnDayP > 0) {
        totalPaise += cashOnDayP;
        items.push({ ...r, paidAmountPaise: cashOnDayP });
      }
    } else if (r.dateKey === dateKey && r.paymentMethod === 'Cash') {
      const p = Number(r.paidAmountPaise ?? r.amountPaise ?? 0);
      if (p > 0) {
        totalPaise += p;
        items.push(r);
      }
    }
  }

  return { totalPaise, count: items.length, items };
}

/** Builds date-wise, category-wise, and monthly general operating expense analytics (without PO/payroll duplication). */
export async function buildGeneralExpenseReport(params: {
  from?: string;
  to?: string;
  month?: string;
  categoryKey?: string;
}) {
  const range = params.month
    ? (() => {
        const b = getIstMonthBounds(params.month!);
        return { fromStr: b.from, toStr: b.to, start: b.start, end: b.end };
      })()
    : parseIstDateRange(params.from, params.to, 30);

  const filter: any = {
    dateKey: { $gte: range.fromStr, $lte: range.toStr },
  };
  if (params.categoryKey) filter.categoryKey = String(params.categoryKey).trim().toLowerCase();

  const [expenses, dayCloses] = await Promise.all([
    ShopGeneralExpense.find(filter).sort({ dateKey: -1, createdAt: -1 }).lean(),
    DayClose.find({ dateKey: { $gte: range.fromStr, $lte: range.toStr }, isRejected: { $ne: true } })
      .select('dateKey dailyExpenses authorizedExpensesPaise status')
      .lean(),
  ]);

  let totalApprovedPaise = 0;
  let totalPaidApprovedPaise = 0;
  let totalUnpaidRecognizedPaise = 0;
  let totalPendingPaise = 0;
  let totalReversedPaise = 0;
  const byCategoryMap = new Map<string, { categoryKey: string; categoryLabel: string; totalPaise: number; paidPaise: number; unpaidPaise: number; cashPaise: number; nonCashPaise: number; count: number }>();
  const byDateMap = new Map<string, { dateKey: string; totalPaise: number; paidPaise: number; cashPaise: number; count: number }>();

  for (const exp of expenses as any[]) {
    if (exp.approvalStatus === 'pending') totalPendingPaise += Number(exp.amountPaise || 0);
    else if (exp.approvalStatus === 'reversed') totalReversedPaise += Number(exp.amountPaise || 0);
    else if (exp.approvalStatus === 'approved') {
      const amtP = Number(exp.amountPaise || 0);
      const paidP = Math.min(amtP, Number(exp.paidAmountPaise ?? (exp.paymentStatus === 'unpaid' ? 0 : amtP)));
      const unpaidP = Math.max(0, amtP - paidP);
      const cashP =
        Array.isArray(exp.expensePayments) && exp.expensePayments.length > 0
          ? exp.expensePayments
              .filter((ep: any) => ep.status === 'POSTED' && ep.paymentMethod === 'Cash')
              .reduce((s: number, ep: any) => s + Number(ep.amountPaise || 0), 0)
          : exp.paymentMethod === 'Cash'
            ? paidP
            : 0;
      totalApprovedPaise += amtP;
      totalPaidApprovedPaise += paidP;
      totalUnpaidRecognizedPaise += unpaidP;

      const catCur = byCategoryMap.get(exp.categoryKey) || {
        categoryKey: exp.categoryKey,
        categoryLabel: exp.categoryLabel,
        totalPaise: 0,
        paidPaise: 0,
        unpaidPaise: 0,
        cashPaise: 0,
        nonCashPaise: 0,
        count: 0,
      };
      catCur.totalPaise += amtP;
      catCur.paidPaise += paidP;
      catCur.unpaidPaise += unpaidP;
      catCur.cashPaise += cashP;
      catCur.nonCashPaise += Math.max(0, paidP - cashP);
      catCur.count += 1;
      byCategoryMap.set(exp.categoryKey, catCur);

      const dCur = byDateMap.get(exp.dateKey) || { dateKey: exp.dateKey, totalPaise: 0, paidPaise: 0, cashPaise: 0, count: 0 };
      dCur.totalPaise += amtP;
      dCur.paidPaise += paidP;
      dCur.cashPaise += cashP;
      dCur.count += 1;
      byDateMap.set(exp.dateKey, dCur);
    }
  }

  // Track existing DayClose petty expenses separately so operating statements remain transparent without double counting
  let dayClosePettyPaise = 0;
  for (const dc of dayCloses as any[]) {
    for (const pe of dc.dailyExpenses || []) {
      if ((pe as any).source !== 'general_expense' && (pe as any).source !== 'payroll') {
        dayClosePettyPaise += Number(pe.amountPaise ?? toPaise(pe.amount || 0));
      }
    }
  }

  return {
    from: range.fromStr,
    to: range.toStr,
    totalApprovedPaise,
    totalApproved: fromPaise(totalApprovedPaise),
    totalPaidApprovedPaise,
    totalUnpaidRecognizedPaise,
    totalPendingPaise,
    totalReversedPaise,
    dayClosePettyPaise,
    combinedOperatingOverheadPaise: totalApprovedPaise + dayClosePettyPaise,
    byCategory: [...byCategoryMap.values()].sort((a, b) => b.totalPaise - a.totalPaise),
    byDate: [...byDateMap.values()].sort((a, b) => b.dateKey.localeCompare(a.dateKey)),
    items: expenses,
    accountingNote:
      'General shop operating expenses separate recognized liability (approved amount) from actual cash/bank payouts (paid amount), exclude PO logistics costs (capitalized in batch COGS), exclude loan principal repayments, and exclude staff salaries tracked in Shop Payroll.',
  };
}

export async function buildPrintableExpenseStatement(params: { from?: string; to?: string; categoryKey?: string }) {
  const [report, shopEntity] = await Promise.all([
    buildGeneralExpenseReport(params),
    CompanyMaster.findOne({ recordType: 'shop_entity', isActive: true }).sort({ isDefault: -1 }).lean(),
  ]);
  return {
    documentType: 'SHOP_EXPENSE_STATEMENT',
    generatedAt: new Date().toISOString(),
    shop: shopEntity || { name: 'Kakatiya Aqua Needs' },
    ...report,
  };
}
