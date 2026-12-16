/**
 * harvestMultiAllocationEngine.ts — Phase 3B Pure Paise Computation & Validation Engine
 *
 * Handles:
 *  - Multi-buyer harvest allocations (Registered Buyer Master + External Buyers)
 *  - Count-wise pricing rows (gross, tare, net, rejected, accepted, paise lineValue)
 *  - Multiple vehicle allocations with buyer/count mapping & weight reconciliation
 *  - Multi-level expenses (HARVEST / BUYER / VEHICLE + SHARED splits) without double counting
 *  - Combined credit recovery caps & confidential Commission/Bank redaction support
 *  - Backward-compatible single-allocation synthesis & per-buyer projection for Buyer History
 */
import mongoose from 'mongoose';
import { Buyer } from '../models/buyer.js';
import { fromPaise, multiplyRatePaiseByQty, toPaise } from '../utils/money.js';
import { isFinancialAuthorized, serializeHarvestSettlement, serializeOperationalHarvest } from '../utils/serializer.js';
import { ErpError } from './erpErrors.js';

export function roundWeight(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function roundCount(n: number): number {
  return Math.round(n * 100) / 100;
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

export interface CountLinePayload {
  lineId?: string;
  countPerKg?: number;
  grossWeightKg?: number;
  tareWeightKg?: number;
  netWeightKg?: number;
  rejectedWeightKg?: number;
  acceptedWeightKg?: number;
  weightKg?: number;
  ratePerKg?: number;
  ratePerKgPaise?: number;
  buyerId?: string;
  notes?: string;
}

export interface SharedSharePayload {
  party: 'FARMER' | 'BUYER' | 'KAKATIYA' | string;
  buyerAllocationId?: string;
  percent?: number;
  amount?: number;
  amountPaise?: number;
}

export interface NormalizedCountLine {
  lineId: string;
  allocationId?: string;
  countPerKg: number;
  grossWeightKg?: number;
  tareWeightKg?: number;
  netWeightKg?: number;
  rejectedWeightKg: number;
  acceptedWeightKg: number;
  ratePerKgPaise: number;
  ratePerKg: number;
  lineValuePaise: number;
  lineValue: number;
  buyerId?: mongoose.Types.ObjectId;
  notes?: string;
}

export function normalizeCountLinesList(params: {
  countLines?: CountLinePayload[];
  allocationId?: string;
  buyerId?: mongoose.Types.ObjectId;
  acceptedWeightKg?: number;
  countPerKg?: number;
  ratePerKg?: number;
  ratePerKgPaise?: number;
  requirePositiveForSubmission?: boolean;
}) {
  const rawLines = Array.isArray(params.countLines)
    ? params.requirePositiveForSubmission
      ? params.countLines
      : params.countLines.filter(
          (row) =>
            row &&
            (Number(row.countPerKg || 0) !== 0 ||
              Number(row.acceptedWeightKg ?? row.weightKg ?? row.netWeightKg ?? row.grossWeightKg ?? 0) !== 0 ||
              Number(row.ratePerKg ?? row.ratePerKgPaise ?? 0) !== 0)
        )
    : [];

  if (rawLines.length > 0) {
    let totalAccepted = 0;
    let totalRejected = 0;
    let grossPaise = 0;
    let weightedCountSum = 0;
    const seenLineIds = new Set<string>();

    const normalized: NormalizedCountLine[] = rawLines.map((row, idx) => {
      const count = Number(row.countPerKg || 0);
      if (!Number.isFinite(count) || count < 0 || (params.requirePositiveForSubmission && count <= 0)) {
        throw new ErpError(400, 'INVALID_COUNT_ROW', `Count row ${idx + 1}: Count per KG must be greater than 0.`);
      }

      const grossWt = row.grossWeightKg != null && row.grossWeightKg !== ('' as any) ? Number(row.grossWeightKg) : undefined;
      const tareWt = row.tareWeightKg != null && row.tareWeightKg !== ('' as any) ? Number(row.tareWeightKg) : undefined;
      const explicitNet = row.netWeightKg != null && row.netWeightKg !== ('' as any) ? Number(row.netWeightKg) : undefined;
      const rejectedWt = row.rejectedWeightKg != null && row.rejectedWeightKg !== ('' as any) ? Number(row.rejectedWeightKg) : 0;
      const explicitAccepted =
        row.acceptedWeightKg ?? row.weightKg;
      const hasExplicitAccepted = explicitAccepted != null && explicitAccepted !== ('' as any);

      for (const [label, v] of [
        ['Gross weight', grossWt],
        ['Tare weight', tareWt],
        ['Net weight', explicitNet],
        ['Rejected weight', rejectedWt],
        ['Accepted weight', hasExplicitAccepted ? Number(explicitAccepted) : undefined],
      ] as Array<[string, number | undefined]>) {
        if (v !== undefined && (!Number.isFinite(v) || v < 0)) {
          throw new ErpError(400, 'INVALID_COUNT_ROW', `Count row ${idx + 1}: ${label} cannot be negative.`);
        }
      }

      let netWt = explicitNet;
      if (grossWt !== undefined && tareWt !== undefined) {
        if (tareWt > grossWt) {
          throw new ErpError(400, 'INCONSISTENT_WEIGHT_CALCULATION', `Count row ${idx + 1}: Tare weight (${tareWt} kg) cannot exceed gross weight (${grossWt} kg).`);
        }
        const derivedNet = roundWeight(grossWt - tareWt);
        if (netWt !== undefined && Math.abs(netWt - derivedNet) > 0.02) {
          throw new ErpError(
            400,
            'INCONSISTENT_WEIGHT_CALCULATION',
            `Count row ${idx + 1}: Net weight (${netWt} kg) must match Gross - Tare (${derivedNet} kg).`
          );
        }
        if (netWt === undefined) netWt = derivedNet;
      }

      let acceptedWt = hasExplicitAccepted ? Number(explicitAccepted) : 0;
      if (!hasExplicitAccepted && netWt !== undefined) {
        if (rejectedWt > netWt) {
          throw new ErpError(400, 'INCONSISTENT_WEIGHT_CALCULATION', `Count row ${idx + 1}: Rejected weight cannot exceed net weight.`);
        }
        acceptedWt = roundWeight(netWt - rejectedWt);
      } else if (netWt !== undefined && netWt > 0) {
        if (Math.abs(roundWeight(acceptedWt + rejectedWt) - netWt) > 0.02) {
          throw new ErpError(
            400,
            'INCONSISTENT_WEIGHT_CALCULATION',
            `Count row ${idx + 1}: Accepted (${acceptedWt} kg) + Rejected (${rejectedWt} kg) must equal Net weight (${netWt} kg).`
          );
        }
      } else if (hasExplicitAccepted && rejectedWt > 0) {
        netWt = roundWeight(acceptedWt + rejectedWt);
      }

      if (params.requirePositiveForSubmission && acceptedWt <= 0) {
        throw new ErpError(400, 'INVALID_COUNT_ROW', `Count row ${idx + 1}: Accepted weight (kg) must be greater than 0.`);
      }

      const ratePaise =
        row.ratePerKgPaise != null ? Math.round(Number(row.ratePerKgPaise)) : toPaise(row.ratePerKg ?? 0);
      if (!Number.isFinite(ratePaise) || ratePaise < 0) {
        throw new ErpError(400, 'INVALID_COUNT_ROW', `Count row ${idx + 1}: Rate per KG cannot be negative.`);
      }
      if (params.requirePositiveForSubmission && ratePaise <= 0) {
        throw new ErpError(400, 'INVALID_COUNT_ROW', `Count row ${idx + 1}: Confirmed rate per KG must be greater than 0.`);
      }

      const baseLineId = cleanText(row.lineId) || `${params.allocationId || 'BAL-01'}-CL-${String(idx + 1).padStart(2, '0')}`;
      let lineId = baseLineId;
      if (seenLineIds.has(lineId)) {
        lineId = `${baseLineId}-${idx + 1}`;
      }
      seenLineIds.add(lineId);

      const lineValuePaise = multiplyRatePaiseByQty(ratePaise, acceptedWt);
      totalAccepted += acceptedWt;
      totalRejected += rejectedWt;
      grossPaise += lineValuePaise;
      if (count > 0 && acceptedWt > 0) weightedCountSum += count * acceptedWt;

      return {
        lineId,
        ...(params.allocationId ? { allocationId: params.allocationId } : {}),
        countPerKg: count > 0 ? roundCount(count) : 0,
        ...(grossWt !== undefined ? { grossWeightKg: roundWeight(grossWt) } : {}),
        ...(tareWt !== undefined ? { tareWeightKg: roundWeight(tareWt) } : {}),
        ...(netWt !== undefined ? { netWeightKg: roundWeight(netWt) } : {}),
        rejectedWeightKg: roundWeight(rejectedWt),
        acceptedWeightKg: roundWeight(acceptedWt),
        ratePerKgPaise: ratePaise,
        ratePerKg: fromPaise(ratePaise),
        lineValuePaise,
        lineValue: fromPaise(lineValuePaise),
        ...(params.buyerId ? { buyerId: params.buyerId } : row.buyerId && mongoose.Types.ObjectId.isValid(String(row.buyerId)) ? { buyerId: new mongoose.Types.ObjectId(String(row.buyerId)) } : {}),
        ...(cleanText(row.notes) ? { notes: cleanText(row.notes) } : {}),
      };
    });

    const acceptedWeightKg = roundWeight(totalAccepted);
    const rejectedWeightKg = roundWeight(totalRejected);
    const avgRatePaise = acceptedWeightKg > 0 ? Math.round(grossPaise / acceptedWeightKg) : 0;
    const avgCount = acceptedWeightKg > 0 && weightedCountSum > 0 ? roundCount(weightedCountSum / acceptedWeightKg) : 0;

    return {
      countLines: normalized,
      acceptedWeightKg,
      rejectedWeightKg,
      countPerKg: avgCount > 0 ? avgCount : undefined,
      confirmedRatePerKgPaise: avgRatePaise,
      confirmedRatePerKg: fromPaise(avgRatePaise),
      grossValuePaise: grossPaise,
      grossValue: fromPaise(grossPaise),
    };
  }

  // Fallback scalar inputs (initial / simple legacy save)
  const rawWeight = params.acceptedWeightKg;
  const wt = rawWeight != null && rawWeight !== ('' as any) ? Number(rawWeight) : 0;
  if (!Number.isFinite(wt) || wt < 0) {
    throw new ErpError(400, 'INVALID_WEIGHT', 'Weight cannot be negative.');
  }
  const ratePaise =
    params.ratePerKgPaise != null
      ? Math.round(Number(params.ratePerKgPaise))
      : params.ratePerKg != null && params.ratePerKg !== ('' as any)
        ? toPaise(params.ratePerKg)
        : 0;
  if (!Number.isFinite(ratePaise) || ratePaise < 0) {
    throw new ErpError(400, 'INVALID_RATE', 'Rate per KG cannot be negative.');
  }
  if (params.requirePositiveForSubmission) {
    if (wt <= 0) throw new ErpError(400, 'ACTUAL_WEIGHT_REQUIRED', 'Actual accepted weight (kg) must be greater than 0 before submission.');
    if (ratePaise <= 0) throw new ErpError(400, 'CONFIRMED_RATE_REQUIRED', 'Confirmed rate per KG must be greater than 0 before submission.');
  }

  const count = params.countPerKg != null && params.countPerKg !== ('' as any) ? Number(params.countPerKg) : undefined;
  const grossValuePaise = multiplyRatePaiseByQty(ratePaise, wt);

  const countLines: NormalizedCountLine[] =
    wt > 0 && count != null && count > 0
      ? [
          {
            lineId: `${params.allocationId || 'BAL-01'}-CL-01`,
            ...(params.allocationId ? { allocationId: params.allocationId } : {}),
            countPerKg: roundCount(count),
            rejectedWeightKg: 0,
            acceptedWeightKg: roundWeight(wt),
            ratePerKgPaise: ratePaise,
            ratePerKg: fromPaise(ratePaise),
            lineValuePaise: grossValuePaise,
            lineValue: fromPaise(grossValuePaise),
            ...(params.buyerId ? { buyerId: params.buyerId } : {}),
          },
        ]
      : [];

  return {
    countLines,
    acceptedWeightKg: roundWeight(wt),
    rejectedWeightKg: 0,
    countPerKg: count != null ? roundCount(count) : undefined,
    confirmedRatePerKgPaise: ratePaise,
    confirmedRatePerKg: fromPaise(ratePaise),
    grossValuePaise,
    grossValue: fromPaise(grossValuePaise),
  };
}

export async function resolveAndNormalizeBuyerAllocations(params: {
  rawAllocations: any[];
  requireCompleteForSubmission: boolean;
  allowCommissionEdit: boolean;
  farmerCreditOutstandingPaise: number;
  existingAllocations?: any[];
  harvestBaseDate?: Date | string;
  actorId: string;
  actorName?: string;
  session?: any;
}) {
  const seenAllocIds = new Set<string>();
  const existingMap = new Map<string, any>();
  for (const ea of params.existingAllocations || []) {
    if (ea?.allocationId) existingMap.set(String(ea.allocationId), ea);
  }

  const normalizedAllocs: any[] = [];
  let totalAcceptedWeightKg = 0;
  let totalRejectedWeightKg = 0;
  let totalGrossValuePaise = 0;
  let totalBuyerCommissionPaise = 0;
  let combinedBuyerObligationPaise = 0;
  let totalProposedCreditRecoveryPaise = 0;
  let totalExpectedBuyerToKakatiyaPaise = 0;
  let totalExpectedBuyerToFarmerPaise = 0;
  let totalExpectedKakatiyaPayoutPaise = 0;
  const allCountLines: NormalizedCountLine[] = [];

  for (let i = 0; i < params.rawAllocations.length; i++) {
    const raw = params.rawAllocations[i] || {};
    let allocId = cleanText(raw.allocationId) || `BAL-${String(i + 1).padStart(2, '0')}`;
    if (seenAllocIds.has(allocId)) {
      allocId = `BAL-${String(i + 1).padStart(2, '0')}-${Date.now().toString().slice(-3)}`;
    }
    seenAllocIds.add(allocId);

    const prev = existingMap.get(allocId);
    const arrangement: 'KAKATIYA_ARRANGED' | 'FARMER_ARRANGED' =
      raw.harvestArrangementType === 'FARMER_ARRANGED' ? 'FARMER_ARRANGED' : 'KAKATIYA_ARRANGED';

    const rawBuyerId = raw.buyerId?._id ? String(raw.buyerId._id) : cleanText(raw.buyerId);
    const bId = raw.buyerId === null ? undefined : rawBuyerId;

    let buyerDoc: any = null;
    if (bId) {
      if (!mongoose.Types.ObjectId.isValid(bId)) {
        throw new ErpError(400, 'INVALID_BUYER_ID', `Buyer allocation ${i + 1}: Invalid buyerId.`);
      }
      buyerDoc = await Buyer.findById(bId).session(params.session).lean();
      if (!buyerDoc) {
        throw new ErpError(404, 'BUYER_NOT_FOUND', `Buyer allocation ${i + 1}: Registered buyer not found.`);
      }
      const prevBId = prev?.buyerId ? String(prev.buyerId?._id || prev.buyerId) : undefined;
      if (bId !== prevBId && buyerDoc.isActive === false) {
        throw new ErpError(422, 'BUYER_INACTIVE', `Inactive buyer "${buyerDoc.buyerName}" cannot be assigned.`);
      }
    }

    const extName = !buyerDoc ? cleanText(raw.externalBuyerName ?? raw.buyerName) : undefined;
    const extMobile = !buyerDoc
      ? cleanOptionalMobile(raw.externalBuyerMobile ?? raw.buyerPhone, `Buyer ${i + 1} mobile`)
      : undefined;
    const extCompany = !buyerDoc ? cleanText(raw.externalBuyerCompany ?? raw.buyerCompanyNameSnapshot) : undefined;
    const extLoc = !buyerDoc ? cleanText(raw.externalBuyerLocation ?? raw.buyerLocationSnapshot) : undefined;

    if (params.requireCompleteForSubmission) {
      if (arrangement === 'KAKATIYA_ARRANGED' && !buyerDoc) {
        throw new ErpError(400, 'BUYER_REQUIRED', `Buyer allocation ${i + 1}: Registered buyer selection is required for Kakatiya-arranged allocation.`);
      }
      if (arrangement === 'FARMER_ARRANGED' && !buyerDoc && !extName) {
        throw new ErpError(400, 'EXTERNAL_BUYER_REQUIRED', `Buyer allocation ${i + 1}: Select a registered buyer or enter external buyer name.`);
      }
    }

    const linesRes = normalizeCountLinesList({
      countLines: raw.countLines,
      allocationId: allocId,
      buyerId: buyerDoc?._id,
      acceptedWeightKg: raw.acceptedWeightKg ?? raw.weightKg,
      countPerKg: raw.countPerKg,
      ratePerKg: raw.ratePerKg,
      ratePerKgPaise: raw.ratePerKgPaise,
      requirePositiveForSubmission: params.requireCompleteForSubmission,
    });

    if (params.requireCompleteForSubmission && linesRes.acceptedWeightKg <= 0) {
      throw new ErpError(400, 'ACTUAL_WEIGHT_REQUIRED', `Buyer allocation ${i + 1}: Accepted weight must be greater than 0.`);
    }

    // Commission logic: optional per buyer; Farmer-arranged ALWAYS defaults to 0% unless finance explicitly authorizes; never deducted from farmer!
    const buyerMasterCommPct =
      arrangement === 'KAKATIYA_ARRANGED' && buyerDoc && buyerDoc.defaultCommissionPercent != null
        ? Math.round(Number(buyerDoc.defaultCommissionPercent) * 100) / 100
        : 0;

    let appliedPct = prev?.appliedCommissionPercent != null && !params.allowCommissionEdit
      ? Number(prev.appliedCommissionPercent)
      : buyerMasterCommPct;
    let commissionApplicable = appliedPct > 0;
    let commissionWaived = Boolean(prev?.commissionWaived);
    let commissionOverridden = Boolean(prev?.commissionOverridden);
    let commissionOverrideReason = prev?.commissionOverrideReason;
    let commissionAuthorizedBy = prev?.commissionAuthorizedBy;
    let commissionAuthorizedByName = prev?.commissionAuthorizedByName;
    let commissionOverriddenAt = prev?.commissionOverriddenAt;

    if (params.allowCommissionEdit) {
      const explicitPctProvided =
        raw.appliedCommissionPercent !== undefined ||
        raw.commissionPercent !== undefined ||
        raw.commissionApplicable !== undefined ||
        raw.commissionWaived !== undefined;

      if (explicitPctProvided) {
        const wantApplicable =
          raw.commissionWaived === true || raw.commissionApplicable === false
            ? false
            : raw.commissionApplicable === true || Number(raw.appliedCommissionPercent ?? raw.commissionPercent ?? 0) > 0;
        const candidatePct = wantApplicable
          ? Math.round(Number(raw.appliedCommissionPercent ?? raw.commissionPercent ?? buyerMasterCommPct) * 100) / 100
          : 0;
        if (!Number.isFinite(candidatePct) || candidatePct < 0 || candidatePct > 100) {
          throw new ErpError(400, 'INVALID_COMMISSION_PERCENT', `Buyer allocation ${i + 1}: Commission percent must be between 0 and 100.`);
        }
        appliedPct = candidatePct;
        commissionApplicable = appliedPct > 0;
        commissionWaived = buyerMasterCommPct > 0 && appliedPct === 0;
        commissionOverridden = buyerMasterCommPct !== appliedPct;

        if (buyerMasterCommPct > 0 && appliedPct !== buyerMasterCommPct) {
          const reason = cleanText(raw.commissionOverrideReason);
          if (!reason) {
            throw new ErpError(
              400,
              'COMMISSION_OVERRIDE_REASON_REQUIRED',
              `Buyer allocation ${i + 1}: Changing default ${buyerMasterCommPct}% commission requires a waiver/override reason.`
            );
          }
          commissionOverrideReason = reason;
          commissionAuthorizedBy = params.actorId;
          commissionAuthorizedByName = params.actorName || params.actorId;
          commissionOverriddenAt = new Date();
        } else {
          commissionOverrideReason = cleanText(raw.commissionOverrideReason) || undefined;
        }
      }
    }

    const buyerCommissionPaise = appliedPct > 0 ? Math.round((linesRes.grossValuePaise * appliedPct) / 100) : 0;
    const totalBuyerObligationPaise = linesRes.grossValuePaise + buyerCommissionPaise;

    const paymentArrangement: 'FULL_VIA_KAKATIYA' | 'CREDIT_RECOVERY_ONLY' | 'DIRECT_TO_FARMER' =
      ['FULL_VIA_KAKATIYA', 'CREDIT_RECOVERY_ONLY', 'DIRECT_TO_FARMER'].includes(raw.paymentArrangement)
        ? raw.paymentArrangement
        : arrangement === 'FARMER_ARRANGED'
          ? 'DIRECT_TO_FARMER'
          : 'FULL_VIA_KAKATIYA';

    const rawRecPaise =
      raw.proposedCreditRecoveryPaise != null
        ? Math.round(Number(raw.proposedCreditRecoveryPaise))
        : raw.proposedCreditRecovery != null
          ? toPaise(raw.proposedCreditRecovery)
          : 0;
    if (!Number.isFinite(rawRecPaise) || rawRecPaise < 0) {
      throw new ErpError(400, 'INVALID_RECOVERY_AMOUNT', `Buyer allocation ${i + 1}: Proposed credit recovery cannot be negative.`);
    }
    const allocRecoveryPaise =
      paymentArrangement === 'DIRECT_TO_FARMER' ? 0 : Math.min(rawRecPaise, linesRes.grossValuePaise);

    let expBuyerToKakatiya = 0;
    let expBuyerToFarmer = 0;
    let expKakatiyaPayout = 0;
    if (paymentArrangement === 'FULL_VIA_KAKATIYA') {
      expBuyerToKakatiya = totalBuyerObligationPaise;
      expKakatiyaPayout = Math.max(0, linesRes.grossValuePaise - allocRecoveryPaise);
    } else if (paymentArrangement === 'CREDIT_RECOVERY_ONLY') {
      expBuyerToKakatiya = allocRecoveryPaise + buyerCommissionPaise;
      expBuyerToFarmer = Math.max(0, linesRes.grossValuePaise - allocRecoveryPaise);
    } else {
      expBuyerToKakatiya = buyerCommissionPaise;
      expBuyerToFarmer = linesRes.grossValuePaise;
    }

    const buyerSource: 'registered_master' | 'external_farmer_buyer' | 'legacy_manual' = buyerDoc
      ? 'registered_master'
      : arrangement === 'FARMER_ARRANGED'
        ? 'external_farmer_buyer'
        : 'legacy_manual';

    const paymentDueDaysSnapshot =
      prev?.paymentDueDaysSnapshot != null
        ? Number(prev.paymentDueDaysSnapshot)
        : buyerDoc?.paymentDueDays != null
          ? Number(buyerDoc.paymentDueDays)
          : raw.paymentDueDaysSnapshot != null
            ? Number(raw.paymentDueDaysSnapshot)
            : undefined;
    const baseAnchorMs = params.harvestBaseDate && !Number.isNaN(new Date(params.harvestBaseDate).getTime())
      ? new Date(params.harvestBaseDate).getTime()
      : Date.now();
    const dueDate =
      raw.dueDate
        ? new Date(raw.dueDate)
        : prev?.dueDate
          ? new Date(prev.dueDate)
          : paymentDueDaysSnapshot != null
            ? new Date(baseAnchorMs + Math.max(0, paymentDueDaysSnapshot) * 86_400_000)
            : undefined;

    const verifiedPaidToKakatiyaPaise = Number(prev?.verifiedPaidToKakatiyaPaise ?? 0);
    const verifiedPaidDirectToFarmerPaise = Number(prev?.verifiedPaidDirectToFarmerPaise ?? 0);
    const verifiedCommissionPaidPaise = Number(prev?.verifiedCommissionPaidPaise ?? 0);
    const verifiedRecoveryEarmarkedPaise = Number(prev?.verifiedRecoveryEarmarkedPaise ?? 0);
    const verifiedTotalPaidPaise = Number(prev?.verifiedTotalPaidPaise ?? 0);
    const pendingVerificationPaise = Number(prev?.pendingVerificationPaise ?? 0);
    const pendingKakatiyaReceivablePaise = Math.max(0, expBuyerToKakatiya - verifiedPaidToKakatiyaPaise);
    const pendingDirectFarmerPaise = Math.max(0, expBuyerToFarmer - verifiedPaidDirectToFarmerPaise);
    const pendingTotalObligationPaise = Math.max(0, totalBuyerObligationPaise - verifiedTotalPaidPaise);
    const buyerPaymentStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' =
      verifiedTotalPaidPaise >= totalBuyerObligationPaise && totalBuyerObligationPaise > 0
        ? 'PAID'
        : verifiedTotalPaidPaise > 0
          ? 'PARTIALLY_PAID'
          : 'UNPAID';

    const allocObj = {
      allocationId: allocId,
      harvestArrangementType: arrangement,
      buyerSource,
      ...(buyerDoc ? { buyerId: buyerDoc._id } : {}),
      ...(buyerDoc?.buyerCode ? { buyerCodeSnapshot: buyerDoc.buyerCode } : {}),
      ...(buyerDoc ? { buyerName: buyerDoc.buyerName } : extName ? { buyerName: extName } : {}),
      ...(buyerDoc ? { buyerPhone: buyerDoc.mobileNumber } : extMobile ? { buyerPhone: extMobile } : {}),
      ...(buyerDoc ? { buyerCompanyNameSnapshot: buyerDoc.companyName } : extCompany ? { buyerCompanyNameSnapshot: extCompany } : {}),
      ...(buyerDoc ? { buyerLocationSnapshot: buyerDoc.location } : extLoc ? { buyerLocationSnapshot: extLoc } : {}),
      ...(buyerDoc ? {} : {
        externalBuyerName: extName,
        externalBuyerMobile: extMobile,
        externalBuyerCompany: extCompany,
        externalBuyerLocation: extLoc,
      }),
      countLines: linesRes.countLines,
      acceptedWeightKg: linesRes.acceptedWeightKg,
      rejectedWeightKg: linesRes.rejectedWeightKg,
      grossValuePaise: linesRes.grossValuePaise,
      grossValue: linesRes.grossValue,
      commissionApplicable,
      commissionWaived,
      defaultCommissionPercentSnapshot: buyerMasterCommPct,
      appliedCommissionPercent: appliedPct,
      commissionOverridden,
      ...(commissionOverrideReason ? { commissionOverrideReason } : {}),
      ...(commissionAuthorizedBy ? { commissionAuthorizedBy } : {}),
      ...(commissionAuthorizedByName ? { commissionAuthorizedByName } : {}),
      ...(commissionOverriddenAt ? { commissionOverriddenAt } : {}),
      ...(paymentDueDaysSnapshot != null ? { paymentDueDaysSnapshot } : {}),
      ...(dueDate && !Number.isNaN(dueDate.getTime()) ? { dueDate } : {}),
      buyerCommissionPaise,
      buyerCommission: fromPaise(buyerCommissionPaise),
      totalBuyerObligationPaise,
      totalBuyerObligation: fromPaise(totalBuyerObligationPaise),
      paymentArrangement,
      proposedCreditRecoveryPaise: allocRecoveryPaise,
      expectedBuyerPaymentToKakatiyaPaise: expBuyerToKakatiya,
      expectedBuyerPaymentToFarmerPaise: expBuyerToFarmer,
      expectedKakatiyaPayoutToFarmerPaise: expKakatiyaPayout,
      verifiedPaidToKakatiyaPaise,
      verifiedPaidDirectToFarmerPaise,
      verifiedCommissionPaidPaise,
      verifiedRecoveryEarmarkedPaise,
      verifiedTotalPaidPaise,
      pendingVerificationPaise,
      pendingKakatiyaReceivablePaise,
      pendingDirectFarmerPaise,
      pendingTotalObligationPaise,
      buyerPaymentStatus,
      ...(prev?.lastPaymentVerifiedAt ? { lastPaymentVerifiedAt: prev.lastPaymentVerifiedAt } : {}),
      assignedVehicleIds: Array.isArray(raw.assignedVehicleIds) ? raw.assignedVehicleIds.map(String) : [],
      supportingDocuments: Array.isArray(raw.supportingDocuments) ? raw.supportingDocuments : [],
      ...(cleanText(raw.notes) ? { notes: cleanText(raw.notes) } : {}),
    };

    normalizedAllocs.push(allocObj);
    allCountLines.push(...linesRes.countLines);
    totalAcceptedWeightKg += linesRes.acceptedWeightKg;
    totalRejectedWeightKg += linesRes.rejectedWeightKg;
    totalGrossValuePaise += linesRes.grossValuePaise;
    totalBuyerCommissionPaise += buyerCommissionPaise;
    combinedBuyerObligationPaise += totalBuyerObligationPaise;
    totalProposedCreditRecoveryPaise += allocRecoveryPaise;
    totalExpectedBuyerToKakatiyaPaise += expBuyerToKakatiya;
    totalExpectedBuyerToFarmerPaise += expBuyerToFarmer;
    totalExpectedKakatiyaPayoutPaise += expKakatiyaPayout;
  }

  // Enforce aggregate proposed credit recovery cap across all buyers!
  const maxEligibleRecoveryPaise = Math.min(Math.max(0, params.farmerCreditOutstandingPaise), totalGrossValuePaise);
  if (totalProposedCreditRecoveryPaise > maxEligibleRecoveryPaise) {
    throw new ErpError(
      400,
      'CREDIT_RECOVERY_EXCEEDS_ELIGIBLE',
      `Combined proposed credit recovery (₹${fromPaise(totalProposedCreditRecoveryPaise)}) across all buyers cannot exceed eligible outstanding credit / gross harvest value (₹${fromPaise(maxEligibleRecoveryPaise)}).`
    );
  }

  totalAcceptedWeightKg = roundWeight(totalAcceptedWeightKg);
  totalRejectedWeightKg = roundWeight(totalRejectedWeightKg);
  const avgRatePaise = totalAcceptedWeightKg > 0 ? Math.round(totalGrossValuePaise / totalAcceptedWeightKg) : 0;
  let wCountSum = 0;
  for (const cl of allCountLines) {
    if (cl.countPerKg > 0 && cl.acceptedWeightKg > 0) wCountSum += cl.countPerKg * cl.acceptedWeightKg;
  }
  const avgCount = totalAcceptedWeightKg > 0 && wCountSum > 0 ? roundCount(wCountSum / totalAcceptedWeightKg) : 0;

  return {
    buyerAllocations: normalizedAllocs,
    allCountLines,
    totalAcceptedWeightKg,
    totalRejectedWeightKg,
    avgCount: avgCount > 0 ? avgCount : undefined,
    avgRatePaise,
    totalGrossValuePaise,
    totalBuyerCommissionPaise,
    combinedBuyerObligationPaise,
    totalProposedCreditRecoveryPaise,
    totalExpectedBuyerToKakatiyaPaise,
    totalExpectedBuyerToFarmerPaise,
    totalExpectedKakatiyaPayoutPaise,
  };
}

export function normalizeSharedAllocations(params: {
  totalAmountPaise: number;
  rawShares: unknown;
  validAllocationIds?: Set<string>;
  contextLabel: string;
}) {
  if (!Array.isArray(params.rawShares) || params.rawShares.length === 0) {
    throw new ErpError(400, 'INVALID_SHARED_EXPENSE', `${params.contextLabel}: SHARED expenses require explicit party allocations.`);
  }
  const validParties = new Set(['FARMER', 'BUYER', 'KAKATIYA']);
  const shares = params.rawShares.map((s: any, idx: number) => {
    const party = String(s?.party || '').toUpperCase();
    if (!validParties.has(party)) {
      throw new ErpError(400, 'INVALID_SHARED_EXPENSE', `${params.contextLabel} share ${idx + 1}: Party must be FARMER, BUYER, or KAKATIYA.`);
    }
    const buyerAllocationId = cleanText(s?.buyerAllocationId);
    if (buyerAllocationId && params.validAllocationIds && params.validAllocationIds.size > 0 && !params.validAllocationIds.has(buyerAllocationId)) {
      throw new ErpError(400, 'INVALID_SHARED_EXPENSE', `${params.contextLabel} share ${idx + 1}: Unknown buyerAllocationId ${buyerAllocationId}.`);
    }
    const pct = s?.percent != null && s.percent !== '' ? Number(s.percent) : undefined;
    const amtPaise =
      s?.amountPaise != null
        ? Math.round(Number(s.amountPaise))
        : s?.amount != null && s.amount !== ''
          ? toPaise(s.amount)
          : undefined;

    if (pct !== undefined && (!Number.isFinite(pct) || pct < 0 || pct > 100)) {
      throw new ErpError(400, 'INVALID_SHARED_EXPENSE', `${params.contextLabel} share ${idx + 1}: Percent must be 0–100.`);
    }
    if (amtPaise !== undefined && (!Number.isFinite(amtPaise) || amtPaise < 0)) {
      throw new ErpError(400, 'INVALID_SHARED_EXPENSE', `${params.contextLabel} share ${idx + 1}: Amount cannot be negative.`);
    }
    return { party, buyerAllocationId, pct, amtPaise };
  });

  const allHaveAmounts = shares.every((s) => s.amtPaise !== undefined);
  const allHavePercents = shares.every((s) => s.pct !== undefined);

  if (allHaveAmounts) {
    const sum = shares.reduce((acc, s) => acc + (s.amtPaise || 0), 0);
    if (Math.abs(sum - params.totalAmountPaise) > 1) {
      throw new ErpError(
        400,
        'INVALID_SHARED_EXPENSE',
        `${params.contextLabel}: Shared split amounts (₹${fromPaise(sum)}) must match total expense (₹${fromPaise(params.totalAmountPaise)}).`
      );
    }
    return shares.map((s) => ({
      party: s.party,
      ...(s.buyerAllocationId ? { buyerAllocationId: s.buyerAllocationId } : {}),
      ...(s.pct !== undefined ? { percent: s.pct } : {}),
      amountPaise: s.amtPaise!,
      amount: fromPaise(s.amtPaise!),
    }));
  }

  if (allHavePercents) {
    const pctSum = Math.round(shares.reduce((acc, s) => acc + (s.pct || 0), 0) * 100) / 100;
    if (Math.abs(pctSum - 100) > 0.05) {
      throw new ErpError(400, 'INVALID_SHARED_EXPENSE', `${params.contextLabel}: Shared percentages must sum to 100% (got ${pctSum}%).`);
    }
    let allocatedPaise = 0;
    return shares.map((s, idx) => {
      const sharePaise =
        idx === shares.length - 1
          ? Math.max(0, params.totalAmountPaise - allocatedPaise)
          : Math.round((params.totalAmountPaise * (s.pct || 0)) / 100);
      allocatedPaise += sharePaise;
      return {
        party: s.party,
        ...(s.buyerAllocationId ? { buyerAllocationId: s.buyerAllocationId } : {}),
        percent: s.pct!,
        amountPaise: sharePaise,
        amount: fromPaise(sharePaise),
      };
    });
  }

  throw new ErpError(400, 'INVALID_SHARED_EXPENSE', `${params.contextLabel}: Specify either explicit amounts or percentages summing to 100% for SHARED expenses.`);
}

export function normalizeVehicleAllocationsAndReconcile(params: {
  rawVehicles: any[];
  buyerAllocations: any[];
  totalAcceptedWeightKg: number;
  totalRejectedWeightKg: number;
}) {
  const validAllocMap = new Map<string, any>();
  const lineToAllocMap = new Map<string, { allocationId: string; acceptedWeightKg: number }>();
  for (const a of params.buyerAllocations) {
    validAllocMap.set(a.allocationId, a);
    a.assignedVehicleIds = [];
    for (const cl of a.countLines || []) {
      if (cl.lineId) {
        lineToAllocMap.set(cl.lineId, { allocationId: a.allocationId, acceptedWeightKg: Number(cl.acceptedWeightKg || 0) });
      }
    }
  }

  const seenVehicleIds = new Set<string>();
  const allocWeightTracker = new Map<string, number>();
  const lineWeightTracker = new Map<string, number>();
  const validParties = new Set(['FARMER', 'BUYER', 'KAKATIYA', 'SHARED']);
  let totalVehicleAllocatedWeightKg = 0;
  let anyExplicitVehicleWeights = false;

  const normalizedVehicles = (params.rawVehicles || [])
    .filter((v) => v && (cleanText(v.vehicleNumber) || cleanText(v.driverName) || (v.buyerAllocations && v.buyerAllocations.length > 0)))
    .map((v: any, idx: number) => {
      const vehNo = cleanText(v.vehicleNumber)?.toUpperCase();
      if (!vehNo) {
        throw new ErpError(400, 'VEHICLE_NUMBER_REQUIRED', `Vehicle ${idx + 1}: Vehicle registration number is required.`);
      }
      let vehId = cleanText(v.vehicleAllocationId) || `VEH-${String(idx + 1).padStart(2, '0')}`;
      if (seenVehicleIds.has(vehId)) {
        vehId = `VEH-${String(idx + 1).padStart(2, '0')}-${idx}`;
      }
      seenVehicleIds.add(vehId);

      const ownership = String(v.vehicleOwnership || 'HIRED').toUpperCase() === 'OWN' ? 'OWN' : 'HIRED';
      const freightPaise =
        v.freightChargesPaise != null
          ? Math.round(Number(v.freightChargesPaise))
          : v.freightCharges != null && v.freightCharges !== ''
            ? toPaise(v.freightCharges)
            : 0;
      if (!Number.isFinite(freightPaise) || freightPaise < 0) {
        throw new ErpError(400, 'INVALID_VEHICLE_FREIGHT', `Vehicle ${vehNo}: Freight charges cannot be negative.`);
      }

      const expParty = String(v.expenseResponsibleParty || 'KAKATIYA').toUpperCase();
      if (!validParties.has(expParty)) {
        throw new ErpError(400, 'INVALID_EXPENSE_PARTY', `Vehicle ${vehNo}: Invalid expenseResponsibleParty.`);
      }
      const sharedAllocations =
        expParty === 'SHARED' && freightPaise > 0
          ? normalizeSharedAllocations({
              totalAmountPaise: freightPaise,
              rawShares: v.sharedAllocations,
              validAllocationIds: new Set(validAllocMap.keys()),
              contextLabel: `Vehicle ${vehNo} freight`,
            })
          : [];

      const rawItems = Array.isArray(v.buyerAllocations) ? v.buyerAllocations : [];
      const seenPairInVeh = new Set<string>();
      let vehWeightSum = 0;

      const items = rawItems.map((it: any, itIdx: number) => {
        const allocationId = cleanText(it?.allocationId);
        if (!allocationId || !validAllocMap.has(allocationId)) {
          throw new ErpError(400, 'UNKNOWN_BUYER_ALLOCATION', `Vehicle ${vehNo} allocation ${itIdx + 1}: References unknown buyer allocation.`);
        }
        const wt = Number(it?.allocatedWeightKg ?? 0);
        if (!Number.isFinite(wt) || wt < 0) {
          throw new ErpError(400, 'INVALID_VEHICLE_WEIGHT', `Vehicle ${vehNo}: Allocated weight cannot be negative.`);
        }
        const countLineIds = Array.isArray(it?.countLineIds) ? it.countLineIds.map(String).filter(Boolean) : [];
        for (const clId of countLineIds) {
          const meta = lineToAllocMap.get(clId);
          if (!meta || meta.allocationId !== allocationId) {
            throw new ErpError(400, 'UNKNOWN_COUNT_LINE', `Vehicle ${vehNo}: Count line "${clId}" does not belong to buyer allocation ${allocationId}.`);
          }
          const dupKey = `${allocationId}::${clId}`;
          if (seenPairInVeh.has(dupKey)) {
            throw new ErpError(400, 'DUPLICATE_VEHICLE_ALLOCATION_LINE', `Vehicle ${vehNo}: Duplicate count line "${clId}" on same buyer allocation.`);
          }
          seenPairInVeh.add(dupKey);
          if (countLineIds.length === 1 && wt > 0) {
            const nextLineWt = roundWeight((lineWeightTracker.get(clId) || 0) + wt);
            if (nextLineWt > meta.acceptedWeightKg + 0.01) {
              throw new ErpError(
                400,
                'WEIGHT_RECONCILIATION_EXCEEDED',
                `Vehicle allocation weight (${nextLineWt} kg) exceeds count line accepted weight (${meta.acceptedWeightKg} kg).`
              );
            }
            lineWeightTracker.set(clId, nextLineWt);
          }
        }

        if (wt > 0) {
          anyExplicitVehicleWeights = true;
          const buyerAlloc = validAllocMap.get(allocationId);
          const nextBuyerWt = roundWeight((allocWeightTracker.get(allocationId) || 0) + wt);
          if (buyerAlloc && buyerAlloc.acceptedWeightKg > 0 && nextBuyerWt > buyerAlloc.acceptedWeightKg + 0.01) {
            throw new ErpError(
              400,
              'WEIGHT_RECONCILIATION_EXCEEDED',
              `Allocated vehicle weight for ${buyerAlloc.buyerName} (${nextBuyerWt} kg) exceeds accepted buyer weight (${buyerAlloc.acceptedWeightKg} kg).`
            );
          }
          allocWeightTracker.set(allocationId, nextBuyerWt);
          if (!buyerAlloc.assignedVehicleIds.includes(vehId)) {
            buyerAlloc.assignedVehicleIds.push(vehId);
          }
        } else {
          const buyerAlloc = validAllocMap.get(allocationId);
          if (buyerAlloc && !buyerAlloc.assignedVehicleIds.includes(vehId)) {
            buyerAlloc.assignedVehicleIds.push(vehId);
          }
        }

        vehWeightSum += wt;
        return {
          allocationId,
          buyerName: validAllocMap.get(allocationId)?.buyerName || cleanText(it?.buyerName),
          countLineIds,
          allocatedWeightKg: roundWeight(wt),
          ...(cleanText(it?.notes) ? { notes: cleanText(it.notes) } : {}),
        };
      });

      const explicitVehWt = v.allocatedWeightKg != null && v.allocatedWeightKg !== '' ? Number(v.allocatedWeightKg) : undefined;
      if (explicitVehWt !== undefined && items.length > 0 && Math.abs(explicitVehWt - vehWeightSum) > 0.02) {
        throw new ErpError(400, 'WEIGHT_RECONCILIATION_EXCEEDED', `Vehicle ${vehNo}: Total allocated weight must match sum of buyer/batch allocations.`);
      }
      const allocatedWeightKg = roundWeight(items.length > 0 ? vehWeightSum : Math.max(0, explicitVehWt ?? 0));
      if (items.length === 0 && allocatedWeightKg > 0) anyExplicitVehicleWeights = true;
      totalVehicleAllocatedWeightKg = roundWeight(totalVehicleAllocatedWeightKg + allocatedWeightKg);

      if (params.totalAcceptedWeightKg > 0 && totalVehicleAllocatedWeightKg > params.totalAcceptedWeightKg + 0.01) {
        throw new ErpError(
          400,
          'WEIGHT_RECONCILIATION_EXCEEDED',
          `Combined vehicle weight (${totalVehicleAllocatedWeightKg} kg) cannot exceed total accepted harvest weight (${params.totalAcceptedWeightKg} kg).`
        );
      }

      return {
        vehicleAllocationId: vehId,
        vehicleNumber: vehNo,
        ...(cleanText(v.driverName) ? { driverName: cleanText(v.driverName) } : {}),
        ...(v.driverPhone ? { driverPhone: cleanOptionalMobile(v.driverPhone, `Vehicle ${vehNo} driver mobile`) } : {}),
        ...(cleanText(v.transporterName) ? { transporterName: cleanText(v.transporterName) } : {}),
        vehicleOwnership: ownership,
        ...(cleanText(v.loadingLocation) ? { loadingLocation: cleanText(v.loadingLocation) } : {}),
        ...(cleanText(v.deliveryDestination) ? { deliveryDestination: cleanText(v.deliveryDestination) } : {}),
        ...(v.dispatchTime ? { dispatchTime: new Date(v.dispatchTime) } : {}),
        ...(v.deliveryTime ? { deliveryTime: new Date(v.deliveryTime) } : {}),
        buyerAllocations: items,
        allocatedWeightKg,
        freightChargesPaise: freightPaise,
        freightCharges: fromPaise(freightPaise),
        expenseResponsibleParty: expParty,
        sharedAllocations,
        supportingDocuments: Array.isArray(v.supportingDocuments) ? v.supportingDocuments : [],
        ...(cleanText(v.notes) ? { notes: cleanText(v.notes) } : {}),
      };
    });

  const weightReconciliation = {
    totalAcceptedWeightKg: roundWeight(params.totalAcceptedWeightKg),
    totalRejectedWeightKg: roundWeight(params.totalRejectedWeightKg),
    totalVehicleAllocatedWeightKg: roundWeight(totalVehicleAllocatedWeightKg),
    unallocatedVehicleWeightKg: roundWeight(Math.max(0, params.totalAcceptedWeightKg - totalVehicleAllocatedWeightKg)),
    reconciled: anyExplicitVehicleWeights
      ? Math.abs(params.totalAcceptedWeightKg - totalVehicleAllocatedWeightKg) <= 0.01
      : true,
  };

  return { vehicleAllocations: normalizedVehicles, weightReconciliation };
}

export function normalizeMultiLevelExpenses(params: {
  rawExpenses: unknown;
  vehicleAllocations: any[];
  buyerAllocations: any[];
  actorId: string;
}) {
  const validCategories = new Set(['transport', 'ice', 'labour', 'crates', 'loading', 'loading_unloading', 'other']);
  const validParties = new Set(['KAKATIYA', 'FARMER', 'BUYER', 'SHARED']);
  const validAllocIds = new Set((params.buyerAllocations || []).map((b) => String(b.allocationId)));
  const validVehIds = new Set((params.vehicleAllocations || []).map((v) => String(v.vehicleAllocationId)));

  let farmerBorneExpensesPaise = 0;
  let buyerBorneExpensesPaise = 0;
  let kakatiyaBorneExpensesPaise = 0;

  const accumulateParty = (party: string, amountPaise: number, shares: any[] = []) => {
    if (party === 'FARMER') farmerBorneExpensesPaise += amountPaise;
    else if (party === 'BUYER') buyerBorneExpensesPaise += amountPaise;
    else if (party === 'KAKATIYA') kakatiyaBorneExpensesPaise += amountPaise;
    else if (party === 'SHARED') {
      for (const s of shares) {
        if (s.party === 'FARMER') farmerBorneExpensesPaise += Number(s.amountPaise || 0);
        else if (s.party === 'BUYER') buyerBorneExpensesPaise += Number(s.amountPaise || 0);
        else kakatiyaBorneExpensesPaise += Number(s.amountPaise || 0);
      }
    }
  };

  const list = (Array.isArray(params.rawExpenses) ? params.rawExpenses : [])
    .filter((e) => e && (cleanText(e.description) || Number(e.amount ?? e.amountPaise ?? 0) > 0))
    .map((e: any, idx: number) => {
      const desc = cleanText(e.description) || `Expense #${idx + 1}`;
      const amtPaise = e.amountPaise != null ? Math.round(Number(e.amountPaise)) : toPaise(e.amount ?? 0);
      if (!Number.isFinite(amtPaise) || amtPaise < 0) {
        throw new ErpError(400, 'INVALID_EXPENSE', `Expense "${desc}": amount cannot be negative.`);
      }
      const rawScope = String(e.scope || 'HARVEST').toUpperCase();
      const scope: 'HARVEST' | 'BUYER' | 'VEHICLE' =
        rawScope === 'BUYER' || rawScope === 'VEHICLE' ? rawScope : 'HARVEST';
      const scopeId = cleanText(e.scopeId);
      if (scope === 'BUYER' && scopeId && !validAllocIds.has(scopeId)) {
        throw new ErpError(400, 'INVALID_EXPENSE_SCOPE', `Expense "${desc}": Unknown buyer allocation "${scopeId}".`);
      }
      if (scope === 'VEHICLE' && scopeId && !validVehIds.has(scopeId)) {
        throw new ErpError(400, 'INVALID_EXPENSE_SCOPE', `Expense "${desc}": Unknown vehicle allocation "${scopeId}".`);
      }

      const rawCat = String(e.category || 'other').toLowerCase();
      const cat = validCategories.has(rawCat) ? rawCat : 'other';
      const party = String(e.responsibleParty || 'KAKATIYA').toUpperCase();
      if (!validParties.has(party)) {
        throw new ErpError(400, 'INVALID_EXPENSE_PARTY', `Expense responsibleParty must be KAKATIYA, FARMER, BUYER, or SHARED.`);
      }
      const sharedAllocations =
        party === 'SHARED' && amtPaise > 0
          ? normalizeSharedAllocations({
              totalAmountPaise: amtPaise,
              rawShares: e.sharedAllocations,
              validAllocationIds: validAllocIds,
              contextLabel: `Expense "${desc}"`,
            })
          : [];

      accumulateParty(party, amtPaise, sharedAllocations);

      return {
        expenseId: cleanText(e.expenseId) || `EXP-${String(idx + 1).padStart(2, '0')}`,
        scope,
        ...(scopeId ? { scopeId } : {}),
        description: desc,
        category: cat,
        amountPaise: amtPaise,
        amount: fromPaise(amtPaise),
        responsibleParty: party,
        sharedAllocations,
        ...(cleanText(e.notes) ? { notes: cleanText(e.notes) } : {}),
        recordedBy: e.recordedBy || params.actorId,
        recordedAt: e.recordedAt ? new Date(e.recordedAt) : new Date(),
      };
    });

  // Incorporate Vehicle freight charges separately without double-counting against operationalExpenses
  let vehicleFreightPaise = 0;
  for (const v of params.vehicleAllocations || []) {
    const fPaise = Number(v.freightChargesPaise || 0);
    if (fPaise > 0) {
      vehicleFreightPaise += fPaise;
      accumulateParty(v.expenseResponsibleParty || 'KAKATIYA', fPaise, v.sharedAllocations || []);
    }
  }

  const operationalExpensesPaise = list.reduce((s, e) => s + e.amountPaise, 0);
  const totalExpensesPaise = operationalExpensesPaise + vehicleFreightPaise;

  return {
    list,
    totalOperationalExpensesPaise: operationalExpensesPaise,
    expenseBreakdown: {
      operationalExpensesPaise,
      vehicleFreightPaise,
      totalExpensesPaise,
      farmerBorneExpensesPaise,
      buyerBorneExpensesPaise,
      kakatiyaBorneExpensesPaise,
    },
  };
}

/**
 * Projects a canonical harvest record (potentially multi-buyer) specifically for a single registered Buyer profile,
 * preventing full harvest totals from being attributed to every buyer on the harvest.
 */
export function projectHarvestForBuyer(record: any, targetBuyerId: string, userRole?: string): any | null {
  const bIdStr = String(targetBuyerId);
  const financial = isFinancialAuthorized(userRole);
  const allocs: any[] = Array.isArray(record.buyerAllocations) ? record.buyerAllocations : [];

  if (allocs.length > 0) {
    const matching = allocs.filter((a) => String(a?.buyerId?._id || a?.buyerId || '') === bIdStr);
    if (matching.length === 0) return null;

    const allocIds = new Set(matching.map((m) => String(m.allocationId)));
    const buyerCountLines = matching.flatMap((m) => (Array.isArray(m.countLines) ? m.countLines : []));
    const weightKg = roundWeight(matching.reduce((s, m) => s + Number(m.acceptedWeightKg || 0), 0));
    const grossPaise = matching.reduce((s, m) => s + Number(m.grossValuePaise || 0), 0);
    const avgRatePaise = weightKg > 0 ? Math.round(grossPaise / weightKg) : 0;
    const commPaise = matching.reduce((s, m) => s + Number(m.buyerCommissionPaise || 0), 0);
    const oblPaise = matching.reduce((s, m) => s + Number(m.totalBuyerObligationPaise || m.grossValuePaise || 0), 0);
    const propRecPaise = matching.reduce((s, m) => s + Number(m.proposedCreditRecoveryPaise || 0), 0);
    const expToKakatiya = matching.reduce((s, m) => s + Number(m.expectedBuyerPaymentToKakatiyaPaise || 0), 0);
    const expToFarmer = matching.reduce((s, m) => s + Number(m.expectedBuyerPaymentToFarmerPaise || 0), 0);

    const matchingVehicles = (Array.isArray(record.vehicleAllocations) ? record.vehicleAllocations : []).filter((v: any) =>
      (Array.isArray(v.buyerAllocations) ? v.buyerAllocations : []).some((vb: any) => allocIds.has(String(vb.allocationId)))
    );

    let wCountSum = 0;
    for (const cl of buyerCountLines) {
      if (cl.countPerKg > 0 && cl.acceptedWeightKg > 0) wCountSum += cl.countPerKg * cl.acceptedWeightKg;
    }
    const buyerAvgCount = weightKg > 0 && wCountSum > 0 ? roundCount(wCountSum / weightKg) : record.countPerKg;

    const verifiedPaidToKakatiya = matching.reduce((s, m) => s + Number(m.verifiedPaidToKakatiyaPaise || 0), 0);
    const verifiedPaidDirect = matching.reduce((s, m) => s + Number(m.verifiedPaidDirectToFarmerPaise || 0), 0);
    const verifiedCommPaid = matching.reduce((s, m) => s + Number(m.verifiedCommissionPaidPaise || 0), 0);
    const verifiedRecEarmarked = matching.reduce((s, m) => s + Number(m.verifiedRecoveryEarmarkedPaise || 0), 0);
    const verifiedTotalPaid = matching.reduce((s, m) => s + Number(m.verifiedTotalPaidPaise || 0), 0);
    const pendingVerif = matching.reduce((s, m) => s + Number(m.pendingVerificationPaise || 0), 0);
    const pendingKakatiya = Math.max(0, expToKakatiya - verifiedPaidToKakatiya);
    const pendingDirect = Math.max(0, expToFarmer - verifiedPaidDirect);
    const pendingObl = Math.max(0, oblPaise - verifiedTotalPaid);
    const sliceDueDates = matching
      .map((m) => (m.dueDate ? new Date(m.dueDate) : null))
      .filter((d): d is Date => Boolean(d && !Number.isNaN(d.getTime())))
      .sort((a, b) => a.getTime() - b.getTime());
    const slicePaymentStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' =
      oblPaise > 0 && verifiedTotalPaid >= oblPaise
        ? 'PAID'
        : verifiedTotalPaid > 0
          ? 'PARTIALLY_PAID'
          : 'UNPAID';

    const projected: any = {
      ...record,
      isMultiBuyerHarvest: allocs.length > 1,
      buyerCountInHarvest: allocs.length,
      fullHarvestWeightKg: record.acceptedWeightKg ?? record.weightKg,
      fullHarvestGrossValuePaise: record.grossValuePaise,
      acceptedWeightKg: weightKg,
      weightKg,
      countPerKg: buyerAvgCount,
      countLines: buyerCountLines,
      ratePerKgPaise: avgRatePaise,
      ratePerKg: fromPaise(avgRatePaise),
      grossValuePaise: grossPaise,
      grossValue: fromPaise(grossPaise),
      proposedCreditRecoveryPaise: propRecPaise,
      expectedBuyerPaymentToFarmerPaise: expToFarmer,
      verifiedPaidToKakatiyaPaise: verifiedPaidToKakatiya,
      verifiedPaidDirectToFarmerPaise: verifiedPaidDirect,
      verifiedRecoveryEarmarkedPaise: verifiedRecEarmarked,
      verifiedTotalPaidPaise: verifiedTotalPaid,
      pendingVerificationPaise: pendingVerif,
      pendingDirectFarmerPaise: pendingDirect,
      buyerPaymentStatus: slicePaymentStatus,
      ...(sliceDueDates[0] ? { paymentDueDate: sliceDueDates[0] } : {}),
      buyerAllocations: matching,
      buyerSpecificAllocations:
        serializeHarvestSettlement({ buyerAllocations: matching }, userRole)?.buyerAllocations || [],
      vehicleAllocations: matchingVehicles,
      combinedBuyerObligationPaise: undefined,
      combinedBuyerObligation: undefined,
      kakatiyaEarningsPaise: undefined,
      ...(financial
        ? {
            buyerCommissionPaise: commPaise,
            buyerCommission: fromPaise(commPaise),
            totalBuyerObligationPaise: oblPaise,
            totalBuyerObligation: fromPaise(oblPaise),
            expectedBuyerPaymentToKakatiyaPaise: expToKakatiya,
            verifiedCommissionPaidPaise: verifiedCommPaid,
            pendingKakatiyaReceivablePaise: pendingKakatiya,
            pendingTotalObligationPaise: pendingObl,
          }
        : {}),
    };

    return serializeOperationalHarvest(serializeHarvestSettlement(projected, userRole), userRole);
  }

  // Legacy single-buyer fallback
  const topBuyerId = String(record.buyerId?._id || record.buyerId || '');
  if (topBuyerId !== bIdStr) return null;
  return record;
}

export function summarizeCanonicalHarvestRecords(records: any[]) {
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

  for (const r of records || []) {
    const op = r.operationalStatus;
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
  };
}
