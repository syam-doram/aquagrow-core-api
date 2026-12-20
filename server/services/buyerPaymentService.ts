/**
 * Phase 4 — Buyer Payment Management & Verified Money Transfer Engine
 *
 * Pure integer-paise validation, verification gating (no unverified UTR/screenshot auto-verify,
 * separate cheque clearance gate, direct farmer confirmation), multi-harvest & partial allocations,
 * non-overlapping purpose caps (no double counting proceeds + recovery on FULL_VIA_KAKATIYA),
 * unallocated buyer advances, immutable auditable reversals, overdue tracking & strict financial isolation.
 *
 * Financial Safety Boundary (Phase 4):
 * NEVER posts to LedgerEntry, NEVER reduces ShopFarmer.totalCreditPaise,
 * NEVER marks HarvestSettlement.status = 'settled', NEVER marks farmer payout completed,
 * NEVER closes ShopCulture.
 */
import mongoose from 'mongoose';
import { HarvestDraft } from '../db.js';
import { Buyer } from '../models/buyer.js';
import { BuyerPayment } from '../models/buyerPayment.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { AuditLog, logAudit } from '../utils/auditLog.js';
import { fromPaise, toPaise } from '../utils/money.js';
import { isFinancialAuthorized, serializeBuyerPayment, serializeBuyerPayments } from '../utils/serializer.js';
import { withTransaction } from '../utils/transaction.js';
import { ErpError } from './erpErrors.js';
import { getIstDateKey, nextSequenceNumber } from './sequenceService.js';

export type BuyerPaymentMethod = 'CASH' | 'UPI' | 'NEFT' | 'RTGS' | 'IMPS' | 'CHEQUE' | 'OTHER';
export type BuyerPaymentReceivingParty = 'KAKATIYA' | 'FARMER';
export type BuyerAllocationPurpose =
  | 'HARVEST_PROCEEDS'
  | 'FARMER_CREDIT_RECOVERY'
  | 'BUYER_COMMISSION'
  | 'OTHER_APPROVED_CHARGE';

const VALID_METHODS = new Set<string>(['CASH', 'UPI', 'NEFT', 'RTGS', 'IMPS', 'CHEQUE', 'OTHER']);
const VALID_PARTIES = new Set<string>(['KAKATIYA', 'FARMER']);
const VALID_PURPOSES = new Set<string>([
  'HARVEST_PROCEEDS',
  'FARMER_CREDIT_RECOVERY',
  'BUYER_COMMISSION',
  'OTHER_APPROVED_CHARGE',
]);
const VALID_PROOF_TYPES = new Set<string>([
  'BANK_STATEMENT',
  'CASH_RECEIPT',
  'CLEARED_CHEQUE',
  'UPI_RECEIPT',
  'DIRECT_TRANSFER_SLIP',
  'FARMER_CONFIRMATION',
  'SCREENSHOT',
  'OTHER',
]);

function cleanText(val: unknown): string | undefined {
  if (val === undefined || val === null) return undefined;
  const s = String(val).trim();
  return s ? s : undefined;
}

function cleanOptionalMobile(val: unknown): string | undefined {
  const raw = cleanText(val);
  if (!raw) return undefined;
  return raw.replace(/[\s\-()]/g, '').replace(/^(?:\+?91|0)/, '');
}

function isQueryable(Model: any): boolean {
  return mongoose.connection.readyState === 1 || Boolean(Model?.find?.mock || Model?.findOne?.mock || Model?.findById?.mock);
}

/** Ensures a harvest record exposes a normalized array of buyerAllocations even for legacy single-buyer records. */
export function extractCanonicalBuyerAllocations(doc: any): any[] {
  if (Array.isArray(doc.buyerAllocations) && doc.buyerAllocations.length > 0) {
    return doc.buyerAllocations;
  }
  const arr = doc.harvestArrangementType === 'FARMER_ARRANGED' ? 'FARMER_ARRANGED' : 'KAKATIYA_ARRANGED';
  const payArr = doc.paymentArrangement || (arr === 'KAKATIYA_ARRANGED' ? 'FULL_VIA_KAKATIYA' : 'DIRECT_TO_FARMER');
  const grossPaise = Number(doc.grossValuePaise ?? toPaise(doc.grossValue || 0));
  const commPaise = Number(doc.buyerCommissionPaise ?? doc.commissionAmountPaise ?? 0);
  const oblPaise = Number(doc.totalBuyerObligationPaise ?? grossPaise + commPaise);
  const propRecPaise = Number(doc.proposedCreditRecoveryPaise ?? doc.creditDeductedPaise ?? 0);
  const expToKakatiya =
    doc.expectedBuyerPaymentToKakatiyaPaise != null
      ? Number(doc.expectedBuyerPaymentToKakatiyaPaise)
      : payArr === 'FULL_VIA_KAKATIYA'
        ? oblPaise
        : payArr === 'CREDIT_RECOVERY_ONLY'
          ? propRecPaise + commPaise
          : commPaise;
  const expToFarmer =
    doc.expectedBuyerPaymentToFarmerPaise != null
      ? Number(doc.expectedBuyerPaymentToFarmerPaise)
      : Math.max(0, grossPaise - (payArr === 'FULL_VIA_KAKATIYA' ? grossPaise : payArr === 'CREDIT_RECOVERY_ONLY' ? propRecPaise : 0));

  const baseDate = doc.actualHarvestDate || doc.harvestDate || doc.date || doc.createdAt || new Date();
  const dueDays = doc.paymentDueDaysSnapshot != null ? Number(doc.paymentDueDaysSnapshot) : undefined;
  const dueDate = dueDays != null ? new Date(new Date(baseDate).getTime() + Math.max(0, dueDays) * 86_400_000) : undefined;

  return [
    {
      allocationId: 'BAL-01',
      harvestArrangementType: arr,
      buyerSource: doc.buyerSource || (doc.buyerId ? 'registered_master' : 'legacy_manual'),
      ...(doc.buyerId ? { buyerId: doc.buyerId?._id || doc.buyerId } : {}),
      ...(doc.buyerCodeSnapshot ? { buyerCodeSnapshot: doc.buyerCodeSnapshot } : {}),
      buyerName: doc.buyerName || doc.buyerId?.buyerName || doc.externalBuyerName || 'Buyer',
      buyerPhone: doc.buyerPhone || doc.externalBuyerMobile || doc.buyerId?.mobileNumber,
      externalBuyerName: doc.externalBuyerName,
      externalBuyerMobile: doc.externalBuyerMobile,
      grossValuePaise: grossPaise,
      buyerCommissionPaise: commPaise,
      totalBuyerObligationPaise: oblPaise,
      paymentArrangement: payArr,
      proposedCreditRecoveryPaise: propRecPaise,
      expectedBuyerPaymentToKakatiyaPaise: expToKakatiya,
      expectedBuyerPaymentToFarmerPaise: expToFarmer,
      paymentDueDaysSnapshot: dueDays,
      ...(dueDate && !Number.isNaN(dueDate.getTime()) ? { dueDate } : {}),
      verifiedPaidToKakatiyaPaise: Number(doc.verifiedPaidToKakatiyaPaise || 0),
      verifiedPaidDirectToFarmerPaise: Number(doc.verifiedPaidDirectToFarmerPaise || 0),
      verifiedCommissionPaidPaise: Number(doc.verifiedCommissionPaidPaise || 0),
      verifiedRecoveryEarmarkedPaise: Number(doc.verifiedRecoveryEarmarkedPaise || 0),
      verifiedTotalPaidPaise: Number(doc.verifiedTotalPaidPaise || 0),
      pendingVerificationPaise: Number(doc.pendingVerificationPaise || 0),
      pendingKakatiyaReceivablePaise: Math.max(0, expToKakatiya - Number(doc.verifiedPaidToKakatiyaPaise || 0)),
      pendingDirectFarmerPaise: Math.max(0, expToFarmer - Number(doc.verifiedPaidDirectToFarmerPaise || 0)),
      pendingTotalObligationPaise: Math.max(0, oblPaise - Number(doc.verifiedTotalPaidPaise || 0)),
      buyerPaymentStatus: doc.buyerPaymentStatus || 'UNPAID',
    },
  ];
}

export function computeDueAndOverdueInfo(params: {
  dueDate?: Date | string | null;
  buyerPaymentStatus: string;
  pendingTotalObligationPaise: number;
  pendingKakatiyaReceivablePaise: number;
  todayIstKey?: string;
}) {
  const todayKey = params.todayIstKey || getIstDateKey();
  if (!params.dueDate || params.buyerPaymentStatus === 'PAID' || params.pendingTotalObligationPaise <= 0) {
    return { isOverdue: false, overdueDays: 0, overdueAmountPaise: 0, overdueKakatiyaPaise: 0 };
  }
  const d = new Date(params.dueDate);
  if (Number.isNaN(d.getTime())) {
    return { isOverdue: false, overdueDays: 0, overdueAmountPaise: 0, overdueKakatiyaPaise: 0 };
  }
  const dueIstKey = getIstDateKey(d);
  if (todayKey <= dueIstKey) {
    return { isOverdue: false, overdueDays: 0, overdueAmountPaise: 0, overdueKakatiyaPaise: 0 };
  }
  const msToday = new Date(`${todayKey}T00:00:00.000Z`).getTime();
  const msDue = new Date(`${dueIstKey}T00:00:00.000Z`).getTime();
  const overdueDays = Math.max(1, Math.floor((msToday - msDue) / 86_400_000));
  return {
    isOverdue: true,
    overdueDays,
    overdueAmountPaise: Math.max(0, params.pendingTotalObligationPaise),
    overdueKakatiyaPaise: Math.max(0, params.pendingKakatiyaReceivablePaise),
  };
}

async function resolveHarvestRecordById(params: {
  harvestSettlementId?: string;
  harvestDraftId?: string;
  session?: any;
}) {
  let settlement: any = null;
  let draft: any = null;

  if (params.harvestSettlementId) {
    if (!mongoose.Types.ObjectId.isValid(params.harvestSettlementId)) {
      throw new ErpError(400, 'INVALID_HARVEST_ID', 'Invalid harvestSettlementId.');
    }
    settlement = await HarvestSettlement.findById(params.harvestSettlementId).session(params.session);
  }
  if (!settlement && params.harvestDraftId) {
    if (!mongoose.Types.ObjectId.isValid(params.harvestDraftId)) {
      throw new ErpError(400, 'INVALID_HARVEST_ID', 'Invalid harvestDraftId.');
    }
    draft = await HarvestDraft.findById(params.harvestDraftId).session(params.session);
    if (draft?.settlementId) {
      settlement = await HarvestSettlement.findById(draft.settlementId).session(params.session);
    } else if (isQueryable(HarvestSettlement)) {
      settlement = await HarvestSettlement.findOne({ harvestDraftId: draft?._id }).session(params.session);
    }
  }
  if (settlement && !draft && settlement.harvestDraftId && isQueryable(HarvestDraft)) {
    draft = await HarvestDraft.findById(settlement.harvestDraftId).session(params.session);
  }

  const canonical = settlement || draft;
  if (!canonical) {
    throw new ErpError(404, 'HARVEST_NOT_FOUND', 'Target harvest record not found.');
  }
  const opStatus = canonical.operationalStatus || (settlement ? 'APPROVED' : 'CREATED');
  if (opStatus === 'CANCELLED' || canonical.status === 'cancelled') {
    throw new ErpError(409, 'HARVEST_CANCELLED', `Cannot allocate payments against cancelled harvest ${canonical.settlementNumber || canonical.harvestReference}.`);
  }
  return { settlement, draft, canonical };
}

