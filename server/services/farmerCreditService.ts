import mongoose from 'mongoose';
import { Invoice, LedgerEntry, Payment } from '../db.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { ShopCulture } from '../models/culture.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { logAudit } from '../utils/auditLog.js';
import { fromPaise, toPaise } from '../utils/money.js';
import { withTransaction } from '../utils/transaction.js';
import { ErpError } from './erpErrors.js';

/** Normalizes Indian mobile numbers into canonical 10-digit lookup key where applicable. */
export function normalizePhoneNumber(phone: string): string {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return digits;
}

export function getFarmerOutstandingPaise(farmer: any): number {
  if (farmer?.totalCreditPaise != null && Number.isSafeInteger(farmer.totalCreditPaise)) {
    return farmer.totalCreditPaise;
  }
  return toPaise(farmer?.totalCredit ?? 0);
}

export function getFarmerApprovedLimitPaise(farmer: any): number {
  if (farmer?.creditApproval?.status === 'approved' && farmer.creditApproval.approvedLimitPaise > 0) {
    return farmer.creditApproval.approvedLimitPaise;
  }
  if (farmer?.creditLimitPaise != null && Number.isSafeInteger(farmer.creditLimitPaise)) {
    return farmer.creditLimitPaise;
  }
  return toPaise(farmer?.creditLimit ?? 0);
}

/** Ensures target customer exists in `shopfarmers` (strictly separate from mobile `users`). */
export async function requireShopFarmer(farmerId: string, session?: mongoose.ClientSession) {
  if (!farmerId || !mongoose.Types.ObjectId.isValid(farmerId)) {
    throw new ErpError(400, 'INVALID_FARMER_ID', 'Valid ShopFarmer ID is required.');
  }
  const q = ShopFarmer.findById(farmerId);
  if (session) q.session(session);
  const farmer: any = await q;
  if (!farmer || farmer.isActive === false) {
    throw new ErpError(404, 'SHOP_FARMER_NOT_FOUND', 'Shop farmer not found or inactive.');
  }
  return farmer;
}

export interface CreditEligibilityEvaluation {
  eligible: boolean;
  currentCreditPaise: number;
  projectedCreditPaise: number;
  approvedLimitPaise: number;
  creditStatus: string;
}

/**
 * Pure + policy evaluation for ShopFarmer credit sales.
 * Cash/UPI/Bank sales (`additionalCreditPaise === 0`) always pass for active ShopFarmers.
 */
export function evaluateFarmerCreditPolicy(
  farmer: any,
  additionalCreditPaise: number,
  options: { enforceCreditApproval?: boolean } = {}
): CreditEligibilityEvaluation {
  const enforceCreditApproval = options.enforceCreditApproval ?? true;
  const currentCreditPaise = getFarmerOutstandingPaise(farmer);
  const projectedCreditPaise = currentCreditPaise + additionalCreditPaise;
  const approvedLimitPaise = getFarmerApprovedLimitPaise(farmer);
  const creditStatus = farmer?.creditStatus || 'none';

  if (additionalCreditPaise <= 0) {
    return { eligible: true, currentCreditPaise, projectedCreditPaise, approvedLimitPaise, creditStatus };
  }

  if (['blocked', 'suspended', 'rejected'].includes(creditStatus)) {
    throw new ErpError(
      403,
      'FARMER_CREDIT_BLOCKED',
      `Credit facility is ${creditStatus} for farmer "${farmer.name}".`
    );
  }

  if (creditStatus === 'pending') {
    throw new ErpError(
      422,
      'CREDIT_APPROVAL_PENDING',
      `Credit approval is still pending for farmer "${farmer.name}". Cash/UPI settlement required.`
    );
  }

  if (enforceCreditApproval && creditStatus !== 'approved') {
    throw new ErpError(
      422,
      'CREDIT_APPROVAL_REQUIRED',
      `Owner credit approval is required before extending shop credit to "${farmer.name}".`
    );
  }

  if (enforceCreditApproval && approvedLimitPaise <= 0) {
    throw new ErpError(
      422,
      'CREDIT_LIMIT_REQUIRED',
      `Positive approved credit limit must be configured by Admin for "${farmer.name}" before credit billing.`
    );
  }

  if (approvedLimitPaise > 0 && projectedCreditPaise > approvedLimitPaise) {
    throw new ErpError(
      422,
      'CREDIT_LIMIT_EXCEEDED',
      `Credit limit exceeded for "${farmer.name}". Limit: ₹${fromPaise(approvedLimitPaise)}, Current: ₹${fromPaise(currentCreditPaise)}, Requested: ₹${fromPaise(additionalCreditPaise)}.`
    );
  }

  return { eligible: true, currentCreditPaise, projectedCreditPaise, approvedLimitPaise, creditStatus };
}

