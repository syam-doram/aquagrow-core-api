import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import { ROLES } from '../constants/roles.js';
import { Batch, DayClose, Invoice, LedgerEntry, Payment, Product } from '../db.js';
import { FinancialAccount } from '../models/financialAccount.js';
import { FinancialReconciliationItem } from '../models/financialReconciliationItem.js';
import { FinancialTransaction } from '../models/financialTransaction.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { SaleReturn } from '../models/saleReturn.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { ShopGeneralExpense } from '../models/shopGeneralExpense.js';
import { ShopPayrollPayment, ShopPayrollRecord, ShopSalaryAdvance } from '../models/shopPayroll.js';
import { Supplier } from '../models/supplier.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import { approveAccountOpeningBalance, getCashBankDashboardSummary } from '../services/cashBankService.js';
import { recomputeProductProcurementSync } from '../services/procurementSyncService.js';
import { computePoPayableBreakdownPure } from '../services/supplierPayableService.js';
import { AuditLog } from '../utils/auditLog.js';
import { signAccess } from '../utils/auth.js';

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

function getPathValue(obj: any, dotPath: string): any {
  const parts = dotPath.split('.');
  let cur: any = obj;
  for (let i = 0; i < parts.length; i++) {
    if (cur == null) return undefined;
    if (Array.isArray(cur)) {
      const rem = parts.slice(i).join('.');
      return cur.map((el) => getPathValue(el, rem)).flat();
    }
    cur = cur[parts[i]];
  }
  return cur;
}

function normalizeVal(v: any): any {
  if (v instanceof mongoose.Types.ObjectId) return String(v);
  if (v instanceof Date) return v.getTime();
  return v;
}

function valueMatchesCond(actual: any, cond: any): boolean {
  if (Array.isArray(actual)) return actual.some((el) => valueMatchesCond(el, cond));
  const nActual = normalizeVal(actual);
  if (
    cond &&
    typeof cond === 'object' &&
    !(cond instanceof Date) &&
    !(cond instanceof mongoose.Types.ObjectId) &&
    !(cond instanceof RegExp)
  ) {
    if ('$in' in cond) return new Set((cond.$in || []).map(normalizeVal)).has(nActual);
    if ('$nin' in cond) return !new Set((cond.$nin || []).map(normalizeVal)).has(nActual);
    if ('$ne' in cond) return nActual !== normalizeVal(cond.$ne);
    if ('$gt' in cond) return Number(actual || 0) > Number(cond.$gt);
    if ('$lt' in cond) return nActual < normalizeVal(cond.$lt);
    if ('$gte' in cond) return nActual >= normalizeVal(cond.$gte);
    if ('$lte' in cond) return nActual <= normalizeVal(cond.$lte);
  }
  if (cond instanceof RegExp) return cond.test(String(actual || ''));
  return nActual === normalizeVal(cond);
}

function matchesFilter(doc: any, filter: any = {}): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, cond] of Object.entries(filter)) {
    if (cond === undefined) continue;
    if (k === '$or' && Array.isArray(cond)) {
      if (!cond.some((branch) => matchesFilter(doc, branch))) return false;
      continue;
    }
    if (k === '$and' && Array.isArray(cond)) {
      if (!cond.every((branch) => matchesFilter(doc, branch))) return false;
      continue;
    }
    if (!valueMatchesCond(getPathValue(doc, k), cond)) return false;
  }
  return true;
}

