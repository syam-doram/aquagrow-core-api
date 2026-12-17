import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import { ROLES } from '../constants/roles.js';
import { Batch, Product } from '../db.js';
import { invalidateRolePermissionCache } from '../middleware/auth.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { ConsignmentSettlement } from '../models/consignmentSettlement.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { PurchaseShipment } from '../models/purchaseShipment.js';
import { ShopRole } from '../models/role.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { StockMovement } from '../models/stockMovement.js';
import { Supplier } from '../models/supplier.js';
import { SupplierPayment } from '../models/supplierPayment.js';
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
  if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId) && !(cond instanceof RegExp)) {
    if ('$in' in cond) return new Set((cond.$in || []).map(normalizeVal)).has(nActual);
    if ('$nin' in cond) return !new Set((cond.$nin || []).map(normalizeVal)).has(nActual);
    if ('$ne' in cond) return nActual !== normalizeVal(cond.$ne);
    if ('$gt' in cond) return Number(actual || 0) > Number(cond.$gt);
    if ('$gte' in cond) return nActual >= normalizeVal(cond.$gte);
    if ('$lte' in cond) return nActual <= normalizeVal(cond.$lte);
    if ('$exists' in cond) return Boolean(actual !== undefined) === Boolean(cond.$exists);
  }
  if (cond instanceof RegExp) return cond.test(String(actual || ''));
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

