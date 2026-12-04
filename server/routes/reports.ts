/**
 * Shop Reports Route — Admin & Financial Profit/Valuation Reporting (Integer Paise Math)
 * Mounted at /api/shop/reports and /api/reports
 */
import express from 'express';
import { AdminUser, Batch, Invoice, Payment, Product } from '../db.js';
import { AdminUser as StaffUser } from '../models/adminUser.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { ShopCulture } from '../models/culture.js';
import { SaleReturn } from '../models/saleReturn.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import {
  authenticate,
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission,
} from '../middleware/auth.js';
import { isFinancialAuthorized, serializePurchaseOrders } from '../utils/serializer.js';
import { fromPaise, multiplyRatePaiseByQty, toPaise } from '../utils/money.js';
import { getFarmerApprovedLimitPaise, getFarmerOutstandingPaise } from '../services/farmerCreditService.js';
import { sendErpError } from '../services/erpErrors.js';

function parseDateWindow(query: any, defaultDays = 30) {
  const fromStr = (query.from as string) || new Date(Date.now() - defaultDays * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const toStr = (query.to as string) || new Date().toISOString().slice(0, 10);
  const from = new Date(`${fromStr}T00:00:00.000Z`);
  const to = new Date(`${toStr}T23:59:59.999Z`);
  return { fromStr, toStr, from, to };
}

function paginateRows<T>(rows: T[], query: any) {
  const total = rows.length;
  const paginate = query.paginate === 'true' || query.page !== undefined;
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(1000, Math.max(1, Number(query.limit) || 100));
  const items = paginate ? rows.slice((page - 1) * limit, page * limit) : rows;
  return { items, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) };
}

function getIsoWeekKey(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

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

// ── Phase 2C Extended Reporting APIs (Pagination, Date Filtering & Export Contracts) ─

router.get('/sales-periods', requirePermission('finance:reports:view'), async (req, res) => {
  try {
    const period = req.query.period === 'monthly' ? 'monthly' : req.query.period === 'weekly' ? 'weekly' : 'daily';
    const { fromStr, toStr, from, to } = parseDateWindow(req.query, 90);
    const invFilter: any = { createdAt: { $gte: from, $lte: to }, status: { $ne: 'cancelled' } };
    if (req.query.farmerId) invFilter.farmerId = req.query.farmerId;

    const [invoices, returns] = await Promise.all([
      Invoice.find(invFilter).lean(),
      SaleReturn.find({ createdAt: { $gte: from, $lte: to }, refundStatus: { $ne: 'rejected' } }).lean(),
    ]);

    const keyFor = (dt: Date) =>
      period === 'monthly' ? dt.toISOString().slice(0, 7) : period === 'weekly' ? getIsoWeekKey(dt) : dt.toISOString().slice(0, 10);

    const map = new Map<string, any>();
    const ensure = (key: string) => {
      if (!map.has(key)) {
        map.set(key, { periodKey: key, billCount: 0, grossSalesPaise: 0, gstTotalPaise: 0, cashPaidPaise: 0, creditExtendedPaise: 0, returnsPaise: 0, netSalesPaise: 0 });
      }
      return map.get(key);
    };

    for (const inv of invoices as any[]) {
      const b = ensure(keyFor(new Date(inv.createdAt)));
      b.billCount += 1;
      b.grossSalesPaise += Number(inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0));
      b.gstTotalPaise += Number(inv.gstTotalPaise || 0);
      b.cashPaidPaise += Number(inv.paidAmountPaise ?? toPaise(inv.paidAmount || 0));
      b.creditExtendedPaise += Number(inv.creditAmountPaise ?? toPaise(inv.creditAmount || 0));
    }
    for (const ret of returns as any[]) {
      const b = ensure(keyFor(new Date(ret.createdAt)));
      b.returnsPaise += Number(ret.totalRefundPaise ?? toPaise(ret.totalRefund || 0));
    }

    const rows = [...map.values()]
      .map((r) => ({ ...r, netSalesPaise: r.grossSalesPaise - r.returnsPaise, netSales: fromPaise(r.grossSalesPaise - r.returnsPaise) }))
      .sort((a, b) => a.periodKey.localeCompare(b.periodKey));

    const paged = paginateRows(rows, req.query);
    res.setHeader('X-Total-Count', String(paged.total));
    res.json({ from: fromStr, to: toStr, period, exportReady: true, ...paged });
  } catch (err) {
    sendErpError(res, err, '[reports/sales-periods]');
  }
});

