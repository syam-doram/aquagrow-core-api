import mongoose from 'mongoose';
import {
  FINANCIAL_ACCOUNT_TYPES,
  FinancialAccount,
  type FinancialAccountType,
} from '../models/financialAccount.js';
import {
  FinancialTransaction,
  type FinancialCounterpartyType,
  type MoneyMovementSource,
} from '../models/financialTransaction.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import { ShopGeneralExpense } from '../models/shopGeneralExpense.js';
import { FinancialReconciliationItem } from '../models/financialReconciliationItem.js';
import { fromPaise, toPaiseOptional } from '../utils/money.js';
import { logAudit } from '../utils/auditLog.js';
import { withTransaction } from '../utils/transaction.js';
import { getIstDateKey, nextSequenceNumber, parseIstDateRange } from './sequenceService.js';
import { ErpError } from './erpErrors.js';

export function isCashBankStoreReady(): boolean {
  if (mongoose.connection.readyState === 1) return true;
  return Boolean(
    (FinancialAccount.find as any)?.mock &&
      (FinancialTransaction.create as any)?.mock
  );
}

export function maskBankAccountNumber(raw?: string | null): string | undefined {
  const clean = String(raw || '').replace(/\s+/g, '');
  if (!clean) return undefined;
  if (/^X+\w{1,6}$/i.test(clean)) return clean.toUpperCase();
  if (clean.length <= 4) return `XXXX${clean}`;
  return `XXXX${clean.slice(-4)}`;
}

function toIstDateKeySafe(dt?: string | Date): { date: Date; dateKey: string } {
  if (typeof dt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dt.trim())) {
    const dk = dt.trim();
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const d = new Date(new Date(`${dk}T12:00:00.000Z`).getTime() - IST_OFFSET_MS);
    return { date: d, dateKey: dk };
  }
  const d = dt ? new Date(dt) : new Date();
  if (Number.isNaN(d.getTime())) {
    throw new ErpError(400, 'INVALID_DATE', 'Invalid transaction date');
  }
  return { date: d, dateKey: getIstDateKey(d) };
}

async function applyBalanceDelta(
  accountId: mongoose.Types.ObjectId | string,
  deltaPaise: number,
  session?: mongoose.ClientSession
) {
  if (!deltaPaise) return null;
  if (typeof FinancialAccount.findOneAndUpdate === 'function' && (mongoose.connection.readyState === 1 || (FinancialAccount.findOneAndUpdate as any)?.mock)) {
    const updated: any = await FinancialAccount.findOneAndUpdate(
      { _id: accountId },
      { $inc: { currentBalancePaise: deltaPaise } },
      { new: true, ...(session ? { session } : {}) }
    );
    if (updated) {
      updated.currentBalance = fromPaise(Number(updated.currentBalancePaise || 0));
      if (typeof updated.save === 'function') await updated.save(session ? { session } : undefined);
      return updated;
    }
  }
  const acc: any = await FinancialAccount.findById(accountId).session(session || null);
  if (acc) {
    acc.currentBalancePaise = Number(acc.currentBalancePaise || 0) + deltaPaise;
    acc.currentBalance = fromPaise(acc.currentBalancePaise);
    await acc.save(session ? { session } : undefined);
    return acc;
  }
  return null;
}

export async function bootstrapDefaultAccountIfMissing(params: {
  tenantId?: string;
  accountType: 'CASH_COUNTER' | 'BANK';
  actorId?: string;
  session?: mongoose.ClientSession;
}): Promise<any | null> {
  if (!isCashBankStoreReady()) return null;
  const tenantId = params.tenantId || 'shop';
  const session = params.session || null;

  const existingDefault: any = await FinancialAccount.findOne(
    params.accountType === 'CASH_COUNTER'
      ? { tenantId, accountType: 'CASH_COUNTER', isActive: { $ne: false } }
      : { tenantId, accountType: 'BANK', isActive: { $ne: false } }
  )
    .sort({ isDefaultCashCounter: -1, isDefaultBank: -1, createdAt: 1 })
    .session(session)
    .lean();

  if (existingDefault) return existingDefault;

  const isCash = params.accountType === 'CASH_COUNTER';
  const accountCode = isCash ? 'CASH-MAIN' : 'BANK-SETTLEMENT';
  try {
    const [created] = await FinancialAccount.create(
      [
        {
          tenantId,
          accountCode,
          accountName: isCash ? 'Shop Cash Counter' : 'Primary Bank Account (Setup Pending)',
          accountType: params.accountType,
          isDefaultCashCounter: isCash,
          isDefaultBank: !isCash,
          isDefaultUpi: false,
          directToLinkedBank: false,
          openingBalancePaise: 0,
          openingBalance: 0,
          openingBalanceApproved: false,
          openingBalanceNotes:
            'System default zero-opening account created automatically; Owner verification required before setting opening balance.',
          currentBalancePaise: 0,
          currentBalance: 0,
          isActive: true,
          isSystem: true,
          auditHistory: [
            {
              action: 'AUTO_BOOTSTRAP_UNCONFIGURED',
              actorId: params.actorId || 'system',
              at: new Date(),
              reason: 'Auto-initialized zero-opening default account without fabricating opening balance',
              newBalancePaise: 0,
            },
          ],
          createdBy: params.actorId || 'system',
        },
      ],
      session ? { session } : undefined
    );
    return typeof created.toObject === 'function' ? created.toObject() : created;
  } catch (err: any) {
    if (err?.code === 11000) {
      return FinancialAccount.findOne({ tenantId, accountCode }).session(session).lean();
    }
    throw err;
  }
}

/**
 * Resolves the authoritative target FinancialAccount for a transaction.
 * Enforces Requirement 2: if a UPI account has `directToLinkedBank === true`,
 * credits route directly to the linked Bank Account rather than creating a duplicate asset balance.
 */
export async function resolveTargetFinancialAccount(params: {
  tenantId?: string;
  financialAccountId?: string;
  paymentMethod?: string;
  actorId?: string;
  session?: mongoose.ClientSession;
}): Promise<any | null> {
  if (!isCashBankStoreReady()) return null;
  const tenantId = params.tenantId || 'shop';
  const session = params.session || null;

  if (params.financialAccountId) {
    if (!mongoose.Types.ObjectId.isValid(String(params.financialAccountId))) {
      throw new ErpError(400, 'INVALID_ACCOUNT_ID', 'Invalid financialAccountId');
    }
    const acc: any = await FinancialAccount.findById(params.financialAccountId).session(session).lean();
    if (!acc || acc.tenantId !== tenantId) {
      throw new ErpError(404, 'ACCOUNT_NOT_FOUND', 'Financial account not found');
    }
    if (acc.isActive === false) {
      throw new ErpError(409, 'ACCOUNT_INACTIVE', `Financial account "${acc.accountName}" is inactive`);
    }
    if (acc.accountType === 'UPI_CLEARING' && acc.directToLinkedBank && acc.linkedBankAccountId) {
      const bank: any = await FinancialAccount.findById(acc.linkedBankAccountId).session(session).lean();
      if (bank && bank.isActive !== false) return bank;
    }
    return acc;
  }

  const method = String(params.paymentMethod || 'Cash');
  if (method === 'Cash') {
    const cashAcc: any = await FinancialAccount.findOne({
      tenantId,
      accountType: 'CASH_COUNTER',
      isActive: { $ne: false },
    })
      .sort({ isDefaultCashCounter: -1, createdAt: 1 })
      .session(session)
      .lean();
    if (cashAcc) return cashAcc;
    return bootstrapDefaultAccountIfMissing({
      tenantId,
      accountType: 'CASH_COUNTER',
      actorId: params.actorId,
      session: params.session,
    });
  }

  if (method === 'UPI') {
    const upiAcc: any = await FinancialAccount.findOne({
      tenantId,
      accountType: 'UPI_CLEARING',
      isActive: { $ne: false },
    })
      .sort({ isDefaultUpi: -1, createdAt: 1 })
      .session(session)
      .lean();
    if (upiAcc) {
      if (upiAcc.directToLinkedBank && upiAcc.linkedBankAccountId) {
        const linked: any = await FinancialAccount.findById(upiAcc.linkedBankAccountId).session(session).lean();
        if (linked && linked.isActive !== false) return linked;
      }
      return upiAcc;
    }
  }

  const bankAcc: any = await FinancialAccount.findOne({
    tenantId,
    accountType: 'BANK',
    isActive: { $ne: false },
  })
    .sort({ isDefaultBank: -1, createdAt: 1 })
    .session(session)
    .lean();
  if (bankAcc) return bankAcc;

  return bootstrapDefaultAccountIfMissing({
    tenantId,
    accountType: 'BANK',
    actorId: params.actorId,
    session: params.session,
  });
}

