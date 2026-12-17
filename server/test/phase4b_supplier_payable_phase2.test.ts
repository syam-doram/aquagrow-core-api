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
import { ShopRole } from '../models/role.js';
import { SaleReturn } from '../models/saleReturn.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { StockMovement } from '../models/stockMovement.js';
import { Supplier } from '../models/supplier.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import { SupplierPurchaseInvoice } from '../models/supplierPurchaseInvoice.js';
import { SupplierReturn } from '../models/supplierReturn.js';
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
  if (Array.isArray(actual)) return actual.some((el) => valueMatchesCond(el, cond));
  const nActual = normalizeVal(actual);
  if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId)) {
    if ('$in' in cond) return new Set((cond.$in || []).map(normalizeVal)).has(nActual);
    if ('$nin' in cond) return !new Set((cond.$nin || []).map(normalizeVal)).has(nActual);
    if ('$ne' in cond) return nActual !== normalizeVal(cond.$ne);
    if ('$gt' in cond) return Number(actual || 0) > Number(cond.$gt);
    if ('$gte' in cond) return nActual >= normalizeVal(cond.$gte);
    if ('$lte' in cond) return nActual <= normalizeVal(cond.$lte);
    if ('$exists' in cond) return Boolean(actual !== undefined) === Boolean(cond.$exists);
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
    if (!valueMatchesCond(getPathValue(doc, k), cond)) return false;
  }
  return true;
}

function createPhase2Harness(t: any) {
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
      };
      if (Array.isArray(val)) val.forEach(pop);
      else pop(val);
      return q;
    };
    return q;
  }

  function attachSave(map: Map<string, any>, doc: any) {
    const cloned = deepClone(doc);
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

  function bindMapModel(Model: any, map: Map<string, any>, withSaveOnFind = false) {
    t.mock.method(Model, 'find', (filter: any = {}) => {
      const list = Array.from(map.values())
        .filter((d) => matchesFilter(d, filter))
        .map((d) => (withSaveOnFind ? attachSave(map, d) : deepClone(d)));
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
      return wrapQuery(Array.from(map.values()).filter((d) => matchesFilter(d, filter)).length);
    });
    t.mock.method(Model, 'create', async (docs: any) => {
      const arr = Array.isArray(docs) ? docs : [docs];
      const created = arr.map((d) => {
        const id = d._id || new mongoose.Types.ObjectId();
        const doc = { _id: id, ...deepClone(d), createdAt: d.createdAt || new Date() };
        map.set(String(id), doc);
        return attachSave(map, doc);
      });
      return Array.isArray(docs) ? created : created[0];
    });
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
    for (const d of arr) store.auditLogs.push({ _id: new mongoose.Types.ObjectId(), ...deepClone(d), createdAt: new Date() });
    return arr;
  });
  t.mock.method(AuditLog, 'find', (filter: any = {}) => wrapQuery(store.auditLogs.filter((a) => matchesFilter(a, filter)).map(deepClone)));

  bindMapModel(CompanyMaster, store.companies);
  bindMapModel(Supplier, store.suppliers);
  bindMapModel(Product, store.products);
  bindMapModel(Batch, store.batches, true);
  bindMapModel(PurchaseOrder, store.purchaseOrders, true);
  bindMapModel(GoodsReceipt, store.goodsReceipts, true);
  bindMapModel(SupplierPurchaseInvoice, store.supplierInvoices, true);
  bindMapModel(SupplierPayment, store.supplierPayments, true);
  bindMapModel(PurchaseExpense, store.purchaseExpenses, true);
  bindMapModel(PurchaseShipment, store.shipments, true);
  bindMapModel(SupplierReturn, store.supplierReturns, true);
  bindMapModel(ConsignmentSettlement, store.consignmentSettlements, true);
  bindMapModel(Invoice, store.invoices);
  bindMapModel(ShopErpOrder, store.shopErpOrders);
  bindMapModel(SaleReturn, store.saleReturns);
  t.mock.method(ShopRole, 'findOne', () => wrapQuery(null));
  t.mock.method(StockMovement, 'create', async () => []);
  t.mock.method(StockMovement, 'find', () => wrapQuery([]));
  t.mock.method(PurchaseOrder, 'findOneAndUpdate', (filter: any, update: any) => {
    const hit = Array.from(store.purchaseOrders.values()).find((d) => matchesFilter(d, filter));
    if (!hit) return wrapQuery(null);
    if (update.$set) Object.assign(hit, deepClone(update.$set));
    store.purchaseOrders.set(String(hit._id), hit);
    return wrapQuery(attachSave(store.purchaseOrders, hit));
  });

  return { store };
}

