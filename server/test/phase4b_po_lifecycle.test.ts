import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import { ROLES } from '../constants/roles.js';
import { signAccess } from '../utils/auth.js';
import { Batch, Product } from '../db.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { Supplier } from '../models/supplier.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { PurchaseShipment } from '../models/purchaseShipment.js';
import { SupplierPurchaseInvoice } from '../models/supplierPurchaseInvoice.js';
import { StockMovement } from '../models/stockMovement.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { AuditLog } from '../utils/auditLog.js';
import { PO_CANCELLATION_REASONS } from '../services/procurementService.js';
import { serializePurchaseOrder } from '../utils/serializer.js';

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

function createLifecycleHarness(t: any) {
  const store = {
    companies: new Map<string, any>(),
    suppliers: new Map<string, any>(),
    products: new Map<string, any>(),
    batches: new Map<string, any>(),
    purchaseOrders: new Map<string, any>(),
    goodsReceipts: new Map<string, any>(),
    supplierInvoices: new Map<string, any>(),
    supplierPayments: new Map<string, any>(),
    purchaseExpenses: new Map<string, any>(),
    shipments: new Map<string, any>(),
    stockMovements: [] as any[],
    auditLogs: [] as any[],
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
    if (Array.isArray(cloned.items)) cloned.items = attachSubdocMethods(cloned.items);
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

  t.mock.method(AuditLog, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    for (const d of arr) {
      store.auditLogs.push({
        _id: new mongoose.Types.ObjectId(),
        ...deepClone(d),
        createdAt: new Date(),
      });
    }
    return arr;
  });

  t.mock.method(AuditLog, 'find', (filter: any = {}) => {
    let list = [...store.auditLogs];
    if (filter.collection) list = list.filter((a) => a.collection === filter.collection);
    if (filter.documentId) list = list.filter((a) => String(a.documentId) === String(filter.documentId));
    return wrapQuery(list.reverse().map((a) => deepClone(a)));
  });

  // CompanyMaster / Supplier / Product mocks
  t.mock.method(CompanyMaster, 'findById', (id: string) => {
    const c = store.companies.get(String(id));
    return wrapQuery(c ? attachSave(store.companies, c) : null);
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

  t.mock.method(Product, 'find', (filter: any = {}) => {
    let list = Array.from(store.products.values());
    if (filter._id?.$in) {
      const ids = new Set(filter._id.$in.map(String));
      list = list.filter((p) => ids.has(String(p._id)));
    }
    return wrapQuery(list.map((p) => deepClone(p)));
  });
  t.mock.method(Product, 'findById', (id: string) => {
    const p = store.products.get(String(id));
    return wrapQuery(p ? attachSave(store.products, p) : null);
  });
  t.mock.method(Product, 'findOneAndUpdate', (filter: any, update: any) => {
    const p = store.products.get(String(filter._id));
    if (!p) return wrapQuery(null);
    if (update.$inc?.stockQuantity != null) {
      p.stockQuantity = (p.stockQuantity || 0) + update.$inc.stockQuantity;
    }
    store.products.set(String(p._id), p);
    return wrapQuery(attachSave(store.products, p));
  });

  // Batch & StockMovement mocks
  t.mock.method(Batch, 'find', () => wrapQuery(Array.from(store.batches.values()).map(deepClone)));
  t.mock.method(Batch, 'findOne', () => wrapQuery(null));
  t.mock.method(Batch, 'create', async (docs: any[]) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    return arr.map((d) => {
      const doc = { _id: new mongoose.Types.ObjectId(), ...deepClone(d), createdAt: new Date() };
      store.batches.set(String(doc._id), doc);
      return attachSave(store.batches, doc);
    });
  });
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
  t.mock.method(PurchaseOrder, 'findOne', (filter: any = {}) => {
    const hit = Array.from(store.purchaseOrders.values()).find((po) =>
      filter.idempotencyKey ? po.idempotencyKey === filter.idempotencyKey : false
    );
    return wrapQuery(hit ? attachSave(store.purchaseOrders, hit) : null);
  });
  t.mock.method(PurchaseOrder, 'find', (filter: any = {}) => {
    let list = Array.from(store.purchaseOrders.values());
    if (filter.status?.$in) {
      const allowed = new Set(filter.status.$in);
      list = list.filter((po) => allowed.has(po.status));
    } else if (filter.status?.$nin) {
      const banned = new Set(filter.status.$nin);
      list = list.filter((po) => !banned.has(po.status));
    } else if (typeof filter.status === 'string') {
      list = list.filter((po) => po.status === filter.status);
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
  t.mock.method(GoodsReceipt, 'find', (filter: any = {}) => {
    let list = Array.from(store.goodsReceipts.values());
    if (filter.purchaseOrderId?.$in) {
      const ids = new Set(filter.purchaseOrderId.$in.map(String));
      list = list.filter((g) => ids.has(String(g.purchaseOrderId)));
    } else if (filter.purchaseOrderId) {
      list = list.filter((g) => String(g.purchaseOrderId) === String(filter.purchaseOrderId));
    }
    return wrapQuery(list.map(deepClone));
  });
  t.mock.method(GoodsReceipt, 'countDocuments', (filter: any = {}) => {
    const count = Array.from(store.goodsReceipts.values()).filter(
      (g) => !filter.purchaseOrderId || String(g.purchaseOrderId) === String(filter.purchaseOrderId)
    ).length;
    return wrapQuery(count);
  });
  t.mock.method(GoodsReceipt, 'create', async (docs: any[]) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    return arr.map((d) => {
      const doc = { _id: d._id || new mongoose.Types.ObjectId(), ...deepClone(d), createdAt: new Date() };
      store.goodsReceipts.set(String(doc._id), doc);
      return attachSave(store.goodsReceipts, doc);
    });
  });

  // SupplierPurchaseInvoice mocks
  t.mock.method(SupplierPurchaseInvoice, 'find', (filter: any = {}) => {
    let list = Array.from(store.supplierInvoices.values());
    if (filter.purchaseOrderId?.$in) {
      const ids = new Set(filter.purchaseOrderId.$in.map(String));
      list = list.filter((i) => ids.has(String(i.purchaseOrderId)));
    } else if (filter.purchaseOrderId) {
      list = list.filter((i) => String(i.purchaseOrderId) === String(filter.purchaseOrderId));
    }
    if (filter.reviewStatus?.$in) {
      const allowed = new Set(filter.reviewStatus.$in);
      list = list.filter((i) => allowed.has(i.reviewStatus));
    } else if (filter.reviewStatus?.$ne) {
      list = list.filter((i) => i.reviewStatus !== filter.reviewStatus.$ne);
    }
    return wrapQuery(list.map(deepClone));
  });
  t.mock.method(SupplierPurchaseInvoice, 'countDocuments', (filter: any = {}) => {
    let list = Array.from(store.supplierInvoices.values());
    if (filter.purchaseOrderId) {
      list = list.filter((i) => String(i.purchaseOrderId) === String(filter.purchaseOrderId));
    }
    if (filter.reviewStatus?.$in) {
      const allowed = new Set(filter.reviewStatus.$in);
      list = list.filter((i) => allowed.has(i.reviewStatus));
    } else if (filter.reviewStatus?.$ne) {
      list = list.filter((i) => i.reviewStatus !== filter.reviewStatus.$ne);
    } else if (typeof filter.reviewStatus === 'string') {
      list = list.filter((i) => i.reviewStatus === filter.reviewStatus);
    }
    return wrapQuery(list.length);
  });

  // SupplierPayment & PurchaseExpense & PurchaseShipment mocks
  t.mock.method(SupplierPayment, 'countDocuments', (filter: any = {}) => {
    let list = Array.from(store.supplierPayments.values());
    if (filter.$or) {
      list = list.filter((sp) =>
        filter.$or.some((cond: any) => {
          if (cond.purchaseOrderId) return String(sp.purchaseOrderId) === String(cond.purchaseOrderId);
          if (cond['poAllocations.purchaseOrderId']) {
            return (sp.poAllocations || []).some(
              (a: any) => String(a.purchaseOrderId) === String(cond['poAllocations.purchaseOrderId'])
            );
          }
          return false;
        })
      );
    }
    return wrapQuery(list.length);
  });
  t.mock.method(PurchaseExpense, 'find', (filter: any = {}) => {
    let list = Array.from(store.purchaseExpenses.values());
    if (filter.purchaseOrderId?.$in) {
      const ids = new Set(filter.purchaseOrderId.$in.map(String));
      list = list.filter((e) => ids.has(String(e.purchaseOrderId)));
    } else if (filter.purchaseOrderId) {
      list = list.filter((e) => String(e.purchaseOrderId) === String(filter.purchaseOrderId));
    }
    return wrapQuery(list.map(deepClone));
  });
  t.mock.method(PurchaseExpense, 'countDocuments', (filter: any = {}) => {
    const count = Array.from(store.purchaseExpenses.values()).filter(
      (e) => !filter.purchaseOrderId || String(e.purchaseOrderId) === String(filter.purchaseOrderId)
    ).length;
    return wrapQuery(count);
  });
  t.mock.method(PurchaseShipment, 'find', (filter: any = {}) => {
    let list = Array.from(store.shipments.values());
    if (filter.purchaseOrderId?.$in) {
      const ids = new Set(filter.purchaseOrderId.$in.map(String));
      list = list.filter((s) => ids.has(String(s.purchaseOrderId)));
    } else if (filter.purchaseOrderId) {
      list = list.filter((s) => String(s.purchaseOrderId) === String(filter.purchaseOrderId));
    }
    return wrapQuery(list.map(deepClone));
  });

  const compId = new mongoose.Types.ObjectId();
  const supId = new mongoose.Types.ObjectId();
  const p1Id = new mongoose.Types.ObjectId();
  const p2Id = new mongoose.Types.ObjectId();

  store.companies.set(String(compId), { _id: compId, name: 'CPF India', code: 'CPF', isActive: true });
  store.suppliers.set(String(supId), {
    _id: supId,
    name: 'Godavari Feeds',
    code: 'SUP-01',
    isActive: true,
    outstandingPayablePaise: 0,
    paymentTermsDays: 30,
  });
  store.products.set(String(p1Id), {
    _id: p1Id,
    name: 'CPF Starter Feed',
    code: 'CPF-01',
    company: 'CPF India',
    companyId: compId,
    category: 'Feed',
    packageType: 'Bag',
    packSize: 25,
    unit: 'kg',
    baseStockUnit: 'kg',
    stockQuantity: 0,
    gstRate: 0,
    rateTaxBasis: 'inclusive',
    purchaseRate: 980,
    purchaseRatePaise: 98000,
    mrp: 1500,
    mrpPaise: 150000,
    isActive: true,
  });
  store.products.set(String(p2Id), {
    _id: p2Id,
    name: 'K-MAX Mineral',
    code: 'CPF-12',
    company: 'CPF India',
    companyId: compId,
    category: 'Mineral',
    packageType: 'Bag',
    packSize: 10,
    unit: 'kg',
    baseStockUnit: 'kg',
    stockQuantity: 0,
    gstRate: 5,
    rateTaxBasis: 'exclusive',
    purchaseRate: 620,
    purchaseRatePaise: 62000,
    mrp: 900,
    mrpPaise: 90000,
    isActive: true,
  });

  return { store, compId, supId, p1Id, p2Id };
}

test('PO Cancellation enforces mandatory reason, blocks posted GRNs & unreversed financials, preserves legacy orders, and excludes from pending POs', async (t) => {
  const { store, compId, supId, p1Id, p2Id } = createLifecycleHarness(t);
  const ownerToken = signAccess({ id: '507f1f77bcf86cd799439011', role: ROLES.OWNER, col: 'admin' });
  const stockToken = signAccess({ id: '507f1f77bcf86cd799439032', role: ROLES.STOCK_STAFF, col: 'staff' });

  // Create DRAFT PO #1
  const createRes = await fetch(`${baseUrl}/api/purchase-orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      companyId: String(compId),
      supplierId: String(supId),
      idempotencyKey: 'lifecycle-po-1',
      items: [
        { productId: String(p1Id), orderedPackages: 10, ratePerPackage: 900, gstPercent: 0, taxBasis: 'inclusive' },
      ],
    }),
  });
  assert.equal(createRes.status, 201);
  const po1: any = await createRes.json();

  // Duplicate submission with identical idempotencyKey must NOT create a second PO
  const dupRes = await fetch(`${baseUrl}/api/purchase-orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      companyId: String(compId),
      supplierId: String(supId),
      idempotencyKey: 'lifecycle-po-1',
      items: [
        { productId: String(p1Id), orderedPackages: 99, ratePerPackage: 900, gstPercent: 0, taxBasis: 'inclusive' },
      ],
    }),
  });
  assert.equal(dupRes.status, 200);
  const dupBody: any = await dupRes.json();
  assert.equal(dupBody._id, po1._id);
  assert.equal(store.purchaseOrders.size, 1);

  // Stock staff cannot cancel POs (403)
  const staffCancel = await fetch(`${baseUrl}/api/purchase-orders/${po1._id}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${stockToken}` },
    body: JSON.stringify({ cancellationReason: 'Duplicate Order' }),
  });
  assert.equal(staffCancel.status, 403);

  // Missing reason rejected (400)
  const noReason = await fetch(`${baseUrl}/api/purchase-orders/${po1._id}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({}),
  });
  assert.equal(noReason.status, 400);

  // Invalid non-enum reason rejected (400)
  const badReason = await fetch(`${baseUrl}/api/purchase-orders/${po1._id}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ cancellationReason: 'Random custom reason' }),
  });
  assert.equal(badReason.status, 400);

  // "Other" without explanation rejected (400)
  const otherNoExpl = await fetch(`${baseUrl}/api/purchase-orders/${po1._id}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ cancellationReason: 'Other', cancellationExplanation: '   ' }),
  });
  assert.equal(otherNoExpl.status, 400);

  // Block cancellation when PO has an unreversed PurchaseExpense
  const expId = new mongoose.Types.ObjectId();
  store.purchaseExpenses.set(String(expId), {
    _id: expId,
    purchaseOrderId: new mongoose.Types.ObjectId(po1._id),
    category: 'freight',
    amountPaise: 250000,
    amount: 2500,
  });
  const cancelWithExp = await fetch(`${baseUrl}/api/purchase-orders/${po1._id}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ cancellationReason: 'Order No Longer Required' }),
  });
  assert.equal(cancelWithExp.status, 409);
  const expErr: any = await cancelWithExp.json();
  assert.equal(expErr.code, 'PO_HAS_FINANCIAL_TRANSACTIONS');
  store.purchaseExpenses.clear();

  // Block cancellation when PO has an unreversed SupplierPayment
  const payId = new mongoose.Types.ObjectId();
  store.supplierPayments.set(String(payId), {
    _id: payId,
    purchaseOrderId: new mongoose.Types.ObjectId(po1._id),
    supplierId: supId,
    amountPaise: 100000,
  });
  const cancelWithPay = await fetch(`${baseUrl}/api/purchase-orders/${po1._id}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ cancellationReason: 'Duplicate Order' }),
  });
  assert.equal(cancelWithPay.status, 409);
  store.supplierPayments.clear();

  // Block cancellation when PO has posted GRN
  const grId = new mongoose.Types.ObjectId();
  store.goodsReceipts.set(String(grId), {
    _id: grId,
    purchaseOrderId: new mongoose.Types.ObjectId(po1._id),
    receiptNumber: 'GR-TEST-001',
    items: [],
  });
  const cancelWithGrn = await fetch(`${baseUrl}/api/purchase-orders/${po1._id}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ cancellationReason: 'Duplicate Order' }),
  });
  assert.equal(cancelWithGrn.status, 409);
  const grnErr: any = await cancelWithGrn.json();
  assert.equal(grnErr.code, 'PO_HAS_POSTED_GRN');
  store.goodsReceipts.clear();

  // Valid cancellation with "Other" + explanation succeeds and records metadata + audit log
  assert.equal(PO_CANCELLATION_REASONS.length, 7);
  const validCancel = await fetch(`${baseUrl}/api/purchase-orders/${po1._id}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      cancellationReason: 'Other',
      cancellationExplanation: 'Supplier revising wholesale rate slab next week',
    }),
  });
  assert.equal(validCancel.status, 200);
  const cancelledBody: any = await validCancel.json();
  assert.equal(cancelledBody.po.status, 'CANCELLED');
  assert.equal(cancelledBody.po.cancellationReason, 'Other');
  assert.equal(cancelledBody.po.cancellationExplanation, 'Supplier revising wholesale rate slab next week');
  assert.equal(cancelledBody.po.cancelledBy, '507f1f77bcf86cd799439011');
  assert.ok(cancelledBody.po.cancelledAt);
  assert.equal(cancelledBody.po.reconciliationStatus, 'Not Applicable');
  assert.equal(cancelledBody.po.items[0].pendingPackages, 0);

  // Audit log recorded PO_CANCELLED
  const cancelAudit = store.auditLogs.find((a) => a.action === 'PO_CANCELLED' && String(a.documentId) === po1._id);
  assert.ok(cancelAudit);
  assert.equal(cancelAudit.metadata.cancellationReason, 'Other');

  // Re-cancelling is blocked (409 PO_ALREADY_CANCELLED)
  const reCancel = await fetch(`${baseUrl}/api/purchase-orders/${po1._id}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ cancellationReason: 'Duplicate Order' }),
  });
  assert.equal(reCancel.status, 409);

  // Cancelled PO does NOT appear in Staff pending PO selection, pending deliveries, or purchase reports
  const staffPending: any[] = await (
    await fetch(`${baseUrl}/api/stock-inward/pending-pos?supplierId=${supId}`, {
      headers: { Authorization: `Bearer ${stockToken}` },
    })
  ).json() as any[];
  assert.equal(staffPending.some((p) => p._id === po1._id), false);

  const pendDeliv: any[] = await (
    await fetch(`${baseUrl}/api/purchase-orders/pending-deliveries`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    })
  ).json() as any[];
  assert.equal(pendDeliv.some((p) => p._id === po1._id), false);

  const reportPurch: any = await (
    await fetch(`${baseUrl}/api/shop/reports/purchases`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    })
  ).json();
  assert.equal(reportPurch.totalPOs, 0);

  // Logistics, expenses & GRN receipts are blocked for cancelled POs
  const logBlocked = await fetch(`${baseUrl}/api/purchase-orders/${po1._id}/logistics`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ ownership: 'hired', vehicleNumber: 'AP39X1111' }),
  });
  assert.equal(logBlocked.status, 409);

  const expBlocked = await fetch(`${baseUrl}/api/purchase-orders/${po1._id}/expenses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ category: 'transport', amount: 500 }),
  });
  assert.equal(expBlocked.status, 409);

  const receiveBlocked = await fetch(`${baseUrl}/api/purchase-orders/${po1._id}/receive`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ items: [{ productId: String(p1Id), acceptedQty: 1 }] }),
  });
  assert.equal(receiveBlocked.status, 400);

  // Legacy cancelled PO without cancellationReason preserves missing reason cleanly & normalizes Not Applicable + 0 pending
  const legacySerialized = serializePurchaseOrder({
    _id: new mongoose.Types.ObjectId(),
    poNumber: 'PO-LEGACY-001',
    status: 'cancelled',
    reconciliationStatus: 'Pending',
    items: [{ productId: p2Id, orderedPackages: 5, receivedPackages: 0 }],
  }, ROLES.OWNER);
  assert.equal(legacySerialized.cancellationReason, undefined);
  assert.equal(legacySerialized.reconciliationStatus, 'Not Applicable');
  assert.equal(legacySerialized.items[0].pendingPackages, 0);
});

test('Cancelled PO Reorder, Approved/Partially Received PO Clone, Draft Editing & Rate Comparison preserve zero stock/payable side effects', async (t) => {
  const { store, compId, supId, p1Id, p2Id } = createLifecycleHarness(t);
  const ownerToken = signAccess({ id: '507f1f77bcf86cd799439011', role: ROLES.OWNER, col: 'admin' });
  const invToken = signAccess({ id: '507f1f77bcf86cd799439012', role: ROLES.INVENTORY_ADMIN, col: 'admin' });

  // 1. Create a DRAFT PO, test Draft Editing (modify supplier/qty/rates/GST/discounts + add/remove product)
  const draftRes = await fetch(`${baseUrl}/api/purchase-orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      companyId: String(compId),
      supplierId: String(supId),
      items: [
        { productId: String(p1Id), orderedPackages: 10, ratePerPackage: 900, gstPercent: 0, discountPercent: 5, taxBasis: 'inclusive' },
      ],
    }),
  });
  assert.equal(draftRes.status, 201);
  const draftPo: any = await draftRes.json();
  const originalPoNumber = draftPo.poNumber;

  // Non-financial inventory_admin cannot inject rates when editing draft (403)
  const invRateFail = await fetch(`${baseUrl}/api/purchase-orders/${draftPo._id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${invToken}` },
    body: JSON.stringify({
      items: [{ productId: String(p1Id), orderedPackages: 12, ratePerPackage: 100 }],
    }),
  });
  assert.equal(invRateFail.status, 403);

  // Authorized Admin edits Draft PO cleanly (keeps PO number, replaces line list, recalculates totals)
  const editDraftRes = await fetch(`${baseUrl}/api/purchase-orders/${draftPo._id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      notes: 'Updated draft quantities and rates',
      orderDiscountPercent: 2,
      items: [
        { productId: String(p1Id), orderedPackages: 12, freeQty: 1, ratePerPackage: 920, gstPercent: 0, discountPercent: 5, taxBasis: 'inclusive' },
        { productId: String(p2Id), orderedPackages: 8, ratePerPackage: 600, gstPercent: 5, discountPercent: 0, taxBasis: 'exclusive' },
      ],
    }),
  });
  assert.equal(editDraftRes.status, 200);
  const editedDraft: any = await editDraftRes.json();
  assert.equal(editedDraft.poNumber, originalPoNumber);
  assert.equal(editedDraft.status, 'DRAFT');
  assert.equal(editedDraft.items.length, 2);
  assert.equal(editedDraft.items[0].orderedPackages, 12);
  assert.equal(editedDraft.items[1].productName, 'K-MAX Mineral');
  assert.ok(store.auditLogs.some((a) => a.action === 'PO_DRAFT_UPDATE' && String(a.documentId) === draftPo._id));

  // Cancel this PO so we can test Reorder
  const cancelRes = await fetch(`${baseUrl}/api/purchase-orders/${draftPo._id}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ cancellationReason: 'Incorrect Purchase Rates' }),
  });
  assert.equal(cancelRes.status, 200);

  // Reorder prefill on cancelled PO succeeds; Clone prefill on cancelled PO blocked (409)
  const badCloneOnCancelled = await fetch(`${baseUrl}/api/purchase-orders/${draftPo._id}/copy-draft?mode=clone`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(badCloneOnCancelled.status, 409);

  const reorderPrefillRes = await fetch(`${baseUrl}/api/purchase-orders/${draftPo._id}/copy-draft?mode=reorder`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(reorderPrefillRes.status, 200);
  const reorderPrefill: any = await reorderPrefillRes.json();
  assert.equal(reorderPrefill.sourcePoNumber, originalPoNumber);
  assert.equal(reorderPrefill.items.length, 2);
  assert.equal(reorderPrefill.items[0].orderedPackages, 12);
  assert.equal(reorderPrefill.items[0].previousRatePerPackage, 920);
  assert.equal(reorderPrefill.items[0].currentMasterPurchaseRate, 980);

  // Non-financial inventory_admin copy-draft redacts rate fields
  const invReorderPrefill: any = await (
    await fetch(`${baseUrl}/api/purchase-orders/${draftPo._id}/copy-draft?mode=reorder`, {
      headers: { Authorization: `Bearer ${invToken}` },
    })
  ).json();
  assert.equal(invReorderPrefill.redactedFinancials, true);
  assert.equal(invReorderPrefill.items[0].previousRatePerPackage, undefined);
  assert.equal(invReorderPrefill.items[0].currentMasterPurchaseRate, undefined);

  // Save Reordered Draft PO (remove 1 item, modify qty & rate) -> unique new PO number + source reference
  const saveReorderRes = await fetch(`${baseUrl}/api/purchase-orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      companyId: reorderPrefill.companyId,
      supplierId: reorderPrefill.supplierId,
      sourcePoId: draftPo._id,
      sourceAction: 'reorder',
      idempotencyKey: 'reorder-save-1',
      items: [
        { productId: String(p1Id), orderedPackages: 15, ratePerPackage: 950, gstPercent: 0, taxBasis: 'inclusive' },
      ],
    }),
  });
  assert.equal(saveReorderRes.status, 201);
  const reorderedPo: any = await saveReorderRes.json();
  assert.notEqual(reorderedPo.poNumber, originalPoNumber);
  assert.equal(reorderedPo.status, 'DRAFT');
  assert.equal(reorderedPo.sourcePoId, draftPo._id);
  assert.equal(reorderedPo.sourcePoNumber, originalPoNumber);
  assert.equal(reorderedPo.sourceAction, 'reorder');
  // Original cancelled PO unchanged
  assert.equal(store.purchaseOrders.get(draftPo._id).status, 'CANCELLED');
  assert.equal(store.purchaseOrders.get(draftPo._id).items.length, 2);

  // 2. Approve reordered PO, receive partial quantity (simulate PARTIALLY_RECEIVED + paidAmount + batch + GRN), and test Clone Order!
  const approveRes = await fetch(`${baseUrl}/api/purchase-orders/${reorderedPo._id}/approve`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(approveRes.status, 200);

  // Approved PO cannot structurally edit draft items/quantities anymore (409 PO_NOT_EDITABLE)
  const blockedEditApproved = await fetch(`${baseUrl}/api/purchase-orders/${reorderedPo._id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      items: [{ productId: String(p1Id), orderedPackages: 99, ratePerPackage: 500 }],
    }),
  });
  assert.equal(blockedEditApproved.status, 409);

  // Simulate partial receipt, batch metadata, invoice #, paidAmount, and Discrepancy on stored PO before cloning
  const storedApproved = store.purchaseOrders.get(reorderedPo._id);
  storedApproved.status = 'PARTIALLY_RECEIVED';
  storedApproved.reconciliationStatus = 'Discrepancy';
  storedApproved.supplierInvoiceNumber = 'OLD-INV-999';
  storedApproved.paidAmountPaise = 500000;
  storedApproved.paidAmount = 5000;
  storedApproved.totalReceivedAmountPaise = 500000;
  storedApproved.items[0].receivedPackages = 5;
  storedApproved.items[0].receivedQty = 5;
  storedApproved.items[0].batchNumber = 'OLD-B-101';
  storedApproved.items[0].expiryDate = new Date('2027-08-01');
  store.purchaseOrders.set(reorderedPo._id, storedApproved);

  // Clone prefill on partially received PO:
  // - Copies ORIGINAL orderedPackages (15), NOT receivedPackages (5)
  // - Exposes previous agreed rate (950) alongside live Product Master purchase rate (980)
  // - Does NOT copy batchNumber, expiryDate, supplierInvoiceNumber, paidAmount, reconciliationStatus
  const clonePrefillRes = await fetch(`${baseUrl}/api/purchase-orders/${reorderedPo._id}/copy-draft?mode=clone`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(clonePrefillRes.status, 200);
  const clonePrefill: any = await clonePrefillRes.json();
  assert.equal(clonePrefill.sourcePoNumber, reorderedPo.poNumber);
  assert.equal(clonePrefill.items[0].orderedPackages, 15);
  assert.equal(clonePrefill.items[0].previousRatePerPackage, 950);
  assert.equal(clonePrefill.items[0].currentMasterPurchaseRate, 980);
  assert.equal(clonePrefill.items[0].batchNumber, undefined);
  assert.equal(clonePrefill.items[0].expiryDate, undefined);

  // Save Cloned Draft PO choosing new Master rate 980
  const saveCloneRes = await fetch(`${baseUrl}/api/purchase-orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      companyId: clonePrefill.companyId,
      supplierId: clonePrefill.supplierId,
      sourcePoId: reorderedPo._id,
      sourceAction: 'clone',
      idempotencyKey: 'clone-save-1',
      items: [
        {
          productId: String(p1Id),
          orderedPackages: clonePrefill.items[0].orderedPackages,
          ratePerPackage: clonePrefill.items[0].currentMasterPurchaseRate,
          batchNumber: 'SHOULD-BE-STRIPPED',
          expiryDate: '2029-01-01',
          gstPercent: 0,
          taxBasis: 'inclusive',
        },
      ],
    }),
  });
  assert.equal(saveCloneRes.status, 201);
  const clonedPo: any = await saveCloneRes.json();
  assert.notEqual(clonedPo.poNumber, reorderedPo.poNumber);
  assert.equal(clonedPo.status, 'DRAFT');
  assert.equal(clonedPo.reconciliationStatus, 'Pending');
  assert.equal(clonedPo.paidAmountPaise, 0);
  assert.equal(clonedPo.totalReceivedAmountPaise, 0);
  assert.equal(clonedPo.supplierInvoiceNumber, undefined);
  assert.equal(clonedPo.sourcePoId, reorderedPo._id);
  assert.equal(clonedPo.sourcePoNumber, reorderedPo.poNumber);
  assert.equal(clonedPo.sourceAction, 'clone');
  assert.equal(clonedPo.items[0].orderedPackages, 15);
  assert.equal(clonedPo.items[0].receivedPackages, 0);
  assert.equal(clonedPo.items[0].batchNumber, undefined);
  assert.equal(clonedPo.items[0].expiryDate, undefined);

  // Reorder + Clone + Draft Edit NEVER increased inventory, batches, movements, GRNs, or supplier payable!
  assert.equal(store.products.get(String(p1Id)).stockQuantity, 0);
  assert.equal(store.products.get(String(p2Id)).stockQuantity, 0);
  assert.equal(store.batches.size, 0);
  assert.equal(store.stockMovements.length, 0);
  assert.equal(store.goodsReceipts.size, 0);
  assert.equal(store.suppliers.get(String(supId)).outstandingPayablePaise, 0);
  assert.ok(store.auditLogs.some((a) => a.action === 'PO_REORDER' && String(a.documentId) === reorderedPo._id));
  assert.ok(store.auditLogs.some((a) => a.action === 'PO_CLONE' && String(a.documentId) === clonedPo._id));
});

test('Phase 4B UAT: PO Print payload exposes Order/Received Dates, Vehicle Details, GRNs, Expenses & Totals with RBAC gating', async (t) => {
  const { store, supId, compId, p1Id } = createLifecycleHarness(t);
  t.mock.method(CompanyMaster, 'findOne', () => {
    const q: any = Promise.resolve({ _id: compId, name: 'Kakatiya Aqua Needs', recordType: 'shop_entity', isActive: true });
    q.sort = () => q;
    q.lean = () => q;
    return q;
  });

  const ownerToken = signAccess({ id: 'owner-print-1', role: ROLES.SUPER_ADMIN, tokenVersion: 0 });
  const invToken = signAccess({ id: 'inv-print-1', role: ROLES.INVENTORY_ADMIN, tokenVersion: 0 });

  const poId = new mongoose.Types.ObjectId();
  const orderDate = new Date('2026-11-14T00:00:00.000Z');
  const grDate = new Date('2026-12-07T14:02:52.000Z');
  store.purchaseOrders.set(String(poId), {
    _id: poId,
    poNumber: 'PO-20261207-0002',
    companyId: compId,
    supplierId: supId,
    supplierName: 'Godavari Feeds',
    purchaseType: 'owned',
    paymentType: 'credit',
    paymentTermsDays: 30,
    supplierInvoiceNumber: 'SRAC/F2079',
    supplierInvoiceDate: orderDate,
    orderDate,
    expectedDeliveryDate: orderDate,
    // Intentionally omit receivedDate on PO to confirm GoodsReceipt fallback resolves Received Date cleanly
    logisticsStatus: 'grn_completed',
    status: 'CLOSED',
    reconciliationStatus: 'Completed',
    paymentStatus: 'unpaid',
    subtotalPaise: 5108922,
    gstTotalPaise: 197267,
    orderDiscountPercent: 0,
    orderDiscountPaise: 0,
    allocatedExpenseTotalPaise: 500000,
    totalExpectedAmountPaise: 5306189,
    totalExpectedAmount: 53061.89,
    totalReceivedAmountPaise: 5306189,
    totalReceivedAmount: 53061.89,
    totalLandedCostPaise: 5806189,
    paidAmountPaise: 0,
    paidAmount: 0,
    balancePaise: 5306189,
    items: [
      {
        productId: p1Id,
        productName: 'CPF Starter Feed',
        brandName: 'CPF India',
        category: 'Feed',
        packageType: 'Bag',
        packSize: 25,
        measurementUnit: 'kg',
        orderedPackages: 2,
        receivedPackages: 2,
        orderedQty: 2,
        receivedQty: 2,
        freeQty: 0,
        ratePerPackagePaise: 187000,
        ratePerPackage: 1870,
        gstPercent: 5,
        totalAmountPaise: 374000,
        totalAmount: 3740,
      },
    ],
    createdBy: 'owner-print-1',
    createdAt: orderDate,
  });

  const grId = new mongoose.Types.ObjectId();
  store.goodsReceipts.set(String(grId), {
    _id: grId,
    purchaseOrderId: poId,
    receiptNumber: 'GR-20261207-0001',
    receiptDate: grDate,
    supplierInvoiceNumber: 'SRAC/F2079',
    supplierInvoiceDate: orderDate,
    totalAcceptedQty: 2,
    totalExpectedCostPaise: 5306189,
    createdAt: grDate,
  });

  const shipId = new mongoose.Types.ObjectId();
  store.shipments.set(String(shipId), {
    _id: shipId,
    shipmentNumber: 'SHIP-20261207-0001',
    purchaseOrderId: poId,
    supplierId: supId,
    ownership: 'hired',
    vehicleType: 'lorry',
    vehicleNumber: 'AP26TL3183',
    driverName: 'Sardhar',
    driverPhone: '9014093103',
    logisticsStatus: 'grn_completed',
    supplierLoadingLocation: 'Nellore',
    shopUnloadingLocation: 'Kakatiya Aqua Needs Main Godown',
    dispatchedAt: new Date('2026-12-07T13:58:39.000Z'),
    grnCompletedAt: grDate,
  });

  const expId = new mongoose.Types.ObjectId();
  store.purchaseExpenses.set(String(expId), {
    _id: expId,
    purchaseOrderId: poId,
    category: 'transport',
    amountPaise: 500000,
    amount: 5000,
    allocatedToBatches: true,
    expenseDate: grDate,
  });

  // Financial Admin print response includes all dates, vehicle details, GRNs, expenses, and exact totals
  const ownerRes = await fetch(`${baseUrl}/api/purchase-orders/${poId}/print`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(ownerRes.status, 200);
  const ownerPrint: any = await ownerRes.json();
  assert.equal(ownerPrint.redactedFinancials, false);
  assert.equal(ownerPrint.purchaseOrder.companyName, 'CPF India');
  assert.equal(new Date(ownerPrint.purchaseOrder.orderDate).toISOString(), orderDate.toISOString());
  assert.equal(new Date(ownerPrint.purchaseOrder.receivedDate).toISOString(), grDate.toISOString());
  assert.equal(ownerPrint.logistics.shipmentNumber, 'SHIP-20261207-0001');
  assert.equal(ownerPrint.logistics.vehicleDetails.vehicleNumber, 'AP26TL3183');
  assert.equal(ownerPrint.logistics.vehicleDetails.driverName, 'Sardhar');
  assert.equal(ownerPrint.logistics.supplierLoadingLocation, 'Nellore');
  assert.equal(ownerPrint.goodsReceipts.length, 1);
  assert.equal(ownerPrint.goodsReceipts[0].receiptNumber, 'GR-20261207-0001');
  assert.equal(ownerPrint.expenses.length, 1);
  assert.equal(ownerPrint.totals.subtotalPaise, 5108922);
  assert.equal(ownerPrint.totals.gstTotalPaise, 197267);
  assert.equal(ownerPrint.totals.totalExpectedAmountPaise, 5306189);
  assert.equal(ownerPrint.totals.totalReceivedAmountPaise, 5306189);
  assert.equal(ownerPrint.totals.totalExpensesPaise, 500000);
  assert.equal(ownerPrint.totals.totalLandedCostPaise, 5806189);
  assert.equal(ownerPrint.totals.balancePaise, 5306189);

  // Non-financial inventory_admin gets operational dates & vehicle details cleanly while totals & expenses stay redacted
  const invRes = await fetch(`${baseUrl}/api/purchase-orders/${poId}/print`, {
    headers: { Authorization: `Bearer ${invToken}` },
  });
  assert.equal(invRes.status, 200);
  const invPrint: any = await invRes.json();
  assert.equal(invPrint.redactedFinancials, true);
  assert.equal(new Date(invPrint.purchaseOrder.orderDate).toISOString(), orderDate.toISOString());
  assert.equal(new Date(invPrint.purchaseOrder.receivedDate).toISOString(), grDate.toISOString());
  assert.equal(invPrint.logistics.vehicleDetails.vehicleNumber, 'AP26TL3183');
  assert.equal(invPrint.totals, undefined);
  assert.equal(invPrint.expenses, undefined);
  assert.equal(invPrint.purchaseOrder.totalExpectedAmountPaise, undefined);
});
