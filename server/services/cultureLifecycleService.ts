import mongoose from 'mongoose';
import { HarvestDraft, Invoice, LedgerEntry, Payment } from '../db.js';
import { ShopCulture } from '../models/culture.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { BuyerPayment } from '../models/buyerPayment.js';
import { FarmerCashAdvance } from '../models/farmerCashAdvance.js';
import { SaleReturn } from '../models/saleReturn.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { AuditLog } from '../utils/auditLog.js';
import { logAudit } from '../utils/auditLog.js';
import { fromPaise, toPaise } from '../utils/money.js';
import { isFinancialAuthorized, serializeBuyerPayments, serializeHarvestSettlements, serializeInvoices } from '../utils/serializer.js';
import { withTransaction } from '../utils/transaction.js';
import { ErpError } from './erpErrors.js';
import { serializeFarmerCashAdvance } from './farmerAdvanceService.js';
import { getFarmerOutstandingPaise } from './farmerCreditService.js';
import { getIstDateKey, parseIstDateRange } from './sequenceService.js';
import { mergeCanonicalHarvestRecords, resolveDraftOperationalStatus } from './harvestOperationalService.js';
import { normalizePurchaseCategoryBucket } from './purchaseHistoryService.js';

export function isModelQueryable(Model: any): boolean {
  return mongoose.connection.readyState === 1 || Boolean(Model?.find?.mock || Model?.findOne?.mock);
}

export function computeElapsedDays(startDate?: Date | string, endDate?: Date | string, now = new Date()): number {
  if (!startDate) return 0;
  const startMs = new Date(startDate).getTime();
  const endMs = endDate ? new Date(endDate).getTime() : now.getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return 0;
  return Math.floor((endMs - startMs) / 86_400_000);
}

/**
 * Authoritative integer-paise financial & harvest aggregator for one ShopCulture.
 * Clearly separates Cash vs Credit purchases, Confirmed Repayments vs Confirmed/Proposed Harvest Recovery,
 * and derives Outstanding Culture Credit from LedgerEntry (without double-counting harvest recovery).
 */
