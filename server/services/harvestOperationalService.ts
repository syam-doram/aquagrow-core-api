/**
 * harvestOperationalService.ts — Stage C, D & E Canonical Harvest Operational Lifecycle
 *
 * Manages initial harvest creation -> in-progress tracking -> multi-count completion ->
 * manager review/correction/approval -> 1:1 HarvestSettlement linkage WITHOUT posting financial transactions.
 * Reuses existing `HarvestDraft` (`harvestdrafts`) and `HarvestSettlement` (`harvestsettlements`).
 */
import mongoose from 'mongoose';
import { HarvestDraft, AdminUser as CoreAdminUser } from '../db.js';
import { AdminUser as StaffUser } from '../models/adminUser.js';
import { Buyer } from '../models/buyer.js';
import { ShopCulture } from '../models/culture.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { AuditLog, logAudit } from '../utils/auditLog.js';
import { fromPaise, multiplyRatePaiseByQty, toPaise } from '../utils/money.js';
import { isFinancialAuthorized, serializeOperationalHarvest, serializeHarvestSettlement } from '../utils/serializer.js';
import { withTransaction } from '../utils/transaction.js';
import { ErpError } from './erpErrors.js';
import { getFarmerOutstandingPaise, requireShopFarmer } from './farmerCreditService.js';
import { resolveOrRegisterExternalHarvestCustomer } from './externalHarvestCustomerService.js';
import {
  normalizeCountLinesList,
  normalizeMultiLevelExpenses,
  normalizeVehicleAllocationsAndReconcile,
  resolveAndNormalizeBuyerAllocations,
} from './harvestMultiAllocationEngine.js';
import { nextSequenceNumber } from './sequenceService.js';

export type OperationalHarvestStatus =
  | 'CREATED'
  | 'IN_PROGRESS'
  | 'SUBMITTED_FOR_REVIEW'
  | 'CORRECTION_REQUIRED'
  | 'APPROVED'
  | 'CANCELLED';

export const ALLOWED_OPERATIONAL_TRANSITIONS: Record<
  OperationalHarvestStatus,
  ReadonlySet<OperationalHarvestStatus>
> = {
  CREATED: new Set(['IN_PROGRESS', 'SUBMITTED_FOR_REVIEW', 'CANCELLED']),
  IN_PROGRESS: new Set(['IN_PROGRESS', 'SUBMITTED_FOR_REVIEW', 'CANCELLED']),
  SUBMITTED_FOR_REVIEW: new Set(['CORRECTION_REQUIRED', 'APPROVED', 'CANCELLED']),
  CORRECTION_REQUIRED: new Set(['IN_PROGRESS', 'SUBMITTED_FOR_REVIEW', 'CANCELLED']),
  APPROVED: new Set(['CANCELLED']),
  CANCELLED: new Set([]),
};

export interface CountLineInput {
  countPerKg: number;
  acceptedWeightKg?: number;
  weightKg?: number;
  ratePerKg?: number;
  ratePerKgPaise?: number;
  buyerId?: string;
  notes?: string;
}

export interface OperationalExpenseInput {
  description: string;
  category?: 'transport' | 'ice' | 'labour' | 'crates' | 'loading' | 'other' | string;
  amount?: number;
  amountPaise?: number;
  responsibleParty?: 'KAKATIYA' | 'FARMER' | 'BUYER' | 'SHARED' | string;
  notes?: string;
}

export interface SupportingDocInput {
  docType?: string;
  title: string;
  referenceNumber?: string;
  fileUrl?: string;
  notes?: string;
}

function cleanText(val: unknown): string | undefined {
  if (val === undefined || val === null) return undefined;
  const s = String(val).trim();
  return s ? s : undefined;
}

function cleanOptionalMobile(val: unknown, label = 'Mobile number'): string | undefined {
  const raw = cleanText(val);
  if (!raw) return undefined;
  const stripped = raw.replace(/[\s\-()]/g, '').replace(/^(?:\+?91|0)/, '');
  if (!/^[6-9]\d{9}$/.test(stripped)) {
    throw new ErpError(400, 'INVALID_MOBILE_NUMBER', `${label} must be a valid 10-digit Indian mobile number.`);
  }
  return stripped;
}

