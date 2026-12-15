import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import { ROLES } from '../constants/roles.js';
import { signAccess } from '../utils/auth.js';
import { serializeInvoice, serializeShopFarmer } from '../utils/serializer.js';
import {
  buildInvoicePrintContract,
  createSaleInvoice,
  createSaleReturn,
  recordPaymentOrCreditCollection,
} from '../services/billingService.js';
import {
  addFarmerChequeReference,
  buildFarmerLedgerAndCreditStatement,
  recordFarmerLedgerAdjustment,
  recordFarmerOpeningBalance,
  suspendOrReactivateFarmerCredit,
  updateFarmerCreditApproval,
} from '../services/farmerCreditService.js';
import {
  approveAndSettleHarvest,
  createHarvestSettlement,
} from '../services/harvestSettlementService.js';
import {
  Batch,
  DayClose,
  Invoice,
  LedgerEntry,
  Payment,
  Product,
  HarvestDraft,
} from '../db.js';
import { computeDailyCashSummary } from '../routes/dayclose.js';
import { getIstDateKey } from '../services/sequenceService.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { ShopCulture } from '../models/culture.js';
import { SaleReturn } from '../models/saleReturn.js';
import { StockMovement } from '../models/stockMovement.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { AuditLog } from '../utils/auditLog.js';
import { ShopGeneralExpense } from '../models/shopGeneralExpense.js';
import { ShopPayrollPayment, ShopSalaryAdvance } from '../models/shopPayroll.js';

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

// ── In-Memory Transactional Harness for Phase 2C Workflows ──────────────────

