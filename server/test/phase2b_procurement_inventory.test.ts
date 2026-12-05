import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import { ROLES } from '../constants/roles.js';
import { signAccess } from '../utils/auth.js';
import {
  computeProfitMetricsPaise,
  computePurchaseLineCostPaise,
  toPaise,
} from '../utils/money.js';
import { normaliseQuantity } from '../utils/unitConversion.js';
import { evaluateProductBillingReadiness } from '../utils/productReadiness.js';
import {
  serializeBatch,
  serializeCompanyDeal,
  serializeCompanyMaster,
  serializeGoodsReceipt,
  serializeProduct,
  serializePurchaseExpense,
  serializePurchaseOrder,
  serializeStockMovement,
  serializeSupplier,
  serializeSupplierReturn,
} from '../utils/serializer.js';
import {
  addPurchaseOrderExpense,
  allocatePurchaseOrderExpenses,
  createPurchaseOrder,
  receivePurchaseOrderGoods,
  recordSupplierPayment,
  transitionPurchaseOrderStatus,
} from '../services/procurementService.js';
import {
  adjustBatchAndProductStock,
  buildInventoryReconciliationSummary,
  deductStockFEFO,
} from '../services/inventoryService.js';
import {
  approveAndExecuteSupplierReturn,
  createSupplierReturn,
  settleConsignmentStock,
} from '../services/supplierReturnService.js';
import { Batch, Product } from '../db.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { CompanyDeal } from '../models/companyDeal.js';
import { Supplier } from '../models/supplier.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { SupplierPurchaseInvoice } from '../models/supplierPurchaseInvoice.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { PurchaseShipment } from '../models/purchaseShipment.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import { SupplierReturn } from '../models/supplierReturn.js';
import { ConsignmentSettlement } from '../models/consignmentSettlement.js';
import { StockMovement } from '../models/stockMovement.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { AuditLog } from '../utils/auditLog.js';

let server: Server;
let baseUrl: string;

