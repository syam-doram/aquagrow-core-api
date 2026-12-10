import mongoose from 'mongoose';
import { HarvestDraft, Invoice, LedgerEntry, Payment } from '../db.js';
import { Buyer } from '../models/buyer.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { ShopCulture } from '../models/culture.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { SaleReturn } from '../models/saleReturn.js';
import { fromPaise, multiplyRatePaiseByQty, toPaise, toPaiseOptional } from '../utils/money.js';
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
  settlementType?: 'partial' | 'final';
  shopAuthorizedToHandleProceeds?: boolean;
  closeCulture?: boolean;
  pondId?: string;
  pondLabel?: string;
  harvestDate?: string | Date;
  species?: string;
  countPerKg?: number;
  weightKg: number;
  ratePerKg?: number;
  ratePerKgPaise?: number;
  buyerId?: string;
  buyerName?: string;
  buyerPhone?: string;
  buyerReference?: string;
  commissionPercent?: number;
  commissionOverrideReason?: string;
  commissionAmount?: number;
  commissionAmountPaise?: number;
  allowCommissionOverride?: boolean;
  requireRegisteredBuyer?: boolean;
  requireCultureId?: boolean;
  requireExplicitProceedsAuth?: boolean;
  authorizedExpenses?: Array<{ description: string; category?: string; amount?: number; amountPaise?: number; authorizedBy?: string }>;
  creditDeducted?: number;
  creditDeductedPaise?: number;
  payoutMethod?: 'Cash' | 'UPI' | 'Bank' | 'Credit Adjustment' | 'Pending';
  payoutReference?: string;
  settleImmediately?: boolean;
  notes?: string;
  idempotencyKey?: string;
  createdBy: string;
  createdByName?: string;
}

