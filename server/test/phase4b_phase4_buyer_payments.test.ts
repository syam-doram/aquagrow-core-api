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
import { invalidateRolePermissionCache } from '../middleware/auth.js';
import { AdminUser as StaffUser } from '../models/adminUser.js';
import { Buyer } from '../models/buyer.js';
import { BuyerPayment } from '../models/buyerPayment.js';
import { ShopCulture } from '../models/culture.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { ShopRole } from '../models/role.js';
import { SaleReturn } from '../models/saleReturn.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import buyerPaymentsRouter from '../routes/buyerPayments.js';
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
  if (Array.isArray(filter.$and)) {
    if (!filter.$and.every((sub: any) => matchesFilter(doc, sub))) return false;
  }
  for (const [key, expected] of Object.entries(filter)) {
    if (key === '$or' || key === '$and') continue;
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
      if ('$gt' in expected) {
        if (!(Number(actual ?? 0) > Number((expected as any).$gt))) return false;
      }
      if ('$gte' in expected) {
        const aVal = actual instanceof Date ? actual.getTime() : new Date(actual).getTime();
        const eVal = (expected as any).$gte instanceof Date ? (expected as any).$gte.getTime() : new Date((expected as any).$gte).getTime();
        if (!(aVal >= eVal)) return false;
      }
      if ('$lte' in expected) {
        const aVal = actual instanceof Date ? actual.getTime() : new Date(actual).getTime();
        const eVal = (expected as any).$lte instanceof Date ? (expected as any).$lte.getTime() : new Date((expected as any).$lte).getTime();
        if (!(aVal <= eVal)) return false;
      }
      if ('$gt' in expected || '$gte' in expected || '$lte' in expected) continue;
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

test('Phase 4 Buyer Payment Management, Verification Workflow, Allocations, Cheque Clearance, Due Dates, Reversal & Boundaries', async (t) => {
  process.env.NODE_ENV = 'test';
  invalidateRolePermissionCache();

  // 1. Verify schema additive structures
  assert.equal(Boolean(BuyerPayment.schema.path('paymentReference')), true);
  assert.equal(Boolean(BuyerPayment.schema.path('receivingParty')), true);
  assert.equal(Boolean(BuyerPayment.schema.path('verificationStatus')), true);
  assert.equal(Boolean(BuyerPayment.schema.path('chequeClearanceStatus')), true);
  assert.equal(Boolean(BuyerPayment.schema.path('proofEvidence.proofType')), true);
  assert.equal(Boolean(BuyerPayment.schema.path('allocations')), true);
  assert.equal(Boolean(BuyerPayment.schema.path('reversalEntryRef')), true);
  assert.equal(Boolean(HarvestSettlement.schema.path('buyerPaymentStatus')), true);
  assert.equal(Boolean(HarvestSettlement.schema.path('verifiedRecoveryEarmarkedPaise')), true);
  assert.equal(Boolean(HarvestDraft.schema.path('buyerPaymentStatus')), true);

  const farmersStore: any[] = [];
  const culturesStore: any[] = [];
  const buyersStore: any[] = [];
  const settlementsStore: any[] = [];
  const draftsStore: any[] = [];
  const buyerPaymentsStore: any[] = [];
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
  t.mock.method(ShopRole, 'findOne', (f: any = {}) => {
    const hit = rolesStore.find((r) => matchesFilter(r, f));
    return wrapQuery(hit ? deepClone(hit) : null);
  });
  t.mock.method(ShopRole, 'findById', (id: any) => {
    const hit = rolesStore.find((r) => String(r._id) === String(id));
    return wrapQuery(hit ? attachSave(rolesStore, hit) : null);
  });
  t.mock.method(ShopRole, 'find', (f: any = {}) =>
    wrapQuery(rolesStore.filter((r) => matchesFilter(r, f)))
  );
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
    wrapQuery(settlementsStore.filter((s) => matchesFilter(s, f)).map((s) => attachSave(settlementsStore, s)), populateResolver)
  );
  t.mock.method(HarvestSettlement, 'findById', (id: any) => {
    const hit = settlementsStore.find((s) => String(s._id) === String(id));
    return wrapQuery(hit ? attachSave(settlementsStore, hit) : null, populateResolver);
  });
  t.mock.method(HarvestSettlement, 'findOne', (f: any = {}) => {
    const hit = settlementsStore.find((s) => matchesFilter(s, f));
    return wrapQuery(hit ? attachSave(settlementsStore, hit) : null, populateResolver);
  });
  t.mock.method(HarvestDraft, 'find', (f: any = {}) =>
    wrapQuery(draftsStore.filter((d) => matchesFilter(d, f)).map((d) => attachSave(draftsStore, d)), populateResolver)
  );
  t.mock.method(HarvestDraft, 'findById', (id: any) => {
    const hit = draftsStore.find((d) => String(d._id) === String(id));
    return wrapQuery(hit ? attachSave(draftsStore, hit) : null, populateResolver);
  });
  t.mock.method(HarvestDraft, 'findOne', (f: any = {}) => {
    const hit = draftsStore.find((d) => matchesFilter(d, f));
    return wrapQuery(hit ? attachSave(draftsStore, hit) : null, populateResolver);
  });
  t.mock.method(BuyerPayment, 'find', (f: any = {}) =>
    wrapQuery(
      buyerPaymentsStore.filter((p) => matchesFilter(p, f)).map((p) => attachSave(buyerPaymentsStore, p)),
      populateResolver
    )
  );
  t.mock.method(BuyerPayment, 'findOne', (f: any = {}) => {
    const hit = buyerPaymentsStore.find((p) => matchesFilter(p, f));
    return wrapQuery(hit ? attachSave(buyerPaymentsStore, hit) : null, populateResolver);
  });
  t.mock.method(BuyerPayment, 'findById', (id: any) => {
    const hit = buyerPaymentsStore.find((p) => String(p._id) === String(id));
    return wrapQuery(hit ? attachSave(buyerPaymentsStore, hit) : null, populateResolver);
  });
  t.mock.method(BuyerPayment, 'create', async (input: any) => {
    const rows = Array.isArray(input) ? input : [input];
    const saved = rows.map((r) => {
      const doc = {
        ...deepClone(r),
        _id: new mongoose.Types.ObjectId(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      buyerPaymentsStore.push(deepClone(doc));
      return attachSave(buyerPaymentsStore, doc);
    });
    return Array.isArray(input) ? saved : saved[0];
  });

  // Seed identities & baseline farmer/culture/buyer/harvest data
  const ownerId = new mongoose.Types.ObjectId();
  const opsAdminId = new mongoose.Types.ObjectId();
  const staffId = new mongoose.Types.ObjectId();
  const farmerId = new mongoose.Types.ObjectId();
  const cultureActiveId = new mongoose.Types.ObjectId();
  const cultureCompletedId = new mongoose.Types.ObjectId();
  const buyerAId = new mongoose.Types.ObjectId();

  adminStore.push(
    { _id: ownerId, name: 'Shop Owner', role: 'owner', isActive: true, email: 'owner@erp.local' },
    { _id: opsAdminId, name: 'Ops Admin', role: 'operations_admin', isActive: true, email: 'ops@erp.local' }
  );
  staffStore.push({ _id: staffId, name: 'Field Staff', role: 'billing_staff', active: true, tenantId: 'shop' });
  const staffRoleId = new mongoose.Types.ObjectId();
  rolesStore.push({
    _id: staffRoleId,
    roleKey: 'billing_staff',
    isActive: true,
    permissions: ['buyer_payments:view', 'buyer_payments:create', 'harvests:view', 'farmers:view', 'buyers:view'],
  });

  farmersStore.push({
    _id: farmerId,
    farmerCode: 'F-P4-01',
    name: 'Narayana Rao',
    phoneNumber: '9848011223',
    village: 'Bhimavaram',
    status: 'active',
    totalCreditPaise: 20000000, // ₹2,00,000 initial credit outstanding
  });
  culturesStore.push(
    {
      _id: cultureActiveId,
      farmerId,
      cultureId: 'CUL-P4-ACT',
      cropType: 'Vannamei',
      status: 'active',
      startDate: '2026-10-01T00:00:00.000Z',
    },
    {
      _id: cultureCompletedId,
      farmerId,
      cultureId: 'CUL-P4-DONE',
      cropType: 'Vannamei',
      status: 'completed',
      startDate: '2026-07-01T00:00:00.000Z',
      actualCompletionDate: '2026-09-20T00:00:00.000Z',
    }
  );
  buyersStore.push({
    _id: buyerAId,
    buyerCode: 'BUY-P4-001',
    buyerName: 'Godavari Marine Exports',
    companyName: 'Godavari Seafoods Pvt Ltd',
    mobileNumber: '9988776655',
    location: 'Bhimavaram',
    defaultCommissionPercent: 2,
    paymentDueDays: 7,
    bankDetails: {
      accountHolderName: 'Godavari Marine Exports',
      bankName: 'SBI',
      accountNumber: '123456789012',
      ifscCode: 'SBIN0001234',
    },
    isActive: true,
  });

  const harvestId1 = new mongoose.Types.ObjectId();
  const harvestId2Overdue = new mongoose.Types.ObjectId();
  const harvestId3Completed = new mongoose.Types.ObjectId();
  const harvestId4Legacy = new mongoose.Types.ObjectId();

  const pastDue = new Date(Date.now() - 5 * 86_400_000).toISOString(); // 5 days overdue
  const futureDue = new Date(Date.now() + 7 * 86_400_000).toISOString();

  // Section 14 canonical multi-buyer harvest: Buyer A (₹636k + ₹12,720 comm = ₹648,720) & Buyer B External (₹336k: ₹40k recov + ₹296k direct)
  settlementsStore.push(
    {
      _id: harvestId1,
      settlementNumber: 'HARV-SEC14-01',
      harvestReference: 'HARV-SEC14-01',
      farmerId,
      farmerName: 'Narayana Rao',
      cultureId: cultureActiveId,
      harvestType: 'PARCEL_HARVEST',
      harvestDate: '2026-12-10T00:00:00.000Z',
      status: 'approved',
      operationalStatus: 'APPROVED',
      totalWeightKg: 3000,
      grossValuePaise: 97200000,
      buyerCommissionPaise: 1272000,
      combinedBuyerObligationPaise: 98472000,
      proposedCreditRecoveryPaise: 14000000,
      expectedBuyerPaymentToKakatiyaPaise: 68872000,
      expectedBuyerPaymentToFarmerPaise: 29600000,
      buyerPaymentStatus: 'UNPAID',
      paymentDueDate: futureDue,
      buyerAllocations: [
        {
          allocationId: 'BA-01',
          arrangementType: 'KAKATIYA_ARRANGED',
          buyerSource: 'registered_master',
          buyerId: buyerAId,
          buyerCodeSnapshot: 'BUY-P4-001',
          buyerName: 'Godavari Marine Exports',
          buyerPhone: '9988776655',
          appliedCommissionPercent: 2,
          commissionApplicable: true,
          paymentDueDaysSnapshot: 7,
          dueDate: futureDue,
          acceptedWeightKg: 1800,
          grossValuePaise: 63600000, // ₹6,36,000
          buyerCommissionPaise: 1272000, // ₹12,720
          totalBuyerObligationPaise: 64872000, // ₹6,48,720
          paymentArrangement: 'FULL_VIA_KAKATIYA',
          proposedCreditRecoveryPaise: 10000000, // ₹1,00,000
          expectedBuyerPaymentToKakatiyaPaise: 64872000, // ₹6,48,720
          expectedBuyerPaymentToFarmerPaise: 0,
          buyerPaymentStatus: 'UNPAID',
        },
        {
          allocationId: 'BA-02',
          arrangementType: 'FARMER_ARRANGED',
          buyerSource: 'external_farmer_buyer',
          externalBuyerName: 'Ramesh Traders',
          externalBuyerMobile: '9111122222',
          buyerName: 'Ramesh Traders',
          buyerPhone: '9111122222',
          appliedCommissionPercent: 0,
          commissionApplicable: false,
          dueDate: futureDue,
          acceptedWeightKg: 1200,
          grossValuePaise: 33600000, // ₹3,36,000
          buyerCommissionPaise: 0,
          totalBuyerObligationPaise: 33600000,
          paymentArrangement: 'CREDIT_RECOVERY_ONLY',
          proposedCreditRecoveryPaise: 4000000, // ₹40,000
          expectedBuyerPaymentToKakatiyaPaise: 4000000,
          expectedBuyerPaymentToFarmerPaise: 29600000, // ₹2,96,000 direct to farmer
          buyerPaymentStatus: 'UNPAID',
        },
      ],
    },
    // Harvest 2: Overdue invoice to Buyer A + unallocated balance test target
    {
      _id: harvestId2Overdue,
      settlementNumber: 'HARV-OVR-02',
      harvestReference: 'HARV-OVR-02',
      farmerId,
      farmerName: 'Narayana Rao',
      cultureId: cultureActiveId,
      harvestType: 'PARCEL_HARVEST',
      harvestDate: '2026-12-01T00:00:00.000Z',
      status: 'approved',
      operationalStatus: 'APPROVED',
      totalWeightKg: 500,
      grossValuePaise: 10000000,
      buyerCommissionPaise: 200000,
      combinedBuyerObligationPaise: 10200000,
      expectedBuyerPaymentToKakatiyaPaise: 10200000,
      expectedBuyerPaymentToFarmerPaise: 0,
      buyerPaymentStatus: 'UNPAID',
      paymentDueDate: pastDue,
      buyerAllocations: [
        {
          allocationId: 'BA-01',
          arrangementType: 'KAKATIYA_ARRANGED',
          buyerSource: 'registered_master',
          buyerId: buyerAId,
          buyerCodeSnapshot: 'BUY-P4-001',
          buyerName: 'Godavari Marine Exports',
          appliedCommissionPercent: 2,
          commissionApplicable: true,
          paymentDueDaysSnapshot: 7,
          dueDate: pastDue,
          acceptedWeightKg: 500,
          grossValuePaise: 10000000, // ₹1,00,000
          buyerCommissionPaise: 200000, // ₹2,000
          totalBuyerObligationPaise: 10200000,
          paymentArrangement: 'FULL_VIA_KAKATIYA',
          proposedCreditRecoveryPaise: 0,
          expectedBuyerPaymentToKakatiyaPaise: 10200000,
          expectedBuyerPaymentToFarmerPaise: 0,
          buyerPaymentStatus: 'UNPAID',
        },
      ],
    },
    // Harvest 3: On completed culture (still allows buyer payment collection)
    {
      _id: harvestId3Completed,
      settlementNumber: 'HARV-COMP-03',
      harvestReference: 'HARV-COMP-03',
      farmerId,
      farmerName: 'Narayana Rao',
      cultureId: cultureCompletedId,
      harvestType: 'FINAL_HARVEST',
      harvestDate: '2026-09-18T00:00:00.000Z',
      status: 'approved',
      operationalStatus: 'APPROVED',
      totalWeightKg: 1000,
      grossValuePaise: 20000000,
      buyerCommissionPaise: 400000,
      combinedBuyerObligationPaise: 20400000,
      expectedBuyerPaymentToKakatiyaPaise: 20400000,
      expectedBuyerPaymentToFarmerPaise: 0,
      buyerPaymentStatus: 'UNPAID',
      paymentDueDate: pastDue,
      buyerAllocations: [
        {
          allocationId: 'BA-01',
          arrangementType: 'KAKATIYA_ARRANGED',
          buyerSource: 'registered_master',
          buyerId: buyerAId,
          buyerCodeSnapshot: 'BUY-P4-001',
          buyerName: 'Godavari Marine Exports',
          appliedCommissionPercent: 2,
          commissionApplicable: true,
          paymentDueDaysSnapshot: 7,
          dueDate: pastDue,
          acceptedWeightKg: 1000,
          grossValuePaise: 20000000, // ₹2,00,000
          buyerCommissionPaise: 400000,
          totalBuyerObligationPaise: 20400000,
          paymentArrangement: 'FULL_VIA_KAKATIYA',
          proposedCreditRecoveryPaise: 0,
          expectedBuyerPaymentToKakatiyaPaise: 20400000,
          expectedBuyerPaymentToFarmerPaise: 0,
          buyerPaymentStatus: 'UNPAID',
        },
      ],
    },
    // Harvest 4: Historical single-buyer settlement (NO buyerAllocations array)
    {
      _id: harvestId4Legacy,
      settlementNumber: 'HARV-LEG-04',
      harvestReference: 'HARV-LEG-04',
      farmerId,
      farmerName: 'Narayana Rao',
      cultureId: cultureActiveId,
      harvestType: 'PARCEL_HARVEST',
      harvestDate: '2026-11-20T00:00:00.000Z',
      status: 'approved',
      operationalStatus: 'APPROVED',
      arrangementType: 'KAKATIYA_ARRANGED',
      buyerId: buyerAId,
      buyerCodeSnapshot: 'BUY-P4-001',
      buyerName: 'Godavari Marine Exports',
      buyerPhone: '9988776655',
      totalWeightKg: 250,
      grossValuePaise: 5000000, // ₹50,000
      buyerCommissionPaise: 0,
      combinedBuyerObligationPaise: 5000000,
      paymentArrangement: 'FULL_VIA_KAKATIYA',
      proposedCreditRecoveryPaise: 0,
      expectedBuyerPaymentToKakatiyaPaise: 5000000,
      expectedBuyerPaymentToFarmerPaise: 0,
    }
  );

  const app = express();
  app.use(express.json());
  app.use('/api/shop/buyer-payments', buyerPaymentsRouter);
  app.use('/api/shop/buyers', buyersRouter);
  app.use('/api/shop/farmers', shopFarmersRouter);
  app.use('/api/shop/cultures', shopCulturesRouter);
  app.use('/api/shop/harvests', harvestsRouter);
  app.use('/api/shop/roles', rolesRouter);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  t.after(() => server.close());
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const ownerToken = signAccess({ id: String(ownerId), role: 'owner', col: 'admin' });
  const opsToken = signAccess({ id: String(opsAdminId), role: 'operations_admin', col: 'admin' });
  const staffToken = signAccess({ id: String(staffId), role: 'billing_staff', col: 'staff' });

  const reqApi = async (method: string, path: string, token: string, body?: any) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json };
  };

  // ── Test 1: Role Escalation Guard ───────────────────────────────────────────
  const escalateRes = await reqApi('PUT', `/api/shop/roles/${staffRoleId}`, ownerToken, {
    permissions: ['buyer_payments:view', 'buyer_payments:create', 'buyer_payments:verify'],
  });
  assert.equal(escalateRes.status, 403, 'Staff role must be blocked from receiving buyer_payments:verify');

  // ── Test 2: Section 14 Step A — Staff records ₹4,00,000 for Buyer A ────────
  const p1Create = await reqApi('POST', '/api/shop/buyer-payments', staffToken, {
    buyerId: String(buyerAId),
    payerAccountRef: '98765432109876',
    receivingParty: 'KAKATIYA',
    receivingAccountRef: 'KAKATIYA-SBI-001',
    amount: 400000,
    method: 'UPI',
    utrReference: 'UTR-BUYERA-400K',
    proofEvidence: { proofType: 'SCREENSHOT', proofRef: 'wa_img_400k.jpg', bankEntryConfirmed: true },
    requestedAllocations: [
      {
        harvestSettlementId: String(harvestId1),
        buyerAllocationId: 'BA-01',
        purpose: 'HARVEST_PROCEEDS',
        allocatedAmount: 400000,
      },
    ],
    idempotencyKey: 'idem-buyera-400k',
  });
  assert.equal(p1Create.status, 201);
  assert.equal(p1Create.json.payment.verificationStatus, 'PENDING_VERIFICATION');
  assert.equal(p1Create.json.payment.amountPaise, 40000000);
  assert.equal(p1Create.json.payment.commissionRestricted, true);
  assert.equal(p1Create.json.payment.payerAccountRef, undefined, 'Staff must not see masked payer bank account ref');
  assert.equal(p1Create.json.payment.receivingAccountRef, undefined);
  assert.match(p1Create.json.payment.paymentReference, /^BPAY-/);
  const p1Id = p1Create.json.payment._id;

  // Idempotent retry returns same payment
  const p1Replay = await reqApi('POST', '/api/shop/buyer-payments', staffToken, {
    buyerId: String(buyerAId),
    receivingParty: 'KAKATIYA',
    amount: 400000,
    method: 'UPI',
    utrReference: 'UTR-BUYERA-400K',
    idempotencyKey: 'idem-buyera-400k',
  });
  assert.equal(p1Replay.status, 200);
  assert.equal(p1Replay.json._idempotent, true);
  assert.equal(p1Replay.json.payment._id, p1Id);

  // Duplicate UTR rejected
  const p1DupUtr = await reqApi('POST', '/api/shop/buyer-payments', staffToken, {
    buyerId: String(buyerAId),
    receivingParty: 'KAKATIYA',
    amount: 50000,
    method: 'UPI',
    utrReference: 'UTR-BUYERA-400K',
    idempotencyKey: 'idem-diff',
  });
  assert.equal(p1DupUtr.status, 409);
  assert.equal(p1DupUtr.json.code, 'DUPLICATE_UTR');

  // Harvest remains UNPAID until Admin verifies
  assert.equal(settlementsStore.find((s) => String(s._id) === String(harvestId1)).buyerPaymentStatus, 'UNPAID');
  assert.equal(settlementsStore.find((s) => String(s._id) === String(harvestId1)).buyerAllocations[0].pendingVerificationPaise, 40000000);

  // ── Test 3: RBAC & Evidence Verification Gate ───────────────────────────────
  // Staff cannot verify, reject, allocate, or reverse
  for (const [ep, body] of [
    [`/api/shop/buyer-payments/${p1Id}/verify`, { proofEvidence: { proofType: 'BANK_STATEMENT', bankEntryConfirmed: true } }],
    [`/api/shop/buyer-payments/${p1Id}/reject`, { reason: 'Not authorized' }],
    [`/api/shop/buyer-payments/${p1Id}/allocate`, { allocations: [] }],
    [`/api/shop/buyer-payments/${p1Id}/reverse`, { reason: 'Test reversal' }],
  ] as const) {
    const r = await reqApi('POST', ep, staffToken, body);
    assert.equal(r.status, 403, `Staff must receive 403 on ${ep}`);
  }
  // Operations Admin lacks financial access -> 403 on verify
  const opsVerify = await reqApi('POST', `/api/shop/buyer-payments/${p1Id}/verify`, opsToken, {
    proofEvidence: { proofType: 'BANK_STATEMENT', bankEntryConfirmed: true },
  });
  assert.equal(opsVerify.status, 403);

  // Owner cannot verify with bare screenshot alone (`bankEntryConfirmed: false`)
  const bareVerify = await reqApi('POST', `/api/shop/buyer-payments/${p1Id}/verify`, ownerToken, {
    proofEvidence: { proofType: 'SCREENSHOT', bankEntryConfirmed: false },
  });
  assert.equal(bareVerify.status, 400);
  assert.equal(bareVerify.json.code, 'VERIFICATION_EVIDENCE_REQUIRED');

  // ── Test 4: Verify ₹4,00,000 + Concurrent Duplicate Guard ───────────────────
  const p1Verify = await reqApi('POST', `/api/shop/buyer-payments/${p1Id}/verify`, ownerToken, {
    proofEvidence: { proofType: 'BANK_STATEMENT', proofRef: 'SBI-STMT-01', bankEntryConfirmed: true },
    allocations: [
      {
        harvestSettlementId: String(harvestId1),
        buyerAllocationId: 'BA-01',
        purpose: 'HARVEST_PROCEEDS',
        allocatedAmount: 400000,
      },
    ],
  });
  assert.equal(p1Verify.status, 200);
  assert.equal(p1Verify.json.payment.verificationStatus, 'VERIFIED');
  assert.equal(p1Verify.json.payment.allocatedAmountPaise, 40000000);
  assert.equal(p1Verify.json.payment.unallocatedAmountPaise, 0);

  const buyerAAfterP1 = settlementsStore.find((s) => String(s._id) === String(harvestId1)).buyerAllocations[0];
  assert.equal(buyerAAfterP1.verifiedPaidToKakatiyaPaise, 40000000);
  assert.equal(buyerAAfterP1.pendingKakatiyaReceivablePaise, 24872000); // ₹2,48,720
  assert.equal(buyerAAfterP1.buyerPaymentStatus, 'PARTIALLY_PAID');
  assert.equal(buyerAAfterP1.verifiedRecoveryEarmarkedPaise, 10000000); // ₹1,00,000 earmarked

  const dupVerify = await reqApi('POST', `/api/shop/buyer-payments/${p1Id}/verify`, ownerToken, {
    proofEvidence: { proofType: 'BANK_STATEMENT', bankEntryConfirmed: true },
  });
  assert.equal(dupVerify.status, 409);
  assert.equal(dupVerify.json.code, 'ALREADY_PROCESSED');

  // ── Test 5: Section 14 — Buyer A second payment ₹2,48,720 (₹2,36,000 + ₹12,720 comm) ─
  const p2Create = await reqApi('POST', '/api/shop/buyer-payments', ownerToken, {
    buyerId: String(buyerAId),
    receivingParty: 'KAKATIYA',
    amount: 248720,
    method: 'NEFT',
    utrReference: 'NEFT-BUYERA-248K',
    proofEvidence: { proofType: 'BANK_STATEMENT', bankEntryConfirmed: true },
  });
  assert.equal(p2Create.status, 201);
  const p2Id = p2Create.json.payment._id;

  // Test Double-Count Prevention BEFORE final allocation: trying to allocate ₹2,48,720 proceeds + ₹1,00,000 recovery (over ₹6,36,000 gross) must fail
  const doubleCountTry = await reqApi('POST', `/api/shop/buyer-payments/${p2Id}/verify`, ownerToken, {
    proofEvidence: { proofType: 'BANK_STATEMENT', bankEntryConfirmed: true },
    allocations: [
      { harvestSettlementId: String(harvestId1), buyerAllocationId: 'BA-01', purpose: 'HARVEST_PROCEEDS', allocatedAmount: 148720 },
      { harvestSettlementId: String(harvestId1), buyerAllocationId: 'BA-01', purpose: 'FARMER_CREDIT_RECOVERY', allocatedAmount: 100000 },
    ],
  });
  // Total 400k + 148,720 + 100k = 648,720 > gross ₹636,000! Must reject ALLOCATION_EXCEEDS_HARVEST_PROCEEDS!
  assert.equal(doubleCountTry.status, 400);
  assert.equal(doubleCountTry.json.code, 'ALLOCATION_EXCEEDS_HARVEST_PROCEEDS');

  // Now verify properly: ₹2,36,000 HARVEST_PROCEEDS + ₹12,720 BUYER_COMMISSION
  const p2Verify = await reqApi('POST', `/api/shop/buyer-payments/${p2Id}/verify`, ownerToken, {
    proofEvidence: { proofType: 'BANK_STATEMENT', bankEntryConfirmed: true },
    allocations: [
      { harvestSettlementId: String(harvestId1), buyerAllocationId: 'BA-01', purpose: 'HARVEST_PROCEEDS', allocatedAmount: 236000 },
      { harvestSettlementId: String(harvestId1), buyerAllocationId: 'BA-01', purpose: 'BUYER_COMMISSION', allocatedAmount: 12720 },
    ],
  });
  assert.equal(p2Verify.status, 200);
  const buyerAAfterP2 = settlementsStore.find((s) => String(s._id) === String(harvestId1)).buyerAllocations[0];
  assert.equal(buyerAAfterP2.verifiedPaidToKakatiyaPaise, 64872000);
  assert.equal(buyerAAfterP2.verifiedCommissionPaidPaise, 1272000);
  assert.equal(buyerAAfterP2.pendingKakatiyaReceivablePaise, 0);
  assert.equal(buyerAAfterP2.buyerPaymentStatus, 'PAID');

  // ── Test 6: Section 14 — External Buyer B (₹40k to Kakatiya + ₹2,96,000 Direct to Farmer) ─
  // 6a: External buyer collision test: Different mobile for "Ramesh Traders" must fail PAYER_MISMATCH
  const wrongExtMobile = await reqApi('POST', '/api/shop/buyer-payments', staffToken, {
    externalBuyerName: 'Ramesh Traders',
    externalBuyerMobile: '9777766666',
    receivingParty: 'KAKATIYA',
    amount: 40000,
    method: 'UPI',
    utrReference: 'UTR-EXT-WRONG',
    requestedAllocations: [
      { harvestSettlementId: String(harvestId1), buyerAllocationId: 'BA-02', purpose: 'FARMER_CREDIT_RECOVERY', allocatedAmount: 40000 },
    ],
  });
  assert.equal(wrongExtMobile.status, 400);
  assert.equal(wrongExtMobile.json.code, 'PAYER_MISMATCH');

  // 6b: Reject HARVEST_PROCEEDS on KAKATIYA for CREDIT_RECOVERY_ONLY
  const wrongPurposeKak = await reqApi('POST', '/api/shop/buyer-payments', ownerToken, {
    externalBuyerName: 'Ramesh Traders',
    externalBuyerMobile: '9111122222',
    receivingParty: 'KAKATIYA',
    amount: 40000,
    method: 'UPI',
    utrReference: 'UTR-EXT-BADP',
    requestedAllocations: [
      { harvestSettlementId: String(harvestId1), buyerAllocationId: 'BA-02', purpose: 'HARVEST_PROCEEDS', allocatedAmount: 40000 },
    ],
  });
  assert.equal(wrongPurposeKak.status, 400);
  assert.equal(wrongPurposeKak.json.code, 'INVALID_ALLOCATION_FOR_ARRANGEMENT');

  // 6c: Correct ₹40,000 to Kakatiya for FARMER_CREDIT_RECOVERY
  const p3Create = await reqApi('POST', '/api/shop/buyer-payments', staffToken, {
    externalBuyerName: 'Ramesh Traders',
    externalBuyerMobile: '9111122222',
    receivingParty: 'KAKATIYA',
    amount: 40000,
    method: 'UPI',
    utrReference: 'UTR-EXT-40K',
    requestedAllocations: [
      { harvestSettlementId: String(harvestId1), buyerAllocationId: 'BA-02', purpose: 'FARMER_CREDIT_RECOVERY', allocatedAmount: 40000 },
    ],
  });
  assert.equal(p3Create.status, 201);
  const p3Verify = await reqApi('POST', `/api/shop/buyer-payments/${p3Create.json.payment._id}/verify`, ownerToken, {
    proofEvidence: { proofType: 'UPI_RECEIPT', bankEntryConfirmed: true },
  });
  assert.equal(p3Verify.status, 200);
  const buyerBAfterKak = settlementsStore.find((s) => String(s._id) === String(harvestId1)).buyerAllocations[1];
  assert.equal(buyerBAfterKak.verifiedPaidToKakatiyaPaise, 4000000);
  assert.equal(buyerBAfterKak.verifiedRecoveryEarmarkedPaise, 4000000);
  assert.equal(buyerBAfterKak.buyerPaymentStatus, 'PARTIALLY_PAID');

  // 6d: ₹2,96,000 Direct to Farmer (must require farmer confirmation, then mark Buyer B PAID)
  const p4Create = await reqApi('POST', '/api/shop/buyer-payments', staffToken, {
    externalBuyerName: 'Ramesh Traders',
    externalBuyerMobile: '9111122222',
    receivingParty: 'FARMER',
    farmerId: String(farmerId),
    amount: 296000,
    method: 'RTGS',
    utrReference: 'RTGS-DIRECT-296K',
    requestedAllocations: [
      { harvestSettlementId: String(harvestId1), buyerAllocationId: 'BA-02', purpose: 'HARVEST_PROCEEDS', allocatedAmount: 296000 },
    ],
  });
  assert.equal(p4Create.status, 201);
  const p4Id = p4Create.json.payment._id;

  const p4NoConfirm = await reqApi('POST', `/api/shop/buyer-payments/${p4Id}/verify`, ownerToken, {
    proofEvidence: { proofType: 'SCREENSHOT', farmerConfirmed: false },
  });
  assert.equal(p4NoConfirm.status, 400);
  assert.equal(p4NoConfirm.json.code, 'FARMER_CONFIRMATION_REQUIRED');

  const p4Verify = await reqApi('POST', `/api/shop/buyer-payments/${p4Id}/verify`, ownerToken, {
    proofEvidence: { proofType: 'FARMER_CONFIRMATION', farmerConfirmed: true, farmerConfirmationBy: 'Narayana Rao' },
  });
  assert.equal(p4Verify.status, 200);

  const h1Final = settlementsStore.find((s) => String(s._id) === String(harvestId1));
  assert.equal(h1Final.buyerPaymentStatus, 'PAID');
  assert.equal(h1Final.verifiedPaidToKakatiyaPaise, 68872000); // ₹6,88,720
  assert.equal(h1Final.verifiedPaidDirectToFarmerPaise, 29600000); // ₹2,96,000
  assert.equal(h1Final.verifiedRecoveryEarmarkedPaise, 14000000); // ₹1,40,000 earmarked unposted

  // Check Section 14 Dashboard Totals (no direct farmer money in Kakatiya receipts!)
  const dashRes = await reqApi('GET', '/api/shop/buyer-payments/dashboard', ownerToken);
  assert.equal(dashRes.status, 200);
  assert.equal(dashRes.json.verifiedReceiptsKakatiyaPaise, 68872000); // ₹6,88,720 (Buyer A ₹6,48,720 + Buyer B ₹40,000)
  assert.equal(dashRes.json.verifiedDirectFarmerPaise, 29600000); // ₹2,96,000

  // Verify Staff Dashboard redacts Kakatiya financials & commissions
  const staffDashRes = await reqApi('GET', '/api/shop/buyer-payments/dashboard', staffToken);
  assert.equal(staffDashRes.status, 200);
  assert.equal(staffDashRes.json.commissionRestricted, true);
  assert.equal(staffDashRes.json.expectedBuyerObligationsPaise, undefined);

  // ── Test 7: CRITICAL FINANCIAL BOUNDARIES ────────────────────────────────────
  assert.equal(farmersStore[0].totalCreditPaise, 20000000, 'Farmer credit outstanding MUST NEVER change in Phase 4');
  assert.equal(ledgerStore.length, 0, 'ZERO LedgerEntry rows may be posted by Phase 4 payment verification');
  assert.equal(h1Final.status, 'approved', 'Harvest settlement MUST NOT be marked settled');
  assert.equal(culturesStore[0].status, 'active', 'Active culture MUST NOT be auto-closed');
  assert.equal(buyersStore.length, 1, 'External buyer MUST NOT be auto-created in Buyer Master');

  // ── Test 8: Cheque Clearance Gate & Rejection Workflow ──────────────────────
  const chqBouncedCreate = await reqApi('POST', '/api/shop/buyer-payments', staffToken, {
    buyerId: String(buyerAId),
    receivingParty: 'KAKATIYA',
    amount: 50000,
    method: 'CHEQUE',
    chequeNumber: 'CHQ-001122',
    chequeBankName: 'SBI',
    requestedAllocations: [
      { harvestSettlementId: String(harvestId2Overdue), buyerAllocationId: 'BA-01', purpose: 'HARVEST_PROCEEDS', allocatedAmount: 50000 },
    ],
  });
  assert.equal(chqBouncedCreate.status, 201);
  assert.equal(chqBouncedCreate.json.payment.chequeClearanceStatus, 'PENDING_CLEARANCE');
  const chqId = chqBouncedCreate.json.payment._id;

  const chqPrematureVerify = await reqApi('POST', `/api/shop/buyer-payments/${chqId}/verify`, ownerToken, {
    proofEvidence: { proofType: 'CLEARED_CHEQUE', bankEntryConfirmed: true },
  });
  assert.equal(chqPrematureVerify.status, 400);
  assert.equal(chqPrematureVerify.json.code, 'CHEQUE_NOT_CLEARED');

  const bounceNoReason = await reqApi('PUT', `/api/shop/buyer-payments/${chqId}/cheque-status`, ownerToken, {
    chequeClearanceStatus: 'BOUNCED',
  });
  assert.equal(bounceNoReason.status, 400);

  const bounceOk = await reqApi('PUT', `/api/shop/buyer-payments/${chqId}/cheque-status`, ownerToken, {
    chequeClearanceStatus: 'BOUNCED',
    chequeBounceReason: 'Insufficient funds returned by clearing house',
  });
  assert.equal(bounceOk.status, 200);
  assert.equal(bounceOk.json.payment.chequeClearanceStatus, 'BOUNCED');

  const chqVerifyAfterBounce = await reqApi('POST', `/api/shop/buyer-payments/${chqId}/verify`, ownerToken, {});
  assert.equal(chqVerifyAfterBounce.status, 400);
  assert.equal(chqVerifyAfterBounce.json.code, 'CHEQUE_BOUNCED');

  // Rejection requires reason
  const rejectNoReason = await reqApi('POST', `/api/shop/buyer-payments/${chqId}/reject`, ownerToken, {});
  assert.equal(rejectNoReason.status, 400);
  const rejectOk = await reqApi('POST', `/api/shop/buyer-payments/${chqId}/reject`, ownerToken, {
    reason: 'Cheque bounced per bank memo',
  });
  assert.equal(rejectOk.status, 200);
  assert.equal(rejectOk.json.payment.verificationStatus, 'REJECTED');

  // Cleared cheque succeeds
  const chq2Create = await reqApi('POST', '/api/shop/buyer-payments', ownerToken, {
    buyerId: String(buyerAId),
    receivingParty: 'KAKATIYA',
    amount: 50000,
    method: 'CHEQUE',
    chequeNumber: 'CHQ-009988',
    chequeBankName: 'SBI',
  });
  const chq2Id = chq2Create.json.payment._id;
  await reqApi('PUT', `/api/shop/buyer-payments/${chq2Id}/cheque-status`, ownerToken, {
    chequeClearanceStatus: 'CLEARED',
  });
  const chq2Verify = await reqApi('POST', `/api/shop/buyer-payments/${chq2Id}/verify`, ownerToken, {
    allocations: [
      { harvestSettlementId: String(harvestId4Legacy), purpose: 'HARVEST_PROCEEDS', allocatedAmount: 50000 },
    ],
  });
  assert.equal(chq2Verify.status, 200);
  assert.equal(chq2Verify.json.payment.verificationStatus, 'VERIFIED');
  assert.equal(chq2Verify.json.payment.allocations[0].buyerAllocationId, 'BAL-01');
  // Also confirms Legacy Single-Buyer Harvest Settlement updated cleanly!
  assert.equal(settlementsStore.find((s) => String(s._id) === String(harvestId4Legacy)).buyerPaymentStatus, 'PAID');

  // ── Test 9: Unallocated Advance + Overdue Receivables + Completed Culture Allocation + Reversal ─
  // Overdue receivable check before allocating to harvestId2Overdue
  const recRes = await reqApi('GET', '/api/shop/buyer-payments/receivables?overdueOnly=true', ownerToken);
  assert.equal(recRes.status, 200);
  const overdueRow = recRes.json.items.find((r: any) => r.harvestReference === 'HARV-OVR-02');
  assert.equal(Boolean(overdueRow), true);
  assert.equal(overdueRow.isOverdue, true);
  assert.equal(overdueRow.overdueDays >= 4, true);

  // Record ₹1,50,000 from Buyer A: allocate ₹50,000 to Harvest 2 (Overdue), keep ₹1,00,000 unallocated advance
  const advCreate = await reqApi('POST', '/api/shop/buyer-payments', ownerToken, {
    buyerId: String(buyerAId),
    receivingParty: 'KAKATIYA',
    amount: 150000,
    method: 'IMPS',
    utrReference: 'IMPS-ADV-150K',
  });
  const advId = advCreate.json.payment._id;
  const advVerify = await reqApi('POST', `/api/shop/buyer-payments/${advId}/verify`, ownerToken, {
    proofEvidence: { proofType: 'BANK_STATEMENT', bankEntryConfirmed: true },
    allocations: [
      { harvestSettlementId: String(harvestId2Overdue), buyerAllocationId: 'BA-01', purpose: 'HARVEST_PROCEEDS', allocatedAmount: 50000 },
    ],
  });
  assert.equal(advVerify.status, 200);
  assert.equal(advVerify.json.payment.allocatedAmountPaise, 5000000);
  assert.equal(advVerify.json.payment.unallocatedAmountPaise, 10000000); // ₹1,00,000 unallocated balance

  // Subsequently allocate the ₹1,00,000 unallocated balance to Completed Culture's Harvest 3!
  const advAlloc2 = await reqApi('POST', `/api/shop/buyer-payments/${advId}/allocate`, ownerToken, {
    allocations: [
      { harvestSettlementId: String(harvestId3Completed), buyerAllocationId: 'BA-01', purpose: 'HARVEST_PROCEEDS', allocatedAmount: 100000 },
    ],
  });
  assert.equal(advAlloc2.status, 200);
  assert.equal(advAlloc2.json.payment.allocatedAmountPaise, 15000000);
  assert.equal(advAlloc2.json.payment.unallocatedAmountPaise, 0);
  assert.equal(settlementsStore.find((s) => String(s._id) === String(harvestId3Completed)).buyerPaymentStatus, 'PARTIALLY_PAID');

  // Reversal without reason blocked; Reversal of advId restores Harvest 2 & Harvest 3 back to UNPAID without hard delete!
  const revNoReason = await reqApi('POST', `/api/shop/buyer-payments/${advId}/reverse`, ownerToken, {});
  assert.equal(revNoReason.status, 400);

  const revOk = await reqApi('POST', `/api/shop/buyer-payments/${advId}/reverse`, ownerToken, {
    reason: 'Returned by bank due to wrong IFSC batch entry',
  });
  assert.equal(revOk.status, 200);
  assert.equal(revOk.json.payment.verificationStatus, 'REVERSED');
  assert.match(revOk.json.payment.reversalEntryRef, /^BREV-/);
  assert.equal(revOk.json.payment.allocatedAmountPaise, 0);
  assert.equal(settlementsStore.find((s) => String(s._id) === String(harvestId2Overdue)).buyerPaymentStatus, 'UNPAID');
  assert.equal(settlementsStore.find((s) => String(s._id) === String(harvestId3Completed)).buyerPaymentStatus, 'UNPAID');
  assert.equal(buyerPaymentsStore.some((p) => String(p._id) === advId), true, 'Verified payments must NEVER be hard-deleted');

  // ── Test 10: Profile Integrations (Buyer, Farmer, Culture) & Redaction ───────
  const buyerProfileRes = await reqApi('GET', `/api/shop/buyers/${buyerAId}/payments`, ownerToken);
  assert.equal(buyerProfileRes.status, 200);
  assert.equal(buyerProfileRes.json.summary.verifiedPaidToKakatiyaPaise, 64872000 + 5000000); // Buyer A H1 + H4 Legacy

  const farmerHarvestsRes = await reqApi('GET', `/api/shop/farmers/${farmerId}/harvests`, ownerToken);
  assert.equal(farmerHarvestsRes.status, 200);
  assert.equal(Array.isArray(farmerHarvestsRes.json.buyerPayments), true);
  assert.equal(farmerHarvestsRes.json.buyerPayments.length >= 4, true);

  const cultureDetailRes = await reqApi('GET', `/api/shop/cultures/${cultureActiveId}/details`, ownerToken);
  assert.equal(cultureDetailRes.status, 200);
  assert.equal(Array.isArray(cultureDetailRes.json.buyerPayments), true);
  assert.equal(cultureDetailRes.json.buyerPayments.length >= 4, true);

  // Non-financial Buyer Profile check: Buyer A payment view for staff & opsAdmin redacts commission & Kakatiya receivables
  const staffBuyerProfileRes = await reqApi('GET', `/api/shop/buyers/${buyerAId}/payments`, staffToken);
  assert.equal(staffBuyerProfileRes.status, 200);
  assert.equal(staffBuyerProfileRes.json.summary.verifiedCommissionPaidPaise, undefined);

  const opsBuyerProfileRes = await reqApi('GET', `/api/shop/buyers/${buyerAId}/payments`, opsToken);
  assert.equal(opsBuyerProfileRes.status, 200);
  assert.equal(opsBuyerProfileRes.json.summary.verifiedCommissionPaidPaise, undefined);
  assert.equal(opsBuyerProfileRes.json.summary.expectedToKakatiyaPaise, undefined);
});
