/**
 * Phase D: Farmer Cash Advance Management Service
 * Operational staff submit requests as PENDING_VERIFICATION without touching Cash/Bank or Ledger.
 * Financial Admin verification atomically posts Cash/Bank MONEY_OUT, increases Farmer Receivable
 * Ledger (CashAdvance DEBIT), and supports full audited reversal (MONEY_IN + CashAdvanceReversal CREDIT).
 */
import mongoose from 'mongoose';
import { LedgerEntry } from '../db.js';
import { ShopCulture } from '../models/culture.js';
import {
  FARMER_ADVANCE_METHODS,
  FARMER_ADVANCE_PURPOSES,
  FarmerCashAdvance,
} from '../models/farmerCashAdvance.js';
import { FinancialAccount } from '../models/financialAccount.js';
import { logAudit } from '../utils/auditLog.js';
import { fromPaise, toPaise } from '../utils/money.js';
import { isFinancialAuthorized } from '../utils/serializer.js';
import { withTransaction } from '../utils/transaction.js';
import { postFinancialTransaction } from './cashBankService.js';
import { ErpError } from './erpErrors.js';
import { getFarmerOutstandingPaise, requireShopFarmer } from './farmerCreditService.js';
import { getIstDateKey, nextSequenceNumber } from './sequenceService.js';

const VALID_PURPOSES = new Set<string>(FARMER_ADVANCE_PURPOSES);
const VALID_METHODS = new Set<string>(FARMER_ADVANCE_METHODS);

function isQueryable(Model: any): boolean {
  return mongoose.connection.readyState === 1 || Boolean(Model?.find?.mock || Model?.findOne?.mock);
}

function mapCashBankMethod(method: string): 'Cash' | 'UPI' | 'Bank' | 'Cheque' {
  if (method === 'Cash') return 'Cash';
  if (method === 'UPI') return 'UPI';
  if (method === 'Cheque') return 'Cheque';
  return 'Bank';
}

function cleanText(v?: unknown): string | undefined {
  const s = typeof v === 'string' ? v.trim() : '';
  return s || undefined;
}

export function serializeFarmerCashAdvance(doc: any, userRole?: string) {
  const obj = typeof doc?.toObject === 'function' ? doc.toObject() : { ...doc };
  if (!isFinancialAuthorized(userRole)) {
    delete obj.financialAccountId;
    delete obj.financialAccountName;
    delete obj.financialTransactionId;
    delete obj.reversalFinancialTransactionId;
  }
  return obj;
}

