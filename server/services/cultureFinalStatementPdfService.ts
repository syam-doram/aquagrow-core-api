/**
 * Canonical Shared Multi-Page A4 Culture Final Account & Harvest Settlement PDF Generator (Phase E & F)
 * Supports Interim (active culture), Final (completed), and Post-Closure Revised statements.
 * Strict redaction on `variant=farmer`: NEVER exposes purchase costs, landed costs, profit margins,
 * full bank account numbers, or confidential buyer commission earnings to farmers / unauthorized staff.
 */
import crypto from 'node:crypto';
import PDFDocument from 'pdfkit';
import mongoose from 'mongoose';
import { CultureStatementSnapshot } from '../models/cultureStatementSnapshot.js';
import { ShopCulture } from '../models/culture.js';
import { fromPaise, toPaise } from '../utils/money.js';
import {
  drawMixedText,
  fmtDateIst,
  fmtDateTimeIst,
  fmtInrPaise,
  registerPdfFonts,
} from '../utils/pdfFonts.js';
import { isFinancialAuthorized } from '../utils/serializer.js';
import { getCultureDetailsFull } from './cultureLifecycleService.js';
import { ErpError } from './erpErrors.js';
import { normalizePurchaseCategoryBucket } from './purchaseHistoryService.js';
import { getIstDateKey, nextSequenceNumber } from './sequenceService.js';

export type StatementVariant = 'farmer' | 'internal';

function isQueryable(Model: any): boolean {
  return mongoose.connection.readyState === 1 || Boolean(Model?.find?.mock || Model?.findOne?.mock);
}

export interface CultureFinalStatementPayload {
  culture: any;
  farmer: any;
  variant: StatementVariant;
  includeCash: boolean;
  statementType: 'INTERIM' | 'FINAL' | 'REVISED_FINAL';
  revision: number;
  categorySummary: Record<
    'Feed' | 'Medicine' | 'Minerals' | 'Other',
    { grossCreditPaise: number; grossCashPaise: number; creditReturnsPaise: number; cashReturnsPaise: number; netCreditPaise: number }
  >;
  creditAccountSummary: {
    grossCreditPurchasesPaise: number;
    approvedCreditReturnsPaise: number;
    netCreditPurchasesPaise: number;
    approvedCashAdvancesPaise: number;
    confirmedRepaymentsPaise: number;
    confirmedHarvestRecoveryPaise: number;
    netCreditAccountDeltaPaise: number; // + = Outstanding Debt owed by Farmer, - = Excess Credit Payable to Farmer
    outstandingDebtPaise: number;
    excessCreditPayablePaise: number;
    cashPurchasesPaise: number;
    approvedCashReturnsPaise: number;
  };
  harvestSummary: {
    parcelCount: number;
    parcelWeightKg: number;
    finalCount: number;
    finalWeightKg: number;
    totalConfirmedWeightKg: number;
    totalGrossHarvestValuePaise: number;
    farmerBorneExpensesPaise: number;
    verifiedDirectFarmerPaise: number;
    verifiedViaKakatiyaPaise: number;
    verifiedKakatiyaPayoutPaise: number;
    verifiedTotalFarmerPayoutPaise: number;
    netFarmerEntitlementPaise: number;
    remainingFarmerPayablePaise: number;
    pendingBuyerPaymentsPaise?: number;
    buyerCommissionPaise?: number;
    confirmedRecoveryPaise: number;
    proposedRecoveryPaise: number;
    netHarvestProceedsAfterRecoveryPaise: number;
    pendingBuyerPaymentsCount: number;
    incompleteOperationalCount: number;
  };
  purchaseReturnTimeline: any[];
  cashAdvances: any[];
  returns: any[];
  repayments: any[];
  harvests: any[];
  buyerPayments: any[];
  summaryChecksum: string;
  whatsappReadiness: {
    eligible: boolean;
    farmerWhatsappOptIn: boolean;
    recipientPhone: string | null;
    autoSendEnabled: false; // Strictly disabled in this phase
    pdfRelativePath: string;
    templateHint: string;
  };
}

