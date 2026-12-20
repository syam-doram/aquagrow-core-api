import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import express from 'express';
import mongoose from 'mongoose';

import { AdminUser as CoreAdminUser, HarvestDraft, Invoice, LedgerEntry, Payment } from '../db.js';
import { AdminUser as StaffUser } from '../models/adminUser.js';
import { Buyer } from '../models/buyer.js';
import { BuyerPayment } from '../models/buyerPayment.js';
import { ShopCulture } from '../models/culture.js';
import { ExternalHarvestCustomer } from '../models/externalHarvestCustomer.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { ShopRole } from '../models/role.js';
import { SaleReturn } from '../models/saleReturn.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import buyerPaymentsRouter from '../routes/buyerPayments.js';
import harvestsRouter from '../routes/harvests.js';
import { AuditLog } from '../utils/auditLog.js';
import { signAccess } from '../utils/auth.js';

function deepClone<T>(v: T): T {
  return v === null || v === undefined ? v : JSON.parse(JSON.stringify(v));
}

function wrapQuery(val: any) {
  let skipN = 0;
  let limitN = Infinity;
  let sortSpec: Record<string, 1 | -1> | null = null;
  const evalVal = (asLean = false) => {
    let out = asLean ? deepClone(val) : Array.isArray(val) ? [...val] : val;
    if (Array.isArray(out)) {
      if (sortSpec) {
        out.sort((a: any, b: any) => {
          for (const [k, dir] of Object.entries(sortSpec!)) {
            if (a?.[k] === b?.[k]) continue;
            return a?.[k] < b?.[k] ? -1 * dir : 1 * dir;
          }
          return 0;
        });
      }
      if (skipN > 0 || Number.isFinite(limitN)) {
        out = out.slice(skipN, Number.isFinite(limitN) ? skipN + limitN : undefined);
      }
    }
    return out;
  };
  const q: any = {
    select() { return q; },
    populate() { return q; },
    sort(s: Record<string, 1 | -1>) { sortSpec = s; return q; },
    skip(n: number) { skipN = n; return q; },
    limit(n: number) { limitN = n; return q; },
    session() { return q; },
    lean() { return Promise.resolve(evalVal(true)); },
    then(onFulfilled: any, onRejected: any) { return Promise.resolve(evalVal(false)).then(onFulfilled, onRejected); },
    catch(onRejected: any) { return Promise.resolve(evalVal(false)).catch(onRejected); },
  };
  return q;
}

function attachSave(arr: any[], doc: any) {
  const clone: any = { ...deepClone(doc) };
  clone.toObject = () => deepClone(clone);
  clone.save = async () => {
    const idx = arr.findIndex((x) => String(x._id) === String(clone._id));
    if (idx >= 0) arr[idx] = deepClone(clone);
    else arr.push(deepClone(clone));
    return clone;
  };
  return clone;
}

function getPathValues(obj: any, parts: string[]): any[] {
  if (parts.length === 0) return [obj];
  const [head, ...rest] = parts;
  if (Array.isArray(obj)) {
    return obj.flatMap((item) => getPathValues(item, parts));
  }
  if (obj == null || typeof obj !== 'object') return [];
  return getPathValues(obj[head], rest);
}

function matches(doc: any, filter: any = {}): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  if (Array.isArray(filter.$or) && !filter.$or.some((sub: any) => matches(doc, sub))) return false;
  if (Array.isArray(filter.$and) && !filter.$and.every((sub: any) => matches(doc, sub))) return false;
  for (const [k, exp] of Object.entries(filter)) {
    if (k === '$or' || k === '$and') continue;
    const valsToTest = k.includes('.') ? getPathValues(doc, k.split('.')) : [doc?.[k]];
    const matchSingle = (act: any) => {
      if (exp instanceof RegExp) return exp.test(String(act ?? ''));
      if (exp && typeof exp === 'object' && !Array.isArray(exp)) {
        if ('$in' in exp) {
          const vals = (exp as any).$in.map((x: any) => (x == null ? x : String(x)));
          if (!vals.includes(act == null ? act : String(act))) return false;
        }
        if ('$ne' in exp && String(act ?? '') === String((exp as any).$ne ?? '')) return false;
        if ('$exists' in exp && Boolean((exp as any).$exists) !== (act !== undefined)) return false;
        return true;
      }
      return String(act ?? '') === String(exp ?? '');
    };
    if (!valsToTest.some(matchSingle)) return false;
  }
  return true;
}