function createPhase3Harness(t: any) {
  const store = {
    companies: new Map<string, any>(),
    suppliers: new Map<string, any>(),
    products: new Map<string, any>(),
    batches: new Map<string, any>(),
    purchaseOrders: new Map<string, any>(),
    goodsReceipts: new Map<string, any>(),
    supplierPayments: new Map<string, any>(),
    purchaseExpenses: new Map<string, any>(),
    shipments: new Map<string, any>(),
    supplierReturns: new Map<string, any>(),
    consignmentSettlements: new Map<string, any>(),
    roles: new Map<string, any>(),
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
    q.skip = (n: number) => {
      if (Array.isArray(val)) val = val.slice(n);
      return wrapQuery(val);
    };
    q.limit = (n: number) => {
      if (Array.isArray(val)) val = val.slice(0, n);
      return wrapQuery(val);
    };
    q.select = () => q;
    q.lean = () => q;
    q.populate = () => q;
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
  bindMapModel(Supplier, store.suppliers, true);
  bindMapModel(Product, store.products);
  bindMapModel(Batch, store.batches);
  bindMapModel(PurchaseOrder, store.purchaseOrders, true);
  bindMapModel(GoodsReceipt, store.goodsReceipts, true);
  bindMapModel(SupplierPayment, store.supplierPayments, true);
  bindMapModel(PurchaseExpense, store.purchaseExpenses, true);
  bindMapModel(PurchaseShipment, store.shipments);
  bindMapModel(SupplierReturn, store.supplierReturns, true);
  bindMapModel(ConsignmentSettlement, store.consignmentSettlements, true);
  t.mock.method(ShopRole, 'findOne', (filter: any = {}) => {
    const hit = Array.from(store.roles.values()).find((r) => matchesFilter(r, filter));
    return wrapQuery(hit || null);
  });
  t.mock.method(StockMovement, 'find', () => wrapQuery([]));

  invalidateRolePermissionCache();
  return store;
}

test('Phase 3 Supplier Directory KPIs, filters, sorting, orphan GRNs, rate history, ledger, advance allocation, PDF & RBAC', async (t) => {
  const store = createPhase3Harness(t);

  invalidateRolePermissionCache();

  const superToken = signAccess({ id: 'owner1', email: 'owner@kakatiya.in', role: ROLES.SUPER_ADMIN });
  const opsViewerToken = signAccess({ id: 'ops1', email: 'stock@kakatiya.in', role: ROLES.STOCK_STAFF });
  const opsAdminToken = signAccess({ id: 'opsadmin1', email: 'opsadmin@kakatiya.in', role: ROLES.OPERATIONS_ADMIN });

  // Seed Companies
  const comp1Id = new mongoose.Types.ObjectId();
  store.companies.set(String(comp1Id), {
    _id: comp1Id,
    name: 'CPF India Pvt Ltd',
    code: 'CPF',
    isActive: true,
  });

  // Seed Suppliers (2 active + 1 inactive)
  const sup1Id = new mongoose.Types.ObjectId(); // Overdue + Orphan GRN + Advance + Rate history
  const sup2Id = new mongoose.Types.ObjectId(); // Open PO commitment only, zero payable
  const sup3Id = new mongoose.Types.ObjectId(); // Inactive settled supplier

  store.suppliers.set(String(sup1Id), {
    _id: sup1Id,
    tenantId: 'shop',
    code: 'SUP-0001',
    name: 'Sri Rajasekar Aqua Agency',
    supplierType: 'distributor',
    companyIds: [comp1Id],
    phoneNumber: '9848011122',
    city: 'Bhimavaram',
    state: 'Andhra Pradesh',
    address: 'Plot 14, Aquaculture Plaza',
    gstin: '37AABCS1234F1Z5',
    paymentTermsDays: 10,
    documents: [],
    bankDetails: { accountName: 'Sri Rajasekar', bankName: 'SBI', accountNumber: '1234567890', ifsc: 'SBIN0001234' },
    isActive: true,
  });

  store.suppliers.set(String(sup2Id), {
    _id: sup2Id,
    tenantId: 'shop',
    code: 'SUP-0002',
    name: 'Godavari Feeds Depot',
    supplierType: 'wholesaler',
    companyIds: [comp1Id],
    phoneNumber: '9848033344',
    city: 'Eluru',
    state: 'Andhra Pradesh',
    gstin: '37AABCG9999K1Z2',
    paymentTermsDays: 15,
    documents: [],
    isActive: true,
  });

  store.suppliers.set(String(sup3Id), {
    _id: sup3Id,
    tenantId: 'shop',
    code: 'SUP-0003',
    name: 'Archive Old Agency',
    supplierType: 'dealer',
    companyIds: [],
    phoneNumber: '9848099900',
    city: 'Kakinada',
    isActive: false,
  });

  // Seed 2 Products (Product A has 2 purchase events + batch landed cost; Product B has ZERO purchases)
  const prodAId = new mongoose.Types.ObjectId();
  const prodBId = new mongoose.Types.ObjectId();

  store.products.set(String(prodAId), {
    _id: prodAId,
    sku: 'CPF-VIR-500',
    name: 'Virkon Aquatic',
    category: 'medicine',
    companyId: comp1Id,
    company: 'CPF India Pvt Ltd',
    preferredSupplierId: sup1Id,
    packageType: 'bottle',
    packSize: 500,
    packSizeUnit: 'g',
    baseStockUnit: 'g',
    purchaseRatePaise: 70000, // Existing Product Master cost MUST NOT be overwritten
    mrpPaise: 120000,
    isActive: true,
  });

  store.products.set(String(prodBId), {
    _id: prodBId,
    sku: 'CPF-PRO-002',
    name: 'New Probiotic Unpurchased',
    category: 'probiotic',
    companyId: comp1Id,
    company: 'CPF India Pvt Ltd',
    supplierIds: [sup1Id],
    packageType: 'packet',
    packSize: 1,
    packSizeUnit: 'kg',
    baseStockUnit: 'g',
    purchaseRatePaise: 0,
    mrpPaise: 0,
    isActive: true,
  });

  // PO-1 (Older, overdue) & PO-2 (Newer, higher rate) for sup1 + PO-3 (Open Commitment) for sup2
  const po1Id = new mongoose.Types.ObjectId();
  const po2Id = new mongoose.Types.ObjectId();
  const po3Id = new mongoose.Types.ObjectId();
  const missingPoId = new mongoose.Types.ObjectId(); // Deleted/Orphaned PO id for Orphan GRN visibility

  const dec01 = new Date('2026-12-01T10:00:00+05:30');
  const dec12 = new Date('2026-12-12T10:00:00+05:30');
  const dec14 = new Date('2026-12-14T11:00:00+05:30');

  store.purchaseOrders.set(String(po1Id), {
    _id: po1Id,
    tenantId: 'shop',
    poNumber: 'PO-20261201-0001',
    supplierId: sup1Id,
    ownershipType: 'OWNED',
    status: 'CLOSED',
    orderDate: dec01,
    paymentTermsDays: 7,
    paymentDueDate: new Date('2026-12-08T23:59:59+05:30'), // Overdue as of 2026-12-17
    totalExpectedAmountPaise: 850000, // 10 bottles @ Rs.850.00 = Rs.8,500.00
    paidAmountPaise: 0,
    paymentStatus: 'unpaid',
    items: [
      {
        productId: prodAId,
        sku: 'CPF-VIR-500',
        productName: 'Virkon Aquatic',
        orderedPackages: 10,
        orderedQty: 5000,
        receivedPackages: 10,
        receivedQty: 5000,
        ratePerPackagePaise: 85000,
        lineTotalPaise: 850000,
        gstPercent: 18,
        gstInclusive: true,
        mrpPerPackagePaise: 120000,
      },
    ],
  });

  store.purchaseOrders.set(String(po2Id), {
    _id: po2Id,
    tenantId: 'shop',
    poNumber: 'PO-20261212-0002',
    supplierId: sup1Id,
    ownershipType: 'OWNED',
    status: 'RECEIVED_COMPLETE',
    orderDate: dec12,
    paymentTermsDays: 30,
    paymentDueDate: new Date('2027-01-11T23:59:59+05:30'),
    totalExpectedAmountPaise: 932200, // 10 bottles @ Rs.932.20 = Rs.9,322.00
    paidAmountPaise: 0,
    paymentStatus: 'unpaid',
    items: [
      {
        productId: prodAId,
        sku: 'CPF-VIR-500',
        productName: 'Virkon Aquatic',
        orderedPackages: 10,
        orderedQty: 5000,
        receivedPackages: 10,
        receivedQty: 5000,
        ratePerPackagePaise: 93220,
        lineTotalPaise: 932200,
        gstPercent: 18,
        gstInclusive: true,
        mrpPerPackagePaise: 125000,
      },
    ],
  });

  // Open Approved PO for sup2 (not received yet -> openPoCommitmentPaise = 400000, zero GRN liability)
  store.purchaseOrders.set(String(po3Id), {
    _id: po3Id,
    tenantId: 'shop',
    poNumber: 'PO-20261214-0003',
    supplierId: sup2Id,
    ownershipType: 'OWNED',
    status: 'APPROVED',
    orderDate: dec14,
    paymentTermsDays: 15,
    totalExpectedAmountPaise: 400000,
    paidAmountPaise: 0,
    paymentStatus: 'unpaid',
    items: [],
  });

  // GRNs for PO-1, PO-2, PLUS 1 Orphan GRN under sup1 (Rs.5,000)
  const grn1Id = new mongoose.Types.ObjectId();
  const grn2Id = new mongoose.Types.ObjectId();
  const grnOrphanId = new mongoose.Types.ObjectId();
  const batch1Id = new mongoose.Types.ObjectId();
  const batch2Id = new mongoose.Types.ObjectId();

  store.goodsReceipts.set(String(grn1Id), {
    _id: grn1Id,
    tenantId: 'shop',
    receiptNumber: 'GRN-20261201-0001',
    purchaseOrderId: po1Id,
    supplierId: sup1Id,
    ownershipType: 'owned',
    status: 'POSTED',
    supplierInvoiceNumber: 'SR-INV-101',
    receiptDate: dec01,
    totalExpectedCostPaise: 850000,
    items: [
      {
        productId: prodAId,
        batchId: batch1Id,
        batchNumber: 'VIR-B01',
        manufactureDate: new Date('2026-06-01T00:00:00Z'),
        expiryDate: new Date('2028-06-01T00:00:00Z'),
        acceptedQty: 5000,
        acceptedPackages: 10,
        purchaseRatePaise: 170,
        mrpPaise: 120000,
      },
    ],
  });

  store.goodsReceipts.set(String(grn2Id), {
    _id: grn2Id,
    tenantId: 'shop',
    receiptNumber: 'GRN-20261212-0002',
    purchaseOrderId: po2Id,
    supplierId: sup1Id,
    ownershipType: 'owned',
    status: 'POSTED',
    supplierInvoiceNumber: 'SR-INV-202',
    receiptDate: dec12,
    totalExpectedCostPaise: 932200,
    items: [
      {
        productId: prodAId,
        batchId: batch2Id,
        batchNumber: 'VIR-B02',
        manufactureDate: new Date('2026-09-01T00:00:00Z'),
        expiryDate: new Date('2028-09-01T00:00:00Z'),
        acceptedQty: 5000,
        acceptedPackages: 10,
        purchaseRatePaise: 186,
        mrpPaise: 125000,
      },
    ],
  });

  store.goodsReceipts.set(String(grnOrphanId), {
    _id: grnOrphanId,
    tenantId: 'shop',
    receiptNumber: 'GRN-20261205-ORPHAN',
    purchaseOrderId: missingPoId, // Orphan GRN!
    supplierId: sup1Id,
    ownershipType: 'owned',
    status: 'POSTED',
    receiptDate: new Date('2026-12-05T12:00:00+05:30'),
    totalExpectedCostPaise: 500000, // Rs.5,000.00
    items: [],
  });

  // Batches for VIR-B01 and VIR-B02 with per-base-unit landedCostPaise (500 g per bottle):
  // VIR-B02: base landed cost = 190 paise/g => 500 * 190 = 95,000 paise/bottle (Rs.950.00)
  store.batches.set(String(batch1Id), {
    _id: batch1Id,
    productId: prodAId,
    supplierId: sup1Id,
    purchaseOrderId: po1Id,
    goodsReceiptId: grn1Id,
    batchNumber: 'VIR-B01',
    manufactureDate: new Date('2026-06-01T00:00:00Z'),
    expiryDate: new Date('2028-06-01T00:00:00Z'),
    purchaseRatePaise: 170,
    allocatedExpensePaise: 0,
    landedCostPaise: 170,
    createdAt: dec01,
  });
  store.batches.set(String(batch2Id), {
    _id: batch2Id,
    productId: prodAId,
    supplierId: sup1Id,
    purchaseOrderId: po2Id,
    goodsReceiptId: grn2Id,
    batchNumber: 'VIR-B02',
    manufactureDate: new Date('2026-09-01T00:00:00Z'),
    expiryDate: new Date('2028-09-01T00:00:00Z'),
    purchaseRatePaise: 186,
    allocatedExpensePaise: 20000,
    landedCostPaise: 190,
    createdAt: dec12,
  });

  // Third-party transport expense on PO-2 (MUST NOT increase supplier payable)
  store.purchaseExpenses.set('exp1', {
    _id: new mongoose.Types.ObjectId(),
    tenantId: 'shop',
    purchaseOrderId: po2Id,
    expenseType: 'transport',
    amountPaise: 20000,
    payableTo: 'THIRD_PARTY',
    status: 'POSTED',
  });

  // Verified partial payment on Dec 03 (Rs.2,500 against PO-1)
  store.supplierPayments.set('pay1', {
    _id: new mongoose.Types.ObjectId(),
    tenantId: 'shop',
    paymentNumber: 'SPAY-20261203-0001',
    supplierId: sup1Id,
    purchaseOrderId: po1Id,
    amountPaise: 250000,
    unallocatedAmountPaise: 0,
    poAllocations: [{ purchaseOrderId: po1Id, poNumber: 'PO-20261201-0001', allocatedAmountPaise: 250000 }],
    allocationMode: 'single_po',
    method: 'UPI',
    referenceNumber: 'UTR-1001',
    verificationStatus: 'VERIFIED',
    chequeClearanceStatus: 'NA',
    paidAt: new Date('2026-12-03T15:00:00+05:30'),
  });

  // Verified Advance payment on Dec 13 (Rs.6,000 parked as unallocated advance)
  const advPayId = new mongoose.Types.ObjectId();
  store.supplierPayments.set(String(advPayId), {
    _id: advPayId,
    tenantId: 'shop',
    paymentNumber: 'SPAY-20261213-0002',
    supplierId: sup1Id,
    amountPaise: 600000,
    unallocatedAmountPaise: 600000,
    poAllocations: [],
    advanceAllocations: [],
    allocationMode: 'advance',
    method: 'NEFT',
    referenceNumber: 'NEFT-ADV-01',
    verificationStatus: 'VERIFIED',
    chequeClearanceStatus: 'NA',
    paidAt: new Date('2026-12-13T12:00:00+05:30'),
  });

  // 1. Directory KPIs, Filtering, Sorting & Pagination
  const dirRes = await fetch(`${baseUrl}/api/suppliers?paginate=true&isActive=all&sortBy=outstanding&sortDir=desc`, {
    headers: { Authorization: `Bearer ${superToken}` },
  });
  assert.equal(dirRes.status, 200);
  const dirData: any = await dirRes.json();
  assert.equal(dirData.total, 3);
  assert.equal(dirData.summary.totalSuppliers, 3);
  assert.equal(dirData.summary.activeSuppliers, 2);
  // sup1 booked GRNs = 850000 + 932200 + 500000 (orphan) = 2,282,200 paise (Rs.22,822)
  assert.equal(dirData.summary.totalBookedPurchasesPaise, 2282200);
  // sup1 verified cash paid = 250000 + 600000 = 850000 paise (Rs.8,500)
  assert.equal(dirData.summary.totalVerifiedPaymentsPaise, 850000);
  // sup1 unallocated advance = 600000 paise (Rs.6,000)
  assert.equal(dirData.summary.unallocatedAdvancePaise, 600000);
  // sup1 outstanding payable = 2282200 - 250000 (only allocated reduces liability!) = 2,032,200 paise
  assert.equal(dirData.summary.outstandingPayablePaise, 2032200);
  // sup1 overdue = PO-1 remaining (850000 - 250000 = 600000)
  assert.equal(dirData.summary.overduePayablePaise, 600000);
  // sup2 open PO commitment = 400000
  assert.equal(dirData.summary.openPoCommitmentPaise, 400000);
  assert.equal(dirData.items[0].code, 'SUP-0001');
  assert.deepEqual(dirData.items[0].companyNames, ['CPF India Pvt Ltd']);

  // Non-financial viewer gets directory without financial KPIs or confidential supplier fields
  const opsDirRes = await fetch(`${baseUrl}/api/suppliers?paginate=true`, {
    headers: { Authorization: `Bearer ${opsViewerToken}` },
  });
  assert.equal(opsDirRes.status, 200);
  const opsDirData: any = await opsDirRes.json();
  assert.equal(opsDirData.summary.totalSuppliers, 3);
  assert.equal(opsDirData.summary.activeSuppliers, 2);
  assert.equal(opsDirData.summary.outstandingPayablePaise, undefined);
  const opsSup1 = opsDirData.items.find((i: any) => i.code === 'SUP-0001');
  assert.ok(opsSup1);
  assert.equal(opsSup1.gstin, undefined);
  assert.equal(opsSup1.bankDetails, undefined);
  assert.equal(opsSup1.outstandingPayablePaise, undefined);
  assert.equal(opsSup1.totalPurchaseOrders, 2);

  // 2. Profile Purchases Tab + Unresolved Orphan GRNs (Option B visibility)
  const purRes = await fetch(`${baseUrl}/api/suppliers/${sup1Id}/purchases?enriched=true`, {
    headers: { Authorization: `Bearer ${superToken}` },
  });
  assert.equal(purRes.status, 200);
  const purData: any = await purRes.json();
  assert.equal(purData.purchaseOrders.length, 2);
  assert.equal(purData.orphanGrns.length, 1);
  assert.equal(purData.orphanGrns[0].receiptNumber, 'GRN-20261205-ORPHAN');
  assert.equal(purData.orphanGrns[0].reconciliationRequired, true);
  assert.equal(purData.orphanGrns[0].totalExpectedCostPaise, 500000);

  // 3. Products & Purchase Rate History (no fabricated zero rates, no Product Master overwrite)
  const prodRes = await fetch(`${baseUrl}/api/suppliers/${sup1Id}/products`, {
    headers: { Authorization: `Bearer ${superToken}` },
  });
  assert.equal(prodRes.status, 200);
  const prodData: any = await prodRes.json();
  const itemA = prodData.products.find((p: any) => p.sku === 'CPF-VIR-500');
  const itemB = prodData.products.find((p: any) => p.sku === 'CPF-PRO-002');
  assert.equal(itemA.latestPurchaseRatePaise, 93220);
  assert.equal(itemA.previousPurchaseRatePaise, 85000);
  assert.equal(itemA.rateDiffPaise, 8220);
  assert.equal(itemA.latestBatchLandedCostPaise, 95000); // 190 paise/g * 500g bottle = Rs.950
  assert.equal(itemB.latestPurchaseRatePaise, null); // Must NOT fabricate 0
  assert.equal(itemB.previousPurchaseRatePaise, null);
  assert.equal(store.products.get(String(prodAId)).purchaseRatePaise, 70000); // Product Master untouched!

  const histRes = await fetch(`${baseUrl}/api/suppliers/${sup1Id}/products/${prodAId}/history`, {
    headers: { Authorization: `Bearer ${superToken}` },
  });
  assert.equal(histRes.status, 200);
  const histData: any = await histRes.json();
  assert.equal(histData.history.length, 2);
  assert.equal(histData.history[0].poNumber, 'PO-20261212-0002');
  assert.equal(histData.history[0].batchNumber, 'VIR-B02');
  assert.equal(histData.history[0].allocatedExpenseSharePaise, 20000);

  // Non-financial viewer gets product catalog without confidential purchase rates
  const opsProdRes = await fetch(`${baseUrl}/api/suppliers/${sup1Id}/products`, {
    headers: { Authorization: `Bearer ${opsViewerToken}` },
  });
  assert.equal(opsProdRes.status, 200);
  const opsProdData: any = await opsProdRes.json();
  const opsItemA = opsProdData.products.find((p: any) => p.sku === 'CPF-VIR-500');
  assert.equal(opsItemA.latestPurchaseRatePaise, undefined);
  assert.equal(opsItemA.latestBatchLandedCostPaise, undefined);

  // 4. Advance Allocation + Ledger Opening/Closing Balance + PDF + RBAC
  // Allocate Rs.4,000 of the Dec 13 Rs.6,000 advance against PO-1 (no duplicate cash outflow!)
  const allocRes = await fetch(`${baseUrl}/api/suppliers/${sup1Id}/advances/allocate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      paymentId: String(advPayId),
      poAllocations: [{ purchaseOrderId: String(po1Id), amountPaise: 400000 }],
    }),
  });
  assert.equal(allocRes.status, 200);

  // Query Ledger window 2026-12-10 to 2026-12-20
  // Before Dec 10: PO-1 GRN (+850000) - SPAY-0001 (-250000) + Orphan GRN (+500000) = 1,100,000 paise (Rs.11,000)
  // In window: PO-2 GRN (+932200), Advance parked (debit=0), Advance allocation (-400000)
  // Closing Balance: 1,100,000 + 932,200 - 400,000 = 1,632,200 paise == outstandingPayablePaise!
  const ledgerRes = await fetch(`${baseUrl}/api/suppliers/${sup1Id}/ledger?from=2026-12-10&to=2026-12-20`, {
    headers: { Authorization: `Bearer ${superToken}` },
  });
  assert.equal(ledgerRes.status, 200);
  const ledger: any = await ledgerRes.json();
  assert.equal(ledger.openingBalancePaise, 1100000);
  assert.equal(ledger.periodCreditsPaise, 932200);
  assert.equal(ledger.periodDebitsPaise, 400000);
  assert.equal(ledger.closingBalancePaise, 1632200);
  assert.equal(ledger.outstandingPaise, 1632200);
  assert.equal(ledger.unallocatedAdvancePaise, 200000); // Rs.2,000 remaining unallocated
  const allocEntry = ledger.entries.find((e: any) => e.type === 'AdvanceAllocation');
  assert.ok(allocEntry, 'Ledger must contain AdvanceAllocation entry');
  assert.equal(allocEntry.totalCashOutflowPaise, 0, 'Advance allocation must record zero new cash outflow');

  // Statement PDF returns valid %PDF- bytes
  const pdfRes = await fetch(`${baseUrl}/api/suppliers/${sup1Id}/statement.pdf?from=2026-12-10&to=2026-12-20`, {
    headers: { Authorization: `Bearer ${superToken}` },
  });
  assert.equal(pdfRes.status, 200);
  assert.match(String(pdfRes.headers.get('content-type')), /application\/pdf/);
  const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
  assert.equal(pdfBuf.subarray(0, 5).toString('utf8'), '%PDF-');
  assert.ok(pdfBuf.length > 2000);

  // Non-financial viewer receives 403 on Ledger & Statement PDF; OPERATIONS_ADMIN also gets 403 on Ledger/PDF and redacted Purchases
  const opsLedgerRes = await fetch(`${baseUrl}/api/suppliers/${sup1Id}/ledger`, {
    headers: { Authorization: `Bearer ${opsViewerToken}` },
  });
  assert.equal(opsLedgerRes.status, 403);
  const opsPdfRes = await fetch(`${baseUrl}/api/suppliers/${sup1Id}/statement.pdf`, {
    headers: { Authorization: `Bearer ${opsViewerToken}` },
  });
  assert.equal(opsPdfRes.status, 403);

  const opsAdminPurRes = await fetch(`${baseUrl}/api/suppliers/${sup1Id}/purchases?enriched=true`, {
    headers: { Authorization: `Bearer ${opsAdminToken}` },
  });
  assert.equal(opsAdminPurRes.status, 200);
  const opsAdminPurData: any = await opsAdminPurRes.json();
  assert.equal(opsAdminPurData.purchaseOrders[0].totalSupplierPayablePaise, undefined);
  assert.equal(opsAdminPurData.orphanGrns[0].totalExpectedCostPaise, undefined);

  // 5. Documents Tab (POST agreement + GET merged docs with non-financial redaction)
  const docPostRes = await fetch(`${baseUrl}/api/suppliers/${sup1Id}/documents`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: '2026 Annual Rate Agreement',
      documentType: 'agreement',
      url: 'https://storage.example.com/agreements/sr-2026.pdf',
      notes: 'Confidential 10-day credit terms',
    }),
  });
  assert.equal(docPostRes.status, 201);

  const opsDocsRes = await fetch(`${baseUrl}/api/suppliers/${sup1Id}/documents`, {
    headers: { Authorization: `Bearer ${opsViewerToken}` },
  });
  assert.equal(opsDocsRes.status, 200);
  const opsDocsData: any = await opsDocsRes.json();
  // Financial notes/attachments are withheld from non-financial viewers
  const opsAgreeDoc = opsDocsData.documents.find((d: any) => d.title === '2026 Annual Rate Agreement');
  assert.ok(!opsAgreeDoc || !opsAgreeDoc.notes);
});