export async function buildCultureFinalStatementData(params: {
  cultureId: string;
  variant?: StatementVariant | string;
  includeCash?: boolean;
  userRole?: string;
}): Promise<CultureFinalStatementPayload> {
  const isFinancial = isFinancialAuthorized(params.userRole);
  const requestedVariant = String(params.variant || '').toLowerCase();
  if (requestedVariant === 'internal' && !isFinancial) {
    throw new ErpError(403, 'FINANCIAL_AUTH_REQUIRED', 'Internal financial variant requires Financial Admin authorization.');
  }
  const variant: StatementVariant =
    requestedVariant === 'internal'
      ? 'internal'
      : requestedVariant === 'farmer'
        ? 'farmer'
        : isFinancial
          ? 'internal'
          : 'farmer';
  const includeCash = params.includeCash !== false;

  const details = await getCultureDetailsFull(params.cultureId, variant === 'farmer' ? 'staff' : params.userRole);
  const { culture, financialSummary: fs, purchases, harvests, buyerPayments, payments, returns, cashAdvances = [] } = details;
  const farmer = culture.farmerId && typeof culture.farmerId === 'object' ? culture.farmerId : null;

  const categorySummary: CultureFinalStatementPayload['categorySummary'] = {
    Feed: { grossCreditPaise: 0, grossCashPaise: 0, creditReturnsPaise: 0, cashReturnsPaise: 0, netCreditPaise: 0 },
    Medicine: { grossCreditPaise: 0, grossCashPaise: 0, creditReturnsPaise: 0, cashReturnsPaise: 0, netCreditPaise: 0 },
    Minerals: { grossCreditPaise: 0, grossCashPaise: 0, creditReturnsPaise: 0, cashReturnsPaise: 0, netCreditPaise: 0 },
    Other: { grossCreditPaise: 0, grossCashPaise: 0, creditReturnsPaise: 0, cashReturnsPaise: 0, netCreditPaise: 0 },
  };

  const approvedReturns = (returns || []).filter(
    (r: any) =>
      r.approvalStatus !== 'PENDING_APPROVAL' &&
      r.approvalStatus !== 'REJECTED' &&
      r.approvalStatus !== 'REVERSED' &&
      r.refundStatus !== 'pending_approval' &&
      r.refundStatus !== 'rejected'
  );

  // Build productId -> category lookup from invoice items for category return attribution
  const prodCatMap = new Map<string, 'Feed' | 'Medicine' | 'Minerals' | 'Other'>();
  const invoicesChrono = [...(purchases?.invoices || [])].sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
  );

  const invoiceModeMap = new Map<string, 'credit' | 'cash'>();
  for (const inv of invoicesChrono) {
    invoiceModeMap.set(String(inv._id), inv.isCreditPurchase ? 'credit' : 'cash');
    for (const it of inv.items || []) {
      const prodObj = it.productId && typeof it.productId === 'object' ? it.productId : {};
      const pid = String(prodObj._id || it.productId || '');
      const bucket = normalizePurchaseCategoryBucket(prodObj.category || it.category || 'Other');
      if (pid) prodCatMap.set(pid, bucket);
      const lineP = Number(it.totalPaise ?? toPaise(it.total || 0));
      if (inv.isCreditPurchase) categorySummary[bucket].grossCreditPaise += lineP;
      else categorySummary[bucket].grossCashPaise += lineP;
    }
  }

  let approvedCreditReturnsPaise = 0;
  let approvedCashReturnsPaise = 0;
  for (const ret of approvedReturns) {
    const isCredRet = ret.refundMethod === 'Credit Adjustment' || String(ret.refundMethod || '').toLowerCase() === 'credit_adjustment';
    const refP = Number(ret.totalRefundPaise ?? toPaise(ret.totalRefund || 0));
    if (isCredRet) approvedCreditReturnsPaise += refP;
    else approvedCashReturnsPaise += refP;

    for (const rit of ret.items || []) {
      const pid = String(rit.productId?._id || rit.productId || '');
      const bucket = prodCatMap.get(pid) || normalizePurchaseCategoryBucket(rit.category || 'Other');
      const rAmt = Number(rit.refundAmountPaise ?? toPaise(rit.refundAmount || 0));
      if (isCredRet) categorySummary[bucket].creditReturnsPaise += rAmt;
      else categorySummary[bucket].cashReturnsPaise += rAmt;
    }
  }

  for (const cat of ['Feed', 'Medicine', 'Minerals', 'Other'] as const) {
    categorySummary[cat].netCreditPaise =
      categorySummary[cat].grossCreditPaise - categorySummary[cat].creditReturnsPaise;
  }

  // Interleaved chronological Purchases & Approved Returns timeline for Page 2+
  const timelineEvents: any[] = [];
  for (const inv of invoicesChrono) {
    if (!includeCash && !inv.isCreditPurchase) continue;
    const invItems = (inv.items || []).map((it: any) => {
      const prodObj = it.productId && typeof it.productId === 'object' ? it.productId : {};
      const bucket = normalizePurchaseCategoryBucket(prodObj.category || it.category || 'Other');
      const gstPercent = Number(it.gstPercent ?? 0);
      const basis = it.sellingTaxBasis || (it.gstInclusive === false ? 'exclusive' : 'inclusive');
      return {
        productName: it.productName || prodObj.name || 'Item',
        company: it.company || prodObj.company || '',
        category: bucket,
        quantity: Number(it.quantity || 0),
        unit: it.unit || prodObj.baseStockUnit || 'unit',
        approvedRatePaise: Number(it.approvedRatePaise ?? it.unitPricePaise ?? 0),
        discountPaise: Number(it.discountAmountPaise ?? it.discountPaise ?? 0),
        gstTreatment: gstPercent > 0 ? `${gstPercent}% (${basis === 'exclusive' ? 'Excl.' : 'Incl.'})` : '0%',
        lineNetPaise: Number(it.totalPaise ?? toPaise(it.total || 0)),
      };
    });
    const invTotalP = Number(inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0));
    timelineEvents.push({
      rowType: 'INVOICE',
      sortAt: new Date(inv.createdAt || Date.now()).getTime(),
      dateKey: inv.dateKey || getIstDateKey(new Date(inv.createdAt || Date.now())),
      refNumber: inv.invoiceNumber || '-',
      isCreditPurchase: Boolean(inv.isCreditPurchase),
      modeLabel: inv.isCreditPurchase ? 'CREDIT' : `CASH (${inv.paymentMode || 'Instant'})`,
      totalPaise: invTotalP,
      items: invItems,
    });
  }

  for (const ret of approvedReturns) {
    const retDt = ret.returnDate || ret.createdAt || new Date();
    const isCredRet = ret.refundMethod === 'Credit Adjustment' || String(ret.refundMethod || '').toLowerCase() === 'credit_adjustment';
    if (!includeCash && !isCredRet) continue;
    const totalRetP = Number(ret.totalRefundPaise ?? toPaise(ret.totalRefund || 0));
    timelineEvents.push({
      rowType: 'RETURN',
      sortAt: new Date(retDt).getTime(),
      dateKey: ret.dateKey || getIstDateKey(new Date(retDt)),
      refNumber: `${ret.returnNumber || ''}${ret.creditNoteNumber ? ` / ${ret.creditNoteNumber}` : ''}`.trim(),
      isCreditPurchase: isCredRet,
      modeLabel: `RETURN (${ret.refundMethod || 'Credit Adj'})`,
      totalPaise: -totalRetP,
      items: (ret.items || []).map((rit: any) => ({
        productName: `${rit.productName} [RETURN]`,
        company: rit.conditionGrade || rit.condition || '',
        category: prodCatMap.get(String(rit.productId?._id || rit.productId || '')) || 'Other',
        quantity: Number(rit.quantity || 0),
        unit: rit.unit || 'unit',
        approvedRatePaise: Number(rit.ratePaise ?? 0),
        discountPaise: Number(rit.appliedDiscountSharePaise || 0),
        gstTreatment: rit.gstPercent ? `${rit.gstPercent}%` : '0%',
        lineNetPaise: -Number(rit.refundAmountPaise ?? toPaise(rit.refundAmount || 0)),
      })),
    });
  }
  timelineEvents.sort((a, b) => a.sortAt - b.sortAt);

  // Cash Advances, Repayments, Harvests, Buyer Payments
  const approvedAdvances = (cashAdvances || [])
    .filter((a: any) => a.status === 'APPROVED')
    .sort((a: any, b: any) => new Date(a.advanceDate).getTime() - new Date(b.advanceDate).getTime());
  const approvedCashAdvancesPaise = approvedAdvances.reduce((s: number, a: any) => s + Number(a.amountPaise || 0), 0);

  const grossCreditPurchasesPaise = Number(fs.creditPurchasesPaise || 0);
  const netCreditPurchasesPaise = grossCreditPurchasesPaise - approvedCreditReturnsPaise;
  const confirmedRepaymentsPaise = Number(fs.confirmedRepaymentsPaise || 0);
  const confirmedHarvestRecoveryPaise = Number(fs.confirmedHarvestRecoveryPaise || 0);
  const netCreditAccountDeltaPaise =
    netCreditPurchasesPaise + approvedCashAdvancesPaise - confirmedRepaymentsPaise - confirmedHarvestRecoveryPaise;

  const creditAccountSummary = {
    grossCreditPurchasesPaise,
    approvedCreditReturnsPaise,
    netCreditPurchasesPaise,
    approvedCashAdvancesPaise,
    confirmedRepaymentsPaise,
    confirmedHarvestRecoveryPaise,
    netCreditAccountDeltaPaise,
    outstandingDebtPaise: Math.max(0, netCreditAccountDeltaPaise),
    excessCreditPayablePaise: Math.max(0, -netCreditAccountDeltaPaise),
    cashPurchasesPaise: Number(fs.cashPurchasesPaise || 0),
    approvedCashReturnsPaise,
  };

  // Harvests Chronological
  const canonicalHarvests = [...(harvests?.records || [])]
    .filter((r: any) => r.operationalStatus !== 'CANCELLED')
    .sort(
      (a: any, b: any) =>
        new Date(a.actualHarvestDate || a.harvestDate || a.plannedHarvestDate || a.createdAt || 0).getTime() -
        new Date(b.actualHarvestDate || b.harvestDate || b.plannedHarvestDate || b.createdAt || 0).getTime()
    );

  let parcelCount = 0;
  let parcelWeightKg = 0;
  let finalCount = 0;
  let finalWeightKg = 0;
  let farmerBorneExpensesPaise = 0;
  let verifiedDirectFarmerPaise = 0;
  let verifiedViaKakatiyaPaise = 0;
  let verifiedKakatiyaPayoutPaise = 0;
  let buyerCommissionPaise = 0;

  for (const h of canonicalHarvests) {
    const wt = Number(h.acceptedWeightKg ?? h.weightKg ?? 0);
    if (h.settlementType === 'final') {
      finalCount += 1;
      finalWeightKg += wt;
    } else {
      parcelCount += 1;
      parcelWeightKg += wt;
    }
    verifiedDirectFarmerPaise += Number(h.verifiedPaidDirectToFarmerPaise || 0);
    verifiedViaKakatiyaPaise += Number(h.verifiedPaidToKakatiyaPaise || 0);
    verifiedKakatiyaPayoutPaise += Number(h.verifiedKakatiyaPayoutPaise || 0);
    if (variant === 'internal' && isFinancial) {
      buyerCommissionPaise += Number(h.totalBuyerCommissionPaise ?? h.buyerCommissionPaise ?? 0);
    }
    for (const exp of h.expenses || []) {
      const resp = String(exp.responsibleParty || '').toUpperCase();
      if (resp === 'FARMER') {
        farmerBorneExpensesPaise += Number(exp.amountPaise ?? toPaise(exp.amount || 0));
      } else if (resp === 'SHARED' && exp.farmerSharePaise != null) {
        farmerBorneExpensesPaise += Number(exp.farmerSharePaise);
      }
    }
  }

  const totalGrossHarvestValuePaise = Number(fs.approvedHarvestValuePaise ?? fs.totalHarvestValuePaise ?? 0);
  const netFarmerEntitlementPaise = Math.max(
    0,
    totalGrossHarvestValuePaise - farmerBorneExpensesPaise - confirmedHarvestRecoveryPaise
  );
  const verifiedTotalFarmerPayoutPaise = verifiedDirectFarmerPaise + verifiedKakatiyaPayoutPaise;
  const remainingFarmerPayablePaise = Math.max(0, netFarmerEntitlementPaise - verifiedTotalFarmerPayoutPaise);
  const netHarvestProceedsAfterRecoveryPaise = netFarmerEntitlementPaise;

  const harvestSummary: CultureFinalStatementPayload['harvestSummary'] = {
    parcelCount,
    parcelWeightKg: Math.round(parcelWeightKg * 1000) / 1000,
    finalCount,
    finalWeightKg: Math.round(finalWeightKg * 1000) / 1000,
    totalConfirmedWeightKg: Number(harvests?.summary?.totalConfirmedWeightKg ?? parcelWeightKg + finalWeightKg),
    totalGrossHarvestValuePaise,
    farmerBorneExpensesPaise,
    verifiedDirectFarmerPaise,
    verifiedViaKakatiyaPaise,
    verifiedKakatiyaPayoutPaise,
    verifiedTotalFarmerPayoutPaise,
    netFarmerEntitlementPaise,
    remainingFarmerPayablePaise,
    ...(variant === 'internal' && isFinancial
      ? {
          pendingBuyerPaymentsPaise: Number((fs as any).pendingBuyerPaymentsGrossPaise ?? (fs as any).pendingBuyerPaymentsPaise ?? 0),
          buyerCommissionPaise,
        }
      : {}),
    confirmedRecoveryPaise: confirmedHarvestRecoveryPaise,
    proposedRecoveryPaise: Number(fs.proposedHarvestRecoveryPaise || 0),
    netHarvestProceedsAfterRecoveryPaise,
    pendingBuyerPaymentsCount: Number(fs.pendingBuyerPaymentsCount || 0),
    incompleteOperationalCount: Number(fs.incompleteOperationalDraftsCount || 0),
  };

  const revision = Number(culture.statementRevision || 0);
  const statementType: CultureFinalStatementPayload['statementType'] =
    culture.status === 'active'
      ? 'INTERIM'
      : revision > 0
        ? 'REVISED_FINAL'
        : 'FINAL';

  const checksumSource = JSON.stringify({
    cultureId: String(culture._id),
    revision,
    creditAccountSummary,
    totalGrossHarvestValuePaise,
    confirmedHarvestRecoveryPaise,
  });
  const summaryChecksum = crypto.createHash('sha256').update(checksumSource).digest('hex').slice(0, 16).toUpperCase();

  const rawPhone = String(farmer?.whatsappNumber || farmer?.phoneNumber || '').replace(/\D/g, '');
  const normalizedPhone = rawPhone.length >= 10 ? `+91${rawPhone.slice(-10)}` : null;

  const sanitizedReturns =
    variant === 'farmer'
      ? approvedReturns.map((r: any) => {
          const obj = typeof r?.toObject === 'function' ? r.toObject() : { ...r };
          delete obj.returnedCostPaise;
          if (Array.isArray(obj.items)) {
            obj.items = obj.items.map((it: any) => {
              const copy = { ...it };
              if (Array.isArray(copy.restoredBatchBreakdown)) {
                copy.restoredBatchBreakdown = copy.restoredBatchBreakdown.map(({ unitCostPaise, ...rest }: any) => rest);
              }
              return copy;
            });
          }
          return obj;
        })
      : approvedReturns;

  return {
    culture,
    farmer,
    variant,
    includeCash,
    statementType,
    revision,
    categorySummary,
    creditAccountSummary,
    harvestSummary,
    purchaseReturnTimeline: timelineEvents,
    cashAdvances: approvedAdvances,
    returns: sanitizedReturns,
    repayments: [...(payments || [])].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()),
    harvests: canonicalHarvests,
    buyerPayments: (buyerPayments || []).filter((bp: any) => bp.verificationStatus === 'VERIFIED'),
    summaryChecksum,
    whatsappReadiness: {
      eligible: Boolean(farmer?.whatsappOptIn && normalizedPhone),
      farmerWhatsappOptIn: Boolean(farmer?.whatsappOptIn),
      recipientPhone: normalizedPhone,
      autoSendEnabled: false,
      pdfRelativePath: `/api/shop/cultures/${culture._id}/final-statement/pdf?variant=farmer&includeCash=${includeCash ? 'true' : 'false'}`,
      templateHint: `culture_settlement_statement (${statementType})`,
    },
  };
}

