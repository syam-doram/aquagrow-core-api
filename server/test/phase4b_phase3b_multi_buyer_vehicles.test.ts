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
import { ShopRole } from '../models/role.js';
import { SaleReturn } from '../models/saleReturn.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import buyersRouter from '../routes/buyers.js';
import harvestsRouter from '../routes/harvests.js';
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

function getPathValue(doc: any, path: string): any {
  if (!doc) return undefined;
  if (!path.includes('.')) return doc[path];
  const [head, ...rest] = path.split('.');
  const cur = doc[head];
  if (Array.isArray(cur)) {
    return cur.map((item) => getPathValue(item, rest.join('.')));
  }
  return getPathValue(cur, rest.join('.'));
}

function matchesFilter(doc: any, filter: any): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  if (Array.isArray(filter.$or)) {
    if (!filter.$or.some((sub: any) => matchesFilter(doc, sub))) return false;
  }
  for (const [key, expected] of Object.entries(filter)) {
    if (key === '$or') continue;
    const actual = getPathValue(doc, key);
    if (Array.isArray(actual)) {
      const matched = actual.some((el) =>
        matchesFilter({ val: el?._id || el }, { val: expected })
      );
      if (!matched) return false;
      continue;
    }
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
      if (String((expected as any)?._bsontype || '') === 'ObjectId' || typeof (expected as any).toHexString === 'function') {
        if (String(actual ?? '') !== String(expected)) return false;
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
      const res = lookup({ row: target, field: pop.field });
      if (pop.field === 'buyerAllocations.buyerId') {
        target.buyerAllocations = res;
      } else {
        target[pop.field] = res;
      }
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

test('Phase 3B Multi-Buyer, Count-wise Pricing, Multiple Vehicles, Shared Expenses, Reconciliations, Projections & RBAC', async (t) => {
  process.env.NODE_ENV = 'test';
  invalidateRolePermissionCache();

  // 1. Verify additive schemas & sparse indexes
  assert.equal(Boolean(HarvestDraft.schema.path('buyerAllocations')), true);
  assert.equal(Boolean(HarvestDraft.schema.path('vehicleAllocations')), true);
  assert.equal(Boolean(HarvestDraft.schema.path('weightReconciliation.totalAcceptedWeightKg')), true);
  assert.equal(Boolean(HarvestDraft.schema.path('expenseBreakdown.totalExpensesPaise')), true);
  assert.equal(Boolean(HarvestSettlement.schema.path('buyerAllocations')), true);
  assert.equal(Boolean(HarvestSettlement.schema.path('vehicleAllocations')), true);
  assert.equal(Boolean(HarvestSettlement.schema.path('weightReconciliation.totalAcceptedWeightKg')), true);
  assert.equal(Boolean(HarvestSettlement.schema.path('expenseBreakdown.totalExpensesPaise')), true);
  assert.equal(Boolean(HarvestSettlement.schema.path('combinedBuyerObligationPaise')), true);
  assert.equal(Boolean(HarvestSettlement.schema.path('kakatiyaEarningsPaise')), true);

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
    if (field === 'buyerAllocations.buyerId' && Array.isArray(row.buyerAllocations)) {
      return row.buyerAllocations.map((a: any) => {
        if (!a?.buyerId) return a;
        const bid = String(a.buyerId?._id || a.buyerId);
        const b = buyersStore.find((x) => String(x._id) === bid);
        return b ? { ...a, buyerId: deepClone(b) } : a;
      });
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
  t.mock.method(ShopRole, 'findOne', () => wrapQuery(null));
  t.mock.method(StaffUser, 'findById', (id: any) => {
    const hit = staffStore.find((u) => String(u._id) === String(id));
    return wrapQuery(hit ? attachSave(staffStore, hit) : null);
  });
  t.mock.method(CoreAdminUser, 'findById', (id: any) => {
    const hit = adminStore.find((u) => String(u._id) === String(id));
    return wrapQuery(hit ? attachSave(adminStore, hit) : null);
  });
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
  t.mock.method(Buyer, 'find', (f: any = {}) =>
    wrapQuery(buyersStore.filter((b) => matchesFilter(b, f)))
  );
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

  // Seed Farmer (₹1,50,000 credit outstanding), Active Culture, Buyer A (2%), Legacy Buyer L (1.5%), Users
  const farmerId = new mongoose.Types.ObjectId();
  farmersStore.push({
    _id: farmerId,
    farmerCode: 'FRM-2026-0800',
    name: 'Phase3B Aquaculture Farmer',
    phoneNumber: '9876500800',
    village: 'Akiveedu',
    totalCreditPaise: 15000000, // ₹1,50,000
    totalCredit: 150000,
    isActive: true,
  });

  const activeCultureId = new mongoose.Types.ObjectId();
  culturesStore.push({
    _id: activeCultureId,
    cultureId: 'CUL-2026-0800',
    farmerId,
    cropType: 'Vannamei Shrimp',
    status: 'active',
    startDate: new Date('2026-10-01'),
  });

  const buyerAId = new mongoose.Types.ObjectId();
  buyersStore.push({
    _id: buyerAId,
    buyerCode: 'BUY-0010',
    buyerName: 'Buyer A Exports',
    companyName: 'Coastal Seafoods A',
    mobileNumber: '9888000010',
    location: 'Bhimavaram',
    defaultCommissionPercent: 2,
    paymentDueDays: 7,
    bankDetails: { accountNumber: '123456789012', ifscCode: 'SBIN0001234', bankName: 'SBI' },
    isActive: true,
  });

  const legacyBuyerId = new mongoose.Types.ObjectId();
  buyersStore.push({
    _id: legacyBuyerId,
    buyerCode: 'BUY-0011',
    buyerName: 'Legacy Single Buyer',
    companyName: 'Legacy Exports',
    mobileNumber: '9888000011',
    location: 'Kakinada',
    defaultCommissionPercent: 1.5,
    paymentDueDays: 5,
    isActive: true,
  });

  // Seed historical single-buyer settlement (empty buyerAllocations)
  const legacySettlementId = new mongoose.Types.ObjectId();
  settlementsStore.push({
    _id: legacySettlementId,
    settlementNumber: 'HARV-20261015-0001',
    settlementType: 'partial',
    operationalStatus: 'APPROVED',
    status: 'draft',
    farmerId,
    cultureId: activeCultureId,
    buyerId: legacyBuyerId,
    buyerCodeSnapshot: 'BUY-0011',
    buyerName: 'Legacy Single Buyer',
    buyerPhone: '9888000011',
    harvestArrangementType: 'KAKATIYA_ARRANGED',
    paymentArrangement: 'FULL_VIA_KAKATIYA',
    harvestDate: new Date('2026-10-15'),
    species: 'Vannamei Shrimp',
    countPerKg: 45,
    weightKg: 500,
    ratePerKgPaise: 25000,
    grossValuePaise: 12500000, // ₹1,25,000
    grossValue: 125000,
    commissionApplicable: true,
    appliedCommissionPercent: 1.5,
    buyerCommissionPaise: 187500,
    totalBuyerObligationPaise: 12687500,
    buyerAllocations: [],
    vehicleAllocations: [],
    createdAt: new Date('2026-10-15').toISOString(),
  });

  const staffId = new mongoose.Types.ObjectId();
  const opsAdminId = new mongoose.Types.ObjectId();
  const ownerId = new mongoose.Types.ObjectId();
  staffStore.push({ _id: staffId, name: 'Field Harvest Staff', role: ROLES.SHOP_MANAGER, isActive: true });
  adminStore.push({ _id: opsAdminId, name: 'Non-Financial Ops Manager', role: ROLES.OPERATIONS_ADMIN, isActive: true });
  adminStore.push({ _id: ownerId, name: 'Shop Owner', role: ROLES.SUPER_ADMIN, isActive: true });

  const staffToken = signAccess({ id: String(staffId), role: ROLES.SHOP_MANAGER, name: 'Field Harvest Staff' });
  const opsToken = signAccess({ id: String(opsAdminId), role: ROLES.OPERATIONS_ADMIN, name: 'Non-Financial Ops Manager' });
  const ownerToken = signAccess({ id: String(ownerId), role: ROLES.SUPER_ADMIN, name: 'Shop Owner' });

  const app = express();
  app.use(express.json());
  app.use('/api/harvests', harvestsRouter);
  app.use('/api/shop/buyers', buyersRouter);
  app.use('/api/shop/farmers', shopFarmersRouter);
  app.use('/api/shop/cultures', shopCulturesRouter);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    const reqApi = async (method: string, path: string, token: string, body?: any) => {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const json: any = await res.json().catch(() => ({}));
      return { status: res.status, json };
    };

    // 2. Staff creates Stage 1 minimal harvest entry (no pond, weight, rate or commission needed)
    const idemKey = 'phase3b-init-idem-001';
    const initRes = await reqApi('POST', '/api/harvests/operations', staffToken, {
      farmerId: String(farmerId),
      cultureId: String(activeCultureId),
      settlementType: 'final', // Ensure Final Harvest does NOT auto-close culture!
      plannedHarvestDate: '2026-12-16',
      harvestLocation: 'Pond Bank Sector A',
      harvestArrangementType: 'KAKATIYA_ARRANGED',
      buyerId: String(buyerAId),
      expectedWeightKg: 2800,
      idempotencyKey: idemKey,
    });
    assert.equal(initRes.status, 201);
    const harvestId = String(initRes.json._id);
    assert.equal(initRes.json.operationalStatus, 'CREATED');

    // Duplicate idempotencyKey submission returns existing record cleanly
    const dupInitRes = await reqApi('POST', '/api/harvests/operations', staffToken, {
      farmerId: String(farmerId),
      cultureId: String(activeCultureId),
      settlementType: 'final',
      plannedHarvestDate: '2026-12-16',
      harvestLocation: 'Pond Bank Sector A',
      idempotencyKey: idemKey,
    });
    assert.equal(dupInitRes.status, 200);
    assert.equal(String(dupInitRes.json._id), harvestId);

    // 3. Start harvest -> IN_PROGRESS
    const startRes = await reqApi('POST', `/api/harvests/operations/${harvestId}/start`, staffToken, {
      actualStartDateTime: '2026-12-16T05:00:00.000Z',
    });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.json.operationalStatus, 'IN_PROGRESS');

    // 4. Reject invalid weight breakdown (Gross - Tare != Net) -> 400
    const badWtRes = await reqApi('PUT', `/api/harvests/operations/${harvestId}/progress`, staffToken, {
      buyerAllocations: [
        {
          allocationId: 'BAL-01',
          harvestArrangementType: 'KAKATIYA_ARRANGED',
          buyerId: String(buyerAId),
          countLines: [
            {
              lineId: 'CL-01',
              countPerKg: 30,
              grossWeightKg: 1050,
              tareWeightKg: 20, // Gross - Tare = 1030, NOT 1000!
              netWeightKg: 1000,
              rejectedWeightKg: 0,
              acceptedWeightKg: 1000,
              ratePerKg: 380,
            },
          ],
        },
      ],
    });
    assert.equal(badWtRes.status, 400);

    // 5. Reject vehicle weight over-allocation (> accepted countLine weight) -> 400
    const overAllocRes = await reqApi('PUT', `/api/harvests/operations/${harvestId}/progress`, staffToken, {
      buyerAllocations: [
        {
          allocationId: 'BAL-01',
          harvestArrangementType: 'KAKATIYA_ARRANGED',
          buyerId: String(buyerAId),
          countLines: [{ lineId: 'CL-01', countPerKg: 30, acceptedWeightKg: 1000, ratePerKg: 380 }],
        },
      ],
      vehicleAllocations: [
        {
          vehicleAllocationId: 'VEH-01',
          vehicleNumber: 'AP37CD1111',
          vehicleOwnership: 'OWN',
          buyerAllocations: [
            { allocationId: 'BAL-01', countLineIds: ['CL-01'], allocatedWeightKg: 1050 }, // > 1000
          ],
        },
      ],
    });
    assert.equal(overAllocRes.status, 400);
    assert.equal(overAllocRes.json.code, 'WEIGHT_RECONCILIATION_EXCEEDED');

    // 6. Reject SHARED expense whose percentages != 100% -> 400
    const badSharedExpRes = await reqApi('PUT', `/api/harvests/operations/${harvestId}/progress`, staffToken, {
      buyerAllocations: [
        {
          allocationId: 'BAL-01',
          harvestArrangementType: 'KAKATIYA_ARRANGED',
          buyerId: String(buyerAId),
          countLines: [{ lineId: 'CL-01', countPerKg: 30, acceptedWeightKg: 1000, ratePerKg: 380 }],
        },
      ],
      operationalExpenses: [
        {
          scope: 'HARVEST',
          category: 'transport',
          description: 'Crates & Weighment',
          amount: 5000,
          responsibleParty: 'SHARED',
          sharedAllocations: [
            { party: 'KAKATIYA', percent: 50 },
            { party: 'FARMER', percent: 30 },
          ],
        },
      ],
    });
    assert.equal(badSharedExpRes.status, 400);
    assert.equal(badSharedExpRes.json.code, 'INVALID_SHARED_EXPENSE');

    // 7. Save Progress with Section 9 Exact Scenario:
    // Buyer A (Registered, Kakatiya-arranged, 2% comm): 30 count 1000kg@380 = ₹3,80,000 + 40 count 800kg@320 = ₹2,56,000 -> ₹6,36,000, comm ₹12,720
    // Buyer B (External, Farmer-arranged, 0% comm): 50 count 1200kg@280 = ₹3,36,000 -> comm ₹0
    // Vehicles: VEH-01 (OWN, 1000kg from Buyer A CL-01), VEH-02 (HIRED, 800kg Buyer A CL-02 + 700kg Buyer B CL-03 = 1500kg multiple batches/buyers in 1 vehicle!), VEH-03 (HIRED, 500kg Buyer B CL-03)
    const section9Payload = {
      actualHarvestDate: '2026-12-16',
      completedAt: '2026-12-16T09:30:00.000Z',
      harvestLocation: 'Pond Bank Sector A',
      buyerAllocations: [
        {
          allocationId: 'BAL-01',
          harvestArrangementType: 'KAKATIYA_ARRANGED',
          buyerId: String(buyerAId),
          paymentArrangement: 'FULL_VIA_KAKATIYA',
          proposedCreditRecovery: 80000,
          countLines: [
            {
              lineId: 'CL-01',
              countPerKg: 30,
              grossWeightKg: 1020,
              tareWeightKg: 20,
              netWeightKg: 1000,
              rejectedWeightKg: 0,
              acceptedWeightKg: 1000,
              ratePerKg: 380,
            },
            {
              lineId: 'CL-02',
              countPerKg: 40,
              grossWeightKg: 825,
              tareWeightKg: 15,
              netWeightKg: 810,
              rejectedWeightKg: 10,
              acceptedWeightKg: 800,
              ratePerKg: 320,
            },
          ],
          supportingDocuments: [{ docType: 'weight_slip', title: 'Slip A-01', referenceNumber: 'WS-A1' }],
        },
        {
          allocationId: 'BAL-02',
          harvestArrangementType: 'FARMER_ARRANGED',
          externalBuyerName: 'Buyer B Coastal',
          externalBuyerMobile: '9777000022',
          externalBuyerCompany: 'Buyer B Ice Plant',
          externalBuyerLocation: 'Machilipatnam',
          paymentArrangement: 'CREDIT_RECOVERY_ONLY',
          proposedCreditRecovery: 40000,
          countLines: [
            {
              lineId: 'CL-03',
              countPerKg: 50,
              netWeightKg: 1200,
              rejectedWeightKg: 0,
              acceptedWeightKg: 1200,
              ratePerKg: 280,
            },
          ],
          supportingDocuments: [{ docType: 'weight_slip', title: 'Slip B-01', referenceNumber: 'WS-B1' }],
        },
      ],
      vehicleAllocations: [
        {
          vehicleAllocationId: 'VEH-01',
          vehicleNumber: 'AP37AA1111',
          driverName: 'Ramesh',
          driverPhone: '9000111222',
          transporterName: 'Kakatiya Fleet',
          vehicleOwnership: 'OWN',
          loadingLocation: 'Akiveedu',
          deliveryDestination: 'Bhimavaram Plant A',
          freightCharges: 0,
          expenseResponsibleParty: 'KAKATIYA',
          buyerAllocations: [{ allocationId: 'BAL-01', countLineIds: ['CL-01'], allocatedWeightKg: 1000 }],
        },
        {
          vehicleAllocationId: 'VEH-02',
          vehicleNumber: 'AP37BB2222',
          driverName: 'Suresh',
          driverPhone: '9000333444',
          transporterName: 'Godavari Cold Logistics',
          vehicleOwnership: 'HIRED',
          loadingLocation: 'Akiveedu',
          deliveryDestination: 'Plant B & Ice Depot',
          freightCharges: 5000,
          expenseResponsibleParty: 'BUYER',
          buyerAllocations: [
            { allocationId: 'BAL-01', countLineIds: ['CL-02'], allocatedWeightKg: 800 },
            { allocationId: 'BAL-02', countLineIds: ['CL-03'], allocatedWeightKg: 700 },
          ],
        },
        {
          vehicleAllocationId: 'VEH-03',
          vehicleNumber: 'AP37CC3333',
          driverName: 'Mahesh',
          vehicleOwnership: 'HIRED',
          freightCharges: 3000,
          expenseResponsibleParty: 'SHARED',
          sharedAllocations: [
            { party: 'KAKATIYA', percent: 50 },
            { party: 'BUYER', percent: 50, buyerAllocationId: 'BAL-02' },
          ],
          buyerAllocations: [{ allocationId: 'BAL-02', countLineIds: ['CL-03'], allocatedWeightKg: 500 }],
        },
      ],
      operationalExpenses: [
        {
          scope: 'HARVEST',
          category: 'transport',
          description: 'Shared Field Loading & Weighment',
          amount: 5000,
          responsibleParty: 'SHARED',
          sharedAllocations: [
            { party: 'KAKATIYA', percent: 60 },
            { party: 'FARMER', percent: 40 },
          ],
        },
        {
          scope: 'BUYER',
          scopeId: 'BAL-01',
          category: 'ice',
          description: 'Extra Flake Ice Buyer A',
          amount: 1500,
          responsibleParty: 'BUYER',
        },
        {
          scope: 'KAKATIYA', // normalized via scope HARVEST + party KAKATIYA
          category: 'labour',
          description: 'Harvest Crew Bonus',
          amount: 2000,
          responsibleParty: 'KAKATIYA',
        },
      ],
      completionNotes: 'Multi-buyer harvest completed cleanly',
    };
    // Fix third expense scope to 'HARVEST' (supported scopes: HARVEST | BUYER | VEHICLE)
    section9Payload.operationalExpenses[2].scope = 'HARVEST';

    const saveRes = await reqApi('PUT', `/api/harvests/operations/${harvestId}/progress`, staffToken, section9Payload);
    assert.equal(saveRes.status, 200, JSON.stringify(saveRes.json));
    assert.equal(saveRes.json.actualWeightKg, 3000);
    assert.equal(saveRes.json.weightKg, 3000);
    assert.equal(saveRes.json.rejectedWeightKg, 10);
    assert.equal(saveRes.json.grossValuePaise, 97200000); // ₹9,72,000
    assert.equal(saveRes.json.buyerAllocations.length, 2);
    assert.equal(saveRes.json.vehicleAllocations.length, 3);
    assert.equal(saveRes.json.weightReconciliation.totalAcceptedWeightKg, 3000);
    assert.equal(saveRes.json.weightReconciliation.totalVehicleAllocatedWeightKg, 3000);
    assert.equal(saveRes.json.weightReconciliation.unallocatedVehicleWeightKg, 0);
    assert.equal(saveRes.json.weightReconciliation.reconciled, true);

    // Expenses check (₹8,500 op + ₹8,000 freight = ₹16,500; Buyer=₹5,000+₹1,500+₹1,500=₹8,000; Kakatiya=₹3,000+₹2,000+₹1,500=₹6,500; Farmer=₹2,000)
    assert.equal(saveRes.json.expenseBreakdown.operationalExpensesPaise, 850000);
    assert.equal(saveRes.json.expenseBreakdown.vehicleFreightPaise, 800000);
    assert.equal(saveRes.json.expenseBreakdown.totalExpensesPaise, 1650000);
    assert.equal(saveRes.json.expenseBreakdown.farmerBorneExpensesPaise, 200000);
    assert.equal(saveRes.json.expenseBreakdown.buyerBorneExpensesPaise, 800000);
    assert.equal(saveRes.json.expenseBreakdown.kakatiyaBorneExpensesPaise, 650000);

    // Confidentiality check for Staff response: ZERO commission, obligation, Kakatiya earnings or bank details!
    assert.equal(saveRes.json.commissionRestricted, true);
    assert.equal(saveRes.json.buyerCommissionPaise, undefined);
    assert.equal(saveRes.json.combinedBuyerObligationPaise, undefined);
    assert.equal(saveRes.json.kakatiyaEarningsPaise, undefined);
    for (const alloc of saveRes.json.buyerAllocations) {
      assert.equal(alloc.commissionRestricted, true);
      assert.equal(alloc.appliedCommissionPercent, undefined);
      assert.equal(alloc.buyerCommissionPaise, undefined);
      assert.equal(alloc.totalBuyerObligationPaise, undefined);
      assert.equal(alloc.expectedBuyerPaymentToKakatiyaPaise, undefined);
      if (alloc.buyerId && typeof alloc.buyerId === 'object') {
        assert.equal(alloc.buyerId.bankDetails, undefined);
        assert.equal(alloc.buyerId.defaultCommissionPercent, undefined);
      }
    }

    // Reject aggregate proposedCreditRecovery exceeding farmer outstanding ₹1,50,000 across 2 buyers (₹95k + ₹60k = ₹1,55,000)
    const exceedRecPayload = deepClone(section9Payload);
    exceedRecPayload.buyerAllocations[0].proposedCreditRecovery = 95000;
    exceedRecPayload.buyerAllocations[1].proposedCreditRecovery = 60000;
    const exceedRecRes = await reqApi('PUT', `/api/harvests/operations/${harvestId}/progress`, staffToken, exceedRecPayload);
    assert.equal(exceedRecRes.status, 400);
    assert.equal(exceedRecRes.json.code, 'CREDIT_RECOVERY_EXCEEDS_ELIGIBLE');

    // Submit for Review
    const submitRes = await reqApi('POST', `/api/harvests/operations/${harvestId}/submit`, staffToken, { forceUpdate: false });
    assert.equal(submitRes.status, 200, JSON.stringify(submitRes.json));
    assert.equal(submitRes.json.operationalStatus, 'SUBMITTED_FOR_REVIEW');

    // Verify OpsAdmin and Staff GET /operations/:id (including audits[]) NEVER expose confidential commission/obligation/bank fields
    const staffDetailRes = await reqApi('GET', `/api/harvests/operations/${harvestId}`, staffToken);
    assert.equal(staffDetailRes.status, 200);
    const staffDetailStr = JSON.stringify(staffDetailRes.json);
    assert.equal(staffDetailStr.includes('combinedBuyerObligation'), false);
    assert.equal(staffDetailStr.includes('buyerCommission'), false);
    assert.equal(staffDetailStr.includes('kakatiyaEarningsPaise'), false);
    assert.equal(staffDetailStr.includes('defaultCommissionPercent'), false);

    // Non-financial Operations Admin requests correction -> Staff resubmits
    const corrRes = await reqApi('POST', `/api/harvests/operations/${harvestId}/request-correction`, opsToken, {
      reason: 'Please re-confirm vehicle VEH-03 note',
    });
    assert.equal(corrRes.status, 200, JSON.stringify(corrRes.json));
    assert.equal(corrRes.json.operationalStatus, 'CORRECTION_REQUIRED');
    // Verify OpsAdmin review payload also strips confidential buyer commission fields
    const opsDetailRes = await reqApi('GET', `/api/harvests/operations/${harvestId}`, opsToken);
    assert.equal(opsDetailRes.status, 200);
    assert.equal(opsDetailRes.json.harvest.commissionRestricted, true);
    assert.equal(opsDetailRes.json.harvest.combinedBuyerObligationPaise, undefined);

    const resubmitRes = await reqApi('POST', `/api/harvests/operations/${harvestId}/submit`, staffToken, {
      completionNotes: 'Confirmed VEH-03 slip uploaded',
    });
    assert.equal(resubmitRes.status, 200, JSON.stringify(resubmitRes.json));
    assert.equal(resubmitRes.json.operationalStatus, 'SUBMITTED_FOR_REVIEW');

    // 8. Owner approves operationally -> verifies Section 9 Financial Math + zero ledger side-effects!
    const approveRes = await reqApi('POST', `/api/harvests/operations/${harvestId}/approve`, ownerToken, {
      approvalNotes: 'Phase 3B Section 9 verified & approved operationally',
    });
    assert.equal(approveRes.status, 200, JSON.stringify(approveRes.json));
    assert.equal(approveRes.json.harvest.operationalStatus, 'APPROVED');
    assert.equal(approveRes.json.settlement?.status, 'draft');
    const stDoc = approveRes.json.settlement;
    assert.ok(stDoc);
    assert.equal(stDoc.weightKg, 3000);
    assert.equal(stDoc.grossValuePaise, 97200000); // ₹9,72,000
    assert.equal(stDoc.buyerCommissionPaise, 1272000); // ₹12,720
    assert.equal(stDoc.combinedBuyerObligationPaise, 98472000); // ₹9,84,720
    assert.equal(stDoc.kakatiyaEarningsPaise, 1272000);
    assert.equal(stDoc.netPayableToFarmerPaise, 55600000); // Kakatiya net payout to farmer after ₹80k proposed recovery
    assert.equal(stDoc.expectedBuyerPaymentToFarmerPaise, 29600000); // Direct from Buyer B after ₹40k proposed recovery
    assert.equal(stDoc.proposedCreditRecoveryPaise, 12000000); // ₹80k + ₹40k proposed
    assert.equal(
      stDoc.netPayableToFarmerPaise + stDoc.expectedBuyerPaymentToFarmerPaise + stDoc.proposedCreditRecoveryPaise,
      stDoc.grossValuePaise // ZERO buyer commission or Kakatiya/Buyer expense deducted from farmer proceeds!
    );

    const allocA = stDoc.buyerAllocations.find((x: any) => x.allocationId === 'BAL-01');
    const allocB = stDoc.buyerAllocations.find((x: any) => x.allocationId === 'BAL-02');
    assert.equal(allocA.acceptedWeightKg, 1800);
    assert.equal(allocA.grossValuePaise, 63600000); // ₹6,36,000
    assert.equal(allocA.buyerCommissionPaise, 1272000); // ₹12,720
    assert.equal(allocA.totalBuyerObligationPaise, 64872000);
    assert.equal(allocB.acceptedWeightKg, 1200);
    assert.equal(allocB.grossValuePaise, 33600000); // ₹3,36,000
    assert.equal(allocB.buyerCommissionPaise, 0);
    assert.equal(allocB.totalBuyerObligationPaise, 33600000);

    // Ensure ZERO ledger entries created, farmer debt unchanged, culture STILL active despite Final Harvest!
    assert.equal(ledgerStore.length, 0);
    assert.equal(farmersStore[0].totalCreditPaise, 15000000);
    assert.equal(culturesStore[0].status, 'active');

    // Repeat approve returns existing settlement cleanly (idempotent)
    const reApprove = await reqApi('POST', `/api/harvests/operations/${harvestId}/approve`, ownerToken, {});
    assert.equal(reApprove.status, 200);
    assert.equal(settlementsStore.length, 2); // Legacy + this 1 new canonical settlement!

    // 9. Canonical Views Verification:
    // 9a. Farmer History: shows 2 records (1 legacy 500kg ₹1,25,000 + 1 multi-buyer 3000kg ₹9,72,000), NEVER double-counted!
    const farmerHistRes = await reqApi('GET', `/api/shop/farmers/${String(farmerId)}/harvests`, ownerToken);
    assert.equal(farmerHistRes.status, 200);
    assert.equal(farmerHistRes.json.records.length, 2);
    assert.equal(farmerHistRes.json.summary.totalConfirmedWeightKg, 3500);
    assert.equal(farmerHistRes.json.summary.approvedValuePaise, 109700000); // 125k + 972k

    // 9b. Culture History: 2 records, exact total weight 3500kg, approvedValuePaise ₹10,97,000, still active
    const cultureRes = await reqApi('GET', `/api/shop/cultures/${String(activeCultureId)}/details`, ownerToken);
    assert.equal(cultureRes.status, 200);
    assert.equal(cultureRes.json.harvests.records.length, 2);
    assert.equal(cultureRes.json.culture.status, 'active');
    assert.equal(cultureRes.json.harvests.summary.totalConfirmedWeightKg, 3500);
    assert.equal(cultureRes.json.harvests.summary.approvedValuePaise, 109700000);
    assert.equal(cultureRes.json.financialSummary.totalHarvestValuePaise, 109700000);

    // 9c. Registered Buyer A Profile History: MUST project ONLY Buyer A's 1,800 kg / ₹6,36,000 slice, NOT ₹9,72,000!
    const buyerAHistOwner = await reqApi('GET', `/api/shop/buyers/${String(buyerAId)}/harvests`, ownerToken);
    assert.equal(buyerAHistOwner.status, 200);
    assert.equal(buyerAHistOwner.json.items.length, 1);
    const buyerAItem = buyerAHistOwner.json.items[0];
    assert.equal(buyerAItem.acceptedWeightKg, 1800);
    assert.equal(buyerAItem.grossValuePaise, 63600000);
    assert.equal(buyerAItem.buyerCommissionPaise, 1272000);
    assert.equal(buyerAItem.totalBuyerObligationPaise, 64872000);
    assert.equal(buyerAItem.isMultiBuyerHarvest, true);
    assert.equal(buyerAItem.buyerAllocations.length, 1); // Buyer B NOT leaked!
    assert.equal(buyerAHistOwner.json.summary.totalConfirmedWeightKg, 1800);
    assert.equal(buyerAHistOwner.json.summary.approvedValuePaise, 63600000);

    // Non-financial role viewing Buyer A Profile History sees slice weights/values WITHOUT commission!
    const buyerAHistOps = await reqApi('GET', `/api/shop/buyers/${String(buyerAId)}/harvests`, opsToken);
    assert.equal(buyerAHistOps.status, 200);
    assert.equal(buyerAHistOps.json.items[0].acceptedWeightKg, 1800);
    assert.equal(buyerAHistOps.json.items[0].grossValuePaise, 63600000);
    assert.equal(buyerAHistOps.json.items[0].buyerCommissionPaise, undefined);
    assert.equal(buyerAHistOps.json.items[0].totalBuyerObligationPaise, undefined);

    // 9d. Historical 1-buyer compatibility: Legacy Buyer profile returns legacy settlement cleanly
    const legacyBuyerHist = await reqApi('GET', `/api/shop/buyers/${String(legacyBuyerId)}/harvests`, ownerToken);
    assert.equal(legacyBuyerHist.status, 200);
    assert.equal(legacyBuyerHist.json.items.length, 1);
    assert.equal(legacyBuyerHist.json.items[0].grossValuePaise, 12500000);

    // 9e. Settlements Buyer filter & Statement endpoint (Owner vs OpsAdmin redaction)
    const filteredSettlements = await reqApi('GET', `/api/harvests/settlements?buyerId=${String(buyerAId)}`, ownerToken);
    assert.equal(filteredSettlements.status, 200);
    assert.equal(filteredSettlements.json.length, 1);
    assert.equal(String(filteredSettlements.json[0]._id), String(stDoc._id));

    const stmtOwner = await reqApi('GET', `/api/harvests/settlements/${String(stDoc._id)}/statement`, ownerToken);
    assert.equal(stmtOwner.status, 200);
    assert.equal(stmtOwner.json.buyerAllocations.length, 2);
    assert.equal(stmtOwner.json.vehicleAllocations.length, 3);
    assert.equal(stmtOwner.json.financialSeparation.buyerCommissionPaise, 1272000);
    assert.equal(stmtOwner.json.financialSeparation.combinedBuyerObligationPaise, 98472000);

    const stmtOps = await reqApi('GET', `/api/harvests/settlements/${String(stDoc._id)}/statement`, opsToken);
    assert.equal(stmtOps.status, 200);
    assert.equal(stmtOps.json.financialSeparation.commissionRestricted, true);
    assert.equal(stmtOps.json.financialSeparation.combinedBuyerObligationPaise, undefined);
    assert.equal(stmtOps.json.buyerAllocations[0].commissionRestricted, true);
    assert.equal(stmtOps.json.buyerAllocations[0].buyerCommissionPaise, undefined);

    // Post-approval operational correction preserves financial confidentiality & updates multi-buyer weight/value cleanly
    const postCorr = await reqApi('POST', `/api/harvests/operations/${harvestId}/post-approval-correction`, ownerToken, {
      reason: 'Weight slip verification complete',
      completionNotes: 'Audited after weighbridge confirmation',
    });
    assert.equal(postCorr.status, 200, JSON.stringify(postCorr.json));
    assert.equal(postCorr.json.settlement?.postApprovalCorrections?.length, 1);
    assert.ok(
      postCorr.json.harvest?.statusHistory?.some((h: any) => h.action === 'POST_APPROVAL_CORRECTION')
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