before(async () => {
  process.env.NODE_ENV = 'test';
  const { default: app } = await import('../index.js');
  server = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

// ── Transactional In-Memory Mongoose Harness for Procurement & Inventory ─────

function createPhase2bHarness(t: any) {
  const store = {
    companies: new Map<string, any>(),
    deals: new Map<string, any>(),
    suppliers: new Map<string, any>(),
    products: new Map<string, any>(),
    batches: new Map<string, any>(),
    purchaseOrders: new Map<string, any>(),
    goodsReceipts: new Map<string, any>(),
    expenses: new Map<string, any>(),
    supplierPayments: new Map<string, any>(),
    supplierReturns: new Map<string, any>(),
    consignmentSettlements: new Map<string, any>(),
    stockMovements: [] as any[],
    audits: [] as any[],
    counters: new Map<string, number>(),
  };

  let txDepth = 0;
  let snapshot: any = null;

  function deepClonePreservingIds(val: any): any {
    if (val == null || typeof val !== 'object') return val;
    if (val instanceof mongoose.Types.ObjectId) return new mongoose.Types.ObjectId(val.toString());
    if (val instanceof Date) return new Date(val.getTime());
    if (Array.isArray(val)) return val.map(deepClonePreservingIds);
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      if (typeof v === 'function') continue;
      out[k] = deepClonePreservingIds(v);
    }
    return out;
  }

  const cloneMap = (m: Map<string, any>) =>
    Array.from(m.entries()).map(([k, v]) => [k, deepClonePreservingIds(v)] as [string, any]);

  const cloneStore = () => ({
    companies: cloneMap(store.companies),
    deals: cloneMap(store.deals),
    suppliers: cloneMap(store.suppliers),
    products: cloneMap(store.products),
    batches: cloneMap(store.batches),
    purchaseOrders: cloneMap(store.purchaseOrders),
    goodsReceipts: cloneMap(store.goodsReceipts),
    expenses: cloneMap(store.expenses),
    supplierPayments: cloneMap(store.supplierPayments),
    supplierReturns: cloneMap(store.supplierReturns),
    consignmentSettlements: cloneMap(store.consignmentSettlements),
    stockMovements: deepClonePreservingIds(store.stockMovements),
    audits: deepClonePreservingIds(store.audits),
  });

  const restoreStore = (snap: any) => {
    store.companies = new Map(snap.companies);
    store.deals = new Map(snap.deals);
    store.suppliers = new Map(snap.suppliers);
    store.products = new Map(snap.products);
    store.batches = new Map(snap.batches);
    store.purchaseOrders = new Map(snap.purchaseOrders);
    store.goodsReceipts = new Map(snap.goodsReceipts);
    store.expenses = new Map(snap.expenses);
    store.supplierPayments = new Map(snap.supplierPayments);
    store.supplierReturns = new Map(snap.supplierReturns);
    store.consignmentSettlements = new Map(snap.consignmentSettlements);
    store.stockMovements = snap.stockMovements;
    store.audits = snap.audits;
  };

  const wrapQuery = (val: any) => {
    const q: any = Promise.resolve(val);
    q.session = () => q;
    q.sort = () => q;
    q.select = () => q;
    q.populate = () => q;
    q.limit = () => q;
    q.skip = () => q;
    q.lean = () => q;
    return q;
  };

  const attachSave = (colMap: Map<string, any>, doc: any) => ({
    ...doc,
    toObject() {
      const { toObject: _t, save: _s, ...rest } = this;
      return deepClonePreservingIds(rest);
    },
    async save() {
      const { toObject: _t, save: _s, ...rest } = this;
      colMap.set(String(rest._id), deepClonePreservingIds(rest));
      return this;
    },
  });

  const matchesFilter = (doc: any, filter: any = {}) => {
    for (const [k, cond] of Object.entries(filter)) {
      if (k === '$or' && Array.isArray(cond)) {
        if (!cond.some((sub) => matchesFilter(doc, sub))) return false;
        continue;
      }
      const val = doc[k];
      if (cond && typeof cond === 'object' && !(cond instanceof mongoose.Types.ObjectId) && !(cond instanceof Date)) {
        if ('$in' in cond && !(cond.$in as any[]).map(String).includes(String(val))) return false;
        if ('$nin' in cond && (cond.$nin as any[]).map(String).includes(String(val))) return false;
        if ('$ne' in cond && String(val) === String(cond.$ne)) return false;
        if ('$gt' in cond && !(val != null && new Date(val as string | number | Date).getTime() > new Date(cond.$gt as string | number | Date).getTime()) && !(Number(val) > Number(cond.$gt))) return false;
        if ('$gte' in cond && Number(val) < Number(cond.$gte)) return false;
        continue;
      }
      if (cond === null) {
        if (val != null) return false;
      } else if (String(val) !== String(cond)) {
        return false;
      }
    }
    return true;
  };

  t.mock.method(mongoose, 'startSession', async () => ({
    async withTransaction(fn: () => Promise<any>) {
      txDepth += 1;
      if (txDepth === 1) snapshot = cloneStore();
      try {
        return await fn();
      } catch (err) {
        if (txDepth === 1 && snapshot) restoreStore(snapshot);
        throw err;
      } finally {
        txDepth -= 1;
      }
    },
    async endSession() {
      return;
    },
  }));

  t.mock.method(SequenceCounter, 'findOneAndUpdate', async (filter: any) => {
    const key = `${filter.tenantId}:${filter.sequenceKey}`;
    const next = (store.counters.get(key) || 0) + 1;
    store.counters.set(key, next);
    return { seq: next };
  });

  t.mock.method(CompanyMaster, 'findById', (id: string) => {
    const doc = store.companies.get(String(id));
    return wrapQuery(doc ? attachSave(store.companies, doc) : null);
  });

  t.mock.method(CompanyDeal, 'findById', (id: string) => {
    const doc = store.deals.get(String(id));
    return wrapQuery(doc ? attachSave(store.deals, doc) : null);
  });

  t.mock.method(Supplier, 'findById', (id: string) => {
    const doc = store.suppliers.get(String(id));
    return wrapQuery(doc ? attachSave(store.suppliers, doc) : null);
  });

  t.mock.method(Supplier, 'findByIdAndUpdate', (id: string, update: any) => {
    const doc = store.suppliers.get(String(id));
    if (!doc) return wrapQuery(null);
    if (update.$inc?.outstandingPayablePaise) {
      doc.outstandingPayablePaise = (doc.outstandingPayablePaise || 0) + update.$inc.outstandingPayablePaise;
    }
    store.suppliers.set(String(doc._id), doc);
    return wrapQuery(attachSave(store.suppliers, doc));
  });

  t.mock.method(Product, 'findById', (id: string) => {
    const doc = store.products.get(String(id));
    return wrapQuery(doc ? attachSave(store.products, doc) : null);
  });

  t.mock.method(Product, 'findByIdAndUpdate', (id: string, update: any) => {
    const doc = store.products.get(String(id));
    if (!doc) return wrapQuery(null);
    Object.assign(doc, update.$set || {});
    if (update.$inc?.stockQuantity) {
      doc.stockQuantity = Math.round(((doc.stockQuantity || 0) + update.$inc.stockQuantity) * 1_000_000) / 1_000_000;
    }
    store.products.set(String(doc._id), doc);
    return wrapQuery(attachSave(store.products, doc));
  });

  t.mock.method(Product, 'findOneAndUpdate', (filter: any, update: any) => {
    const doc = store.products.get(String(filter._id));
    if (!doc) return wrapQuery(null);
    if (filter.stockQuantity?.$gte != null && (doc.stockQuantity || 0) < filter.stockQuantity.$gte) {
      return wrapQuery(null);
    }
    if (update.$inc?.stockQuantity) {
      doc.stockQuantity = Math.round(((doc.stockQuantity || 0) + update.$inc.stockQuantity) * 1_000_000) / 1_000_000;
    }
    store.products.set(String(doc._id), doc);
    return wrapQuery(attachSave(store.products, doc));
  });

  t.mock.method(Batch, 'find', (filter: any = {}) => {
    const list = Array.from(store.batches.values())
      .filter((b) => matchesFilter(b, filter))
      .map((b) => attachSave(store.batches, b));
    return wrapQuery(list);
  });

  t.mock.method(Batch, 'findById', (id: string) => {
    const doc = store.batches.get(String(id));
    return wrapQuery(doc ? attachSave(store.batches, doc) : null);
  });

  t.mock.method(Batch, 'findOne', (filter: any = {}) => {
    const hit = Array.from(store.batches.values()).find((b) => matchesFilter(b, filter));
    return wrapQuery(hit ? attachSave(store.batches, hit) : null);
  });

  t.mock.method(Batch, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const savedList = arr.map((d) => {
      const saved = {
        ...deepClonePreservingIds(d),
        _id: d._id || new mongoose.Types.ObjectId(),
        createdAt: d.createdAt || new Date(),
      };
      store.batches.set(String(saved._id), saved);
      return attachSave(store.batches, saved);
    });
    return Array.isArray(docs) ? savedList : savedList[0];
  });

  t.mock.method(Batch, 'findOneAndUpdate', (filter: any, update: any) => {
    const b = store.batches.get(String(filter._id));
    if (!b) return wrapQuery(null);
    if (filter.status && b.status !== filter.status) return wrapQuery(null);
    if (filter.availableQuantity?.$gte != null && (b.availableQuantity ?? 0) < filter.availableQuantity.$gte) {
      return wrapQuery(null);
    }
    if (filter.damagedQuantity?.$gte != null && (b.damagedQuantity ?? 0) < filter.damagedQuantity.$gte) {
      return wrapQuery(null);
    }
    if (update.$inc) {
      for (const [k, delta] of Object.entries(update.$inc)) {
        b[k] = Math.round(((b[k] || 0) + Number(delta)) * 1_000_000) / 1_000_000;
      }
    }
    if (update.$set) Object.assign(b, update.$set);
    store.batches.set(String(b._id), b);
    return wrapQuery(attachSave(store.batches, b));
  });

  t.mock.method(SupplierPurchaseInvoice, 'countDocuments', () => wrapQuery(0));

  t.mock.method(PurchaseOrder, 'findOne', (filter: any) => {
    const hit = Array.from(store.purchaseOrders.values()).find((p) => matchesFilter(p, filter));
    return wrapQuery(hit ? attachSave(store.purchaseOrders, hit) : null);
  });

  t.mock.method(PurchaseOrder, 'findById', (id: string) => {
    const doc = store.purchaseOrders.get(String(id));
    return wrapQuery(doc ? attachSave(store.purchaseOrders, doc) : null);
  });

  t.mock.method(PurchaseOrder, 'find', (filter: any = {}) => {
    const list = Array.from(store.purchaseOrders.values())
      .filter((p) => matchesFilter(p, filter))
      .map((p) => attachSave(store.purchaseOrders, p));
    return wrapQuery(list);
  });

  t.mock.method(PurchaseOrder, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = {
        ...deepClonePreservingIds(d),
        _id: d._id || new mongoose.Types.ObjectId(),
        orderDate: d.orderDate || new Date(),
        createdAt: d.createdAt || new Date(),
      };
      store.purchaseOrders.set(String(saved._id), saved);
      return attachSave(store.purchaseOrders, saved);
    });
  });

  t.mock.method(GoodsReceipt, 'findOne', (filter: any) => {
    const hit = Array.from(store.goodsReceipts.values()).find((g) => matchesFilter(g, filter));
    return wrapQuery(hit ? attachSave(store.goodsReceipts, hit) : null);
  });

  t.mock.method(GoodsReceipt, 'find', (filter: any = {}) => {
    const list = Array.from(store.goodsReceipts.values())
      .filter((g) => matchesFilter(g, filter))
      .map((g) => attachSave(store.goodsReceipts, g));
    return wrapQuery(list);
  });

  t.mock.method(PurchaseShipment, 'find', () => wrapQuery([]));
  t.mock.method(PurchaseShipment, 'findOne', () => wrapQuery(null));

  t.mock.method(GoodsReceipt, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = {
        ...deepClonePreservingIds(d),
        _id: d._id || new mongoose.Types.ObjectId(),
        createdAt: new Date(),
      };
      store.goodsReceipts.set(String(saved._id), saved);
      return attachSave(store.goodsReceipts, saved);
    });
  });

  t.mock.method(PurchaseExpense, 'findOne', (filter: any) => {
    const hit = Array.from(store.expenses.values()).find((e) => matchesFilter(e, filter));
    return wrapQuery(hit ? attachSave(store.expenses, hit) : null);
  });

  t.mock.method(PurchaseExpense, 'find', (filter: any = {}) => {
    const list = Array.from(store.expenses.values())
      .filter((e) => matchesFilter(e, filter))
      .map((e) => attachSave(store.expenses, e));
    return wrapQuery(list);
  });

  t.mock.method(PurchaseExpense, 'findOneAndUpdate', (filter: any, update: any) => {
    const exp = store.expenses.get(String(filter._id));
    if (!exp) return wrapQuery(null);
    if (filter.allocatedToBatches === false && exp.allocatedToBatches) return wrapQuery(null);
    if (update.$set) Object.assign(exp, update.$set);
    store.expenses.set(String(exp._id), exp);
    return wrapQuery(attachSave(store.expenses, exp));
  });

  t.mock.method(PurchaseExpense, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = {
        ...deepClonePreservingIds(d),
        _id: d._id || new mongoose.Types.ObjectId(),
        allocatedToBatches: false,
        createdAt: new Date(),
      };
      store.expenses.set(String(saved._id), saved);
      return attachSave(store.expenses, saved);
    });
  });

  t.mock.method(SupplierPayment, 'findOne', (filter: any) => {
    const hit = Array.from(store.supplierPayments.values()).find((p) => matchesFilter(p, filter));
    return wrapQuery(hit ? attachSave(store.supplierPayments, hit) : null);
  });

  t.mock.method(SupplierPayment, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = {
        ...deepClonePreservingIds(d),
        _id: d._id || new mongoose.Types.ObjectId(),
        createdAt: new Date(),
      };
      store.supplierPayments.set(String(saved._id), saved);
      return attachSave(store.supplierPayments, saved);
    });
  });

  t.mock.method(SupplierReturn, 'findOne', (filter: any) => {
    const hit = Array.from(store.supplierReturns.values()).find((r) => matchesFilter(r, filter));
    return wrapQuery(hit ? attachSave(store.supplierReturns, hit) : null);
  });

  t.mock.method(SupplierReturn, 'findById', (id: string) => {
    const doc = store.supplierReturns.get(String(id));
    return wrapQuery(doc ? attachSave(store.supplierReturns, doc) : null);
  });

  t.mock.method(SupplierReturn, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = {
        ...deepClonePreservingIds(d),
        _id: d._id || new mongoose.Types.ObjectId(),
        createdAt: new Date(),
      };
      store.supplierReturns.set(String(saved._id), saved);
      return attachSave(store.supplierReturns, saved);
    });
  });

  t.mock.method(ConsignmentSettlement, 'findOne', (filter: any) => {
    const hit = Array.from(store.consignmentSettlements.values()).find((c) => matchesFilter(c, filter));
    return wrapQuery(hit ? attachSave(store.consignmentSettlements, hit) : null);
  });

  t.mock.method(ConsignmentSettlement, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = {
        ...deepClonePreservingIds(d),
        _id: d._id || new mongoose.Types.ObjectId(),
        createdAt: new Date(),
      };
      store.consignmentSettlements.set(String(saved._id), saved);
      return attachSave(store.consignmentSettlements, saved);
    });
  });

  t.mock.method(StockMovement, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = { ...deepClonePreservingIds(d), _id: new mongoose.Types.ObjectId(), createdAt: new Date() };
      store.stockMovements.push(saved);
      return attachSave(new Map(), saved);
    });
  });

  t.mock.method(AuditLog, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    for (const d of arr) store.audits.push(deepClonePreservingIds(d));
    return arr;
  });

  return store;
}