function createPhase2cHarness(t: any) {
  const store = {
    companies: [] as any[],
    farmers: new Map<string, any>(),
    cultures: new Map<string, any>(),
    products: new Map<string, any>(),
    batches: new Map<string, any>(),
    invoices: new Map<string, any>(),
    payments: new Map<string, any>(),
    ledgerentries: [] as any[],
    stockmovements: [] as any[],
    salereturns: [] as any[],
    settlements: new Map<string, any>(),
    daycloses: new Map<string, any>(),
    drafts: new Map<string, any>(),
    audits: [] as any[],
    counters: new Map<string, number>(),
  };

  let txDepth = 0;
  let snapshot: any = null;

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

  const cloneMap = (m: Map<string, any>) => Array.from(m.entries()).map(([k, v]) => [k, deepClone(v)] as [string, any]);
  const cloneStore = () => ({
    farmers: cloneMap(store.farmers),
    cultures: cloneMap(store.cultures),
    products: cloneMap(store.products),
    batches: cloneMap(store.batches),
    invoices: cloneMap(store.invoices),
    payments: cloneMap(store.payments),
    ledgerentries: deepClone(store.ledgerentries),
    stockmovements: deepClone(store.stockmovements),
    salereturns: deepClone(store.salereturns),
    settlements: cloneMap(store.settlements),
    daycloses: cloneMap(store.daycloses),
    drafts: cloneMap(store.drafts),
    audits: deepClone(store.audits),
  });
  const restoreStore = (snap: any) => {
    store.farmers = new Map(snap.farmers);
    store.cultures = new Map(snap.cultures);
    store.products = new Map(snap.products);
    store.batches = new Map(snap.batches);
    store.invoices = new Map(snap.invoices);
    store.payments = new Map(snap.payments);
    store.ledgerentries = snap.ledgerentries;
    store.stockmovements = snap.stockmovements;
    store.salereturns = snap.salereturns;
    store.settlements = new Map(snap.settlements);
    store.daycloses = new Map(snap.daycloses);
    store.drafts = new Map(snap.drafts);
    store.audits = snap.audits;
  };

  const wrapQuery = (val: any) => {
    const q: any = Promise.resolve(val);
    q.session = () => q;
    q.sort = () => q;
    q.select = () => q;
    q.populate = () => {
      // Populate productId or category if needed on invoice items for breakdown tests
      if (Array.isArray(val)) {
        for (const doc of val) {
          if (doc?.items && Array.isArray(doc.items)) {
            for (const it of doc.items) {
              if (it.productId && !(it.productId as any).category) {
                const p = store.products.get(String(it.productId));
                if (p) it.productId = deepClone(p);
              }
            }
          }
        }
      }
      return q;
    };
    q.lean = () => q;
    return q;
  };

  const attachSave = (colMap: Map<string, any>, doc: any) => ({
    ...doc,
    toObject() {
      const { toObject: _t, save: _s, ...rest } = this;
      return deepClone(rest);
    },
    async save(opts?: { session?: any }) {
      const { toObject: _t, save: _s, ...rest } = this;
      const had = colMap.has(String(rest._id));
      const prev = had ? deepClone(colMap.get(String(rest._id))) : null;
      colMap.set(String(rest._id), deepClone(rest));
      if (opts?.session?._undos) {
        opts.session._undos.push(() => {
          if (had) colMap.set(String(rest._id), prev);
          else colMap.delete(String(rest._id));
        });
      }
      return this;
    },
  });

  t.mock.method(mongoose, 'startSession', async () => {
    const sessionObj: any = {
      _undos: [] as Array<() => void>,
      async withTransaction(fn: () => Promise<any>) {
        txDepth += 1;
        if (txDepth === 1) snapshot = cloneStore();
        sessionObj._undos = [];
        try {
          return await fn();
        } catch (err) {
          for (let i = sessionObj._undos.length - 1; i >= 0; i--) {
            try { sessionObj._undos[i](); } catch { /* ignore */ }
          }
          if (txDepth === 1 && snapshot && sessionObj._undos.length === 0) restoreStore(snapshot);
          throw err;
        } finally {
          txDepth -= 1;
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

  t.mock.method(CompanyMaster, 'findOne', () => wrapQuery(store.companies[0] || null));

  t.mock.method(ShopFarmer, 'findById', (id: string) => {
    const doc = store.farmers.get(String(id));
    return wrapQuery(doc ? attachSave(store.farmers, doc) : null);
  });

  t.mock.method(ShopFarmer, 'findOneAndUpdate', (filter: any, update: any, opts?: any) => {
    const f = store.farmers.get(String(filter._id));
    if (!f) return wrapQuery(null);
    if (filter.totalCreditPaise?.$gte != null && (f.totalCreditPaise ?? 0) < filter.totalCreditPaise.$gte) {
      return wrapQuery(null);
    }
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
    }
    store.farmers.set(String(f._id), f);
    if (opts?.session?._undos) {
      opts.session._undos.push(() => store.farmers.set(String(f._id), prev));
    }
    return wrapQuery(attachSave(store.farmers, f));
  });

  t.mock.method(ShopCulture, 'findById', (id: string) => {
    const doc = store.cultures.get(String(id));
    return wrapQuery(doc ? attachSave(store.cultures, doc) : null);
  });

  t.mock.method(Product, 'findById', (id: string) => {
    const doc = store.products.get(String(id));
    return wrapQuery(doc ? attachSave(store.products, doc) : null);
  });

  t.mock.method(Product, 'find', (filter: any = {}) => {
    const ids = Array.isArray(filter._id?.$in) ? new Set(filter._id.$in.map(String)) : null;
    const list = Array.from(store.products.values())
      .filter((p) => (!ids || ids.has(String(p._id))))
      .map((p) => attachSave(store.products, p));
    return wrapQuery(list);
  });

  t.mock.method(Product, 'findOneAndUpdate', (filter: any, update: any, opts?: any) => {
    const doc = store.products.get(String(filter._id));
    if (!doc) return wrapQuery(null);
    if (filter.stockQuantity?.$gte != null && (doc.stockQuantity || 0) < filter.stockQuantity.$gte) return wrapQuery(null);
    const prev = deepClone(doc);
    doc.stockQuantity = Math.round(((doc.stockQuantity || 0) + (update.$inc?.stockQuantity || 0)) * 1_000_000) / 1_000_000;
    store.products.set(String(doc._id), doc);
    if (opts?.session?._undos) {
      opts.session._undos.push(() => store.products.set(String(doc._id), prev));
    }
    return wrapQuery(attachSave(store.products, doc));
  });

  t.mock.method(Batch, 'find', (filter: any = {}) => {
    const list = Array.from(store.batches.values())
      .filter((b) => (!filter.productId || String(b.productId) === String(filter.productId)) && (!filter.status || b.status === filter.status))
      .map((b) => attachSave(store.batches, b));
    return wrapQuery(list);
  });

  t.mock.method(Batch, 'findById', (id: string) => {
    const b = store.batches.get(String(id));
    return wrapQuery(b ? attachSave(store.batches, b) : null);
  });

  t.mock.method(Batch, 'findByIdAndUpdate', (id: string, update: any, opts?: any) => {
    const b = store.batches.get(String(id));
    if (!b) return wrapQuery(null);
    const prev = deepClone(b);
    if (update.$inc?.availableQuantity) b.availableQuantity += update.$inc.availableQuantity;
    if (update.$inc?.quantity) b.quantity += update.$inc.quantity;
    if (update.$inc?.damagedQuantity) b.damagedQuantity = (b.damagedQuantity || 0) + update.$inc.damagedQuantity;
    if (update.$inc?.soldQuantity) b.soldQuantity = (b.soldQuantity || 0) + update.$inc.soldQuantity;
    store.batches.set(String(b._id), b);
    if (opts?.session?._undos) {
      opts.session._undos.push(() => store.batches.set(String(b._id), prev));
    }
    return wrapQuery(attachSave(store.batches, b));
  });

  t.mock.method(Batch, 'findOneAndUpdate', (filter: any, update: any, opts?: any) => {
    const b = store.batches.get(String(filter._id));
    if (!b || (filter.status && b.status !== filter.status)) return wrapQuery(null);
    if (filter.availableQuantity?.$gte != null && b.availableQuantity < filter.availableQuantity.$gte) return wrapQuery(null);
    const prev = deepClone(b);
    b.availableQuantity += update.$inc?.availableQuantity || 0;
    b.quantity += update.$inc?.quantity || 0;
    b.soldQuantity = (b.soldQuantity || 0) + (update.$inc?.soldQuantity || 0);
    store.batches.set(String(b._id), b);
    if (opts?.session?._undos) {
      opts.session._undos.push(() => store.batches.set(String(b._id), prev));
    }
    return wrapQuery(attachSave(store.batches, b));
  });

  t.mock.method(Invoice, 'findOne', (filter: any) => {
    const hit = Array.from(store.invoices.values()).find((i) => i.idempotencyKey === filter.idempotencyKey);
    return wrapQuery(hit ? attachSave(store.invoices, hit) : null);
  });

  t.mock.method(Invoice, 'findById', (id: string) => {
    const hit = store.invoices.get(String(id));
    return wrapQuery(hit ? attachSave(store.invoices, hit) : null);
  });

  t.mock.method(Invoice, 'find', (filter: any = {}) => {
    const list = Array.from(store.invoices.values())
      .filter((i) => {
        if (filter.farmerId && String(i.farmerId) !== String(filter.farmerId)) return false;
        if (filter.cultureId && String(i.cultureId) !== String(filter.cultureId)) return false;
        if (filter.status?.$ne && i.status === filter.status.$ne) return false;
        if (filter.createdAt?.$gte && new Date(i.createdAt) < new Date(filter.createdAt.$gte)) return false;
        if (filter.createdAt?.$lt && new Date(i.createdAt) >= new Date(filter.createdAt.$lt)) return false;
        return true;
      })
      .map((i) => attachSave(store.invoices, i));
    return wrapQuery(list);
  });

  t.mock.method(Invoice, 'create', async (docs: any[], opts?: any) => {
    const createdIds: string[] = [];
    const out = docs.map((d) => {
      const saved = { ...deepClone(d), _id: d._id || new mongoose.Types.ObjectId(), createdAt: d.createdAt || new Date() };
      store.invoices.set(String(saved._id), saved);
      createdIds.push(String(saved._id));
      return attachSave(store.invoices, saved);
    });
    if (opts?.session?._undos) {
      opts.session._undos.push(() => {
        for (const id of createdIds) store.invoices.delete(id);
      });
    }
    return out;
  });

  t.mock.method(Payment, 'findOne', (filter: any) => {
    const hit = Array.from(store.payments.values()).find((p) => p.idempotencyKey === filter.idempotencyKey);
    return wrapQuery(hit ? attachSave(store.payments, hit) : null);
  });

  t.mock.method(Payment, 'find', (filter: any = {}) => {
    const list = Array.from(store.payments.values())
      .filter((p) => {
        if (filter.invoiceId && String(p.invoiceId) !== String(filter.invoiceId)) return false;
        if (filter.farmerId && String(p.farmerId) !== String(filter.farmerId)) return false;
        if (filter.cultureId && String(p.cultureId) !== String(filter.cultureId)) return false;
        if (filter.createdAt?.$gte && new Date(p.createdAt) < new Date(filter.createdAt.$gte)) return false;
        if (filter.createdAt?.$lt && new Date(p.createdAt) >= new Date(filter.createdAt.$lt)) return false;
        return true;
      })
      .map((p) => attachSave(store.payments, p));
    return wrapQuery(list);
  });

  t.mock.method(ShopGeneralExpense, 'find', () => wrapQuery([]));
  t.mock.method(ShopSalaryAdvance, 'find', () => wrapQuery([]));
  t.mock.method(ShopPayrollPayment, 'find', () => wrapQuery([]));

  t.mock.method(Payment, 'create', async (docs: any[], opts?: any) => {
    const createdIds: string[] = [];
    const out = docs.map((d) => {
      const saved = { ...deepClone(d), _id: d._id || new mongoose.Types.ObjectId(), createdAt: d.createdAt || new Date() };
      store.payments.set(String(saved._id), saved);
      createdIds.push(String(saved._id));
      return attachSave(store.payments, saved);
    });
    if (opts?.session?._undos) {
      opts.session._undos.push(() => {
        for (const id of createdIds) store.payments.delete(id);
      });
    }
    return out;
  });

  t.mock.method(LedgerEntry, 'findOne', (filter: any) => {
    const hit = store.ledgerentries.find((l) => l.idempotencyKey === filter.idempotencyKey);
    return wrapQuery(hit || null);
  });

  t.mock.method(LedgerEntry, 'find', (filter: any = {}) => {
    const list = store.ledgerentries.filter(
      (l) => (!filter.farmerId || String(l.farmerId) === String(filter.farmerId)) && (!filter.cultureId || String(l.cultureId) === String(filter.cultureId))
    );
    return wrapQuery(list);
  });

  t.mock.method(LedgerEntry, 'create', async (docs: any[], opts?: any) => {
    const createdIds = new Set<string>();
    const out = docs.map((d) => {
      const saved = { ...deepClone(d), _id: new mongoose.Types.ObjectId(), createdAt: new Date() };
      store.ledgerentries.push(saved);
      createdIds.add(String(saved._id));
      return attachSave(new Map(), saved);
    });
    if (opts?.session?._undos) {
      opts.session._undos.push(() => {
        store.ledgerentries = store.ledgerentries.filter((x) => !createdIds.has(String(x._id)));
      });
    }
    return out;
  });

  t.mock.method(StockMovement, 'create', async (docs: any[], opts?: any) => {
    const createdIds = new Set<string>();
    const out = docs.map((d) => {
      const saved = { ...deepClone(d), _id: new mongoose.Types.ObjectId(), createdAt: new Date() };
      store.stockmovements.push(saved);
      createdIds.add(String(saved._id));
      return attachSave(new Map(), saved);
    });
    if (opts?.session?._undos) {
      opts.session._undos.push(() => {
        store.stockmovements = store.stockmovements.filter((x) => !createdIds.has(String(x._id)));
      });
    }
    return out;
  });

  t.mock.method(SaleReturn, 'findOne', (filter: any) => {
    const hit = store.salereturns.find((r) => r.idempotencyKey === filter.idempotencyKey);
    return wrapQuery(hit || null);
  });

  t.mock.method(SaleReturn, 'find', (filter: any = {}) => {
    const list = store.salereturns.filter((r) => {
      if (filter.invoiceId && String(r.invoiceId) !== String(filter.invoiceId)) return false;
      if (filter.farmerId && String(r.farmerId) !== String(filter.farmerId)) return false;
      if (filter.refundStatus?.$ne && r.refundStatus === filter.refundStatus.$ne) return false;
      if (filter.createdAt?.$gte && new Date(r.createdAt) < new Date(filter.createdAt.$gte)) return false;
      if (filter.createdAt?.$lt && new Date(r.createdAt) >= new Date(filter.createdAt.$lt)) return false;
      return true;
    });
    return wrapQuery(list);
  });

  t.mock.method(SaleReturn, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = { ...deepClone(d), _id: d._id || new mongoose.Types.ObjectId(), createdAt: new Date() };
      store.salereturns.push(saved);
      return attachSave(new Map(), saved);
    });
  });

  t.mock.method(HarvestDraft, 'findById', (id: string) => {
    const d = store.drafts.get(String(id));
    return wrapQuery(d ? attachSave(store.drafts, d) : null);
  });

  t.mock.method(HarvestSettlement, 'findOne', (filter: any) => {
    const hit = Array.from(store.settlements.values()).find((s) => s.idempotencyKey === filter.idempotencyKey);
    return wrapQuery(hit ? attachSave(store.settlements, hit) : null);
  });

  t.mock.method(HarvestSettlement, 'findById', (id: string) => {
    const hit = store.settlements.get(String(id));
    return wrapQuery(hit ? attachSave(store.settlements, hit) : null);
  });

  t.mock.method(HarvestSettlement, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const id = d._id || new mongoose.Types.ObjectId();
      const saved = { ...deepClone(d), _id: id, createdAt: new Date() };
      store.settlements.set(String(id), saved);
      return attachSave(store.settlements, saved);
    });
  });

  t.mock.method(DayClose, 'findOne', (filter: any = {}) => {
    const hit = Array.from(store.daycloses.values()).find((dc) => {
      if (filter.idempotencyKey) return dc.idempotencyKey === filter.idempotencyKey;
      if (Array.isArray(filter.$or)) {
        return filter.$or.some((clause: any) =>
          (clause.dateKey && dc.dateKey === clause.dateKey) ||
          (clause.date && new Date(dc.date).getTime() === new Date(clause.date).getTime())
        );
      }
      if (filter.dateKey) return dc.dateKey === filter.dateKey;
      return false;
    });
    return wrapQuery(hit ? attachSave(store.daycloses, hit) : null);
  });

  t.mock.method(DayClose, 'findById', (id: string) => {
    const hit = store.daycloses.get(String(id));
    return wrapQuery(hit ? attachSave(store.daycloses, hit) : null);
  });

  t.mock.method(DayClose, 'create', async (docOrDocs: any) => {
    const mk = (d: any) => {
      const id = d._id || new mongoose.Types.ObjectId();
      const saved = { ...deepClone(d), _id: id, createdAt: new Date() };
      store.daycloses.set(String(id), saved);
      return attachSave(store.daycloses, saved);
    };
    return Array.isArray(docOrDocs) ? docOrDocs.map(mk) : mk(docOrDocs);
  });

  t.mock.method(AuditLog, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    for (const d of arr) store.audits.push(deepClone(d));
    return arr;
  });

  return store;
}