export interface AgreementStatusSummary {
  hasVerifiedAgreement: boolean;
  status: 'verified' | 'expired' | 'pending' | 'missing';
  agreementNumber?: string;
  validUntil: string | null;
}

/**
 * Computes non-confidential credit agreement validity from ShopFarmer record without leaking documents/URLs.
 */
export function evaluateAgreementStatus(farmer: any, now = new Date()): AgreementStatusSummary {
  const nowMs = now.getTime();
  const docs = Array.isArray(farmer?.agreementDocs) ? farmer.agreementDocs : [];
  const verifiedDocs = docs.filter((d: any) => d && d.status === 'verified');
  const activeDoc = verifiedDocs.find((d: any) => !d.validUntil || new Date(d.validUntil).getTime() >= nowMs);
  if (activeDoc) {
    return {
      hasVerifiedAgreement: true,
      status: 'verified',
      agreementNumber: activeDoc.documentNumber || farmer?.creditApproval?.agreementNumber,
      validUntil: activeDoc.validUntil ? new Date(activeDoc.validUntil).toISOString() : null,
    };
  }

  const approvalAgNum = farmer?.creditApproval?.agreementNumber ? String(farmer.creditApproval.agreementNumber).trim() : '';
  const approvalValidUntil = farmer?.creditApproval?.agreementValidUntil
    ? new Date(farmer.creditApproval.agreementValidUntil)
    : null;
  if (approvalAgNum) {
    if (!approvalValidUntil || approvalValidUntil.getTime() >= nowMs) {
      return {
        hasVerifiedAgreement: true,
        status: 'verified',
        agreementNumber: approvalAgNum,
        validUntil: approvalValidUntil ? approvalValidUntil.toISOString() : null,
      };
    }
    return {
      hasVerifiedAgreement: false,
      status: 'expired',
      agreementNumber: approvalAgNum,
      validUntil: approvalValidUntil.toISOString(),
    };
  }

  if (verifiedDocs.length > 0 || docs.some((d: any) => d?.status === 'expired')) {
    return {
      hasVerifiedAgreement: false,
      status: 'expired',
      validUntil: verifiedDocs[0]?.validUntil ? new Date(verifiedDocs[0].validUntil).toISOString() : null,
    };
  }

  if (docs.some((d: any) => d?.status === 'pending')) {
    return { hasVerifiedAgreement: false, status: 'pending', validUntil: null };
  }

  return { hasVerifiedAgreement: false, status: 'missing', validUntil: null };
}

export async function validateFarmerCreditEligibility(params: {
  farmerId: string;
  tenantId?: string;
  additionalCreditPaise: number;
  requireAgreement?: boolean;
  session?: mongoose.ClientSession;
}) {
  const { farmerId, tenantId = 'shop', additionalCreditPaise, requireAgreement = false, session } = params;
  const farmer = await requireShopFarmer(farmerId, session);

  // Strict farmer credit approval is the default ERP policy unless explicitly disabled in CompanyMaster
  let enforceCreditApproval = true;
  if (additionalCreditPaise > 0) {
    const companyQuery = CompanyMaster.findOne({ tenantId, recordType: 'shop_entity', isActive: true });
    if (session) companyQuery.session(session);
    const company: any = await companyQuery;
    if (company && typeof company.enforceFarmerCreditApproval === 'boolean') {
      enforceCreditApproval = company.enforceFarmerCreditApproval;
    }
  }

  const evaluation = evaluateFarmerCreditPolicy(farmer, additionalCreditPaise, { enforceCreditApproval });
  const agreementSummary = evaluateAgreementStatus(farmer);
  if (additionalCreditPaise > 0 && requireAgreement && !agreementSummary.hasVerifiedAgreement) {
    if (agreementSummary.status === 'expired') {
      throw new ErpError(
        422,
        'AGREEMENT_EXPIRED',
        `Credit agreement for "${farmer.name}" has expired. Renewal required before credit billing.`
      );
    }
    throw new ErpError(
      422,
      'AGREEMENT_REQUIRED',
      `Verified credit agreement is required for "${farmer.name}" before credit billing.`
    );
  }

  return { farmer, evaluation, agreementSummary };
}

