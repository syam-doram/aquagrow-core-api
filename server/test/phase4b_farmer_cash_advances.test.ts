import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import express from 'express';
import mongoose from 'mongoose';

import { DayClose, Invoice, LedgerEntry, Payment } from '../db.js';
import { ShopCulture } from '../models/culture.js';
import { FarmerCashAdvance } from '../models/farmerCashAdvance.js';
import { FinancialAccount } from '../models/financialAccount.js';
import { FinancialTransaction } from '../models/financialTransaction.js';
import { ShopGeneralExpense } from '../models/shopGeneralExpense.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { ShopAttendance } from '../models/shopAttendance.js';
import { ShopPayrollPayment, ShopPayrollRecord } from '../models/shopPayroll.js';
import { ShopRole } from '../models/role.js';
import { SaleReturn } from '../models/saleReturn.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { Supplier } from '../models/supplier.js';
import reportsRouter from '../routes/reports.js';
import shopCulturesRouter from '../routes/shopCultures.js';
import shopFarmersRouter from '../routes/shopFarmers.js';
import { AuditLog } from '../utils/auditLog.js';
import { signAccess } from '../utils/auth.js';

function deepClone<T>(v: T): T {
  return v === null || v === undefined ? v : JSON.parse(JSON.stringify(v));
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

function matches(doc: any, filter: any = {}): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  if (Array.isArray(filter.$or) && !filter.$or.some((sub: any) => matches(doc, sub))) return false;
  for (const [k, exp] of Object.entries(filter)) {
    if (k === '$or') continue;
    const act = doc?.[k];
    if (exp && typeof exp === 'object' && !Array.isArray(exp)) {
      if ('$in' in exp) {
        const vals = (exp as any).$in.map((x: any) => (x == null ? x : String(x)));
        if (!vals.includes(act == null ? act : String(act))) return false;
      }
      if ('$ne' in exp && String(act ?? '') === String((exp as any).$ne ?? '')) return false;
      if ('$gte' in exp && String(act ?? '') < String((exp as any).$gte)) continue; // date handled in tests where needed
      continue;
    }
    if (String(act ?? '') !== String(exp ?? '')) return false;
  }
  return true;
}

function wrapQuery(val: any) {
  const q: any = {
    select() { return q; },
    populate() { return q; },
    sort() { return q; },
    limit() { return q; },
    session() { return q; },
    lean() { return Promise.resolve(deepClone(val)); },
    then(ok: any, err: any) { return Promise.resolve(val).then(ok, err); },
    catch(err: any) { return Promise.resolve(val).catch(err); },
  };
  return q;
}

