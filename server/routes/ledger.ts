/**
 * Ledger Route — Canonical Farmer Financial Ledger (integer paise source of truth)
 * Mounted at /api/ledger and /api/shop/ledger
 */
import express from 'express';
import { LedgerEntry, Invoice, Payment } from '../db.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { fromPaise, toPaise } from '../utils/money.js';
import { buildFarmerLedgerAndCreditStatement, getFarmerApprovedLimitPaise, getFarmerOutstandingPaise } from '../services/farmerCreditService.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

// ── GET /overdue — overdue farmer credit report based on creditDueDays ────────
router.get('/overdue', requirePermission('finance:ledger:view'), async (req, res) => {
  try {
    const asOfDaysOverride = req.query.asOfDays != null ? Math.max(0, Number(req.query.asOfDays)) : null;
    const now = new Date();
    const farmers: any[] = await ShopFarmer.find({
      isActive: true,
      $or: [{ totalCreditPaise: { $gt: 0 } }, { totalCredit: { $gt: 0 } }],
    })
      .select('name farmerCode phoneNumber village totalCredit totalCreditPaise creditLimit creditLimitPaise creditStatus creditApproval creditDueDays')
      .lean();

    const overdueFarmers: any[] = [];
    let totalOverdueAmountPaise = 0;

    for (const f of farmers) {
      const dueDays = asOfDaysOverride ?? Math.max(0, Number(f.creditDueDays ?? 30));
      const openInvs: any[] = await Invoice.find({
        farmerId: String(f._id),
        status: { $ne: 'cancelled' },
        $or: [{ creditAmountPaise: { $gt: 0 } }, { paymentStatus: { $in: ['unpaid', 'partial'] } }],
      })
        .select('invoiceNumber createdAt totalAmount totalAmountPaise paidAmount paidAmountPaise creditAmount creditAmountPaise')
        .sort({ createdAt: 1 })
        .lean();

      let farmerOverduePaise = 0;
      let maxOverdueDays = 0;
      let oldestUnpaidDate: Date | null = null;
      for (const inv of openInvs) {
        const tot = inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0);
        const paid = inv.paidAmountPaise ?? toPaise(inv.paidAmount || 0);
        const dueP = Math.max(0, tot - paid);
        if (dueP <= 0) continue;
        if (!oldestUnpaidDate) oldestUnpaidDate = inv.createdAt;
        const ageDays = Math.floor((now.getTime() - new Date(inv.createdAt).getTime()) / (24 * 3600 * 1000));
        if (ageDays > dueDays) {
          farmerOverduePaise += dueP;
          maxOverdueDays = Math.max(maxOverdueDays, ageDays - dueDays);
        }
      }

      if (farmerOverduePaise > 0) {
        const outstandingPaise = getFarmerOutstandingPaise(f);
        const limitPaise = getFarmerApprovedLimitPaise(f);
        totalOverdueAmountPaise += farmerOverduePaise;
        overdueFarmers.push({
          farmerId: f._id,
          farmerCode: f.farmerCode,
          name: f.name,
          phoneNumber: f.phoneNumber,
          village: f.village,
          creditStatus: f.creditStatus,
          creditDueDays: dueDays,
          outstandingPaise,
          outstanding: fromPaise(outstandingPaise),
          approvedLimitPaise: limitPaise,
          limitUtilizationPercent: limitPaise > 0 ? Math.round((outstandingPaise / limitPaise) * 10000) / 100 : 0,
          overdueAmountPaise: farmerOverduePaise,
          overdueAmount: fromPaise(farmerOverduePaise),
          maxOverdueDays,
          oldestUnpaidDate,
        });
      }
    }

    overdueFarmers.sort((a, b) => b.overdueAmountPaise - a.overdueAmountPaise);
    res.json({
      generatedAt: now.toISOString(),
      overdueCount: overdueFarmers.length,
      totalOverdueAmountPaise,
      totalOverdueAmount: fromPaise(totalOverdueAmountPaise),
      items: overdueFarmers,
    });
  } catch (err) {
    sendErpError(res, err, '[ledger/overdue GET]');
  }
});

// ── GET /statement — printable farmer/culture statement JSON contract ─────────
router.get('/statement', requirePermission('finance:ledger:view'), async (req, res) => {
  try {
    const { farmerId, cultureId, from, to } = req.query as Record<string, string>;
    if (!farmerId) return res.status(400).json({ error: 'farmerId query parameter is required' });
    const statement = await buildFarmerLedgerAndCreditStatement({ farmerId, cultureId, from, to });
    res.json({
      documentType: 'FARMER_CREDIT_STATEMENT',
      generatedAt: new Date().toISOString(),
      ...statement,
    });
  } catch (err) {
    sendErpError(res, err, '[ledger/statement GET]');
  }
});