export function computeCultureFinancialSnapshot(params: {
  culture: any;
  invoices: any[];
  payments: any[];
  returns: any[];
  settlements: any[];
  drafts: any[];
  ledgerEntries: any[];
  advances?: any[];
  farmerOutstandingPaise?: number;
  userRole?: string;
}) {
  const { culture, invoices, payments, returns, settlements, drafts, ledgerEntries, advances = [], farmerOutstandingPaise = 0, userRole } = params;
  const financial = isFinancialAuthorized(userRole);

  let totalPurchasesPaise = 0;
  let cashPurchasesPaise = 0;
  let creditPurchasesPaise = 0;
  const invoiceMap = new Map<string, any>();
  const invoiceIsCreditMap = new Map<string, boolean>();
  const prodCatMap = new Map<string, 'Feed' | 'Medicine' | 'Minerals' | 'Other'>();
  const categoryBreakdown: Record<
    'Feed' | 'Medicine' | 'Minerals' | 'Other',
    {
      grossCreditPaise: number;
      grossCashPaise: number;
      creditReturnsPaise: number;
      cashReturnsPaise: number;
      grossPaise: number;
      returnsPaise: number;
      netCreditPaise: number;
      netTotalPaise: number;
    }
  > = {
    Feed: { grossCreditPaise: 0, grossCashPaise: 0, creditReturnsPaise: 0, cashReturnsPaise: 0, grossPaise: 0, returnsPaise: 0, netCreditPaise: 0, netTotalPaise: 0 },
    Medicine: { grossCreditPaise: 0, grossCashPaise: 0, creditReturnsPaise: 0, cashReturnsPaise: 0, grossPaise: 0, returnsPaise: 0, netCreditPaise: 0, netTotalPaise: 0 },
    Minerals: { grossCreditPaise: 0, grossCashPaise: 0, creditReturnsPaise: 0, cashReturnsPaise: 0, grossPaise: 0, returnsPaise: 0, netCreditPaise: 0, netTotalPaise: 0 },
    Other: { grossCreditPaise: 0, grossCashPaise: 0, creditReturnsPaise: 0, cashReturnsPaise: 0, grossPaise: 0, returnsPaise: 0, netCreditPaise: 0, netTotalPaise: 0 },
  };

  for (const inv of invoices) {
    invoiceMap.set(String(inv._id), inv);
    const totalP = Number(inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0));
    totalPurchasesPaise += totalP;
    const isCredit =
      inv.billingMode === 'credit' ||
      (!inv.billingMode && (Number(inv.creditAmountPaise ?? toPaise(inv.creditAmount || 0)) > 0 || inv.paymentStatus !== 'paid'));
    invoiceIsCreditMap.set(String(inv._id), isCredit);
    if (isCredit) creditPurchasesPaise += totalP;
    else cashPurchasesPaise += totalP;

    const items = Array.isArray(inv.items) ? inv.items : [];
    if (items.length === 0) {
      if (isCredit) categoryBreakdown.Other.grossCreditPaise += totalP;
      else categoryBreakdown.Other.grossCashPaise += totalP;
    } else {
      for (const it of items) {
        const prodObj = it.productId && typeof it.productId === 'object' ? it.productId : {};
        const pid = String(prodObj._id || it.productId || '');
        const bucket = normalizePurchaseCategoryBucket(prodObj.category || it.category || 'Other');
        if (pid) prodCatMap.set(pid, bucket);
        const lineP = Number(it.totalPaise ?? toPaise(it.total || 0));
        if (isCredit) categoryBreakdown[bucket].grossCreditPaise += lineP;
        else categoryBreakdown[bucket].grossCashPaise += lineP;
      }
    }
  }

  let totalAllPaymentsPaise = 0;
  let cashPaidAtPurchasePaise = 0;
  let confirmedRepaymentsPaise = 0;

  for (const pmt of payments) {
    const amtP = Number(pmt.amountPaise ?? toPaise(pmt.amount || 0));
    totalAllPaymentsPaise += amtP;
    const linkedInv = pmt.invoiceId ? invoiceMap.get(String(pmt.invoiceId)) : null;
    const isCashCheckout = linkedInv && linkedInv.billingMode === 'cash' && pmt.paymentType !== 'credit_recovery';
    if (isCashCheckout) {
      cashPaidAtPurchasePaise += amtP;
    } else {
      confirmedRepaymentsPaise += amtP;
    }
  }

  let totalReturnsPaise = 0;
  let totalReturnsCreditPaise = 0;
  let approvedCashReturnsPaise = 0;
  let excessReturnPayablePaise = 0;
  let pendingReturnsCount = 0;
  let pendingReturnsPaise = 0;
  for (const ret of returns) {
    if (ret.approvalStatus === 'REJECTED' || ret.approvalStatus === 'REVERSED' || ret.refundStatus === 'rejected') {
      continue;
    }
    const refP = Number(ret.totalRefundPaise ?? toPaise(ret.totalRefund || 0));
    if (ret.approvalStatus === 'PENDING_APPROVAL' || ret.refundStatus === 'pending_approval') {
      pendingReturnsCount += 1;
      pendingReturnsPaise += refP;
      continue;
    }
    totalReturnsPaise += refP;
    const isCredAdj =
      ret.refundMethod === 'Credit Adjustment' || String(ret.refundMethod || '').toLowerCase() === 'credit_adjustment';
    if (isCredAdj) {
      totalReturnsCreditPaise += refP;
      excessReturnPayablePaise += Number(ret.excessRefundPaise || 0);
    } else {
      approvedCashReturnsPaise += refP;
    }

    const rItems = Array.isArray(ret.items) ? ret.items : [];
    if (rItems.length === 0) {
      if (isCredAdj) categoryBreakdown.Other.creditReturnsPaise += refP;
      else categoryBreakdown.Other.cashReturnsPaise += refP;
    } else {
      for (const rit of rItems) {
        const pid = String(rit.productId?._id || rit.productId || '');
        const bucket = prodCatMap.get(pid) || normalizePurchaseCategoryBucket(rit.category || 'Other');
        const rAmt = Number(rit.refundAmountPaise ?? toPaise(rit.refundAmount || 0));
        if (isCredAdj) categoryBreakdown[bucket].creditReturnsPaise += rAmt;
        else categoryBreakdown[bucket].cashReturnsPaise += rAmt;
      }
    }
  }

  for (const cat of ['Feed', 'Medicine', 'Minerals', 'Other'] as const) {
    const b = categoryBreakdown[cat];
    b.grossPaise = b.grossCreditPaise + b.grossCashPaise;
    b.returnsPaise = b.creditReturnsPaise + b.cashReturnsPaise;
    b.netCreditPaise = b.grossCreditPaise - b.creditReturnsPaise;
    b.netTotalPaise = b.grossPaise - b.returnsPaise;
  }

  const mergedHarvests = mergeCanonicalHarvestRecords({
    settlements,
    drafts,
    userRole,
  });
  const hSum = mergedHarvests.summary;
  const activeCanonical = mergedHarvests.records.filter((r) => r.operationalStatus !== 'CANCELLED');

  let pendingBuyerPaymentsCount = 0;
  let pendingBuyerPaymentsGrossPaise = 0;
  let pendingBuyerPaymentsKakatiyaPaise = 0;
  let parcelHarvestCount = 0;
  let finalHarvestCount = 0;
  let verifiedPaidDirectToFarmerPaise = 0;
  let verifiedPaidToKakatiyaPaise = 0;
  let verifiedKakatiyaPayoutPaise = 0;
  let farmerBorneExpensesPaise = 0;
  let totalBuyerCommissionPaise = 0;
  let harvestWithCommissionCount = 0;

  for (const r of activeCanonical) {
    if (r.settlementType === 'final') finalHarvestCount += 1;
    else parcelHarvestCount += 1;

    verifiedPaidDirectToFarmerPaise += Number(r.verifiedPaidDirectToFarmerPaise || 0);
    verifiedPaidToKakatiyaPaise += Number(r.verifiedPaidToKakatiyaPaise || 0);
    verifiedKakatiyaPayoutPaise += Number(r.verifiedKakatiyaPayoutPaise || 0);

    const commP = Number(r.totalBuyerCommissionPaise ?? r.buyerCommissionPaise ?? 0);
    if (commP > 0 || r.commissionApplicable) {
      harvestWithCommissionCount += 1;
      if (financial) totalBuyerCommissionPaise += commP;
    }
    for (const exp of r.expenses || []) {
      const resp = String(exp.responsibleParty || '').toUpperCase();
      if (resp === 'FARMER') {
        farmerBorneExpensesPaise += Number(exp.amountPaise ?? toPaise(exp.amount || 0));
      } else if (resp === 'SHARED' && exp.farmerSharePaise != null) {
        farmerBorneExpensesPaise += Number(exp.farmerSharePaise);
      }
    }

    const grossP = Number(r.grossValuePaise ?? toPaise(r.grossValue || 0));
    if (r.settlementId && r.buyerPaymentStatus !== 'paid' && r.buyerPaymentStatus !== 'credit_adjusted') {
      pendingBuyerPaymentsCount += 1;
      pendingBuyerPaymentsGrossPaise += grossP;
      if (financial) {
        pendingBuyerPaymentsKakatiyaPaise += Number(r.expectedBuyerPaymentToKakatiyaPaise ?? grossP);
      }
    }
  }

  const incompleteOperational = mergedHarvests.records.filter((r) =>
    ['CREATED', 'IN_PROGRESS', 'SUBMITTED_FOR_REVIEW', 'CORRECTION_REQUIRED'].includes(r.operationalStatus)
  );
  const incompleteSettlements = mergedHarvests.records.filter(
    (r) => r.operationalStatus === 'APPROVED' && Number(r.acceptedWeightKg ?? r.weightKg ?? 0) <= 0
  );

  // Authoritative net ledger balance for this culture (no double counting of Harvest recovery)
  let totalCashAdvancesPaise = 0;
  let pendingCashAdvancesCount = 0;
  let pendingCashAdvancesPaise = 0;
  for (const adv of advances) {
    if (adv.status === 'APPROVED') {
      totalCashAdvancesPaise += Number(adv.amountPaise ?? toPaise(adv.amount || 0));
    } else if (adv.status === 'PENDING_VERIFICATION') {
      pendingCashAdvancesCount += 1;
      pendingCashAdvancesPaise += Number(adv.amountPaise ?? toPaise(adv.amount || 0));
    }
  }

  let ledgerDebitPaise = 0;
  let ledgerCreditPaise = 0;
  let harvestLedgerCreditPaise = 0;
  for (const e of ledgerEntries) {
    const amtP = Number(e.amountPaise ?? toPaise(e.amount || 0));
    const isDebit = e.direction ? e.direction === 'DEBIT' : ['Sale', 'Purchase', 'OpeningBalance', 'CashAdvance'].includes(e.type);
    if (isDebit) ledgerDebitPaise += amtP;
    else {
      ledgerCreditPaise += amtP;
      if (e.type === 'Harvest') harvestLedgerCreditPaise += amtP;
    }
  }

  const outstandingCreditPaise =
    ledgerEntries.length > 0
      ? Math.max(0, ledgerDebitPaise - ledgerCreditPaise)
      : Math.max(
          0,
          totalPurchasesPaise + totalCashAdvancesPaise - totalAllPaymentsPaise - totalReturnsCreditPaise - hSum.confirmedRecoveryPaise
        );

  const harvestCount = hSum.totalCount;
  const confirmedHarvestValuePaise = hSum.confirmedValuePaise;
  const approvedHarvestValuePaise = hSum.approvedValuePaise;
  const draftHarvestValuePaise = hSum.draftValuePaise;
  const totalHarvestValuePaise = hSum.totalValuePaise;
  const closureBlockers: string[] = [];
  if (culture.status !== 'active') {
    closureBlockers.push(`Culture is currently "${culture.status}".`);
  }
  if (incompleteOperational.length > 0) {
    closureBlockers.push(
      `${incompleteOperational.length} operational harvest(s) remain incomplete, under review, or pending correction (${incompleteOperational
        .slice(0, 3)
        .map((r) => `${r.harvestReference} [${r.operationalStatus}]`)
        .join(', ')}). Approve or cancel before closing.`
    );
  }
  if (incompleteSettlements.length > 0) {
    closureBlockers.push(`${incompleteSettlements.length} harvest entry has missing weight.`);
  }
  if (pendingCashAdvancesCount > 0) {
    closureBlockers.push(`${pendingCashAdvancesCount} pending cash advance request(s) await Financial Admin verification.`);
  }
  if (pendingReturnsCount > 0) {
    closureBlockers.push(`${pendingReturnsCount} pending product return request(s) await Financial Admin inspection & approval.`);
  }

  return {
    elapsedDays: computeElapsedDays(culture.startDate, culture.actualCompletionDate || culture.endDate),
    billCount: invoices.length,
    totalPurchasesPaise,
    cashPurchasesPaise,
    creditPurchasesPaise,
    categoryBreakdown,
    approvedCreditReturnsPaise: totalReturnsCreditPaise,
    approvedCashReturnsPaise,
    netCreditPurchasesPaise: creditPurchasesPaise - totalReturnsCreditPaise,
    totalCashAdvancesPaise,
    pendingCashAdvancesCount,
    pendingCashAdvancesPaise,
    cashPaidAtPurchasePaise,
    confirmedRepaymentsPaise,
    totalAllPaymentsPaise,
    totalReturnsPaise,
    totalReturnsCreditPaise,
    excessReturnPayablePaise,
    pendingReturnsCount,
    pendingReturnsPaise,
    harvestCount,
    parcelHarvestCount,
    finalHarvestCount,
    upcomingHarvestCount: hSum.upcomingCount,
    inProgressHarvestCount: hSum.inProgressCount,
    pendingHarvestReviewsCount: hSum.pendingReviewCount + hSum.correctionRequiredCount,
    pendingReviewCount: hSum.pendingReviewCount,
    correctionRequiredHarvestCount: hSum.correctionRequiredCount,
    approvedParcelHarvestCount: hSum.approvedParcelCount,
    approvedFinalHarvestCount: hSum.approvedFinalCount,
    approvedHarvestCount: hSum.approvedCount,
    cancelledHarvestCount: hSum.cancelledCount,
    confirmedHarvestCount: hSum.confirmedCount,
    draftHarvestCount: hSum.draftCount,
    totalConfirmedWeightKg: hSum.totalConfirmedWeightKg,
    approvedHarvestValuePaise,
    submittedHarvestValuePaise: hSum.submittedValuePaise,
    estimatedHarvestValuePaise: hSum.estimatedValuePaise,
    confirmedHarvestValuePaise,
    draftHarvestValuePaise,
    totalHarvestValuePaise,
    confirmedHarvestRecoveryPaise: hSum.confirmedRecoveryPaise,
    proposedHarvestRecoveryPaise: hSum.proposedRecoveryPaise,
    verifiedPaidDirectToFarmerPaise,
    verifiedPaidToKakatiyaPaise,
    verifiedKakatiyaPayoutPaise,
    verifiedTotalFarmerPayoutPaise: verifiedPaidDirectToFarmerPaise + verifiedKakatiyaPayoutPaise,
    farmerBorneExpensesPaise,
    netFarmerEntitlementPaise: Math.max(
      0,
      approvedHarvestValuePaise - farmerBorneExpensesPaise - hSum.confirmedRecoveryPaise
    ),
    remainingFarmerPayoutPaise: Math.max(
      0,
      approvedHarvestValuePaise -
        hSum.confirmedRecoveryPaise -
        verifiedPaidDirectToFarmerPaise -
        verifiedKakatiyaPayoutPaise -
        farmerBorneExpensesPaise
    ),
    verifiedViaKakatiyaNetPayablePaise: Math.max(
      0,
      verifiedPaidToKakatiyaPaise - hSum.confirmedRecoveryPaise - verifiedKakatiyaPayoutPaise
    ),
    buyerCommissionSummary: financial
      ? { restricted: false, totalCommissionPaise: totalBuyerCommissionPaise, harvestWithCommissionCount }
      : { restricted: true, harvestWithCommissionCount },
    harvestIncludedInLedger: harvestLedgerCreditPaise > 0 || hSum.confirmedRecoveryPaise > 0,
    outstandingCreditPaise,
    farmerOutstandingCreditPaise: farmerOutstandingPaise,
    pendingBuyerPaymentsCount,
    pendingBuyerPaymentsGrossPaise,
    ...(financial
      ? { pendingBuyerPaymentsPaise: pendingBuyerPaymentsKakatiyaPaise }
      : { pendingBuyerPaymentsRestricted: true }),
    incompleteOperationalDraftsCount: incompleteOperational.length,
    incompleteOperationalDraftIds: incompleteOperational.map((d) => String(d._id)),
    closureReady: closureBlockers.length === 0,
    closureBlockers,
  };
}