// ── 1. Wholesale Pricing, Margin vs Markup, Tax Classification & Custom Units

test('Wholesale purchase cost (discounts, GST basis, free scheme dilution), margin vs markup, and strict 0% GST verification', () => {
  // 10 billed @ ₹100 + 2 free = 12 total units, 10% discount, ₹50 flat discount, 12% exclusive GST
  // Gross = 100000 paise -> 10% (10000) + flat (5000) = 15000 discount -> net = 85000 -> GST 12% = 10200 -> totalPayable = 95200
  // Effective unit landed cost = 95200 / 12 = 7933 paise (₹79.33)
  const cost = computePurchaseLineCostPaise({
    ratePaise: 10000,
    billedQty: 10,
    freeQty: 2,
    discountPercent: 10,
    discountAmountPaise: 5000,
    gstPercent: 12,
    rateTaxBasis: 'exclusive',
  });
  assert.equal(cost.grossPaise, 100000);
  assert.equal(cost.discountPaise, 15000);
  assert.equal(cost.taxablePaise, 85000);
  assert.equal(cost.gstPaise, 10200);
  assert.equal(cost.totalPayablePaise, 95200);
  assert.equal(cost.totalUnitsReceived, 12);
  assert.equal(cost.effectiveUnitCostPaise, 7933);

  // Margin % vs Markup % clarity
  const profit = computeProfitMetricsPaise({ sellingPricePaise: 20000, landedCostPaise: 10000 });
  assert.equal(profit.grossProfitPaise, 10000);
  assert.equal(profit.profitMarginPercent, 50); // 100 / 200
  assert.equal(profit.markupPercent, 100); // 100 / 100

  // Custom unit conversion support
  assert.equal(normaliseQuantity(2, 'crate', 10, 'kg', [{ unit: 'crate', factorToBase: 25 }]), 50);

  // Tax verification gate: default unverified 0% GST MUST NOT pass billing readiness
  const unverified = evaluateProductBillingReadiness({
    name: 'Unverified SKU',
    code: 'U-1',
    baseStockUnit: 'kg',
    mrpPaise: 50000,
    approvedSellingRatePaise: 45000,
    gstRate: 0,
    taxClassificationStatus: 'unverified',
    taxVerified: false,
    hsnCode: '230990',
    stockQuantity: 10,
  });
  assert.equal(unverified.billingEligible, false);
  assert.ok(unverified.billingErrors.some((e) => e.code === 'TAX_CLASSIFICATION_UNVERIFIED'));

  // Explicitly verified exempt zero GST + HSN passes
  const exemptOk = evaluateProductBillingReadiness({
    name: 'Verified Exempt Feed',
    code: 'V-1',
    baseStockUnit: 'kg',
    mrpPaise: 50000,
    approvedSellingRatePaise: 45000,
    gstRate: 0,
    taxClassificationStatus: 'exempt',
    taxVerified: true,
    hsnCode: '230990',
    stockQuantity: 10,
  });
  assert.equal(exemptOk.billingEligible, true);
  assert.equal(exemptOk.sellableNow, true);
});