export async function createHarvestSettlement(params: CreateHarvestSettlementParams) {
  const tenantId = params.tenantId || 'shop';
  const cleanKey = params.idempotencyKey ? String(params.idempotencyKey).trim() : undefined;
  const settlementType: 'partial' | 'final' = params.settlementType === 'final' ? 'final' : 'partial';
  const isPhase2Flow = Boolean(params.buyerId || params.requireRegisteredBuyer || params.requireExplicitProceedsAuth);
  const shopAuthorized = isPhase2Flow
    ? params.shopAuthorizedToHandleProceeds === true
    : params.shopAuthorizedToHandleProceeds !== false;

  if (!params.farmerId || !params.weightKg || Number(params.weightKg) <= 0) {
    throw new ErpError(400, 'INVALID_SETTLEMENT', 'farmerId and positive weightKg are required.');
  }

  if (params.requireCultureId && !params.cultureId) {
    throw new ErpError(400, 'CULTURE_REQUIRED', 'Every new harvest must link to a valid farmer culture cycle.');
  }

  if (params.requireRegisteredBuyer && !params.buyerId) {
    throw new ErpError(400, 'BUYER_REQUIRED', 'Active registered buyer selection is required for new harvests.');
  }

  if (params.buyerId && !mongoose.Types.ObjectId.isValid(params.buyerId)) {
    throw new ErpError(400, 'INVALID_BUYER_ID', 'Invalid registered buyer ID format.');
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
      if (!mongoose.Types.ObjectId.isValid(params.cultureId)) {
        throw new ErpError(400, 'INVALID_CULTURE_ID', 'Invalid cultureId format.');
      }
      culture = await ShopCulture.findById(params.cultureId).session(session);
      if (!culture) throw new ErpError(404, 'CULTURE_NOT_FOUND', 'Shop culture cycle not found.');
      if (String(culture.farmerId) !== String(farmer._id)) {
        throw new ErpError(400, 'CULTURE_FARMER_MISMATCH', 'Culture cycle does not belong to selected farmer.');
      }
    }

    let buyer: any = null;
    if (params.buyerId) {
      buyer = await Buyer.findById(params.buyerId).session(session);
      if (!buyer) {
        throw new ErpError(404, 'BUYER_NOT_FOUND', 'Registered buyer not found.');
      }
      if (buyer.isActive === false) {
        throw new ErpError(422, 'BUYER_INACTIVE', `Buyer "${buyer.buyerName}" (${buyer.buyerCode}) is inactive and cannot be selected for new harvests.`);
      }
    }

    let draft: any = null;
    if (params.harvestDraftId) {
      draft = await HarvestDraft.findById(params.harvestDraftId).session(session);
      if (!draft) throw new ErpError(404, 'HARVEST_DRAFT_NOT_FOUND', 'Harvest draft not found.');
      if (draft.status === 'settled' || draft.settlementId) {
        throw new ErpError(409, 'HARVEST_DRAFT_ALREADY_SETTLED', 'Harvest draft already has a linked settlement.');
      }
    }

    const grossValuePaise = multiplyRatePaiseByQty(ratePerKgPaise, Number(params.weightKg));
    const currentFarmerCreditPaise = getFarmerOutstandingPaise(farmer);

    // Compute informational category breakdown, previous repayments, and approved returns (never double-counted!)
    const scopeFilter: any = { farmerId: String(farmer._id) };
    if (culture) scopeFilter.cultureId = culture._id;

    const [scopeInvoices, scopePayments, scopeReturns] = await Promise.all([
      Invoice.find({ ...scopeFilter, status: { $ne: 'cancelled' } })
        .populate('items.productId', 'category')
        .session(session)
        .lean(),
      Payment.find(scopeFilter).session(session).lean(),
      SaleReturn.find(scopeFilter).session(session).lean(),
    ]);

    let medicineTotalPaise = 0;
    let feedTotalPaise = 0;
    let otherCategoryTotalPaise = 0;
    let totalPurchasedPaise = 0;
    for (const inv of scopeInvoices as any[]) {
      totalPurchasedPaise += Number(inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0));
      for (const item of inv.items || []) {
        const cat = String(item.productId?.category || 'Other');
        const lineP = Number(item.totalPaise ?? toPaise(item.total || 0));
        if (cat === 'Feed') feedTotalPaise += lineP;
        else if (['Medicine', 'Probiotic', 'Disinfectant', 'Minerals', 'Mineral', 'Chemical'].includes(cat)) {
          medicineTotalPaise += lineP;
        } else {
          otherCategoryTotalPaise += lineP;
        }
      }
    }
    const previousRepaymentsPaise = (scopePayments as any[]).reduce(
      (s, p) => s + Number(p.amountPaise ?? toPaise(p.amount || 0)),
      0
    );
    const approvedReturnsPaise = (scopeReturns as any[])
      .filter((r) => r.refundStatus !== 'rejected')
      .reduce((s, r) => s + Number(r.totalRefundPaise ?? toPaise(r.totalRefund || 0)), 0);

    // Resolve default & overridden commission authoritatively on server
    let defaultCommissionPctSnapshot: number | undefined;
    let appliedCommissionPct = 0;
    let commissionOverridden = false;
    let cleanOverrideReason: string | undefined;
    let commissionAuthorizedBy: string | undefined;
    let commissionAuthorizedByName: string | undefined;
    let commissionOverriddenAt: Date | undefined;

    if (buyer) {
      defaultCommissionPctSnapshot =
        buyer.defaultCommissionPercent != null ? Math.round(Number(buyer.defaultCommissionPercent) * 100) / 100 : 0;

      const hasExplicitPct =
        params.commissionPercent !== undefined &&
        params.commissionPercent !== null &&
        String(params.commissionPercent).trim() !== '';

      if (hasExplicitPct) {
        const requestedPct = Math.round(Number(params.commissionPercent) * 100) / 100;
        if (!Number.isFinite(requestedPct) || requestedPct < 0 || requestedPct > 100) {
          throw new ErpError(400, 'INVALID_COMMISSION_PERCENT', 'Commission percentage must be between 0 and 100.');
        }

        if (requestedPct !== defaultCommissionPctSnapshot) {
          if (params.allowCommissionOverride === false) {
            throw new ErpError(
              403,
              'COMMISSION_OVERRIDE_FORBIDDEN',
              'Only authorized Admin or Finance users can override buyer default commission.'
            );
          }
          const reasonTrimmed = params.commissionOverrideReason ? String(params.commissionOverrideReason).trim() : '';
          if (!reasonTrimmed) {
            throw new ErpError(
              400,
              'COMMISSION_OVERRIDE_REASON_REQUIRED',
              'Override reason is required when modifying buyer default commission percentage.'
            );
          }
          appliedCommissionPct = requestedPct;
          commissionOverridden = true;
          cleanOverrideReason = reasonTrimmed;
          commissionAuthorizedBy = params.createdBy;
          commissionAuthorizedByName = params.createdByName || params.createdBy;
          commissionOverriddenAt = new Date();
        } else {
          appliedCommissionPct = defaultCommissionPctSnapshot;
        }
      } else {
        if (params.allowCommissionOverride === false && (params.commissionOverrideReason || params.commissionAmountPaise != null || params.commissionAmount != null)) {
          throw new ErpError(
            403,
            'COMMISSION_OVERRIDE_FORBIDDEN',
            'Only authorized Admin or Finance users can modify commission.'
          );
        }
        appliedCommissionPct = defaultCommissionPctSnapshot;
      }
    } else {
      appliedCommissionPct = Math.max(0, Math.min(100, Number(params.commissionPercent ?? 0)));
    }

    const commissionPct = appliedCommissionPct;
    const commissionPaise =
      !buyer && params.commissionAmountPaise != null
        ? Math.max(0, Math.round(Number(params.commissionAmountPaise)))
        : !buyer && params.commissionAmount != null
          ? toPaise(params.commissionAmount)
          : commissionPct > 0
            ? Math.round((grossValuePaise * commissionPct) / 100)
            : 0;

    // Phase 2 Financial Safety & Buyer-Paid Commission Conflict Guard
    if (isPhase2Flow && params.settleImmediately) {
      if (!shopAuthorized) {
        throw new ErpError(
          422,
          'PROCEEDS_HANDLING_NOT_AUTHORIZED',
          'Explicit proceeds handling authorization is required before posting any financial settlement.'
        );
      }
      if (commissionPaise > 0) {
        throw new ErpError(
          409,
          'BUYER_COMMISSION_SETTLEMENT_BLOCKED',
          `Financial settlement blocked: legacy settlement calculation deducts ${commissionPct}% commission (₹${fromPaise(commissionPaise)}) from farmer proceeds, conflicting with buyer-paid commission requirements. Save as Draft (Settle Immediately unchecked) until owner approves the corrected calculation.`
        );
      }
    }

    const normalizedExpenses = (params.authorizedExpenses || []).map((e) => {
      const amtP = e.amountPaise != null ? Math.round(Number(e.amountPaise)) : toPaise(e.amount ?? 0);
      if (amtP < 0) throw new ErpError(400, 'INVALID_EXPENSE', 'Settlement expense cannot be negative.');
      return {
        description: String(e.description || 'Authorized Charge').trim(),
        category: e.category ? String(e.category).trim() : 'handling',
        amountPaise: amtP,
        authorizedBy: e.authorizedBy || params.createdBy,
      };
    });
    const totalExpensesPaise = normalizedExpenses.reduce((s, e) => s + e.amountPaise, 0);

    const requestedDeductionPaise =
      params.creditDeductedPaise != null
        ? Math.round(Number(params.creditDeductedPaise))
        : params.creditDeducted != null
          ? toPaise(params.creditDeducted)
          : 0;

    if (requestedDeductionPaise < 0) {
      throw new ErpError(400, 'INVALID_DEDUCTION', 'creditDeducted cannot be negative.');
    }

    if (!shopAuthorized && (totalExpensesPaise > 0 || requestedDeductionPaise > 0 || (!buyer && commissionPaise > 0))) {
      throw new ErpError(
        422,
        'PROCEEDS_HANDLING_NOT_AUTHORIZED',
        'Cannot deduct commission, expenses, or credit when shop is not authorized to handle harvest proceeds.'
      );
    }

    const totalChargesPaise = (shopAuthorized ? commissionPaise : 0) + totalExpensesPaise;
    if (totalChargesPaise > grossValuePaise) {
      throw new ErpError(
        400,
        'CHARGES_EXCEED_PROCEEDS',
        `Commission + expenses (₹${fromPaise(totalChargesPaise)}) cannot exceed gross proceeds (₹${fromPaise(grossValuePaise)}).`
      );
    }

    const netProceedsAfterChargesPaise = grossValuePaise - totalChargesPaise;
    const maxDeductible = shopAuthorized ? Math.min(netProceedsAfterChargesPaise, currentFarmerCreditPaise) : 0;
    if (requestedDeductionPaise > maxDeductible) {
      throw new ErpError(
        400,
        'CREDIT_DEDUCTION_EXCEEDED',
        `Credit deduction ₹${fromPaise(requestedDeductionPaise)} cannot exceed min(netProceeds, farmerCredit) ₹${fromPaise(maxDeductible)}.`
      );
    }

    const netPayableToFarmerPaise = netProceedsAfterChargesPaise - requestedDeductionPaise;
    const remainingRecoverableCreditPaise = Math.max(0, currentFarmerCreditPaise - requestedDeductionPaise);
    const settlementNumber = await nextSequenceNumber('HARV', { tenantId, dateScope: 'day', session });
    const status = params.settleImmediately ? 'settled' : 'draft';
    const paymentMethodResolved =
      params.payoutMethod || (params.settleImmediately && netPayableToFarmerPaise === 0 ? 'Credit Adjustment' : 'Pending');
    const settlementPaymentStatus =
      !params.settleImmediately
        ? 'pending'
        : netPayableToFarmerPaise === 0
          ? 'credit_adjusted'
          : paymentMethodResolved === 'Pending'
            ? 'pending'
            : 'paid';

    const [settlement] = await HarvestSettlement.create(
      [
        {
          tenantId,
          settlementNumber,
          settlementType,
          shopAuthorizedToHandleProceeds: shopAuthorized,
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
          medicineTotalPaise,
          feedTotalPaise,
          otherCategoryTotalPaise,
          totalPurchasedPaise,
          previousRepaymentsPaise,
          approvedReturnsPaise,
          commissionPercent: commissionPct,
          commissionAmountPaise: commissionPaise,
          defaultCommissionPercentSnapshot: defaultCommissionPctSnapshot,
          appliedCommissionPercent: buyer ? appliedCommissionPct : undefined,
          commissionOverridden,
          commissionOverrideReason: cleanOverrideReason,
          commissionAuthorizedBy,
          commissionAuthorizedByName,
          commissionOverriddenAt,
          authorizedExpenses: normalizedExpenses,
          totalExpensesPaise,
          netProceedsAfterChargesPaise,
          creditDeductedPaise: requestedDeductionPaise,
          creditDeducted: fromPaise(requestedDeductionPaise),
          netPayableToFarmerPaise,
          netPayableToFarmer: fromPaise(netPayableToFarmerPaise),
          remainingRecoverableCreditPaise,
          payoutMethod: paymentMethodResolved,
          settlementPaymentStatus,
          payoutReference: params.payoutReference,
          // Resolve buyer snapshots authoritatively from Buyer Master on server when buyerId present
          buyerId: buyer?._id,
          buyerCodeSnapshot: buyer?.buyerCode,
          buyerCompanyNameSnapshot: buyer?.companyName,
          buyerName: buyer ? buyer.buyerName : params.buyerName,
          buyerPhone: buyer ? buyer.mobileNumber : params.buyerPhone,
          buyerLocationSnapshot: buyer?.location,
          buyerReference: params.buyerReference,
          paymentDueDaysSnapshot: buyer ? Number(buyer.paymentDueDays ?? 0) : undefined,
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
        closeCulture: Boolean(params.closeCulture && settlementType === 'final'),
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
  closeCulture?: boolean;
  settledBy: string;
  session: mongoose.ClientSession;
}) {
  const { tenantId, settlement, farmer, culture, draft, closeCulture = false, settledBy, session } = params;
  const deductPaise = Number(settlement.creditDeductedPaise || 0);
  const currentCreditPaise = getFarmerOutstandingPaise(farmer);

  if (deductPaise > currentCreditPaise) {
    throw new ErpError(
      409,
      'CREDIT_CHANGED_CONCURRENTLY',
      `Farmer outstanding credit ₹${fromPaise(currentCreditPaise)} is now lower than planned deduction ₹${fromPaise(deductPaise)}.`
    );
  }

  let nextCreditPaise = currentCreditPaise;
  if (deductPaise > 0) {
    // Atomic conditional balance deduction prevents duplicate recovery in concurrent races
    const updatedFarmer: any = await ShopFarmer.findOneAndUpdate(
      { _id: farmer._id, totalCreditPaise: { $gte: deductPaise } },
      { $inc: { totalCreditPaise: -deductPaise } },
      { session, new: true }
    );
    if (!updatedFarmer) {
      throw new ErpError(
        409,
        'CREDIT_CHANGED_CONCURRENTLY',
        `Concurrent credit deduction conflict on "${farmer.name}". Transaction aborted cleanly.`
      );
    }
    nextCreditPaise = Number(updatedFarmer.totalCreditPaise ?? Math.max(0, currentCreditPaise - deductPaise));
    updatedFarmer.totalCredit = fromPaise(nextCreditPaise);
    await updatedFarmer.save({ session });
    settlement.remainingRecoverableCreditPaise = nextCreditPaise;
    await settlement.save({ session });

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
          notes: `Harvest Settlement ${settlement.settlementNumber} (${settlement.settlementType || 'partial'}) credit deduction`,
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
    // Partial harvest NEVER closes culture; final completion closes ONLY when explicitly requested without wiping unpaid credit
    if (closeCulture && settlement.settlementType === 'final' && culture.status === 'active') {
      culture.status = 'completed';
      culture.actualCompletionDate = settlement.harvestDate || new Date();
      culture.endDate = settlement.harvestDate || new Date();
    }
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
  shopAuthorizedToHandleProceeds?: boolean;
  closeCulture?: boolean;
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

    const commissionPaise = Number(settlement.commissionAmountPaise || 0);
    const appliedPct = Number(settlement.appliedCommissionPercent ?? settlement.commissionPercent ?? 0);
    if (settlement.buyerId && (commissionPaise > 0 || appliedPct > 0)) {
      throw new ErpError(
        409,
        'BUYER_COMMISSION_SETTLEMENT_BLOCKED',
        `Financial settlement blocked: legacy settlement calculation deducts ${appliedPct}% commission (₹${fromPaise(commissionPaise)}) from farmer proceeds, conflicting with buyer-paid commission requirements pending owner approval.`
      );
    }

    const authorizedNow =
      settlement.shopAuthorizedToHandleProceeds === true ||
      params.shopAuthorizedToHandleProceeds === true;
    if (!authorizedNow) {
      throw new ErpError(
        422,
        'PROCEEDS_HANDLING_NOT_AUTHORIZED',
        'Explicit shop proceeds handling authorization is required before posting settlement.'
      );
    }

    const before = settlement.toObject();
    const farmer = await requireShopFarmer(String(settlement.farmerId), session);
    const culture = settlement.cultureId ? await ShopCulture.findById(settlement.cultureId).session(session) : null;
    const draft = settlement.harvestDraftId ? await HarvestDraft.findById(settlement.harvestDraftId).session(session) : null;

    settlement.shopAuthorizedToHandleProceeds = true;
    settlement.status = 'settled';
    settlement.settlementPaymentStatus =
      (settlement.netPayableToFarmerPaise || 0) === 0 ? 'credit_adjusted' : 'paid';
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
      closeCulture: Boolean(params.closeCulture && settlement.settlementType === 'final'),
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