export async function listEnrichedCultures(params: {
  farmerId?: string;
  status?: string;
  q?: string;
  from?: string;
  to?: string;
  paginate?: boolean;
  page?: number;
  limit?: number;
  userRole?: string;
}) {
  const filter: any = {};
  if (params.farmerId) filter.farmerId = params.farmerId;
  if (params.status && params.status !== 'all') {
    if (params.status === 'completed') {
      filter.status = { $in: ['completed', 'closed'] };
    } else {
      filter.status = params.status;
    }
  }
  if (params.from || params.to) {
    const r = parseIstDateRange(params.from, params.to, 3650);
    filter.startDate = { $gte: r.start, $lte: r.end };
  }

  if (params.q && String(params.q).trim()) {
    const escaped = String(params.q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');
    let matchingFarmerIds: any[] = [];
    if (isModelQueryable(ShopFarmer)) {
      const fRows = await ShopFarmer.find({
        $or: [{ name: regex }, { farmerCode: regex }, { phoneNumber: regex }, { village: regex }],
      })
        .select('_id')
        .limit(200)
        .lean();
      matchingFarmerIds = fRows.map((f: any) => f._id);
    }
    filter.$or = [
      { cultureId: regex },
      { cropType: regex },
      { pondLabel: regex },
      ...(matchingFarmerIds.length > 0 ? [{ farmerId: { $in: matchingFarmerIds } }] : []),
    ];
  }

  const paginate = Boolean(params.paginate);
  const page = Math.max(1, Number(params.page) || 1);
  const limit = Math.min(500, Math.max(1, Number(params.limit) || (paginate ? 50 : 200)));

  const [rawCultures, total] = await Promise.all([
    ShopCulture.find(filter)
      .populate('farmerId', 'name farmerCode phoneNumber village totalCreditPaise totalCredit')
      .sort({ startDate: -1, createdAt: -1 })
      .skip(paginate ? (page - 1) * limit : 0)
      .limit(limit)
      .lean(),
    typeof (ShopCulture as any).countDocuments === 'function'
      ? ShopCulture.countDocuments(filter)
      : ShopCulture.find(filter).then((rows) => rows.length),
  ]);

  const cultureIds = (rawCultures as any[]).map((c) => c._id);
  const canAggregateAll =
    cultureIds.length > 0 &&
    isModelQueryable(Invoice) &&
    isModelQueryable(Payment) &&
    isModelQueryable(HarvestSettlement);

  let invByC = new Map<string, any[]>();
  let pmtByC = new Map<string, any[]>();
  let retByC = new Map<string, any[]>();
  let harvByC = new Map<string, any[]>();
  let draftByC = new Map<string, any[]>();
  let ledByC = new Map<string, any[]>();
  let advByC = new Map<string, any[]>();

  if (canAggregateAll) {
    const [invs, pmts, rets, harvs, drafts, leds, advs] = await Promise.all([
      Invoice.find({ cultureId: { $in: cultureIds }, status: { $ne: 'cancelled' } })
        .select('_id cultureId totalAmountPaise totalAmount paidAmountPaise paidAmount creditAmountPaise creditAmount billingMode paymentStatus')
        .lean(),
      Payment.find({ cultureId: { $in: cultureIds } })
        .select('_id cultureId invoiceId amountPaise amount paymentType')
        .lean(),
      isModelQueryable(SaleReturn)
        ? SaleReturn.find({ cultureId: { $in: cultureIds } })
            .select('_id cultureId totalRefundPaise totalRefund refundMethod refundStatus')
            .lean()
        : Promise.resolve([]),
      HarvestSettlement.find({ cultureId: { $in: cultureIds } })
        .select('_id cultureId settlementType status weightKg grossValuePaise grossValue creditDeductedPaise creditDeducted proposedCreditRecoveryPaise settlementPaymentStatus expectedBuyerPaymentToKakatiyaPaise')
        .lean(),
      isModelQueryable(HarvestDraft)
        ? HarvestDraft.find({ cultureId: { $in: cultureIds } })
            .select('_id cultureId settlementId settlementType status weightKg')
            .lean()
        : Promise.resolve([]),
      isModelQueryable(LedgerEntry)
        ? LedgerEntry.find({ cultureId: { $in: cultureIds } })
            .select('_id cultureId type direction amountPaise amount')
            .lean()
        : Promise.resolve([]),
      isModelQueryable(FarmerCashAdvance)
        ? FarmerCashAdvance.find({ cultureId: { $in: cultureIds } })
            .select('_id cultureId status amountPaise amount')
            .lean()
        : Promise.resolve([]),
    ]);

    const group = (rows: any[], target: Map<string, any[]>) => {
      for (const r of rows) {
        if (!r?.cultureId) continue;
        const k = String(r.cultureId);
        const list = target.get(k) || [];
        list.push(r);
        target.set(k, list);
      }
    };
    group(invs as any[], invByC);
    group(pmts as any[], pmtByC);
    group(rets as any[], retByC);
    group(harvs as any[], harvByC);
    group(drafts as any[], draftByC);
    group(leds as any[], ledByC);
    group(advs as any[], advByC);
  }

  const enriched = (rawCultures as any[]).map((c) => {
    const cid = String(c._id);
    const fObj = c.farmerId && typeof c.farmerId === 'object' ? c.farmerId : null;
    const fCredit = fObj ? getFarmerOutstandingPaise(fObj) : 0;
    const metrics = canAggregateAll
      ? computeCultureFinancialSnapshot({
          culture: c,
          invoices: invByC.get(cid) || [],
          payments: pmtByC.get(cid) || [],
          returns: retByC.get(cid) || [],
          settlements: harvByC.get(cid) || [],
          drafts: draftByC.get(cid) || [],
          ledgerEntries: ledByC.get(cid) || [],
          advances: advByC.get(cid) || [],
          farmerOutstandingPaise: fCredit,
          userRole: params.userRole,
        })
      : {
          elapsedDays: computeElapsedDays(c.startDate, c.actualCompletionDate || c.endDate),
          billCount: 0,
          totalPurchasesPaise: Number(c.totalPurchasedPaise ?? toPaise(c.totalPurchased || 0)),
          cashPurchasesPaise: 0,
          creditPurchasesPaise: Number(c.totalPurchasedPaise ?? toPaise(c.totalPurchased || 0)),
          cashPaidAtPurchasePaise: 0,
          confirmedRepaymentsPaise: Number(c.totalPaidPaise ?? toPaise(c.totalPaid || 0)),
          totalAllPaymentsPaise: Number(c.totalPaidPaise ?? toPaise(c.totalPaid || 0)),
          totalReturnsPaise: Number(c.totalReturnsPaise || 0),
          totalReturnsCreditPaise: Number(c.totalReturnsPaise || 0),
          harvestCount: 0,
          parcelHarvestCount: 0,
          finalHarvestCount: 0,
          confirmedHarvestCount: 0,
          draftHarvestCount: 0,
          confirmedHarvestValuePaise: 0,
          draftHarvestValuePaise: 0,
          totalHarvestValuePaise: 0,
          confirmedHarvestRecoveryPaise: 0,
          proposedHarvestRecoveryPaise: 0,
          harvestIncludedInLedger: false,
          outstandingCreditPaise: Math.max(
            0,
            Number(c.totalPurchasedPaise ?? 0) - Number(c.totalPaidPaise ?? 0) - Number(c.totalReturnsPaise ?? 0)
          ),
          farmerOutstandingCreditPaise: fCredit,
          pendingHarvestReviewsCount: 0,
          pendingBuyerPaymentsCount: 0,
          pendingBuyerPaymentsGrossPaise: 0,
          incompleteOperationalDraftsCount: 0,
          incompleteOperationalDraftIds: [],
          closureReady: c.status === 'active',
          closureBlockers: c.status === 'active' ? [] : [`Culture is currently "${c.status}".`],
        };

    return {
      ...c,
      elapsedDays: metrics.elapsedDays,
      metrics,
    };
  });

  return {
    items: enriched,
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}

export async function getCultureDetailsFull(cultureId: string, userRole?: string) {
  if (!mongoose.Types.ObjectId.isValid(cultureId)) {
    throw new ErpError(400, 'INVALID_CULTURE_ID', 'Invalid culture ID format.');
  }
  const culture: any = await ShopCulture.findById(cultureId)
    .populate(
      'farmerId',
      'name farmerCode phoneNumber alternatePhone whatsappNumber village district address creditStatus creditDueDays totalCreditPaise totalCredit creditLimitPaise'
    )
    .lean();
  if (!culture) throw new ErpError(404, 'CULTURE_NOT_FOUND', 'Culture cycle not found.');

  const [invoices, payments, returns, settlements, drafts, ledgerEntries, audits, buyerPayments, advances] = await Promise.all([
    Invoice.find({ cultureId: culture._id, status: { $ne: 'cancelled' } })
      .populate('items.productId', 'name code category brand company baseStockUnit')
      .sort({ createdAt: -1 })
      .lean(),
    Payment.find({ cultureId: culture._id }).sort({ createdAt: -1 }).lean(),
    SaleReturn.find({ cultureId: culture._id }).sort({ createdAt: -1 }).lean(),
    HarvestSettlement.find({ cultureId: culture._id })
      .populate('buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
      .populate('buyerAllocations.buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
      .sort({ harvestDate: -1, createdAt: -1 })
      .lean(),
    HarvestDraft.find({ cultureId: culture._id })
      .populate('buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
      .populate('buyerAllocations.buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
      .sort({ date: -1, createdAt: -1 })
      .lean(),
    LedgerEntry.find({ cultureId: culture._id }).sort({ entryDate: 1, createdAt: 1 }).lean(),
    AuditLog.find({ documentId: culture._id }).sort({ createdAt: -1 }).limit(100).lean(),
    isModelQueryable(BuyerPayment)
      ? BuyerPayment.find({
          $or: [
            { 'allocations.cultureId': culture._id },
            { 'requestedAllocations.cultureId': culture._id },
          ],
        })
          .populate('buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
          .sort({ paymentDate: -1, createdAt: -1 })
          .limit(200)
          .lean()
      : Promise.resolve([]),
    isModelQueryable(FarmerCashAdvance)
      ? FarmerCashAdvance.find({ cultureId: culture._id }).sort({ advanceDate: -1, createdAt: -1 }).lean()
      : Promise.resolve([]),
  ]);

  const fObj = culture.farmerId && typeof culture.farmerId === 'object' ? culture.farmerId : null;
  const farmerOutstandingPaise = fObj ? getFarmerOutstandingPaise(fObj) : 0;

  const summary = computeCultureFinancialSnapshot({
    culture,
    invoices: invoices as any[],
    payments: payments as any[],
    returns: returns as any[],
    settlements: settlements as any[],
    drafts: drafts as any[],
    ledgerEntries: ledgerEntries as any[],
    advances: advances as any[],
    farmerOutstandingPaise,
    userRole,
  });

  const serializedInvoices = serializeInvoices(invoices as any[], userRole);
  const purchaseInvoices: any[] = [];
  const productRows: any[] = [];
  const dateGroupMap = new Map<string, any>();
  const categoryBreakdown: Record<string, { grossPaise: number; cashPaise: number; creditPaise: number; itemCount: number }> = {
    Feed: { grossPaise: 0, cashPaise: 0, creditPaise: 0, itemCount: 0 },
    Medicine: { grossPaise: 0, cashPaise: 0, creditPaise: 0, itemCount: 0 },
    Minerals: { grossPaise: 0, cashPaise: 0, creditPaise: 0, itemCount: 0 },
    Other: { grossPaise: 0, cashPaise: 0, creditPaise: 0, itemCount: 0 },
  };

  for (let i = 0; i < serializedInvoices.length; i++) {
    const inv: any = serializedInvoices[i];
    const dateKey = getIstDateKey(new Date(inv.createdAt || Date.now()));
    const isCreditPurchase =
      inv.billingMode === 'credit' ||
      (!inv.billingMode && (Number(inv.creditAmountPaise ?? toPaise(inv.creditAmount || 0)) > 0 || inv.paymentStatus !== 'paid'));
    const invTotalP = Number(inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0));
    const enrichedInv = {
      ...inv,
      dateKey,
      isCreditPurchase,
      billingTypeLabel: isCreditPurchase ? 'Credit' : 'Cash',
    };
    purchaseInvoices.push(enrichedInv);

    if (!dateGroupMap.has(dateKey)) {
      dateGroupMap.set(dateKey, {
        dateKey,
        invoiceCount: 0,
        dateTotalPaise: 0,
        cashTotalPaise: 0,
        creditTotalPaise: 0,
        invoices: [],
      });
    }
    const dg = dateGroupMap.get(dateKey);
    dg.invoiceCount += 1;
    dg.dateTotalPaise += invTotalP;
    if (isCreditPurchase) dg.creditTotalPaise += invTotalP;
    else dg.cashTotalPaise += invTotalP;
    dg.invoices.push(enrichedInv);

    for (const it of inv.items || []) {
      const prodObj = it.productId && typeof it.productId === 'object' ? it.productId : {};
      const rawCat = String(prodObj.category || it.category || 'Other').trim();
      const lowerCat = rawCat.toLowerCase();
      const catBucket = lowerCat === 'feed' ? 'Feed' : lowerCat === 'medicine' ? 'Medicine' : lowerCat === 'mineral' || lowerCat === 'minerals' ? 'Minerals' : 'Other';
      const gstPercent = Number(it.gstPercent ?? 0);
      const sellingTaxBasis = it.sellingTaxBasis || (it.gstInclusive === false ? 'exclusive' : 'inclusive');
      const gstTreatment = gstPercent > 0 ? `${gstPercent}% (${sellingTaxBasis === 'exclusive' ? 'Excl. GST' : 'Incl. GST'})` : '0% GST';
      const lineTotalP = Number(it.totalPaise ?? toPaise(it.total || 0));
      categoryBreakdown[catBucket].grossPaise += lineTotalP;
      categoryBreakdown[catBucket].itemCount += 1;
      if (isCreditPurchase) categoryBreakdown[catBucket].creditPaise += lineTotalP;
      else categoryBreakdown[catBucket].cashPaise += lineTotalP;

      productRows.push({
        invoiceId: inv._id,
        invoiceNumber: inv.invoiceNumber,
        dateKey,
        createdAt: inv.createdAt,
        isCreditPurchase,
        billingTypeLabel: isCreditPurchase ? 'Credit' : 'Cash',
        paymentMode: inv.paymentMode,
        productName: it.productName || prodObj.name || 'Item',
        productCode: it.productCode || prodObj.code || '',
        company: it.company || prodObj.company || '',
        brand: it.brand || prodObj.brand || '',
        rawCategory: rawCat,
        category: catBucket,
        quantity: Number(it.quantity || 0),
        unit: it.unit || prodObj.baseStockUnit || 'unit',
        approvedRatePaise: Number(it.approvedRatePaise ?? it.unitPricePaise ?? it.ratePaise ?? toPaise(it.unitPrice || it.rate || 0)),
        unitPricePaise: Number(it.unitPricePaise ?? it.ratePaise ?? toPaise(it.unitPrice || it.rate || 0)),
        discountPaise: Number(it.discountAmountPaise ?? it.discountPaise ?? 0),
        gstPercent,
        sellingTaxBasis,
        gstTreatment,
        taxableAmountPaise: Number(it.taxableAmountPaise ?? 0),
        gstPaise: Number(it.gstAmountPaise ?? it.gstPaise ?? it.taxPaise ?? 0),
        lineTotalPaise: lineTotalP,
      });
    }
  }

  let runningPaise = 0;
  let totalDebitPaise = 0;
  let totalCreditPaise = 0;
  const ledgerRows = (ledgerEntries as any[]).map((e) => {
    const amtP = Number(e.amountPaise ?? toPaise(e.amount || 0));
    const isDebit = e.direction ? e.direction === 'DEBIT' : ['Sale', 'Purchase', 'OpeningBalance', 'CashAdvance'].includes(e.type);
    const debitPaise = isDebit ? amtP : 0;
    const creditPaise = isDebit ? 0 : amtP;
    totalDebitPaise += debitPaise;
    totalCreditPaise += creditPaise;
    runningPaise += debitPaise - creditPaise;
    return {
      _id: e._id,
      date: e.entryDate || e.createdAt,
      type: e.type,
      direction: isDebit ? 'DEBIT' : 'CREDIT',
      description: e.notes || e.reason || e.type,
      debitPaise,
      creditPaise,
      balancePaise: runningPaise,
      referenceType: e.referenceType,
      referenceId: e.referenceId || e.relatedId,
    };
  });

  const mergedCultureHarvests = mergeCanonicalHarvestRecords({
    settlements: settlements as any[],
    drafts: drafts as any[],
    userRole,
  });

  return {
    culture: {
      ...culture,
      elapsedDays: summary.elapsedDays,
    },
    financialSummary: summary,
    purchases: {
      invoices: purchaseInvoices,
      productRows,
      dateGroups: Array.from(dateGroupMap.values()).sort((a, b) => b.dateKey.localeCompare(a.dateKey)),
      categoryBreakdown,
    },
    harvests: {
      records: mergedCultureHarvests.records,
      summary: mergedCultureHarvests.summary,
      settlements: serializeHarvestSettlements(settlements as any[], userRole),
      drafts,
    },
    buyerPayments: serializeBuyerPayments(buyerPayments as any[], userRole),
    cashAdvances: (advances as any[]).map((a) => serializeFarmerCashAdvance(a, userRole)),
    payments,
    returns,
    ledger: {
      entries: ledgerRows,
      totalDebitPaise,
      totalCreditPaise,
      closingBalancePaise: runningPaise,
    },
    audits,
  };
}

export async function completeCultureSafely(params: {
  tenantId?: string;
  cultureId: string;
  actualCompletionDate?: string | Date;
  completionNotes?: string;
  notes?: string;
  actorId: string;
  actorName?: string;
}) {
  const tenantId = params.tenantId || 'shop';
  if (!mongoose.Types.ObjectId.isValid(params.cultureId)) {
    throw new ErpError(400, 'INVALID_CULTURE_ID', 'Invalid culture ID format.');
  }

  return withTransaction(async (session) => {
    const culture: any = await ShopCulture.findById(params.cultureId).session(session);
    if (!culture) throw new ErpError(404, 'CULTURE_NOT_FOUND', 'Culture cycle not found.');
    if (['closed', 'completed', 'cancelled'].includes(culture.status)) {
      throw new ErpError(400, 'CULTURE_ALREADY_CLOSED', `Culture ${culture.cultureId} is already ${culture.status}.`);
    }

    if (isModelQueryable(HarvestDraft)) {
      const candidateDrafts: any[] = await HarvestDraft.find({
        cultureId: culture._id,
        status: { $nin: ['settled', 'cancelled'] },
      })
        .select('_id harvestReference operationalStatus status settlementId date weightKg farmerName')
        .session(session)
        .lean();
      const incompleteDrafts = candidateDrafts.filter((d) => {
        const opStatus = resolveDraftOperationalStatus(d);
        return ['CREATED', 'IN_PROGRESS', 'SUBMITTED_FOR_REVIEW', 'CORRECTION_REQUIRED'].includes(opStatus);
      });
      if (incompleteDrafts.length > 0) {
        throw new ErpError(
          409,
          'INCOMPLETE_HARVESTS_EXIST',
          `Cannot complete culture ${culture.cultureId}: ${incompleteDrafts.length} incomplete or unapproved operational harvest(s) must be approved or cancelled first.`
        );
      }
    }

    if (isModelQueryable(FarmerCashAdvance)) {
      const pendingAdvances: any[] = await FarmerCashAdvance.find({
        cultureId: culture._id,
        status: 'PENDING_VERIFICATION',
      })
        .select('_id advanceNumber')
        .session(session)
        .lean();
      if (pendingAdvances.length > 0) {
        throw new ErpError(
          409,
          'PENDING_CASH_ADVANCES_EXIST',
          `Cannot complete culture ${culture.cultureId}: ${pendingAdvances.length} pending cash advance request(s) must be approved or rejected first.`
        );
      }
    }

    if (isModelQueryable(SaleReturn)) {
      const pendingReturns: any[] = await SaleReturn.find({
        cultureId: culture._id,
        $or: [{ approvalStatus: 'PENDING_APPROVAL' }, { refundStatus: 'pending_approval' }],
      })
        .select('_id returnNumber')
        .session(session)
        .lean();
      if (pendingReturns.length > 0) {
        throw new ErpError(
          409,
          'PENDING_SALE_RETURNS_EXIST',
          `Cannot complete culture ${culture.cultureId}: ${pendingReturns.length} pending product return(s) must be inspected and approved/rejected first.`
        );
      }
    }

    const before = culture.toObject();
    const completionDt = params.actualCompletionDate ? new Date(params.actualCompletionDate) : new Date();
    const trimmedNotes = (params.completionNotes ?? params.notes ?? '').trim();

    culture.status = 'completed';
    culture.actualCompletionDate = completionDt;
    culture.endDate = completionDt;
    if (trimmedNotes) {
      culture.completionNotes = trimmedNotes;
      culture.notes = culture.notes ? `${culture.notes} | Closure: ${trimmedNotes}` : trimmedNotes;
    }
    culture.closedBy = params.actorId;
    culture.closedByName = params.actorName || params.actorId;
    culture.closedAt = new Date();
    await culture.save({ session });

    await logAudit({
      tenantId,
      action: 'CULTURE_COMPLETE',
      userId: params.actorId,
      collection: 'shopculturecycles',
      documentId: culture._id,
      before,
      after: culture.toObject(),
      reason: trimmedNotes || undefined,
      metadata: {
        closedByName: culture.closedByName,
        actualCompletionDate: completionDt.toISOString(),
        unpaidDebtPreserved: true,
      },
      session,
    });

    return culture;
  });
}
