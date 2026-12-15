import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import express from 'express';
import mongoose from 'mongoose';

import { HarvestDraft, Invoice, LedgerEntry, Payment } from '../db.js';
import { ROLES } from '../constants/roles.js';
import { Buyer } from '../models/buyer.js';
import { ShopCulture } from '../models/culture.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { ShopRole } from '../models/role.js';
import { SaleReturn } from '../models/saleReturn.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import harvestsRouter from '../routes/harvests.js';
import shopCulturesRouter from '../routes/shopCultures.js';
import shopFarmersRouter from '../routes/shopFarmers.js';
import { AuditLog } from '../utils/auditLog.js';
import { signAccess } from '../utils/auth.js';

function deepClone<T>(v: T): T {
  if (v === null || v === undefined) return v;
  return JSON.parse(JSON.stringify(v));
}

function wrapQuery(val: any, lookup?: (doc: any) => any) {
  let skipCount = 0;
  let limitCount = Infinity;
  let sortSpec: Record<string, 1 | -1> | null = null;
  const populateFields: Array<{ field: string; select?: string }> = [];

  const hydrateRow = (row: any) => {
    if (!row || !lookup || populateFields.length === 0) return row;
    const target = { ...row };
    for (const pop of populateFields) {
      target[pop.field] = lookup({ row: target, field: pop.field });
    }
    if (typeof row.toObject === 'function') {
      target.toObject = () => deepClone(target);
      target.save = row.save;
    }
    return target;
  };

  const evalVal = (asLean = false) => {
    let out = asLean ? deepClone(val) : Array.isArray(val) ? [...val] : val;
    if (Array.isArray(out)) {
      out = out.map(hydrateRow);
      if (sortSpec) {
        out.sort((a: any, b: any) => {
          for (const [k, dir] of Object.entries(sortSpec!)) {
            const av = a?.[k];
            const bv = b?.[k];
            if (av === bv) continue;
            if (av === undefined || av === null) return 1;
            if (bv === undefined || bv === null) return -1;
            if (av < bv) return -1 * dir;
            if (av > bv) return 1 * dir;
          }
          return 0;
        });
      }
      if (skipCount > 0 || Number.isFinite(limitCount)) {
        out = out.slice(skipCount, Number.isFinite(limitCount) ? skipCount + limitCount : undefined);
      }
    } else if (out) {
      out = hydrateRow(out);
    }
    return out;
  };

  const q: any = {
    select() { return q; },
    populate(field: string, select?: string) {
      populateFields.push({ field, select });
      return q;
    },
    sort(s: Record<string, 1 | -1>) { sortSpec = s; return q; },
    skip(n: number) { skipCount = Math.max(0, Number(n) || 0); return q; },
    limit(n: number) { limitCount = Math.max(0, Number(n) || 0); return q; },
    session() { return q; },
    lean() { return Promise.resolve(evalVal(true)); },
    then(onFulfilled: any, onRejected: any) {
      return Promise.resolve(evalVal(false)).then(onFulfilled, onRejected);
    },
    catch(onRejected: any) {
      return Promise.resolve(evalVal(false)).catch(onRejected);
    },
  };
  return q;
}

function matchesFilter(doc: any, filter: any): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  if (Array.isArray(filter.$or)) {
    if (!filter.$or.some((sub: any) => matchesFilter(doc, sub))) return false;
  }
  for (const [key, expected] of Object.entries(filter)) {
    if (key === '$or') continue;
    const actual = doc?.[key];
    if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Date)) {
      if ('$in' in expected && Array.isArray((expected as any).$in)) {
        if (!(expected as any).$in.some((x: any) => String(x) === String(actual ?? ''))) return false;
        continue;
      }
      if ('$ne' in expected) {
        if (String(actual ?? '') === String((expected as any).$ne ?? '')) return false;
        continue;
      }
      if ('$exists' in expected) {
        const exists = actual !== undefined && actual !== null;
        if (Boolean((expected as any).$exists) !== exists) return false;
        continue;
      }
      if ('$gt' in expected) {
        if (!(Number(actual || 0) > Number((expected as any).$gt))) return false;
        continue;
      }
      continue;
    }
    if (expected instanceof RegExp) {
      if (!expected.test(String(actual || ''))) return false;
      continue;
    }
    if (String(actual ?? '') !== String(expected ?? '')) return false;
  }
  return true;
}