router.get('/', requirePermission('finance:ledger:view'), async (req, res) => {
  try {
    const { farmerId, cultureId, from, to } = req.query as Record<string, string>;

    if (farmerId) {
      const statement = await buildFarmerLedgerAndCreditStatement({ farmerId, cultureId, from, to });
      return res.json({
        farmerId,
        cultureId,
        from,
        to,
        ledger: statement.entries,
        openingBalancePaise: statement.openingBalancePaise,
        totalDebit: statement.totalDebit,
        totalCredit: statement.totalCredit,
        outstanding: statement.closingBalance,
        totalDebitPaise: statement.totalDebitPaise,
        totalCreditPaise: statement.totalCreditPaise,
        outstandingPaise: statement.closingBalancePaise,
        categoryBreakdown: statement.categoryBreakdown,
        overdueSummary: statement.overdueSummary,
        openInvoices: statement.openInvoices,
      });
    }

    const ledgerFilter: any = {};
    if (farmerId) ledgerFilter.farmerId = farmerId;
    if (cultureId) ledgerFilter.cultureId = cultureId;
    if (from || to) {
      ledgerFilter.entryDate = {};
      if (from) ledgerFilter.entryDate.$gte = new Date(from);
      if (to) ledgerFilter.entryDate.$lte = new Date(to);
    }

    const entries = await LedgerEntry.find(ledgerFilter).sort({ entryDate: 1, createdAt: 1 });
    let ledger: any[] = [];

    if (entries.length > 0) {
      ledger = entries.map((e: any) => {
        const amtPaise = e.amountPaise ?? toPaise(e.amount || 0);
        const isDebit = e.direction ? e.direction === 'DEBIT' : ['Sale', 'Purchase'].includes(e.type);
        return {
          _id: e._id,
          farmerId: e.farmerId,
          cultureId: e.cultureId,
          type: e.type,
          direction: isDebit ? 'DEBIT' : 'CREDIT',
          date: e.entryDate || e.createdAt,
          description: e.notes || e.type,
          debitPaise: isDebit ? amtPaise : 0,
          creditPaise: isDebit ? 0 : amtPaise,
          debit: isDebit ? fromPaise(amtPaise) : 0,
          credit: isDebit ? 0 : fromPaise(amtPaise),
          referenceType: e.referenceType,
          referenceId: e.referenceId || e.relatedId,
        };
      });
    } else {
      const invoiceFilter: any = { status: { $ne: 'cancelled' } };
      if (farmerId) invoiceFilter.farmerId = farmerId;
      if (cultureId) invoiceFilter.cultureId = cultureId;
      if (from || to) {
        invoiceFilter.createdAt = {};
        if (from) invoiceFilter.createdAt.$gte = new Date(from);
        if (to) invoiceFilter.createdAt.$lte = new Date(to);
      }

      const invoices = await Invoice.find(invoiceFilter)
        .populate('items.productId', 'name code unit baseStockUnit')
        .sort({ createdAt: 1 });

      const invoiceIds = invoices.map((inv) => inv._id);
      const paymentFilter: any = farmerId
        ? { $or: [{ farmerId }, { invoiceId: { $in: invoiceIds } }] }
        : { invoiceId: { $in: invoiceIds } };
      const payments = await Payment.find(paymentFilter).sort({ createdAt: 1 });

      for (const inv of invoices) {
        const amtPaise = (inv as any).totalAmountPaise ?? toPaise(inv.totalAmount || 0);
        ledger.push({
          type: 'Invoice',
          direction: 'DEBIT',
          date: inv.createdAt,
          description: `Sale — ${(inv as any).invoiceNumber || `${inv.items.length} item(s)`}`,
          debitPaise: amtPaise,
          creditPaise: 0,
          debit: fromPaise(amtPaise),
          credit: 0,
          invoiceId: inv._id,
          status: inv.status,
        });
      }

      for (const pmt of payments) {
        const amtPaise = (pmt as any).amountPaise ?? toPaise(pmt.amount || 0);
        ledger.push({
          type: 'Payment',
          direction: 'CREDIT',
          date: pmt.createdAt,
          description: `Payment — ${pmt.method}`,
          debitPaise: 0,
          creditPaise: amtPaise,
          debit: 0,
          credit: fromPaise(amtPaise),
          invoiceId: pmt.invoiceId,
          paymentId: pmt._id,
          method: pmt.method,
        });
      }
      ledger.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
    }

    let runningBalancePaise = 0;
    for (const row of ledger) {
      runningBalancePaise += (row.debitPaise || 0) - (row.creditPaise || 0);
      row.balancePaise = runningBalancePaise;
      row.balance = fromPaise(runningBalancePaise);
    }

    const totalDebitPaise = ledger.reduce((s, r) => s + (r.debitPaise || 0), 0);
    const totalCreditPaise = ledger.reduce((s, r) => s + (r.creditPaise || 0), 0);
    const outstandingPaise = totalDebitPaise - totalCreditPaise;

    res.json({
      farmerId,
      cultureId,
      from,
      to,
      ledger,
      totalDebit: fromPaise(totalDebitPaise),
      totalCredit: fromPaise(totalCreditPaise),
      outstanding: fromPaise(outstandingPaise),
      totalDebitPaise,
      totalCreditPaise,
      outstandingPaise,
    });
  } catch (err) {
    sendErpError(res, err, '[ledger GET]');
  }
});

export default router;