async function applyDisbursementEffects(params: {
  advance: any;
  farmer: any;
  financialAccountId?: string;
  paymentMethod?: string;
  utrReference?: string;
  chequeNumber?: string;
  notes?: string;
  actorId: string;
  actorName?: string;
  tenantId: string;
  session: mongoose.ClientSession;
}) {
  const { advance, farmer, session, tenantId } = params;
  const amtP = Number(advance.amountPaise || 0);
  const prevCredit = getFarmerOutstandingPaise(farmer);
  const nextCredit = prevCredit + amtP;

  farmer.totalCreditPaise = nextCredit;
  farmer.totalCredit = fromPaise(nextCredit);
  await farmer.save({ session });

  const [ledgerEntry] = await LedgerEntry.create(
    [
      {
        tenantId,
        farmerId: String(farmer._id),
        cultureId: advance.cultureId || undefined,
        entryDate: advance.advanceDate || new Date(),
        type: 'CashAdvance',
        direction: 'DEBIT',
        amount: fromPaise(amtP),
        amountPaise: amtP,
        balanceAfter: fromPaise(nextCredit),
        balanceAfterPaise: nextCredit,
        referenceType: 'FarmerCashAdvance',
        referenceId: advance._id,
        relatedId: advance._id,
        reason: `Cash advance (${advance.purposeCategory}) — ${advance.purpose}`,
        notes: params.notes || advance.notes || `Cash Advance ${advance.advanceNumber}: ${advance.purpose}`,
        createdBy: params.actorId,
      },
    ],
    { session }
  );

  const chosenMethod = cleanText(params.paymentMethod) || advance.paymentMethod || 'Cash';
  const cbMethod = mapCashBankMethod(chosenMethod);
  let accountDoc: any = null;
  if (params.financialAccountId) {
    if (!mongoose.Types.ObjectId.isValid(params.financialAccountId)) {
      throw new ErpError(400, 'INVALID_ACCOUNT_ID', 'Invalid financialAccountId format.');
    }
    if (isQueryable(FinancialAccount)) {
      accountDoc = await FinancialAccount.findById(params.financialAccountId).session(session).lean();
      if (!accountDoc || accountDoc.isActive === false) {
        throw new ErpError(404, 'FINANCIAL_ACCOUNT_NOT_FOUND', 'Selected active Cash/Bank account not found.');
      }
    }
  }

  const cashRes = await postFinancialTransaction(
    {
      tenantId,
      transactionDate: advance.advanceDate || new Date(),
      postingDate: new Date(),
      sourceModule: 'FARMER_CASH_ADVANCE',
      sourceId: advance._id,
      sourceNumber: advance.advanceNumber,
      sourceEventKey: `DISBURSE-${String(advance._id)}`,
      financialAccountId: params.financialAccountId,
      accountDoc: accountDoc || undefined,
      direction: 'MONEY_OUT',
      amountPaise: amtP,
      paymentMethod: cbMethod,
      referenceNumber: cleanText(params.utrReference) || advance.utrReference || cleanText(params.chequeNumber) || advance.chequeNumber || advance.advanceNumber,
      utrNumber: cleanText(params.utrReference) || advance.utrReference,
      counterpartyType: 'FARMER',
      counterpartyId: String(farmer._id),
      counterpartyName: farmer.name,
      notes: `Farmer Cash Advance ${advance.advanceNumber} (${advance.purpose})`,
      recordedBy: advance.requestedBy,
      recordedByName: advance.requestedByName,
      verifiedBy: params.actorId,
      verifiedByName: params.actorName || params.actorId,
      verifiedAt: new Date(),
      idempotencyKey: `FCA-DISBURSE-${String(advance._id)}`,
    },
    session
  );

  advance.status = 'APPROVED';
  advance.paymentMethod = VALID_METHODS.has(chosenMethod) ? chosenMethod : advance.paymentMethod;
  if (cleanText(params.utrReference)) advance.utrReference = cleanText(params.utrReference);
  if (cleanText(params.chequeNumber)) advance.chequeNumber = cleanText(params.chequeNumber);
  if (cashRes.transaction) {
    advance.financialTransactionId = cashRes.transaction._id;
    advance.financialAccountId = cashRes.transaction.accountId;
    advance.financialAccountName = cashRes.transaction.accountName;
  } else if (accountDoc) {
    advance.financialAccountId = accountDoc._id;
    advance.financialAccountName = accountDoc.accountName;
  }
  advance.ledgerEntryId = ledgerEntry._id;
  advance.approvedBy = params.actorId;
  advance.approvedByName = params.actorName || params.actorId;
  advance.approvedAt = new Date();
  await advance.save({ session });

  return { ledgerEntry, transaction: cashRes.transaction, updatedCreditPaise: nextCredit };
}