export async function updateFarmerCreditApproval(params: {
  tenantId?: string;
  farmerId: string;
  status: 'pending' | 'approved' | 'rejected' | 'suspended' | 'blocked';
  approvedLimitPaise?: number;
  requestedLimitPaise?: number;
  agreementNumber?: string;
  agreementDocumentUrl?: string;
  agreementValidUntil?: Date | string;
  remarks?: string;
  reviewedBy: string;
}) {
  return withTransaction(async (session) => {
    const farmer = await requireShopFarmer(params.farmerId, session);
    const before = farmer.toObject();

    const limitPaise =
      params.approvedLimitPaise != null
        ? Math.max(0, Math.round(params.approvedLimitPaise))
        : getFarmerApprovedLimitPaise(farmer);

    const approvalStatus = params.status === 'blocked' ? 'suspended' : params.status;
    if (params.status === 'approved' && (!Number.isFinite(limitPaise) || limitPaise <= 0)) {
      throw new ErpError(
        400,
        'INVALID_CREDIT_LIMIT',
        'A positive approved credit limit is required when approving farmer credit.'
      );
    }
    farmer.creditStatus = params.status;
    if (params.status === 'approved') {
      farmer.creditLimitPaise = limitPaise;
      farmer.creditLimit = fromPaise(limitPaise);
    }

    farmer.creditApproval = {
      ...(farmer.creditApproval || {}),
      status: approvalStatus,
      requestedLimitPaise: params.requestedLimitPaise ?? farmer.creditApproval?.requestedLimitPaise ?? limitPaise,
      approvedLimitPaise: params.status === 'approved' ? limitPaise : (farmer.creditApproval?.approvedLimitPaise ?? 0),
      approvedBy: params.status === 'approved' ? params.reviewedBy : farmer.creditApproval?.approvedBy,
      approvedAt: params.status === 'approved' ? new Date() : farmer.creditApproval?.approvedAt,
      reviewedBy: params.reviewedBy,
      reviewedAt: new Date(),
      agreementNumber: params.agreementNumber ?? farmer.creditApproval?.agreementNumber,
      agreementDocumentUrl: params.agreementDocumentUrl ?? farmer.creditApproval?.agreementDocumentUrl,
      agreementValidUntil: params.agreementValidUntil
        ? new Date(params.agreementValidUntil)
        : farmer.creditApproval?.agreementValidUntil,
      remarks: params.remarks ?? farmer.creditApproval?.remarks,
    };

    if (params.agreementNumber || params.agreementDocumentUrl) {
      farmer.agreementDocs = farmer.agreementDocs || [];
      farmer.agreementDocs.push({
        documentType: 'credit_agreement',
        documentNumber: params.agreementNumber,
        title: `Credit Agreement${params.agreementNumber ? ` (${params.agreementNumber})` : ''}`,
        fileUrl: params.agreementDocumentUrl,
        signedAt: new Date(),
        validUntil: params.agreementValidUntil ? new Date(params.agreementValidUntil) : undefined,
        uploadedBy: params.reviewedBy,
        verifiedBy: params.status === 'approved' ? params.reviewedBy : undefined,
        verifiedAt: params.status === 'approved' ? new Date() : undefined,
        status: params.status === 'approved' ? 'verified' : 'pending',
        notes: params.remarks,
      });
    }

    await farmer.save({ session });

    await logAudit({
      tenantId: params.tenantId || 'shop',
      action: 'FARMER_CREDIT_APPROVAL',
      userId: params.reviewedBy,
      collection: 'shopfarmers',
      documentId: farmer._id,
      before,
      after: farmer.toObject(),
      session,
    });

    return farmer;
  });
}

