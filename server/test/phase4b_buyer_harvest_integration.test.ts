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
import buyersRouter from '../routes/buyers.js';
import harvestsRouter from '../routes/harvests.js';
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
    if (!row || !lookup) return row;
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
      if ('$ne' in expected && String(actual ?? '') === String((expected as any).$ne ?? '')) return false;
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

test('Phase 2 Buyer-Harvest Integration: active/inactive, snapshots, commission overrides, calculation blocker, parcel/final, culture/farmer guards & buyer history', async (t) => {
  process.env.NODE_ENV = 'test';

  // Schema checks: additive buyerId & snapshots added, pondId still optional
  assert.equal(Boolean(HarvestSettlement.schema.path('pondId')?.options?.required), false);
  assert.equal(Boolean(HarvestSettlement.schema.path('buyerId')), true);
  assert.equal(Boolean(HarvestSettlement.schema.path('defaultCommissionPercentSnapshot')), true);
  assert.equal(Boolean(HarvestSettlement.schema.path('appliedCommissionPercent')), true);

  const buyersStore: any[] = [];
  const farmersStore: any[] = [];
  const culturesStore: any[] = [];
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

  t.mock.method(Buyer, 'findById', (id: any) => {
    const hit = buyersStore.find((b) => String(b._id) === String(id));
    return wrapQuery(hit ? attachSave(buyersStore, hit) : null);
  });
  t.mock.method(Buyer, 'findOne', (f: any = {}) => {
    const hit = buyersStore.find((b) => matchesFilter(b, f));
    return wrapQuery(hit ? attachSave(buyersStore, hit) : null);
  });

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

  t.mock.method(ShopCulture, 'findById', (id: any) => {
    const hit = culturesStore.find((c) => String(c._id) === String(id));
    return wrapQuery(hit ? attachSave(culturesStore, hit) : null);
  });

  t.mock.method(Invoice, 'find', () => wrapQuery([]));
  t.mock.method(Payment, 'find', () => wrapQuery([]));
  t.mock.method(SaleReturn, 'find', () => wrapQuery([]));

  t.mock.method(LedgerEntry, 'create', async (doc: any) => {
    const arr = Array.isArray(doc) ? doc : [doc];
    ledgerStore.push(...deepClone(arr));
    return arr;
  });

  t.mock.method(HarvestDraft, 'findById', (id: any) => {
    const hit = draftsStore.find((d) => String(d._id) === String(id));
    return wrapQuery(hit ? attachSave(draftsStore, hit) : null);
  });
  t.mock.method(HarvestDraft, 'create', async (doc: any) => {
    const obj = { _id: new mongoose.Types.ObjectId(), createdAt: new Date().toISOString(), ...deepClone(doc) };
    draftsStore.push(obj);
    return attachSave(draftsStore, obj);
  });

  t.mock.method(HarvestSettlement, 'findOne', (f: any = {}) => {
    const hit = settlementsStore.find((s) => matchesFilter(s, f));
    return wrapQuery(hit ? attachSave(settlementsStore, hit) : null);
  });
  t.mock.method(HarvestSettlement, 'findById', (id: any) => {
    const hit = settlementsStore.find((s) => String(s._id) === String(id));
    return wrapQuery(hit ? attachSave(settlementsStore, hit) : null, populateResolver);
  });
  t.mock.method(HarvestSettlement, 'find', (f: any = {}) =>
    wrapQuery(
      settlementsStore.filter((s) => matchesFilter(s, f)).map((s) => attachSave(settlementsStore, s)),
      populateResolver
    )
  );
  t.mock.method(HarvestSettlement, 'create', async (docs: any) => {
    const arr = (Array.isArray(docs) ? docs : [docs]).map((d) => {
      const obj = { _id: new mongoose.Types.ObjectId(), createdAt: new Date().toISOString(), ...deepClone(d) };
      settlementsStore.push(obj);
      return attachSave(settlementsStore, obj);
    });
    return arr;
  });

  // Seed Farmers, Cultures & Buyers
  const f1Id = new mongoose.Types.ObjectId();
  const f2Id = new mongoose.Types.ObjectId();
  farmersStore.push(
    { _id: f1Id, name: 'Rama Rao', farmerCode: 'FRM-001', phoneNumber: '9888811111', totalCreditPaise: 500000, creditStatus: 'approved', isActive: true },
    { _id: f2Id, name: 'Sita Devi', farmerCode: 'FRM-002', phoneNumber: '9888822222', totalCreditPaise: 0, creditStatus: 'approved', isActive: true }
  );

  const c1Id = new mongoose.Types.ObjectId();
  const c2Id = new mongoose.Types.ObjectId();
  culturesStore.push(
    { _id: c1Id, cultureId: 'CULT-2026-0001', farmerId: f1Id, cropType: 'Vannamei', status: 'active' },
    { _id: c2Id, cultureId: 'CULT-2026-0002', farmerId: f2Id, cropType: 'Vannamei', status: 'active' }
  );

  const buyerActiveAId = new mongoose.Types.ObjectId();
  const buyerActiveBId = new mongoose.Types.ObjectId();
  const buyerZeroCommId = new mongoose.Types.ObjectId();
  const buyerInactiveId = new mongoose.Types.ObjectId();
  buyersStore.push(
    {
      _id: buyerActiveAId,
      buyerCode: 'BUY-2026-0001',
      buyerName: 'Sri Sai Marine',
      companyName: 'Sri Sai Marine Pvt Ltd',
      mobileNumber: '9000088111',
      location: 'Bhimavaram',
      defaultCommissionPercent: 2.5,
      paymentDueDays: 15,
      isActive: true,
    },
    {
      _id: buyerActiveBId,
      buyerCode: 'BUY-2026-0002',
      buyerName: 'Godavari Cold Storage',
      companyName: 'Godavari Foods',
      mobileNumber: '9000088222',
      location: 'Kakinada',
      defaultCommissionPercent: 3.0,
      paymentDueDays: 21,
      isActive: true,
    },
    {
      _id: buyerZeroCommId,
      buyerCode: 'BUY-2026-0003',
      buyerName: 'Coastal Direct Export',
      mobileNumber: '9000088333',
      location: 'Machilipatnam',
      defaultCommissionPercent: 0,
      paymentDueDays: 7,
      isActive: true,
    },
    {
      _id: buyerInactiveId,
      buyerCode: 'BUY-2026-0004',
      buyerName: 'Dormant Buyer',
      mobileNumber: '9000088444',
      location: 'Eluru',
      defaultCommissionPercent: 2.0,
      paymentDueDays: 10,
      isActive: false,
    }
  );

  // Legacy historical harvest record with free-text buyer & no buyerId/cultureId
  const legacyId = new mongoose.Types.ObjectId();
  settlementsStore.push({
    _id: legacyId,
    settlementNumber: 'HARV-20260101-0001',
    settlementType: 'partial',
    farmerId: f1Id,
    farmerName: 'Rama Rao',
    harvestDate: '2026-01-01T00:00:00.000Z',
    weightKg: 100,
    ratePerKgPaise: 20000,
    grossValuePaise: 2000000,
    netPayableToFarmerPaise: 2000000,
    buyerName: 'Legacy Manual Buyer',
    buyerPhone: '9876543210',
    status: 'settled',
    createdBy: 'owner_1',
  });

  const app = express();
  app.use(express.json());
  app.use('/api/harvests', harvestsRouter);
  app.use('/api/shop/buyers', buyersRouter);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as any;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  const ownerToken = signAccess({ id: 'u_owner', name: 'Owner User', role: ROLES.OWNER, col: 'admin' });
  const salesAdminToken = signAccess({ id: 'u_sales', name: 'Sales Admin', role: ROLES.SALES_ADMIN, col: 'admin' });
  const staffToken = signAccess({ id: 'u_staff', name: 'Billing Staff', role: ROLES.BILLING_STAFF, col: 'staff' });
  const shopMgrToken = signAccess({ id: 'u_mgr', name: 'Shop Manager', role: ROLES.SHOP_MANAGER, col: 'staff' });

  const apiCall = async (token: string, method: string, urlPath: string, body?: any) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null };
  };

  // 1. Missing cultureId or culture belonging to another farmer rejected
  const missingCulture = await apiCall(ownerToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(f1Id),
    buyerId: String(buyerActiveAId),
    weightKg: 100,
    ratePerKg: 300,
  });
  assert.equal(missingCulture.status, 400);
  assert.equal(missingCulture.data.code, 'CULTURE_REQUIRED');

  const wrongFarmerCulture = await apiCall(ownerToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(f1Id),
    cultureId: String(c2Id),
    buyerId: String(buyerActiveAId),
    weightKg: 100,
    ratePerKg: 300,
  });
  assert.equal(wrongFarmerCulture.status, 400);
  assert.equal(wrongFarmerCulture.data.code, 'CULTURE_FARMER_MISMATCH');

  // 2. Inactive buyer rejected cleanly
  const inactiveRes = await apiCall(ownerToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(f1Id),
    cultureId: String(c1Id),
    buyerId: String(buyerInactiveId),
    weightKg: 100,
    ratePerKg: 300,
  });
  assert.equal(inactiveRes.status, 422);
  assert.equal(inactiveRes.data.code, 'BUYER_INACTIVE');

  // 3. Direct settlement posting locked in Phase 2A until Phase 3 verified payment processing
  const commBlockedImmediate = await apiCall(ownerToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(f1Id),
    cultureId: String(c1Id),
    buyerId: String(buyerActiveAId),
    settlementType: 'partial',
    shopAuthorizedToHandleProceeds: true,
    settleImmediately: true,
    weightKg: 100,
    ratePerKg: 300,
  });
  assert.equal(commBlockedImmediate.status, 409);
  assert.equal(commBlockedImmediate.data.code, 'HARVEST_FINANCIAL_POSTING_LOCKED');
  assert.equal(ledgerStore.length, 0);

  // 4. Server ignores forged client buyerName / commissionPercent & saves Parcel Harvest #1 Draft (Buyer A, default 2.5%)
  const parcel1 = await apiCall(ownerToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(f1Id),
    cultureId: String(c1Id),
    buyerId: String(buyerActiveAId),
    buyerName: 'TAMPERED BUYER NAME',
    buyerPhone: '0000000000',
    defaultCommissionPercentSnapshot: 99,
    settlementType: 'partial',
    countPerKg: 40,
    weightKg: 250,
    ratePerKg: 320,
    closeCulture: true, // Partial harvest MUST never close culture!
  });
  assert.equal(parcel1.status, 201);
  assert.equal(parcel1.data.status, 'draft');
  assert.equal(parcel1.data.buyerCodeSnapshot, 'BUY-2026-0001');
  assert.equal(parcel1.data.buyerName, 'Sri Sai Marine');
  assert.equal(parcel1.data.buyerPhone, '9000088111');
  assert.equal(parcel1.data.defaultCommissionPercentSnapshot, 2.5);
  assert.equal(parcel1.data.appliedCommissionPercent, 2.5);
  assert.equal(parcel1.data.paymentDueDaysSnapshot, 15);
  assert.equal(culturesStore.find((c) => String(c._id) === String(c1Id))?.status, 'active');

  // Trying to approve Draft #1 in Phase 2A is locked until Phase 3 payment verification
  const approveBlocked = await apiCall(ownerToken, 'PUT', `/api/harvests/settlements/${parcel1.data._id}/approve`, {
    payoutMethod: 'Bank',
    shopAuthorizedToHandleProceeds: true,
  });
  assert.equal(approveBlocked.status, 409);
  assert.equal(approveBlocked.data.code, 'HARVEST_FINANCIAL_POSTING_LOCKED');

  // 5. Commission override requires reason and records audit snapshot; unauthorized role cannot override
  const noReasonOverride = await apiCall(ownerToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(f1Id),
    cultureId: String(c1Id),
    buyerId: String(buyerActiveBId),
    commissionPercent: 4.0,
    weightKg: 100,
    ratePerKg: 300,
  });
  assert.equal(noReasonOverride.status, 400);
  assert.equal(noReasonOverride.data.code, 'COMMISSION_OVERRIDE_REASON_REQUIRED');

  const unauthOverride = await apiCall(salesAdminToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(f1Id),
    cultureId: String(c1Id),
    buyerId: String(buyerActiveBId),
    commissionPercent: 4.0,
    commissionOverrideReason: 'Attempt',
    weightKg: 100,
    ratePerKg: 300,
  });
  assert.equal(unauthOverride.status, 403);
  assert.equal(unauthOverride.data.code, 'COMMISSION_OVERRIDE_FORBIDDEN');

  // Parcel #2 on SAME culture with DIFFERENT buyer (Buyer B) + Authorized Override 3.0% -> 3.75% with reason!
  const parcel2 = await apiCall(ownerToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(f1Id),
    cultureId: String(c1Id),
    buyerId: String(buyerActiveBId),
    settlementType: 'partial',
    countPerKg: 35,
    weightKg: 150,
    ratePerKg: 340,
    commissionPercent: 3.75,
    commissionOverrideReason: 'Export premium grade agreement',
  });
  assert.equal(parcel2.status, 201);
  assert.equal(parcel2.data.defaultCommissionPercentSnapshot, 3.0);
  assert.equal(parcel2.data.appliedCommissionPercent, 3.75);
  assert.equal(parcel2.data.commissionOverridden, true);
  assert.equal(parcel2.data.commissionOverrideReason, 'Export premium grade agreement');
  assert.equal(parcel2.data.commissionAuthorizedBy, 'u_owner');

  // 6. Multiple Final Harvest entries on same culture with different buyers WITHOUT closing culture or reducing farmer debt yet
  const settleLockedImmediate = await apiCall(ownerToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(f1Id),
    cultureId: String(c1Id),
    buyerId: String(buyerZeroCommId),
    settlementType: 'final',
    weightKg: 300,
    ratePerKg: 350,
    shopAuthorizedToHandleProceeds: true,
    settleImmediately: true,
    closeCulture: false,
    creditDeducted: 2000,
    payoutMethod: 'Bank',
  });
  assert.equal(settleLockedImmediate.status, 409);
  assert.equal(settleLockedImmediate.data.code, 'HARVEST_FINANCIAL_POSTING_LOCKED');

  const final1 = await apiCall(ownerToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(f1Id),
    cultureId: String(c1Id),
    buyerId: String(buyerZeroCommId),
    settlementType: 'final',
    weightKg: 300,
    ratePerKg: 350,
    shopAuthorizedToHandleProceeds: true,
    settleImmediately: false,
    closeCulture: false, // Final Harvest must NOT auto-close culture
    creditDeducted: 2000,
    payoutMethod: 'Pending',
  });
  assert.equal(final1.status, 201);
  assert.equal(final1.data.status, 'draft');
  assert.equal(final1.data.proposedCreditRecoveryPaise, 200000);
  assert.equal(farmersStore.find((f) => String(f._id) === String(f1Id))?.totalCreditPaise, 500000);
  assert.equal(ledgerStore.length, 0);
  assert.equal(culturesStore.find((c) => String(c._id) === String(c1Id))?.status, 'active');

  const final2 = await apiCall(salesAdminToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(f1Id),
    cultureId: String(c1Id),
    buyerId: String(buyerActiveAId),
    settlementType: 'final',
    weightKg: 80,
    ratePerKg: 310,
  });
  assert.equal(final2.status, 201);
  // Sales Admin payload MUST strip commission fields on response, while DB stores server default 2.5%
  assert.equal(final2.data.commissionRestricted, true);
  assert.equal(final2.data.defaultCommissionPercentSnapshot, undefined);
  assert.equal(final2.data.appliedCommissionPercent, undefined);
  assert.equal(final2.data.commissionAmountPaise, undefined);

  // Explicit proceeds authorization required for 0%-commission settlement
  const missingAuthSettle = await apiCall(ownerToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(f1Id),
    cultureId: String(c1Id),
    buyerId: String(buyerZeroCommId),
    settlementType: 'partial',
    weightKg: 20,
    ratePerKg: 200,
    settleImmediately: true,
    shopAuthorizedToHandleProceeds: false,
  });
  assert.equal(missingAuthSettle.status, 422);
  assert.equal(missingAuthSettle.data.code, 'PROCEEDS_HANDLING_NOT_AUTHORIZED');

  // 7. Historical commission snapshots preserved even if Buyer Master updated later
  buyersStore[0].defaultCommissionPercent = 9.0;
  buyersStore[0].buyerName = 'Renamed Future Buyer';
  const parcel1After = await apiCall(ownerToken, 'GET', `/api/harvests/settlements/${parcel1.data._id}`);
  assert.equal(parcel1After.status, 200);
  assert.equal(parcel1After.data.defaultCommissionPercentSnapshot, 2.5);
  assert.equal(parcel1After.data.appliedCommissionPercent, 2.5);
  assert.equal(parcel1After.data.buyerName, 'Sri Sai Marine');

  // 8. Filters + Legacy Compatibility + Non-Financial Redaction
  const buyerBFiltered = await apiCall(
    ownerToken,
    'GET',
    `/api/harvests/settlements?buyerId=${buyerActiveBId}&settlementType=partial`
  );
  assert.equal(buyerBFiltered.status, 200);
  assert.equal(buyerBFiltered.data.length, 1);
  assert.equal(buyerBFiltered.data[0].buyerCodeSnapshot, 'BUY-2026-0002');

  const allListSales = await apiCall(salesAdminToken, 'GET', '/api/harvests/settlements');
  assert.equal(allListSales.status, 200);
  assert.ok(allListSales.data.some((r: any) => r.buyerName === 'Legacy Manual Buyer' && !r.buyerId));
  for (const row of allListSales.data) {
    assert.equal(row.commissionPercent, undefined);
    assert.equal(row.appliedCommissionPercent, undefined);
    assert.equal(row.defaultCommissionPercentSnapshot, undefined);
  }

  // 9. Buyer Profile Harvest History endpoint (Finance vs Staff Confidentiality)
  const buyerHistoryOwner = await apiCall(ownerToken, 'GET', `/api/shop/buyers/${buyerActiveAId}/harvests`);
  assert.equal(buyerHistoryOwner.status, 200);
  assert.equal(buyerHistoryOwner.data.total, 2); // Parcel #1 + Final #2
  assert.equal(buyerHistoryOwner.data.totalReceivable, undefined);
  assert.equal(buyerHistoryOwner.data.outstandingBalance, undefined);

  const buyerHistoryStaff = await apiCall(staffToken, 'GET', `/api/shop/buyers/${buyerActiveAId}/harvests`);
  assert.equal(buyerHistoryStaff.status, 200);
  assert.equal(buyerHistoryStaff.data.total, 2);
  for (const h of buyerHistoryStaff.data.items) {
    assert.equal(h.commissionPercent, undefined);
    assert.equal(h.appliedCommissionPercent, undefined);
    assert.equal(h.commissionAmountPaise, undefined);
    assert.equal(h.commissionRestricted, true);
  }

  // 10. Staff Harvest Draft works WITHOUT pondId for harvests:submit role (shop_manager), denied for billing_staff
  const unauthDraft = await apiCall(staffToken, 'POST', '/api/harvests', {
    farmerId: String(f1Id),
    weightKg: 75,
  });
  assert.equal(unauthDraft.status, 403);

  const staffDraftNoPond = await apiCall(shopMgrToken, 'POST', '/api/harvests', {
    farmerId: String(f1Id),
    cultureId: String(c1Id),
    buyerId: String(buyerActiveAId),
    settlementType: 'partial',
    weightKg: 75,
  });
  assert.equal(staffDraftNoPond.status, 201);
  assert.equal(staffDraftNoPond.data.pondId, undefined);
  assert.equal(staffDraftNoPond.data.buyerCodeSnapshot, 'BUY-2026-0001');
  assert.equal(staffDraftNoPond.data.defaultCommissionPercentSnapshot, undefined);
});