// ── 2. Complete Phase 2B Field-Level Staff Security Serializers ──────────────

test('Phase 2B serializers redact confidential costs, margins, allocations, deals, returns & suppliers for non-financial staff', () => {
  const sampleProduct = {
    _id: 'p1',
    name: 'CPF Feed',
    code: 'CPF-01',
    hsnCode: '230990',
    baseStockUnit: 'kg',
    mrp: 1500,
    mrpPaise: 150000,
    approvedSellingRate: 1200,
    approvedSellingRatePaise: 120000,
    purchaseRate: 900,
    purchaseRatePaise: 90000,
    landedCostPerUnit: 950,
    landedCostPerUnitPaise: 95000,
    preferredSupplierId: 'sup1',
    supplierIds: ['sup1'],
    gstRate: 0,
    taxClassificationStatus: 'exempt',
    taxVerified: true,
    stockQuantity: 10,
  };

  for (const role of [ROLES.BILLING_STAFF, ROLES.STOCK_STAFF, ROLES.SHOP_MANAGER]) {
    const pStaff = serializeProduct(sampleProduct, role);
    assert.equal(pStaff.purchaseRatePaise, undefined);
    assert.equal(pStaff.landedCostPerUnitPaise, undefined);
    assert.equal(pStaff.preferredSupplierId, undefined);
    assert.equal(pStaff.grossProfitPaise, undefined);
    assert.equal(pStaff.profitMarginPercent, undefined);
    assert.equal(pStaff.markupPercent, undefined);
    assert.equal(pStaff.approvedSellingRatePaise, 120000);

    const bStaff = serializeBatch(
      { batchNumber: 'B-1', availableQuantity: 5, unitCostPaise: 90000, allocatedExpensePaise: 5000, allocationMethod: 'by_value', supplierId: 'sup1' },
      role
    );
    assert.equal(bStaff.allocatedExpensePaise, undefined);
    assert.equal(bStaff.allocationMethod, undefined);
    assert.equal(bStaff.unitCostPaise, undefined);

    const mStaff = serializeStockMovement({ productId: 'p1', quantity: 5, type: 'IN', unitCostPaise: 90000 }, role);
    assert.equal(mStaff.unitCostPaise, undefined);

    const cStaff = serializeCompanyMaster({ name: 'CPF', paymentTermsDays: 30, supplierIds: ['s1'], notes: 'secret' }, role);
    assert.equal(cStaff.paymentTermsDays, undefined);
    assert.equal(cStaff.supplierIds, undefined);
    assert.equal(cStaff.notes, undefined);

    const dStaff = serializeCompanyDeal(
      { title: '10+2', dealType: 'promotional_scheme', rules: { buyQty: 10, freeQty: 2, discountPercent: 12, discountAmountPaise: 500, settlementTerms: '30d net' } },
      role
    );
    assert.equal(dStaff.rules.discountPercent, undefined);
    assert.equal(dStaff.rules.settlementTerms, undefined);
    assert.equal(dStaff.rules.buyQty, 10);

    const rStaff = serializeSupplierReturn(
      { returnNumber: 'SRET-1', creditNoteNumber: 'CN-1', totalCreditAmountPaise: 5000, items: [{ productId: 'p1', unitCostPaise: 1000, lineCreditPaise: 5000 }] },
      role
    );
    assert.equal(rStaff.totalCreditAmountPaise, undefined);
    assert.equal(rStaff.items[0].lineCreditPaise, undefined);

    const expStaff = serializePurchaseExpense({ category: 'truck_rent', amountPaise: 150000, referenceNumber: 'INV-9' }, role);
    assert.equal(expStaff.amountPaise, undefined);
    assert.equal(expStaff.category, 'truck_rent');

    const supStaff = serializeSupplier({ name: 'Dist', gstin: '36AAA', outstandingPayablePaise: 50000, bankDetails: { accountNumber: '123' } }, role);
    assert.equal(supStaff.outstandingPayablePaise, undefined);
    assert.equal(supStaff.bankDetails, undefined);

    const poStaff = serializePurchaseOrder({ poNumber: 'PO-1', totalExpectedAmountPaise: 100000, items: [{ productId: 'p1', ratePaise: 10000 }] }, role);
    assert.equal(poStaff.totalExpectedAmountPaise, undefined);
    assert.equal(poStaff.items[0].ratePaise, undefined);
  }

  // Owner & Finance Admin receive full margin/cost breakdowns
  const ownerProd = serializeProduct(sampleProduct, ROLES.OWNER);
  assert.equal(ownerProd.grossProfitPaise, 25000); // 120000 - 95000 landed
  assert.equal(ownerProd.profitMarginPercent, 20.83);
  assert.equal(ownerProd.markupPercent, 26.32);

  const finPo = serializePurchaseOrder({ poNumber: 'PO-1', totalExpectedAmountPaise: 100000, items: [{ productId: 'p1', ratePaise: 10000 }] }, ROLES.FINANCE_ADMIN);
  assert.equal(finPo.totalExpectedAmountPaise, 100000);
});

