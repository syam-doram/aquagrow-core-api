import mongoose from 'mongoose';
import { HarvestDraft, LedgerEntry } from '../db.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { ShopCulture } from '../models/culture.js';
import { fromPaise, multiplyRatePaiseByQty, toPaise } from '../utils/money.js';
import { withTransaction } from '../utils/transaction.js';
import { logAudit } from '../utils/auditLog.js';
import { getFarmerOutstandingPaise, requireShopFarmer } from './farmerCreditService.js';
import { nextSequenceNumber } from './sequenceService.js';
import { ErpError } from './erpErrors.js';

export interface CreateHarvestSettlementParams {
  tenantId?: string;
  farmerId: string;
  cultureId?: string;
  harvestDraftId?: string;
  pondId?: string;
  pondLabel?: string;
  harvestDate?: string | Date;
  species?: string;
  countPerKg?: number;
  weightKg: number;
  ratePerKg?: number;
  ratePerKgPaise?: number;
  creditDeducted?: number;
  creditDeductedPaise?: number;
  payoutMethod?: 'Cash' | 'UPI' | 'Bank' | 'Credit Adjustment' | 'Pending';
  payoutReference?: string;
  buyerName?: string;
  settleImmediately?: boolean;
  notes?: string;
  idempotencyKey?: string;
  createdBy: string;
}

export async function createHarvestSettlement(params: CreateHarvestSettlementParams) {
  const tenantId = params.tenantId || 'shop';
  const cleanKey = params.idempotencyKey ? String(params.idempotencyKey).trim() : undefined;

  if (!params.farmerId || !params.weightKg || Number(params.weightKg) <= 0) {
    throw new ErpError(400, 'INVALID_SETTLEMENT', 'farmerId and positive weightKg are required.');
  }

  const ratePerKgPaise =
    params.ratePerKgPaise != null ? Math.round(Number(params.ratePerKgPaise)) : toPaise(params.ratePerKg ?? 0);
  if (ratePerKgPaise < 0) {
    throw new ErpError(400, 'INVALID_RATE', 'ratePerKg cannot be negative.');
  }

  return withTransaction(async (session) => {
    if (cleanKey) {
      const existing: any = await HarvestSettlement.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existing) return { settlement: existing, _idempotent: true };
    }

    const farmer = await requireShopFarmer(params.farmerId, session);

    let culture: any = null;
    if (params.cultureId) {
      culture = await ShopCulture.findById(params.cultureId).session(session);
      if (!culture) throw new ErpError(404, 'CULTURE_NOT_FOUND', 'Shop culture cycle not found.');
      if (String(culture.farmerId) !== String(farmer._id)) {
        throw new ErpError(400, 'CULTURE_FARMER_MISMATCH', 'Culture cycle does not belong to selected farmer.');
      }
    }

    let draft: any = null;
    if (params.harvestDraftId) {
      draft = await HarvestDraft.findById(params.harvestDraftId).session(session);
      if (!draft) throw new ErpError(404, 'HARVEST_DRAFT_NOT_FOUND', 'Harvest draft not found.');
      if (draft.status === 'settled') {
        throw new ErpError(409, 'HARVEST_DRAFT_ALREADY_SETTLED', 'Harvest draft is already settled.');
      }
    }

    const grossValuePaise = multiplyRatePaiseByQty(ratePerKgPaise, Number(params.weightKg));
    const currentFarmerCreditPaise = getFarmerOutstandingPaise(farmer);

    const requestedDeductionPaise =
      params.creditDeductedPaise != null
        ? Math.round(Number(params.creditDeductedPaise))
        : params.creditDeducted != null
          ? toPaise(params.creditDeducted)
          : 0;

    if (requestedDeductionPaise < 0) {
      throw new ErpError(400, 'INVALID_DEDUCTION', 'creditDeducted cannot be negative.');
    }

    const maxDeductible = Math.min(grossValuePaise, currentFarmerCreditPaise);
    if (requestedDeductionPaise > maxDeductible) {
      throw new ErpError(
        400,
        'CREDIT_DEDUCTION_EXCEEDED',
        `Credit deduction ₹${fromPaise(requestedDeductionPaise)} cannot exceed min(grossValue, farmerCredit) ₹${fromPaise(maxDeductible)}.`
      );
    }

    const netPayableToFarmerPaise = grossValuePaise - requestedDeductionPaise;
    const settlementNumber = await nextSequenceNumber('HARV', { tenantId, dateScope: 'day', session });
    const status = params.settleImmediately ? 'settled' : 'draft';

    const [settlement] = await HarvestSettlement.create(
      [
        {
          tenantId,
          settlementNumber,
          farmerId: farmer._id,
          farmerName: farmer.name,
          cultureId: culture?._id,
          harvestDraftId: draft?._id,
          pondId: params.pondId || draft?.pondId || culture?.pondId,
          pondLabel: params.pondLabel || culture?.pondLabel,
          harvestDate: params.harvestDate ? new Date(params.harvestDate) : new Date(),
          species: params.species || culture?.cropType,
          countPerKg: params.countPerKg,
          weightKg: Number(params.weightKg),
          ratePerKgPaise,
          ratePerKg: fromPaise(ratePerKgPaise),
          grossValuePaise,
          grossValue: fromPaise(grossValuePaise),
          creditDeductedPaise: requestedDeductionPaise,
          creditDeducted: fromPaise(requestedDeductionPaise),
          netPayableToFarmerPaise,
          netPayableToFarmer: fromPaise(netPayableToFarmerPaise),
          payoutMethod: params.payoutMethod || (params.settleImmediately && netPayableToFarmerPaise === 0 ? 'Credit Adjustment' : 'Pending'),
          payoutReference: params.payoutReference,
          buyerName: params.buyerName,
          status,
          notes: params.notes,
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
          ...(params.settleImmediately
            ? {
                approvedBy: params.createdBy,
                approvedAt: new Date(),
                settledBy: params.createdBy,
                settledAt: new Date(),
              }
            : {}),
          createdBy: params.createdBy,
        },
      ],
      { session }
    );

    if (params.settleImmediately) {
      await applySettlementCreditOffset({
        tenantId,
        settlement,
        farmer,
        culture,
        draft,
        settledBy: params.createdBy,
        session,
      });
    } else if (draft) {
      draft.settlementId = settlement._id;
      await draft.save({ session });
    }

    await logAudit({
      tenantId,
      action: params.settleImmediately ? 'HARVEST_SETTLE' : 'HARVEST_SETTLEMENT_DRAFT',
      userId: params.createdBy,
      collection: 'harvestsettlements',
      documentId: settlement._id,
      before: null,
      after: settlement.toObject(),
      session,
    });

    return { settlement, _idempotent: false };
  });
}

