import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import { ROLES } from '../constants/roles.js';
import { Batch, Invoice, LedgerEntry, Payment, Product } from '../db.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { invalidateRolePermissionCache } from '../middleware/auth.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { PurchaseShipment } from '../models/purchaseShipment.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { ShopRole } from '../models/role.js';
import { SaleReturn } from '../models/saleReturn.js';
import { StockMovement } from '../models/stockMovement.js';
import { Supplier } from '../models/supplier.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import { SupplierPurchaseInvoice } from '../models/supplierPurchaseInvoice.js';
import { SupplierReturn } from '../models/supplierReturn.js';
import { WhatsAppAlertSetting, WhatsAppMessage } from '../models/whatsapp.js';
import { planFefoBatchAllocations } from '../services/inventoryService.js';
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
    if ('$gt' in cond || '$gte' in cond || '$lt' in cond || '$lte' in cond) {
      if (actual == null) return false;
      if ('$gt' in cond && !(nActual > normalizeVal(cond.$gt))) return false;
      if ('$gte' in cond && !(nActual >= normalizeVal(cond.$gte))) return false;
      if ('$lt' in cond && !(nActual < normalizeVal(cond.$lt))) return false;
      if ('$lte' in cond && !(nActual <= normalizeVal(cond.$lte))) return false;
      return true;
    }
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
    if (k === '$expr') {
      // Handle Product low-stock check: $lte: ['$stockQuantity', '$minStockAlert']
      if ((cond as any)?.$lte?.[0] === '$stockQuantity') {
        if (!(Number(doc.stockQuantity || 0) <= Number(doc.minStockAlert || 0))) return false;
      }
      continue;
    }
    if (!valueMatchesCond(getPathValue(doc, k), cond)) return false;
  }
  return true;
}

function createPhase4Harness(t: any) {
  const store = {
    companies: new Map<string, any>(),
    suppliers: new Map<string, any>(),
    products: new Map<string, any>(),
    batches: new Map<string, any>(),
    purchaseOrders: new Map<string, any>(),
    goodsReceipts: new Map<string, any>(),
    supplierInvoices: new Map<string, any>(),
    purchaseExpenses: new Map<string, any>(),
    supplierPayments: new Map<string, any>(),
    supplierReturns: new Map<string, any>(),
    shipments: new Map<string, any>(),
    invoices: new Map<string, any>(),
    farmers: new Map<string, any>(),
    stockMovements: [] as any[],
    auditLogs: [] as any[],
    waSettings: new Map<string, any>(),
    waMessages: [] as any[],
    roles: new Map<string, any>(),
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
        if ((!field || field === 'productId') && doc.productId && !(doc.productId as any).name) {
          const p = store.products.get(String(doc.productId));
          if (p) doc.productId = deepClone(p);
        }
        if ((!field || field === 'purchaseOrderId') && doc.purchaseOrderId && !(doc.purchaseOrderId as any).poNumber) {
          const po = store.purchaseOrders.get(String(doc.purchaseOrderId));
          if (po) doc.purchaseOrderId = deepClone(po);
        }
        if ((!field || field === 'goodsReceiptId') && doc.goodsReceiptId && !(doc.goodsReceiptId as any).receiptNumber) {
          const gr = store.goodsReceipts.get(String(doc.goodsReceiptId));
          if (gr) doc.goodsReceiptId = deepClone(gr);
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
        const itemsWithIds = Array.isArray(d.items)
          ? d.items.map((it: any) => ({ _id: it._id || new mongoose.Types.ObjectId(), ...deepClone(it) }))
          : undefined;
        const doc = {
          _id: id,
          ...deepClone(d),
          ...(itemsWithIds ? { items: itemsWithIds } : {}),
          createdAt: d.createdAt || new Date(),
        };
        map.set(String(id), doc);
        return attachSave(map, doc);
      });
      return Array.isArray(docs) ? created : created[0];
    });
    t.mock.method(Model, 'findByIdAndUpdate', (id: any, update: any) => {
      const d = map.get(String(id));
      if (!d) return wrapQuery(null);
      if (update?.$set) Object.assign(d, deepClone(update.$set));
      if (update?.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) {
          d[k] = Math.round((Number(d[k] || 0) + Number(v)) * 1_000_000) / 1_000_000;
        }
      }
      map.set(String(d._id), d);
      return wrapQuery(attachSave(map, d));
    });
    t.mock.method(Model, 'findOneAndUpdate', (filter: any, update: any) => {
      const hit = Array.from(map.values()).find((d) => matchesFilter(d, filter));
      if (!hit) return wrapQuery(null);
      if (update?.$set) Object.assign(hit, deepClone(update.$set));
      if (update?.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) {
          hit[k] = Math.round((Number(hit[k] || 0) + Number(v)) * 1_000_000) / 1_000_000;
        }
      }
      map.set(String(hit._id), hit);
      return wrapQuery(attachSave(map, hit));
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

  bindMapModel(CompanyMaster, store.companies);
  bindMapModel(Supplier, store.suppliers, true);
  bindMapModel(Product, store.products, true);
  bindMapModel(Batch, store.batches, true);
  bindMapModel(PurchaseOrder, store.purchaseOrders, true);
  bindMapModel(GoodsReceipt, store.goodsReceipts, true);
  bindMapModel(SupplierPurchaseInvoice, store.supplierInvoices, true);
  bindMapModel(PurchaseExpense, store.purchaseExpenses, true);
  bindMapModel(SupplierPayment, store.supplierPayments, true);
  bindMapModel(SupplierReturn, store.supplierReturns, true);
  bindMapModel(PurchaseShipment, store.shipments, true);
  bindMapModel(Invoice, store.invoices, true);
  bindMapModel(ShopFarmer, store.farmers, true);

  t.mock.method(ShopRole, 'findOne', (filter: any = {}) => {
    const hit = Array.from(store.roles.values()).find((r) => matchesFilter(r, filter));
    return wrapQuery(hit || null);
  });
  t.mock.method(StockMovement, 'find', (filter: any = {}) =>
    wrapQuery(store.stockMovements.filter((m) => matchesFilter(m, filter)).map(deepClone))
  );
  t.mock.method(SaleReturn, 'find', () => wrapQuery([]));
  t.mock.method(StockMovement, 'create', async (docs: any[]) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const saved = arr.map((d) => {
      const doc = { _id: d._id || new mongoose.Types.ObjectId(), ...deepClone(d), createdAt: new Date() };
      store.stockMovements.push(doc);
      return doc;
    });
    return Array.isArray(docs) ? saved : saved[0];
  });
  t.mock.method(Payment, 'create', async (docs: any[]) => docs);
  t.mock.method(LedgerEntry, 'create', async (docs: any[]) => docs);
  t.mock.method(WhatsAppAlertSetting, 'find', (filter: any = {}) =>
    wrapQuery(Array.from(store.waSettings.values()).filter((s) => matchesFilter(s, filter)).map(deepClone))
  );
  t.mock.method(WhatsAppMessage, 'countDocuments', async () => store.waMessages.length);

  invalidateRolePermissionCache();
  return store;
}

