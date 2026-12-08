import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import express from 'express';
import { createServer } from 'node:http';
import {
  Batch,
  Invoice,
  LedgerEntry,
  Payment,
  Product,
} from '../db.js';
import { StockMovement } from '../models/stockMovement.js';
import { SaleReturn } from '../models/saleReturn.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { ShopCulture } from '../models/culture.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { SupplierPurchaseInvoice } from '../models/supplierPurchaseInvoice.js';
import { ShopRole } from '../models/role.js';
import { DiscountSettings } from '../models/discountSettings.js';
import { DiscountApprovalRequest } from '../models/discountApprovalRequest.js';
import { AuditLog } from '../utils/auditLog.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { signAccess } from '../utils/auth.js';
import { convertTaxBasisPaise } from '../utils/money.js';
import {
  calculateBillingTotalsAndDiscounts,
  computeAccountingInvoiceProfit,
  computeAllocationsCostExclGst,
  computeDraftFingerprint,
} from '../services/billingPricingEngine.js';
import { buildInvoicePrintContract, createSaleInvoice, createSaleReturn } from '../services/billingService.js';
import { buildInvoiceShareText } from '../services/whatsappService.js';
import salesRouter from '../routes/sales.js';
import discountsRouter from '../routes/discounts.js';
import reportsRouter from '../routes/reports.js';
import companyRouter from '../routes/company.js';
import productsRouter from '../routes/products.js';

function deepClone<T>(v: T): T {
  if (v === null || v === undefined) return v;
  return JSON.parse(JSON.stringify(v));
}

function wrapQuery(val: any) {
  const q: any = {
    select() { return q; },
    populate() { return q; },
    sort() { return q; },
    skip() { return q; },
    limit() { return q; },
    session() { return q; },
    lean() { return Promise.resolve(deepClone(val)); },
    then(onFulfilled: any, onRejected: any) {
      return Promise.resolve(val).then(onFulfilled, onRejected);
    },
    catch(onRejected: any) {
      return Promise.resolve(val).catch(onRejected);
    },
  };
  return q;
}

function attachSave(arr: any[], doc: any) {
  const clone: any = { ...doc };
  clone.toObject = () => deepClone(clone);
  clone.save = async () => {
    const idx = arr.findIndex((x) => String(x._id) === String(clone._id));
    if (idx >= 0) arr[idx] = deepClone(clone);
    else arr.push(deepClone(clone));
    return clone;
  };
  return clone;
}

// ═════════════════════════════════════════════════════════════════════════════
// Scenarios 1–14: Pure Integer-Paise Pricing, Tax Basis, Discounts & Profit
// ═════════════════════════════════════════════════════════════════════════════

test('Scenarios 1–8: Purchase & Selling tax basis independence, Cash/Credit/Mixed rates, no duplicate GST & multi-slab', () => {
  // 1 & 2. GST-exclusive vs GST-inclusive purchase cost conversion
  assert.equal(convertTaxBasisPaise(100000, 18, 'exclusive', 'inclusive'), 118000);
  assert.equal(convertTaxBasisPaise(118000, 18, 'inclusive', 'exclusive'), 100000);

  // Products setup:
  // A: GST-inclusive MRP-based Dual Cash ₹1,400 / Credit ₹1,600 (18% GST included)
  const prodInclDual = {
    _id: 'p-incl',
    name: 'AquaFeed Pro',
    hsnCode: '230990',
    taxClassificationStatus: 'taxable',
    taxVerified: true,
    packageType: 'Bag',
    packSize: 10,
    unit: 'kg',
    baseStockUnit: 'kg',
    pricingBasis: 'per_package',
    mrpPaise: 200000,
    cashSellingRatePaise: 140000,
    creditSellingRatePaise: 160000,
    gstRate: 18,
    gstInclusive: true,
    allowLooseSale: false,
  };

  // B: Product-level GST-exclusive selling rate ₹1,000 + 18% GST -> ₹1,180 (independent of purchase rateTaxBasis='inclusive')
  const prodExclSell = {
    _id: 'p-excl',
    name: 'MinBoost Excl',
    hsnCode: '293629',
    taxClassificationStatus: 'taxable',
    taxVerified: true,
    packageType: 'Box',
    packSize: 1,
    unit: 'kg',
    baseStockUnit: 'kg',
    pricingBasis: 'per_package',
    mrpPaise: 150000,
    approvedSellingRatePaise: 100000,
    rateTaxBasis: 'inclusive',
    gstRate: 18,
    gstInclusive: false,
    allowLooseSale: false,
  };

  // C & D: 0% exempt & 5% GST items for multi-slab check
  const prodZero = {
    _id: 'p-zero',
    name: 'Salt Bag',
    hsnCode: '250100',
    taxClassificationStatus: 'exempt',
    taxVerified: true,
    packageType: 'Bag',
    packSize: 1,
    unit: 'kg',
    baseStockUnit: 'kg',
    pricingBasis: 'per_package',
    mrpPaise: 50000,
    cashSellingRatePaise: 45000,
    creditSellingRatePaise: 48000,
    gstRate: 0,
    gstInclusive: true,
  };
  const prodFive = {
    _id: 'p-five',
    name: 'Probe 5%',
    hsnCode: '300290',
    taxClassificationStatus: 'taxable',
    taxVerified: true,
    packageType: 'Packet',
    packSize: 1,
    unit: 'kg',
    baseStockUnit: 'kg',
    pricingBasis: 'per_package',
    mrpPaise: 120000,
    cashSellingRatePaise: 105000,
    creditSellingRatePaise: 110000,
    gstRate: 5,
    gstInclusive: true,
  };

  // Scenario 3 & 6: Cash billing uses Cash ₹1,400 inclusive and NEVER adds 18% GST twice
  const cashSum = calculateBillingTotalsAndDiscounts({
    billingMode: 'cash',
    items: [{ product: prodInclDual, unit: 'Bag', quantity: 1, baseQuantity: 10 }],
  });
  assert.equal(cashSum.totalAmountPaise, 140000);
  assert.equal(cashSum.subtotalPaise, 118644);
  assert.equal(cashSum.gstTotalPaise, 21356);

  // Scenario 4: Credit billing uses Credit ₹1,600 inclusive
  const creditSum = calculateBillingTotalsAndDiscounts({
    billingMode: 'credit',
    items: [{ product: prodInclDual, unit: 'Bag', quantity: 1, baseQuantity: 10 }],
  });
  assert.equal(creditSum.totalAmountPaise, 160000);

  // Scenario 7: Product with gstInclusive: false & rateTaxBasis: 'inclusive' adds 18% GST on selling rate
  const exclSum = calculateBillingTotalsAndDiscounts({
    billingMode: 'cash',
    items: [{ product: prodExclSell, unit: 'Box', quantity: 1, baseQuantity: 1 }],
  });
  assert.equal(exclSum.subtotalPaise, 100000);
  assert.equal(exclSum.gstTotalPaise, 18000);
  assert.equal(exclSum.totalAmountPaise, 118000);

  // Scenario 8: Mixed GST slabs (0%, 5%, 18%) on same invoice reconcile deterministically
  const multiSum = calculateBillingTotalsAndDiscounts({
    billingMode: 'cash',
    items: [
      { product: prodZero, unit: 'Bag', quantity: 1, baseQuantity: 1 },     // 450
      { product: prodFive, unit: 'Packet', quantity: 1, baseQuantity: 1 }, // 1050
      { product: prodExclSell, unit: 'Box', quantity: 1, baseQuantity: 1 }, // 1000 + 180 = 1180
      { product: prodInclDual, unit: 'Bag', quantity: 1, baseQuantity: 10 }, // 1400
    ],
  });
  assert.equal(multiSum.totalAmountPaise, 45000 + 105000 + 118000 + 140000);
  assert.equal(multiSum.subtotalPaise + multiSum.gstTotalPaise, multiSum.totalAmountPaise);
});