test('Phase B: Outside farmer harvest lifecycle, duplicate protection, non-credit ShopFarmer & linking without harvest duplication', async (t) => {
  const outsideStore: any[] = [];
  const farmerStore: any[] = [];
  const cultureStore: any[] = [];
  const buyerStore: any[] = [];
  const draftStore: any[] = [];
  const settleStore: any[] = [];
  const bpStore: any[] = [];
  const auditStore: any[] = [];
  const seqMap = new Map<string, number>();

  const cashFarmerId = new mongoose.Types.ObjectId();
  farmerStore.push({
    _id: cashFarmerId,
    farmerCode: 'FRM-2026-0001',
    name: 'Existing Cash Farmer',
    phoneNumber: '9876500001',
    village: 'Mogalthur',
    creditStatus: 'none',
    totalCreditPaise: 0,
    active: true,
  });

  const regBuyerId = new mongoose.Types.ObjectId();
  buyerStore.push({
    _id: regBuyerId,
    buyerCode: 'BUY-2026-0001',
    buyerName: 'Murali',
    companyName: 'Devi',
    mobileNumber: '7612763266',
    location: 'S Konda',
    defaultCommissionPercent: 2,
    paymentDueDays: 7,
    isActive: true,
  });

  t.mock.method(mongoose, 'startSession', async () => ({
    startTransaction() {},
    async withTransaction(fn: any) { return fn(); },
    async commitTransaction() {},
    async abortTransaction() {},
    async endSession() {},
  }));
  t.mock.method(ShopRole, 'findOne', () => wrapQuery(null));
  t.mock.method(AuditLog, 'create', async (doc: any) => {
    const arr = Array.isArray(doc) ? doc : [doc];
    const saved = arr.map((r) => ({ _id: new mongoose.Types.ObjectId(), ...deepClone(r) }));
    auditStore.push(...saved);
    return Array.isArray(doc) ? saved : saved[0];
  });
  t.mock.method(SequenceCounter, 'findOneAndUpdate', async (filter: any) => {
    const k = `${filter.tenantId}:${filter.sequenceKey}`;
    const n = (seqMap.get(k) || 0) + 1;
    seqMap.set(k, n);
    return { seq: n };
  });

  const mockModel = (Model: any, store: any[]) => {
    t.mock.method(Model, 'find', (f: any = {}) =>
      wrapQuery(store.filter((d) => matches(d, f)).map((d) => attachSave(store, d)))
    );
    t.mock.method(Model, 'findOne', (f: any = {}) => {
      const m = store.find((d) => matches(d, f)) || null;
      return wrapQuery(m ? attachSave(store, m) : null);
    });
    t.mock.method(Model, 'findById', (id: any) => {
      const m = store.find((d) => String(d._id) === String(id)) || null;
      return wrapQuery(m ? attachSave(store, m) : null);
    });
    t.mock.method(Model, 'create', async (docs: any) => {
      const arr = Array.isArray(docs) ? docs : [docs];
      const out = arr.map((d) => {
        const rec = { _id: d._id || new mongoose.Types.ObjectId(), createdAt: new Date().toISOString(), ...deepClone(d) };
        store.push(rec);
        return attachSave(store, rec);
      });
      return Array.isArray(docs) ? out : out[0];
    });
    t.mock.method(Model, 'updateMany', async (filter: any, upd: any) => {
      let modifiedCount = 0;
      for (let i = 0; i < store.length; i++) {
        if (matches(store[i], filter)) {
          if (upd.$set) Object.assign(store[i], deepClone(upd.$set));
          modifiedCount += 1;
        }
      }
      return { modifiedCount };
    });
  };

  mockModel(ExternalHarvestCustomer, outsideStore);
  mockModel(ShopFarmer, farmerStore);
  mockModel(ShopCulture, cultureStore);
  mockModel(Buyer, buyerStore);
  mockModel(HarvestDraft, draftStore);
  mockModel(HarvestSettlement, settleStore);
  mockModel(BuyerPayment, bpStore);
  mockModel(StaffUser, []);
  mockModel(CoreAdminUser, []);
  mockModel(Invoice, []);
  mockModel(Payment, []);
  mockModel(SaleReturn, []);
  mockModel(LedgerEntry, []);

  const app = express();
  app.use(express.json());
  app.use('/api/harvests', harvestsRouter);
  app.use('/api/shop/buyer-payments', buyerPaymentsRouter);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as any;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  const ownerToken = signAccess({ sub: 'own-1', id: 'own-1', role: 'owner', tenantId: 'shop', userType: 'admin' });
  const mgrToken = signAccess({ sub: 'mgr-1', id: 'mgr-1', role: 'shop_manager', tenantId: 'Juvvaladinne', userType: 'staff' });

  const callApi = async (token: string, method: string, p: string, body?: any) => {
    const res = await fetch(`${baseUrl}${p}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const txt = await res.text();
    return { status: res.status, data: txt ? JSON.parse(txt) : null };
  };

  // 1. Existing mobile in ShopFarmer cannot create duplicate Outside Customer
  const dupShopRes = await callApi(mgrToken, 'POST', '/api/harvests/operations', {
    farmerType: 'OUTSIDE_FARMER',
    externalFarmerName: 'Existing Cash Farmer',
    externalFarmerMobile: '9876500001',
    externalFarmerVillage: 'Mogalthur',
    settlementType: 'partial',
  });
  assert.equal(dupShopRes.status, 409);
  assert.equal(dupShopRes.data.code, 'EXISTING_SHOP_FARMER_MOBILE');

  // 2. Existing non-credit ShopFarmer WITHOUT active culture CAN create standalone harvest without opening culture/credit
  const cashFarmerHarv = await callApi(mgrToken, 'POST', '/api/harvests/operations', {
    farmerType: 'SHOP_FARMER',
    farmerId: String(cashFarmerId),
    allowWithoutCulture: true,
    settlementType: 'partial',
    harvestLocation: 'Mogalthur West',
    harvestArrangementType: 'FARMER_ARRANGED',
  });
  assert.equal(cashFarmerHarv.status, 201);
  assert.equal(String(cashFarmerHarv.data.farmerId), String(cashFarmerId));
  assert.equal(cashFarmerHarv.data.cultureId, undefined);

  // 3. Outside farmer harvest (Parcel, Kakatiya-arranged) succeeds without ShopFarmer or ShopCulture
  const extCreate = await callApi(mgrToken, 'POST', '/api/harvests/operations', {
    farmerType: 'OUTSIDE_FARMER',
    externalFarmerName: 'Venkateswara Rao',
    externalFarmerMobile: '+91 9848011223',
    externalFarmerVillage: 'Bhimavaram',
    settlementType: 'partial',
    harvestLocation: 'Bhimavaram Tank 1',
    harvestArrangementType: 'KAKATIYA_ARRANGED',
    buyerId: String(regBuyerId),
  });
  assert.equal(extCreate.status, 201);
  assert.equal(extCreate.data.farmerType, 'OUTSIDE_FARMER');
  assert.match(extCreate.data.externalFarmerCode, /^OHC-/);

  // 4. Outside farmer rejects CREDIT_RECOVERY_ONLY
  const extCreditErr = await callApi(mgrToken, 'POST', '/api/harvests/operations', {
    farmerType: 'OUTSIDE_FARMER',
    externalFarmerName: 'Venkateswara Rao',
    externalFarmerMobile: '9848011223',
    externalFarmerVillage: 'Bhimavaram',
    paymentArrangement: 'CREDIT_RECOVERY_ONLY',
  });
  assert.equal(extCreditErr.status, 400);
  assert.equal(extCreditErr.data.code, 'OUTSIDE_FARMER_NO_CREDIT_RECOVERY');

  // 5. Second Final harvest for same mobile reuses same OHC identity (1 customer doc total!)
  const extFinal = await callApi(mgrToken, 'POST', '/api/harvests/operations', {
    farmerType: 'OUTSIDE_FARMER',
    externalFarmerName: 'Venkateswara Rao',
    externalFarmerMobile: '9848011223',
    externalFarmerVillage: 'Bhimavaram',
    settlementType: 'final',
    harvestLocation: 'Bhimavaram Tank 2',
    harvestArrangementType: 'FARMER_ARRANGED',
    externalBuyerName: 'Suresh Buyer',
  });
  assert.equal(extFinal.status, 201);
  assert.equal(outsideStore.length, 1);
  assert.equal(extFinal.data.externalFarmerId, extCreate.data.externalFarmerId);

  // 6. Submit + Approve outside harvest -> creates 1:1 settlement & buyer payment allocation succeeds with no farmerId
  const submitRes = await callApi(mgrToken, 'POST', `/api/harvests/operations/${extCreate.data._id}/submit`, {
    actualHarvestDate: '2026-12-20',
    buyerAllocations: [
      {
        harvestArrangementType: 'KAKATIYA_ARRANGED',
        buyerId: String(regBuyerId),
        paymentArrangement: 'FULL_VIA_KAKATIYA',
        countLines: [{ countPerKg: 40, acceptedWeightKg: 500, ratePerKg: 300 }],
      },
    ],
  });
  assert.equal(submitRes.status, 200);

  const approveRes = await callApi(ownerToken, 'POST', `/api/harvests/operations/${extCreate.data._id}/approve`, {
    approvalNotes: 'Verified outside farmer weighment',
  });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.data.settlement.farmerType, 'OUTSIDE_FARMER');

  const bpRes = await callApi(ownerToken, 'POST', '/api/shop/buyer-payments', {
    buyerId: String(regBuyerId),
    receivingParty: 'KAKATIYA',
    amount: 50000,
    method: 'UPI',
    utrReference: 'UTR-EXT-FARMER-01',
    requestedAllocations: [
      {
        harvestSettlementId: String(approveRes.data.settlement._id),
        buyerAllocationId: approveRes.data.settlement.buyerAllocations[0].allocationId,
        purpose: 'HARVEST_PROCEEDS',
        allocatedAmount: 50000,
      },
    ],
  });
  assert.equal(bpRes.status, 201);

  // 7. Outside farmer history lists 2 harvests (no duplicates), then Admin links to Farmer Master without duplicating
  const histBefore = await callApi(ownerToken, 'GET', `/api/harvests/outside-customers/${extCreate.data.externalFarmerId}/history`);
  assert.equal(histBefore.status, 200);
  assert.equal(histBefore.data.items.length, 2);

  const linkRes = await callApi(ownerToken, 'POST', `/api/harvests/outside-customers/${extCreate.data.externalFarmerId}/link-farmer`, {});
  assert.equal(linkRes.status, 201);
  assert.ok(linkRes.data.shopFarmer?._id);

  // Drafts and settlements updated in place without duplicating any document
  assert.equal(draftStore.filter((d) => String(d.externalFarmerId) === String(extCreate.data.externalFarmerId)).length, 2);
  assert.equal(settleStore.length, 1);
  assert.equal(String(settleStore[0].farmerId), String(linkRes.data.shopFarmer._id));
  assert.equal(String(bpStore[0].farmerId), String(linkRes.data.shopFarmer._id));
  assert.equal(String(bpStore[0].allocations?.[0]?.farmerId || bpStore[0].requestedAllocations?.[0]?.farmerId), String(linkRes.data.shopFarmer._id));
});
