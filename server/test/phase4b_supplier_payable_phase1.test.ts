import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import { ROLES } from '../constants/roles.js';
import { Batch, Invoice, Product } from '../db.js';
import { invalidateRolePermissionCache } from '../middleware/auth.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { ConsignmentSettlement } from '../models/consignmentSettlement.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { ShopErpOrder } from '../models/order.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { PurchaseShipment } from '../models/purchaseShipment.js';
import { DEFAULT_ROLE_PERMISSIONS, ShopRole } from '../models/role.js';
import { SaleReturn } from '../models/saleReturn.js';
import { StockMovement } from '../models/stockMovement.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { Supplier } from '../models/supplier.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import { SupplierPurchaseInvoice } from '../models/supplierPurchaseInvoice.js';
import { SupplierReturn } from '../models/supplierReturn.js';
import { buildSupplierPoReconciliationDryRun } from '../scripts/dry-run-supplier-po-reconciliation.mjs';
import {
  computePoPayableBreakdownPure,
  computeSupplierBalancesFromDb,
  inspectGrnReversalEligibility,
} from '../services/supplierPayableService.js';
import { AuditLog } from '../utils/auditLog.js';
import { signAccess } from '../utils/auth.js';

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

function getPathValue(obj: any, dotPath: string): any {
  const parts = dotPath.split('.');
  let cur: any = obj;
  for (let i = 0; i < parts.length; i++) {
    if (cur == null) return undefined;
    if (Array.isArray(cur)) {
      const rem = parts.slice(i).join('.');
      return cur.map((el) => getPathValue(el, rem)).flat();
    }
    cur = cur[parts[i]];
  }
  return cur;
}

function normalizeVal(v: any): any {
  if (v instanceof mongoose.Types.ObjectId) return String(v);
  if (v instanceof Date) return v.getTime();
  return v;
}

function valueMatchesCond(actual: any, cond: any): boolean {
  if (Array.isArray(actual)) {
    return actual.some((el) => valueMatchesCond(el, cond));
  }
  const nActual = normalizeVal(actual);
  if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId)) {
    if ('$in' in cond) {
      const set = new Set((cond.$in || []).map(normalizeVal));
      return set.has(nActual);
    }
    if ('$nin' in cond) {
      const set = new Set((cond.$nin || []).map(normalizeVal));
      return !set.has(nActual);
    }
    if ('$ne' in cond) {
      return nActual !== normalizeVal(cond.$ne);
    }
    if ('$gt' in cond) {
      return Number(actual || 0) > Number(cond.$gt);
    }
    if ('$gte' in cond) {
      return nActual >= normalizeVal(cond.$gte);
    }
    if ('$lte' in cond) {
      return nActual <= normalizeVal(cond.$lte);
    }
    if ('$regex' in cond) {
      const rx = cond.$regex instanceof RegExp ? cond.$regex : new RegExp(cond.$regex, cond.$options || 'i');
      return rx.test(String(actual ?? ''));
    }
  }
  return nActual === normalizeVal(cond);
}

function matchesFilter(doc: any, filter: any = {}): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, cond] of Object.entries(filter)) {
    if (cond === undefined) continue;
    if (k === '$or' && Array.isArray(cond)) {
      if (!cond.some((branch) => matchesFilter(doc, branch))) return false;
      continue;
    }
    if (k === '$and' && Array.isArray(cond)) {
      if (!cond.every((branch) => matchesFilter(doc, branch))) return false;
      continue;
    }
    const actual = getPathValue(doc, k);
    if (!valueMatchesCond(actual, cond)) return false;
  }
  return true;
}