export interface PostFinancialMovementInput {
  tenantId?: string;
  transactionDate?: string | Date;
  postingDate?: string | Date;
  sourceModule: MoneyMovementSource;
  sourceId: string | mongoose.Types.ObjectId;
  sourceNumber?: string;
  sourceEventKey?: string;
  financialAccountId?: string | mongoose.Types.ObjectId;
  accountDoc?: any;
  direction: 'MONEY_IN' | 'MONEY_OUT';
  amountPaise: number;
  paymentMethod: 'Cash' | 'UPI' | 'Bank' | 'Cheque' | 'Internal Transfer' | 'Other';
  referenceNumber?: string;
  utrNumber?: string;
  counterpartyType?: FinancialCounterpartyType;
  counterpartyId?: string;
  counterpartyName?: string;
  transferGroupId?: string;
  linkedAccountId?: string | mongoose.Types.ObjectId;
  linkedAccountName?: string;
  isReversal?: boolean;
  reversalOfTransactionId?: string | mongoose.Types.ObjectId;
  reversalReason?: string;
  notes?: string;
  attachmentUrl?: string;
  recordedBy: string;
  recordedByName?: string;
  verifiedBy?: string;
  verifiedByName?: string;
  verifiedAt?: Date;
  idempotencyKey?: string;
}

/**
 * Posts one canonical Money In / Money Out movement to the FinancialTransaction register
 * and updates FinancialAccount balance atomically. Idempotent by source tuple & idempotencyKey.
 */
export async function postFinancialTransaction(
  input: PostFinancialMovementInput,
  session?: mongoose.ClientSession
): Promise<{ transaction: any | null; _idempotent: boolean; skipped?: boolean }> {
  if (!isCashBankStoreReady()) {
    return { transaction: null, _idempotent: false, skipped: true };
  }

  const tenantId = input.tenantId || 'shop';
  const sourceId = String(input.sourceId);
  const sourceEventKey = String(input.sourceEventKey || 'default').trim() || 'default';
  const amtP = Math.round(Number(input.amountPaise || 0));
  if (!Number.isFinite(amtP) || amtP <= 0) {
    throw new ErpError(400, 'INVALID_TX_AMOUNT', 'Transaction amountPaise must be > 0');
  }

  const cleanKey = input.idempotencyKey ? String(input.idempotencyKey).trim() : undefined;
  if (cleanKey) {
    const byKey = await FinancialTransaction.findOne({ idempotencyKey: cleanKey })
      .session(session || null)
      .lean();
    if (byKey) return { transaction: byKey, _idempotent: true };
  }

  const existingBySource = await FinancialTransaction.findOne({
    tenantId,
    sourceModule: input.sourceModule,
    sourceId,
    sourceEventKey,
  })
    .session(session || null)
    .lean();
  if (existingBySource) {
    return { transaction: existingBySource, _idempotent: true };
  }

  const account =
    input.accountDoc ||
    (await resolveTargetFinancialAccount({
      tenantId,
      financialAccountId: input.financialAccountId ? String(input.financialAccountId) : undefined,
      paymentMethod: input.paymentMethod,
      actorId: input.recordedBy,
      session,
    }));
  if (!account) {
    return { transaction: null, _idempotent: false, skipped: true };
  }

  const txTiming = toIstDateKeySafe(input.transactionDate);
  const postTiming = toIstDateKeySafe(input.postingDate || new Date());
  const transactionRef = await nextSequenceNumber('FTX', {
    tenantId,
    dateScope: 'day',
    session,
  });

  const [created] = await FinancialTransaction.create(
    [
      {
        tenantId,
        transactionRef,
        transactionDate: txTiming.date,
        transactionDateKey: txTiming.dateKey,
        postingDate: postTiming.date,
        postingDateKey: postTiming.dateKey,
        sourceModule: input.sourceModule,
        sourceId,
        sourceNumber: input.sourceNumber?.trim(),
        sourceEventKey,
        accountId: account._id,
        accountName: account.accountName,
        accountType: account.accountType,
        direction: input.direction,
        amountPaise: amtP,
        amount: fromPaise(amtP),
        paymentMethod: input.paymentMethod,
        referenceNumber: input.referenceNumber?.trim(),
        utrNumber: (input.utrNumber || input.referenceNumber)?.trim(),
        counterpartyType: input.counterpartyType || 'OTHER',
        counterpartyId: input.counterpartyId ? String(input.counterpartyId) : undefined,
        counterpartyName: input.counterpartyName?.trim(),
        verificationStatus: 'POSTED',
        ...(input.transferGroupId ? { transferGroupId: input.transferGroupId } : {}),
        ...(input.linkedAccountId ? { linkedAccountId: input.linkedAccountId } : {}),
        ...(input.linkedAccountName ? { linkedAccountName: input.linkedAccountName } : {}),
        isReversal: Boolean(input.isReversal),
        ...(input.reversalOfTransactionId
          ? { reversalOfTransactionId: input.reversalOfTransactionId }
          : {}),
        ...(input.reversalReason ? { reversalReason: input.reversalReason.trim() } : {}),
        notes: input.notes?.trim(),
        attachmentUrl: input.attachmentUrl?.trim(),
        recordedBy: input.recordedBy,
        recordedByName: input.recordedByName?.trim(),
        verifiedBy: input.verifiedBy || input.recordedBy,
        verifiedByName: (input.verifiedByName || input.recordedByName)?.trim(),
        verifiedAt: input.verifiedAt || postTiming.date,
        auditHistory: [
          {
            action: input.isReversal ? 'REVERSAL_POSTED' : 'POSTED',
            actorId: input.verifiedBy || input.recordedBy,
            actorName: (input.verifiedByName || input.recordedByName)?.trim(),
            at: postTiming.date,
            reason: input.reversalReason || input.notes,
          },
        ],
        ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
      },
    ],
    session ? { session } : undefined
  );

  const delta = input.direction === 'MONEY_IN' ? amtP : -amtP;
  await applyBalanceDelta(account._id, delta, session);

  return { transaction: created, _idempotent: false };
}

/**
 * Extensible hook prepared cleanly for Phase 4 Buyer Payments integration in later phases.
 * Do not call until owner enables Buyer Payment -> Cash/Bank accounting bridge.
 */
export async function postExternalSourceMovement(
  input: Omit<PostFinancialMovementInput, 'sourceModule'> & { sourceModule?: MoneyMovementSource },
  session?: mongoose.ClientSession
) {
  return postFinancialTransaction(
    {
      ...input,
      sourceModule: input.sourceModule || 'BUYER_PAYMENT_HOOK',
    },
    session
  );
}

/**
 * Audited reversal of previously posted register entries by source reference.
 * Preserves the original entry, marks it REVERSED, posts an opposite counter-entry, and updates balance.
 */
