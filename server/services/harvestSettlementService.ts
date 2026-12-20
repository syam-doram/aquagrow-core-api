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
import { resolveOrRegisterExternalHarvestCustomer } from './externalHarvestCustomerService.js';
import { nextSequenceNumber } from './sequenceService.js';
import { ErpError } from './erpErrors.js';

export type HarvestArrangementType = 'KAKATIYA_ARRANGED' | 'FARMER_ARRANGED';
export type PaymentArrangement = 'FULL_VIA_KAKATIYA' | 'CREDIT_RECOVERY_ONLY' | 'DIRECT_TO_FARMER';
export type BuyerSource = 'registered_master' | 'external_farmer_buyer' | 'legacy_manual';

export interface CreateHarvestSettlementParams {
  tenantId?: string;
  farmerType?: 'SHOP_FARMER' | 'OUTSIDE_FARMER';
  farmerId?: string;
  cultureId?: string;
  allowWithoutCulture?: boolean;
  externalFarmerId?: string;
  externalFarmerName?: string;
  externalFarmerMobile?: string;
  externalFarmerVillage?: string;
  harvestDraftId?: string;
  settlementType?: 'partial' | 'final';
  harvestArrangementType?: HarvestArrangementType;
  paymentArrangement?: PaymentArrangement;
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
  externalBuyerName?: string;
  externalBuyerMobile?: string;
  externalBuyerCompany?: string;
  externalBuyerLocation?: string;
  buyerCompanyNameSnapshot?: string;
  buyerLocationSnapshot?: string;
  commissionApplicable?: boolean;
  commissionPercent?: number;
  commissionOverrideReason?: string;
  commissionAmount?: number;
  commissionAmountPaise?: number;
  allowCommissionOverride?: boolean;
  requireRegisteredBuyer?: boolean;
  requireCultureId?: boolean;
  requireExplicitProceedsAuth?: boolean;
  requirePhase2APostingLock?: boolean;
  authorizedExpenses?: Array<{ description: string; category?: string; amount?: number; amountPaise?: number; authorizedBy?: string }>;
  proposedCreditRecovery?: number;
  proposedCreditRecoveryPaise?: number;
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

export interface RecalculateHarvestDraftParams {
  tenantId?: string;
  settlementId: string;
  farmerId?: string;
  cultureId?: string;
  settlementType?: 'partial' | 'final';
  harvestArrangementType?: HarvestArrangementType;
  paymentArrangement?: PaymentArrangement;
  shopAuthorizedToHandleProceeds?: boolean;
  pondId?: string;
  pondLabel?: string;
  harvestDate?: string | Date;
  species?: string;
  countPerKg?: number;
  weightKg?: number;
  ratePerKg?: number;
  ratePerKgPaise?: number;
  buyerId?: string | null;
  buyerName?: string;
  buyerPhone?: string;
  buyerReference?: string;
  externalBuyerName?: string;
  externalBuyerMobile?: string;
  externalBuyerCompany?: string;
  externalBuyerLocation?: string;
  commissionApplicable?: boolean;
  commissionPercent?: number;
  commissionOverrideReason?: string;
  allowCommissionOverride?: boolean;
  authorizedExpenses?: Array<{ description: string; category?: string; amount?: number; amountPaise?: number; authorizedBy?: string }>;
  proposedCreditRecovery?: number;
  proposedCreditRecoveryPaise?: number;
  creditDeducted?: number;
  creditDeductedPaise?: number;
  payoutMethod?: 'Cash' | 'UPI' | 'Bank' | 'Credit Adjustment' | 'Pending';
  payoutReference?: string;
  notes?: string;
  updatedBy: string;
  updatedByName?: string;
}

function cleanOptionalText(val: unknown): string | undefined {
  if (val === undefined || val === null) return undefined;
  const s = String(val).trim();
  return s ? s : undefined;
}

function cleanOptionalMobile(val: unknown): string | undefined {
  const raw = cleanOptionalText(val);
  if (!raw) return undefined;
  const stripped = raw.replace(/[\s\-()]/g, '').replace(/^(?:\+?91|0)/, '');
  if (!/^[6-9]\d{9}$/.test(stripped)) {
    throw new ErpError(400, 'INVALID_MOBILE_NUMBER', 'External buyer mobile number must be a valid 10-digit Indian mobile number.');
  }
  return stripped;
}

function roundPct(n: number): number {
  return Math.round(Number(n) * 100) / 100;
}

function normalizeArrangementType(
  raw: unknown,
  opts: { hasBuyerId: boolean; hasExternalName: boolean; requireRegisteredBuyer?: boolean }
): HarvestArrangementType | undefined {
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const val = String(raw).trim();
    if (val !== 'KAKATIYA_ARRANGED' && val !== 'FARMER_ARRANGED') {
      throw new ErpError(
        400,
        'INVALID_HARVEST_ARRANGEMENT',
        'harvestArrangementType must be KAKATIYA_ARRANGED or FARMER_ARRANGED.'
      );
    }
    return val;
  }
  if (opts.hasBuyerId) return 'KAKATIYA_ARRANGED';
  if (opts.hasExternalName && !opts.requireRegisteredBuyer) return 'FARMER_ARRANGED';
  return undefined;
}