/**
 * Atomically recalculates verified/pending payment rollups across specified HarvestSettlement & HarvestDraft records
 * directly from canonical BuyerPayment documents. Guarantees reversal, partial & concurrent safety.
 */
export async function recalculateHarvestPaymentRollups(params: {
  settlementIds: string[];
  draftIds: string[];
  session?: any;
}) {
  const sIdSet = new Set(params.settlementIds.filter(Boolean));
  const dIdSet = new Set(params.draftIds.filter(Boolean));
  if (sIdSet.size === 0 && dIdSet.size === 0) return;

  const sIds = [...sIdSet];
  const dIds = [...dIdSet];
  const settlements =
    sIds.length > 0 && isQueryable(HarvestSettlement)
      ? await HarvestSettlement.find({ _id: { $in: sIds } }).session(params.session)
      : [];
  for (const s of settlements) {
    if (s.harvestDraftId) dIdSet.add(String(s.harvestDraftId));
  }
  const allDIds = [...dIdSet];
  const drafts =
    allDIds.length > 0 && isQueryable(HarvestDraft)
      ? await HarvestDraft.find({ _id: { $in: allDIds } }).session(params.session)
      : [];
  for (const d of drafts) {
    if (d.settlementId) sIdSet.add(String(d.settlementId));
  }
  const allSIds = [...sIdSet];
  if (allSIds.length > settlements.length && isQueryable(HarvestSettlement)) {
    const extraS = await HarvestSettlement.find({ _id: { $in: allSIds.filter((id) => !sIds.includes(id)) } }).session(params.session);
    settlements.push(...extraS);
  }

  const orTerms: any[] = [];
  if (allSIds.length > 0) {
    orTerms.push({ 'allocations.harvestSettlementId': { $in: allSIds } });
    orTerms.push({ 'requestedAllocations.harvestSettlementId': { $in: allSIds } });
  }
  if (allDIds.length > 0) {
    orTerms.push({ 'allocations.harvestDraftId': { $in: allDIds } });
    orTerms.push({ 'requestedAllocations.harvestDraftId': { $in: allDIds } });
  }
  const relevantPayments: any[] =
    orTerms.length > 0 && isQueryable(BuyerPayment)
      ? await BuyerPayment.find({
          verificationStatus: { $in: ['PENDING_VERIFICATION', 'VERIFIED'] },
          $or: orTerms,
        })
          .session(params.session)
          .lean()
      : [];

  const applyRollupsToDoc = async (doc: any, linkedSettlementId?: string, linkedDraftId?: string) => {
    const hasExplicitAllocs = Array.isArray(doc.buyerAllocations) && doc.buyerAllocations.length > 0;
    const allocs = hasExplicitAllocs
      ? doc.buyerAllocations.map((a: any) => (a?.toObject ? a.toObject() : { ...a }))
      : extractCanonicalBuyerAllocations(doc);

    let topVerKakatiya = 0;
    let topVerFarmer = 0;
    let topVerComm = 0;
    let topVerRec = 0;
    let topVerTotal = 0;
    let topPendingVerif = 0;
    let topPendingKakatiya = 0;
    let topPendingFarmer = 0;
    let latestVerifiedAt: Date | undefined;
    const dueDates: Date[] = [];

    for (const alloc of allocs) {
      let verKak = 0;
      let verFrm = 0;
      let verComm = 0;
      let verProceedsAndRecKak = 0;
      let pendVer = 0;
      let allocLatest: Date | undefined;

      for (const p of relevantPayments) {
        if (p.verificationStatus === 'VERIFIED') {
          for (const line of p.allocations || []) {
            if (line.status !== 'ACTIVE') continue;
            const matchS = linkedSettlementId && line.harvestSettlementId && String(line.harvestSettlementId) === linkedSettlementId;
            const matchD = linkedDraftId && line.harvestDraftId && String(line.harvestDraftId) === linkedDraftId;
            const matchSelf = String(line.harvestSettlementId || line.harvestDraftId || '') === String(doc._id);
            if (!(matchS || matchD || matchSelf)) continue;
            if (String(line.buyerAllocationId) !== String(alloc.allocationId)) continue;

            const amtP = Number(line.allocatedAmountPaise || 0);
            if (p.receivingParty === 'KAKATIYA') {
              verKak += amtP;
              if (line.purpose === 'BUYER_COMMISSION') {
                verComm += amtP;
              } else if (line.purpose === 'HARVEST_PROCEEDS' || line.purpose === 'FARMER_CREDIT_RECOVERY') {
                verProceedsAndRecKak += amtP;
              }
            } else if (p.receivingParty === 'FARMER') {
              verFrm += amtP;
            }
            const vAt = p.verifiedAt ? new Date(p.verifiedAt) : p.paymentDate ? new Date(p.paymentDate) : undefined;
            if (vAt && (!allocLatest || vAt > allocLatest)) allocLatest = vAt;
            if (vAt && (!latestVerifiedAt || vAt > latestVerifiedAt)) latestVerifiedAt = vAt;
          }
        } else if (p.verificationStatus === 'PENDING_VERIFICATION') {
          for (const reqLine of p.requestedAllocations || []) {
            const matchS = linkedSettlementId && reqLine.harvestSettlementId && String(reqLine.harvestSettlementId) === linkedSettlementId;
            const matchD = linkedDraftId && reqLine.harvestDraftId && String(reqLine.harvestDraftId) === linkedDraftId;
            const matchSelf = String(reqLine.harvestSettlementId || reqLine.harvestDraftId || '') === String(doc._id);
            if (!(matchS || matchD || matchSelf)) continue;
            if (String(reqLine.buyerAllocationId) !== String(alloc.allocationId)) continue;
            pendVer += Number(reqLine.allocatedAmountPaise || 0);
          }
        }
      }

      const expKak = Number(alloc.expectedBuyerPaymentToKakatiyaPaise ?? 0);
      const expFrm = Number(alloc.expectedBuyerPaymentToFarmerPaise ?? 0);
      const totObl = Number(alloc.totalBuyerObligationPaise ?? (expKak + expFrm));
      const propRec = Number(alloc.proposedCreditRecoveryPaise ?? 0);
      const verTotal = verKak + verFrm;
      const verRecEarmarked = Math.min(verProceedsAndRecKak, propRec);

      alloc.verifiedPaidToKakatiyaPaise = verKak;
      alloc.verifiedPaidDirectToFarmerPaise = verFrm;
      alloc.verifiedCommissionPaidPaise = verComm;
      alloc.verifiedRecoveryEarmarkedPaise = verRecEarmarked;
      alloc.verifiedTotalPaidPaise = verTotal;
      alloc.pendingVerificationPaise = pendVer;
      alloc.pendingKakatiyaReceivablePaise = Math.max(0, expKak - verKak);
      alloc.pendingDirectFarmerPaise = Math.max(0, expFrm - verFrm);
      alloc.pendingTotalObligationPaise = Math.max(0, totObl - verTotal);
      alloc.buyerPaymentStatus =
        totObl > 0 && verTotal >= totObl
          ? 'PAID'
          : verTotal > 0
            ? 'PARTIALLY_PAID'
            : 'UNPAID';
      if (allocLatest) alloc.lastPaymentVerifiedAt = allocLatest;

      topVerKakatiya += verKak;
      topVerFarmer += verFrm;
      topVerComm += verComm;
      topVerRec += verRecEarmarked;
      topVerTotal += verTotal;
      topPendingVerif += pendVer;
      topPendingKakatiya += alloc.pendingKakatiyaReceivablePaise;
      topPendingFarmer += alloc.pendingDirectFarmerPaise;
      if (alloc.dueDate && !Number.isNaN(new Date(alloc.dueDate).getTime())) {
        dueDates.push(new Date(alloc.dueDate));
      }
    }

    if (hasExplicitAllocs) {
      doc.buyerAllocations = allocs;
    }
    doc.verifiedPaidToKakatiyaPaise = topVerKakatiya;
    doc.verifiedPaidDirectToFarmerPaise = topVerFarmer;
    doc.verifiedCommissionPaidPaise = topVerComm;
    doc.verifiedRecoveryEarmarkedPaise = topVerRec;
    doc.verifiedTotalPaidPaise = topVerTotal;
    doc.pendingVerificationPaise = topPendingVerif;
    doc.pendingKakatiyaReceivablePaise = topPendingKakatiya;
    doc.pendingDirectFarmerPaise = topPendingFarmer;
    if (dueDates.length > 0 && !doc.paymentDueDate) {
      dueDates.sort((a, b) => a.getTime() - b.getTime());
      doc.paymentDueDate = dueDates[0];
    }
    if (latestVerifiedAt) doc.lastPaymentVerifiedAt = latestVerifiedAt;

    const allPaid = allocs.length > 0 && allocs.every((a: any) => a.buyerPaymentStatus === 'PAID');
    const anyPaid = allocs.some((a: any) => a.buyerPaymentStatus === 'PAID' || a.buyerPaymentStatus === 'PARTIALLY_PAID');
    doc.buyerPaymentStatus = allPaid ? 'PAID' : anyPaid ? 'PARTIALLY_PAID' : 'UNPAID';

    await doc.save({ session: params.session, validateModifiedOnly: true });
  };

  for (const s of settlements) {
    await applyRollupsToDoc(s, String(s._id), s.harvestDraftId ? String(s.harvestDraftId) : undefined);
  }
  for (const d of drafts) {
    await applyRollupsToDoc(d, d.settlementId ? String(d.settlementId) : undefined, String(d._id));
  }
}

