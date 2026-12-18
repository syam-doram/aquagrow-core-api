import mongoose from 'mongoose';
import { DayClose } from '../db.js';
import { FinancialAccount } from '../models/financialAccount.js';
import { FinancialTransaction } from '../models/financialTransaction.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { fromPaise } from '../utils/money.js';
import { parseIstDateRange } from './sequenceService.js';
import { computeSupplierDirectoryMetricsBatch } from './supplierPayableService.js';
import { Supplier } from '../models/supplier.js';
import { getFarmerApprovedLimitPaise, getFarmerOutstandingPaise } from './farmerCreditService.js';
import { buildGeneralExpenseReport } from './expenseService.js';
import { ShopPayrollRecord, ShopPayrollPayment } from '../models/shopPayroll.js';
import { ErpError } from './erpErrors.js';

/**
 * Computes Account Book Statement / Cash Book / Bank Book from immutable FinancialTransaction rows
 * anchored cleanly to FinancialAccount.openingBalancePaise + net pre-window movements.
 */
export async function buildAccountOrBookReport(params: {
  tenantId?: string;
  accountId?: string;
  accountTypes?: string[];
  from?: string;
  to?: string;
  bookTitle: string;
}) {
  const tenantId = params.tenantId || 'shop';
  const range = parseIstDateRange(params.from, params.to, 30);

  const accFilter: any = { tenantId };
  if (params.accountId) {
    if (!mongoose.Types.ObjectId.isValid(params.accountId)) {
      throw new ErpError(400, 'INVALID_ACCOUNT_ID', 'Invalid accountId');
    }
    accFilter._id = new mongoose.Types.ObjectId(params.accountId);
  } else if (Array.isArray(params.accountTypes) && params.accountTypes.length > 0) {
    accFilter.accountType = { $in: params.accountTypes };
  }

  const accounts: any[] = await FinancialAccount.find(accFilter)
    .sort({ accountType: 1, accountName: 1 })
    .lean();
  const effectiveAccounts = params.accountId
    ? accounts
    : accounts.filter((a) => !(a.accountType === 'UPI_CLEARING' && a.directToLinkedBank));
  const accountIds = effectiveAccounts.map((a) => a._id);

  const baseOpeningPaise = effectiveAccounts.reduce((s, a) => s + Number(a.openingBalancePaise || 0), 0);

  if (accountIds.length === 0) {
    return {
      bookTitle: params.bookTitle,
      from: range.fromStr,
      to: range.toStr,
      accounts: [],
      openingBalancePaise: 0,
      totalInPaise: 0,
      totalOutPaise: 0,
      closingBalancePaise: 0,
      externalReconciledBalancePaise: null,
      entries: [],
      note: 'No matching financial accounts configured yet.',
    };
  }

  const [priorTxs, periodTxs] = await Promise.all([
    FinancialTransaction.find({
      tenantId,
      accountId: { $in: accountIds },
      transactionDateKey: { $lt: range.fromStr },
    })
      .select('direction amountPaise')
      .lean(),
    FinancialTransaction.find({
      tenantId,
      accountId: { $in: accountIds },
      transactionDateKey: { $gte: range.fromStr, $lte: range.toStr },
    })
      .sort({ transactionDateKey: 1, transactionDate: 1, createdAt: 1 })
      .lean(),
  ]);

  let priorDeltaPaise = 0;
  for (const pt of priorTxs as any[]) {
    priorDeltaPaise += pt.direction === 'MONEY_IN' ? Number(pt.amountPaise || 0) : -Number(pt.amountPaise || 0);
  }
  const openingBalancePaise = baseOpeningPaise + priorDeltaPaise;

  let runningBalancePaise = openingBalancePaise;
  let totalInPaise = 0;
  let totalOutPaise = 0;
  const entries = (periodTxs as any[]).map((tx) => {
    const amtP = Number(tx.amountPaise || 0);
    const inP = tx.direction === 'MONEY_IN' ? amtP : 0;
    const outP = tx.direction === 'MONEY_OUT' ? amtP : 0;
    totalInPaise += inP;
    totalOutPaise += outP;
    runningBalancePaise += inP - outP;
    return {
      ...tx,
      moneyInPaise: inP,
      moneyOutPaise: outP,
      runningBalancePaise,
      runningBalance: fromPaise(runningBalancePaise),
    };
  });

  const externalSum = effectiveAccounts.some((a) => a.externalReconciledBalancePaise != null)
    ? effectiveAccounts.reduce((s, a) => s + Number(a.externalReconciledBalancePaise ?? 0), 0)
    : null;

  return {
    bookTitle: params.bookTitle,
    from: range.fromStr,
    to: range.toStr,
    accounts: effectiveAccounts,
    openingBalancePaise,
    openingBalance: fromPaise(openingBalancePaise),
    totalInPaise,
    totalIn: fromPaise(totalInPaise),
    totalOutPaise,
    totalOut: fromPaise(totalOutPaise),
    closingBalancePaise: runningBalancePaise,
    closingBalance: fromPaise(runningBalancePaise),
    externalReconciledBalancePaise: externalSum,
    entries,
  };
}

