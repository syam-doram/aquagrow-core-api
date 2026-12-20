/**
 * Day Close Route — Transactional Daily Cash/Stock Reconciliation
 * Mounted at /api/dayclose and /api/shop/dayclose
 */
import express from 'express';
import mongoose from 'mongoose';
import { DayClose, Invoice, Payment, Product, Batch } from '../db.js';
import { SaleReturn } from '../models/saleReturn.js';
import { StockMovement } from '../models/stockMovement.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { FinancialAccount } from '../models/financialAccount.js';
import { FinancialTransaction } from '../models/financialTransaction.js';
import {
  authenticate,
  requireAnyAdmin,
  requireAnyPermission,
  requirePermission,
} from '../middleware/auth.js';
import { withTransaction } from '../utils/transaction.js';
import { logAudit } from '../utils/auditLog.js';
import { fromPaise, toPaise, toPaiseOptional } from '../utils/money.js';
import { isFinancialAuthorized } from '../utils/serializer.js';
import { getIstDateKey } from '../services/sequenceService.js';
import { adjustFinancialAccountBalance } from '../services/cashBankService.js';
import { sendErpError } from '../services/erpErrors.js';

function isModelQueryable(model: any, method: string = 'find'): boolean {
  return mongoose.connection.readyState === 1 || Boolean(model?.[method]?.mock);
}

const router = express.Router();
router.use(authenticate);

function toPlainNumberRecord(raw: any): Record<string, number> {
  const out: Record<string, number> = {};
  if (raw instanceof Map) {
    raw.forEach((v: number, k: string) => { out[k] = v; });
  } else if (raw && typeof raw === 'object') {
    Object.assign(out, raw);
  }
  return out;
}

/** Aggregates authoritative daily cash/UPI/bank/credit sales, recoveries, and cash refunds from DB records. */
import { getApprovedCashGeneralExpensesForDay } from '../services/expenseService.js';
import { getApprovedCashSalaryOutflowsForDay } from '../services/hrmsShopService.js';