async function resolveAndValidateAllocations(params: {
  rawAllocations: any[];
  paymentAmountPaise: number;
  receivingParty: BuyerPaymentReceivingParty;
  payerBuyerId?: string;
  payerMobile?: string;
  payerName: string;
  excludePaymentId?: string;
  alreadyAllocatedPaise?: number;
  allowCommissionPurpose: boolean;
  actorId: string;
  actorName?: string;
  session?: any;
}) {
  if (!Array.isArray(params.rawAllocations) || params.rawAllocations.length === 0) {
    return { items: [], totalAllocatedThisCallPaise: 0, affectedSettlementIds: [], affectedDraftIds: [] };
  }

  let runningNewTotal = 0;
  const maxRemainingOnPayment = params.paymentAmountPaise - Number(params.alreadyAllocatedPaise || 0);
  const seenKeys = new Set<string>();
  const resolvedItems: any[] = [];
  const affectedSettlementIds: string[] = [];
  const affectedDraftIds: string[] = [];

  // Pre-calculate current active verified allocations per (targetHarvest, buyerAllocationId, purpose) cleanly excluding current payment
  const harvestCache = new Map<string, any>();

  for (let i = 0; i < params.rawAllocations.length; i++) {
    const raw = params.rawAllocations[i] || {};
    const hSId = cleanText(raw.harvestSettlementId);
    const hDId = cleanText(raw.harvestDraftId);
    if (!hSId && !hDId) {
      throw new ErpError(400, 'HARVEST_ID_REQUIRED', `Allocation ${i + 1}: Target harvestSettlementId or harvestDraftId is required.`);
    }
    const cacheKey = `${hSId || ''}::${hDId || ''}`;
    let hBundle = harvestCache.get(cacheKey);
    if (!hBundle) {
      hBundle = await resolveHarvestRecordById({ harvestSettlementId: hSId, harvestDraftId: hDId, session: params.session });
      harvestCache.set(cacheKey, hBundle);
    }
    const { settlement, draft, canonical } = hBundle;
    if (settlement) affectedSettlementIds.push(String(settlement._id));
    if (draft) affectedDraftIds.push(String(draft._id));

    const allocs = extractCanonicalBuyerAllocations(canonical);
    const targetAllocId = cleanText(raw.buyerAllocationId) || (allocs.length === 1 ? allocs[0].allocationId : undefined);
    const buyerAlloc = allocs.find((a) => String(a.allocationId) === String(targetAllocId));
    if (!buyerAlloc) {
      throw new ErpError(400, 'BUYER_ALLOCATION_NOT_FOUND', `Allocation ${i + 1}: Buyer allocation "${targetAllocId || ''}" does not exist on harvest.`);
    }

    // Verify Payer Identity Consistency across harvests
    const allocBuyerId = buyerAlloc.buyerId ? String(buyerAlloc.buyerId?._id || buyerAlloc.buyerId) : undefined;
    if (params.payerBuyerId) {
      if (allocBuyerId !== params.payerBuyerId) {
        throw new ErpError(
          400,
          'PAYER_MISMATCH',
          `Allocation ${i + 1}: Harvest allocation "${buyerAlloc.allocationId}" belongs to a different buyer.`
        );
      }
    } else {
      if (allocBuyerId) {
        throw new ErpError(
          400,
          'PAYER_MISMATCH',
          `Allocation ${i + 1}: External buyer payment cannot be allocated to a registered buyer's allocation.`
        );
      }
      const allocMob = cleanOptionalMobile(buyerAlloc.externalBuyerMobile || buyerAlloc.buyerPhone);
      if (params.payerMobile && allocMob && params.payerMobile !== allocMob) {
        throw new ErpError(
          400,
          'PAYER_MISMATCH',
          `Allocation ${i + 1}: External buyer mobile does not match target harvest external buyer.`
        );
      }
      const allocExtName = (buyerAlloc.externalBuyerName || buyerAlloc.buyerName || '').trim().toLowerCase();
      if (!allocMob && allocExtName && allocExtName !== params.payerName.trim().toLowerCase()) {
        throw new ErpError(400, 'PAYER_MISMATCH', `Allocation ${i + 1}: External buyer name does not match harvest snapshot.`);
      }
    }

    const purpose = String(raw.purpose || '').toUpperCase() as BuyerAllocationPurpose;
    if (!VALID_PURPOSES.has(purpose)) {
      throw new ErpError(400, 'INVALID_ALLOCATION_PURPOSE', `Allocation ${i + 1}: Invalid allocation purpose.`);
    }
    if (purpose === 'BUYER_COMMISSION' && !params.allowCommissionPurpose) {
      throw new ErpError(403, 'COMMISSION_ALLOCATION_RESTRICTED', 'Only authorized Financial Admins may allocate buyer commission amounts.');
    }

    const amtPaise =
      raw.allocatedAmountPaise != null
        ? Math.round(Number(raw.allocatedAmountPaise))
        : raw.allocatedAmount != null
          ? toPaise(raw.allocatedAmount)
          : 0;
    if (!Number.isFinite(amtPaise) || amtPaise <= 0) {
      throw new ErpError(400, 'INVALID_ALLOCATION_AMOUNT', `Allocation ${i + 1}: Allocation amount must be greater than zero.`);
    }

    const dupKey = `${String(canonical._id)}::${buyerAlloc.allocationId}::${purpose}`;
    if (seenKeys.has(dupKey)) {
      throw new ErpError(400, 'OVERLAPPING_ALLOCATION_PURPOSE', `Allocation ${i + 1}: Duplicate purpose "${purpose}" on the same harvest buyer allocation in one request.`);
    }
    seenKeys.add(dupKey);

    runningNewTotal += amtPaise;
    if (runningNewTotal > maxRemainingOnPayment) {
      throw new ErpError(
        400,
        'ALLOCATION_EXCEEDS_PAYMENT',
        `Total allocated amount (₹${fromPaise(runningNewTotal)}) exceeds available payment balance (₹${fromPaise(maxRemainingOnPayment)}).`
      );
    }

    // Check existing active verified allocations on this exact buyerAllocation
    const existingPayments: any[] = isQueryable(BuyerPayment)
      ? await BuyerPayment.find({
          verificationStatus: 'VERIFIED',
          ...(params.excludePaymentId ? { _id: { $ne: params.excludePaymentId } } : {}),
          $or: [
            ...(settlement ? [{ 'allocations.harvestSettlementId': settlement._id }] : []),
            ...(draft ? [{ 'allocations.harvestDraftId': draft._id }] : []),
          ],
        })
          .session(params.session)
          .lean()
      : [];

    let usedKakatiyaProceedsAndRec = 0;
    let usedKakatiyaRecOnly = 0;
    let usedKakatiyaComm = 0;
    let usedKakatiyaOther = 0;
    let usedFarmerProceeds = 0;

    for (const ep of existingPayments) {
      for (const l of ep.allocations || []) {
        if (l.status !== 'ACTIVE') continue;
        const matchH =
          (settlement && String(l.harvestSettlementId || '') === String(settlement._id)) ||
          (draft && String(l.harvestDraftId || '') === String(draft._id));
        if (!matchH || String(l.buyerAllocationId) !== String(buyerAlloc.allocationId)) continue;
        const val = Number(l.allocatedAmountPaise || 0);
        if (ep.receivingParty === 'FARMER') {
          usedFarmerProceeds += val;
        } else {
          if (l.purpose === 'BUYER_COMMISSION') usedKakatiyaComm += val;
          else if (l.purpose === 'FARMER_CREDIT_RECOVERY') {
            usedKakatiyaRecOnly += val;
            usedKakatiyaProceedsAndRec += val;
          } else if (l.purpose === 'HARVEST_PROCEEDS') {
            usedKakatiyaProceedsAndRec += val;
          } else {
            usedKakatiyaOther += val;
          }
        }
      }
    }

    // Account for earlier lines in THIS same batch
    for (const prevItem of resolvedItems) {
      if (String(prevItem._canonId) !== String(canonical._id) || prevItem.buyerAllocationId !== buyerAlloc.allocationId) continue;
      if (params.receivingParty === 'FARMER') {
        usedFarmerProceeds += prevItem.allocatedAmountPaise;
      } else {
        if (prevItem.purpose === 'BUYER_COMMISSION') usedKakatiyaComm += prevItem.allocatedAmountPaise;
        else if (prevItem.purpose === 'FARMER_CREDIT_RECOVERY') {
          usedKakatiyaRecOnly += prevItem.allocatedAmountPaise;
          usedKakatiyaProceedsAndRec += prevItem.allocatedAmountPaise;
        } else if (prevItem.purpose === 'HARVEST_PROCEEDS') {
          usedKakatiyaProceedsAndRec += prevItem.allocatedAmountPaise;
        } else {
          usedKakatiyaOther += prevItem.allocatedAmountPaise;
        }
      }
    }

    const payArr = buyerAlloc.paymentArrangement || 'FULL_VIA_KAKATIYA';
    const grossP = Number(buyerAlloc.grossValuePaise ?? 0);
    const commP = Number(buyerAlloc.buyerCommissionPaise ?? 0);
    const propRecP = Number(buyerAlloc.proposedCreditRecoveryPaise ?? 0);
    const expKak = Number(buyerAlloc.expectedBuyerPaymentToKakatiyaPaise ?? 0);
    const expFrm = Number(buyerAlloc.expectedBuyerPaymentToFarmerPaise ?? 0);

    if (params.receivingParty === 'FARMER') {
      if (purpose !== 'HARVEST_PROCEEDS') {
        throw new ErpError(
          400,
          'INVALID_ALLOCATION_PURPOSE',
          'Direct transfers to farmer may only be allocated to HARVEST_PROCEEDS (commission & Kakatiya credit recovery must go through Kakatiya).'
        );
      }
      if (usedFarmerProceeds + amtPaise > expFrm) {
        throw new ErpError(
          400,
          'ALLOCATION_EXCEEDS_RECEIVABLE',
          `Direct farmer allocation (₹${fromPaise(usedFarmerProceeds + amtPaise)}) exceeds expected direct payment to farmer (₹${fromPaise(expFrm)}).`
        );
      }
    } else {
      // KAKATIYA channel strict non-overlapping purpose validation
      if (payArr === 'DIRECT_TO_FARMER' && (purpose === 'HARVEST_PROCEEDS' || purpose === 'FARMER_CREDIT_RECOVERY')) {
        throw new ErpError(
          400,
          'INVALID_ALLOCATION_FOR_ARRANGEMENT',
          'DIRECT_TO_FARMER arrangement only accepts BUYER_COMMISSION or OTHER_APPROVED_CHARGE on Kakatiya receipts.'
        );
      }
      if (payArr === 'CREDIT_RECOVERY_ONLY' && purpose === 'HARVEST_PROCEEDS') {
        throw new ErpError(
          400,
          'INVALID_ALLOCATION_FOR_ARRANGEMENT',
          'CREDIT_RECOVERY_ONLY arrangement requires Kakatiya transfers to use FARMER_CREDIT_RECOVERY or BUYER_COMMISSION (remaining proceeds go direct to farmer).'
        );
      }
      if (purpose === 'BUYER_COMMISSION' && usedKakatiyaComm + amtPaise > commP) {
        throw new ErpError(
          400,
          'ALLOCATION_EXCEEDS_COMMISSION',
          `Allocated commission (₹${fromPaise(usedKakatiyaComm + amtPaise)}) exceeds buyer commission obligation (₹${fromPaise(commP)}).`
        );
      }
      if (payArr === 'CREDIT_RECOVERY_ONLY' && purpose === 'FARMER_CREDIT_RECOVERY' && usedKakatiyaRecOnly + amtPaise > propRecP) {
        throw new ErpError(
          400,
          'ALLOCATION_EXCEEDS_RECOVERY',
          `Allocated recovery (₹${fromPaise(usedKakatiyaRecOnly + amtPaise)}) exceeds proposed recovery (₹${fromPaise(propRecP)}).`
        );
      }
      if (payArr === 'FULL_VIA_KAKATIYA' && (purpose === 'HARVEST_PROCEEDS' || purpose === 'FARMER_CREDIT_RECOVERY')) {
        // Non-overlapping cap: Proceeds + Recovery combined cannot exceed harvest grossValuePaise
        if (usedKakatiyaProceedsAndRec + amtPaise > grossP) {
          throw new ErpError(
            400,
            'ALLOCATION_EXCEEDS_HARVEST_PROCEEDS',
            `Combined HARVEST_PROCEEDS & FARMER_CREDIT_RECOVERY (₹${fromPaise(usedKakatiyaProceedsAndRec + amtPaise)}) cannot exceed buyer harvest proceeds (₹${fromPaise(grossP)}) to prevent double-counting.`
          );
        }
      }
      if (purpose !== 'OTHER_APPROVED_CHARGE') {
        const totalUsedKak = usedKakatiyaProceedsAndRec + usedKakatiyaComm + usedKakatiyaOther;
        if (totalUsedKak + amtPaise > expKak) {
          throw new ErpError(
            400,
            'ALLOCATION_EXCEEDS_RECEIVABLE',
            `Total Kakatiya allocations (₹${fromPaise(totalUsedKak + amtPaise)}) exceed expected payment to Kakatiya (₹${fromPaise(expKak)}).`
          );
        }
      }
    }

    const harvRef = canonical.settlementNumber || canonical.harvestReference || String(canonical._id);
    resolvedItems.push({
      _canonId: String(canonical._id),
      allocationEntryId: `BPA-${String(i + 1 + Math.floor(Math.random() * 0)).padStart(2, '0')}`, // re-numbered cleanly by caller
      ...(settlement?._id ? { harvestSettlementId: settlement._id } : {}),
      ...(draft?._id ? { harvestDraftId: draft._id } : {}),
      harvestReference: harvRef,
      buyerAllocationId: buyerAlloc.allocationId,
      ...(canonical.farmerId ? { farmerId: new mongoose.Types.ObjectId(String(canonical.farmerId?._id || canonical.farmerId)) } : {}),
      ...(canonical.externalFarmerId
        ? {
            externalFarmerId: new mongoose.Types.ObjectId(String(canonical.externalFarmerId?._id || canonical.externalFarmerId)),
            externalFarmerName: canonical.externalFarmerName || canonical.farmerName,
          }
        : {}),
      ...(canonical.cultureId ? { cultureId: new mongoose.Types.ObjectId(String(canonical.cultureId?._id || canonical.cultureId)) } : {}),
      purpose,
      allocatedAmountPaise: amtPaise,
      allocatedAmount: fromPaise(amtPaise),
      status: 'ACTIVE',
      ...(cleanText(raw.notes) ? { notes: cleanText(raw.notes) } : {}),
      allocatedBy: params.actorId,
      allocatedByName: params.actorName || params.actorId,
      allocatedAt: new Date(),
    });
  }

  return {
    items: resolvedItems.map(({ _canonId, ...rest }) => rest),
    totalAllocatedThisCallPaise: runningNewTotal,
    affectedSettlementIds: [...new Set(affectedSettlementIds)],
    affectedDraftIds: [...new Set(affectedDraftIds)],
  };
}