function normalizePaymentArrangement(
  raw: unknown,
  arrangementType: HarvestArrangementType | undefined,
  currentFarmerCreditPaise: number,
  requestedRecoveryPaise: number
): PaymentArrangement {
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const val = String(raw).trim();
    if (val !== 'FULL_VIA_KAKATIYA' && val !== 'CREDIT_RECOVERY_ONLY' && val !== 'DIRECT_TO_FARMER') {
      throw new ErpError(
        400,
        'INVALID_PAYMENT_ARRANGEMENT',
        'paymentArrangement must be FULL_VIA_KAKATIYA, CREDIT_RECOVERY_ONLY, or DIRECT_TO_FARMER.'
      );
    }
    return val;
  }
  if (arrangementType === 'FARMER_ARRANGED') {
    return requestedRecoveryPaise > 0 || currentFarmerCreditPaise > 0 ? 'CREDIT_RECOVERY_ONLY' : 'DIRECT_TO_FARMER';
  }
  return 'FULL_VIA_KAKATIYA';
}

function resolveCommissionAndSeparation(params: {
  arrangementType?: HarvestArrangementType;
  isPhase2Flow: boolean;
  buyer: any;
  grossValuePaise: number;
  currentFarmerCreditPaise: number;
  totalExpensesPaise: number;
  requestedRecoveryPaise: number;
  shopAuthorized: boolean;
  explicitShopAuthorized?: boolean;
  paymentArrangement: PaymentArrangement;
  commissionApplicable?: boolean;
  commissionPercent?: number;
  commissionOverrideReason?: string;
  commissionAmount?: number;
  commissionAmountPaise?: number;
  allowCommissionOverride?: boolean;
  actorId: string;
  actorName?: string;
  settleImmediately?: boolean;
}) {
  const {
    arrangementType,
    isPhase2Flow,
    buyer,
    grossValuePaise,
    currentFarmerCreditPaise,
    totalExpensesPaise,
    requestedRecoveryPaise,
    paymentArrangement,
    actorId,
    actorName,
  } = params;

  const isFarmerArranged = arrangementType === 'FARMER_ARRANGED';
  // FARMER_ARRANGED harvests always have 0% as their original applicable default commission.
  const originalApplicableDefaultPct =
    !isFarmerArranged && buyer && buyer.defaultCommissionPercent != null
      ? roundPct(buyer.defaultCommissionPercent)
      : 0;

  const defaultCommissionPctSnapshot =
    buyer || isPhase2Flow ? originalApplicableDefaultPct : undefined;

  const hasExplicitPct =
    params.commissionPercent !== undefined &&
    params.commissionPercent !== null &&
    String(params.commissionPercent).trim() !== '';

  let requestedPct = originalApplicableDefaultPct;
  if (hasExplicitPct) {
    requestedPct = roundPct(Number(params.commissionPercent));
    if (!Number.isFinite(requestedPct) || requestedPct < 0 || requestedPct > 100) {
      throw new ErpError(400, 'INVALID_COMMISSION_PERCENT', 'Commission percentage must be between 0 and 100.');
    }
  }

  let commissionApplicable: boolean;
  let appliedCommissionPct: number;

  if (params.commissionApplicable === false) {
    commissionApplicable = false;
    appliedCommissionPct = 0;
  } else if (params.commissionApplicable === true) {
    appliedCommissionPct = hasExplicitPct ? requestedPct : originalApplicableDefaultPct;
    commissionApplicable = appliedCommissionPct > 0;
  } else if (hasExplicitPct) {
    appliedCommissionPct = requestedPct;
    commissionApplicable = appliedCommissionPct > 0;
  } else {
    appliedCommissionPct = originalApplicableDefaultPct;
    commissionApplicable = appliedCommissionPct > 0;
  }

  let commissionOverridden = false;
  let commissionWaived = false;
  let cleanOverrideReason = cleanOptionalText(params.commissionOverrideReason);
  let commissionAuthorizedBy: string | undefined;
  let commissionAuthorizedByName: string | undefined;
  let commissionOverriddenAt: Date | undefined;

  if (isPhase2Flow || buyer) {
    const pctChanged = appliedCommissionPct !== originalApplicableDefaultPct;
    const explicitWaiveAttempt =
      originalApplicableDefaultPct > 0 && params.commissionApplicable === false;

    if (pctChanged || explicitWaiveAttempt) {
      if (params.allowCommissionOverride === false) {
        throw new ErpError(
          403,
          'COMMISSION_OVERRIDE_FORBIDDEN',
          'Only authorized Admin or Finance users can modify or waive buyer commission.'
        );
      }
      // Reason required ONLY when changing/waiving a positive applicable default (> 0).
      if (originalApplicableDefaultPct > 0 && !cleanOverrideReason) {
        throw new ErpError(
          400,
          'COMMISSION_OVERRIDE_REASON_REQUIRED',
          'Override or waiver reason is required when modifying an applicable registered buyer commission agreement.'
        );
      }
      commissionOverridden = true;
      commissionWaived = originalApplicableDefaultPct > 0 && appliedCommissionPct === 0;
      commissionAuthorizedBy = actorId;
      commissionAuthorizedByName = actorName || actorId;
      commissionOverriddenAt = new Date();
    } else if (
      params.allowCommissionOverride === false &&
      (cleanOverrideReason || params.commissionAmountPaise != null || params.commissionAmount != null)
    ) {
      throw new ErpError(
        403,
        'COMMISSION_OVERRIDE_FORBIDDEN',
        'Only authorized Admin or Finance users can modify commission.'
      );
    }
  }

  // Commission is NEVER deducted from farmer proceeds; buyer pays it additionally when applicable.
  const buyerCommissionPaise =
    !buyer && !isPhase2Flow && params.commissionAmountPaise != null
      ? Math.max(0, Math.round(Number(params.commissionAmountPaise)))
      : !buyer && !isPhase2Flow && params.commissionAmount != null
        ? toPaise(params.commissionAmount)
        : commissionApplicable && appliedCommissionPct > 0
          ? Math.round((grossValuePaise * appliedCommissionPct) / 100)
          : 0;

  if (totalExpensesPaise > grossValuePaise) {
    throw new ErpError(
      400,
      'CHARGES_EXCEED_PROCEEDS',
      `Authorized expenses (₹${fromPaise(totalExpensesPaise)}) cannot exceed gross proceeds (₹${fromPaise(grossValuePaise)}).`
    );
  }

  if (params.explicitShopAuthorized === false && (requestedRecoveryPaise > 0 || totalExpensesPaise > 0)) {
    throw new ErpError(
      422,
      'PROCEEDS_HANDLING_NOT_AUTHORIZED',
      'Cannot deduct expenses or credit recovery when shop is not authorized to handle harvest proceeds.'
    );
  }

  if (paymentArrangement === 'DIRECT_TO_FARMER' && requestedRecoveryPaise > 0) {
    throw new ErpError(
      400,
      'DIRECT_PAYMENT_RECOVERY_CONFLICT',
      'Direct-to-farmer payment arrangement cannot propose Kakatiya credit recovery. Select Credit Recovery Only or Full via Kakatiya.'
    );
  }

  const netProceedsAfterChargesPaise = grossValuePaise - totalExpensesPaise;
  const maxRecoverable =
    params.explicitShopAuthorized === false || paymentArrangement === 'DIRECT_TO_FARMER'
      ? 0
      : Math.min(netProceedsAfterChargesPaise, currentFarmerCreditPaise);

  if (requestedRecoveryPaise > maxRecoverable) {
    throw new ErpError(
      400,
      'CREDIT_DEDUCTION_EXCEEDED',
      `Proposed credit recovery ₹${fromPaise(requestedRecoveryPaise)} cannot exceed min(netProceeds, farmerCredit) ₹${fromPaise(maxRecoverable)}.`
    );
  }

  const proposedCreditRecoveryPaise = requestedRecoveryPaise;
  const totalBuyerObligationPaise = grossValuePaise + buyerCommissionPaise;

  let expectedBuyerPaymentToKakatiyaPaise = 0;
  let expectedBuyerPaymentToFarmerPaise = 0;
  let expectedKakatiyaPayoutToFarmerPaise = 0;

  if (paymentArrangement === 'FULL_VIA_KAKATIYA') {
    expectedBuyerPaymentToKakatiyaPaise = grossValuePaise + buyerCommissionPaise;
    expectedBuyerPaymentToFarmerPaise = 0;
    expectedKakatiyaPayoutToFarmerPaise = Math.max(0, netProceedsAfterChargesPaise - proposedCreditRecoveryPaise);
  } else if (paymentArrangement === 'CREDIT_RECOVERY_ONLY') {
    expectedBuyerPaymentToKakatiyaPaise = proposedCreditRecoveryPaise + buyerCommissionPaise + totalExpensesPaise;
    expectedBuyerPaymentToFarmerPaise = Math.max(0, netProceedsAfterChargesPaise - proposedCreditRecoveryPaise);
    expectedKakatiyaPayoutToFarmerPaise = 0;
  } else {
    // DIRECT_TO_FARMER: farmer receives proceeds directly; any applicable commission flows separately to Kakatiya
    expectedBuyerPaymentToKakatiyaPaise = buyerCommissionPaise + totalExpensesPaise;
    expectedBuyerPaymentToFarmerPaise = netProceedsAfterChargesPaise;
    expectedKakatiyaPayoutToFarmerPaise = 0;
  }

  const netPayableToFarmerPaise = netProceedsAfterChargesPaise - proposedCreditRecoveryPaise;
  const remainingRecoverableCreditPaise = Math.max(0, currentFarmerCreditPaise - proposedCreditRecoveryPaise);

  return {
    defaultCommissionPctSnapshot,
    commissionApplicable: buyerCommissionPaise > 0,
    commissionWaived,
    appliedCommissionPct,
    commissionOverridden,
    cleanOverrideReason,
    commissionAuthorizedBy,
    commissionAuthorizedByName,
    commissionOverriddenAt,
    buyerCommissionPaise,
    totalBuyerObligationPaise,
    farmerCreditOutstandingPaise: currentFarmerCreditPaise,
    proposedCreditRecoveryPaise,
    expectedBuyerPaymentToKakatiyaPaise,
    expectedBuyerPaymentToFarmerPaise,
    expectedKakatiyaPayoutToFarmerPaise,
    netProceedsAfterChargesPaise,
    netPayableToFarmerPaise,
    remainingRecoverableCreditPaise,
  };
}