test('Phase D: Farmer Cash Advance Staff request -> Financial Admin disburse -> Ledger & Cash/Bank sync -> Reversal -> P&L isolation', async (t) => {
  const farmerId = new mongoose.Types.ObjectId();
  const activeCultureId = new mongoose.Types.ObjectId();
  const closedCultureId = new mongoose.Types.ObjectId();
  const cashAccId = new mongoose.Types.ObjectId();

  const farmerStore: any[] = [
    {
      _id: farmerId,
      farmerCode: 'FRM-2026-0200',
      name: 'Ramesh Rao',
      phoneNumber: '9848022334',
      totalCreditPaise: 50000,
      totalCredit: 500,
    },
  ];
  const cultureStore: any[] = [
    {
      _id: activeCultureId,
      cultureId: 'CULT-2026-0010',
      farmerId,
      cropType: 'Vannamei',
      status: 'active',
      startDate: new Date('2026-12-01T00:00:00.000Z'),
    },
    {
      _id: closedCultureId,
      cultureId: 'CULT-2026-0005',
      farmerId,
      cropType: 'Vannamei',
      status: 'completed',
      startDate: new Date('2026-07-01T00:00:00.000Z'),
      endDate: new Date('2026-11-01T00:00:00.000Z'),
    },
  ];
  const accountStore: any[] = [
    {
      _id: cashAccId,
      tenantId: 'shop',
      accountCode: 'CASH-MAIN',
      accountName: 'Shop Cash Counter',
      accountType: 'CASH_COUNTER',
      isDefaultCashCounter: true,
      currentBalancePaise: 5000000, // ₹50,000
      currentBalance: 50000,
      isActive: true,
    },
  ];
  const advanceStore: any[] = [];
  const ledgerStore: any[] = [];
  const txStore: any[] = [];
  const seqMap = new Map<string, number>();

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
    return Array.isArray(doc) ? arr : arr[0];
  });
  t.mock.method(SequenceCounter, 'findOneAndUpdate', async (filter: any) => {
    const k = `${filter.tenantId}:${filter.sequenceKey}`;
    const n = (seqMap.get(k) || 0) + 1;
    seqMap.set(k, n);
    return { seq: n };
  });

  const mockModel = (Model: any, store: any[]) => {
    t.mock.method(Model, 'find', (f: any = {}) => wrapQuery(store.filter((d) => matches(d, f))));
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
        const rec = { _id: d._id || new mongoose.Types.ObjectId(), createdAt: new Date(), ...deepClone(d) };
        store.push(rec);
        return attachSave(store, rec);
      });
      return Array.isArray(docs) ? out : out[0];
    });
    t.mock.method(Model, 'findOneAndUpdate', async (filter: any, upd: any) => {
      const idx = store.findIndex((d) => matches(d, filter));
      if (idx < 0) return null;
      if (upd.$inc) {
        for (const [k, v] of Object.entries(upd.$inc)) {
          store[idx][k] = Number(store[idx][k] || 0) + Number(v);
        }
      }
      if (upd.$set) Object.assign(store[idx], deepClone(upd.$set));
      return deepClone(store[idx]);
    });
  };

  mockModel(ShopFarmer, farmerStore);
  mockModel(ShopCulture, cultureStore);
  mockModel(FarmerCashAdvance, advanceStore);
  mockModel(FinancialAccount, accountStore);
  mockModel(FinancialTransaction, txStore);
  mockModel(LedgerEntry, ledgerStore);
  mockModel(Invoice, []);
  mockModel(Payment, []);
  mockModel(SaleReturn, []);
  mockModel(HarvestSettlement, []);
  mockModel(DayClose, []);
  mockModel(ShopGeneralExpense, []);
  mockModel(ShopPayrollRecord, []);
  mockModel(ShopPayrollPayment, []);
  mockModel(ShopAttendance, []);
  mockModel(Supplier, []);

  const app = express();
  app.use(express.json());
  app.use('/api/shop/farmers', shopFarmersRouter);
  app.use('/api/shop/cultures', shopCulturesRouter);
  app.use('/api/shop/reports', reportsRouter);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as any;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  const staffToken = signAccess({ sub: 'st-1', id: 'st-1', role: 'billing_staff', tenantId: 'shop', userType: 'staff' });
  const ownerToken = signAccess({ sub: 'own-1', id: 'own-1', role: 'owner', tenantId: 'shop', userType: 'admin' });

  const callApi = async (token: string, method: string, p: string, body?: any) => {
    const res = await fetch(`${baseUrl}${p}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  // 1. Staff cannot create advance against completed culture
  const closedErr = await callApi(staffToken, 'POST', `/api/shop/farmers/${farmerId}/advances`, {
    cultureId: String(closedCultureId),
    amount: 5000,
    purpose: 'Closed culture attempt',
  });
  assert.equal(closedErr.status, 400);
  assert.equal(closedErr.data.code, 'CULTURE_NOT_ACTIVE');

  // 2. Staff submits Cash Advance request -> PENDING_VERIFICATION, zero financial/ledger side effects
  const staffReq = await callApi(staffToken, 'POST', `/api/shop/farmers/${farmerId}/advances`, {
    cultureId: String(activeCultureId),
    advanceDate: '2026-12-20',
    amount: 10000,
    paymentMethod: 'Cash',
    purposeCategory: 'HARVEST_LABOUR',
    purpose: 'Net pulling labour advance',
    idempotencyKey: 'fca-req-1',
  });
  assert.equal(staffReq.status, 201);
  assert.equal(staffReq.data.advance.status, 'PENDING_VERIFICATION');
  assert.match(staffReq.data.advance.advanceNumber, /^FCA-/);
  assert.equal(farmerStore[0].totalCreditPaise, 50000); // unchanged
  assert.equal(ledgerStore.length, 0);
  assert.equal(txStore.length, 0);
  assert.equal(accountStore[0].currentBalancePaise, 5000000);

  // Non-financial Staff cannot approve
  const unauthApprove = await callApi(staffToken, 'POST', `/api/shop/farmers/advances/${staffReq.data.advance._id}/approve`, {
    financialAccountId: String(cashAccId),
  });
  assert.equal(unauthApprove.status, 403);

  // Culture closure is blocked while Pending Cash Advance exists!
  const closeBlocked = await callApi(ownerToken, 'PUT', `/api/shop/cultures/${activeCultureId}/complete`, {
    actualCompletionDate: '2026-12-20',
  });
  assert.equal(closeBlocked.status, 409);

  // 3. Financial Admin approves -> debits Farmer Ledger (+₹10,000 -> ₹10,500) & posts Cash/Bank MONEY_OUT (-₹10,000 -> ₹40,000)
  const approveRes = await callApi(ownerToken, 'POST', `/api/shop/farmers/advances/${staffReq.data.advance._id}/approve`, {
    financialAccountId: String(cashAccId),
    notes: 'Approved owner payout',
  });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.data.advance.status, 'APPROVED');
  assert.equal(farmerStore[0].totalCreditPaise, 1050000); // 50000 + 1000000
  assert.equal(ledgerStore.length, 1);
  assert.equal(ledgerStore[0].type, 'CashAdvance');
  assert.equal(ledgerStore[0].direction, 'DEBIT');
  assert.equal(txStore.length, 1);
  assert.equal(txStore[0].sourceModule, 'FARMER_CASH_ADVANCE');
  assert.equal(txStore[0].direction, 'MONEY_OUT');
  assert.equal(accountStore[0].currentBalancePaise, 4000000);

  // Reflected in Culture details & Staff confidentiality redacts bank account from advances list
  const staffAdvList = await callApi(staffToken, 'GET', `/api/shop/farmers/${farmerId}/advances`);
  assert.equal(staffAdvList.status, 200);
  assert.equal(staffAdvList.data[0].financialAccountId, undefined);
  assert.equal(staffAdvList.data[0].financialAccountName, undefined);

  // Operating profit report does NOT inflate sales revenue or expenses with cash advance
  const plRes = await callApi(ownerToken, 'GET', '/api/shop/reports/operating-profit?from=2026-12-01&to=2026-12-31');
  assert.equal(plRes.status, 200);
  assert.equal(plRes.data.pnl.netRevenuePaise, 0);
  assert.equal(plRes.data.pnl.totalOperatingExpensesPaise, 0);
  assert.equal(plRes.data.excludedNonPnlMovements.farmerCashAdvancesPaise, 1000000);

  // 4. Financial Admin audited reversal -> restores Cash Account & reduces Farmer Credit Ledger
  const revRes = await callApi(ownerToken, 'POST', `/api/shop/farmers/advances/${staffReq.data.advance._id}/reverse`, {
    reason: 'Wrong amount entered, farmer returned cash immediately',
  });
  assert.equal(revRes.status, 200);
  assert.equal(revRes.data.advance.status, 'REVERSED');
  assert.equal(farmerStore[0].totalCreditPaise, 50000);
  assert.equal(ledgerStore.length, 2);
  assert.equal(ledgerStore[1].type, 'CashAdvanceReversal');
  assert.equal(ledgerStore[1].direction, 'CREDIT');
  assert.equal(txStore.length, 2);
  assert.equal(txStore[1].sourceModule, 'FARMER_CASH_ADVANCE_REVERSAL');
  assert.equal(txStore[1].direction, 'MONEY_IN');
  assert.equal(accountStore[0].currentBalancePaise, 5000000);
});