function createPhase6Harness(t: any) {
  const store = {
    suppliers: new Map<string, any>(),
    products: new Map<string, any>(),
    batches: new Map<string, any>(),
    purchaseOrders: new Map<string, any>(),
    goodsReceipts: new Map<string, any>(),
    purchaseExpenses: new Map<string, any>(),
    supplierPayments: new Map<string, any>(),
    invoices: new Map<string, any>(),
    payments: new Map<string, any>(),
    ledgerEntries: new Map<string, any>(),
    saleReturns: new Map<string, any>(),
    dayCloses: new Map<string, any>(),
    generalExpenses: new Map<string, any>(),
    payrollRecords: new Map<string, any>(),
    salaryAdvances: new Map<string, any>(),
    payrollPayments: new Map<string, any>(),
    financialAccounts: new Map<string, any>(),
    financialTransactions: new Map<string, any>(),
    reconciliationItems: new Map<string, any>(),
    auditLogs: [] as any[],
    counters: new Map<string, number>(),
  };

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

  function wrapQuery(val: any) {
    const q: any = Promise.resolve(val);
    q.session = () => q;
    q.sort = (spec: any) => {
      if (Array.isArray(val) && spec && typeof spec === 'object') {
        const entries = Object.entries(spec);
        val.sort((a: any, b: any) => {
          for (const [field, dir] of entries) {
            const va = normalizeVal(getPathValue(a, field)) ?? 0;
            const vb = normalizeVal(getPathValue(b, field)) ?? 0;
            if (va < vb) return Number(dir) >= 0 ? -1 : 1;
            if (va > vb) return Number(dir) >= 0 ? 1 : -1;
          }
          return 0;
        });
      }
      return q;
    };
    q.skip = (n: number) => (Array.isArray(val) ? wrapQuery(val.slice(n)) : q);
    q.limit = (n: number) => (Array.isArray(val) ? wrapQuery(val.slice(0, n)) : q);
    q.select = () => q;
    q.lean = () => q;
    q.populate = () => q;
    return q;
  }

  function attachSave(map: Map<string, any>, doc: any) {
    const cloned = deepClone(doc);
    return {
      ...cloned,
      toObject() {
        const { toObject: _t, save: _s, ...rest } = this;
        return deepClone(rest);
      },
      async save() {
        const { toObject: _t, save: _s, ...rest } = this;
        const plain = deepClone(rest);
        map.set(String(plain._id), plain);
        return this;
      },
    };
  }

  function bindMapModel(
    Model: any,
    map: Map<string, any>,
    opts: { withSaveOnFind?: boolean; beforeCreate?: (d: any) => void } = {}
  ) {
    t.mock.method(Model, 'find', (filter: any = {}) => {
      const list = Array.from(map.values())
        .filter((d) => matchesFilter(d, filter))
        .map((d) => (opts.withSaveOnFind ? attachSave(map, d) : deepClone(d)));
      return wrapQuery(list);
    });
    t.mock.method(Model, 'findById', (id: any) => {
      const d = map.get(String(id));
      return wrapQuery(d ? attachSave(map, d) : null);
    });
    t.mock.method(Model, 'findOne', (filter: any = {}) => {
      const hit = Array.from(map.values()).find((d) => matchesFilter(d, filter));
      return wrapQuery(hit ? attachSave(map, hit) : null);
    });
    t.mock.method(Model, 'countDocuments', (filter: any = {}) => {
      const count = Array.from(map.values()).filter((d) => matchesFilter(d, filter)).length;
      return wrapQuery(count);
    });
    t.mock.method(Model, 'create', async (docs: any) => {
      const arr = Array.isArray(docs) ? docs : [docs];
      const created = arr.map((d) => {
        if (opts.beforeCreate) opts.beforeCreate(d);
        const id = d._id || new mongoose.Types.ObjectId();
        const doc = { _id: id, ...deepClone(d), createdAt: d.createdAt || new Date() };
        map.set(String(id), doc);
        return attachSave(map, doc);
      });
      return Array.isArray(docs) ? created : created[0];
    });
  }

  t.mock.method(mongoose, 'startSession', async () => ({
    async withTransaction(fn: () => Promise<any>) {
      return await fn();
    },
    async endSession() {
      return;
    },
  }));

  t.mock.method(SequenceCounter, 'findOneAndUpdate', async (filter: any) => {
    const key = `${filter.tenantId}:${filter.sequenceKey}`;
    const next = (store.counters.get(key) || 0) + 1;
    store.counters.set(key, next);
    return { seq: next };
  });

  t.mock.method(AuditLog, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    for (const d of arr) {
      store.auditLogs.push({ _id: new mongoose.Types.ObjectId(), ...deepClone(d), createdAt: new Date() });
    }
    return arr;
  });

  bindMapModel(Supplier, store.suppliers, { withSaveOnFind: true });
  bindMapModel(Product, store.products, { withSaveOnFind: true });
  bindMapModel(Batch, store.batches, { withSaveOnFind: true });
  bindMapModel(PurchaseOrder, store.purchaseOrders, { withSaveOnFind: true });
  bindMapModel(GoodsReceipt, store.goodsReceipts, { withSaveOnFind: true });
  bindMapModel(PurchaseExpense, store.purchaseExpenses, { withSaveOnFind: true });
  bindMapModel(SupplierPayment, store.supplierPayments, { withSaveOnFind: true });
  bindMapModel(Invoice, store.invoices, { withSaveOnFind: true });
  bindMapModel(Payment, store.payments, { withSaveOnFind: true });
  bindMapModel(LedgerEntry, store.ledgerEntries);
  bindMapModel(SaleReturn, store.saleReturns, { withSaveOnFind: true });
  bindMapModel(DayClose, store.dayCloses, { withSaveOnFind: true });
  bindMapModel(ShopGeneralExpense, store.generalExpenses, { withSaveOnFind: true });
  bindMapModel(ShopPayrollRecord, store.payrollRecords, { withSaveOnFind: true });
  bindMapModel(ShopSalaryAdvance, store.salaryAdvances, { withSaveOnFind: true });
  bindMapModel(ShopPayrollPayment, store.payrollPayments, { withSaveOnFind: true });
  bindMapModel(FinancialAccount, store.financialAccounts, { withSaveOnFind: true });
  bindMapModel(FinancialTransaction, store.financialTransactions, {
    withSaveOnFind: true,
    beforeCreate: (d) => {
      for (const existing of store.financialTransactions.values()) {
        if (
          existing.tenantId === (d.tenantId || 'shop') &&
          existing.sourceModule === d.sourceModule &&
          String(existing.sourceId) === String(d.sourceId) &&
          existing.sourceEventKey === d.sourceEventKey
        ) {
          throw Object.assign(new Error('E11000 duplicate sourceEventKey'), { code: 11000 });
        }
      }
    },
  });
  bindMapModel(FinancialReconciliationItem, store.reconciliationItems, { withSaveOnFind: true });

  t.mock.method(FinancialReconciliationItem, 'aggregate', async (pipeline: any[]) => {
    const match = pipeline?.[0]?.$match || {};
    const grouped = new Map<string, { _id: string; count: number; monetaryPaise: number }>();
    for (const item of store.reconciliationItems.values()) {
      if (!matchesFilter(item, match)) continue;
      const key = String(item.status || 'RECONCILIATION_REQUIRED');
      const cur = grouped.get(key) || { _id: key, count: 0, monetaryPaise: 0 };
      cur.count += 1;
      if (item.direction === 'MONEY_IN' || item.direction === 'MONEY_OUT') {
        cur.monetaryPaise += Number(item.amountPaise || 0);
      }
      grouped.set(key, cur);
    }
    return Array.from(grouped.values());
  });

  t.mock.method(FinancialAccount, 'findOneAndUpdate', (filter: any, update: any) => {
    const hit = Array.from(store.financialAccounts.values()).find((d) => matchesFilter(d, filter));
    if (!hit) return wrapQuery(null);
    if (update.$inc?.currentBalancePaise != null) {
      hit.currentBalancePaise = (hit.currentBalancePaise || 0) + update.$inc.currentBalancePaise;
    }
    if (update.$set) Object.assign(hit, deepClone(update.$set));
    store.financialAccounts.set(String(hit._id), hit);
    return wrapQuery(attachSave(store.financialAccounts, hit));
  });

  t.mock.method(FinancialAccount, 'updateMany', async (filter: any, update: any) => {
    let matched = 0;
    for (const acc of store.financialAccounts.values()) {
      if (matchesFilter(acc, filter)) {
        matched += 1;
        if (update.$set) Object.assign(acc, deepClone(update.$set));
        store.financialAccounts.set(String(acc._id), acc);
      }
    }
    return { matchedCount: matched, modifiedCount: matched };
  });

  return store;
}