router.get('/farmer-credit', requirePermission('finance:reports:view'), async (req, res) => {
  try {
    const filter: any = { isActive: true };
    if (req.query.creditStatus) filter.creditStatus = req.query.creditStatus;
    const farmers: any[] = await ShopFarmer.find(filter)
      .select('name farmerCode phoneNumber village creditStatus creditDueDays totalCredit totalCreditPaise creditLimit creditLimitPaise creditApproval')
      .lean();

    const rows: any[] = [];
    for (const f of farmers) {
      const outstandingPaise = getFarmerOutstandingPaise(f);
      if (req.query.onlyOutstanding === 'true' && outstandingPaise <= 0) continue;
      const invs: any[] = await Invoice.find({ farmerId: String(f._id), status: { $ne: 'cancelled' } })
        .select('totalAmountPaise totalAmount paidAmountPaise paidAmount createdAt')
        .lean();
      const totalPurchasedPaise = invs.reduce((s, i) => s + Number(i.totalAmountPaise ?? toPaise(i.totalAmount || 0)), 0);
      const totalPaidPaise = invs.reduce((s, i) => s + Number(i.paidAmountPaise ?? toPaise(i.paidAmount || 0)), 0);
      const limitPaise = getFarmerApprovedLimitPaise(f);
      rows.push({
        farmerId: f._id,
        farmerCode: f.farmerCode,
        name: f.name,
        phoneNumber: f.phoneNumber,
        village: f.village,
        creditStatus: f.creditStatus || 'none',
        billCount: invs.length,
        totalPurchasedPaise,
        totalPaidPaise,
        outstandingPaise,
        outstanding: fromPaise(outstandingPaise),
        approvedLimitPaise: limitPaise,
        limitUtilizationPercent: limitPaise > 0 ? Math.round((outstandingPaise / limitPaise) * 10000) / 100 : 0,
      });
    }

    rows.sort((a, b) => b.outstandingPaise - a.outstandingPaise);
    const paged = paginateRows(rows, req.query);
    res.setHeader('X-Total-Count', String(paged.total));
    res.json({ exportReady: true, ...paged });
  } catch (err) {
    sendErpError(res, err, '[reports/farmer-credit]');
  }
});

router.get('/culture-outstanding', requirePermission('finance:reports:view'), async (req, res) => {
  try {
    const filter: any = {};
    if (req.query.farmerId) filter.farmerId = req.query.farmerId;
    if (req.query.status) filter.status = req.query.status;

    const cultures: any[] = await ShopCulture.find(filter)
      .populate('farmerId', 'name farmerCode phoneNumber village')
      .sort({ startDate: -1 })
      .lean();

    const rows: any[] = [];
    for (const c of cultures) {
      const invs: any[] = await Invoice.find({ cultureId: c._id, status: { $ne: 'cancelled' } }).lean();
      const totalPurchasedPaise = invs.reduce((s, i) => s + Number(i.totalAmountPaise ?? toPaise(i.totalAmount || 0)), 0);
      const totalPaidPaise = invs.reduce((s, i) => s + Number(i.paidAmountPaise ?? toPaise(i.paidAmount || 0)), 0);
      const outstandingCreditPaise = invs.reduce(
        (s, i) => s + Number(i.creditAmountPaise ?? Math.max(0, (i.totalAmountPaise ?? 0) - (i.paidAmountPaise ?? 0))),
        0
      );
      rows.push({
        _id: c._id,
        cultureId: c.cultureId,
        farmer: c.farmerId,
        cropType: c.cropType,
        status: c.status,
        startDate: c.startDate,
        expectedHarvestDate: c.expectedHarvestDate,
        actualCompletionDate: c.actualCompletionDate || c.endDate,
        billCount: invs.length,
        totalPurchasedPaise,
        totalPaidPaise,
        totalReturnsPaise: c.totalReturnsPaise || 0,
        totalHarvestSettledPaise: c.totalHarvestSettledPaise || 0,
        outstandingCreditPaise,
        outstandingCredit: fromPaise(outstandingCreditPaise),
      });
    }

    const paged = paginateRows(rows, req.query);
    res.setHeader('X-Total-Count', String(paged.total));
    res.json({ exportReady: true, ...paged });
  } catch (err) {
    sendErpError(res, err, '[reports/culture-outstanding]');
  }
});