export async function reverseFinancialTransactionsBySource(params: {
  tenantId?: string;
  sourceId: string | mongoose.Types.ObjectId;
  sourceModule?: MoneyMovementSource;
  sourceModules?: MoneyMovementSource[];
  sourceEventKey?: string;
  reason: string;
  reversedBy: string;
  reversedByName?: string;
  session?: mongoose.ClientSession;
}): Promise<{ reversedCount: number; reversalTransactions: any[] }> {
  if (!isCashBankStoreReady()) {
    return { reversedCount: 0, reversalTransactions: [] };
  }
  const tenantId = params.tenantId || 'shop';
  const cleanReason = String(params.reason || '').trim() || 'Audited source transaction reversal';
  const filter: any = {
    tenantId,
    sourceId: String(params.sourceId),
    verificationStatus: 'POSTED',
    isReversal: { $ne: true },
  };
  if (params.sourceModule) filter.sourceModule = params.sourceModule;
  else if (Array.isArray(params.sourceModules) && params.sourceModules.length > 0) {
    filter.sourceModule = { $in: params.sourceModules };
  }
  if (params.sourceEventKey) filter.sourceEventKey = params.sourceEventKey;

  const originals: any[] = await FinancialTransaction.find(filter)
    .session(params.session || null);
  const reversalTransactions: any[] = [];
  const now = new Date();

  for (const orig of originals) {
    const revEventKey = `${orig.sourceEventKey}:rev:${String(orig._id)}`;
    const oppositeDir = orig.direction === 'MONEY_IN' ? 'MONEY_OUT' : 'MONEY_IN';

    const { transaction: revTx, _idempotent } = await postFinancialTransaction(
      {
        tenantId,
        transactionDate: now,
        postingDate: now,
        sourceModule: orig.sourceModule,
        sourceId: orig.sourceId,
        sourceNumber: orig.sourceNumber ? `REV-${orig.sourceNumber}` : `REV-${orig.transactionRef}`,
        sourceEventKey: revEventKey,
        financialAccountId: String(orig.accountId),
        direction: oppositeDir,
        amountPaise: orig.amountPaise,
        paymentMethod: orig.paymentMethod,
        referenceNumber: orig.referenceNumber,
        utrNumber: orig.utrNumber,
        counterpartyType: orig.counterpartyType,
        counterpartyId: orig.counterpartyId,
        counterpartyName: orig.counterpartyName,
        isReversal: true,
        reversalOfTransactionId: orig._id,
        reversalReason: cleanReason,
        notes: `Reversal of ${orig.transactionRef}: ${cleanReason}`,
        recordedBy: params.reversedBy,
        recordedByName: params.reversedByName,
        verifiedBy: params.reversedBy,
        verifiedByName: params.reversedByName,
        verifiedAt: now,
      },
      params.session
    );

    if (!_idempotent && revTx) {
      orig.verificationStatus = 'REVERSED';
      orig.reversalTransactionId = revTx._id;
      orig.reversalReason = cleanReason;
      orig.auditHistory = orig.auditHistory || [];
      orig.auditHistory.push({
        action: 'MARKED_REVERSED',
        actorId: params.reversedBy,
        actorName: params.reversedByName,
        at: now,
        reason: cleanReason,
        metadata: { reversalTransactionId: revTx._id, reversalRef: revTx.transactionRef },
      });
      await orig.save(params.session ? { session: params.session } : undefined);
      reversalTransactions.push(revTx);
    }
  }

  return { reversedCount: reversalTransactions.length, reversalTransactions };
}

// ══════════════════════════════════════════════════════════════════════════════
// Account Master Management, Opening Balances, Adjustments & Reconciliations
// ══════════════════════════════════════════════════════════════════════════════

export async function createFinancialAccount(params: {
  tenantId?: string;
  accountCode?: string;
  accountName: string;
  accountType: FinancialAccountType;
  isDefaultCashCounter?: boolean;
  isDefaultBank?: boolean;
  isDefaultUpi?: boolean;
  directToLinkedBank?: boolean;
  linkedBankAccountId?: string;
  openingBalance?: number;
  openingBalancePaise?: number;
  openingBalanceDate?: string;
  openingBalanceMode?: 'UNCONFIGURED' | 'CUTOFF_DATE' | 'FULL_HISTORICAL_BACKFILL';
  openingCutoffDate?: string;
  approveOpeningImmediately?: boolean;
  openingBalanceNotes?: string;
  bankName?: string;
  branchName?: string;
  accountHolderName?: string;
  accountNumber?: string;
  maskedAccountNumber?: string;
  ifscCode?: string;
  upiId?: string;
  notes?: string;
  actorId: string;
  actorName?: string;
}) {
  const tenantId = params.tenantId || 'shop';
  const accountName = String(params.accountName || '').trim();
  if (!accountName) throw new ErpError(400, 'ACCOUNT_NAME_REQUIRED', 'accountName is required');
  if (!FINANCIAL_ACCOUNT_TYPES.includes(params.accountType)) {
    throw new ErpError(400, 'INVALID_ACCOUNT_TYPE', `Unsupported accountType: ${params.accountType}`);
  }

  const openP =
    params.openingBalancePaise != null
      ? Math.round(Number(params.openingBalancePaise))
      : toPaiseOptional(params.openingBalance) ?? 0;
  if (!Number.isFinite(openP) || openP < 0) {
    throw new ErpError(400, 'INVALID_OPENING_BALANCE', 'Opening balance must be >= 0');
  }

  if (openP > 0 && !params.approveOpeningImmediately) {
    throw new ErpError(
      400,
      'OPENING_BALANCE_APPROVAL_REQUIRED',
      'Non-zero opening balance requires explicit authorized approval confirmation (approveOpeningImmediately).'
    );
  }

  return withTransaction(async (session) => {
    const code =
      String(params.accountCode || '')
        .trim()
        .toUpperCase() ||
      (await nextSequenceNumber('FAC', { tenantId, dateScope: 'year', session }));

    const dup = await FinancialAccount.findOne({ tenantId, accountCode: code }).session(session);
    if (dup) throw new ErpError(409, 'ACCOUNT_CODE_EXISTS', `Account code ${code} already exists`);

    let linkedBank: any = null;
    if (params.linkedBankAccountId) {
      if (!mongoose.Types.ObjectId.isValid(params.linkedBankAccountId)) {
        throw new ErpError(400, 'INVALID_LINKED_BANK', 'Invalid linkedBankAccountId');
      }
      linkedBank = await FinancialAccount.findById(params.linkedBankAccountId).session(session);
      if (!linkedBank || linkedBank.accountType !== 'BANK') {
        throw new ErpError(400, 'INVALID_LINKED_BANK', 'Linked account must be an active BANK account');
      }
    }
    if (params.directToLinkedBank && params.accountType === 'UPI_CLEARING' && !linkedBank) {
      throw new ErpError(400, 'LINKED_BANK_REQUIRED', 'directToLinkedBank requires selecting linkedBankAccountId');
    }

    if (params.isDefaultCashCounter && params.accountType === 'CASH_COUNTER') {
      await FinancialAccount.updateMany(
        { tenantId, accountType: 'CASH_COUNTER', isDefaultCashCounter: true },
        { $set: { isDefaultCashCounter: false } },
        { session }
      );
    }
    if (params.isDefaultBank && params.accountType === 'BANK') {
      await FinancialAccount.updateMany(
        { tenantId, accountType: 'BANK', isDefaultBank: true },
        { $set: { isDefaultBank: false } },
        { session }
      );
    }
    if (params.isDefaultUpi && params.accountType === 'UPI_CLEARING') {
      await FinancialAccount.updateMany(
        { tenantId, accountType: 'UPI_CLEARING', isDefaultUpi: true },
        { $set: { isDefaultUpi: false } },
        { session }
      );
    }

    const now = new Date();
    const openDate = (params.openingBalanceDate || getIstDateKey(now)).slice(0, 10);
    const approvedOpening = openP === 0 ? Boolean(params.approveOpeningImmediately) : true;
    const openingMode = approvedOpening
      ? params.openingBalanceMode === 'FULL_HISTORICAL_BACKFILL'
        ? 'FULL_HISTORICAL_BACKFILL'
        : 'CUTOFF_DATE'
      : 'UNCONFIGURED';
    const openingCutoffDate =
      openingMode === 'CUTOFF_DATE' ? (params.openingCutoffDate || openDate).slice(0, 10) : undefined;
    const maskedAcc = maskBankAccountNumber(params.maskedAccountNumber || params.accountNumber);

    const [account] = await FinancialAccount.create(
      [
        {
          tenantId,
          accountCode: code,
          accountName,
          accountType: params.accountType,
          isDefaultCashCounter: params.accountType === 'CASH_COUNTER' && Boolean(params.isDefaultCashCounter),
          isDefaultBank: params.accountType === 'BANK' && Boolean(params.isDefaultBank),
          isDefaultUpi: params.accountType === 'UPI_CLEARING' && Boolean(params.isDefaultUpi),
          directToLinkedBank: params.accountType === 'UPI_CLEARING' && Boolean(params.directToLinkedBank),
          linkedBankAccountId: linkedBank?._id,
          linkedBankAccountName: linkedBank?.accountName,
          openingBalancePaise: openP,
          openingBalance: fromPaise(openP),
          openingBalanceDate: openDate,
          openingBalanceMode: openingMode,
          ...(openingCutoffDate ? { openingCutoffDate } : {}),
          openingBalanceApproved: approvedOpening,
          ...(approvedOpening
            ? {
                openingBalanceApprovedBy: params.actorId,
                openingBalanceApprovedByName: params.actorName,
                openingBalanceApprovedAt: now,
              }
            : {}),
          openingBalanceNotes: params.openingBalanceNotes?.trim(),
          currentBalancePaise: openP,
          currentBalance: fromPaise(openP),
          bankName: params.bankName?.trim(),
          branchName: params.branchName?.trim(),
          accountHolderName: params.accountHolderName?.trim(),
          maskedAccountNumber: maskedAcc,
          ifscCode: params.ifscCode?.trim()?.toUpperCase(),
          upiId: params.upiId?.trim(),
          notes: params.notes?.trim(),
          isActive: true,
          auditHistory: [
            {
              action: 'ACCOUNT_CREATED',
              actorId: params.actorId,
              actorName: params.actorName,
              at: now,
              reason: params.openingBalanceNotes || params.notes || 'Account created',
              newBalancePaise: openP,
            },
          ],
          createdBy: params.actorId,
          createdByName: params.actorName,
        },
      ],
      { session }
    );

    await logAudit({
      tenantId,
      action: 'FINANCIAL_ACCOUNT_CREATE',
      userId: params.actorId,
      collection: 'financialaccounts',
      documentId: account._id,
      before: null,
      after: account.toObject(),
      session,
    });

    return account;
  });
}