/**
 * STAGE 1: Staff or Admin records a Buyer Payment Transfer or Unallocated Advance (starts strictly PENDING_VERIFICATION).
 */
export async function recordBuyerPayment(params: {
  tenantId?: string;
  buyerId?: string | null;
  externalBuyerName?: string;
  externalBuyerMobile?: string;
  externalBuyerCompany?: string;
  externalBuyerLocation?: string;
  payerAccountRef?: string;
  receivingParty: BuyerPaymentReceivingParty;
  receivingAccountRef?: string;
  farmerId?: string;
  externalFarmerId?: string;
  paymentDate?: string | Date;
  amount?: number;
  amountPaise?: number;
  method: BuyerPaymentMethod;
  utrReference?: string;
  chequeNumber?: string;
  chequeDate?: string | Date;
  chequeBankName?: string;
  chequeClearanceStatus?: string;
  proofEvidence?: any;
  notes?: string;
  requestedAllocations?: any[];
  idempotencyKey?: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  const tenantId = params.tenantId || 'shop';
  const receivingParty = String(params.receivingParty || 'KAKATIYA').toUpperCase() as BuyerPaymentReceivingParty;
  if (!VALID_PARTIES.has(receivingParty)) {
    throw new ErpError(400, 'INVALID_RECEIVING_PARTY', 'Receiving party must be KAKATIYA or FARMER.');
  }
  const method = String(params.method || 'UPI').toUpperCase() as BuyerPaymentMethod;
  if (!VALID_METHODS.has(method)) {
    throw new ErpError(400, 'INVALID_PAYMENT_METHOD', 'Unsupported buyer payment method.');
  }

  const amountPaise = params.amountPaise != null ? Math.round(Number(params.amountPaise)) : toPaise(params.amount ?? 0);
  if (!Number.isFinite(amountPaise) || amountPaise <= 0) {
    throw new ErpError(400, 'INVALID_AMOUNT', 'Payment amount must be greater than zero.');
  }

  const utrNormalized = cleanText(params.utrReference)?.toUpperCase();
  if (['UPI', 'NEFT', 'RTGS', 'IMPS'].includes(method) && !utrNormalized) {
    throw new ErpError(400, 'UTR_REQUIRED', `Transaction reference / UTR is required for ${method} payments.`);
  }
  const chequeNumber = cleanText(params.chequeNumber);
  if (method === 'CHEQUE' && !chequeNumber) {
    throw new ErpError(400, 'CHEQUE_NUMBER_REQUIRED', 'Cheque number is required for cheque payments.');
  }

  return withTransaction(async (session) => {
    const cleanIdem = cleanText(params.idempotencyKey);
    if (cleanIdem && isQueryable(BuyerPayment)) {
      const existingIdem = await BuyerPayment.findOne({ idempotencyKey: cleanIdem }).session(session);
      if (existingIdem) return { payment: existingIdem, _idempotent: true };
    }

    if (utrNormalized && isQueryable(BuyerPayment)) {
      const dupUtr = await BuyerPayment.findOne({
        tenantId,
        utrNormalized,
        verificationStatus: { $in: ['PENDING_VERIFICATION', 'VERIFIED'] },
      }).session(session);
      if (dupUtr) {
        throw new ErpError(
          409,
          'DUPLICATE_UTR',
          `UTR/Reference "${utrNormalized}" is already recorded on payment ${dupUtr.paymentReference} (${dupUtr.verificationStatus}).`
        );
      }
    }

    let buyerDoc: any = null;
    const rawBuyerId = cleanText(params.buyerId);
    if (rawBuyerId) {
      if (!mongoose.Types.ObjectId.isValid(rawBuyerId)) {
        throw new ErpError(400, 'INVALID_BUYER_ID', 'Invalid buyerId format.');
      }
      buyerDoc = await Buyer.findById(rawBuyerId).session(session).lean();
      if (!buyerDoc) throw new ErpError(404, 'BUYER_NOT_FOUND', 'Registered buyer not found.');
    }

    const payerName = buyerDoc ? buyerDoc.buyerName : cleanText(params.externalBuyerName);
    if (!payerName) {
      throw new ErpError(400, 'PAYER_REQUIRED', 'Registered buyer or external buyer payer name is required.');
    }
    const payerMobile = buyerDoc ? buyerDoc.mobileNumber : cleanOptionalMobile(params.externalBuyerMobile);

    // Mask account reference defensively so full bank account numbers are never exposed
    const rawPayerAcct = cleanText(params.payerAccountRef);
    const maskedPayerAcct = rawPayerAcct
      ? rawPayerAcct.length > 6 && /^\d+$/.test(rawPayerAcct.replace(/\s+/g, ''))
        ? `****${rawPayerAcct.slice(-4)}`
        : rawPayerAcct
      : undefined;

    const allowCommission = isFinancialAuthorized(params.actorRole);
    const reqAllocsRes = await resolveAndValidateAllocations({
      rawAllocations: Array.isArray(params.requestedAllocations) ? params.requestedAllocations : [],
      paymentAmountPaise: amountPaise,
      receivingParty,
      payerBuyerId: buyerDoc ? String(buyerDoc._id) : undefined,
      payerMobile,
      payerName,
      allowCommissionPurpose: allowCommission,
      actorId: params.actorId,
      actorName: params.actorName,
      session,
    });

    const resolvedExtIds = [...new Set(reqAllocsRes.items.map((it: any) => (it.externalFarmerId ? String(it.externalFarmerId) : '')).filter(Boolean))];
    const resolvedFarmerIds = [...new Set(reqAllocsRes.items.map((it: any) => (it.farmerId ? String(it.farmerId) : '')).filter(Boolean))];
    const topFarmerId =
      params.farmerId && mongoose.Types.ObjectId.isValid(params.farmerId)
        ? params.farmerId
        : resolvedFarmerIds.length === 1
          ? resolvedFarmerIds[0]
          : undefined;
    const topExternalFarmerId =
      params.externalFarmerId && mongoose.Types.ObjectId.isValid(params.externalFarmerId)
        ? params.externalFarmerId
        : resolvedExtIds.length === 1
          ? resolvedExtIds[0]
          : undefined;

    const proof = params.proofEvidence || {};
    const proofType = VALID_PROOF_TYPES.has(String(proof.proofType || '').toUpperCase())
      ? String(proof.proofType).toUpperCase()
      : 'SCREENSHOT';

    const paymentReference = await nextSequenceNumber('BPAY', { tenantId, dateScope: 'day', session });
    const payDate = params.paymentDate ? new Date(params.paymentDate) : new Date();
    const chequeClearanceStatus =
      method === 'CHEQUE'
        ? ['PENDING_CLEARANCE', 'CLEARED', 'BOUNCED'].includes(String(proof?.chequeClearanceStatus || params.chequeClearanceStatus || '').toUpperCase())
          ? String(proof?.chequeClearanceStatus || params.chequeClearanceStatus).toUpperCase()
          : 'PENDING_CLEARANCE'
        : 'NOT_APPLICABLE';

    const payloadDoc: any = {
      tenantId,
      paymentReference,
      buyerSource: buyerDoc ? 'registered_master' : 'external_farmer_buyer',
      ...(buyerDoc ? { buyerId: buyerDoc._id, buyerCodeSnapshot: buyerDoc.buyerCode } : {}),
      payerName,
      ...(payerMobile ? { payerMobile } : {}),
      ...(buyerDoc?.companyName || cleanText(params.externalBuyerCompany)
        ? { payerCompany: buyerDoc?.companyName || cleanText(params.externalBuyerCompany) }
        : {}),
      ...(buyerDoc?.location || cleanText(params.externalBuyerLocation)
        ? { payerLocation: buyerDoc?.location || cleanText(params.externalBuyerLocation) }
        : {}),
      ...(maskedPayerAcct ? { payerAccountRef: maskedPayerAcct } : {}),
      receivingParty,
      ...(cleanText(params.receivingAccountRef) ? { receivingAccountRef: cleanText(params.receivingAccountRef) } : {}),
      ...(topFarmerId ? { farmerId: topFarmerId } : {}),
      ...(topExternalFarmerId ? { externalFarmerId: topExternalFarmerId } : {}),
      paymentDate: Number.isNaN(payDate.getTime()) ? new Date() : payDate,
      amountPaise,
      amount: fromPaise(amountPaise),
      method,
      ...(utrNormalized ? { utrReference: utrNormalized, utrNormalized } : {}),
      ...(chequeNumber ? { chequeNumber } : {}),
      ...(params.chequeDate ? { chequeDate: new Date(params.chequeDate) } : {}),
      ...(cleanText(params.chequeBankName) ? { chequeBankName: cleanText(params.chequeBankName) } : {}),
      chequeClearanceStatus,
      proofEvidence: {
        proofType,
        ...(cleanText(proof.proofUrl) ? { proofUrl: cleanText(proof.proofUrl) } : {}),
        ...(cleanText(proof.proofRef) ? { proofRef: cleanText(proof.proofRef) } : {}),
        ...(cleanText(proof.notes) ? { notes: cleanText(proof.notes) } : {}),
        // Never allow auto-confirming bank/farmer on Staff entry alone
        bankEntryConfirmed: allowCommission && Boolean(proof.bankEntryConfirmed),
        farmerConfirmed: Boolean(proof.farmerConfirmed),
        ...(cleanText(proof.farmerConfirmationBy) ? { farmerConfirmationBy: cleanText(proof.farmerConfirmationBy) } : {}),
        uploadedBy: params.actorId,
        uploadedByName: params.actorName || params.actorId,
        uploadedAt: new Date(),
      },
      ...(cleanText(params.notes) ? { notes: cleanText(params.notes) } : {}),
      verificationStatus: 'PENDING_VERIFICATION',
      recordedBy: params.actorId,
      recordedByName: params.actorName || params.actorId,
      recordedAt: new Date(),
      submittedForVerificationAt: new Date(),
      allocatedAmountPaise: 0,
      allocatedAmount: 0,
      unallocatedAmountPaise: 0,
      unallocatedAmount: 0,
      requestedAllocations: reqAllocsRes.items.map((it, idx) => ({
        ...it,
        allocationEntryId: `REQ-${String(idx + 1).padStart(2, '0')}`,
      })),
      allocations: [],
      statusHistory: [
        {
          toStatus: 'PENDING_VERIFICATION',
          action: 'RECORDED',
          actorId: params.actorId,
          actorName: params.actorName || params.actorId,
          actorRole: params.actorRole,
          notes: `${receivingParty} · ₹${fromPaise(amountPaise)} via ${method}`,
          timestamp: new Date(),
        },
      ],
      ...(cleanIdem ? { idempotencyKey: cleanIdem } : {}),
    };

    const [created] = session && mongoose.connection.readyState === 1
      ? await BuyerPayment.create([payloadDoc], { session })
      : [await BuyerPayment.create(payloadDoc)];

    await recalculateHarvestPaymentRollups({
      settlementIds: reqAllocsRes.affectedSettlementIds,
      draftIds: reqAllocsRes.affectedDraftIds,
      session,
    });

    await logAudit({
      tenantId,
      action: 'BUYER_PAYMENT_RECORDED',
      userId: params.actorId,
      collection: 'buyerpayments',
      documentId: created._id,
      before: null,
      after: created.toObject ? created.toObject() : created,
      session,
    });

    return { payment: created, _idempotent: false };
  });
}

/** Updates cheque clearance status independently prior to verification (Financial Admin only). */
export async function updateBuyerPaymentChequeStatus(params: {
  paymentId: string;
  chequeClearanceStatus: 'PENDING_CLEARANCE' | 'CLEARED' | 'BOUNCED';
  chequeClearedAt?: string | Date;
  chequeBounceReason?: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(params.paymentId)) {
    throw new ErpError(400, 'INVALID_PAYMENT_ID', 'Invalid payment ID.');
  }
  const nextStatus = String(params.chequeClearanceStatus || '').toUpperCase();
  if (!['PENDING_CLEARANCE', 'CLEARED', 'BOUNCED'].includes(nextStatus)) {
    throw new ErpError(400, 'INVALID_CHEQUE_STATUS', 'Cheque status must be PENDING_CLEARANCE, CLEARED, or BOUNCED.');
  }
  if (nextStatus === 'BOUNCED' && !cleanText(params.chequeBounceReason)) {
    throw new ErpError(400, 'BOUNCE_REASON_REQUIRED', 'Bounce reason is required when marking cheque as BOUNCED.');
  }

  return withTransaction(async (session) => {
    const payment: any = await BuyerPayment.findById(params.paymentId).session(session);
    if (!payment) throw new ErpError(404, 'PAYMENT_NOT_FOUND', 'Buyer payment not found.');
    if (payment.method !== 'CHEQUE') {
      throw new ErpError(400, 'NOT_A_CHEQUE', 'Cheque clearance update applies only to CHEQUE payments.');
    }
    if (['REJECTED', 'REVERSED'].includes(payment.verificationStatus)) {
      throw new ErpError(409, 'PAYMENT_CLOSED', `Cannot update cheque status on a ${payment.verificationStatus} payment.`);
    }

    const before = payment.toObject();
    payment.chequeClearanceStatus = nextStatus;
    if (nextStatus === 'CLEARED') {
      payment.chequeClearedAt = params.chequeClearedAt ? new Date(params.chequeClearedAt) : new Date();
      payment.proofEvidence = {
        ...(payment.proofEvidence?.toObject ? payment.proofEvidence.toObject() : payment.proofEvidence || {}),
        proofType: 'CLEARED_CHEQUE',
        bankEntryConfirmed: true,
      };
    } else if (nextStatus === 'BOUNCED') {
      payment.chequeBounceReason = cleanText(params.chequeBounceReason);
    }
    payment.statusHistory = [
      ...(payment.statusHistory || []),
      {
        fromStatus: payment.verificationStatus,
        toStatus: payment.verificationStatus,
        action: `CHEQUE_${nextStatus}`,
        actorId: params.actorId,
        actorName: params.actorName || params.actorId,
        actorRole: params.actorRole,
        reason: cleanText(params.chequeBounceReason),
        timestamp: new Date(),
      },
    ];
    await payment.save({ session });

    await logAudit({
      tenantId: payment.tenantId || 'shop',
      action: 'BUYER_PAYMENT_CHEQUE_STATUS',
      userId: params.actorId,
      collection: 'buyerpayments',
      documentId: payment._id,
      before,
      after: payment.toObject(),
      session,
    });
    return payment;
  });
}

/**
 * STAGE 2: Authorized Financial Admin verifies receipt with valid evidence, allocates across one or
 * multiple harvests (or preserves excess/advance cleanly as unallocated), and updates rollups transactionally.
 */
export async function verifyAndAllocateBuyerPayment(params: {
  paymentId: string;
  proofEvidence?: any;
  allocations?: any[];
  verificationNotes?: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(params.paymentId)) {
    throw new ErpError(400, 'INVALID_PAYMENT_ID', 'Invalid payment ID.');
  }

  return withTransaction(async (session) => {
    const payment: any = await BuyerPayment.findById(params.paymentId).session(session);
    if (!payment) throw new ErpError(404, 'PAYMENT_NOT_FOUND', 'Buyer payment not found.');
    if (payment.verificationStatus !== 'PENDING_VERIFICATION') {
      throw new ErpError(
        409,
        'ALREADY_PROCESSED',
        `Payment ${payment.paymentReference} is already ${payment.verificationStatus} (concurrent duplicate verification blocked).`
      );
    }

    // Merge verification evidence updates
    const prevProof = payment.proofEvidence?.toObject ? payment.proofEvidence.toObject() : payment.proofEvidence || {};
    const nextProof = {
      ...prevProof,
      ...(params.proofEvidence || {}),
      proofType: VALID_PROOF_TYPES.has(String(params.proofEvidence?.proofType || prevProof.proofType || '').toUpperCase())
        ? String(params.proofEvidence?.proofType || prevProof.proofType).toUpperCase()
        : prevProof.proofType || 'SCREENSHOT',
    };

    // Enforce Evidence & Cheque Clearance Gate
    if (payment.method === 'CHEQUE') {
      if (payment.chequeClearanceStatus === 'BOUNCED') {
        throw new ErpError(400, 'CHEQUE_BOUNCED', 'A bounced cheque cannot be verified. Reject this payment with reason.');
      }
      if (payment.chequeClearanceStatus !== 'CLEARED') {
        throw new ErpError(400, 'CHEQUE_NOT_CLEARED', 'Cheque must be marked CLEARED before verifying the payment.');
      }
    }

    if (payment.receivingParty === 'KAKATIYA') {
      const validReceiptTypes = new Set(['BANK_STATEMENT', 'CASH_RECEIPT', 'CLEARED_CHEQUE', 'UPI_RECEIPT', 'DIRECT_TRANSFER_SLIP']);
      const isStrongProof = validReceiptTypes.has(nextProof.proofType);
      if (!isStrongProof && nextProof.bankEntryConfirmed !== true) {
        throw new ErpError(
          400,
          'VERIFICATION_EVIDENCE_REQUIRED',
          'A screenshot, promise, or UTR alone cannot confirm receipt. Provide Bank Statement, Cash Receipt, Cleared Cheque, UPI Receipt, or confirm bank entry receipt.'
        );
      }
      if (nextProof.proofType === 'SCREENSHOT' && nextProof.bankEntryConfirmed !== true) {
        throw new ErpError(
          400,
          'VERIFICATION_EVIDENCE_REQUIRED',
          'Screenshot alone is insufficient without bank/cash confirmation (`bankEntryConfirmed: true` or receipt evidence).'
        );
      }
    } else {
      // Direct to Farmer confirmation gate
      const validFarmerTypes = new Set(['FARMER_CONFIRMATION', 'DIRECT_TRANSFER_SLIP', 'BANK_STATEMENT']);
      if (nextProof.farmerConfirmed !== true && !validFarmerTypes.has(nextProof.proofType)) {
        throw new ErpError(
          400,
          'FARMER_CONFIRMATION_REQUIRED',
          'Direct farmer payments require explicit farmer confirmation or verified direct-transfer evidence.'
        );
      }
    }

    const rawAllocs =
      params.allocations !== undefined
        ? params.allocations
        : Array.isArray(payment.requestedAllocations)
          ? payment.requestedAllocations
          : [];

    const allocRes = await resolveAndValidateAllocations({
      rawAllocations: rawAllocs,
      paymentAmountPaise: payment.amountPaise,
      receivingParty: payment.receivingParty,
      payerBuyerId: payment.buyerId ? String(payment.buyerId) : undefined,
      payerMobile: payment.payerMobile,
      payerName: payment.payerName,
      excludePaymentId: String(payment._id),
      allowCommissionPurpose: isFinancialAuthorized(params.actorRole),
      actorId: params.actorId,
      actorName: params.actorName,
      session,
    });

    const before = payment.toObject();
    const allocatedPaise = allocRes.totalAllocatedThisCallPaise;
    const unallocatedPaise = Math.max(0, payment.amountPaise - allocatedPaise);

    payment.proofEvidence = nextProof;
    payment.verificationStatus = 'VERIFIED';
    payment.verifiedBy = params.actorId;
    payment.verifiedByName = params.actorName || params.actorId;
    payment.verifiedAt = new Date();
    payment.allocatedAmountPaise = allocatedPaise;
    payment.allocatedAmount = fromPaise(allocatedPaise);
    payment.unallocatedAmountPaise = unallocatedPaise;
    payment.unallocatedAmount = fromPaise(unallocatedPaise);
    payment.allocations = allocRes.items.map((it, idx) => ({
      ...it,
      allocationEntryId: `BPA-${String(idx + 1).padStart(2, '0')}`,
    }));
    payment.statusHistory = [
      ...(payment.statusHistory || []),
      {
        fromStatus: 'PENDING_VERIFICATION',
        toStatus: 'VERIFIED',
        action: 'VERIFIED',
        actorId: params.actorId,
        actorName: params.actorName || params.actorId,
        actorRole: params.actorRole,
        notes: cleanText(params.verificationNotes) || `Verified ₹${fromPaise(payment.amountPaise)} (Allocated ₹${fromPaise(allocatedPaise)}, Unallocated ₹${fromPaise(unallocatedPaise)})`,
        timestamp: new Date(),
      },
    ];

    await payment.save({ session });

    // Recompute all affected harvests (both old requestedAllocations targets and new verified allocations)
    const oldSettleIds = (before.requestedAllocations || []).map((x: any) => String(x.harvestSettlementId || '')).filter(Boolean);
    const oldDraftIds = (before.requestedAllocations || []).map((x: any) => String(x.harvestDraftId || '')).filter(Boolean);

    await recalculateHarvestPaymentRollups({
      settlementIds: [...new Set([...oldSettleIds, ...allocRes.affectedSettlementIds])],
      draftIds: [...new Set([...oldDraftIds, ...allocRes.affectedDraftIds])],
      session,
    });

    await logAudit({
      tenantId: payment.tenantId || 'shop',
      action: 'BUYER_PAYMENT_VERIFIED',
      userId: params.actorId,
      collection: 'buyerpayments',
      documentId: payment._id,
      before,
      after: payment.toObject(),
      session,
    });

    return payment;
  });
}

/** Allocates remaining `unallocatedAmountPaise` of an already VERIFIED advance/excess payment across harvests. */
export async function allocateVerifiedBuyerPaymentBalance(params: {
  paymentId: string;
  allocations: any[];
  notes?: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(params.paymentId)) {
    throw new ErpError(400, 'INVALID_PAYMENT_ID', 'Invalid payment ID.');
  }
  if (!Array.isArray(params.allocations) || params.allocations.length === 0) {
    throw new ErpError(400, 'ALLOCATIONS_REQUIRED', 'At least one allocation entry is required.');
  }

  return withTransaction(async (session) => {
    const payment: any = await BuyerPayment.findById(params.paymentId).session(session);
    if (!payment) throw new ErpError(404, 'PAYMENT_NOT_FOUND', 'Buyer payment not found.');
    if (payment.verificationStatus !== 'VERIFIED') {
      throw new ErpError(409, 'NOT_VERIFIED', 'Only VERIFIED payments can have unallocated balance allocated.');
    }
    if (Number(payment.unallocatedAmountPaise || 0) <= 0) {
      throw new ErpError(400, 'NO_UNALLOCATED_BALANCE', 'Payment has zero unallocated balance remaining.');
    }

    const activeExisting = (payment.allocations || []).filter((a: any) => a.status === 'ACTIVE');
    const alreadyAllocated = activeExisting.reduce((s: number, a: any) => s + Number(a.allocatedAmountPaise || 0), 0);

    const allocRes = await resolveAndValidateAllocations({
      rawAllocations: params.allocations,
      paymentAmountPaise: payment.amountPaise,
      receivingParty: payment.receivingParty,
      payerBuyerId: payment.buyerId ? String(payment.buyerId) : undefined,
      payerMobile: payment.payerMobile,
      payerName: payment.payerName,
      excludePaymentId: String(payment._id),
      alreadyAllocatedPaise: alreadyAllocated,
      allowCommissionPurpose: isFinancialAuthorized(params.actorRole),
      actorId: params.actorId,
      actorName: params.actorName,
      session,
    });

    const before = payment.toObject();
    const startIdx = (payment.allocations || []).length;
    const appended = allocRes.items.map((it, idx) => ({
      ...it,
      allocationEntryId: `BPA-${String(startIdx + idx + 1).padStart(2, '0')}`,
    }));
    const nextAllocated = alreadyAllocated + allocRes.totalAllocatedThisCallPaise;
    const nextUnallocated = Math.max(0, payment.amountPaise - nextAllocated);

    payment.allocations = [...(payment.allocations || []), ...appended];
    payment.allocatedAmountPaise = nextAllocated;
    payment.allocatedAmount = fromPaise(nextAllocated);
    payment.unallocatedAmountPaise = nextUnallocated;
    payment.unallocatedAmount = fromPaise(nextUnallocated);
    payment.statusHistory = [
      ...(payment.statusHistory || []),
      {
        fromStatus: 'VERIFIED',
        toStatus: 'VERIFIED',
        action: 'ADVANCE_ALLOCATED',
        actorId: params.actorId,
        actorName: params.actorName || params.actorId,
        actorRole: params.actorRole,
        notes: cleanText(params.notes) || `Allocated ₹${fromPaise(allocRes.totalAllocatedThisCallPaise)} from unallocated balance`,
        timestamp: new Date(),
      },
    ];
    await payment.save({ session });

    await recalculateHarvestPaymentRollups({
      settlementIds: allocRes.affectedSettlementIds,
      draftIds: allocRes.affectedDraftIds,
      session,
    });

    await logAudit({
      tenantId: payment.tenantId || 'shop',
      action: 'BUYER_PAYMENT_ALLOCATED',
      userId: params.actorId,
      collection: 'buyerpayments',
      documentId: payment._id,
      before,
      after: payment.toObject(),
      session,
    });

    return payment;
  });
}

/** Rejects a PENDING_VERIFICATION payment with mandatory reason (never hard-deletes). */
export async function rejectBuyerPayment(params: {
  paymentId: string;
  reason: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(params.paymentId)) {
    throw new ErpError(400, 'INVALID_PAYMENT_ID', 'Invalid payment ID.');
  }
  const reason = cleanText(params.reason);
  if (!reason || reason.length < 3) {
    throw new ErpError(400, 'REASON_REQUIRED', 'Mandatory rejection reason is required.');
  }

  return withTransaction(async (session) => {
    const payment: any = await BuyerPayment.findById(params.paymentId).session(session);
    if (!payment) throw new ErpError(404, 'PAYMENT_NOT_FOUND', 'Buyer payment not found.');
    if (payment.verificationStatus !== 'PENDING_VERIFICATION') {
      throw new ErpError(409, 'INVALID_STATUS_TRANSITION', `Only PENDING_VERIFICATION payments can be rejected (current: ${payment.verificationStatus}).`);
    }

    const before = payment.toObject();
    payment.verificationStatus = 'REJECTED';
    payment.rejectedBy = params.actorId;
    payment.rejectedByName = params.actorName || params.actorId;
    payment.rejectedAt = new Date();
    payment.rejectionReason = reason;
    payment.statusHistory = [
      ...(payment.statusHistory || []),
      {
        fromStatus: 'PENDING_VERIFICATION',
        toStatus: 'REJECTED',
        action: 'REJECTED',
        actorId: params.actorId,
        actorName: params.actorName || params.actorId,
        actorRole: params.actorRole,
        reason,
        timestamp: new Date(),
      },
    ];
    await payment.save({ session });

    const sIds = (before.requestedAllocations || []).map((a: any) => String(a.harvestSettlementId || '')).filter(Boolean);
    const dIds = (before.requestedAllocations || []).map((a: any) => String(a.harvestDraftId || '')).filter(Boolean);
    await recalculateHarvestPaymentRollups({ settlementIds: sIds, draftIds: dIds, session });

    await logAudit({
      tenantId: payment.tenantId || 'shop',
      action: 'BUYER_PAYMENT_REJECTED',
      userId: params.actorId,
      collection: 'buyerpayments',
      documentId: payment._id,
      before,
      after: payment.toObject(),
      reason,
      session,
    });

    return payment;
  });
}

/** Auditable reversal of a VERIFIED buyer payment with mandatory reason & complete harvest rollup recalculation. */
export async function reverseBuyerPayment(params: {
  paymentId: string;
  reason: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(params.paymentId)) {
    throw new ErpError(400, 'INVALID_PAYMENT_ID', 'Invalid payment ID.');
  }
  const reason = cleanText(params.reason);
  if (!reason || reason.length < 3) {
    throw new ErpError(400, 'REASON_REQUIRED', 'Mandatory reversal reason is required.');
  }

  return withTransaction(async (session) => {
    const payment: any = await BuyerPayment.findById(params.paymentId).session(session);
    if (!payment) throw new ErpError(404, 'PAYMENT_NOT_FOUND', 'Buyer payment not found.');
    if (payment.verificationStatus !== 'VERIFIED') {
      throw new ErpError(409, 'INVALID_STATUS_TRANSITION', `Only VERIFIED payments can be reversed (current: ${payment.verificationStatus}).`);
    }

    const before = payment.toObject();
    const reversalEntryRef = await nextSequenceNumber('BREV', {
      tenantId: payment.tenantId || 'shop',
      dateScope: 'day',
      session,
    });
    const now = new Date();

    const affectedSettlementIds: string[] = [];
    const affectedDraftIds: string[] = [];

    payment.allocations = (payment.allocations || []).map((a: any) => {
      const obj = a?.toObject ? a.toObject() : { ...a };
      if (obj.harvestSettlementId) affectedSettlementIds.push(String(obj.harvestSettlementId));
      if (obj.harvestDraftId) affectedDraftIds.push(String(obj.harvestDraftId));
      if (obj.status === 'ACTIVE') {
        obj.status = 'REVERSED';
        obj.reversedBy = params.actorId;
        obj.reversedByName = params.actorName || params.actorId;
        obj.reversedAt = now;
        obj.reversalReason = reason;
      }
      return obj;
    });

    payment.verificationStatus = 'REVERSED';
    payment.reversedBy = params.actorId;
    payment.reversedByName = params.actorName || params.actorId;
    payment.reversedAt = now;
    payment.reversalReason = reason;
    payment.reversalEntryRef = reversalEntryRef;
    payment.allocatedAmountPaise = 0;
    payment.allocatedAmount = 0;
    payment.unallocatedAmountPaise = 0;
    payment.unallocatedAmount = 0;
    payment.statusHistory = [
      ...(payment.statusHistory || []),
      {
        fromStatus: 'VERIFIED',
        toStatus: 'REVERSED',
        action: 'REVERSED',
        actorId: params.actorId,
        actorName: params.actorName || params.actorId,
        actorRole: params.actorRole,
        reason,
        notes: `Reversal entry ref ${reversalEntryRef}`,
        timestamp: now,
      },
    ];
    await payment.save({ session });

    await recalculateHarvestPaymentRollups({
      settlementIds: [...new Set(affectedSettlementIds)],
      draftIds: [...new Set(affectedDraftIds)],
      session,
    });

    await logAudit({
      tenantId: payment.tenantId || 'shop',
      action: 'BUYER_PAYMENT_REVERSED',
      userId: params.actorId,
      collection: 'buyerpayments',
      documentId: payment._id,
      before,
      after: payment.toObject(),
      reason,
      session,
    });

    return payment;
  });
}

/** Lists buyer-harvest receivables (each buyer allocation row from approved / active harvests) with overdue metrics. */
export async function listBuyerPaymentReceivables(params: {
  q?: string;
  buyerId?: string;
  farmerId?: string;
  cultureId?: string;
  harvestReference?: string;
  paymentStatus?: string;
  overdueOnly?: boolean;
  arrangement?: string;
  userRole?: string;
}) {
  const financial = isFinancialAuthorized(params.userRole);
  const filter: any = { operationalStatus: { $ne: 'CANCELLED' }, status: { $ne: 'cancelled' } };
  if (params.farmerId && mongoose.Types.ObjectId.isValid(params.farmerId)) filter.farmerId = params.farmerId;
  if (params.cultureId && mongoose.Types.ObjectId.isValid(params.cultureId)) filter.cultureId = params.cultureId;
  if (params.buyerId && mongoose.Types.ObjectId.isValid(params.buyerId)) {
    filter.$or = [{ buyerId: params.buyerId }, { 'buyerAllocations.buyerId': params.buyerId }];
  }

  const settlements = isQueryable(HarvestSettlement)
    ? await HarvestSettlement.find(filter)
        .populate('farmerId', 'name farmerCode phoneNumber')
        .populate('cultureId', 'cultureId cropType status')
        .populate('buyerId', 'buyerCode buyerName companyName mobileNumber location paymentDueDays isActive')
        .populate('buyerAllocations.buyerId', 'buyerCode buyerName companyName mobileNumber location paymentDueDays isActive')
        .sort({ harvestDate: -1, createdAt: -1 })
        .lean()
    : [];

  const todayKey = getIstDateKey();
  const qLower = cleanText(params.q)?.toLowerCase();
  const refFilter = cleanText(params.harvestReference)?.toUpperCase();
  const rows: any[] = [];

  for (const s of settlements as any[]) {
    const harvRef = s.settlementNumber || s.harvestReference || '';
    if (refFilter && !harvRef.toUpperCase().includes(refFilter)) continue;

    const allocs = extractCanonicalBuyerAllocations(s);
    for (const a of allocs) {
      const linkedBId = a.buyerId?._id ? String(a.buyerId._id) : a.buyerId ? String(a.buyerId) : undefined;
      if (params.buyerId && linkedBId !== params.buyerId) continue;
      if (params.arrangement && a.harvestArrangementType !== params.arrangement) continue;

      const grossP = Number(a.grossValuePaise ?? 0);
      const commP = Number(a.buyerCommissionPaise ?? 0);
      const totalOblP = Number(a.totalBuyerObligationPaise ?? grossP + commP);
      const expKakP = Number(a.expectedBuyerPaymentToKakatiyaPaise ?? 0);
      const expFrmP = Number(a.expectedBuyerPaymentToFarmerPaise ?? 0);
      const verKakP = Number(a.verifiedPaidToKakatiyaPaise ?? 0);
      const verFrmP = Number(a.verifiedPaidDirectToFarmerPaise ?? 0);
      const verTotalP = Number(a.verifiedTotalPaidPaise ?? verKakP + verFrmP);
      const pendKakP = Math.max(0, expKakP - verKakP);
      const pendFrmP = Math.max(0, expFrmP - verFrmP);
      const pendTotOblP = Math.max(0, totalOblP - verTotalP);
      const payStatus =
        a.buyerPaymentStatus ||
        (totalOblP > 0 && verTotalP >= totalOblP ? 'PAID' : verTotalP > 0 ? 'PARTIALLY_PAID' : 'UNPAID');

      if (params.paymentStatus && params.paymentStatus !== 'ALL' && payStatus !== params.paymentStatus) continue;

      const dueInfo = computeDueAndOverdueInfo({
        dueDate: a.dueDate,
        buyerPaymentStatus: payStatus,
        pendingTotalObligationPaise: pendTotOblP,
        pendingKakatiyaReceivablePaise: pendKakP,
        todayIstKey: todayKey,
      });
      if (params.overdueOnly && !dueInfo.isOverdue) continue;

      const fObj = s.farmerId && typeof s.farmerId === 'object' ? s.farmerId : null;
      const cObj = s.cultureId && typeof s.cultureId === 'object' ? s.cultureId : null;
      const bName = a.buyerName || a.buyerId?.buyerName || a.externalBuyerName || 'Buyer';
      const bCode = a.buyerCodeSnapshot || a.buyerId?.buyerCode;
      const bMobile = a.buyerPhone || a.externalBuyerMobile || a.buyerId?.mobileNumber;

      if (qLower) {
        const hay = `${harvRef} ${bName} ${bCode || ''} ${bMobile || ''} ${fObj?.name || s.farmerName || ''} ${cObj?.cultureId || ''}`.toLowerCase();
        if (!hay.includes(qLower)) continue;
      }

      rows.push({
        key: `${String(s._id)}::${a.allocationId}`,
        harvestSettlementId: String(s._id),
        harvestDraftId: s.harvestDraftId ? String(s.harvestDraftId) : undefined,
        harvestReference: harvRef,
        settlementType: s.settlementType || 'partial',
        harvestDate: s.actualHarvestDate || s.harvestDate,
        cultureStatus: cObj?.status,
        farmerType: s.farmerType || (fObj || s.farmerId ? 'SHOP_FARMER' : 'OUTSIDE_FARMER'),
        farmerId: fObj?._id ? String(fObj._id) : s.farmerId ? String(s.farmerId) : undefined,
        farmerName: fObj?.name || s.externalFarmerName || s.farmerName,
        farmerCode: fObj?.farmerCode || s.externalFarmerCode,
        ...(s.externalFarmerId ? { externalFarmerId: String(s.externalFarmerId) } : {}),
        ...(s.externalFarmerMobile ? { externalFarmerMobile: s.externalFarmerMobile } : {}),
        ...(s.externalFarmerVillage ? { externalFarmerVillage: s.externalFarmerVillage } : {}),
        cultureId: cObj?._id ? String(cObj._id) : s.cultureId ? String(s.cultureId) : undefined,
        cultureCode: cObj?.cultureId,
        buyerAllocationId: a.allocationId,
        buyerSource: a.buyerSource || (linkedBId ? 'registered_master' : 'external_farmer_buyer'),
        ...(linkedBId ? { buyerId: linkedBId } : {}),
        ...(bCode ? { buyerCode: bCode } : {}),
        buyerName: bName,
        ...(bMobile ? { buyerMobile: bMobile } : {}),
        harvestArrangementType: a.harvestArrangementType,
        paymentArrangement: a.paymentArrangement,
        paymentDueDaysSnapshot: financial ? a.paymentDueDaysSnapshot : undefined,
        dueDate: a.dueDate || null,
        isOverdue: dueInfo.isOverdue,
        overdueDays: dueInfo.overdueDays,
        overdueAmountPaise: financial ? dueInfo.overdueAmountPaise : undefined,
        overdueKakatiyaPaise: financial ? dueInfo.overdueKakatiyaPaise : undefined,
        acceptedWeightKg: a.acceptedWeightKg ?? s.weightKg,
        grossValuePaise: grossP,
        proposedCreditRecoveryPaise: Number(a.proposedCreditRecoveryPaise ?? 0),
        expectedBuyerPaymentToFarmerPaise: expFrmP,
        verifiedPaidToKakatiyaPaise: verKakP,
        verifiedPaidDirectToFarmerPaise: verFrmP,
        verifiedRecoveryEarmarkedPaise: Number(a.verifiedRecoveryEarmarkedPaise ?? 0),
        verifiedTotalPaidPaise: verTotalP,
        pendingVerificationPaise: Number(a.pendingVerificationPaise ?? 0),
        pendingDirectFarmerPaise: pendFrmP,
        buyerPaymentStatus: payStatus,
        ...(financial
          ? {
              buyerCommissionPaise: commP,
              totalBuyerObligationPaise: totalOblP,
              expectedBuyerPaymentToKakatiyaPaise: expKakP,
              verifiedCommissionPaidPaise: Number(a.verifiedCommissionPaidPaise ?? 0),
              pendingKakatiyaReceivablePaise: pendKakP,
              pendingTotalObligationPaise: pendTotOblP,
            }
          : { commissionRestricted: true }),
      });
    }
  }

  return rows;
}

export async function getBuyerPaymentsDashboard(userRole?: string) {
  const financial = isFinancialAuthorized(userRole);
  const [receivables, payments] = await Promise.all([
    listBuyerPaymentReceivables({ userRole: 'owner' }), // compute true DB totals internally, redact before returning
    isQueryable(BuyerPayment) ? BuyerPayment.find({}).lean() : Promise.resolve([]),
  ]);

  let expectedBuyerObligationsPaise = 0;
  let expectedToKakatiyaPaise = 0;
  let expectedDirectFarmerPaise = 0;
  let pendingReceiptsKakatiyaPaise = 0;
  let pendingDirectFarmerPaise = 0;
  let overdueKakatiyaPaise = 0;
  let overdueTotalPaise = 0;
  let unpaidCount = 0;
  let partialCount = 0;
  let paidCount = 0;

  for (const r of receivables) {
    expectedBuyerObligationsPaise += Number(r.totalBuyerObligationPaise || 0);
    expectedToKakatiyaPaise += Number(r.expectedBuyerPaymentToKakatiyaPaise || 0);
    expectedDirectFarmerPaise += Number(r.expectedBuyerPaymentToFarmerPaise || 0);
    pendingReceiptsKakatiyaPaise += Number(r.pendingKakatiyaReceivablePaise || 0);
    pendingDirectFarmerPaise += Number(r.pendingDirectFarmerPaise || 0);
    overdueKakatiyaPaise += Number(r.overdueKakatiyaPaise || 0);
    overdueTotalPaise += Number(r.overdueAmountPaise || 0);
    if (r.buyerPaymentStatus === 'PAID') paidCount += 1;
    else if (r.buyerPaymentStatus === 'PARTIALLY_PAID') partialCount += 1;
    else unpaidCount += 1;
  }

  let verifiedReceiptsKakatiyaPaise = 0;
  let verifiedDirectFarmerPaise = 0;
  let awaitingVerificationPaise = 0;
  let awaitingVerificationCount = 0;
  let unallocatedAdvancesPaise = 0;
  let rejectedCount = 0;
  let reversedCount = 0;

  for (const p of payments as any[]) {
    if (p.verificationStatus === 'VERIFIED') {
      if (p.receivingParty === 'KAKATIYA') {
        verifiedReceiptsKakatiyaPaise += Number(p.amountPaise || 0);
        unallocatedAdvancesPaise += Number(p.unallocatedAmountPaise || 0);
      } else {
        verifiedDirectFarmerPaise += Number(p.amountPaise || 0);
      }
    } else if (p.verificationStatus === 'PENDING_VERIFICATION') {
      awaitingVerificationPaise += Number(p.amountPaise || 0);
      awaitingVerificationCount += 1;
    } else if (p.verificationStatus === 'REJECTED') {
      rejectedCount += 1;
    } else if (p.verificationStatus === 'REVERSED') {
      reversedCount += 1;
    }
  }

  if (!financial) {
    return {
      awaitingVerificationPaise,
      awaitingVerificationCount,
      verifiedDirectFarmerPaise,
      expectedDirectFarmerPaise,
      pendingDirectFarmerPaise,
      rejectedCount,
      reversedCount,
      allocationCounts: { unpaidCount, partialCount, paidCount },
      commissionRestricted: true,
    };
  }

  return {
    expectedBuyerObligationsPaise,
    expectedToKakatiyaPaise,
    verifiedReceiptsKakatiyaPaise,
    pendingReceiptsKakatiyaPaise,
    awaitingVerificationPaise,
    awaitingVerificationCount,
    expectedDirectFarmerPaise,
    verifiedDirectFarmerPaise,
    pendingDirectFarmerPaise,
    overdueKakatiyaPaise,
    overdueTotalPaise,
    unallocatedAdvancesPaise,
    rejectedCount,
    reversedCount,
    allocationCounts: { unpaidCount, partialCount, paidCount },
  };
}

export async function listBuyerPaymentsQuery(params: {
  q?: string;
  buyerId?: string;
  farmerId?: string;
  cultureId?: string;
  harvestReference?: string;
  from?: string;
  to?: string;
  method?: string;
  receivingParty?: string;
  verificationStatus?: string;
  hasUnallocated?: boolean;
  page?: number;
  limit?: number;
  userRole?: string;
}) {
  const filter: any = {};
  if (params.buyerId && mongoose.Types.ObjectId.isValid(params.buyerId)) filter.buyerId = params.buyerId;
  if (params.method && VALID_METHODS.has(String(params.method).toUpperCase())) filter.method = String(params.method).toUpperCase();
  if (params.receivingParty && VALID_PARTIES.has(String(params.receivingParty).toUpperCase())) filter.receivingParty = String(params.receivingParty).toUpperCase();
  if (params.verificationStatus && params.verificationStatus !== 'ALL') filter.verificationStatus = params.verificationStatus;
  if (params.hasUnallocated) {
    filter.verificationStatus = 'VERIFIED';
    filter.unallocatedAmountPaise = { $gt: 0 };
  }
  if (params.farmerId && mongoose.Types.ObjectId.isValid(params.farmerId)) {
    filter.$or = [{ farmerId: params.farmerId }, { 'allocations.farmerId': params.farmerId }, { 'requestedAllocations.farmerId': params.farmerId }];
  }
  if (params.cultureId && mongoose.Types.ObjectId.isValid(params.cultureId)) {
    filter.$and = filter.$and || [];
    filter.$and.push({ $or: [{ 'allocations.cultureId': params.cultureId }, { 'requestedAllocations.cultureId': params.cultureId }] });
  }
  if (params.from || params.to) {
    filter.paymentDate = {};
    if (params.from) filter.paymentDate.$gte = new Date(`${String(params.from).slice(0, 10)}T00:00:00.000Z`);
    if (params.to) filter.paymentDate.$lte = new Date(`${String(params.to).slice(0, 10)}T23:59:59.999Z`);
  }

  let items = isQueryable(BuyerPayment)
    ? await BuyerPayment.find(filter)
        .populate('buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
        .sort({ paymentDate: -1, createdAt: -1 })
        .limit(500)
        .lean()
    : [];

  const qLower = cleanText(params.q)?.toLowerCase();
  const refFilter = cleanText(params.harvestReference)?.toUpperCase();
  if (qLower || refFilter) {
    items = items.filter((p: any) => {
      const refs = [...(p.allocations || []), ...(p.requestedAllocations || [])].map((a: any) => a.harvestReference).join(' ');
      if (refFilter && !refs.toUpperCase().includes(refFilter)) return false;
      if (qLower) {
        const hay = `${p.paymentReference} ${p.payerName} ${p.buyerCodeSnapshot || ''} ${p.payerMobile || ''} ${p.utrReference || ''} ${p.chequeNumber || ''} ${refs}`.toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    });
  }

  const page = Math.max(1, Number(params.page || 1));
  const limit = Math.min(200, Math.max(1, Number(params.limit || 50)));
  const total = items.length;
  const paged = items.slice((page - 1) * limit, page * limit);
  return {
    items: serializeBuyerPayments(paged, params.userRole),
    total,
    page,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}

export async function getBuyerPaymentDetail(paymentId: string, userRole?: string) {
  if (!mongoose.Types.ObjectId.isValid(paymentId)) {
    throw new ErpError(400, 'INVALID_PAYMENT_ID', 'Invalid payment ID.');
  }
  const doc: any = await BuyerPayment.findById(paymentId)
    .populate('buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
    .lean();
  if (!doc) throw new ErpError(404, 'PAYMENT_NOT_FOUND', 'Buyer payment not found.');

  const audits = isQueryable(AuditLog)
    ? await AuditLog.find({ collection: 'buyerpayments', documentId: doc._id }).sort({ createdAt: -1 }).limit(30).lean()
    : [];

  const financial = isFinancialAuthorized(userRole);
  const safeAudits = financial
    ? audits
    : audits.map((a: any) => ({
        ...a,
        ...(a.before && typeof a.before === 'object' ? { before: serializeBuyerPayment(a.before, userRole) } : {}),
        ...(a.after && typeof a.after === 'object' ? { after: serializeBuyerPayment(a.after, userRole) } : {}),
      }));

  return {
    payment: serializeBuyerPayment(doc, userRole),
    audits: safeAudits,
  };
}

/** Buyer profile payment summary + transactions + unallocated advances strictly for one registered buyer. */
export async function getBuyerPaymentProfileSummary(buyerId: string, userRole?: string) {
  const [receivables, paymentRes] = await Promise.all([
    listBuyerPaymentReceivables({ buyerId, userRole }),
    listBuyerPaymentsQuery({ buyerId, limit: 200, userRole }),
  ]);

  const financial = isFinancialAuthorized(userRole);
  const summary: any = {
    harvestCount: receivables.length,
    expectedDirectFarmerPaise: 0,
    verifiedPaidDirectToFarmerPaise: 0,
    pendingDirectFarmerPaise: 0,
    verifiedRecoveryEarmarkedPaise: 0,
    pendingVerificationPaise: 0,
    unallocatedAdvancesPaise: 0,
  };

  if (financial) {
    summary.expectedTotalObligationPaise = 0;
    summary.expectedToKakatiyaPaise = 0;
    summary.verifiedPaidToKakatiyaPaise = 0;
    summary.verifiedCommissionPaidPaise = 0;
    summary.pendingKakatiyaReceivablePaise = 0;
    summary.overdueKakatiyaPaise = 0;
  }

  for (const r of receivables) {
    summary.expectedDirectFarmerPaise += Number(r.expectedBuyerPaymentToFarmerPaise || 0);
    summary.verifiedPaidDirectToFarmerPaise += Number(r.verifiedPaidDirectToFarmerPaise || 0);
    summary.pendingDirectFarmerPaise += Number(r.pendingDirectFarmerPaise || 0);
    summary.verifiedRecoveryEarmarkedPaise += Number(r.verifiedRecoveryEarmarkedPaise || 0);
    summary.pendingVerificationPaise += Number(r.pendingVerificationPaise || 0);
    if (financial) {
      summary.expectedTotalObligationPaise += Number(r.totalBuyerObligationPaise || 0);
      summary.expectedToKakatiyaPaise += Number(r.expectedBuyerPaymentToKakatiyaPaise || 0);
      summary.verifiedPaidToKakatiyaPaise += Number(r.verifiedPaidToKakatiyaPaise || 0);
      summary.verifiedCommissionPaidPaise += Number(r.verifiedCommissionPaidPaise || 0);
      summary.pendingKakatiyaReceivablePaise += Number(r.pendingKakatiyaReceivablePaise || 0);
      summary.overdueKakatiyaPaise += Number(r.overdueKakatiyaPaise || 0);
    }
  }

  for (const p of paymentRes.items) {
    if (p.verificationStatus === 'VERIFIED' && p.receivingParty === 'KAKATIYA') {
      summary.unallocatedAdvancesPaise += Number(p.unallocatedAmountPaise || 0);
    }
  }

  return {
    summary,
    receivables,
    payments: paymentRes.items,
  };
}