export async function addFarmerAgreementDocument(params: {
  tenantId?: string;
  farmerId: string;
  documentType: 'credit_agreement' | 'kyc_aadhaar' | 'passbook' | 'cheque' | 'promissory_note' | 'other';
  documentNumber?: string;
  title?: string;
  fileUrl?: string;
  signedAt?: Date | string;
  validUntil?: Date | string;
  notes?: string;
  uploadedBy: string;
  verifyImmediately?: boolean;
}) {
  return withTransaction(async (session) => {
    const farmer = await requireShopFarmer(params.farmerId, session);
    const before = farmer.toObject();

    farmer.agreementDocs = farmer.agreementDocs || [];
    farmer.agreementDocs.push({
      documentType: params.documentType,
      documentNumber: params.documentNumber?.trim(),
      title: params.title?.trim() || params.documentType,
      fileUrl: params.fileUrl?.trim(),
      signedAt: params.signedAt ? new Date(params.signedAt) : undefined,
      validUntil: params.validUntil ? new Date(params.validUntil) : undefined,
      uploadedBy: params.uploadedBy,
      verifiedBy: params.verifyImmediately ? params.uploadedBy : undefined,
      verifiedAt: params.verifyImmediately ? new Date() : undefined,
      status: params.verifyImmediately ? 'verified' : 'pending',
      notes: params.notes?.trim(),
    });

    await farmer.save({ session });

    await logAudit({
      tenantId: params.tenantId || 'shop',
      action: 'FARMER_AGREEMENT_ADD',
      userId: params.uploadedBy,
      collection: 'shopfarmers',
      documentId: farmer._id,
      before,
      after: farmer.toObject(),
      session,
    });

    return farmer;
  });
}

/** Add optional confidential cheque security reference for a ShopFarmer (Admin only). */
export async function addFarmerChequeReference(params: {
  tenantId?: string;
  farmerId: string;
  chequeNumber: string;
  bankName?: string;
  branchName?: string;
  accountLast4?: string;
  chequeDate?: Date | string;
  amountPaise?: number;
  notes?: string;
  recordedBy: string;
}) {
  if (!params.chequeNumber?.trim()) {
    throw new ErpError(400, 'INVALID_CHEQUE_REFERENCE', 'chequeNumber is required.');
  }

  return withTransaction(async (session) => {
    const farmer = await requireShopFarmer(params.farmerId, session);
    const before = farmer.toObject();

    farmer.chequeReferences = farmer.chequeReferences || [];
    farmer.chequeReferences.push({
      chequeNumber: params.chequeNumber.trim(),
      bankName: params.bankName?.trim(),
      branchName: params.branchName?.trim(),
      accountLast4: params.accountLast4?.trim(),
      chequeDate: params.chequeDate ? new Date(params.chequeDate) : undefined,
      amountPaise: params.amountPaise != null ? Math.max(0, Math.round(params.amountPaise)) : undefined,
      status: 'held',
      notes: params.notes?.trim(),
      recordedBy: params.recordedBy,
      recordedAt: new Date(),
    });

    await farmer.save({ session });

    await logAudit({
      tenantId: params.tenantId || 'shop',
      action: 'FARMER_CHEQUE_ADD',
      userId: params.recordedBy,
      collection: 'shopfarmers',
      documentId: farmer._id,
      before,
      after: farmer.toObject(),
      session,
    });

    return farmer;
  });
}