export async function updateFinancialAccount(params: {
  tenantId?: string;
  accountId: string;
  accountName?: string;
  isDefaultCashCounter?: boolean;
  isDefaultBank?: boolean;
  isDefaultUpi?: boolean;
  directToLinkedBank?: boolean;
  linkedBankAccountId?: string | null;
  bankName?: string;
  branchName?: string;
  accountHolderName?: string;
  accountNumber?: string;
  maskedAccountNumber?: string;
  ifscCode?: string;
  upiId?: string;
  notes?: string;
  isActive?: boolean;
  reason?: string;
  actorId: string;
  actorName?: string;
}) {
  const tenantId = params.tenantId || 'shop';
  return withTransaction(async (session) => {
    const acc: any = await FinancialAccount.findById(params.accountId).session(session);
    if (!acc || acc.tenantId !== tenantId) throw new ErpError(404, 'ACCOUNT_NOT_FOUND', 'Financial account not found');
    const before = acc.toObject();

    if (params.accountName !== undefined) {
      const n = String(params.accountName).trim();
      if (!n) throw new ErpError(400, 'ACCOUNT_NAME_REQUIRED', 'accountName cannot be empty');
      acc.accountName = n;
    }
    if (params.bankName !== undefined) acc.bankName = params.bankName.trim();
    if (params.branchName !== undefined) acc.branchName = params.branchName.trim();
    if (params.accountHolderName !== undefined) acc.accountHolderName = params.accountHolderName.trim();
    if (params.maskedAccountNumber !== undefined || params.accountNumber !== undefined) {
      acc.maskedAccountNumber = maskBankAccountNumber(params.maskedAccountNumber ?? params.accountNumber);
    }
    if (params.ifscCode !== undefined) acc.ifscCode = params.ifscCode.trim().toUpperCase();
    if (params.upiId !== undefined) acc.upiId = params.upiId.trim();
    if (params.notes !== undefined) acc.notes = params.notes.trim();
    if (params.isActive !== undefined) acc.isActive = Boolean(params.isActive);

    if (params.linkedBankAccountId !== undefined) {
      if (!params.linkedBankAccountId) {
        acc.linkedBankAccountId = undefined;
        acc.linkedBankAccountName = undefined;
        acc.directToLinkedBank = false;
      } else {
        const linked: any = await FinancialAccount.findById(params.linkedBankAccountId).session(session);
        if (!linked || linked.accountType !== 'BANK') {
          throw new ErpError(400, 'INVALID_LINKED_BANK', 'Linked account must be a valid BANK account');
        }
        acc.linkedBankAccountId = linked._id;
        acc.linkedBankAccountName = linked.accountName;
      }
    }
    if (params.directToLinkedBank !== undefined && acc.accountType === 'UPI_CLEARING') {
      if (params.directToLinkedBank && !acc.linkedBankAccountId) {
        throw new ErpError(400, 'LINKED_BANK_REQUIRED', 'Select linkedBankAccountId before marking directToLinkedBank');
      }
      acc.directToLinkedBank = Boolean(params.directToLinkedBank);
    }

    if (params.isDefaultCashCounter && acc.accountType === 'CASH_COUNTER') {
      await FinancialAccount.updateMany(
        { tenantId, accountType: 'CASH_COUNTER', _id: { $ne: acc._id } },
        { $set: { isDefaultCashCounter: false } },
        { session }
      );
      acc.isDefaultCashCounter = true;
    }
    if (params.isDefaultBank && acc.accountType === 'BANK') {
      await FinancialAccount.updateMany(
        { tenantId, accountType: 'BANK', _id: { $ne: acc._id } },
        { $set: { isDefaultBank: false } },
        { session }
      );
      acc.isDefaultBank = true;
    }
    if (params.isDefaultUpi && acc.accountType === 'UPI_CLEARING') {
      await FinancialAccount.updateMany(
        { tenantId, accountType: 'UPI_CLEARING', _id: { $ne: acc._id } },
        { $set: { isDefaultUpi: false } },
        { session }
      );
      acc.isDefaultUpi = true;
    }

    acc.updatedBy = params.actorId;
    acc.auditHistory = acc.auditHistory || [];
    acc.auditHistory.push({
      action: 'ACCOUNT_UPDATED',
      actorId: params.actorId,
      actorName: params.actorName,
      at: new Date(),
      reason: params.reason?.trim() || 'Metadata updated',
    });
    await acc.save({ session });

    await logAudit({
      tenantId,
      action: 'FINANCIAL_ACCOUNT_UPDATE',
      userId: params.actorId,
      collection: 'financialaccounts',
      documentId: acc._id,
      before,
      after: acc.toObject(),
      reason: params.reason,
      session,
    });

    return acc;
  });
}

export async function approveAccountOpeningBalance(params: {
  tenantId?: string;
  accountId: string;
  openingBalance?: number;
  openingBalancePaise?: number;
  openingBalanceDate?: string;
  openingBalanceMode?: 'CUTOFF_DATE' | 'FULL_HISTORICAL_BACKFILL';
  openingCutoffDate?: string;
  reason: string;
  actorId: string;
  actorName?: string;
}) {
  const tenantId = params.tenantId || 'shop';
  const cleanReason = String(params.reason || '').trim();
  if (!cleanReason) {
    throw new ErpError(400, 'REASON_REQUIRED', 'Audit reason is mandatory to approve or modify opening balance');
  }
  const openP =
    params.openingBalancePaise != null
      ? Math.round(Number(params.openingBalancePaise))
      : toPaiseOptional(params.openingBalance);
  if (openP == null || !Number.isFinite(openP) || openP < 0) {
    throw new ErpError(400, 'INVALID_OPENING_BALANCE', 'Valid non-negative openingBalance is required');
  }

  return withTransaction(async (session) => {
    const acc: any = await FinancialAccount.findById(params.accountId).session(session);
    if (!acc || acc.tenantId !== tenantId) throw new ErpError(404, 'ACCOUNT_NOT_FOUND', 'Financial account not found');
    const before = acc.toObject();
    const prevOpenP = Number(acc.openingBalancePaise || 0);
    const diffP = openP - prevOpenP;
    const now = new Date();
    const openDate = (params.openingBalanceDate || acc.openingBalanceDate || getIstDateKey(now)).slice(0, 10);
    const mode =
      params.openingBalanceMode === 'FULL_HISTORICAL_BACKFILL'
        ? 'FULL_HISTORICAL_BACKFILL'
        : params.openingBalanceMode === 'CUTOFF_DATE'
          ? 'CUTOFF_DATE'
          : acc.openingBalanceMode === 'FULL_HISTORICAL_BACKFILL'
            ? 'FULL_HISTORICAL_BACKFILL'
            : 'CUTOFF_DATE';
    const cutoffDate =
      mode === 'CUTOFF_DATE'
        ? (params.openingCutoffDate || openDate).slice(0, 10)
        : undefined;

    acc.openingBalancePaise = openP;
    acc.openingBalance = fromPaise(openP);
    acc.openingBalanceDate = openDate;
    acc.openingBalanceMode = mode;
    acc.openingCutoffDate = cutoffDate;
    acc.openingBalanceApproved = true;
    acc.openingBalanceApprovedBy = params.actorId;
    acc.openingBalanceApprovedByName = params.actorName;
    acc.openingBalanceApprovedAt = now;
    acc.openingBalanceNotes = cleanReason;
    acc.currentBalancePaise = Number(acc.currentBalancePaise || 0) + diffP;
    acc.currentBalance = fromPaise(acc.currentBalancePaise);
    acc.updatedBy = params.actorId;
    acc.auditHistory = acc.auditHistory || [];
    acc.auditHistory.push({
      action: 'OPENING_BALANCE_APPROVED',
      actorId: params.actorId,
      actorName: params.actorName,
      at: now,
      reason: cleanReason,
      previousBalancePaise: prevOpenP,
      newBalancePaise: openP,
    });
    await acc.save({ session });

    await logAudit({
      tenantId,
      action: 'FINANCIAL_ACCOUNT_OPENING_APPROVE',
      userId: params.actorId,
      collection: 'financialaccounts',
      documentId: acc._id,
      before,
      after: acc.toObject(),
      reason: cleanReason,
      session,
    });

    return acc;
  });
}