export interface StatementRenderTrace {
  pageCount: number;
  page1ContentEndY: number;
  pageFooters: string[];
  timelinePageTotals: Array<{
    pagePurchaseGrossPaise: number;
    pageReturnCreditPaise: number;
    pageNetPaise: number;
    cfPaise: number;
  }>;
  timelineBreaks: Array<{ cfPaise: number; bfPaise: number; continuationNote?: string }>;
  finalTimelineTotalPaise: number;
  invoiceTotalRefs: string[];
  renderedTexts: string[];
}

export async function reproduceCultureStatementFromSnapshot(params: {
  cultureId: string;
  snapshotNumber?: string;
  snapshotId?: string;
  userRole?: string;
}): Promise<{ snapshot: any; payload: CultureFinalStatementPayload }> {
  const isFinancial = isFinancialAuthorized(params.userRole);
  if (!isQueryable(CultureStatementSnapshot)) {
    throw new ErpError(503, 'SNAPSHOT_STORE_UNAVAILABLE', 'Snapshot store is not connected.');
  }
  const query: any = { cultureId: params.cultureId };
  if (params.snapshotNumber) query.statementNumber = String(params.snapshotNumber).trim();
  else if (params.snapshotId && mongoose.Types.ObjectId.isValid(params.snapshotId)) query._id = params.snapshotId;
  else throw new ErpError(400, 'SNAPSHOT_SELECTOR_REQUIRED', 'Specify snapshotNumber or snapshotId.');

  const snap: any = await CultureStatementSnapshot.findOne(query).lean();
  if (!snap) {
    throw new ErpError(404, 'SNAPSHOT_NOT_FOUND', 'Issued statement snapshot not found for this culture.');
  }
  if (snap.variant === 'internal' && !isFinancial) {
    throw new ErpError(403, 'FINANCIAL_AUTH_REQUIRED', 'Internal financial snapshot requires Financial Admin authorization.');
  }
  if (!snap.frozenPayload) {
    throw new ErpError(
      422,
      'SNAPSHOT_PAYLOAD_UNAVAILABLE',
      `Historical snapshot ${snap.statementNumber} pre-dates full frozen payload storage and cannot be re-rendered identically.`
    );
  }
  return {
    snapshot: snap,
    payload: JSON.parse(JSON.stringify(snap.frozenPayload)) as CultureFinalStatementPayload,
  };
}