function attachSave(arr: any[], doc: any) {
  const clone: any = { ...deepClone(doc) };
  clone.toObject = () => deepClone(clone);
  clone.save = async () => {
    clone.updatedAt = new Date().toISOString();
    const idx = arr.findIndex((x) => String(x._id) === String(clone._id));
    if (idx >= 0) arr[idx] = deepClone(clone);
    else arr.push(deepClone(clone));
    return clone;
  };
  return clone;
}

test('Stage A & Stage B: Farmer culture counts & harvests, Enriched Culture list & 6-tab Details without double counting, Safe End Culture & Post-Closure Rules', async (t) => {
  process.env.NODE_ENV = 'test';

  assert.equal(Boolean(ShopCulture.schema.path('completionNotes')), true);
  assert.equal(Boolean(ShopCulture.schema.path('closedByName')), true);

  const farmersStore: any[] = [];
  const culturesStore: any[] = [];
  const buyersStore: any[] = [];
  const invoicesStore: any[] = [];
  const paymentsStore: any[] = [];
  const returnsStore: any[] = [];
  const settlementsStore: any[] = [];
  const draftsStore: any[] = [];
  const ledgerStore: any[] = [];
  const auditStore: any[] = [];
  let seq = 0;

  const populateResolver = ({ row, field }: { row: any; field: string }) => {
    if (field === 'farmerId') {
      const f = farmersStore.find((x) => String(x._id) === String(row.farmerId));
      return f ? deepClone(f) : row.farmerId;
    }
    if (field === 'cultureId') {
      const c = culturesStore.find((x) => String(x._id) === String(row.cultureId));
      return c ? deepClone(c) : row.cultureId;
    }
    if (field === 'buyerId') {
      const b = buyersStore.find((x) => String(x._id) === String(row.buyerId));
      return b ? deepClone(b) : row.buyerId;
    }
    return row[field];
  };

  t.mock.method(mongoose, 'startSession', async () => ({
    async withTransaction(fn: () => Promise<any>) { return fn(); },
    async endSession() { return undefined; },
  }));
  t.mock.method(ShopRole, 'findOne', () => wrapQuery(null));
  t.mock.method(SequenceCounter, 'findOneAndUpdate', async () => ({ seq: ++seq }));
  t.mock.method(SequenceCounter, 'updateOne', async () => ({ modifiedCount: 1 }));
  t.mock.method(AuditLog, 'create', async (doc: any) => {
    const arr = Array.isArray(doc) ? doc : [doc];
    auditStore.push(...deepClone(arr));
    return arr;
  });
  t.mock.method(AuditLog, 'find', (f: any = {}) =>
    wrapQuery(auditStore.filter((a) => matchesFilter(a, f)))
  );

  t.mock.method(ShopFarmer, 'find', (f: any = {}) =>
    wrapQuery(farmersStore.filter((x) => matchesFilter(x, f)))
  );
  t.mock.method(ShopFarmer, 'countDocuments', async (f: any = {}) =>
    farmersStore.filter((x) => matchesFilter(x, f)).length
  );
  t.mock.method(ShopFarmer, 'findById', (id: any) => {
    const hit = farmersStore.find((f) => String(f._id) === String(id));
    return wrapQuery(hit ? attachSave(farmersStore, hit) : null);
  });
  t.mock.method(ShopFarmer, 'findOneAndUpdate', async (filter: any, upd: any) => {
    const idx = farmersStore.findIndex((f) => String(f._id) === String(filter._id));
    if (idx < 0) return null;
    const f = deepClone(farmersStore[idx]);
    if (upd.$inc?.totalCreditPaise !== undefined) {
      f.totalCreditPaise = Number(f.totalCreditPaise || 0) + Number(upd.$inc.totalCreditPaise);
    }
    farmersStore[idx] = f;
    return attachSave(farmersStore, f);
  });

  t.mock.method(ShopCulture, 'find', (f: any = {}) =>
    wrapQuery(culturesStore.filter((c) => matchesFilter(c, f)), populateResolver)
  );
  t.mock.method(ShopCulture, 'countDocuments', async (f: any = {}) =>
    culturesStore.filter((c) => matchesFilter(c, f)).length
  );
  t.mock.method(ShopCulture, 'findById', (id: any) => {
    const hit = culturesStore.find((c) => String(c._id) === String(id));
    return wrapQuery(hit ? attachSave(culturesStore, hit) : null, populateResolver);
  });

  t.mock.method(Buyer, 'findById', (id: any) => {
    const hit = buyersStore.find((b) => String(b._id) === String(id));
    return wrapQuery(hit ? attachSave(buyersStore, hit) : null);
  });
  t.mock.method(Invoice, 'find', (f: any = {}) =>
    wrapQuery(invoicesStore.filter((i) => matchesFilter(i, f)).map((i) => attachSave(invoicesStore, i)))
  );
  t.mock.method(Invoice, 'findById', (id: any) => {
    const hit = invoicesStore.find((i) => String(i._id) === String(id));
    return wrapQuery(hit ? attachSave(invoicesStore, hit) : null);
  });
  t.mock.method(Payment, 'find', (f: any = {}) =>
    wrapQuery(paymentsStore.filter((p) => matchesFilter(p, f)), populateResolver)
  );
  t.mock.method(Payment, 'findOne', () => wrapQuery(null));
  t.mock.method(Payment, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const res = arr.map((d) => {
      const row = { ...deepClone(d), _id: new mongoose.Types.ObjectId(), createdAt: new Date().toISOString() };
      paymentsStore.push(row);
      return attachSave(paymentsStore, row);
    });
    return res;
  });
  t.mock.method(SaleReturn, 'find', (f: any = {}) =>
    wrapQuery(returnsStore.filter((r) => matchesFilter(r, f)))
  );
  t.mock.method(HarvestSettlement, 'find', (f: any = {}) =>
    wrapQuery(settlementsStore.filter((s) => matchesFilter(s, f)), populateResolver)
  );
  t.mock.method(HarvestSettlement, 'findById', (id: any) => {
    const hit = settlementsStore.find((s) => String(s._id) === String(id));
    return wrapQuery(hit ? attachSave(settlementsStore, hit) : null, populateResolver);
  });
  t.mock.method(HarvestSettlement, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const res = arr.map((d) => {
      const row = { ...deepClone(d), _id: new mongoose.Types.ObjectId(), createdAt: new Date().toISOString() };
      settlementsStore.push(row);
      return attachSave(settlementsStore, row);
    });
    return res;
  });
  t.mock.method(HarvestDraft, 'find', (f: any = {}) =>
    wrapQuery(draftsStore.filter((d) => matchesFilter(d, f)), populateResolver)
  );
  t.mock.method(HarvestDraft, 'findById', (id: any) => {
    const hit = draftsStore.find((d) => String(d._id) === String(id));
    return wrapQuery(hit ? attachSave(draftsStore, hit) : null);
  });
  t.mock.method(HarvestDraft, 'findByIdAndUpdate', (id: any, upd: any) => {
    const idx = draftsStore.findIndex((d) => String(d._id) === String(id));
    if (idx < 0) return wrapQuery(null);
    draftsStore[idx] = { ...draftsStore[idx], ...deepClone(upd) };
    return wrapQuery(attachSave(draftsStore, draftsStore[idx]));
  });
  t.mock.method(HarvestDraft, 'create', async (doc: any) => {
    const row = { ...deepClone(doc), _id: new mongoose.Types.ObjectId(), createdAt: new Date().toISOString() };
    draftsStore.push(row);
    return attachSave(draftsStore, row);
  });
  t.mock.method(LedgerEntry, 'find', (f: any = {}) =>
    wrapQuery(ledgerStore.filter((l) => matchesFilter(l, f)))
  );
  t.mock.method(LedgerEntry, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const res = arr.map((d) => {
      const row = { ...deepClone(d), _id: new mongoose.Types.ObjectId(), createdAt: new Date().toISOString() };
      ledgerStore.push(row);
      return row;
    });
    return res;
  });

  // Seed Farmer, 1 Active Culture, 1 Completed Culture, Buyer, Mixed Invoices, Payment, Return, Confirmed + Draft Harvests, Incomplete Draft
  const farmerId = new mongoose.Types.ObjectId();
  farmersStore.push({
    _id: farmerId,
    farmerCode: 'FRM-2026-0500',
    name: 'M. Subba Rao',
    phoneNumber: '9848050001',
    village: 'Amalapuram',
    totalCreditPaise: 500000, // ₹5,000 live farmer outstanding
    totalCredit: 5000,
    creditStatus: 'approved',
    isActive: true,
  });

  const activeCultureId = new mongoose.Types.ObjectId();
  const completedCultureId = new mongoose.Types.ObjectId();
  const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
  culturesStore.push(
    {
      _id: activeCultureId,
      cultureId: 'CULT-2026-0501',
      farmerId,
      cropType: 'Vannamei',
      startDate: tenDaysAgo,
      status: 'active',
    },
    {
      _id: completedCultureId,
      cultureId: 'CULT-2026-0500',
      farmerId,
      cropType: 'Black Tiger',
      startDate: new Date(Date.now() - 90 * 86_400_000).toISOString(),
      actualCompletionDate: tenDaysAgo,
      status: 'completed',
    }
  );

  const buyerId = new mongoose.Types.ObjectId();
  buyersStore.push({
    _id: buyerId,
    buyerCode: 'BUY-2026-0501',
    buyerName: 'Coastal Seafoods',
    mobileNumber: '9000055555',
    defaultCommissionPercent: 2.5,
    isActive: true,
  });

  // Cash bill ₹2,000 + Credit bill ₹10,000 on active culture
  const cashInvId = new mongoose.Types.ObjectId();
  const creditInvId = new mongoose.Types.ObjectId();
  invoicesStore.push(
    {
      _id: cashInvId,
      invoiceNumber: 'INV-CASH-01',
      farmerId: String(farmerId),
      cultureId: activeCultureId,
      billingMode: 'cash',
      paymentMode: 'Cash',
      paymentStatus: 'paid',
      totalAmountPaise: 200000,
      paidAmountPaise: 200000,
      creditAmountPaise: 0,
      items: [{ productName: 'Minerals Mix', quantity: 2, unit: 'Bag', unitPricePaise: 100000, totalPaise: 200000 }],
      createdAt: tenDaysAgo,
    },
    {
      _id: creditInvId,
      invoiceNumber: 'INV-CRED-01',
      farmerId: String(farmerId),
      cultureId: activeCultureId,
      billingMode: 'credit',
      paymentMode: 'Credit',
      paymentStatus: 'partial',
      totalAmountPaise: 1000000,
      paidAmountPaise: 0,
      creditAmountPaise: 700000,
      items: [{ productName: 'CP Feed 25kg', quantity: 5, unit: 'Bag', unitPricePaise: 200000, totalPaise: 1000000 }],
      createdAt: tenDaysAgo,
    }
  );

  // Payment ₹3,000 against credit + Cash checkout ₹2,000 + Credit Return ₹1,000 + Settled Harvest Recovery ₹1,000
  paymentsStore.push(
    { _id: new mongoose.Types.ObjectId(), paymentNumber: 'PAY-001', farmerId: String(farmerId), cultureId: activeCultureId, invoiceId: cashInvId, paymentType: 'invoice_payment', amountPaise: 200000, method: 'Cash', createdAt: tenDaysAgo },
    { _id: new mongoose.Types.ObjectId(), paymentNumber: 'PAY-002', farmerId: String(farmerId), cultureId: activeCultureId, invoiceId: creditInvId, paymentType: 'credit_recovery', amountPaise: 300000, method: 'UPI', createdAt: tenDaysAgo }
  );
  returnsStore.push({ _id: new mongoose.Types.ObjectId(), creditNoteNumber: 'CN-001', farmerId: String(farmerId), cultureId: activeCultureId, refundMethod: 'Credit Adjustment', refundStatus: 'approved', totalRefundPaise: 100000, createdAt: tenDaysAgo });

  ledgerStore.push(
    { _id: new mongoose.Types.ObjectId(), farmerId: String(farmerId), cultureId: activeCultureId, type: 'Sale', direction: 'DEBIT', amountPaise: 200000, entryDate: tenDaysAgo },
    { _id: new mongoose.Types.ObjectId(), farmerId: String(farmerId), cultureId: activeCultureId, type: 'Payment', direction: 'CREDIT', amountPaise: 200000, entryDate: tenDaysAgo },
    { _id: new mongoose.Types.ObjectId(), farmerId: String(farmerId), cultureId: activeCultureId, type: 'Sale', direction: 'DEBIT', amountPaise: 1000000, entryDate: tenDaysAgo },
    { _id: new mongoose.Types.ObjectId(), farmerId: String(farmerId), cultureId: activeCultureId, type: 'Payment', direction: 'CREDIT', amountPaise: 300000, entryDate: tenDaysAgo },
    { _id: new mongoose.Types.ObjectId(), farmerId: String(farmerId), cultureId: activeCultureId, type: 'Return', direction: 'CREDIT', amountPaise: 100000, entryDate: tenDaysAgo },
    { _id: new mongoose.Types.ObjectId(), farmerId: String(farmerId), cultureId: activeCultureId, type: 'Harvest', direction: 'CREDIT', amountPaise: 100000, entryDate: tenDaysAgo }
  );

  // Confirmed Harvest (gross ₹5,000, settled ₹1,000 recovery) + Phase 2A Draft Harvest (gross ₹8,000, proposed ₹2,000 recovery)
  const draftHarvId = new mongoose.Types.ObjectId();
  settlementsStore.push(
    {
      _id: new mongoose.Types.ObjectId(),
      settlementNumber: 'HARV-20261215-001',
      settlementType: 'partial',
      farmerId,
      cultureId: activeCultureId,
      buyerId,
      buyerCodeSnapshot: 'BUY-2026-0501',
      buyerName: 'Coastal Seafoods',
      appliedCommissionPercent: 2.5,
      buyerCommissionPaise: 12500,
      totalBuyerObligationPaise: 512500,
      expectedBuyerPaymentToKakatiyaPaise: 512500,
      weightKg: 25,
      ratePerKgPaise: 20000,
      grossValuePaise: 500000,
      creditDeductedPaise: 100000,
      status: 'settled',
      settlementPaymentStatus: 'paid',
    },
    {
      _id: draftHarvId,
      settlementNumber: 'HARV-20261215-002',
      settlementType: 'final',
      harvestArrangementType: 'FARMER_ARRANGED',
      paymentArrangement: 'CREDIT_RECOVERY_ONLY',
      farmerId,
      cultureId: activeCultureId,
      externalBuyerName: 'External Depot',
      weightKg: 40,
      ratePerKgPaise: 20000,
      grossValuePaise: 800000,
      proposedCreditRecoveryPaise: 200000,
      status: 'draft',
      settlementPaymentStatus: 'pending',
    }
  );

  // Incomplete operational field draft blocking closure initially
  const pendingDraftId = new mongoose.Types.ObjectId();
  draftsStore.push({
    _id: pendingDraftId,
    farmerId: String(farmerId),
    farmerName: 'M. Subba Rao',
    cultureId: activeCultureId,
    settlementType: 'partial',
    weightKg: 35,
    status: 'draft',
    date: new Date().toISOString(),
  });

  const app = express();
  app.use(express.json());
  app.use('/api/shop/farmers', shopFarmersRouter);
  app.use('/api/shop/cultures', shopCulturesRouter);
  app.use('/api/harvests', harvestsRouter);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as any;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  const ownerToken = signAccess({ id: 'u_owner', email: 'owner@kakatiya.local', role: ROLES.OWNER, name: 'Owner' });
  const salesToken = signAccess({ id: 'u_sales', email: 'sales@kakatiya.local', role: ROLES.SALES_ADMIN, name: 'Sales Admin' });
  const staffToken = signAccess({ id: 'u_mgr', email: 'mgr@kakatiya.local', role: ROLES.SHOP_MANAGER, name: 'Yard Mgr' });

  async function apiCall(token: string, method: string, pathUrl: string, body?: any) {
    const res = await fetch(`${baseUrl}${pathUrl}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null };
  }

  // 1. Farmer Master List includes activeCultureCount & completedCultureCount
  const farmersRes = await apiCall(ownerToken, 'GET', '/api/shop/farmers?paginate=true');
  assert.equal(farmersRes.status, 200);
  assert.equal(farmersRes.data.items.length, 1);
  assert.equal(farmersRes.data.items[0].activeCultureCount, 1);
  assert.equal(farmersRes.data.items[0].completedCultureCount, 1);

  // 2. Farmer Harvest History returns real DB records, distinguishes confirmed vs draft, and redacts commission for sales_admin
  const fHarvestsOwner = await apiCall(ownerToken, 'GET', `/api/shop/farmers/${farmerId}/harvests`);
  assert.equal(fHarvestsOwner.status, 200);
  assert.equal(fHarvestsOwner.data.summary.confirmedCount, 1);
  assert.equal(fHarvestsOwner.data.summary.draftCount, 2); // 1 draft settlement + 1 unlinked draft
  assert.equal(fHarvestsOwner.data.summary.confirmedValuePaise, 500000);
  assert.equal(fHarvestsOwner.data.summary.draftValuePaise, 800000);
  assert.equal(fHarvestsOwner.data.summary.confirmedRecoveryPaise, 100000);
  assert.equal(fHarvestsOwner.data.summary.proposedRecoveryPaise, 200000);

  const fHarvestsSales = await apiCall(salesToken, 'GET', `/api/shop/farmers/${farmerId}/harvests`);
  assert.equal(fHarvestsSales.status, 200);
  for (const s of fHarvestsSales.data.settlements) {
    assert.equal(s.commissionRestricted, true);
    assert.equal(s.buyerCommissionPaise, undefined);
    assert.equal(s.totalBuyerObligationPaise, undefined);
  }

  // 3. Enriched Culture List & Details separate Cash/Credit & never double-count Harvest recovery in repayments
  const cultListActive = await apiCall(ownerToken, 'GET', '/api/shop/cultures?status=active&paginate=true');
  assert.equal(cultListActive.status, 200);
  assert.equal(cultListActive.data.items.length, 1);
  const m = cultListActive.data.items[0].metrics;
  assert.ok(cultListActive.data.items[0].elapsedDays >= 9);
  assert.equal(m.creditPurchasesPaise, 1000000);
  assert.equal(m.cashPurchasesPaise, 200000);
  assert.equal(m.confirmedRepaymentsPaise, 300000); // Credit recovery only; neither cash POS nor Harvest recovery double counted!
  assert.equal(m.confirmedHarvestRecoveryPaise, 100000);
  assert.equal(m.proposedHarvestRecoveryPaise, 200000);
  assert.equal(m.outstandingCreditPaise, 500000); // 10,000 - 3,000 - 1,000(return) - 1,000(harvest) = 5,000

  const detRes = await apiCall(ownerToken, 'GET', `/api/shop/cultures/${activeCultureId}/details`);
  assert.equal(detRes.status, 200);
  assert.equal(detRes.data.purchases.invoices.length, 2);
  assert.equal(detRes.data.financialSummary.incompleteOperationalDraftsCount, 1);
  assert.equal(detRes.data.financialSummary.closureReady, false);

  // 4. End Culture blocked by incomplete operational HarvestDraft; permitted after cancelling draft; preserves unpaid credit!
  const blockedEnd = await apiCall(ownerToken, 'PUT', `/api/shop/cultures/${activeCultureId}/complete`, {
    actualCompletionDate: '2026-12-15',
    completionNotes: 'Attempting early close',
  });
  assert.equal(blockedEnd.status, 409);
  assert.equal(blockedEnd.data.code, 'INCOMPLETE_HARVESTS_EXIST');

  const cancelDraft = await apiCall(ownerToken, 'PUT', `/api/harvests/${pendingDraftId}/review`, {
    status: 'cancelled',
    reviewNotes: 'Duplicate weight sheet cancelled',
  });
  assert.equal(cancelDraft.status, 200);

  // Staff without admin role cannot end culture (403)
  const staffClose = await apiCall(staffToken, 'PUT', `/api/shop/cultures/${activeCultureId}/complete`, {});
  assert.equal(staffClose.status, 403);

  const okEnd = await apiCall(ownerToken, 'PUT', `/api/shop/cultures/${activeCultureId}/complete`, {
    actualCompletionDate: '2026-12-15',
    completionNotes: 'Final harvest counted cleanly',
  });
  assert.equal(okEnd.status, 200);
  assert.equal(okEnd.data.status, 'completed');
  assert.equal(okEnd.data.closedByName, 'Owner');
  assert.equal(okEnd.data.completionNotes, 'Final harvest counted cleanly');
  assert.equal(farmersStore[0].totalCreditPaise, 500000); // Debt MUST remain intact!

  // 5. Completed culture blocks NEW operational harvests (409 CULTURE_CLOSED) while allowing draft recalculation & repayments!
  const newStaffHarvestBlocked = await apiCall(staffToken, 'POST', '/api/harvests', {
    farmerId: String(farmerId),
    cultureId: String(activeCultureId),
    weightKg: 25,
  });
  assert.equal(newStaffHarvestBlocked.status, 409);
  assert.equal(newStaffHarvestBlocked.data.code, 'CULTURE_CLOSED');

  const newSettlementBlocked = await apiCall(ownerToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(farmerId),
    cultureId: String(activeCultureId),
    harvestArrangementType: 'FARMER_ARRANGED',
    externalBuyerName: 'Late Buyer',
    weightKg: 50,
    ratePerKg: 200,
  });
  assert.equal(newSettlementBlocked.status, 409);
  assert.equal(newSettlementBlocked.data.code, 'CULTURE_CLOSED');

  const editExistingDraftOk = await apiCall(ownerToken, 'PUT', `/api/harvests/settlements/${draftHarvId}`, {
    weightKg: 45,
    ratePerKg: 200,
    proposedCreditRecovery: 2000,
  });
  assert.equal(editExistingDraftOk.status, 200);

  const postClosurePaymentOk = await apiCall(ownerToken, 'POST', `/api/shop/farmers/${farmerId}/payments`, {
    cultureId: String(activeCultureId),
    amount: 2000,
    method: 'Cash',
    notes: 'Post-closure credit recovery',
  });
  assert.equal(postClosurePaymentOk.status, 201);
  assert.equal(farmersStore[0].totalCreditPaise, 300000);
});