router.get('/product-sales', requirePermission('finance:reports:view'), async (req, res) => {
  try {
    const { fromStr, toStr, from, to } = parseDateWindow(req.query, 30);
    const groupBy = req.query.groupBy === 'brand' || req.query.groupBy === 'company' ? req.query.groupBy : 'product';

    const invoices: any[] = await Invoice.find({ createdAt: { $gte: from, $lte: to }, status: { $ne: 'cancelled' } })
      .populate('items.productId', 'name code company brand category baseStockUnit')
      .lean();

    const buckets = new Map<string, any>();
    for (const inv of invoices) {
      for (const it of inv.items || []) {
        const prod = it.productId || {};
        if (req.query.company && String(prod.company || '').toLowerCase() !== String(req.query.company).toLowerCase()) {
          continue;
        }
        const key =
          groupBy === 'company'
            ? String(prod.company || 'Unknown')
            : groupBy === 'brand'
              ? String(prod.brand || prod.company || 'Unbranded')
              : String(prod._id || it.productId || it.productName);
        const cur = buckets.get(key) || {
          key,
          name: groupBy === 'product' ? (it.productName || prod.name) : key,
          code: groupBy === 'product' ? (it.productCode || prod.code) : undefined,
          company: prod.company,
          brand: prod.brand,
          category: prod.category,
          unit: prod.baseStockUnit || it.unit,
          quantitySold: 0,
          taxablePaise: 0,
          gstPaise: 0,
          grossRevenuePaise: 0,
          billCount: 0,
        };
        cur.quantitySold += Number(it.baseQuantity ?? it.quantity ?? 0);
        cur.taxablePaise += Number(it.taxableAmountPaise ?? 0);
        cur.gstPaise += Number(it.gstAmountPaise ?? 0);
        cur.grossRevenuePaise += Number(it.totalPaise ?? toPaise(it.total || 0));
        cur.billCount += 1;
        buckets.set(key, cur);
      }
    }

    const rows = [...buckets.values()].sort((a, b) => b.grossRevenuePaise - a.grossRevenuePaise);
    const paged = paginateRows(rows, req.query);
    res.setHeader('X-Total-Count', String(paged.total));
    res.json({ from: fromStr, to: toStr, groupBy, exportReady: true, ...paged });
  } catch (err) {
    sendErpError(res, err, '[reports/product-sales]');
  }
});

router.get('/payment-mix', requirePermission('finance:reports:view'), async (req, res) => {
  try {
    const { fromStr, toStr, from, to } = parseDateWindow(req.query, 30);
    const [invoices, payments] = await Promise.all([
      Invoice.find({ createdAt: { $gte: from, $lte: to }, status: { $ne: 'cancelled' } }).lean(),
      Payment.find({ createdAt: { $gte: from, $lte: to } }).lean(),
    ]);

    const totalSalesPaise = invoices.reduce((s, i: any) => s + Number(i.totalAmountPaise ?? toPaise(i.totalAmount || 0)), 0);
    const creditSalesPaise = invoices.reduce((s, i: any) => s + Number(i.creditAmountPaise ?? toPaise(i.creditAmount || 0)), 0);
    const salePayments = { Cash: 0, UPI: 0, Bank: 0 };
    const creditRecoveries = { Cash: 0, UPI: 0, Bank: 0 };

    for (const p of payments as any[]) {
      const target = p.paymentType === 'credit_recovery' || !p.invoiceId ? creditRecoveries : salePayments;
      const slices =
        Array.isArray(p.allocations) && p.allocations.length > 0
          ? p.allocations
          : [{ method: p.method, amountPaise: p.amountPaise ?? toPaise(p.amount || 0) }];
      for (const s of slices) {
        if (s.method === 'Cash' || s.method === 'UPI' || s.method === 'Bank') {
          target[s.method] += Number(s.amountPaise ?? toPaise(s.amount || 0));
        }
      }
    }

    res.json({
      from: fromStr,
      to: toStr,
      billCount: invoices.length,
      totalSalesPaise,
      creditSalesPaise,
      immediateSalesCollectedPaise: {
        cashPaise: salePayments.Cash,
        upiPaise: salePayments.UPI,
        bankPaise: salePayments.Bank,
        totalPaise: salePayments.Cash + salePayments.UPI + salePayments.Bank,
      },
      creditRecoveriesPaise: {
        cashPaise: creditRecoveries.Cash,
        upiPaise: creditRecoveries.UPI,
        bankPaise: creditRecoveries.Bank,
        totalPaise: creditRecoveries.Cash + creditRecoveries.UPI + creditRecoveries.Bank,
      },
    });
  } catch (err) {
    sendErpError(res, err, '[reports/payment-mix]');
  }
});