export async function computeDailyCashSummary(dateKey: string) {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const start = new Date(new Date(`${dateKey}T00:00:00.000Z`).getTime() - IST_OFFSET_MS);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);

  const [
    invoices,
    payments,
    returns,
    cashGeneral,
    cashSalary,
    supplierPayments,
    purchaseExpenses,
    cashRegisterTxs,
    priorApprovedClosing,
    cashCounterAccount,
  ] = await Promise.all([
    Invoice.find({ createdAt: { $gte: start, $lt: end }, status: { $ne: 'cancelled' } }).lean(),
    Payment.find({ createdAt: { $gte: start, $lt: end } }).lean(),
    SaleReturn.find({ createdAt: { $gte: start, $lt: end }, refundStatus: { $ne: 'rejected' } }).lean(),
    getApprovedCashGeneralExpensesForDay(dateKey),
    getApprovedCashSalaryOutflowsForDay(dateKey),
    isModelQueryable(SupplierPayment, 'find')
      ? SupplierPayment.find({
          method: 'Cash',
          verificationStatus: { $in: ['VERIFIED', 'REVERSED'] },
          paidAt: { $gte: start, $lt: end },
        })
          .select('paymentNumber amountPaise method paidAt verificationStatus')
          .lean()
      : Promise.resolve([]),
    isModelQueryable(PurchaseExpense, 'find')
      ? PurchaseExpense.find({ status: { $ne: 'REVERSED' } })
          .select('expenseNumber expenseType expenseDate paymentMethod paymentStatus paidAmountPaise totalAmountPaise expensePayments')
          .lean()
      : Promise.resolve([]),
    isModelQueryable(FinancialTransaction, 'find')
      ? FinancialTransaction.find({
          transactionDateKey: dateKey,
          verificationStatus: { $in: ['POSTED', 'REVERSED'] },
        })
          .sort({ transactionDate: 1, createdAt: 1 })
          .lean()
      : Promise.resolve([]),
    isModelQueryable(DayClose, 'findOne')
      ? DayClose.findOne({ dateKey: { $lt: dateKey }, isApproved: true })
          .sort({ dateKey: -1 })
          .select('dateKey actualCashBalancePaise')
          .lean()
      : Promise.resolve(null),
    isModelQueryable(FinancialAccount, 'findOne')
      ? FinancialAccount.findOne({ accountType: 'CASH_COUNTER', isActive: { $ne: false } })
          .sort({ isDefaultCashCounter: -1, createdAt: 1 })
          .lean()
      : Promise.resolve(null),
  ]);

  let salesTotalPaise = 0;
  let creditSalesPaise = 0;
  for (const inv of invoices as any[]) {
    salesTotalPaise += Number(inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0));
    creditSalesPaise += Number(inv.creditAmountPaise ?? toPaise(inv.creditAmount || 0));
  }

  let cashSalesPaise = 0;
  let upiSalesPaise = 0;
  let bankSalesPaise = 0;
  let creditRecoveriesPaise = 0;
  let cashCreditRecoveriesPaise = 0;
  const cashCounterTransactions: Array<{
    date: string;
    category: string;
    voucherRef: string;
    direction: 'IN' | 'OUT';
    amountPaise: number;
    description: string;
    sensitiveSupplierDetailsRedacted?: boolean;
  }> = [];

  for (const pmt of payments as any[]) {
    const isRecovery = pmt.paymentType === 'credit_recovery' || !pmt.invoiceId;
    const totalP = Number(pmt.amountPaise ?? toPaise(pmt.amount || 0));
    if (isRecovery) creditRecoveriesPaise += totalP;

    const slices =
      Array.isArray(pmt.allocations) && pmt.allocations.length > 0
        ? pmt.allocations
        : [{ method: pmt.method, amountPaise: totalP }];

    for (const s of slices) {
      const sp = Number(s.amountPaise ?? toPaise(s.amount || 0));
      if (isRecovery) {
        if (s.method === 'Cash') {
          cashCreditRecoveriesPaise += sp;
          if (sp > 0) {
            cashCounterTransactions.push({
              date: pmt.createdAt ? new Date(pmt.createdAt).toISOString() : start.toISOString(),
              category: 'CREDIT_RECOVERY',
              voucherRef: pmt.receiptNumber || String(pmt._id || ''),
              direction: 'IN',
              amountPaise: sp,
              description: 'Farmer credit cash recovery',
            });
          }
        }
      } else {
        if (s.method === 'Cash') {
          cashSalesPaise += sp;
          if (sp > 0) {
            cashCounterTransactions.push({
              date: pmt.createdAt ? new Date(pmt.createdAt).toISOString() : start.toISOString(),
              category: 'CASH_SALE',
              voucherRef: pmt.receiptNumber || String(pmt.invoiceId || pmt._id || ''),
              direction: 'IN',
              amountPaise: sp,
              description: 'Counter cash sale receipt',
            });
          }
        } else if (s.method === 'UPI') upiSalesPaise += sp;
        else if (s.method === 'Bank') bankSalesPaise += sp;
      }
    }
  }

  let cashRefundsPaise = 0;
  for (const ret of returns as any[]) {
    if (ret.refundMethod === 'Cash') {
      const retP = Number(ret.totalRefundPaise ?? toPaise(ret.totalRefund || 0));
      cashRefundsPaise += retP;
      if (retP > 0) {
        cashCounterTransactions.push({
          date: ret.createdAt ? new Date(ret.createdAt).toISOString() : start.toISOString(),
          category: 'SALE_REFUND',
          voucherRef: ret.returnNumber || String(ret._id || ''),
          direction: 'OUT',
          amountPaise: retP,
          description: 'Cash sale refund',
        });
      }
    }
  }

  for (const g of cashGeneral.items || []) {
    if (g.amountPaise > 0) {
      cashCounterTransactions.push({
        date: start.toISOString(),
        category: 'OPERATING_EXPENSE',
        voucherRef: g.expenseNumber || String(g.expenseId || ''),
        direction: 'OUT',
        amountPaise: Number(g.amountPaise || 0),
        description: `${g.categoryName || g.categoryKey || 'Shop Expense'}: ${g.title || ''}`.trim(),
      });
    }
  }
  for (const adv of cashSalary.advances || []) {
    if (adv.amountPaise > 0) {
      cashCounterTransactions.push({
        date: start.toISOString(),
        category: 'PAYROLL_ADVANCE',
        voucherRef: adv.advanceNumber || String(adv.advanceId || ''),
        direction: 'OUT',
        amountPaise: Number(adv.amountPaise || 0),
        description: 'Cash staff advance',
      });
    }
  }
  for (const pay of cashSalary.payments || []) {
    if (pay.amountPaise > 0) {
      cashCounterTransactions.push({
        date: start.toISOString(),
        category: 'PAYROLL_SALARY',
        voucherRef: pay.paymentNumber || String(pay.paymentId || ''),
        direction: 'OUT',
        amountPaise: Number(pay.amountPaise || 0),
        description: 'Cash staff salary payout',
      });
    }
  }

  let supplierCashPaymentsPaise = 0;
  for (const sp of supplierPayments as any[]) {
    const amtP = Number(sp.amountPaise || 0);
    if (amtP > 0) {
      supplierCashPaymentsPaise += amtP;
      cashCounterTransactions.push({
        date: sp.paidAt ? new Date(sp.paidAt).toISOString() : start.toISOString(),
        category: 'SUPPLIER_PAYMENT',
        voucherRef: sp.paymentNumber || String(sp._id || ''),
        direction: 'OUT',
        amountPaise: amtP,
        description: 'Authorized supplier cash payout voucher',
        sensitiveSupplierDetailsRedacted: true,
      });
    }
  }

  let procurementCashExpensesPaise = 0;
  for (const pe of purchaseExpenses as any[]) {
    const epList = Array.isArray(pe.expensePayments) ? pe.expensePayments : [];
    if (epList.length > 0) {
      for (const ep of epList) {
        const epDate = ep.paidAt ? new Date(ep.paidAt) : null;
        if (
          ep.method === 'Cash' &&
          ep.status === 'POSTED' &&
          epDate &&
          epDate >= start &&
          epDate < end
        ) {
          const amtP = Number(ep.amountPaise || 0);
          procurementCashExpensesPaise += amtP;
          if (amtP > 0) {
            cashCounterTransactions.push({
              date: epDate.toISOString(),
              category: 'PROCUREMENT_EXPENSE',
              voucherRef: pe.expenseNumber || String(pe._id || ''),
              direction: 'OUT',
              amountPaise: amtP,
              description: `Cash procurement ${pe.expenseType || 'expense'} voucher`,
            });
          }
        }
      }
    } else if (
      pe.paymentMethod === 'Cash' &&
      (pe.paymentStatus === 'paid' || pe.paymentStatus === 'partial') &&
      pe.expenseDate
    ) {
      const expDate = new Date(pe.expenseDate);
      if (expDate >= start && expDate < end) {
        const amtP = Number(pe.paidAmountPaise ?? pe.totalAmountPaise ?? 0);
        procurementCashExpensesPaise += amtP;
        if (amtP > 0) {
          cashCounterTransactions.push({
            date: expDate.toISOString(),
            category: 'PROCUREMENT_EXPENSE',
            voucherRef: pe.expenseNumber || String(pe._id || ''),
            direction: 'OUT',
            amountPaise: amtP,
            description: `Cash procurement ${pe.expenseType || 'expense'} voucher`,
          });
        }
      }
    }
  }

  const COVERED_NON_REVERSAL_SOURCES = new Set([
    'SALE_PAYMENT',
    'FARMER_CREDIT_RECOVERY',
    'SALE_REFUND',
    'OPERATING_EXPENSE',
    'PAYROLL_SALARY',
    'PAYROLL_ADVANCE',
    'SUPPLIER_PAYMENT',
    'SUPPLIER_ADVANCE',
    'PROCUREMENT_EXPENSE',
  ]);
  let cashTransfersReceivedPaise = 0;
  let cashTransfersSentPaise = 0;
  let otherCashReceiptsPaise = 0;
  let otherCashPaymentsPaise = 0;

  for (const tx of cashRegisterTxs as any[]) {
    if (tx.accountType !== 'CASH_COUNTER') continue;
    const amtP = Number(tx.amountPaise || 0);
    if (amtP <= 0) continue;

    if (tx.sourceModule === 'INTERNAL_TRANSFER' && !tx.isReversal) {
      if (tx.direction === 'MONEY_IN') cashTransfersReceivedPaise += amtP;
      else cashTransfersSentPaise += amtP;
      cashCounterTransactions.push({
        date: tx.transactionDate ? new Date(tx.transactionDate).toISOString() : start.toISOString(),
        category: 'INTERNAL_TRANSFER',
        voucherRef: tx.transactionRef || String(tx._id || ''),
        direction: tx.direction === 'MONEY_IN' ? 'IN' : 'OUT',
        amountPaise: amtP,
        description:
          tx.direction === 'MONEY_IN'
            ? 'Cash counter replenishment / bank withdrawal'
            : 'Cash counter deposit / transfer to bank',
      });
      continue;
    }

    if (tx.isReversal || !COVERED_NON_REVERSAL_SOURCES.has(tx.sourceModule)) {
      if (tx.direction === 'MONEY_IN') otherCashReceiptsPaise += amtP;
      else otherCashPaymentsPaise += amtP;
      cashCounterTransactions.push({
        date: tx.transactionDate ? new Date(tx.transactionDate).toISOString() : start.toISOString(),
        category: tx.isReversal ? 'CASH_REVERSAL' : tx.sourceModule || 'OTHER_CASH',
        voucherRef: tx.transactionRef || String(tx._id || ''),
        direction: tx.direction === 'MONEY_IN' ? 'IN' : 'OUT',
        amountPaise: amtP,
        description: tx.isReversal
          ? 'Cash voucher reversal adjustment'
          : tx.notes || tx.sourceModule || 'Cash counter entry',
        sensitiveSupplierDetailsRedacted:
          tx.counterpartyType === 'SUPPLIER' || String(tx.sourceModule || '').startsWith('SUPPLIER_'),
      });
    }
  }

  const priorClose: any = priorApprovedClosing;
  const approvedAccountOpeningPaise =
    (cashCounterAccount as any)?.openingBalanceApproved === true
      ? Number((cashCounterAccount as any).openingBalancePaise || 0)
      : 0;
  const suggestedOpeningCashPaise = priorClose
    ? Number(priorClose.actualCashBalancePaise || 0)
    : approvedAccountOpeningPaise;

  const totalCashInflowsPaise =
    cashSalesPaise +
    cashCreditRecoveriesPaise +
    cashTransfersReceivedPaise +
    otherCashReceiptsPaise;
  const totalCashOutflowsPaise =
    cashRefundsPaise +
    cashGeneral.totalPaise +
    cashSalary.totalPaise +
    supplierCashPaymentsPaise +
    procurementCashExpensesPaise +
    cashTransfersSentPaise +
    otherCashPaymentsPaise;
  const netExpectedCashDeltaPaise = totalCashInflowsPaise - totalCashOutflowsPaise;

  return {
    dateKey,
    billCount: invoices.length,
    salesTotalPaise,
    cashSalesPaise,
    upiSalesPaise,
    bankSalesPaise,
    creditSalesPaise,
    creditRecoveriesPaise,
    cashCreditRecoveriesPaise,
    cashRefundsPaise,
    generalCashExpensesPaise: cashGeneral.totalPaise,
    generalCashExpenses: cashGeneral.items,
    salaryCashPayoutsPaise: cashSalary.totalPaise,
    salaryCashAdvancesPaise: cashSalary.advanceCashPaise,
    salaryCashPaymentsPaise: cashSalary.salaryPaymentCashPaise,
    salaryCashPayouts: {
      advances: cashSalary.advances,
      payments: cashSalary.payments,
    },
    supplierCashPaymentsPaise,
    procurementCashExpensesPaise,
    cashTransfersReceivedPaise,
    cashTransfersSentPaise,
    otherCashReceiptsPaise,
    otherCashPaymentsPaise,
    suggestedOpeningCashPaise,
    priorClosingDateKey: priorClose?.dateKey || null,
    cashCounterAccountId: (cashCounterAccount as any)?._id ? String((cashCounterAccount as any)._id) : null,
    cashCounterAccountName: (cashCounterAccount as any)?.accountName || 'Shop Cash Counter',
    totalCashInflowsPaise,
    totalCashOutflowsPaise,
    netExpectedCashDeltaPaise,
    expectedClosingWithSuggestedOpeningPaise: suggestedOpeningCashPaise + netExpectedCashDeltaPaise,
    cashCounterTransactions,
  };
}