function makeTokens() {
  const ownerId = new mongoose.Types.ObjectId().toString();
  const billingId = new mongoose.Types.ObjectId().toString();
  return {
    ownerId,
    owner: signAccess({ id: ownerId, role: ROLES.OWNER, col: 'admin', name: 'Owner User', tenantId: 'shop' }),
    billingStaff: signAccess({ id: billingId, role: ROLES.BILLING_STAFF, col: 'staff', name: 'Staff User', tenantId: 'shop' }),
  };
}

test('Phase 6.1: Opening Balance UNCONFIGURED vs CUTOFF_DATE/FULL_HISTORICAL_BACKFILL & Dashboard KPIs', async (t) => {
  const store = createPhase6Harness(t);
  const tokens = makeTokens();

  const cashId = new mongoose.Types.ObjectId();
  store.financialAccounts.set(String(cashId), {
    _id: cashId,
    tenantId: 'shop',
    accountCode: 'CASH-MAIN',
    accountName: 'Shop Cash Counter',
    accountType: 'CASH_COUNTER',
    isDefaultCashCounter: true,
    openingBalancePaise: 0,
    openingBalance: 0,
    openingBalanceApproved: false,
    openingBalanceMode: 'UNCONFIGURED',
    currentBalancePaise: 0,
    currentBalance: 0,
    isActive: true,
  });

  const beforeDash = await getCashBankDashboardSummary('shop');
  assert.equal(beforeDash.kpis.totalAvailableBookFundsPaise, 0);
  assert.equal(beforeDash.summary.totalAvailableBookFundsPaise, 0);
  assert.equal(beforeDash.kpis.unconfiguredOpeningAccountsCount, 1);

  const approvedAcc = await approveAccountOpeningBalance({
    tenantId: 'shop',
    accountId: String(cashId),
    openingBalancePaise: 0,
    openingBalanceDate: '2026-12-18',
    openingBalanceMode: 'CUTOFF_DATE',
    openingCutoffDate: '2026-12-18',
    reason: 'Verified explicit zero cash counter float on cutoff date',
    actorId: tokens.ownerId,
    actorName: 'Owner User',
  });
  assert.equal(approvedAcc.openingBalanceApproved, true);
  assert.equal(approvedAcc.openingBalanceMode, 'CUTOFF_DATE');
  assert.equal(approvedAcc.openingCutoffDate, '2026-12-18');
  assert.equal(approvedAcc.openingBalancePaise, 0);

  const afterDash = await getCashBankDashboardSummary('shop');
  assert.equal(afterDash.kpis.unconfiguredOpeningAccountsCount, 0);
});