/** Suspend or reactivate an existing farmer credit facility with mandatory audit reason. */
export async function suspendOrReactivateFarmerCredit(params: {
  tenantId?: string;
  farmerId: string;
  action: 'suspend' | 'reactivate';
  reason: string;
  approvedLimitPaise?: number;
  actorId: string;
}) {
  if (!params.reason?.trim()) {
    throw new ErpError(400, 'REASON_REQUIRED', 'A valid reason is required for credit suspension or reactivation.');
  }

  return withTransaction(async (session) => {
    const farmer = await requireShopFarmer(params.farmerId, session);
    const before = farmer.toObject();

    if (params.action === 'suspend') {
      farmer.creditStatus = 'suspended';
      farmer.creditSuspendedReason = params.reason.trim();
      farmer.creditSuspendedAt = new Date();
      farmer.creditSuspendedBy = params.actorId;
      farmer.creditApproval = {
        ...(farmer.creditApproval || {}),
        status: 'suspended',
        reviewedBy: params.actorId,
        reviewedAt: new Date(),
        remarks: params.reason.trim(),
      };
    } else {
      const targetLimitPaise =
        params.approvedLimitPaise != null && params.approvedLimitPaise > 0
          ? Math.round(params.approvedLimitPaise)
          : getFarmerApprovedLimitPaise(farmer);

      if (!targetLimitPaise || targetLimitPaise <= 0) {
        throw new ErpError(400, 'INVALID_CREDIT_LIMIT', 'Positive approved credit limit is required to reactivate credit.');
      }

      farmer.creditStatus = 'approved';
      farmer.creditLimitPaise = targetLimitPaise;
      farmer.creditLimit = fromPaise(targetLimitPaise);
      farmer.creditReactivatedAt = new Date();
      farmer.creditReactivatedBy = params.actorId;
      farmer.creditApproval = {
        ...(farmer.creditApproval || {}),
        status: 'approved',
        approvedLimitPaise: targetLimitPaise,
        reviewedBy: params.actorId,
        reviewedAt: new Date(),
        remarks: params.reason.trim(),
      };
    }

    await farmer.save({ session });

    await logAudit({
      tenantId: params.tenantId || 'shop',
      action: params.action === 'suspend' ? 'FARMER_CREDIT_SUSPEND' : 'FARMER_CREDIT_REACTIVATE',
      userId: params.actorId,
      collection: 'shopfarmers',
      documentId: farmer._id,
      before,
      after: farmer.toObject(),
      reason: params.reason.trim(),
      session,
    });

    return farmer;
  });
}

/** Records an Admin-approved opening credit/advance balance entry in the canonical ledger. */
export async function recordFarmerOpeningBalance(params: {
  tenantId?: string;
  farmerId: string;
  cultureId?: string;
  amountPaise: number;
  direction?: 'DEBIT' | 'CREDIT';
  effectiveDate?: Date | string;
  notes?: string;
  idempotencyKey?: string;
  approvedBy: string;
}) {
  const tenantId = params.tenantId || 'shop';
  const cleanKey = params.idempotencyKey ? String(params.idempotencyKey).trim() : undefined;
  const amtPaise = Math.round(Number(params.amountPaise || 0));
  if (!Number.isSafeInteger(amtPaise) || amtPaise <= 0) {
    throw new ErpError(400, 'INVALID_OPENING_BALANCE', 'Positive opening balance amount is required.');
  }
  const direction = params.direction === 'CREDIT' ? 'CREDIT' : 'DEBIT';

  return withTransaction(async (session) => {
    if (cleanKey) {
      const existing: any = await LedgerEntry.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existing) return { entry: existing, _idempotent: true };
    }

    const farmer = await requireShopFarmer(params.farmerId, session);
    const before = farmer.toObject();
    const prevCredit = getFarmerOutstandingPaise(farmer);
    const nextCredit = direction === 'DEBIT' ? prevCredit + amtPaise : Math.max(0, prevCredit - amtPaise);

    farmer.totalCreditPaise = nextCredit;
    farmer.totalCredit = fromPaise(nextCredit);
    await farmer.save({ session });

    const [entry] = await LedgerEntry.create(
      [
        {
          tenantId,
          farmerId: String(farmer._id),
          cultureId: params.cultureId && mongoose.Types.ObjectId.isValid(params.cultureId) ? params.cultureId : undefined,
          entryDate: params.effectiveDate ? new Date(params.effectiveDate) : new Date(),
          type: 'OpeningBalance',
          direction,
          amount: fromPaise(amtPaise),
          amountPaise: amtPaise,
          balanceAfter: fromPaise(nextCredit),
          balanceAfterPaise: nextCredit,
          referenceType: 'Adjustment',
          referenceId: farmer._id,
          relatedId: farmer._id,
          reason: 'Admin opening balance entry',
          notes: params.notes?.trim() || 'Opening balance initialized by Admin',
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
          createdBy: params.approvedBy,
        },
      ],
      { session }
    );

    await logAudit({
      tenantId,
      action: 'FARMER_OPENING_BALANCE',
      userId: params.approvedBy,
      collection: 'ledgerentries',
      documentId: entry._id,
      before: { totalCreditPaise: prevCredit },
      after: { totalCreditPaise: nextCredit, entry: entry.toObject() },
      reason: params.notes?.trim() || 'Opening balance',
      session,
    });

    return { entry, farmer, updatedCreditPaise: nextCredit, _idempotent: false };
  });
}