export async function buildReceiptsAndPaymentsReport(params: {
  tenantId?: string;
  from?: string;
  to?: string;
}) {
  const tenantId = params.tenantId || 'shop';
  const range = parseIstDateRange(params.from, params.to, 30);

  const [accounts, txs] = await Promise.all([
    FinancialAccount.find({ tenantId }).sort({ accountType: 1, accountName: 1 }).lean(),
    FinancialTransaction.find({
      tenantId,
      transactionDateKey: { $gte: range.fromStr, $lte: range.toStr },
    })
      .sort({ transactionDateKey: -1, createdAt: -1 })
      .lean(),
  ]);

  const receiptGroups = new Map<string, { sourceModule: string; totalPaise: number; count: number }>();
  const paymentGroups = new Map<string, { sourceModule: string; totalPaise: number; count: number }>();
  let totalReceiptsPaise = 0;
  let totalPaymentsPaise = 0;
  let internalTransfersVolumePaise = 0;
  let reversalsCount = 0;

  for (const tx of txs as any[]) {
    const amtP = Number(tx.amountPaise || 0);
    if (tx.isReversal) reversalsCount += 1;
    if (tx.sourceModule === 'INTERNAL_TRANSFER') {
      if (tx.direction === 'MONEY_OUT') internalTransfersVolumePaise += amtP;
      continue;
    }
    if (tx.direction === 'MONEY_IN') {
      totalReceiptsPaise += amtP;
      const cur = receiptGroups.get(tx.sourceModule) || { sourceModule: tx.sourceModule, totalPaise: 0, count: 0 };
      cur.totalPaise += amtP;
      cur.count += 1;
      receiptGroups.set(tx.sourceModule, cur);
    } else {
      totalPaymentsPaise += amtP;
      const cur = paymentGroups.get(tx.sourceModule) || { sourceModule: tx.sourceModule, totalPaise: 0, count: 0 };
      cur.totalPaise += amtP;
      cur.count += 1;
      paymentGroups.set(tx.sourceModule, cur);
    }
  }

  return {
    from: range.fromStr,
    to: range.toStr,
    totalReceiptsPaise,
    totalReceipts: fromPaise(totalReceiptsPaise),
    totalPaymentsPaise,
    totalPayments: fromPaise(totalPaymentsPaise),
    netOperatingCashFlowPaise: totalReceiptsPaise - totalPaymentsPaise,
    internalTransfersVolumePaise,
    reversalsCount,
    receiptsBySource: [...receiptGroups.values()].sort((a, b) => b.totalPaise - a.totalPaise),
    paymentsBySource: [...paymentGroups.values()].sort((a, b) => b.totalPaise - a.totalPaise),
    accountBalances: (accounts as any[]).map((a) => ({
      accountId: a._id,
      accountName: a.accountName,
      accountType: a.accountType,
      directToLinkedBank: Boolean(a.directToLinkedBank),
      currentBalancePaise: Number(a.currentBalancePaise || 0),
    })),
    transactions: txs,
  };
}

export async function buildCanonicalSupplierOutstandingReport() {
  const suppliers: any[] = await Supplier.find({ isActive: { $ne: false } })
    .select('name code companyName supplierType phoneNumber paymentTermsDays isActive')
    .sort({ name: 1 })
    .lean();
  const { bySupplierId, directoryTotals } = await computeSupplierDirectoryMetricsBatch(suppliers);

  const items = suppliers.map((s) => {
    const m = bySupplierId.get(String(s._id)) || {
      totalBookedPurchasesPaise: 0,
      totalVerifiedPaidPaise: 0,
      outstandingPayablePaise: 0,
      overduePayablePaise: 0,
      unallocatedAdvancePaise: 0,
      openPoCommitmentPaise: 0,
      totalCreditNotesPaise: 0,
      orphanGrnsCount: 0,
      orphanLiabilityPaise: 0,
      paymentStatus: 'SETTLED',
      totalPurchaseOrders: 0,
    };
    return {
      supplierId: s._id,
      code: s.code,
      name: s.name,
      companyName: s.companyName,
      phoneNumber: s.phoneNumber,
      paymentTermsDays: s.paymentTermsDays || 0,
      ...m,
    };
  });
  items.sort((a, b) => b.outstandingPayablePaise - a.outstandingPayablePaise);

  return {
    canonicalSource: 'supplierPayableService.computeSupplierDirectoryMetricsBatch',
    summary: directoryTotals,
    items,
  };
}

