/**
 * Ledger Route — Canonical Farmer Financial Ledger (integer paise source of truth)
 * Mounted at /api/ledger and /api/shop/ledger
 */
import express from 'express';
import { LedgerEntry, Invoice, Payment } from '../db.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { fromPaise, toPaise } from '../utils/money.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

router.get('/', requirePermission('finance:ledger:view'), async (req, res) => {
  try {
    const { farmerId, cultureId, from, to } = req.query as Record<string, string>;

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