// ── 3. Full Owned Procurement Lifecycle (State Machine, Partial GRNs, Expenses, Payment & Ledger)

test('PO state machine, zero stock on DRAFT, partial GRNs with free/damaged/rejected/expiry, expense allocation & multi-PO payment', async (t) => {
  const store = createPhase2bHarness(t);

  const compId = new mongoose.Types.ObjectId();
  const supId = new mongoose.Types.ObjectId();
  const p1Id = new mongoose.Types.ObjectId();
  const p2Id = new mongoose.Types.ObjectId();

  store.companies.set(String(compId), { _id: compId, name: 'CPF India', isActive: true });
  store.suppliers.set(String(supId), {
    _id: supId,
    name: 'Krishna Agro Distributors',
    outstandingPayablePaise: 0,
    isActive: true,
  });
  store.products.set(String(p1Id), {
    _id: p1Id,
    name: 'Feed Pro',
    code: 'FP-1',
    baseStockUnit: 'kg',
    batchTracking: true,
    expiryTracking: true,
    stockQuantity: 0,
    isReturnable: true,
  });
  store.products.set(String(p2Id), {
    _id: p2Id,
    name: 'Mineral Plus',
    code: 'MP-1',
    baseStockUnit: 'kg',
    batchTracking: true,
    expiryTracking: false,
    stockQuantity: 0,
    isReturnable: true,
  });

  // 1. Create PO (starts in DRAFT, zero stock touched)
  const { purchaseOrder: po1, _idempotent: idemp1 } = await createPurchaseOrder({
    companyId: String(compId),
    supplierId: String(supId),
    purchaseType: 'owned',
    paymentType: 'credit',
    items: [
      { productId: String(p1Id), orderedQty: 10, freeQty: 2, rate: 100, gstPercent: 12, taxBasis: 'exclusive' },
      { productId: String(p2Id), orderedQty: 5, rate: 200, gstPercent: 0, taxBasis: 'inclusive' },
    ],
    idempotencyKey: 'po1-create',
    createdBy: 'owner_1',
  });
  assert.equal(idemp1, false);
  assert.equal(po1.status, 'DRAFT');
  assert.equal(store.products.get(String(p1Id)).stockQuantity, 0);
  assert.equal(store.batches.size, 0);

  // Blocked actions in DRAFT: cannot receive goods or skip straight to RECEIVED
  await assert.rejects(
    () =>
      receivePurchaseOrderGoods({
        purchaseOrderId: String(po1._id),
        items: [{ purchaseItemIndex: 0, acceptedQty: 5, expiryDate: '2028-01-01' }],
        receivedBy: 'stock_1',
      }),
    /must be approved/i
  );
  await assert.rejects(
    () => transitionPurchaseOrderStatus({ purchaseOrderId: String(po1._id), targetStatus: 'RECEIVED', updatedBy: 'owner_1' }),
    /Cannot transition/i
  );

  // Transition DRAFT -> APPROVED -> ORDERED -> DISPATCHED
  await transitionPurchaseOrderStatus({ purchaseOrderId: String(po1._id), targetStatus: 'APPROVED', updatedBy: 'owner_1' });
  await transitionPurchaseOrderStatus({ purchaseOrderId: String(po1._id), targetStatus: 'ORDERED', updatedBy: 'owner_1' });
  await transitionPurchaseOrderStatus({ purchaseOrderId: String(po1._id), targetStatus: 'DISPATCHED', updatedBy: 'owner_1' });

  // Expired batch inward MUST be rejected
  await assert.rejects(
    () =>
      receivePurchaseOrderGoods({
        purchaseOrderId: String(po1._id),
        items: [{ purchaseItemIndex: 0, acceptedQty: 2, batchNumber: 'EXP-OLD', expiryDate: '2020-01-01' }],
        receivedBy: 'stock_1',
      }),
    /expired/i
  );

  // Manufacture >= Expiry MUST be rejected
  await assert.rejects(
    () =>
      receivePurchaseOrderGoods({
        purchaseOrderId: String(po1._id),
        items: [
          {
            purchaseItemIndex: 0,
            acceptedQty: 2,
            batchNumber: 'BAD-DATES',
            manufactureDate: '2028-05-01',
            expiryDate: '2028-01-01',
          },
        ],
        receivedBy: 'stock_1',
      }),
    /expiryDate must be later than manufactureDate/i
  );

  // 2. Partial GRN #1: accept 6 + 1 free + 1 damaged + 1 rejected + 1 missing on p1; accept all 5 on p2
  const gr1 = await receivePurchaseOrderGoods({
    purchaseOrderId: String(po1._id),
    supplierInvoiceNumber: 'SUP-INV-100',
    items: [
      {
        purchaseItemIndex: 0,
        acceptedQty: 6,
        freeAcceptedQty: 1,
        damagedQty: 1,
        rejectedQty: 1,
        missingQty: 1,
        batchNumber: 'B-P1-A',
        manufactureDate: '2026-01-01',
        expiryDate: '2028-01-01',
      },
      {
        purchaseItemIndex: 1,
        acceptedQty: 5,
        batchNumber: 'B-P2-A',
      },
    ],
    idempotencyKey: 'gr1-key',
    receivedBy: 'stock_1',
  });
  assert.equal(gr1.updatedPO.status, 'PARTIALLY_RECEIVED');
  assert.equal(store.products.get(String(p1Id)).stockQuantity, 7); // 6 paid + 1 free only!
  assert.equal(store.products.get(String(p2Id)).stockQuantity, 5);
  const b1 = Array.from(store.batches.values()).find((b) => b.batchNumber === 'B-P1-A');
  assert.equal(b1.availableQuantity, 7);
  assert.equal(b1.freeQuantity, 1);
  assert.equal(b1.damagedQuantity, 1);
  assert.equal(b1.rejectedQuantity, 1);

  // Duplicate GRN idempotency replay leaves stock untouched
  const gr1Dup = await receivePurchaseOrderGoods({
    purchaseOrderId: String(po1._id),
    items: [{ purchaseItemIndex: 0, acceptedQty: 4, expiryDate: '2028-06-01' }],
    idempotencyKey: 'gr1-key',
    receivedBy: 'stock_1',
  });
  assert.equal(gr1Dup._idempotent, true);
  assert.equal(store.products.get(String(p1Id)).stockQuantity, 7);

  // Over-receipt blocked (only 4 ordered + 1 free left on p1)
  await assert.rejects(
    () =>
      receivePurchaseOrderGoods({
        purchaseOrderId: String(po1._id),
        items: [{ purchaseItemIndex: 0, acceptedQty: 5, batchNumber: 'B-OVER', expiryDate: '2028-06-01' }],
        receivedBy: 'stock_1',
      }),
    /exceeds remaining ordered quantity/i
  );

  // Partial GRN #2: receive remaining 4 ordered + 1 free -> status becomes RECEIVED
  const gr2 = await receivePurchaseOrderGoods({
    purchaseOrderId: String(po1._id),
    items: [
      {
        purchaseItemIndex: 0,
        acceptedQty: 4,
        freeAcceptedQty: 1,
        batchNumber: 'B-P1-B',
        manufactureDate: '2026-02-01',
        expiryDate: '2028-06-01',
      },
    ],
    idempotencyKey: 'gr2-key',
    receivedBy: 'stock_1',
  });
  assert.equal(gr2.updatedPO.status, 'RECEIVED');
  assert.equal(store.products.get(String(p1Id)).stockQuantity, 12); // 7 + 5 = 12

  // 3. Add truck_rent + labour expenses and allocate pro-rata by_value across received batches
  const exp1 = await addPurchaseOrderExpense({
    purchaseOrderId: String(po1._id),
    category: 'truck_rent',
    amount: 600,
    createdBy: 'fin_1',
  });
  const exp2 = await addPurchaseOrderExpense({
    purchaseOrderId: String(po1._id),
    category: 'labour',
    amount: 200,
    createdBy: 'fin_1',
  });
  assert.equal(exp1.expense.amountPaise, 60000);
  assert.equal(exp2.expense.amountPaise, 20000);

  const alloc = await allocatePurchaseOrderExpenses({
    purchaseOrderId: String(po1._id),
    allocationMethod: 'by_value',
    allocatedBy: 'fin_1',
  });
  assert.equal(alloc.totalExpensePaise, 80000);
  const totalAllocatedAcrossBatches = Array.from(store.batches.values()).reduce(
    (s, b) => s + (b.allocatedExpensePaise || 0),
    0
  );
  assert.equal(totalAllocatedAcrossBatches, 80000); // Exact zero-paise loss!

  // Duplicate allocation blocked cleanly (both automatic and explicit expenseIds)
  await assert.rejects(
    () => allocatePurchaseOrderExpenses({ purchaseOrderId: String(po1._id), allocatedBy: 'fin_1' }),
    /No unallocated purchase expenses found/i
  );
  await assert.rejects(
    () =>
      allocatePurchaseOrderExpenses({
        purchaseOrderId: String(po1._id),
        expenseIds: [String(exp1.expense._id)],
        allocatedBy: 'fin_1',
      }),
    /already been allocated/i
  );

  // Close PO
  await transitionPurchaseOrderStatus({ purchaseOrderId: String(po1._id), targetStatus: 'CLOSED', updatedBy: 'owner_1' });
  assert.equal(store.purchaseOrders.get(String(po1._id)).status, 'CLOSED');

  // 4. Multi-PO & FIFO Supplier Payment
  const { purchaseOrder: po2 } = await createPurchaseOrder({
    supplierId: String(supId),
    purchaseType: 'owned',
    paymentType: 'credit',
    items: [{ productId: String(p2Id), orderedQty: 5, rate: 200, gstPercent: 0 }],
    createdBy: 'owner_1',
  });
  await transitionPurchaseOrderStatus({ purchaseOrderId: String(po2._id), targetStatus: 'APPROVED', updatedBy: 'owner_1' });
  await receivePurchaseOrderGoods({
    purchaseOrderId: String(po2._id),
    items: [{ purchaseItemIndex: 0, acceptedQty: 5, batchNumber: 'B-P2-B' }],
    receivedBy: 'stock_1',
  });

  const beforeSupPayable = store.suppliers.get(String(supId)).outstandingPayablePaise;
  assert.ok(beforeSupPayable > 0);

  const payRes = await recordSupplierPayment({
    supplierId: String(supId),
    amount: 1200,
    method: 'Bank',
    poAllocations: [
      { purchaseOrderId: String(po1._id), amount: 700 },
      { purchaseOrderId: String(po2._id), amount: 500 },
    ],
    idempotencyKey: 'spay-split-1',
    createdBy: 'fin_1',
  });
  assert.equal(payRes.supplierPayment.amountPaise, 120000);
  assert.equal(payRes.supplierPayment.poAllocations.length, 2);
  assert.equal(store.purchaseOrders.get(String(po1._id)).paidAmountPaise, 70000);
  assert.equal(store.purchaseOrders.get(String(po2._id)).paidAmountPaise, 50000);
  assert.equal(store.suppliers.get(String(supId)).outstandingPayablePaise, beforeSupPayable - 120000);

  // Add and allocate expense by_quantity on PO #2 cleanly
  const expPo2 = await addPurchaseOrderExpense({
    purchaseOrderId: String(po2._id),
    category: 'unloading',
    amount: 100,
    createdBy: 'fin_1',
  });
  const allocPo2 = await allocatePurchaseOrderExpenses({
    purchaseOrderId: String(po2._id),
    allocationMethod: 'by_quantity',
    allocatedBy: 'fin_1',
  });
  assert.equal(allocPo2.totalExpensePaise, expPo2.expense.amountPaise);
  const bP2b = Array.from(store.batches.values()).find((b) => b.batchNumber === 'B-P2-B');
  assert.equal(bP2b.allocatedExpensePaise, 10000);
  assert.equal(bP2b.allocationMethod, 'by_quantity');

  // Auto FIFO supplier payment settlement across remaining PO balances
  const fifoPay = await recordSupplierPayment({
    supplierId: String(supId),
    amount: 800,
    method: 'UPI',
    autoAllocateFifo: true,
    idempotencyKey: 'spay-fifo-2',
    createdBy: 'fin_1',
  });
  assert.equal(fifoPay.supplierPayment.amountPaise, 80000);
  assert.ok(fifoPay.supplierPayment.poAllocations.length >= 1);
});

