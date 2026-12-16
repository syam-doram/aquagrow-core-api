import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import express from 'express';
import mongoose from 'mongoose';

import {
  AdminUser as CoreAdminUser,
  HarvestDraft,
  Invoice,
  LedgerEntry,
  Payment,
} from '../db.js';
import { ROLES } from '../constants/roles.js';
import { invalidateRolePermissionCache } from '../middleware/auth.js';
import { AdminUser as StaffUser } from '../models/adminUser.js';
import { Buyer } from '../models/buyer.js';
import { ShopCulture } from '../models/culture.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { ALL_SYSTEM_PERMISSIONS, DEFAULT_ROLE_PERMISSIONS, ShopRole } from '../models/role.js';
import { SaleReturn } from '../models/saleReturn.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import buyersRouter from '../routes/buyers.js';
import harvestsRouter from '../routes/harvests.js';
import rolesRouter from '../routes/roles.js';
import shopCulturesRouter from '../routes/shopCultures.js';
import shopFarmersRouter from '../routes/shopFarmers.js';
import { AuditLog } from '../utils/auditLog.js';
import { signAccess } from '../utils/auth.js';

function deepClone<T>(v: T): T {
  if (v === null || v === undefined) return v;
  return JSON.parse(JSON.stringify(v));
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
      if ('$nin' in expected && Array.isArray((expected as any).$nin)) {
        if ((expected as any).$nin.some((x: any) => String(x) === String(actual ?? ''))) return false;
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

test('Stage C, D & E: Complete Two-Stage Operational Harvest Lifecycle, Count Rows, Correction Loop, Manager Approval Delegation, Zero Ledger Side-Effects, Canonical Merger & Culture Safety', async (t) => {
  process.env.NODE_ENV = 'test';
  invalidateRolePermissionCache();

  // Verify schema & permission definitions
  assert.ok(ALL_SYSTEM_PERMISSIONS.includes('harvests:view'));
  assert.ok(ALL_SYSTEM_PERMISSIONS.includes('harvests:create'));
  assert.ok(ALL_SYSTEM_PERMISSIONS.includes('harvests:update'));
  assert.ok(ALL_SYSTEM_PERMISSIONS.includes('harvests:assign'));
  assert.ok(ALL_SYSTEM_PERMISSIONS.includes('harvests:approve'));
  assert.ok(ALL_SYSTEM_PERMISSIONS.includes('harvests:cancel'));
  assert.equal(DEFAULT_ROLE_PERMISSIONS.shop_manager.includes('harvests:approve'), false);
  assert.equal(DEFAULT_ROLE_PERMISSIONS.operations_admin.includes('harvests:approve'), true);
  assert.equal(Boolean(HarvestDraft.schema.path('harvestReference')), true);
  assert.equal(Boolean(HarvestDraft.schema.path('operationalStatus')), true);
  assert.equal(Boolean(HarvestSettlement.schema.path('countLines')), true);

  const farmersStore: any[] = [];
  const culturesStore: any[] = [];
  const buyersStore: any[] = [];
  const settlementsStore: any[] = [];
  const draftsStore: any[] = [];
  const staffStore: any[] = [];
  const adminStore: any[] = [];
  const rolesStore: any[] = [];
  const invoicesStore: any[] = [];
  const paymentsStore: any[] = [];
  const returnsStore: any[] = [];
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

  t.mock.method(ShopRole, 'findOne', (f: any = {}) =>
    wrapQuery(rolesStore.find((r) => matchesFilter(r, f)) || null)
  );
  t.mock.method(ShopRole, 'find', (f: any = {}) =>
    wrapQuery(rolesStore.filter((r) => matchesFilter(r, f)))
  );
  t.mock.method(ShopRole, 'findById', (id: any) => {
    const hit = rolesStore.find((r) => String(r._id) === String(id));
    return wrapQuery(hit ? attachSave(rolesStore, hit) : null);
  });

  t.mock.method(StaffUser, 'find', (f: any = {}) =>
    wrapQuery(staffStore.filter((u) => matchesFilter(u, f)))
  );
  t.mock.method(StaffUser, 'findById', (id: any) => {
    const hit = staffStore.find((u) => String(u._id) === String(id));
    return wrapQuery(hit ? attachSave(staffStore, hit) : null);
  });
  t.mock.method(CoreAdminUser, 'find', (f: any = {}) =>
    wrapQuery(adminStore.filter((u) => matchesFilter(u, f)))
  );
  t.mock.method(CoreAdminUser, 'findById', (id: any) => {
    const hit = adminStore.find((u) => String(u._id) === String(id));
    return wrapQuery(hit ? attachSave(adminStore, hit) : null);
  });

  t.mock.method(ShopFarmer, 'find', (f: any = {}) =>
    wrapQuery(farmersStore.filter((x) => matchesFilter(x, f)))
  );
  t.mock.method(ShopFarmer, 'findById', (id: any) => {
    const hit = farmersStore.find((f) => String(f._id) === String(id));
    return wrapQuery(hit ? attachSave(farmersStore, hit) : null);
  });
  t.mock.method(ShopCulture, 'find', (f: any = {}) =>
    wrapQuery(culturesStore.filter((c) => matchesFilter(c, f)), populateResolver)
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
    wrapQuery(invoicesStore.filter((i) => matchesFilter(i, f)))
  );
  t.mock.method(Payment, 'find', (f: any = {}) =>
    wrapQuery(paymentsStore.filter((p) => matchesFilter(p, f)))
  );
  t.mock.method(SaleReturn, 'find', (f: any = {}) =>
    wrapQuery(returnsStore.filter((r) => matchesFilter(r, f)))
  );
  t.mock.method(LedgerEntry, 'find', (f: any = {}) =>
    wrapQuery(ledgerStore.filter((l) => matchesFilter(l, f)))
  );

  t.mock.method(HarvestSettlement, 'find', (f: any = {}) =>
    wrapQuery(settlementsStore.filter((s) => matchesFilter(s, f)), populateResolver)
  );
  t.mock.method(HarvestSettlement, 'findOne', (f: any = {}) =>
    wrapQuery(settlementsStore.find((s) => matchesFilter(s, f)) || null, populateResolver)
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
    return res.length === 1 && !Array.isArray(docs) ? res[0] : res;
  });

  t.mock.method(HarvestDraft, 'find', (f: any = {}) =>
    wrapQuery(draftsStore.filter((d) => matchesFilter(d, f)), populateResolver)
  );
  t.mock.method(HarvestDraft, 'findOne', (f: any = {}) =>
    wrapQuery(draftsStore.find((d) => matchesFilter(d, f)) || null, populateResolver)
  );
  t.mock.method(HarvestDraft, 'findById', (id: any) => {
    const hit = draftsStore.find((d) => String(d._id) === String(id));
    return wrapQuery(hit ? attachSave(draftsStore, hit) : null, populateResolver);
  });
  t.mock.method(HarvestDraft, 'create', async (doc: any) => {
    const row = { ...deepClone(doc), _id: new mongoose.Types.ObjectId(), createdAt: new Date().toISOString() };
    draftsStore.push(row);
    return attachSave(draftsStore, row);
  });

  // Seed Farmer, Cultures (Active + Completed), Registered Buyer, Staff & Managers
  const farmerId = new mongoose.Types.ObjectId();
  farmersStore.push({
    _id: farmerId,
    farmerCode: 'FRM-2026-0700',
    name: 'K. Narayana Raju',
    phoneNumber: '9848077001',
    village: 'Bhimavaram',
    totalCreditPaise: 5000000, // ₹50,000 outstanding credit
    totalCredit: 50000,
    creditStatus: 'approved',
    isActive: true,
  });

  const activeCultureId = new mongoose.Types.ObjectId();
  const completedCultureId = new mongoose.Types.ObjectId();
  culturesStore.push(
    { _id: activeCultureId, cultureId: 'CULT-2026-0701', farmerId, cropType: 'Vannamei', status: 'active', startDate: new Date().toISOString() },
    { _id: completedCultureId, cultureId: 'CULT-2026-0700', farmerId, cropType: 'Black Tiger', status: 'completed', startDate: new Date().toISOString() }
  );

  const buyerId = new mongoose.Types.ObjectId();
  buyersStore.push({
    _id: buyerId,
    buyerCode: 'BUY-2026-0701',
    buyerName: 'Godavari Aqua Exports',
    companyName: 'Godavari Seafoods Pvt Ltd',
    mobileNumber: '9000077777',
    location: 'Bhimavaram',
    defaultCommissionPercent: 3, // Confidential confidential buyer commission %
    paymentDueDays: 10,
    isActive: true,
  });

  const mgrId = new mongoose.Types.ObjectId();
  const stockId = new mongoose.Types.ObjectId();
  const opsAdminId = new mongoose.Types.ObjectId();
  const ownerId = new mongoose.Types.ObjectId();
  staffStore.push(
    { _id: mgrId, name: 'Ramesh Manager', email: 'ramesh@kakatiya.local', role: ROLES.SHOP_MANAGER, active: true, permissions: [] },
    { _id: stockId, name: 'Suresh Field', email: 'suresh@kakatiya.local', role: ROLES.STOCK_STAFF, active: true, permissions: [] }
  );
  adminStore.push(
    { _id: opsAdminId, name: 'Ops Manager Prasad', email: 'ops@kakatiya.local', role: ROLES.OPERATIONS_ADMIN, isActive: true, permissions: [] },
    { _id: ownerId, name: 'Owner Syam', email: 'owner@kakatiya.local', role: ROLES.OWNER, isActive: true, permissions: [] }
  );

  const app = express();
  app.use(express.json());
  app.use('/api/harvests', harvestsRouter);
  app.use('/api/shop/farmers', shopFarmersRouter);
  app.use('/api/shop/cultures', shopCulturesRouter);
  app.use('/api/shop/buyers', buyersRouter);
  app.use('/api/shop/roles', rolesRouter);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as any;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  const ownerToken = signAccess({ id: String(ownerId), role: ROLES.OWNER, name: 'Owner Syam', col: 'admin' });
  const opsToken = signAccess({ id: String(opsAdminId), role: ROLES.OPERATIONS_ADMIN, name: 'Ops Manager Prasad', col: 'admin' });
  const billingToken = signAccess({ id: String(new mongoose.Types.ObjectId()), role: ROLES.BILLING_STAFF, name: 'Cashier', col: 'staff' });
  const mgrToken = signAccess({ id: String(mgrId), role: ROLES.SHOP_MANAGER, name: 'Ramesh Manager', col: 'staff' });

  async function api(token: string, method: string, reqPath: string, body?: any, headers: Record<string, string> = {}) {
    const res = await fetch(`${baseUrl}${reqPath}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const txt = await res.text();
    return { status: res.status, data: txt ? JSON.parse(txt) : null };
  }

  // 1. Minimal initial harvest entry without weight/rate/vehicle/pond + Idempotency guard
  const completedBlocked = await api(mgrToken, 'POST', '/api/harvests/operations', {
    farmerId: String(farmerId),
    cultureId: String(completedCultureId),
    settlementType: 'partial',
    harvestArrangementType: 'KAKATIYA_ARRANGED',
    harvestLocation: 'Undi Tank 2',
  });
  assert.equal(completedBlocked.status, 409);
  assert.equal(completedBlocked.data.code, 'CULTURE_CLOSED');

  const billingCreateDenied = await api(billingToken, 'POST', '/api/harvests/operations', {
    farmerId: String(farmerId),
    cultureId: String(activeCultureId),
    harvestLocation: 'Bhimavaram',
  });
  assert.equal(billingCreateDenied.status, 403);

  const initPayload = {
    farmerId: String(farmerId),
    cultureId: String(activeCultureId),
    settlementType: 'partial',
    plannedHarvestDate: '2026-12-16',
    harvestLocation: 'Bhimavaram North Tank',
    harvestArrangementType: 'KAKATIYA_ARRANGED',
    buyerId: String(buyerId),
    expectedWeightKg: 450,
    expectedCountPerKg: 45,
    notes: 'Morning harvest planned',
    idempotencyKey: 'itest-init-key-1',
  };
  const createdRes = await api(mgrToken, 'POST', '/api/harvests/operations', initPayload);
  assert.equal(createdRes.status, 201);
  assert.equal(createdRes.data.operationalStatus, 'CREATED');
  assert.match(createdRes.data.harvestReference, /^HARV-/);
  assert.equal(createdRes.data.defaultCommissionPercentSnapshot, undefined); // Confidentiality!

  // Replay with same idempotencyKey -> 200, no duplicate!
  const replayRes = await api(mgrToken, 'POST', '/api/harvests/operations', initPayload);
  assert.equal(replayRes.status, 200);
  assert.equal(draftsStore.length, 1);

  const harvestId = String(createdRes.data._id);
  const harvestRef = String(createdRes.data.harvestReference);

  // 2. Immediately visible under Farmer, Culture, Staff Ops, and Buyer Harvest History; NOT counted in approved totals!
  const farmerH1 = await api(mgrToken, 'GET', `/api/shop/farmers/${farmerId}/harvests`);
  assert.equal(farmerH1.status, 200);
  assert.equal(farmerH1.data.records.length, 1);
  assert.equal(farmerH1.data.records[0].harvestReference, harvestRef);
  assert.equal(farmerH1.data.summary.upcomingCount, 1);
  assert.equal(farmerH1.data.summary.approvedValuePaise, 0);

  const buyerH1 = await api(mgrToken, 'GET', `/api/shop/buyers/${buyerId}/harvests`);
  assert.equal(buyerH1.status, 200);
  assert.equal(buyerH1.data.total, 1);
  assert.equal(buyerH1.data.items[0].harvestReference, harvestRef);
  assert.equal(buyerH1.data.items[0].commissionPercent, undefined);

  // Incomplete CREATED harvest blocks End Culture!
  const closeBlocked = await api(ownerToken, 'PUT', `/api/shop/cultures/${activeCultureId}/complete`, { actualCompletionDate: '2026-12-16' });
  assert.equal(closeBlocked.status, 409);
  assert.equal(closeBlocked.data.code, 'INCOMPLETE_HARVESTS_EXIST');

  // 3. Reassign staff with audit history -> Start Harvest -> Save intermediate progress
  const assignRes = await api(mgrToken, 'POST', `/api/harvests/operations/${harvestId}/assign`, {
    assignedStaffId: String(stockId),
    reason: 'Field supervision shift handover',
  });
  assert.equal(assignRes.status, 200);
  assert.equal(assignRes.data.assignedStaffName, 'Suresh Field');

  const startRes = await api(mgrToken, 'POST', `/api/harvests/operations/${harvestId}/start`, {
    actualStartDateTime: '2026-12-16T05:30:00.000Z',
    notes: 'Netting began cleanly',
  });
  assert.equal(startRes.status, 200);
  assert.equal(startRes.data.operationalStatus, 'IN_PROGRESS');

  const progRes = await api(mgrToken, 'PUT', `/api/harvests/operations/${harvestId}/progress`, {
    vehicleDetails: { vehicleNumber: 'AP37TW4455', driverName: 'Srinu', driverPhone: '9848011223', deliveryDestination: 'Bhimavaram Cold Storage' },
    supportingDocuments: [{ docType: 'weight_slip', title: 'Crate Sheet 1', referenceNumber: 'WS-101' }],
    notes: 'Crates loading partway complete',
  });
  assert.equal(progRes.status, 200);
  assert.equal(progRes.data.vehicleDetails.vehicleNumber, 'AP37TW4455');
  assert.equal(draftsStore.length, 1); // Never created a second record!

  // 4. Complete Harvest Details with MULTIPLE count-wise rows & client-tamper attempt (server ignores client grossValue!)
  const submitRes = await api(mgrToken, 'POST', `/api/harvests/operations/${harvestId}/submit`, {
    actualHarvestDate: '2026-12-16',
    completedAt: '2026-12-16T09:15:00.000Z',
    countLines: [
      { countPerKg: 40, acceptedWeightKg: 300, ratePerKg: 320, lineValuePaise: 999 }, // tampered client lineValuePaise ignored!
      { countPerKg: 50, acceptedWeightKg: 200, ratePerKg: 260 },
    ],
    operationalExpenses: [
      { category: 'ice', description: 'Ice blocks', amount: 1500, responsibleParty: 'KAKATIYA' },
    ],
    completionNotes: '500 kg weighed and dispatched',
  });
  assert.equal(submitRes.status, 200);
  assert.equal(submitRes.data.operationalStatus, 'SUBMITTED_FOR_REVIEW');
  assert.equal(submitRes.data.actualWeightKg, 500);
  // 300 * 320 = 96,000 (9,600,000 p) + 200 * 260 = 52,000 (5,200,000 p) = 148,000 (14,800,000 p)
  assert.equal(submitRes.data.grossValuePaise, 14800000);
  assert.equal(submitRes.data.totalOperationalExpensesPaise, 150000);
  assert.equal(settlementsStore.length, 0); // NOT approved yet!

  // Staff without harvests:approve CANNOT approve operational harvest (403)
  const unauthApprove = await api(mgrToken, 'POST', `/api/harvests/operations/${harvestId}/approve`, {});
  assert.equal(unauthApprove.status, 403);

  // 5. Manager requests correction (mandatory reason validated) -> returns to Staff -> Staff fixes & resubmits
  const missingReasonCorr = await api(opsToken, 'POST', `/api/harvests/operations/${harvestId}/request-correction`, { reason: '' });
  assert.equal(missingReasonCorr.status, 400);

  const reqCorr = await api(opsToken, 'POST', `/api/harvests/operations/${harvestId}/request-correction`, {
    reason: 'Recheck Grade B weight slip (looks like 220 kg not 200 kg)',
  });
  assert.equal(reqCorr.status, 200);
  assert.equal(reqCorr.data.operationalStatus, 'CORRECTION_REQUIRED');
  assert.equal(reqCorr.data.correctionReason, 'Recheck Grade B weight slip (looks like 220 kg not 200 kg)');

  const resubmitRes = await api(mgrToken, 'POST', `/api/harvests/operations/${harvestId}/submit`, {
    forceUpdate: true,
    countLines: [
      { countPerKg: 40, acceptedWeightKg: 300, ratePerKg: 320 },
      { countPerKg: 50, acceptedWeightKg: 220, ratePerKg: 260 },
    ],
    resubmissionNotes: 'Verified weighbridge slip: 220 kg confirmed for 50 count',
  });
  assert.equal(resubmitRes.status, 200);
  assert.equal(resubmitRes.data.operationalStatus, 'SUBMITTED_FOR_REVIEW');
  assert.equal(resubmitRes.data.actualWeightKg, 520);
  // 96,000 + 57,200 = 153,200 (15,320,000 paise)
  assert.equal(resubmitRes.data.grossValuePaise, 15320000);

  // 6. Operations Admin approves operationally WITHOUT Owner personally -> ZERO commission leaked to Ops Admin, ZERO ledger entries!
  const approveRes = await api(opsToken, 'POST', `/api/harvests/operations/${harvestId}/approve`, {
    approvalNotes: 'Weights & challans verified on field sheet',
    proposedCreditRecovery: 30000,
  });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.data.harvest.operationalStatus, 'APPROVED');
  assert.equal(approveRes.data.settlement.settlementNumber, harvestRef);
  assert.equal(approveRes.data.settlement.status, 'draft'); // Financial settlement NOT settled!
  assert.equal(approveRes.data.settlement.settlementPaymentStatus, 'pending');
  assert.equal(approveRes.data.settlement.commissionRestricted, true); // Ops admin cannot see 3% commission!
  assert.equal(approveRes.data.settlement.buyerCommissionPaise, undefined);
  assert.equal(settlementsStore.length, 1);
  assert.equal(ledgerStore.length, 0); // ZERO ledger entries posted!
  assert.equal(farmersStore[0].totalCreditPaise, 5000000); // Debt untouched!

  // Repeat approve call -> idempotent, still 1 settlement
  const approveReplay = await api(opsToken, 'POST', `/api/harvests/operations/${harvestId}/approve`, {});
  assert.equal(approveReplay.status, 200);
  assert.equal(settlementsStore.length, 1);

  // Owner verifies 3% commission was calculated server-side (+4,596 = 459,600 p) & never deducted from farmer
  const ownerDetail = await api(ownerToken, 'GET', `/api/harvests/operations/${harvestId}`);
  assert.equal(ownerDetail.status, 200);
  assert.equal(ownerDetail.data.harvest.buyerCommissionPaise, 459600);
  assert.equal(ownerDetail.data.harvest.totalBuyerObligationPaise, 15320000 + 459600);

  // Unauthorized Staff edit after operational approval is BLOCKED (409)
  const staffEditAfterApprove = await api(mgrToken, 'PUT', `/api/harvests/operations/${harvestId}/progress`, { notes: 'Tamper weight' });
  assert.equal(staffEditAfterApprove.status, 409);

  // Owner delegates `harvests:approve` to Shop Manager WITHOUT granting financial permissions; financial permission grant blocked (403)!
  const grantFinBlocked = await api(ownerToken, 'PUT', `/api/shop/roles/users/${mgrId}/permissions`, {
    userType: 'staff',
    permissions: ['harvests:approve', 'finance:profit:view'],
  });
  assert.equal(grantFinBlocked.status, 403);
  assert.equal(grantFinBlocked.data.code, 'FINANCIAL_PERMISSION_RESTRICTED');

  const grantApproveOk = await api(ownerToken, 'PUT', `/api/shop/roles/users/${mgrId}/permissions`, {
    userType: 'staff',
    permissions: ['harvests:approve', 'harvests:review'],
  });
  assert.equal(grantApproveOk.status, 200);
  assert.deepEqual(staffStore[0].permissions, ['harvests:approve', 'harvests:review']);

  // 7. Farmer-arranged external buyer Final Harvest (0% commission) approved -> Culture CAN now close without auto-closing on Final Harvest!
  const finalInit = await api(mgrToken, 'POST', '/api/harvests/operations', {
    farmerId: String(farmerId),
    cultureId: String(activeCultureId),
    settlementType: 'final',
    harvestArrangementType: 'FARMER_ARRANGED',
    externalBuyerName: 'Vizag Direct Trader',
    paymentArrangement: 'DIRECT_TO_FARMER',
    harvestLocation: 'Main Outlet Gate',
  });
  assert.equal(finalInit.status, 201);
  const finalId = String(finalInit.data._id);
  const finalSubmit = await api(mgrToken, 'POST', `/api/harvests/operations/${finalId}/submit`, {
    acceptedWeightKg: 100,
    countPerKg: 35,
    ratePerKg: 350,
  });
  assert.equal(finalSubmit.status, 200);

  // Delegated Shop Manager (`mgrToken` now holds `harvests:approve`) approves operational Final Harvest!
  const finalApprove = await api(mgrToken, 'POST', `/api/harvests/operations/${finalId}/approve`, {});
  assert.equal(finalApprove.status, 200);
  assert.equal(finalApprove.data.settlement.buyerCommissionPaise, undefined); // Still redacted!
  assert.equal(culturesStore[0].status, 'active'); // Final Harvest MUST NOT auto-close culture!

  // Post-approval operational correction by Owner (audited) & blocking empty reason
  const postCorrMissingReason = await api(ownerToken, 'POST', `/api/harvests/operations/${finalId}/post-approval-correction`, {
    reason: '',
    acceptedWeightKg: 110,
    ratePerKg: 350,
  });
  assert.equal(postCorrMissingReason.status, 400);

  const postCorrOk = await api(ownerToken, 'POST', `/api/harvests/operations/${finalId}/post-approval-correction`, {
    reason: 'Corrected weighbridge tare variance +5kg',
    acceptedWeightKg: 105,
    ratePerKg: 350,
  });
  assert.equal(postCorrOk.status, 200);
  assert.equal(postCorrOk.data.settlement.grossValuePaise, 3675000);

  // Culture Details Summary reflects exact Section 9 fields & zero double counting
  const cultDet = await api(ownerToken, 'GET', `/api/shop/cultures/${activeCultureId}/details`);
  assert.equal(cultDet.status, 200);
  const cFs = cultDet.data.financialSummary;
  assert.equal(cFs.harvestCount, 2); // 1 Parcel + 1 Final (never double-counted with settlements!)
  assert.equal(cFs.approvedParcelHarvestCount, 1);
  assert.equal(cFs.approvedFinalHarvestCount, 1);
  assert.equal(cFs.totalConfirmedWeightKg, 625); // 520 + 105
  assert.equal(cFs.approvedHarvestValuePaise, 15320000 + 3675000);
  assert.equal(cFs.confirmedHarvestValuePaise, 0); // Still 0 financially settled!
  assert.equal(cFs.closureReady, true); // Ready even while buyer payment pending & farmer debt ₹50,000!

  const endCultOk = await api(ownerToken, 'PUT', `/api/shop/cultures/${activeCultureId}/complete`, {
    actualCompletionDate: '2026-12-16',
    completionNotes: 'Both parcel & final harvests approved operationally; payments tracked in Phase 3',
  });
  assert.equal(endCultOk.status, 200);
  assert.equal(endCultOk.data.status, 'completed');
  assert.equal(farmersStore[0].totalCreditPaise, 5000000); // Debt preserved!

  // Cancel workflow test on active culture #3 (start -> cancel with mandatory reason)
  const actCult2Id = new mongoose.Types.ObjectId();
  culturesStore.push({ _id: actCult2Id, cultureId: 'CULT-2026-0702', farmerId, cropType: 'Vannamei', status: 'active', startDate: new Date().toISOString() });
  const initCancelRes = await api(mgrToken, 'POST', '/api/harvests/operations', {
    farmerId: String(farmerId),
    cultureId: String(actCult2Id),
    harvestLocation: 'East Tank',
  });
  assert.equal(initCancelRes.status, 201);
  const cancelId = String(initCancelRes.data._id);
  const cancelNoReason = await api(opsToken, 'POST', `/api/harvests/operations/${cancelId}/cancel`, { reason: '' });
  assert.equal(cancelNoReason.status, 400);
  const cancelOk = await api(opsToken, 'POST', `/api/harvests/operations/${cancelId}/cancel`, { reason: 'Weather postponement' });
  assert.equal(cancelOk.status, 200);
  assert.equal(cancelOk.data.harvest.operationalStatus, 'CANCELLED');
  assert.ok(auditStore.some((a) => a.action === 'HARVEST_POST_APPROVAL_CORRECTION'));
  assert.ok(auditStore.some((a) => a.action === 'HARVEST_OPERATIONAL_CANCEL'));
});
