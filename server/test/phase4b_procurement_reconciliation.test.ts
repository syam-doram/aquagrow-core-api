import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import { ROLES } from '../constants/roles.js';
import { signAccess } from '../utils/auth.js';
import { Batch, Invoice, LedgerEntry, Payment, Product } from '../db.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { Supplier } from '../models/supplier.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { PurchaseShipment } from '../models/purchaseShipment.js';
import { SupplierPurchaseInvoice } from '../models/supplierPurchaseInvoice.js';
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

function createPhase4bHarness(t: any) {
  const store = {
    companies: new Map<string, any>(),
    suppliers: new Map<string, any>(),
    products: new Map<string, any>(),
    batches: new Map<string, any>(),
    purchaseOrders: new Map<string, any>(),
    goodsReceipts: new Map<string, any>(),
    supplierInvoices: new Map<string, any>(),
    invoices: new Map<string, any>(),
    farmers: new Map<string, any>(),
    purchaseExpenses: [] as any[],
    stockMovements: [] as any[],
    counters: new Map<string, number>(),
  };

  function deepClone(val: any): any {
    if (val == null || typeof val !== 'object') return val;
    if (val instanceof mongoose.Types.ObjectId) return new mongoose.Types.ObjectId(val.toString());
    if (val instanceof Date) return new Date(val.getTime());
    if (Array.isArray(val)) return val.map(deepClone);
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      if (typeof v === 'function') continue;
      out[k] = deepClone(v);
    }
    return out;
  }

  function attachSubdocMethods(arr: any[]) {
    const wrapped: any = arr.map((el) => ({ ...deepClone(el) }));
    wrapped.id = (idVal: any) => wrapped.find((el: any) => String(el._id) === String(idVal)) || null;
    return wrapped;
  }

  function wrapQuery(val: any) {
    const q: any = Promise.resolve(val);
    q.session = () => q;
    q.sort = () => q;
    q.skip = () => q;
    q.limit = () => q;
    q.select = () => q;
    q.lean = () => q;
    q.populate = (field?: string) => {
      const populateDoc = (doc: any) => {
        if (!doc) return;
        if ((!field || field === 'supplierId') && doc.supplierId && !(doc.supplierId as any).name) {
          const s = store.suppliers.get(String(doc.supplierId));
          if (s) doc.supplierId = deepClone(s);
        }
        if ((!field || field === 'companyId') && doc.companyId && !(doc.companyId as any).name) {
          const c = store.companies.get(String(doc.companyId));
          if (c) doc.companyId = deepClone(c);
        }
        if (field === 'items.productId' && Array.isArray(doc.items)) {
          for (const it of doc.items) {
            if (it.productId && !(it.productId as any).name) {
              const p = store.products.get(String(it.productId));
              if (p) it.productId = deepClone(p);
            }
          }
        }
      };
      if (Array.isArray(val)) val.forEach(populateDoc);
      else populateDoc(val);
      return q;
    };
    return q;
  }

  function attachSave(map: Map<string, any>, doc: any) {
    const cloned = deepClone(doc);
    if (Array.isArray(cloned.items)) {
      cloned.items = attachSubdocMethods(cloned.items);
    }
    return {
      ...cloned,
      toObject() {
        const { toObject: _t, save: _s, ...rest } = this;
        return deepClone(rest);
      },
      async save() {
        const { toObject: _t, save: _s, ...rest } = this;
        const plain = deepClone(rest);
        map.set(String(plain._id), plain);
        return this;
      },
    };
  }

  t.mock.method(mongoose, 'startSession', async () => ({
    async withTransaction(fn: () => Promise<any>) {
      return fn();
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

  t.mock.method(AuditLog, 'create', async (docs: any) => docs);

  // CompanyMaster mocks
  t.mock.method(CompanyMaster, 'find', (filter: any = {}) => {
    let list = Array.from(store.companies.values());
    if (filter.isActive !== undefined) list = list.filter((c) => (c.isActive !== false) === filter.isActive);
    return wrapQuery(list.map((c) => deepClone(c)));
  });
  t.mock.method(CompanyMaster, 'findById', (id: string) => {
    const c = store.companies.get(String(id));
    return wrapQuery(c ? attachSave(store.companies, c) : null);
  });

  // Supplier mocks
  t.mock.method(Supplier, 'find', (filter: any = {}) => {
    let list = Array.from(store.suppliers.values());
    if (filter.isActive !== undefined) list = list.filter((s) => (s.isActive !== false) === filter.isActive);
    return wrapQuery(list.map((s) => deepClone(s)));
  });
  t.mock.method(Supplier, 'findById', (id: string) => {
    const s = store.suppliers.get(String(id));
    return wrapQuery(s ? attachSave(store.suppliers, s) : null);
  });
  t.mock.method(Supplier, 'findByIdAndUpdate', (id: string, update: any) => {
    const s = store.suppliers.get(String(id));
    if (!s) return wrapQuery(null);
    if (update.$inc?.outstandingPayablePaise != null) {
      s.outstandingPayablePaise = (s.outstandingPayablePaise || 0) + update.$inc.outstandingPayablePaise;
    }
    store.suppliers.set(String(s._id), s);
    return wrapQuery(attachSave(store.suppliers, s));
  });

  // Product mocks
  t.mock.method(Product, 'find', (filter: any = {}) => {
    let list = Array.from(store.products.values());
    if (filter._id?.$in) {
      const ids = new Set(filter._id.$in.map(String));
      list = list.filter((p) => ids.has(String(p._id)));
    }
    if (filter.isActive !== undefined && typeof filter.isActive === 'boolean') {
      list = list.filter((p) => (p.isActive !== false) === filter.isActive);
    }
    return wrapQuery(list.map((p) => deepClone(p)));
  });
  t.mock.method(Product, 'findOne', (filter: any = {}) => {
    const hit = Array.from(store.products.values()).find((p) => p.code === filter.code);
    return wrapQuery(hit ? attachSave(store.products, hit) : null);
  });
  t.mock.method(Product, 'findById', (id: string) => {
    const p = store.products.get(String(id));
    return wrapQuery(p ? attachSave(store.products, p) : null);
  });
  t.mock.method(Product, 'create', async (data: any) => {
    const doc = { _id: new mongoose.Types.ObjectId(), ...deepClone(data), createdAt: new Date() };
    store.products.set(String(doc._id), doc);
    return attachSave(store.products, doc);
  });
  t.mock.method(Product, 'findOneAndUpdate', (filter: any, update: any) => {
    const p = store.products.get(String(filter._id));
    if (!p) return wrapQuery(null);
    if (update.$inc?.stockQuantity != null) {
      p.stockQuantity = Math.round(((p.stockQuantity || 0) + update.$inc.stockQuantity) * 1_000_000) / 1_000_000;
    }
    store.products.set(String(p._id), p);
    return wrapQuery(attachSave(store.products, p));
  });

  // Batch mocks
  t.mock.method(Batch, 'find', (filter: any = {}) => {
    let list = Array.from(store.batches.values());
    if (filter.goodsReceiptId?.$in) {
      const ids = new Set(filter.goodsReceiptId.$in.map(String));
      list = list.filter((b) => ids.has(String(b.goodsReceiptId)));
    }
    if (filter.productId) {
      list = list.filter((b) => String(b.productId) === String(filter.productId));
    }
    return wrapQuery(list.map((b) => deepClone(b)));
  });
  t.mock.method(Batch, 'findOne', (filter: any = {}) => {
    const hit = Array.from(store.batches.values()).find(
      (b) =>
        (!filter.productId || String(b.productId) === String(filter.productId)) &&
        (!filter.batchNumber || b.batchNumber === filter.batchNumber)
    );
    return wrapQuery(hit ? attachSave(store.batches, hit) : null);
  });
  t.mock.method(Batch, 'create', async (docs: any[]) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const saved = arr.map((d) => {
      const doc = { _id: new mongoose.Types.ObjectId(), ...deepClone(d), createdAt: new Date() };
      store.batches.set(String(doc._id), doc);
      return attachSave(store.batches, doc);
    });
    return Array.isArray(docs) ? saved : saved[0];
  });
  t.mock.method(Batch, 'countDocuments', async () => store.batches.size);
  t.mock.method(Batch, 'findOneAndUpdate', (filter: any, update: any) => {
    const b = store.batches.get(String(filter._id));
    if (!b) return wrapQuery(null);
    if (filter.availableQuantity?.$gte != null && (b.availableQuantity ?? 0) < filter.availableQuantity.$gte) {
      return wrapQuery(null);
    }
    if (update.$inc) {
      if (update.$inc.availableQuantity != null) {
        b.availableQuantity = Math.round(((b.availableQuantity || 0) + update.$inc.availableQuantity) * 1_000_000) / 1_000_000;
      }
      if (update.$inc.quantity != null) {
        b.quantity = Math.round(((b.quantity || 0) + update.$inc.quantity) * 1_000_000) / 1_000_000;
      }
      if (update.$inc.soldQuantity != null) {
        b.soldQuantity = Math.round(((b.soldQuantity || 0) + update.$inc.soldQuantity) * 1_000_000) / 1_000_000;
      }
    }
    store.batches.set(String(b._id), b);
    return wrapQuery(attachSave(store.batches, b));
  });

  // Invoice / Payment / Ledger / ShopFarmer mocks
  t.mock.method(Invoice, 'find', (filter: any = {}) => {
    let list = Array.from(store.invoices.values());
    if (filter.status?.$ne) list = list.filter((i) => i.status !== filter.status.$ne);
    return wrapQuery(list.map((i) => deepClone(i)));
  });
  t.mock.method(Invoice, 'findOne', (filter: any = {}) => {
    const hit = Array.from(store.invoices.values()).find((i) =>
      filter.idempotencyKey ? i.idempotencyKey === filter.idempotencyKey : false
    );
    return wrapQuery(hit ? attachSave(store.invoices, hit) : null);
  });
  t.mock.method(Invoice, 'create', async (docs: any[]) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const saved = arr.map((d) => {
      const doc = { _id: d._id || new mongoose.Types.ObjectId(), ...deepClone(d), createdAt: new Date() };
      store.invoices.set(String(doc._id), doc);
      return attachSave(store.invoices, doc);
    });
    return Array.isArray(docs) ? saved : saved[0];
  });
  t.mock.method(Payment, 'create', async (docs: any[]) => docs);
  t.mock.method(LedgerEntry, 'create', async (docs: any[]) => docs);
  t.mock.method(ShopFarmer, 'findById', (id: string) => {
    const f = store.farmers.get(String(id));
    return wrapQuery(f ? attachSave(store.farmers, f) : null);
  });
  t.mock.method(ShopFarmer, 'findOneAndUpdate', (filter: any, update: any) => {
    const f = store.farmers.get(String(filter._id));
    if (!f) return wrapQuery(null);
    if (update.$inc?.totalCreditPaise != null) {
      f.totalCreditPaise = (f.totalCreditPaise || 0) + update.$inc.totalCreditPaise;
    }
    store.farmers.set(String(f._id), f);
    return wrapQuery(attachSave(store.farmers, f));
  });

  // StockMovement
  t.mock.method(StockMovement, 'create', async (docs: any[]) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    for (const d of arr) store.stockMovements.push(deepClone(d));
    return arr;
  });

  // PurchaseOrder mocks
  t.mock.method(PurchaseOrder, 'create', async (docs: any[]) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const saved = arr.map((d) => {
      const itemsWithIds = (d.items || []).map((it: any) => ({
        _id: it._id || new mongoose.Types.ObjectId(),
        ...deepClone(it),
      }));
      const doc = {
        _id: new mongoose.Types.ObjectId(),
        ...deepClone(d),
        items: itemsWithIds,
        reconciliationStatus: d.reconciliationStatus || 'Pending',
        hasUnresolvedDiscrepancies: Boolean(d.hasUnresolvedDiscrepancies),
        createdAt: new Date(),
      };
      store.purchaseOrders.set(String(doc._id), doc);
      return attachSave(store.purchaseOrders, doc);
    });
    return Array.isArray(docs) ? saved : saved[0];
  });
  t.mock.method(PurchaseOrder, 'find', (filter: any = {}) => {
    let list = Array.from(store.purchaseOrders.values());
    if (filter.status?.$in) {
      const allowed = new Set(filter.status.$in);
      list = list.filter((po) => allowed.has(po.status));
    }
    if (filter.status?.$nin) {
      const banned = new Set(filter.status.$nin);
      list = list.filter((po) => !banned.has(po.status));
    }
    if (filter.supplierId) {
      list = list.filter((po) => String(po.supplierId) === String(filter.supplierId));
    }
    return wrapQuery(list.map((po) => deepClone(po)));
  });
  t.mock.method(PurchaseOrder, 'findById', (id: string) => {
    const po = store.purchaseOrders.get(String(id));
    return wrapQuery(po ? attachSave(store.purchaseOrders, po) : null);
  });

  // GoodsReceipt mocks
  t.mock.method(GoodsReceipt, 'create', async (docs: any[]) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const saved = arr.map((d) => {
      const doc = { _id: d._id || new mongoose.Types.ObjectId(), ...deepClone(d), createdAt: new Date() };
      store.goodsReceipts.set(String(doc._id), doc);
      return attachSave(store.goodsReceipts, doc);
    });
    return Array.isArray(docs) ? saved : saved[0];
  });
  t.mock.method(GoodsReceipt, 'find', (filter: any = {}) => {
    let list = Array.from(store.goodsReceipts.values());
    if (filter.purchaseOrderId?.$in) {
      const ids = new Set(filter.purchaseOrderId.$in.map(String));
      list = list.filter((g) => ids.has(String(g.purchaseOrderId)));
    }
    return wrapQuery(list.map((g) => deepClone(g)));
  });
  t.mock.method(GoodsReceipt, 'countDocuments', async () => store.goodsReceipts.size);

  // PurchaseExpense & PurchaseShipment
  t.mock.method(PurchaseExpense, 'find', () => wrapQuery(deepClone(store.purchaseExpenses)));
  t.mock.method(PurchaseShipment, 'find', () => wrapQuery([]));

  // SupplierPurchaseInvoice mocks
  t.mock.method(SupplierPurchaseInvoice, 'findOne', (filter: any = {}) => {
    const hit = Array.from(store.supplierInvoices.values()).find((inv) => {
      if (filter.idempotencyKey && inv.idempotencyKey !== filter.idempotencyKey) return false;
      if (filter.supplierId && String(inv.supplierId) !== String(filter.supplierId)) return false;
      if (filter.normalizedInvoiceNumber && inv.normalizedInvoiceNumber !== filter.normalizedInvoiceNumber) return false;
      if (filter.reviewStatus?.$ne && inv.reviewStatus === filter.reviewStatus.$ne) return false;
      return true;
    });
    return wrapQuery(hit ? attachSave(store.supplierInvoices, hit) : null);
  });
  t.mock.method(SupplierPurchaseInvoice, 'find', (filter: any = {}) => {
    let list = Array.from(store.supplierInvoices.values());
    if (filter.purchaseOrderId) {
      if (filter.purchaseOrderId.$in) {
        const ids = new Set(filter.purchaseOrderId.$in.map(String));
        list = list.filter((inv) => ids.has(String(inv.purchaseOrderId)));
      } else {
        list = list.filter((inv) => String(inv.purchaseOrderId) === String(filter.purchaseOrderId));
      }
    }
    if (filter.reviewStatus?.$in) {
      const allowed = new Set(filter.reviewStatus.$in);
      list = list.filter((inv) => allowed.has(inv.reviewStatus));
    } else if (filter.reviewStatus?.$ne) {
      list = list.filter((inv) => inv.reviewStatus !== filter.reviewStatus.$ne);
    } else if (typeof filter.reviewStatus === 'string') {
      list = list.filter((inv) => inv.reviewStatus === filter.reviewStatus);
    }
    return wrapQuery(list.map((inv) => deepClone(inv)));
  });
  t.mock.method(SupplierPurchaseInvoice, 'findById', (id: string) => {
    const inv = store.supplierInvoices.get(String(id));
    return wrapQuery(inv ? attachSave(store.supplierInvoices, inv) : null);
  });
  t.mock.method(SupplierPurchaseInvoice, 'countDocuments', (filter: any = {}) => {
    let list = Array.from(store.supplierInvoices.values());
    if (filter.purchaseOrderId) list = list.filter((i) => String(i.purchaseOrderId) === String(filter.purchaseOrderId));
    if (filter._id?.$ne) list = list.filter((i) => String(i._id) !== String(filter._id.$ne));
    if (filter.reviewStatus?.$in) {
      const set = new Set(filter.reviewStatus.$in);
      list = list.filter((i) => set.has(i.reviewStatus));
    } else if (typeof filter.reviewStatus === 'string') {
      list = list.filter((i) => i.reviewStatus === filter.reviewStatus);
    }
    return wrapQuery(list.length);
  });
  t.mock.method(SupplierPurchaseInvoice, 'create', async (docs: any[]) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const saved = arr.map((d) => {
      const itemsWithIds = (d.items || []).map((it: any) => ({
        _id: it._id || new mongoose.Types.ObjectId(),
        ...deepClone(it),
      }));
      const doc = {
        _id: new mongoose.Types.ObjectId(),
        ...deepClone(d),
        items: itemsWithIds,
        createdAt: new Date(),
      };
      store.supplierInvoices.set(String(doc._id), doc);
      return attachSave(store.supplierInvoices, doc);
    });
    return Array.isArray(docs) ? saved : saved[0];
  });

  // Seed initial CompanyMaster & Supplier
  const compId = new mongoose.Types.ObjectId();
  store.companies.set(String(compId), {
    _id: compId,
    name: 'Avanti Feeds',
    code: 'AVANTI',
    recordType: 'brand',
    isActive: true,
  });

  const supId = new mongoose.Types.ObjectId();
  store.suppliers.set(String(supId), {
    _id: supId,
    name: 'Sri Sai Agri Distributors',
    code: 'SUP-01',
    supplierType: 'distributor',
    companyIds: [compId],
    outstandingPayablePaise: 0,
    isActive: true,
  });

  const supOtherId = new mongoose.Types.ObjectId();
  store.suppliers.set(String(supOtherId), {
    _id: supOtherId,
    name: 'Godavari Aqua Distributors',
    code: 'SUP-02',
    supplierType: 'distributor',
    companyIds: [compId],
    outstandingPayablePaise: 0,
    isActive: true,
  });

  return { store, compId, supId, supOtherId };
}