function createPhase1Harness(t: any) {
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
    supplierReturns: new Map<string, any>(),
    consignmentSettlements: new Map<string, any>(),
    invoices: new Map<string, any>(),
    shopErpOrders: new Map<string, any>(),
    saleReturns: new Map<string, any>(),
    roles: new Map<string, any>(),
    stockMovements: [] as any[],
    auditLogs: [] as any[],
    counters: new Map<string, number>(),
  };

  let simulateConcurrentPoConflictId: string | null = null;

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
    q.sort = (spec: any) => {
      if (Array.isArray(val) && spec && typeof spec === 'object') {
        const entries = Object.entries(spec);
        val.sort((a: any, b: any) => {
          for (const [field, dir] of entries) {
            const va = normalizeVal(getPathValue(a, field)) ?? 0;
            const vb = normalizeVal(getPathValue(b, field)) ?? 0;
            if (va < vb) return Number(dir) >= 0 ? -1 : 1;
            if (va > vb) return Number(dir) >= 0 ? 1 : -1;
          }
          return 0;
        });
      }
      return q;
    };
    q.skip = () => q;
    q.limit = () => q;
    q.select = () => q;
    q.lean = () => q;
    q.populate = (field?: string) => {
      const pop = (doc: any) => {
        if (!doc) return;
        if ((!field || String(field).includes('supplierId')) && doc.supplierId && !(doc.supplierId as any).name) {
          const s = store.suppliers.get(String(doc.supplierId));
          if (s) doc.supplierId = deepClone(s);
        }
        if ((!field || String(field).includes('companyId')) && doc.companyId && !(doc.companyId as any).name) {
          const c = store.companies.get(String(doc.companyId));
          if (c) doc.companyId = deepClone(c);
        }
        if (String(field) === 'items.productId' && Array.isArray(doc.items)) {
          for (const it of doc.items) {
            if (it.productId && !(it.productId as any).name) {
              const p = store.products.get(String(it.productId));
              if (p) it.productId = deepClone(p);
            }
          }
        }
      };
      if (Array.isArray(val)) val.forEach(pop);
      else pop(val);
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

  function bindMapModel(Model: any, map: Map<string, any>, opts: { withSaveOnFind?: boolean } = {}) {
    t.mock.method(Model, 'find', (filter: any = {}) => {
      const list = Array.from(map.values())
        .filter((d) => matchesFilter(d, filter))
        .map((d) => (opts.withSaveOnFind ? attachSave(map, d) : deepClone(d)));
      return wrapQuery(list);
    });
    t.mock.method(Model, 'findById', (id: any) => {
      const d = map.get(String(id));
      return wrapQuery(d ? attachSave(map, d) : null);
    });
    t.mock.method(Model, 'findOne', (filter: any = {}) => {
      const hit = Array.from(map.values()).find((d) => matchesFilter(d, filter));
      return wrapQuery(hit ? attachSave(map, hit) : null);
    });
    t.mock.method(Model, 'countDocuments', (filter: any = {}) => {
      const count = Array.from(map.values()).filter((d) => matchesFilter(d, filter)).length;
      return wrapQuery(count);
    });
    t.mock.method(Model, 'create', async (docs: any) => {
      const arr = Array.isArray(docs) ? docs : [docs];
      const created = arr.map((d) => {
        const id = d._id || new mongoose.Types.ObjectId();
        const items = Array.isArray(d.items)
          ? d.items.map((it: any) => ({ _id: it._id || new mongoose.Types.ObjectId(), ...deepClone(it) }))
          : undefined;
        const doc = {
          _id: id,
          ...deepClone(d),
          ...(items ? { items } : {}),
          createdAt: d.createdAt || new Date(),
        };
        map.set(String(id), doc);
        return attachSave(map, doc);
      });
      return Array.isArray(docs) ? created : created[0];
    });
  }

  t.mock.method(mongoose, 'startSession', async () => ({
    async withTransaction(fn: () => Promise<any>) {
      const snap = {
        companies: new Map(Array.from(store.companies.entries()).map(([k, v]) => [k, deepClone(v)])),
        suppliers: new Map(Array.from(store.suppliers.entries()).map(([k, v]) => [k, deepClone(v)])),
        products: new Map(Array.from(store.products.entries()).map(([k, v]) => [k, deepClone(v)])),
        batches: new Map(Array.from(store.batches.entries()).map(([k, v]) => [k, deepClone(v)])),
        purchaseOrders: new Map(Array.from(store.purchaseOrders.entries()).map(([k, v]) => [k, deepClone(v)])),
        goodsReceipts: new Map(Array.from(store.goodsReceipts.entries()).map(([k, v]) => [k, deepClone(v)])),
        supplierInvoices: new Map(Array.from(store.supplierInvoices.entries()).map(([k, v]) => [k, deepClone(v)])),
        supplierPayments: new Map(Array.from(store.supplierPayments.entries()).map(([k, v]) => [k, deepClone(v)])),
        purchaseExpenses: new Map(Array.from(store.purchaseExpenses.entries()).map(([k, v]) => [k, deepClone(v)])),
        shipments: new Map(Array.from(store.shipments.entries()).map(([k, v]) => [k, deepClone(v)])),
        supplierReturns: new Map(Array.from(store.supplierReturns.entries()).map(([k, v]) => [k, deepClone(v)])),
        consignmentSettlements: new Map(Array.from(store.consignmentSettlements.entries()).map(([k, v]) => [k, deepClone(v)])),
        stockMovements: store.stockMovements.map(deepClone),
        auditLogs: store.auditLogs.map(deepClone),
      };
      try {
        return await fn();
      } catch (err) {
        const restoreMap = (target: Map<string, any>, saved: Map<string, any>) => {
          target.clear();
          for (const [k, v] of saved.entries()) target.set(k, v);
        };
        restoreMap(store.companies, snap.companies);
        restoreMap(store.suppliers, snap.suppliers);
        restoreMap(store.products, snap.products);
        restoreMap(store.batches, snap.batches);
        restoreMap(store.purchaseOrders, snap.purchaseOrders);
        restoreMap(store.goodsReceipts, snap.goodsReceipts);
        restoreMap(store.supplierInvoices, snap.supplierInvoices);
        restoreMap(store.supplierPayments, snap.supplierPayments);
        restoreMap(store.purchaseExpenses, snap.purchaseExpenses);
        restoreMap(store.shipments, snap.shipments);
        restoreMap(store.supplierReturns, snap.supplierReturns);
        restoreMap(store.consignmentSettlements, snap.consignmentSettlements);
        store.stockMovements.splice(0, store.stockMovements.length, ...snap.stockMovements);
        store.auditLogs.splice(0, store.auditLogs.length, ...snap.auditLogs);
        throw err;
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

  t.mock.method(AuditLog, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    for (const d of arr) {
      store.auditLogs.push({ _id: new mongoose.Types.ObjectId(), ...deepClone(d), createdAt: new Date() });
    }
    return arr;
  });
  t.mock.method(AuditLog, 'find', (filter: any = {}) => {
    const list = store.auditLogs.filter((a) => matchesFilter(a, filter)).map(deepClone);
    return wrapQuery(list);
  });

  bindMapModel(CompanyMaster, store.companies);
  bindMapModel(Supplier, store.suppliers);
  bindMapModel(Product, store.products);
  bindMapModel(Batch, store.batches, { withSaveOnFind: true });
  bindMapModel(PurchaseOrder, store.purchaseOrders, { withSaveOnFind: true });
  bindMapModel(GoodsReceipt, store.goodsReceipts, { withSaveOnFind: true });
  bindMapModel(SupplierPurchaseInvoice, store.supplierInvoices, { withSaveOnFind: true });
  bindMapModel(SupplierPayment, store.supplierPayments, { withSaveOnFind: true });
  bindMapModel(PurchaseExpense, store.purchaseExpenses, { withSaveOnFind: true });
  bindMapModel(PurchaseShipment, store.shipments, { withSaveOnFind: true });
  bindMapModel(SupplierReturn, store.supplierReturns, { withSaveOnFind: true });
  bindMapModel(ConsignmentSettlement, store.consignmentSettlements, { withSaveOnFind: true });
  bindMapModel(Invoice, store.invoices);
  bindMapModel(ShopErpOrder, store.shopErpOrders);
  bindMapModel(SaleReturn, store.saleReturns);

  t.mock.method(Supplier, 'findByIdAndUpdate', (id: any, update: any) => {
    const s = store.suppliers.get(String(id));
    if (!s) return wrapQuery(null);
    if (update.$inc?.outstandingPayablePaise != null) {
      s.outstandingPayablePaise = (s.outstandingPayablePaise || 0) + update.$inc.outstandingPayablePaise;
    }
    if (update.$set) Object.assign(s, deepClone(update.$set));
    store.suppliers.set(String(s._id), s);
    return wrapQuery(attachSave(store.suppliers, s));
  });

  t.mock.method(Product, 'findOneAndUpdate', (filter: any, update: any) => {
    const p = store.products.get(String(filter._id));
    if (!p) return wrapQuery(null);
    if (update.$inc?.stockQuantity != null) {
      p.stockQuantity = (p.stockQuantity || 0) + update.$inc.stockQuantity;
    }
    if (update.$set) Object.assign(p, deepClone(update.$set));
    store.products.set(String(p._id), p);
    return wrapQuery(attachSave(store.products, p));
  });

  t.mock.method(PurchaseOrder, 'findOneAndUpdate', (filter: any, update: any) => {
    if (simulateConcurrentPoConflictId && String(filter._id) === simulateConcurrentPoConflictId) {
      simulateConcurrentPoConflictId = null;
      return wrapQuery(null);
    }
    const hit = Array.from(store.purchaseOrders.values()).find((d) => matchesFilter(d, filter));
    if (!hit) return wrapQuery(null);
    if (update.$set) Object.assign(hit, deepClone(update.$set));
    store.purchaseOrders.set(String(hit._id), hit);
    return wrapQuery(attachSave(store.purchaseOrders, hit));
  });

  t.mock.method(StockMovement, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const saved = arr.map((d) => {
      const doc = { _id: new mongoose.Types.ObjectId(), ...deepClone(d), createdAt: new Date() };
      store.stockMovements.push(doc);
      return doc;
    });
    return saved;
  });
  t.mock.method(StockMovement, 'find', (filter: any = {}) => {
    return wrapQuery(store.stockMovements.filter((m) => matchesFilter(m, filter)).map(deepClone));
  });

  t.mock.method(ShopRole, 'findOne', (filter: any = {}) => {
    const r = store.roles.get(String(filter.roleKey));
    return wrapQuery(r ? deepClone(r) : null);
  });

  return {
    store,
    setConcurrentPoConflict(poId: string | null) {
      simulateConcurrentPoConflictId = poId;
    },
  };
}

function makeTokens() {
  const ownerId = new mongoose.Types.ObjectId().toString();
  const financeId = new mongoose.Types.ObjectId().toString();
  const opsId = new mongoose.Types.ObjectId().toString();
  const staffId = new mongoose.Types.ObjectId().toString();
  const managerId = new mongoose.Types.ObjectId().toString();
  return {
    ownerId,
    owner: signAccess({ id: ownerId, role: ROLES.OWNER, col: 'admin', name: 'Owner User', tenantId: 'shop' }),
    finance: signAccess({ id: financeId, role: ROLES.FINANCE_ADMIN, col: 'admin', name: 'Finance User', tenantId: 'shop' }),
    opsAdmin: signAccess({ id: opsId, role: ROLES.INVENTORY_ADMIN, col: 'admin', name: 'Inventory Admin', tenantId: 'shop' }),
    staff: signAccess({ id: staffId, role: ROLES.STOCK_STAFF, col: 'staff', name: 'Warehouse Staff', tenantId: 'shop' }),
    manager: signAccess({ id: managerId, role: ROLES.SHOP_MANAGER, col: 'staff', name: 'Shop Manager', tenantId: 'shop' }),
  };
}

test('Phase 1.1: Payable accrual ONLY on posted GRN (no double counting with SupplierPurchaseInvoice; open PO stays commitment)', async (t) => {
  const { store } = createPhase1Harness(t);
  const tokens = makeTokens();

  const compId = new mongoose.Types.ObjectId();
  const supId = new mongoose.Types.ObjectId();
  const prodId = new mongoose.Types.ObjectId();
  store.companies.set(String(compId), { _id: compId, name: 'CP Aquaculture', code: 'CP', isActive: true });
  store.suppliers.set(String(supId), {
    _id: supId,
    name: 'Sri Rajasekar Feeds',
    code: 'SUP-001',
    outstandingPayablePaise: 0,
    unallocatedAdvancePaise: 0,
    openPoCommitmentPaise: 0,
    paymentTermsDays: 15,
    status: 'active',
  });
  store.products.set(String(prodId), {
    _id: prodId,
    name: 'Alpha Pro Feed',
    sku: 'ALPHA-1',
    companyId: compId,
    packageType: 'Bag',
    packSize: 10,
    packSizeUnit: 'kg',
    baseStockUnit: 'kg',
    baseUnitsPerPackage: 10,
    stockQuantity: 0,
    gstRate: 0,
    mrpPaise: 150000,
    approvedSellingPricePaise: 140000,
    cashSellingPricePaise: 135000,
    creditSellingPricePaise: 140000,
  });

  // 1. Create Draft PO: 10 bags @ Rs 1,000 = Rs 10,000
  const draftRes = await fetch(`${baseUrl}/api/purchase-orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({
      supplierId: String(supId),
      companyId: String(compId),
      purchaseType: 'owned',
      items: [{ productId: String(prodId), orderedQty: 10, ratePerPackage: 1000, gstPercent: 0, taxBasis: 'inclusive' }],
    }),
  });
  assert.equal(draftRes.status, 201);
  const draftPo = await draftRes.json();
  assert.equal(draftPo.status, 'DRAFT');
  assert.equal(draftPo.balancePaise, 0);
  assert.equal(draftPo.confirmedPayablePaise, 0);
  assert.equal(store.suppliers.get(String(supId)).outstandingPayablePaise, 0);

  // 2. Approve & Submit Order -> ORDERED commitment ONLY, payable still 0!
  const approveRes = await fetch(`${baseUrl}/api/purchase-orders/${draftPo._id}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
  });
  assert.equal(approveRes.status, 200);
  const orderRes = await fetch(`${baseUrl}/api/purchase-orders/${draftPo._id}/order`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
  });
  assert.equal(orderRes.status, 200);
  const orderedPo = await orderRes.json();
  assert.equal(orderedPo.status, 'ORDERED');
  assert.equal(orderedPo.confirmedPayablePaise, 0);
  assert.equal(orderedPo.balancePaise, 0);
  assert.equal(orderedPo.committedAmountPaise, 1000000);
  assert.equal(store.suppliers.get(String(supId)).outstandingPayablePaise, 0);
  assert.equal(store.suppliers.get(String(supId)).openPoCommitmentPaise, 1000000);

  // Attempting payment against unreceived ORDERED PO without advance fails cleanly
  const prematurePay = await fetch(`${baseUrl}/api/purchase-orders/${draftPo._id}/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({ amount: 5000, method: 'UPI' }),
  });
  assert.equal(prematurePay.status, 409);

  // 3. Partial GRN: receive 4 bags @ Rs 1,000 = Rs 4,000 booked payable, Rs 6,000 remains commitment
  const grnRes = await fetch(`${baseUrl}/api/purchase-orders/${draftPo._id}/receive`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({
      supplierInvoiceNumber: 'INV-RAJ-01',
      items: [
        {
          purchaseItemId: String(orderedPo.items[0]._id),
          productId: String(prodId),
          acceptedQty: 4,
          batchNumber: 'BATCH-A1',
        },
      ],
    }),
  });
  assert.equal(grnRes.status, 201);
  const grnBody = await grnRes.json();
  const poAfterGrn = store.purchaseOrders.get(String(draftPo._id));
  assert.equal(poAfterGrn.confirmedPayablePaise, 400000);
  assert.equal(poAfterGrn.committedAmountPaise, 600000);
  assert.equal(poAfterGrn.balancePaise, 400000);
  assert.equal(store.suppliers.get(String(supId)).outstandingPayablePaise, 400000);
  assert.equal(store.suppliers.get(String(supId)).openPoCommitmentPaise, 600000);

  // 4. Linked SupplierPurchaseInvoice on the SAME GRN must NEVER double-count payable
  const invId = new mongoose.Types.ObjectId();
  store.supplierInvoices.set(String(invId), {
    _id: invId,
    supplierId: supId,
    purchaseOrderId: draftPo._id,
    supplierInvoiceNumber: 'INV-RAJ-01',
    linkedGoodsReceiptId: grnBody.goodsReceipt._id,
    reviewStatus: 'GRN_POSTED',
    invoiceTotalPaise: 400000,
    items: [],
  });
  const balances = await computeSupplierBalancesFromDb(String(supId));
  assert.equal(balances.totalBookedLiabilityPaise, 400000);
  assert.equal(balances.outstandingPayablePaise, 400000);
  assert.equal(balances.openPoCommitmentPaise, 600000);
});

test('Phase 1.2: Shared PO/Supplier payment service (partial, multi-PO, FIFO, explicit advance + advance allocation, over-alloc & concurrency guard)', async (t) => {
  const { store, setConcurrentPoConflict } = createPhase1Harness(t);
  const tokens = makeTokens();

  const supId = new mongoose.Types.ObjectId();
  const poAId = new mongoose.Types.ObjectId();
  const poBId = new mongoose.Types.ObjectId();
  const poCId = new mongoose.Types.ObjectId();

  store.suppliers.set(String(supId), {
    _id: supId,
    name: 'Aqua Nutrients India',
    code: 'SUP-002',
    outstandingPayablePaise: 1000000,
    unallocatedAdvancePaise: 0,
    paymentTermsDays: 30,
    status: 'active',
  });

  // Two closed/received POs with 1 GRN each: PO-A = Rs 5,000, PO-B = Rs 5,000, PO-C = Rs 4,000
  const seedReceivedPo = (poId: any, poNumber: string, amountPaise: number, orderDate: Date) => {
    const grId = new mongoose.Types.ObjectId();
    store.purchaseOrders.set(String(poId), {
      _id: poId,
      poNumber,
      supplierId: supId,
      purchaseType: 'owned',
      status: 'RECEIVED',
      orderDate,
      paymentDueDate: new Date(orderDate.getTime() + 30 * 86_400_000),
      expectedTotalPaise: amountPaise,
      totalReceivedAmountPaise: amountPaise,
      confirmedPayablePaise: amountPaise,
      committedAmountPaise: 0,
      paidAmountPaise: 0,
      balancePaise: amountPaise,
      paymentStatus: 'unpaid',
      items: [],
    });
    store.goodsReceipts.set(String(grId), {
      _id: grId,
      receiptNumber: `GR-${poNumber}`,
      purchaseOrderId: poId,
      supplierId: supId,
      ownershipType: 'owned',
      status: 'POSTED',
      receiptDate: orderDate,
      totalExpectedCostPaise: amountPaise,
      items: [],
    });
  };
  seedReceivedPo(poAId, 'PO-A', 500000, new Date('2026-12-01T10:00:00Z'));
  seedReceivedPo(poBId, 'PO-B', 500000, new Date('2026-12-05T10:00:00Z'));
  seedReceivedPo(poCId, 'PO-C', 400000, new Date('2026-12-10T10:00:00Z'));

  // 1. Over-allocation blocked when paying > PO-A remaining without advance flag
  const overAlloc = await fetch(`${baseUrl}/api/purchase-orders/${poAId}/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({ amount: 6000, method: 'UPI', referenceNumber: 'UTR-OVER' }),
  });
  assert.equal(overAlloc.status, 409);

  // 2. Optimistic concurrency conflict guard
  setConcurrentPoConflict(String(poAId));
  const conflictRes = await fetch(`${baseUrl}/api/purchase-orders/${poAId}/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({ amount: 2000, method: 'UPI', referenceNumber: 'UTR-RACE' }),
  });
  assert.equal(conflictRes.status, 409);

  // 3. Partial payment directly from PO-A (Rs 2,000) with idempotency
  const idemKey = 'pay-poA-partial-1';
  const partRes = await fetch(`${baseUrl}/api/purchase-orders/${poAId}/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({ amount: 2000, method: 'Bank', referenceNumber: 'NEFT-001', idempotencyKey: idemKey }),
  });
  assert.equal(partRes.status, 201);
  assert.equal(store.purchaseOrders.get(String(poAId)).paidAmountPaise, 200000);
  assert.equal(store.purchaseOrders.get(String(poAId)).balancePaise, 300000);
  assert.equal(store.purchaseOrders.get(String(poAId)).paymentStatus, 'partial');

  // Replay with same idempotencyKey
  const replayRes = await fetch(`${baseUrl}/api/purchase-orders/${poAId}/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({ amount: 2000, method: 'Bank', referenceNumber: 'NEFT-001', idempotencyKey: idemKey }),
  });
  assert.equal(replayRes.status, 200);
  const replayBody = await replayRes.json();
  assert.equal(replayBody._idempotent, true);
  assert.equal(store.supplierPayments.size, 1);

  // 4. Multi-PO manual split from Supplier endpoint with excess parked as advance (Rs 3,000 -> PO-A + Rs 5,000 -> PO-B + Rs 2,500 advance = Rs 10,500)
  const multiRes = await fetch(`${baseUrl}/api/suppliers/${supId}/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({
      amount: 10500,
      method: 'UPI',
      referenceNumber: 'UTR-MULTI-1',
      allocationMode: 'manual_multi_po',
      allowAdvanceOnExcess: true,
      poAllocations: [
        { purchaseOrderId: String(poAId), amount: 3000 },
        { purchaseOrderId: String(poBId), amount: 5000 },
      ],
    }),
  });
  assert.equal(multiRes.status, 201);
  assert.equal(store.purchaseOrders.get(String(poAId)).paymentStatus, 'paid');
  assert.equal(store.purchaseOrders.get(String(poBId)).paymentStatus, 'paid');
  const supAfterMulti = store.suppliers.get(String(supId));
  assert.equal(supAfterMulti.unallocatedAdvancePaise, 250000);
  assert.equal(supAfterMulti.outstandingPayablePaise, 400000); // Only PO-C Rs 4,000 left!

  // Check PO Details GET includes synchronized payments & payableSummary
  const poBDetailRes = await fetch(`${baseUrl}/api/purchase-orders/${poBId}`, {
    headers: { Authorization: `Bearer ${tokens.finance}` },
  });
  assert.equal(poBDetailRes.status, 200);
  const poBDetail = await poBDetailRes.json();
  assert.equal(poBDetail.payments.length, 1);
  assert.equal(poBDetail.payableSummary.paidAmountPaise, 500000);
  assert.equal(poBDetail.payableSummary.remainingPayablePaise, 0);

  // 5. Allocate unallocated advance (Rs 2,500) to PO-C without creating a 3rd SupplierPayment!
  const multiPayId = (await multiRes.json()).supplierPayment._id;
  const paymentCountBeforeAdv = store.supplierPayments.size;
  const advAllocRes = await fetch(`${baseUrl}/api/suppliers/${supId}/advances/allocate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({
      paymentId: String(multiPayId),
      poAllocations: [{ purchaseOrderId: String(poCId), amount: 2500 }],
    }),
  });
  assert.equal(advAllocRes.status, 200);
  assert.equal(store.supplierPayments.size, paymentCountBeforeAdv, 'Advance allocation must NEVER create a second cash outflow');
  assert.equal(store.purchaseOrders.get(String(poCId)).paidAmountPaise, 250000);
  assert.equal(store.purchaseOrders.get(String(poCId)).balancePaise, 150000);
  assert.equal(store.suppliers.get(String(supId)).unallocatedAdvancePaise, 0);
  assert.equal(store.suppliers.get(String(supId)).outstandingPayablePaise, 150000);

  // 6. FIFO final payment settles remaining Rs 1,500 on PO-C
  const fifoRes = await fetch(`${baseUrl}/api/suppliers/${supId}/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({ amount: 1500, method: 'Cash', autoAllocateFifo: true }),
  });
  assert.equal(fifoRes.status, 201);
  assert.equal(store.purchaseOrders.get(String(poCId)).paymentStatus, 'paid');
  assert.equal(store.suppliers.get(String(supId)).outstandingPayablePaise, 0);
});