/** Records an auditable Admin DEBIT or CREDIT adjustment against a farmer's canonical ledger. */
export async function recordFarmerLedgerAdjustment(params: {
  tenantId?: string;
  farmerId: string;
  cultureId?: string;
  direction: 'DEBIT' | 'CREDIT';
  amountPaise: number;
  reason: string;
  notes?: string;
  idempotencyKey?: string;
  createdBy: string;
}) {
  const tenantId = params.tenantId || 'shop';
  const cleanKey = params.idempotencyKey ? String(params.idempotencyKey).trim() : undefined;
  const amtPaise = Math.round(Number(params.amountPaise || 0));
  if (!Number.isSafeInteger(amtPaise) || amtPaise <= 0) {
    throw new ErpError(400, 'INVALID_ADJUSTMENT_AMOUNT', 'Positive adjustment amount is required.');
  }
  if (!params.reason?.trim()) {
    throw new ErpError(400, 'ADJUSTMENT_REASON_REQUIRED', 'Mandatory reason is required for ledger adjustment.');
  }
  const direction = params.direction === 'CREDIT' ? 'CREDIT' : 'DEBIT';

  return withTransaction(async (session) => {
    if (cleanKey) {
      const existing: any = await LedgerEntry.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existing) return { entry: existing, _idempotent: true };
    }

    const farmer = await requireShopFarmer(params.farmerId, session);
    const prevCredit = getFarmerOutstandingPaise(farmer);
    if (direction === 'CREDIT' && amtPaise > prevCredit) {
      throw new ErpError(
        409,
        'NEGATIVE_BALANCE_PREVENTED',
        `Credit adjustment ₹${fromPaise(amtPaise)} exceeds outstanding farmer balance ₹${fromPaise(prevCredit)}.`
      );
    }
    const nextCredit = direction === 'DEBIT' ? prevCredit + amtPaise : prevCredit - amtPaise;

    farmer.totalCreditPaise = nextCredit;
    farmer.totalCredit = fromPaise(nextCredit);
    await farmer.save({ session });

    const [entry] = await LedgerEntry.create(
      [
        {
          tenantId,
          farmerId: String(farmer._id),
          cultureId: params.cultureId && mongoose.Types.ObjectId.isValid(params.cultureId) ? params.cultureId : undefined,
          entryDate: new Date(),
          type: 'Adjustment',
          direction,
          amount: fromPaise(amtPaise),
          amountPaise: amtPaise,
          balanceAfter: fromPaise(nextCredit),
          balanceAfterPaise: nextCredit,
          referenceType: 'Adjustment',
          referenceId: farmer._id,
          relatedId: farmer._id,
          reason: params.reason.trim(),
          notes: params.notes?.trim() || params.reason.trim(),
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
          createdBy: params.createdBy,
        },
      ],
      { session }
    );

    await logAudit({
      tenantId,
      action: 'FARMER_LEDGER_ADJUSTMENT',
      userId: params.createdBy,
      collection: 'ledgerentries',
      documentId: entry._id,
      before: { totalCreditPaise: prevCredit },
      after: { totalCreditPaise: nextCredit, entry: entry.toObject() },
      reason: params.reason.trim(),
      session,
    });

    return { entry, farmer, updatedCreditPaise: nextCredit, _idempotent: false };
  });
}