export async function adjustFinancialAccountBalance(params: {
  tenantId?: string;
  accountId: string;
  direction: 'MONEY_IN' | 'MONEY_OUT';
  amount?: number;
  amountPaise?: number;
  adjustmentDate?: string | Date;
  reason: string;
  referenceNumber?: string;
  idempotencyKey?: string;
  actorId: string;
  actorName?: string;
}) {
  const tenantId = params.tenantId || 'shop';
  const cleanReason = String(params.reason || '').trim();
  if (!cleanReason) {
    throw new ErpError(400, 'REASON_REQUIRED', 'Mandatory audit reason is required for balance adjustment');
  }
  const amtP =
    params.amountPaise != null
      ? Math.round(Number(params.amountPaise))
      : toPaiseOptional(params.amount) ?? 0;
  if (!Number.isFinite(amtP) || amtP <= 0) {
    throw new ErpError(400, 'INVALID_AMOUNT', 'Adjustment amount must be > 0');
  }

  return withTransaction(async (session) => {
    const acc: any = await FinancialAccount.findById(params.accountId).session(session);
    if (!acc || acc.tenantId !== tenantId) throw new ErpError(404, 'ACCOUNT_NOT_FOUND', 'Financial account not found');
    const prevBal = Number(acc.currentBalancePaise || 0);

    const adjId = new mongoose.Types.ObjectId();
    const { transaction, _idempotent } = await postFinancialTransaction(
      {
        tenantId,
        transactionDate: params.adjustmentDate || new Date(),
        postingDate: new Date(),
        sourceModule: 'BALANCE_ADJUSTMENT',
        sourceId: adjId,
        sourceNumber: `ADJ-${getIstDateKey()}`,
        sourceEventKey: params.idempotencyKey || String(adjId),
        accountDoc: acc,
        direction: params.direction,
        amountPaise: amtP,
        paymentMethod: acc.accountType === 'CASH_COUNTER' ? 'Cash' : 'Bank',
        referenceNumber: params.referenceNumber,
        counterpartyType: 'OTHER',
        counterpartyName: 'Authorized Balance Adjustment',
        notes: cleanReason,
        recordedBy: params.actorId,
        recordedByName: params.actorName,
        verifiedBy: params.actorId,
        verifiedByName: params.actorName,
        idempotencyKey: params.idempotencyKey,
      },
      session
    );

    const updatedAcc: any = await FinancialAccount.findById(acc._id).session(session);
    if (!_idempotent && updatedAcc) {
      updatedAcc.auditHistory = updatedAcc.auditHistory || [];
      updatedAcc.auditHistory.push({
        action: 'BALANCE_ADJUSTMENT',
        actorId: params.actorId,
        actorName: params.actorName,
        at: new Date(),
        reason: cleanReason,
        previousBalancePaise: prevBal,
        newBalancePaise: updatedAcc.currentBalancePaise,
      });
      await updatedAcc.save({ session });
    }

    return { account: updatedAcc || acc, transaction, _idempotent };
  });
}

export async function recordExternalStatementReconciliation(params: {
  tenantId?: string;
  accountId: string;
  externalReconciledBalance?: number;
  externalReconciledBalancePaise?: number;
  externalStatementDate?: string;
  externalStatementNote?: string;
  actorId: string;
  actorName?: string;
}) {
  const tenantId = params.tenantId || 'shop';
  const extP =
    params.externalReconciledBalancePaise != null
      ? Math.round(Number(params.externalReconciledBalancePaise))
      : toPaiseOptional(params.externalReconciledBalance);
  if (extP == null || !Number.isFinite(extP)) {
    throw new ErpError(400, 'INVALID_RECONCILED_BALANCE', 'Valid externalReconciledBalance is required');
  }

  return withTransaction(async (session) => {
    const acc: any = await FinancialAccount.findById(params.accountId).session(session);
    if (!acc || acc.tenantId !== tenantId) throw new ErpError(404, 'ACCOUNT_NOT_FOUND', 'Financial account not found');
    const before = acc.toObject();
    const now = new Date();
    acc.externalReconciledBalancePaise = extP;
    acc.externalReconciledBalance = fromPaise(extP);
    acc.externalReconciledAt = now;
    acc.externalStatementDate = (params.externalStatementDate || getIstDateKey(now)).slice(0, 10);
    acc.externalStatementNote = params.externalStatementNote?.trim();
    acc.updatedBy = params.actorId;
    acc.auditHistory = acc.auditHistory || [];
    acc.auditHistory.push({
      action: 'EXTERNAL_STATEMENT_RECONCILED',
      actorId: params.actorId,
      actorName: params.actorName,
      at: now,
      reason: params.externalStatementNote || `Statement date ${acc.externalStatementDate}`,
      newBalancePaise: extP,
      metadata: { bookBalancePaise: acc.currentBalancePaise, variancePaise: extP - (acc.currentBalancePaise || 0) },
    });
    await acc.save({ session });

    await logAudit({
      tenantId,
      action: 'FINANCIAL_ACCOUNT_RECONCILE_STATEMENT',
      userId: params.actorId,
      collection: 'financialaccounts',
      documentId: acc._id,
      before,
      after: acc.toObject(),
      session,
    });

    return acc;
  });
}

// ══════════════════════════════════════════════════════════════════════════════
// Internal Account Transfers & Capital / Loan Entries
// ══════════════════════════════════════════════════════════════════════════════