export async function requestOrRecordFarmerCashAdvance(params: {
  tenantId?: string;
  farmerId: string;
  cultureId?: string;
  advanceDate?: string | Date;
  amount?: number;
  amountPaise?: number;
  paymentMethod?: string;
  financialAccountId?: string;
  utrReference?: string;
  chequeNumber?: string;
  purposeCategory?: string;
  purpose: string;
  notes?: string;
  approveImmediately?: boolean;
  idempotencyKey?: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  const tenantId = params.tenantId || 'shop';
  const amtP =
    params.amountPaise != null ? Math.round(Number(params.amountPaise)) : toPaise(params.amount ?? 0);
  if (!Number.isSafeInteger(amtP) || amtP <= 0) {
    throw new ErpError(400, 'INVALID_ADVANCE_AMOUNT', 'Cash advance amount must be greater than zero.');
  }
  const purpose = cleanText(params.purpose);
  if (!purpose) {
    throw new ErpError(400, 'PURPOSE_REQUIRED', 'Advance purpose description is required.');
  }
  const purposeCategory = VALID_PURPOSES.has(String(params.purposeCategory || 'OTHER').toUpperCase())
    ? String(params.purposeCategory || 'OTHER').toUpperCase()
    : 'OTHER';
  const paymentMethod = cleanText(params.paymentMethod) || 'Cash';
  if (!VALID_METHODS.has(paymentMethod)) {
    throw new ErpError(400, 'INVALID_PAYMENT_METHOD', 'Unsupported payment method for cash advance.');
  }

  const advDate = params.advanceDate ? new Date(params.advanceDate) : new Date();
  if (Number.isNaN(advDate.getTime())) {
    throw new ErpError(400, 'INVALID_ADVANCE_DATE', 'Invalid advance date.');
  }

  const isFinancial = isFinancialAuthorized(params.actorRole);
  if (params.approveImmediately && !isFinancial) {
    throw new ErpError(403, 'FINANCIAL_AUTH_REQUIRED', 'Only authorized Financial Admins may immediately approve cash advances.');
  }

  return withTransaction(async (session) => {
    const cleanKey = cleanText(params.idempotencyKey);
    if (cleanKey) {
      const existing = await FarmerCashAdvance.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existing) return { advance: existing, _idempotent: true };
    }

    const farmer = await requireShopFarmer(params.farmerId, session);

    let cultureDoc: any = null;
    if (params.cultureId) {
      if (!mongoose.Types.ObjectId.isValid(params.cultureId)) {
        throw new ErpError(400, 'INVALID_CULTURE_ID', 'Invalid cultureId format.');
      }
      cultureDoc = await ShopCulture.findById(params.cultureId).session(session).lean();
      if (!cultureDoc) throw new ErpError(404, 'CULTURE_NOT_FOUND', 'Target culture cycle not found.');
      if (String(cultureDoc.farmerId) !== String(farmer._id)) {
        throw new ErpError(400, 'CULTURE_FARMER_MISMATCH', 'Selected culture cycle does not belong to this farmer.');
      }
      if (cultureDoc.status !== 'active') {
        throw new ErpError(400, 'CULTURE_NOT_ACTIVE', `Cannot issue cash advance against ${cultureDoc.status} culture ${cultureDoc.cultureId}.`);
      }
    }

    const advanceNumber = await nextSequenceNumber('FCA', { tenantId, dateScope: 'day', padDigits: 4, session });
    const [created] = await FarmerCashAdvance.create(
      [
        {
          tenantId,
          advanceNumber,
          farmerId: farmer._id,
          cultureId: cultureDoc?._id,
          advanceDate: advDate,
          dateKey: getIstDateKey(advDate),
          amountPaise: amtP,
          amount: fromPaise(amtP),
          paymentMethod,
          utrReference: cleanText(params.utrReference),
          chequeNumber: cleanText(params.chequeNumber),
          purposeCategory,
          purpose,
          notes: cleanText(params.notes),
          status: 'PENDING_VERIFICATION',
          requestedBy: params.actorId,
          requestedByName: params.actorName || params.actorId,
          requestedAt: new Date(),
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
        },
      ],
      { session }
    );

    if (params.approveImmediately && isFinancial) {
      await applyDisbursementEffects({
        advance: created,
        farmer,
        financialAccountId: params.financialAccountId,
        paymentMethod,
        utrReference: params.utrReference,
        chequeNumber: params.chequeNumber,
        notes: params.notes,
        actorId: params.actorId,
        actorName: params.actorName,
        tenantId,
        session,
      });
    }

    await logAudit({
      tenantId,
      action: params.approveImmediately ? 'FARMER_CASH_ADVANCE_APPROVED' : 'FARMER_CASH_ADVANCE_REQUESTED',
      userId: params.actorId,
      collection: 'farmercashadvances',
      documentId: created._id,
      before: null,
      after: created.toObject(),
      reason: purpose,
      session,
    });

    return { advance: created, _idempotent: false };
  });
}