// ── Helper: normalize a DayClose doc to the shape the admin frontend expects ──
async function normalize(doc: any) {
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  obj.status = obj.status || (obj.isRejected ? 'rejected' : obj.isApproved ? 'approved' : 'pending');
  obj.submittedAt = obj.submittedAt ?? obj.createdAt;

  const variancesMap = toPlainNumberRecord(obj.variances);
  const physicalMap = toPlainNumberRecord(obj.physicalCount);
  const openingMap = toPlainNumberRecord(obj.openingSnapshot);
  const salesMap = toPlainNumberRecord(obj.salesSnapshot);
  const receiptMap = toPlainNumberRecord(obj.receiptSnapshot);

  const productIds = [...new Set([...Object.keys(variancesMap), ...Object.keys(physicalMap)])];

  const products: Record<string, any> = {};
  if (productIds.length) {
    const prods = await Product.find({ _id: { $in: productIds } }).select('name baseStockUnit');
    for (const p of prods) products[(p._id as any).toString()] = p;
  }

  obj.variances = productIds.map((pid) => {
    const p = products[pid];
    const actualQty = physicalMap[pid] ?? 0;
    const opening = openingMap[pid] ?? 0;
    const received = receiptMap[pid] ?? 0;
    const sold = salesMap[pid] ?? 0;
    const expectedQty = opening + received - sold;
    const variance = variancesMap[pid] ?? (actualQty - expectedQty);
    return {
      productId: pid,
      productName: p?.name ?? pid,
      unit: p?.baseStockUnit ?? 'kg',
      expectedQty,
      actualQty,
      variance,
    };
  });

  return obj;
}