test('Phase 4B E2E Procurement Flow: Master Catalog (0 stock, no mandatory pricing) -> PO -> Cascading Multi-Batch Invoice -> Duplicate Prevention -> Authorized GRN Sync', async (t) => {
  const { store, compId, supId, supOtherId } = createPhase4bHarness(t);

  const ownerToken = signAccess({ id: 'owner-1', role: ROLES.OWNER });
  const stockToken = signAccess({ id: 'staff-1', role: ROLES.STOCK_STAFF });
  const invAdminToken = signAccess({ id: 'inv-1', role: ROLES.INVENTORY_ADMIN });

  // 1. Admin creates Product Masters WITHOUT mandatory purchaseCost, MRP, batch, expiry or opening stock
  const p1Res = await fetch(`${baseUrl}/api/products`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      companyId: String(compId),
      category: 'Feed',
      name: 'Avanti Starter Plus',
      packageType: 'Bag',
      packSize: 25,
      unit: 'kg',
      baseStockUnit: 'kg',
      allowLooseSale: true,
    }),
  });
  assert.equal(p1Res.status, 201);
  const prod1: any = await p1Res.json();
  assert.equal(prod1.packageType, 'Bag');
  assert.equal(prod1.packSize, 25);
  assert.equal(prod1.stockQuantity, 0, 'Product master creation must never create stock');
  assert.equal(prod1.billingEligible, false);

  const p2Res = await fetch(`${baseUrl}/api/products`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      companyId: String(compId),
      category: 'Probiotic',
      name: 'BioClear Liquid',
      packageType: 'Bottle',
      packSize: 500,
      unit: 'ml',
      baseStockUnit: 'L',
      allowLooseSale: false,
    }),
  });
  assert.equal(p2Res.status, 201);
  const prod2: any = await p2Res.json();
  assert.equal(prod2.packageType, 'Bottle');
  assert.equal(prod2.baseUnitsPerPackage, 0.5);

  // Unexpected third product in catalog (not ordered in PO)
  const p3Res = await fetch(`${baseUrl}/api/products`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      companyId: String(compId),
      category: 'Mineral',
      name: 'AquaMin Boost',
      packageType: 'Box',
      packSize: 10,
      unit: 'kg',
      baseStockUnit: 'kg',
      mrp: 900,
      hsnCode: '230990',
      gstRate: 5,
    }),
  });
  assert.equal(p3Res.status, 201);
  const prod3: any = await p3Res.json();

  // Configure package-based MRP & selling rate later on prod1 (25 kg Bag -> ₹1,800 MRP, ₹1,600 selling = ₹64/kg)
  const storedP1 = store.products.get(String(prod1._id));
  storedP1.mrpPaise = 180000;
  storedP1.mrp = 1800;
  storedP1.approvedSellingRatePaise = 160000;
  storedP1.approvedSellingRate = 1600;
  storedP1.pricingBasis = 'per_package';
  storedP1.gstRate = 5;
  storedP1.rateTaxBasis = 'exclusive';

  // 2. Admin creates multi-product Purchase Order against registered supplier (pkgs & rate per package)
  const poRes = await fetch(`${baseUrl}/api/purchase-orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      supplierId: String(supId),
      companyId: String(compId),
      items: [
        {
          productId: String(prod1._id),
          orderedPackages: 10,
          ratePerPackage: 1200,
          gstPercent: 5,
          taxBasis: 'exclusive',
        },
        {
          productId: String(prod2._id),
          orderedPackages: 4,
          ratePerPackage: 400,
          gstPercent: 12,
          taxBasis: 'exclusive',
        },
      ],
    }),
  });
  assert.equal(poRes.status, 201);
  const po: any = await poRes.json();
  // Expected: (10*1200 * 1.05 = 12600) + (4*400 * 1.12 = 1792) = 14392 => 1439200 paise
  assert.equal(po.totalExpectedAmountPaise, 1439200);
  assert.equal(po.items[0].packageType, 'Bag');
  assert.equal(po.items[0].orderedPackages, 10);

  // Confirm PO (APPROVE -> ORDER)
  assert.equal((await fetch(`${baseUrl}/api/purchase-orders/${po._id}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } })).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/purchase-orders/${po._id}/order`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } })).status, 200);

  // 3. Staff checks pending POs filtered by supplier & checks financial confidentiality
  const pendingSup1 = await (await fetch(`${baseUrl}/api/shop/stock-inward/pending-pos?supplierId=${supId}`, {
    headers: { Authorization: `Bearer ${stockToken}` },
  })).json() as any[];
  assert.equal(pendingSup1.length, 1);
  assert.equal(pendingSup1[0].poNumber, po.poNumber);
  assert.equal(pendingSup1[0].totalExpectedAmountPaise, undefined, 'Non-financial staff must not see expected PO value');
  assert.equal(pendingSup1[0].items[0].ratePerPackagePaise, undefined, 'Non-financial staff must not see agreed rate/pkg');

  const pendingSup2 = await (await fetch(`${baseUrl}/api/shop/stock-inward/pending-pos?supplierId=${supOtherId}`, {
    headers: { Authorization: `Bearer ${stockToken}` },
  })).json() as any[];
  assert.equal(pendingSup2.length, 0, 'Other supplier must have 0 pending POs');

  // Verify existing RBAC rule preserved: stock_staff still denied GET /api/purchase-orders
  assert.equal((await fetch(`${baseUrl}/api/purchase-orders`, { headers: { Authorization: `Bearer ${stockToken}` } })).status, 403);

  // 4. Staff submits multi-product, multi-batch Supplier Invoice (2 batches of prod1: 6 + 4 = 10 Bags + 4 Bottles of prod2)
  const submitRes = await fetch(`${baseUrl}/api/shop/stock-inward/invoices`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stockToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      supplierId: String(supId),
      purchaseOrderId: po._id,
      invoiceNumber: 'INV-4B-001',
      invoiceDate: '2026-12-05',
      receivedDate: '2026-12-05',
      attachmentName: 'inv-4b-001.pdf',
      items: [
        {
          productId: String(prod1._id),
          receivedPackages: 6,
          batchNumber: 'BATCH-A1',
          expiryDate: '2027-06-30',
          printedMrpPerPackage: 1800,
          wholesaleRatePerPackage: 1200,
          gstPercent: 5,
          taxBasis: 'exclusive',
        },
        {
          productId: String(prod1._id),
          receivedPackages: 4,
          batchNumber: 'BATCH-A2',
          expiryDate: '2027-08-30',
          printedMrpPerPackage: 1800,
          wholesaleRatePerPackage: 1200,
          gstPercent: 5,
          taxBasis: 'exclusive',
        },
        {
          productId: String(prod2._id),
          receivedPackages: 4,
          batchNumber: 'BATCH-B1',
          expiryDate: '2027-05-01',
          wholesaleRatePerPackage: 400,
          gstPercent: 12,
          taxBasis: 'exclusive',
        },
      ],
    }),
  });
  assert.equal(submitRes.status, 201);
  const subInv: any = await submitRes.json();
  assert.equal(subInv.reconciliationStatus, 'Matched');
  assert.equal(subInv.reviewStatus, 'PENDING_REVIEW');
  assert.equal(subInv.wholesaleRatePerPackagePaise, undefined);
  assert.equal(subInv.items[0].wholesaleRatePerPackagePaise, undefined, 'Staff response hides rate fields');
  assert.equal(subInv.items[0].lineStatus, 'Matched', 'Multi-batch lines summing to ordered qty must show Matched');
  assert.equal(store.products.get(String(prod1._id)).stockQuantity, 0, 'Staff submission MUST NOT increase stock');
  assert.equal(store.batches.size, 0, 'Staff submission MUST NOT create batches');

  // 5. Prevent duplicate invoice submission (even with spacing/lowercase differences)
  const dupRes = await fetch(`${baseUrl}/api/shop/stock-inward/invoices`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stockToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      supplierId: String(supId),
      purchaseOrderId: po._id,
      invoiceNumber: ' inv-4b-001 ',
      invoiceDate: '2026-12-05',
      items: [{ productId: String(prod1._id), receivedPackages: 1, batchNumber: 'X1' }],
    }),
  });
  assert.equal(dupRes.status, 409);

  // 6. Authorized Admin posts GRN -> creates 3 batches, converts packages to base stock units, updates PO & payable
  const grnRes = await fetch(`${baseUrl}/api/shop/stock-inward/invoices/${subInv._id}/post-grn`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ notes: 'Verified clean match' }),
  });
  assert.equal(grnRes.status, 201);
  const grnBody: any = await grnRes.json();
  assert.equal(grnBody.invoice.reviewStatus, 'GRN_POSTED');
  assert.equal(grnBody.purchaseOrder.status, 'RECEIVED');
  assert.equal(grnBody.purchaseOrder.reconciliationStatus, 'Completed');
  assert.equal(store.products.get(String(prod1._id)).stockQuantity, 250, '10 Bags x 25 kg = 250 kg');
  assert.equal(store.products.get(String(prod2._id)).stockQuantity, 2, '4 Bottles x 500 ml = 2 L');
  assert.equal(store.batches.size, 3);
  assert.equal(store.suppliers.get(String(supId)).outstandingPayablePaise, 1439200);

  // Prevent duplicate GRN posting
  const dupGrnRes = await fetch(`${baseUrl}/api/shop/stock-inward/invoices/${subInv._id}/post-grn`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(dupGrnRes.status, 409);

  // 7. Confidential Wholesale Purchase Analysis check (financial allowed vs non-financial denied)
  const analysisRes = await fetch(`${baseUrl}/api/shop/reports/wholesale-analysis`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(analysisRes.status, 200);
  const analysis: any = await analysisRes.json();
  assert.equal(analysis.items.length, 2);
  const row1 = analysis.items.find((r: any) => String(r.productId) === String(prod1._id));
  assert.equal(row1.orderedPackages, 10);
  assert.equal(row1.actualReceivedPackages, 10);
  assert.equal(row1.pendingPackages, 0);
  assert.equal(row1.agreedRatePerPackagePaise, 120000);
  assert.equal(row1.actualRatePerPackagePaise, 120000);
  assert.equal(row1.landedCostPerUnitPaise, 5040); // ₹1200 * 1.05 / 25kg = ₹50.40/kg
  assert.ok(row1.projectedGrossProfitPaise > 0);
  assert.ok(row1.grossMarginPercent > 0);

  // Non-financial inventory_admin & stock_staff must get 403 on Wholesale Purchase Analysis
  assert.equal((await fetch(`${baseUrl}/api/shop/reports/wholesale-analysis`, { headers: { Authorization: `Bearer ${invAdminToken}` } })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/shop/reports/wholesale-analysis`, { headers: { Authorization: `Bearer ${stockToken}` } })).status, 403);
});

