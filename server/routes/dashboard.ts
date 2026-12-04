/**
 * Shop Dashboard Route
 * Mounted at /api/shop/dashboard and /api/dashboard
 */
import express from 'express';
import { Invoice, Payment, Receipt, Product, Batch } from '../db.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { ShopGeneralExpense } from '../models/shopGeneralExpense.js';
import { ShopAttendance } from '../models/shopAttendance.js';
import { ShopPayrollRecord } from '../models/shopPayroll.js';
import { ShopErpOrder } from '../models/order.js';
import { WhatsAppMessage } from '../models/whatsapp.js';
import {
  authenticate,
  requireAnyAdmin,
  requireErpAccess,
  resolveRolePermissions,
} from '../middleware/auth.js';
import { isFinancialAuthorized, serializeInvoices, serializePurchaseOrders } from '../utils/serializer.js';
import { fromPaise, toPaise } from '../utils/money.js';

const router = express.Router();
router.use(authenticate);

const getDashboardSummary = async (req: any, res: any) => {
  try {
    const { getIstDateKey, getIstDayBounds, getIstMonthKey, getIstMonthBounds } = await import('../services/sequenceService.js');
    const todayDateKey = getIstDateKey();
    const todayMonthKey = getIstMonthKey();
    const todayIst = getIstDayBounds(todayDateKey);
    const monthBounds = getIstMonthBounds(todayMonthKey);
    const todayStart = todayIst.start;
    const todayEnd = todayIst.end;

    const perms = await resolveRolePermissions(req.user?.role, req.user?.permissions);
    const isFinancial = isFinancialAuthorized(req.user?.role);
    const canViewSales = isFinancial || perms.has('sales:view') || perms.has('finance:reports:view');
    const canViewLedger = isFinancial || perms.has('finance:ledger:view');
    const canViewAttendance = perms.has('attendance:view');
    const canViewExpenses = isFinancial || perms.has('finance:expenses:manage') || perms.has('finance:reports:view');
    const canViewPayroll = isFinancial && perms.has('payroll:view');

    const thirtyDaysAhead = new Date(Date.now() + 30 * 24 * 3600 * 1000);

    const [
      todayInvoices,
      todayPayments,
      farmerBalances,
      pendingCostingCount,
      pendingOrdersCount,
      pendingPOsCount,
      lowStockProducts,
      expiringBatches,
      recentBills,
      recentPOs,
      todayExpenses,
      failedWhatsAppCount,
      monthGeneralExpenses,
      monthPayrollRows,
      todayAttendanceRows,
    ] = await Promise.all([
      canViewSales
        ? Invoice.find({ createdAt: { $gte: todayStart, $lte: todayEnd }, status: { $ne: 'cancelled' } }).lean()
        : Promise.resolve([]),
      canViewSales
        ? Payment.find({ createdAt: { $gte: todayStart, $lte: todayEnd } }).lean()
        : Promise.resolve([]),
      canViewLedger
        ? ShopFarmer.find({ active: { $ne: false } }).select('currentOutstandingPaise creditBalance').lean()
        : Promise.resolve([]),
      Receipt.countDocuments({ purchaseCostPending: true }),
      ShopErpOrder.countDocuments({ status: { $in: ['Pending', 'Confirmed', 'Partially Delivered'] } }),
      PurchaseOrder.countDocuments({
        status: { $in: ['ordered', 'dispatched', 'partially_received', 'APPROVED', 'ORDERED', 'DISPATCHED', 'PARTIALLY_RECEIVED', 'sent'] },
      }),
      Product.find({ isActive: true, stockQuantity: { $lt: 10 } })
        .select('name code category unit baseStockUnit stockQuantity')
        .limit(10)
        .lean(),
      Batch.find({ expiryDate: { $lte: thirtyDaysAhead, $gte: new Date() }, availableQuantity: { $gt: 0 }, status: 'active' })
        .populate('productId', 'name code unit baseStockUnit')
        .select('-purchaseRate -purchaseRatePaise -unitCost -unitCostPaise -landedCost -landedCostPaise -gst -gstPaise -supplierId')
        .sort({ expiryDate: 1 })
        .limit(10)
        .lean(),
      canViewSales
        ? Invoice.find().populate('items.productId', 'name unit baseStockUnit').sort({ createdAt: -1 }).limit(5).lean()
        : Promise.resolve([]),
      PurchaseOrder.find()
        .populate('supplierId', 'name')
        .sort({ createdAt: -1 })
        .limit(5)
        .lean(),
      isFinancial
        ? PurchaseExpense.find({ expenseDate: { $gte: todayStart, $lte: todayEnd } }).lean()
        : Promise.resolve([]),
      WhatsAppMessage.countDocuments({ status: 'failed' }),
      canViewExpenses
        ? ShopGeneralExpense.find({
            dateKey: { $gte: monthBounds.from, $lte: monthBounds.to },
            approvalStatus: 'approved',
          }).select('amountPaise').lean()
        : Promise.resolve([]),
      canViewPayroll
        ? ShopPayrollRecord.find({ monthKey: todayMonthKey, status: { $ne: 'cancelled' } })
            .select('netPayablePaise paidAmountPaise pendingBalancePaise')
            .lean()
        : Promise.resolve([]),
      canViewAttendance
        ? ShopAttendance.find({ dateKey: todayDateKey }).select('status').lean()
        : Promise.resolve([]),
    ]);

    const todayInvoiceIds = new Set((todayInvoices as any[]).map((i) => String(i._id)));
    const todaySalesPaise = (todayInvoices as any[]).reduce((s, i) => s + (i.totalAmountPaise ?? toPaise(i.totalAmount || 0)), 0);
    const todayCreditSalesPaise = (todayInvoices as any[]).reduce((s, i) => s + (i.creditAmountPaise ?? toPaise(i.creditAmount || 0)), 0);

    let todayCashPaise = 0;
    let todayUpiPaise = 0;
    let todayBankPaise = 0;
    let todayCreditRecoveredPaise = 0;
    let todayCollectedPaise = 0;

    for (const p of todayPayments as any[]) {
      const pPaise = p.amountPaise ?? toPaise(p.amount || 0);
      todayCollectedPaise += pPaise;
      const isRecovery =
        p.paymentType === 'credit_recovery' ||
        !p.invoiceId ||
        !todayInvoiceIds.has(String(p.invoiceId));
      if (isRecovery) {
        todayCreditRecoveredPaise += pPaise;
        continue;
      }
      if (Array.isArray(p.allocations) && p.allocations.length > 0) {
        for (const a of p.allocations) {
          const ap = a.amountPaise ?? toPaise(a.amount || 0);
          if (a.method === 'Cash') todayCashPaise += ap;
          else if (a.method === 'UPI') todayUpiPaise += ap;
          else if (a.method === 'Bank') todayBankPaise += ap;
        }
      } else {
        if (p.method === 'Cash') todayCashPaise += pPaise;
        else if (p.method === 'UPI') todayUpiPaise += pPaise;
        else if (p.method === 'Bank') todayBankPaise += pPaise;
      }
    }

    const outstandingFarmerBalancePaise = (farmerBalances as any[]).reduce(
      (s, f) => s + Number(f.currentOutstandingPaise ?? toPaise(f.creditBalance || 0)),
      0
    );
    const todayExpensesPaise = (todayExpenses as any[]).reduce((s, e) => s + (e.amountPaise ?? toPaise(e.amount || 0)), 0);
    const monthGeneralExpensesPaise = (monthGeneralExpenses as any[]).reduce((s, e) => s + Number(e.amountPaise || 0), 0);
    const monthSalaryAccruedPaise = (monthPayrollRows as any[]).reduce((s, r) => s + Number(r.netPayablePaise || 0), 0);
    const outstandingSalaryPayablePaise = (monthPayrollRows as any[]).reduce((s, r) => s + Number(r.pendingBalancePaise || 0), 0);

    const attendanceCounts = { present: 0, halfDay: 0, absent: 0, leave: 0, totalMarked: todayAttendanceRows.length };
    for (const a of todayAttendanceRows as any[]) {
      if (a.status === 'present') attendanceCounts.present += 1;
      else if (a.status === 'half_day') attendanceCounts.halfDay += 1;
      else if (a.status === 'absent') attendanceCounts.absent += 1;
      else attendanceCounts.leave += 1;
    }

    res.json({
      permissions: {
        isFinancial,
        canViewSales,
        canViewLedger,
        canViewExpenses,
        canViewPayroll,
        canViewAttendance,
      },
      today: canViewSales
        ? {
            sales: fromPaise(todaySalesPaise),
            cash: fromPaise(todayCashPaise),
            upi: fromPaise(todayUpiPaise),
            bank: fromPaise(todayBankPaise),
            credit: fromPaise(todayCreditSalesPaise),
            creditRecovered: fromPaise(todayCreditRecoveredPaise),
            collected: fromPaise(todayCollectedPaise),
            billCount: todayInvoices.length,
            ...(isFinancial ? { expenses: fromPaise(todayExpensesPaise) } : {}),
          }
        : {
            redacted: true,
          },
      kpis: {
        ...(canViewLedger
          ? {
              outstandingFarmerBalance: fromPaise(outstandingFarmerBalancePaise),
              outstandingFarmerBalancePaise,
            }
          : { outstandingFarmerBalanceRedacted: true }),
        ...(canViewExpenses
          ? {
              monthGeneralExpenses: fromPaise(monthGeneralExpensesPaise),
              monthGeneralExpensesPaise,
            }
          : {}),
        ...(canViewPayroll
          ? {
              monthSalaryAccrued: fromPaise(monthSalaryAccruedPaise),
              monthSalaryAccruedPaise,
              outstandingSalaryPayable: fromPaise(outstandingSalaryPayablePaise),
              outstandingSalaryPayablePaise,
            }
          : {}),
        ...(canViewAttendance ? { todayAttendance: attendanceCounts } : {}),
        pendingCostingCount,
        pendingOrdersCount,
        pendingGoodsInwardCount: pendingPOsCount,
        failedWhatsAppCount,
      },
      lowStock: lowStockProducts,
      expiringBatches,
      recentBills: canViewSales ? serializeInvoices(recentBills, req.user?.role) : [],
      recentPOs: serializePurchaseOrders(recentPOs, req.user?.role),
    });
  } catch (err: any) {
    console.error('[shop dashboard GET]', err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
};

router.get('/', requireAnyAdmin, getDashboardSummary);
router.get('/summary', requireAnyAdmin, getDashboardSummary);

router.get('/staff-summary', requireErpAccess, async (_req: any, res: any) => {
  try {
    const { getIstDateKey, getIstDayBounds, getIstMonthKey, getIstMonthBounds } = await import('../services/sequenceService.js');
    const todayIst = getIstDayBounds(getIstDateKey());
    const todayStart = todayIst.start;
    const todayEnd = todayIst.end;

    const [todayInvoices, lowStockCount, pendingOrdersCount] = await Promise.all([
      Invoice.find({ createdAt: { $gte: todayStart, $lte: todayEnd }, status: { $ne: 'cancelled' } })
        .select('totalAmount totalAmountPaise status'),
      Product.countDocuments({ isActive: true, stockQuantity: { $lt: 10 } }),
      ShopErpOrder.countDocuments({ status: { $in: ['Pending', 'Confirmed', 'Partially Delivered'] } }),
    ]);

    const todaySalesPaise = todayInvoices.reduce(
      (s, i: any) => s + (i.totalAmountPaise ?? toPaise(i.totalAmount || 0)),
      0
    );

    res.json({
      today: {
        billCount: todayInvoices.length,
        sales: fromPaise(todaySalesPaise),
        salesPaise: todaySalesPaise,
      },
      lowStockCount,
      pendingOrdersCount,
    });
  } catch (err) {
    console.error('[shop dashboard staff-summary GET]', err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