// ── GET /preview — authoritative server-computed daily cash/credit summary (role-redacted for staff) ────
router.get('/preview', requirePermission('dayclose:submit'), async (req: any, res) => {
  try {
    const dateKey = String(req.query.date || getIstDateKey(new Date())).slice(0, 10);
    const summary = await computeDailyCashSummary(dateKey);
    const financialAuthorized = isFinancialAuthorized(req.user?.role);

    if (!financialAuthorized) {
      const authorizedCashOutflowsPaise =
        summary.generalCashExpensesPaise +
        summary.salaryCashPayoutsPaise +
        summary.supplierCashPaymentsPaise +
        summary.procurementCashExpensesPaise +
        summary.otherCashPaymentsPaise;

      return res.json({
        dateKey: summary.dateKey,
        financialRedacted: true,
        billCount: summary.billCount,
        cashSalesPaise: summary.cashSalesPaise,
        cashSales: fromPaise(summary.cashSalesPaise),
        cashCreditRecoveriesPaise: summary.cashCreditRecoveriesPaise,
        cashCreditRecoveries: fromPaise(summary.cashCreditRecoveriesPaise),
        cashRefundsPaise: summary.cashRefundsPaise,
        cashRefunds: fromPaise(summary.cashRefundsPaise),
        generalCashExpensesPaise: summary.generalCashExpensesPaise,
        generalCashExpenses: fromPaise(summary.generalCashExpensesPaise),
        salaryCashPayoutsPaise: summary.salaryCashPayoutsPaise,
        salaryCashPayouts: fromPaise(summary.salaryCashPayoutsPaise),
        authorizedCashOutflowsPaise,
        authorizedCashOutflows: fromPaise(authorizedCashOutflowsPaise),
        cashTransfersReceivedPaise: summary.cashTransfersReceivedPaise,
        cashTransfersReceived: fromPaise(summary.cashTransfersReceivedPaise),
        cashTransfersSentPaise: summary.cashTransfersSentPaise,
        cashTransfersSent: fromPaise(summary.cashTransfersSentPaise),
        otherCashReceiptsPaise: summary.otherCashReceiptsPaise,
        otherCashReceipts: fromPaise(summary.otherCashReceiptsPaise),
        suggestedOpeningCashPaise: summary.suggestedOpeningCashPaise,
        suggestedOpeningCash: fromPaise(summary.suggestedOpeningCashPaise),
        priorClosingDateKey: summary.priorClosingDateKey,
        cashCounterAccountName: summary.cashCounterAccountName,
        totalCashInflowsPaise: summary.totalCashInflowsPaise,
        totalCashOutflowsPaise: summary.totalCashOutflowsPaise,
        netExpectedCashDeltaPaise: summary.netExpectedCashDeltaPaise,
        expectedClosingWithSuggestedOpeningPaise: summary.expectedClosingWithSuggestedOpeningPaise,
        expectedClosingWithSuggestedOpening: fromPaise(summary.expectedClosingWithSuggestedOpeningPaise),
        cashCounterTransactions: summary.cashCounterTransactions.map((tx) => ({
          date: tx.date,
          category: tx.category,
          voucherRef: tx.voucherRef,
          direction: tx.direction,
          amountPaise: tx.amountPaise,
          description: tx.sensitiveSupplierDetailsRedacted ? 'Authorized cash counter voucher' : tx.description,
        })),
      });
    }

    res.json({
      ...summary,
      financialRedacted: false,
      salesTotal: fromPaise(summary.salesTotalPaise),
      cashSales: fromPaise(summary.cashSalesPaise),
      upiSales: fromPaise(summary.upiSalesPaise),
      bankSales: fromPaise(summary.bankSalesPaise),
      creditSales: fromPaise(summary.creditSalesPaise),
      creditRecoveries: fromPaise(summary.creditRecoveriesPaise),
      cashCreditRecoveries: fromPaise(summary.cashCreditRecoveriesPaise),
      cashRefunds: fromPaise(summary.cashRefundsPaise),
      generalCashExpenses: fromPaise(summary.generalCashExpensesPaise),
      salaryCashPayouts: fromPaise(summary.salaryCashPayoutsPaise),
      supplierCashPayments: fromPaise(summary.supplierCashPaymentsPaise),
      procurementCashExpenses: fromPaise(summary.procurementCashExpensesPaise),
      cashTransfersReceived: fromPaise(summary.cashTransfersReceivedPaise),
      cashTransfersSent: fromPaise(summary.cashTransfersSentPaise),
      otherCashReceipts: fromPaise(summary.otherCashReceiptsPaise),
      otherCashPayments: fromPaise(summary.otherCashPaymentsPaise),
      suggestedOpeningCash: fromPaise(summary.suggestedOpeningCashPaise),
      expectedClosingWithSuggestedOpening: fromPaise(summary.expectedClosingWithSuggestedOpeningPaise),
    });
  } catch (err) {
    sendErpError(res, err, '[dayclose/preview]');
  }
});