// ── 1. Walk-in Cash Sales, Cheque Secrecy, Credit Suspension & Reactivation ───

test('Walk-in cash sales skip credit approval & block credit; cheques & agreements are redacted from staff; suspension blocks credit billing', async (t) => {
  const store = createPhase2cHarness(t);
  const feedId = new mongoose.Types.ObjectId();
  const batchId = new mongoose.Types.ObjectId();
  const farmerId = new mongoose.Types.ObjectId();

  store.products.set(String(feedId), {
    _id: feedId,
    name: 'AquaFeed Gold',
    code: 'AFG-25',
    category: 'Feed',
    hsnCode: '230990',
    baseStockUnit: 'kg',
    packSize: 25,
    batchTracking: true,
    mrp: 1500,
    mrpPaise: 150000,
    approvedSellingRate: 1200,
    approvedSellingRatePaise: 120000,
    gstRate: 0,
    taxClassificationStatus: 'exempt',
    taxVerified: true,
    isReturnable: true,
    usageInstructions: { dosage: '3% body weight daily', timing: 'Morning & Evening' },
    stockQuantity: 100,
    isActive: true,
  });

  store.batches.set(String(batchId), {
    _id: batchId,
    productId: feedId,
    batchNumber: 'B-AFG-1',
    expiryDate: new Date('2028-01-01'),
    quantity: 100,
    availableQuantity: 100,
    unitCostPaise: 90000,
    status: 'active',
  });

  // Walk-in credit sale MUST fail
  await assert.rejects(
    () =>
      createSaleInvoice({
        customerType: 'walk_in',
        walkInCustomer: { name: 'Raju Walkin', phoneNumber: '9888877777' },
        items: [{ productId: String(feedId), quantity: 1 }],
        payment: { method: 'Credit', amount: 0 },
        createdBy: 'billing_1',
      }),
    /Walk-in cash customers/i
  );

  // Walk-in Cash+UPI split succeeds with zero ShopFarmer record required
  const walkinRes = await createSaleInvoice({
    customerType: 'walk_in',
    walkInCustomer: { name: 'Raju Walkin', phoneNumber: '9888877777' },
    customerAcknowledgement: { acknowledged: true, reference: 'ACK-WALK-1', acknowledgedBy: 'Raju Walkin' },
    items: [{ productId: String(feedId), quantity: 1 }],
    payment: { allocations: [{ method: 'Cash', amount: 700 }, { method: 'UPI', amount: 500 }] },
    createdBy: 'billing_1',
  });
  assert.equal(walkinRes.invoice.customerType, 'walk_in');
  assert.equal(walkinRes.invoice.farmerId, 'WALK_IN');
  assert.equal(walkinRes.invoice.totalAmountPaise, 120000);
  assert.equal(store.ledgerentries.length, 0); // Walk-in creates NO farmer ledger entry
  assert.equal(store.products.get(String(feedId)).stockQuantity, 99);

  // Print contract exposes HSN, dosage instructions, acknowledgement, and strips COGS from staff
  const printStaff = await buildInvoicePrintContract(String(walkinRes.invoice._id), ROLES.BILLING_STAFF);
  assert.equal(printStaff.hsnTaxSummary[0].hsnCode, '230990');
  assert.equal(printStaff.dosageSummary[0].dosage, '3% body weight daily');
  assert.equal(printStaff.invoice.costOfGoodsPaise, undefined);

  // Registered farmer credit approval -> confidential cheque -> suspend -> reactivate
  store.farmers.set(String(farmerId), {
    _id: farmerId,
    farmerCode: 'FRM-2026-0001',
    name: 'Suresh Aqua',
    phoneNumber: '9000012345',
    totalCredit: 0,
    totalCreditPaise: 0,
    creditStatus: 'none',
    creditDueDays: 30,
    isActive: true,
  });

  await updateFarmerCreditApproval({
    farmerId: String(farmerId),
    status: 'approved',
    approvedLimitPaise: 300000, // ₹3,000 limit
    agreementNumber: 'AGR-01',
    reviewedBy: 'owner_1',
  });
  await addFarmerChequeReference({
    farmerId: String(farmerId),
    chequeNumber: 'CHQ-558899',
    bankName: 'SBI',
    accountLast4: '4321',
    amountPaise: 300000,
    recordedBy: 'owner_1',
  });

  const staffFarmerView = serializeShopFarmer(store.farmers.get(String(farmerId)), ROLES.BILLING_STAFF, true);
  assert.equal(staffFarmerView.chequeReferences, undefined);
  assert.equal(staffFarmerView.agreementDocs, undefined);
  assert.equal(staffFarmerView.notes, undefined);
  const salesAdminFarmerView = serializeShopFarmer(store.farmers.get(String(farmerId)), ROLES.SALES_ADMIN, true);
  assert.equal(salesAdminFarmerView.chequeReferences, undefined);
  const ownerFarmerView = serializeShopFarmer(store.farmers.get(String(farmerId)), ROLES.OWNER, true);
  assert.equal(ownerFarmerView.chequeReferences?.length, 1);

  // Suspend credit -> credit invoice blocked (403), cash invoice allowed
  await suspendOrReactivateFarmerCredit({
    farmerId: String(farmerId),
    action: 'suspend',
    reason: 'Overdue check',
    actorId: 'owner_1',
  });
  await assert.rejects(
    () =>
      createSaleInvoice({
        farmerId: String(farmerId),
        items: [{ productId: String(feedId), quantity: 1 }],
        payment: { method: 'Credit', amount: 0 },
        createdBy: 'billing_1',
      }),
    /suspended/i
  );

  // Reactivate credit -> succeeds
  await suspendOrReactivateFarmerCredit({
    farmerId: String(farmerId),
    action: 'reactivate',
    reason: 'Cleared prior due',
    approvedLimitPaise: 300000,
    actorId: 'owner_1',
  });
  const creditBill = await createSaleInvoice({
    farmerId: String(farmerId),
    items: [{ productId: String(feedId), quantity: 2 }], // ₹2,400 within ₹3,000 limit
    payment: { method: 'Credit', amount: 0 },
    createdBy: 'billing_1',
  });
  assert.equal(creditBill.invoice.creditAmountPaise, 240000);
  assert.equal(store.farmers.get(String(farmerId)).totalCreditPaise, 240000);
});

