import mongoose from 'mongoose';
import { ShopFarmer } from '../models/shopFarmer.js';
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

export async function validateFarmerCreditEligibility(params: {
  farmerId: string;
  tenantId?: string;
  additionalCreditPaise: number;
  session?: mongoose.ClientSession;
}) {
  const { farmerId, tenantId = 'shop', additionalCreditPaise, session } = params;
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
  return { farmer, evaluation };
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