// ── GET /pending – MUST be before /:id ──────────────────────────────────────
router.get('/pending', requireAnyAdmin, requirePermission('dayclose:approve'), async (_req, res) => {
  try {
    const docs = await DayClose.find({ isApproved: false, isRejected: { $ne: true } }).sort({ date: -1 });
    const result = await Promise.all(docs.map(normalize));
    res.json(result);
  } catch (err) {
    sendErpError(res, err, '[dayclose/pending]');
  }
});

// ── GET / ───────────────────────────────────────────────────────────────────
router.get('/', requireAnyAdmin, requirePermission('dayclose:approve'), async (req, res) => {
  try {
    const filter: any = {};
    if (req.query.isApproved !== undefined) filter.isApproved = req.query.isApproved === 'true';
    if (req.query.from || req.query.to) {
      filter.date = {};
      if (req.query.from) filter.date.$gte = new Date(req.query.from as string);
      if (req.query.to) filter.date.$lte = new Date(req.query.to as string);
    }
    const docs = await DayClose.find(filter).sort({ date: -1 });
    const result = await Promise.all(docs.map(normalize));
    res.json(result);
  } catch (err) {
    sendErpError(res, err, '[dayclose GET]');
  }
});

// ── POST / – staff submits day close ────────────────────────────────────────
router.post('/', requirePermission('dayclose:submit'), async (req: any, res) => {
  try {
    const {
      date,
      physicalCount,
      openingSnapshot,
      salesSnapshot,
      receiptSnapshot,
      openingCash,
      openingCashPaise,
      actualCashBalance,
      actualCashBalancePaise,
      dailyExpenses,
      staffNotes,
      idempotencyKey,
    } = req.body;

    if (!date) return res.status(400).json({ error: 'date is required (YYYY-MM-DD)' });
    if (!physicalCount || typeof physicalCount !== 'object') {
      return res.status(400).json({ error: 'physicalCount is required as an object' });
    }

    const dayDate = new Date(date);
    const dateKey = /^\d{4}-\d{2}-\d{2}/.test(String(date)) ? String(date).slice(0, 10) : getIstDateKey(dayDate);

    if (idempotencyKey) {
      const existingByKey = await DayClose.findOne({ idempotencyKey });
      if (existingByKey) return res.status(200).json({ ...existingByKey.toObject(), _idempotent: true });
    }

    const existing: any = await DayClose.findOne({ $or: [{ dateKey }, { date: dayDate }] });
    if (existing && existing.status !== 'reopened') {
      if (!existing.isApproved) return res.status(200).json({ ...existing.toObject(), _idempotent: true });
      return res.status(409).json({ error: 'Day close for this date has already been approved' });
    }

    const cashSummary = await computeDailyCashSummary(dateKey);
    const openCashP =
      openingCashPaise != null
        ? Math.max(0, Math.round(Number(openingCashPaise)))
        : toPaiseOptional(openingCash) ?? cashSummary.suggestedOpeningCashPaise ?? 0;
    const normExpenses = Array.isArray(dailyExpenses)
      ? dailyExpenses.map((e: any) => ({
          category: e.category ? String(e.category).trim() : 'misc',
          description: String(e.description || 'Shop Expense').trim(),
          amountPaise: e.amountPaise != null ? Math.max(0, Math.round(Number(e.amountPaise))) : toPaise(e.amount ?? 0),
          paidFromCash: e.paidFromCash !== false,
          authorizedBy: e.authorizedBy || req.user.id,
        }))
      : [];
    const totalExpensesP = normExpenses.reduce((s, e) => s + e.amountPaise, 0);
    const cashExpensesP = normExpenses
      .filter((e: any) => e.paidFromCash && e.source !== 'general_expense' && e.source !== 'payroll')
      .reduce((s, e) => s + e.amountPaise, 0);

    const rawDenoms = Array.isArray(req.body?.denominations) ? req.body.denominations : [];
    const normDenominations = rawDenoms
      .map((d: any) => {
        const denomP = Math.max(
          0,
          Math.round(Number(d.denominationPaise ?? d.noteValuePaise ?? toPaise(d.denomination ?? d.noteValue ?? 0)))
        );
        const cnt = Math.max(0, Math.round(Number(d.count || 0)));
        const lbl = String(d.denominationLabel || d.label || `₹${fromPaise(denomP)}`).trim();
        const subP = denomP * cnt;
        return {
          noteValuePaise: denomP,
          label: lbl,
          denominationPaise: denomP,
          denominationLabel: lbl,
          count: cnt,
          subtotalPaise: subP,
          totalPaise: subP,
        };
      })
      .filter((d: any) => d.denominationPaise > 0);
    const denominationsTotalPaise = normDenominations.reduce((s: number, d: any) => s + d.totalPaise, 0);

    const expectedCashP =
      openCashP +
      cashSummary.netExpectedCashDeltaPaise -
      cashExpensesP;

    const actualCashP =
      actualCashBalancePaise != null
        ? Math.max(0, Math.round(Number(actualCashBalancePaise)))
        : toPaiseOptional(actualCashBalance) ??
          (normDenominations.length > 0 ? denominationsTotalPaise : expectedCashP);
    const cashVarP = actualCashP - expectedCashP;
    const cashVarianceReason = String(req.body?.cashVarianceReason || '').trim();
    const strictVarianceCheck =
      req.body?.enforceVarianceReason === true ||
      Array.isArray(req.body?.denominations) ||
      req.body?.actualCashBalancePaise !== undefined ||
      req.body?.cashVarianceReason !== undefined;
    if (cashVarP !== 0 && strictVarianceCheck && !cashVarianceReason) {
      return res.status(400).json({
        error: 'Mandatory cash variance reason is required when actual counted cash differs from expected cash balance',
        code: 'CASH_VARIANCE_REASON_REQUIRED',
      });
    }

    const variances: Record<string, number> = {};
    for (const [productId, actualQty] of Object.entries(physicalCount)) {
      const opening = (openingSnapshot as any)?.[productId] ?? 0;
      const received = (receiptSnapshot as any)?.[productId] ?? 0;
      const sold = (salesSnapshot as any)?.[productId] ?? 0;
      const expected = opening + received - sold;
      variances[productId] = Number(actualQty) - expected;
    }

    if (existing && existing.status === 'reopened') {
      const before = existing.toObject();
      existing.openingSnapshot = openingSnapshot ?? existing.openingSnapshot;
      existing.receiptSnapshot = receiptSnapshot ?? existing.receiptSnapshot;
      existing.salesSnapshot = salesSnapshot ?? existing.salesSnapshot;
      existing.physicalCount = physicalCount;
      existing.variances = variances;
      existing.salesTotalPaise = cashSummary.salesTotalPaise;
      existing.cashTotalPaise = cashSummary.cashSalesPaise;
      existing.upiTotalPaise = cashSummary.upiSalesPaise;
      existing.bankTotalPaise = cashSummary.bankSalesPaise;
      existing.creditTotalPaise = cashSummary.creditSalesPaise;
      existing.openingCashPaise = openCashP;
      existing.creditRecoveriesPaise = cashSummary.creditRecoveriesPaise;
      existing.cashCreditRecoveriesPaise = cashSummary.cashCreditRecoveriesPaise;
      existing.cashRefundsPaise = cashSummary.cashRefundsPaise;
      existing.authorizedExpensesPaise = totalExpensesP;
      existing.dailyExpenses = normExpenses;
      existing.expectedCashBalancePaise = expectedCashP;
      existing.generalCashExpensesPaise = cashSummary.generalCashExpensesPaise;
      existing.salaryCashPayoutsPaise = cashSummary.salaryCashPayoutsPaise;
      existing.supplierCashPaymentsPaise = cashSummary.supplierCashPaymentsPaise;
      existing.procurementCashExpensesPaise = cashSummary.procurementCashExpensesPaise;
      existing.cashTransfersReceivedPaise = cashSummary.cashTransfersReceivedPaise;
      existing.cashTransfersSentPaise = cashSummary.cashTransfersSentPaise;
      existing.otherCashReceiptsPaise = cashSummary.otherCashReceiptsPaise;
      existing.otherCashPaymentsPaise = cashSummary.otherCashPaymentsPaise;
      existing.financialAccountId = req.body?.financialAccountId || cashSummary.cashCounterAccountId || existing.financialAccountId;
      existing.denominations = normDenominations;
      existing.denominationsTotalPaise = denominationsTotalPaise;
      existing.cashVarianceReason = cashVarianceReason;
      existing.actualCashBalancePaise = actualCashP;
      existing.cashVariancePaise = cashVarP;
      existing.staffNotes = staffNotes ?? existing.staffNotes;
      existing.submittedBy = req.user.id;
      existing.submittedByName = req.user.name ?? req.user.email ?? '';
      existing.status = 'pending';
      existing.isApproved = false;
      existing.isRejected = false;
      await existing.save();
      await logAudit({
        tenantId: req.user.tenantId || 'shop',
        action: 'DAYCLOSE_RESUBMIT',
        userId: req.user.id,
        collection: 'daycloses',
        documentId: existing._id,
        before,
        after: existing.toObject(),
      });
      return res.status(200).json(await normalize(existing));
    }

    const dayClose = await DayClose.create({
      tenantId: req.user.tenantId || 'shop',
      dateKey,
      date: dayDate,
      openingSnapshot: openingSnapshot ?? {},
      receiptSnapshot: receiptSnapshot ?? {},
      salesSnapshot: salesSnapshot ?? {},
      physicalCount,
      variances,
      salesTotalPaise: cashSummary.salesTotalPaise,
      cashTotalPaise: cashSummary.cashSalesPaise,
      upiTotalPaise: cashSummary.upiSalesPaise,
      bankTotalPaise: cashSummary.bankSalesPaise,
      creditTotalPaise: cashSummary.creditSalesPaise,
      openingCashPaise: openCashP,
      creditRecoveriesPaise: cashSummary.creditRecoveriesPaise,
      cashCreditRecoveriesPaise: cashSummary.cashCreditRecoveriesPaise,
      cashRefundsPaise: cashSummary.cashRefundsPaise,
      authorizedExpensesPaise: totalExpensesP,
      generalCashExpensesPaise: cashSummary.generalCashExpensesPaise,
      salaryCashPayoutsPaise: cashSummary.salaryCashPayoutsPaise,
      supplierCashPaymentsPaise: cashSummary.supplierCashPaymentsPaise,
      procurementCashExpensesPaise: cashSummary.procurementCashExpensesPaise,
      cashTransfersReceivedPaise: cashSummary.cashTransfersReceivedPaise,
      cashTransfersSentPaise: cashSummary.cashTransfersSentPaise,
      otherCashReceiptsPaise: cashSummary.otherCashReceiptsPaise,
      otherCashPaymentsPaise: cashSummary.otherCashPaymentsPaise,
      ...(req.body?.financialAccountId || cashSummary.cashCounterAccountId
        ? { financialAccountId: req.body?.financialAccountId || cashSummary.cashCounterAccountId }
        : {}),
      denominations: normDenominations,
      denominationsTotalPaise,
      cashVarianceReason,
      dailyExpenses: normExpenses,
      expectedCashBalancePaise: expectedCashP,
      actualCashBalancePaise: actualCashP,
      cashVariancePaise: cashVarP,
      status: 'pending',
      staffNotes: staffNotes ?? '',
      submittedBy: req.user.id,
      submittedByName: req.user.name ?? req.user.email ?? '',
      isApproved: false,
      isRejected: false,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'DAYCLOSE_SUBMIT',
      userId: req.user.id,
      collection: 'daycloses',
      documentId: dayClose._id,
      before: null,
      after: dayClose.toObject(),
    });

    res.status(201).json(await normalize(dayClose));
  } catch (err) {
    sendErpError(res, err, '[dayclose POST]');
  }
});