// ── 4. Consignment Lifecycle, Settlement & Supplier Returns ──────────────────

test('Consignment receipt adds zero immediate payable, tracks sold qty, settles <= sold, and handles damaged/expired/consignment returns', async (t) => {
  const store = createPhase2bHarness(t);

  const supId = new mongoose.Types.ObjectId();
  const consProdId = new mongoose.Types.ObjectId();
  const nonRetProdId = new mongoose.Types.ObjectId();

  store.suppliers.set(String(supId), {
    _id: supId,
    name: 'Consign Partner Co',
    outstandingPayablePaise: 50000, // Pre-existing ₹500 owned payable
    isActive: true,
  });
  store.products.set(String(consProdId), {
    _id: consProdId,
    name: 'Consign Mineral',
    code: 'CM-1',
    baseStockUnit: 'kg',
    batchTracking: true,
    expiryTracking: true,
    stockQuantity: 0,
    isReturnable: true,
    isActive: true,
  });
  store.products.set(String(nonRetProdId), {
    _id: nonRetProdId,
    name: 'Final Sale Probiotic',
    code: 'FSP-1',
    baseStockUnit: 'kg',
    batchTracking: true,
    stockQuantity: 10,
    isReturnable: false,
    isActive: true,
  });

  // 1. Consignment PO + GRN -> adds stock, ZERO supplier payable
  const { purchaseOrder: consPo } = await createPurchaseOrder({
    supplierId: String(supId),
    purchaseType: 'consignment',
    items: [{ productId: String(consProdId), orderedQty: 10, rate: 100 }],
    createdBy: 'owner_1',
  });
  await transitionPurchaseOrderStatus({ purchaseOrderId: String(consPo._id), targetStatus: 'APPROVED', updatedBy: 'owner_1' });
  await receivePurchaseOrderGoods({
    purchaseOrderId: String(consPo._id),
    items: [{ purchaseItemIndex: 0, acceptedQty: 10, damagedQty: 2, batchNumber: 'B-CONS-1', expiryDate: '2028-01-01' }],
    receivedBy: 'stock_1',
  });
  assert.equal(store.suppliers.get(String(supId)).outstandingPayablePaise, 50000); // Unchanged!
  assert.equal(store.products.get(String(consProdId)).stockQuantity, 10);

  const consBatch = Array.from(store.batches.values()).find((b) => b.batchNumber === 'B-CONS-1');
  assert.equal(consBatch.ownershipType, 'consignment');
  assert.equal(consBatch.damagedQuantity, 2);

  // 2. Deduct 4 kg via FEFO sale -> increments soldQuantity on consignment batch
  await mongoose.startSession().then((s) =>
    s.withTransaction(async () => {
      await deductStockFEFO({
        productId: String(consProdId),
        requestedQuantity: 4,
        referenceType: 'Invoice',
        referenceId: new mongoose.Types.ObjectId(),
        reason: 'sale_invoice',
        createdBy: 'staff_1',
        session: s as any,
      });
    })
  );
  assert.equal(store.batches.get(String(consBatch._id)).soldQuantity, 4);
  assert.equal(store.batches.get(String(consBatch._id)).availableQuantity, 6);

  // Over-settlement (> 4 sold) MUST fail
  await assert.rejects(
    () =>
      settleConsignmentStock({
        supplierId: String(supId),
        items: [{ batchId: String(consBatch._id), settleQty: 5 }],
        createdBy: 'fin_1',
      }),
    /remain unsettled/i
  );

  // Valid consignment settlement for 4 kg @ ₹100 = ₹400 payable
  const settle = await settleConsignmentStock({
    supplierId: String(supId),
    items: [{ batchId: String(consBatch._id), settleQty: 4, unitPayout: 100 }],
    recordImmediatePayment: false,
    createdBy: 'fin_1',
  });
  assert.equal(settle.settlement.totalSettledQty, 4);
  assert.equal(settle.settlement.totalPayablePaise, 40000);
  assert.equal(store.suppliers.get(String(supId)).outstandingPayablePaise, 90000); // ₹500 + ₹400!
  assert.equal(store.batches.get(String(consBatch._id)).settledQuantity, 4);

  // 3. Return 2 kg damaged-pool units -> decrements damagedQuantity WITHOUT subtracting sellable Product stock
  const dmgRet = await createSupplierReturn({
    supplierId: String(supId),
    reasonCategory: 'damaged',
    items: [
      {
        productId: String(consProdId),
        batchId: String(consBatch._id),
        quantity: 2,
        condition: 'damaged',
        stockPool: 'damaged',
      },
    ],
    createdBy: 'stock_1',
  });
  await approveAndExecuteSupplierReturn({
    returnId: String(dmgRet.supplierReturn._id),
    approvedBy: 'owner_1',
  });
  assert.equal(store.batches.get(String(consBatch._id)).damagedQuantity, 0);
  assert.equal(store.products.get(String(consProdId)).stockQuantity, 6); // Sellable stock intact!

  // 4. Return remaining 6 kg unsold consignment -> zero credit payable adjustment, clears consignment stock
  const consRet = await createSupplierReturn({
    supplierId: String(supId),
    reasonCategory: 'unsold_consignment',
    items: [
      {
        productId: String(consProdId),
        batchId: String(consBatch._id),
        quantity: 6,
        condition: 'consignment_unsold',
        stockPool: 'sellable',
      },
    ],
    createdBy: 'stock_1',
  });
  await approveAndExecuteSupplierReturn({
    returnId: String(consRet.supplierReturn._id),
    approvedBy: 'owner_1',
  });
  assert.equal(store.products.get(String(consProdId)).stockQuantity, 0);
  assert.equal(store.batches.get(String(consBatch._id)).returnedQuantity, 8);

  // 5. Owned return: non-returnable product blocked on unsold_returnable, owned return reduces payable cleanly
  const ownedBatchId = new mongoose.Types.ObjectId();
  store.batches.set(String(ownedBatchId), {
    _id: ownedBatchId,
    productId: nonRetProdId,
    supplierId: supId,
    ownershipType: 'owned',
    batchNumber: 'B-OWN-NR',
    availableQuantity: 10,
    quantity: 10,
    unitCostPaise: 5000,
    landedCostPaise: 5000,
    status: 'active',
  });
  await assert.rejects(
    () =>
      createSupplierReturn({
        supplierId: String(supId),
        reasonCategory: 'unsold_returnable',
        items: [{ productId: String(nonRetProdId), batchId: String(ownedBatchId), quantity: 2, condition: 'unsold_good' }],
        createdBy: 'stock_1',
      }),
    /non-returnable/i
  );

  // Returning expired owned batch works and creates payable credit note
  const ownedRet = await createSupplierReturn({
    supplierId: String(supId),
    reasonCategory: 'expired',
    items: [{ productId: String(nonRetProdId), batchId: String(ownedBatchId), quantity: 3, condition: 'expired' }],
    createdBy: 'stock_1',
  });
  const approvedOwned = await approveAndExecuteSupplierReturn({
    returnId: String(ownedRet.supplierReturn._id),
    creditNoteNumber: 'CN-2026-88',
    approvedBy: 'owner_1',
  });
  assert.equal(approvedOwned.supplierReturn.adjustedPayablePaise, 15000); // 3 * ₹50 = ₹150
  assert.equal(store.suppliers.get(String(supId)).outstandingPayablePaise, 75000); // 90000 - 15000
  assert.equal(store.products.get(String(nonRetProdId)).stockQuantity, 7);
});