export async function createInternalAccountTransfer(params: {
  tenantId?: string;
  fromAccountId: string;
  toAccountId: string;
  amount?: number;
  amountPaise?: number;
  transferDate?: string | Date;
  transferType?: 'CASH_TO_BANK' | 'BANK_TO_CASH' | 'BANK_TO_BANK' | 'UPI_TO_BANK' | 'OTHER';
  referenceNumber?: string;
  notes?: string;
  allowOverdraft?: boolean;
  idempotencyKey?: string;
  actorId: string;
  actorName?: string;
}) {
  const tenantId = params.tenantId || 'shop';
  if (!params.fromAccountId || !params.toAccountId) {
    throw new ErpError(400, 'ACCOUNTS_REQUIRED', 'fromAccountId and toAccountId are required');
  }
  if (String(params.fromAccountId) === String(params.toAccountId)) {
    throw new ErpError(400, 'SAME_ACCOUNT_TRANSFER', 'Source and destination accounts must be different');
  }
  const amtP =
    params.amountPaise != null
      ? Math.round(Number(params.amountPaise))
      : toPaiseOptional(params.amount) ?? 0;
  if (!Number.isFinite(amtP) || amtP <= 0) {
    throw new ErpError(400, 'INVALID_TRANSFER_AMOUNT', 'Transfer amount must be > 0');
  }
  const cleanKey = params.idempotencyKey ? String(params.idempotencyKey).trim() : undefined;

  return withTransaction(async (session) => {
    if (cleanKey) {
      const existingOut: any = await FinancialTransaction.findOne({ idempotencyKey: `${cleanKey}:out` }).session(session).lean();
      const existingIn: any = await FinancialTransaction.findOne({ idempotencyKey: `${cleanKey}:in` }).session(session).lean();
      if (existingOut && existingIn) {
        return {
          transferGroupId: existingOut.transferGroupId,
          debitTransaction: existingOut,
          creditTransaction: existingIn,
          _idempotent: true,
        };
      }
    }

    const [fromAcc, toAcc] = await Promise.all([
      FinancialAccount.findById(params.fromAccountId).session(session) as Promise<any>,
      FinancialAccount.findById(params.toAccountId).session(session) as Promise<any>,
    ]);
    if (!fromAcc || fromAcc.tenantId !== tenantId) {
      throw new ErpError(404, 'SOURCE_ACCOUNT_NOT_FOUND', 'Source financial account not found');
    }
    if (!toAcc || toAcc.tenantId !== tenantId) {
      throw new ErpError(404, 'DEST_ACCOUNT_NOT_FOUND', 'Destination financial account not found');
    }
    if (fromAcc.isActive === false || toAcc.isActive === false) {
      throw new ErpError(409, 'ACCOUNT_INACTIVE', 'Both source and destination accounts must be active');
    }
    if (!params.allowOverdraft && Number(fromAcc.currentBalancePaise || 0) < amtP) {
      throw new ErpError(
        409,
        'INSUFFICIENT_FUNDS',
        `Transfer of ₹${fromPaise(amtP)} exceeds available book balance ₹${fromPaise(fromAcc.currentBalancePaise || 0)} in "${fromAcc.accountName}".`
      );
    }

    const transferGroupId = await nextSequenceNumber('XFR', { tenantId, dateScope: 'day', session });
    const txTiming = toIstDateKeySafe(params.transferDate);
    const derivedType =
      params.transferType ||
      (fromAcc.accountType === 'CASH_COUNTER' && toAcc.accountType === 'BANK'
        ? 'CASH_TO_BANK'
        : fromAcc.accountType === 'BANK' && toAcc.accountType === 'CASH_COUNTER'
          ? 'BANK_TO_CASH'
          : fromAcc.accountType === 'UPI_CLEARING' && toAcc.accountType === 'BANK'
            ? 'UPI_TO_BANK'
            : fromAcc.accountType === 'BANK' && toAcc.accountType === 'BANK'
              ? 'BANK_TO_BANK'
              : 'OTHER');

    const { transaction: debitTransaction } = await postFinancialTransaction(
      {
        tenantId,
        transactionDate: txTiming.date,
        postingDate: new Date(),
        sourceModule: 'INTERNAL_TRANSFER',
        sourceId: transferGroupId,
        sourceNumber: transferGroupId,
        sourceEventKey: `${transferGroupId}:out`,
        accountDoc: fromAcc,
        direction: 'MONEY_OUT',
        amountPaise: amtP,
        paymentMethod: 'Internal Transfer',
        referenceNumber: params.referenceNumber,
        counterpartyType: 'INTERNAL_ACCOUNT',
        counterpartyId: String(toAcc._id),
        counterpartyName: toAcc.accountName,
        transferGroupId,
        linkedAccountId: toAcc._id,
        linkedAccountName: toAcc.accountName,
        notes: params.notes || `${derivedType}: ${fromAcc.accountName} -> ${toAcc.accountName}`,
        recordedBy: params.actorId,
        recordedByName: params.actorName,
        verifiedBy: params.actorId,
        verifiedByName: params.actorName,
        ...(cleanKey ? { idempotencyKey: `${cleanKey}:out` } : {}),
      },
      session
    );

    const { transaction: creditTransaction } = await postFinancialTransaction(
      {
        tenantId,
        transactionDate: txTiming.date,
        postingDate: new Date(),
        sourceModule: 'INTERNAL_TRANSFER',
        sourceId: transferGroupId,
        sourceNumber: transferGroupId,
        sourceEventKey: `${transferGroupId}:in`,
        accountDoc: toAcc,
        direction: 'MONEY_IN',
        amountPaise: amtP,
        paymentMethod: 'Internal Transfer',
        referenceNumber: params.referenceNumber,
        counterpartyType: 'INTERNAL_ACCOUNT',
        counterpartyId: String(fromAcc._id),
        counterpartyName: fromAcc.accountName,
        transferGroupId,
        linkedAccountId: fromAcc._id,
        linkedAccountName: fromAcc.accountName,
        notes: params.notes || `${derivedType}: ${fromAcc.accountName} -> ${toAcc.accountName}`,
        recordedBy: params.actorId,
        recordedByName: params.actorName,
        verifiedBy: params.actorId,
        verifiedByName: params.actorName,
        ...(cleanKey ? { idempotencyKey: `${cleanKey}:in` } : {}),
      },
      session
    );

    await logAudit({
      tenantId,
      action: 'INTERNAL_ACCOUNT_TRANSFER',
      userId: params.actorId,
      collection: 'financialtransactions',
      documentId: debitTransaction._id,
      before: null,
      after: {
        transferGroupId,
        transferType: derivedType,
        fromAccountId: fromAcc._id,
        toAccountId: toAcc._id,
        amountPaise: amtP,
        debitRef: debitTransaction.transactionRef,
        creditRef: creditTransaction.transactionRef,
      },
      reason: params.notes,
      session,
    });

    return {
      transferGroupId,
      transferType: derivedType,
      debitTransaction,
      creditTransaction,
      _idempotent: false,
    };
  });
}

export async function createCapitalOrLoanEntry(params: {
  tenantId?: string;
  entryType: 'CAPITAL_CONTRIBUTION' | 'CAPITAL_DRAWING' | 'LOAN_RECEIPT' | 'LOAN_REPAYMENT';
  financialAccountId: string;
  amount?: number;
  amountPaise?: number;
  entryDate?: string | Date;
  paymentMethod?: 'Cash' | 'UPI' | 'Bank' | 'Cheque';
  counterpartyName: string;
  referenceNumber?: string;
  notes?: string;
  idempotencyKey?: string;
  actorId: string;
  actorName?: string;
}) {
  const tenantId = params.tenantId || 'shop';
  const counterpartyName = String(params.counterpartyName || '').trim();
  if (!counterpartyName) {
    throw new ErpError(400, 'COUNTERPARTY_REQUIRED', 'Owner / Lender counterparty name is required');
  }
  const amtP =
    params.amountPaise != null
      ? Math.round(Number(params.amountPaise))
      : toPaiseOptional(params.amount) ?? 0;
  if (!Number.isFinite(amtP) || amtP <= 0) {
    throw new ErpError(400, 'INVALID_AMOUNT', 'Amount must be > 0');
  }

  const direction =
    params.entryType === 'CAPITAL_CONTRIBUTION' || params.entryType === 'LOAN_RECEIPT'
      ? 'MONEY_IN'
      : 'MONEY_OUT';
  const counterpartyType: FinancialCounterpartyType =
    params.entryType.startsWith('CAPITAL') ? 'OWNER_CAPITAL' : 'LENDER';
  const cleanKey = params.idempotencyKey ? String(params.idempotencyKey).trim() : undefined;

  return withTransaction(async (session) => {
    const acc: any = await resolveTargetFinancialAccount({
      tenantId,
      financialAccountId: params.financialAccountId,
      paymentMethod: params.paymentMethod || 'Bank',
      actorId: params.actorId,
      session,
    });
    if (!acc) throw new ErpError(404, 'ACCOUNT_NOT_FOUND', 'Target financial account not found');

    const entryId = new mongoose.Types.ObjectId();
    const { transaction, _idempotent } = await postFinancialTransaction(
      {
        tenantId,
        transactionDate: params.entryDate || new Date(),
        postingDate: new Date(),
        sourceModule: params.entryType,
        sourceId: entryId,
        sourceNumber: await nextSequenceNumber(
          params.entryType.startsWith('CAPITAL') ? 'CAP' : 'LON',
          { tenantId, dateScope: 'day', session }
        ),
        sourceEventKey: cleanKey || String(entryId),
        accountDoc: acc,
        direction,
        amountPaise: amtP,
        paymentMethod: params.paymentMethod || (acc.accountType === 'CASH_COUNTER' ? 'Cash' : 'Bank'),
        referenceNumber: params.referenceNumber,
        counterpartyType,
        counterpartyName,
        notes: params.notes,
        recordedBy: params.actorId,
        recordedByName: params.actorName,
        verifiedBy: params.actorId,
        verifiedByName: params.actorName,
        idempotencyKey: cleanKey,
      },
      session
    );

    if (!_idempotent && transaction) {
      await logAudit({
        tenantId,
        action: `FINANCE_${params.entryType}`,
        userId: params.actorId,
        collection: 'financialtransactions',
        documentId: transaction._id,
        before: null,
        after: typeof transaction.toObject === 'function' ? transaction.toObject() : transaction,
        session,
      });
    }

    return { transaction, _idempotent };
  });
}

// ══════════════════════════════════════════════════════════════════════════════
// Dashboard KPIs & Transaction Register Queries
// ══════════════════════════════════════════════════════════════════════════════