// ── PUT /:id/approve — owner approves + optional transactional stock variance adjustment ─
router.put('/:id/approve', requireAnyAdmin, requirePermission('dayclose:approve'), async (req: any, res) => {
  try {
    const approvedDoc = await withTransaction(async (session) => {
      const doc: any = await DayClose.findById(req.params.id).session(session);
      if (!doc) return null;
      if (doc.isApproved) throw Object.assign(new Error('Already approved'), { statusCode: 400 });

      const before = doc.toObject();
      doc.status = 'approved';
      doc.isApproved = true;
      doc.isRejected = false;
      doc.approvedBy = req.user.id;
      doc.approvedAt = new Date();
      doc.ownerNotes = req.body.ownerNotes ?? '';
      doc.snapshotLockedAt = doc.approvedAt;
      doc.snapshotData = {
        dateKey: doc.dateKey,
        openingCashPaise: doc.openingCashPaise ?? 0,
        salesTotalPaise: doc.salesTotalPaise ?? 0,
        cashTotalPaise: doc.cashTotalPaise ?? 0,
        upiTotalPaise: doc.upiTotalPaise ?? 0,
        bankTotalPaise: doc.bankTotalPaise ?? 0,
        creditTotalPaise: doc.creditTotalPaise ?? 0,
        creditRecoveriesPaise: doc.creditRecoveriesPaise ?? 0,
        cashCreditRecoveriesPaise: doc.cashCreditRecoveriesPaise ?? 0,
        cashRefundsPaise: doc.cashRefundsPaise ?? 0,
        generalCashExpensesPaise: doc.generalCashExpensesPaise ?? 0,
        salaryCashPayoutsPaise: doc.salaryCashPayoutsPaise ?? 0,
        supplierCashPaymentsPaise: doc.supplierCashPaymentsPaise ?? 0,
        procurementCashExpensesPaise: doc.procurementCashExpensesPaise ?? 0,
        cashTransfersReceivedPaise: doc.cashTransfersReceivedPaise ?? 0,
        cashTransfersSentPaise: doc.cashTransfersSentPaise ?? 0,
        otherCashReceiptsPaise: doc.otherCashReceiptsPaise ?? 0,
        otherCashPaymentsPaise: doc.otherCashPaymentsPaise ?? 0,
        authorizedExpensesPaise: doc.authorizedExpensesPaise ?? 0,
        expectedCashBalancePaise: doc.expectedCashBalancePaise ?? 0,
        actualCashBalancePaise: doc.actualCashBalancePaise ?? 0,
        cashVariancePaise: doc.cashVariancePaise ?? 0,
        cashVarianceReason: doc.cashVarianceReason || '',
        denominations: doc.denominations || [],
        frozenAt: doc.approvedAt,
      };

      if (req.body.applyStockAdjustment === true && !doc.adjustmentApplied) {
        const variancesMap = toPlainNumberRecord(doc.variances);
        for (const [productId, varianceVal] of Object.entries(variancesMap)) {
          const delta = Number(varianceVal);
          if (!Number.isFinite(delta) || delta === 0) continue;
          const prod: any = await Product.findById(productId).session(session);
          if (!prod) continue;

          const prevQty = Number(prod.stockQuantity || 0);
          const nextQty = prevQty + delta;
          if (nextQty < 0) {
            throw Object.assign(
              new Error(`Cannot apply negative variance adjustment bringing "${prod.name}" stock below 0`),
              { statusCode: 409 }
            );
          }

          prod.stockQuantity = nextQty;
          await prod.save({ session });

          // Keep earliest active batch synchronized if batch-tracked & positive or bounded negative variance
          const activeBatch: any = await Batch.findOne({ productId: prod._id, status: 'active' })
            .sort({ expiryDate: 1, createdAt: 1 })
            .session(session);
          if (activeBatch && (delta > 0 || (activeBatch.availableQuantity ?? 0) >= Math.abs(delta))) {
            activeBatch.availableQuantity = (activeBatch.availableQuantity ?? 0) + delta;
            activeBatch.quantity = (activeBatch.quantity || 0) + delta;
            if (activeBatch.availableQuantity <= 0) activeBatch.status = 'depleted';
            await activeBatch.save({ session });
          }

          await StockMovement.create(
            [
              {
                tenantId: req.user.tenantId || 'shop',
                productId: prod._id,
                batchId: activeBatch?._id,
                quantity: delta,
                type: delta >= 0 ? 'IN' : 'OUT',
                reason: 'dayclose_adjustment',
                referenceType: 'DayClose',
                referenceId: doc._id,
                unit: prod.baseStockUnit,
                balanceBefore: prevQty,
                balanceAfter: nextQty,
                notes: `DayClose variance adjustment (${doc.dateKey || doc._id})`,
                createdBy: req.user.id,
              },
            ],
            { session }
          );
        }
        doc.adjustmentApplied = true;
        doc.adjustedAt = new Date();
      }

      await doc.save({ session });

      await logAudit({
        tenantId: req.user.tenantId || 'shop',
        action: 'DAYCLOSE_APPROVE',
        userId: req.user.id,
        collection: 'daycloses',
        documentId: doc._id,
        before,
        after: doc.toObject(),
        session,
      });

      return doc;
    });

    if (!approvedDoc) return res.status(404).json({ error: 'Day close not found' });
    res.json(await normalize(approvedDoc));
  } catch (err: any) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message });
    sendErpError(res, err, '[dayclose approve]');
  }
});