async function applySettlementCreditOffset(params: {
  tenantId: string;
  settlement: any;
  farmer: any;
  culture?: any;
  draft?: any;
  settledBy: string;
  session: mongoose.ClientSession;
}) {
  const { tenantId, settlement, farmer, culture, draft, settledBy, session } = params;
  const deductPaise = Number(settlement.creditDeductedPaise || 0);
  const currentCreditPaise = getFarmerOutstandingPaise(farmer);

  if (deductPaise > currentCreditPaise) {
    throw new ErpError(
      409,
      'CREDIT_CHANGED_CONCURRENTLY',
      `Farmer outstanding credit ₹${fromPaise(currentCreditPaise)} is now lower than planned deduction ₹${fromPaise(deductPaise)}.`
    );
  }

  const nextCreditPaise = currentCreditPaise - deductPaise;
  if (deductPaise > 0) {
    farmer.totalCreditPaise = nextCreditPaise;
    farmer.totalCredit = fromPaise(nextCreditPaise);
    await farmer.save({ session });

    await LedgerEntry.create(
      [
        {
          tenantId,
          farmerId: String(farmer._id),
          cultureId: culture?._id,
          entryDate: new Date(),
          type: 'Harvest',
          direction: 'CREDIT',
          amount: fromPaise(deductPaise),
          amountPaise: deductPaise,
          balanceAfter: fromPaise(nextCreditPaise),
          balanceAfterPaise: nextCreditPaise,
          referenceType: 'HarvestSettlement',
          referenceId: settlement._id,
          relatedId: settlement._id,
          notes: `Harvest Settlement ${settlement.settlementNumber} credit deduction`,
          createdBy: settledBy,
        },
      ],
      { session }
    );
  }

  if (culture) {
    const nextSettled = (culture.totalHarvestSettledPaise ?? 0) + (settlement.grossValuePaise || 0);
    const nextPaid = (culture.totalPaidPaise ?? toPaise(culture.totalPaid ?? 0)) + deductPaise;
    culture.totalHarvestSettledPaise = nextSettled;
    culture.totalPaidPaise = nextPaid;
    culture.totalPaid = fromPaise(nextPaid);
    await culture.save({ session });
  }

  if (draft) {
    draft.status = 'settled';
    draft.settlementId = settlement._id;
    draft.reviewedBy = settledBy;
    await draft.save({ session });
  }
}

export async function approveAndSettleHarvest(params: {
  tenantId?: string;
  settlementId: string;
  payoutMethod?: 'Cash' | 'UPI' | 'Bank' | 'Credit Adjustment';
  payoutReference?: string;
  approvedBy: string;
}) {
  const tenantId = params.tenantId || 'shop';

  return withTransaction(async (session) => {
    const settlement: any = await HarvestSettlement.findById(params.settlementId).session(session);
    if (!settlement) throw new ErpError(404, 'SETTLEMENT_NOT_FOUND', 'Harvest settlement not found.');
    if (settlement.status === 'settled') {
      return { settlement, _idempotent: true };
    }
    if (settlement.status === 'cancelled') {
      throw new ErpError(400, 'SETTLEMENT_CANCELLED', 'Cancelled settlement cannot be approved.');
    }

    const before = settlement.toObject();
    const farmer = await requireShopFarmer(String(settlement.farmerId), session);
    const culture = settlement.cultureId ? await ShopCulture.findById(settlement.cultureId).session(session) : null;
    const draft = settlement.harvestDraftId ? await HarvestDraft.findById(settlement.harvestDraftId).session(session) : null;

    settlement.status = 'settled';
    settlement.approvedBy = params.approvedBy;
    settlement.approvedAt = new Date();
    settlement.settledBy = params.approvedBy;
    settlement.settledAt = new Date();
    if (params.payoutMethod) settlement.payoutMethod = params.payoutMethod;
    if (params.payoutReference) settlement.payoutReference = params.payoutReference;
    await settlement.save({ session });

    await applySettlementCreditOffset({
      tenantId,
      settlement,
      farmer,
      culture,
      draft,
      settledBy: params.approvedBy,
      session,
    });

    await logAudit({
      tenantId,
      action: 'HARVEST_SETTLE',
      userId: params.approvedBy,
      collection: 'harvestsettlements',
      documentId: settlement._id,
      before,
      after: settlement.toObject(),
      session,
    });

    return { settlement, _idempotent: false };
  });
}