export async function buildCanonicalFarmerOutstandingReport() {
  const farmers: any[] = await ShopFarmer.find({ isActive: { $ne: false } })
    .select('name farmerCode phoneNumber village creditStatus creditDueDays totalCredit totalCreditPaise currentOutstandingPaise creditLimit creditLimitPaise creditApproval')
    .lean();

  let totalOutstandingPaise = 0;
  let totalOverLimitCount = 0;
  const items = farmers
    .map((f) => {
      const outstandingPaise = getFarmerOutstandingPaise(f);
      const approvedLimitPaise = getFarmerApprovedLimitPaise(f);
      totalOutstandingPaise += outstandingPaise;
      if (approvedLimitPaise > 0 && outstandingPaise > approvedLimitPaise) totalOverLimitCount += 1;
      return {
        farmerId: f._id,
        farmerCode: f.farmerCode,
        name: f.name,
        phoneNumber: f.phoneNumber,
        village: f.village,
        creditStatus: f.creditStatus || 'none',
        creditDueDays: f.creditDueDays ?? 30,
        outstandingPaise,
        outstanding: fromPaise(outstandingPaise),
        approvedLimitPaise,
        limitUtilizationPercent:
          approvedLimitPaise > 0 ? Math.round((outstandingPaise / approvedLimitPaise) * 10000) / 100 : 0,
      };
    })
    .filter((r) => r.outstandingPaise > 0 || r.creditStatus === 'approved')
    .sort((a, b) => b.outstandingPaise - a.outstandingPaise);

  return {
    canonicalSource: 'farmerCreditService.getFarmerOutstandingPaise',
    totalFarmers: items.length,
    totalWithBalance: items.filter((r) => r.outstandingPaise > 0).length,
    totalOverLimitCount,
    totalOutstandingPaise,
    totalOutstanding: fromPaise(totalOutstandingPaise),
    items,
  };
}

export async function buildOperatingExpenseReportCanonical(params: {
  from?: string;
  to?: string;
  month?: string;
  categoryKey?: string;
}) {
  const generalReport = await buildGeneralExpenseReport(params);
  const startMonthKey = generalReport.from.slice(0, 7);
  const endMonthKey = generalReport.to.slice(0, 7);

  const [payrollRecords, payrollPayments] = await Promise.all([
    ShopPayrollRecord.find({
      monthKey: { $gte: startMonthKey, $lte: endMonthKey },
      status: { $ne: 'cancelled' },
    })
      .select('payrollNumber staffName monthKey grossCompensationPaise netPayablePaise paidAmountPaise pendingBalancePaise status')
      .lean(),
    ShopPayrollPayment.find({
      dateKey: { $gte: generalReport.from, $lte: generalReport.to },
    })
      .select('paymentNumber staffName dateKey amountPaise paymentMethod')
      .lean(),
  ]);

  const accruedPayrollPaise = (payrollRecords as any[]).reduce(
    (s, p) => s + Number(p.grossCompensationPaise ?? p.netPayablePaise ?? 0),
    0
  );
  const paidPayrollPaise = (payrollPayments as any[]).reduce(
    (s, p) => s + Number(p.amountPaise || 0),
    0
  );

  return {
    ...generalReport,
    payrollSummary: {
      accruedPayrollPaise,
      paidPayrollPaise,
      recordsCount: payrollRecords.length,
      paymentsCount: payrollPayments.length,
    },
    totalRecognizedOperatingExpensesPaise:
      generalReport.totalApprovedPaise + generalReport.dayClosePettyPaise + accruedPayrollPaise,
    totalCashBankPaidOperatingExpensesPaise:
      (generalReport.totalPaidApprovedPaise ?? generalReport.totalApprovedPaise) +
      generalReport.dayClosePettyPaise +
      paidPayrollPaise,
    exclusionsNote:
      'Procurement freight/unloading/labour (PurchaseExpense) is excluded from Operating Expenses and reflected in Batch Landed COGS. Loan principal repayments are balance-sheet outflows and excluded.',
  };
}

export async function buildDayClosingsReport(params: { from?: string; to?: string }) {
  const range = parseIstDateRange(params.from, params.to, 30);
  const docs: any[] = await DayClose.find({
    $or: [
      { dateKey: { $gte: range.fromStr, $lte: range.toStr } },
      { date: { $gte: range.start, $lte: range.end } },
    ],
  })
    .sort({ dateKey: -1, date: -1 })
    .lean();

  let approvedCount = 0;
  let pendingCount = 0;
  let rejectedCount = 0;
  let totalCashSalesPaise = 0;
  let netVariancePaise = 0;

  for (const d of docs) {
    if (d.isApproved || d.status === 'approved') approvedCount += 1;
    else if (d.isRejected || d.status === 'rejected') rejectedCount += 1;
    else pendingCount += 1;
    totalCashSalesPaise += Number(d.cashTotalPaise || 0);
    netVariancePaise += Number(d.cashVariancePaise || 0);
  }

  return {
    from: range.fromStr,
    to: range.toStr,
    summary: {
      totalClosings: docs.length,
      approvedCount,
      pendingCount,
      rejectedCount,
      totalCashSalesPaise,
      netVariancePaise,
    },
    items: docs,
  };
}