// ── PUT /:id/reject ──────────────────────────────────────────────────────────
router.put('/:id/reject', requireAnyAdmin, requirePermission('dayclose:approve'), async (req: any, res) => {
  try {
    const doc: any = await DayClose.findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'Day close not found' });
    if (doc.isApproved) return res.status(400).json({ error: 'Cannot reject an approved day close' });

    doc.status = 'rejected';
    doc.isRejected = true;
    doc.ownerNotes = req.body.ownerNotes ?? '';
    await doc.save();

    res.json(await normalize(doc));
  } catch (err) {
    sendErpError(res, err, '[dayclose reject]');
  }
});

// ── POST /:id/reopen — Admin reopens closed/rejected DayClose with audit reason ─
router.post('/:id/reopen', requireAnyAdmin, requireAnyPermission('dayclose:reopen', 'dayclose:approve'), async (req: any, res) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Mandatory reason is required to reopen day close' });

    const doc: any = await DayClose.findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'Day close not found' });

    const before = doc.toObject();
    doc.status = 'reopened';
    doc.isApproved = false;
    doc.isRejected = false;
    doc.reopenHistory = doc.reopenHistory || [];
    doc.reopenHistory.push({
      reopenedBy: req.user.id,
      reopenedAt: new Date(),
      reason,
    });
    await doc.save();

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'DAYCLOSE_REOPEN',
      userId: req.user.id,
      collection: 'daycloses',
      documentId: doc._id,
      before,
      after: doc.toObject(),
      reason,
    });

    res.json(await normalize(doc));
  } catch (err) {
    sendErpError(res, err, '[dayclose reopen]');
  }
});