router.get('/credit-recoveries', requirePermission('finance:reports:view'), async (req, res) => {
  try {
    const { fromStr, toStr, from, to } = parseDateWindow(req.query, 30);
    const filter: any = {
      createdAt: { $gte: from, $lte: to },
      $or: [{ paymentType: 'credit_recovery' }, { invoiceId: { $exists: false } }, { invoiceId: null }],
    };
    if (req.query.farmerId) filter.farmerId = req.query.farmerId;

    const payments: any[] = await Payment.find(filter).sort({ createdAt: -1 }).lean();
    const totalRecoveredPaise = payments.reduce((s, p) => s + Number(p.amountPaise ?? toPaise(p.amount || 0)), 0);
    const paged = paginateRows(payments, req.query);
    res.setHeader('X-Total-Count', String(paged.total));
    res.json({ from: fromStr, to: toStr, totalRecoveredPaise, totalRecovered: fromPaise(totalRecoveredPaise), exportReady: true, ...paged });
  } catch (err) {
    sendErpError(res, err, '[reports/credit-recoveries]');
  }
});

router.get('/returns', requirePermission('finance:reports:view'), async (req, res) => {
  try {
    const { fromStr, toStr, from, to } = parseDateWindow(req.query, 30);
    const filter: any = { createdAt: { $gte: from, $lte: to } };
    if (req.query.farmerId) filter.farmerId = req.query.farmerId;

    const returns: any[] = await SaleReturn.find(filter).populate('invoiceId', 'invoiceNumber').sort({ createdAt: -1 }).lean();
    let totalRefundPaise = 0;
    let totalGstAdjustmentPaise = 0;
    let resalableUnits = 0;
    let damagedOrExpiredUnits = 0;

    for (const r of returns) {
      totalRefundPaise += Number(r.totalRefundPaise ?? toPaise(r.totalRefund || 0));
      totalGstAdjustmentPaise += Number(r.gstAdjustmentPaise || 0);
      for (const it of r.items || []) {
        if (it.condition === 'resalable') resalableUnits += Number(it.quantity || 0);
        else damagedOrExpiredUnits += Number(it.quantity || 0);
      }
    }

    const paged = paginateRows(returns, req.query);
    res.setHeader('X-Total-Count', String(paged.total));
    res.json({
      from: fromStr,
      to: toStr,
      totalRefundPaise,
      totalRefund: fromPaise(totalRefundPaise),
      totalGstAdjustmentPaise,
      resalableUnits,
      damagedOrExpiredUnits,
      exportReady: true,
      ...paged,
    });
  } catch (err) {
    sendErpError(res, err, '[reports/returns]');
  }
});