// ── 5. Stock Adjustment Guards, Rollback & Reconciliation Summary ────────────

test('Inventory adjustments enforce non-negative bounds & atomic rollback, and reconciliation separates owned vs consignment', async (t) => {
  const store = createPhase2bHarness(t);

  const pId = new mongoose.Types.ObjectId();
  const bOwnedId = new mongoose.Types.ObjectId();
  const bConsId = new mongoose.Types.ObjectId();

  store.products.set(String(pId), {
    _id: pId,
    name: 'Sync Feed',
    code: 'SF-1',
    company: 'CPF',
    baseStockUnit: 'kg',
    batchTracking: true,
    stockQuantity: 15,
  });
  store.batches.set(String(bOwnedId), {
    _id: bOwnedId,
    productId: pId,
    ownershipType: 'owned',
    batchNumber: 'B-OWN',
    availableQuantity: 10,
    quantity: 10,
    status: 'active',
  });
  store.batches.set(String(bConsId), {
    _id: bConsId,
    productId: pId,
    ownershipType: 'consignment',
    batchNumber: 'B-CONS',
    availableQuantity: 5,
    quantity: 5,
    status: 'active',
  });

  // Negative batch write-off blocked cleanly
  await assert.rejects(
    () =>
      adjustBatchAndProductStock({
        productId: String(pId),
        batchId: String(bConsId),
        deltaQuantity: -6,
        reason: 'damage_writeoff',
        notes: 'Exceeds batch',
        createdBy: 'owner_1',
      }),
    /below zero/i
  );

  // Forced failure inside AuditLog.create rolls back batch & product stock atomically
  t.mock.method(AuditLog, 'create', async () => {
    throw new Error('SIMULATED_AUDIT_FAILURE');
  });
  await assert.rejects(
    () =>
      adjustBatchAndProductStock({
        productId: String(pId),
        batchId: String(bOwnedId),
        deltaQuantity: -2,
        reason: 'damage_writeoff',
        notes: 'Moisture damage',
        createdBy: 'owner_1',
      }),
    /SIMULATED_AUDIT_FAILURE/
  );
  assert.equal(store.products.get(String(pId)).stockQuantity, 15);
  assert.equal(store.batches.get(String(bOwnedId)).availableQuantity, 10);

  // Pure reconciliation separates owned vs consignment cleanly
  const summary = buildInventoryReconciliationSummary(
    [store.products.get(String(pId))],
    [store.batches.get(String(bOwnedId)), store.batches.get(String(bConsId))],
    [{ productId: pId, type: 'IN', quantity: 15 }]
  );
  assert.equal(summary.discrepancyCount, 0);
  assert.equal(summary.rows[0].ownedBatchQuantity, 10);
  assert.equal(summary.rows[0].consignmentBatchQuantity, 5);
});