// ── POST /:id/adjustment — Audited post-approval adjustment without silent overwrite ─
router.post('/:id/adjustment', requireAnyAdmin, requireAnyPermission('dayclose:reopen', 'dayclose:approve'), async (req: any, res) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) {
      return res.status(400).json({ error: 'Mandatory adjustment reason is required' });
    }
    const newActualP =
      req.body?.newActualCashBalancePaise != null
        ? Math.max(0, Math.round(Number(req.body.newActualCashBalancePaise)))
        : toPaiseOptional(req.body?.newActualCashBalance);
    if (newActualP == null) {
      return res.status(400).json({ error: 'newActualCashBalance or newActualCashBalancePaise is required' });
    }

    const doc: any = await DayClose.findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'Day close not found' });

    const before = doc.toObject();
    const prevActualP = Number(doc.actualCashBalancePaise ?? doc.expectedCashBalancePaise ?? 0);
    const prevVarP = Number(doc.cashVariancePaise ?? 0);
    const expectedP = Number(doc.expectedCashBalancePaise ?? 0);
    const newVarP = newActualP - expectedP;

    let postedAdjustmentTransactionRef: string | undefined;
    if (req.body?.postCashAccountAdjustment === true && doc.financialAccountId && prevActualP !== newActualP) {
      const delta = newActualP - prevActualP;
      const adjRes = await adjustFinancialAccountBalance({
        tenantId: req.user?.tenantId || 'shop',
        accountId: String(doc.financialAccountId),
        direction: delta >= 0 ? 'MONEY_IN' : 'MONEY_OUT',
        amountPaise: Math.abs(delta),
        reason: `DayClose adjustment (${doc.dateKey}): ${reason}`,
        adjustmentDate: doc.dateKey,
        actorId: req.user.id,
        actorName: req.user.name || req.user.email,
      });
      postedAdjustmentTransactionRef = adjRes?.transaction?.transactionRef;
    }

    doc.adjustmentHistory = doc.adjustmentHistory || [];
    doc.adjustmentHistory.push({
      adjustedBy: req.user.id,
      adjustedByName: req.user.name || req.user.email || '',
      adjustedAt: new Date(),
      reason,
      previousActualCashBalancePaise: prevActualP,
      newActualCashBalancePaise: newActualP,
      previousVariancePaise: prevVarP,
      newVariancePaise: newVarP,
      postedAdjustmentTransactionRef,
    });
    doc.actualCashBalancePaise = newActualP;
    doc.cashVariancePaise = newVarP;
    doc.cashVarianceReason = doc.cashVarianceReason
      ? `${doc.cashVarianceReason} | Adjustment: ${reason}`
      : reason;
    await doc.save();

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'DAYCLOSE_ADJUSTMENT',
      userId: req.user.id,
      collection: 'daycloses',
      documentId: doc._id,
      before,
      after: doc.toObject(),
      reason,
    });

    res.json(await normalize(doc));
  } catch (err) {
    sendErpError(res, err, '[dayclose adjustment]');
  }
});

export default router;
