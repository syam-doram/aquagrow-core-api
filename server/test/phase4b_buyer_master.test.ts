import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import express from 'express';
import mongoose from 'mongoose';

import { Buyer } from '../models/buyer.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { ShopRole } from '../models/role.js';
import buyersRouter from '../routes/buyers.js';
import { AuditLog } from '../utils/auditLog.js';
import { signAccess } from '../utils/auth.js';

function deepClone<T>(v: T): T {
  if (v === null || v === undefined) return v;
  return JSON.parse(JSON.stringify(v));
}

function wrapQuery(val: any) {
  let skipCount = 0;
  let limitCount = Infinity;
  let sortSpec: Record<string, 1 | -1> | null = null;

  const evalVal = (asLean = false) => {
    let out = asLean ? deepClone(val) : Array.isArray(val) ? [...val] : val;
    if (Array.isArray(out)) {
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
    }
    return out;
  };

  const q: any = {
    select() { return q; },
    populate() { return q; },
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
  if (Array.isArray(filter.$and)) {
    if (!filter.$and.every((sub: any) => matchesFilter(doc, sub))) return false;
  }
  for (const [key, expected] of Object.entries(filter)) {
    if (key === '$or' || key === '$and') continue;
    const actual = doc?.[key];
    if (expected instanceof RegExp) {
      if (!expected.test(String(actual ?? ''))) return false;
      continue;
    }
    if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Date)) {
      if ('$ne' in expected && String(actual ?? '') === String((expected as any).$ne ?? '')) return false;
      if ('$regex' in expected) {
        const re = new RegExp(String((expected as any).$regex), String((expected as any).$options || ''));
        if (!re.test(String(actual ?? ''))) return false;
      }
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

test('Phase 1 Buyer Master: schema, code gen, validation, duplicate detection, search, pagination, status toggle, RBAC & finance confidentiality', async (t) => {
  process.env.NODE_ENV = 'test';

  // Ensure Buyer collection name & zero pond requirement
  assert.equal(Buyer.collection.collectionName, 'buyers');
  assert.equal(Boolean(Buyer.schema.path('pondId')), false);

  const buyersStore: any[] = [];
  const auditStore: any[] = [];
  let seqCounter = 0;

  t.mock.method(SequenceCounter, 'findOneAndUpdate', async () => ({ seq: ++seqCounter }));
  t.mock.method(SequenceCounter, 'updateOne', async () => ({ modifiedCount: 1 }));
  t.mock.method(ShopRole, 'findOne', () => wrapQuery(null));

  t.mock.method(AuditLog, 'create', async (doc: any) => {
    const arr = Array.isArray(doc) ? doc : [doc];
    const saved = arr.map((d) => ({
      _id: new mongoose.Types.ObjectId(),
      createdAt: new Date().toISOString(),
      ...deepClone(d),
    }));
    auditStore.push(...saved);
    return Array.isArray(doc) ? saved : saved[0];
  });
  t.mock.method(AuditLog, 'find', (filter: any = {}) =>
    wrapQuery(auditStore.filter((a) => matchesFilter(a, filter)))
  );

  t.mock.method(Buyer, 'find', (filter: any = {}) =>
    wrapQuery(buyersStore.filter((b) => matchesFilter(b, filter)).map((b) => attachSave(buyersStore, b)))
  );
  t.mock.method(Buyer, 'countDocuments', async (filter: any = {}) =>
    buyersStore.filter((b) => matchesFilter(b, filter)).length
  );
  t.mock.method(Buyer, 'findOne', (filter: any = {}) => {
    const hit = buyersStore.find((b) => matchesFilter(b, filter));
    return wrapQuery(hit ? attachSave(buyersStore, hit) : null);
  });
  t.mock.method(Buyer, 'findById', (id: any) => {
    const hit = buyersStore.find((b) => String(b._id) === String(id));
    return wrapQuery(hit ? attachSave(buyersStore, hit) : null);
  });
  t.mock.method(Buyer, 'create', async (doc: any) => {
    const now = new Date().toISOString();
    const obj = {
      _id: new mongoose.Types.ObjectId(),
      createdAt: now,
      updatedAt: now,
      ...deepClone(doc),
    };
    buyersStore.push(obj);
    return attachSave(buyersStore, obj);
  });
  t.mock.method(Buyer, 'findByIdAndUpdate', async (id: any, upd: any) => {
    const idx = buyersStore.findIndex((b) => String(b._id) === String(id));
    if (idx < 0) return null;
    const next = deepClone(buyersStore[idx]);
    if (upd.$set) Object.assign(next, deepClone(upd.$set));
    if (upd.$unset) {
      for (const k of Object.keys(upd.$unset)) delete next[k];
    }
    next.updatedAt = new Date().toISOString();
    buyersStore[idx] = next;
    return attachSave(buyersStore, next);
  });

  const app = express();
  app.use(express.json());
  app.use('/api/shop/buyers', buyersRouter);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as any;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  const ownerToken = signAccess({ sub: 'owner-1', id: 'owner-1', role: 'owner', tenantId: 'shop', userType: 'admin' });
  const financeToken = signAccess({ sub: 'fin-1', id: 'fin-1', role: 'finance_admin', tenantId: 'shop', userType: 'admin' });
  const salesAdminToken = signAccess({ sub: 'sales-1', id: 'sales-1', role: 'sales_admin', tenantId: 'shop', userType: 'admin' });
  const staffToken = signAccess({ sub: 'staff-1', id: 'staff-1', role: 'billing_staff', tenantId: 'shop', userType: 'staff' });
  const farmerToken = signAccess({ sub: 'farmer-1', id: 'farmer-1', role: 'farmer', userType: 'farmer' });

  async function callApi(token: string | null, method: string, reqPath: string, body?: any) {
    const res = await fetch(`${baseUrl}${reqPath}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  // 1. Validation: missing buyerName, invalid mobile, invalid commission, invalid IFSC, invalid GSTIN
  const badMobile = await callApi(ownerToken, 'POST', '/api/shop/buyers', {
    buyerName: 'Bad Phone Co',
    mobileNumber: '12345',
  });
  assert.equal(badMobile.status, 400);
  assert.equal(badMobile.data.code, 'INVALID_MOBILE_NUMBER');

  const badComm = await callApi(ownerToken, 'POST', '/api/shop/buyers', {
    buyerName: 'Bad Comm Co',
    mobileNumber: '9876543210',
    defaultCommissionPercent: 120,
  });
  assert.equal(badComm.status, 400);
  assert.equal(badComm.data.code, 'INVALID_COMMISSION_PERCENT');

  const badGstin = await callApi(ownerToken, 'POST', '/api/shop/buyers', {
    buyerName: 'Bad GST Co',
    mobileNumber: '9876543210',
    gstin: 'INVALID123',
  });
  assert.equal(badGstin.status, 400);
  assert.equal(badGstin.data.code, 'INVALID_GSTIN');

  const badIfsc = await callApi(ownerToken, 'POST', '/api/shop/buyers', {
    buyerName: 'Bad Bank Co',
    mobileNumber: '9876543210',
    bankDetails: { bankName: 'SBI', accountNumber: '12345678901', ifscCode: 'BAD' },
  });
  assert.equal(badIfsc.status, 400);
  assert.equal(badIfsc.data.code, 'INVALID_IFSC_CODE');

  // 2. Non-financial Admin (sales_admin) CANNOT configure commission/bank fields (403 BUYER_FINANCE_RESTRICTED)
  const deniedFinCreate = await callApi(salesAdminToken, 'POST', '/api/shop/buyers', {
    buyerName: 'Coastal Seafoods',
    mobileNumber: '9876543210',
    defaultCommissionPercent: 2.5,
  });
  assert.equal(deniedFinCreate.status, 403);
  assert.equal(deniedFinCreate.data.code, 'BUYER_FINANCE_RESTRICTED');

  // 3. Owner creates Buyer #1 with full profile + commission + paymentDueDays + bank + agreement ref
  const createB1 = await callApi(ownerToken, 'POST', '/api/shop/buyers', {
    buyerName: 'Sri Sai Marine Exports',
    companyName: 'Sri Sai Marine Pvt Ltd',
    mobileNumber: '9876543210',
    alternateMobileNumber: '9876543211',
    contactPerson: 'Suresh Kumar',
    location: 'Bhimavaram',
    officeAddress: 'JP Road, Bhimavaram',
    factoryAddress: 'Industrial Estate, Undi',
    gstin: '36ABCDE1234F1Z5',
    defaultCommissionPercent: 2.5,
    paymentDueDays: 15,
    bankDetails: {
      accountHolderName: 'Sri Sai Marine Pvt Ltd',
      bankName: 'State Bank of India',
      accountNumber: '123456789012',
      ifscCode: 'SBIN0001234',
    },
    agreementDocuments: [{ title: 'Vannamei 2026 MOU', documentNumber: 'MOU-2026-01' }],
    notes: 'Prefers 40-50 count',
  });
  assert.equal(createB1.status, 201);
  assert.match(createB1.data.buyerCode, /^BUY-\d{4}-0001$/);
  assert.equal(createB1.data.defaultCommissionPercent, 2.5);
  assert.equal(createB1.data.bankDetails.ifscCode, 'SBIN0001234');
  assert.equal(createB1.data.bankDetails.accountNumberMasked, '••••9012');

  const b1Id = createB1.data._id;

  // 4. Duplicate mobile & duplicate GSTIN & potential duplicate detection
  const dupMobile = await callApi(ownerToken, 'POST', '/api/shop/buyers', {
    buyerName: 'Other Buyer',
    mobileNumber: '+91 98765-43210',
  });
  assert.equal(dupMobile.status, 409);
  assert.equal(dupMobile.data.code, 'DUPLICATE_BUYER_MOBILE');

  const dupGstin = await callApi(ownerToken, 'POST', '/api/shop/buyers', {
    buyerName: 'Different Mobile Same GST',
    mobileNumber: '9123456789',
    gstin: '36ABCDE1234F1Z5',
  });
  assert.equal(dupGstin.status, 409);
  assert.equal(dupGstin.data.code, 'DUPLICATE_BUYER_GSTIN');

  const dupCheckLive = await callApi(
    ownerToken,
    'GET',
    '/api/shop/buyers/check-duplicates?buyerName=Sri+Sai+Marine+Exports&companyName=Sri+Sai+Marine+Pvt+Ltd&location=Bhimavaram'
  );
  assert.equal(dupCheckLive.status, 200);
  assert.equal(dupCheckLive.data.hasPotentialDuplicate, true);

  const potentialBlocked = await callApi(ownerToken, 'POST', '/api/shop/buyers', {
    buyerName: 'Sri Sai Marine Exports',
    companyName: 'Sri Sai Marine Pvt Ltd',
    mobileNumber: '9000011112',
    location: 'Bhimavaram',
  });
  assert.equal(potentialBlocked.status, 409);
  assert.equal(potentialBlocked.data.code, 'POTENTIAL_DUPLICATE_BUYER');

  // 5. Sales Admin creates Buyer #2 without finance fields & updates operational fields
  const createB2 = await callApi(salesAdminToken, 'POST', '/api/shop/buyers', {
    buyerName: 'Godavari Cold Storage',
    companyName: 'Godavari Seafoods',
    mobileNumber: '9000011122',
    location: 'Kakinada',
    officeAddress: 'Port Road, Kakinada',
  });
  assert.equal(createB2.status, 201);
  assert.match(createB2.data.buyerCode, /^BUY-\d{4}-0002$/);
  const b2Id = createB2.data._id;

  // Finance Admin updates commission & bank details on Buyer #2 via PATCH /:id/finance
  const finUpd = await callApi(financeToken, 'PATCH', `/api/shop/buyers/${b2Id}/finance`, {
    defaultCommissionPercent: 3.25,
    paymentDueDays: 21,
    bankDetails: {
      accountHolderName: 'Godavari Seafoods',
      bankName: 'HDFC Bank',
      accountNumber: '998877665544',
      ifscCode: 'HDFC0001234',
    },
    reason: 'Finance team onboarded commission & bank',
  });
  assert.equal(finUpd.status, 200);
  assert.equal(finUpd.data.defaultCommissionPercent, 3.25);
  assert.equal(finUpd.data.paymentDueDays, 21);

  // 6. Search, Filter, Pagination & KPI summary
  const searchRes = await callApi(ownerToken, 'GET', '/api/shop/buyers?q=Kakinada&page=1&limit=10');
  assert.equal(searchRes.status, 200);
  assert.equal(searchRes.data.items.length, 1);
  assert.equal(searchRes.data.items[0].buyerCode, createB2.data.buyerCode);
  assert.equal(searchRes.data.summary.totalBuyers, 2);
  assert.equal(searchRes.data.summary.activeBuyers, 2);
  assert.equal(searchRes.data.summary.inactiveBuyers, 0);

  const page1 = await callApi(ownerToken, 'GET', '/api/shop/buyers?page=1&limit=1');
  assert.equal(page1.data.items.length, 1);
  assert.equal(page1.data.totalPages, 2);

  // 7. Edit buyer preserves immutable buyerCode + records audit trail
  const codeMutAttempt = await callApi(salesAdminToken, 'PUT', `/api/shop/buyers/${b2Id}`, {
    buyerCode: 'BUY-9999-9999',
  });
  assert.equal(codeMutAttempt.status, 400);
  assert.equal(codeMutAttempt.data.code, 'BUYER_CODE_IMMUTABLE');

  const editB2 = await callApi(salesAdminToken, 'PUT', `/api/shop/buyers/${b2Id}`, {
    contactPerson: 'Ramesh Babu',
    location: 'Amalapuram',
    reason: 'Corrected procurement location',
  });
  assert.equal(editB2.status, 200);
  assert.equal(editB2.data.contactPerson, 'Ramesh Babu');
  assert.equal(editB2.data.financeRestricted, true);
  assert.equal(editB2.data.defaultCommissionPercent, undefined);
  assert.equal(editB2.data.bankDetails, undefined);

  // 8. Activate / Deactivate buyer & verify hard-delete forbidden
  const hardDel = await callApi(ownerToken, 'DELETE', `/api/shop/buyers/${b2Id}`);
  assert.equal(hardDel.status, 405);
  assert.equal(hardDel.data.code, 'BUYER_HARD_DELETE_FORBIDDEN');

  const deact = await callApi(salesAdminToken, 'PATCH', `/api/shop/buyers/${b2Id}/status`, {
    isActive: false,
    reason: 'Off-season pause',
  });
  assert.equal(deact.status, 200);
  assert.equal(deact.data.isActive, false);

  const listAfterDeact = await callApi(ownerToken, 'GET', '/api/shop/buyers?isActive=false');
  assert.equal(listAfterDeact.data.items.length, 1);
  assert.equal(listAfterDeact.data.summary.activeBuyers, 1);
  assert.equal(listAfterDeact.data.summary.inactiveBuyers, 1);

  const react = await callApi(salesAdminToken, 'PATCH', `/api/shop/buyers/${b2Id}/status`, {
    isActive: true,
  });
  assert.equal(react.status, 200);
  assert.equal(react.data.isActive, true);

  // 9. API-level Confidentiality & RBAC enforcement
  // 9a. Billing Staff can view permitted operational info ONLY — zero bank details, commission, GSTIN, notes
  const staffList = await callApi(staffToken, 'GET', '/api/shop/buyers');
  assert.equal(staffList.status, 200);
  assert.equal(staffList.data.items.length, 2);
  const staffPayloadText = JSON.stringify(staffList.data);
  assert.equal(staffPayloadText.includes('SBIN0001234'), false);
  assert.equal(staffPayloadText.includes('123456789012'), false);
  assert.equal(staffPayloadText.includes('998877665544'), false);
  assert.equal(staffList.data.items[0].defaultCommissionPercent, undefined);
  assert.equal(staffList.data.items[0].paymentDueDays, undefined);
  assert.equal(staffList.data.items[0].bankDetails, undefined);
  assert.equal(staffList.data.items[0].gstin, undefined);

  const staffDetail = await callApi(staffToken, 'GET', `/api/shop/buyers/${b1Id}`);
  assert.equal(staffDetail.status, 200);
  assert.equal(staffDetail.data.buyerName, 'Sri Sai Marine Exports');
  assert.equal(staffDetail.data.bankDetails, undefined);
  assert.equal(staffDetail.data.defaultCommissionPercent, undefined);

  // Staff cannot write or read audit logs
  assert.equal((await callApi(staffToken, 'POST', '/api/shop/buyers', { buyerName: 'X', mobileNumber: '9888877777' })).status, 403);
  assert.equal((await callApi(staffToken, 'PUT', `/api/shop/buyers/${b1Id}`, { buyerName: 'Hacked' })).status, 403);
  assert.equal((await callApi(staffToken, 'PATCH', `/api/shop/buyers/${b1Id}/status`, { isActive: false })).status, 403);
  assert.equal((await callApi(staffToken, 'PATCH', `/api/shop/buyers/${b1Id}/finance`, { defaultCommissionPercent: 5 })).status, 403);
  assert.equal((await callApi(staffToken, 'GET', `/api/shop/buyers/${b1Id}/audit-history`)).status, 403);

  // Non-financial Admin (sales_admin) sees redacted financial audit snapshots, while Finance Admin sees full audit
  const salesAudit = await callApi(salesAdminToken, 'GET', `/api/shop/buyers/${b2Id}/audit-history`);
  assert.equal(salesAudit.status, 200);
  assert.ok(salesAudit.data.logs.length >= 3);
  const salesAuditStr = JSON.stringify(salesAudit.data);
  assert.equal(salesAuditStr.includes('998877665544'), false);
  assert.equal(salesAuditStr.includes('HDFC0001234'), false);
  assert.match(salesAuditStr, /REDACTED_FINANCIAL/);

  const financeAudit = await callApi(financeToken, 'GET', `/api/shop/buyers/${b2Id}/audit-history`);
  assert.equal(financeAudit.status, 200);
  assert.ok(JSON.stringify(financeAudit.data).includes('HDFC0001234'));

  // External mobile token strictly blocked
  assert.equal((await callApi(farmerToken, 'GET', '/api/shop/buyers')).status, 403);

  // 10. Phase A regression: Staff users with branch tenantId (e.g. "Juvvaladinne") can list active canonical "shop" buyers without leaking confidential finance fields
  const branchManagerToken = signAccess({
    sub: 'mgr-1',
    id: 'mgr-1',
    role: 'shop_manager',
    tenantId: 'Juvvaladinne',
    userType: 'staff',
  });
  const branchStockToken = signAccess({
    sub: 'stk-1',
    id: 'stk-1',
    role: 'stock_staff',
    tenantId: 'Juvvaladinne',
    userType: 'staff',
  });

  await callApi(salesAdminToken, 'PATCH', `/api/shop/buyers/${b2Id}/status`, {
    isActive: false,
    reason: 'Seasonal check for isActive=true filter',
  });

  for (const branchTok of [branchManagerToken, branchStockToken]) {
    const branchActiveList = await callApi(branchTok, 'GET', '/api/shop/buyers?isActive=true&limit=200');
    assert.equal(branchActiveList.status, 200);
    assert.equal(branchActiveList.data.items.length, 1);
    assert.equal(branchActiveList.data.items[0].buyerName, 'Sri Sai Marine Exports');
    assert.equal(branchActiveList.data.items[0].isActive, true);
    assert.equal(branchActiveList.data.summary.totalBuyers, 2);
    assert.equal(branchActiveList.data.summary.activeBuyers, 1);
    assert.equal(branchActiveList.data.summary.inactiveBuyers, 1);
    assert.equal(branchActiveList.data.items[0].financeRestricted, true);
    assert.equal(branchActiveList.data.items[0].defaultCommissionPercent, undefined);
    assert.equal(branchActiveList.data.items[0].paymentDueDays, undefined);
    assert.equal(branchActiveList.data.items[0].bankDetails, undefined);
    assert.equal(branchActiveList.data.items[0].gstin, undefined);
  }

  // Branch admin duplicate check still catches canonical "shop" buyer phone
  const branchSalesAdminToken = signAccess({
    sub: 'sales-juv-1',
    id: 'sales-juv-1',
    role: 'sales_admin',
    tenantId: 'Juvvaladinne',
    userType: 'admin',
  });
  const branchDupRes = await callApi(branchSalesAdminToken, 'GET', '/api/shop/buyers/check-duplicates?mobileNumber=9876543210');
  assert.equal(branchDupRes.status, 200);
  assert.equal(branchDupRes.data.hasHardConflict, true);
});