router.get('/harvest-settlements', requirePermission('finance:reports:view'), async (req, res) => {
  try {
    const { fromStr, toStr, from, to } = parseDateWindow(req.query, 90);
    const filter: any = { harvestDate: { $gte: from, $lte: to } };
    if (req.query.farmerId) filter.farmerId = req.query.farmerId;
    if (req.query.status) filter.status = req.query.status;

    const rows: any[] = await HarvestSettlement.find(filter)
      .populate('farmerId', 'name farmerCode phoneNumber')
      .populate('cultureId', 'cultureId status')
      .sort({ harvestDate: -1 })
      .lean();

    const totals = rows.reduce(
      (acc, r) => {
        acc.grossValuePaise += Number(r.grossValuePaise || 0);
        acc.commissionAmountPaise += Number(r.commissionAmountPaise || 0);
        acc.totalExpensesPaise += Number(r.totalExpensesPaise || 0);
        acc.creditDeductedPaise += Number(r.creditDeductedPaise || 0);
        acc.netPayableToFarmerPaise += Number(r.netPayableToFarmerPaise || 0);
        return acc;
      },
      { grossValuePaise: 0, commissionAmountPaise: 0, totalExpensesPaise: 0, creditDeductedPaise: 0, netPayableToFarmerPaise: 0 }
    );

    const paged = paginateRows(rows, req.query);
    res.setHeader('X-Total-Count', String(paged.total));
    res.json({ from: fromStr, to: toStr, totals, exportReady: true, ...paged });
  } catch (err) {
    sendErpError(res, err, '[reports/harvest-settlements]');
  }
});

router.get('/staff-performance', requirePermission('finance:reports:view'), async (req, res) => {
  try {
    const { fromStr, toStr, from, to } = parseDateWindow(req.query, 30);
    const [invoices, staffUsers, adminUsers] = await Promise.all([
      Invoice.find({ createdAt: { $gte: from, $lte: to }, status: { $ne: 'cancelled' } }).lean(),
      StaffUser.find({}).select('name email role').lean(),
      AdminUser.find({}).select('name email role').lean(),
    ]);

    const userLookup = new Map<string, any>();
    for (const u of [...(staffUsers as any[]), ...(adminUsers as any[])]) {
      userLookup.set(String(u._id), { name: u.name, role: u.role });
    }

    const byStaff = new Map<string, any>();
    for (const inv of invoices as any[]) {
      const uid = String(inv.createdBy || 'unknown');
      const profile = userLookup.get(uid) || { name: uid, role: 'unknown' };
      const cur = byStaff.get(uid) || {
        userId: uid,
        staffName: profile.name,
        role: profile.role,
        billCount: 0,
        totalSalesPaise: 0,
        collectedPaise: 0,
        creditExtendedPaise: 0,
      };
      cur.billCount += 1;
      cur.totalSalesPaise += Number(inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0));
      cur.collectedPaise += Number(inv.paidAmountPaise ?? toPaise(inv.paidAmount || 0));
      cur.creditExtendedPaise += Number(inv.creditAmountPaise ?? toPaise(inv.creditAmount || 0));
      byStaff.set(uid, cur);
    }

    const rows = [...byStaff.values()].sort((a, b) => b.totalSalesPaise - a.totalSalesPaise);
    const paged = paginateRows(rows, req.query);
    res.setHeader('X-Total-Count', String(paged.total));
    res.json({ from: fromStr, to: toStr, exportReady: true, ...paged });
  } catch (err) {
    sendErpError(res, err, '[reports/staff-performance]');
  }
});

router.get('/profit-by-product', requireAnyAdmin, requireFinancialAccess, requirePermission('finance:profit:view'), async (req, res) => {
  try {
    const { fromStr, toStr, from, to } = parseDateWindow(req.query, 30);
    const invoices: any[] = await Invoice.find({ createdAt: { $gte: from, $lte: to }, status: { $ne: 'cancelled' } })
      .populate('items.productId', 'name code company category purchaseRatePaise landedCostPerUnitPaise')
      .lean();

    const byProd = new Map<string, any>();
    for (const inv of invoices) {
      for (const it of inv.items || []) {
        const prod = it.productId || {};
        const pid = String(prod._id || it.productId);
        const revP = Number(it.totalPaise ?? toPaise(it.total || 0));
        const unitCostP = prod?.landedCostPerUnitPaise ?? prod?.purchaseRatePaise ?? 0;
        const cogsP = it.costSnapshotPaise != null ? Number(it.costSnapshotPaise) : multiplyRatePaiseByQty(unitCostP, Number(it.quantity || 0));
        const cur = byProd.get(pid) || {
          productId: pid,
          code: it.productCode || prod.code,
          name: it.productName || prod.name,
          company: prod.company,
          quantitySold: 0,
          revenuePaise: 0,
          costOfGoodsPaise: 0,
          grossProfitPaise: 0,
        };
        cur.quantitySold += Number(it.baseQuantity ?? it.quantity ?? 0);
        cur.revenuePaise += revP;
        cur.costOfGoodsPaise += cogsP;
        cur.grossProfitPaise = cur.revenuePaise - cur.costOfGoodsPaise;
        byProd.set(pid, cur);
      }
    }

    const rows = [...byProd.values()]
      .map((r) => ({
        ...r,
        grossMarginPercent: r.revenuePaise > 0 ? Math.round((r.grossProfitPaise / r.revenuePaise) * 10000) / 100 : 0,
        markupPercent: r.costOfGoodsPaise > 0 ? Math.round((r.grossProfitPaise / r.costOfGoodsPaise) * 10000) / 100 : 0,
      }))
      .sort((a, b) => b.grossProfitPaise - a.grossProfitPaise);

    const paged = paginateRows(rows, req.query);
    res.setHeader('X-Total-Count', String(paged.total));
    res.json({ from: fromStr, to: toStr, exportReady: true, ...paged });
  } catch (err) {
    sendErpError(res, err, '[reports/profit-by-product]');
  }
});

