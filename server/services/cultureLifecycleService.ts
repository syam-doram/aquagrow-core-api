import mongoose from 'mongoose';
import { HarvestDraft, Invoice, LedgerEntry, Payment } from '../db.js';
import { ShopCulture } from '../models/culture.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { SaleReturn } from '../models/saleReturn.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { AuditLog } from '../utils/auditLog.js';
import { logAudit } from '../utils/auditLog.js';
import { fromPaise, toPaise } from '../utils/money.js';
import { isFinancialAuthorized, serializeHarvestSettlements, serializeInvoices } from '../utils/serializer.js';
import { withTransaction } from '../utils/transaction.js';
import { ErpError } from './erpErrors.js';
import { getFarmerOutstandingPaise } from './farmerCreditService.js';
import { getIstDateKey, parseIstDateRange } from './sequenceService.js';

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
  farmerOutstandingPaise?: number;
  userRole?: string;
}) {
  const { culture, invoices, payments, returns, settlements, drafts, ledgerEntries, farmerOutstandingPaise = 0, userRole } = params;
  const financial = isFinancialAuthorized(userRole);

  let totalPurchasesPaise = 0;
  let cashPurchasesPaise = 0;
  let creditPurchasesPaise = 0;
  const invoiceMap = new Map<string, any>();

  for (const inv of invoices) {
    invoiceMap.set(String(inv._id), inv);
    const totalP = Number(inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0));
    totalPurchasesPaise += totalP;
    const isCredit =
      inv.billingMode === 'credit' ||
      (!inv.billingMode && (Number(inv.creditAmountPaise ?? toPaise(inv.creditAmount || 0)) > 0 || inv.paymentStatus !== 'paid'));
    if (isCredit) creditPurchasesPaise += totalP;
    else cashPurchasesPaise += totalP;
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
  for (const ret of returns) {
    if (ret.refundStatus === 'rejected') continue;
    const refP = Number(ret.totalRefundPaise ?? toPaise(ret.totalRefund || 0));
    totalReturnsPaise += refP;
    if (ret.refundMethod === 'Credit Adjustment') {
      totalReturnsCreditPaise += refP;
    }
  }

  const activeSettlements = settlements.filter((s) => s.status !== 'cancelled');
  const unlinkedDrafts = drafts.filter((d) => !d.settlementId && d.status !== 'settled' && d.status !== 'cancelled');

  let confirmedHarvestCount = 0;
  let draftHarvestCount = unlinkedDrafts.length;
  let confirmedHarvestValuePaise = 0;
  let draftHarvestValuePaise = 0;
  let confirmedHarvestRecoveryPaise = 0;
  let proposedHarvestRecoveryPaise = 0;
  let pendingHarvestReviewsCount = drafts.filter((d) => d.status === 'draft' && !d.settlementId).length;
  let pendingBuyerPaymentsCount = 0;
  let pendingBuyerPaymentsGrossPaise = 0;
  let pendingBuyerPaymentsKakatiyaPaise = 0;
  let parcelHarvestCount = 0;
  let finalHarvestCount = 0;

  for (const s of activeSettlements) {
    if (s.settlementType === 'final') finalHarvestCount += 1;
    else parcelHarvestCount += 1;

    const grossP = Number(s.grossValuePaise ?? toPaise(s.grossValue || 0));
    if (s.status === 'settled') {
      confirmedHarvestCount += 1;
      confirmedHarvestValuePaise += grossP;
      confirmedHarvestRecoveryPaise += Number(s.creditDeductedPaise ?? toPaise(s.creditDeducted || 0));
    } else {
      draftHarvestCount += 1;
      draftHarvestValuePaise += grossP;
      proposedHarvestRecoveryPaise += Number(s.proposedCreditRecoveryPaise ?? s.creditDeductedPaise ?? toPaise(s.creditDeducted || 0));
      pendingHarvestReviewsCount += 1;
    }

    if (s.settlementPaymentStatus !== 'paid' && s.settlementPaymentStatus !== 'credit_adjusted') {
      pendingBuyerPaymentsCount += 1;
      pendingBuyerPaymentsGrossPaise += grossP;
      if (financial) {
        pendingBuyerPaymentsKakatiyaPaise += Number(s.expectedBuyerPaymentToKakatiyaPaise ?? grossP);
      }
    }
  }

  for (const d of unlinkedDrafts) {
    if (d.settlementType === 'final') finalHarvestCount += 1;
    else parcelHarvestCount += 1;
  }

  const incompleteOperationalDrafts = drafts.filter((d) => d.status === 'draft' && !d.settlementId);
  const incompleteSettlements = activeSettlements.filter((s) => Number(s.weightKg || 0) <= 0);

  // Authoritative net ledger balance for this culture (no double counting of Harvest recovery)
  let ledgerDebitPaise = 0;
  let ledgerCreditPaise = 0;
  let harvestLedgerCreditPaise = 0;
  for (const e of ledgerEntries) {
    const amtP = Number(e.amountPaise ?? toPaise(e.amount || 0));
    const isDebit = e.direction ? e.direction === 'DEBIT' : ['Sale', 'Purchase', 'OpeningBalance'].includes(e.type);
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
          totalPurchasesPaise - totalAllPaymentsPaise - totalReturnsCreditPaise - confirmedHarvestRecoveryPaise
        );

  const harvestCount = activeSettlements.length + unlinkedDrafts.length;
  const totalHarvestValuePaise = confirmedHarvestValuePaise + draftHarvestValuePaise;
  const closureBlockers: string[] = [];
  if (culture.status !== 'active') {
    closureBlockers.push(`Culture is currently "${culture.status}".`);
  }
  if (incompleteOperationalDrafts.length > 0) {
    closureBlockers.push(
      `${incompleteOperationalDrafts.length} incomplete field harvest draft(s) must be converted or cancelled before closing this culture.`
    );
  }
  if (incompleteSettlements.length > 0) {
    closureBlockers.push(`${incompleteSettlements.length} harvest entry has missing weight.`);
  }

  return {
    elapsedDays: computeElapsedDays(culture.startDate, culture.actualCompletionDate || culture.endDate),
    billCount: invoices.length,
    totalPurchasesPaise,
    cashPurchasesPaise,
    creditPurchasesPaise,
    cashPaidAtPurchasePaise,
    confirmedRepaymentsPaise,
    totalAllPaymentsPaise,
    totalReturnsPaise,
    totalReturnsCreditPaise,
    harvestCount,
    parcelHarvestCount,
    finalHarvestCount,
    confirmedHarvestCount,
    draftHarvestCount,
    confirmedHarvestValuePaise,
    draftHarvestValuePaise,
    totalHarvestValuePaise,
    confirmedHarvestRecoveryPaise,
    proposedHarvestRecoveryPaise,
    harvestIncludedInLedger: harvestLedgerCreditPaise > 0 || confirmedHarvestRecoveryPaise > 0,
    outstandingCreditPaise,
    farmerOutstandingCreditPaise: farmerOutstandingPaise,
    pendingHarvestReviewsCount,
    pendingBuyerPaymentsCount,
    pendingBuyerPaymentsGrossPaise,
    ...(financial
      ? { pendingBuyerPaymentsPaise: pendingBuyerPaymentsKakatiyaPaise }
      : { pendingBuyerPaymentsRestricted: true }),
    incompleteOperationalDraftsCount: incompleteOperationalDrafts.length,
    incompleteOperationalDraftIds: incompleteOperationalDrafts.map((d) => String(d._id)),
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

  if (canAggregateAll) {
    const [invs, pmts, rets, harvs, drafts, leds] = await Promise.all([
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

  const [invoices, payments, returns, settlements, drafts, ledgerEntries, audits] = await Promise.all([
    Invoice.find({ cultureId: culture._id, status: { $ne: 'cancelled' } })
      .populate('items.productId', 'name code category brand company baseStockUnit')
      .sort({ createdAt: -1 })
      .lean(),
    Payment.find({ cultureId: culture._id }).sort({ createdAt: -1 }).lean(),
    SaleReturn.find({ cultureId: culture._id }).sort({ createdAt: -1 }).lean(),
    HarvestSettlement.find({ cultureId: culture._id })
      .populate('buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
      .sort({ harvestDate: -1, createdAt: -1 })
      .lean(),
    HarvestDraft.find({ cultureId: culture._id }).sort({ date: -1, createdAt: -1 }).lean(),
    LedgerEntry.find({ cultureId: culture._id }).sort({ entryDate: 1, createdAt: 1 }).lean(),
    AuditLog.find({ documentId: culture._id }).sort({ createdAt: -1 }).limit(100).lean(),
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
    farmerOutstandingPaise,
    userRole,
  });

  const serializedInvoices = serializeInvoices(invoices as any[], userRole);
  const purchaseInvoices: any[] = [];
  const productRows: any[] = [];

  for (let i = 0; i < serializedInvoices.length; i++) {
    const inv: any = serializedInvoices[i];
    const dateKey = getIstDateKey(new Date(inv.createdAt || Date.now()));
    const isCreditPurchase =
      inv.billingMode === 'credit' ||
      (!inv.billingMode && (Number(inv.creditAmountPaise ?? toPaise(inv.creditAmount || 0)) > 0 || inv.paymentStatus !== 'paid'));
    purchaseInvoices.push({
      ...inv,
      dateKey,
      isCreditPurchase,
      billingTypeLabel: isCreditPurchase ? 'Credit' : 'Cash',
    });

    for (const it of inv.items || []) {
      const prodObj = it.productId && typeof it.productId === 'object' ? it.productId : {};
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
        category: prodObj.category || it.category || 'General',
        quantity: Number(it.quantity || 0),
        unit: it.unit || prodObj.baseStockUnit || 'unit',
        unitPricePaise: Number(it.unitPricePaise ?? it.ratePaise ?? toPaise(it.unitPrice || it.rate || 0)),
        discountPaise: Number(it.discountAmountPaise ?? it.discountPaise ?? 0),
        gstPaise: Number(it.gstAmountPaise ?? it.gstPaise ?? it.taxPaise ?? 0),
        lineTotalPaise: Number(it.totalPaise ?? toPaise(it.total || 0)),
      });
    }
  }

  let runningPaise = 0;
  let totalDebitPaise = 0;
  let totalCreditPaise = 0;
  const ledgerRows = (ledgerEntries as any[]).map((e) => {
    const amtP = Number(e.amountPaise ?? toPaise(e.amount || 0));
    const isDebit = e.direction ? e.direction === 'DEBIT' : ['Sale', 'Purchase', 'OpeningBalance'].includes(e.type);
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

  return {
    culture: {
      ...culture,
      elapsedDays: summary.elapsedDays,
    },
    financialSummary: summary,
    purchases: {
      invoices: purchaseInvoices,
      productRows,
    },
    harvests: {
      settlements: serializeHarvestSettlements(settlements as any[], userRole),
      drafts,
    },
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
      const incompleteDrafts: any[] = await HarvestDraft.find({
        cultureId: culture._id,
        status: 'draft',
        settlementId: { $exists: false },
      })
        .select('_id date weightKg farmerName')
        .session(session)
        .lean();
      if (incompleteDrafts.length > 0) {
        throw new ErpError(
          409,
          'INCOMPLETE_HARVESTS_EXIST',
          `Cannot complete culture ${culture.cultureId}: ${incompleteDrafts.length} incomplete operational harvest draft(s) must be converted or cancelled first.`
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
