/**
 * Shop Dashboard Route
 * Mounted at /api/shop/dashboard and /api/dashboard
 */
import express from 'express';
import { Invoice, Payment, Receipt, Product, Batch } from '../db.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { ShopErpOrder } from '../models/order.js';
import { WhatsAppMessage } from '../models/whatsapp.js';
import {
  authenticate,
  requireAnyAdmin,
  requireErpAccess,
} from '../middleware/auth.js';
import { isFinancialAuthorized, serializeInvoices, serializePurchaseOrders } from '../utils/serializer.js';
import { fromPaise, toPaise } from '../utils/money.js';

const router = express.Router();
router.use(authenticate);

const getDashboardSummary = async (req: any, res: any) => {
  try {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);

    const thirtyDaysAhead = new Date(Date.now() + 30 * 24 * 3600 * 1000);

    const [
      todayInvoices,
      todayPayments,
      allInvoices,
      allPayments,
      pendingCostingCount,
      pendingOrdersCount,
      pendingPOsCount,
      lowStockProducts,
      expiringBatches,
      recentBills,
      recentPOs,
      todayExpenses,
      failedWhatsAppCount,
    ] = await Promise.all([
      Invoice.find({ createdAt: { $gte: todayStart, $lte: todayEnd }, status: { $ne: 'cancelled' } }),
      Payment.find({ createdAt: { $gte: todayStart, $lte: todayEnd } }),
      Invoice.find({ status: { $ne: 'cancelled' } }).select('totalAmount totalAmountPaise'),
      Payment.find().select('amount amountPaise'),
      Receipt.countDocuments({ purchaseCostPending: true }),
      ShopErpOrder.countDocuments({ status: { $in: ['Pending', 'Confirmed', 'Partially Delivered'] } }),
      PurchaseOrder.countDocuments({
        status: { $in: ['APPROVED', 'ORDERED', 'DISPATCHED', 'PARTIALLY_RECEIVED', 'sent', 'partially_received'] },
      }),
      Product.find({ isActive: true, stockQuantity: { $lt: 10 } })
        .select('name code category unit baseStockUnit stockQuantity')
        .limit(10),
      Batch.find({ expiryDate: { $lte: thirtyDaysAhead, $gte: new Date() }, availableQuantity: { $gt: 0 }, status: 'active' })
        .populate('productId', 'name code unit baseStockUnit')
        .select('-purchaseRate -purchaseRatePaise -unitCost -unitCostPaise -landedCost -landedCostPaise -gst -gstPaise -supplierId')
        .sort({ expiryDate: 1 })
        .limit(10),
      Invoice.find()
        .populate('items.productId', 'name unit baseStockUnit')
        .sort({ createdAt: -1 })
        .limit(5),
      PurchaseOrder.find()
        .populate('supplierId', 'name')
        .sort({ createdAt: -1 })
        .limit(5),
      PurchaseExpense.find({ expenseDate: { $gte: todayStart, $lte: todayEnd } }),
      WhatsAppMessage.countDocuments({ status: 'failed' }),
    ]);

    const todaySalesPaise = todayInvoices.reduce((s, i: any) => s + (i.totalAmountPaise ?? toPaise(i.totalAmount || 0)), 0);
    let todayCashPaise = 0;
    let todayUpiPaise = 0;
    let todayCollectedPaise = 0;

    for (const p of todayPayments as any[]) {
      const pPaise = p.amountPaise ?? toPaise(p.amount || 0);
      todayCollectedPaise += pPaise;
      if (Array.isArray(p.allocations) && p.allocations.length > 0) {
        for (const a of p.allocations) {
          const ap = a.amountPaise ?? toPaise(a.amount || 0);
          if (a.method === 'Cash') todayCashPaise += ap;
          else if (a.method === 'UPI') todayUpiPaise += ap;
        }
      } else {
        if (p.method === 'Cash') todayCashPaise += pPaise;
        else if (p.method === 'UPI') todayUpiPaise += pPaise;
      }
    }

    const todayCreditSalesPaise = Math.max(0, todaySalesPaise - (todayCashPaise + todayUpiPaise));
    const totalBilledPaise = allInvoices.reduce((s, i: any) => s + (i.totalAmountPaise ?? toPaise(i.totalAmount || 0)), 0);
    const totalPaidPaise = allPayments.reduce((s, p: any) => s + (p.amountPaise ?? toPaise(p.amount || 0)), 0);
    const outstandingFarmerBalancePaise = Math.max(0, totalBilledPaise - totalPaidPaise);
    const todayExpensesPaise = todayExpenses.reduce((s, e: any) => s + (e.amountPaise ?? toPaise(e.amount || 0)), 0);

    const isFinancial = isFinancialAuthorized(req.user?.role);

    res.json({
      today: {
        sales: fromPaise(todaySalesPaise),
        cash: fromPaise(todayCashPaise),
        upi: fromPaise(todayUpiPaise),
        credit: fromPaise(todayCreditSalesPaise),
        collected: fromPaise(todayCollectedPaise),
        billCount: todayInvoices.length,
        ...(isFinancial ? { expenses: fromPaise(todayExpensesPaise) } : {}),
      },
      kpis: {
        outstandingFarmerBalance: fromPaise(outstandingFarmerBalancePaise),
        outstandingFarmerBalancePaise,
        pendingCostingCount,
        pendingOrdersCount,
        pendingGoodsInwardCount: pendingPOsCount,
        failedWhatsAppCount,
      },
      lowStock: lowStockProducts,
      expiringBatches,
      recentBills: serializeInvoices(recentBills, req.user?.role),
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
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);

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