test('Phase 1.3: Staff submission vs Financial verification, uncleared/bounced Cheque blocking & audited reversal', async (t) => {
  const { store } = createPhase1Harness(t);
  const tokens = makeTokens();
  invalidateRolePermissionCache();
  t.after(() => invalidateRolePermissionCache());

  // Confirm NO default staff role auto-grants purchases:payments:submit
  for (const roleKey of ['billing_staff', 'stock_staff', 'shop_manager']) {
    assert.equal(
      (DEFAULT_ROLE_PERMISSIONS[roleKey] || []).includes('purchases:payments:submit'),
      false,
      `${roleKey} must not automatically receive purchases:payments:submit`
    );
  }

  const supId = new mongoose.Types.ObjectId();
  const poId = new mongoose.Types.ObjectId();
  const grId = new mongoose.Types.ObjectId();
  store.suppliers.set(String(supId), {
    _id: supId,
    name: 'Godavari Feeds',
    code: 'SUP-003',
    outstandingPayablePaise: 1000000,
    unallocatedAdvancePaise: 0,
    status: 'active',
  });
  store.purchaseOrders.set(String(poId), {
    _id: poId,
    poNumber: 'PO-GOD-01',
    supplierId: supId,
    purchaseType: 'owned',
    status: 'RECEIVED',
    orderDate: new Date('2026-12-01T10:00:00Z'),
    confirmedPayablePaise: 1000000,
    paidAmountPaise: 0,
    balancePaise: 1000000,
    paymentStatus: 'unpaid',
    items: [],
  });
  store.goodsReceipts.set(String(grId), {
    _id: grId,
    receiptNumber: 'GR-GOD-01',
    purchaseOrderId: poId,
    supplierId: supId,
    ownershipType: 'owned',
    status: 'POSTED',
    receiptDate: new Date('2026-12-02T10:00:00Z'),
    totalExpectedCostPaise: 1000000,
    items: [],
  });

  // 1. Default shop_manager without purchases:payments:submit is blocked (403)
  const deniedMgr = await fetch(`${baseUrl}/api/purchase-orders/${poId}/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.manager}` },
    body: JSON.stringify({ amount: 4000, method: 'Cash' }),
  });
  assert.equal(deniedMgr.status, 403);

  // 2. Grant stock_staff explicit purchases:payments:submit via custom ShopRole -> can submit PENDING_VERIFICATION only
  store.roles.set(ROLES.STOCK_STAFF, {
    roleKey: ROLES.STOCK_STAFF,
    isSystem: true,
    isActive: true,
    permissions: [...(DEFAULT_ROLE_PERMISSIONS[ROLES.STOCK_STAFF] || []), 'purchases:payments:submit'],
  });
  invalidateRolePermissionCache();

  const staffSubmitRes = await fetch(`${baseUrl}/api/purchase-orders/${poId}/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.staff}` },
    body: JSON.stringify({
      amount: 4000,
      method: 'UPI',
      referenceNumber: 'UTR-STAFF-1',
      proofType: 'UTR',
      notes: 'Paid by counter staff',
    }),
  });
  assert.equal(staffSubmitRes.status, 201);
  const staffSubmitBody = await staffSubmitRes.json();
  assert.equal(staffSubmitBody.pendingVerification, true);
  assert.equal(staffSubmitBody.supplierPayment.verificationStatus, 'PENDING_VERIFICATION');
  assert.equal(store.purchaseOrders.get(String(poId)).paidAmountPaise, 0, 'Pending staff submission must not reduce PO payable');
  assert.equal(store.suppliers.get(String(supId)).outstandingPayablePaise, 1000000, 'Pending staff submission must not reduce supplier balance');

  // 3. Uncleared Cheque stays PENDING_VERIFICATION and blocks verification until CLEARED
  const chqRes = await fetch(`${baseUrl}/api/purchase-orders/${poId}/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({
      amount: 3000,
      method: 'Cheque',
      chequeNumber: 'CHQ-9988',
      chequeBankName: 'SBI',
    }),
  });
  assert.equal(chqRes.status, 201);
  const chqBody = await chqRes.json();
  assert.equal(chqBody.supplierPayment.verificationStatus, 'PENDING_VERIFICATION');
  assert.equal(chqBody.supplierPayment.chequeClearanceStatus, 'PENDING_CLEARANCE');
  assert.equal(store.purchaseOrders.get(String(poId)).paidAmountPaise, 0, 'Uncleared cheque must not post');

  const verifyUncleared = await fetch(`${baseUrl}/api/suppliers/payments/${chqBody.supplierPayment._id}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({}),
  });
  assert.equal(verifyUncleared.status, 409);

  // Mark Cheque BOUNCED -> auto-rejects & blocks verify
  const bounceRes = await fetch(`${baseUrl}/api/suppliers/payments/${chqBody.supplierPayment._id}/cheque-status`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({ chequeClearanceStatus: 'BOUNCED', reason: 'Insufficient funds' }),
  });
  assert.equal(bounceRes.status, 200);
  assert.equal(store.supplierPayments.get(String(chqBody.supplierPayment._id)).verificationStatus, 'REJECTED');

  // Second cheque marked CLEARED -> verify succeeds & posts!
  const chq2Res = await fetch(`${baseUrl}/api/purchase-orders/${poId}/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({ amount: 3000, method: 'Cheque', chequeNumber: 'CHQ-9989' }),
  });
  const chq2Id = (await chq2Res.json()).supplierPayment._id;
  await fetch(`${baseUrl}/api/suppliers/payments/${chq2Id}/cheque-status`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({ chequeClearanceStatus: 'CLEARED' }),
  });
  const verifyChq2 = await fetch(`${baseUrl}/api/suppliers/payments/${chq2Id}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({}),
  });
  assert.equal(verifyChq2.status, 200);
  assert.equal(store.purchaseOrders.get(String(poId)).paidAmountPaise, 300000);

  // 4. Verify staff-submitted payment + then test Audited Reversal
  const staffPayId = staffSubmitBody.supplierPayment._id;
  const verifyStaffRes = await fetch(`${baseUrl}/api/suppliers/payments/${staffPayId}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({ notes: 'Confirmed in Kotak bank statement' }),
  });
  assert.equal(verifyStaffRes.status, 200);
  assert.equal(store.purchaseOrders.get(String(poId)).paidAmountPaise, 700000);
  assert.equal(store.suppliers.get(String(supId)).outstandingPayablePaise, 300000);

  // Reverse requires mandatory reason
  const revMissingReason = await fetch(`${baseUrl}/api/suppliers/payments/${staffPayId}/reverse`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({ reason: '' }),
  });
  assert.equal(revMissingReason.status, 400);

  const revRes = await fetch(`${baseUrl}/api/suppliers/payments/${staffPayId}/reverse`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({ reason: 'Wrong UTR mapped' }),
  });
  assert.equal(revRes.status, 200);
  const revDoc = store.supplierPayments.get(String(staffPayId));
  assert.equal(revDoc.verificationStatus, 'REVERSED', 'Original transaction must be preserved, never deleted');
  assert.equal(store.purchaseOrders.get(String(poId)).paidAmountPaise, 300000);
  assert.equal(store.suppliers.get(String(supId)).outstandingPayablePaise, 700000);

  // Ledger preserves reversal entry & matches canonical balances
  const ledgerRes = await fetch(`${baseUrl}/api/suppliers/${supId}/ledger`, {
    headers: { Authorization: `Bearer ${tokens.finance}` },
  });
  assert.equal(ledgerRes.status, 200);
  const ledgerBody = await ledgerRes.json();
  assert.equal(ledgerBody.outstandingPaise, 700000);
  assert.ok(ledgerBody.payments.some((p: any) => String(p._id) === String(staffPayId) && p.verificationStatus === 'REVERSED'));
  assert.equal(ledgerBody.entries.filter((e: any) => e.type === 'SupplierPayment').length, 1);
});

test('Phase 1.4: Third-party vs Supplier-reimbursable expense separation, multiple partial payments & reversal', async (t) => {
  const { store } = createPhase1Harness(t);
  const tokens = makeTokens();

  const supId = new mongoose.Types.ObjectId();
  const poId = new mongoose.Types.ObjectId();
  const grId = new mongoose.Types.ObjectId();
  store.suppliers.set(String(supId), { _id: supId, name: 'Kaveri Suppliers', code: 'SUP-004', outstandingPayablePaise: 500000, status: 'active' });
  store.purchaseOrders.set(String(poId), {
    _id: poId,
    poNumber: 'PO-EXP-01',
    supplierId: supId,
    purchaseType: 'owned',
    status: 'RECEIVED',
    orderDate: new Date(),
    confirmedPayablePaise: 500000,
    totalReceivedAmountPaise: 500000,
    paidAmountPaise: 0,
    balancePaise: 500000,
    paymentStatus: 'unpaid',
    items: [],
  });
  store.goodsReceipts.set(String(grId), {
    _id: grId,
    receiptNumber: 'GR-EXP-01',
    purchaseOrderId: poId,
    supplierId: supId,
    ownershipType: 'owned',
    status: 'POSTED',
    receiptDate: new Date(),
    totalExpectedCostPaise: 500000,
    items: [],
  });

  // Add third-party transport expense (Rs 1,200) -> unpaid
  const tpRes = await fetch(`${baseUrl}/api/purchase-orders/${poId}/expenses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({ category: 'Transport', payableParty: 'THIRD_PARTY', amount: 1200, vendorName: 'Sri Sai Lorry', paymentStatus: 'unpaid' }),
  });
  assert.equal(tpRes.status, 201);
  const tpExp = await tpRes.json();
  assert.equal(tpExp.payableParty, 'THIRD_PARTY');
  assert.equal(store.suppliers.get(String(supId)).outstandingPayablePaise, 500000, 'Third-party transport must NOT inflate supplier payable');

  // Partial payment 1 (Rs 500) + Partial payment 2 (Rs 700)
  const pay1 = await fetch(`${baseUrl}/api/purchase-orders/${poId}/expenses/${tpExp._id}/pay`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({ amount: 500, method: 'Cash' }),
  });
  assert.equal(pay1.status, 200);
  assert.equal(store.purchaseExpenses.get(String(tpExp._id)).paymentStatus, 'partial');
  assert.equal(store.purchaseExpenses.get(String(tpExp._id)).balancePaise, 70000);

  const overExp = await fetch(`${baseUrl}/api/purchase-orders/${poId}/expenses/${tpExp._id}/pay`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({ amount: 800, method: 'Cash' }),
  });
  assert.equal(overExp.status, 409);

  const pay2 = await fetch(`${baseUrl}/api/purchase-orders/${poId}/expenses/${tpExp._id}/pay`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({ amount: 700, method: 'UPI', referenceNumber: 'EXP-UPI-2' }),
  });
  assert.equal(pay2.status, 200);
  assert.equal(store.purchaseExpenses.get(String(tpExp._id)).paymentStatus, 'paid');
  assert.equal(store.purchaseExpenses.get(String(tpExp._id)).balancePaise, 0);

  // Explicit SUPPLIER reimbursable expense (Rs 300) adds to supplierReimbursableExpensePaise
  const supExpRes = await fetch(`${baseUrl}/api/purchase-orders/${poId}/expenses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({ category: 'Unloading', payableParty: 'SUPPLIER', amount: 300, paymentMethod: 'Paid by Supplier' }),
  });
  assert.equal(supExpRes.status, 201);
  const supExp = await supExpRes.json();
  const breakdown = computePoPayableBreakdownPure({
    po: store.purchaseOrders.get(String(poId)),
    activeOwnedGrns: Array.from(store.goodsReceipts.values()),
    activeExpenses: Array.from(store.purchaseExpenses.values()),
  });
  assert.equal(breakdown.confirmedProductPayablePaise, 500000);
  assert.equal(breakdown.supplierReimbursableExpensePaise, 30000);
  assert.equal(breakdown.thirdPartyExpensesPaise, 120000);
  assert.equal(breakdown.totalSupplierPayablePaise, 530000);
  assert.equal(breakdown.totalLandedCostPaise, 650000);

  // Reversing unallocated expense works and restores supplier payable cleanly
  const revExp = await fetch(`${baseUrl}/api/purchase-orders/${poId}/expenses/${supExp._id}/reverse`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({ reason: 'Supplier waived unloading fee' }),
  });
  assert.equal(revExp.status, 200);
  assert.equal(store.purchaseExpenses.get(String(supExp._id)).status, 'REVERSED');
  const poAfterRevExp = store.purchaseOrders.get(String(poId));
  assert.equal(poAfterRevExp.supplierReimbursableExpensePaise, 0);
  assert.equal(poAfterRevExp.balancePaise, 500000);
});

test('Phase 1.5: Mandatory PO hard-delete guard (Mongoose hook + route) & strict GRN reversal checks beyond soldQuantity', async (t) => {
  const { store } = createPhase1Harness(t);
  const tokens = makeTokens();

  const supId = new mongoose.Types.ObjectId();
  const prodId = new mongoose.Types.ObjectId();
  const poId = new mongoose.Types.ObjectId();
  const grId = new mongoose.Types.ObjectId();
  const batchId = new mongoose.Types.ObjectId();

  store.suppliers.set(String(supId), { _id: supId, name: 'HardGuard Sup', code: 'SUP-005', outstandingPayablePaise: 500000, status: 'active' });
  store.products.set(String(prodId), { _id: prodId, name: 'Guarded Prod', stockQuantity: 10, baseStockUnit: 'pkg', baseUnitsPerPackage: 1 });
  store.purchaseOrders.set(String(poId), {
    _id: poId,
    poNumber: 'PO-GUARD-01',
    supplierId: supId,
    purchaseType: 'owned',
    status: 'RECEIVED',
    confirmedPayablePaise: 500000,
    paidAmountPaise: 0,
    balancePaise: 500000,
    items: [{ _id: new mongoose.Types.ObjectId(), productId: prodId, orderedQty: 10, receivedQty: 10, receivedPackages: 10 }],
  });
  store.goodsReceipts.set(String(grId), {
    _id: grId,
    receiptNumber: 'GR-GUARD-01',
    purchaseOrderId: poId,
    supplierId: supId,
    ownershipType: 'owned',
    status: 'POSTED',
    totalExpectedCostPaise: 500000,
    items: [{ purchaseItemId: store.purchaseOrders.get(String(poId)).items[0]._id, productId: prodId, acceptedPackages: 10, acceptedQty: 10 }],
  });
  store.batches.set(String(batchId), {
    _id: batchId,
    batchNumber: 'B-GUARD-1',
    productId: prodId,
    goodsReceiptId: grId,
    receivedQuantity: 10,
    availableQuantity: 10,
    quantity: 10,
    soldQuantity: 0,
    reservedQuantity: 0,
    settledQuantity: 0,
    returnedQuantity: 0,
    status: 'active',
  });

  // 1. Schema-level hard delete guard blocks PurchaseOrder.deleteOne & findOneAndDelete
  await assert.rejects(
    async () => PurchaseOrder.deleteOne({ _id: poId }),
    (err: any) => err.code === 'PO_HARD_DELETE_FORBIDDEN'
  );
  await assert.rejects(
    async () => PurchaseOrder.findOneAndDelete({ _id: poId }),
    (err: any) => err.code === 'PO_HARD_DELETE_FORBIDDEN'
  );

  // 2. Dependencies endpoint lists explicit blockers & redacts currency for non-financial admin; blocks staff (403)
  const depStaffBlocked = await fetch(`${baseUrl}/api/purchase-orders/${poId}/dependencies`, {
    headers: { Authorization: `Bearer ${tokens.manager}` },
  });
  assert.equal(depStaffBlocked.status, 403);

  const depOps = await fetch(`${baseUrl}/api/purchase-orders/${poId}/dependencies`, {
    headers: { Authorization: `Bearer ${tokens.opsAdmin}` },
  });
  assert.equal(depOps.status, 200);
  const depOpsBody = await depOps.json();
  assert.equal(depOpsBody.canHardDelete, false);
  assert.ok(depOpsBody.blockers.some((b: any) => b.type === 'POSTED_GRN'));
  assert.equal(depOpsBody.totals, undefined, 'Non-financial admin must not receive financial dependency totals');

  // 3. Even with soldQuantity === 0, GRN reversal MUST block when reservedQuantity > 0 or downstream StockMovement exists
  store.batches.get(String(batchId)).reservedQuantity = 2;
  const checkReserved = await inspectGrnReversalEligibility(String(grId));
  assert.equal(checkReserved.eligible, false);
  assert.ok(checkReserved.blockers.some((msg) => msg.includes('reservedQuantity')));
  store.batches.get(String(batchId)).reservedQuantity = 0;

  store.stockMovements.push({ _id: new mongoose.Types.ObjectId(), batchId, reason: 'manual_adjustment', quantity: -1 });
  const checkMove = await inspectGrnReversalEligibility(String(grId));
  assert.equal(checkMove.eligible, false);
  assert.ok(checkMove.blockers.some((msg) => msg.includes('downstream stock movement')));
  store.stockMovements.length = 0;

  // 4. Clean GRN reversal works safely with compensatory OUT movement, quarantines batch & updates balances
  const revGrnRes = await fetch(`${baseUrl}/api/purchase-orders/${poId}/goods-receipts/${grId}/reverse`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({ reason: 'Wrong vendor PO billed in staging' }),
  });
  assert.equal(revGrnRes.status, 200);
  assert.equal(store.goodsReceipts.get(String(grId)).status, 'REVERSED');
  assert.equal(store.batches.get(String(batchId)).availableQuantity, 0);
  assert.equal(store.batches.get(String(batchId)).status, 'quarantined');
  assert.equal(store.products.get(String(prodId)).stockQuantity, 0);
  assert.equal(store.suppliers.get(String(supId)).outstandingPayablePaise, 0);
  assert.ok(store.stockMovements.some((m) => m.type === 'OUT' && m.reason === 'audit_correction' && m.quantity === -10));
});

test('Phase 1.6: Non-mutating Dry-Run Staging Reconciliation reproduces exact Sri Rajasekar figures (SPAY split + orphan GRNs)', () => {
  const supId = '6b019ae6ea7cf63ab6d31571';
  const po1Id = '6b16baeb26b89815e57790ef';
  const po2Id = '6b23812ccb10b5b491d5310f';
  const delPo1Id = '6b16baeb0000000000000001';
  const delPo2Id = '6b23812c0000000000000002';

  const report = buildSupplierPoReconciliationDryRun({
    suppliers: [{ _id: supId, name: 'Sri Rajasekar', code: 'SUP-001', outstandingPayablePaise: 5755080 }],
    purchaseOrders: [
      { _id: po1Id, poNumber: 'PO-20261207-0002', supplierId: supId, status: 'CLOSED', expectedTotalPaise: 5306189, totalReceivedAmountPaise: 5306189, allocatedExpenseTotalPaise: 500000, paidAmountPaise: 10256189, balancePaise: 0 },
      { _id: po2Id, poNumber: 'PO-20261217-0002', supplierId: supId, status: 'CLOSED', expectedTotalPaise: 4950000, totalReceivedAmountPaise: 4950000, allocatedExpenseTotalPaise: 140000, paidAmountPaise: 0, balancePaise: 4950000 },
    ],
    goodsReceipts: [
      { _id: 'gr1', receiptNumber: 'GR-20261207-0001', purchaseOrderId: po1Id, supplierId: supId, status: 'POSTED', totalExpectedCostPaise: 5306189 },
      { _id: 'gr2', receiptNumber: 'GR-20261217-0002', purchaseOrderId: po2Id, supplierId: supId, status: 'POSTED', totalExpectedCostPaise: 4950000 },
      { _id: 'ogr1', receiptNumber: 'GR-20261207-0002', purchaseOrderId: delPo1Id, supplierId: supId, status: 'POSTED', totalExpectedCostPaise: 805080 },
      { _id: 'ogr2', receiptNumber: 'GR-20261217-0001', purchaseOrderId: delPo2Id, supplierId: supId, status: 'POSTED', totalExpectedCostPaise: 4950000 },
    ],
    batches: [
      { _id: 'b1', batchNumber: '0003-7272', goodsReceiptId: 'ogr1', productId: 'p1', receivedQuantity: 2, availableQuantity: 2, soldQuantity: 0, reservedQuantity: 0, settledQuantity: 0, returnedQuantity: 0 },
      { _id: 'b2', batchNumber: '0001-2d2c', goodsReceiptId: 'ogr2', productId: 'p2', receivedQuantity: 5, availableQuantity: 5, soldQuantity: 0, reservedQuantity: 0, settledQuantity: 0, returnedQuantity: 0 },
    ],
    products: [
      { _id: 'p1', name: 'Prod 1', baseStockUnit: 'pkg', stockQuantity: 2 },
      { _id: 'p2', name: 'Prod 2', baseStockUnit: 'bag', stockQuantity: 5 },
    ],
    purchaseExpenses: [],
    supplierPayments: [
      {
        _id: 'spay1',
        paymentNumber: 'SPAY-20261217-0001',
        supplierId: supId,
        amountPaise: 10256189,
        verificationStatus: 'VERIFIED',
        poAllocations: [{ purchaseOrderId: po1Id, allocatedAmountPaise: 10256189 }],
      },
    ],
    supplierReturns: [],
    stockMovements: [],
  });

  assert.equal(report.dryRunOnly, true);
  assert.equal(report.mutationsExecuted, 0);
  const spayPlan = report.paymentReallocationPlans.find((p: any) => p.paymentNumber === 'SPAY-20261217-0001');
  assert.ok(spayPlan);
  assert.equal(spayPlan.currentlyOverAllocated, true);
  assert.equal(spayPlan.proposedAllocations[0].afterAllocatedPaise, 5306189);
  assert.equal(spayPlan.proposedAllocations[1].afterAllocatedPaise, 4950000);
  assert.equal(report.orphanSummary.orphanGrnCount, 2);
  assert.equal(report.orphanSummary.allOrphanBatchesEligibleForAuditedVoid, true);

  const sriSummary = report.supplierComparisons.find((s: any) => s.supplierName === 'Sri Rajasekar');
  assert.equal(sriSummary.before.directoryStoredPayablePaise, 5755080);
  assert.equal(sriSummary.before.orphanGrnLiabilityPaise, 5755080);
  assert.equal(sriSummary.afterOptionA_VoidOrphansAndSplitSpay.outstandingPayablePaise, 0);
  assert.equal(sriSummary.afterOptionB_RetainOrphansAndSplitSpay.outstandingPayablePaise, 5755080);
});