test('Scenarios 9–14: Product % / ₹, single-mode enforcement, pro-rata overall % / ₹ & accounting profit', () => {
  const p1 = {
    _id: 'p1',
    name: 'Feed A 18% Incl',
    hsnCode: '230990',
    taxClassificationStatus: 'taxable',
    taxVerified: true,
    packageType: 'Bag',
    packSize: 1,
    unit: 'kg',
    baseStockUnit: 'kg',
    pricingBasis: 'per_package',
    mrpPaise: 200000,
    cashSellingRatePaise: 140000,
    creditSellingRatePaise: 160000,
    gstRate: 18,
    gstInclusive: true,
  };
  const p2 = {
    _id: 'p2',
    name: 'Med B 5% Incl',
    hsnCode: '300490',
    taxClassificationStatus: 'taxable',
    taxVerified: true,
    packageType: 'Bottle',
    packSize: 1,
    unit: 'L',
    baseStockUnit: 'L',
    pricingBasis: 'per_package',
    mrpPaise: 120000,
    cashSellingRatePaise: 105000,
    creditSellingRatePaise: 110000,
    gstRate: 5,
    gstInclusive: true,
  };

  // Scenarios 9, 10, 12: Product 10% on p1 (1400->1260), Product ₹50 on p2 (1050->1000), then Overall 5% on 2260 (113 off -> 2147)
  const sumPctOverall = calculateBillingTotalsAndDiscounts({
    billingMode: 'cash',
    items: [
      { product: p1, unit: 'Bag', quantity: 1, baseQuantity: 1, discount: { productId: 'p1', quantity: 1, discountMode: 'percent', discountPercent: 10 } },
      { product: p2, unit: 'Bottle', quantity: 1, baseQuantity: 1, discount: { productId: 'p2', quantity: 1, discountMode: 'amount', discountAmount: 50 } },
    ],
    overallDiscount: { mode: 'percent', value: 5 },
  });
  assert.equal(sumPctOverall.originalSubtotalPaise, 245000);
  assert.equal(sumPctOverall.productDiscountTotalPaise, 19000);
  assert.equal(sumPctOverall.overallDiscountPaise, 11300);
  assert.equal(sumPctOverall.discountTotalPaise, 30300);
  assert.equal(sumPctOverall.totalAmountPaise, 214700);
  assert.equal(sumPctOverall.subtotalPaise + sumPctOverall.gstTotalPaise, sumPctOverall.totalAmountPaise);
  assert.equal(sumPctOverall.lines[0].allocatedBillDiscountPaise + sumPctOverall.lines[1].allocatedBillDiscountPaise, 11300);

  // Scenario 13: Overall fixed ₹ discount after product discount
  const sumAmtOverall = calculateBillingTotalsAndDiscounts({
    billingMode: 'cash',
    items: [
      { product: p1, unit: 'Bag', quantity: 1, baseQuantity: 1, discount: { productId: 'p1', quantity: 1, discountMode: 'percent', discountPercent: 10 } },
      { product: p2, unit: 'Bottle', quantity: 1, baseQuantity: 1 },
    ],
    overallDiscount: { mode: 'amount', value: 110 },
  });
  assert.equal(sumAmtOverall.totalAmountPaise, 126000 + 105000 - 11000);

  // Scenario 11: Reject dual % and ₹ simultaneously on same item
  assert.throws(
    () =>
      calculateBillingTotalsAndDiscounts({
        billingMode: 'cash',
        items: [
          {
            product: p1,
            unit: 'Bag',
            quantity: 1,
            baseQuantity: 1,
            discount: { productId: 'p1', quantity: 1, discountPercent: 5, discountAmount: 50 },
          },
        ],
      }),
    { code: 'AMBIGUOUS_DISCOUNT_MODE' }
  );

  // Scenario 14: Reject dual % and ₹ simultaneously on overall invoice
  assert.throws(
    () =>
      calculateBillingTotalsAndDiscounts({
        billingMode: 'cash',
        items: [{ product: p1, unit: 'Bag', quantity: 1, baseQuantity: 1 }],
        overallDiscount: { percent: 5, amount: 50 },
      }),
    { code: 'AMBIGUOUS_DISCOUNT_MODE' }
  );

  // Accounting profit uses net ex-GST revenue minus net ex-GST landed cost
  const c1 = computeAllocationsCostExclGst({
    allocations: [{ quantity: 1, unitCostPaise: 118000, purchaseRatePaise: 118000 }], // ₹1,180 incl 18% GST -> ₹1,000 net + ₹0 freight
    gstPercent: 18,
    totalBaseQuantity: 1,
  });
  assert.equal(c1.costExclGstPaise, 100000);
  const c2 = computeAllocationsCostExclGst({
    allocations: [{ quantity: 1, unitCostPaise: 84000, purchaseRatePaise: 84000 }], // ₹840 incl 5% GST -> ₹800 net
    gstPercent: 5,
    totalBaseQuantity: 1,
  });
  assert.equal(c2.costExclGstPaise, 80000);
  const profitInfo = computeAccountingInvoiceProfit({ summary: sumPctOverall, lineCosts: [c1, c2] });
  assert.equal(profitInfo.totalCostExclGstPaise, 180000);
  assert.equal(profitInfo.postDiscountProfitPaise, sumPctOverall.subtotalPaise - 180000);
});