function roundWeight(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function roundCount(n: number): number {
  return Math.round(n * 100) / 100;
}

function isModelQueryable(Model: any): boolean {
  return (
    mongoose.connection.readyState === 1 ||
    Boolean(Model?.find?.mock || Model?.findOne?.mock || Model?.findById?.mock)
  );
}

async function createDocTransactional(Model: any, doc: any, session: any): Promise<any> {
  if (session && mongoose.connection.readyState === 1) {
    const [created] = await Model.create([doc], { session });
    return created;
  }
  const created = await Model.create(doc);
  return Array.isArray(created) ? created[0] : created;
}

/**
 * Deterministic operational status resolver supporting historical HarvestDrafts without `operationalStatus`.
 */
export function resolveDraftOperationalStatus(draft: any, linkedSettlement?: any): OperationalHarvestStatus {
  if (!draft) return 'CREATED';
  if (draft.operationalStatus && ALLOWED_OPERATIONAL_TRANSITIONS[draft.operationalStatus as OperationalHarvestStatus]) {
    return draft.operationalStatus as OperationalHarvestStatus;
  }
  if (draft.status === 'cancelled') return 'CANCELLED';
  if (draft.status === 'settled' || draft.status === 'reviewed') return 'APPROVED';
  if (linkedSettlement) {
    if (linkedSettlement.status === 'cancelled' || linkedSettlement.operationalStatus === 'CANCELLED') {
      return 'CANCELLED';
    }
    if (linkedSettlement.status === 'settled' || linkedSettlement.operationalStatus === 'APPROVED') {
      return 'APPROVED';
    }
  }
  // Legacy staff drafts without operationalStatus had weight entered and awaited Admin review
  return 'SUBMITTED_FOR_REVIEW';
}

export function resolveSettlementOperationalStatus(settlement: any, linkedDraft?: any): OperationalHarvestStatus {
  if (!settlement) return 'CREATED';
  if (
    settlement.operationalStatus &&
    ALLOWED_OPERATIONAL_TRANSITIONS[settlement.operationalStatus as OperationalHarvestStatus]
  ) {
    return settlement.operationalStatus as OperationalHarvestStatus;
  }
  if (settlement.status === 'cancelled') return 'CANCELLED';
  if (linkedDraft) return resolveDraftOperationalStatus(linkedDraft, settlement);
  return 'APPROVED';
}

export function legacyStatusFromOperational(
  opStatus: OperationalHarvestStatus,
  currentSettlementStatus?: string
): 'draft' | 'reviewed' | 'settled' | 'cancelled' {
  if (currentSettlementStatus === 'settled' && opStatus === 'APPROVED') return 'settled';
  if (opStatus === 'APPROVED') return 'reviewed';
  if (opStatus === 'CANCELLED') return 'cancelled';
  return 'draft';
}

export function normalizeCountLinesAndTotals(params: {
  countLines?: CountLineInput[];
  acceptedWeightKg?: number;
  actualWeightKg?: number;
  weightKg?: number;
  countPerKg?: number;
  ratePerKg?: number;
  ratePerKgPaise?: number;
  requirePositiveForSubmission?: boolean;
}) {
  const res = normalizeCountLinesList({
    countLines: params.countLines,
    acceptedWeightKg: params.acceptedWeightKg ?? params.actualWeightKg ?? params.weightKg,
    countPerKg: params.countPerKg,
    ratePerKg: params.ratePerKg,
    ratePerKgPaise: params.ratePerKgPaise,
    requirePositiveForSubmission: params.requirePositiveForSubmission,
  });
  return {
    countLines: res.countLines,
    actualWeightKg: res.acceptedWeightKg,
    rejectedWeightKg: res.rejectedWeightKg,
    countPerKg: res.countPerKg,
    confirmedRatePerKgPaise: res.confirmedRatePerKgPaise,
    confirmedRatePerKg: res.confirmedRatePerKg,
    grossValuePaise: res.grossValuePaise,
    grossValue: res.grossValue,
  };
}

function normalizeExpenses(rawExpenses: unknown, actorId: string) {
  if (!Array.isArray(rawExpenses)) return { list: [], totalPaise: 0 };
  const validCategories = new Set(['transport', 'ice', 'labour', 'crates', 'loading', 'other']);
  const validParties = new Set(['KAKATIYA', 'FARMER', 'BUYER', 'SHARED']);

  const list = rawExpenses
    .filter((e) => e && (cleanText(e.description) || Number(e.amount ?? e.amountPaise ?? 0) > 0))
    .map((e, idx) => {
      const desc = cleanText(e.description) || `Expense #${idx + 1}`;
      const amtPaise = e.amountPaise != null ? Math.round(Number(e.amountPaise)) : toPaise(e.amount ?? 0);
      if (!Number.isFinite(amtPaise) || amtPaise < 0) {
        throw new ErpError(400, 'INVALID_EXPENSE', `Expense "${desc}": amount cannot be negative.`);
      }
      const cat = String(e.category || 'other').toLowerCase();
      const party = String(e.responsibleParty || 'KAKATIYA').toUpperCase();
      if (!validParties.has(party)) {
        throw new ErpError(400, 'INVALID_EXPENSE_PARTY', `Expense responsibleParty must be KAKATIYA, FARMER, BUYER, or SHARED.`);
      }
      return {
        description: desc,
        category: validCategories.has(cat) ? cat : 'other',
        amountPaise: amtPaise,
        amount: fromPaise(amtPaise),
        responsibleParty: party,
        ...(cleanText(e.notes) ? { notes: cleanText(e.notes) } : {}),
        recordedBy: actorId,
        recordedAt: new Date(),
      };
    });

  const totalPaise = list.reduce((s, e) => s + e.amountPaise, 0);
  return { list, totalPaise };
}

function normalizeSupportingDocs(rawDocs: unknown, actorId: string, actorName?: string) {
  if (!Array.isArray(rawDocs)) return [];
  const validTypes = new Set(['weight_slip', 'grade_sheet', 'vehicle_challan', 'gate_pass', 'photo', 'other']);
  return rawDocs
    .filter((d) => d && cleanText(d.title))
    .map((d) => ({
      docType: validTypes.has(String(d.docType || 'weight_slip')) ? String(d.docType) : 'other',
      title: String(d.title).trim(),
      ...(cleanText(d.referenceNumber) ? { referenceNumber: cleanText(d.referenceNumber) } : {}),
      ...(cleanText(d.fileUrl) ? { fileUrl: cleanText(d.fileUrl) } : {}),
      ...(cleanText(d.notes) ? { notes: cleanText(d.notes) } : {}),
      uploadedBy: d.uploadedBy || actorId,
      uploadedByName: d.uploadedByName || actorName || actorId,
      uploadedAt: d.uploadedAt ? new Date(d.uploadedAt) : new Date(),
    }));
}

async function resolveAssignee(assignedStaffId: unknown, session?: any) {
  const cleanId = cleanText(assignedStaffId);
  if (!cleanId) return null;
  if (!mongoose.Types.ObjectId.isValid(cleanId)) {
    throw new ErpError(400, 'INVALID_STAFF_ID', 'Invalid assignedStaffId format.');
  }
  const staff: any = isModelQueryable(StaffUser)
    ? await StaffUser.findById(cleanId).select('_id name role active').session(session).lean()
    : null;
  if (staff) {
    if (staff.active === false) {
      throw new ErpError(422, 'STAFF_INACTIVE', 'Cannot assign an inactive staff member to a harvest.');
    }
    return { id: String(staff._id), name: staff.name, role: staff.role };
  }
  const admin: any = isModelQueryable(CoreAdminUser)
    ? await CoreAdminUser.findById(cleanId).select('_id name role isActive').session(session).lean()
    : null;
  if (admin) {
    if (admin.isActive === false) {
      throw new ErpError(422, 'STAFF_INACTIVE', 'Cannot assign a deactivated manager/admin to a harvest.');
    }
    return { id: String(admin._id), name: admin.name, role: admin.role };
  }
  throw new ErpError(404, 'STAFF_NOT_FOUND', 'Assigned staff member was not found.');
}

async function resolveBuyerSelection(params: {
  arrangement?: 'KAKATIYA_ARRANGED' | 'FARMER_ARRANGED';
  buyerId?: string | null;
  externalBuyerName?: string;
  externalBuyerMobile?: string;
  externalBuyerCompany?: string;
  externalBuyerLocation?: string;
  requireBuyerForSubmission?: boolean;
  existingBuyerId?: string;
  session?: any;
}) {
  const arr = params.arrangement;
  const bId = params.buyerId === null ? undefined : cleanText(params.buyerId);
  const extName = !bId ? cleanText(params.externalBuyerName) : undefined;
  const extMobile = !bId ? cleanOptionalMobile(params.externalBuyerMobile, 'External buyer mobile') : undefined;
  const extCompany = !bId ? cleanText(params.externalBuyerCompany) : undefined;
  const extLoc = !bId ? cleanText(params.externalBuyerLocation) : undefined;

  if (params.requireBuyerForSubmission) {
    if (arr === 'KAKATIYA_ARRANGED' && !bId) {
      throw new ErpError(400, 'BUYER_REQUIRED', 'Registered buyer is required before submitting Kakatiya-arranged harvest.');
    }
    if (arr === 'FARMER_ARRANGED' && !bId && !extName) {
      throw new ErpError(400, 'EXTERNAL_BUYER_REQUIRED', 'Registered buyer or external buyer name is required before submission.');
    }
    if (!arr && !bId && !extName) {
      throw new ErpError(400, 'BUYER_REQUIRED', 'Select an active buyer or enter external buyer details before submission.');
    }
  }

  let buyerDoc: any = null;
  if (bId) {
    if (!mongoose.Types.ObjectId.isValid(bId)) {
      throw new ErpError(400, 'INVALID_BUYER_ID', 'Invalid buyerId format.');
    }
    buyerDoc = await Buyer.findById(bId).session(params.session).lean();
    if (!buyerDoc) {
      throw new ErpError(404, 'BUYER_NOT_FOUND', 'Registered buyer not found.');
    }
    const buyerChanged = bId !== String(params.existingBuyerId || '');
    if (buyerChanged && buyerDoc.isActive === false) {
      throw new ErpError(422, 'BUYER_INACTIVE', `Inactive buyer "${buyerDoc.buyerName}" cannot be assigned.`);
    }
  }

  if (buyerDoc) {
    return {
      buyerDoc,
      fields: {
        buyerSource: 'registered_master' as const,
        buyerId: buyerDoc._id,
        buyerCodeSnapshot: buyerDoc.buyerCode,
        buyerName: buyerDoc.buyerName,
        buyerPhone: buyerDoc.mobileNumber,
        buyerCompanyNameSnapshot: buyerDoc.companyName,
        buyerLocationSnapshot: buyerDoc.location,
        externalBuyerName: undefined,
        externalBuyerMobile: undefined,
        externalBuyerCompany: undefined,
        externalBuyerLocation: undefined,
      },
    };
  }

  if (extName) {
    return {
      buyerDoc: null,
      fields: {
        buyerSource: 'external_farmer_buyer' as const,
        buyerId: undefined,
        buyerCodeSnapshot: undefined,
        buyerName: extName,
        buyerPhone: extMobile,
        buyerCompanyNameSnapshot: extCompany,
        buyerLocationSnapshot: extLoc,
        externalBuyerName: extName,
        externalBuyerMobile: extMobile,
        externalBuyerCompany: extCompany,
        externalBuyerLocation: extLoc,
      },
    };
  }

  return { buyerDoc: null, fields: null };
}

/**
 * Merges `HarvestSettlement` + `HarvestDraft` records into one deduplicated canonical list & summary.
 * Prevents double counting across Farmer, Culture, Staff, Admin, and Registered Buyer views.
 */
export function mergeCanonicalHarvestRecords(params: {
  settlements: any[];
  drafts: any[];
  userRole?: string;
}) {
  const { settlements, drafts, userRole } = params;
  const draftById = new Map<string, any>();
  const draftBySettlementId = new Map<string, any>();

  for (const d of drafts || []) {
    draftById.set(String(d._id), d);
    if (d.settlementId) {
      draftBySettlementId.set(String(d.settlementId?._id || d.settlementId), d);
    }
  }

  const pairedDraftIds = new Set<string>();
  const records: any[] = [];

  for (const sRaw of settlements || []) {
    const s = serializeHarvestSettlement(sRaw, userRole);
    const linkedDraftId = s.harvestDraftId ? String(s.harvestDraftId?._id || s.harvestDraftId) : undefined;
    const linkedDraft =
      (linkedDraftId && draftById.get(linkedDraftId)) ||
      draftBySettlementId.get(String(s._id)) ||
      null;
    if (linkedDraft) pairedDraftIds.add(String(linkedDraft._id));

    const opStatus = resolveSettlementOperationalStatus(s, linkedDraft);
    const reference =
      s.settlementNumber ||
      linkedDraft?.harvestReference ||
      `HARV-${String(s._id).slice(-6).toUpperCase()}`;

    const merged = serializeOperationalHarvest(
      {
        ...linkedDraft,
        ...s,
        canonicalId: String(linkedDraft?._id || s._id),
        sourceKind: linkedDraft ? 'linked_settlement' : 'settlement',
        harvestReference: reference,
        settlementId: String(s._id),
        ...(linkedDraft ? { harvestDraftId: String(linkedDraft._id) } : {}),
        operationalStatus: opStatus,
        financialSettlementStatus: s.status || 'draft',
        settlementPaymentStatus: s.settlementPaymentStatus || 'pending',
        buyerPaymentStatus:
          s.buyerPaymentStatus ||
          linkedDraft?.buyerPaymentStatus ||
          (s.settlementPaymentStatus === 'paid' ? 'PAID' : 'UNPAID'),
        farmerSettlementStatus: s.status === 'settled' ? 'settled' : 'pending',
        verifiedPaidToKakatiyaPaise: s.verifiedPaidToKakatiyaPaise ?? linkedDraft?.verifiedPaidToKakatiyaPaise ?? 0,
        verifiedPaidDirectToFarmerPaise: s.verifiedPaidDirectToFarmerPaise ?? linkedDraft?.verifiedPaidDirectToFarmerPaise ?? 0,
        verifiedKakatiyaPayoutPaise: s.verifiedKakatiyaPayoutPaise ?? linkedDraft?.verifiedKakatiyaPayoutPaise ?? 0,
        verifiedCommissionPaidPaise: s.verifiedCommissionPaidPaise ?? linkedDraft?.verifiedCommissionPaidPaise ?? 0,
        verifiedRecoveryEarmarkedPaise: s.verifiedRecoveryEarmarkedPaise ?? linkedDraft?.verifiedRecoveryEarmarkedPaise ?? 0,
        verifiedTotalPaidPaise: s.verifiedTotalPaidPaise ?? linkedDraft?.verifiedTotalPaidPaise ?? 0,
        pendingVerificationPaise: s.pendingVerificationPaise ?? linkedDraft?.pendingVerificationPaise ?? 0,
        pendingKakatiyaReceivablePaise: s.pendingKakatiyaReceivablePaise ?? linkedDraft?.pendingKakatiyaReceivablePaise ?? s.expectedBuyerPaymentToKakatiyaPaise ?? 0,
        pendingDirectFarmerPaise: s.pendingDirectFarmerPaise ?? linkedDraft?.pendingDirectFarmerPaise ?? s.expectedBuyerPaymentToFarmerPaise ?? 0,
        ...(s.paymentDueDate || linkedDraft?.paymentDueDate ? { paymentDueDate: s.paymentDueDate || linkedDraft?.paymentDueDate } : {}),
        ...(s.lastPaymentVerifiedAt || linkedDraft?.lastPaymentVerifiedAt ? { lastPaymentVerifiedAt: s.lastPaymentVerifiedAt || linkedDraft?.lastPaymentVerifiedAt } : {}),
        plannedHarvestDate: linkedDraft?.plannedHarvestDate || s.plannedHarvestDate || linkedDraft?.date,
        actualHarvestDate: s.actualHarvestDate || s.harvestDate || linkedDraft?.actualHarvestDate,
        harvestLocation: s.harvestLocation || linkedDraft?.harvestLocation,
        acceptedWeightKg: Number(s.weightKg ?? linkedDraft?.actualWeightKg ?? linkedDraft?.weightKg ?? 0),
        expectedWeightKg: linkedDraft?.expectedWeightKg,
        buyerAllocations: Array.isArray(s.buyerAllocations) && s.buyerAllocations.length > 0
          ? s.buyerAllocations
          : linkedDraft?.buyerAllocations || [],
        vehicleAllocations: Array.isArray(s.vehicleAllocations) && s.vehicleAllocations.length > 0
          ? s.vehicleAllocations
          : linkedDraft?.vehicleAllocations || [],
        weightReconciliation: s.weightReconciliation || linkedDraft?.weightReconciliation,
        expenseBreakdown: s.expenseBreakdown || linkedDraft?.expenseBreakdown,
        buyerCount: Array.isArray(s.buyerAllocations) && s.buyerAllocations.length > 0
          ? s.buyerAllocations.length
          : Array.isArray(linkedDraft?.buyerAllocations) && linkedDraft.buyerAllocations.length > 0
            ? linkedDraft.buyerAllocations.length
            : 1,
        vehicleCount: Array.isArray(s.vehicleAllocations) && s.vehicleAllocations.length > 0
          ? s.vehicleAllocations.length
          : Array.isArray(linkedDraft?.vehicleAllocations)
            ? linkedDraft.vehicleAllocations.length
            : (s.vehicleDetails?.vehicleNumber || linkedDraft?.vehicleDetails?.vehicleNumber ? 1 : 0),
        isEstimated: opStatus !== 'APPROVED',
        isLegacy: !linkedDraft && !s.operationalStatus,
        assignedStaffId: s.assignedStaffId || linkedDraft?.assignedStaffId || s.createdBy,
        assignedStaffName: s.assignedStaffName || linkedDraft?.assignedStaffName || linkedDraft?.submittedByName || s.createdByName,
        statusHistory: linkedDraft?.statusHistory || [],
        postApprovalCorrections: s.postApprovalCorrections || [],
      },
      userRole
    );
    records.push(merged);
  }

  for (const d of drafts || []) {
    if (pairedDraftIds.has(String(d._id))) continue;
    // Skip duplicate entry if draft already points to a settlement in list or settled without link
    if (d.settlementId && (settlements || []).some((s) => String(s._id) === String(d.settlementId?._id || d.settlementId))) {
      continue;
    }

    const opStatus = resolveDraftOperationalStatus(d);
    const reference = d.harvestReference || `DRAFT-${String(d._id).slice(-6).toUpperCase()}`;
    const wt = Number(d.actualWeightKg ?? d.weightKg ?? 0);
    const estWt = Number(d.expectedWeightKg ?? wt ?? 0);
    const grossPaise = Number(d.grossValuePaise ?? 0);

    const unlinked = serializeOperationalHarvest(
      {
        ...d,
        canonicalId: String(d._id),
        sourceKind: 'operational_draft',
        harvestReference: reference,
        harvestDraftId: String(d._id),
        operationalStatus: opStatus,
        financialSettlementStatus: 'not_created',
        buyerPaymentStatus: 'pending',
        farmerSettlementStatus: 'pending',
        plannedHarvestDate: d.plannedHarvestDate || d.date || d.createdAt,
        actualHarvestDate: d.actualHarvestDate || (opStatus === 'SUBMITTED_FOR_REVIEW' ? d.date : undefined),
        harvestDate: d.actualHarvestDate || d.plannedHarvestDate || d.date || d.createdAt,
        acceptedWeightKg: wt,
        expectedWeightKg: estWt > 0 ? estWt : undefined,
        ratePerKgPaise: d.confirmedRatePerKgPaise ?? 0,
        ratePerKg: d.confirmedRatePerKg ?? 0,
        grossValuePaise: grossPaise,
        grossValue: d.grossValue ?? fromPaise(grossPaise),
        buyerAllocations: Array.isArray(d.buyerAllocations) ? d.buyerAllocations : [],
        vehicleAllocations: Array.isArray(d.vehicleAllocations) ? d.vehicleAllocations : [],
        weightReconciliation: d.weightReconciliation,
        expenseBreakdown: d.expenseBreakdown,
        buyerCount: Array.isArray(d.buyerAllocations) && d.buyerAllocations.length > 0 ? d.buyerAllocations.length : (d.buyerId || d.externalBuyerName ? 1 : 0),
        vehicleCount: Array.isArray(d.vehicleAllocations) ? d.vehicleAllocations.length : (d.vehicleDetails?.vehicleNumber ? 1 : 0),
        isEstimated: true,
        status: legacyStatusFromOperational(opStatus),
      },
      userRole
    );
    records.push(unlinked);
  }

  // Sort most recent first
  records.sort((a, b) => {
    const dtA = new Date(a.actualHarvestDate || a.plannedHarvestDate || a.harvestDate || a.createdAt || 0).getTime();
    const dtB = new Date(b.actualHarvestDate || b.plannedHarvestDate || b.harvestDate || b.createdAt || 0).getTime();
    return dtB - dtA;
  });

  // Non-overlapping summary aggregation
  let totalCount = 0;
  let upcomingCount = 0;
  let inProgressCount = 0;
  let pendingReviewCount = 0;
  let correctionRequiredCount = 0;
  let approvedCount = 0;
  let approvedParcelCount = 0;
  let approvedFinalCount = 0;
  let cancelledCount = 0;
  let confirmedSettledCount = 0;

  let totalConfirmedWeightKg = 0;
  let approvedValuePaise = 0;
  let submittedValuePaise = 0;
  let estimatedValuePaise = 0;
  let confirmedValuePaise = 0;
  let proposedRecoveryPaise = 0;
  let confirmedRecoveryPaise = 0;

  for (const r of records) {
    const op = r.operationalStatus as OperationalHarvestStatus;
    if (op === 'CANCELLED') {
      cancelledCount += 1;
      continue;
    }
    totalCount += 1;
    const grossP = Number(r.grossValuePaise ?? toPaise(r.grossValue || 0));
    const estP = Number(r.estimatedValuePaise ?? 0);

    if (op === 'CREATED') {
      upcomingCount += 1;
      estimatedValuePaise += estP || grossP;
    } else if (op === 'IN_PROGRESS') {
      inProgressCount += 1;
      estimatedValuePaise += grossP || estP;
    } else if (op === 'SUBMITTED_FOR_REVIEW') {
      pendingReviewCount += 1;
      submittedValuePaise += grossP;
    } else if (op === 'CORRECTION_REQUIRED') {
      correctionRequiredCount += 1;
      submittedValuePaise += grossP;
    } else if (op === 'APPROVED') {
      approvedCount += 1;
      if (r.settlementType === 'final') approvedFinalCount += 1;
      else approvedParcelCount += 1;
      totalConfirmedWeightKg = roundWeight(totalConfirmedWeightKg + Number(r.acceptedWeightKg ?? r.weightKg ?? 0));
      approvedValuePaise += grossP;

      if (r.financialSettlementStatus === 'settled') {
        confirmedSettledCount += 1;
        confirmedValuePaise += grossP;
        confirmedRecoveryPaise += Number(r.creditDeductedPaise ?? 0);
      } else {
        proposedRecoveryPaise += Number(r.proposedCreditRecoveryPaise ?? r.creditDeductedPaise ?? 0);
      }
    }
  }

  return {
    records,
    summary: {
      totalCount,
      upcomingCount,
      inProgressCount,
      pendingReviewCount,
      correctionRequiredCount,
      approvedCount,
      approvedParcelCount,
      approvedFinalCount,
      cancelledCount,
      confirmedCount: confirmedSettledCount,
      draftCount: totalCount - confirmedSettledCount,
      totalConfirmedWeightKg,
      approvedValuePaise,
      submittedValuePaise,
      estimatedValuePaise,
      confirmedValuePaise,
      draftValuePaise: Math.max(0, approvedValuePaise - confirmedValuePaise) + submittedValuePaise,
      totalValuePaise: approvedValuePaise + submittedValuePaise + estimatedValuePaise,
      proposedRecoveryPaise,
      confirmedRecoveryPaise,
    },
  };
}

/**
 * STAGE 1: Staff / Manager creates initial harvest entry with minimal details.
 * Generates unique HARV-YYYYMMDD-XXXX reference, validates active farmer & culture, NO pond/weight/rate/commission required.
 */
export async function createInitialOperationalHarvest(params: {
  tenantId?: string;
  farmerType?: 'SHOP_FARMER' | 'OUTSIDE_FARMER';
  farmerId?: string;
  cultureId?: string;
  allowWithoutCulture?: boolean;
  externalFarmerId?: string;
  externalFarmerName?: string;
  externalFarmerMobile?: string;
  externalFarmerVillage?: string;
  settlementType?: 'partial' | 'final';
  plannedHarvestDate?: string | Date;
  harvestLocation?: string;
  harvestArrangementType?: 'KAKATIYA_ARRANGED' | 'FARMER_ARRANGED';
  paymentArrangement?: 'FULL_VIA_KAKATIYA' | 'CREDIT_RECOVERY_ONLY' | 'DIRECT_TO_FARMER';
  buyerId?: string;
  externalBuyerName?: string;
  externalBuyerMobile?: string;
  externalBuyerCompany?: string;
  externalBuyerLocation?: string;
  species?: string;
  expectedWeightKg?: number;
  weightKg?: number;
  expectedCountPerKg?: number;
  contactPerson?: string;
  contactPhone?: string;
  assignedStaffId?: string;
  pondId?: string;
  notes?: string;
  legacyImmediateSubmit?: boolean;
  idempotencyKey?: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  const tenantId = params.tenantId || 'shop';
  const cleanKey = cleanText(params.idempotencyKey);
  const requestedFarmerType: 'SHOP_FARMER' | 'OUTSIDE_FARMER' =
    params.farmerType === 'OUTSIDE_FARMER' ||
    (!params.farmerId && Boolean(params.externalFarmerId || cleanText(params.externalFarmerName)))
      ? 'OUTSIDE_FARMER'
      : 'SHOP_FARMER';

  if (requestedFarmerType === 'SHOP_FARMER' && !params.farmerId) {
    throw new ErpError(
      400,
      'FARMER_REQUIRED',
      'farmerId is required for Shop Farmer harvests (or select Outside Farmer mode with name, mobile & village).'
    );
  }

  const arrangement =
    params.harvestArrangementType === 'KAKATIYA_ARRANGED' || params.harvestArrangementType === 'FARMER_ARRANGED'
      ? params.harvestArrangementType
      : params.buyerId
        ? 'KAKATIYA_ARRANGED'
        : params.externalBuyerName
          ? 'FARMER_ARRANGED'
          : undefined;

  if (arrangement === 'KAKATIYA_ARRANGED' && params.legacyImmediateSubmit && !params.buyerId) {
    throw new ErpError(400, 'BUYER_REQUIRED', 'Registered buyer selection is required for Kakatiya-arranged harvests.');
  }
  if (arrangement === 'FARMER_ARRANGED' && params.legacyImmediateSubmit && !params.buyerId && !cleanText(params.externalBuyerName)) {
    throw new ErpError(400, 'EXTERNAL_BUYER_REQUIRED', 'Select a registered buyer or enter the external buyer name.');
  }

  const cleanContactPhone = cleanOptionalMobile(params.contactPhone, 'Contact phone');

  return withTransaction(async (session) => {
    if (cleanKey && (mongoose.connection.readyState === 1 || Boolean((HarvestDraft.findOne as any)?.mock))) {
      const existing: any = await HarvestDraft.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existing) return { harvest: existing, _idempotent: true };
    }

    let farmer: any = null;
    let outsideCustomer: any = null;
    let culture: any = null;

    if (requestedFarmerType === 'OUTSIDE_FARMER') {
      const extRes = await resolveOrRegisterExternalHarvestCustomer({
        tenantId,
        externalFarmerId: params.externalFarmerId,
        name: params.externalFarmerName,
        mobileNumber: params.externalFarmerMobile,
        village: params.externalFarmerVillage || params.harvestLocation,
        notes: params.notes,
        actorId: params.actorId,
        actorName: params.actorName,
        session,
      });
      outsideCustomer = extRes.customer;
      farmer = extRes.linkedShopFarmer;
      if (!farmer && params.paymentArrangement === 'CREDIT_RECOVERY_ONLY') {
        throw new ErpError(
          400,
          'OUTSIDE_FARMER_NO_CREDIT_RECOVERY',
          'Credit recovery payment arrangement is not applicable for outside farmers without a shop credit account.'
        );
      }
      if (farmer && params.cultureId) {
        if (!mongoose.Types.ObjectId.isValid(String(params.cultureId))) {
          throw new ErpError(400, 'INVALID_CULTURE_ID', 'Invalid cultureId format.');
        }
        culture = await ShopCulture.findById(params.cultureId).session(session);
        if (!culture || String(culture.farmerId) !== String(farmer._id)) {
          throw new ErpError(400, 'CULTURE_FARMER_MISMATCH', 'Selected culture cycle does not belong to farmer.');
        }
      }
    } else {
      farmer = await requireShopFarmer(params.farmerId!, session);

      if (params.cultureId) {
        if (!mongoose.Types.ObjectId.isValid(String(params.cultureId))) {
          throw new ErpError(400, 'INVALID_CULTURE_ID', 'Invalid cultureId format.');
        }
        culture = await ShopCulture.findById(params.cultureId).session(session);
        if (!culture) {
          throw new ErpError(404, 'CULTURE_NOT_FOUND', 'Shop culture cycle not found.');
        }
        if (String(culture.farmerId) !== String(farmer._id)) {
          throw new ErpError(400, 'CULTURE_FARMER_MISMATCH', 'Selected culture cycle does not belong to farmer.');
        }
        if (['closed', 'completed', 'cancelled'].includes(culture.status)) {
          throw new ErpError(
            409,
            'CULTURE_CLOSED',
            `Culture cycle ${culture.cultureId} is ${culture.status} and cannot accept new harvest entries.`
          );
        }
      }
    }

    const buyerResolved = await resolveBuyerSelection({
      arrangement,
      buyerId: params.buyerId,
      externalBuyerName: params.externalBuyerName,
      externalBuyerMobile: params.externalBuyerMobile,
      externalBuyerCompany: params.externalBuyerCompany,
      externalBuyerLocation: params.externalBuyerLocation,
      requireBuyerForSubmission: false,
      session,
    });

    const assignee = params.assignedStaffId
      ? await resolveAssignee(params.assignedStaffId, session)
      : { id: params.actorId, name: params.actorName || params.actorId, role: params.actorRole };

    const harvestReference = await nextSequenceNumber('HARV', { tenantId, dateScope: 'day', session });
    const plannedDt = params.plannedHarvestDate ? new Date(params.plannedHarvestDate) : new Date();
    const expWt =
      params.expectedWeightKg != null && params.expectedWeightKg !== ('' as any)
        ? Number(params.expectedWeightKg)
        : params.weightKg != null && params.weightKg !== ('' as any)
          ? Number(params.weightKg)
          : 0;
    if (!Number.isFinite(expWt) || expWt < 0) {
      throw new ErpError(400, 'INVALID_WEIGHT', 'Expected weight cannot be negative.');
    }
    const expCnt =
      params.expectedCountPerKg != null && params.expectedCountPerKg !== ('' as any)
        ? Number(params.expectedCountPerKg)
        : undefined;
    if (expCnt !== undefined && (!Number.isFinite(expCnt) || expCnt < 0)) {
      throw new ErpError(400, 'INVALID_COUNT', 'Expected count per KG cannot be negative.');
    }

    const initialOpStatus: OperationalHarvestStatus = params.legacyImmediateSubmit
      ? 'SUBMITTED_FOR_REVIEW'
      : 'CREATED';

    const created = await createDocTransactional(
      HarvestDraft,
      {
        tenantId,
        harvestReference,
        operationalStatus: initialOpStatus,
        status: 'draft',
        farmerType: farmer ? 'SHOP_FARMER' : 'OUTSIDE_FARMER',
        ...(farmer ? { farmerId: String(farmer._id), farmerName: farmer.name || '' } : { farmerName: outsideCustomer?.name || '' }),
        ...(outsideCustomer
          ? {
              externalFarmerId: outsideCustomer._id,
              externalFarmerCode: outsideCustomer.customerCode,
              externalFarmerName: outsideCustomer.name,
              externalFarmerMobile: outsideCustomer.mobileNumber,
              externalFarmerVillage: outsideCustomer.village,
            }
          : {}),
        ...(culture ? { cultureId: culture._id } : {}),
        ...(cleanText(params.pondId) ? { pondId: cleanText(params.pondId) } : {}),
        harvestLocation: cleanText(params.harvestLocation) || farmer?.village || outsideCustomer?.village || '',
        species: cleanText(params.species) || culture?.cropType || 'Vannamei',
        settlementType: params.settlementType === 'final' ? 'final' : 'partial',
        ...(arrangement ? { harvestArrangementType: arrangement } : {}),
        ...(params.paymentArrangement ? { paymentArrangement: params.paymentArrangement } : {}),
        ...(buyerResolved.fields
          ? buyerResolved.fields
          : { buyerSource: arrangement === 'FARMER_ARRANGED' ? 'external_farmer_buyer' : 'legacy_manual' }),
        expectedWeightKg: expWt > 0 ? roundWeight(expWt) : undefined,
        ...(expCnt !== undefined ? { expectedCountPerKg: roundCount(expCnt) } : {}),
        weightKg: roundWeight(expWt),
        plannedHarvestDate: plannedDt,
        date: plannedDt,
        ...(initialOpStatus === 'SUBMITTED_FOR_REVIEW' ? { submittedForReviewAt: new Date() } : {}),
        ...(cleanText(params.contactPerson) ? { contactPerson: cleanText(params.contactPerson) } : {}),
        ...(cleanContactPhone ? { contactPhone: cleanContactPhone } : {}),
        ...(assignee
          ? {
              assignedStaffId: assignee.id,
              assignedStaffName: assignee.name,
              assignedStaffRole: assignee.role,
            }
          : {}),
        notes: cleanText(params.notes) || '',
        createdBy: params.actorId,
        createdByName: params.actorName || params.actorId,
        submittedBy: params.actorId,
        submittedByName: params.actorName || params.actorId,
        lastSavedAt: new Date(),
        lastSavedBy: params.actorId,
        lastSavedByName: params.actorName || params.actorId,
        statusHistory: [
          {
            toStatus: initialOpStatus,
            action: params.legacyImmediateSubmit ? 'CREATE_AND_SUBMIT' : 'CREATE',
            actorId: params.actorId,
            actorName: params.actorName || params.actorId,
            actorRole: params.actorRole,
            notes:
              initialOpStatus === 'CREATED'
                ? `Initial ${params.settlementType === 'final' ? 'Final' : 'Parcel'} Harvest entry created`
                : 'Legacy field draft submitted for review',
            timestamp: new Date(),
          },
        ],
        ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
      },
      session
    );

    await logAudit({
      tenantId,
      action: 'HARVEST_OPERATIONAL_CREATE',
      userId: params.actorId,
      collection: 'harvestdrafts',
      documentId: created._id,
      before: null,
      after: created.toObject(),
      session,
    });

    return { harvest: created, _idempotent: false };
  });
}

/**
 * Staff starts an upcoming harvest (CREATED -> IN_PROGRESS) capturing actual start time.
 */
export async function startOperationalHarvest(params: {
  harvestId: string;
  actualStartDateTime?: string | Date;
  harvestLocation?: string;
  notes?: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(params.harvestId)) {
    throw new ErpError(400, 'INVALID_HARVEST_ID', 'Invalid harvest ID format.');
  }

  return withTransaction(async (session) => {
    const draft: any = await HarvestDraft.findById(params.harvestId).session(session);
    if (!draft) throw new ErpError(404, 'HARVEST_NOT_FOUND', 'Harvest record not found.');

    const currentStatus = resolveDraftOperationalStatus(draft);
    if (currentStatus === 'IN_PROGRESS') {
      return { harvest: draft, _idempotent: true };
    }
    if (currentStatus !== 'CREATED' && currentStatus !== 'CORRECTION_REQUIRED') {
      throw new ErpError(
        409,
        'INVALID_STATUS_TRANSITION',
        `Cannot start harvest in status "${currentStatus}". Only CREATED or CORRECTION_REQUIRED harvests can be started.`
      );
    }

    const before = draft.toObject();
    const startDt = params.actualStartDateTime ? new Date(params.actualStartDateTime) : new Date();

    draft.operationalStatus = 'IN_PROGRESS';
    draft.status = 'draft';
    if (!draft.startedAt) {
      draft.startedAt = startDt;
      draft.startedBy = params.actorId;
      draft.startedByName = params.actorName || params.actorId;
    }
    if (cleanText(params.harvestLocation)) draft.harvestLocation = cleanText(params.harvestLocation);
    if (cleanText(params.notes)) draft.notes = cleanText(params.notes);
    draft.lastSavedAt = new Date();
    draft.lastSavedBy = params.actorId;
    draft.lastSavedByName = params.actorName || params.actorId;
    draft.statusHistory = [
      ...(draft.statusHistory || []),
      {
        fromStatus: currentStatus,
        toStatus: 'IN_PROGRESS',
        action: 'START',
        actorId: params.actorId,
        actorName: params.actorName || params.actorId,
        actorRole: params.actorRole,
        notes: cleanText(params.notes) || 'Harvest operations started on field',
        timestamp: new Date(),
      },
    ];
    await draft.save({ session });

    await logAudit({
      tenantId: draft.tenantId || 'shop',
      action: 'HARVEST_OPERATIONAL_START',
      userId: params.actorId,
      collection: 'harvestdrafts',
      documentId: draft._id,
      before,
      after: draft.toObject(),
      session,
    });

    return { harvest: draft, _idempotent: false };
  });
}

/**
 * Applies Stage 2 + Phase 3B operational detail fields cleanly (single-buyer & multi-buyer/multi-vehicle unified).
 */
async function applyOperationalDetailsUpdate(params: {
  draft: any;
  payload: any;
  requireCompleteForSubmission: boolean;
  actorId: string;
  actorName?: string;
  actorRole?: string;
  session: any;
}) {
  const { draft, payload, requireCompleteForSubmission, actorId, actorName, actorRole, session } = params;

  const hasExplicitMultiBuyers = Array.isArray(payload.buyerAllocations);
  if (!hasExplicitMultiBuyers && Array.isArray(draft.buyerAllocations) && draft.buyerAllocations.length > 1) {
    const touchesFlatBuyerOrQty =
      payload.acceptedWeightKg !== undefined ||
      payload.actualWeightKg !== undefined ||
      payload.weightKg !== undefined ||
      payload.countLines !== undefined ||
      payload.buyerId !== undefined ||
      payload.externalBuyerName !== undefined;
    if (touchesFlatBuyerOrQty) {
      throw new ErpError(
        400,
        'MULTI_BUYER_ALLOCATIONS_REQUIRED',
        'This harvest has multiple buyer allocations; submit updated buyerAllocations[] rather than flat single-buyer fields.'
      );
    }
  }

  let farmerCreditOutstandingPaise = Number(draft.farmerCreditOutstandingPaise ?? 0);
  try {
    if (isModelQueryable(mongoose.models['ShopFarmer'])) {
      const f = await requireShopFarmer(String(draft.farmerId), session);
      farmerCreditOutstandingPaise = getFarmerOutstandingPaise(f);
    }
  } catch {
    // retain snapshot in unit tests when farmer mock not seeded
  }

  let rawAllocations: any[];
  if (hasExplicitMultiBuyers) {
    if (payload.buyerAllocations.length === 0 && requireCompleteForSubmission) {
      throw new ErpError(400, 'BUYER_ALLOCATIONS_REQUIRED', 'At least one buyer allocation is required before submission.');
    }
    rawAllocations = payload.buyerAllocations;
  } else if (
    Array.isArray(draft.buyerAllocations) &&
    draft.buyerAllocations.length > 0 &&
    payload.weightKg === undefined &&
    payload.actualWeightKg === undefined &&
    payload.acceptedWeightKg === undefined &&
    payload.ratePerKg === undefined &&
    payload.ratePerKgPaise === undefined &&
    payload.countPerKg === undefined &&
    payload.countLines === undefined &&
    payload.buyerId === undefined &&
    payload.externalBuyerName === undefined &&
    payload.harvestArrangementType === undefined
  ) {
    rawAllocations = draft.buyerAllocations;
  } else {
    const nextArrangement =
      payload.harvestArrangementType === 'KAKATIYA_ARRANGED' || payload.harvestArrangementType === 'FARMER_ARRANGED'
        ? payload.harvestArrangementType
        : draft.harvestArrangementType || (draft.buyerId ? 'KAKATIYA_ARRANGED' : 'FARMER_ARRANGED');

    const incomingBuyerId = payload.buyerId !== undefined ? payload.buyerId : draft.buyerId ? String(draft.buyerId) : undefined;
    const incomingExtName =
      payload.externalBuyerName !== undefined
        ? payload.externalBuyerName
        : !incomingBuyerId
          ? draft.externalBuyerName || draft.buyerName
          : undefined;

    const hasScalarQuantityOverride =
      payload.acceptedWeightKg !== undefined ||
      payload.actualWeightKg !== undefined ||
      payload.weightKg !== undefined ||
      payload.ratePerKg !== undefined ||
      payload.ratePerKgPaise !== undefined ||
      payload.countPerKg !== undefined;

    if (payload.countLines === undefined && hasScalarQuantityOverride && Array.isArray(draft.countLines) && draft.countLines.length > 1) {
      throw new ErpError(
        400,
        'COUNT_LINES_REQUIRED',
        'This harvest has multiple count-wise rows; submit updated countLines[] rather than a single weight/rate.'
      );
    }

    const effectiveCountLines =
      payload.countLines !== undefined
        ? payload.countLines
        : hasScalarQuantityOverride
          ? undefined
          : draft.countLines;

    rawAllocations = [
      {
        allocationId: draft.buyerAllocations?.[0]?.allocationId || 'BAL-01',
        harvestArrangementType: nextArrangement,
        buyerId: incomingBuyerId,
        externalBuyerName: incomingExtName,
        externalBuyerMobile: payload.externalBuyerMobile !== undefined ? payload.externalBuyerMobile : draft.externalBuyerMobile,
        externalBuyerCompany: payload.externalBuyerCompany !== undefined ? payload.externalBuyerCompany : draft.externalBuyerCompany,
        externalBuyerLocation: payload.externalBuyerLocation !== undefined ? payload.externalBuyerLocation : draft.externalBuyerLocation,
        paymentArrangement: payload.paymentArrangement || draft.paymentArrangement,
        countLines: effectiveCountLines,
        acceptedWeightKg:
          payload.acceptedWeightKg ?? payload.actualWeightKg ?? payload.weightKg ?? draft.actualWeightKg ?? (draft.weightKg && draft.actualWeightKg ? draft.weightKg : undefined),
        countPerKg: payload.countPerKg !== undefined ? payload.countPerKg : draft.countPerKg,
        ratePerKg: payload.ratePerKg !== undefined ? payload.ratePerKg : draft.confirmedRatePerKg,
        ratePerKgPaise: payload.ratePerKgPaise !== undefined ? payload.ratePerKgPaise : draft.confirmedRatePerKgPaise,
        appliedCommissionPercent: draft.buyerAllocations?.[0]?.appliedCommissionPercent,
        commissionApplicable: draft.buyerAllocations?.[0]?.commissionApplicable,
        commissionWaived: draft.buyerAllocations?.[0]?.commissionWaived,
        commissionOverrideReason: draft.buyerAllocations?.[0]?.commissionOverrideReason,
        proposedCreditRecoveryPaise: draft.buyerAllocations?.[0]?.proposedCreditRecoveryPaise,
      },
    ];
  }

  if (payload.settlementType && ['partial', 'final'].includes(payload.settlementType)) {
    draft.settlementType = payload.settlementType;
  }

  const allowCommissionEdit = isFinancialAuthorized(actorRole);
  const allocRes = await resolveAndNormalizeBuyerAllocations({
    rawAllocations,
    requireCompleteForSubmission,
    allowCommissionEdit,
    farmerCreditOutstandingPaise,
    existingAllocations: draft.buyerAllocations,
    harvestBaseDate: payload.actualHarvestDate || draft.actualHarvestDate || draft.date,
    actorId,
    actorName,
    session,
  });

  const hasExplicitVehicles = Array.isArray(payload.vehicleAllocations);
  let rawVehicles: any[] = [];
  if (hasExplicitVehicles) {
    rawVehicles = payload.vehicleAllocations;
  } else if (
    payload.vehicleDetails &&
    typeof payload.vehicleDetails === 'object' &&
    (cleanText(payload.vehicleDetails.vehicleNumber) || cleanText(payload.vehicleDetails.driverName))
  ) {
    const vd = payload.vehicleDetails;
    rawVehicles = [
      {
        vehicleAllocationId: draft.vehicleAllocations?.[0]?.vehicleAllocationId || 'VEH-01',
        vehicleNumber: vd.vehicleNumber || 'UNSPECIFIED',
        driverName: vd.driverName,
        driverPhone: vd.driverPhone,
        transporterName: vd.transporterName,
        deliveryDestination: vd.deliveryDestination,
        loadingLocation: payload.harvestLocation ?? draft.harvestLocation,
        dispatchTime: vd.dispatchTime,
        buyerAllocations:
          allocRes.buyerAllocations.length === 1 && allocRes.totalAcceptedWeightKg > 0
            ? [{ allocationId: allocRes.buyerAllocations[0].allocationId, allocatedWeightKg: allocRes.totalAcceptedWeightKg }]
            : [],
      },
    ];
  } else if (payload.vehicleNumber !== undefined || payload.driverName !== undefined || payload.deliveryDestination !== undefined) {
    const cur = draft.vehicleDetails || {};
    const vNo = payload.vehicleNumber !== undefined ? payload.vehicleNumber : cur.vehicleNumber;
    if (cleanText(vNo)) {
      rawVehicles = [
        {
          vehicleAllocationId: draft.vehicleAllocations?.[0]?.vehicleAllocationId || 'VEH-01',
          vehicleNumber: vNo,
          driverName: payload.driverName !== undefined ? payload.driverName : cur.driverName,
          driverPhone: payload.driverPhone !== undefined ? payload.driverPhone : cur.driverPhone,
          deliveryDestination: payload.deliveryDestination !== undefined ? payload.deliveryDestination : cur.deliveryDestination,
          loadingLocation: payload.harvestLocation ?? draft.harvestLocation,
          buyerAllocations:
            allocRes.buyerAllocations.length === 1 && allocRes.totalAcceptedWeightKg > 0
              ? [{ allocationId: allocRes.buyerAllocations[0].allocationId, allocatedWeightKg: allocRes.totalAcceptedWeightKg }]
              : [],
        },
      ];
    }
  } else if (Array.isArray(draft.vehicleAllocations) && draft.vehicleAllocations.length > 0) {
    rawVehicles = draft.vehicleAllocations;
  }

  const vehRes = normalizeVehicleAllocationsAndReconcile({
    rawVehicles,
    buyerAllocations: allocRes.buyerAllocations,
    totalAcceptedWeightKg: allocRes.totalAcceptedWeightKg,
    totalRejectedWeightKg: allocRes.totalRejectedWeightKg,
  });

  draft.buyerAllocations = allocRes.buyerAllocations;
  draft.vehicleAllocations = vehRes.vehicleAllocations;
  draft.weightReconciliation = vehRes.weightReconciliation;
  draft.countLines = allocRes.allCountLines;
  draft.actualWeightKg = allocRes.totalAcceptedWeightKg;
  draft.rejectedWeightKg = allocRes.totalRejectedWeightKg;
  if (allocRes.totalAcceptedWeightKg > 0 || !draft.weightKg) {
    draft.weightKg = allocRes.totalAcceptedWeightKg;
  }
  if (allocRes.avgCount !== undefined) draft.countPerKg = allocRes.avgCount;
  draft.confirmedRatePerKgPaise = allocRes.avgRatePaise;
  draft.confirmedRatePerKg = fromPaise(allocRes.avgRatePaise);
  draft.grossValuePaise = allocRes.totalGrossValuePaise;
  draft.grossValue = fromPaise(allocRes.totalGrossValuePaise);
  draft.combinedBuyerObligationPaise = allocRes.combinedBuyerObligationPaise;
  draft.combinedBuyerObligation = fromPaise(allocRes.combinedBuyerObligationPaise);
  draft.kakatiyaEarningsPaise = allocRes.totalBuyerCommissionPaise;

  if (allocRes.buyerAllocations.length === 1) {
    const primary = allocRes.buyerAllocations[0];
    draft.harvestArrangementType = primary.harvestArrangementType;
    draft.paymentArrangement = primary.paymentArrangement;
    draft.buyerSource = primary.buyerSource;
    draft.buyerId = primary.buyerId;
    draft.buyerCodeSnapshot = primary.buyerCodeSnapshot;
    draft.buyerName = primary.buyerName;
    draft.buyerPhone = primary.buyerPhone;
    draft.buyerCompanyNameSnapshot = primary.buyerCompanyNameSnapshot;
    draft.buyerLocationSnapshot = primary.buyerLocationSnapshot;
    draft.externalBuyerName = primary.externalBuyerName;
    draft.externalBuyerMobile = primary.externalBuyerMobile;
    draft.externalBuyerCompany = primary.externalBuyerCompany;
    draft.externalBuyerLocation = primary.externalBuyerLocation;
  } else if (allocRes.buyerAllocations.length > 1) {
    const firstReg = allocRes.buyerAllocations.find((a) => a.buyerId);
    draft.buyerId = firstReg?.buyerId;
    draft.buyerSource = firstReg ? 'registered_master' : 'external_farmer_buyer';
    draft.buyerName = allocRes.buyerAllocations.map((a) => a.buyerName).filter(Boolean).join(' + ');
    draft.harvestArrangementType = allocRes.buyerAllocations.some((a) => a.harvestArrangementType === 'KAKATIYA_ARRANGED')
      ? 'KAKATIYA_ARRANGED'
      : 'FARMER_ARRANGED';
    draft.paymentArrangement = payload.paymentArrangement || allocRes.buyerAllocations[0].paymentArrangement;
  }

  if (vehRes.vehicleAllocations.length > 0) {
    const v0 = vehRes.vehicleAllocations[0];
    draft.vehicleDetails = {
      vehicleNumber: v0.vehicleNumber,
      ...(v0.driverName ? { driverName: v0.driverName } : {}),
      ...(v0.driverPhone ? { driverPhone: v0.driverPhone } : {}),
      ...(v0.transporterName ? { transporterName: v0.transporterName } : {}),
      ...(v0.deliveryDestination ? { deliveryDestination: v0.deliveryDestination } : {}),
      ...(v0.dispatchTime ? { dispatchTime: v0.dispatchTime } : {}),
    };
  } else if (hasExplicitVehicles) {
    draft.vehicleDetails = undefined;
  }

  if (payload.actualHarvestDate) {
    draft.actualHarvestDate = new Date(payload.actualHarvestDate);
    draft.date = new Date(payload.actualHarvestDate);
  } else if (requireCompleteForSubmission && !draft.actualHarvestDate) {
    draft.actualHarvestDate = new Date();
  }
  if (payload.completedAt) {
    draft.completedAt = new Date(payload.completedAt);
  } else if (requireCompleteForSubmission && !draft.completedAt) {
    draft.completedAt = new Date();
  }
  if (cleanText(payload.harvestLocation) !== undefined) draft.harvestLocation = cleanText(payload.harvestLocation);
  if (cleanText(payload.species) !== undefined) draft.species = cleanText(payload.species);
  if (cleanText(payload.completionNotes) !== undefined) draft.completionNotes = cleanText(payload.completionNotes);
  if (cleanText(payload.notes) !== undefined) draft.notes = cleanText(payload.notes);
  if (cleanText(payload.contactPerson) !== undefined) draft.contactPerson = cleanText(payload.contactPerson);
  if (payload.contactPhone !== undefined) {
    draft.contactPhone = cleanOptionalMobile(payload.contactPhone, 'Contact phone');
  }

  if (payload.supportingDocuments !== undefined) {
    draft.supportingDocuments = normalizeSupportingDocs(payload.supportingDocuments, actorId, actorName);
  }

  if (payload.operationalExpenses !== undefined || hasExplicitVehicles) {
    const rawExp = payload.operationalExpenses !== undefined ? payload.operationalExpenses : draft.operationalExpenses;
    const expRes = normalizeMultiLevelExpenses({
      rawExpenses: rawExp,
      vehicleAllocations: draft.vehicleAllocations || [],
      buyerAllocations: draft.buyerAllocations || [],
      actorId,
    });
    draft.operationalExpenses = expRes.list;
    draft.totalOperationalExpensesPaise = expRes.totalOperationalExpensesPaise;
    draft.expenseBreakdown = expRes.expenseBreakdown;
  }

  if (payload.assignedStaffId) {
    const nextAssignee = await resolveAssignee(payload.assignedStaffId, session);
    if (nextAssignee && nextAssignee.id !== draft.assignedStaffId) {
      draft.assignmentHistory = [
        ...(draft.assignmentHistory || []),
        {
          fromStaffId: draft.assignedStaffId,
          fromStaffName: draft.assignedStaffName,
          toStaffId: nextAssignee.id,
          toStaffName: nextAssignee.name,
          reason: cleanText(payload.assignmentReason) || 'Updated during harvest progress',
          reassignedBy: actorId,
          reassignedByName: actorName || actorId,
          timestamp: new Date(),
        },
      ];
      draft.assignedStaffId = nextAssignee.id;
      draft.assignedStaffName = nextAssignee.name;
      draft.assignedStaffRole = nextAssignee.role;
    }
  }

  draft.lastSavedAt = new Date();
  draft.lastSavedBy = actorId;
  draft.lastSavedByName = actorName || actorId;
}

/**
 * Staff saves intermediate or complete harvest operational progress without submitting or creating duplicate records.
 */
export async function saveOperationalHarvestProgress(params: {
  harvestId: string;
  payload: any;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(params.harvestId)) {
    throw new ErpError(400, 'INVALID_HARVEST_ID', 'Invalid harvest ID format.');
  }

  return withTransaction(async (session) => {
    const draft: any = await HarvestDraft.findById(params.harvestId).session(session);
    if (!draft) throw new ErpError(404, 'HARVEST_NOT_FOUND', 'Harvest record not found.');

    const currentStatus = resolveDraftOperationalStatus(draft);
    if (!['CREATED', 'IN_PROGRESS', 'CORRECTION_REQUIRED'].includes(currentStatus)) {
      throw new ErpError(
        409,
        'HARVEST_LOCKED_FOR_STAFF_EDIT',
        `Harvest ${draft.harvestReference || ''} is in status "${currentStatus}" and cannot be edited by Staff.`
      );
    }

    const before = draft.toObject();
    await applyOperationalDetailsUpdate({
      draft,
      payload: params.payload || {},
      requireCompleteForSubmission: false,
      actorId: params.actorId,
      actorName: params.actorName,
      actorRole: params.actorRole,
      session,
    });

    if (currentStatus === 'CREATED' && (params.payload?.markInProgress || params.payload?.countLines?.length || params.payload?.acceptedWeightKg)) {
      draft.operationalStatus = 'IN_PROGRESS';
      if (!draft.startedAt) {
        draft.startedAt = new Date();
        draft.startedBy = params.actorId;
        draft.startedByName = params.actorName || params.actorId;
      }
    }

    draft.statusHistory = [
      ...(draft.statusHistory || []),
      {
        fromStatus: currentStatus,
        toStatus: draft.operationalStatus || currentStatus,
        action: 'SAVE_PROGRESS',
        actorId: params.actorId,
        actorName: params.actorName || params.actorId,
        actorRole: params.actorRole,
        notes: 'Saved intermediate operational progress',
        timestamp: new Date(),
      },
    ];
    await draft.save({ session });

    await logAudit({
      tenantId: draft.tenantId || 'shop',
      action: 'HARVEST_OPERATIONAL_PROGRESS_SAVE',
      userId: params.actorId,
      collection: 'harvestdrafts',
      documentId: draft._id,
      before,
      after: draft.toObject(),
      session,
    });

    return { harvest: draft };
  });
}

/**
 * Authorized staff or manager reassigns responsible harvest staff with audit trail.
 */
export async function assignOperationalHarvestStaff(params: {
  harvestId: string;
  assignedStaffId: string;
  reason?: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(params.harvestId)) {
    throw new ErpError(400, 'INVALID_HARVEST_ID', 'Invalid harvest ID format.');
  }
  const assignee = await resolveAssignee(params.assignedStaffId);
  if (!assignee) {
    throw new ErpError(400, 'STAFF_REQUIRED', 'assignedStaffId is required.');
  }

  return withTransaction(async (session) => {
    const draft: any = await HarvestDraft.findById(params.harvestId).session(session);
    if (!draft) throw new ErpError(404, 'HARVEST_NOT_FOUND', 'Harvest record not found.');

    const currentStatus = resolveDraftOperationalStatus(draft);
    if (currentStatus === 'CANCELLED' || currentStatus === 'APPROVED') {
      throw new ErpError(409, 'HARVEST_ASSIGN_LOCKED', `Cannot reassign a ${currentStatus} harvest.`);
    }

    const before = draft.toObject();
    const prevId = draft.assignedStaffId;
    const prevName = draft.assignedStaffName;

    draft.assignedStaffId = assignee.id;
    draft.assignedStaffName = assignee.name;
    draft.assignedStaffRole = assignee.role;
    draft.assignmentHistory = [
      ...(draft.assignmentHistory || []),
      {
        fromStaffId: prevId,
        fromStaffName: prevName,
        toStaffId: assignee.id,
        toStaffName: assignee.name,
        reason: cleanText(params.reason) || 'Staff reassigned',
        reassignedBy: params.actorId,
        reassignedByName: params.actorName || params.actorId,
        timestamp: new Date(),
      },
    ];
    draft.statusHistory = [
      ...(draft.statusHistory || []),
      {
        fromStatus: currentStatus,
        toStatus: currentStatus,
        action: 'REASSIGN',
        actorId: params.actorId,
        actorName: params.actorName || params.actorId,
        actorRole: params.actorRole,
        reason: cleanText(params.reason),
        notes: `Assigned from ${prevName || 'Unassigned'} to ${assignee.name}`,
        timestamp: new Date(),
      },
    ];
    await draft.save({ session });

    await logAudit({
      tenantId: draft.tenantId || 'shop',
      action: 'HARVEST_OPERATIONAL_REASSIGN',
      userId: params.actorId,
      collection: 'harvestdrafts',
      documentId: draft._id,
      before,
      after: draft.toObject(),
      reason: cleanText(params.reason),
      session,
    });

    return { harvest: draft };
  });
}

/**
 * Staff submits or resubmits completed operational harvest details for Admin/Manager review.
 */
export async function submitOperationalHarvestForReview(params: {
  harvestId: string;
  payload?: any;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(params.harvestId)) {
    throw new ErpError(400, 'INVALID_HARVEST_ID', 'Invalid harvest ID format.');
  }

  return withTransaction(async (session) => {
    const draft: any = await HarvestDraft.findById(params.harvestId).session(session);
    if (!draft) throw new ErpError(404, 'HARVEST_NOT_FOUND', 'Harvest record not found.');

    const currentStatus = resolveDraftOperationalStatus(draft);
    if (currentStatus === 'SUBMITTED_FOR_REVIEW' && !params.payload?.forceUpdate) {
      return { harvest: draft, _idempotent: true };
    }
    if (!['CREATED', 'IN_PROGRESS', 'CORRECTION_REQUIRED'].includes(currentStatus)) {
      throw new ErpError(
        409,
        'INVALID_STATUS_TRANSITION',
        `Harvest in status "${currentStatus}" cannot be submitted for review.`
      );
    }

    const before = draft.toObject();
    await applyOperationalDetailsUpdate({
      draft,
      payload: params.payload || {},
      requireCompleteForSubmission: true,
      actorId: params.actorId,
      actorName: params.actorName,
      actorRole: params.actorRole,
      session,
    });

    const isResubmit = currentStatus === 'CORRECTION_REQUIRED';
    if (!draft.startedAt) {
      draft.startedAt = draft.completedAt || new Date();
      draft.startedBy = params.actorId;
      draft.startedByName = params.actorName || params.actorId;
    }
    draft.completedBy = params.actorId;
    draft.completedByName = params.actorName || params.actorId;
    draft.submittedForReviewAt = new Date();
    draft.submittedBy = params.actorId;
    draft.submittedByName = params.actorName || params.actorId;
    draft.operationalStatus = 'SUBMITTED_FOR_REVIEW';
    draft.status = 'draft';
    draft.statusHistory = [
      ...(draft.statusHistory || []),
      {
        fromStatus: currentStatus,
        toStatus: 'SUBMITTED_FOR_REVIEW',
        action: isResubmit ? 'RESUBMIT' : 'SUBMIT',
        actorId: params.actorId,
        actorName: params.actorName || params.actorId,
        actorRole: params.actorRole,
        reason: isResubmit ? cleanText(params.payload?.resubmissionNotes || params.payload?.completionNotes) : undefined,
        notes: isResubmit ? 'Corrected and resubmitted for manager review' : 'Submitted completed operational harvest details for review',
        timestamp: new Date(),
      },
    ];
    await draft.save({ session });

    await logAudit({
      tenantId: draft.tenantId || 'shop',
      action: isResubmit ? 'HARVEST_OPERATIONAL_RESUBMIT' : 'HARVEST_OPERATIONAL_SUBMIT',
      userId: params.actorId,
      collection: 'harvestdrafts',
      documentId: draft._id,
      before,
      after: draft.toObject(),
      session,
    });

    return { harvest: draft, _idempotent: false };
  });
}

/**
 * Authorized reviewer requests corrections with mandatory reason; returns harvest to Staff (CORRECTION_REQUIRED).
 */
export async function requestOperationalHarvestCorrection(params: {
  harvestId: string;
  reason: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(params.harvestId)) {
    throw new ErpError(400, 'INVALID_HARVEST_ID', 'Invalid harvest ID format.');
  }
  const cleanReason = cleanText(params.reason);
  if (!cleanReason) {
    throw new ErpError(400, 'CORRECTION_REASON_REQUIRED', 'Mandatory correction reason is required when returning a harvest.');
  }

  return withTransaction(async (session) => {
    const draft: any = await HarvestDraft.findById(params.harvestId).session(session);
    if (!draft) throw new ErpError(404, 'HARVEST_NOT_FOUND', 'Harvest record not found.');

    const currentStatus = resolveDraftOperationalStatus(draft);
    if (currentStatus !== 'SUBMITTED_FOR_REVIEW') {
      throw new ErpError(
        409,
        'INVALID_STATUS_TRANSITION',
        `Corrections can only be requested on SUBMITTED_FOR_REVIEW harvests (current: ${currentStatus}).`
      );
    }

    const before = draft.toObject();
    draft.operationalStatus = 'CORRECTION_REQUIRED';
    draft.status = 'draft';
    draft.reviewedBy = params.actorId;
    draft.reviewNotes = cleanReason;
    draft.correctionReason = cleanReason;
    draft.correctionRequestedBy = params.actorId;
    draft.correctionRequestedByName = params.actorName || params.actorId;
    draft.correctionRequestedAt = new Date();
    draft.statusHistory = [
      ...(draft.statusHistory || []),
      {
        fromStatus: currentStatus,
        toStatus: 'CORRECTION_REQUIRED',
        action: 'REQUEST_CORRECTION',
        actorId: params.actorId,
        actorName: params.actorName || params.actorId,
        actorRole: params.actorRole,
        reason: cleanReason,
        timestamp: new Date(),
      },
    ];
    await draft.save({ session });

    await logAudit({
      tenantId: draft.tenantId || 'shop',
      action: 'HARVEST_OPERATIONAL_CORRECTION_REQUESTED',
      userId: params.actorId,
      collection: 'harvestdrafts',
      documentId: draft._id,
      before,
      after: draft.toObject(),
      reason: cleanReason,
      session,
    });

    return { harvest: draft };
  });
}

/**
 * Authorized Manager/Owner approves operational harvest details (SUBMITTED_FOR_REVIEW -> APPROVED).
 * Atomically ensures 1:1 HarvestSettlement linkage in `status: 'draft'`, `settlementPaymentStatus: 'pending'`.
 * NEVER posts financial ledger entries, farmer credit reductions, or actual receipts.
 */
export async function approveOperationalHarvest(params: {
  harvestId: string;
  approvalNotes?: string;
  proposedCreditRecovery?: number;
  proposedCreditRecoveryPaise?: number;
  paymentArrangement?: 'FULL_VIA_KAKATIYA' | 'CREDIT_RECOVERY_ONLY' | 'DIRECT_TO_FARMER';
  buyerAllocations?: any[];
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(params.harvestId)) {
    throw new ErpError(400, 'INVALID_HARVEST_ID', 'Invalid harvest ID format.');
  }

  return withTransaction(async (session) => {
    const draft: any = await HarvestDraft.findById(params.harvestId).session(session);
    if (!draft) throw new ErpError(404, 'HARVEST_NOT_FOUND', 'Harvest record not found.');

    const currentStatus = resolveDraftOperationalStatus(draft);
    if (currentStatus === 'APPROVED' && draft.settlementId) {
      const existingSettle = await HarvestSettlement.findById(draft.settlementId).session(session);
      return { harvest: draft, settlement: existingSettle, _idempotent: true };
    }
    if (currentStatus !== 'SUBMITTED_FOR_REVIEW') {
      throw new ErpError(
        409,
        'INVALID_STATUS_TRANSITION',
        `Operational approval requires SUBMITTED_FOR_REVIEW status (current: ${currentStatus}).`
      );
    }

    const isOutsideOnly = draft.farmerType === 'OUTSIDE_FARMER' && !draft.farmerId;
    const farmer = !isOutsideOnly && draft.farmerId ? await requireShopFarmer(String(draft.farmerId), session) : null;
    const currentCreditPaise = farmer ? getFarmerOutstandingPaise(farmer) : 0;
    if (
      isOutsideOnly &&
      (params.paymentArrangement === 'CREDIT_RECOVERY_ONLY' ||
        Number(params.proposedCreditRecovery || params.proposedCreditRecoveryPaise || 0) > 0)
    ) {
      throw new ErpError(
        400,
        'OUTSIDE_FARMER_NO_CREDIT_RECOVERY',
        'Credit recovery is not applicable for outside farmer harvests.'
      );
    }
    const allowCommEdit = isFinancialAuthorized(params.actorRole);

    const existingAllocs: any[] = Array.isArray(draft.buyerAllocations) && draft.buyerAllocations.length > 0
      ? draft.buyerAllocations.map((a: any) => (a?.toObject ? a.toObject() : { ...a }))
      : [
          {
            allocationId: 'BAL-01',
            harvestArrangementType: draft.harvestArrangementType === 'FARMER_ARRANGED' ? 'FARMER_ARRANGED' : 'KAKATIYA_ARRANGED',
            buyerId: draft.buyerId ? String(draft.buyerId) : undefined,
            externalBuyerName: draft.externalBuyerName || draft.buyerName,
            externalBuyerMobile: draft.externalBuyerMobile || draft.buyerPhone,
            externalBuyerCompany: draft.externalBuyerCompany || draft.buyerCompanyNameSnapshot,
            externalBuyerLocation: draft.externalBuyerLocation || draft.buyerLocationSnapshot,
            countLines: draft.countLines,
            acceptedWeightKg: draft.actualWeightKg ?? draft.weightKg,
            countPerKg: draft.countPerKg,
            ratePerKgPaise: draft.confirmedRatePerKgPaise,
            paymentArrangement: params.paymentArrangement || draft.paymentArrangement,
          },
        ];

    const inputAllocs = Array.isArray(params.buyerAllocations) && params.buyerAllocations.length > 0
      ? params.buyerAllocations
      : existingAllocs.map((a, idx) =>
          idx === 0 && existingAllocs.length === 1
            ? {
                ...a,
                ...(params.paymentArrangement ? { paymentArrangement: params.paymentArrangement } : {}),
                ...(params.proposedCreditRecoveryPaise != null
                  ? { proposedCreditRecoveryPaise: params.proposedCreditRecoveryPaise }
                  : params.proposedCreditRecovery != null
                    ? { proposedCreditRecovery: params.proposedCreditRecovery }
                    : {}),
              }
            : a
        );

    const allocRes = await resolveAndNormalizeBuyerAllocations({
      rawAllocations: inputAllocs,
      requireCompleteForSubmission: true,
      allowCommissionEdit: allowCommEdit,
      farmerCreditOutstandingPaise: currentCreditPaise,
      existingAllocations: existingAllocs,
      harvestBaseDate: draft.actualHarvestDate || draft.date,
      actorId: params.actorId,
      actorName: params.actorName,
      session,
    });

    const actualWt = allocRes.totalAcceptedWeightKg;
    const grossPaise = allocRes.totalGrossValuePaise;
    if (actualWt <= 0 || grossPaise <= 0) {
      throw new ErpError(
        400,
        'INCOMPLETE_HARVEST_DATA',
        'Actual accepted weight and confirmed rate must be entered and computed before operational approval.'
      );
    }
    const ratePaise = allocRes.avgRatePaise || Math.round(grossPaise / actualWt);

    const vehRes = normalizeVehicleAllocationsAndReconcile({
      rawVehicles: Array.isArray(draft.vehicleAllocations) ? draft.vehicleAllocations : [],
      buyerAllocations: allocRes.buyerAllocations,
      totalAcceptedWeightKg: allocRes.totalAcceptedWeightKg,
      totalRejectedWeightKg: allocRes.totalRejectedWeightKg,
    });
    const expRes = normalizeMultiLevelExpenses({
      rawExpenses: draft.operationalExpenses || [],
      vehicleAllocations: vehRes.vehicleAllocations,
      buyerAllocations: allocRes.buyerAllocations,
      actorId: params.actorId,
    });

    const primary = allocRes.buyerAllocations[0];
    const firstReg = allocRes.buyerAllocations.find((a) => a.buyerId);
    const arr: 'KAKATIYA_ARRANGED' | 'FARMER_ARRANGED' =
      allocRes.buyerAllocations.some((a) => a.harvestArrangementType === 'KAKATIYA_ARRANGED')
        ? 'KAKATIYA_ARRANGED'
        : 'FARMER_ARRANGED';

    const beforeDraft = draft.toObject();
    const settlementNumber =
      cleanText(draft.harvestReference) ||
      (await nextSequenceNumber('HARV', { tenantId: draft.tenantId || 'shop', dateScope: 'day', session }));

    // Prevent duplicate 1:1 HarvestSettlement creation
    let settlement: any = draft.settlementId
      ? await HarvestSettlement.findById(draft.settlementId).session(session)
      : (mongoose.connection.readyState === 1 || Boolean((HarvestSettlement.findOne as any)?.mock))
        ? await HarvestSettlement.findOne({ harvestDraftId: draft._id }).session(session)
        : null;

    const effCommPct = grossPaise > 0
      ? Math.round((allocRes.totalBuyerCommissionPaise / grossPaise) * 10000) / 100
      : 0;
    const summaryBuyerName =
      allocRes.buyerAllocations.length === 1
        ? primary.buyerName
        : allocRes.buyerAllocations.map((a) => a.buyerName).filter(Boolean).join(' + ');

    const commonSettleFields: any = {
      tenantId: draft.tenantId || 'shop',
      settlementNumber,
      settlementType: draft.settlementType || 'partial',
      shopAuthorizedToHandleProceeds: true,
      farmerType: farmer ? 'SHOP_FARMER' : 'OUTSIDE_FARMER',
      ...(farmer ? { farmerId: farmer._id, farmerName: farmer.name || draft.farmerName || 'Farmer' } : { farmerName: draft.externalFarmerName || draft.farmerName || 'Outside Farmer' }),
      ...(draft.externalFarmerId
        ? {
            externalFarmerId: draft.externalFarmerId,
            externalFarmerCode: draft.externalFarmerCode,
            externalFarmerName: draft.externalFarmerName,
            externalFarmerMobile: draft.externalFarmerMobile,
            externalFarmerVillage: draft.externalFarmerVillage,
          }
        : {}),
      ...(draft.cultureId ? { cultureId: draft.cultureId } : {}),
      harvestDraftId: draft._id,
      operationalStatus: 'APPROVED',
      harvestLocation: draft.harvestLocation,
      plannedHarvestDate: draft.plannedHarvestDate,
      harvestDate: draft.actualHarvestDate || draft.date || new Date(),
      actualHarvestDate: draft.actualHarvestDate || draft.date || new Date(),
      startedAt: draft.startedAt,
      completedAt: draft.completedAt,
      completionNotes: draft.completionNotes,
      species: draft.species || 'Vannamei',
      countPerKg: allocRes.avgCount ?? draft.countPerKg,
      weightKg: actualWt,
      rejectedWeightKg: allocRes.totalRejectedWeightKg,
      ratePerKgPaise: ratePaise,
      ratePerKg: fromPaise(ratePaise),
      grossValuePaise: grossPaise,
      grossValue: fromPaise(grossPaise),
      countLines: allocRes.allCountLines,
      buyerAllocations: allocRes.buyerAllocations,
      vehicleAllocations: vehRes.vehicleAllocations,
      weightReconciliation: vehRes.weightReconciliation,
      vehicleDetails: draft.vehicleDetails,
      supportingDocuments: draft.supportingDocuments || [],
      operationalExpenses: expRes.list,
      totalOperationalExpensesPaise: expRes.totalOperationalExpensesPaise,
      expenseBreakdown: expRes.expenseBreakdown,
      harvestArrangementType: arr,
      buyerSource: allocRes.buyerAllocations.length === 1 ? primary.buyerSource : firstReg ? 'registered_master' : 'external_farmer_buyer',
      ...(allocRes.buyerAllocations.length === 1 && primary.buyerId ? { buyerId: primary.buyerId } : firstReg?.buyerId ? { buyerId: firstReg.buyerId } : {}),
      ...(allocRes.buyerAllocations.length === 1 && primary.buyerCodeSnapshot ? { buyerCodeSnapshot: primary.buyerCodeSnapshot } : {}),
      ...(allocRes.buyerAllocations.length === 1 && primary.buyerCompanyNameSnapshot ? { buyerCompanyNameSnapshot: primary.buyerCompanyNameSnapshot } : {}),
      buyerName: summaryBuyerName,
      ...(allocRes.buyerAllocations.length === 1 ? {
        buyerPhone: primary.buyerPhone,
        buyerLocationSnapshot: primary.buyerLocationSnapshot,
        externalBuyerName: primary.externalBuyerName,
        externalBuyerMobile: primary.externalBuyerMobile,
        externalBuyerCompany: primary.externalBuyerCompany,
        externalBuyerLocation: primary.externalBuyerLocation,
        ...(primary.paymentDueDaysSnapshot != null ? { paymentDueDaysSnapshot: primary.paymentDueDaysSnapshot } : {}),
      } : {}),
      commissionApplicable: allocRes.totalBuyerCommissionPaise > 0,
      commissionWaived: allocRes.buyerAllocations.every((a) => a.commissionWaived),
      defaultCommissionPercentSnapshot: primary.defaultCommissionPercentSnapshot ?? 0,
      appliedCommissionPercent: allocRes.buyerAllocations.length === 1 ? primary.appliedCommissionPercent : effCommPct,
      commissionPercent: allocRes.buyerAllocations.length === 1 ? primary.appliedCommissionPercent : effCommPct,
      commissionOverridden: allocRes.buyerAllocations.some((a) => a.commissionOverridden),
      commissionOverrideReason: allocRes.buyerAllocations.map((a) => a.commissionOverrideReason).filter(Boolean).join('; ') || undefined,
      commissionAmountPaise: allocRes.totalBuyerCommissionPaise,
      buyerCommissionPaise: allocRes.totalBuyerCommissionPaise,
      buyerCommission: fromPaise(allocRes.totalBuyerCommissionPaise),
      totalBuyerObligationPaise: allocRes.combinedBuyerObligationPaise,
      totalBuyerObligation: fromPaise(allocRes.combinedBuyerObligationPaise),
      combinedBuyerObligationPaise: allocRes.combinedBuyerObligationPaise,
      combinedBuyerObligation: fromPaise(allocRes.combinedBuyerObligationPaise),
      kakatiyaEarningsPaise: allocRes.totalBuyerCommissionPaise,
      paymentArrangement: params.paymentArrangement || primary.paymentArrangement,
      farmerCreditOutstandingPaise: currentCreditPaise,
      proposedCreditRecoveryPaise: allocRes.totalProposedCreditRecoveryPaise,
      expectedBuyerPaymentToKakatiyaPaise: allocRes.totalExpectedBuyerToKakatiyaPaise,
      expectedBuyerPaymentToFarmerPaise: allocRes.totalExpectedBuyerToFarmerPaise,
      expectedKakatiyaPayoutToFarmerPaise: allocRes.totalExpectedKakatiyaPayoutPaise,
      netPayableToFarmerPaise: allocRes.totalExpectedKakatiyaPayoutPaise,
      netPayableToFarmer: fromPaise(allocRes.totalExpectedKakatiyaPayoutPaise),
      remainingRecoverableCreditPaise: Math.max(0, currentCreditPaise - allocRes.totalProposedCreditRecoveryPaise),
      creditDeductedPaise: 0, // Zero ledger deduction until verified payment receipt!
      creditDeducted: 0,
      status: 'draft', // Financial status stays DRAFT until verified payment receipt
      settlementPaymentStatus: 'pending',
      verifiedPaidToKakatiyaPaise: allocRes.buyerAllocations.reduce((s, a) => s + Number((a as any).verifiedPaidToKakatiyaPaise || 0), 0),
      verifiedPaidDirectToFarmerPaise: allocRes.buyerAllocations.reduce((s, a) => s + Number((a as any).verifiedPaidDirectToFarmerPaise || 0), 0),
      verifiedCommissionPaidPaise: allocRes.buyerAllocations.reduce((s, a) => s + Number((a as any).verifiedCommissionPaidPaise || 0), 0),
      verifiedRecoveryEarmarkedPaise: allocRes.buyerAllocations.reduce((s, a) => s + Number((a as any).verifiedRecoveryEarmarkedPaise || 0), 0),
      verifiedTotalPaidPaise: allocRes.buyerAllocations.reduce((s, a) => s + Number((a as any).verifiedTotalPaidPaise || 0), 0),
      pendingVerificationPaise: allocRes.buyerAllocations.reduce((s, a) => s + Number((a as any).pendingVerificationPaise || 0), 0),
      pendingKakatiyaReceivablePaise: allocRes.buyerAllocations.reduce((s, a) => s + Number((a as any).pendingKakatiyaReceivablePaise ?? a.expectedBuyerPaymentToKakatiyaPaise ?? 0), 0),
      pendingDirectFarmerPaise: allocRes.buyerAllocations.reduce((s, a) => s + Number((a as any).pendingDirectFarmerPaise ?? a.expectedBuyerPaymentToFarmerPaise ?? 0), 0),
      buyerPaymentStatus: (() => {
        const totPaid = allocRes.buyerAllocations.reduce((s, a) => s + Number((a as any).verifiedTotalPaidPaise || 0), 0);
        return allocRes.combinedBuyerObligationPaise > 0 && totPaid >= allocRes.combinedBuyerObligationPaise
          ? 'PAID'
          : totPaid > 0
            ? 'PARTIALLY_PAID'
            : 'UNPAID';
      })(),
      ...(() => {
        const dds = allocRes.buyerAllocations
          .map((a: any) => (a.dueDate ? new Date(a.dueDate) : null))
          .filter((d): d is Date => Boolean(d && !Number.isNaN(d.getTime())))
          .sort((a, b) => a.getTime() - b.getTime());
        return dds[0] ? { paymentDueDate: dds[0] } : {};
      })(),
      assignedStaffId: draft.assignedStaffId,
      assignedStaffName: draft.assignedStaffName,
      createdByName: draft.createdByName || draft.submittedByName,
      operationalApprovedBy: params.actorId,
      operationalApprovedByName: params.actorName || params.actorId,
      operationalApprovedAt: new Date(),
      operationalApprovalNotes: cleanText(params.approvalNotes),
      notes: draft.completionNotes || draft.notes || '',
      createdBy: draft.createdBy || params.actorId,
    };

    if (settlement) {
      Object.assign(settlement, commonSettleFields);
      await settlement.save({ session });
    } else {
      settlement = await createDocTransactional(HarvestSettlement, commonSettleFields, session);
    }

    draft.buyerAllocations = allocRes.buyerAllocations;
    draft.vehicleAllocations = vehRes.vehicleAllocations;
    draft.weightReconciliation = vehRes.weightReconciliation;
    draft.countLines = allocRes.allCountLines;
    draft.actualWeightKg = actualWt;
    draft.rejectedWeightKg = allocRes.totalRejectedWeightKg;
    draft.weightKg = actualWt;
    draft.countPerKg = allocRes.avgCount ?? draft.countPerKg;
    draft.confirmedRatePerKgPaise = ratePaise;
    draft.confirmedRatePerKg = fromPaise(ratePaise);
    draft.grossValuePaise = grossPaise;
    draft.grossValue = fromPaise(grossPaise);
    draft.combinedBuyerObligationPaise = allocRes.combinedBuyerObligationPaise;
    draft.combinedBuyerObligation = fromPaise(allocRes.combinedBuyerObligationPaise);
    draft.kakatiyaEarningsPaise = allocRes.totalBuyerCommissionPaise;
    draft.verifiedPaidToKakatiyaPaise = commonSettleFields.verifiedPaidToKakatiyaPaise;
    draft.verifiedPaidDirectToFarmerPaise = commonSettleFields.verifiedPaidDirectToFarmerPaise;
    draft.verifiedCommissionPaidPaise = commonSettleFields.verifiedCommissionPaidPaise;
    draft.verifiedRecoveryEarmarkedPaise = commonSettleFields.verifiedRecoveryEarmarkedPaise;
    draft.verifiedTotalPaidPaise = commonSettleFields.verifiedTotalPaidPaise;
    draft.pendingVerificationPaise = commonSettleFields.pendingVerificationPaise;
    draft.pendingKakatiyaReceivablePaise = commonSettleFields.pendingKakatiyaReceivablePaise;
    draft.pendingDirectFarmerPaise = commonSettleFields.pendingDirectFarmerPaise;
    draft.buyerPaymentStatus = commonSettleFields.buyerPaymentStatus;
    if (commonSettleFields.paymentDueDate) draft.paymentDueDate = commonSettleFields.paymentDueDate;
    draft.operationalExpenses = expRes.list;
    draft.totalOperationalExpensesPaise = expRes.totalOperationalExpensesPaise;
    draft.expenseBreakdown = expRes.expenseBreakdown;
    draft.harvestReference = settlementNumber;
    draft.operationalStatus = 'APPROVED';
    draft.status = 'reviewed';
    draft.settlementId = settlement._id;
    draft.reviewedBy = params.actorId;
    draft.reviewNotes = cleanText(params.approvalNotes) || 'Operationally approved';
    draft.approvedBy = params.actorId;
    draft.approvedByName = params.actorName || params.actorId;
    draft.approvedAt = new Date();
    draft.approvalNotes = cleanText(params.approvalNotes);
    draft.statusHistory = [
      ...(draft.statusHistory || []),
      {
        fromStatus: currentStatus,
        toStatus: 'APPROVED',
        action: 'APPROVE_OPERATIONAL',
        actorId: params.actorId,
        actorName: params.actorName || params.actorId,
        actorRole: params.actorRole,
        notes: cleanText(params.approvalNotes) || 'Operational details verified & approved (financial settlement pending Phase 3)',
        timestamp: new Date(),
      },
    ];
    await draft.save({ session });

    await logAudit({
      tenantId: draft.tenantId || 'shop',
      action: 'HARVEST_OPERATIONAL_APPROVE',
      userId: params.actorId,
      collection: 'harvestdrafts',
      documentId: draft._id,
      before: beforeDraft,
      after: draft.toObject(),
      reason: cleanText(params.approvalNotes),
      metadata: {
        settlementId: String(settlement._id),
        settlementNumber,
        financialStatus: 'draft',
      },
      session,
    });

    return { harvest: draft, settlement, _idempotent: false };
  });
}

/**
 * Authorized Admin post-approval operational correction ONLY while linked settlement is NOT financially settled.
 * Requires mandatory correction reason and records immutable before/after audit log.
 */
export async function applyPostApprovalOperationalCorrection(params: {
  harvestId: string;
  reason: string;
  payload: any;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(params.harvestId)) {
    throw new ErpError(400, 'INVALID_HARVEST_ID', 'Invalid harvest ID format.');
  }
  const cleanReason = cleanText(params.reason);
  if (!cleanReason) {
    throw new ErpError(400, 'CORRECTION_REASON_REQUIRED', 'Mandatory audit reason is required for post-approval corrections.');
  }

  return withTransaction(async (session) => {
    const draft: any = await HarvestDraft.findById(params.harvestId).session(session);
    if (!draft) throw new ErpError(404, 'HARVEST_NOT_FOUND', 'Harvest record not found.');

    const currentStatus = resolveDraftOperationalStatus(draft);
    if (currentStatus !== 'APPROVED') {
      throw new ErpError(409, 'NOT_APPROVED', 'Post-approval correction only applies to operationally APPROVED harvests.');
    }

    const settlement: any = draft.settlementId ? await HarvestSettlement.findById(draft.settlementId).session(session) : null;
    if (settlement && settlement.status === 'settled') {
      throw new ErpError(409, 'HARVEST_FINANCIALLY_SETTLED', 'Financially settled harvests cannot be modified.');
    }

    const beforeDraft = draft.toObject();
    const beforeSettle = settlement ? settlement.toObject() : null;

    await applyOperationalDetailsUpdate({
      draft,
      payload: params.payload || {},
      requireCompleteForSubmission: true,
      actorId: params.actorId,
      actorName: params.actorName,
      actorRole: params.actorRole,
      session,
    });

    draft.statusHistory = [
      ...(draft.statusHistory || []),
      {
        fromStatus: 'APPROVED',
        toStatus: 'APPROVED',
        action: 'POST_APPROVAL_CORRECTION',
        actorId: params.actorId,
        actorName: params.actorName || params.actorId,
        actorRole: params.actorRole,
        reason: cleanReason,
        timestamp: new Date(),
      },
    ];
    await draft.save({ session });

    if (settlement) {
      const actualWt = Number(draft.actualWeightKg ?? draft.weightKg ?? 0);
      const grossPaise = Number(draft.grossValuePaise ?? 0);
      const ratePaise = Number(draft.confirmedRatePerKgPaise ?? 0) || (actualWt > 0 ? Math.round(grossPaise / actualWt) : 0);
      const allocs: any[] = Array.isArray(draft.buyerAllocations) ? draft.buyerAllocations : [];

      settlement.weightKg = actualWt;
      settlement.rejectedWeightKg = Number(draft.rejectedWeightKg ?? 0);
      settlement.countPerKg = draft.countPerKg;
      settlement.ratePerKgPaise = ratePaise;
      settlement.ratePerKg = fromPaise(ratePaise);
      settlement.grossValuePaise = grossPaise;
      settlement.grossValue = fromPaise(grossPaise);
      settlement.countLines = draft.countLines;
      settlement.buyerAllocations = allocs;
      settlement.vehicleAllocations = draft.vehicleAllocations || [];
      settlement.weightReconciliation = draft.weightReconciliation;
      settlement.vehicleDetails = draft.vehicleDetails;
      settlement.supportingDocuments = draft.supportingDocuments;
      settlement.operationalExpenses = draft.operationalExpenses;
      settlement.totalOperationalExpensesPaise = draft.totalOperationalExpensesPaise;
      settlement.expenseBreakdown = draft.expenseBreakdown;
      settlement.harvestLocation = draft.harvestLocation;
      settlement.completionNotes = draft.completionNotes;

      if (allocs.length > 0) {
        const commPaise = allocs.reduce((s, a) => s + Number(a.buyerCommissionPaise || 0), 0);
        const oblPaise = grossPaise + commPaise;
        const propRec = allocs.reduce((s, a) => s + Number(a.proposedCreditRecoveryPaise || 0), 0);
        settlement.commissionAmountPaise = commPaise;
        settlement.buyerCommissionPaise = commPaise;
        settlement.buyerCommission = fromPaise(commPaise);
        settlement.totalBuyerObligationPaise = oblPaise;
        settlement.totalBuyerObligation = fromPaise(oblPaise);
        settlement.combinedBuyerObligationPaise = oblPaise;
        settlement.combinedBuyerObligation = fromPaise(oblPaise);
        settlement.kakatiyaEarningsPaise = commPaise;
        settlement.proposedCreditRecoveryPaise = propRec;
        settlement.expectedBuyerPaymentToKakatiyaPaise = allocs.reduce((s, a) => s + Number(a.expectedBuyerPaymentToKakatiyaPaise || 0), 0);
        settlement.expectedBuyerPaymentToFarmerPaise = allocs.reduce((s, a) => s + Number(a.expectedBuyerPaymentToFarmerPaise || 0), 0);
        settlement.expectedKakatiyaPayoutToFarmerPaise = allocs.reduce((s, a) => s + Number(a.expectedKakatiyaPayoutToFarmerPaise || 0), 0);
        settlement.netPayableToFarmerPaise = settlement.expectedKakatiyaPayoutToFarmerPaise;
        settlement.netPayableToFarmer = fromPaise(settlement.netPayableToFarmerPaise);
      } else {
        const commPct = Number(settlement.appliedCommissionPercent ?? settlement.commissionPercent ?? 0);
        const commPaise = commPct > 0 ? Math.round((grossPaise * commPct) / 100) : 0;
        settlement.commissionAmountPaise = commPaise;
        settlement.buyerCommissionPaise = commPaise;
        settlement.buyerCommission = fromPaise(commPaise);
        settlement.totalBuyerObligationPaise = grossPaise + commPaise;
        settlement.totalBuyerObligation = fromPaise(grossPaise + commPaise);
        settlement.combinedBuyerObligationPaise = grossPaise + commPaise;
        settlement.kakatiyaEarningsPaise = commPaise;

        const propRec = Number(settlement.proposedCreditRecoveryPaise ?? 0);
        const pa = settlement.paymentArrangement || 'FULL_VIA_KAKATIYA';
        if (pa === 'FULL_VIA_KAKATIYA') {
          settlement.expectedBuyerPaymentToKakatiyaPaise = grossPaise + commPaise;
          settlement.expectedKakatiyaPayoutToFarmerPaise = Math.max(0, grossPaise - propRec);
          settlement.expectedBuyerPaymentToFarmerPaise = 0;
        } else if (pa === 'CREDIT_RECOVERY_ONLY') {
          settlement.expectedBuyerPaymentToKakatiyaPaise = propRec + commPaise;
          settlement.expectedBuyerPaymentToFarmerPaise = Math.max(0, grossPaise - propRec);
          settlement.expectedKakatiyaPayoutToFarmerPaise = 0;
        } else {
          settlement.expectedBuyerPaymentToKakatiyaPaise = commPaise;
          settlement.expectedBuyerPaymentToFarmerPaise = grossPaise;
          settlement.expectedKakatiyaPayoutToFarmerPaise = 0;
        }
        settlement.netPayableToFarmerPaise = settlement.expectedKakatiyaPayoutToFarmerPaise;
        settlement.netPayableToFarmer = fromPaise(settlement.netPayableToFarmerPaise);
      }
      settlement.postApprovalCorrections = [
        ...(settlement.postApprovalCorrections || []),
        {
          reason: cleanReason,
          correctedBy: params.actorId,
          correctedByName: params.actorName || params.actorId,
          correctedAt: new Date(),
          changesSummary: `Weight ${actualWt} kg, Gross ₹${fromPaise(grossPaise)}, Buyers: ${allocs.length || 1}`,
        },
      ];
      await settlement.save({ session });
    }

    await logAudit({
      tenantId: draft.tenantId || 'shop',
      action: 'HARVEST_POST_APPROVAL_CORRECTION',
      userId: params.actorId,
      collection: settlement ? 'harvestsettlements' : 'harvestdrafts',
      documentId: settlement ? settlement._id : draft._id,
      before: settlement ? beforeSettle : beforeDraft,
      after: settlement ? settlement.toObject() : draft.toObject(),
      reason: cleanReason,
      session,
    });

    return { harvest: draft, settlement };
  });
}

/**
 * Cancels an eligible harvest with mandatory reason (blocked if financially settled).
 */
export async function cancelOperationalHarvest(params: {
  harvestId: string;
  reason: string;
  allowApprovedCancel?: boolean;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(params.harvestId)) {
    throw new ErpError(400, 'INVALID_HARVEST_ID', 'Invalid harvest ID format.');
  }
  const cleanReason = cleanText(params.reason);
  if (!cleanReason) {
    throw new ErpError(400, 'CANCELLATION_REASON_REQUIRED', 'Mandatory cancellation reason is required.');
  }

  return withTransaction(async (session) => {
    const draft: any = await HarvestDraft.findById(params.harvestId).session(session);
    if (!draft) throw new ErpError(404, 'HARVEST_NOT_FOUND', 'Harvest record not found.');

    const currentStatus = resolveDraftOperationalStatus(draft);
    if (currentStatus === 'CANCELLED') {
      return { harvest: draft, _idempotent: true };
    }
    if (currentStatus === 'APPROVED' && !params.allowApprovedCancel) {
      throw new ErpError(
        403,
        'APPROVED_HARVEST_CANCEL_FORBIDDEN',
        'Cancelling an operationally approved harvest requires harvests:approve authorization.'
      );
    }

    const settlement: any = draft.settlementId ? await HarvestSettlement.findById(draft.settlementId).session(session) : null;
    if (settlement && settlement.status === 'settled') {
      throw new ErpError(
        409,
        'HARVEST_FINANCIALLY_SETTLED',
        'Cannot cancel a harvest settlement that has already been financially settled.'
      );
    }

    const before = draft.toObject();
    draft.operationalStatus = 'CANCELLED';
    draft.status = 'cancelled';
    draft.cancelledBy = params.actorId;
    draft.cancelledByName = params.actorName || params.actorId;
    draft.cancelledAt = new Date();
    draft.cancellationReason = cleanReason;
    draft.statusHistory = [
      ...(draft.statusHistory || []),
      {
        fromStatus: currentStatus,
        toStatus: 'CANCELLED',
        action: 'CANCEL',
        actorId: params.actorId,
        actorName: params.actorName || params.actorId,
        actorRole: params.actorRole,
        reason: cleanReason,
        timestamp: new Date(),
      },
    ];
    await draft.save({ session });

    if (settlement) {
      settlement.operationalStatus = 'CANCELLED';
      settlement.status = 'cancelled';
      settlement.cancelledBy = params.actorId;
      settlement.cancelledByName = params.actorName || params.actorId;
      settlement.cancelledAt = new Date();
      settlement.cancellationReason = cleanReason;
      await settlement.save({ session });
    }

    await logAudit({
      tenantId: draft.tenantId || 'shop',
      action: 'HARVEST_OPERATIONAL_CANCEL',
      userId: params.actorId,
      collection: 'harvestdrafts',
      documentId: draft._id,
      before,
      after: draft.toObject(),
      reason: cleanReason,
      session,
    });

    return { harvest: draft, settlement, _idempotent: false };
  });
}

/**
 * Unified searchable operational harvest list for Staff & Admin Review queues with database KPIs.
 */
export async function listOperationalHarvests(params: {
  statusGroup?: string; // upcoming | in_progress | pending_review | correction_required | completed | cancelled | all
  operationalStatus?: string;
  farmerType?: 'SHOP_FARMER' | 'OUTSIDE_FARMER' | string;
  farmerId?: string;
  externalFarmerId?: string;
  cultureId?: string;
  settlementType?: string;
  assignedStaffId?: string;
  harvestReference?: string;
  from?: string;
  to?: string;
  q?: string;
  userRole?: string;
}) {
  const filter: any = {};
  if (params.farmerType && ['SHOP_FARMER', 'OUTSIDE_FARMER'].includes(params.farmerType)) {
    filter.farmerType = params.farmerType;
  }
  if (params.farmerId) filter.farmerId = String(params.farmerId);
  if (params.externalFarmerId && mongoose.Types.ObjectId.isValid(params.externalFarmerId)) {
    filter.externalFarmerId = params.externalFarmerId;
  }
  if (params.cultureId) filter.cultureId = params.cultureId;
  if (params.settlementType && ['partial', 'final'].includes(params.settlementType)) {
    filter.settlementType = params.settlementType;
  }
  if (params.assignedStaffId) filter.assignedStaffId = String(params.assignedStaffId);
  if (params.harvestReference && params.harvestReference.trim()) {
    filter.harvestReference = new RegExp(params.harvestReference.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  }
  if (params.from || params.to) {
    filter.date = {};
    if (params.from) filter.date.$gte = new Date(`${params.from}T00:00:00.000+05:30`);
    if (params.to) filter.date.$lte = new Date(`${params.to}T23:59:59.999+05:30`);
  }

  const draftsRaw = isModelQueryable(HarvestDraft)
    ? await HarvestDraft.find(filter)
        .populate('cultureId', 'cultureId cropType status')
        .populate('buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
        .populate('buyerAllocations.buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
        .sort({ date: -1, createdAt: -1 })
        .lean()
    : [];

  // Batch-enrich ShopFarmer code/phone/name on operational drafts
  const draftFarmerIds = Array.from(
    new Set(
      (draftsRaw as any[])
        .map((d) => String(d.farmerId || ''))
        .filter((fid) => mongoose.Types.ObjectId.isValid(fid))
    )
  );
  let drafts = draftsRaw as any[];
  if (draftFarmerIds.length > 0 && mongoose.models['ShopFarmer'] && isModelQueryable(mongoose.models['ShopFarmer'])) {
    const fDocs: any[] = await mongoose.models['ShopFarmer']
      .find({ _id: { $in: draftFarmerIds } })
      .select('_id name farmerCode phoneNumber village')
      .lean();
    const fMap = new Map(fDocs.map((f) => [String(f._id), f]));
    drafts = drafts.map((d) => {
      const f = fMap.get(String(d.farmerId || ''));
      return f ? { ...d, farmer: f, farmerName: f.name || d.farmerName, farmerCode: f.farmerCode } : d;
    });
  }

  const settlements = isModelQueryable(HarvestSettlement)
    ? await HarvestSettlement.find({
        ...(params.farmerType && ['SHOP_FARMER', 'OUTSIDE_FARMER'].includes(params.farmerType) ? { farmerType: params.farmerType } : {}),
        ...(params.farmerId ? { farmerId: params.farmerId } : {}),
        ...(params.externalFarmerId && mongoose.Types.ObjectId.isValid(params.externalFarmerId) ? { externalFarmerId: params.externalFarmerId } : {}),
        ...(params.cultureId ? { cultureId: params.cultureId } : {}),
        ...(params.settlementType && ['partial', 'final'].includes(params.settlementType) ? { settlementType: params.settlementType } : {}),
      })
        .populate('farmerId', 'name farmerCode phoneNumber village')
        .populate('cultureId', 'cultureId cropType status')
        .populate('buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
        .populate('buyerAllocations.buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
        .sort({ harvestDate: -1, createdAt: -1 })
        .lean()
    : [];

  const merged = mergeCanonicalHarvestRecords({
    settlements: settlements as any[],
    drafts: drafts as any[],
    userRole: params.userRole,
  });

  // Compute global KPIs over the scoped filter BEFORE statusGroup tab slicing
  const kpis = {
    total: merged.records.length,
    upcoming: merged.records.filter((r) => r.operationalStatus === 'CREATED').length,
    inProgress: merged.records.filter((r) => r.operationalStatus === 'IN_PROGRESS').length,
    pendingReview: merged.records.filter((r) => r.operationalStatus === 'SUBMITTED_FOR_REVIEW').length,
    correctionRequired: merged.records.filter((r) => r.operationalStatus === 'CORRECTION_REQUIRED').length,
    completed: merged.records.filter((r) => r.operationalStatus === 'APPROVED').length,
    cancelled: merged.records.filter((r) => r.operationalStatus === 'CANCELLED').length,
  };

  let items = merged.records;
  if (params.operationalStatus && params.operationalStatus !== 'ALL') {
    items = items.filter((r) => r.operationalStatus === params.operationalStatus);
  } else if (params.statusGroup && params.statusGroup !== 'all') {
    const mapGroup: Record<string, OperationalHarvestStatus> = {
      upcoming: 'CREATED',
      in_progress: 'IN_PROGRESS',
      pending_review: 'SUBMITTED_FOR_REVIEW',
      correction_required: 'CORRECTION_REQUIRED',
      completed: 'APPROVED',
      cancelled: 'CANCELLED',
    };
    const targetOp = mapGroup[params.statusGroup];
    if (targetOp) {
      items = items.filter((r) => r.operationalStatus === targetOp);
    }
  }

  if (params.assignedStaffId) {
    items = items.filter((r) => String(r.assignedStaffId || '') === String(params.assignedStaffId));
  }
  if (params.harvestReference && params.harvestReference.trim()) {
    const refQ = params.harvestReference.trim().toLowerCase();
    items = items.filter((r) => String(r.harvestReference || r.settlementNumber || '').toLowerCase().includes(refQ));
  }
  if (params.from) {
    const minMs = new Date(`${params.from}T00:00:00.000+05:30`).getTime();
    items = items.filter((r) => new Date(r.actualHarvestDate || r.plannedHarvestDate || r.harvestDate || r.createdAt).getTime() >= minMs);
  }
  if (params.to) {
    const maxMs = new Date(`${params.to}T23:59:59.999+05:30`).getTime();
    items = items.filter((r) => new Date(r.actualHarvestDate || r.plannedHarvestDate || r.harvestDate || r.createdAt).getTime() <= maxMs);
  }
  if (params.q && params.q.trim()) {
    const needle = params.q.trim().toLowerCase();
    items = items.filter((r) => {
      const fName = r.farmerId && typeof r.farmerId === 'object' ? r.farmerId.name : r.farmerName;
      const extMeta = `${r.externalFarmerName || ''} ${r.externalFarmerMobile || ''} ${r.externalFarmerVillage || ''} ${r.externalFarmerCode || ''}`;
      const cCode = r.cultureId && typeof r.cultureId === 'object' ? r.cultureId.cultureId : '';
      const bName = r.buyerName || r.externalBuyerName || r.buyerId?.buyerName || '';
      const multiBuyers = Array.isArray(r.buyerAllocations)
        ? r.buyerAllocations.map((a: any) => `${a.buyerName || ''} ${a.buyerCodeSnapshot || ''}`).join(' ')
        : '';
      const multiVeh = Array.isArray(r.vehicleAllocations)
        ? r.vehicleAllocations.map((v: any) => `${v.vehicleNumber || ''} ${v.driverName || ''}`).join(' ')
        : '';
      const hay = `${r.harvestReference || ''} ${r.settlementNumber || ''} ${fName || ''} ${extMeta} ${cCode} ${bName} ${multiBuyers} ${multiVeh} ${r.assignedStaffName || ''} ${r.harvestLocation || ''}`.toLowerCase();
      return hay.includes(needle);
    });
  }

  return {
    items,
    kpis,
    summary: merged.summary,
  };
}

export async function getOperationalHarvestById(harvestId: string, userRole?: string) {
  if (!mongoose.Types.ObjectId.isValid(harvestId)) {
    throw new ErpError(400, 'INVALID_HARVEST_ID', 'Invalid harvest ID format.');
  }

  let draft: any = await HarvestDraft.findById(harvestId)
    .populate('cultureId', 'cultureId cropType status startDate')
    .populate('buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
    .populate('buyerAllocations.buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
    .lean();

  let settlement: any = null;
  if (draft?.settlementId) {
    settlement = await HarvestSettlement.findById(draft.settlementId)
      .populate('farmerId', 'name farmerCode phoneNumber village')
      .populate('cultureId', 'cultureId cropType status startDate')
      .populate('buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
      .populate('buyerAllocations.buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
      .lean();
  } else if (!draft) {
    settlement = await HarvestSettlement.findById(harvestId)
      .populate('farmerId', 'name farmerCode phoneNumber village')
      .populate('cultureId', 'cultureId cropType status startDate')
      .populate('buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
      .populate('buyerAllocations.buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
      .lean();
    if (!settlement) throw new ErpError(404, 'HARVEST_NOT_FOUND', 'Harvest record not found.');
    if (settlement.harvestDraftId) {
      draft = await HarvestDraft.findById(settlement.harvestDraftId)
        .populate('cultureId', 'cultureId cropType status startDate')
        .populate('buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
        .populate('buyerAllocations.buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
        .lean();
    }
  }

  const merged = mergeCanonicalHarvestRecords({
    settlements: settlement ? [settlement] : [],
    drafts: draft ? [draft] : [],
    userRole,
  });

  const record = merged.records[0];
  if (!record) throw new ErpError(404, 'HARVEST_NOT_FOUND', 'Harvest record not found.');

  // Populate farmer name cleanly if unlinked draft stored string farmerId
  if (draft && (!record.farmerId || typeof record.farmerId !== 'object')) {
    const farmerDoc: any = isModelQueryable(mongoose.models['ShopFarmer'])
      ? await mongoose.models['ShopFarmer'].findById(draft.farmerId).select('_id name farmerCode phoneNumber village').lean()
      : null;
    if (farmerDoc) {
      record.farmer = farmerDoc;
      record.farmerName = farmerDoc.name || record.farmerName;
      record.farmerCode = farmerDoc.farmerCode;
    }
  } else if (record.farmerId && typeof record.farmerId === 'object') {
    record.farmer = record.farmerId;
    record.farmerName = record.farmerId.name || record.farmerName;
    record.farmerCode = record.farmerId.farmerCode;
  }

  const rawAudits = isModelQueryable(AuditLog)
    ? await AuditLog.find({
        collection: { $in: ['harvestdrafts', 'harvestsettlements'] },
        documentId: { $in: [draft?._id, settlement?._id].filter(Boolean) },
      })
        .sort({ createdAt: -1 })
        .limit(50)
        .lean()
    : [];

  const financial = isFinancialAuthorized(userRole);
  const audits = financial
    ? rawAudits
    : rawAudits.map((a: any) => ({
        ...a,
        ...(a.before && typeof a.before === 'object'
          ? { before: serializeHarvestSettlement(a.before, userRole) }
          : {}),
        ...(a.after && typeof a.after === 'object'
          ? { after: serializeHarvestSettlement(a.after, userRole) }
          : {}),
      }));

  return {
    harvest: record,
    audits,
  };
}