test('Phase 6.2: Reconciliation Queue RBAC, Cutoff Double-Count Block, Idempotency & Posting', async (t) => {
  const store = createPhase6Harness(t);
  const tokens = makeTokens();

  const bankId = new mongoose.Types.ObjectId();
  store.financialAccounts.set(String(bankId), {
    _id: bankId,
    tenantId: 'shop',
    accountCode: 'HDFC-MAIN',
    accountName: 'HDFC Main Bank',
    accountType: 'BANK',
    isDefaultBank: true,
    openingBalancePaise: 5000000,
    openingBalance: 50000,
    openingBalanceApproved: true,
    openingBalanceMode: 'CUTOFF_DATE',
    openingCutoffDate: '2026-12-18',
    openingBalanceDate: '2026-12-18',
    currentBalancePaise: 5000000,
    currentBalance: 50000,
    isActive: true,
  });

  const preCutoffItemId = new mongoose.Types.ObjectId();
  const postCutoffItemId = new mongoose.Types.ObjectId();
  store.reconciliationItems.set(String(preCutoffItemId), {
    _id: preCutoffItemId,
    tenantId: 'shop',
    queueKey: 'SPAY:6b23:precutoff',
    category: 'HISTORICAL_MONEY_MOVEMENT',
    sourceModule: 'SUPPLIER_PAYMENT',
    sourceId: 'spay-pre-1',
    sourceNumber: 'SPAY-20261217-0001',
    transactionDate: new Date('2026-12-17T10:00:00Z'),
    transactionDateKey: '2026-12-17',
    direction: 'MONEY_OUT',
    amountPaise: 10256189,
    amount: 102561.89,
    paymentMethod: 'Bank',
    suggestedAccountType: 'BANK',
    counterpartyName: 'Sri Rajasekar',
    reasonCode: 'MISSING_BANK_MAPPING',
    summary: 'Historical verified supplier payment without bank mapping',
    status: 'RECONCILIATION_REQUIRED',
  });
  store.reconciliationItems.set(String(postCutoffItemId), {
    _id: postCutoffItemId,
    tenantId: 'shop',
    queueKey: 'PAY:6b25:postcutoff',
    category: 'HISTORICAL_MONEY_MOVEMENT',
    sourceModule: 'CUSTOMER_CREDIT_RECOVERY',
    sourceId: 'pay-post-1',
    sourceNumber: 'PAY-20261218-0009',
    transactionDate: new Date('2026-12-18T11:00:00Z'),
    transactionDateKey: '2026-12-18',
    direction: 'MONEY_IN',
    amountPaise: 250000,
    amount: 2500,
    paymentMethod: 'UPI',
    suggestedAccountType: 'BANK',
    counterpartyName: 'Test Farmer',
    reasonCode: 'MISSING_BANK_MAPPING',
    summary: 'Post-cutoff unmapped receipt',
    status: 'RECONCILIATION_REQUIRED',
  });

  // Non-financial staff denied access to reconciliation queue
  const staffDeny = await fetch(`${baseUrl}/api/shop/finance/reconciliation-queue`, {
    headers: { Authorization: `Bearer ${tokens.billingStaff}` },
  });
  assert.equal(staffDeny.status, 403);

  // Authorized Admin lists queue and sees both items + summary counts
  const listRes = await fetch(`${baseUrl}/api/shop/finance/reconciliation-queue`, {
    headers: { Authorization: `Bearer ${tokens.owner}` },
  });
  assert.equal(listRes.status, 200);
  const listData = await listRes.json();
  assert.equal(listData.pagination.total, 2);
  assert.equal(listData.countsByStatus.RECONCILIATION_REQUIRED.count, 2);

  // Posting a PRE-cutoff item (2026-12-17 < openingCutoffDate 2026-12-18) must return 409 without altering balance
  const blockedPostRes = await fetch(`${baseUrl}/api/shop/finance/reconciliation-queue/${preCutoffItemId}/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({
      action: 'POST_TO_ACCOUNT',
      financialAccountId: String(bankId),
      reason: 'Attempting double count',
    }),
  });
  assert.equal(blockedPostRes.status, 409);
  const blockedErr = await blockedPostRes.json();
  assert.equal(blockedErr.code, 'PRE_CUTOFF_DOUBLE_COUNT_BLOCKED');
  assert.equal(store.financialAccounts.get(String(bankId))?.currentBalancePaise, 5000000);

  // Marking pre-cutoff item MARK_PRE_CUTOFF resolves it cleanly with ZERO cash/bank movement
  const preResolveRes = await fetch(`${baseUrl}/api/shop/finance/reconciliation-queue/${preCutoffItemId}/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({
      action: 'MARK_PRE_CUTOFF',
      reason: 'Included inside verified cutoff opening bank balance',
    }),
  });
  assert.equal(preResolveRes.status, 200);
  const preResolved = await preResolveRes.json();
  assert.equal(preResolved.item.status, 'MARKED_PRE_CUTOFF');
  assert.equal(store.financialTransactions.size, 0);

  // Re-resolving same item must fail cleanly with 409 ALREADY_RESOLVED
  const dupResolveRes = await fetch(`${baseUrl}/api/shop/finance/reconciliation-queue/${preCutoffItemId}/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({ action: 'DISMISS_AUDITED', reason: 'Duplicate try' }),
  });
  assert.equal(dupResolveRes.status, 409);
  assert.equal((await dupResolveRes.json()).code, 'RECONCILIATION_ALREADY_RESOLVED');

  // Posting ON-cutoff item (2026-12-18 >= 2026-12-18) posts canonical FinancialTransaction & increments balance
  const postOkRes = await fetch(`${baseUrl}/api/shop/finance/reconciliation-queue/${postCutoffItemId}/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({
      action: 'POST_TO_ACCOUNT',
      financialAccountId: String(bankId),
      reason: 'Mapped verified post-cutoff UPI receipt',
    }),
  });
  assert.equal(postOkRes.status, 200);
  const postOkData = await postOkRes.json();
  assert.equal(postOkData.item.status, 'POSTED_TO_ACCOUNT');
  assert.equal(store.financialAccounts.get(String(bankId))?.currentBalancePaise, 5250000); // 50,000 + 2,500
  assert.equal(store.financialTransactions.size, 1);
});