export async function approveFarmerCashAdvance(params: {
  tenantId?: string;
  advanceId: string;
  financialAccountId?: string;
  paymentMethod?: string;
  utrReference?: string;
  chequeNumber?: string;
  notes?: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!isFinancialAuthorized(params.actorRole)) {
    throw new ErpError(403, 'FINANCIAL_AUTH_REQUIRED', 'Financial Admin authorization is required to approve farmer cash advances.');
  }
  if (!mongoose.Types.ObjectId.isValid(params.advanceId)) {
    throw new ErpError(400, 'INVALID_ADVANCE_ID', 'Invalid advanceId format.');
  }
  const tenantId = params.tenantId || 'shop';

  return withTransaction(async (session) => {
    const advance: any = await FarmerCashAdvance.findById(params.advanceId).session(session);
    if (!advance) throw new ErpError(404, 'ADVANCE_NOT_FOUND', 'Farmer cash advance not found.');

    if (advance.status === 'APPROVED') {
      return { advance, _idempotent: true };
    }
    if (advance.status !== 'PENDING_VERIFICATION') {
      throw new ErpError(409, 'INVALID_ADVANCE_STATE', `Cannot approve advance ${advance.advanceNumber} in status ${advance.status}.`);
    }

    const before = advance.toObject();
    const farmer = await requireShopFarmer(String(advance.farmerId), session);

    await applyDisbursementEffects({
      advance,
      farmer,
      financialAccountId: params.financialAccountId,
      paymentMethod: params.paymentMethod,
      utrReference: params.utrReference,
      chequeNumber: params.chequeNumber,
      notes: params.notes,
      actorId: params.actorId,
      actorName: params.actorName,
      tenantId,
      session,
    });

    await logAudit({
      tenantId,
      action: 'FARMER_CASH_ADVANCE_APPROVED',
      userId: params.actorId,
      collection: 'farmercashadvances',
      documentId: advance._id,
      before,
      after: advance.toObject(),
      reason: params.notes || advance.purpose,
      session,
    });

    return { advance, _idempotent: false };
  });
}

export async function rejectFarmerCashAdvance(params: {
  tenantId?: string;
  advanceId: string;
  reason: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!isFinancialAuthorized(params.actorRole)) {
    throw new ErpError(403, 'FINANCIAL_AUTH_REQUIRED', 'Financial Admin authorization is required to reject farmer cash advances.');
  }
  const reason = cleanText(params.reason);
  if (!reason) throw new ErpError(400, 'REJECTION_REASON_REQUIRED', 'Mandatory rejection reason is required.');

  return withTransaction(async (session) => {
    const advance: any = await FarmerCashAdvance.findById(params.advanceId).session(session);
    if (!advance) throw new ErpError(404, 'ADVANCE_NOT_FOUND', 'Farmer cash advance not found.');
    if (advance.status !== 'PENDING_VERIFICATION') {
      throw new ErpError(409, 'INVALID_ADVANCE_STATE', `Only PENDING_VERIFICATION advances can be rejected.`);
    }
    const before = advance.toObject();
    advance.status = 'REJECTED';
    advance.rejectedBy = params.actorId;
    advance.rejectedByName = params.actorName || params.actorId;
    advance.rejectedAt = new Date();
    advance.rejectedReason = reason;
    await advance.save({ session });

    await logAudit({
      tenantId: params.tenantId || advance.tenantId || 'shop',
      action: 'FARMER_CASH_ADVANCE_REJECTED',
      userId: params.actorId,
      collection: 'farmercashadvances',
      documentId: advance._id,
      before,
      after: advance.toObject(),
      reason,
      session,
    });

    return advance;
  });
}