test('Phase 4B Partial Deliveries, Discrepancy Detection (Excess, Rate Mismatch, Unexpected Product), Resolution Gate & Premature Close Block', async (t) => {
  const { store, compId, supId } = createPhase4bHarness(t);
  const ownerToken = signAccess({ id: 'owner-2', role: ROLES.OWNER });
  const stockToken = signAccess({ id: 'staff-2', role: ROLES.STOCK_STAFF });

  // Seed products directly
  const pAId = new mongoose.Types.ObjectId();
  const pBId = new mongoose.Types.ObjectId();
  const pUnexpectedId = new mongoose.Types.ObjectId();
  store.products.set(String(pAId), {
    _id: pAId, name: 'Feed A', code: 'FA', company: 'Avanti Feeds', companyId: compId,
    category: 'Feed', packageType: 'Bag', packSize: 10, unit: 'kg', baseStockUnit: 'kg',
    mrp: 500, mrpPaise: 50000, gstRate: 5, rateTaxBasis: 'exclusive', hsnCode: '2309', stockQuantity: 0, isActive: true,
  });
  store.products.set(String(pBId), {
    _id: pBId, name: 'Mineral B', code: 'MB', company: 'Avanti Feeds', companyId: compId,
    category: 'Mineral', packageType: 'Can', packSize: 5, unit: 'L', baseStockUnit: 'L',
    mrp: 800, mrpPaise: 80000, gstRate: 12, rateTaxBasis: 'exclusive', hsnCode: '2309', stockQuantity: 0, isActive: true,
  });
  store.products.set(String(pUnexpectedId), {
    _id: pUnexpectedId, name: 'Bonus Sanitizer', code: 'BS', company: 'Avanti Feeds', companyId: compId,
    category: 'Disinfectant', packageType: 'Bottle', packSize: 1, unit: 'L', baseStockUnit: 'L',
    mrp: 300, mrpPaise: 30000, gstRate: 18, rateTaxBasis: 'exclusive', hsnCode: '3808', stockQuantity: 0, isActive: true,
  });

  // Create & Order PO: 10 Bags Feed A @ ₹400, 4 Cans Mineral B @ ₹600
  const po = await (await fetch(`${baseUrl}/api/purchase-orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      supplierId: String(supId),
      items: [
        { productId: String(pAId), orderedPackages: 10, ratePerPackage: 400, gstPercent: 5, taxBasis: 'exclusive' },
        { productId: String(pBId), orderedPackages: 4, ratePerPackage: 600, gstPercent: 12, taxBasis: 'exclusive' },
      ],
    }),
  })).json() as any;

  await fetch(`${baseUrl}/api/purchase-orders/${po._id}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } });
  await fetch(`${baseUrl}/api/purchase-orders/${po._id}/order`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } });

  // 1. Partial Delivery #1: 6 Bags Feed A matching price/tax
  const inv1 = await (await fetch(`${baseUrl}/api/shop/stock-inward/invoices`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stockToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      supplierId: String(supId),
      purchaseOrderId: po._id,
      invoiceNumber: 'PART-01',
      invoiceDate: '2026-12-05',
      items: [{
        productId: String(pAId), receivedPackages: 6, batchNumber: 'PA-1',
        printedMrpPerPackage: 500, wholesaleRatePerPackage: 400, gstPercent: 5, taxBasis: 'exclusive', hsnCode: '2309',
      }],
    }),
  })).json() as any;
  assert.equal(inv1.reconciliationStatus, 'Partially Received');
  assert.equal(inv1.missingProductsSummary.length, 2); // 4 of Feed A + 4 of Mineral B still remaining

  // Approve Partial Delivery GRN #1 -> PO stays open in PARTIALLY_RECEIVED
  const post1 = await (await fetch(`${baseUrl}/api/shop/stock-inward/invoices/${inv1._id}/post-grn`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}` },
  })).json() as any;
  assert.equal(post1.purchaseOrder.status, 'PARTIALLY_RECEIVED');
  assert.equal(store.products.get(String(pAId)).stockQuantity, 60);

  // Premature PO closure blocked while quantities remain pending
  const prematureClose = await fetch(`${baseUrl}/api/purchase-orders/${po._id}/close`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(prematureClose.status, 409);

  // 2. Delivery #2 with Discrepancies: 6 Bags Feed A (total 12 > 10 excess!), Rate ₹450 (!= 400), + Unexpected Product
  const inv2 = await (await fetch(`${baseUrl}/api/shop/stock-inward/invoices`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stockToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      supplierId: String(supId),
      purchaseOrderId: po._id,
      invoiceNumber: 'DISC-02',
      invoiceDate: '2026-12-05',
      items: [
        {
          productId: String(pAId), receivedPackages: 6, batchNumber: 'PA-2',
          printedMrpPerPackage: 500, wholesaleRatePerPackage: 450, gstPercent: 5, taxBasis: 'exclusive', hsnCode: '2309',
        },
        {
          productId: String(pUnexpectedId), receivedPackages: 2, batchNumber: 'UNEXP-1',
          printedMrpPerPackage: 300, wholesaleRatePerPackage: 200, gstPercent: 18, taxBasis: 'exclusive', hsnCode: '3808',
        },
      ],
    }),
  })).json() as any;
  assert.equal(inv2.reconciliationStatus, 'Discrepancy');
  assert.equal(inv2.reviewStatus, 'DISCREPANCY_REVIEW');
  assert.ok(inv2.items[0].discrepancyFlags.includes('EXCESS_RECEIPT'));
  assert.ok(inv2.items[0].discrepancyFlags.includes('RATE_MISMATCH'));
  assert.ok(inv2.items[1].isUnexpectedProduct);
  assert.ok(inv2.items[1].discrepancyFlags.includes('UNEXPECTED_PRODUCT'));

  // Original PO must NEVER be mutated
  const storedPoAfter = store.purchaseOrders.get(po._id);
  assert.equal(storedPoAfter.items[0].orderedPackages, 10);
  assert.equal(storedPoAfter.items[0].ratePerPackagePaise, 40000);

  // Direct GRN post blocked before documented Admin discrepancy resolution
  const unresGrn = await fetch(`${baseUrl}/api/shop/stock-inward/invoices/${inv2._id}/post-grn`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(unresGrn.status, 409);

  // Owner formally resolves discrepancies (accept 4 remaining Feed A @ ₹450, accept 2 unexpected Bottle @ ₹200)
  const resRes = await fetch(`${baseUrl}/api/shop/stock-inward/invoices/${inv2._id}/resolve`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      adminResolutionNotes: 'Accepted 4 remaining bags at revised ₹450 rate; added unexpected promo bottles',
      resolutions: [
        {
          lineId: inv2.items[0]._id,
          resolutionAction: 'ACCEPT_UP_TO_PO',
          approvedPackages: 4,
          approvedRatePerPackage: 450,
          resolutionNote: 'Approved 4 remaining ordered bags; returning 2 excess',
        },
        {
          lineId: inv2.items[1]._id,
          resolutionAction: 'ADD_TO_GRN',
          approvedPackages: 2,
          approvedRatePerPackage: 200,
          resolutionNote: 'Included unexpected sanitizer bottles',
        },
      ],
    }),
  });
  assert.equal(resRes.status, 200);
  const resolvedInv2: any = await resRes.json();
  assert.equal(resolvedInv2.reviewStatus, 'RESOLVED_READY_TO_POST');

  // Now post resolved GRN #2 -> Feed A becomes (6+4)*10 = 100 kg, Unexpected Bottle becomes 2*1 = 2 L
  const post2 = await fetch(`${baseUrl}/api/shop/stock-inward/invoices/${inv2._id}/post-grn`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(post2.status, 201);
  assert.equal(store.products.get(String(pAId)).stockQuantity, 100);
  assert.equal(store.products.get(String(pUnexpectedId)).stockQuantity, 2);

  // Original PO ordered qty & agreed rate remain intact in database
  assert.equal(store.purchaseOrders.get(po._id).items[0].orderedPackages, 10);
  assert.equal(store.purchaseOrders.get(po._id).items[0].ratePerPackagePaise, 40000);
});

test('Phase 4B Step 1 Verification: Package-default & Loose Billing, Tax-Basis MRP Comparison, Attachment Security & Realized Profit Analysis', async (t) => {
  const { store, compId, supId } = createPhase4bHarness(t);
  const ownerToken = signAccess({ id: 'owner-s1', role: ROLES.OWNER });
  const stockToken = signAccess({ id: 'stock-s1', role: ROLES.STOCK_STAFF });
  const billingToken = signAccess({ id: 'bill-s1', role: ROLES.BILLING_STAFF });

  // 1. Dynamic CPF-12 style product: 10 kg Bag, MRP 1748, Sell 130/bag (or 1300/bag) -> NOT falsely flagged SELLING_RATE_EXCEEDS_MRP
  const cpfRes = await fetch(`${baseUrl}/api/products`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      companyId: String(compId),
      category: 'Mineral',
      code: 'DYN-KMAX',
      name: 'Dynamic K-Max Bag',
      packageType: 'Bag',
      packSize: 10,
      unit: 'kg',
      baseStockUnit: 'kg',
      hsnCode: '31059090',
      gstRate: 9,
      gstInclusive: true,
      mrp: 1748,
      purchaseRate: 983,
      approvedSellingRate: 130,
      taxClassificationStatus: 'taxable',
      taxVerified: true,
    }),
  });
  assert.equal(cpfRes.status, 201);
  const cpfProd: any = await cpfRes.json();
  assert.equal(cpfProd.pricingBasis, 'per_package');
  assert.equal(cpfProd.adminReviewFlags.includes('SELLING_RATE_EXCEEDS_MRP'), false);

  // 2. GST-exclusive selling rate whose GST-inclusive equivalent exceeds MRP MUST be rejected cleanly
  const taxMismatchRes = await fetch(`${baseUrl}/api/products`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      companyId: String(compId),
      category: 'Feed',
      code: 'TAX-EX-1',
      name: 'Exclusive GST Exceed Test',
      packageType: 'Bag',
      packSize: 10,
      unit: 'kg',
      baseStockUnit: 'kg',
      hsnCode: '2309',
      gstRate: 18,
      gstInclusive: false,
      mrp: 1000,
    }),
  });
  assert.equal(taxMismatchRes.status, 201);
  const taxProd: any = await taxMismatchRes.json();

  const approveExceedsRes = await fetch(`${baseUrl}/api/products/${taxProd._id}/selling-price`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      approvedSellingRate: 900, // 900 + 18% GST = ₹1,062 > ₹1,000 MRP!
      mrp: 1000,
      gstRate: 18,
      gstInclusive: false,
      hsnCode: '2309',
      taxClassificationStatus: 'taxable',
      taxVerified: true,
    }),
  });
  assert.equal(approveExceedsRes.status, 400);
  const approveExceedsErr: any = await approveExceedsRes.json();
  assert.equal(approveExceedsErr.code, 'SELLING_RATE_EXCEEDS_MRP');

  // 3. Create 2 products for PO -> Inward -> Billing -> Realized Profit:
  //    (a) Loose-allowed 10 kg Bag: MRP ₹1,600/Bag, Sell ₹1,400/Bag (₹140/kg, ₹0.14/g)
  //    (b) Sealed 500 ml Bottle: MRP ₹600/Bottle, Sell ₹500/Bottle (allowLooseSale: false)
  const looseBag = await (await fetch(`${baseUrl}/api/products`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      companyId: String(compId),
      category: 'Feed',
      name: 'GrowFeed Loose 10kg',
      packageType: 'Bag',
      packSize: 10,
      unit: 'kg',
      baseStockUnit: 'kg',
      allowLooseSale: true,
      hsnCode: '2309',
      gstRate: 0,
      taxClassificationStatus: 'exempt',
      taxVerified: true,
      mrp: 1600,
      approvedSellingRate: 1400,
    }),
  })).json() as any;

  const sealedBottle = await (await fetch(`${baseUrl}/api/products`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      companyId: String(compId),
      category: 'Medicine',
      name: 'VitaDrop Sealed 500ml',
      packageType: 'Bottle',
      packSize: 500,
      unit: 'ml',
      baseStockUnit: 'L',
      allowLooseSale: false,
      hsnCode: '3004',
      gstRate: 12,
      gstInclusive: true,
      mrp: 600,
      approvedSellingRate: 500,
    }),
  })).json() as any;

  const po = await (await fetch(`${baseUrl}/api/purchase-orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      supplierId: String(supId),
      items: [
        { productId: String(looseBag._id), orderedPackages: 5, ratePerPackage: 1000, gstPercent: 0, taxBasis: 'inclusive' },
        { productId: String(sealedBottle._id), orderedPackages: 4, ratePerPackage: 300, gstPercent: 0, taxBasis: 'inclusive' },
      ],
    }),
  })).json() as any;
  await fetch(`${baseUrl}/api/purchase-orders/${po._id}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } });
  await fetch(`${baseUrl}/api/purchase-orders/${po._id}/order`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } });

  // 4. Reject unsafe attachment URLs (javascript:, data:image/svg+xml, file://)
  for (const badUrl of ['javascript:alert(1)', 'file:///etc/passwd', 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=']) {
    const badAttachRes = await fetch(`${baseUrl}/api/shop/stock-inward/invoices`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stockToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        supplierId: String(supId),
        purchaseOrderId: po._id,
        invoiceNumber: `BAD-${Math.random()}`,
        invoiceDate: '2026-12-05',
        attachmentUrl: badUrl,
        items: [{ productId: String(looseBag._id), receivedPackages: 1, batchNumber: 'B-BAD' }],
      }),
    });
    assert.equal(badAttachRes.status, 400, `Unsafe attachment ${badUrl} must return 400`);
  }

  // Valid PDF data URI accepted by backend and redacted from non-financial staff GET responses
  const validPdfDataUri = 'data:application/pdf;base64,JVBERi0xLjQK';
  const goodInwardRes = await fetch(`${baseUrl}/api/shop/stock-inward/invoices`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stockToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      supplierId: String(supId),
      purchaseOrderId: po._id,
      invoiceNumber: 'INV-S1-001',
      invoiceDate: '2026-12-05',
      receivedDate: '2026-12-05',
      attachmentUrl: validPdfDataUri,
      attachmentName: 'supplier-bill.pdf',
      items: [
        {
          productId: String(looseBag._id),
          receivedPackages: 5,
          batchNumber: 'GF-B1',
          expiryDate: '2027-09-30',
          printedMrpPerPackage: 1600,
          wholesaleRatePerPackage: 1000,
          gstPercent: 0,
          taxBasis: 'inclusive',
          hsnCode: '2309',
        },
        {
          productId: String(sealedBottle._id),
          receivedPackages: 4,
          batchNumber: 'VD-B1',
          expiryDate: '2027-08-31',
          printedMrpPerPackage: 600,
          wholesaleRatePerPackage: 300,
          gstPercent: 0,
          taxBasis: 'inclusive',
          hsnCode: '3004',
        },
      ],
    }),
  });
  assert.equal(goodInwardRes.status, 201);
  const goodInward: any = await goodInwardRes.json();
  assert.equal(goodInward.attachmentUrl, undefined, 'Non-financial staff must not retrieve raw confidential attachmentUrl');
  assert.equal(goodInward.hasAttachment, true);

  // Admin can view attachment & post GRN
  const adminInvView = await (await fetch(`${baseUrl}/api/shop/stock-inward/invoices/${goodInward._id}`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  })).json() as any;
  assert.equal(adminInvView.attachmentUrl, validPdfDataUri);

  assert.equal((await fetch(`${baseUrl}/api/shop/stock-inward/invoices/${goodInward._id}/post-grn`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}` },
  })).status, 201);

  // 5. Sealed package blocks loose unit ('ml') while package billing ('Bottle') succeeds
  const sealedBlockRes = await fetch(`${baseUrl}/api/shop/sales`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${billingToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      customerType: 'walk_in',
      billingMode: 'cash',
      walkInCustomer: { name: 'Test Walkin' },
      items: [{ productId: String(sealedBottle._id), quantity: 250, unit: 'ml' }],
      payment: { method: 'Cash' },
      idempotencyKey: 's1-sealed-block',
    }),
  });
  assert.equal(sealedBlockRes.status, 422);

  // Default package billing (2 Bag @ ₹1400 = ₹2800 + 2 Bottle @ ₹500 = ₹1000) + loose sale (5 kg @ ₹140 = ₹700)
  const saleRes = await fetch(`${baseUrl}/api/shop/sales`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${billingToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      customerType: 'walk_in',
      billingMode: 'cash',
      walkInCustomer: { name: 'Package & Loose Buyer' },
      items: [
        { productId: String(looseBag._id), quantity: 2, unit: 'Bag' },
        { productId: String(looseBag._id), quantity: 5, unit: 'kg' },
        { productId: String(sealedBottle._id), quantity: 2, unit: 'Bottle' },
      ],
      payment: { method: 'Cash' },
      idempotencyKey: 's1-pkg-and-loose',
    }),
  });
  assert.equal(saleRes.status, 201);
  const postedSale: any = await saleRes.json();
  // 2 * 1400 + 5 * 140 + 2 * 500 = 2800 + 700 + 1000 = ₹4,500 => 450000 paise
  assert.equal(postedSale.totalAmountPaise, 450000);
  // Billing staff MUST NOT see cost/profit
  assert.equal(postedSale.grossProfitPaise, undefined);
  assert.equal(postedSale.costOfGoodsPaise, undefined);

  // 6. Wholesale Purchase Analysis reports receivedDate, invoiceNumber, expectedProfitPaise & realizedProfitPaise
  const reportRes = await fetch(`${baseUrl}/api/shop/reports/wholesale-analysis`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(reportRes.status, 200);
  const reportJson: any = await reportRes.json();
  const bagRow = reportJson.items.find((r: any) => String(r.productId) === String(looseBag._id));
  assert.ok(bagRow);
  assert.equal(bagRow.invoiceNumber, 'INV-S1-001');
  assert.ok(bagRow.receivedDate);
  // Ordered 5 Bags @ 1000 = 5000; expected selling = 5 * 1400 = 7000 -> expectedProfit = ₹2,000 (200000 paise)
  assert.equal(bagRow.expectedProfitPaise, 200000);
  // Sold 2.5 Bags (25 kg): revenue = ₹3,500, COGS = ₹2,500 -> realizedProfit = ₹1,000 (100000 paise)!
  assert.equal(bagRow.soldBaseQty, 25);
  assert.equal(bagRow.realizedProfitPaise, 100000);
});
