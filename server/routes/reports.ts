/**
 * Shop Reports Route — Admin & Financial Profit/Valuation Reporting (Integer Paise Math)
 * Mounted at /api/shop/reports and /api/reports
 */
import express from 'express';
import { Batch, Invoice, Product } from '../db.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import {
  authenticate,
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission,
} from '../middleware/auth.js';
import { isFinancialAuthorized, serializePurchaseOrders } from '../utils/serializer.js';
import { fromPaise, multiplyRatePaiseByQty, toPaise } from '../utils/money.js';
import { getFarmerOutstandingPaise } from '../services/farmerCreditService.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate, requireAnyAdmin);

router.get('/sales', requirePermission('finance:reports:view'), async (req, res) => {
  try {
    const fromStr = (req.query.from as string) || new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const toStr = (req.query.to as string) || new Date().toISOString().slice(0, 10);

    const from = new Date(`${fromStr}T00:00:00.000Z`);
    const to = new Date(`${toStr}T23:59:59.999Z`);

    const invoices = await Invoice.find({
      createdAt: { $gte: from, $lte: to },
      status: { $ne: 'cancelled' },
    }).populate('items.productId', 'name category');

    let totalSalesPaise = 0;
    const categoryTotalsPaise: Record<string, number> = {};

    for (const inv of invoices) {
      totalSalesPaise += (inv as any).totalAmountPaise ?? toPaise(inv.totalAmount || 0);
      for (const it of inv.items) {
        const cat = (it.productId as any)?.category || 'Other';
        const linePaise = (it as any).totalPaise ?? toPaise(it.total || 0);
        categoryTotalsPaise[cat] = (categoryTotalsPaise[cat] || 0) + linePaise;
      }
    }

    const categoryBreakdown: Record<string, number> = {};
    for (const [k, v] of Object.entries(categoryTotalsPaise)) {
      categoryBreakdown[k] = fromPaise(v);
    }

    res.json({
      from: fromStr,
      to: toStr,
      totalBills: invoices.length,
      totalSales: fromPaise(totalSalesPaise),
      totalSalesPaise,
      categoryBreakdown,
    });
  } catch (err) {
    sendErpError(res, err, '[reports/sales]');
  }
});

router.get('/purchases', requireAnyAdmin, requireFinancialAccess, requirePermission('purchases:rates:view'), async (req: any, res) => {
  try {
    const fromStr = (req.query.from as string) || new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const toStr = (req.query.to as string) || new Date().toISOString().slice(0, 10);

    const from = new Date(`${fromStr}T00:00:00.000Z`);
    const to = new Date(`${toStr}T23:59:59.999Z`);

    const pos = await PurchaseOrder.find({
      createdAt: { $gte: from, $lte: to },
      status: { $ne: 'cancelled' },
    }).populate('supplierId', 'name');

    const totalOrderedPaise = pos.reduce(
      (s, po: any) => s + (po.totalExpectedAmountPaise ?? toPaise(po.totalExpectedAmount || 0)),
      0
    );
    const totalReceivedPaise = pos.reduce(
      (s, po: any) => s + (po.totalReceivedAmountPaise ?? toPaise(po.totalReceivedAmount || 0)),
      0
    );

    res.json({
      from: fromStr,
      to: toStr,
      totalPOs: pos.length,
      totalOrderedAmount: fromPaise(totalOrderedPaise),
      totalReceivedAmount: fromPaise(totalReceivedPaise),
      totalOrderedAmountPaise: totalOrderedPaise,
      totalReceivedAmountPaise: totalReceivedPaise,
      pos: serializePurchaseOrders(pos, req.user?.role),
    });
  } catch (err) {
    sendErpError(res, err, '[reports/purchases]');
  }
});