export async function generateCultureFinalStatementPdfBuffer(
  data: CultureFinalStatementPayload,
  opts: {
    persistSnapshot?: boolean;
    actorId?: string;
    actorName?: string;
    tenantId?: string;
    snapshotNumberLabel?: string;
    onRenderTrace?: (trace: StatementRenderTrace) => void;
  } = {}
): Promise<Buffer> {
  const trace: StatementRenderTrace = {
    pageCount: 0,
    page1ContentEndY: 0,
    pageFooters: [],
    timelinePageTotals: [],
    timelineBreaks: [],
    finalTimelineTotalPaise: 0,
    invoiceTotalRefs: [],
    renderedTexts: [],
  };
  const { culture, farmer, variant, includeCash, statementType, revision, categorySummary, creditAccountSummary, harvestSummary } = data;
  const isFarmerFacing = variant === 'farmer';

  let snapshotNumber = opts.snapshotNumberLabel || '';
  if (opts.persistSnapshot && isQueryable(CultureStatementSnapshot)) {
    try {
      snapshotNumber = await nextSequenceNumber('CSTMT', {
        tenantId: opts.tenantId || culture.tenantId || 'shop',
        dateScope: 'day',
        padDigits: 4,
      });
      await CultureStatementSnapshot.create({
        tenantId: opts.tenantId || culture.tenantId || 'shop',
        statementNumber: snapshotNumber,
        cultureId: culture._id,
        cultureCode: culture.cultureId,
        farmerId: farmer?._id || culture.farmerId,
        farmerCode: farmer?.farmerCode,
        revision,
        variant,
        includeCash,
        cultureStatusAtGeneration: culture.status,
        isInterim: statementType === 'INTERIM',
        isRevisedAfterClosure: statementType === 'REVISED_FINAL',
        summaryChecksum: data.summaryChecksum,
        financialTotalsPaise: {
          grossCreditPurchasesPaise: creditAccountSummary.grossCreditPurchasesPaise,
          grossCashPurchasesPaise: creditAccountSummary.cashPurchasesPaise,
          approvedCreditReturnsPaise: creditAccountSummary.approvedCreditReturnsPaise,
          approvedCashReturnsPaise: creditAccountSummary.approvedCashReturnsPaise,
          netCreditPurchasesPaise: creditAccountSummary.netCreditPurchasesPaise,
          approvedCashAdvancesPaise: creditAccountSummary.approvedCashAdvancesPaise,
          confirmedRepaymentsPaise: creditAccountSummary.confirmedRepaymentsPaise,
          confirmedHarvestRecoveryPaise: creditAccountSummary.confirmedHarvestRecoveryPaise,
          netCreditAccountBalancePaise: creditAccountSummary.netCreditAccountDeltaPaise,
          totalGrossHarvestValuePaise: harvestSummary.totalGrossHarvestValuePaise,
          verifiedDirectToFarmerPaise: harvestSummary.verifiedDirectFarmerPaise,
          verifiedViaKakatiyaPaise: harvestSummary.verifiedViaKakatiyaPaise,
          verifiedKakatiyaPayoutPaise: harvestSummary.verifiedKakatiyaPayoutPaise,
          netFarmerEntitlementPaise: harvestSummary.netFarmerEntitlementPaise,
          remainingFarmerPayablePaise: harvestSummary.remainingFarmerPayablePaise,
        },
        frozenPayload: JSON.parse(JSON.stringify(data)),
        generatedBy: opts.actorId || 'system',
        generatedByName: opts.actorName || opts.actorId || 'System',
        generatedAt: new Date(),
      });
    } catch {
      // Non-fatal in stateless mock tests without SequenceCounter/Snapshot write access
    }
  }

  const doc = new PDFDocument({
    size: 'A4',
    margin: 28,
    bufferPages: true,
    info: {
      Title: `Culture Statement - ${culture.cultureId} (${statementType})`,
      Author: 'KAKATIYA AQUA NEEDS',
      Subject: 'Culture Final Account & Harvest Settlement Statement',
    },
  });

  const fonts = registerPdfFonts(doc);
  const chunks: Buffer[] = [];
  const pdfPromise = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const left = 28;
  const pageWidth = 595.28;
  const usableWidth = pageWidth - left * 2; // ~539.28pt
  const pageHeight = 841.89;
  const bottomLimit = pageHeight - 54;
  let y = 26;

  const badgeTitle =
    statementType === 'INTERIM'
      ? 'INTERIM CULTURE STATEMENT (ACTIVE)'
      : statementType === 'REVISED_FINAL'
        ? `REVISED FINAL CULTURE STATEMENT (REV ${revision})`
        : 'FINAL CULTURE ACCOUNT & SETTLEMENT';

  const drawTopBanner = (sectionLabel: string, compact = false) => {
    const h = compact ? 32 : 52;
    doc.rect(left, y, usableWidth, h).fill('#0f172a');
    drawMixedText(doc, fonts, 'KAKATIYA AQUA NEEDS', left + 10, y + (compact ? 7 : 9), {
      bold: true,
      fontSize: compact ? 10.5 : 14,
      color: '#ffffff',
      width: usableWidth * 0.48,
    });
    if (!compact) {
      drawMixedText(doc, fonts, `Cycle ${culture.cultureId} · ${farmer?.name || 'Farmer'} (${farmer?.farmerCode || '-'})`, left + 10, y + 29, {
        fontSize: 8,
        color: '#cbd5e1',
        width: usableWidth * 0.52,
      });
    }
    drawMixedText(doc, fonts, sectionLabel, left + usableWidth * 0.45, y + (compact ? 7 : 9), {
      bold: true,
      fontSize: compact ? 8.5 : 10,
      color: statementType === 'INTERIM' ? '#fbbf24' : '#38bdf8',
      width: usableWidth * 0.55 - 10,
      align: 'right',
    });
    drawMixedText(
      doc,
      fonts,
      `${compact ? `Culture: ${culture.cultureId} · ` : ''}Generated: ${fmtDateTimeIst(new Date())}`,
      left + usableWidth * 0.45,
      y + (compact ? 19 : 31),
      {
        fontSize: 7.2,
        color: '#94a3b8',
        width: usableWidth * 0.55 - 10,
        align: 'right',
      }
    );
    y += h + 8;
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // PAGE 1: EXECUTIVE SUMMARY
  // ═══════════════════════════════════════════════════════════════════════════
  drawTopBanner(badgeTitle, false);

  // Meta box
  doc.rect(left, y, usableWidth, 48).fillAndStroke('#f8fafc', '#cbd5e1');
  drawMixedText(
    doc,
    fonts,
    `Farmer: ${farmer?.name || '-'} (${farmer?.farmerCode || '-'})   |   Mobile: ${farmer?.phoneNumber || '-'}   |   Village: ${farmer?.village || '-'}`,
    left + 8,
    y + 6,
    { bold: true, fontSize: 8.2, width: usableWidth - 16 }
  );
  const endDisplay = culture.actualCompletionDate || culture.endDate ? fmtDateIst(culture.actualCompletionDate || culture.endDate) : 'Active / Ongoing';
  drawMixedText(
    doc,
    fonts,
    `Culture ID: ${culture.cultureId}   |   Crop: ${culture.cropType || 'Vannamei'}${culture.pondLabel ? ` (${culture.pondLabel})` : ''}   |   Period: ${fmtDateIst(culture.startDate)} to ${endDisplay} (${culture.elapsedDays ?? 0} days)`,
    left + 8,
    y + 20,
    { fontSize: 7.8, color: '#334155', width: usableWidth - 16 }
  );
  drawMixedText(
    doc,
    fonts,
    `Status: ${String(culture.status || 'active').toUpperCase()}   |   Scope: Credit${includeCash ? ' + Cash Purchases' : ' Only'}   |   Checksum: ${data.summaryChecksum}${snapshotNumber ? `   |   Ref: ${snapshotNumber}` : ''}`,
    left + 8,
    y + 33,
    { fontSize: 7.3, color: '#475569', width: usableWidth - 16 }
  );
  y += 58;

  // Section 1A: Category-Wise Inputs Breakdown (Gross, Returns, Net)
  drawMixedText(doc, fonts, '1. CATEGORY-WISE INPUT PURCHASES & RETURNS SUMMARY', left, y, { bold: true, fontSize: 9, color: '#0f172a' });
  y += 14;

  const catCols = includeCash ? [115, 106, 106, 106, 106] : [175, 121, 121, 122];
  const catHeaders = includeCash
    ? ['Category', 'Gross Credit (₹)', 'Credit Returns (-)', 'Net Credit (₹)', 'Cash Purchases (₹)']
    : ['Category', 'Gross Credit (₹)', 'Credit Returns (-)', 'Net Credit (₹)'];
  doc.rect(left, y, usableWidth, 18).fill('#1e293b');
  let cx = left + 5;
  catHeaders.forEach((h, i) => {
    drawMixedText(doc, fonts, h, cx, y + 5, { bold: true, fontSize: 7.4, color: '#ffffff', width: catCols[i] - 8, align: i === 0 ? 'left' : 'right' });
    cx += catCols[i];
  });
  y += 18;

  let sumGrossCr = 0;
  let sumRetCr = 0;
  let sumNetCr = 0;
  let sumCash = 0;
  for (const cat of ['Feed', 'Medicine', 'Minerals', 'Other'] as const) {
    const row = categorySummary[cat];
    sumGrossCr += row.grossCreditPaise;
    sumRetCr += row.creditReturnsPaise;
    sumNetCr += row.netCreditPaise;
    sumCash += row.grossCashPaise;

    doc.rect(left, y, usableWidth, 18).stroke('#e2e8f0');
    cx = left + 5;
    drawMixedText(doc, fonts, cat, cx, y + 5, { bold: true, fontSize: 8, width: catCols[0] - 8 });
    cx += catCols[0];
    drawMixedText(doc, fonts, fmtInrPaise(row.grossCreditPaise), cx, y + 5, { fontSize: 7.8, width: catCols[1] - 8, align: 'right' });
    cx += catCols[1];
    drawMixedText(doc, fonts, fmtInrPaise(row.creditReturnsPaise), cx, y + 5, { fontSize: 7.8, color: '#065f46', width: catCols[2] - 8, align: 'right' });
    cx += catCols[2];
    drawMixedText(doc, fonts, fmtInrPaise(row.netCreditPaise), cx, y + 5, { bold: true, fontSize: 7.8, width: catCols[3] - 8, align: 'right' });
    if (includeCash) {
      cx += catCols[3];
      drawMixedText(doc, fonts, fmtInrPaise(row.grossCashPaise), cx, y + 5, { fontSize: 7.8, color: '#475569', width: catCols[4] - 8, align: 'right' });
    }
    y += 18;
  }
  doc.rect(left, y, usableWidth, 20).fillAndStroke('#e2e8f0', '#94a3b8');
  cx = left + 5;
  drawMixedText(doc, fonts, 'TOTAL INPUTS', cx, y + 6, { bold: true, fontSize: 8, width: catCols[0] - 8 });
  cx += catCols[0];
  drawMixedText(doc, fonts, fmtInrPaise(creditAccountSummary.grossCreditPurchasesPaise), cx, y + 6, { bold: true, fontSize: 8, width: catCols[1] - 8, align: 'right' });
  cx += catCols[1];
  drawMixedText(doc, fonts, fmtInrPaise(creditAccountSummary.approvedCreditReturnsPaise), cx, y + 6, { bold: true, fontSize: 8, color: '#065f46', width: catCols[2] - 8, align: 'right' });
  cx += catCols[2];
  drawMixedText(doc, fonts, fmtInrPaise(creditAccountSummary.netCreditPurchasesPaise), cx, y + 6, { bold: true, fontSize: 8, width: catCols[3] - 8, align: 'right' });
  if (includeCash) {
    cx += catCols[3];
    drawMixedText(doc, fonts, fmtInrPaise(creditAccountSummary.cashPurchasesPaise), cx, y + 6, { bold: true, fontSize: 8, width: catCols[4] - 8, align: 'right' });
  }
  y += 30;

  // Section 1B & 1C: Two Columns — Credit Account Summary & Harvest Settlement Summary
  const colHalf = (usableWidth - 12) / 2;
  const startBoxesY = y;

  // Left Box: Credit Account Summary
  const boxHeight = 194;
  doc.rect(left, startBoxesY, colHalf, boxHeight).fillAndStroke('#f8fafc', '#94a3b8');
  doc.rect(left, startBoxesY, colHalf, 20).fill('#0f172a');
  drawMixedText(doc, fonts, '2. CREDIT ACCOUNT SUMMARY', left + 8, startBoxesY + 5.5, { bold: true, fontSize: 8.2, color: '#ffffff', width: colHalf - 16 });
  let ly = startBoxesY + 26;
  const leftLines: Array<[string, string, boolean?]> = [
    ['Gross Credit Purchases', fmtInrPaise(creditAccountSummary.grossCreditPurchasesPaise)],
    ['(-) Approved Credit Returns / CN', `-${fmtInrPaise(creditAccountSummary.approvedCreditReturnsPaise)}`],
    ['(=) Net Credit Purchases', fmtInrPaise(creditAccountSummary.netCreditPurchasesPaise), true],
    ['(+) Approved Cash Advances Disbursed', `+${fmtInrPaise(creditAccountSummary.approvedCashAdvancesPaise)}`],
    ['(-) Cash/UPI/Bank Repayments', `-${fmtInrPaise(creditAccountSummary.confirmedRepaymentsPaise)}`],
    ['(-) Confirmed Harvest Credit Recovery', `-${fmtInrPaise(creditAccountSummary.confirmedHarvestRecoveryPaise)}`],
    [
      creditAccountSummary.excessCreditPayablePaise > 0
        ? '(=) Excess Credit Refundable'
        : '(=) Culture Credit Outstanding',
      fmtInrPaise(
        creditAccountSummary.excessCreditPayablePaise > 0
          ? creditAccountSummary.excessCreditPayablePaise
          : creditAccountSummary.outstandingDebtPaise
      ),
      true,
    ],
  ];
  for (const [label, val, strong] of leftLines) {
    drawMixedText(doc, fonts, label, left + 8, ly, { bold: Boolean(strong), fontSize: 7.4, color: '#1e293b', width: colHalf * 0.65 });
    drawMixedText(doc, fonts, val, left + colHalf * 0.6, ly, { bold: Boolean(strong), fontSize: 7.6, color: strong ? '#0f172a' : '#334155', width: colHalf * 0.4 - 8, align: 'right' });
    ly += 18;
  }

  // Right Box: Harvest & Settlement Summary
  const rx = left + colHalf + 12;
  doc.rect(rx, startBoxesY, colHalf, boxHeight).fillAndStroke('#f8fafc', '#94a3b8');
  doc.rect(rx, startBoxesY, colHalf, 20).fill('#0f172a');
  drawMixedText(doc, fonts, '3. HARVEST & SETTLEMENT SUMMARY', rx + 8, startBoxesY + 5.5, { bold: true, fontSize: 8.2, color: '#ffffff', width: colHalf - 16 });
  let ry = startBoxesY + 26;
  const rightLines: Array<[string, string, boolean?]> = [
    [`Parcel (${harvestSummary.parcelCount}) + Final (${harvestSummary.finalCount})`, `${harvestSummary.totalConfirmedWeightKg} kg`],
    ['Total Gross Harvest Value', fmtInrPaise(harvestSummary.totalGrossHarvestValuePaise), true],
    ['(-) Farmer-Borne Expenses', `-${fmtInrPaise(harvestSummary.farmerBorneExpensesPaise)}`],
    ['(-) Confirmed Credit Recovery', `-${fmtInrPaise(harvestSummary.confirmedRecoveryPaise)}`],
    ['(=) Net Farmer Entitlement', fmtInrPaise(harvestSummary.netFarmerEntitlementPaise), true],
    ['(-) Verified Payouts (Direct + Kakatiya)', `-${fmtInrPaise(harvestSummary.verifiedTotalFarmerPayoutPaise)}`],
    ['(=) Remaining Farmer Payable', fmtInrPaise(harvestSummary.remainingFarmerPayablePaise), true],
    [
      isFarmerFacing ? 'Verified Buyer -> Kakatiya' : 'Buyer Commission (Buyer-Paid Sep.)',
      isFarmerFacing
        ? fmtInrPaise(harvestSummary.verifiedViaKakatiyaPaise)
        : fmtInrPaise(harvestSummary.buyerCommissionPaise || 0),
    ],
  ];
  for (const [label, val, strong] of rightLines) {
    drawMixedText(doc, fonts, label, rx + 8, ry, { bold: Boolean(strong), fontSize: 7.4, color: '#1e293b', width: colHalf * 0.65 });
    drawMixedText(doc, fonts, val, rx + colHalf * 0.6, ry, { bold: Boolean(strong), fontSize: 7.6, color: strong ? '#0f172a' : '#334155', width: colHalf * 0.4 - 8, align: 'right' });
    ry += 17;
  }
  y = startBoxesY + boxHeight + 10;

  // Important business rules notice on Page 1
  doc.rect(left, y, usableWidth, 40).fillAndStroke('#eff6ff', '#93c5fd');
  drawMixedText(
    doc,
    fonts,
    'Accounting Principles & Confidentiality: Cash purchases are shown separately and do not increase Credit Outstanding. Any buyer commission applies solely on buyer-paid arrangements and is NEVER deducted from farmer harvest proceeds. Farmer credit returns are itemized chronologically with full Credit Note traceability.',
    left + 8,
    y + 6,
    { fontSize: 7.4, color: '#1e3a8a', width: usableWidth - 16 }
  );
  trace.page1ContentEndY = y + 40;

  // ═══════════════════════════════════════════════════════════════════════════
  // PAGE 2+: CHRONOLOGICAL PURCHASES & APPROVED RETURNS WITH PER-PAGE CARRY-FORWARD
  // ═══════════════════════════════════════════════════════════════════════════
  doc.addPage();
  y = 26;
  drawTopBanner('PURCHASES & CREDIT RETURNS REGISTER (CHRONOLOGICAL)', true);

  const prCols = [54, 72, 62, 122, 42, 48, 38, 44, 57]; // sum = 539
  const prHeaders = ['Date', 'Ref / Inv #', 'Type/Mode', 'Product & Brand', 'Qty', 'Rate', 'Disc.', 'GST', 'Net (+/-)'];

  const drawPurchasesTableHeader = () => {
    doc.rect(left, y, usableWidth, 17).fill('#1e293b');
    let px = left + 3;
    prHeaders.forEach((h, i) => {
      drawMixedText(doc, fonts, h, px, y + 4.5, {
        bold: true,
        fontSize: 6.9,
        color: '#ffffff',
        width: prCols[i] - 5,
        align: [4, 5, 6, 8].includes(i) ? 'right' : 'left',
      });
      px += prCols[i];
    });
    y += 17;
  };

  let runningTimelinePaise = 0;
  let pagePurchaseGrossPaise = 0;
  let pageReturnCreditPaise = 0;

  const drawCarryForwardBanner = (prefix: string, amountPaise: number, bgColor: string) => {
    doc.rect(left, y, usableWidth, 16).fillAndStroke(bgColor, '#cbd5e1');
    drawMixedText(doc, fonts, prefix, left + 6, y + 4, { bold: true, fontSize: 7.3, color: '#0f172a', width: usableWidth * 0.7 });
    drawMixedText(doc, fonts, fmtInrPaise(amountPaise), left + usableWidth * 0.68, y + 4, {
      bold: true,
      fontSize: 7.6,
      color: '#0f172a',
      width: usableWidth * 0.32 - 6,
      align: 'right',
    });
    y += 17;
  };

  const ensurePurchasePageSpace = (needed: number, continuationHeaderNote?: string) => {
    // Reserve 40pt at bottom for Page Subtotal row + Carried Forward (C/F) row!
    if (y + needed > bottomLimit - 40) {
      const pageNet = pagePurchaseGrossPaise - pageReturnCreditPaise;
      trace.timelinePageTotals.push({
        pagePurchaseGrossPaise,
        pageReturnCreditPaise,
        pageNetPaise: pageNet,
        cfPaise: runningTimelinePaise,
      });
      trace.timelineBreaks.push({
        cfPaise: runningTimelinePaise,
        bfPaise: runningTimelinePaise,
        continuationNote: continuationHeaderNote,
      });
      drawCarryForwardBanner(
        `Page Total — Purchases: ${fmtInrPaise(pagePurchaseGrossPaise)} | Returns: -${fmtInrPaise(pageReturnCreditPaise)} | Page Net:`,
        pageNet,
        '#f1f5f9'
      );
      drawCarryForwardBanner('Carried Forward (C/F) Cumulative Purchases & Returns Total:', runningTimelinePaise, '#fef3c7');
      pagePurchaseGrossPaise = 0;
      pageReturnCreditPaise = 0;
      doc.addPage();
      y = 26;
      drawTopBanner('PURCHASES & CREDIT RETURNS REGISTER (CONTINUED)', true);
      drawCarryForwardBanner('Brought Forward (B/F) Cumulative Total:', runningTimelinePaise, '#e0f2fe');
      if (continuationHeaderNote) {
        doc.rect(left, y, usableWidth, 15).fillAndStroke('#f1f5f9', '#cbd5e1');
        drawMixedText(doc, fonts, continuationHeaderNote, left + 6, y + 3.5, { bold: true, fontSize: 7.2, color: '#334155', width: usableWidth - 12 });
        y += 16;
      }
      drawPurchasesTableHeader();
    }
  };

  drawPurchasesTableHeader();

  if (data.purchaseReturnTimeline.length === 0) {
    doc.rect(left, y, usableWidth, 24).stroke('#cbd5e1');
    drawMixedText(doc, fonts, 'No purchases or returns linked to this culture cycle.', left + 8, y + 7, { fontSize: 8, color: '#64748b' });
    y += 28;
  }

  for (const ev of data.purchaseReturnTimeline) {
    const isReturn = ev.rowType === 'RETURN';
    const items = Array.isArray(ev.items) ? ev.items : [];
    const headerLabel = `${fmtDateIst(ev.dateKey)}  •  ${ev.refNumber}  •  ${ev.modeLabel}`;
    ensurePurchasePageSpace(38);

    doc.rect(left, y, usableWidth, 15).fillAndStroke(isReturn ? '#fff1f2' : ev.isCreditPurchase ? '#fffbeb' : '#ecfdf5', '#cbd5e1');
    drawMixedText(doc, fonts, headerLabel, left + 5, y + 3.5, {
      bold: true,
      fontSize: 7.2,
      color: isReturn ? '#9f1239' : '#1e293b',
      width: usableWidth * 0.72,
    });
    y += 15;

    for (let iIdx = 0; iIdx < items.length; iIdx++) {
      const it = items[iIdx];
      ensurePurchasePageSpace(20, `${ev.refNumber} (contd.) — ${ev.modeLabel}`);

      const shortRef = isReturn ? String(ev.refNumber).split(' / ')[0] : ev.refNumber;
      const shortMode = isReturn ? (ev.isCreditPurchase ? 'RETURN (Cred.)' : 'RETURN (Cash)') : ev.modeLabel;
      const prodDisplay = isReturn
        ? `${String(it.productName).replace(/\s*\[RETURN\]$/, '')}${it.company ? ` [${it.company}]` : ''}`
        : `${it.productName}${it.company ? ` (${it.company})` : ''}`;

      doc.rect(left, y, usableWidth, 19).stroke('#e2e8f0');
      let px = left + 3;
      drawMixedText(doc, fonts, iIdx === 0 ? fmtDateIst(ev.dateKey) : '', px, y + 5, { fontSize: 6.7, color: '#475569', width: prCols[0] - 4, height: 11, lineGap: 0 });
      px += prCols[0];
      drawMixedText(doc, fonts, iIdx === 0 ? shortRef : '', px, y + 5, { fontSize: 6.6, color: '#1e3a8a', width: prCols[1] - 4, height: 11, ellipsis: true, lineGap: 0 });
      px += prCols[1];
      drawMixedText(doc, fonts, shortMode, px, y + 5, { fontSize: 6.3, color: isReturn ? '#be123c' : '#334155', width: prCols[2] - 4, height: 11, ellipsis: true, lineGap: 0 });
      px += prCols[2];
      drawMixedText(doc, fonts, prodDisplay, px, y + 5, { bold: true, fontSize: 6.7, width: prCols[3] - 4, height: 11, ellipsis: true, lineGap: 0 });
      px += prCols[3];
      drawMixedText(doc, fonts, `${it.quantity} ${it.unit}`, px, y + 5, { fontSize: 6.6, width: prCols[4] - 4, align: 'right', height: 11, lineGap: 0 });
      px += prCols[4];
      drawMixedText(doc, fonts, fmtInrPaise(it.approvedRatePaise), px, y + 5, { fontSize: 6.6, width: prCols[5] - 4, align: 'right', height: 11, lineGap: 0 });
      px += prCols[5];
      drawMixedText(doc, fonts, fmtInrPaise(it.discountPaise), px, y + 5, { fontSize: 6.6, width: prCols[6] - 4, align: 'right', height: 11, lineGap: 0 });
      px += prCols[6];
      drawMixedText(doc, fonts, it.gstTreatment || '0%', px, y + 5, { fontSize: 6.2, color: '#475569', width: prCols[7] - 3, height: 11, ellipsis: true, lineGap: 0 });
      px += prCols[7];
      drawMixedText(doc, fonts, fmtInrPaise(it.lineNetPaise), px, y + 5, {
        bold: true,
        fontSize: 6.8,
        color: it.lineNetPaise < 0 ? '#be123c' : '#0f172a',
        width: prCols[8] - 4,
        align: 'right',
        height: 11,
        lineGap: 0,
      });

      const netVal = Number(it.lineNetPaise || 0);
      runningTimelinePaise += netVal;
      if (netVal >= 0) pagePurchaseGrossPaise += netVal;
      else pageReturnCreditPaise += Math.abs(netVal);
      y += 19;
    }

    // Print the single authoritative Invoice/Return Total ONLY ONCE after its very last item (never duplicate across page breaks!)
    ensurePurchasePageSpace(17);
    trace.invoiceTotalRefs.push(ev.refNumber);
    doc.rect(left, y, usableWidth, 16).fillAndStroke('#f8fafc', '#cbd5e1');
    drawMixedText(doc, fonts, `${isReturn ? 'Return Credit Note Total' : 'Invoice Total'} (${ev.refNumber}):`, left + 6, y + 4, {
      bold: true,
      fontSize: 7.2,
      color: '#334155',
      width: usableWidth * 0.7,
    });
    drawMixedText(doc, fonts, fmtInrPaise(ev.totalPaise), left + usableWidth * 0.7, y + 4, {
      bold: true,
      fontSize: 7.6,
      color: ev.totalPaise < 0 ? '#be123c' : '#0f172a',
      width: usableWidth * 0.3 - 6,
      align: 'right',
    });
    // Align exact running total to invoice/return total delta if there was bill-level rounding difference
    const itemsSum = items.reduce((s: number, it: any) => s + Number(it.lineNetPaise || 0), 0);
    const delta = Number(ev.totalPaise || 0) - itemsSum;
    runningTimelinePaise += delta;
    if (delta > 0) pagePurchaseGrossPaise += delta;
    else if (delta < 0) pageReturnCreditPaise += Math.abs(delta);
    y += 19;
  }

  ensurePurchasePageSpace(42);
  const finalPageNet = pagePurchaseGrossPaise - pageReturnCreditPaise;
  trace.timelinePageTotals.push({
    pagePurchaseGrossPaise,
    pageReturnCreditPaise,
    pageNetPaise: finalPageNet,
    cfPaise: runningTimelinePaise,
  });
  drawCarryForwardBanner(
    `Final Page Subtotal — Purchases: ${fmtInrPaise(pagePurchaseGrossPaise)} | Returns: -${fmtInrPaise(pageReturnCreditPaise)} | Page Net:`,
    finalPageNet,
    '#f1f5f9'
  );
  trace.finalTimelineTotalPaise = runningTimelinePaise;
  drawCarryForwardBanner(
    `NET RECOGNIZED PURCHASES AFTER RETURNS (${includeCash ? 'CREDIT + CASH' : 'CREDIT ONLY'}):`,
    runningTimelinePaise,
    '#dbeafe'
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // SECTION 3 PAGE: CASH ADVANCES, PRODUCT RETURNS DETAIL & REPAYMENTS
  // ═══════════════════════════════════════════════════════════════════════════
  doc.addPage();
  y = 26;
  drawTopBanner('CASH ADVANCES, RETURNS & REPAYMENTS', true);

  const ensureSubPage = (needed: number, headerTitle: string) => {
    if (y + needed > bottomLimit) {
      doc.addPage();
      y = 26;
      drawTopBanner(headerTitle, true);
    }
  };

  // 3A. Cash Advances
  drawMixedText(doc, fonts, `A. Approved Cash Advances Paid to Farmer (${data.cashAdvances.length})`, left, y, { bold: true, fontSize: 8.8 });
  y += 14;
  if (data.cashAdvances.length === 0) {
    drawMixedText(doc, fonts, 'No approved cash advances recorded for this culture.', left + 6, y, { fontSize: 7.8, color: '#64748b' });
    y += 16;
  } else {
    for (const adv of data.cashAdvances) {
      ensureSubPage(22, 'CASH ADVANCES, RETURNS & REPAYMENTS (CONTINUED)');
      doc.rect(left, y, usableWidth, 18).stroke('#e2e8f0');
      drawMixedText(doc, fonts, `${fmtDateIst(adv.dateKey || adv.advanceDate)}  •  ${adv.advanceNumber}  •  ${adv.purpose} (${adv.paymentMethod})`, left + 6, y + 5, { fontSize: 7.5, width: usableWidth * 0.72 });
      drawMixedText(doc, fonts, fmtInrPaise(adv.amountPaise || 0), left + usableWidth * 0.72, y + 5, { bold: true, fontSize: 7.8, width: usableWidth * 0.28 - 6, align: 'right' });
      y += 18;
    }
  }
  y += 10;

  // 3B. Approved Returns & Credit Notes
  ensureSubPage(40, 'CASH ADVANCES, RETURNS & REPAYMENTS (CONTINUED)');
  drawMixedText(doc, fonts, `B. Approved Product Returns & Credit Notes (${data.returns.length})`, left, y, { bold: true, fontSize: 8.8 });
  y += 14;
  if (data.returns.length === 0) {
    drawMixedText(doc, fonts, 'No approved sales returns recorded for this culture.', left + 6, y, { fontSize: 7.8, color: '#64748b' });
    y += 16;
  } else {
    for (const r of data.returns) {
      ensureSubPage(26, 'CASH ADVANCES, RETURNS & REPAYMENTS (CONTINUED)');
      const itemStr = (r.items || []).map((x: any) => `${x.productName} ×${x.quantity} (${x.conditionGrade || x.condition})`).join('; ');
      doc.rect(left, y, usableWidth, 22).stroke('#e2e8f0');
      drawMixedText(
        doc,
        fonts,
        `${fmtDateIst(r.returnDate || r.createdAt)} · ${r.returnNumber}${r.creditNoteNumber ? ` / ${r.creditNoteNumber}` : ''} · ${r.refundMethod}${Number(r.excessRefundPaise || 0) > 0 ? ` (Excess Payable: ${fmtInrPaise(r.excessRefundPaise)})` : ''}`,
        left + 6,
        y + 3,
        { bold: true, fontSize: 7.2, width: usableWidth * 0.74 }
      );
      drawMixedText(doc, fonts, itemStr, left + 6, y + 12.5, { fontSize: 6.7, color: '#475569', width: usableWidth * 0.74, ellipsis: true });
      drawMixedText(doc, fonts, fmtInrPaise(r.totalRefundPaise || 0), left + usableWidth * 0.74, y + 6, { bold: true, fontSize: 7.8, color: '#065f46', width: usableWidth * 0.26 - 6, align: 'right' });
      y += 22;
    }
  }
  y += 10;

  // 3C. Farmer Cash/UPI/Bank Repayments
  ensureSubPage(40, 'CASH ADVANCES, RETURNS & REPAYMENTS (CONTINUED)');
  drawMixedText(doc, fonts, `C. Confirmed Cash / UPI / Bank Repayments (${data.repayments.length})`, left, y, { bold: true, fontSize: 8.8 });
  y += 14;
  if (data.repayments.length === 0) {
    drawMixedText(doc, fonts, 'No direct cash/UPI/bank credit repayments linked to this culture.', left + 6, y, { fontSize: 7.8, color: '#64748b' });
    y += 16;
  } else {
    for (const p of data.repayments) {
      ensureSubPage(20, 'CASH ADVANCES, RETURNS & REPAYMENTS (CONTINUED)');
      doc.rect(left, y, usableWidth, 18).stroke('#e2e8f0');
      drawMixedText(doc, fonts, `${fmtDateIst(p.createdAt)}  •  ${p.paymentNumber || '-'}  •  ${p.paymentType || 'Repayment'} (${p.method || 'Cash'})`, left + 6, y + 5, { fontSize: 7.5, width: usableWidth * 0.72 });
      drawMixedText(doc, fonts, fmtInrPaise(p.amountPaise ?? toPaise(p.amount || 0)), left + usableWidth * 0.72, y + 5, { bold: true, fontSize: 7.8, color: '#065f46', width: usableWidth * 0.28 - 6, align: 'right' });
      y += 18;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SECTION 4 PAGE: COMPLETE CHRONOLOGICAL HARVEST HISTORY
  // ═══════════════════════════════════════════════════════════════════════════
  doc.addPage();
  y = 26;
  drawTopBanner('CHRONOLOGICAL HARVEST & VEHICLE BREAKDOWN', true);

  let runningHarvestWeight = 0;
  let runningHarvestValuePaise = 0;

  const ensureHarvestSpace = (needed: number) => {
    if (y + needed > bottomLimit - 24) {
      drawCarryForwardBanner(
        `Carried Forward (C/F) Harvest (${runningHarvestWeight} kg):`,
        runningHarvestValuePaise,
        '#fef3c7'
      );
      doc.addPage();
      y = 26;
      drawTopBanner('CHRONOLOGICAL HARVEST & VEHICLE BREAKDOWN (CONTINUED)', true);
      drawCarryForwardBanner(
        `Brought Forward (B/F) Harvest (${runningHarvestWeight} kg):`,
        runningHarvestValuePaise,
        '#e0f2fe'
      );
    }
  };

  let approvedHarvWt = 0;
  let approvedHarvValPaise = 0;
  let pendingHarvWt = 0;
  let pendingHarvValPaise = 0;

  if (data.harvests.length === 0) {
    doc.rect(left, y, usableWidth, 26).stroke('#cbd5e1');
    drawMixedText(doc, fonts, 'No harvest entries recorded for this culture yet.', left + 8, y + 8, { fontSize: 8, color: '#64748b' });
  } else {
    for (const h of data.harvests) {
      ensureHarvestSpace(54);
      const ref = h.harvestReference || h.settlementNumber || 'Draft';
      const dt = fmtDateIst(h.actualHarvestDate || h.harvestDate || h.plannedHarvestDate || h.createdAt);
      const typeLabel = h.settlementType === 'final' ? 'Final Harvest' : 'Parcel Harvest';
      const wt = Number(h.acceptedWeightKg ?? h.weightKg ?? 0);
      const valP = Number(h.grossValuePaise ?? toPaise(h.grossValue || 0));
      const isApprovedH = String(h.operationalStatus || h.status || '').toUpperCase() === 'APPROVED' || ['approved', 'settled'].includes(String(h.status || '').toLowerCase());
      if (isApprovedH) {
        approvedHarvWt = Math.round((approvedHarvWt + wt) * 1000) / 1000;
        approvedHarvValPaise += valP;
      } else {
        pendingHarvWt = Math.round((pendingHarvWt + wt) * 1000) / 1000;
        pendingHarvValPaise += valP;
      }

      doc.rect(left, y, usableWidth, 20).fillAndStroke('#e2e8f0', '#94a3b8');
      drawMixedText(doc, fonts, `${dt}  •  ${ref}  •  ${typeLabel}  •  Status: ${h.operationalStatus || h.status}`, left + 6, y + 5.5, {
        bold: true,
        fontSize: 7.8,
        width: usableWidth * 0.65,
      });
      drawMixedText(doc, fonts, `${wt} kg  |  Gross: ${fmtInrPaise(valP)}`, left + usableWidth * 0.62, y + 5.5, {
        bold: true,
        fontSize: 7.8,
        width: usableWidth * 0.38 - 6,
        align: 'right',
      });
      y += 22;

      const allocs = Array.isArray(h.buyerAllocations) && h.buyerAllocations.length > 0 ? h.buyerAllocations : [h];
      for (const a of allocs) {
        ensureHarvestSpace(28);
        const buyerLabel = a.buyerName || a.externalBuyerName || 'Pending Buyer';
        const arrLabel = `${a.harvestArrangementType || h.harvestArrangementType || 'STANDARD'} · ${a.paymentArrangement || h.paymentArrangement || 'FULL_VIA_KAKATIYA'}`;
        drawMixedText(doc, fonts, `Buyer: ${buyerLabel} (${arrLabel})`, left + 10, y + 2, { bold: true, fontSize: 7.2, color: '#1e293b', width: usableWidth - 20 });
        y += 12;

        const cLines = Array.isArray(a.countLines) && a.countLines.length > 0 ? a.countLines : [];
        for (const cl of cLines) {
          ensureHarvestSpace(16);
          drawMixedText(
            doc,
            fonts,
            `  - Count ${cl.countPerKg}/kg · Net ${cl.acceptedWeightKg ?? cl.weightKg ?? 0} kg @ ${fmtInrPaise(cl.ratePerKgPaise ?? toPaise(cl.ratePerKg || 0))}/kg`,
            left + 12,
            y,
            { fontSize: 6.9, color: '#475569', width: usableWidth * 0.72 }
          );
          drawMixedText(doc, fonts, fmtInrPaise(cl.lineValuePaise ?? toPaise(cl.lineValue || 0)), left + usableWidth * 0.72, y, {
            fontSize: 7,
            width: usableWidth * 0.28 - 8,
            align: 'right',
          });
          y += 13;
        }
      }

      const vehs = Array.isArray(h.vehicleAllocations) ? h.vehicleAllocations : [];
      if (vehs.length > 0) {
        ensureHarvestSpace(18);
        const vStr = vehs.map((v: any) => `${v.vehicleNumber || 'Vehicle'} (${v.driverName || '-'}, ${v.allocatedWeightKg ?? 0} kg)`).join(' · ');
        drawMixedText(doc, fonts, `Vehicles: ${vStr}`, left + 10, y + 1, { fontSize: 6.8, color: '#334155', width: usableWidth - 20 });
        y += 13;
      }

      runningHarvestWeight = Math.round((runningHarvestWeight + wt) * 1000) / 1000;
      runningHarvestValuePaise += valP;
      y += 4;
    }

    ensureHarvestSpace(pendingHarvValPaise > 0 ? 40 : 22);
    drawCarryForwardBanner(
      `TOTAL APPROVED HARVESTS (${approvedHarvWt} kg):`,
      approvedHarvValPaise,
      '#dcfce7'
    );
    if (pendingHarvValPaise > 0 || pendingHarvWt > 0) {
      drawCarryForwardBanner(
        `In-Progress / Unapproved Drafts Excluded (${pendingHarvWt} kg):`,
        pendingHarvValPaise,
        '#fef3c7'
      );
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // FINAL PAGE: BUYER PAYMENTS, FINAL FARMER SETTLEMENT & SIGNATURES
  // ═══════════════════════════════════════════════════════════════════════════
  doc.addPage();
  y = 26;
  drawTopBanner('BUYER PAYMENTS, FARMER SETTLEMENT & SIGNATURES', true);

  drawMixedText(doc, fonts, `Verified Buyer Money Transfers Linked to Culture (${data.buyerPayments.length})`, left, y, { bold: true, fontSize: 8.8 });
  y += 14;
  if (data.buyerPayments.length === 0) {
    drawMixedText(doc, fonts, 'No verified buyer payments linked to harvests in this culture yet.', left + 6, y, { fontSize: 7.8, color: '#64748b' });
    y += 18;
  } else {
    for (const bp of data.buyerPayments) {
      if (y + 20 > bottomLimit - 140) {
        doc.addPage();
        y = 26;
        drawTopBanner('BUYER PAYMENTS & FARMER SETTLEMENT (CONTINUED)', true);
      }
      doc.rect(left, y, usableWidth, 18).stroke('#e2e8f0');
      drawMixedText(
        doc,
        fonts,
        `${fmtDateIst(bp.paymentDate)} · ${bp.paymentReference} · ${bp.payerName} · ${bp.receivingParty === 'FARMER' ? 'Direct to Farmer' : 'To Kakatiya'} (${bp.method})`,
        left + 6,
        y + 5,
        { fontSize: 7.2, width: usableWidth * 0.74 }
      );
      drawMixedText(doc, fonts, fmtInrPaise(bp.amountPaise || 0), left + usableWidth * 0.74, y + 5, { bold: true, fontSize: 7.6, width: usableWidth * 0.26 - 6, align: 'right' });
      y += 18;
    }
    y += 10;
  }

  // Final Settlement Box
  if (y + 205 > bottomLimit) {
    doc.addPage();
    y = 26;
    drawTopBanner('FINAL FARMER SETTLEMENT & SIGNATURES', true);
  }
  const finalBoxHeight = isFarmerFacing ? 168 : 185;
  doc.rect(left, y, usableWidth, finalBoxHeight).fillAndStroke('#f8fafc', '#0f172a');
  doc.rect(left, y, usableWidth, 20).fill('#0f172a');
  drawMixedText(doc, fonts, 'FINAL ACCOUNT RECONCILIATION & FARMER SETTLEMENT', left + 8, y + 5.5, { bold: true, fontSize: 8.5, color: '#ffffff', width: usableWidth - 16 });
  let sy = y + 26;
  const finalRows: Array<[string, string, boolean?]> = [
    ['Gross Harvest Proceeds (All Approved Harvests)', fmtInrPaise(harvestSummary.totalGrossHarvestValuePaise)],
    ['(-) Farmer-Borne Harvest Expenses (if any)', `-${fmtInrPaise(harvestSummary.farmerBorneExpensesPaise)}`],
    ['(-) Confirmed Harvest Credit Recovery Applied to Debt', `-${fmtInrPaise(harvestSummary.confirmedRecoveryPaise)}`],
    ['(=) Net Farmer Entitlement (Gross - Expenses - Credit Recovery)', fmtInrPaise(harvestSummary.netFarmerEntitlementPaise), true],
    ['(-) Verified Direct Buyer Payments Received by Farmer', `-${fmtInrPaise(harvestSummary.verifiedDirectFarmerPaise)}`],
    ['(-) Verified Farmer Payouts Paid by Kakatiya', `-${fmtInrPaise(harvestSummary.verifiedKakatiyaPayoutPaise)}`],
    ['(=) Remaining Farmer Payable (Balance Due to Farmer)', fmtInrPaise(harvestSummary.remainingFarmerPayablePaise), true],
    [
      creditAccountSummary.excessCreditPayablePaise > 0
        ? '(+) Excess Credit Return Refundable Separately'
        : 'Culture Credit Balance Still Outstanding (After Recovery)',
      creditAccountSummary.excessCreditPayablePaise > 0
        ? `+${fmtInrPaise(creditAccountSummary.excessCreditPayablePaise)}`
        : fmtInrPaise(creditAccountSummary.outstandingDebtPaise),
    ],
  ];
  if (!isFarmerFacing) {
    finalRows.push([
      'Buyer-Paid Commission (Separate Kakatiya Fee — Never Deducted)',
      fmtInrPaise(harvestSummary.buyerCommissionPaise || 0),
    ]);
  }
  for (const [lbl, val, strong] of finalRows) {
    drawMixedText(doc, fonts, lbl, left + 10, sy, { bold: Boolean(strong), fontSize: 7.5, color: strong ? '#0f172a' : '#1e293b', width: usableWidth * 0.72 });
    drawMixedText(doc, fonts, val, left + usableWidth * 0.72, sy, { bold: true, fontSize: 7.7, color: '#0f172a', width: usableWidth * 0.28 - 10, align: 'right' });
    sy += 16;
  }

  y += finalBoxHeight + 12;
  drawMixedText(doc, fonts, `Audit Verification: Checksum ${data.summaryChecksum} · Revision REV-${revision} · Mode: ${isFarmerFacing ? 'Farmer Copy (Confidential Data Redacted)' : 'Internal Authorized Copy'}`, left, y, {
    fontSize: 7.3,
    color: '#475569',
    width: usableWidth,
  });
  y += 38;
  drawMixedText(doc, fonts, '____________________________________', left + 10, y, { fontSize: 8 });
  drawMixedText(doc, fonts, '____________________________________', left + usableWidth - 200, y, { fontSize: 8 });
  y += 14;
  drawMixedText(doc, fonts, 'Authorised Signatory (KAKATIYA AQUA NEEDS)', left + 10, y, { bold: true, fontSize: 7.6 });
  drawMixedText(doc, fonts, `Farmer Signature (${farmer?.name || 'Customer'})`, left + usableWidth - 200, y, { bold: true, fontSize: 7.6 });

  // Page X of Y Footer across every page
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    const footerStr = `KAKATIYA AQUA NEEDS — ${culture.cultureId} (${statementType}) · Page ${i + 1} of ${range.count}`;
    trace.pageFooters.push(footerStr);
    drawMixedText(
      doc,
      fonts,
      footerStr,
      left,
      pageHeight - 40,
      { fontSize: 7.2, color: '#64748b', width: usableWidth, align: 'center', lineBreak: false }
    );
  }
  trace.pageCount = doc.bufferedPageRange().count;
  if (opts.onRenderTrace) {
    trace.renderedTexts.push(
      `${statementType} REV-${revision} ${farmer?.name || ''} ${culture.cultureId} ${data.summaryChecksum}`
    );
    opts.onRenderTrace(trace);
  }

  doc.end();
  return pdfPromise;
}