// ── 2. Opening Balance, Ledger Adjustments, Category Statement & Concurrent Credit Guard

test('Opening balance, ledger adjustments, Medicine vs Feed breakdown, return policy & concurrent credit limit enforcement', async (t) => {
  const store = createPhase2cHarness(t);
  const fId = new mongoose.Types.ObjectId();
  const cId = new mongoose.Types.ObjectId();
  const medId = new mongoose.Types.ObjectId();
  const nonRetId = new mongoose.Types.ObjectId();
  const medBatch = new mongoose.Types.ObjectId();
  const nrBatch = new mongoose.Types.ObjectId();

  store.farmers.set(String(fId), {
    _id: fId,
    farmerCode: 'FRM-2026-0002',
    name: 'Nagesh Rao',
    phoneNumber: '9848011223',
    totalCredit: 0,
    totalCreditPaise: 0,
    creditLimitPaise: 200000, // ₹2,000 limit
    creditStatus: 'approved',
    creditApproval: { status: 'approved', approvedLimitPaise: 200000 },
    creditDueDays: 30,
    isActive: true,
  });

  store.cultures.set(String(cId), {
    _id: cId,
    cultureId: 'CULT-2026-0100',
    farmerId: fId,
    status: 'active',
    totalPurchasedPaise: 0,
    totalPaidPaise: 0,
  });

  store.products.set(String(medId), {
    _id: medId,
    name: 'Virkon Aqua',
    code: 'MED-1',
    category: 'Medicine',
    hsnCode: '380894',
    baseStockUnit: 'kg',
    batchTracking: true,
    mrp: 1200,
    mrpPaise: 120000,
    approvedSellingRate: 1000,
    approvedSellingRatePaise: 100000,
    gstRate: 18,
    gstInclusive: true,
    taxClassificationStatus: 'taxable',
    taxVerified: true,
    isReturnable: true,
    stockQuantity: 20,
    isActive: true,
  });

  store.products.set(String(nonRetId), {
    _id: nonRetId,
    name: 'Live Culture Probiotic',
    code: 'LCP-1',
    category: 'Probiotic',
    hsnCode: '300290',
    baseStockUnit: 'L',
    batchTracking: true,
    mrp: 600,
    mrpPaise: 60000,
    approvedSellingRate: 500,
    approvedSellingRatePaise: 50000,
    gstRate: 12,
    gstInclusive: false,
    taxClassificationStatus: 'taxable',
    taxVerified: true,
    isReturnable: false,
    stockQuantity: 10,
    isActive: true,
  });

  store.batches.set(String(medBatch), { _id: medBatch, productId: medId, batchNumber: 'B-MED-1', expiryDate: new Date('2028-01-01'), quantity: 20, availableQuantity: 20, unitCostPaise: 70000, status: 'active' });
  store.batches.set(String(nrBatch), { _id: nrBatch, productId: nonRetId, batchNumber: 'B-NR-1', expiryDate: new Date('2028-01-01'), quantity: 10, availableQuantity: 10, unitCostPaise: 30000, status: 'active' });

  // Opening balance ₹500 (50000 paise) -> remaining credit limit room is ₹1,500 (150000 paise)
  await recordFarmerOpeningBalance({
    farmerId: String(fId),
    cultureId: String(cId),
    amountPaise: 50000,
    direction: 'DEBIT',
    approvedBy: 'owner_1',
  });
  assert.equal(store.farmers.get(String(fId)).totalCreditPaise, 50000);

  // Concurrent credit race: two ₹1,000 credit bills against ₹1,500 remaining room -> max 1 can fit!
  const [r1, r2] = await Promise.allSettled([
    createSaleInvoice({
      farmerId: String(fId),
      cultureId: String(cId),
      items: [{ productId: String(medId), quantity: 1 }],
      payment: { method: 'Credit', amount: 0 },
      createdBy: 'staff_1',
    }),
    createSaleInvoice({
      farmerId: String(fId),
      cultureId: String(cId),
      items: [{ productId: String(medId), quantity: 1 }],
      payment: { method: 'Credit', amount: 0 },
      createdBy: 'staff_1',
    }),
  ]);
  const fulfilled = [r1, r2].filter((x) => x.status === 'fulfilled');
  const rejected = [r1, r2].filter((x) => x.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(store.farmers.get(String(fId)).totalCreditPaise, 150000); // Never exceeds ₹2,000!

  // Non-returnable product blocked on sales return
  const nrSale = await createSaleInvoice({
    farmerId: String(fId),
    cultureId: String(cId),
    items: [{ productId: String(nonRetId), quantity: 1 }], // ₹500 + 12% GST = ₹560 paid via Bank
    payment: { method: 'Bank', amount: 560 },
    createdBy: 'staff_1',
  });
  await assert.rejects(
    () =>
      createSaleReturn({
        invoiceId: String(nrSale.invoice._id),
        items: [{ productId: String(nonRetId), quantity: 1, condition: 'resalable' }],
        refundMethod: 'Cash',
        createdBy: 'owner_1',
      }),
    /non-returnable/i
  );

  // Damaged return on Medicine creates CN-* + GST adjustment, leaves Product sellable stock intact
  const winningInv = (fulfilled[0] as PromiseFulfilledResult<any>).value.invoice;
  const stockBeforeDmgRet = store.products.get(String(medId)).stockQuantity;
  const dmgRet = await createSaleReturn({
    invoiceId: String(winningInv._id),
    items: [{ productId: String(medId), quantity: 1, condition: 'damaged' }],
    refundMethod: 'Credit Adjustment',
    reason: 'Leaking pouch',
    createdBy: 'owner_1',
  });
  assert.ok(dmgRet.saleReturn.creditNoteNumber.startsWith('CN-'));
  assert.ok(dmgRet.saleReturn.gstAdjustmentPaise > 0);
  assert.equal(store.products.get(String(medId)).stockQuantity, stockBeforeDmgRet); // Damaged NEVER enters sellable stock!
  assert.equal(store.farmers.get(String(fId)).totalCreditPaise, 50000);

  // Ledger adjustment & printable statement with Medicine vs Feed breakdown
  await recordFarmerLedgerAdjustment({
    farmerId: String(fId),
    cultureId: String(cId),
    direction: 'DEBIT',
    amountPaise: 10000,
    reason: 'Transport pass-through charge',
    createdBy: 'owner_1',
  });

  const statement = await buildFarmerLedgerAndCreditStatement({ farmerId: String(fId) });
  assert.equal(statement.closingBalancePaise, 60000); // 50000 opening + 100000 sale - 100000 return + 10000 adj (+ 56000 sale - 56000 payment)
  assert.ok(statement.categoryBreakdown.medicineTotalPaise > 0);
  assert.equal(statement.farmer.limitUtilizationPercent, 30); // 60000 / 200000 = 30%
});

// ── 3. Harvest Settlement (Partial, Final, Non-Authorized Proceeds, No Double-Counting)

test('Harvest settlements enforce proceeds authorization, prevent double-counting & retain unpaid balances after partial/final harvest', async (t) => {
  const store = createPhase2cHarness(t);
  const fId = new mongoose.Types.ObjectId();
  const cId = new mongoose.Types.ObjectId();
  const draftId = new mongoose.Types.ObjectId();
  const feedId = new mongoose.Types.ObjectId();
  const bId = new mongoose.Types.ObjectId();

  store.farmers.set(String(fId), {
    _id: fId,
    name: 'Harish Farmer',
    phoneNumber: '9700011223',
    totalCredit: 0,
    totalCreditPaise: 0,
    creditLimitPaise: 1000000,
    creditStatus: 'approved',
    isActive: true,
  });

  store.cultures.set(String(cId), {
    _id: cId,
    cultureId: 'CULT-2026-0200',
    farmerId: fId,
    status: 'active',
    totalPurchasedPaise: 0,
    totalPaidPaise: 0,
  });

  store.products.set(String(feedId), {
    _id: feedId,
    name: 'Feed Standard',
    code: 'FS-1',
    category: 'Feed',
    hsnCode: '230990',
    baseStockUnit: 'kg',
    batchTracking: true,
    mrp: 200,
    mrpPaise: 20000,
    approvedSellingRate: 100,
    approvedSellingRatePaise: 10000,
    gstRate: 0,
    taxClassificationStatus: 'exempt',
    taxVerified: true,
    stockQuantity: 100,
    isActive: true,
  });
  store.batches.set(String(bId), { _id: bId, productId: feedId, batchNumber: 'B-FS-1', expiryDate: new Date('2028-01-01'), quantity: 100, availableQuantity: 100, status: 'active' });

  // Bill ₹5,000 credit, repay ₹1,000 -> live outstanding credit = ₹4,000 (400000 paise)
  await createSaleInvoice({
    farmerId: String(fId),
    cultureId: String(cId),
    items: [{ productId: String(feedId), quantity: 50 }],
    payment: { method: 'Credit', amount: 0 },
    createdBy: 'staff_1',
  });
  await recordPaymentOrCreditCollection({
    farmerId: String(fId),
    cultureId: String(cId),
    amount: 1000,
    method: 'Cash',
    createdBy: 'staff_1',
  });
  assert.equal(store.farmers.get(String(fId)).totalCreditPaise, 400000);

  // When shop is NOT authorized to handle proceeds, credit/commission deduction MUST fail
  await assert.rejects(
    () =>
      createHarvestSettlement({
        farmerId: String(fId),
        cultureId: String(cId),
        settlementType: 'partial',
        shopAuthorizedToHandleProceeds: false,
        weightKg: 10,
        ratePerKg: 300,
        creditDeducted: 500,
        createdBy: 'owner_1',
      }),
    /not authorized to handle harvest proceeds/i
  );

  // Partial harvest #1: 10kg * ₹300 = ₹3,000 gross; 2% buyer-paid comm = ₹60 (NOT deducted from farmer); ₹140 icing -> ₹2,860 net proceeds
  // Deduct ₹1,500 credit -> net payable ₹1,360; remaining credit ₹2,500; culture MUST stay active!
  const part1 = await createHarvestSettlement({
    farmerId: String(fId),
    cultureId: String(cId),
    settlementType: 'partial',
    shopAuthorizedToHandleProceeds: true,
    closeCulture: true, // MUST BE IGNORED because settlementType === 'partial'
    weightKg: 10,
    ratePerKg: 300,
    commissionPercent: 2,
    authorizedExpenses: [{ description: 'Ice & Weighing', amount: 140 }],
    creditDeducted: 1500,
    settleImmediately: true,
    payoutMethod: 'Bank',
    createdBy: 'owner_1',
  });
  assert.equal(part1.settlement.grossValuePaise, 300000);
  assert.equal(part1.settlement.commissionAmountPaise, 6000);
  assert.equal(part1.settlement.totalBuyerObligationPaise, 306000);
  assert.equal(part1.settlement.totalExpensesPaise, 14000);
  assert.equal(part1.settlement.netProceedsAfterChargesPaise, 286000);
  assert.equal(part1.settlement.netPayableToFarmerPaise, 136000);
  assert.equal(part1.settlement.remainingRecoverableCreditPaise, 250000);
  assert.equal(part1.settlement.previousRepaymentsPaise, 100000);
  assert.equal(store.farmers.get(String(fId)).totalCreditPaise, 250000);
  assert.equal(store.cultures.get(String(cId)).status, 'active'); // Partial NEVER auto-closes!

  // Final harvest #2 from Draft: 5kg * ₹200 = ₹1,000, recover ₹1,000, close culture -> remaining ₹1,500 unpaid credit MUST stay intact!
  store.drafts.set(String(draftId), { _id: draftId, farmerId: String(fId), weightKg: 5, status: 'draft' });
  const finalDraft = await createHarvestSettlement({
    farmerId: String(fId),
    cultureId: String(cId),
    harvestDraftId: String(draftId),
    settlementType: 'final',
    weightKg: 5,
    ratePerKg: 200,
    creditDeducted: 1000,
    settleImmediately: false,
    createdBy: 'owner_1',
  });

  // Reusing settled/linked draft blocked (409)
  await assert.rejects(
    () =>
      createHarvestSettlement({
        farmerId: String(fId),
        harvestDraftId: String(draftId),
        weightKg: 5,
        ratePerKg: 200,
        createdBy: 'owner_1',
      }),
    /already has a linked settlement/i
  );

  await approveAndSettleHarvest({
    settlementId: String(finalDraft.settlement._id),
    payoutMethod: 'Credit Adjustment',
    closeCulture: true,
    approvedBy: 'owner_1',
  });
  assert.equal(store.cultures.get(String(cId)).status, 'completed');
  assert.equal(store.farmers.get(String(fId)).totalCreditPaise, 150000); // ₹1,500 remaining balance NOT wiped!
});

// ── 4. HTTP RBAC, Staff Security & Non-Sending Messaging Preparation Tests ────

test('Phase 2C endpoints enforce Admin/Financial RBAC, staff redaction, and safe non-sending message preparation', async () => {
  const billingToken = signAccess({ id: '507f1f77bcf86cd799439041', role: ROLES.BILLING_STAFF, col: 'staff' });
  const stockToken = signAccess({ id: '507f1f77bcf86cd799439042', role: ROLES.STOCK_STAFF, col: 'staff' });
  const mgrToken = signAccess({ id: '507f1f77bcf86cd799439043', role: ROLES.SHOP_MANAGER, col: 'staff' });
  const salesAdminToken = signAccess({ id: '507f1f77bcf86cd799439044', role: ROLES.SALES_ADMIN, col: 'admin' });
  const farmerToken = signAccess({ id: '507f1f77bcf86cd799439045', role: ROLES.FARMER, col: 'user' });
  const fakeId = '507f1f77bcf86cd799439011';

  const deniedCases: Array<[string, string, string, string?]> = [
    [billingToken, 'GET', '/api/shop/reports/sales-periods'],
    [stockToken, 'GET', '/api/shop/reports/farmer-credit'],
    [mgrToken, 'GET', '/api/shop/reports/staff-performance'],
    [mgrToken, 'GET', '/api/shop/reports/profit-by-product'],
    [salesAdminToken, 'GET', '/api/shop/reports/profit-by-product'],
    [billingToken, 'GET', `/api/shop/farmers/${fakeId}/agreements`],
    [mgrToken, 'GET', `/api/shop/farmers/${fakeId}/cheques`],
    [mgrToken, 'POST', `/api/shop/farmers/${fakeId}/credit-suspend`, '{}'],
    [billingToken, 'POST', `/api/shop/farmers/${fakeId}/opening-balance`, '{}'],
    [mgrToken, 'POST', `/api/shop/farmers/${fakeId}/adjustments`, '{}'],
    [salesAdminToken, 'POST', `/api/shop/farmers/${fakeId}/credit-approval`, '{}'],
    [mgrToken, 'GET', `/api/harvests/settlements/${fakeId}/statement`],
    [billingToken, 'POST', `/api/shop/dayclose/${fakeId}/reopen`, '{}'],
    [farmerToken, 'GET', '/api/shop/ledger/overdue'],
    [farmerToken, 'GET', '/api/shop/cultures'],
    [farmerToken, 'POST', '/api/shop/whatsapp/prepare/thank-you', '{}'],
  ];

  for (const [token, method, path, body] of deniedCases) {
    const res = await fetch(baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body,
    });
    assert.equal(res.status, 403, `Expected 403 on ${method} ${path} (got ${res.status})`);
  }

  // Prepare Thank-You contract succeeds without touching DB or external WhatsApp APIs
  const thankRes = await fetch(baseUrl + '/api/shop/whatsapp/prepare/thank-you', {
    method: 'POST',
    headers: { Authorization: `Bearer ${billingToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ farmerName: 'Walkin Guest', phoneNumber: '9888877777', amountPaid: 1200 }),
  });
  assert.equal(thankRes.status, 200);
  const thankJson = await thankRes.json();
  assert.equal(thankJson.dispatchMode, 'PREPARED_NO_SEND');
  assert.match(thankJson.smsText, /Walkin Guest/);
});

// ── 5. Daily Shop Closing Cash Reconciliation, Variance, Approval & Reopen ──

test('DayClose computes expected cash from sales/recoveries/refunds/expenses and preserves reopen audit trail', async (t) => {
  const store = createPhase2cHarness(t);
  const prodId = new mongoose.Types.ObjectId();
  const fId = new mongoose.Types.ObjectId();
  const now = new Date();
  const dateKey = getIstDateKey(now);

  store.products.set(String(prodId), {
    _id: prodId,
    name: 'AquaFeed Pro',
    baseStockUnit: 'kg',
    stockQuantity: 100,
    approvedSellingRatePaise: 100000,
  });

  // Cash sale (₹1,000), UPI sale (₹500), Credit sale (₹800)
  store.invoices.set('inv1', {
    _id: new mongoose.Types.ObjectId(),
    invoiceNumber: 'INV-DC-1',
    createdAt: now,
    status: 'issued',
    totalAmountPaise: 230000,
    creditAmountPaise: 80000,
  });
  store.payments.set('pmt1', {
    _id: new mongoose.Types.ObjectId(),
    invoiceId: 'inv1',
    paymentType: 'sale_payment',
    amountPaise: 150000,
    allocations: [
      { method: 'Cash', amountPaise: 100000 },
      { method: 'UPI', amountPaise: 50000 },
    ],
    createdAt: now,
  });
  // Credit recovery in Cash (₹400) + Bank (₹300)
  store.payments.set('pmt2', {
    _id: new mongoose.Types.ObjectId(),
    farmerId: fId,
    paymentType: 'credit_recovery',
    amountPaise: 70000,
    allocations: [
      { method: 'Cash', amountPaise: 40000 },
      { method: 'Bank', amountPaise: 30000 },
    ],
    createdAt: now,
  });
  // Cash refund (₹150)
  store.salereturns.push({
    _id: new mongoose.Types.ObjectId(),
    refundMethod: 'Cash',
    refundStatus: 'approved',
    totalRefundPaise: 15000,
    createdAt: now,
  });

  const summary = await computeDailyCashSummary(dateKey);
  assert.equal(summary.salesTotalPaise, 230000);
  assert.equal(summary.cashSalesPaise, 100000);
  assert.equal(summary.upiSalesPaise, 50000);
  assert.equal(summary.creditSalesPaise, 80000);
  assert.equal(summary.creditRecoveriesPaise, 70000);
  assert.equal(summary.cashCreditRecoveriesPaise, 40000);
  assert.equal(summary.cashRefundsPaise, 15000);

  const mgrToken = signAccess({ id: '507f1f77bcf86cd799439051', role: ROLES.SHOP_MANAGER, col: 'staff', name: 'Manager' });
  const ownerToken = signAccess({ id: '507f1f77bcf86cd799439052', role: ROLES.SUPER_ADMIN, col: 'admin', name: 'Owner' });

  // Preview endpoint
  const prevRes = await fetch(`${baseUrl}/api/shop/dayclose/preview?date=${dateKey}`, {
    headers: { Authorization: `Bearer ${mgrToken}` },
  });
  assert.equal(prevRes.status, 200);
  const prevJson = await prevRes.json();
  assert.equal(prevJson.cashSalesPaise, 100000);

  // Submit DayClose: opening ₹500 (50,000) + cashSales ₹1,000 (100,000) + cashRec ₹400 (40,000)
  // - cashRefund ₹150 (15,000) - cashExpense ₹250 (25,000) = expected ₹1,500 (150,000)
  // Actual counted ₹1,450 (145,000) => variance -₹50 (-5,000)
  const postRes = await fetch(`${baseUrl}/api/shop/dayclose`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${mgrToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      date: dateKey,
      physicalCount: { [String(prodId)]: 100 },
      openingSnapshot: { [String(prodId)]: 100 },
      receiptSnapshot: {},
      salesSnapshot: {},
      openingCash: 500,
      actualCashBalance: 1450,
      dailyExpenses: [
        { category: 'tea_snacks', description: 'Shop tea', amount: 250, paidFromCash: true },
        { category: 'freight', description: 'UPI freight', amount: 100, paidFromCash: false },
      ],
    }),
  });
  assert.equal(postRes.status, 201);
  const dcCreated = await postRes.json();
  assert.equal(dcCreated.expectedCashBalancePaise, 150000);
  assert.equal(dcCreated.actualCashBalancePaise, 145000);
  assert.equal(dcCreated.cashVariancePaise, -5000);
  assert.equal(dcCreated.authorizedExpensesPaise, 35000);
  assert.equal(dcCreated.status, 'pending');

  // Approve -> duplicate submit blocked (409) -> reopen with mandatory reason -> resubmit allowed (200)
  const appRes = await fetch(`${baseUrl}/api/shop/dayclose/${dcCreated._id}/approve`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ownerNotes: 'Verified cash variance', applyAdjustments: false }),
  });
  assert.equal(appRes.status, 200);
  assert.equal((await appRes.json()).status, 'approved');

  const dupRes = await fetch(`${baseUrl}/api/shop/dayclose`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${mgrToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ date: dateKey, physicalCount: { [String(prodId)]: 100 } }),
  });
  assert.equal(dupRes.status, 409);

  const reopenNoReason = await fetch(`${baseUrl}/api/shop/dayclose/${dcCreated._id}/reopen`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(reopenNoReason.status, 400);

  const reopenRes = await fetch(`${baseUrl}/api/shop/dayclose/${dcCreated._id}/reopen`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: 'Found misplaced Rs 50 note in drawer' }),
  });
  assert.equal(reopenRes.status, 200);
  const reopenedJson = await reopenRes.json();
  assert.equal(reopenedJson.status, 'reopened');
  assert.equal(reopenedJson.reopenHistory.length, 1);

  const resubRes = await fetch(`${baseUrl}/api/shop/dayclose`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${mgrToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      date: dateKey,
      physicalCount: { [String(prodId)]: 100 },
      openingCash: 500,
      actualCashBalance: 1500,
      dailyExpenses: [{ category: 'tea_snacks', description: 'Shop tea', amount: 250, paidFromCash: true }],
    }),
  });
  assert.equal(resubRes.status, 200);
  const resubJson = await resubRes.json();
  assert.equal(resubJson.cashVariancePaise, 0);
  assert.equal(resubJson.status, 'pending');
  assert.ok(store.audits.some((a) => a.action === 'DAYCLOSE_REOPEN'));
  assert.ok(store.audits.some((a) => a.action === 'DAYCLOSE_RESUBMIT'));
});