router.get('/stock', requirePermission('finance:reports:view'), async (req, res) => {
  try {
    const products = await Product.find({ isActive: true })
      .select('name code category unit baseStockUnit packSize stockQuantity mrp approvedSellingRate approvedSellingRatePaise purchaseRate purchaseRatePaise');

    const activeBatches: any[] = await Batch.find({ status: 'active', availableQuantity: { $gt: 0 } })
      .select('productId ownershipType availableQuantity landedCostPaise unitCostPaise');

    const batchMap = new Map<string, { ownedQty: number; consignmentQty: number; ownedValPaise: number; consignmentValPaise: number }>();
    for (const b of activeBatches) {
      const pid = String(b.productId);
      const entry = batchMap.get(pid) || { ownedQty: 0, consignmentQty: 0, ownedValPaise: 0, consignmentValPaise: 0 };
      const avail = Number(b.availableQuantity || 0);
      const unitCost = Number(b.landedCostPaise ?? b.unitCostPaise ?? 0);
      const val = multiplyRatePaiseByQty(unitCost, avail);
      if (b.ownershipType === 'consignment') {
        entry.consignmentQty += avail;
        entry.consignmentValPaise += val;
      } else {
        entry.ownedQty += avail;
        entry.ownedValPaise += val;
      }
      batchMap.set(pid, entry);
    }

    const isFinancial = isFinancialAuthorized(req.user?.role);

    let totalValuationSellingPaise = 0;
    let totalValuationPurchasePaise = 0;
    let totalOwnedValuationPaise = 0;
    let totalConsignmentValuePaise = 0;

    const inventory = products.map((p: any) => {
      const stock = p.stockQuantity || 0;
      const sellingRatePaise = p.approvedSellingRatePaise ?? toPaise(p.approvedSellingRate || 0);
      const sellingValPaise = multiplyRatePaiseByQty(sellingRatePaise, stock);
      totalValuationSellingPaise += sellingValPaise;

      const bStat = batchMap.get(String(p._id));
      let purchaseValPaise = 0;
      const purchaseRatePaise = p.purchaseRatePaise ?? (p.purchaseRate ? toPaise(p.purchaseRate) : 0);
      if (isFinancial) {
        if (bStat) {
          purchaseValPaise = bStat.ownedValPaise;
          totalOwnedValuationPaise += bStat.ownedValPaise;
          totalConsignmentValuePaise += bStat.consignmentValPaise;
        } else if (purchaseRatePaise > 0) {
          purchaseValPaise = multiplyRatePaiseByQty(purchaseRatePaise, stock);
          totalOwnedValuationPaise += purchaseValPaise;
        }
        totalValuationPurchasePaise += purchaseValPaise;
      }

      return {
        _id: p._id,
        name: p.name,
        code: p.code,
        category: p.category,
        unit: p.baseStockUnit || p.unit,
        stockQuantity: stock,
        ownedQuantity: bStat ? bStat.ownedQty : stock,
        consignmentQuantity: bStat ? bStat.consignmentQty : 0,
        approvedSellingRate: p.approvedSellingRate,
        sellingValuation: fromPaise(sellingValPaise),
        sellingValuationPaise: sellingValPaise,
        ...(isFinancial
          ? {
              purchaseRate: p.purchaseRate,
              purchaseValuation: fromPaise(purchaseValPaise),
              purchaseValuationPaise: purchaseValPaise,
              consignmentValue: fromPaise(bStat?.consignmentValPaise ?? 0),
              consignmentValuePaise: bStat?.consignmentValPaise ?? 0,
            }
          : {}),
      };
    });

    res.json({
      totalProducts: products.length,
      totalValuationSelling: fromPaise(totalValuationSellingPaise),
      totalValuationSellingPaise,
      ...(isFinancial
        ? {
            totalValuationPurchase: fromPaise(totalValuationPurchasePaise),
            totalValuationPurchasePaise,
            totalOwnedValuation: fromPaise(totalOwnedValuationPaise),
            totalOwnedValuationPaise,
            totalConsignmentValue: fromPaise(totalConsignmentValuePaise),
            totalConsignmentValuePaise,
          }
        : {}),
      inventory,
    });
  } catch (err) {
    sendErpError(res, err, '[reports/stock]');
  }
});

