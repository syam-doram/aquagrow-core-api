/**
 * Shared Farmer & Culture Date-Wise Product Purchase History Service
 * Authoritative historical invoice snapshot reader with Cash/Credit, Category,
 * Active/Completed Culture, Date Grouping, and zero confidential cost exposure.
 */
import mongoose from 'mongoose';
import { Invoice } from '../db.js';
import { ShopCulture } from '../models/culture.js';
import { SaleReturn } from '../models/saleReturn.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { fromPaise, toPaise } from '../utils/money.js';
import { serializeInvoices } from '../utils/serializer.js';
import { getIstDateKey, parseIstDateRange } from './sequenceService.js';

export type PurchaseCategoryBucket = 'Feed' | 'Medicine' | 'Minerals' | 'Other';

export function normalizePurchaseCategoryBucket(rawCategory?: string | null): PurchaseCategoryBucket {
  const c = String(rawCategory || '').trim().toLowerCase();
  if (c === 'feed') return 'Feed';
  if (c === 'medicine') return 'Medicine';
  if (c === 'mineral' || c === 'minerals') return 'Minerals';
  return 'Other';
}

export function isInvoiceCreditPurchase(inv: any): boolean {
  if (!inv) return false;
  if (inv.billingMode === 'credit') return true;
  if (inv.billingMode === 'cash') return false;
  const creditP = Number(inv.creditAmountPaise ?? toPaise(inv.creditAmount || 0));
  if (creditP > 0) return true;
  return inv.paymentStatus !== 'paid';
}

function emptyCategorySummary() {
  return {
    Feed: { grossPaise: 0, cashPaise: 0, creditPaise: 0, itemCount: 0 },
    Medicine: { grossPaise: 0, cashPaise: 0, creditPaise: 0, itemCount: 0 },
    Minerals: { grossPaise: 0, cashPaise: 0, creditPaise: 0, itemCount: 0 },
    Other: { grossPaise: 0, cashPaise: 0, creditPaise: 0, itemCount: 0 },
  };
}

