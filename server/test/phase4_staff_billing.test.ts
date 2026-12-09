import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import { ROLES } from '../constants/roles.js';
import { signAccess } from '../utils/auth.js';
import {
  Batch,
  Invoice,
  LedgerEntry,
  Payment,
  Product,
} from '../db.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { ShopCulture } from '../models/culture.js';
import { SaleReturn } from '../models/saleReturn.js';
import { StockMovement } from '../models/stockMovement.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { WhatsAppAlertSetting, WhatsAppMessage } from '../models/whatsapp.js';
import { AuditLog } from '../utils/auditLog.js';

let server: Server;
let baseUrl: string;

before(async () => {
  process.env.NODE_ENV = 'test';
  delete process.env.WHATSAPP_API_TOKEN;
  delete process.env.WHATSAPP_PHONE_ID;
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

function createPhase4Harness(t: any) {
  const store = {
    farmers: new Map<string, any>(),
    cultures: new Map<string, any>(),
    products: new Map<string, any>(),
    batches: new Map<string, any>(),
    invoices: new Map<string, any>(),
    payments: new Map<string, any>(),
    ledgerentries: [] as any[],
    stockmovements: [] as any[],
    salereturns: [] as any[],
    whatsappMessages: new Map<string, any>(),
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
    q.sort = () => q;
    q.skip = () => q;
    q.limit = () => q;
    q.select = () => q;
    q.lean = () => q;
    q.populate = () => {
      const populateDoc = (doc: any) => {
        if (!doc) return;
        if (doc.items && Array.isArray(doc.items)) {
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
    return {
      ...doc,
      toObject() {
        const { toObject: _t, save: _s, ...rest } = this;
        return deepClone(rest);
      },
      async save() {
        const { toObject: _t, save: _s, ...rest } = this;
        map.set(String(rest._id), deepClone(rest));
        return this;
      },
    };
  }

  t.mock.method(mongoose, 'startSession', async () => {
    const sessionObj: any = {
      _undos: [] as Array<() => void>,
      async withTransaction(fn: () => Promise<any>) {
        sessionObj._undos = [];
        try {
          return await fn();
        } catch (err) {
          for (let i = sessionObj._undos.length - 1; i >= 0; i--) {
            try { sessionObj._undos[i](); } catch { /* ignore */ }
          }
          throw err;
        }
      },
      async endSession() {
        return;
      },
    };
    return sessionObj;
  });

  t.mock.method(SequenceCounter, 'findOneAndUpdate', async (filter: any) => {
    const key = `${filter.tenantId}:${filter.sequenceKey}`;
    const next = (store.counters.get(key) || 0) + 1;
    store.counters.set(key, next);
    return { seq: next };
  });

  t.mock.method(AuditLog, 'create', async (docs: any) => docs);
  t.mock.method(CompanyMaster, 'findOne', () => wrapQuery({ name: 'Kakatiya Aqua Needs', phoneNumber: '9000000001' }));

  // Farmers
  t.mock.method(ShopFarmer, 'find', (filter: any = {}) => {
    let list = Array.from(store.farmers.values());
    if (filter.isActive !== undefined) list = list.filter((f) => (f.isActive !== false) === filter.isActive);
    if (filter.$or && Array.isArray(filter.$or)) {
      list = list.filter((f) =>
        filter.$or.some((cond: any) => {
          for (const [k, v] of Object.entries(cond)) {
            if (v instanceof RegExp && v.test(String(f[k] || ''))) return true;
          }
          return false;
        })
      );
    }
    if (filter._id?.$in) {
      const ids = new Set(filter._id.$in.map(String));
      list = list.filter((f) => ids.has(String(f._id)));
    }
    return wrapQuery(list.map((f) => deepClone(f)));
  });
  t.mock.method(ShopFarmer, 'countDocuments', async (filter: any = {}) =>
    Array.from(store.farmers.values()).filter((f) => filter.isActive === undefined || (f.isActive !== false) === filter.isActive).length
  );
  t.mock.method(ShopFarmer, 'findOne', (filter: any = {}) => {
    const found = Array.from(store.farmers.values()).find((f) => {
      if (filter.$or) {
        return filter.$or.some((c: any) =>
          Object.entries(c).every(([k, v]) => String(f[k] || '') === String(v || ''))
        );
      }
      return true;
    });
    return wrapQuery(found ? attachSave(store.farmers, found) : null);
  });
  t.mock.method(ShopFarmer, 'findById', (id: string) => {
    const f = store.farmers.get(String(id));
    return wrapQuery(f ? attachSave(store.farmers, f) : null);
  });
  t.mock.method(ShopFarmer, 'create', async (data: any) => {
    const doc = {
      _id: new mongoose.Types.ObjectId(),
      isActive: true,
      agreementDocs: [],
      ...deepClone(data),
      createdAt: new Date(),
    };
    store.farmers.set(String(doc._id), doc);
    return attachSave(store.farmers, doc);
  });
  t.mock.method(ShopFarmer, 'findOneAndUpdate', (filter: any, update: any, opts?: any) => {
    const f = store.farmers.get(String(filter._id));
    if (!f) return wrapQuery(null);
    if (filter.$or && Array.isArray(filter.$or)) {
      const pass = filter.$or.some((clause: any) => {
        if (clause.totalCreditPaise?.$lte != null) return (f.totalCreditPaise ?? 0) <= clause.totalCreditPaise.$lte;
        if (clause.totalCreditPaise?.$exists === false) return f.totalCreditPaise === undefined;
        return false;
      });
      if (!pass) return wrapQuery(null);
    }
    const prev = deepClone(f);
    if (update.$inc?.totalCreditPaise != null) {
      f.totalCreditPaise = (f.totalCreditPaise ?? 0) + update.$inc.totalCreditPaise;
      f.totalCredit = f.totalCreditPaise / 100;
    }
    store.farmers.set(String(f._id), f);
    if (opts?.session?._undos) opts.session._undos.push(() => store.farmers.set(String(f._id), prev));
    return wrapQuery(attachSave(store.farmers, f));
  });

  // Cultures
  t.mock.method(ShopCulture, 'find', (filter: any = {}) => {
    const list = Array.from(store.cultures.values()).filter(
      (c) =>
        (!filter.farmerId || String(c.farmerId) === String(filter.farmerId)) &&
        (!filter.status || c.status === filter.status) &&
        (!filter._id?.$in || filter._id.$in.map(String).includes(String(c._id)))
    );
    return wrapQuery(list.map((c) => deepClone(c)));
  });
  t.mock.method(ShopCulture, 'findById', (id: string) => {
    const c = store.cultures.get(String(id));
    return wrapQuery(c ? attachSave(store.cultures, c) : null);
  });

  // Products & Batches
  t.mock.method(Product, 'find', (filter: any = {}) => {
    const list = Array.from(store.products.values()).filter(
      (p) => !filter._id?.$in || filter._id.$in.map(String).includes(String(p._id))
    );
    return wrapQuery(list.map((p) => deepClone(p)));
  });
  t.mock.method(Product, 'findOne', (filter: any = {}) => {
    const found = Array.from(store.products.values()).find((p) => !filter.code || p.code === filter.code);
    return wrapQuery(found ? attachSave(store.products, found) : null);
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
  t.mock.method(Product, 'findByIdAndUpdate', (id: string, update: any) => {
    const p = store.products.get(String(id));
    if (!p) return wrapQuery(null);
    const updated = { ...deepClone(p), ...(update?.$set ? deepClone(update.$set) : {}) };
    store.products.set(String(p._id), updated);
    return wrapQuery(attachSave(store.products, updated));
  });
  t.mock.method(Product, 'findOneAndUpdate', (filter: any, update: any, opts?: any) => {
    const p = store.products.get(String(filter._id));
    if (!p) return wrapQuery(null);
    if (filter.stockQuantity?.$gte != null && (p.stockQuantity || 0) < filter.stockQuantity.$gte) return wrapQuery(null);
    const prev = deepClone(p);
    p.stockQuantity = Math.round(((p.stockQuantity || 0) + (update.$inc?.stockQuantity || 0)) * 1_000_000) / 1_000_000;
    store.products.set(String(p._id), p);
    if (opts?.session?._undos) opts.session._undos.push(() => store.products.set(String(p._id), prev));
    return wrapQuery(attachSave(store.products, p));
  });

  t.mock.method(Batch, 'find', (filter: any = {}) => {
    const list = Array.from(store.batches.values()).filter(
      (b) => (!filter.productId || String(b.productId) === String(filter.productId)) && (!filter.status || b.status === filter.status)
    );
    return wrapQuery(list.map((b) => attachSave(store.batches, b)));
  });
  t.mock.method(Batch, 'countDocuments', (filter: any = {}) => {
    const count = Array.from(store.batches.values()).filter((b) => {
      if (filter.productId && String(b.productId) !== String(filter.productId)) return false;
      if (filter.status && b.status !== filter.status) return false;
      if (filter.availableQuantity?.$gt != null && !((b.availableQuantity ?? b.quantity) > filter.availableQuantity.$gt)) return false;
      if (filter.expiryDate?.$lte != null && !(b.expiryDate && new Date(b.expiryDate).getTime() <= new Date(filter.expiryDate.$lte).getTime())) return false;
      return true;
    }).length;
    return wrapQuery(count);
  });
  t.mock.method(Batch, 'findOneAndUpdate', (filter: any, update: any, opts?: any) => {
    const b = store.batches.get(String(filter._id));
    if (!b || (filter.status && b.status !== filter.status)) return wrapQuery(null);
    if (filter.availableQuantity?.$gte != null && (b.availableQuantity ?? b.quantity) < filter.availableQuantity.$gte) {
      return wrapQuery(null);
    }
    const prev = deepClone(b);
    b.availableQuantity = (b.availableQuantity ?? b.quantity) + (update.$inc?.availableQuantity || 0);
    b.quantity = (b.quantity || 0) + (update.$inc?.quantity || 0);
    b.soldQuantity = (b.soldQuantity || 0) + (update.$inc?.soldQuantity || 0);
    store.batches.set(String(b._id), b);
    if (opts?.session?._undos) opts.session._undos.push(() => store.batches.set(String(b._id), prev));
    return wrapQuery(attachSave(store.batches, b));
  });

  // Invoices, Payments, Ledger, StockMovements, SaleReturn
  t.mock.method(Invoice, 'findOne', (filter: any) => {
    const hit = Array.from(store.invoices.values()).find((i) => i.idempotencyKey === filter.idempotencyKey);
    return wrapQuery(hit ? attachSave(store.invoices, hit) : null);
  });
  t.mock.method(Invoice, 'findById', (id: string) => {
    const hit = store.invoices.get(String(id));
    return wrapQuery(hit ? attachSave(store.invoices, hit) : null);
  });
  t.mock.method(Invoice, 'find', (filter: any = {}) => {
    const list = Array.from(store.invoices.values()).filter((i) => {
      if (filter.farmerId && String(i.farmerId) !== String(filter.farmerId)) return false;
      if (filter.cultureId && String(i.cultureId) !== String(filter.cultureId)) return false;
      if (filter.paymentMode && i.paymentMode !== filter.paymentMode) return false;
      if (filter.status?.$ne && i.status === filter.status.$ne) return false;
      return true;
    });
    return wrapQuery(list.map((i) => attachSave(store.invoices, i)));
  });
  t.mock.method(Invoice, 'countDocuments', async (filter: any = {}) => {
    return Array.from(store.invoices.values()).filter((i) => !filter.paymentMode || i.paymentMode === filter.paymentMode).length;
  });
  t.mock.method(Invoice, 'create', async (docs: any[], opts?: any) => {
    const createdIds: string[] = [];
    const out = docs.map((d) => {
      const saved = { ...deepClone(d), _id: d._id || new mongoose.Types.ObjectId(), createdAt: new Date() };
      store.invoices.set(String(saved._id), saved);
      createdIds.push(String(saved._id));
      return attachSave(store.invoices, saved);
    });
    if (opts?.session?._undos) opts.session._undos.push(() => createdIds.forEach((id) => store.invoices.delete(id)));
    return out;
  });

  t.mock.method(Payment, 'findOne', () => wrapQuery(null));
  t.mock.method(Payment, 'find', (filter: any = {}) =>
    wrapQuery(
      Array.from(store.payments.values()).filter(
        (p) => !filter.invoiceId || String(p.invoiceId) === String(filter.invoiceId)
      )
    )
  );
  t.mock.method(Payment, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = { ...deepClone(d), _id: new mongoose.Types.ObjectId(), createdAt: new Date() };
      store.payments.set(String(saved._id), saved);
      return attachSave(store.payments, saved);
    });
  });

  t.mock.method(LedgerEntry, 'findOne', () => wrapQuery(null));
  t.mock.method(LedgerEntry, 'find', () => wrapQuery(store.ledgerentries));
  t.mock.method(LedgerEntry, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = { ...deepClone(d), _id: new mongoose.Types.ObjectId(), createdAt: new Date() };
      store.ledgerentries.push(saved);
      return attachSave(new Map(), saved);
    });
  });

  t.mock.method(StockMovement, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = { ...deepClone(d), _id: new mongoose.Types.ObjectId(), createdAt: new Date() };
      store.stockmovements.push(saved);
      return attachSave(new Map(), saved);
    });
  });
  t.mock.method(SaleReturn, 'find', () => wrapQuery([]));

  t.mock.method(WhatsAppAlertSetting, 'findOne', () => wrapQuery(null));
  // WhatsAppMessage
  t.mock.method(WhatsAppMessage, 'create', async (data: any) => {
    const doc = { _id: new mongoose.Types.ObjectId(), ...deepClone(data), createdAt: new Date() };
    store.whatsappMessages.set(String(doc._id), doc);
    return attachSave(store.whatsappMessages, doc);
  });
  t.mock.method(WhatsAppMessage, 'findOne', (filter: any = {}) => {
    const list = Array.from(store.whatsappMessages.values()).filter(
      (m) => (!filter._id || String(m._id) === String(filter._id)) &&
             (!filter.referenceId || String(m.referenceId) === String(filter.referenceId)) &&
             (!filter.messageType || m.messageType === filter.messageType)
    );
    const doc = list[list.length - 1] || null;
    return wrapQuery(doc ? attachSave(store.whatsappMessages, doc) : null);
  });
  t.mock.method(WhatsAppMessage, 'findById', (id: string) => {
    const doc = store.whatsappMessages.get(String(id));
    return wrapQuery(doc ? attachSave(store.whatsappMessages, doc) : null);
  });
  t.mock.method(WhatsAppMessage, 'find', (filter: any = {}) => {
    const list = Array.from(store.whatsappMessages.values()).filter(
      (m) => (!filter.referenceId || String(m.referenceId) === String(filter.referenceId)) &&
             (!filter.messageType || m.messageType === filter.messageType)
    );
    return wrapQuery(list.map((m) => deepClone(m)));
  });
  t.mock.method(WhatsAppMessage, 'findOneAndUpdate', async (filter: any, upd: any) => {
    const doc = Array.from(store.whatsappMessages.values()).find((m) => {
      if (filter._id && String(m._id) !== String(filter._id)) return false;
      if (filter.status?.$in && !filter.status.$in.includes(m.status)) return false;
      return true;
    });
    if (!doc) return null;
    if (upd.$set) Object.assign(doc, upd.$set);
    store.whatsappMessages.set(String(doc._id), doc);
    return attachSave(store.whatsappMessages, doc);
  });

  return store;
}