router.get('/expenses', requireAnyAdmin, requireFinancialAccess, requirePermission('purchases:expenses'), async (req, res) => {
  try {
    const fromStr = (req.query.from as string) || new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const toStr = (req.query.to as string) || new Date().toISOString().slice(0, 10);

    const from = new Date(`${fromStr}T00:00:00.000Z`);
    const to = new Date(`${toStr}T23:59:59.999Z`);

    const expenses = await PurchaseExpense.find({
      expenseDate: { $gte: from, $lte: to },
    }).populate('purchaseOrderId', 'poNumber supplierName');

    const byCategoryPaise: Record<string, { totalPaise: number; count: number }> = {};
    let totalAmountPaise = 0;

    for (const exp of expenses) {
      const cat = exp.category || 'other';
      const amtPaise = (exp as any).amountPaise ?? toPaise(exp.amount || 0);
      if (!byCategoryPaise[cat]) byCategoryPaise[cat] = { totalPaise: 0, count: 0 };
      byCategoryPaise[cat].totalPaise += amtPaise;
      byCategoryPaise[cat].count += 1;
      totalAmountPaise += amtPaise;
    }

    const byCategory: Record<string, { total: number; totalPaise: number; count: number }> = {};
    for (const [k, v] of Object.entries(byCategoryPaise)) {
      byCategory[k] = { total: fromPaise(v.totalPaise), totalPaise: v.totalPaise, count: v.count };
    }

    res.json({
      from: fromStr,
      to: toStr,
      totalExpenses: fromPaise(totalAmountPaise),
      totalExpensesPaise: totalAmountPaise,
      byCategory,
      expenses,
    });
  } catch (err) {
    sendErpError(res, err, '[reports/expenses]');
  }
});

router.get('/credit', requirePermission('finance:reports:view'), async (_req, res) => {
  try {
    const farmers = await ShopFarmer.find({
      isActive: true,
      $or: [{ totalCreditPaise: { $gt: 0 } }, { totalCredit: { $gt: 0 } }],
    })
      .select('name phoneNumber village totalCredit totalCreditPaise creditStatus updatedAt')
      .sort({ totalCreditPaise: -1, totalCredit: -1 });

    const totalOutstandingPaise = farmers.reduce((s, f) => s + getFarmerOutstandingPaise(f), 0);

    res.json({
      totalFarmersWithCredit: farmers.length,
      totalOutstanding: fromPaise(totalOutstandingPaise),
      totalOutstandingPaise,
      farmers,
    });
  } catch (err) {
    sendErpError(res, err, '[reports/credit]');
  }
});

router.get('/profit', requireAnyAdmin, requireFinancialAccess, requirePermission('finance:profit:view'), async (req, res) => {
  try {
    const fromStr = (req.query.from as string) || new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const toStr = (req.query.to as string) || new Date().toISOString().slice(0, 10);

    const from = new Date(`${fromStr}T00:00:00.000Z`);
    const to = new Date(`${toStr}T23:59:59.999Z`);

    const invoices = await Invoice.find({
      createdAt: { $gte: from, $lte: to },
      status: { $ne: 'cancelled' },
    }).populate('items.productId', 'name purchaseRate purchaseRatePaise landedCostPerUnitPaise approvedSellingRate');

    let totalRevenuePaise = 0;
    let totalCostOfGoodsPaise = 0;

    for (const inv of invoices) {
      totalRevenuePaise += (inv as any).totalAmountPaise ?? toPaise(inv.totalAmount || 0);
      if ((inv as any).costOfGoodsPaise != null) {
        totalCostOfGoodsPaise += (inv as any).costOfGoodsPaise;
      } else {
        for (const it of inv.items) {
          const prod = it.productId as any;
          if ((it as any).costSnapshotPaise != null) {
            totalCostOfGoodsPaise += (it as any).costSnapshotPaise;
          } else {
            const qty = it.quantity || 0;
            const unitCostPaise = prod?.landedCostPerUnitPaise ?? prod?.purchaseRatePaise ?? toPaise(prod?.purchaseRate || 0);
            totalCostOfGoodsPaise += multiplyRatePaiseByQty(unitCostPaise, qty);
          }
        }
      }
    }

    const grossProfitPaise = totalRevenuePaise - totalCostOfGoodsPaise;
    const grossMarginPercent =
      totalRevenuePaise > 0 ? Math.round((grossProfitPaise / totalRevenuePaise) * 10000) / 100 : 0;

    res.json({
      from: fromStr,
      to: toStr,
      totalRevenue: fromPaise(totalRevenuePaise),
      totalCostOfGoods: fromPaise(totalCostOfGoodsPaise),
      grossProfit: fromPaise(grossProfitPaise),
      totalRevenuePaise,
      totalCostOfGoodsPaise,
      grossProfitPaise,
      grossMarginPercent,
    });
  } catch (err) {
    sendErpError(res, err, '[reports/profit]');
  }
});

export default router;
