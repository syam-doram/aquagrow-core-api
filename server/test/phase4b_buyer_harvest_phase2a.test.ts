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
  for (const [key, expected] of Object.entries(filter)) {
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

test('Phase 2A Amendment: arrangement types, external buyers, optional buyer-paid commission, 3 payment arrangements, draft recalculation & confidentiality', async (t) => {
  process.env.NODE_ENV = 'test';

  // Schema checks for additive Phase 2A fields
  assert.equal(Boolean(HarvestSettlement.schema.path('harvestArrangementType')), true);
  assert.equal(Boolean(HarvestSettlement.schema.path('paymentArrangement')), true);
  assert.equal(Boolean(HarvestSettlement.schema.path('commissionApplicable')), true);
  assert.equal(Boolean(HarvestSettlement.schema.path('buyerCommissionPaise')), true);
  assert.equal(Boolean(HarvestSettlement.schema.path('totalBuyerObligationPaise')), true);
  assert.equal(Boolean(HarvestSettlement.schema.path('expectedBuyerPaymentToKakatiyaPaise')), true);
  assert.equal(Boolean(HarvestSettlement.schema.path('expectedBuyerPaymentToFarmerPaise')), true);
  assert.equal(Boolean(HarvestSettlement.schema.path('expectedKakatiyaPayoutToFarmerPaise')), true);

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

  t.mock.method(Buyer, 'find', (f: any = {}) =>
    wrapQuery(buyersStore.filter((b) => matchesFilter(b, f)))
  );
  t.mock.method(Buyer, 'findById', (id: any) => {
    const hit = buyersStore.find((b) => String(b._id) === String(id));
    return wrapQuery(hit ? attachSave(buyersStore, hit) : null);
  });
  t.mock.method(Buyer, 'create', async () => {
    throw new Error('Buyer Master records MUST NOT be auto-created by external buyer harvest flows');
  });

  t.mock.method(ShopFarmer, 'findById', (id: any) => {
    const hit = farmersStore.find((f) => String(f._id) === String(id));
    return wrapQuery(hit ? attachSave(farmersStore, hit) : null);
  });
  t.mock.method(ShopCulture, 'findById', (id: any) => {
    const hit = culturesStore.find((c) => String(c._id) === String(id));
    return wrapQuery(hit ? attachSave(culturesStore, hit) : null);
  });
  t.mock.method(Invoice, 'find', () => wrapQuery([]));
  t.mock.method(Payment, 'find', () => wrapQuery([]));
  t.mock.method(SaleReturn, 'find', () => wrapQuery([]));

  t.mock.method(LedgerEntry, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    ledgerStore.push(...deepClone(arr));
    return arr;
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
    wrapQuery(settlementsStore.filter((s) => matchesFilter(s, f)), populateResolver)
  );
  t.mock.method(HarvestSettlement, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const created = arr.map((d) => {
      const row = {
        ...deepClone(d),
        _id: new mongoose.Types.ObjectId(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      settlementsStore.push(row);
      return attachSave(settlementsStore, row);
    });
    return created;
  });

  t.mock.method(HarvestDraft, 'findById', (id: any) => {
    const hit = draftsStore.find((d) => String(d._id) === String(id));
    return wrapQuery(hit ? attachSave(draftsStore, hit) : null);
  });
  t.mock.method(HarvestDraft, 'create', async (doc: any) => {
    const row = {
      ...deepClone(doc),
      _id: new mongoose.Types.ObjectId(),
      createdAt: new Date().toISOString(),
    };
    draftsStore.push(row);
    return attachSave(draftsStore, row);
  });

  // Seed Registered Buyer, Farmer with ₹1,00,000 debt, Active Culture, and Settled Historical Doc
  const buyerRegId = new mongoose.Types.ObjectId();
  buyersStore.push({
    _id: buyerRegId,
    buyerCode: 'BUY-2026-0101',
    buyerName: 'Godavari Exports',
    companyName: 'Godavari Marine Pvt Ltd',
    mobileNumber: '9848011223',
    location: 'Bhimavaram',
    defaultCommissionPercent: 2.5,
    paymentDueDays: 10,
    isActive: true,
  });

  const farmerId = new mongoose.Types.ObjectId();
  farmersStore.push({
    _id: farmerId,
    name: 'K. Venkata Rao',
    farmerCode: 'FRM-0101',
    phoneNumber: '9848099887',
    village: 'Mogalthur',
    totalCreditPaise: 10000000, // ₹1,00,000 outstanding
    totalCredit: 100000,
  });

  const cultureId = new mongoose.Types.ObjectId();
  culturesStore.push({
    _id: cultureId,
    farmerId,
    cultureId: 'CUL-2026-0101',
    cropType: 'Vannamei',
    status: 'active',
  });

  const postedHistId = new mongoose.Types.ObjectId();
  settlementsStore.push({
    _id: postedHistId,
    settlementNumber: 'HARV-20260101-001',
    settlementType: 'partial',
    farmerId,
    farmerName: 'K. Venkata Rao',
    buyerName: 'Old Cash Buyer',
    weightKg: 100,
    ratePerKgPaise: 25000,
    grossValuePaise: 2500000,
    netProceedsAfterChargesPaise: 2500000,
    netPayableToFarmerPaise: 2500000,
    status: 'settled',
    createdBy: 'legacy_admin',
    createdAt: '2026-10-01T00:00:00.000Z',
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

  const ownerToken = signAccess({
    id: 'u_owner',
    email: 'owner@kakatiya.local',
    role: ROLES.OWNER,
    name: 'Shop Owner',
  });
  const salesAdminToken = signAccess({
    id: 'u_sales',
    email: 'sales@kakatiya.local',
    role: ROLES.SALES_ADMIN,
    name: 'Sales Coordinator',
  });
  const shopMgrToken = signAccess({
    id: 'u_mgr',
    email: 'mgr@kakatiya.local',
    role: ROLES.SHOP_MANAGER,
    name: 'Yard Manager',
  });

  async function apiCall(token: string, method: string, pathUrl: string, body?: any) {
    const res = await fetch(`${baseUrl}${pathUrl}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null };
  }

  // 1. §6 Exact Business Example: FARMER_ARRANGED + external buyer + zero commission + CREDIT_RECOVERY_ONLY (₹3,84,000 / ₹1,00,000 debt)
  const exampleRes = await apiCall(ownerToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(farmerId),
    cultureId: String(cultureId),
    settlementType: 'final',
    harvestArrangementType: 'FARMER_ARRANGED',
    paymentArrangement: 'CREDIT_RECOVERY_ONLY',
    externalBuyerName: 'Surya Aqua External',
    externalBuyerMobile: '9988776655',
    externalBuyerCompany: 'Surya Sea Foods',
    externalBuyerLocation: 'Narasapur',
    weightKg: 1000,
    ratePerKg: 384,
    proposedCreditRecovery: 100000,
    shopAuthorizedToHandleProceeds: true,
  });
  assert.equal(exampleRes.status, 201);
  assert.equal(exampleRes.data.harvestArrangementType, 'FARMER_ARRANGED');
  assert.equal(exampleRes.data.paymentArrangement, 'CREDIT_RECOVERY_ONLY');
  assert.equal(exampleRes.data.buyerSource, 'external_farmer_buyer');
  assert.equal(exampleRes.data.buyerId, undefined);
  assert.equal(exampleRes.data.commissionApplicable, false);
  assert.equal(exampleRes.data.appliedCommissionPercent, 0);
  assert.equal(exampleRes.data.grossValuePaise, 38400000);
  assert.equal(exampleRes.data.buyerCommissionPaise, 0);
  assert.equal(exampleRes.data.totalBuyerObligationPaise, 38400000);
  assert.equal(exampleRes.data.farmerCreditOutstandingPaise, 10000000);
  assert.equal(exampleRes.data.proposedCreditRecoveryPaise, 10000000);
  assert.equal(exampleRes.data.expectedBuyerPaymentToKakatiyaPaise, 10000000);
  assert.equal(exampleRes.data.expectedBuyerPaymentToFarmerPaise, 28400000);
  assert.equal(exampleRes.data.expectedKakatiyaPayoutToFarmerPaise, 0);
  assert.equal(buyersStore.length, 1);
  assert.equal(farmersStore[0].totalCreditPaise, 10000000);
  assert.equal(ledgerStore.length, 0);

  // 2. KAKATIYA_ARRANGED missing buyerId rejected, valid registered buyer adds 2.5% ON TOP of gross proceeds
  const kakatiyaNoBuyer = await apiCall(ownerToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(farmerId),
    cultureId: String(cultureId),
    harvestArrangementType: 'KAKATIYA_ARRANGED',
    weightKg: 500,
    ratePerKg: 200,
  });
  assert.equal(kakatiyaNoBuyer.status, 400);
  assert.equal(kakatiyaNoBuyer.data.code, 'BUYER_REQUIRED');

  const kakatiyaWithComm = await apiCall(ownerToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(farmerId),
    cultureId: String(cultureId),
    settlementType: 'partial',
    harvestArrangementType: 'KAKATIYA_ARRANGED',
    paymentArrangement: 'FULL_VIA_KAKATIYA',
    buyerId: String(buyerRegId),
    weightKg: 500,
    ratePerKg: 400, // ₹2,00,000 gross
    proposedCreditRecovery: 40000, // partial recovery approved
    shopAuthorizedToHandleProceeds: true,
  });
  assert.equal(kakatiyaWithComm.status, 201);
  assert.equal(kakatiyaWithComm.data.commissionApplicable, true);
  assert.equal(kakatiyaWithComm.data.appliedCommissionPercent, 2.5);
  assert.equal(kakatiyaWithComm.data.buyerCommissionPaise, 500000); // ₹5,000 paid additionally by buyer!
  assert.equal(kakatiyaWithComm.data.totalBuyerObligationPaise, 20500000); // ₹2,05,000
  assert.equal(kakatiyaWithComm.data.expectedBuyerPaymentToKakatiyaPaise, 20500000);
  assert.equal(kakatiyaWithComm.data.expectedBuyerPaymentToFarmerPaise, 0);
  assert.equal(kakatiyaWithComm.data.expectedKakatiyaPayoutToFarmerPaise, 16000000); // ₹2,00,000 - ₹40,000 = ₹1,60,000
  assert.equal(kakatiyaWithComm.data.netProceedsAfterChargesPaise, 20000000);

  // 3. Waiver of positive registered buyer commission requires Finance role & reason
  const waiveNoReason = await apiCall(ownerToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(farmerId),
    cultureId: String(cultureId),
    harvestArrangementType: 'KAKATIYA_ARRANGED',
    buyerId: String(buyerRegId),
    commissionApplicable: false,
    weightKg: 100,
    ratePerKg: 300,
  });
  assert.equal(waiveNoReason.status, 400);
  assert.equal(waiveNoReason.data.code, 'COMMISSION_OVERRIDE_REASON_REQUIRED');

  const waiveSuccess = await apiCall(ownerToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(farmerId),
    cultureId: String(cultureId),
    harvestArrangementType: 'KAKATIYA_ARRANGED',
    buyerId: String(buyerRegId),
    commissionApplicable: false,
    commissionOverrideReason: 'Goodwill waiver for high count',
    weightKg: 100,
    ratePerKg: 300,
  });
  assert.equal(waiveSuccess.status, 201);
  assert.equal(waiveSuccess.data.commissionApplicable, false);
  assert.equal(waiveSuccess.data.commissionWaived, true);
  assert.equal(waiveSuccess.data.buyerCommissionPaise, 0);
  assert.equal(waiveSuccess.data.totalBuyerObligationPaise, 3000000);

  // 4. FARMER_ARRANGED choosing Registered Buyer defaults to 0%, and Finance enabling commission requires NO override reason
  const farmerArrRegDefault = await apiCall(salesAdminToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(farmerId),
    cultureId: String(cultureId),
    harvestArrangementType: 'FARMER_ARRANGED',
    buyerId: String(buyerRegId),
    paymentArrangement: 'DIRECT_TO_FARMER',
    weightKg: 200,
    ratePerKg: 250,
  });
  assert.equal(farmerArrRegDefault.status, 201);
  assert.equal(farmerArrRegDefault.data.commissionRestricted, true);
  assert.equal(farmerArrRegDefault.data.buyerCommissionPaise, undefined);
  assert.equal(farmerArrRegDefault.data.totalBuyerObligationPaise, undefined);
  assert.equal(farmerArrRegDefault.data.expectedBuyerPaymentToKakatiyaPaise, undefined);
  assert.equal(farmerArrRegDefault.data.expectedBuyerPaymentToFarmerPaise, 5000000);
  const storedFarmerReg = settlementsStore.find((s) => String(s._id) === String(farmerArrRegDefault.data._id));
  assert.equal(storedFarmerReg.appliedCommissionPercent, 0);
  assert.equal(storedFarmerReg.buyerCommissionPaise, 0);

  const farmerArrAddComm = await apiCall(ownerToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(farmerId),
    cultureId: String(cultureId),
    harvestArrangementType: 'FARMER_ARRANGED',
    externalBuyerName: 'Vizag Direct Buyer',
    paymentArrangement: 'DIRECT_TO_FARMER',
    commissionApplicable: true,
    commissionPercent: 1.5, // No reason needed because 0% is original applicable default!
    weightKg: 200,
    ratePerKg: 500, // ₹1,00,000
  });
  assert.equal(farmerArrAddComm.status, 201);
  assert.equal(farmerArrAddComm.data.commissionApplicable, true);
  assert.equal(farmerArrAddComm.data.buyerCommissionPaise, 150000);
  assert.equal(farmerArrAddComm.data.totalBuyerObligationPaise, 10150000);
  assert.equal(farmerArrAddComm.data.expectedBuyerPaymentToKakatiyaPaise, 150000);
  assert.equal(farmerArrAddComm.data.expectedBuyerPaymentToFarmerPaise, 10000000);
  assert.equal(farmerArrAddComm.data.expectedKakatiyaPayoutToFarmerPaise, 0);

  const directConflict = await apiCall(ownerToken, 'POST', '/api/harvests/settlements', {
    farmerId: String(farmerId),
    cultureId: String(cultureId),
    harvestArrangementType: 'FARMER_ARRANGED',
    externalBuyerName: 'Direct Conflict Buyer',
    paymentArrangement: 'DIRECT_TO_FARMER',
    proposedCreditRecovery: 5000,
    weightKg: 100,
    ratePerKg: 300,
  });
  assert.equal(directConflict.status, 400);
  assert.equal(directConflict.data.code, 'DIRECT_PAYMENT_RECOVERY_CONFLICT');

  // 5. Safe recalculation of unposted Draft via PUT /settlements/:id; Historical settled record immutable
  const recalc = await apiCall(ownerToken, 'PUT', `/api/harvests/settlements/${exampleRes.data._id}`, {
    proposedCreditRecovery: 60000,
    weightKg: 1000,
    ratePerKg: 384,
  });
  assert.equal(recalc.status, 200);
  assert.equal(recalc.data.status, 'draft');
  assert.equal(recalc.data.proposedCreditRecoveryPaise, 6000000);
  assert.equal(recalc.data.expectedBuyerPaymentToKakatiyaPaise, 6000000);
  assert.equal(recalc.data.expectedBuyerPaymentToFarmerPaise, 32400000);
  assert.equal(farmersStore[0].totalCreditPaise, 10000000);
  assert.ok(auditStore.some((a) => a.action === 'HARVEST_DRAFT_RECALCULATE'));

  const histBlocked = await apiCall(ownerToken, 'PUT', `/api/harvests/settlements/${postedHistId}`, {
    weightKg: 120,
    ratePerKg: 300,
  });
  assert.equal(histBlocked.status, 409);
  assert.equal(histBlocked.data.code, 'DRAFT_ONLY_RECALCULATION');

  // 6. RBAC statement & filter checks
  const nonFinDetail = await apiCall(salesAdminToken, 'GET', `/api/harvests/settlements/${kakatiyaWithComm.data._id}`);
  assert.equal(nonFinDetail.status, 200);
  assert.equal(nonFinDetail.data.commissionRestricted, true);
  assert.equal(nonFinDetail.data.buyerCommissionPaise, undefined);
  assert.equal(nonFinDetail.data.totalBuyerObligationPaise, undefined);
  assert.equal(nonFinDetail.data.expectedBuyerPaymentToKakatiyaPaise, undefined);
  assert.equal(nonFinDetail.data.expectedKakatiyaPayoutToFarmerPaise, 16000000);

  const nonFinStmt = await apiCall(salesAdminToken, 'GET', `/api/harvests/settlements/${kakatiyaWithComm.data._id}/statement`);
  assert.equal(nonFinStmt.status, 200);
  assert.equal(nonFinStmt.data.financialSeparation.commissionRestricted, true);
  assert.equal(nonFinStmt.data.financialSeparation.totalBuyerObligationPaise, undefined);
  assert.equal(nonFinStmt.data.financialSeparation.expectedBuyerPaymentToKakatiyaPaise, undefined);

  const filteredFarmer = await apiCall(
    ownerToken,
    'GET',
    '/api/harvests/settlements?harvestArrangementType=FARMER_ARRANGED&paymentArrangement=CREDIT_RECOVERY_ONLY'
  );
  assert.equal(filteredFarmer.status, 200);
  assert.equal(filteredFarmer.data.length, 1);

  // 7. Staff Draft POST /api/harvests supports FARMER_ARRANGED external buyer without pondId & zero Buyer Master creation
  const staffExtDraft = await apiCall(shopMgrToken, 'POST', '/api/harvests', {
    farmerId: String(farmerId),
    cultureId: String(cultureId),
    harvestArrangementType: 'FARMER_ARRANGED',
    paymentArrangement: 'DIRECT_TO_FARMER',
    externalBuyerName: 'Field Boat Buyer',
    externalBuyerMobile: '9700112233',
    externalBuyerLocation: 'Antarvedi',
    settlementType: 'partial',
    weightKg: 140,
  });
  assert.equal(staffExtDraft.status, 201);
  assert.equal(staffExtDraft.data.buyerSource, 'external_farmer_buyer');
  assert.equal(staffExtDraft.data.externalBuyerName, 'Field Boat Buyer');
  assert.equal(staffExtDraft.data.pondId, undefined);
  assert.equal(buyersStore.length, 1);
});