export async function reverseFarmerCashAdvance(params: {
  tenantId?: string;
  advanceId: string;
  reason: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!isFinancialAuthorized(params.actorRole)) {
    throw new ErpError(403, 'FINANCIAL_AUTH_REQUIRED', 'Financial Admin authorization is required to reverse farmer cash advances.');
  }
  const reason = cleanText(params.reason);
  if (!reason) throw new ErpError(400, 'REVERSAL_REASON_REQUIRED', 'Mandatory reversal reason is required.');
  const tenantId = params.tenantId || 'shop';

  return withTransaction(async (session) => {
    const advance: any = await FarmerCashAdvance.findById(params.advanceId).session(session);
    if (!advance) throw new ErpError(404, 'ADVANCE_NOT_FOUND', 'Farmer cash advance not found.');
    if (advance.status === 'REVERSED') return { advance, _idempotent: true };
    if (advance.status !== 'APPROVED') {
      throw new ErpError(409, 'INVALID_ADVANCE_STATE', 'Only APPROVED cash advances can be reversed.');
    }

    const before = advance.toObject();
    const farmer = await requireShopFarmer(String(advance.farmerId), session);
    const prevCredit = getFarmerOutstandingPaise(farmer);
    const amtP = Number(advance.amountPaise || 0);
    if (amtP > prevCredit) {
      throw new ErpError(
        409,
        'NEGATIVE_BALANCE_PREVENTED',
        `Cannot reverse ₹${fromPaise(amtP)} cash advance: farmer current outstanding balance (₹${fromPaise(prevCredit)}) is already lower.`
      );
    }
    const nextCredit = prevCredit - amtP;
    farmer.totalCreditPaise = nextCredit;
    farmer.totalCredit = fromPaise(nextCredit);
    await farmer.save({ session });

    const [revLedger] = await LedgerEntry.create(
      [
        {
          tenantId,
          farmerId: String(farmer._id),
          cultureId: advance.cultureId || undefined,
          entryDate: new Date(),
          type: 'CashAdvanceReversal',
          direction: 'CREDIT',
          amount: fromPaise(amtP),
          amountPaise: amtP,
          balanceAfter: fromPaise(nextCredit),
          balanceAfterPaise: nextCredit,
          referenceType: 'FarmerCashAdvance',
          referenceId: advance._id,
          relatedId: advance._id,
          reason: `Reversal of Cash Advance ${advance.advanceNumber}: ${reason}`,
          notes: `Reversal of ${advance.advanceNumber}: ${reason}`,
          createdBy: params.actorId,
        },
      ],
      { session }
    );

    const revCash = await postFinancialTransaction(
      {
        tenantId,
        transactionDate: new Date(),
        postingDate: new Date(),
        sourceModule: 'FARMER_CASH_ADVANCE_REVERSAL',
        sourceId: advance._id,
        sourceNumber: `${advance.advanceNumber}-REV`,
        sourceEventKey: `REVERSAL-${String(advance._id)}`,
        financialAccountId: advance.financialAccountId ? String(advance.financialAccountId) : undefined,
        direction: 'MONEY_IN',
        amountPaise: amtP,
        paymentMethod: mapCashBankMethod(advance.paymentMethod || 'Cash'),
        referenceNumber: `${advance.advanceNumber}-REV`,
        counterpartyType: 'FARMER',
        counterpartyId: String(farmer._id),
        counterpartyName: farmer.name,
        isReversal: true,
        reversalOfTransactionId: advance.financialTransactionId,
        reversalReason: reason,
        notes: `Reversal of Cash Advance ${advance.advanceNumber}: ${reason}`,
        recordedBy: params.actorId,
        recordedByName: params.actorName || params.actorId,
        verifiedBy: params.actorId,
        verifiedByName: params.actorName || params.actorId,
        verifiedAt: new Date(),
        idempotencyKey: `FCA-REV-${String(advance._id)}`,
      },
      session
    );

    advance.status = 'REVERSED';
    advance.reversalReason = reason;
    advance.reversedBy = params.actorId;
    advance.reversedByName = params.actorName || params.actorId;
    advance.reversedAt = new Date();
    advance.reversalLedgerEntryId = revLedger._id;
    if (revCash.transaction) advance.reversalFinancialTransactionId = revCash.transaction._id;
    await advance.save({ session });

    await logAudit({
      tenantId,
      action: 'FARMER_CASH_ADVANCE_REVERSED',
      userId: params.actorId,
      collection: 'farmercashadvances',
      documentId: advance._id,
      before,
      after: advance.toObject(),
      reason,
      session,
    });

    return { advance, _idempotent: false };
  });
}

export async function listFarmerCashAdvances(params: {
  farmerId?: string;
  cultureId?: string;
  status?: string;
  userRole?: string;
  limit?: number;
}) {
  if (!isQueryable(FarmerCashAdvance)) return [];
  const filter: any = {};
  if (params.farmerId && mongoose.Types.ObjectId.isValid(params.farmerId)) {
    filter.farmerId = params.farmerId;
  }
  if (params.cultureId && mongoose.Types.ObjectId.isValid(params.cultureId)) {
    filter.cultureId = params.cultureId;
  }
  if (params.status && params.status !== 'all') {
    filter.status = params.status;
  }

  const rows = await FarmerCashAdvance.find(filter)
    .populate('cultureId', 'cultureId cropType status')
    .sort({ advanceDate: -1, createdAt: -1 })
    .limit(Math.min(500, params.limit || 200))
    .lean();

  return rows.map((r: any) => serializeFarmerCashAdvance(r, params.userRole));
}