export async function getCashBankDashboardSummary(tenantId = 'shop') {
  const todayKey = getIstDateKey();

  const canQueryRecon =
    mongoose.connection.readyState === 1 || Boolean((FinancialReconciliationItem.find as any)?.mock);

  const [accounts, todayTxs, pendingSupPays, unclearedCheques, pendingExpenses, pendingReconItems] = await Promise.all([
    FinancialAccount.find({ tenantId }).sort({ accountType: 1, accountName: 1 }).lean(),
    FinancialTransaction.find({
      tenantId,
      transactionDateKey: todayKey,
    })
      .select('accountId direction amountPaise sourceModule paymentMethod verificationStatus isReversal')
      .lean(),
    SupplierPayment.find({ tenantId, verificationStatus: 'PENDING_VERIFICATION' })
      .select('amountPaise method chequeClearanceStatus')
      .lean(),
    SupplierPayment.find({
      tenantId,
      method: 'Cheque',
      chequeClearanceStatus: 'PENDING_CLEARANCE',
      verificationStatus: { $nin: ['REJECTED', 'REVERSED'] },
    })
      .select('amountPaise')
      .lean(),
    ShopGeneralExpense.find({ tenantId, approvalStatus: 'pending' })
      .select('amountPaise paidAmountPaise')
      .lean(),
    canQueryRecon
      ? FinancialReconciliationItem.find({ tenantId, status: 'RECONCILIATION_REQUIRED' })
          .select('amountPaise direction category')
          .lean()
      : Promise.resolve([]),
  ]);

  let cashInHandPaise = 0;
  let bankBookBalancePaise = 0;
  let upiClearingBalancePaise = 0;
  let otherBookBalancePaise = 0;

  for (const a of accounts as any[]) {
    if (a.isActive === false) continue;
    const bal = Number(a.currentBalancePaise || 0);
    if (a.accountType === 'CASH_COUNTER') cashInHandPaise += bal;
    else if (a.accountType === 'BANK') bankBookBalancePaise += bal;
    else if (a.accountType === 'UPI_CLEARING') {
      // Do not treat direct-to-bank UPI as a separate asset balance.
      if (!a.directToLinkedBank) upiClearingBalancePaise += bal;
    } else otherBookBalancePaise += bal;
  }

  const totalAvailableBookFundsPaise =
    cashInHandPaise + bankBookBalancePaise + upiClearingBalancePaise + otherBookBalancePaise;

  let todayReceiptsPaise = 0;
  let todayPaymentsPaise = 0;
  let todayInternalTransfersPaise = 0;
  for (const tx of todayTxs as any[]) {
    if (tx.sourceModule === 'INTERNAL_TRANSFER') {
      if (tx.direction === 'MONEY_OUT') todayInternalTransfersPaise += Number(tx.amountPaise || 0);
      continue;
    }
    if (tx.sourceModule === 'BALANCE_ADJUSTMENT' || tx.sourceModule === 'OPENING_BALANCE') continue;
    if (tx.direction === 'MONEY_IN') todayReceiptsPaise += Number(tx.amountPaise || 0);
    else todayPaymentsPaise += Number(tx.amountPaise || 0);
  }

  const pendingSupPaise = (pendingSupPays as any[]).reduce((s, p) => s + Number(p.amountPaise || 0), 0);
  const pendingExpPaise = (pendingExpenses as any[]).reduce((s, e) => s + Number(e.amountPaise || 0), 0);
  const unclearedChequesPaise = (unclearedCheques as any[]).reduce((s, c) => s + Number(c.amountPaise || 0), 0);
  const reconQueuePaise = (pendingReconItems as any[]).reduce(
    (s, r) => s + (r.direction === 'MONEY_IN' || r.direction === 'MONEY_OUT' ? Number(r.amountPaise || 0) : 0),
    0
  );
  const unconfiguredOpeningAccountsCount = (accounts as any[]).filter(
    (a) => a.isActive !== false && a.openingBalanceApproved !== true
  ).length;

  return {
    asOfDateKey: todayKey,
    liveBankSyncSupported: false,
    bankSyncDisclaimer:
      'Internal Book Balance reflects verified ERP postings only. Compare against external Bank Statement balance via manual reconciliation.',
    summary: {
      cashInHandPaise,
      bankBookBalancePaise,
      upiClearingBalancePaise,
      otherBookBalancePaise,
      totalAvailableBookFundsPaise,
      todayReceiptsPaise,
      todayPaymentsPaise,
      todayInternalTransfersPaise,
      pendingVerificationCount: pendingSupPays.length + pendingExpenses.length,
      pendingVerificationPaise: pendingSupPaise + pendingExpPaise,
      unclearedChequeCount: unclearedCheques.length,
      unclearedChequesPaise,
      reconciliationQueueCount: pendingReconItems.length,
      reconciliationQueuePaise: reconQueuePaise,
      unconfiguredOpeningAccountsCount,
    },
    kpis: {
      cashInHandPaise,
      bankBalancePaise: bankBookBalancePaise,
      bankBookBalancePaise,
      upiClearingBalancePaise,
      otherBookBalancePaise,
      totalAvailableFundsPaise: totalAvailableBookFundsPaise,
      totalAvailableBookFundsPaise,
      todaysReceiptsPaise: todayReceiptsPaise,
      todaysPaymentsPaise: todayPaymentsPaise,
      todayInternalTransfersPaise,
      pendingVerificationCount: pendingSupPays.length + pendingExpenses.length,
      pendingVerificationPaise: pendingSupPaise + pendingExpPaise,
      unclearedChequesCount: unclearedCheques.length,
      unclearedChequesPaise,
      reconciliationQueueCount: pendingReconItems.length,
      reconciliationQueuePaise: reconQueuePaise,
      unconfiguredOpeningAccountsCount,
    },
    accounts: (accounts as any[]).map((a) => ({
      ...a,
      bookBalancePaise: Number(a.currentBalancePaise || 0),
      reconciledVariancePaise:
        a.externalReconciledBalancePaise != null
          ? Number(a.externalReconciledBalancePaise) - Number(a.currentBalancePaise || 0)
          : null,
    })),
  };
}