function makeTokens() {
  const mkId = () => new mongoose.Types.ObjectId().toString();
  return {
    owner: signAccess({ id: mkId(), role: ROLES.OWNER, col: 'admin', name: 'Owner', tenantId: 'shop' }),
    finance: signAccess({ id: mkId(), role: ROLES.FINANCE_ADMIN, col: 'admin', name: 'Finance', tenantId: 'shop' }),
    invAdmin: signAccess({ id: mkId(), role: ROLES.INVENTORY_ADMIN, col: 'admin', name: 'InvAdmin', tenantId: 'shop' }),
    staff: signAccess({ id: mkId(), role: ROLES.STOCK_STAFF, col: 'staff', name: 'Staff', tenantId: 'shop' }),
    farmer: signAccess({ id: mkId(), role: ROLES.FARMER, col: 'user', name: 'Farmer', tenantId: 'shop' }),
  };
}

test('Section 10.1: Cleared cheque subsequently bounced reverses PO & Supplier accounting effects with immutable audit trail', async (t) => {
  const { store } = createPhase2Harness(t);
  const tokens = makeTokens();
  const supId = new mongoose.Types.ObjectId();
  const poId = new mongoose.Types.ObjectId();
  const grId = new mongoose.Types.ObjectId();

  store.suppliers.set(String(supId), {
    _id: supId,
    name: 'ChequeBounce Feeds',
    code: 'SUP-CB',
    outstandingPayablePaise: 500000,
    unallocatedAdvancePaise: 0,
    paymentTermsDays: 15,
    status: 'active',
  });
  store.purchaseOrders.set(String(poId), {
    _id: poId,
    poNumber: 'PO-CB-01',
    supplierId: supId,
    purchaseType: 'owned',
    status: 'CLOSED',
    orderDate: new Date('2026-12-01T10:00:00Z'),
    confirmedPayablePaise: 500000,
    totalReceivedAmountPaise: 500000,
    paidAmountPaise: 0,
    balancePaise: 500000,
    paymentStatus: 'unpaid',
    items: [],
  });
  store.goodsReceipts.set(String(grId), {
    _id: grId,
    receiptNumber: 'GR-CB-01',
    purchaseOrderId: poId,
    supplierId: supId,
    ownershipType: 'owned',
    status: 'POSTED',
    totalExpectedCostPaise: 500000,
    items: [],
  });

  // Record Cheque cleared immediately -> verified & settled
  const recRes = await fetch(`${baseUrl}/api/purchase-orders/${poId}/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({
      amount: 5000,
      method: 'Cheque',
      chequeNumber: 'CHQ-1001',
      chequeBankName: 'HDFC Bank',
      chequeClearedImmediate: true,
    }),
  });
  assert.equal(recRes.status, 201);
  const recBody = await recRes.json();
  const payId = recBody.supplierPayment._id;
  assert.equal(recBody.supplierPayment.verificationStatus, 'VERIFIED');
  assert.equal(recBody.supplierPayment.chequeClearanceStatus, 'CLEARED');
  assert.equal(store.purchaseOrders.get(String(poId)).paymentStatus, 'paid');
  assert.equal(store.purchaseOrders.get(String(poId)).balancePaise, 0);
  assert.equal(store.suppliers.get(String(supId)).outstandingPayablePaise, 0);

  // Subsequently mark CLEARED cheque as BOUNCED -> reverses accounting effects
  const bounceRes = await fetch(`${baseUrl}/api/suppliers/payments/${payId}/cheque-status`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({ chequeClearanceStatus: 'BOUNCED', chequeBounceReason: 'Signature mismatch returned by clearing house' }),
  });
  assert.equal(bounceRes.status, 200);

  const payDoc = store.supplierPayments.get(String(payId));
  assert.equal(payDoc.verificationStatus, 'REJECTED');
  assert.equal(payDoc.chequeClearanceStatus, 'BOUNCED');
  assert.equal(payDoc.poAllocations[0].status, 'REVERSED');
  assert.ok(payDoc.statusHistory.some((h: any) => h.action === 'CHEQUE_BOUNCED'));
  assert.ok(store.auditLogs.some((a) => a.action === 'SUPPLIER_CHEQUE_BOUNCED' && String(a.documentId) === String(payId)));

  assert.equal(store.purchaseOrders.get(String(poId)).paidAmountPaise, 0);
  assert.equal(store.purchaseOrders.get(String(poId)).balancePaise, 500000);
  assert.equal(store.purchaseOrders.get(String(poId)).paymentStatus, 'unpaid');
  assert.equal(store.suppliers.get(String(supId)).outstandingPayablePaise, 500000);
});

test('Section 10.2 & 10.3 & 10.4: PO List payment/overdue/date filters, multi-PO slice isolation, complete TX detail, date-filtered history & parity', async (t) => {
  const { store } = createPhase2Harness(t);
  const tokens = makeTokens();
  const supId = new mongoose.Types.ObjectId();
  const po1Id = new mongoose.Types.ObjectId();
  const po2Id = new mongoose.Types.ObjectId();

  store.suppliers.set(String(supId), {
    _id: supId,
    name: 'Legacy Test Supplier',
    code: 'SUP-LEG',
    outstandingPayablePaise: 0,
    unallocatedAdvancePaise: 0,
    paymentTermsDays: 7,
    status: 'active',
  });

  // PO-1 closed & paid on Dec 07; PO-2 received & partially paid with overdue date in past
  store.purchaseOrders.set(String(po1Id), {
    _id: po1Id,
    poNumber: 'PO-20261207-0002',
    supplierId: supId,
    purchaseType: 'owned',
    status: 'CLOSED',
    orderDate: new Date('2026-12-07T08:00:00Z'),
    createdAt: new Date('2026-12-07T08:00:00Z'),
    paymentDueDate: new Date('2026-12-20T08:00:00Z'),
    confirmedPayablePaise: 5306189,
    totalExpectedAmountPaise: 5306189,
    totalReceivedAmountPaise: 5306189,
    paidAmountPaise: 5306189,
    balancePaise: 0,
    paymentStatus: 'paid',
    items: [],
  });
  store.purchaseOrders.set(String(po2Id), {
    _id: po2Id,
    poNumber: 'PO-20261217-0002',
    supplierId: supId,
    purchaseType: 'owned',
    status: 'CLOSED',
    orderDate: new Date('2026-12-17T08:00:00Z'),
    createdAt: new Date('2026-12-17T08:00:00Z'),
    paymentDueDate: new Date('2026-12-10T08:00:00Z'), // overdue!
    confirmedPayablePaise: 4950000,
    totalExpectedAmountPaise: 4950000,
    totalReceivedAmountPaise: 4950000,
    paidAmountPaise: 4000000,
    balancePaise: 950000,
    paymentStatus: 'partial',
    items: [],
  });
  store.goodsReceipts.set('g1', { _id: new mongoose.Types.ObjectId(), receiptNumber: 'GR-1', purchaseOrderId: po1Id, supplierId: supId, ownershipType: 'owned', status: 'POSTED', totalExpectedCostPaise: 5306189, receiptDate: new Date('2026-12-07T08:00:00Z') });
  store.goodsReceipts.set('g2', { _id: new mongoose.Types.ObjectId(), receiptNumber: 'GR-2', purchaseOrderId: po2Id, supplierId: supId, ownershipType: 'owned', status: 'POSTED', totalExpectedCostPaise: 4950000, receiptDate: new Date('2026-12-17T08:00:00Z') });

  // Multi-PO verified payment: Rs 53,061.89 on PO-1 + Rs 40,000.00 on PO-2 = Rs 93,061.89 total
  const multiPayId = new mongoose.Types.ObjectId();
  store.supplierPayments.set(String(multiPayId), {
    _id: multiPayId,
    paymentNumber: 'SPAY-MULTI-TEST',
    supplierId: supId,
    purchaseOrderId: po1Id,
    poAllocations: [
      { allocationEntryId: 'SPA-01', purchaseOrderId: po1Id, poNumber: 'PO-20261207-0002', allocatedAmountPaise: 5306189, allocatedAmount: 53061.89, status: 'ACTIVE' },
      { allocationEntryId: 'SPA-02', purchaseOrderId: po2Id, poNumber: 'PO-20261217-0002', allocatedAmountPaise: 4000000, allocatedAmount: 40000, status: 'ACTIVE' },
    ],
    amountPaise: 9306189,
    amount: 93061.89,
    allocatedAmountPaise: 9306189,
    unallocatedAmountPaise: 0,
    method: 'UPI',
    verificationStatus: 'VERIFIED',
    paidAt: new Date('2026-12-17T09:00:00Z'),
  });

  // Legacy payment on PO-1 missing verificationStatus field on Dec 02
  const legId = new mongoose.Types.ObjectId();
  store.supplierPayments.set(String(legId), {
    _id: legId,
    paymentNumber: 'SPAY-LEG-0001',
    supplierId: supId,
    purchaseOrderId: po1Id,
    poAllocations: [{ purchaseOrderId: po1Id, poNumber: 'PO-20261207-0002', allocatedAmountPaise: 0, status: 'ACTIVE' }],
    amountPaise: 0,
    method: 'Cash',
    paidAt: new Date('2026-12-02T09:00:00Z'),
  });

  // 1. PO-2 details & /payments show ONLY 4000000 allocated to PO-2 (never full 9306189!)
  const [po2DetailRes, po2PaysRes, fullTxRes, ledgerRes] = await Promise.all([
    fetch(`${baseUrl}/api/purchase-orders/${po2Id}`, { headers: { Authorization: `Bearer ${tokens.owner}` } }),
    fetch(`${baseUrl}/api/purchase-orders/${po2Id}/payments`, { headers: { Authorization: `Bearer ${tokens.owner}` } }),
    fetch(`${baseUrl}/api/suppliers/payments/${multiPayId}`, { headers: { Authorization: `Bearer ${tokens.owner}` } }),
    fetch(`${baseUrl}/api/suppliers/${supId}/ledger`, { headers: { Authorization: `Bearer ${tokens.owner}` } }),
  ]);
  assert.equal(po2DetailRes.status, 200);
  assert.equal(po2PaysRes.status, 200);
  assert.equal(fullTxRes.status, 200);
  assert.equal(ledgerRes.status, 200);

  const po2Detail = await po2DetailRes.json();
  const po2Pays = await po2PaysRes.json();
  const fullTx = await fullTxRes.json();
  const ledger = await ledgerRes.json();

  assert.equal(po2Detail.payments[0].amountPaise, 9306189);
  assert.equal(po2Detail.payments[0].allocatedToCurrentPoPaise, 4000000);
  assert.deepEqual(po2Detail.payableSummary, po2Pays.summary, 'GET /:id and GET /:id/payments must return identical canonical balances');
  assert.equal(po2Detail.payableSummary.paidAmountPaise, 4000000);
  assert.equal(po2Detail.payableSummary.remainingPayablePaise, 950000);

  // Ledger PO-2 row matches PO-level endpoint exact paise
  const ledgerPo2 = ledger.purchases.find((p: any) => String(p._id) === String(po2Id));
  assert.equal(ledgerPo2.paidAmountPaise, 4000000);
  assert.equal(ledgerPo2.balancePaise, 950000);
  assert.equal(ledger.outstandingPaise, 950000);

  // Full TX modal endpoint returns both linked POs
  assert.equal(fullTx.supplierPayment.poAllocations.length, 2);
  assert.equal(fullTx.linkedPurchaseOrders.length, 2);

  // 2. Date-filtered payment history excludes Dec 02 legacy payment when filtering Dec 10-20
  const datePaysRes = await fetch(`${baseUrl}/api/suppliers/payments?supplierId=${supId}&from=2026-12-10&to=2026-12-20`, {
    headers: { Authorization: `Bearer ${tokens.finance}` },
  });
  assert.equal(datePaysRes.status, 200);
  const datePays = await datePaysRes.json();
  assert.equal(datePays.length, 1);
  assert.equal(datePays[0].paymentNumber, 'SPAY-MULTI-TEST');

  // 3. PO list filters: overdue, partial, paid & date range
  const overduePosRes = await fetch(`${baseUrl}/api/purchase-orders?paymentStatus=overdue`, {
    headers: { Authorization: `Bearer ${tokens.finance}` },
  });
  assert.equal(overduePosRes.status, 200);
  const overduePos = await overduePosRes.json();
  assert.equal(overduePos.length, 1);
  assert.equal(overduePos[0].poNumber, 'PO-20261217-0002');
  assert.equal(overduePos[0].isOverdue, true);
  assert.ok(overduePos[0].overdueDays >= 1);

  const partialPosRes = await fetch(`${baseUrl}/api/purchase-orders?paymentStatus=partial&from=2026-12-15&to=2026-12-20`, {
    headers: { Authorization: `Bearer ${tokens.finance}` },
  });
  const partialPos = await partialPosRes.json();
  assert.equal(partialPos.length, 1);
  assert.equal(partialPos[0].poNumber, 'PO-20261217-0002');
});

test('Section 10.5: Non-financial & unauthorized roles cannot access confidential payment/payable info via APIs', async (t) => {
  const { store } = createPhase2Harness(t);
  const tokens = makeTokens();
  invalidateRolePermissionCache();

  const supId = new mongoose.Types.ObjectId();
  const poId = new mongoose.Types.ObjectId();
  const payId = new mongoose.Types.ObjectId();
  store.suppliers.set(String(supId), { _id: supId, name: 'Confidential Sup', outstandingPayablePaise: 120000, gstin: '36ABCDE1234F1Z5', status: 'active' });
  store.purchaseOrders.set(String(poId), {
    _id: poId,
    poNumber: 'PO-CONF-01',
    supplierId: supId,
    status: 'CLOSED',
    confirmedPayablePaise: 120000,
    totalExpectedAmountPaise: 120000,
    paidAmountPaise: 50000,
    balancePaise: 70000,
    paymentStatus: 'partial',
    items: [],
  });
  store.supplierPayments.set(String(payId), {
    _id: payId,
    paymentNumber: 'SPAY-CONF-01',
    supplierId: supId,
    purchaseOrderId: poId,
    amountPaise: 50000,
    poAllocations: [{ purchaseOrderId: poId, allocatedAmountPaise: 50000 }],
    verificationStatus: 'VERIFIED',
  });

  // 1. Direct payment / ledger endpoints return 403 for inventory_admin, staff & farmer
  for (const tok of [tokens.invAdmin, tokens.staff, tokens.farmer]) {
    const r1 = await fetch(`${baseUrl}/api/purchase-orders/${poId}/payments`, { headers: { Authorization: `Bearer ${tok}` } });
    const r2 = await fetch(`${baseUrl}/api/suppliers/payments`, { headers: { Authorization: `Bearer ${tok}` } });
    const r3 = await fetch(`${baseUrl}/api/suppliers/payments/${payId}`, { headers: { Authorization: `Bearer ${tok}` } });
    const r4 = await fetch(`${baseUrl}/api/suppliers/${supId}/ledger`, { headers: { Authorization: `Bearer ${tok}` } });
    assert.equal(r1.status, 403);
    assert.equal(r2.status, 403);
    assert.equal(r3.status, 403);
    assert.equal(r4.status, 403);
  }

  // 2. Non-financial inventory_admin viewing PO list/detail receives operational data with ZERO financial leakage
  const invListRes = await fetch(`${baseUrl}/api/purchase-orders`, { headers: { Authorization: `Bearer ${tokens.invAdmin}` } });
  const invDetailRes = await fetch(`${baseUrl}/api/purchase-orders/${poId}`, { headers: { Authorization: `Bearer ${tokens.invAdmin}` } });
  assert.equal(invListRes.status, 200);
  assert.equal(invDetailRes.status, 200);
  const invList = await invListRes.json();
  const invDetail = await invDetailRes.json();
  assert.equal(invList[0].confirmedPayablePaise, undefined);
  assert.equal(invList[0].paidAmountPaise, undefined);
  assert.equal(invList[0].balancePaise, undefined);
  assert.equal(invDetail.payableSummary, undefined);
  assert.equal(invDetail.payments, undefined);
  assert.deepEqual(invDetail.expenses, []);
});