// ── 6. HTTP RBAC Endpoint Enforcement Across Phase 2B Routes ─────────────────

test('Phase 2B HTTP endpoints deny staff roles (403) from confidential valuations, expenses, ledgers, settlements & approvals', async () => {
  const billingToken = signAccess({ id: '507f1f77bcf86cd799439031', role: ROLES.BILLING_STAFF, col: 'staff' });
  const stockToken = signAccess({ id: '507f1f77bcf86cd799439032', role: ROLES.STOCK_STAFF, col: 'staff' });
  const mgrToken = signAccess({ id: '507f1f77bcf86cd799439033', role: ROLES.SHOP_MANAGER, col: 'staff' });
  const farmerToken = signAccess({ id: '507f1f77bcf86cd799439034', role: ROLES.FARMER, col: 'user' });
  const fakeId = '507f1f77bcf86cd799439011';

  const deniedCases: Array<[string, string, string, string?]> = [
    [billingToken, 'GET', '/api/shop/inventory/valuation'],
    [stockToken, 'GET', '/api/shop/inventory/valuation'],
    [mgrToken, 'GET', '/api/shop/inventory/valuation'],
    [mgrToken, 'GET', `/api/purchase-orders/${fakeId}/expenses`],
    [stockToken, 'POST', `/api/purchase-orders/${fakeId}/expenses`, '{}'],
    [mgrToken, 'POST', `/api/purchase-orders/${fakeId}/expenses/allocate`, '{}'],
    [mgrToken, 'GET', `/api/suppliers/${fakeId}/ledger`],
    [mgrToken, 'POST', `/api/suppliers/${fakeId}/payments`, '{}'],
    [stockToken, 'POST', '/api/suppliers/consignments/settlements', '{}'],
    [mgrToken, 'POST', '/api/suppliers/consignments/settlements', '{}'],
    [billingToken, 'POST', `/api/suppliers/returns/${fakeId}/approve`, '{}'],
    [stockToken, 'POST', `/api/suppliers/returns/${fakeId}/approve`, '{}'],
    [mgrToken, 'GET', `/api/shop/company/${fakeId}/purchases`],
    [stockToken, 'POST', '/api/shop/company', '{}'],
    [farmerToken, 'GET', '/api/shop/inventory/batches'],
    [farmerToken, 'GET', '/api/purchase-orders'],
    [farmerToken, 'GET', '/api/suppliers'],
  ];

  for (const [token, method, path, body] of deniedCases) {
    const res = await fetch(baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body,
    });
    assert.equal(res.status, 403, `Expected 403 on ${method} ${path} (got ${res.status})`);
  }
});
