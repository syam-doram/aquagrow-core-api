/**
 * Shop Reports Route — Admin & Financial Profit/Valuation Reporting (Integer Paise Math)
 * Mounted at /api/shop/reports and /api/reports
 */
import express from 'express';
import mongoose from 'mongoose';
import { AdminUser, Batch, Invoice, Payment, Product } from '../db.js';
import { FinancialTransaction } from '../models/financialTransaction.js';
import {
  buildAccountOrBookReport,
  buildCanonicalFarmerOutstandingReport,
  buildCanonicalSupplierOutstandingReport,
  buildDayClosingsReport,
  buildOperatingExpenseReportCanonical,
  buildReceiptsAndPaymentsReport,
} from '../services/financialReportsService.js';
import { AdminUser as StaffUser } from '../models/adminUser.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { SupplierPurchaseInvoice } from '../models/supplierPurchaseInvoice.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { ShopCulture } from '../models/culture.js';
import { SaleReturn } from '../models/saleReturn.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import {
  authenticate,
  requireAnyAdmin,
  requireAnyPermission,
  requireFinancialAccess,
  requirePermission,
} from '../middleware/auth.js';
import {
  isFinancialAuthorized,
  serializeHarvestSettlements,
  serializePurchaseOrders,
} from '../utils/serializer.js';
import { fromPaise, multiplyRatePaiseByQty, toPaise } from '../utils/money.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { buildDiscountHistoryReport } from '../services/discountService.js';
import { getFarmerApprovedLimitPaise, getFarmerOutstandingPaise } from '../services/farmerCreditService.js';
import { computeInventoryValuationSummary } from '../services/inventoryService.js';
import { baseQtyToPackages, computeBaseUnitsPerPackage, validateProductUnitConfig } from '../utils/packageConversion.js';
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
      status: { $nin: ['CANCELLED', 'cancelled'] },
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
      .select(
        'name code company category packageType unit baseStockUnit packSize pricingBasis gstRate rateTaxBasis gstInclusive unitConversions allowLooseSale stockQuantity mrp mrpPaise approvedSellingRate approvedSellingRatePaise cashSellingRate cashSellingRatePaise creditSellingRate creditSellingRatePaise cashSellingDiscountPercent creditSellingDiscountPercent purchaseRate purchaseRatePaise landedCostPerUnitPaise'
      );

    const allBatches: any[] = await Batch.find({})
      .select('productId batchNumber status expiryDate ownershipType availableQuantity receivedQuantity quantity landedCostPaise unitCostPaise purchaseRatePaise');

    const isFinancial = isFinancialAuthorized(req.user?.role);
    const valuationSummary = computeInventoryValuationSummary(products as any[], allBatches as any[]);

    let totalValuationSellingPaise = 0;
    let totalValuationCreditPaise = 0;
    let totalValuationPurchasePaise = 0;
    let totalOwnedValuationPaise = 0;
    let totalConsignmentValuePaise = 0;

    const inventory = products.map((p: any) => {
      const stock = p.stockQuantity || 0;
      const factor = computeBaseUnitsPerPackage(p);
      const pkgs = baseQtyToPackages(stock, factor);
      const pStat = valuationSummary.byProductMap.get(String(p._id));
      const unitInfo = validateProductUnitConfig(p);

      const sellingValPaise = pStat ? pStat.cashRetailPaise : 0;
      const creditSellingValPaise = pStat ? pStat.creditRetailPaise : 0;
      totalValuationSellingPaise += sellingValPaise;
      totalValuationCreditPaise += creditSellingValPaise;

      let purchaseValPaise = 0;
      let consignmentValPaise = 0;
      if (isFinancial && pStat) {
        purchaseValPaise = pStat.ownedCostPaise;
        consignmentValPaise = pStat.consignmentCostPaise;
        totalOwnedValuationPaise += purchaseValPaise;
        totalConsignmentValuePaise += consignmentValPaise;
        totalValuationPurchasePaise += purchaseValPaise;
      }

      return {
        _id: p._id,
        name: p.name,
        code: p.code,
        category: p.category,
        packageType: p.packageType,
        packSize: p.packSize,
        unit: unitInfo.effectiveBaseUnit || p.unit,
        stockQuantity: stock,
        packagesAvailable: pkgs,
        ownedQuantity: pStat ? pStat.ownedAvailBase : stock,
        consignmentQuantity: pStat ? pStat.consignmentAvailBase : 0,
        approvedSellingRate: p.approvedSellingRate,
        sellingValuation: fromPaise(sellingValPaise),
        sellingValuationPaise: sellingValPaise,
        creditSellingValuation: fromPaise(creditSellingValPaise),
        creditSellingValuationPaise: creditSellingValPaise,
        ...(isFinancial
          ? {
              purchaseRate: p.purchaseRate,
              purchaseValuation: fromPaise(purchaseValPaise),
              purchaseValuationPaise: purchaseValPaise,
              consignmentValue: fromPaise(consignmentValPaise),
              consignmentValuePaise: consignmentValPaise,
            }
          : {}),
      };
    });

    res.json({
      totalProducts: products.length,
      totalValuationSelling: fromPaise(totalValuationSellingPaise),
      totalValuationSellingPaise,
      totalValuationCredit: fromPaise(totalValuationCreditPaise),
      totalValuationCreditPaise,
      ...(isFinancial
        ? {
            totalValuationPurchase: fromPaise(totalValuationPurchasePaise),
            totalValuationPurchasePaise,
            totalOwnedValuation: fromPaise(totalOwnedValuationPaise),
            totalOwnedValuationPaise,
            totalConsignmentValue: fromPaise(totalConsignmentValuePaise),
            totalConsignmentValuePaise,
            expectedCashGrossProfitPaise: valuationSummary.expectedCashGrossProfitPaise,
            expectedCreditGrossProfitPaise: valuationSummary.expectedCreditGrossProfitPaise,
            missingCostBatchCount: valuationSummary.missingCostBatchCount,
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
      status: { $ne: 'REVERSED' },
      excludedFromLogisticsCost: { $ne: true },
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

    let billedTotalPaise = 0;
    let totalRevenuePaise = 0;
    let totalOutputGstPaise = 0;
    let totalCostOfGoodsPaise = 0;
    let incompleteCostCount = 0;
    const incompleteInvoiceNumbers: string[] = [];

    for (const inv of invoices) {
      const invBilledP = (inv as any).totalAmountPaise ?? toPaise(inv.totalAmount || 0);
      const invGstP = Number((inv as any).gstTotalPaise ?? 0);
      const invNetRevP =
        (inv as any).subtotalPaise != null ? Number((inv as any).subtotalPaise) : Math.max(0, invBilledP - invGstP);
      billedTotalPaise += invBilledP;
      totalOutputGstPaise += invGstP;
      totalRevenuePaise += invNetRevP;

      let lineCostSum = 0;
      let hasLineCosts = false;
      let invMissingCost = Boolean((inv as any).hasMissingCostBatches);
      for (const it of inv.items || []) {
        const prod = it.productId as any;
        if ((it as any).hasMissingCostSnapshot) {
          invMissingCost = true;
        }
        if ((it as any).costExclGstSnapshotPaise != null) {
          const c = Number((it as any).costExclGstSnapshotPaise);
          lineCostSum += c;
          hasLineCosts = true;
          if (c <= 0 && (it.baseQuantity ?? it.quantity ?? 0) > 0) invMissingCost = true;
        } else if ((it as any).costSnapshotPaise != null) {
          const c = Number((it as any).costSnapshotPaise);
          lineCostSum += c;
          hasLineCosts = true;
          if (c <= 0 && (it.baseQuantity ?? it.quantity ?? 0) > 0) invMissingCost = true;
        } else if (prod) {
          const qty = it.baseQuantity ?? it.quantity ?? 0;
          const unitCostPaise = prod?.landedCostPerUnitPaise ?? prod?.purchaseRatePaise ?? toPaise(prod?.purchaseRate || 0);
          if (!unitCostPaise && qty > 0) invMissingCost = true;
          lineCostSum += multiplyRatePaiseByQty(unitCostPaise, qty);
          hasLineCosts = true;
        } else if ((it.baseQuantity ?? it.quantity ?? 0) > 0) {
          invMissingCost = true;
        }
      }
      if (hasLineCosts) {
        totalCostOfGoodsPaise += lineCostSum;
      } else if ((inv as any).costOfGoodsPaise != null) {
        totalCostOfGoodsPaise += Number((inv as any).costOfGoodsPaise);
      } else if (invNetRevP > 0) {
        invMissingCost = true;
      }
      if (invMissingCost) {
        incompleteCostCount += 1;
        if ((inv as any).invoiceNumber) incompleteInvoiceNumbers.push((inv as any).invoiceNumber);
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
      billedTotalPaise,
      totalOutputGstPaise,
      totalRevenuePaise,
      totalCostOfGoodsPaise,
      grossProfitPaise,
      grossMarginPercent,
      incompleteCostCount,
      incompleteInvoiceNumbers: incompleteInvoiceNumbers.slice(0, 20),
      completenessWarning:
        incompleteCostCount > 0
          ? `${incompleteCostCount} invoice(s) have missing/unconfirmed COGS batch snapshots; actual gross profit may change after purchase rate reconciliation.`
          : null,
      accountingBasisNote:
        'Net Revenue excludes output GST. COGS reflects landed inventory cost (inclusive of capitalized freight/unloading). Credit recoveries, supplier payments, capital entries, loan principal, and internal transfers are excluded.',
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
      .populate('buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
      .sort({ harvestDate: -1 })
      .lean();

    const financial = isFinancialAuthorized(req.user?.role);
    const totals = rows.reduce(
      (acc, r) => {
        acc.grossValuePaise += Number(r.grossValuePaise || 0);
        if (financial) {
          acc.commissionAmountPaise += Number(r.commissionAmountPaise || 0);
        }
        acc.totalExpensesPaise += Number(r.totalExpensesPaise || 0);
        acc.creditDeductedPaise += Number(r.creditDeductedPaise || 0);
        acc.netPayableToFarmerPaise += Number(r.netPayableToFarmerPaise || 0);
        return acc;
      },
      { grossValuePaise: 0, commissionAmountPaise: 0, totalExpensesPaise: 0, creditDeductedPaise: 0, netPayableToFarmerPaise: 0 }
    );
    if (!financial) {
      delete (totals as any).commissionAmountPaise;
    }

    const serializedRows = serializeHarvestSettlements(rows, req.user?.role);
    const paged = paginateRows(serializedRows, req.query);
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
        const lineBilledP = Number(it.totalPaise ?? toPaise(it.total || 0));
        const lineGstP = Number(it.gstAmountPaise ?? 0);
        const revP =
          it.taxableAmountPaise != null
            ? Number(it.taxableAmountPaise)
            : Math.max(0, lineBilledP - lineGstP);
        const unitCostP = prod?.landedCostPerUnitPaise ?? prod?.purchaseRatePaise ?? 0;
        const cogsP =
          it.costExclGstSnapshotPaise != null
            ? Number(it.costExclGstSnapshotPaise)
            : it.costSnapshotPaise != null
              ? Number(it.costSnapshotPaise)
              : multiplyRatePaiseByQty(unitCostP, Number(it.baseQuantity ?? it.quantity ?? 0));
        const cur = byProd.get(pid) || {
          productId: pid,
          code: it.productCode || prod.code,
          name: it.productName || prod.name,
          company: prod.company,
          quantitySold: 0,
          billedRevenuePaise: 0,
          gstCollectedPaise: 0,
          revenuePaise: 0,
          costOfGoodsPaise: 0,
          grossProfitPaise: 0,
        };
        cur.quantitySold += Number(it.baseQuantity ?? it.quantity ?? 0);
        cur.billedRevenuePaise += lineBilledP;
        cur.gstCollectedPaise += lineGstP;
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
        registerTxs,
      ] = await Promise.all([
        Invoice.find({ createdAt: { $gte: range.start, $lte: range.end }, status: { $ne: 'cancelled' } })
          .populate('items.productId', 'name purchaseRate purchaseRatePaise landedCostPerUnitPaise')
          .lean(),
        SaleReturn.find({
          createdAt: { $gte: range.start, $lte: range.end },
          approvalStatus: { $nin: ['PENDING_APPROVAL', 'REJECTED', 'REVERSED'] },
          refundStatus: { $ne: 'rejected' },
        }).lean(),
        Payment.find({ createdAt: { $gte: range.start, $lte: range.end } }).lean(),
        buildGeneralExpenseReport({ from: range.fromStr, to: range.toStr }),
        ShopPayrollRecord.find({
          monthKey: { $gte: startMonthKey, $lte: endMonthKey },
          status: { $ne: 'cancelled' },
        }).lean(),
        ShopPayrollPayment.find({ dateKey: { $gte: range.fromStr, $lte: range.toStr } }).lean(),
        ShopAttendance.find({ dateKey: { $gte: range.fromStr, $lte: range.toStr } }).lean(),
        ShopFarmer.find({ isActive: { $ne: false } }).select('totalCredit totalCreditPaise currentOutstandingPaise creditBalance').lean(),
        Supplier.find({ isActive: { $ne: false } }).select('outstandingPayablePaise unallocatedAdvancePaise openPoCommitmentPaise').lean(),
        mongoose.connection.readyState === 1 || Boolean((FinancialTransaction.find as any)?.mock)
          ? FinancialTransaction.find({
              transactionDateKey: { $gte: range.fromStr, $lte: range.toStr },
              verificationStatus: 'POSTED',
            })
              .select('sourceModule direction amountPaise')
              .lean()
          : Promise.resolve([]),
      ]);

      let grossBilledSalesPaise = 0;
      let outputGstCollectedPaise = 0;
      let grossSalesPaise = 0;
      let cogsPaise = 0;
      let incompleteCostCount = 0;
      const incompleteInvoiceNumbers: string[] = [];
      for (const inv of invoices as any[]) {
        const invBilledP = Number(inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0));
        const invGstP = Number(inv.gstTotalPaise ?? 0);
        const invNetP =
          inv.subtotalPaise != null ? Number(inv.subtotalPaise) : Math.max(0, invBilledP - invGstP);
        grossBilledSalesPaise += invBilledP;
        outputGstCollectedPaise += invGstP;
        grossSalesPaise += invNetP;
        let invMissingCost = Boolean(inv.hasMissingCostBatches);
        for (const it of inv.items || []) {
          const prod = it.productId || {};
          const unitCostP = prod.landedCostPerUnitPaise ?? prod.purchaseRatePaise ?? toPaise(prod.purchaseRate || 0);
          const qty = Number(it.baseQuantity ?? it.quantity ?? 0);
          if (it.hasMissingCostSnapshot) invMissingCost = true;
          if (it.costExclGstSnapshotPaise != null) {
            const c = Number(it.costExclGstSnapshotPaise);
            cogsPaise += c;
            if (c <= 0 && qty > 0) invMissingCost = true;
          } else if (it.costSnapshotPaise != null) {
            const c = Number(it.costSnapshotPaise);
            cogsPaise += c;
            if (c <= 0 && qty > 0) invMissingCost = true;
          } else {
            if (!unitCostP && qty > 0) invMissingCost = true;
            cogsPaise += multiplyRatePaiseByQty(unitCostP, qty);
          }
        }
        if (invMissingCost) {
          incompleteCostCount += 1;
          if (inv.invoiceNumber) incompleteInvoiceNumbers.push(inv.invoiceNumber);
        }
      }

      let returnsGstPaise = 0;
      let restockedCogsReversedPaise = 0;
      let quarantinedReturnCostPaise = 0;
      const returnsPaise = (returns as any[]).reduce((s, r) => {
        const totalRet = Number(r.totalRefundPaise ?? toPaise(r.totalRefund || 0));
        const gstRet = Number(r.gstAdjustmentPaise ?? 0);
        const netRet = r.subtotalRefundPaise != null ? Number(r.subtotalRefundPaise) : Math.max(0, totalRet - gstRet);
        returnsGstPaise += gstRet;
        for (const it of r.items || []) {
          const rCostP = Number(it.returnedCostPaise || 0);
          if (rCostP <= 0) continue;
          if (it.stockDisposition === 'QUARANTINED_NON_SALEABLE' || (it.condition && it.condition !== 'resalable')) {
            quarantinedReturnCostPaise += rCostP;
          } else {
            restockedCogsReversedPaise += rCostP;
          }
        }
        return s + netRet;
      }, 0);
      const netOutputGstCollectedPaise = Math.max(0, outputGstCollectedPaise - returnsGstPaise);
      const netCogsPaise = Math.max(0, cogsPaise - restockedCogsReversedPaise);
      const netRevenuePaise = Math.max(0, grossSalesPaise - returnsPaise);
      const grossProfitPaise = netRevenuePaise - netCogsPaise;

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
        (s, f) => s + getFarmerOutstandingPaise(f),
        0
      );
      const outstandingSupplierPayablePaise = (suppliers as any[]).reduce(
        (s, sp) => s + Number(sp.outstandingPayablePaise ?? sp.currentBalancePaise ?? 0),
        0
      );

      let creditRecoveriesExcludedPaise = 0;
      let farmerCashAdvancesExcludedPaise = 0;
      let supplierPaymentsExcludedPaise = 0;
      let procurementCapitalizedExcludedPaise = 0;
      let loanPrincipalRepaymentsExcludedPaise = 0;
      let loanReceiptsExcludedPaise = 0;
      let capitalContributionsExcludedPaise = 0;
      let capitalDrawingsExcludedPaise = 0;
      let internalTransfersExcludedPaise = 0;

      for (const tx of registerTxs as any[]) {
        const amt = Number(tx.amountPaise || 0);
        if (tx.sourceModule === 'FARMER_CREDIT_RECOVERY') creditRecoveriesExcludedPaise += amt;
        else if (tx.sourceModule === 'FARMER_CASH_ADVANCE') farmerCashAdvancesExcludedPaise += amt;
        else if (tx.sourceModule === 'SUPPLIER_PAYMENT' || tx.sourceModule === 'SUPPLIER_ADVANCE') supplierPaymentsExcludedPaise += amt;
        else if (tx.sourceModule === 'PROCUREMENT_EXPENSE') procurementCapitalizedExcludedPaise += amt;
        else if (tx.sourceModule === 'LOAN_REPAYMENT') loanPrincipalRepaymentsExcludedPaise += amt;
        else if (tx.sourceModule === 'LOAN_RECEIPT') loanReceiptsExcludedPaise += amt;
        else if (tx.sourceModule === 'CAPITAL_CONTRIBUTION') capitalContributionsExcludedPaise += amt;
        else if (tx.sourceModule === 'CAPITAL_DRAWING') capitalDrawingsExcludedPaise += amt;
        else if (tx.sourceModule === 'INTERNAL_TRANSFER' && tx.direction === 'MONEY_OUT') internalTransfersExcludedPaise += amt;
      }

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
          grossBilledSalesPaise,
          outputGstCollectedPaise: netOutputGstCollectedPaise,
          grossOutputGstPaise: outputGstCollectedPaise,
          returnsGstAdjustmentPaise: returnsGstPaise,
          grossSalesPaise,
          returnsPaise,
          netRevenuePaise,
          cogsPaise: netCogsPaise,
          grossCogsPaise: cogsPaise,
          restockedCogsReversedPaise,
          quarantinedReturnCostPaise,
          grossProfitPaise,
          grossMarginPercent: netRevenuePaise > 0 ? Math.round((grossProfitPaise / netRevenuePaise) * 10000) / 100 : 0,
          markupPercent: netCogsPaise > 0 ? Math.round((grossProfitPaise / netCogsPaise) * 10000) / 100 : 0,
          generalShopExpensesPaise: expenseReport.totalApprovedPaise,
          paidGeneralShopExpensesPaise: expenseReport.totalPaidApprovedPaise ?? expenseReport.totalApprovedPaise,
          unpaidGeneralShopExpensesPaise: expenseReport.totalUnpaidRecognizedPaise ?? 0,
          dayClosePettyExpensesPaise: expenseReport.dayClosePettyPaise,
          accruedStaffPayrollPaise: accruedPayrollPaise,
          totalOperatingExpensesPaise: operatingExpensesPaise,
          operatingProfitEstimatePaise,
          operatingMarginPercent:
            netRevenuePaise > 0 ? Math.round((operatingProfitEstimatePaise / netRevenuePaise) * 10000) / 100 : 0,
        },
        completeness: {
          incompleteCostCount,
          incompleteInvoiceNumbers: incompleteInvoiceNumbers.slice(0, 20),
          warning:
            incompleteCostCount > 0
              ? `${incompleteCostCount} invoice(s) have incomplete or zero batch COGS snapshots; operating profit excludes missing batch costs.`
              : null,
        },
        excludedNonPnlMovements: {
          creditRecoveriesPaise: creditRecoveriesExcludedPaise,
          farmerCashAdvancesPaise: farmerCashAdvancesExcludedPaise,
          supplierPaymentsAndAdvancesPaise: supplierPaymentsExcludedPaise,
          capitalizedProcurementExpensesPaise: procurementCapitalizedExcludedPaise,
          loanPrincipalRepaymentsPaise: loanPrincipalRepaymentsExcludedPaise,
          loanReceiptsPaise: loanReceiptsExcludedPaise,
          capitalContributionsPaise: capitalContributionsExcludedPaise,
          capitalDrawingsPaise: capitalDrawingsExcludedPaise,
          internalTransfersPaise: internalTransfersExcludedPaise,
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

// ── GET /wholesale-analysis — Authorized Financial Wholesale Purchase & Margin Analysis ─
router.get(
  '/wholesale-analysis',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('purchases:rates:view', 'finance:profit:view'),
  async (req: any, res) => {
    try {
      const { parseIstDateRange } = await import('../services/sequenceService.js');
      const { computeBaseUnitsPerPackage } = await import('../utils/packageConversion.js');
      const { computeNormalizedProductPricing } = await import('../utils/productReadiness.js');
      const { allocateProRataPaise, multiplyRatePaiseByQty } = await import('../utils/money.js');

      const range = parseIstDateRange(
        req.query.from as string | undefined,
        req.query.to as string | undefined,
        90
      );

      const poFilter: any = {
        status: { $nin: ['CANCELLED', 'cancelled'] },
        orderDate: { $gte: range.start, $lte: range.end },
      };
      if (req.query.supplierId) poFilter.supplierId = req.query.supplierId;
      if (req.query.companyId) poFilter.companyId = req.query.companyId;
      if (req.query.reconciliationStatus) poFilter.reconciliationStatus = req.query.reconciliationStatus;

      const pos: any[] = await PurchaseOrder.find(poFilter)
        .populate('supplierId', 'name code')
        .populate('companyId', 'name code')
        .sort({ orderDate: -1 })
        .lean();

      const poIds = pos.map((p) => p._id);
      const [invoices, receipts, expenses] = poIds.length
        ? await Promise.all([
            SupplierPurchaseInvoice.find({
              purchaseOrderId: { $in: poIds },
              reviewStatus: { $ne: 'REJECTED' },
            })
              .sort({ createdAt: -1 })
              .lean(),
            GoodsReceipt.find({ purchaseOrderId: { $in: poIds } }).lean(),
            PurchaseExpense.find({ purchaseOrderId: { $in: poIds } }).lean(),
          ])
        : [[], [], []];

      const extractId = (val: any) => String(val?._id ?? val ?? '');
      const receiptIds = (receipts as any[]).map((r) => r._id);
      const allProductIds = [
        ...new Set([
          ...pos.flatMap((po) => (po.items || []).map((it: any) => extractId(it.productId))),
          ...(invoices as any[]).flatMap((inv) => (inv.items || []).map((it: any) => extractId(it.productId))),
        ].filter(Boolean)),
      ];

      const [products, batches] = await Promise.all([
        allProductIds.length > 0
          ? Product.find({ _id: { $in: allProductIds } })
              .select('name code company brand category packageType packSize unit baseStockUnit pricingBasis gstRate gstInclusive rateTaxBasis mrp mrpPaise approvedSellingRate approvedSellingRatePaise cashSellingRate cashSellingRatePaise cashSellingDiscountPercent creditSellingRate creditSellingRatePaise creditSellingDiscountPercent purchaseRate purchaseRatePaise landedCostPerUnit landedCostPerUnitPaise unitConversions')
              .lean()
          : [],
        receiptIds.length > 0
          ? Batch.find({ goodsReceiptId: { $in: receiptIds } })
              .select('productId batchNumber purchaseDate expiryDate purchaseRatePaise landedCostPaise mrpPaise quantity purchasedQuantity availableQuantity soldQuantity goodsReceiptId')
              .sort({ expiryDate: 1 })
              .lean()
          : [],
      ]);

      const batchIds = (batches as any[]).map((b) => b._id);
      const batchIdSet = new Set(batchIds.map((id) => String(id)));
      const batchCostMap = new Map<string, number>();
      for (const b of batches as any[]) {
        batchCostMap.set(String(b._id), Number(b.landedCostPaise ?? b.purchaseRatePaise ?? 0));
      }

      const saleInvoices: any[] =
        batchIds.length > 0
          ? await Invoice.find({
              status: { $ne: 'cancelled' },
              $or: [
                { 'items.batchId': { $in: batchIds } },
                { 'items.batchAllocations.batchId': { $in: batchIds } },
              ],
            })
              .select('items status')
              .lean()
          : [];

      const realizedByBatchId = new Map<
        string,
        { revenuePaise: number; cogsPaise: number; qtyBase: number; hits: number }
      >();
      const addRealized = (bId: string, rev: number, cogs: number, qtyBase: number) => {
        const cur = realizedByBatchId.get(bId) || { revenuePaise: 0, cogsPaise: 0, qtyBase: 0, hits: 0 };
        cur.revenuePaise += rev;
        cur.cogsPaise += cogs;
        cur.qtyBase += qtyBase;
        cur.hits += 1;
        realizedByBatchId.set(bId, cur);
      };

      for (const sInv of saleInvoices) {
        for (const it of sInv.items || []) {
          const allocs = Array.isArray(it.batchAllocations) ? it.batchAllocations : [];
          if (allocs.length > 0) {
            const totalItemPaise = Number(it.totalPaise ?? toPaise(it.total || 0));
            const revSlices = allocateProRataPaise(
              Math.max(0, totalItemPaise),
              allocs.map((a: any) => Math.max(0, Number(a.quantity || 0)))
            );
            for (let idx = 0; idx < allocs.length; idx++) {
              const alloc = allocs[idx];
              const bId = String(alloc.batchId || '');
              if (!bId || !batchIdSet.has(bId)) continue;
              const q = Number(alloc.quantity || 0);
              const uCost = Number(alloc.unitCostPaise ?? batchCostMap.get(bId) ?? 0);
              const cogs = multiplyRatePaiseByQty(Math.max(0, uCost), Math.max(0, q));
              addRealized(bId, revSlices[idx] || 0, cogs, q);
            }
          } else if (it.batchId && batchIdSet.has(String(it.batchId))) {
            const bId = String(it.batchId);
            const q = Number(it.baseQuantity ?? it.quantity ?? 0);
            const uCost = batchCostMap.get(bId) ?? 0;
            const cogs = Number(
              it.costSnapshotPaise ?? multiplyRatePaiseByQty(Math.max(0, uCost), Math.max(0, q))
            );
            addRealized(bId, Number(it.totalPaise ?? toPaise(it.total || 0)), cogs, q);
          }
        }
      }

      const productMap = new Map<string, any>();
      for (const p of products as any[]) productMap.set(String(p._id), p);

      const expensesByPo = new Map<string, number>();
      for (const exp of expenses as any[]) {
        const key = String(exp.purchaseOrderId);
        expensesByPo.set(key, (expensesByPo.get(key) || 0) + Number(exp.amountPaise ?? toPaise(exp.amount || 0)));
      }

      const grsByPo = new Map<string, any[]>();
      const grIdsByPo = new Map<string, Set<string>>();
      for (const gr of receipts as any[]) {
        const key = String(gr.purchaseOrderId);
        if (!grIdsByPo.has(key)) grIdsByPo.set(key, new Set());
        grIdsByPo.get(key)!.add(String(gr._id));
        if (!grsByPo.has(key)) grsByPo.set(key, []);
        grsByPo.get(key)!.push(gr);
      }

      const catFilter = req.query.category ? String(req.query.category).trim().toLowerCase() : '';
      const qFilter = req.query.q ? String(req.query.q).trim().toLowerCase() : '';

      const rows: any[] = [];
      let totalOrderedPackages = 0;
      let totalReceivedPackages = 0;
      let totalPendingPackages = 0;
      let totalDiscrepancyLines = 0;
      let totalAgreedPoValuePaise = 0;
      let totalActualInvoiceValuePaise = 0;
      let totalPoFreightExpensesPaise = 0;
      let totalProjectedGrossProfitPaise = 0;
      let totalProjectedRevenuePaise = 0;
      let totalRealizedProfitPaise = 0;
      let totalRealizedRevenuePaise = 0;
      let totalRealizedCogsPaise = 0;

      for (const po of pos) {
        const poIdStr = String(po._id);
        const poExpensesPaise = expensesByPo.get(poIdStr) || 0;
        totalPoFreightExpensesPaise += poExpensesPaise;
        const poInvoices = (invoices as any[]).filter((inv) => String(inv.purchaseOrderId) === poIdStr);
        const poGrIds = grIdsByPo.get(poIdStr) || new Set<string>();
        const poGrs = grsByPo.get(poIdStr) || [];
        const handledProdIds = new Set<string>();

        const buildAnalysisRow = (params: {
          poItem?: any;
          invLines: any[];
          productId: string;
          isUnexpectedProduct: boolean;
        }) => {
          const { poItem, invLines, productId, isUnexpectedProduct } = params;
          const prod = productMap.get(productId);
          const category = poItem?.category || invLines[0]?.category || prod?.category || 'Other';
          const companyName = poItem?.brandName || invLines[0]?.brandName || po.companyId?.name || po.companyName || prod?.company || '';
          const productName = poItem?.productName || invLines[0]?.productName || prod?.name || 'Product';
          const productCode = poItem?.productCode || invLines[0]?.productCode || prod?.code || '';
          const supplierName = po.supplierId?.name || po.supplierName || 'Supplier';

          if (catFilter && category.toLowerCase() !== catFilter) return;
          if (
            qFilter &&
            !`${po.poNumber} ${supplierName} ${companyName} ${productName} ${productCode}`.toLowerCase().includes(qFilter)
          ) {
            return;
          }

          const packageType = poItem?.packageType || invLines[0]?.packageType || prod?.packageType || 'Bag';
          const packSize = Number(poItem?.packSize ?? invLines[0]?.packSize ?? prod?.packSize ?? 1);
          const measurementUnit = poItem?.measurementUnit || invLines[0]?.measurementUnit || prod?.unit || prod?.baseStockUnit || 'kg';
          const factor = computeBaseUnitsPerPackage({
            packageType,
            packSize,
            unit: measurementUnit,
            baseStockUnit: prod?.baseStockUnit || measurementUnit,
            unitConversions: prod?.unitConversions,
          });

          const orderedPackages = isUnexpectedProduct ? 0 : Number(poItem?.orderedPackages ?? poItem?.orderedQty ?? 0);
          const postedReceivedPackages = isUnexpectedProduct ? 0 : Number(poItem?.receivedPackages ?? poItem?.receivedQty ?? 0);
          const pendingPackages = Math.max(0, Math.round((orderedPackages - postedReceivedPackages) * 1_000_000) / 1_000_000);
          const inReviewPackages = invLines
            .filter((l) => l.reviewStatus !== 'GRN_POSTED')
            .reduce((s, l) => s + Number(l.receivedPackages || 0), 0);

          const agreedRatePerPackagePaise = isUnexpectedProduct
            ? 0
            : Number(poItem?.ratePerPackagePaise ?? poItem?.ratePaise ?? toPaise(poItem?.rate || 0));
          const expectedOrderLineTotalPaise = isUnexpectedProduct
            ? 0
            : Number(poItem?.totalAmountPaise ?? toPaise(poItem?.totalAmount || 0));

          const invoicedPackagesTotal = invLines.reduce((s, l) => s + Number(l.receivedPackages || 0), 0);
          const actualInvoiceTotalPaise = invLines.reduce((s, l) => s + Number(l.lineTotalAmountPaise || 0), 0);
          const actualRatePerPackagePaise =
            invLines.length > 0 && invoicedPackagesTotal > 0
              ? Math.round(
                  invLines.reduce(
                    (s, l) => s + Number(l.wholesaleRatePerPackagePaise || 0) * Number(l.receivedPackages || 0),
                    0
                  ) / invoicedPackagesTotal
                )
              : null;

          const rateVariancePerPackagePaise =
            actualRatePerPackagePaise != null ? actualRatePerPackagePaise - agreedRatePerPackagePaise : null;
          const comparableExpectedPaise = invLines.reduce((s, l) => s + Number(l.expectedLineTotalPaise || 0), 0);
          const reconciliationDifferencePaise =
            invLines.length > 0
              ? actualInvoiceTotalPaise - comparableExpectedPaise
              : 0;

          // Match Batches linked to this PO's GRNs for landed cost & expiry
          const matchingBatches = (batches as any[]).filter(
            (b) => String(b.productId) === productId && b.goodsReceiptId && poGrIds.has(String(b.goodsReceiptId))
          );

          const nearestExpiryDate =
            matchingBatches.find((b) => b.expiryDate)?.expiryDate ??
            invLines.find((l) => l.expiryDate)?.expiryDate ??
            poItem?.expiryDate ??
            null;

          let totalBatchQty = 0;
          let totalBatchCostPaise = 0;
          for (const b of matchingBatches) {
            const q = Number(b.purchasedQuantity ?? b.quantity ?? 0);
            const c = Number(b.landedCostPaise ?? b.purchaseRatePaise ?? 0);
            totalBatchQty += q;
            totalBatchCostPaise += Math.round(q * c);
          }

          const landedCostPerUnitPaise =
            totalBatchQty > 0
              ? Math.round(totalBatchCostPaise / totalBatchQty)
              : Number(prod?.landedCostPerUnitPaise ?? prod?.purchaseRatePaise ?? Math.round((actualRatePerPackagePaise ?? agreedRatePerPackagePaise) / Math.max(1, factor)));

          const landedCostPerPackagePaise = Math.round(landedCostPerUnitPaise * factor);

          const normPricing = computeNormalizedProductPricing(prod || { packageType, packSize, unit: measurementUnit, baseStockUnit: measurementUnit });
          const mrpPerPackagePaise = Number(
            normPricing.mrpPerPackagePaise ??
              (invLines[0]?.printedMrpPerPackagePaise || 0)
          );
          const mrpPerUnitPaise = factor > 0 ? Math.round(mrpPerPackagePaise / factor) : mrpPerPackagePaise;

          const sellingRateInclGstPerPackagePaise = Number(normPricing.sellingRateInclGstPerPackagePaise ?? 0);
          const approvedSellingRatePaise =
            factor > 0 ? Math.round(sellingRateInclGstPerPackagePaise / factor) : sellingRateInclGstPerPackagePaise;
          const sellingRatePerPackagePaise = sellingRateInclGstPerPackagePaise;

          const agreedGstPct = Number(poItem?.gstPercent ?? prod?.gstRate ?? 0);
          const agreedTaxBasis = poItem?.taxBasis || prod?.rateTaxBasis || 'exclusive';
          const agreedRateInclGstPerPackagePaise =
            agreedTaxBasis === 'exclusive' && agreedGstPct > 0
              ? Math.round((agreedRatePerPackagePaise * (100 + agreedGstPct)) / 100)
              : agreedRatePerPackagePaise;

          const actualGstPct = Number(invLines[0]?.gstPercent ?? agreedGstPct);
          const actualTaxBasis = invLines[0]?.taxBasis || agreedTaxBasis;
          const actualRateInclGstPerPackagePaise =
            actualRatePerPackagePaise != null
              ? (actualTaxBasis === 'exclusive' && actualGstPct > 0
                  ? Math.round((actualRatePerPackagePaise * (100 + actualGstPct)) / 100)
                  : actualRatePerPackagePaise)
              : null;

          const grossProfitPerPackagePaise =
            sellingRatePerPackagePaise > 0 ? sellingRatePerPackagePaise - landedCostPerPackagePaise : 0;
          const grossProfitPerUnitPaise =
            factor > 0 ? Math.round(grossProfitPerPackagePaise / factor) : grossProfitPerPackagePaise;

          const qtyForMarginBase = totalBatchQty > 0 ? totalBatchQty : postedReceivedPackages * factor;
          const qtyForMarginPkgs = factor > 0 ? qtyForMarginBase / factor : qtyForMarginBase;
          const projectedSellingValuePaise = Math.round(qtyForMarginPkgs * sellingRatePerPackagePaise);
          const projectedGrossProfitPaise = Math.round(qtyForMarginPkgs * grossProfitPerPackagePaise);

          // Realized profit from actual posted sales referencing this PO's batches
          let soldBaseQty = 0;
          let realizedRevenuePaise = 0;
          let realizedCogsPaise = 0;
          for (const b of matchingBatches) {
            const bId = String(b._id);
            const r = realizedByBatchId.get(bId);
            if (r && r.hits > 0) {
              soldBaseQty += r.qtyBase;
              realizedRevenuePaise += r.revenuePaise;
              realizedCogsPaise += r.cogsPaise;
            } else if (Number(b.soldQuantity || 0) > 0 && sellingRatePerPackagePaise > 0) {
              const sQ = Number(b.soldQuantity);
              soldBaseQty += sQ;
              const estUnitRev = Math.round((sellingRatePerPackagePaise * sQ) / Math.max(1, factor));
              const unitC = Number(b.landedCostPaise ?? b.purchaseRatePaise ?? 0);
              realizedRevenuePaise += estUnitRev;
              realizedCogsPaise += Math.round(unitC * sQ);
            }
          }
          soldBaseQty = Math.round(soldBaseQty * 1_000_000) / 1_000_000;
          const soldPackages = factor > 0 ? Math.round((soldBaseQty / factor) * 1_000_000) / 1_000_000 : soldBaseQty;
          const realizedProfitPaise = realizedRevenuePaise - realizedCogsPaise;
          const realizedMarginPercent =
            realizedRevenuePaise > 0
              ? Math.round((realizedProfitPaise / realizedRevenuePaise) * 10000) / 100
              : 0;

          const grossMarginPercent =
            sellingRatePerPackagePaise > 0
              ? Math.round((grossProfitPerPackagePaise / sellingRatePerPackagePaise) * 10000) / 100
              : 0;
          const markupPercent =
            landedCostPerPackagePaise > 0 && sellingRatePerPackagePaise > 0
              ? Math.round((grossProfitPerPackagePaise / landedCostPerPackagePaise) * 10000) / 100
              : 0;

          const invoiceNumbers = [
            ...new Set([
              ...invLines.map((l) => l.invoiceNumber).filter(Boolean),
              ...poGrs.map((g: any) => g.supplierInvoiceNumber).filter(Boolean),
              po.supplierInvoiceNumber,
            ].filter(Boolean)),
          ];
          const receivedDate =
            invLines.find((l) => l.receivedDate)?.receivedDate ??
            matchingBatches.find((b) => b.purchaseDate)?.purchaseDate ??
            poGrs.find((g: any) => g.receiptDate)?.receiptDate ??
            null;

          const hasLineDiscrepancy =
            isUnexpectedProduct ||
            invLines.some((l) => l.lineStatus === 'Discrepancy') ||
            (rateVariancePerPackagePaise != null && rateVariancePerPackagePaise !== 0);

          if (hasLineDiscrepancy) totalDiscrepancyLines += 1;
          totalOrderedPackages += orderedPackages;
          totalReceivedPackages += postedReceivedPackages;
          totalPendingPackages += pendingPackages;
          totalAgreedPoValuePaise += expectedOrderLineTotalPaise;
          totalActualInvoiceValuePaise += actualInvoiceTotalPaise;
          if (sellingRatePerPackagePaise > 0 && qtyForMarginBase > 0) {
            totalProjectedGrossProfitPaise += projectedGrossProfitPaise;
            totalProjectedRevenuePaise += projectedSellingValuePaise;
          }
          totalRealizedRevenuePaise += realizedRevenuePaise;
          totalRealizedCogsPaise += realizedCogsPaise;
          totalRealizedProfitPaise += realizedProfitPaise;

          rows.push({
            poId: poIdStr,
            poNumber: po.poNumber,
            poDate: po.orderDate || po.createdAt,
            receivedDate,
            invoiceNumber: invoiceNumbers.join(', '),
            invoiceNumbers,
            poStatus: po.status,
            reconciliationStatus: invLines[0]?.lineStatus || po.reconciliationStatus || 'Pending',
            supplierName,
            companyName,
            brandName: companyName,
            category,
            productId,
            productCode,
            productName,
            packageType,
            packSize,
            measurementUnit,
            baseStockUnit: prod?.baseStockUnit || measurementUnit,
            isUnexpectedProduct,
            orderedPackages,
            actualReceivedPackages: postedReceivedPackages,
            inReviewPackages,
            pendingPackages,
            soldBaseQty,
            soldPackages,
            agreedRatePerPackagePaise,
            agreedRateInclGstPerPackagePaise,
            actualRatePerPackagePaise,
            actualRateInclGstPerPackagePaise,
            rateVariancePerPackagePaise,
            expectedOrderLineTotalPaise,
            actualInvoiceTotalPaise,
            reconciliationDifferencePaise,
            poAllocatedExpensePaise: poExpensesPaise,
            nearestExpiryDate,
            batchNumbers: matchingBatches.map((b) => b.batchNumber),
            batches: matchingBatches.map((b) => ({
              batchNumber: b.batchNumber,
              expiryDate: b.expiryDate,
              availableQuantity: b.availableQuantity,
              purchasedQuantity: b.purchasedQuantity,
              soldQuantity: b.soldQuantity,
              landedCostPaise: b.landedCostPaise,
              mrpPaise: b.mrpPaise,
            })),
            landedCostPerUnitPaise,
            landedCostPerPackagePaise,
            mrpPaise: mrpPerUnitPaise,
            mrpPerPackagePaise,
            approvedSellingRatePaise,
            sellingRatePerPackagePaise,
            grossProfitPerUnitPaise,
            grossProfitPerPackagePaise,
            expectedProfitPaise: projectedGrossProfitPaise,
            projectedGrossProfitPaise,
            realizedRevenuePaise,
            realizedCogsPaise,
            realizedProfitPaise,
            realizedMarginPercent,
            grossMarginPercent,
            markupPercent,
            discrepancyFlags: [...new Set(invLines.flatMap((l) => l.discrepancyFlags || []))],
          });
        };

        for (const poItem of po.items || []) {
          const pid = extractId(poItem.productId);
          handledProdIds.add(pid);
          const matchingInvLines = poInvoices.flatMap((inv) =>
            (inv.items || [])
              .filter((l: any) => extractId(l.productId) === pid)
              .map((l: any) => ({ ...l, reviewStatus: inv.reviewStatus, invoiceNumber: inv.invoiceNumber, receivedDate: inv.receivedDate }))
          );
          buildAnalysisRow({ poItem, invLines: matchingInvLines, productId: pid, isUnexpectedProduct: false });
        }

        // Include unexpected products submitted on invoices against this PO
        for (const inv of poInvoices) {
          for (const l of inv.items || []) {
            const pid = extractId(l.productId);
            if (!handledProdIds.has(pid)) {
              handledProdIds.add(pid);
              const matchingInvLines = poInvoices.flatMap((iv) =>
                (iv.items || [])
                  .filter((x: any) => extractId(x.productId) === pid)
                  .map((x: any) => ({ ...x, reviewStatus: iv.reviewStatus, invoiceNumber: iv.invoiceNumber, receivedDate: iv.receivedDate }))
              );
              buildAnalysisRow({ invLines: matchingInvLines, productId: pid, isUnexpectedProduct: true });
            }
          }
        }
      }

      const paged = paginateRows(rows, req.query);
      const weightedAvgMarginPercent =
        totalProjectedRevenuePaise > 0
          ? Math.round((totalProjectedGrossProfitPaise / totalProjectedRevenuePaise) * 10000) / 100
          : 0;
      const overallRealizedMarginPercent =
        totalRealizedRevenuePaise > 0
          ? Math.round((totalRealizedProfitPaise / totalRealizedRevenuePaise) * 10000) / 100
          : 0;

      res.json({
        from: range.fromStr,
        to: range.toStr,
        summary: {
          totalPOs: pos.length,
          totalLines: rows.length,
          totalOrderedPackages,
          totalReceivedPackages,
          totalPendingPackages,
          totalDiscrepancyLines,
          totalAgreedPoValuePaise,
          totalActualInvoiceValuePaise,
          totalReconciliationDiffPaise: totalActualInvoiceValuePaise - totalAgreedPoValuePaise,
          totalPoFreightExpensesPaise,
          totalExpectedProfitPaise: totalProjectedGrossProfitPaise,
          totalProjectedGrossProfitPaise,
          totalRealizedRevenuePaise,
          totalRealizedCogsPaise,
          totalRealizedProfitPaise,
          weightedAvgMarginPercent,
          overallRealizedMarginPercent,
        },
        ...paged,
      });
    } catch (err) {
      sendErpError(res, err, '[reports/wholesale-analysis]');
    }
  }
);

// ── GET /gst-summary — Output GST, Input GST (Purchases) & HSN Slab Breakdown ─
router.get(
  '/gst-summary',
  requireAnyAdmin,
  requirePermission('finance:reports:view'),
  async (req: any, res) => {
    try {
      const { fromStr, toStr, from, to } = parseDateWindow(req.query, 30);
      const [invoices, returns, supplierInvoices, shopEntity] = await Promise.all([
        Invoice.find({ createdAt: { $gte: from, $lte: to }, status: { $ne: 'cancelled' } }).lean(),
        SaleReturn.find({ createdAt: { $gte: from, $lte: to }, refundStatus: { $ne: 'rejected' } }).lean(),
        SupplierPurchaseInvoice.find({
          receivedDate: { $gte: from, $lte: to },
          reviewStatus: { $ne: 'rejected' },
        }).lean(),
        CompanyMaster.findOne({ recordType: 'shop_entity', isActive: true }).lean(),
      ]);

      let billedGrossSalesPaise = 0;
      let taxableSalesPaise = 0;
      let outputGstPaise = 0;
      let discountTotalPaise = 0;
      let inclusiveItemCount = 0;
      let exclusiveItemCount = 0;

      const hsnSlabMap = new Map<
        string,
        {
          hsnCode: string;
          gstPercent: number;
          taxablePaise: number;
          cgstPaise: number;
          sgstPaise: number;
          gstPaise: number;
          totalPaise: number;
          itemCount: number;
        }
      >();

      for (const inv of invoices as any[]) {
        const billedP = Number(inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0));
        const gstP = Number(inv.gstTotalPaise ?? 0);
        const taxP = inv.subtotalPaise != null ? Number(inv.subtotalPaise) : Math.max(0, billedP - gstP);
        billedGrossSalesPaise += billedP;
        taxableSalesPaise += taxP;
        outputGstPaise += gstP;
        discountTotalPaise += Number(inv.discountTotalPaise || 0);

        for (const it of inv.items || []) {
          if (it.sellingTaxBasis === 'exclusive' || it.gstInclusive === false) {
            exclusiveItemCount += 1;
          } else {
            inclusiveItemCount += 1;
          }
          const hsn = String(it.hsnCode || 'UNSPECIFIED');
          const gstPct = Number(it.gstPercent || 0);
          const key = `${hsn}|${gstPct}`;
          const row = hsnSlabMap.get(key) || {
            hsnCode: hsn,
            gstPercent: gstPct,
            taxablePaise: 0,
            cgstPaise: 0,
            sgstPaise: 0,
            gstPaise: 0,
            totalPaise: 0,
            itemCount: 0,
          };
          const lTax = Number(it.taxableAmountPaise ?? 0);
          const lGst = Number(it.gstAmountPaise ?? 0);
          const lTot = Number(it.totalPaise ?? toPaise(it.total || 0));
          const halfGst = Math.floor(lGst / 2);
          row.taxablePaise += lTax > 0 || lGst === 0 ? lTax : Math.max(0, lTot - lGst);
          row.gstPaise += lGst;
          row.cgstPaise += halfGst;
          row.sgstPaise += lGst - halfGst;
          row.totalPaise += lTot;
          row.itemCount += 1;
          hsnSlabMap.set(key, row);
        }
      }

      let returnTaxablePaise = 0;
      let returnGstPaise = 0;
      for (const ret of returns as any[]) {
        const retTot = Number(ret.totalRefundPaise ?? toPaise(ret.totalRefund || 0));
        const retGst = Number(ret.gstAdjustmentPaise ?? 0);
        const retTax = ret.subtotalRefundPaise != null ? Number(ret.subtotalRefundPaise) : Math.max(0, retTot - retGst);
        returnTaxablePaise += retTax;
        returnGstPaise += retGst;
      }

      let inputTaxablePaise = 0;
      let inputGstPaise = 0;
      for (const sInv of supplierInvoices as any[]) {
        inputTaxablePaise += Number(sInv.subtotalPaise || 0);
        inputGstPaise += Number(sInv.gstTotalPaise || 0);
      }

      const netOutputTaxablePaise = taxableSalesPaise - returnTaxablePaise;
      const netOutputGstPaise = outputGstPaise - returnGstPaise;
      const halfNetOut = Math.floor(netOutputGstPaise / 2);

      res.json({
        from: fromStr,
        to: toStr,
        shopTaxProfile: {
          name: (shopEntity as any)?.name || 'KAKATIYA AQUA NEEDS',
          gstin: (shopEntity as any)?.gstin || null,
          isGstRegistered: Boolean((shopEntity as any)?.gstin),
        },
        summary: {
          invoiceCount: invoices.length,
          returnCount: returns.length,
          supplierInvoiceCount: supplierInvoices.length,
          billedGrossSalesPaise,
          discountTotalPaise,
          taxableSalesPaise,
          outputGstPaise,
          outputCgstPaise: Math.floor(outputGstPaise / 2),
          outputSgstPaise: outputGstPaise - Math.floor(outputGstPaise / 2),
          returnTaxablePaise,
          returnGstPaise,
          netOutputTaxablePaise,
          netOutputGstPaise,
          netOutputCgstPaise: halfNetOut,
          netOutputSgstPaise: netOutputGstPaise - halfNetOut,
          inputTaxablePaise,
          inputGstPaise,
          netGstPayablePaise: netOutputGstPaise - inputGstPaise,
          inclusiveItemCount,
          exclusiveItemCount,
        },
        hsnSlabs: [...hsnSlabMap.values()].sort((a, b) => b.totalPaise - a.totalPaise),
      });
    } catch (err) {
      sendErpError(res, err, '[reports/gst-summary]');
    }
  }
);

// ── GET /discount-history — Discount & Approval Governance Report ─────────────
router.get(
  '/discount-history',
  requireAnyAdmin,
  requirePermission('finance:reports:view'),
  async (req: any, res) => {
    try {
      const report = await buildDiscountHistoryReport({ query: req.query, userRole: req.user?.role });
      res.setHeader('X-Total-Count', String(report.total));
      res.json(report);
    } catch (err) {
      sendErpError(res, err, '[reports/discount-history]');
    }
  }
);

// ── Phase 5: Cash & Bank Books, Receipts & Payments, Canonical Outstanding & Closing Reports ─

router.get(
  '/cash-book',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('finance:reports:view'),
  async (req: any, res) => {
    try {
      const data = await buildAccountOrBookReport({
        tenantId: req.user?.tenantId || 'shop',
        accountTypes: ['CASH_COUNTER'],
        from: req.query.from as string | undefined,
        to: req.query.to as string | undefined,
        bookTitle: 'Daily Cash Book',
      });
      res.json(data);
    } catch (err) {
      sendErpError(res, err, '[reports/cash-book]');
    }
  }
);

router.get(
  '/bank-book',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('finance:reports:view'),
  async (req: any, res) => {
    try {
      const data = await buildAccountOrBookReport({
        tenantId: req.user?.tenantId || 'shop',
        accountTypes: ['BANK', 'UPI_CLEARING'],
        accountId: req.query.accountId as string | undefined,
        from: req.query.from as string | undefined,
        to: req.query.to as string | undefined,
        bookTitle: 'Bank & Settlement Book',
      });
      res.json(data);
    } catch (err) {
      sendErpError(res, err, '[reports/bank-book]');
    }
  }
);

router.get(
  '/account-statement',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('finance:reports:view'),
  async (req: any, res) => {
    try {
      const data = await buildAccountOrBookReport({
        tenantId: req.user?.tenantId || 'shop',
        accountId: req.query.accountId as string | undefined,
        from: req.query.from as string | undefined,
        to: req.query.to as string | undefined,
        bookTitle: 'Account-wise Transaction Statement',
      });
      res.json(data);
    } catch (err) {
      sendErpError(res, err, '[reports/account-statement]');
    }
  }
);

router.get(
  '/receipts-payments',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('finance:reports:view'),
  async (req: any, res) => {
    try {
      const data = await buildReceiptsAndPaymentsReport({
        tenantId: req.user?.tenantId || 'shop',
        from: req.query.from as string | undefined,
        to: req.query.to as string | undefined,
      });
      res.json(data);
    } catch (err) {
      sendErpError(res, err, '[reports/receipts-payments]');
    }
  }
);

router.get(
  '/supplier-outstanding',
  requireAnyAdmin,
  requireFinancialAccess,
  requireAnyPermission('purchases:rates:view', 'finance:reports:view'),
  async (_req, res) => {
    try {
      const data = await buildCanonicalSupplierOutstandingReport();
      res.json(data);
    } catch (err) {
      sendErpError(res, err, '[reports/supplier-outstanding]');
    }
  }
);

router.get(
  '/farmer-outstanding',
  requireAnyAdmin,
  requirePermission('finance:reports:view'),
  async (_req, res) => {
    try {
      const data = await buildCanonicalFarmerOutstandingReport();
      res.json(data);
    } catch (err) {
      sendErpError(res, err, '[reports/farmer-outstanding]');
    }
  }
);

router.get(
  '/operating-expenses',
  requireAnyAdmin,
  requireFinancialAccess,
  requireAnyPermission('finance:reports:view', 'finance:expenses:manage'),
  async (req, res) => {
    try {
      const data = await buildOperatingExpenseReportCanonical({
        from: req.query.from as string | undefined,
        to: req.query.to as string | undefined,
        month: req.query.month as string | undefined,
        categoryKey: req.query.categoryKey as string | undefined,
      });
      res.json(data);
    } catch (err) {
      sendErpError(res, err, '[reports/operating-expenses]');
    }
  }
);

router.get(
  '/day-closings',
  requireAnyAdmin,
  requireAnyPermission('dayclose:approve', 'finance:reports:view'),
  async (req, res) => {
    try {
      const data = await buildDayClosingsReport({
        from: req.query.from as string | undefined,
        to: req.query.to as string | undefined,
      });
      res.json(data);
    } catch (err) {
      sendErpError(res, err, '[reports/day-closings]');
    }
  }
);

export default router;