// ═════════════════════════════════════════════════════════════════════════════
// Scenarios 15–30: Full HTTP + Service Integration (Limits, Approvals, Fingerprints,
// Confidentiality, Credit/Returns/Print/WhatsApp/GST/Discount History Reports)
// ═════════════════════════════════════════════════════════════════════════════

test('Scenarios 15–30: Governance limits, workflow approvals, fingerprint invalidation, confidentiality, credit, returns, print & reports', async (t) => {
  const store = {
    farmers: [] as any[],
    cultures: [] as any[],
    products: [] as any[],
    batches: [] as any[],
    movements: [] as any[],
    invoices: [] as any[],
    returns: [] as any[],
    payments: [] as any[],
    ledger: [] as any[],
    audits: [] as any[],
    settings: [] as any[],
    approvals: [] as any[],
    companies: [] as any[],
    supplierInvoices: [] as any[],
  };

  const fCreditId = new mongoose.Types.ObjectId();
  const cActiveId = new mongoose.Types.ObjectId();
  store.farmers.push({
    _id: fCreditId,
    tenantId: 'shop',
    farmerCode: 'FRM-2026-0100',
    name: 'Lakshmi Farms',
    phoneNumber: '9876501234',
    whatsappNumber: '9876501234',
    whatsappOptIn: true,
    creditStatus: 'approved',
    creditLimitPaise: 1000000, // ₹10,000 limit
    totalCreditPaise: 0,
    isActive: true,
    creditApproval: { status: 'approved', approvedLimitPaise: 1000000, agreementNumber: 'AGR-TEST-1' },
    agreementDocs: [{ documentNumber: 'AGR-TEST-1', status: 'verified' }],
  });
  store.cultures.push({
    _id: cActiveId,
    tenantId: 'shop',
    farmerId: fCreditId,
    cultureId: 'CULT-2026-0100',
    cropType: 'Vannamei',
    status: 'active',
  });

  // High-value item ₹15,000 excl 0% GST (cost ₹12,000) to test 2% = ₹300 vs qty 3 = ₹45,000 (2% = ₹900 > ₹500 cap!)
  const pFeedId = new mongoose.Types.ObjectId();
  const pMedId = new mongoose.Types.ObjectId();
  const pNoCostId = new mongoose.Types.ObjectId();
  const bFeedId = new mongoose.Types.ObjectId();
  const bMedId = new mongoose.Types.ObjectId();
  const bNoCostId = new mongoose.Types.ObjectId();

  store.products.push(
    {
      _id: pFeedId,
      tenantId: 'shop',
      name: 'Super Shrimp Bulk',
      code: 'SSB-100',
      company: 'CP',
      category: 'Feed',
      hsnCode: '230990',
      packageType: 'Bag',
      packSize: 1,
      unit: 'kg',
      baseStockUnit: 'kg',
      pricingBasis: 'per_package',
      mrp: 16000,
      mrpPaise: 1600000,
      cashSellingRate: 15000,
      cashSellingRatePaise: 1500000,
      creditSellingRate: 15500,
      creditSellingRatePaise: 1550000,
      gstRate: 0,
      gstInclusive: true,
      taxClassificationStatus: 'exempt',
      taxVerified: true,
      purchaseRatePaise: 1200000,
      landedCostPerUnitPaise: 1200000,
      stockQuantity: 100,
      isActive: true,
    },
    {
      _id: pMedId,
      tenantId: 'shop',
      name: 'Mineral Boost 18%',
      code: 'MB-18',
      company: 'CP',
      category: 'Minerals',
      hsnCode: '293629',
      packageType: 'Bottle',
      packSize: 1,
      unit: 'L',
      baseStockUnit: 'L',
      pricingBasis: 'per_package',
      mrp: 2000,
      mrpPaise: 200000,
      cashSellingRate: 1400,
      cashSellingRatePaise: 140000,
      creditSellingRate: 1600,
      creditSellingRatePaise: 160000,
      gstRate: 18,
      gstInclusive: true,
      taxClassificationStatus: 'taxable',
      taxVerified: true,
      purchaseRatePaise: 118000,
      landedCostPerUnitPaise: 100000,
      stockQuantity: 100,
      isActive: true,
      usageInstructions: { dosage: '1 L/acre', timing: 'Morning' },
    },
    {
      _id: pNoCostId,
      tenantId: 'shop',
      name: 'Uncosted Legacy SKU',
      code: 'UNC-1',
      company: 'Legacy',
      category: 'Chemical',
      hsnCode: '380899',
      taxClassificationStatus: 'taxable',
      taxVerified: true,
      packageType: 'Packet',
      packSize: 1,
      unit: 'kg',
      baseStockUnit: 'kg',
      pricingBasis: 'per_package',
      mrp: 1000,
      mrpPaise: 100000,
      cashSellingRate: 900,
      cashSellingRatePaise: 90000,
      creditSellingRate: 950,
      creditSellingRatePaise: 95000,
      gstRate: 12,
      gstInclusive: true,
      stockQuantity: 20,
      isActive: true,
    }
  );

  store.batches.push(
    { _id: bFeedId, tenantId: 'shop', productId: pFeedId, batchNumber: 'B-FEED-1', status: 'active', quantity: 100, availableQuantity: 100, unitCostPaise: 1200000, purchaseRatePaise: 1200000, gstPercent: 0 },
    { _id: bMedId, tenantId: 'shop', productId: pMedId, batchNumber: 'B-MED-1', status: 'active', quantity: 100, availableQuantity: 100, unitCostPaise: 118000, purchaseRatePaise: 118000, gstPercent: 18 },
    { _id: bNoCostId, tenantId: 'shop', productId: pNoCostId, batchNumber: 'B-UNCOSTED', status: 'active', quantity: 20, availableQuantity: 20, unitCostPaise: 0, purchaseRatePaise: 0 }
  );

  let seqCounter = 0;
  t.mock.method(SequenceCounter, 'findOneAndUpdate', async () => ({
    seq: ++seqCounter,
  }));
  t.mock.method(mongoose, 'startSession', async () => ({
    withTransaction: async (fn: any) => fn(),
    endSession: async () => {},
  }));
  t.mock.method(ShopRole, 'findOne', () => wrapQuery(null));
  t.mock.method(AuditLog, 'create', async (doc: any) => {
    const arr = Array.isArray(doc) ? doc : [doc];
    const saved = arr.map((d) => ({ _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...d }));
    store.audits.push(...saved);
    return Array.isArray(doc) ? saved : saved[0];
  });
  t.mock.method(AuditLog, 'find', () => wrapQuery(store.audits));

  t.mock.method(Product, 'find', (filter: any = {}) => {
    const ids = filter._id?.$in?.map(String);
    const list = store.products
      .filter((p) => !ids || ids.includes(String(p._id)))
      .map((p) => attachSave(store.products, p));
    return wrapQuery(list);
  });
  t.mock.method(Product, 'findById', (id: any) => {
    const hit = store.products.find((p) => String(p._id) === String(id));
    return wrapQuery(hit ? attachSave(store.products, hit) : null);
  });
  t.mock.method(Product, 'findOneAndUpdate', async (filter: any, upd: any) => {
    const hit = store.products.find((p) => String(p._id) === String(filter._id));
    if (!hit) return null;
    if (filter.stockQuantity?.$gte != null && hit.stockQuantity < filter.stockQuantity.$gte) return null;
    hit.stockQuantity += upd.$inc?.stockQuantity || 0;
    return attachSave(store.products, hit);
  });

  t.mock.method(Batch, 'find', (filter: any = {}) => {
    const list = store.batches
      .filter((b) => (!filter.productId || String(b.productId) === String(filter.productId)) && (!filter.status || b.status === filter.status))
      .map((b) => attachSave(store.batches, b));
    return wrapQuery(list);
  });
  t.mock.method(Batch, 'findOneAndUpdate', async (filter: any, upd: any) => {
    const hit = store.batches.find((b) => String(b._id) === String(filter._id));
    if (!hit) return null;
    if (filter.availableQuantity?.$gte != null && hit.availableQuantity < filter.availableQuantity.$gte) return null;
    hit.availableQuantity += upd.$inc?.availableQuantity || 0;
    hit.quantity += upd.$inc?.quantity || 0;
    return attachSave(store.batches, hit);
  });
  t.mock.method(Batch, 'findByIdAndUpdate', async (id: any, upd: any) => {
    const hit = store.batches.find((b) => String(b._id) === String(id));
    if (!hit) return null;
    hit.availableQuantity += upd.$inc?.availableQuantity || 0;
    hit.quantity += upd.$inc?.quantity || 0;
    return attachSave(store.batches, hit);
  });

  t.mock.method(StockMovement, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const saved = arr.map((d) => ({ _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...d }));
    store.movements.push(...saved);
    return Array.isArray(docs) ? saved : saved[0];
  });

  t.mock.method(ShopFarmer, 'findById', (id: any) => {
    const hit = store.farmers.find((f) => String(f._id) === String(id));
    return wrapQuery(hit ? attachSave(store.farmers, hit) : null);
  });
  t.mock.method(ShopFarmer, 'findByIdAndUpdate', async (id: any, upd: any) => {
    const hit = store.farmers.find((f) => String(f._id) === String(id));
    if (!hit) return null;
    if (upd.$inc?.totalCreditPaise != null) hit.totalCreditPaise += upd.$inc.totalCreditPaise;
    if (upd.$set) Object.assign(hit, upd.$set);
    return attachSave(store.farmers, hit);
  });
  t.mock.method(ShopFarmer, 'findOneAndUpdate', async (filter: any, upd: any) => {
    const hit = store.farmers.find((f) => String(f._id) === String(filter._id));
    if (!hit) return null;
    if (upd.$inc?.totalCreditPaise != null) hit.totalCreditPaise += upd.$inc.totalCreditPaise;
    return attachSave(store.farmers, hit);
  });
  t.mock.method(ShopFarmer, 'find', () => wrapQuery(deepClone(store.farmers)));

  t.mock.method(ShopCulture, 'findById', (id: any) => {
    const hit = store.cultures.find((c) => String(c._id) === String(id));
    return wrapQuery(hit ? attachSave(store.cultures, hit) : null);
  });
  t.mock.method(ShopCulture, 'findByIdAndUpdate', async () => null);
  t.mock.method(ShopCulture, 'find', () => wrapQuery(deepClone(store.cultures)));

  t.mock.method(Invoice, 'findOne', (filter: any = {}) => {
    const hit = store.invoices.find((i) => filter.idempotencyKey && i.idempotencyKey === filter.idempotencyKey);
    return wrapQuery(hit ? attachSave(store.invoices, hit) : null);
  });
  t.mock.method(Invoice, 'findById', (id: any) => {
    const hit = store.invoices.find((i) => String(i._id) === String(id));
    if (!hit) return wrapQuery(null);
    const enriched = attachSave(store.invoices, hit);
    enriched.items = (enriched.items || []).map((it: any) => ({
      ...it,
      productId: it.productId?._id ? it.productId : it.productId,
    }));
    return wrapQuery(enriched);
  });
  t.mock.method(Invoice, 'find', (filter: any = {}) => {
    const list = store.invoices.filter((i) => {
      if (filter.status?.$ne && i.status === filter.status.$ne) return false;
      if (filter.discountTotalPaise?.$gt != null && !(Number(i.discountTotalPaise || 0) > filter.discountTotalPaise.$gt)) return false;
      return true;
    });
    return wrapQuery(deepClone(list));
  });
  t.mock.method(Invoice, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = { _id: d._id || new mongoose.Types.ObjectId(), createdAt: new Date(), ...deepClone(d) };
      store.invoices.push(saved);
      return attachSave(store.invoices, saved);
    });
  });

  t.mock.method(SaleReturn, 'find', (filter: any = {}) => {
    const list = store.returns.filter((r) => (!filter.invoiceId || String(r.invoiceId) === String(filter.invoiceId)));
    return wrapQuery(deepClone(list));
  });
  t.mock.method(SaleReturn, 'findOne', () => wrapQuery(null));
  t.mock.method(SaleReturn, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = { _id: d._id || new mongoose.Types.ObjectId(), createdAt: new Date(), ...deepClone(d) };
      store.returns.push(saved);
      return attachSave(store.returns, saved);
    });
  });

  t.mock.method(Payment, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = { _id: d._id || new mongoose.Types.ObjectId(), createdAt: new Date(), ...deepClone(d) };
      store.payments.push(saved);
      return attachSave(store.payments, saved);
    });
  });
  t.mock.method(Payment, 'find', () => wrapQuery([]));
  t.mock.method(LedgerEntry, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...deepClone(d) };
      store.ledger.push(saved);
      return saved;
    });
  });

  t.mock.method(DiscountSettings, 'findOne', () => wrapQuery(store.settings[0] ? deepClone(store.settings[0]) : null));
  t.mock.method(DiscountSettings, 'findOneAndUpdate', async (filter: any, upd: any) => {
    const patch = upd.$set || {};
    if (store.settings.length === 0) {
      const doc = { _id: new mongoose.Types.ObjectId(), tenantId: filter.tenantId || 'shop', ...patch };
      store.settings.push(doc);
      return attachSave(store.settings, doc);
    }
    store.settings[0] = { ...store.settings[0], ...patch };
    return attachSave(store.settings, store.settings[0]);
  });

  t.mock.method(DiscountApprovalRequest, 'create', async (doc: any) => {
    const saved = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...deepClone(doc) };
    store.approvals.push(saved);
    return attachSave(store.approvals, saved);
  });
  t.mock.method(DiscountApprovalRequest, 'find', (filter: any = {}) => {
    const list = store.approvals.filter((a) => (!filter.status || a.status === filter.status) && (!filter.staffId || a.staffId === filter.staffId));
    return wrapQuery(list.map((a) => attachSave(store.approvals, a)));
  });
  t.mock.method(DiscountApprovalRequest, 'findById', (id: any) => {
    const hit = store.approvals.find((a) => String(a._id) === String(id));
    return wrapQuery(hit ? attachSave(store.approvals, hit) : null);
  });
  t.mock.method(DiscountApprovalRequest, 'findOne', (filter: any = {}) => {
    const hit = store.approvals.find((a) => String(a._id) === String(filter._id));
    return wrapQuery(hit ? attachSave(store.approvals, hit) : null);
  });
  t.mock.method(DiscountApprovalRequest, 'findOneAndUpdate', async (filter: any, upd: any) => {
    const hit = store.approvals.find(
      (a) =>
        String(a._id) === String(filter._id) &&
        (!filter.status || a.status === filter.status) &&
        (!filter.draftFingerprint || a.draftFingerprint === filter.draftFingerprint)
    );
    if (!hit) return null;
    Object.assign(hit, upd.$set || {});
    return attachSave(store.approvals, hit);
  });

  t.mock.method(CompanyMaster, 'findOne', () => wrapQuery(store.companies[0] ? attachSave(store.companies, store.companies[0]) : null));
  t.mock.method(CompanyMaster, 'create', async (doc: any) => {
    const saved = { _id: new mongoose.Types.ObjectId(), ...deepClone(doc) };
    store.companies.push(saved);
    return attachSave(store.companies, saved);
  });
  t.mock.method(SupplierPurchaseInvoice, 'find', () => wrapQuery(deepClone(store.supplierInvoices)));

  const app = express();
  app.use(express.json());
  app.use('/api/shop/sales', salesRouter);
  app.use('/api/shop/discounts', discountsRouter);
  app.use('/api/shop/reports', reportsRouter);
  app.use('/api/shop/company', companyRouter);
  app.use('/api/shop/products', productsRouter);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as any;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  process.env.NODE_ENV = 'test';
  const ownerToken = signAccess({ id: 'owner-1', role: 'owner', name: 'Owner Admin' });
  const salesAdminToken = signAccess({ id: 'salesadmin-1', role: 'sales_admin', name: 'Sales Admin' });
  const staffToken = signAccess({ id: 'staff-1', role: 'billing_staff', name: 'Staff Counter' });

  const callApi = async (token: string, method: string, path: string, body?: any) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };

  // Scenario 24: Staff /shop/products & /shop/sales/preview NEVER leak purchase cost, profit, or margin
  const staffProdRes = await callApi(staffToken, 'GET', '/api/shop/products');
  assert.equal(staffProdRes.status, 200);
  const staffProdText = JSON.stringify(staffProdRes.data);
  assert.doesNotMatch(staffProdText, /purchaseRate|landedCost|grossProfit|grossMargin/);

  const staffPrevOk = await callApi(staffToken, 'POST', '/api/shop/sales/preview', {
    billingMode: 'cash',
    customerType: 'walk_in',
    items: [{ productId: String(pFeedId), quantity: 1, unit: 'Bag', discountMode: 'percent', discountPercent: 2 }], // ₹300 off ₹15,000 <= 3% & <= ₹500
    discountReason: 'Bulk regular cash discount',
  });
  assert.equal(staffPrevOk.status, 200);
  assert.equal(staffPrevOk.data.discountGovernance.withinStandardLimit, true);
  assert.equal(staffPrevOk.data._internal, undefined, 'Staff preview must NEVER include _internal');
  assert.equal(staffPrevOk.data.discountGovernance.postDiscountProfitPaise, undefined, 'Staff preview must NEVER expose profit');
  assert.doesNotMatch(JSON.stringify(staffPrevOk.data), /profit|margin|purchaseRate|landedCost|costExclGst/i);

  // Scenario 15: Staff cash 2% (₹300 <= 3% and <= ₹500) succeeds with mandatory reason; missing reason fails 400
  const missingReasonRes = await callApi(staffToken, 'POST', '/api/shop/sales', {
    billingMode: 'cash',
    customerType: 'walk_in',
    walkInCustomer: { name: 'Walkin NoReason' },
    items: [{ productId: String(pFeedId), quantity: 1, unit: 'Bag', discountMode: 'percent', discountPercent: 2 }],
    payment: { method: 'Cash' },
  });
  assert.equal(missingReasonRes.status, 400);
  assert.equal(missingReasonRes.data.code, 'DISCOUNT_REASON_REQUIRED');

  const staffCashWithin = await callApi(staffToken, 'POST', '/api/shop/sales', {
    billingMode: 'cash',
    customerType: 'walk_in',
    walkInCustomer: { name: 'Cash Discount Buyer' },
    items: [{ productId: String(pFeedId), quantity: 1, unit: 'Bag', discountMode: 'percent', discountPercent: 2 }],
    discountReason: 'Loyalty 2% discount',
    payment: { method: 'Cash' },
  });
  assert.equal(staffCashWithin.status, 201);
  assert.equal(staffCashWithin.data.discountTotalPaise, 30000);
  assert.equal(staffCashWithin.data.totalAmountPaise, 1470000);
  assert.equal(staffCashWithin.data.grossProfitPaise, undefined, 'Staff invoice response must strip grossProfitPaise');

  // Scenario 16: Staff cash > 3% (5% on Mineral Boost) blocked until Admin approves
  const staffCashOverPct = await callApi(staffToken, 'POST', '/api/shop/sales', {
    billingMode: 'cash',
    customerType: 'walk_in',
    items: [{ productId: String(pMedId), quantity: 1, unit: 'Bottle', discountMode: 'percent', discountPercent: 5 }],
    discountReason: 'Needs 5% discount',
    payment: { method: 'Cash' },
  });
  assert.equal(staffCashOverPct.status, 403);
  assert.equal(staffCashOverPct.data.code, 'DISCOUNT_APPROVAL_REQUIRED');

  // Scenario 17: Staff cash 2% on ₹45,000 = ₹900 > ₹500 cap blocked even though % <= 3%
  const staffOver500Res = await callApi(staffToken, 'POST', '/api/shop/sales', {
    billingMode: 'cash',
    customerType: 'walk_in',
    items: [{ productId: String(pFeedId), quantity: 3, unit: 'Bag', discountMode: 'percent', discountPercent: 2 }],
    discountReason: '2% but Rs 900 exceeds cap',
    payment: { method: 'Cash' },
  });
  assert.equal(staffOver500Res.status, 403);
  assert.ok(staffOver500Res.data.details.exceededReasons.includes('INVOICE_CAP_500_EXCEEDED'));

  // Scenario 18 & 19: Staff Credit <= 1% passes; Credit > 1% (2%) blocked
  const creditOver = await callApi(staffToken, 'POST', '/api/shop/sales', {
    billingMode: 'credit',
    customerType: 'shop_farmer',
    farmerId: String(fCreditId),
    cultureId: String(cActiveId),
    items: [{ productId: String(pMedId), quantity: 1, unit: 'Bottle', discountMode: 'percent', discountPercent: 2 }],
    discountReason: 'Over 1% credit',
    payment: { method: 'Credit' },
  });
  assert.equal(creditOver.status, 403);
  assert.ok(creditOver.data.details.exceededReasons.includes('CREDIT_PERCENT_LIMIT_EXCEEDED'));

  const creditOk = await callApi(staffToken, 'POST', '/api/shop/sales', {
    billingMode: 'credit',
    customerType: 'shop_farmer',
    farmerId: String(fCreditId),
    cultureId: String(cActiveId),
    items: [{ productId: String(pMedId), quantity: 2, unit: 'Bottle', discountMode: 'percent', discountPercent: 1 }], // 2*1600=3200 -> ₹32 off = 3168
    discountReason: 'Within 1% credit',
    payment: { method: 'Mixed', allocations: [{ method: 'Cash', amountPaise: 100000 }] }, // Scenario 27: partial Cash + remaining credit on discounted total!
  });
  assert.equal(creditOk.status, 201);
  assert.equal(creditOk.data.totalAmountPaise, 316800);
  assert.equal(creditOk.data.paidAmountPaise, 100000);
  assert.equal(creditOk.data.creditAmountPaise, 216800);
  // Scenario 26: Farmer balance updates with discounted credit payable ₹2,168!
  assert.equal(store.farmers[0].totalCreditPaise, 216800);

  // Scenario 20: Line-splitting across 2 items each ₹300 (total ₹600 > ₹500) blocked!
  const splitAttempt = await callApi(staffToken, 'POST', '/api/shop/sales', {
    billingMode: 'cash',
    customerType: 'walk_in',
    items: [
      { productId: String(pFeedId), quantity: 1, unit: 'Bag', discountMode: 'amount', discountAmount: 300 },
      { productId: String(pMedId), quantity: 1, unit: 'Bottle', discountMode: 'amount', discountAmount: 300 },
    ],
    discountReason: 'Split across items',
    payment: { method: 'Cash' },
  });
  assert.equal(splitAttempt.status, 403);
  assert.ok(splitAttempt.data.details.exceededReasons.includes('INVOICE_CAP_500_EXCEEDED'));

  // Scenario 21: Below-cost discount blocked -> requires Financial Admin approval -> non-financial sales_admin blocked from approving!
  const belowCostReq = await callApi(staffToken, 'POST', '/api/shop/discounts/approvals', {
    billingMode: 'cash',
    customerType: 'walk_in',
    items: [{ productId: String(pMedId), quantity: 1, unit: 'Bottle', discountMode: 'percent', discountPercent: 40 }], // ₹1,400 * 0.6 = ₹840 incl -> ₹711.86 < ₹1,000 net cost!
    reason: 'Clearance request',
  });
  assert.equal(belowCostReq.status, 201);
  assert.equal(belowCostReq.data.requiresFinancialAdminApproval, true);
  assert.equal(belowCostReq.data.expectedProfitAfterDiscountPaise, undefined, 'Staff approval response must hide profit');

  // Scenario 25: Non-financial Admin (sales_admin) sees no profit/margin and is blocked (403) from approving below-cost override!
  const nonFinQueue = await callApi(salesAdminToken, 'GET', '/api/shop/discounts/approvals?status=PENDING');
  assert.equal(nonFinQueue.status, 200);
  assert.equal(nonFinQueue.data[0].expectedProfitAfterDiscountPaise, undefined);

  const salesAdminApprove = await callApi(salesAdminToken, 'POST', `/api/shop/discounts/approvals/${belowCostReq.data._id}/approve`, {});
  assert.equal(salesAdminApprove.status, 403);
  assert.equal(salesAdminApprove.data.code, 'FINANCIAL_APPROVAL_REQUIRED');

  // Scenario 22: Missing batch cost blocks direct staff discounting & marks financial admin required
  const missingCostTry = await callApi(staffToken, 'POST', '/api/shop/sales', {
    billingMode: 'cash',
    customerType: 'walk_in',
    items: [{ productId: String(pNoCostId), quantity: 1, unit: 'Packet', discountMode: 'percent', discountPercent: 1 }],
    discountReason: 'Uncosted item',
    payment: { method: 'Cash' },
  });
  assert.equal(missingCostTry.status, 403);
  assert.ok(missingCostTry.data.details.exceededReasons.includes('MISSING_BATCH_COST_REQUIRES_APPROVAL'));

  // Scenario 23: Owner approves belowCostReq -> Staff tries modifying cart qty (2 instead of 1) -> 409 MISMATCH -> completes original cart -> second reuse -> 409 ALREADY_USED
  const ownerApprove = await callApi(ownerToken, 'POST', `/api/shop/discounts/approvals/${belowCostReq.data._id}/approve`, { reviewNotes: 'Owner ok' });
  assert.equal(ownerApprove.status, 200);
  assert.equal(ownerApprove.data.status, 'APPROVED');
  assert.ok(ownerApprove.data.expectedProfitAfterDiscountPaise < 0, 'Financial Admin MUST see true negative profit');

  const tamperedAfterApprove = await callApi(staffToken, 'POST', '/api/shop/sales', {
    billingMode: 'cash',
    customerType: 'walk_in',
    items: [{ productId: String(pMedId), quantity: 2, unit: 'Bottle', discountMode: 'percent', discountPercent: 40 }],
    discountApprovalId: belowCostReq.data._id,
    payment: { method: 'Cash' },
  });
  assert.equal(tamperedAfterApprove.status, 409);
  assert.equal(tamperedAfterApprove.data.code, 'DISCOUNT_APPROVAL_MISMATCH');

  const validApprovedSale = await callApi(staffToken, 'POST', '/api/shop/sales', {
    billingMode: 'cash',
    customerType: 'walk_in',
    walkInCustomer: { name: 'Approved Walkin' },
    items: [{ productId: String(pMedId), quantity: 1, unit: 'Bottle', discountMode: 'percent', discountPercent: 40 }],
    discountApprovalId: belowCostReq.data._id,
    payment: { method: 'Cash' },
  });
  assert.equal(validApprovedSale.status, 201);
  assert.equal(validApprovedSale.data.totalAmountPaise, 84000);

  const reuseApproval = await callApi(staffToken, 'POST', '/api/shop/sales', {
    billingMode: 'cash',
    customerType: 'walk_in',
    items: [{ productId: String(pMedId), quantity: 1, unit: 'Bottle', discountMode: 'percent', discountPercent: 40 }],
    discountApprovalId: belowCostReq.data._id,
    payment: { method: 'Cash' },
  });
  assert.equal(reuseApproval.status, 409);
  assert.equal(reuseApproval.data.code, 'DISCOUNT_APPROVAL_ALREADY_USED');

  // Scenario 28: Sales return prorates discounted invoice total instead of pre-discount price
  const retRes = await createSaleReturn({
    tenantId: 'shop',
    invoiceId: String(creditOk.data._id),
    items: [{ productId: String(pMedId), quantity: 1, condition: 'resalable' }],
    refundMethod: 'Credit Adjustment',
    reason: '1 bottle returned',
    createdBy: 'owner-1',
  });
  assert.equal(retRes.saleReturn.totalRefundPaise, 158400); // Half of discounted ₹3,168 = ₹1,584 (NOT pre-discount ₹1,600!)

  // Scenario 29: Print contract returns RETAIL INVOICE when no GSTIN is registered, then TAX INVOICE ONLY when GSTIN is saved & GST > 0, else BILL OF SUPPLY
  const printUnreg = await buildInvoicePrintContract(String(validApprovedSale.data._id), 'billing_staff');
  assert.equal(printUnreg.documentTitle, 'RETAIL INVOICE');
  assert.equal(printUnreg.taxRegistration.isGstRegistered, false);
  assert.equal(printUnreg.taxRegistration.gstin, null);
  assert.equal(printUnreg.invoice.grossProfitPaise, undefined);

  const saveShopGstin = await callApi(ownerToken, 'PUT', '/api/shop/company/shop-profile', {
    name: 'KAKATIYA AQUA NEEDS',
    gstin: '36ABCDE1234F1Z5',
  });
  assert.equal(saveShopGstin.status, 200);

  const printGst = await buildInvoicePrintContract(String(validApprovedSale.data._id), 'owner');
  assert.equal(printGst.documentTitle, 'TAX INVOICE');
  assert.equal(printGst.company.gstin, '36ABCDE1234F1Z5');

  const printZeroGstWithGstin = await buildInvoicePrintContract(String(staffCashWithin.data._id), 'owner');
  assert.equal(printZeroGstWithGstin.documentTitle, 'BILL OF SUPPLY');

  // Scenario 30: Discount History report, GST Summary & WhatsApp text
  const discHist = await callApi(ownerToken, 'GET', '/api/shop/reports/discount-history');
  assert.equal(discHist.status, 200);
  assert.equal(discHist.data.summary.totalBills, 3);
  assert.equal(discHist.data.summary.totalDiscountPaise, 30000 + 3200 + 56000);

  const gstSummary = await callApi(ownerToken, 'GET', '/api/shop/reports/gst-summary');
  assert.equal(gstSummary.status, 200);
  assert.equal(gstSummary.data.shopTaxProfile.isGstRegistered, true);
  assert.ok(gstSummary.data.summary.outputGstPaise > 0);
  assert.equal(gstSummary.data.summary.returnGstPaise, retRes.saleReturn.gstAdjustmentPaise);

  const waText = buildInvoiceShareText({
    invoiceNumber: 'INV-TEST-1',
    invoiceId: 'id1',
    customerName: 'Lakshmi Farms',
    originalSubtotal: 3200,
    discountTotal: 32,
    taxableTotal: 2684.75,
    gstTotal: 483.25,
    totalAmount: 3168,
    items: [{ name: 'Mineral Boost', quantity: 2, unit: 'Bottle', total: 3168, discount: 32 }],
  });
  assert.match(waText, /Discount Applied: -₹32\.00/);
  assert.doesNotMatch(waText, /profit|margin|landed/i);
});