function makeStaffToken(role = ROLES.BILLING_STAFF) {
  return signAccess({ id: new mongoose.Types.ObjectId().toString(), role });
}

test('Phase 4: Cash billing supports new, walk-in, and credit farmers without altering credit balance, and redacts confidential costs', async (t) => {
  const store = createPhase4Harness(t);
  const token = makeStaffToken(ROLES.BILLING_STAFF);

  const looseProdId = new mongoose.Types.ObjectId();
  const sealedProdId = new mongoose.Types.ObjectId();

  store.products.set(String(looseProdId), {
    _id: looseProdId,
    name: 'Probiotic Liquid Loose',
    code: 'PLL-01',
    company: 'Kakatiya',
    hsnCode: '3002',
    taxClassificationStatus: 'verified',
    taxVerified: true,
    mrp: 550,
    mrpPaise: 55000,
    baseStockUnit: 'L',
    approvedSellingRatePaise: 50000,
    approvedSellingRate: 500,
    gstRate: 0,
    gstInclusive: true,
    allowLooseSale: true,
    purchaseRate: 250,
    landedCostPerUnitPaise: 26000,
    stockQuantity: 20,
    isActive: true,
  });

  store.products.set(String(sealedProdId), {
    _id: sealedProdId,
    name: 'Sealed Feed Bag',
    code: 'SFB-25',
    company: 'Avanti',
    hsnCode: '2309',
    taxClassificationStatus: 'verified',
    taxVerified: true,
    mrp: 120,
    mrpPaise: 12000,
    baseStockUnit: 'kg',
    packSize: 25,
    approvedSellingRatePaise: 10000,
    approvedSellingRate: 100,
    gstRate: 5,
    gstInclusive: true,
    allowLooseSale: false,
    stockQuantity: 100,
    isActive: true,
  });

  const bLooseId = new mongoose.Types.ObjectId();
  store.batches.set(String(bLooseId), {
    _id: bLooseId,
    productId: looseProdId,
    batchNumber: 'B-LOOSE-1',
    quantity: 20,
    availableQuantity: 20,
    unitCostPaise: 26000,
    expiryDate: new Date(Date.now() + 180 * 86400 * 1000),
    status: 'active',
  });
  const bSealedId = new mongoose.Types.ObjectId();
  store.batches.set(String(bSealedId), {
    _id: bSealedId,
    productId: sealedProdId,
    batchNumber: 'B-SEALED-1',
    quantity: 100,
    availableQuantity: 100,
    unitCostPaise: 7000,
    expiryDate: new Date(Date.now() + 180 * 86400 * 1000),
    status: 'active',
  });

  // Seed existing credit farmer with ₹10,000 existing debt
  const creditFarmerId = new mongoose.Types.ObjectId();
  store.farmers.set(String(creditFarmerId), {
    _id: creditFarmerId,
    farmerCode: 'FRM-2026-0099',
    name: 'Raju Existing Credit Farmer',
    phoneNumber: '9876500099',
    isActive: true,
    creditStatus: 'approved',
    creditLimitPaise: 5000000,
    creditLimit: 50000,
    totalCreditPaise: 1000000, // ₹10,000
    totalCredit: 10000,
    creditApproval: {
      status: 'approved',
      approvedLimitPaise: 5000000,
      agreementNumber: 'AGR-099',
      agreementValidUntil: new Date(Date.now() + 90 * 86400 * 1000),
    },
  });

  // 1. Register New Cash Customer (no agreement/culture needed)
  const newCustRes = await fetch(`${baseUrl}/api/shop/farmers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      name: 'Srinivas Cash Buyer',
      phoneNumber: '9876500001',
      address: 'Bhimavaram',
      customerCategory: 'cash_customer',
      whatsappOptIn: true,
    }),
  });
  assert.equal(newCustRes.status, 201);
  const newCust = await newCustRes.json();
  assert.equal(newCust.customerCategory, 'cash_customer');

  // 2. Cash purchase with loose fractional quantity (1.5 L) -> Allowed!
  const looseSaleRes = await fetch(`${baseUrl}/api/shop/sales`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      customerType: 'shop_farmer',
      customerCategory: 'cash_customer',
      billingMode: 'cash',
      farmerId: newCust._id,
      items: [{ productId: String(looseProdId), quantity: 1.5, unit: 'L' }],
      payment: { method: 'UPI', details: { reference: 'UTR-12345' } },
      whatsappOptIn: true,
      idempotencyKey: 'cash-new-1',
    }),
  });
  const looseSaleRaw = await looseSaleRes.text();
  assert.equal(looseSaleRes.status, 201, looseSaleRaw);
  const looseSale = JSON.parse(looseSaleRaw);
  assert.equal(looseSale.paymentMode, 'UPI');
  assert.equal(looseSale.totalAmountPaise, 75000);
  // Assert billing_staff redaction (zero cost/profit leaked)
  assert.equal(looseSale.estimatedProfitPaise, undefined);
  assert.equal(looseSale.items[0].costSnapshotPaise, undefined);
  // Stage B keeps automatic sending OFF by default (`disabled_by_admin`) while preparing manual `wa.me` fallback!
  assert.equal(looseSale.whatsappDelivery?.status, 'disabled_by_admin');
  assert.match(looseSale.whatsappDelivery?.waMeUrl || '', /^https:\/\/wa\.me\/919876500001/);

  // 3. Reject fractional quantity on sealed product (allowLooseSale: false) -> 422
  const badFractionRes = await fetch(`${baseUrl}/api/shop/sales`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      customerType: 'walk_in',
      billingMode: 'cash',
      walkInCustomer: { name: 'Walkin 1' },
      items: [{ productId: String(sealedProdId), quantity: 1.5, unit: 'kg' }],
      payment: { method: 'Cash' },
      idempotencyKey: 'cash-bad-frac',
    }),
  });
  assert.equal(badFractionRes.status, 422);

  // 4. Existing credit farmer buys via Cash Billing -> succeeds & credit balance UNCHANGED at ₹10,000
  const creditFarmerCashRes = await fetch(`${baseUrl}/api/shop/sales`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      customerType: 'shop_farmer',
      billingMode: 'cash',
      farmerId: String(creditFarmerId),
      items: [{ productId: String(sealedProdId), quantity: 5, unit: 'kg' }],
      payment: { method: 'Cash' },
      idempotencyKey: 'cash-credit-farmer-1',
    }),
  });
  assert.equal(creditFarmerCashRes.status, 201);
  assert.equal(store.farmers.get(String(creditFarmerId))?.totalCreditPaise, 1000000);

  // 5. Idempotency replay returns 200 without duplicating invoice
  const replayRes = await fetch(`${baseUrl}/api/shop/sales`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      customerType: 'shop_farmer',
      billingMode: 'cash',
      farmerId: String(creditFarmerId),
      items: [{ productId: String(sealedProdId), quantity: 5, unit: 'kg' }],
      payment: { method: 'Cash' },
      idempotencyKey: 'cash-credit-farmer-1',
    }),
  });
  assert.equal(replayRes.status, 200);
  const replayJson = await replayRes.json();
  assert.equal(replayJson._idempotent, true);

  // 6. Staff manual send without token creates failed log (attempt #1) & retry appends attempt #2 without duplicating invoice
  const sendRes = await fetch(`${baseUrl}/api/shop/whatsapp/invoices/${looseSale._id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({}),
  });
  assert.equal(sendRes.status, 200);
  const sendJson = await sendRes.json();
  assert.equal(sendJson.status, 'failed');

  const retryRes = await fetch(`${baseUrl}/api/shop/whatsapp/invoices/${looseSale._id}/retry`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(retryRes.status, 200);
  const retryJson = await retryRes.json();
  assert.equal(retryJson.retryCount, 1);
  assert.equal(retryJson.retryHistory.length, 2);
});

test('Phase 4: Credit (Appu) billing strictly validates approval, agreement, active culture (pond optional), stock/expiry, and credit limit', async (t) => {
  const store = createPhase4Harness(t);
  const token = makeStaffToken(ROLES.BILLING_STAFF);

  const prodId = new mongoose.Types.ObjectId();
  const expiredOnlyProdId = new mongoose.Types.ObjectId();

  store.products.set(String(prodId), {
    _id: prodId,
    name: 'Grower Feed',
    code: 'GF-25',
    company: 'Avanti',
    hsnCode: '2309',
    taxClassificationStatus: 'verified',
    taxVerified: true,
    mrp: 120,
    mrpPaise: 12000,
    baseStockUnit: 'kg',
    approvedSellingRatePaise: 10000, // ₹100/kg
    approvedSellingRate: 100,
    gstRate: 0,
    gstInclusive: true,
    allowLooseSale: false,
    stockQuantity: 100,
    isActive: true,
    usageInstructions: {
      dosage: '3% of biomass daily',
      timing: 'Morning and evening feeds',
    },
  });

  const bGfId = new mongoose.Types.ObjectId();
  store.batches.set(String(bGfId), {
    _id: bGfId,
    productId: prodId,
    batchNumber: 'B-GF-OK',
    quantity: 100,
    availableQuantity: 100,
    unitCostPaise: 8000,
    expiryDate: new Date(Date.now() + 180 * 86400 * 1000),
    status: 'active',
  });

  store.products.set(String(expiredOnlyProdId), {
    _id: expiredOnlyProdId,
    name: 'Expired Mineral',
    code: 'EM-1',
    company: 'Kakatiya',
    hsnCode: '2309',
    taxClassificationStatus: 'verified',
    taxVerified: true,
    mrp: 250,
    mrpPaise: 25000,
    baseStockUnit: 'kg',
    approvedSellingRatePaise: 20000,
    approvedSellingRate: 200,
    gstRate: 0,
    gstInclusive: true,
    stockQuantity: 10,
    isActive: true,
  });

  const bExpId = new mongoose.Types.ObjectId();
  store.batches.set(String(bExpId), {
    _id: bExpId,
    productId: expiredOnlyProdId,
    batchNumber: 'B-EXP-ONLY',
    quantity: 10,
    availableQuantity: 10,
    unitCostPaise: 10000,
    expiryDate: new Date(Date.now() - 2 * 86400 * 1000), // expired 2 days ago!
    status: 'active',
  });

  // Farmer A: Fully approved with verified agreement + active culture (pond omitted!)
  const fApprovedId = new mongoose.Types.ObjectId();
  const cultureAId = new mongoose.Types.ObjectId();
  store.farmers.set(String(fApprovedId), {
    _id: fApprovedId,
    farmerCode: 'FRM-2026-0101',
    name: 'Venkat Approved',
    phoneNumber: '9876500101',
    isActive: true,
    creditStatus: 'approved',
    creditLimitPaise: 200000, // ₹2,000 limit
    totalCreditPaise: 50000,  // ₹500 already used => ₹1,500 available
    creditApproval: {
      status: 'approved',
      approvedLimitPaise: 200000,
      agreementNumber: 'AGR-2026-101',
      agreementValidUntil: new Date(Date.now() + 60 * 86400 * 1000),
    },
  });
  store.cultures.set(String(cultureAId), {
    _id: cultureAId,
    cultureId: 'CULT-2026-0101',
    farmerId: fApprovedId,
    cropType: 'Vannamei',
    startDate: new Date(),
    status: 'active',
  });

  // Farmer B: Unapproved farmer
  const fUnapprovedId = new mongoose.Types.ObjectId();
  store.farmers.set(String(fUnapprovedId), {
    _id: fUnapprovedId,
    farmerCode: 'FRM-2026-0102',
    name: 'Ramesh Pending',
    phoneNumber: '9876500102',
    isActive: true,
    creditStatus: 'pending',
    creditLimitPaise: 0,
    totalCreditPaise: 0,
  });

  // Check eligibility endpoint
  const eligOkRes = await fetch(`${baseUrl}/api/shop/farmers/${fApprovedId}/credit-eligibility`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(eligOkRes.status, 200);
  const eligOk = await eligOkRes.json();
  assert.equal(eligOk.canBillCredit, true);
  assert.equal(eligOk.availableCreditPaise, 150000);
  assert.equal(eligOk.agreementStatusSummary.hasVerifiedAgreement, true);
  assert.equal(eligOk.activeCultures.length, 1);

  const eligFailRes = await fetch(`${baseUrl}/api/shop/farmers/${fUnapprovedId}/credit-eligibility`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(eligFailRes.status, 200);
  const eligFail = await eligFailRes.json();
  assert.equal(eligFail.canBillCredit, false);

  // 1. Over-limit credit request (20 kg * ₹100 = ₹2,000 > ₹1,500 avail) -> 422
  const overLimitRes = await fetch(`${baseUrl}/api/shop/sales`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      customerType: 'shop_farmer',
      billingMode: 'credit',
      strictCreditValidation: true,
      farmerId: String(fApprovedId),
      cultureId: String(cultureAId),
      items: [{ productId: String(prodId), quantity: 20, unit: 'kg' }],
      payment: { method: 'Credit' },
      idempotencyKey: 'credit-over-1',
    }),
  });
  const overLimitRaw = await overLimitRes.text();
  assert.equal(overLimitRes.status, 422, overLimitRaw);

  // 2. Expired-only stock rejected -> 409 EXPIRED_BATCH_STOCK
  const expRes = await fetch(`${baseUrl}/api/shop/sales`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      customerType: 'shop_farmer',
      billingMode: 'cash',
      farmerId: String(fApprovedId),
      items: [{ productId: String(expiredOnlyProdId), quantity: 1, unit: 'kg' }],
      payment: { method: 'Cash' },
      idempotencyKey: 'exp-only-1',
    }),
  });
  const expRaw = await expRes.text();
  assert.equal(expRes.status, 409, expRaw);

  // 3. Valid credit sale within limit (10 kg = ₹1,000 <= ₹1,500 avail) without pond
  const creditOkRes = await fetch(`${baseUrl}/api/shop/sales`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      customerType: 'shop_farmer',
      billingMode: 'credit',
      strictCreditValidation: true,
      farmerId: String(fApprovedId),
      cultureId: String(cultureAId),
      items: [{ productId: String(prodId), quantity: 10, unit: 'kg' }],
      payment: { method: 'Credit' },
      idempotencyKey: 'credit-ok-1',
    }),
  });
  const creditOkRaw = await creditOkRes.text();
  assert.equal(creditOkRes.status, 201, creditOkRaw);
  const creditOk = JSON.parse(creditOkRaw);
  assert.equal(creditOk.paymentMode, 'Credit');
  assert.equal(creditOk.totalAmountPaise, 100000);
  assert.equal(store.farmers.get(String(fApprovedId))?.totalCreditPaise, 150000);

  // 4. WhatsApp prepare uses master usageInstructions from product
  const waPrepRes = await fetch(`${baseUrl}/api/shop/whatsapp/prepare/invoice/${creditOk._id}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(waPrepRes.status, 200);
  const waPrep = await waPrepRes.json();
  assert.match(waPrep.messageText, /3% of biomass daily/);
});

test('Phase 4B Pricing Correction: MRP-discount Cash/Credit rates, GST-aware profit, pending approval preservation & billing confidentiality', async (t) => {
  const store = createPhase4Harness(t);

  const ownerToken = signAccess({ id: 'owner-pricing-1', role: ROLES.OWNER, col: 'admin', name: 'Owner' });
  const invToken = signAccess({ id: 'inv-pricing-1', role: ROLES.INVENTORY_ADMIN, col: 'admin', name: 'InvAdmin' });
  const staffToken = signAccess({ id: 'staff-pricing-1', role: ROLES.BILLING_STAFF, col: 'staff', name: 'Cashier' });

  // 1. Validate discount limits (< 0 or > 100 rejected cleanly with 400)
  const badDiscRes = await fetch(`${baseUrl}/api/products`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      company: 'Avanti',
      name: 'Invalid Disc Feed',
      category: 'Feed',
      packageType: 'Bag',
      packSize: 25,
      unit: 'kg',
      baseStockUnit: 'kg',
      mrp: 1500,
      cashSellingDiscountPercent: 105,
      creditSellingDiscountPercent: 5,
    }),
  });
  assert.equal(badDiscRes.status, 400);

  // 2. Owner creates product with GST-exclusive Purchase Rate (₹1,000 + 5% = ₹1,050), MRP ₹1,500, Cash 10% (₹1,350), Credit 5% (₹1,425)
  const createRes = await fetch(`${baseUrl}/api/products`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      company: 'Avanti',
      name: 'SuperFeed 25kg',
      code: 'SF-25',
      category: 'Feed',
      packageType: 'Bag',
      packSize: 25,
      unit: 'kg',
      baseStockUnit: 'kg',
      mrp: 1500,
      purchaseRate: 1000,
      rateTaxBasis: 'exclusive',
      gstRate: 5,
      hsnCode: '230990',
      taxClassificationStatus: 'taxable',
      taxVerified: true,
      cashSellingDiscountPercent: 10,
      creditSellingDiscountPercent: 5,
    }),
  });
  assert.equal(createRes.status, 201);
  const created: any = await createRes.json();
  assert.equal(created.purchaseRateInclGstPerPackagePaise, 105000);
  assert.equal(created.purchaseDiscountPercent, 30);
  assert.equal(created.cashSellingRatePerPackagePaise, 135000);
  assert.equal(created.creditSellingRatePerPackagePaise, 142500);
  assert.equal(created.gstInclusive, true);
  // Accounting GP: Net Rev excl. 5% GST vs Purchase Cost excl. 5% GST (₹1,000 = 100000p)
  assert.equal(created.cashNetRevenueExclGstPaise, 128571);
  assert.equal(created.cashGrossProfitPaise, 28571);
  assert.equal(created.creditNetRevenueExclGstPaise, 135714);
  assert.equal(created.creditGrossProfitPaise, 35714);

  // Seed sellable batch & approved farmer with active culture so we can verify billing & preservation
  const prodDoc = store.products.get(String(created._id));
  prodDoc.stockQuantity = 200;
  store.products.set(String(created._id), prodDoc);
  const bDualId = new mongoose.Types.ObjectId();
  store.batches.set(String(bDualId), {
    _id: bDualId,
    productId: created._id,
    batchNumber: 'SF-B1',
    availableQuantity: 200,
    quantity: 200,
    landedCostPaise: 4000, // ₹40/kg = ₹1,000/25kg bag
    status: 'active',
  });
  const fId = new mongoose.Types.ObjectId();
  store.farmers.set(String(fId), {
    _id: fId,
    farmerCode: 'FRM-DUAL-1',
    name: 'Lakshmi Farmers',
    phoneNumber: '9876540001',
    isActive: true,
    creditStatus: 'approved',
    creditLimitPaise: 500000,
    totalCreditPaise: 0,
    creditApproval: {
      status: 'approved',
      approvedLimitPaise: 500000,
      agreementNumber: 'AGR-DUAL-1',
      agreementValidUntil: new Date(Date.now() + 60 * 86400 * 1000),
    },
    agreementDocs: [{ agreementNumber: 'AGR-DUAL-1', verified: true }],
  });
  const cId = new mongoose.Types.ObjectId();
  store.cultures.set(String(cId), {
    _id: cId,
    farmerId: fId,
    cultureId: 'CUL-DUAL-1',
    cropType: 'Vannamei',
    status: 'active',
  });

  // 3. Edit Product with new discounts (Cash 20% = 1200, Credit 10% = 1350) + below-cost check? Preserve existing approved rates!
  const editRes = await fetch(`${baseUrl}/api/products/${created._id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      mrp: 1500,
      gstRate: 5,
      cashSellingDiscountPercent: 40, // 1500 * 0.60 = ₹900 (< ₹1,000 landed cost -> below-cost warning!)
      creditSellingDiscountPercent: 10, // 1500 * 0.90 = ₹1,350
    }),
  });
  assert.equal(editRes.status, 200);
  const edited: any = await editRes.json();
  // Existing approved rates MUST remain preserved until reviewed & approved!
  assert.equal(edited.cashSellingRatePerPackagePaise, 135000);
  assert.equal(edited.creditSellingRatePerPackagePaise, 142500);
  assert.equal(edited.pendingPriceReview?.hasPending, true);
  assert.equal(edited.pendingPriceReview?.cashSellingRatePaise, 90000);
  assert.equal(edited.pendingPriceReview?.creditSellingRatePaise, 135000);
  assert.equal(edited.pendingPriceReview?.belowCostWarning, true);

  // 4. Staff Cash & Credit Billing BEFORE review approval still use preserved Cash (₹1,350) and Credit (₹1,425), GST-inclusive (NO extra GST added)
  const cashBillBeforeRes = await fetch(`${baseUrl}/api/shop/sales`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${staffToken}` },
    body: JSON.stringify({
      customerType: 'walk_in',
      billingMode: 'cash',
      walkInCustomer: { name: 'Walk-in Cash' },
      items: [{ productId: String(created._id), quantity: 1, unit: 'Bag' }],
      payment: { method: 'Cash' },
      idempotencyKey: 'dual-cash-before',
    }),
  });
  assert.equal(cashBillBeforeRes.status, 201);
  const cashBillBefore: any = await cashBillBeforeRes.json();
  assert.equal(cashBillBefore.totalAmountPaise, 135000);
  assert.equal(cashBillBefore.subtotalPaise + cashBillBefore.gstTotalPaise, 135000);

  const creditBillBeforeRes = await fetch(`${baseUrl}/api/shop/sales`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${staffToken}` },
    body: JSON.stringify({
      customerType: 'shop_farmer',
      billingMode: 'credit',
      strictCreditValidation: true,
      farmerId: String(fId),
      cultureId: String(cId),
      items: [{ productId: String(created._id), quantity: 1, unit: 'Bag' }],
      payment: { method: 'Credit' },
      idempotencyKey: 'dual-credit-before',
    }),
  });
  assert.equal(creditBillBeforeRes.status, 201);
  const creditBillBefore: any = await creditBillBeforeRes.json();
  assert.equal(creditBillBefore.totalAmountPaise, 142500);
  assert.equal(creditBillBefore.subtotalPaise + creditBillBefore.gstTotalPaise, 142500);

  // 5. Confidentiality check: inventory_admin & billing_staff must not see purchase costs, purchase discounts, profit, or margins; billing_staff also must not see selling discounts
  const staffProdRes = await fetch(`${baseUrl}/api/products/${created._id}`, {
    headers: { Authorization: `Bearer ${staffToken}` },
  });
  assert.equal(staffProdRes.status, 200);
  const staffProd: any = await staffProdRes.json();
  assert.equal(staffProd.cashSellingRatePerPackagePaise, 135000);
  assert.equal(staffProd.creditSellingRatePerPackagePaise, 142500);
  assert.equal(staffProd.purchaseRate, undefined);
  assert.equal(staffProd.purchaseRateInclGst, undefined);
  assert.equal(staffProd.purchaseDiscountPercent, undefined);
  assert.equal(staffProd.cashSellingDiscountPercent, undefined);
  assert.equal(staffProd.creditSellingDiscountPercent, undefined);
  assert.equal(staffProd.cashGrossProfitPaise, undefined);
  assert.equal(staffProd.creditGrossProfitPaise, undefined);
  assert.equal(staffProd.grossProfitPaise, undefined);
  assert.equal(staffProd.belowCostWarning, undefined);

  const invProdRes = await fetch(`${baseUrl}/api/products/${created._id}`, {
    headers: { Authorization: `Bearer ${invToken}` },
  });
  const invProd: any = await invProdRes.json();
  assert.equal(invProd.purchaseRate, undefined);
  assert.equal(invProd.purchaseDiscountPercent, undefined);
  assert.equal(invProd.cashGrossProfitPaise, undefined);
  assert.equal(invProd.creditGrossProfitPaise, undefined);

  // 6. Admin reviews & approves revised rates -> live Cash (₹1,200 @ 20%) and Credit (₹1,350 @ 10%) become active!
  const approveRes = await fetch(`${baseUrl}/api/products/${created._id}/selling-price`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      approvePending: true,
      mrp: 1500,
      cashSellingDiscountPercent: 20,
      creditSellingDiscountPercent: 10,
      gstRate: 5,
    }),
  });
  assert.equal(approveRes.status, 200);
  const approved: any = await approveRes.json();
  assert.equal(approved.pendingPriceReview?.hasPending, false);
  assert.equal(approved.cashSellingRatePerPackagePaise, 120000);
  assert.equal(approved.creditSellingRatePerPackagePaise, 135000);

  const cashBillAfterRes = await fetch(`${baseUrl}/api/shop/sales`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${staffToken}` },
    body: JSON.stringify({
      customerType: 'walk_in',
      billingMode: 'cash',
      walkInCustomer: { name: 'Walk-in Cash After' },
      items: [{ productId: String(created._id), quantity: 1, unit: 'Bag' }],
      payment: { method: 'Cash' },
      idempotencyKey: 'dual-cash-after',
    }),
  });
  assert.equal(cashBillAfterRes.status, 201);
  const cashBillAfter: any = await cashBillAfterRes.json();
  assert.equal(cashBillAfter.totalAmountPaise, 120000);
});