export async function createHarvestSettlement(params: CreateHarvestSettlementParams) {
  const tenantId = params.tenantId || 'shop';
  const cleanKey = params.idempotencyKey ? String(params.idempotencyKey).trim() : undefined;
  const settlementType: 'partial' | 'final' = params.settlementType === 'final' ? 'final' : 'partial';
  const externalNameInput = cleanOptionalText(params.externalBuyerName) || (params.buyerId ? undefined : cleanOptionalText(params.buyerName));
  const arrangementType = normalizeArrangementType(params.harvestArrangementType, {
    hasBuyerId: Boolean(params.buyerId),
    hasExternalName: Boolean(externalNameInput),
    requireRegisteredBuyer: params.requireRegisteredBuyer,
  });

  const isPhase2Flow = Boolean(
    arrangementType ||
      params.buyerId ||
      params.paymentArrangement ||
      params.requireRegisteredBuyer ||
      params.requireExplicitProceedsAuth ||
      params.requirePhase2APostingLock
  );
  const shopAuthorized = isPhase2Flow
    ? params.shopAuthorizedToHandleProceeds === true
    : params.shopAuthorizedToHandleProceeds !== false;

  const requestedFarmerType: 'SHOP_FARMER' | 'OUTSIDE_FARMER' =
    params.farmerType === 'OUTSIDE_FARMER' ||
    (!params.farmerId && Boolean(params.externalFarmerId || cleanOptionalText(params.externalFarmerName)))
      ? 'OUTSIDE_FARMER'
      : 'SHOP_FARMER';

  if (!params.weightKg || Number(params.weightKg) <= 0) {
    throw new ErpError(400, 'INVALID_SETTLEMENT', 'Positive weightKg is required.');
  }
  if (requestedFarmerType === 'SHOP_FARMER' && !params.farmerId) {
    throw new ErpError(400, 'INVALID_SETTLEMENT', 'farmerId and positive weightKg are required.');
  }

  if (arrangementType === 'KAKATIYA_ARRANGED' && !params.buyerId) {
    throw new ErpError(
      400,
      'BUYER_REQUIRED',
      'Active registered buyer selection is required for Kakatiya-arranged harvests.'
    );
  }

  if (!arrangementType && params.requireRegisteredBuyer && !params.buyerId) {
    throw new ErpError(
      400,
      'BUYER_REQUIRED',
      'Active registered buyer selection is required (or switch arrangement to Farmer Arranged for external buyers).'
    );
  }

  if (arrangementType === 'FARMER_ARRANGED' && !params.buyerId && !externalNameInput) {
    throw new ErpError(
      400,
      'EXTERNAL_BUYER_REQUIRED',
      'Select a registered buyer or enter the external buyer name for farmer-arranged harvests.'
    );
  }

  if (params.buyerId && !mongoose.Types.ObjectId.isValid(params.buyerId)) {
    throw new ErpError(400, 'INVALID_BUYER_ID', 'Invalid registered buyer ID format.');
  }

  const extMobileCleaned = !params.buyerId
    ? cleanOptionalMobile(params.externalBuyerMobile ?? params.buyerPhone)
    : undefined;
  const extCompanyCleaned = !params.buyerId
    ? cleanOptionalText(params.externalBuyerCompany ?? params.buyerCompanyNameSnapshot)
    : undefined;
  const extLocationCleaned = !params.buyerId
    ? cleanOptionalText(params.externalBuyerLocation ?? params.buyerLocationSnapshot)
    : undefined;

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

    let farmer: any = null;
    let outsideCustomer: any = null;
    let culture: any = null;

    if (requestedFarmerType === 'OUTSIDE_FARMER') {
      const extRes = await resolveOrRegisterExternalHarvestCustomer({
        tenantId,
        externalFarmerId: params.externalFarmerId,
        name: params.externalFarmerName,
        mobileNumber: params.externalFarmerMobile,
        village: params.externalFarmerVillage,
        notes: params.notes,
        actorId: params.createdBy,
        actorName: params.createdByName,
        session,
      });
      outsideCustomer = extRes.customer;
      farmer = extRes.linkedShopFarmer;
      if (!farmer && params.paymentArrangement === 'CREDIT_RECOVERY_ONLY') {
        throw new ErpError(
          400,
          'OUTSIDE_FARMER_NO_CREDIT_RECOVERY',
          'Credit recovery arrangement is not applicable for outside farmer harvests without a shop credit account.'
        );
      }
      if (farmer && params.cultureId) {
        if (!mongoose.Types.ObjectId.isValid(params.cultureId)) {
          throw new ErpError(400, 'INVALID_CULTURE_ID', 'Invalid cultureId format.');
        }
        culture = await ShopCulture.findById(params.cultureId).session(session);
        if (!culture || String(culture.farmerId) !== String(farmer._id)) {
          throw new ErpError(400, 'CULTURE_FARMER_MISMATCH', 'Culture cycle does not belong to selected farmer.');
        }
      }
    } else {
      farmer = await requireShopFarmer(params.farmerId!, session);

      if (params.cultureId) {
        if (!mongoose.Types.ObjectId.isValid(params.cultureId)) {
          throw new ErpError(400, 'INVALID_CULTURE_ID', 'Invalid cultureId format.');
        }
        culture = await ShopCulture.findById(params.cultureId).session(session);
        if (!culture) throw new ErpError(404, 'CULTURE_NOT_FOUND', 'Shop culture cycle not found.');
        if (String(culture.farmerId) !== String(farmer._id)) {
          throw new ErpError(400, 'CULTURE_FARMER_MISMATCH', 'Culture cycle does not belong to selected farmer.');
        }
        if (['closed', 'completed', 'cancelled'].includes(culture.status)) {
          throw new ErpError(
            409,
            'CULTURE_CLOSED',
            `Culture cycle ${culture.cultureId} is ${culture.status} and cannot accept new harvest entries. Existing drafts/settlements can still be reviewed or corrected.`
          );
        }
      } else if (params.requireCultureId) {
        if (!params.allowWithoutCulture) {
          throw new ErpError(400, 'CULTURE_REQUIRED', 'Every new harvest must link to a valid farmer culture cycle.');
        }
        const activeCultures =
          mongoose.connection.readyState === 1 || (ShopCulture.find as any)?.mock
            ? await ShopCulture.find({ farmerId: farmer._id, status: 'active' }).select('_id').session(session).lean()
            : [];
        const hasCreditOrCulture = activeCultures.length > 0 || farmer.creditStatus === 'approved' || getFarmerOutstandingPaise(farmer) > 0;
        if (hasCreditOrCulture) {
          throw new ErpError(400, 'CULTURE_REQUIRED', 'Every new harvest must link to a valid farmer culture cycle.');
        }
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
    const currentFarmerCreditPaise = farmer ? getFarmerOutstandingPaise(farmer) : 0;

    // Compute informational category breakdown, previous repayments, and approved returns (never double-counted!)
    let scopeInvoices: any[] = [];
    let scopePayments: any[] = [];
    let scopeReturns: any[] = [];
    if (farmer) {
      const scopeFilter: any = { farmerId: String(farmer._id) };
      if (culture) scopeFilter.cultureId = culture._id;

      [scopeInvoices, scopePayments, scopeReturns] = await Promise.all([
        Invoice.find({ ...scopeFilter, status: { $ne: 'cancelled' } })
          .populate('items.productId', 'category')
          .session(session)
          .lean(),
        Payment.find(scopeFilter).session(session).lean(),
        SaleReturn.find(scopeFilter).session(session).lean(),
      ]);
    }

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

    const requestedRecoveryPaise =
      params.proposedCreditRecoveryPaise != null
        ? Math.round(Number(params.proposedCreditRecoveryPaise))
        : params.proposedCreditRecovery != null
          ? toPaise(params.proposedCreditRecovery)
          : params.creditDeductedPaise != null
            ? Math.round(Number(params.creditDeductedPaise))
            : params.creditDeducted != null
              ? toPaise(params.creditDeducted)
              : 0;

    if (requestedRecoveryPaise < 0) {
      throw new ErpError(400, 'INVALID_DEDUCTION', 'Proposed credit recovery cannot be negative.');
    }

    const paymentArrangement = normalizePaymentArrangement(
      params.paymentArrangement,
      arrangementType,
      currentFarmerCreditPaise,
      requestedRecoveryPaise
    );

    if (isPhase2Flow && params.settleImmediately) {
      if (!shopAuthorized) {
        throw new ErpError(
          422,
          'PROCEEDS_HANDLING_NOT_AUTHORIZED',
          'Explicit proceeds handling authorization is required before posting any financial settlement.'
        );
      }
      throw new ErpError(
        409,
        'HARVEST_FINANCIAL_POSTING_LOCKED',
        'Direct financial posting on harvest recording is disabled. Save as draft until buyer payment is verified and allocated in Phase 3.'
      );
    }

    const calc = resolveCommissionAndSeparation({
      arrangementType,
      isPhase2Flow,
      buyer,
      grossValuePaise,
      currentFarmerCreditPaise,
      totalExpensesPaise,
      requestedRecoveryPaise,
      shopAuthorized,
      explicitShopAuthorized: params.shopAuthorizedToHandleProceeds,
      paymentArrangement,
      commissionApplicable: params.commissionApplicable,
      commissionPercent: params.commissionPercent,
      commissionOverrideReason: params.commissionOverrideReason,
      commissionAmount: params.commissionAmount,
      commissionAmountPaise: params.commissionAmountPaise,
      allowCommissionOverride: params.allowCommissionOverride,
      actorId: params.createdBy,
      actorName: params.createdByName,
      settleImmediately: params.settleImmediately,
    });

    const buyerSource: BuyerSource = buyer
      ? 'registered_master'
      : arrangementType === 'FARMER_ARRANGED'
        ? 'external_farmer_buyer'
        : 'legacy_manual';

    const settlementNumber =
      cleanOptionalText(draft?.harvestReference) ||
      (await nextSequenceNumber('HARV', { tenantId, dateScope: 'day', session }));
    const status = params.settleImmediately ? 'settled' : 'draft';
    const paymentMethodResolved =
      params.payoutMethod || (params.settleImmediately && calc.netPayableToFarmerPaise === 0 ? 'Credit Adjustment' : 'Pending');
    const settlementPaymentStatus =
      !params.settleImmediately
        ? 'pending'
        : calc.netPayableToFarmerPaise === 0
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
          operationalStatus: 'APPROVED',
          ...(isPhase2Flow
            ? {
                harvestArrangementType: arrangementType,
                paymentArrangement,
                buyerSource,
              }
            : {}),
          shopAuthorizedToHandleProceeds: shopAuthorized,
          farmerType: farmer ? 'SHOP_FARMER' : 'OUTSIDE_FARMER',
          ...(farmer ? { farmerId: farmer._id, farmerName: farmer.name } : { farmerName: outsideCustomer?.name || 'Outside Farmer' }),
          ...(outsideCustomer
            ? {
                externalFarmerId: outsideCustomer._id,
                externalFarmerCode: outsideCustomer.customerCode,
                externalFarmerName: outsideCustomer.name,
                externalFarmerMobile: outsideCustomer.mobileNumber,
                externalFarmerVillage: outsideCustomer.village,
              }
            : {}),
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
          commissionApplicable: calc.commissionApplicable,
          commissionWaived: calc.commissionWaived,
          commissionPercent: calc.appliedCommissionPct,
          commissionAmountPaise: calc.buyerCommissionPaise,
          buyerCommissionPaise: calc.buyerCommissionPaise,
          buyerCommission: fromPaise(calc.buyerCommissionPaise),
          totalBuyerObligationPaise: calc.totalBuyerObligationPaise,
          totalBuyerObligation: fromPaise(calc.totalBuyerObligationPaise),
          farmerCreditOutstandingPaise: calc.farmerCreditOutstandingPaise,
          proposedCreditRecoveryPaise: calc.proposedCreditRecoveryPaise,
          expectedBuyerPaymentToKakatiyaPaise: calc.expectedBuyerPaymentToKakatiyaPaise,
          expectedBuyerPaymentToFarmerPaise: calc.expectedBuyerPaymentToFarmerPaise,
          expectedKakatiyaPayoutToFarmerPaise: calc.expectedKakatiyaPayoutToFarmerPaise,
          defaultCommissionPercentSnapshot: calc.defaultCommissionPctSnapshot,
          appliedCommissionPercent: buyer || isPhase2Flow ? calc.appliedCommissionPct : undefined,
          commissionOverridden: calc.commissionOverridden,
          commissionOverrideReason: calc.cleanOverrideReason,
          commissionAuthorizedBy: calc.commissionAuthorizedBy,
          commissionAuthorizedByName: calc.commissionAuthorizedByName,
          commissionOverriddenAt: calc.commissionOverriddenAt,
          authorizedExpenses: normalizedExpenses,
          totalExpensesPaise,
          netProceedsAfterChargesPaise: calc.netProceedsAfterChargesPaise,
          creditDeductedPaise: calc.proposedCreditRecoveryPaise,
          creditDeducted: fromPaise(calc.proposedCreditRecoveryPaise),
          netPayableToFarmerPaise: calc.netPayableToFarmerPaise,
          netPayableToFarmer: fromPaise(calc.netPayableToFarmerPaise),
          remainingRecoverableCreditPaise: calc.remainingRecoverableCreditPaise,
          payoutMethod: paymentMethodResolved,
          settlementPaymentStatus,
          payoutReference: params.payoutReference,
          // Resolve buyer snapshots authoritatively from Buyer Master on server when buyerId present
          buyerId: buyer?._id,
          buyerCodeSnapshot: buyer?.buyerCode,
          buyerCompanyNameSnapshot: buyer ? buyer.companyName : extCompanyCleaned,
          buyerName: buyer ? buyer.buyerName : externalNameInput,
          buyerPhone: buyer ? buyer.mobileNumber : extMobileCleaned,
          buyerLocationSnapshot: buyer ? buyer.location : extLocationCleaned,
          externalBuyerName: !buyer ? externalNameInput : undefined,
          externalBuyerMobile: !buyer ? extMobileCleaned : undefined,
          externalBuyerCompany: !buyer ? extCompanyCleaned : undefined,
          externalBuyerLocation: !buyer ? extLocationCleaned : undefined,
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
      draft.harvestReference = settlement.settlementNumber;
      draft.operationalStatus = 'APPROVED';
      draft.status = 'reviewed';
      draft.reviewedBy = params.createdBy;
      draft.approvedBy = params.createdBy;
      draft.approvedByName = params.createdByName || params.createdBy;
      draft.approvedAt = new Date();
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

export async function recalculateHarvestDraft(params: RecalculateHarvestDraftParams) {
  const tenantId = params.tenantId || 'shop';
  if (!mongoose.Types.ObjectId.isValid(params.settlementId)) {
    throw new ErpError(400, 'INVALID_SETTLEMENT_ID', 'Invalid harvest settlement ID.');
  }

  return withTransaction(async (session) => {
    const settlement: any = await HarvestSettlement.findById(params.settlementId).session(session);
    if (!settlement) throw new ErpError(404, 'SETTLEMENT_NOT_FOUND', 'Harvest settlement draft not found.');
    if (settlement.status !== 'draft') {
      throw new ErpError(
        409,
        'DRAFT_ONLY_RECALCULATION',
        `Only unposted draft harvests can be recalculated. Current status is "${settlement.status}".`
      );
    }

    const before = settlement.toObject();
    const isOutsideOnly = settlement.farmerType === 'OUTSIDE_FARMER' && !settlement.farmerId;
    const farmer = !isOutsideOnly && settlement.farmerId ? await requireShopFarmer(params.farmerId || String(settlement.farmerId), session) : null;
    const nextCultureId = params.cultureId !== undefined ? params.cultureId : settlement.cultureId;
    let culture: any = null;
    if (nextCultureId && farmer) {
      if (!mongoose.Types.ObjectId.isValid(String(nextCultureId))) {
        throw new ErpError(400, 'INVALID_CULTURE_ID', 'Invalid cultureId format.');
      }
      culture = await ShopCulture.findById(nextCultureId).session(session);
      if (!culture) throw new ErpError(404, 'CULTURE_NOT_FOUND', 'Shop culture cycle not found.');
      if (String(culture.farmerId) !== String(farmer._id)) {
        throw new ErpError(400, 'CULTURE_FARMER_MISMATCH', 'Culture cycle does not belong to selected farmer.');
      }
    }

    const nextWeightKg = params.weightKg != null ? Number(params.weightKg) : Number(settlement.weightKg);
    if (!nextWeightKg || nextWeightKg <= 0) {
      throw new ErpError(400, 'INVALID_SETTLEMENT', 'weightKg must be a positive number.');
    }

    const ratePerKgPaise =
      params.ratePerKgPaise != null
        ? Math.round(Number(params.ratePerKgPaise))
        : params.ratePerKg != null
          ? toPaise(params.ratePerKg)
          : Number(settlement.ratePerKgPaise ?? toPaise(settlement.ratePerKg ?? 0));
    if (ratePerKgPaise < 0) {
      throw new ErpError(400, 'INVALID_RATE', 'ratePerKg cannot be negative.');
    }

    const rawBuyerId = params.buyerId === null ? undefined : params.buyerId !== undefined ? params.buyerId : settlement.buyerId ? String(settlement.buyerId) : undefined;
    const extNameCandidate =
      params.externalBuyerName !== undefined
        ? cleanOptionalText(params.externalBuyerName)
        : rawBuyerId
          ? undefined
          : cleanOptionalText(params.buyerName) || settlement.externalBuyerName || settlement.buyerName;

    const arrangementType = normalizeArrangementType(
      params.harvestArrangementType ?? settlement.harvestArrangementType,
      {
        hasBuyerId: Boolean(rawBuyerId),
        hasExternalName: Boolean(extNameCandidate),
      }
    );

    if (arrangementType === 'KAKATIYA_ARRANGED' && !rawBuyerId) {
      throw new ErpError(
        400,
        'BUYER_REQUIRED',
        'Active registered buyer selection is required for Kakatiya-arranged harvests.'
      );
    }
    if (arrangementType === 'FARMER_ARRANGED' && !rawBuyerId && !extNameCandidate) {
      throw new ErpError(
        400,
        'EXTERNAL_BUYER_REQUIRED',
        'Select a registered buyer or enter the external buyer name for farmer-arranged harvests.'
      );
    }

    let buyer: any = null;
    if (rawBuyerId) {
      if (!mongoose.Types.ObjectId.isValid(String(rawBuyerId))) {
        throw new ErpError(400, 'INVALID_BUYER_ID', 'Invalid registered buyer ID format.');
      }
      buyer = await Buyer.findById(rawBuyerId).session(session);
      if (!buyer) throw new ErpError(404, 'BUYER_NOT_FOUND', 'Registered buyer not found.');
      const buyerChanged = String(rawBuyerId) !== String(settlement.buyerId || '');
      if (buyerChanged && buyer.isActive === false) {
        throw new ErpError(422, 'BUYER_INACTIVE', `Buyer "${buyer.buyerName}" (${buyer.buyerCode}) is inactive.`);
      }
    }

    const extMobileCleaned = !buyer
      ? cleanOptionalMobile(params.externalBuyerMobile ?? params.buyerPhone ?? settlement.externalBuyerMobile ?? settlement.buyerPhone)
      : undefined;
    const extCompanyCleaned = !buyer
      ? cleanOptionalText(params.externalBuyerCompany ?? settlement.externalBuyerCompany ?? settlement.buyerCompanyNameSnapshot)
      : undefined;
    const extLocationCleaned = !buyer
      ? cleanOptionalText(params.externalBuyerLocation ?? settlement.externalBuyerLocation ?? settlement.buyerLocationSnapshot)
      : undefined;

    const grossValuePaise = multiplyRatePaiseByQty(ratePerKgPaise, nextWeightKg);
    const currentFarmerCreditPaise = farmer ? getFarmerOutstandingPaise(farmer) : 0;

    const normalizedExpenses =
      params.authorizedExpenses !== undefined
        ? (params.authorizedExpenses || []).map((e) => {
            const amtP = e.amountPaise != null ? Math.round(Number(e.amountPaise)) : toPaise(e.amount ?? 0);
            if (amtP < 0) throw new ErpError(400, 'INVALID_EXPENSE', 'Settlement expense cannot be negative.');
            return {
              description: String(e.description || 'Authorized Charge').trim(),
              category: e.category ? String(e.category).trim() : 'handling',
              amountPaise: amtP,
              authorizedBy: e.authorizedBy || params.updatedBy,
            };
          })
        : settlement.authorizedExpenses || [];
    const totalExpensesPaise = normalizedExpenses.reduce((s: number, e: any) => s + Number(e.amountPaise || 0), 0);

    const requestedRecoveryPaise =
      params.proposedCreditRecoveryPaise != null
        ? Math.round(Number(params.proposedCreditRecoveryPaise))
        : params.proposedCreditRecovery != null
          ? toPaise(params.proposedCreditRecovery)
          : params.creditDeductedPaise != null
            ? Math.round(Number(params.creditDeductedPaise))
            : params.creditDeducted != null
              ? toPaise(params.creditDeducted)
              : Number(settlement.proposedCreditRecoveryPaise ?? settlement.creditDeductedPaise ?? 0);

    if (requestedRecoveryPaise < 0) {
      throw new ErpError(400, 'INVALID_DEDUCTION', 'Proposed credit recovery cannot be negative.');
    }

    const paymentArrangement = normalizePaymentArrangement(
      params.paymentArrangement ?? settlement.paymentArrangement,
      arrangementType,
      currentFarmerCreditPaise,
      requestedRecoveryPaise
    );

    const commissionApplicableInput =
      params.commissionApplicable !== undefined
        ? params.commissionApplicable
        : params.commissionPercent !== undefined
          ? undefined
          : settlement.commissionApplicable;
    const commissionPercentInput =
      params.commissionPercent !== undefined
        ? params.commissionPercent
        : settlement.appliedCommissionPercent ?? settlement.commissionPercent;
    const reasonInput =
      params.commissionOverrideReason !== undefined
        ? params.commissionOverrideReason
        : settlement.commissionOverrideReason;

    const calc = resolveCommissionAndSeparation({
      arrangementType,
      isPhase2Flow: true,
      buyer,
      grossValuePaise,
      currentFarmerCreditPaise,
      totalExpensesPaise,
      requestedRecoveryPaise,
      shopAuthorized: params.shopAuthorizedToHandleProceeds ?? settlement.shopAuthorizedToHandleProceeds ?? true,
      explicitShopAuthorized: params.shopAuthorizedToHandleProceeds,
      paymentArrangement,
      commissionApplicable: commissionApplicableInput,
      commissionPercent: commissionPercentInput,
      commissionOverrideReason: reasonInput,
      allowCommissionOverride: params.allowCommissionOverride,
      actorId: params.updatedBy,
      actorName: params.updatedByName,
    });

    if (params.settlementType && ['partial', 'final'].includes(params.settlementType)) {
      settlement.settlementType = params.settlementType;
    }
    settlement.harvestArrangementType = arrangementType;
    settlement.paymentArrangement = paymentArrangement;
    settlement.buyerSource = buyer
      ? 'registered_master'
      : arrangementType === 'FARMER_ARRANGED'
        ? 'external_farmer_buyer'
        : 'legacy_manual';
    if (params.shopAuthorizedToHandleProceeds !== undefined) {
      settlement.shopAuthorizedToHandleProceeds = Boolean(params.shopAuthorizedToHandleProceeds);
    }
    if (farmer) {
      settlement.farmerId = farmer._id;
      settlement.farmerName = farmer.name;
    } else {
      settlement.farmerName = settlement.externalFarmerName || settlement.farmerName || 'Outside Farmer';
    }
    if (culture) settlement.cultureId = culture._id;
    if (params.harvestDate) settlement.harvestDate = new Date(params.harvestDate);
    if (params.species !== undefined) settlement.species = params.species;
    if (params.countPerKg !== undefined) settlement.countPerKg = params.countPerKg;
    settlement.weightKg = nextWeightKg;
    settlement.ratePerKgPaise = ratePerKgPaise;
    settlement.ratePerKg = fromPaise(ratePerKgPaise);
    settlement.grossValuePaise = grossValuePaise;
    settlement.grossValue = fromPaise(grossValuePaise);
    settlement.commissionApplicable = calc.commissionApplicable;
    settlement.commissionWaived = calc.commissionWaived;
    settlement.commissionPercent = calc.appliedCommissionPct;
    settlement.commissionAmountPaise = calc.buyerCommissionPaise;
    settlement.buyerCommissionPaise = calc.buyerCommissionPaise;
    settlement.buyerCommission = fromPaise(calc.buyerCommissionPaise);
    settlement.totalBuyerObligationPaise = calc.totalBuyerObligationPaise;
    settlement.totalBuyerObligation = fromPaise(calc.totalBuyerObligationPaise);
    settlement.farmerCreditOutstandingPaise = calc.farmerCreditOutstandingPaise;
    settlement.proposedCreditRecoveryPaise = calc.proposedCreditRecoveryPaise;
    settlement.expectedBuyerPaymentToKakatiyaPaise = calc.expectedBuyerPaymentToKakatiyaPaise;
    settlement.expectedBuyerPaymentToFarmerPaise = calc.expectedBuyerPaymentToFarmerPaise;
    settlement.expectedKakatiyaPayoutToFarmerPaise = calc.expectedKakatiyaPayoutToFarmerPaise;
    settlement.defaultCommissionPercentSnapshot = calc.defaultCommissionPctSnapshot;
    settlement.appliedCommissionPercent = calc.appliedCommissionPct;
    settlement.commissionOverridden = calc.commissionOverridden;
    settlement.commissionOverrideReason = calc.cleanOverrideReason;
    if (calc.commissionAuthorizedBy) {
      settlement.commissionAuthorizedBy = calc.commissionAuthorizedBy;
      settlement.commissionAuthorizedByName = calc.commissionAuthorizedByName;
      settlement.commissionOverriddenAt = calc.commissionOverriddenAt;
    }
    settlement.authorizedExpenses = normalizedExpenses;
    settlement.totalExpensesPaise = totalExpensesPaise;
    settlement.netProceedsAfterChargesPaise = calc.netProceedsAfterChargesPaise;
    settlement.creditDeductedPaise = calc.proposedCreditRecoveryPaise;
    settlement.creditDeducted = fromPaise(calc.proposedCreditRecoveryPaise);
    settlement.netPayableToFarmerPaise = calc.netPayableToFarmerPaise;
    settlement.netPayableToFarmer = fromPaise(calc.netPayableToFarmerPaise);
    settlement.remainingRecoverableCreditPaise = calc.remainingRecoverableCreditPaise;
    if (params.payoutMethod) settlement.payoutMethod = params.payoutMethod;
    if (params.payoutReference !== undefined) settlement.payoutReference = params.payoutReference;
    if (params.notes !== undefined) settlement.notes = params.notes;

    settlement.buyerId = buyer?._id;
    settlement.buyerCodeSnapshot = buyer?.buyerCode;
    settlement.buyerCompanyNameSnapshot = buyer ? buyer.companyName : extCompanyCleaned;
    settlement.buyerName = buyer ? buyer.buyerName : extNameCandidate;
    settlement.buyerPhone = buyer ? buyer.mobileNumber : extMobileCleaned;
    settlement.buyerLocationSnapshot = buyer ? buyer.location : extLocationCleaned;
    settlement.externalBuyerName = !buyer ? extNameCandidate : undefined;
    settlement.externalBuyerMobile = !buyer ? extMobileCleaned : undefined;
    settlement.externalBuyerCompany = !buyer ? extCompanyCleaned : undefined;
    settlement.externalBuyerLocation = !buyer ? extLocationCleaned : undefined;
    if (params.buyerReference !== undefined) settlement.buyerReference = params.buyerReference;
    settlement.paymentDueDaysSnapshot = buyer ? Number(buyer.paymentDueDays ?? 0) : undefined;
    settlement.lastRecalculatedAt = new Date();
    settlement.lastRecalculatedBy = params.updatedBy;
    settlement.lastRecalculatedByName = params.updatedByName || params.updatedBy;

    await settlement.save({ session });

    await logAudit({
      tenantId,
      action: 'HARVEST_DRAFT_RECALCULATE',
      userId: params.updatedBy,
      collection: 'harvestsettlements',
      documentId: settlement._id,
      before,
      after: settlement.toObject(),
      session,
    });

    return { settlement };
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

    if (
      settlement.harvestArrangementType ||
      settlement.paymentArrangement ||
      settlement.buyerId ||
      settlement.buyerSource === 'external_farmer_buyer'
    ) {
      throw new ErpError(
        409,
        'HARVEST_FINANCIAL_POSTING_LOCKED',
        'Direct financial settlement posting is disabled in Phase 2A. Save and recalculate as Draft until verified payment processing is enabled in Phase 3.'
      );
    }

    const before = settlement.toObject();
    if (!settlement.farmerId) {
      throw new ErpError(
        409,
        'OUTSIDE_FARMER_NO_CREDIT_SETTLEMENT',
        'Outside farmer harvests have no Shop Farmer credit ledger; record buyer payments and direct payouts instead.'
      );
    }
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