// ── GET /operating-profit — P&L vs Operating Overhead vs Cash Flow Separation ──
router.get(
  '/operating-profit',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('finance:profit:view'),
  async (req, res) => {
    try {
      const { parseIstDateRange, getIstMonthBounds } = await import('../services/sequenceService.js');
      const { buildGeneralExpenseReport } = await import('../services/expenseService.js');
      const { ShopPayrollRecord, ShopPayrollPayment } = await import('../models/shopPayroll.js');
      const { ShopAttendance } = await import('../models/shopAttendance.js');
      const { ShopFarmer } = await import('../models/shopFarmer.js');
      const { Supplier } = await import('../models/supplier.js');

      const monthQuery = req.query.month ? String(req.query.month).trim().slice(0, 7) : undefined;
      const range = monthQuery
        ? (() => {
            const b = getIstMonthBounds(monthQuery);
            return { fromStr: b.from, toStr: b.to, start: b.start, end: b.end };
          })()
        : parseIstDateRange(
            req.query.from as string | undefined,
            req.query.to as string | undefined,
            30
          );

      const startMonthKey = range.fromStr.slice(0, 7);
      const endMonthKey = range.toStr.slice(0, 7);

      const [
        invoices,
        returns,
        payments,
        expenseReport,
        payrollRecords,
        payrollPayments,
        attendanceRows,
        farmers,
        suppliers,
      ] = await Promise.all([
        Invoice.find({ createdAt: { $gte: range.start, $lte: range.end }, status: { $ne: 'cancelled' } })
          .populate('items.productId', 'purchaseRatePaise landedCostPerUnitPaise')
          .lean(),
        SaleReturn.find({ createdAt: { $gte: range.start, $lte: range.end }, refundStatus: { $ne: 'rejected' } }).lean(),
        Payment.find({ createdAt: { $gte: range.start, $lte: range.end } }).lean(),
        buildGeneralExpenseReport({ from: range.fromStr, to: range.toStr }),
        ShopPayrollRecord.find({
          monthKey: { $gte: startMonthKey, $lte: endMonthKey },
          status: { $ne: 'cancelled' },
        }).lean(),
        ShopPayrollPayment.find({ dateKey: { $gte: range.fromStr, $lte: range.toStr } }).lean(),
        ShopAttendance.find({ dateKey: { $gte: range.fromStr, $lte: range.toStr } }).lean(),
        ShopFarmer.find({ active: { $ne: false } }).select('currentOutstandingPaise creditBalance').lean(),
        Supplier.find({ isActive: { $ne: false } }).select('currentBalancePaise').lean(),
      ]);

      let grossSalesPaise = 0;
      let cogsPaise = 0;
      for (const inv of invoices as any[]) {
        grossSalesPaise += Number(inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0));
        for (const it of inv.items || []) {
          const prod = it.productId || {};
          const unitCostP = prod.landedCostPerUnitPaise ?? prod.purchaseRatePaise ?? 0;
          cogsPaise +=
            it.costSnapshotPaise != null
              ? Number(it.costSnapshotPaise)
              : multiplyRatePaiseByQty(unitCostP, Number(it.quantity || 0));
        }
      }

      const returnsPaise = (returns as any[]).reduce(
        (s, r) => s + Number(r.totalRefundPaise ?? toPaise(r.totalRefund || 0)),
        0
      );
      const netRevenuePaise = Math.max(0, grossSalesPaise - returnsPaise);
      const grossProfitPaise = netRevenuePaise - cogsPaise;

      // Operating overhead (general expenses + non-overlapping DayClose petty expenses + accrued salary)
      const accruedPayrollPaise = (payrollRecords as any[]).reduce(
        (s, p) => s + Number(p.grossCompensationPaise ?? p.netPayablePaise ?? 0),
        0
      );
      const totalPayrollPayablePaise = (payrollRecords as any[]).reduce(
        (s, p) => s + Number(p.pendingBalancePaise || 0),
        0
      );
      const operatingExpensesPaise =
        expenseReport.totalApprovedPaise + expenseReport.dayClosePettyPaise + accruedPayrollPaise;
      const operatingProfitEstimatePaise = grossProfitPaise - operatingExpensesPaise;

      // Cash flow & balance sheet layer (strictly separated from P&L)
      const totalCashInflowsPaise = (payments as any[]).reduce(
        (s, p) => s + Number(p.amountPaise ?? toPaise(p.amount || 0)),
        0
      );
      const salaryPaidPeriodPaise = (payrollPayments as any[]).reduce(
        (s, p) => s + Number(p.amountPaise || 0),
        0
      );
      const outstandingFarmerCreditPaise = (farmers as any[]).reduce(
        (s, f) => s + Number(f.currentOutstandingPaise ?? toPaise(f.creditBalance || 0)),
        0
      );
      const outstandingSupplierPayablePaise = (suppliers as any[]).reduce(
        (s, sp) => s + Number(sp.currentBalancePaise || 0),
        0
      );

      let presentDays = 0;
      let absentDays = 0;
      let halfDays = 0;
      let leaveDays = 0;
      for (const a of attendanceRows as any[]) {
        if (a.status === 'present') presentDays += 1;
        else if (a.status === 'absent') absentDays += 1;
        else if (a.status === 'half_day') halfDays += 1;
        else if (a.status === 'paid_leave' || a.status === 'unpaid_leave') leaveDays += 1;
      }

      res.json({
        from: range.fromStr,
        to: range.toStr,
        pnl: {
          grossSalesPaise,
          returnsPaise,
          netRevenuePaise,
          cogsPaise,
          grossProfitPaise,
          grossMarginPercent: netRevenuePaise > 0 ? Math.round((grossProfitPaise / netRevenuePaise) * 10000) / 100 : 0,
          markupPercent: cogsPaise > 0 ? Math.round((grossProfitPaise / cogsPaise) * 10000) / 100 : 0,
          generalShopExpensesPaise: expenseReport.totalApprovedPaise,
          dayClosePettyExpensesPaise: expenseReport.dayClosePettyPaise,
          accruedStaffPayrollPaise: accruedPayrollPaise,
          totalOperatingExpensesPaise: operatingExpensesPaise,
          operatingProfitEstimatePaise,
          operatingMarginPercent:
            netRevenuePaise > 0 ? Math.round((operatingProfitEstimatePaise / netRevenuePaise) * 10000) / 100 : 0,
        },
        expensesByCategory: expenseReport.byCategory,
        cashFlowAndBalances: {
          collectionsInPeriodPaise: totalCashInflowsPaise,
          salaryPaidInPeriodPaise: salaryPaidPeriodPaise,
          outstandingFarmerReceivablePaise: outstandingFarmerCreditPaise,
          outstandingSupplierPayablePaise,
          outstandingSalaryPayablePaise: totalPayrollPayablePaise,
        },
        attendanceSnapshot: {
          presentDays,
          halfDays,
          absentDays,
          leaveDays,
          totalEntries: attendanceRows.length,
        },
        accountingBasisNote:
          'Gross Profit deducts COGS (already inclusive of capitalized purchase transport/loading expenses). Operating Profit Estimate further deducts approved shop overhead and accrued payroll. Cash payouts, receivables, and payables remain cleanly separated from accrual P&L.',
      });
    } catch (err) {
      sendErpError(res, err, '[reports/operating-profit]');
    }
  }
);

export default router;
