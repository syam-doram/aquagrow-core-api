/**
 * Shop Dashboard Route
 * Mounted at /api/shop/dashboard and /api/dashboard
 *
 * GET /api/shop/dashboard               — owner/admin full KPIs
 * GET /api/shop/dashboard/summary       — owner/admin alias
 * GET /api/shop/dashboard/staff-summary — safe shop-floor KPIs (no confidential costs/profit)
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
import { isFinancialAuthorized, serializePurchaseOrders } from '../utils/serializer.js';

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
      Invoice.find({ status: { $ne: 'cancelled' } }).select('totalAmount'),
      Payment.find().select('amount'),
      Receipt.countDocuments({ purchaseCostPending: true }),
      ShopErpOrder.countDocuments({ status: { $in: ['Pending', 'Confirmed', 'Partially Delivered'] } }),
      PurchaseOrder.countDocuments({ status: { $in: ['sent', 'partially_received'] } }),
      Product.find({ isActive: true, stockQuantity: { $lt: 10 } })
        .select('name code category unit stockQuantity')
        .limit(10),
      Batch.find({ expiryDate: { $lte: thirtyDaysAhead, $gte: new Date() }, quantity: { $gt: 0 } })
        .populate('productId', 'name code unit')
        .select('-purchaseRate -unitCost -landedCost -gst -supplierId')
        .sort({ expiryDate: 1 })
        .limit(10),
      Invoice.find()
        .populate('items.productId', 'name unit')
        .sort({ createdAt: -1 })
        .limit(5),
      PurchaseOrder.find()
        .populate('supplierId', 'name')
        .sort({ createdAt: -1 })
        .limit(5),
      PurchaseExpense.find({ expenseDate: { $gte: todayStart, $lte: todayEnd } }),
      WhatsAppMessage.countDocuments({ status: 'failed' }),
    ]);

    const todaySales = todayInvoices.reduce((s, i) => s + (i.totalAmount || 0), 0);
    const todayCash = todayPayments.filter(p => p.method === 'Cash').reduce((s, p) => s + (p.amount || 0), 0);
    const todayUPI = todayPayments.filter(p => p.method === 'UPI').reduce((s, p) => s + (p.amount || 0), 0);
    const todayTotalCollected = todayPayments.reduce((s, p) => s + (p.amount || 0), 0);
    const todayCreditSales = Math.max(0, todaySales - (todayCash + todayUPI));

    const totalBilled = allInvoices.reduce((s, i) => s + (i.totalAmount || 0), 0);
    const totalPaid = allPayments.reduce((s, p) => s + (p.amount || 0), 0);
    const outstandingFarmerBalance = Math.max(0, Math.round((totalBilled - totalPaid) * 100) / 100);

    const totalTodayExpenses = todayExpenses.reduce((s, e) => s + (e.amount || 0), 0);

    const isFinancial = isFinancialAuthorized(req.user?.role);

    res.json({
      today: {
        sales: todaySales,
        cash: todayCash,
        upi: todayUPI,
        credit: todayCreditSales,
        collected: todayTotalCollected,
        billCount: todayInvoices.length,
        ...(isFinancial ? { expenses: totalTodayExpenses } : {}),
      },
      kpis: {
        outstandingFarmerBalance,
        pendingCostingCount,
        pendingOrdersCount,
        pendingGoodsInwardCount: pendingPOsCount,
        failedWhatsAppCount,
      },
      lowStock: lowStockProducts,
      expiringBatches,
      recentBills,
      recentPOs: serializePurchaseOrders(recentPOs, req.user?.role),
    });
  } catch (e: any) {
    console.error('[shop dashboard GET]', e);
    res.status(500).json({ error: 'Server error: ' + e.message });
  }
};

// GET / & GET /summary — admin overview (confidential financial figures redacted unless financial role)
router.get('/', requireAnyAdmin, getDashboardSummary);
router.get('/summary', requireAnyAdmin, getDashboardSummary);

// GET /staff-summary — safe operational summary for shop staff (no costs, margins, or expenses)
router.get('/staff-summary', requireErpAccess, async (_req: any, res: any) => {
  try {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);

    const [todayInvoices, lowStockCount, pendingOrdersCount] = await Promise.all([
      Invoice.find({ createdAt: { $gte: todayStart, $lte: todayEnd }, status: { $ne: 'cancelled' } }).select('totalAmount status'),
      Product.countDocuments({ isActive: true, stockQuantity: { $lt: 10 } }),
      ShopErpOrder.countDocuments({ status: { $in: ['Pending', 'Confirmed', 'Partially Delivered'] } }),
    ]);

    res.json({
      today: {
        billCount: todayInvoices.length,
        sales: todayInvoices.reduce((s, i) => s + (i.totalAmount || 0), 0),
      },
      lowStockCount,
      pendingOrdersCount,
    });
  } catch (e: any) {
    console.error('[shop dashboard staff-summary GET]', e);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