async function apiJson(path: string, token: string, init: RequestInit = {}) {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    ...(init.headers as Record<string, string> || {}),
  };
  const res = await fetch(`${baseUrl}${path}`, { ...init, headers });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, data: json };
}

test('Phase 4 End-to-End: Confidentiality, Chronological Sync, Immutable Batches, Expense Allocation, Review, 30d Expiry Alerts & FEFO Safety', async (t) => {
  const store = createPhase4Harness(t);

  const superToken = signAccess({ id: 'admin1', email: 'owner@kakatiya.in', role: ROLES.SUPER_ADMIN });
  const staffToken = signAccess({ id: 'staff1', email: 'stock@kakatiya.in', role: ROLES.STOCK_STAFF });

  // Disabled WhatsApp auto-send settings
  store.waSettings.set('wa-global', {
    _id: new mongoose.Types.ObjectId(),
    alertType: 'whatsapp_global',
    autoSendInvoiceOnBilling: false,
  });
  store.waSettings.set('wa-exp', {
    _id: new mongoose.Types.ObjectId(),
    alertType: 'batch_expiry',
    enabled: false,
    daysBeforeExpiry: [30, 15, 7],
  });

  // 1. Seed Company, Suppliers (Alpha & Beta), and Products
  const compId = new mongoose.Types.ObjectId();
  store.companies.set(String(compId), {
    _id: compId,
    name: 'CPF India',
    code: 'CPF',
    isActive: true,
  });

  const supAlphaId = new mongoose.Types.ObjectId();
  const supBetaId = new mongoose.Types.ObjectId();
  store.suppliers.set(String(supAlphaId), {
    _id: supAlphaId,
    code: 'SUP-ALPHA',
    name: 'Supplier Alpha',
    phoneNumber: '9876500001',
    isActive: true,
    paymentTermsDays: 15,
    outstandingPayablePaise: 0,
  });
  store.suppliers.set(String(supBetaId), {
    _id: supBetaId,
    code: 'SUP-BETA',
    name: 'Supplier Beta',
    phoneNumber: '9876500002',
    isActive: true,
    paymentTermsDays: 30,
    outstandingPayablePaise: 0,
  });

  const prodApprovedId = new mongoose.Types.ObjectId();
  store.products.set(String(prodApprovedId), {
    _id: prodApprovedId,
    companyId: compId,
    company: 'CPF India',
    brand: 'CPF',
    name: 'BioPro Advance 5kg',
    code: 'CPF-BIOPRO-5KG',
    category: 'Probiotic',
    packageType: 'Bag',
    packSize: 5,
    unit: 'kg',
    baseStockUnit: 'kg',
    allowLooseSale: false,
    hsnCode: '23099090',
    gstRate: 18,
    gstInclusive: true,
    rateTaxBasis: 'exclusive',
    taxClassificationStatus: 'taxable',
    taxVerified: true,
    mrp: 1500,
    mrpPaise: 150000,
    approvedSellingRate: 1350,
    approvedSellingRatePaise: 135000,
    cashSellingDiscountPercent: 10,
    cashSellingRate: 1350,
    cashSellingRatePaise: 135000,
    creditSellingDiscountPercent: 6.67,
    creditSellingRate: 1400,
    creditSellingRatePaise: 140000,
    stockQuantity: 10, // 2 existing packages = 10kg
    minStockAlert: 15,
    isActive: true,
  });

  // Seed unverified product missing HSN & GST
  const prodUnverifiedId = new mongoose.Types.ObjectId();
  store.products.set(String(prodUnverifiedId), {
    _id: prodUnverifiedId,
    companyId: compId,
    company: 'CPF India',
    brand: 'CPF',
    name: 'Unverified Mineral',
    code: 'CPF-MIN-UNV',
    category: 'Minerals',
    packageType: 'Bag',
    packSize: 10,
    unit: 'kg',
    baseStockUnit: 'kg',
    allowLooseSale: false,
    hsnCode: '',
    gstRate: 0,
    taxClassificationStatus: 'unverified',
    taxVerified: false,
    stockQuantity: 0,
    minStockAlert: 5,
    isActive: true,
  });

  // Seed pre-existing sold Invoice with historical COGS snapshot (MUST remain intact after expense allocation!)
  const histInvId = new mongoose.Types.ObjectId();
  store.invoices.set(String(histInvId), {
    _id: histInvId,
    invoiceNumber: 'INV-HIST-001',
    status: 'completed',
    items: [
      {
        productId: prodApprovedId,
        productName: 'BioPro Advance 5kg',
        qty: 5,
        costPricePaise: 90000,
        cogsPaise: 90000,
      },
    ],
  });

  // 2. Create PO-1 (Alpha, ₹950/pkg excl 18% GST, 15 pkgs ordered) and PO-2 (Beta, ₹1,050/pkg excl 18% GST, 5 pkgs)
  const po1ItemId = new mongoose.Types.ObjectId();
  const po1Id = new mongoose.Types.ObjectId();
  store.purchaseOrders.set(String(po1Id), {
    _id: po1Id,
    poNumber: 'PO-20261217-1001',
    supplierId: supAlphaId,
    supplierName: 'Supplier Alpha',
    companyId: compId,
    purchaseType: 'owned',
    status: 'ORDERED',
    orderDate: new Date('2026-12-05T10:00:00.000Z'),
    items: [
      {
        _id: po1ItemId,
        productId: prodApprovedId,
        productName: 'BioPro Advance 5kg',
        packageType: 'Bag',
        packSize: 5,
        measurementUnit: 'kg',
        baseUnitsPerPackage: 5,
        orderedQty: 15,
        orderedPackages: 15,
        receivedQty: 0,
        receivedPackages: 0,
        ratePerPackagePaise: 95000,
        ratePaise: 95000,
        gstPercent: 18,
        taxBasis: 'exclusive',
        discountPercent: 0,
        mrpPaise: 150000,
      },
    ],
    totalExpectedAmountPaise: 1681500,
  });

  const po2ItemId = new mongoose.Types.ObjectId();
  const po2Id = new mongoose.Types.ObjectId();
  store.purchaseOrders.set(String(po2Id), {
    _id: po2Id,
    poNumber: 'PO-20261217-1002',
    supplierId: supBetaId,
    supplierName: 'Supplier Beta',
    companyId: compId,
    purchaseType: 'owned',
    status: 'ORDERED',
    orderDate: new Date('2026-12-10T10:00:00.000Z'),
    items: [
      {
        _id: po2ItemId,
        productId: prodApprovedId,
        productName: 'BioPro Advance 5kg',
        packageType: 'Bag',
        packSize: 5,
        measurementUnit: 'kg',
        baseUnitsPerPackage: 5,
        orderedQty: 5,
        orderedPackages: 5,
        receivedQty: 0,
        receivedPackages: 0,
        ratePerPackagePaise: 105000,
        ratePaise: 105000,
        gstPercent: 18,
        taxBasis: 'exclusive',
        discountPercent: 0,
        mrpPaise: 150000,
      },
    ],
    totalExpectedAmountPaise: 619500,
  });

  // ── CHECK 1: Staff confidentiality on pending POs & bootstrap, server-side rate lock & commercial flagging ──
  const staffPendingRes = await apiJson('/api/stock-inward/pending-pos', staffToken);
  assert.equal(staffPendingRes.status, 200);
  const staffPo1 = staffPendingRes.data.find((p: any) => p.poNumber === 'PO-20261217-1001');
  assert.ok(staffPo1, 'Pending PO visible to Stock Staff');
  assert.equal(staffPo1.items[0].ratePerPackagePaise, undefined, 'PO wholesale rate MUST be redacted for Stock Staff');
  assert.equal(staffPo1.items[0].gstPercent, undefined, 'PO GST cost metadata stripped for Stock Staff');

  const staffBootstrapRes = await apiJson('/api/stock-inward/bootstrap', staffToken);
  assert.equal(staffBootstrapRes.status, 200);
  const staffProd = staffBootstrapRes.data.products.find((p: any) => p.code === 'CPF-BIOPRO-5KG');
  assert.equal(staffProd.purchaseRatePaise, undefined, 'Product wholesale rate stripped in bootstrap');
  assert.equal(staffProd.latestPurchaseRatePaise, undefined, 'Product latestPurchaseRatePaise stripped for Staff');
  assert.equal(staffProd.latestSupplierName, undefined, 'Product latestSupplierName stripped for Staff');

  // Staff submits Partial Receipt #1 (10 pkgs + 1 free + 1 damaged + 1 rejected) on Dec 06 with forged low rate + rate flag
  const staffSubmitRes = await apiJson('/api/stock-inward/invoices', staffToken, {
    method: 'POST',
    body: JSON.stringify({
      supplierId: String(supAlphaId),
      purchaseOrderId: String(po1Id),
      invoiceNumber: 'INV-ALPHA-01',
      invoiceDate: '2026-12-06',
      receivedDate: '2026-12-06',
      staffFlaggedCommercialIssue: true,
      staffCommercialIssueNote: 'Paper bill mentions 920 base rate',
      items: [
        {
          productId: String(prodApprovedId),
          receivedPackages: 10,
          freeQtyPackages: 1,
          damagedQtyPackages: 1,
          rejectedQtyPackages: 1,
          batchNumber: 'MFG-COMMON-01',
          manufactureDate: '2026-06-01',
          expiryDate: '2028-06-01',
          printedMrpPerPackage: 1600,
          wholesaleRatePerPackage: 500, // Forged rate — server MUST ignore for STOCK_STAFF
          discountPercent: 25,          // Forged discount — server MUST ignore
          gstPercent: 5,                // Forged GST — server MUST ignore
          staffFlaggedRateMismatch: true,
          staffCommercialNote: 'Paper bill rate differs',
        },
      ],
    }),
  });
  assert.equal(staffSubmitRes.status, 201);
  assert.equal(staffSubmitRes.data.reviewStatus, 'DISCREPANCY_REVIEW');
  assert.equal(staffSubmitRes.data.actualInvoiceTotalPaise, undefined, 'Staff submit response strips totals');
  assert.equal(staffSubmitRes.data.items[0].wholesaleRatePerPackagePaise, undefined, 'Staff submit response strips rate');

  // Verify approvedRatePerPackagePaise stays locked to Admin PO rate (95000), while mismatched billed inputs force DISCREPANCY_REVIEW!
  const storedInv1 = store.supplierInvoices.get(String(staffSubmitRes.data._id));
  assert.equal(storedInv1.items[0].approvedRatePerPackagePaise, 95000, 'Approved GRN baseline stays locked at Admin PO rate');
  assert.equal(storedInv1.items[0].discrepancyFlags.includes('RATE_MISMATCH'), true);
  assert.equal(storedInv1.items[0].discrepancyFlags.includes('STAFF_FLAGGED_RATE_MISMATCH'), true);
  assert.equal(storedInv1.items[0].discrepancyFlags.includes('MRP_MISMATCH'), true);
  assert.equal(storedInv1.items[0].discrepancyFlags.includes('DAMAGED_OR_REJECTED'), true);
  // Staff must be blocked (403) from posting discrepant invoice directly
  const staffDirectPostRes = await apiJson(`/api/stock-inward/invoices/${storedInv1._id}/post-grn`, staffToken, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  assert.equal(staffDirectPostRes.status, 403, 'Non-financial staff cannot post discrepant invoice');

  // ── CHECK 2: Admin reconciles -> posts GRN-1 -> Chronological Sync -> Duplicate GRN blocked -> Prices preserved ──
  const adminResolveRes = await apiJson(`/api/stock-inward/invoices/${storedInv1._id}/resolve`, superToken, {
    method: 'POST',
    body: JSON.stringify({
      adminResolutionNotes: 'Verified Supplier Alpha bill and MRP',
      resolutions: [
        {
          lineId: String(storedInv1.items[0]._id),
          resolutionAction: 'ACCEPT_AS_BILLED',
          approvedPackages: 10,
          approvedFreePackages: 1,
          approvedRatePerPackagePaise: 95000,
          updateProductMasterMrp: false,
          resolutionNote: 'Confirmed with supplier bill',
        },
      ],
    }),
  });
  assert.equal(adminResolveRes.status, 200);
  assert.equal(adminResolveRes.data.reviewStatus, 'RESOLVED_READY_TO_POST');

  const postGrn1Res = await apiJson(`/api/stock-inward/invoices/${storedInv1._id}/post-grn`, superToken, {
    method: 'POST',
    body: JSON.stringify({ notes: 'GRN 1 approved' }),
  });
  assert.equal(postGrn1Res.status, 201);
  const grn1Id = String(postGrn1Res.data.goodsReceipt._id);

  // Duplicate GRN posting check
  const dupGrn1Res = await apiJson(`/api/stock-inward/invoices/${storedInv1._id}/post-grn`, superToken, {
    method: 'POST',
    body: JSON.stringify({ notes: 'Retry duplicate' }),
  });
  assert.equal(dupGrn1Res.status, 409, 'Duplicate GRN post MUST return 409 Conflict');

  // Verify Product Master updated without overwriting approved MRP or Cash/Credit selling rates
  const prodAfterGrn1Res = await apiJson(`/api/products/${prodApprovedId}`, superToken);
  assert.equal(prodAfterGrn1Res.status, 200);
  const p1 = prodAfterGrn1Res.data;
  assert.equal(p1.stockQuantity, 65, '10 existing + 11 accepted&free * 5kg = 65kg');
  assert.equal(p1.packagesInStock, 13);
  assert.equal(p1.latestPurchaseRatePaise, 95000);
  assert.equal(p1.latestSupplierName, 'Supplier Alpha');
  assert.equal(p1.latestReceivedMrpPaise, 160000);
  assert.equal(p1.mrpPaise, 150000, 'Approved Product MRP untouched');
  assert.equal(p1.cashSellingRatePaise, 135000, 'Approved Cash selling rate preserved');
  assert.equal(p1.creditSellingRatePaise, 140000, 'Approved Credit selling rate preserved');
  assert.ok(p1.latestProcurementRef?.includes('PO-20261217-1001'));

  // ── CHECK 3: Partial / 2nd Receipt with SAME Printed Batch Number from Supplier Beta (Newer Date) + Backdated GRN ──
  const adminSubmitBetaRes = await apiJson('/api/stock-inward/invoices', superToken, {
    method: 'POST',
    body: JSON.stringify({
      supplierId: String(supBetaId),
      purchaseOrderId: String(po2Id),
      invoiceNumber: 'INV-BETA-01',
      invoiceDate: '2026-12-12',
      receivedDate: '2026-12-12',
      items: [
        {
          productId: String(prodApprovedId),
          receivedPackages: 4,
          batchNumber: 'MFG-COMMON-01', // Exact same printed batch number!
          manufactureDate: '2026-07-01',
          expiryDate: '2028-09-01',
          printedMrpPerPackage: 1550,
          wholesaleRatePerPackage: 1050,
          gstPercent: 18,
          taxBasis: 'exclusive',
        },
      ],
    }),
  });
  assert.equal(adminSubmitBetaRes.status, 201);
  // Discrepancy due to MRP 1550 != 1500, resolve and post GRN-2
  const betaInv = store.supplierInvoices.get(String(adminSubmitBetaRes.data._id));
  const resolveBetaRes = await apiJson(`/api/stock-inward/invoices/${betaInv._id}/resolve`, superToken, {
    method: 'POST',
    body: JSON.stringify({
      adminResolutionNotes: 'Confirmed Beta MRP diff',
      resolutions: [
        {
          lineId: String(betaInv.items[0]._id),
          resolutionAction: 'ACCEPT_AS_BILLED',
          approvedPackages: 4,
          approvedRatePerPackagePaise: 105000,
          updateProductMasterMrp: false,
          resolutionNote: 'Confirmed Beta bill rate',
        },
      ],
    }),
  });
  assert.equal(resolveBetaRes.status, 200);
  const postGrn2Res = await apiJson(`/api/stock-inward/invoices/${betaInv._id}/post-grn`, superToken, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  assert.equal(postGrn2Res.status, 201);
  const grn2BatchId = String(postGrn2Res.data.goodsReceipt.items[0].batchId);

  // Confirm 2 SEPARATE immutable batch snapshots exist with same manufacturerBatchNumber!
  const batchesForProd = Array.from(store.batches.values()).filter((b) => String(b.productId) === String(prodApprovedId));
  assert.equal(batchesForProd.length, 2, 'Two distinct immutable batches preserved despite identical printed batch #');
  assert.equal(batchesForProd[0].manufacturerBatchNumber, 'MFG-COMMON-01');
  assert.equal(batchesForProd[1].manufacturerBatchNumber, 'MFG-COMMON-01');
  assert.notEqual(batchesForProd[0].batchNumber, batchesForProd[1].batchNumber, 'Collision-safe unique internal batch numbers');
  assert.equal(String(batchesForProd[0].supplierId), String(supAlphaId), 'First batch supplier preserved');
  assert.equal(String(batchesForProd[1].supplierId), String(supBetaId), 'Second batch supplier preserved');

  // Product now reflects Beta (latest) and Alpha's 95000 (previous), and BOTH supplierIds merged!
  const prodAfterGrn2 = (await apiJson(`/api/products/${prodApprovedId}`, superToken)).data;
  assert.equal(prodAfterGrn2.latestPurchaseRatePaise, 105000);
  assert.equal(prodAfterGrn2.previousPurchaseRatePaise, 95000);
  assert.equal(prodAfterGrn2.latestSupplierName, 'Supplier Beta');
  assert.equal(prodAfterGrn2.supplierIds.map(String).includes(String(supAlphaId)), true);
  assert.equal(prodAfterGrn2.supplierIds.map(String).includes(String(supBetaId)), true);

  // Now post a BACKDATED GRN-3 on PO-1 (Alpha, 2026-12-01, rate ₹800/pkg)
  const adminSubmitBackdatedRes = await apiJson('/api/stock-inward/invoices', superToken, {
    method: 'POST',
    body: JSON.stringify({
      supplierId: String(supAlphaId),
      purchaseOrderId: String(po1Id),
      invoiceNumber: 'INV-ALPHA-BACKDATED',
      invoiceDate: '2026-12-01', // OLDER than both Dec 06 and Dec 12!
      receivedDate: '2026-12-01',
      items: [
        {
          productId: String(prodApprovedId),
          receivedPackages: 2,
          batchNumber: 'MFG-OLD-00',
          manufactureDate: '2026-01-01',
          expiryDate: '2028-01-01',
          printedMrpPerPackage: 1450,
          wholesaleRatePerPackage: 800,
          gstPercent: 18,
          taxBasis: 'exclusive',
        },
      ],
    }),
  });
  assert.equal(adminSubmitBackdatedRes.status, 201);
  const backInv = store.supplierInvoices.get(String(adminSubmitBackdatedRes.data._id));
  const resolveBackRes = await apiJson(`/api/stock-inward/invoices/${backInv._id}/resolve`, superToken, {
    method: 'POST',
    body: JSON.stringify({
      adminResolutionNotes: 'Confirmed backdated bill',
      resolutions: [
        {
          lineId: String(backInv.items[0]._id),
          resolutionAction: 'ACCEPT_AS_BILLED',
          approvedPackages: 2,
          approvedRatePerPackagePaise: 80000,
          updateProductMasterMrp: false,
          resolutionNote: 'Backdated historical invoice receipt',
        },
      ],
    }),
  });
  assert.equal(resolveBackRes.status, 200);
  const postBackGrnRes = await apiJson(`/api/stock-inward/invoices/${backInv._id}/post-grn`, superToken, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  assert.equal(postBackGrnRes.status, 201);

  // Backdated GRN MUST NOT overwrite Dec 12 Beta as latest!
  const prodAfterBackdated = (await apiJson(`/api/products/${prodApprovedId}`, superToken)).data;
  assert.equal(prodAfterBackdated.latestPurchaseRatePaise, 105000, 'Backdated GRN did NOT overwrite newer Supplier Beta rate');
  assert.equal(prodAfterBackdated.latestSupplierName, 'Supplier Beta', 'Backdated GRN did NOT overwrite newer supplier');

  // ── CHECK 4: Expense Allocation on PO-2 -> Landed Cost & Historical COGS Preserved ──
  const expId = new mongoose.Types.ObjectId();
  store.purchaseExpenses.set(String(expId), {
    _id: expId,
    purchaseOrderId: po2Id,
    expenseType: 'transport',
    description: 'Third-party Lorry Freight',
    amountPaise: 20000, // ₹200 across 4 bags (20 kg) => ₹50/bag (₹10/kg)
    amount: 200,
    payableParty: 'THIRD_PARTY',
    allocatedToBatches: false,
  });

  const allocRes = await apiJson(`/api/purchase-orders/${po2Id}/expenses/allocate`, superToken, {
    method: 'POST',
    body: JSON.stringify({
      expenseIds: [String(expId)],
      allocationMethod: 'by_quantity',
    }),
  });
  assert.equal(allocRes.status, 200);

  const grn2Batch = store.batches.get(grn2BatchId);
  assert.equal(grn2Batch.allocatedExpensePaise, 20000);
  // Base cost was ₹1,050 * 1.18 = ₹1,239/bag = ₹247.80/kg = 24780 paise/kg; + 1000 paise/kg = 25780 paise/kg -> 128900 paise/bag
  assert.equal(grn2Batch.landedCostPaise, 25780);

  const prodAfterAlloc = (await apiJson(`/api/products/${prodApprovedId}`, superToken)).data;
  assert.equal(prodAfterAlloc.latestAllocatedExpensePerPackagePaise, 5000);
  assert.equal(prodAfterAlloc.latestBatchLandedCostPerPackagePaise, 128900);

  // Historical sold invoice COGS snapshot remained untouched!
  assert.equal(store.invoices.get(String(histInvId)).items[0].cogsPaise, 90000, 'Historical sold COGS preserved');

  // ── CHECK 5: Missing GST/HSN stays Unconfirmed & Admin Pricing Review API ──
  const reviewRes = await apiJson('/api/products/admin-review', superToken);
  assert.equal(reviewRes.status, 200);
  assert.ok(reviewRes.data.missingGstOrHsnCount >= 1);
  const revUnv = reviewRes.data.items.find((i: any) => i.code === 'CPF-MIN-UNV');
  assert.equal(revUnv.billingEligible, false, 'Product missing HSN & verified GST cannot become billingEligible');
  assert.equal(revUnv.taxClassificationStatus, 'unverified');
  const revAppr = reviewRes.data.items.find((i: any) => i.code === 'CPF-BIOPRO-5KG');
  assert.equal(revAppr.latestPurchaseRatePaise, 105000);
  assert.equal(revAppr.latestAllocatedExpensePerPackagePaise, 5000);
  assert.equal(revAppr.latestBatchLandedCostPerPackagePaise, 128900);
  assert.ok(revAppr.cashGrossProfitPaise != null, 'Gross profit returned');
  assert.ok(revAppr.cashMarkupPercent != null, 'Markup returned separately from gross margin');

  // ── CHECK 6: 30-Day & Expired Inventory Alerts, Dry-Run Office WhatsApp Preview & FEFO Expiry Block ──
  const nearExpBatchId = new mongoose.Types.ObjectId();
  const expiredBatchId = new mongoose.Types.ObjectId();
  const distantBatchId = new mongoose.Types.ObjectId();
  const in15Days = new Date(Date.now() + 15 * 24 * 3600 * 1000);
  const past10Days = new Date(Date.now() - 10 * 24 * 3600 * 1000);
  const in45Days = new Date(Date.now() + 45 * 24 * 3600 * 1000);

  store.batches.set(String(nearExpBatchId), {
    _id: nearExpBatchId,
    productId: prodApprovedId,
    batchNumber: 'NEAR-EXP-15D',
    manufacturerBatchNumber: 'NEAR-EXP-15D',
    supplierId: supAlphaId,
    goodsReceiptId: new mongoose.Types.ObjectId(grn1Id),
    expiryDate: in15Days,
    quantity: 15, // 3 bags
    availableQuantity: 15,
    receivedQuantity: 15,
    purchaseRatePaise: 19000,
    landedCostPaise: 19000,
    status: 'active',
  });
  store.batches.set(String(expiredBatchId), {
    _id: expiredBatchId,
    productId: prodUnverifiedId,
    batchNumber: 'EXPIRED-001',
    manufacturerBatchNumber: 'EXPIRED-001',
    expiryDate: past10Days,
    quantity: 20, // 2 bags (10kg each)
    availableQuantity: 20,
    receivedQuantity: 20,
    status: 'active',
  });
  store.batches.set(String(distantBatchId), {
    _id: distantBatchId,
    productId: prodApprovedId,
    batchNumber: 'DISTANT-45D',
    manufacturerBatchNumber: 'DISTANT-45D',
    expiryDate: in45Days,
    quantity: 25,
    availableQuantity: 25,
    receivedQuantity: 25,
    status: 'active',
  });

  const alertsRes = await apiJson('/api/inventory/alerts', superToken);
  assert.equal(alertsRes.status, 200);
  assert.equal(alertsRes.data.daysWindow, 30, 'Default expiry alert window is 30 days');
  assert.equal(alertsRes.data.nearExpiryCount, 1, 'Only <=30d active batch listed (excludes +45d)');
  assert.equal(alertsRes.data.expiredWithStockCount, 1);
  assert.equal(alertsRes.data.nearExpiryBatches[0].packagesAvailable, 3);
  assert.equal(alertsRes.data.expiredBatches[0].packagesAvailable, 2);

  // Staff sees alerts too, with supplier/cost stripped!
  const staffAlertsRes = await apiJson('/api/inventory/alerts', staffToken);
  assert.equal(staffAlertsRes.status, 200);
  assert.equal(staffAlertsRes.data.nearExpiryBatches[0].supplierId, undefined, 'Alerts redact supplierId for Staff');
  assert.equal(staffAlertsRes.data.nearExpiryBatches[0].purchaseRatePaise, undefined, 'Alerts redact cost for Staff');

  // Dry-run WhatsApp preview creates 0 live messages & respects autoSendEnabled=false
  const waPreviewRes = await apiJson('/api/inventory/alerts/whatsapp-preview', superToken);
  assert.equal(waPreviewRes.status, 200);
  assert.equal(waPreviewRes.data.dryRunOnly, true);
  assert.equal(waPreviewRes.data.autoSendEnabled, false);
  assert.equal(waPreviewRes.data.expiredCount, 1);
  assert.equal(waPreviewRes.data.nearExpiryCount, 1);
  assert.ok(String(waPreviewRes.data.previewText).includes('NEAR-EXP-15D'));
  assert.ok(String(waPreviewRes.data.previewText).includes('EXPIRED-001'));
  assert.equal(store.waMessages.length, 0, 'Preview MUST NOT dispatch live WhatsApp messages');

  // FEFO allocation MUST NEVER select expired batch for billing
  const unvBatches = Array.from(store.batches.values()).filter(
    (b) => String(b.productId) === String(prodUnverifiedId)
  );
  const fefoPlan = planFefoBatchAllocations(unvBatches, 10);
  assert.equal(fefoPlan.allocations.length, 0, 'Expired batch must be excluded from FEFO allocation');
  assert.equal(fefoPlan.shortage, 10);

  // ── CHECK 7: Supplier Profile Rate History Parity ──
  const supBetaProdsRes = await apiJson(`/api/suppliers/${supBetaId}/products`, superToken);
  assert.equal(supBetaProdsRes.status, 200);
  const betaRow = (supBetaProdsRes.data.products || []).find((r: any) => r.code === 'CPF-BIOPRO-5KG');
  assert.ok(betaRow);
  assert.equal(betaRow.latestPurchaseRatePaise, 105000, 'Supplier Profile matches synced Product Master rate');
  assert.equal(betaRow.latestBatchLandedCostPaise, 128900, 'Supplier Profile matches batch landed cost');

  // ── CHECK 8: Newest GRN + Audited Reversal Chronological Rollback ──
  const inv4Res = await apiJson('/api/stock-inward/invoices', superToken, {
    method: 'POST',
    body: JSON.stringify({
      supplierId: String(supAlphaId),
      purchaseOrderId: String(po1Id),
      invoiceNumber: 'INV-ALPHA-NEWEST-04',
      invoiceDate: '2026-12-16',
      receivedDate: '2026-12-16',
      items: [
        {
          productId: String(prodApprovedId),
          receivedPackages: 1,
          batchNumber: 'MFG-NEWEST-04',
          manufactureDate: '2026-10-01',
          expiryDate: '2028-10-01',
          printedMrpPerPackage: 1500,
          wholesaleRatePerPackage: 1120,
          gstPercent: 18,
          taxBasis: 'exclusive',
        },
      ],
    }),
  });
  assert.equal(inv4Res.status, 201);
  const inv4 = store.supplierInvoices.get(String(inv4Res.data._id));
  await apiJson(`/api/stock-inward/invoices/${inv4._id}/resolve`, superToken, {
    method: 'POST',
    body: JSON.stringify({
      resolutions: [
        {
          lineId: String(inv4.items[0]._id),
          resolutionAction: 'ACCEPT_AS_BILLED',
          approvedPackages: 1,
          approvedRatePerPackagePaise: 112000,
          resolutionNote: 'Latest shipment accepted',
        },
      ],
    }),
  });
  const grn4Res = await apiJson(`/api/stock-inward/invoices/${inv4._id}/post-grn`, superToken, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  assert.equal(grn4Res.status, 201);
  const grn4Id = String(grn4Res.data.goodsReceipt._id);

  let prodCheck8 = (await apiJson(`/api/products/${prodApprovedId}`, superToken)).data;
  assert.equal(prodCheck8.latestPurchaseRatePaise, 112000);
  assert.equal(prodCheck8.previousPurchaseRatePaise, 105000);

  // Reverse GRN-4 and verify Product Master cleanly reverts to Beta (105000) & Alpha (95000)
  const { reverseGoodsReceipt } = await import('../services/supplierPayableService.js');
  await reverseGoodsReceipt({
    goodsReceiptId: grn4Id,
    reason: 'Entered wrong invoice quantity',
    reversedBy: 'admin1',
  });
  prodCheck8 = (await apiJson(`/api/products/${prodApprovedId}`, superToken)).data;
  assert.equal(prodCheck8.latestPurchaseRatePaise, 105000, 'Reversing newest GRN reverts Product latest rate cleanly');
  assert.equal(prodCheck8.previousPurchaseRatePaise, 95000);
});