test('Phase 6.3: Reclassified Logistics Exclusion, MRP Fallback Sync & DayClose Denominations Validation', async (t) => {
  const store = createPhase6Harness(t);
  const tokens = makeTokens();

  // 1. Reclassified non-logistics expense (₹103,000) excluded from PO thirdPartyExpensesPaise
  const poId = new mongoose.Types.ObjectId();
  const breakdown = computePoPayableBreakdownPure({
    po: { _id: poId, status: 'CLOSED', subtotalPaise: 1000000, orderDate: new Date('2026-12-07') },
    activeOwnedGrns: [{ _id: new mongoose.Types.ObjectId(), purchaseOrderId: poId, totalExpectedCostPaise: 1000000 }],
    activeExpenses: [
      { _id: new mongoose.Types.ObjectId(), purchaseOrderId: poId, amountPaise: 150000, excludedFromLogisticsCost: false },
      { _id: new mongoose.Types.ObjectId(), purchaseOrderId: poId, amountPaise: 10300000, excludedFromLogisticsCost: true },
    ],
    supplierPayments: [],
  });
  assert.equal(breakdown.thirdPartyExpensesPaise, 150000);
  assert.equal(breakdown.totalLandedCostPaise, 1150000);

  // 2. recomputeProductProcurementSync preserves latestReceivedMrpPaise via latestReceivedMrpObs fallback
  const prodId = new mongoose.Types.ObjectId();
  const supId = new mongoose.Types.ObjectId();
  const gr1Id = new mongoose.Types.ObjectId();
  const gr2Id = new mongoose.Types.ObjectId();
  store.suppliers.set(String(supId), { _id: supId, name: 'Sri Rajasekar', code: 'SUP-01' });
  store.products.set(String(prodId), {
    _id: prodId,
    name: 'Blanca-1mm',
    packageSize: 25,
    baseStockUnit: 'kg',
    packageUnit: 'Bag',
    gstRate: 0,
    taxVerified: false,
  });
  store.goodsReceipts.set(String(gr1Id), {
    _id: gr1Id,
    receiptNumber: 'GR-20261217-0001',
    supplierId: supId,
    receivedAt: new Date('2026-12-17T08:00:00Z'),
    items: [{ productId: prodId, acceptedPackages: 10, acceptedBaseQty: 250, ratePerPackagePaise: 247500, mrpPaise: 312000 }],
  });
  store.goodsReceipts.set(String(gr2Id), {
    _id: gr2Id,
    receiptNumber: 'GR-20261217-0002',
    supplierId: supId,
    receivedAt: new Date('2026-12-17T09:00:00Z'),
    items: [{ productId: prodId, acceptedPackages: 10, acceptedBaseQty: 250, ratePerPackagePaise: 247500 }], // missing MRP on newer GRN
  });
  await recomputeProductProcurementSync({ productId: prodId });
  const syncedProd = store.products.get(String(prodId));
  assert.equal(syncedProd.latestReceivedMrpPaise, 312000);
  assert.equal(syncedProd.taxVerified, false);

  // 3. DayClose denomination normalization populates both canonical Mongoose keys and UI aliases cleanly
  const dcRes = await fetch(`${baseUrl}/api/shop/dayclose`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.billingStaff}` },
    body: JSON.stringify({
      date: '2026-12-18',
      physicalCount: {},
      openingCash: 1000,
      denominations: [{ denominationPaise: 50000, denominationLabel: '₹500', count: 2 }],
    }),
  });
  assert.equal(dcRes.status, 201);
  const dcDoc = await dcRes.json();
  assert.equal(dcDoc.denominations[0].noteValuePaise, 50000);
  assert.equal(dcDoc.denominations[0].subtotalPaise, 100000);
  assert.equal(dcDoc.denominations[0].denominationPaise, 50000);
  assert.equal(dcDoc.denominations[0].totalPaise, 100000);
  const realSchemaErr = new DayClose(dcDoc).validateSync();
  assert.equal(realSchemaErr, undefined);
});