export async function buildFarmerPurchaseHistory(farmerId: string, query: any = {}, userRole?: string) {
  if (!mongoose.Types.ObjectId.isValid(farmerId)) return null;

  const farmer = await ShopFarmer.findById(farmerId).select(
    'name farmerCode phoneNumber alternatePhone whatsappNumber whatsappOptIn village address district'
  );
  if (!farmer) return null;

  const cultures: any[] = await ShopCulture.find({ farmerId: farmer._id })
    .select('cultureId cropType species pondId pondLabel pondName startDate endDate actualCompletionDate status')
    .sort({ startDate: -1, createdAt: -1 })
    .lean();

  const cultureMap = new Map<string, any>();
  const activeCultureIds: string[] = [];
  const completedCultureIds: string[] = [];
  for (const c of cultures) {
    const idStr = String(c._id);
    cultureMap.set(idStr, c);
    if (c.status === 'active') activeCultureIds.push(idStr);
    else completedCultureIds.push(idStr);
  }

  const filter: any = {
    farmerId: String(farmer._id),
    status: { $nin: ['cancelled', 'draft', 'void', 'rejected'] },
  };

  const rawCulture = String(query.cultureId || '').trim();
  const rawCultureStatus = String(query.cultureStatus || '').trim().toLowerCase();
  let effectiveScope = rawCulture || 'all';

  if (rawCulture === 'active' || (!rawCulture && rawCultureStatus === 'active')) {
    effectiveScope = 'active';
    filter.cultureId = { $in: activeCultureIds };
  } else if (rawCulture === 'completed' || (!rawCulture && rawCultureStatus === 'completed')) {
    effectiveScope = 'completed';
    filter.cultureId = { $in: completedCultureIds };
  } else if (rawCulture && rawCulture !== 'all') {
    const matchedCode = cultures.find((c) => String(c.cultureId || '') === rawCulture);
    filter.cultureId = matchedCode ? matchedCode._id : rawCulture;
  }

  let fromStr: string | undefined;
  let toStr: string | undefined;
  if (query.from || query.to) {
    const r = parseIstDateRange(query.from ? String(query.from) : undefined, query.to ? String(query.to) : undefined, 3650);
    fromStr = r.fromStr;
    toStr = r.toStr;
    filter.createdAt = { $gte: r.start, $lte: r.end };
  }

  const categoryFilter = String(query.category || '').trim().toLowerCase();
  const paymentModeFilter = String(query.paymentMode || 'all').trim().toLowerCase();
  const searchQ = String(query.q || '').trim().toLowerCase();
  const sortOrder: 'asc' | 'desc' = String(query.sortOrder || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
  const sortDir = sortOrder === 'asc' ? 1 : -1;

  const returnFilter: any = {
    farmerId: String(farmer._id),
    approvalStatus: { $nin: ['PENDING_APPROVAL', 'REJECTED', 'REVERSED'] },
  };
  if (filter.cultureId) returnFilter.cultureId = filter.cultureId;
  if (filter.createdAt) returnFilter.createdAt = filter.createdAt;

  const [invoices, returns] = await Promise.all([
    Invoice.find(filter)
      .populate('items.productId', 'name code category baseStockUnit company brand packageType packSize')
      .sort({ createdAt: sortDir })
      .limit(Math.min(2000, Number(query.limit) || 1000)),
    SaleReturn.find(returnFilter)
      .select('totalRefundPaise totalRefund invoiceId invoiceNumber createdAt returnDate creditNoteNumber items')
      .lean(),
  ]);

  const safeInvoices = serializeInvoices(invoices, userRole);
  const filteredInvoices: any[] = [];
  const productRows: any[] = [];
  const dateGroupMap = new Map<string, any>();
  const categoryBreakdown = emptyCategorySummary();

  let totalPurchasedPaise = 0;
  let cashPurchasedPaise = 0;
  let creditPurchasedPaise = 0;
  let totalPaidPaise = 0;
  let totalCreditPaise = 0;
  let totalOutstandingPaise = 0;

  const itemFilterActive = Boolean((categoryFilter && categoryFilter !== 'all') || searchQ);

  for (let idx = 0; idx < safeInvoices.length; idx++) {
    const inv: any = safeInvoices[idx];
    const rawInv: any = invoices[idx];
    const isCredit = isInvoiceCreditPurchase(rawInv);

    if (paymentModeFilter === 'cash' && isCredit) continue;
    if (paymentModeFilter === 'credit' && !isCredit) continue;

    const invCultureId = inv.cultureId ? String(inv.cultureId) : undefined;
    const cMeta = invCultureId ? cultureMap.get(invCultureId) : undefined;
    const dateKey = getIstDateKey(new Date(inv.createdAt || Date.now()));
    const invNumberMatch = Boolean(searchQ && String(inv.invoiceNumber || '').toLowerCase().includes(searchQ));

    const matchedItems: any[] = [];
    let matchedItemsTotalPaise = 0;

    for (const it of inv.items || []) {
      const prodObj = it.productId && typeof it.productId === 'object' ? it.productId : {};
      const rawCategory = String(prodObj.category || it.category || 'Other').trim();
      const categoryBucket = normalizePurchaseCategoryBucket(rawCategory);
      const itemName = String(it.productName || prodObj.name || 'Item').trim();
      const itemCode = String(it.productCode || prodObj.code || '').trim();
      const companyName = String(it.company || prodObj.company || '').trim();
      const brandName = String(it.brand || prodObj.brand || '').trim();

      if (categoryFilter && categoryFilter !== 'all') {
        const matchCat =
          categoryFilter === 'minerals'
            ? categoryBucket === 'Minerals'
            : categoryFilter === 'other'
              ? categoryBucket === 'Other'
              : rawCategory.toLowerCase() === categoryFilter || categoryBucket.toLowerCase() === categoryFilter;
        if (!matchCat) continue;
      }

      if (searchQ && !invNumberMatch) {
        const hay = `${itemName} ${itemCode} ${companyName} ${brandName} ${inv.invoiceNumber || ''} ${it.batchNumber || ''}`.toLowerCase();
        if (!hay.includes(searchQ)) continue;
      }

      const qty = Number(it.quantity || 0);
      const unit = it.unit || prodObj.baseStockUnit || it.packageType || prodObj.packageType || 'unit';
      const approvedRateP = Number(it.approvedRatePaise ?? it.unitPricePaise ?? it.ratePaise ?? toPaise(it.unitPrice || it.rate || 0));
      const unitPriceP = Number(it.unitPricePaise ?? it.ratePaise ?? toPaise(it.unitPrice || it.rate || 0));
      const productDiscP = Number(it.productDiscountPaise ?? 0);
      const billDiscShareP = Number(it.allocatedBillDiscountPaise ?? 0);
      const discountP = Number(it.discountAmountPaise ?? it.discountPaise ?? (productDiscP + billDiscShareP));
      const gstPercent = Number(it.gstPercent ?? 0);
      const sellingTaxBasis = it.sellingTaxBasis || (it.gstInclusive === false ? 'exclusive' : 'inclusive');
      const gstTreatment =
        gstPercent > 0 ? `${gstPercent}% (${sellingTaxBasis === 'exclusive' ? 'Excl. GST' : 'Incl. GST'})` : '0% GST';
      const taxableP = Number(it.taxableAmountPaise ?? 0);
      const gstP = Number(it.gstAmountPaise ?? it.gstPaise ?? it.taxPaise ?? 0);
      const lineTotalP = Number(it.totalPaise ?? toPaise(it.total || 0));
      const origTotalP = Number(it.originalLineTotalPaise ?? it.grossAmountPaise ?? lineTotalP);

      matchedItemsTotalPaise += lineTotalP;

      categoryBreakdown[categoryBucket].grossPaise += lineTotalP;
      categoryBreakdown[categoryBucket].itemCount += 1;
      if (isCredit) categoryBreakdown[categoryBucket].creditPaise += lineTotalP;
      else categoryBreakdown[categoryBucket].cashPaise += lineTotalP;

      const enrichedItem = {
        ...it,
        productName: itemName,
        productCode: itemCode,
        company: companyName,
        brand: brandName,
        rawCategory,
        category: categoryBucket,
        unit,
        quantity: qty,
        appliedRateMode: it.appliedRateMode || (isCredit ? 'credit' : 'cash'),
        sellingTaxBasis,
        gstPercent,
        gstTreatment,
        approvedRatePaise: approvedRateP,
        unitPricePaise: unitPriceP,
        discountPaise: discountP,
        taxableAmountPaise: taxableP,
        gstPaise: gstP,
        lineTotalPaise: lineTotalP,
        lineTotal: fromPaise(lineTotalP),
      };

      matchedItems.push(enrichedItem);
      productRows.push({
        invoiceId: inv._id,
        invoiceNumber: inv.invoiceNumber,
        dateKey,
        createdAt: inv.createdAt,
        cultureId: invCultureId || null,
        cultureCode: cMeta?.cultureId || null,
        isCreditPurchase: isCredit,
        billingTypeLabel: isCredit ? 'Credit' : 'Cash',
        productId: prodObj._id || it.productId,
        productName: itemName,
        productCode: itemCode,
        company: companyName,
        brand: brandName,
        rawCategory,
        category: categoryBucket,
        batchNumber: it.batchNumber || null,
        quantity: qty,
        unit,
        appliedRateMode: it.appliedRateMode || (isCredit ? 'credit' : 'cash'),
        sellingTaxBasis,
        gstPercent,
        gstTreatment,
        approvedRatePaise: approvedRateP,
        unitPricePaise: unitPriceP,
        originalTotalPaise: origTotalP,
        discountPaise: discountP,
        taxableAmountPaise: taxableP,
        gstPaise: gstP,
        lineTotalPaise: lineTotalP,
        paymentMode: inv.paymentMode || inv.paymentType,
        balanceDuePaise: Number(inv.balanceDuePaise ?? toPaise(inv.balanceDue || 0)),
      });
    }

    const includeInvoice = matchedItems.length > 0 || (!categoryFilter && invNumberMatch);
    if (!includeInvoice) continue;

    const invTotalP = Number((rawInv as any).totalAmountPaise ?? toPaise(rawInv.totalAmount || 0));
    const invPaidP = Number((rawInv as any).paidAmountPaise ?? toPaise(rawInv.paidAmount || 0));
    const invCredP = Number((rawInv as any).creditAmountPaise ?? toPaise(rawInv.creditAmount || 0));
    const invBalP = Number((rawInv as any).balanceDuePaise ?? Math.max(0, invTotalP - invPaidP));
    const effectivePeriodAmountP = itemFilterActive && !invNumberMatch ? matchedItemsTotalPaise : invTotalP;

    totalPurchasedPaise += effectivePeriodAmountP;
    if (isCredit) creditPurchasedPaise += effectivePeriodAmountP;
    else cashPurchasedPaise += effectivePeriodAmountP;

    totalPaidPaise += invPaidP;
    totalCreditPaise += invCredP;
    totalOutstandingPaise += invBalP;

    const enrichedInv = {
      ...inv,
      dateKey,
      cultureId: invCultureId || null,
      cultureCode: cMeta?.cultureId || null,
      isCreditPurchase: isCredit,
      billingTypeLabel: isCredit ? 'Credit' : 'Cash',
      totalAmountPaise: invTotalP,
      recognizedPeriodAmountPaise: effectivePeriodAmountP,
      paidAmountPaise: invPaidP,
      creditAmountPaise: invCredP,
      balanceDuePaise: invBalP,
      items: matchedItems.length > 0 ? matchedItems : inv.items,
    };
    filteredInvoices.push(enrichedInv);

    if (!dateGroupMap.has(dateKey)) {
      dateGroupMap.set(dateKey, {
        dateKey,
        invoiceCount: 0,
        itemCount: 0,
        dateTotalPaise: 0,
        cashTotalPaise: 0,
        creditTotalPaise: 0,
        paidTotalPaise: 0,
        outstandingTotalPaise: 0,
        invoices: [],
      });
    }
    const dg = dateGroupMap.get(dateKey);
    dg.invoiceCount += 1;
    dg.itemCount += (enrichedInv.items || []).length;
    dg.dateTotalPaise += effectivePeriodAmountP;
    if (isCredit) dg.creditTotalPaise += effectivePeriodAmountP;
    else dg.cashTotalPaise += effectivePeriodAmountP;
    dg.paidTotalPaise += invPaidP;
    dg.outstandingTotalPaise += invBalP;
    dg.invoices.push(enrichedInv);
  }

  const dateGroups = Array.from(dateGroupMap.values()).sort((a, b) =>
    sortOrder === 'asc' ? a.dateKey.localeCompare(b.dateKey) : b.dateKey.localeCompare(a.dateKey)
  );

  const totalReturnedPaise = (returns as any[]).reduce(
    (s, r) => s + Number(r.totalRefundPaise ?? toPaise(r.totalRefund || 0)),
    0
  );

  return {
    farmerId: farmer._id,
    farmerCode: (farmer as any).farmerCode,
    farmerName: (farmer as any).name,
    phoneNumber: (farmer as any).phoneNumber,
    village: (farmer as any).village,
    filters: {
      from: fromStr || null,
      to: toStr || null,
      cultureId: effectiveScope,
      category: query.category || 'all',
      paymentMode: paymentModeFilter,
      q: query.q || '',
      sortOrder,
    },
    cultures,
    billCount: filteredInvoices.length,
    totalPurchasedPaise,
    totalPurchased: fromPaise(totalPurchasedPaise),
    cashPurchasedPaise,
    cashPurchased: fromPaise(cashPurchasedPaise),
    creditPurchasedPaise,
    creditPurchased: fromPaise(creditPurchasedPaise),
    totalPaidPaise,
    totalPaid: fromPaise(totalPaidPaise),
    totalCreditPaise,
    totalCredit: fromPaise(totalCreditPaise),
    totalOutstandingPaise,
    totalOutstanding: fromPaise(totalOutstandingPaise),
    totalReturnedPaise,
    totalReturned: fromPaise(totalReturnedPaise),
    categoryBreakdown,
    summary: {
      invoiceCount: filteredInvoices.length,
      itemCount: productRows.length,
      dateGroupCount: dateGroups.length,
      totalPurchasedPaise,
      cashPurchasedPaise,
      creditPurchasedPaise,
      totalPaidPaise,
      totalCreditPaise,
      totalOutstandingPaise,
      totalReturnedPaise,
    },
    dateGroups,
    invoices: filteredInvoices,
    productRows,
  };
}