export async function listFinancialTransactions(params: {
  tenantId?: string;
  accountId?: string;
  accountType?: string;
  sourceModule?: string;
  direction?: string;
  paymentMethod?: string;
  verificationStatus?: string;
  from?: string;
  to?: string;
  search?: string;
  page?: number;
  limit?: number;
}) {
  const tenantId = params.tenantId || 'shop';
  const range = parseIstDateRange(params.from, params.to, 60);
  const filter: any = {
    tenantId,
    transactionDateKey: { $gte: range.fromStr, $lte: range.toStr },
  };
  if (params.accountId && mongoose.Types.ObjectId.isValid(params.accountId)) {
    filter.accountId = new mongoose.Types.ObjectId(params.accountId);
  }
  if (params.accountType) filter.accountType = params.accountType;
  if (params.sourceModule) filter.sourceModule = params.sourceModule;
  if (params.direction) filter.direction = params.direction;
  if (params.paymentMethod) filter.paymentMethod = params.paymentMethod;
  if (params.verificationStatus) filter.verificationStatus = params.verificationStatus;

  const q = String(params.search || '').trim();
  if (q) {
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [
      { transactionRef: rx },
      { sourceNumber: rx },
      { referenceNumber: rx },
      { utrNumber: rx },
      { counterpartyName: rx },
      { accountName: rx },
      { notes: rx },
    ];
  }

  const page = Math.max(1, Number(params.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(params.limit) || 50));
  const skip = (page - 1) * limit;

  const [items, total, allInWindow] = await Promise.all([
    FinancialTransaction.find(filter)
      .sort({ transactionDate: -1, createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    FinancialTransaction.countDocuments(filter),
    FinancialTransaction.find(filter).select('direction amountPaise verificationStatus sourceModule').lean(),
  ]);

  let totalMoneyInPaise = 0;
  let totalMoneyOutPaise = 0;
  for (const tx of allInWindow as any[]) {
    if (tx.direction === 'MONEY_IN') totalMoneyInPaise += Number(tx.amountPaise || 0);
    else totalMoneyOutPaise += Number(tx.amountPaise || 0);
  }

  return {
    from: range.fromStr,
    to: range.toStr,
    items,
    summary: {
      totalMoneyInPaise,
      totalMoneyOutPaise,
      netFlowPaise: totalMoneyInPaise - totalMoneyOutPaise,
    },
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

const VALID_TX_SOURCE_MODULES = new Set<string>([
  'SALE_PAYMENT',
  'FARMER_CREDIT_RECOVERY',
  'SALE_REFUND',
  'SUPPLIER_PAYMENT',
  'SUPPLIER_ADVANCE',
  'SUPPLIER_REFUND',
  'CONSIGNMENT_SETTLEMENT',
  'PROCUREMENT_EXPENSE',
  'OPERATING_EXPENSE',
  'PAYROLL_SALARY',
  'PAYROLL_ADVANCE',
  'CAPITAL_CONTRIBUTION',
  'CAPITAL_DRAWING',
  'LOAN_RECEIPT',
  'LOAN_REPAYMENT',
  'INTERNAL_TRANSFER',
  'OPENING_BALANCE',
  'BALANCE_ADJUSTMENT',
  'BUYER_PAYMENT_HOOK',
]);

export async function listReconciliationQueue(params: {
  tenantId?: string;
  status?: string;
  category?: string;
  page?: number;
  limit?: number;
}) {
  const tenantId = params.tenantId || 'shop';
  const filter: any = { tenantId };
  if (params.status) filter.status = params.status;
  if (params.category) filter.category = params.category;

  const page = Math.max(1, Number(params.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(params.limit) || 50));
  const skip = (page - 1) * limit;

  const [items, total, allCounts] = await Promise.all([
    FinancialReconciliationItem.find(filter)
      .sort({ status: 1, transactionDateKey: -1, createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    FinancialReconciliationItem.countDocuments(filter),
    FinancialReconciliationItem.aggregate([
      { $match: { tenantId } },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          monetaryPaise: {
            $sum: {
              $cond: [
                { $in: ['$direction', ['MONEY_IN', 'MONEY_OUT']] },
                { $ifNull: ['$amountPaise', 0] },
                0,
              ],
            },
          },
        },
      },
    ]),
  ]);

  const countsByStatus: Record<string, { count: number; monetaryPaise: number }> = {
    RECONCILIATION_REQUIRED: { count: 0, monetaryPaise: 0 },
    POSTED_TO_ACCOUNT: { count: 0, monetaryPaise: 0 },
    MARKED_PRE_CUTOFF: { count: 0, monetaryPaise: 0 },
    DISMISSED_AUDITED: { count: 0, monetaryPaise: 0 },
  };
  for (const row of allCounts as any[]) {
    if (row?._id) {
      countsByStatus[row._id] = {
        count: Number(row.count || 0),
        monetaryPaise: Number(row.monetaryPaise || 0),
      };
    }
  }

  return {
    items,
    countsByStatus,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export async function resolveReconciliationQueueItem(params: {
  tenantId?: string;
  itemId: string;
  action: 'POST_TO_ACCOUNT' | 'MARK_PRE_CUTOFF' | 'DISMISS_AUDITED';
  financialAccountId?: string;
  reason: string;
  actorId: string;
  actorName?: string;
}) {
  const tenantId = params.tenantId || 'shop';
  const cleanReason = String(params.reason || '').trim();
  if (!cleanReason) {
    throw new ErpError(400, 'REASON_REQUIRED', 'Mandatory audit reason is required to resolve reconciliation item');
  }
  if (!mongoose.Types.ObjectId.isValid(params.itemId)) {
    throw new ErpError(400, 'INVALID_RECONCILIATION_ID', 'Invalid reconciliation item ID');
  }

  return withTransaction(async (session) => {
    const item: any = await FinancialReconciliationItem.findById(params.itemId).session(session);
    if (!item || item.tenantId !== tenantId) {
      throw new ErpError(404, 'RECONCILIATION_ITEM_NOT_FOUND', 'Reconciliation queue item not found');
    }
    if (item.status !== 'RECONCILIATION_REQUIRED') {
      throw new ErpError(
        409,
        'RECONCILIATION_ALREADY_RESOLVED',
        `Reconciliation item ${item.sourceNumber || item.queueKey} is already ${item.status}`
      );
    }

    const before = item.toObject();
    const now = new Date();

    if (params.action === 'POST_TO_ACCOUNT') {
      if (!['MONEY_IN', 'MONEY_OUT'].includes(String(item.direction)) || Number(item.amountPaise || 0) <= 0) {
        throw new ErpError(
          400,
          'NON_MONETARY_RECONCILIATION_ITEM',
          'Only monetary reconciliation items can be posted to a Cash/Bank account'
        );
      }
      if (!params.financialAccountId || !mongoose.Types.ObjectId.isValid(params.financialAccountId)) {
        throw new ErpError(400, 'ACCOUNT_REQUIRED', 'Select a valid active FinancialAccount to post this movement');
      }
      const acc: any = await FinancialAccount.findById(params.financialAccountId).session(session).lean();
      if (!acc || acc.tenantId !== tenantId || acc.isActive === false) {
        throw new ErpError(404, 'ACCOUNT_NOT_FOUND', 'Target financial account not found or inactive');
      }
      if (
        acc.openingBalanceApproved &&
        acc.openingBalanceMode === 'CUTOFF_DATE' &&
        acc.openingCutoffDate &&
        item.transactionDateKey &&
        item.transactionDateKey < acc.openingCutoffDate
      ) {
        throw new ErpError(
          409,
          'PRE_CUTOFF_DOUBLE_COUNT_BLOCKED',
          `Transaction date ${item.transactionDateKey} precedes opening cutoff ${acc.openingCutoffDate}. Use MARK_PRE_CUTOFF to prevent double-counting or switch account to FULL_HISTORICAL_BACKFILL.`
        );
      }

      const sourceModule: MoneyMovementSource = VALID_TX_SOURCE_MODULES.has(item.sourceModule)
        ? (item.sourceModule as MoneyMovementSource)
        : 'BALANCE_ADJUSTMENT';

      const posted = await postFinancialTransaction(
        {
          tenantId,
          transactionDate: item.transactionDate || now,
          sourceModule,
          sourceId: item.sourceId,
          sourceNumber: item.sourceNumber,
          sourceEventKey: item.evidence?.sourceEventKey || `recon:${String(item._id)}`,
          financialAccountId: String(acc._id),
          direction: item.direction,
          amountPaise: Number(item.amountPaise),
          paymentMethod: (item.paymentMethod as any) || (acc.accountType === 'CASH_COUNTER' ? 'Cash' : 'UPI'),
          referenceNumber: item.evidence?.referenceNumber,
          utrNumber: item.evidence?.utrNumber,
          counterpartyType: (item.evidence?.counterpartyType as FinancialCounterpartyType) || 'OTHER',
          counterpartyId: item.counterpartyId,
          counterpartyName: item.counterpartyName,
          notes: `${item.summary} — Owner Reconciled: ${cleanReason}`,
          recordedBy: params.actorId,
          recordedByName: params.actorName,
          verifiedBy: params.actorId,
          verifiedByName: params.actorName,
          verifiedAt: now,
          idempotencyKey: `recon-post-${String(item._id)}`,
        },
        session
      );

      item.status = 'POSTED_TO_ACCOUNT';
      item.resolvedAccountId = posted.transaction?.accountId;
      item.resolvedAccountName = posted.transaction?.accountName;
      item.resolvedTransactionId = posted.transaction?._id;
      item.resolvedTransactionRef = posted.transaction?.transactionRef;
      item.resolutionNotes = cleanReason;
      item.resolvedBy = params.actorId;
      item.resolvedByName = params.actorName;
      item.resolvedAt = now;
    } else if (params.action === 'MARK_PRE_CUTOFF') {
      item.status = 'MARKED_PRE_CUTOFF';
      item.resolutionNotes = cleanReason;
      item.resolvedBy = params.actorId;
      item.resolvedByName = params.actorName;
      item.resolvedAt = now;
    } else if (params.action === 'DISMISS_AUDITED') {
      item.status = 'DISMISSED_AUDITED';
      item.resolutionNotes = cleanReason;
      item.resolvedBy = params.actorId;
      item.resolvedByName = params.actorName;
      item.resolvedAt = now;
    } else {
      throw new ErpError(400, 'INVALID_ACTION', `Unsupported reconciliation action: ${params.action}`);
    }

    item.auditHistory = item.auditHistory || [];
    item.auditHistory.push({
      action: params.action,
      actorId: params.actorId,
      actorName: params.actorName,
      at: now,
      reason: cleanReason,
      metadata: {
        resolvedAccountId: item.resolvedAccountId ? String(item.resolvedAccountId) : undefined,
        resolvedTransactionRef: item.resolvedTransactionRef,
      },
    });
    await item.save({ session });

    await logAudit({
      tenantId,
      action: 'FINANCE_RECONCILIATION_RESOLVE',
      userId: params.actorId,
      collection: 'financialreconciliationitems',
      documentId: item._id,
      before,
      after: item.toObject(),
      reason: cleanReason,
      session,
    });

    return item;
  });
}