/** Computes invoice category breakdown (Medicine vs Feed vs Other), invoice-wise due, aging, and chronological ledger statement. */
export async function buildFarmerLedgerAndCreditStatement(params: {
  farmerId: string;
  cultureId?: string;
  from?: string;
  to?: string;
  now?: Date;
}) {
  const { farmerId, cultureId, from, to } = params;
  const now = params.now || new Date();
  const farmer: any = await ShopFarmer.findById(farmerId).lean();
  if (!farmer) throw new ErpError(404, 'SHOP_FARMER_NOT_FOUND', 'Farmer not found.');

  const culture: any = cultureId && mongoose.Types.ObjectId.isValid(cultureId)
    ? await ShopCulture.findById(cultureId).lean()
    : null;

  const invFilter: any = { farmerId: String(farmer._id), status: { $ne: 'cancelled' } };
  if (culture) invFilter.cultureId = culture._id;

  const ledgerFilter: any = { farmerId: String(farmer._id) };
  if (culture) ledgerFilter.cultureId = culture._id;

  const [invoices, payments, allEntries] = await Promise.all([
    Invoice.find(invFilter)
      .populate('items.productId', 'name code category brand company baseStockUnit')
      .sort({ createdAt: 1 })
      .lean(),
    Payment.find({
      farmerId: String(farmer._id),
      ...(culture ? { cultureId: culture._id } : {}),
    })
      .sort({ createdAt: 1 })
      .lean(),
    LedgerEntry.find(ledgerFilter).sort({ entryDate: 1, createdAt: 1 }).lean(),
  ]);

  let medicineTotalPaise = 0;
  let feedTotalPaise = 0;
  let otherTotalPaise = 0;
  const categoryTotalsPaise: Record<string, number> = {};

  const openInvoices: any[] = [];
  const dueDays = Math.max(0, Number(farmer.creditDueDays ?? 30));
  let overdueAmountPaise = 0;
  let maxOverdueDays = 0;

  for (const inv of invoices as any[]) {
    for (const item of inv.items || []) {
      const cat = String(item.productId?.category || 'Other');
      const linePaise = Number(item.totalPaise ?? toPaise(item.total || 0));
      categoryTotalsPaise[cat] = (categoryTotalsPaise[cat] || 0) + linePaise;
      if (cat === 'Feed') feedTotalPaise += linePaise;
      else if (['Medicine', 'Probiotic', 'Disinfectant', 'Minerals', 'Mineral', 'Chemical'].includes(cat)) {
        medicineTotalPaise += linePaise;
      } else {
        otherTotalPaise += linePaise;
      }
    }

    const totalP = Number(inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0));
    const paidP = Number(inv.paidAmountPaise ?? toPaise(inv.paidAmount || 0));
    const balanceP = Math.max(0, totalP - paidP);
    if (balanceP > 0) {
      const ageDays = Math.max(0, Math.floor((now.getTime() - new Date(inv.createdAt).getTime()) / (24 * 3600 * 1000)));
      const isOverdue = ageDays > dueDays;
      const daysOverdue = isOverdue ? ageDays - dueDays : 0;
      if (isOverdue) {
        overdueAmountPaise += balanceP;
        if (daysOverdue > maxOverdueDays) maxOverdueDays = daysOverdue;
      }
      openInvoices.push({
        invoiceId: inv._id,
        invoiceNumber: inv.invoiceNumber,
        date: inv.createdAt,
        cultureId: inv.cultureId,
        totalAmountPaise: totalP,
        totalAmount: fromPaise(totalP),
        paidAmountPaise: paidP,
        paidAmount: fromPaise(paidP),
        balanceDuePaise: balanceP,
        balanceDue: fromPaise(balanceP),
        ageDays,
        daysOverdue,
        isOverdue,
      });
    }
  }

  // Chronological ledger rows (filtering dates cleanly while keeping true prior opening balance)
  const fromDate = from ? new Date(`${from}T00:00:00.000Z`) : null;
  const toDate = to ? new Date(`${to}T23:59:59.999Z`) : null;

  let rawRows: any[] = [];
  if (allEntries.length > 0) {
    rawRows = (allEntries as any[]).map((e) => {
      const amtPaise = Number(e.amountPaise ?? toPaise(e.amount || 0));
      const isDebit = e.direction ? e.direction === 'DEBIT' : ['Sale', 'Purchase', 'OpeningBalance', 'CashAdvance'].includes(e.type);
      return {
        _id: e._id,
        type: e.type,
        direction: isDebit ? 'DEBIT' : 'CREDIT',
        date: e.entryDate || e.createdAt,
        description: e.notes || e.reason || e.type,
        reason: e.reason,
        debitPaise: isDebit ? amtPaise : 0,
        creditPaise: isDebit ? 0 : amtPaise,
        debit: isDebit ? fromPaise(amtPaise) : 0,
        credit: isDebit ? 0 : fromPaise(amtPaise),
        referenceType: e.referenceType,
        referenceId: e.referenceId || e.relatedId,
        cultureId: e.cultureId,
      };
    });
  } else {
    for (const inv of invoices as any[]) {
      const amtPaise = Number(inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0));
      rawRows.push({
        type: 'Invoice',
        direction: 'DEBIT',
        date: inv.createdAt,
        description: `Sale Bill ${inv.invoiceNumber || inv._id}`,
        debitPaise: amtPaise,
        creditPaise: 0,
        debit: fromPaise(amtPaise),
        credit: 0,
        referenceType: 'Invoice',
        referenceId: inv._id,
        cultureId: inv.cultureId,
      });
    }
    for (const pmt of payments as any[]) {
      const amtPaise = Number(pmt.amountPaise ?? toPaise(pmt.amount || 0));
      rawRows.push({
        type: 'Payment',
        direction: 'CREDIT',
        date: pmt.createdAt,
        description: `Payment (${pmt.method})`,
        debitPaise: 0,
        creditPaise: amtPaise,
        debit: 0,
        credit: fromPaise(amtPaise),
        referenceType: 'Payment',
        referenceId: pmt._id,
        cultureId: pmt.cultureId,
      });
    }
    rawRows.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  }

  let openingBalanceBeforePeriodPaise = 0;
  let runningPaise = 0;
  const periodRows: any[] = [];

  for (const row of rawRows) {
    const tMs = new Date(row.date).getTime();
    if (fromDate && tMs < fromDate.getTime()) {
      openingBalanceBeforePeriodPaise += row.debitPaise - row.creditPaise;
      runningPaise = openingBalanceBeforePeriodPaise;
      continue;
    }
    if (toDate && tMs > toDate.getTime()) {
      continue;
    }
    runningPaise += row.debitPaise - row.creditPaise;
    periodRows.push({
      ...row,
      balancePaise: runningPaise,
      balance: fromPaise(runningPaise),
    });
  }

  const periodDebitPaise = periodRows.reduce((s, r) => s + r.debitPaise, 0);
  const periodCreditPaise = periodRows.reduce((s, r) => s + r.creditPaise, 0);
  const closingBalancePaise = runningPaise;
  const approvedLimitPaise = getFarmerApprovedLimitPaise(farmer);
  const outstandingLivePaise = getFarmerOutstandingPaise(farmer);
  const limitUtilizationPercent =
    approvedLimitPaise > 0 ? Math.round((outstandingLivePaise / approvedLimitPaise) * 10000) / 100 : 0;

  return {
    farmer: {
      _id: farmer._id,
      farmerCode: farmer.farmerCode,
      name: farmer.name,
      phoneNumber: farmer.phoneNumber,
      alternatePhone: farmer.alternatePhone,
      village: farmer.village,
      district: farmer.district,
      address: farmer.address,
      creditStatus: farmer.creditStatus || 'none',
      creditDueDays: dueDays,
      approvedLimitPaise,
      approvedLimit: fromPaise(approvedLimitPaise),
      outstandingCreditPaise: outstandingLivePaise,
      outstandingCredit: fromPaise(outstandingLivePaise),
      limitUtilizationPercent,
    },
    culture: culture
      ? {
          _id: culture._id,
          cultureId: culture.cultureId,
          status: culture.status,
          startDate: culture.startDate,
          expectedHarvestDate: culture.expectedHarvestDate,
          actualCompletionDate: culture.actualCompletionDate || culture.endDate,
          pondId: culture.pondId,
          pondLabel: culture.pondLabel,
        }
      : null,
    period: { from: from || null, to: to || null },
    openingBalancePaise: openingBalanceBeforePeriodPaise,
    openingBalance: fromPaise(openingBalanceBeforePeriodPaise),
    totalDebitPaise: periodDebitPaise,
    totalDebit: fromPaise(periodDebitPaise),
    totalCreditPaise: periodCreditPaise,
    totalCredit: fromPaise(periodCreditPaise),
    closingBalancePaise,
    closingBalance: fromPaise(closingBalancePaise),
    categoryBreakdown: {
      medicineTotalPaise,
      medicineTotal: fromPaise(medicineTotalPaise),
      feedTotalPaise,
      feedTotal: fromPaise(feedTotalPaise),
      otherTotalPaise,
      otherTotal: fromPaise(otherTotalPaise),
      byCategoryPaise: categoryTotalsPaise,
    },
    overdueSummary: {
      overdueAmountPaise,
      overdueAmount: fromPaise(overdueAmountPaise),
      maxOverdueDays,
      openInvoiceCount: openInvoices.length,
    },
    openInvoices,
    entries: periodRows,
  };
}
