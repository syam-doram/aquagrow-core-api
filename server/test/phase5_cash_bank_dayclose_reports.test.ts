import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import { ROLES } from '../constants/roles.js';
import { Batch, DayClose, Invoice, LedgerEntry, Payment, Product } from '../db.js';
import { AdminUser } from '../models/adminUser.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { ConsignmentSettlement } from '../models/consignmentSettlement.js';
import { ShopCulture } from '../models/culture.js';
import { FinancialAccount } from '../models/financialAccount.js';
import { FinancialTransaction } from '../models/financialTransaction.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { SaleReturn } from '../models/saleReturn.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { ShopAttendance } from '../models/shopAttendance.js';
import { ShopExpenseCategory } from '../models/shopExpenseCategory.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { ShopGeneralExpense } from '../models/shopGeneralExpense.js';
import { ShopPayrollPayment, ShopPayrollRecord, ShopSalaryAdvance } from '../models/shopPayroll.js';
import { StockMovement } from '../models/stockMovement.js';
import { Supplier } from '../models/supplier.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import { SupplierPurchaseInvoice } from '../models/supplierPurchaseInvoice.js';
import { SupplierReturn } from '../models/supplierReturn.js';
import { createSaleInvoice, createSaleReturn, recordPaymentOrCreditCollection } from '../services/billingService.js';
import {
  postExternalSourceMovement,
  postFinancialTransaction,
} from '../services/cashBankService.js';
import { recordSalaryAdvance, recordPayrollPayment } from '../services/hrmsShopService.js';
import {
  allocateSupplierAdvance,
  computeSupplierDirectoryMetricsBatch,
  recordPurchaseExpensePayment,
  reversePurchaseExpense,
  reverseSupplierPayment,
  updateSupplierChequeStatus,
  verifySupplierPayment,
} from '../services/supplierPayableService.js';
import { approveAndExecuteSupplierReturn, settleConsignmentStock } from '../services/supplierReturnService.js';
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
  if (Array.isArray(actual)) {
    return actual.some((el) => valueMatchesCond(el, cond));
  }
  const nActual = normalizeVal(actual);
  if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId)) {
    if ('$in' in cond) return new Set((cond.$in || []).map(normalizeVal)).has(nActual);
    if ('$nin' in cond) return !new Set((cond.$nin || []).map(normalizeVal)).has(nActual);
    if ('$ne' in cond) return nActual !== normalizeVal(cond.$ne);
    if ('$gt' in cond) return Number(actual || 0) > Number(cond.$gt);
    if ('$lt' in cond) return nActual < normalizeVal(cond.$lt);
    if ('$gte' in cond) return nActual >= normalizeVal(cond.$gte);
    if ('$lte' in cond) return nActual <= normalizeVal(cond.$lte);
    if ('$regex' in cond) {
      const rx = cond.$regex instanceof RegExp ? cond.$regex : new RegExp(cond.$regex, cond.$options || 'i');
      return rx.test(String(actual ?? ''));
    }
  }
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

function createPhase5Harness(t: any) {
  const store = {
    companies: new Map<string, any>(),
    suppliers: new Map<string, any>(),
    products: new Map<string, any>(),
    batches: new Map<string, any>(),
    purchaseOrders: new Map<string, any>(),
    goodsReceipts: new Map<string, any>(),
    supplierInvoices: new Map<string, any>(),
    supplierPayments: new Map<string, any>(),
    purchaseExpenses: new Map<string, any>(),
    supplierReturns: new Map<string, any>(),
    consignmentSettlements: new Map<string, any>(),
    farmers: new Map<string, any>(),
    cultures: new Map<string, any>(),
    invoices: new Map<string, any>(),
    payments: new Map<string, any>(),
    ledgerEntries: new Map<string, any>(),
    saleReturns: new Map<string, any>(),
    dayCloses: new Map<string, any>(),
    expenseCategories: new Map<string, any>(),
    generalExpenses: new Map<string, any>(),
    payrollRecords: new Map<string, any>(),
    salaryAdvances: new Map<string, any>(),
    payrollPayments: new Map<string, any>(),
    attendance: new Map<string, any>(),
    staffUsers: new Map<string, any>(),
    financialAccounts: new Map<string, any>(),
    financialTransactions: new Map<string, any>(),
    stockMovements: [] as any[],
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
    q.skip = (n: number) => {
      if (Array.isArray(val)) return wrapQuery(val.slice(n));
      return q;
    };
    q.limit = (n: number) => {
      if (Array.isArray(val)) return wrapQuery(val.slice(0, n));
      return q;
    };
    q.select = () => q;
    q.lean = () => q;
    q.populate = (field?: string) => {
      const pop = (doc: any) => {
        if (!doc) return;
        if ((!field || String(field).includes('supplierId')) && doc.supplierId && !(doc.supplierId as any).name) {
          const s = store.suppliers.get(String(doc.supplierId));
          if (s) doc.supplierId = deepClone(s);
        }
        if (String(field) === 'items.productId' && Array.isArray(doc.items)) {
          for (const it of doc.items) {
            if (it.productId && !(it.productId as any).name) {
              const p = store.products.get(String(it.productId));
              if (p) it.productId = deepClone(p);
            }
          }
        }
      };
      if (Array.isArray(val)) val.forEach(pop);
      else pop(val);
      return q;
    };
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
      const list = Array.from(map.values()).filter((d) => matchesFilter(d, filter));
      const hit = list[0];
      const q: any = wrapQuery(hit ? attachSave(map, hit) : null);
      q.sort = (spec: any) => {
        if (list.length > 1 && spec && typeof spec === 'object') {
          const entries = Object.entries(spec);
          list.sort((a: any, b: any) => {
            for (const [field, dir] of entries) {
              const va = normalizeVal(getPathValue(a, field)) ?? 0;
              const vb = normalizeVal(getPathValue(b, field)) ?? 0;
              if (va < vb) return Number(dir) >= 0 ? -1 : 1;
              if (va > vb) return Number(dir) >= 0 ? 1 : -1;
            }
            return 0;
          });
        }
        return wrapQuery(list[0] ? attachSave(map, list[0]) : null);
      };
      return q;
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
  t.mock.method(AuditLog, 'find', (filter: any = {}) => {
    return wrapQuery(store.auditLogs.filter((a) => matchesFilter(a, filter)).map(deepClone));
  });

  bindMapModel(CompanyMaster, store.companies);
  bindMapModel(Supplier, store.suppliers, { withSaveOnFind: true });
  bindMapModel(Product, store.products, { withSaveOnFind: true });
  bindMapModel(Batch, store.batches, { withSaveOnFind: true });
  bindMapModel(PurchaseOrder, store.purchaseOrders, { withSaveOnFind: true });
  bindMapModel(GoodsReceipt, store.goodsReceipts, { withSaveOnFind: true });
  bindMapModel(SupplierPurchaseInvoice, store.supplierInvoices, { withSaveOnFind: true });
  bindMapModel(SupplierPayment, store.supplierPayments, { withSaveOnFind: true });
  bindMapModel(PurchaseExpense, store.purchaseExpenses, { withSaveOnFind: true });
  bindMapModel(SupplierReturn, store.supplierReturns, { withSaveOnFind: true });
  bindMapModel(ConsignmentSettlement, store.consignmentSettlements, { withSaveOnFind: true });
  bindMapModel(ShopFarmer, store.farmers, { withSaveOnFind: true });
  bindMapModel(ShopCulture, store.cultures, { withSaveOnFind: true });
  bindMapModel(Invoice, store.invoices, { withSaveOnFind: true });
  bindMapModel(Payment, store.payments, { withSaveOnFind: true });
  bindMapModel(LedgerEntry, store.ledgerEntries);
  bindMapModel(SaleReturn, store.saleReturns, { withSaveOnFind: true });
  bindMapModel(DayClose, store.dayCloses, { withSaveOnFind: true });
  bindMapModel(ShopExpenseCategory, store.expenseCategories, { withSaveOnFind: true });
  bindMapModel(ShopGeneralExpense, store.generalExpenses, { withSaveOnFind: true });
  bindMapModel(ShopPayrollRecord, store.payrollRecords, { withSaveOnFind: true });
  bindMapModel(ShopSalaryAdvance, store.salaryAdvances, { withSaveOnFind: true });
  bindMapModel(ShopPayrollPayment, store.payrollPayments, { withSaveOnFind: true });
  bindMapModel(ShopAttendance, store.attendance);
  bindMapModel(AdminUser, store.staffUsers);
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
          throw Object.assign(new Error('E11000 duplicate key error on sourceEventKey'), { code: 11000 });
        }
      }
    },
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

  t.mock.method(ShopExpenseCategory, 'insertMany', async (docs: any[]) => {
    const created: any[] = [];
    for (const d of docs) {
      const id = d._id || new mongoose.Types.ObjectId();
      const doc = { _id: id, ...deepClone(d), isActive: d.isActive !== false };
      store.expenseCategories.set(String(id), doc);
      created.push(doc);
    }
    return created;
  });

  t.mock.method(Supplier, 'findByIdAndUpdate', (id: any, update: any) => {
    const s = store.suppliers.get(String(id));
    if (!s) return wrapQuery(null);
    if (update.$inc?.outstandingPayablePaise != null) {
      s.outstandingPayablePaise = (s.outstandingPayablePaise || 0) + update.$inc.outstandingPayablePaise;
    }
    if (update.$set) Object.assign(s, deepClone(update.$set));
    store.suppliers.set(String(s._id), s);
    return wrapQuery(attachSave(store.suppliers, s));
  });

  t.mock.method(ShopFarmer, 'findOneAndUpdate', (filter: any, update: any) => {
    const f = Array.from(store.farmers.values()).find((d) => matchesFilter(d, filter));
    if (!f) return wrapQuery(null);
    if (update.$inc?.totalCreditPaise != null) {
      f.totalCreditPaise = (f.totalCreditPaise || 0) + update.$inc.totalCreditPaise;
      f.totalCredit = f.totalCreditPaise / 100;
    }
    if (update.$set) Object.assign(f, deepClone(update.$set));
    store.farmers.set(String(f._id), f);
    return wrapQuery(attachSave(store.farmers, f));
  });

  t.mock.method(Product, 'findOneAndUpdate', (filter: any, update: any) => {
    const p = Array.from(store.products.values()).find((d) => matchesFilter(d, filter));
    if (!p) return wrapQuery(null);
    if (update.$inc?.stockQuantity != null) p.stockQuantity = (p.stockQuantity || 0) + update.$inc.stockQuantity;
    if (update.$set) Object.assign(p, deepClone(update.$set));
    store.products.set(String(p._id), p);
    return wrapQuery(attachSave(store.products, p));
  });

  t.mock.method(Batch, 'findOneAndUpdate', (filter: any, update: any) => {
    const b = Array.from(store.batches.values()).find((d) => matchesFilter(d, filter));
    if (!b) return wrapQuery(null);
    if (update.$inc?.availableQuantity != null) {
      b.availableQuantity = (b.availableQuantity || 0) + update.$inc.availableQuantity;
    }
    if (update.$set) Object.assign(b, deepClone(update.$set));
    store.batches.set(String(b._id), b);
    return wrapQuery(attachSave(store.batches, b));
  });

  t.mock.method(StockMovement, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    for (const d of arr) store.stockMovements.push(deepClone(d));
    return arr;
  });

  return store;
}

function makeTokens() {
  const ownerId = new mongoose.Types.ObjectId().toString();
  const financeId = new mongoose.Types.ObjectId().toString();
  const billingId = new mongoose.Types.ObjectId().toString();
  const managerId = new mongoose.Types.ObjectId().toString();
  return {
    ownerId,
    financeId,
    billingId,
    owner: signAccess({ id: ownerId, role: ROLES.OWNER, col: 'admin', name: 'Owner User', tenantId: 'shop' }),
    finance: signAccess({ id: financeId, role: ROLES.FINANCE_ADMIN, col: 'admin', name: 'Finance Officer', tenantId: 'shop' }),
    billingStaff: signAccess({ id: billingId, role: ROLES.BILLING_STAFF, col: 'staff', name: 'Billing Counter', tenantId: 'shop' }),
    shopManager: signAccess({ id: managerId, role: ROLES.SHOP_MANAGER, col: 'staff', name: 'Shop Manager', tenantId: 'shop' }),
  };
}

test('Phase 5.1: Account Master, Masking, Opening Approval, External Reconciliation & Adjustment', async (t) => {
  createPhase5Harness(t);
  const tokens = makeTokens();

  // Create Cash Counter (defaults to zero, not invented)
  const cashRes = await fetch(`${baseUrl}/api/shop/finance/accounts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({
      accountCode: 'CASH-MAIN',
      accountName: 'Shop Cash Counter',
      accountType: 'CASH_COUNTER',
      isDefaultCashCounter: true,
    }),
  });
  assert.equal(cashRes.status, 201);
  const { account: cashAcc } = await cashRes.json();
  assert.equal(cashAcc.openingBalancePaise, 0);
  assert.equal(cashAcc.currentBalancePaise, 0);

  // Create Bank Account with full account number -> stored masked XXXX7890
  const bankRes = await fetch(`${baseUrl}/api/shop/finance/accounts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({
      accountCode: 'HDFC-OP',
      accountName: 'HDFC Main Operating',
      accountType: 'BANK',
      isDefaultBank: true,
      bankName: 'HDFC Bank',
      accountHolderName: 'Kakatiya Aqua Needs',
      accountNumber: '1234567890',
      ifscCode: 'HDFC0001234',
    }),
  });
  assert.equal(bankRes.status, 201);
  const { account: bankAcc } = await bankRes.json();
  assert.equal(bankAcc.maskedAccountNumber, 'XXXX7890');
  assert.equal(bankAcc.accountNumber, undefined);

  // Create UPI Clearing Account configured directToLinkedBank: true (not counted as separate cash asset)
  const upiRes = await fetch(`${baseUrl}/api/shop/finance/accounts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({
      accountCode: 'UPI-HDFC',
      accountName: 'PhonePe Direct Settlement',
      accountType: 'UPI_CLEARING',
      directToLinkedBank: true,
      linkedBankAccountId: bankAcc._id,
      upiId: 'kakatiya@ybl',
    }),
  });
  assert.equal(upiRes.status, 201);

  // Approve Opening Balance for Cash Counter (Rs 5,000) -> approved & balanced
  const openRes = await fetch(`${baseUrl}/api/shop/finance/accounts/${cashAcc._id}/approve-opening`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({
      openingBalance: 5000,
      openingBalanceDate: '2026-12-10',
      reason: 'Owner verified physical float at Phase 5 go-live',
    }),
  });
  assert.equal(openRes.status, 200);
  const { account: approvedCash } = await openRes.json();
  assert.equal(approvedCash.openingBalancePaise, 500000);
  assert.equal(approvedCash.currentBalancePaise, 500000);
  assert.equal(approvedCash.openingBalanceApproved, true);

  // External statement reconciliation stays distinct from book balance
  const recRes = await fetch(`${baseUrl}/api/shop/finance/accounts/${bankAcc._id}/reconcile-statement`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
    body: JSON.stringify({
      externalReconciledBalance: 12500,
      externalStatementDate: '2026-12-18',
      externalStatementNote: 'HDFC passbook physical check',
    }),
  });
  assert.equal(recRes.status, 200);
  const { account: recBank } = await recRes.json();
  assert.equal(recBank.currentBalancePaise, 0);
  assert.equal(recBank.externalReconciledBalancePaise, 1250000);

  // Balance adjustment requires reason and posts register entry
  const noReasonAdj = await fetch(`${baseUrl}/api/shop/finance/accounts/${bankAcc._id}/adjust`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({ direction: 'MONEY_IN', amount: 100 }),
  });
  assert.equal(noReasonAdj.status, 400);

  const adjRes = await fetch(`${baseUrl}/api/shop/finance/accounts/${bankAcc._id}/adjust`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({
      direction: 'MONEY_IN',
      amount: 1000,
      adjustmentDate: '2026-12-18',
      reason: 'Bank interest credit',
      idempotencyKey: 'adj-bank-1',
    }),
  });
  assert.equal(adjRes.status, 201);
  const { account: afterAdj } = await adjRes.json();
  assert.equal(afterAdj.currentBalancePaise, 100000);
});

test('Phase 5.2: Sales (Cash/UPI/Credit-Only), Farmer Recovery, Sale Refund, Transfers, Capital/Loan & P&L Exclusion', async (t) => {
  const store = createPhase5Harness(t);
  const tokens = makeTokens();

  const cashAccId = new mongoose.Types.ObjectId();
  const bankAccId = new mongoose.Types.ObjectId();
  store.financialAccounts.set(String(cashAccId), {
    _id: cashAccId,
    tenantId: 'shop',
    accountCode: 'CASH-MAIN',
    accountName: 'Shop Cash Counter',
    accountType: 'CASH_COUNTER',
    isDefaultCashCounter: true,
    openingBalancePaise: 0,
    openingBalanceStatus: 'APPROVED',
    currentBalancePaise: 0,
    isActive: true,
  });
  store.financialAccounts.set(String(bankAccId), {
    _id: bankAccId,
    tenantId: 'shop',
    accountCode: 'HDFC-OP',
    accountName: 'HDFC Operating',
    accountType: 'BANK',
    isDefaultBank: true,
    openingBalancePaise: 0,
    openingBalanceStatus: 'APPROVED',
    currentBalancePaise: 0,
    isActive: true,
  });
  const upiAccId = new mongoose.Types.ObjectId();
  store.financialAccounts.set(String(upiAccId), {
    _id: upiAccId,
    tenantId: 'shop',
    accountCode: 'UPI-DIRECT',
    accountName: 'Shop UPI Direct to HDFC',
    accountType: 'UPI_CLEARING',
    isDefaultUpi: true,
    directToLinkedBank: true,
    linkedBankAccountId: bankAccId,
    openingBalancePaise: 0,
    openingBalanceStatus: 'APPROVED',
    currentBalancePaise: 0,
    isActive: true,
  });

  const farmerId = new mongoose.Types.ObjectId();
  store.farmers.set(String(farmerId), {
    _id: farmerId,
    tenantId: 'shop',
    farmerCode: 'FRM-001',
    name: 'Rama Rao',
    phoneNumber: '9876543210',
    creditStatus: 'approved',
    creditLimitPaise: 5000000,
    totalCreditPaise: 0,
    totalCredit: 0,
    creditApproval: {
      status: 'approved',
      approvedLimitPaise: 5000000,
      agreementNumber: 'AGR-001',
      agreementDocumentUrl: 'https://example.local/agr.pdf',
    },
    agreementDocs: [
      {
        documentType: 'credit_agreement',
        documentNumber: 'AGR-001',
        status: 'verified',
        validUntil: new Date('2030-01-01'),
      },
    ],
    isActive: true,
  });
  const cultureId = new mongoose.Types.ObjectId();
  store.cultures.set(String(cultureId), {
    _id: cultureId,
    tenantId: 'shop',
    farmerId,
    cultureCode: 'CUL-001',
    cropType: 'Vannamei',
    status: 'active',
  });
  const prodId = new mongoose.Types.ObjectId();
  store.products.set(String(prodId), {
    _id: prodId,
    name: 'NutriPro Feed',
    sku: 'NP-25',
    packageType: 'Bag',
    packSize: 25,
    packSizeUnit: 'kg',
    baseStockUnit: 'kg',
    baseUnitsPerPackage: 25,
    stockQuantity: 250,
    gstRate: 0,
    taxVerified: true,
    hsnCode: '23099090',
    taxBasis: 'inclusive',
    sellingTaxBasis: 'inclusive',
    mrpPaise: 100000,
    purchaseRatePaise: 70000,
    landedCostPerUnitPaise: 2800, // 25kg * 2800p = Rs 700 per bag
    approvedSellingRatePaise: 90000,
    approvedSellingRate: 900,
    cashSellingRatePaise: 90000,
    cashSellingRate: 900,
    creditSellingRatePaise: 95000,
    creditSellingRate: 950,
    cashSellingPricePaise: 90000,
    creditSellingPricePaise: 95000,
    isActive: true,
    pricingApproved: true,
  });
  const batchId = new mongoose.Types.ObjectId();
  store.batches.set(String(batchId), {
    _id: batchId,
    productId: prodId,
    batchNumber: 'B-001',
    expiryDate: new Date('2027-12-31'),
    quantity: 250,
    availableQuantity: 250,
    landedCostPerUnitPaise: 2800,
    status: 'active',
  });

  // 1. Split sale: 2 bags @ Rs 900 = Rs 1,800 -> Cash Rs 1,000 + UPI Rs 800 (UPI routes directly to linked HDFC Bank!)
  const splitSale = await createSaleInvoice({
    tenantId: 'shop',
    farmerId: String(farmerId),
    billingMode: 'cash',
    payment: {
      method: 'Mixed',
      allocations: [
        { method: 'Cash', amount: 1000 },
        { method: 'UPI', amount: 800 },
      ],
    },
    items: [{ productId: String(prodId), quantity: 2 }],
    createdBy: tokens.billingId,
  });
  assert.equal(splitSale.invoice.totalAmountPaise, 180000);
  assert.equal(store.financialAccounts.get(String(cashAccId)).currentBalancePaise, 100000);
  assert.equal(store.financialAccounts.get(String(bankAccId)).currentBalancePaise, 80000);
  assert.equal(store.financialAccounts.get(String(upiAccId)).currentBalancePaise, 0);

  // 2. Pure Credit sale: 2 bags @ Rs 950 = Rs 1,900 -> ZERO Cash/Bank movement!
  const txCountBeforeCredit = store.financialTransactions.size;
  const creditSale = await createSaleInvoice({
    tenantId: 'shop',
    farmerId: String(farmerId),
    cultureId: String(cultureId),
    billingMode: 'credit',
    payment: { method: 'Credit' },
    items: [{ productId: String(prodId), quantity: 2 }],
    createdBy: tokens.billingId,
  });
  assert.equal(creditSale.invoice.creditAmountPaise, 190000);
  assert.equal(store.financialTransactions.size, txCountBeforeCredit);

  // Also test separate UPI Clearing mode (directToLinkedBank: false) + UPI_SETTLEMENT transfer to Bank without double counting!
  const sepUpiId = new mongoose.Types.ObjectId();
  store.financialAccounts.set(String(sepUpiId), {
    _id: sepUpiId,
    tenantId: 'shop',
    accountCode: 'UPI-CLEARING-SEP',
    accountName: 'BharatPe Clearing Pool',
    accountType: 'UPI_CLEARING',
    directToLinkedBank: false,
    linkedBankAccountId: bankAccId,
    openingBalancePaise: 0,
    openingBalanceStatus: 'APPROVED',
    currentBalancePaise: 0,
    isActive: true,
  });
  await createSaleInvoice({
    tenantId: 'shop',
    farmerId: String(farmerId),
    billingMode: 'cash',
    payment: {
      method: 'UPI',
      allocations: [{ method: 'UPI', amount: 900, financialAccountId: String(sepUpiId) }],
    },
    items: [{ productId: String(prodId), quantity: 1 }],
    createdBy: tokens.billingId,
  });
  assert.equal(store.financialAccounts.get(String(sepUpiId)).currentBalancePaise, 90000);
  const upiSettleRes = await fetch(`${baseUrl}/api/shop/finance/transfers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({
      fromAccountId: String(sepUpiId),
      toAccountId: String(bankAccId),
      amount: 900,
      transferType: 'UPI_SETTLEMENT',
      idempotencyKey: 'upi-settle-1',
    }),
  });
  assert.equal(upiSettleRes.status, 201);
  assert.equal(store.financialAccounts.get(String(sepUpiId)).currentBalancePaise, 0);
  assert.equal(store.financialAccounts.get(String(bankAccId)).currentBalancePaise, 170000); // 800 + 900 = 1,700 (later assertions shifted by +900 -> 4,470,000p & netRevenue +90,000p)

  // 3. Farmer Credit Recovery Rs 900 Cash -> hits Cash Counter, NOT P&L revenue
  await recordPaymentOrCreditCollection({
    tenantId: 'shop',
    farmerId: String(farmerId),
    amount: 900,
    method: 'Cash',
    createdBy: tokens.billingId,
  });
  assert.equal(store.financialAccounts.get(String(cashAccId)).currentBalancePaise, 190000);

  // 4. Cash Deposit Transfer Rs 500 Cash -> HDFC Bank (dual-leg + duplicate idempotency blocked)
  const trPayload = {
    fromAccountId: String(cashAccId),
    toAccountId: String(bankAccId),
    amount: 500,
    transferDate: new Date().toISOString().slice(0, 10),
    transferType: 'CASH_TO_BANK',
    notes: 'Evening bank deposit',
    idempotencyKey: 'tr-cash-bank-1',
  };
  const tr1 = await fetch(`${baseUrl}/api/shop/finance/transfers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify(trPayload),
  });
  assert.equal(tr1.status, 201);
  // Replay with same idempotencyKey -> returns 200 idempotently, zero duplicate posting!
  const tr2 = await fetch(`${baseUrl}/api/shop/finance/transfers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify(trPayload),
  });
  assert.equal(tr2.status, 200);
  assert.equal(store.financialAccounts.get(String(cashAccId)).currentBalancePaise, 140000);
  assert.equal(store.financialAccounts.get(String(bankAccId)).currentBalancePaise, 220000);

  // 5. Capital Contribution Rs 50,000 + Loan Principal Repayment Rs 10,000 (excluded from Operating Profit!)
  const capRes = await fetch(`${baseUrl}/api/shop/finance/entries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({
      entryType: 'CAPITAL_CONTRIBUTION',
      financialAccountId: String(bankAccId),
      amount: 50000,
      paymentMethod: 'Bank',
      counterpartyName: 'Owner Capital',
      idempotencyKey: 'cap-1',
    }),
  });
  assert.equal(capRes.status, 201);
  const loanRepRes = await fetch(`${baseUrl}/api/shop/finance/entries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({
      entryType: 'LOAN_REPAYMENT',
      financialAccountId: String(bankAccId),
      amount: 10000,
      paymentMethod: 'Bank',
      counterpartyName: 'SBI Mudra Loan',
      idempotencyKey: 'loan-rep-1',
    }),
  });
  assert.equal(loanRepRes.status, 201);
  // Bank balance = 2,200 + 50,000 - 10,000 = 42,200 (4,220,000p)
  assert.equal(store.financialAccounts.get(String(bankAccId)).currentBalancePaise, 4220000);

  // 6. Cash Sale Refund (1 bag = Rs 900) reduces Cash Counter cleanly (1,400 - 900 = Rs 500)
  await createSaleReturn({
    tenantId: 'shop',
    invoiceId: String(splitSale.invoice._id),
    refundMethod: 'Cash',
    items: [{ productId: String(prodId), quantity: 1, condition: 'resalable' }],
    reason: 'Damaged seal',
    approvedBy: tokens.ownerId,
    createdBy: tokens.ownerId,
  });
  assert.equal(store.financialAccounts.get(String(cashAccId)).currentBalancePaise, 50000);

  // 7. Extensible external source hook (Phase 4 Buyer Payment future integration)
  const hookRes = await postExternalSourceMovement({
    tenantId: 'shop',
    sourceModule: 'BUYER_PAYMENT_HOOK',
    sourceId: new mongoose.Types.ObjectId(),
    sourceNumber: 'BPAY-STUB-01',
    sourceEventKey: 'BUYER_PMT_VERIFIED',
    direction: 'MONEY_IN',
    amountPaise: 250000,
    paymentMethod: 'Bank',
    counterpartyType: 'BUYER',
    counterpartyName: 'Coastal Exports',
    recordedBy: tokens.financeId,
    verifiedBy: tokens.financeId,
  });
  assert.equal(hookRes._idempotent, false);
  assert.equal(store.financialAccounts.get(String(bankAccId)).currentBalancePaise, 4470000);

  // 8. Operating profit excludes Credit Recoveries, Transfers, Capital & Loan Principal!
  const today = new Date().toISOString().slice(0, 10);
  const opRes = await fetch(`${baseUrl}/api/shop/reports/operating-profit?from=${today}&to=${today}`, {
    headers: { Authorization: `Bearer ${tokens.owner}` },
  });
  assert.equal(opRes.status, 200);
  const op = await opRes.json();
  // Gross sales = Rs 1,800 + Rs 1,900 + Rs 900 = Rs 4,600 (460,000p); Return = Rs 900 (90,000p) -> Net Revenue = Rs 3,700 (370,000p)
  assert.equal(op.pnl.netRevenuePaise, 370000);
  assert.equal(op.excludedNonPnlMovements.creditRecoveriesPaise, 90000);
  assert.equal(op.excludedNonPnlMovements.capitalContributionsPaise, 5000000);
  assert.equal(op.excludedNonPnlMovements.loanPrincipalRepaymentsPaise, 1000000);
  assert.equal(op.excludedNonPnlMovements.internalTransfersPaise, 140000);

  // 9. Duplicate direct call to postFinancialTransaction with same (sourceModule, sourceId, sourceEventKey) returns idempotently without double balance update
  const srcId = new mongoose.Types.ObjectId();
  const balBefore = store.financialAccounts.get(String(cashAccId)).currentBalancePaise;
  await postFinancialTransaction({
    sourceModule: 'CAPITAL_CONTRIBUTION',
    sourceId: srcId,
    sourceEventKey: 'EV-DUP-1',
    financialAccountId: String(cashAccId),
    direction: 'MONEY_IN',
    amountPaise: 10000,
    paymentMethod: 'Cash',
    recordedBy: tokens.ownerId,
  });
  const dupCall = await postFinancialTransaction({
    sourceModule: 'CAPITAL_CONTRIBUTION',
    sourceId: srcId,
    sourceEventKey: 'EV-DUP-1',
    financialAccountId: String(cashAccId),
    direction: 'MONEY_IN',
    amountPaise: 10000,
    paymentMethod: 'Cash',
    recordedBy: tokens.ownerId,
  });
  assert.equal(dupCall._idempotent, true);
  assert.equal(store.financialAccounts.get(String(cashAccId)).currentBalancePaise, balBefore + 10000);
});

test('Phase 5.3: Supplier Payments, Advance Allocation (No 2nd Outflow), Uncleared/Bounced Cheques, Freight, Expenses & Payroll', async (t) => {
  const store = createPhase5Harness(t);
  const tokens = makeTokens();

  const cashAccId = new mongoose.Types.ObjectId();
  const bankAccId = new mongoose.Types.ObjectId();
  store.financialAccounts.set(String(cashAccId), {
    _id: cashAccId,
    tenantId: 'shop',
    accountCode: 'CASH-MAIN',
    accountName: 'Shop Cash Counter',
    accountType: 'CASH_COUNTER',
    isDefaultCashCounter: true,
    openingBalancePaise: 5000000,
    openingBalanceStatus: 'APPROVED',
    currentBalancePaise: 5000000,
    isActive: true,
  });
  store.financialAccounts.set(String(bankAccId), {
    _id: bankAccId,
    tenantId: 'shop',
    accountCode: 'HDFC-OP',
    accountName: 'HDFC Operating',
    accountType: 'BANK',
    isDefaultBank: true,
    openingBalancePaise: 10000000,
    openingBalanceStatus: 'APPROVED',
    currentBalancePaise: 10000000,
    isActive: true,
  });

  const supId = new mongoose.Types.ObjectId();
  store.suppliers.set(String(supId), {
    _id: supId,
    code: 'SUP-01',
    name: 'AquaTech Feeds',
    phoneNumber: '9888877777',
    outstandingPayablePaise: 2000000,
    unallocatedAdvancePaise: 0,
    isActive: true,
  });
  const supProdId = new mongoose.Types.ObjectId();
  store.products.set(String(supProdId), {
    _id: supProdId,
    name: 'Returnable Feed',
    baseStockUnit: 'kg',
    stockQuantity: 10,
    isActive: true,
  });
  const poId = new mongoose.Types.ObjectId();
  store.purchaseOrders.set(String(poId), {
    _id: poId,
    poNumber: 'PO-20261218-0001',
    supplierId: supId,
    status: 'RECEIVED',
    confirmedPayablePaise: 2000000,
    totalReceivedAmountPaise: 2000000,
    totalExpectedAmountPaise: 2000000,
    paidAmountPaise: 0,
    balancePaise: 2000000,
    items: [{ productId: supProdId, orderedQty: 20, receivedQty: 20, agreedRatePaise: 100000, lineTotalPaise: 2000000 }],
  });
  const grnId = new mongoose.Types.ObjectId();
  store.goodsReceipts.set(String(grnId), {
    _id: grnId,
    grnNumber: 'GRN-001',
    purchaseOrderId: poId,
    supplierId: supId,
    status: 'posted',
    totalLandedCostPaise: 2000000,
    totalGoodsAmountPaise: 2000000,
    items: [{ productId: supProdId, acceptedQty: 20, agreedRatePaise: 100000, lineTotalPaise: 2000000 }],
  });

  // 1. Pending Verification Supplier Payment -> ZERO register outflow!
  const pendingPayId = new mongoose.Types.ObjectId();
  store.supplierPayments.set(String(pendingPayId), {
    _id: pendingPayId,
    paymentNumber: 'SPAY-PEND-1',
    supplierId: supId,
    purchaseOrderId: poId,
    amountPaise: 500000,
    amount: 5000,
    method: 'Cash',
    paidAt: new Date(),
    verificationStatus: 'PENDING_VERIFICATION',
    financialAccountId: cashAccId,
    poAllocations: [{ purchaseOrderId: poId, allocatedAmountPaise: 500000 }],
  });
  assert.equal(store.financialTransactions.size, 0);

  // Verify it -> Cash drops Rs 5,000
  await verifySupplierPayment({
    tenantId: 'shop',
    paymentId: String(pendingPayId),
    actorId: tokens.ownerId,
    financialAccountId: String(cashAccId),
  });
  assert.equal(store.financialAccounts.get(String(cashAccId)).currentBalancePaise, 4500000);

  // 2. Uncleared Cheque Supplier Payment -> ZERO Bank outflow until CLEARED -> BOUNCED creates counter-entry reversal!
  const chqPayId = new mongoose.Types.ObjectId();
  store.supplierPayments.set(String(chqPayId), {
    _id: chqPayId,
    paymentNumber: 'SPAY-CHQ-1',
    supplierId: supId,
    purchaseOrderId: poId,
    amountPaise: 400000,
    amount: 4000,
    method: 'Cheque',
    chequeNumber: '445566',
    chequeClearanceStatus: 'PENDING_CLEARANCE',
    paidAt: new Date(),
    verificationStatus: 'VERIFIED',
    financialAccountId: bankAccId,
    poAllocations: [{ purchaseOrderId: poId, allocatedAmountPaise: 400000 }],
  });
  assert.equal(store.financialAccounts.get(String(bankAccId)).currentBalancePaise, 10000000);

  await updateSupplierChequeStatus({
    tenantId: 'shop',
    paymentId: String(chqPayId),
    chequeClearanceStatus: 'CLEARED',
    actorId: tokens.financeId,
  });
  assert.equal(store.financialAccounts.get(String(bankAccId)).currentBalancePaise, 9600000);

  await updateSupplierChequeStatus({
    tenantId: 'shop',
    paymentId: String(chqPayId),
    chequeClearanceStatus: 'BOUNCED',
    reason: 'Insufficient funds / drawer signature',
    actorId: tokens.financeId,
  });
  // Counter-entry reversal restores Bank balance back to 10,000,000 and preserves both rows!
  assert.equal(store.financialAccounts.get(String(bankAccId)).currentBalancePaise, 10000000);
  const revTxs = Array.from(store.financialTransactions.values()).filter((x) => x.isReversal === true);
  assert.equal(revTxs.length, 1);

  // 3. Unallocated Supplier Advance Rs 3,000 Bank -> later allocated to PO -> ZERO second Bank outflow!
  const advPayId = new mongoose.Types.ObjectId();
  store.supplierPayments.set(String(advPayId), {
    _id: advPayId,
    paymentNumber: 'SPAY-ADV-1',
    supplierId: supId,
    amountPaise: 300000,
    amount: 3000,
    allocatedAmountPaise: 0,
    unallocatedAdvancePaise: 300000,
    unallocatedAmountPaise: 300000,
    isAdvance: true,
    allocationMode: 'advance',
    method: 'Bank',
    paidAt: new Date(),
    verificationStatus: 'PENDING_VERIFICATION',
    financialAccountId: bankAccId,
    poAllocations: [],
  });
  await verifySupplierPayment({
    tenantId: 'shop',
    paymentId: String(advPayId),
    actorId: tokens.ownerId,
  });
  assert.equal(store.financialAccounts.get(String(bankAccId)).currentBalancePaise, 9700000);
  const txCountBeforeAlloc = store.financialTransactions.size;
  await allocateSupplierAdvance({
    tenantId: 'shop',
    supplierId: String(supId),
    paymentId: String(advPayId),
    poAllocations: [{ purchaseOrderId: String(poId), amount: 2000 }],
    actorId: tokens.ownerId,
  });
  assert.equal(store.financialTransactions.size, txCountBeforeAlloc);
  assert.equal(store.financialAccounts.get(String(bankAccId)).currentBalancePaise, 9700000);

  // 4. Reverse Cash supplier payment -> restores Cash via counter-entry
  await reverseSupplierPayment({
    tenantId: 'shop',
    paymentId: String(pendingPayId),
    reason: 'Duplicate voucher entry',
    actorId: tokens.ownerId,
  });
  assert.equal(store.financialAccounts.get(String(cashAccId)).currentBalancePaise, 5000000);

  // 5. Partial Purchase Expense (Freight) payment & reversal
  const peId = new mongoose.Types.ObjectId();
  store.purchaseExpenses.set(String(peId), {
    _id: peId,
    expenseNumber: 'PEXP-1',
    purchaseOrderId: poId,
    expenseType: 'transport',
    category: 'transport',
    totalAmountPaise: 500000,
    amountPaise: 500000,
    paidAmountPaise: 0,
    balancePaise: 500000,
    paymentStatus: 'unpaid',
    expenseDate: new Date(),
    status: 'POSTED',
  });
  await recordPurchaseExpensePayment({
    tenantId: 'shop',
    purchaseOrderId: String(poId),
    expenseId: String(peId),
    amount: 2000,
    method: 'Cash',
    financialAccountId: String(cashAccId),
    paidBy: tokens.financeId,
  });
  assert.equal(store.financialAccounts.get(String(cashAccId)).currentBalancePaise, 4800000);
  await reversePurchaseExpense({
    tenantId: 'shop',
    purchaseOrderId: String(poId),
    expenseId: String(peId),
    reason: 'Wrong transporter',
    reversedBy: tokens.ownerId,
  });
  assert.equal(store.financialAccounts.get(String(cashAccId)).currentBalancePaise, 5000000);

  // 6. Operating Expense: Unpaid Approved (P&L recognized, ZERO cash outflow) -> Follow-up Partial Pay -> Cash drops!
  const today = new Date().toISOString().slice(0, 10);
  const unpaidExpRes = await fetch(`${baseUrl}/api/shop/expenses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({
      expenseDate: today,
      categoryKey: 'electricity',
      description: 'December EB Bill',
      paidTo: 'TSSPDCL Electricity Board',
      amount: 4500,
      paymentMethod: 'Bank',
      paymentStatus: 'unpaid',
      approveImmediately: true,
    }),
  });
  assert.equal(unpaidExpRes.status, 201);
  const { expense: ebExp } = await unpaidExpRes.json();
  assert.equal(ebExp.paymentStatus, 'unpaid');
  assert.equal(ebExp.balancePaise, 450000);
  assert.equal(store.financialAccounts.get(String(bankAccId)).currentBalancePaise, 9700000);

  // Settle EB bill partially via follow-up POST /:id/pay
  const payExpRes = await fetch(`${baseUrl}/api/shop/expenses/${ebExp._id}/pay`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({
      amount: 4500,
      paymentMethod: 'Bank',
      financialAccountId: String(bankAccId),
      paymentDate: today,
      referenceNumber: 'UTR-EB-123',
      idempotencyKey: 'eb-pay-1',
    }),
  });
  assert.equal(payExpRes.status, 200);
  assert.equal(store.financialAccounts.get(String(bankAccId)).currentBalancePaise, 9250000);

  // Operating expense report excludes freight & shows recognized == paid == 4,500 (no double counting!)
  const opExpRpt = await fetch(`${baseUrl}/api/shop/reports/operating-expenses?from=${today}&to=${today}`, {
    headers: { Authorization: `Bearer ${tokens.owner}` },
  });
  assert.equal(opExpRpt.status, 200);
  const opExpJson = await opExpRpt.json();
  assert.equal(opExpJson.totalApprovedPaise, 450000);
  assert.equal(opExpJson.totalPaidApprovedPaise, 450000);

  // 7. Payroll salary advance + salary payout hit Cash Counter cleanly
  const staffUserId = new mongoose.Types.ObjectId();
  store.staffUsers.set(String(staffUserId), { _id: staffUserId, name: 'Raju', role: ROLES.BILLING_STAFF, active: true });
  await recordSalaryAdvance({
    tenantId: 'shop',
    staffId: String(staffUserId),
    amount: 1000,
    dateKey: today,
    paymentMethod: 'Cash',
    financialAccountId: String(cashAccId),
    createdBy: tokens.ownerId,
  });
  const payrollId = new mongoose.Types.ObjectId();
  store.payrollRecords.set(String(payrollId), {
    _id: payrollId,
    payrollNumber: 'PAYR-1',
    staffId: staffUserId,
    staffName: 'Raju',
    monthKey: today.slice(0, 7),
    netPayablePaise: 1500000,
    paidAmountPaise: 0,
    pendingBalancePaise: 1500000,
    status: 'finalized',
  });
  await recordPayrollPayment({
    tenantId: 'shop',
    payrollId: String(payrollId),
    amount: 5000,
    paymentMethod: 'Cash',
    financialAccountId: String(cashAccId),
    dateKey: today,
    createdBy: tokens.ownerId,
  });
  assert.equal(store.financialAccounts.get(String(cashAccId)).currentBalancePaise, 4400000);

  // 8. Supplier cash refund & consignment bank payout hit register
  store.products.set(String(supProdId), {
    _id: supProdId,
    name: 'Returnable Feed',
    baseStockUnit: 'kg',
    stockQuantity: 10,
    isActive: true,
  });
  const ownedBatchId = new mongoose.Types.ObjectId();
  store.batches.set(String(ownedBatchId), {
    _id: ownedBatchId,
    productId: supProdId,
    supplierId: supId,
    batchNumber: 'OWN-RET-1',
    ownershipType: 'owned',
    quantity: 10,
    availableQuantity: 10,
    purchaseRatePaise: 100000,
    status: 'active',
  });
  const supRetId = new mongoose.Types.ObjectId();
  store.supplierReturns.set(String(supRetId), {
    _id: supRetId,
    tenantId: 'shop',
    returnNumber: 'SRET-001',
    supplierId: supId,
    purchaseOrderId: poId,
    status: 'DRAFT',
    reasonCategory: 'damaged',
    settlementMode: 'cash_refund',
    totalCreditAmountPaise: 100000,
    items: [
      {
        productId: supProdId,
        batchId: ownedBatchId,
        batchNumber: 'OWN-RET-1',
        baseQuantity: 1,
        unit: 'kg',
        unitCostPaise: 100000,
        stockPool: 'sellable',
      },
    ],
  });
  await approveAndExecuteSupplierReturn({
    tenantId: 'shop',
    returnId: String(supRetId),
    refundAmount: 1000,
    refundMethod: 'Cash',
    financialAccountId: String(cashAccId),
    approvedBy: tokens.ownerId,
  });
  assert.equal(store.financialAccounts.get(String(cashAccId)).currentBalancePaise, 4500000);

  const consBatchId = new mongoose.Types.ObjectId();
  store.batches.set(String(consBatchId), {
    _id: consBatchId,
    productId: supProdId,
    supplierId: supId,
    batchNumber: 'CONS-1',
    ownershipType: 'consignment',
    soldQuantity: 5,
    settledQuantity: 0,
    purchaseRatePaise: 100000,
    status: 'active',
  });
  await settleConsignmentStock({
    tenantId: 'shop',
    supplierId: String(supId),
    items: [{ batchId: String(consBatchId), settleQty: 5 }],
    recordImmediatePayment: true,
    paymentMethod: 'Bank',
    financialAccountId: String(bankAccId),
    createdBy: tokens.ownerId,
  });
  assert.equal(store.financialAccounts.get(String(bankAccId)).currentBalancePaise, 8750000);
});

test('Phase 5.4: Upgraded DayClose Lifecycle, Historical Snapshot Preservation, RBAC & All 10 Reports Parity', async (t) => {
  const store = createPhase5Harness(t);
  const tokens = makeTokens();

  const cashAccId = new mongoose.Types.ObjectId();
  store.financialAccounts.set(String(cashAccId), {
    _id: cashAccId,
    tenantId: 'shop',
    accountCode: 'CASH-MAIN',
    accountName: 'Shop Cash Counter',
    accountType: 'CASH_COUNTER',
    isDefaultCashCounter: true,
    openingBalancePaise: 200000,
    openingBalanceStatus: 'APPROVED',
    currentBalancePaise: 200000,
    isActive: true,
  });

  // Prior day approved closing -> supplies suggested opening Rs 3,000 for next day
  const yesterdayKey = '2026-12-17';
  const todayKey = '2026-12-18';
  store.dayCloses.set('prev-1', {
    _id: new mongoose.Types.ObjectId(),
    dateKey: yesterdayKey,
    date: new Date('2026-12-17T12:00:00Z'),
    expectedCashBalancePaise: 300000,
    actualCashBalancePaise: 300000,
    isApproved: true,
    status: 'approved',
  });

  // Add today's Cash Sale (Rs 1,500), UPI Sale (Rs 2,000 - MUST NOT affect Cash Drawer), Supplier Cash Payment (Rs 400)
  const istNoon = new Date('2026-12-18T06:30:00.000Z');
  const inv1Id = new mongoose.Types.ObjectId();
  const farmerId = new mongoose.Types.ObjectId();
  store.farmers.set(String(farmerId), {
    _id: farmerId,
    name: 'Suresh Farmer',
    farmerCode: 'FRM-09',
    phoneNumber: '9123456780',
    creditStatus: 'approved',
    creditLimitPaise: 1000000,
    totalCreditPaise: 450000,
    isActive: true,
  });
  store.invoices.set(String(inv1Id), {
    _id: inv1Id,
    invoiceNumber: 'INV-TEST-1',
    createdAt: istNoon,
    subtotalPaise: 350000,
    gstTotalPaise: 0,
    totalAmountPaise: 350000,
    creditAmountPaise: 0,
    status: 'paid',
    hasMissingCostBatches: true,
    items: [{ productId: new mongoose.Types.ObjectId(), baseQuantity: 2, hasMissingCostSnapshot: true }],
  });
  store.payments.set('pmt-1', {
    _id: new mongoose.Types.ObjectId(),
    invoiceId: inv1Id,
    receiptNumber: 'RCPT-1',
    method: 'Cash',
    amountPaise: 150000,
    createdAt: istNoon,
  });
  store.payments.set('pmt-2', {
    _id: new mongoose.Types.ObjectId(),
    invoiceId: inv1Id,
    receiptNumber: 'RCPT-2',
    method: 'UPI',
    amountPaise: 200000,
    createdAt: istNoon,
  });
  store.supplierPayments.set('spay-dc-1', {
    _id: new mongoose.Types.ObjectId(),
    paymentNumber: 'SPAY-DC-1',
    supplierId: new mongoose.Types.ObjectId(),
    method: 'Cash',
    amountPaise: 40000,
    paidAt: istNoon,
    verificationStatus: 'VERIFIED',
  });

  // 1. Staff calling GET /preview receives 200 redacted cash summary (no supplier names, bank balances, or UPI sales!)
  const staffPrevRes = await fetch(`${baseUrl}/api/shop/dayclose/preview?date=${todayKey}`, {
    headers: { Authorization: `Bearer ${tokens.billingStaff}` },
  });
  assert.equal(staffPrevRes.status, 200);
  const staffPrev = await staffPrevRes.json();
  assert.equal(staffPrev.financialRedacted, true);
  assert.equal(staffPrev.suggestedOpeningCashPaise, 300000);
  assert.equal(staffPrev.cashSalesPaise, 150000);
  assert.equal(staffPrev.upiSalesPaise, undefined);
  assert.equal(staffPrev.supplierCashPaymentsPaise, undefined);
  assert.equal(staffPrev.authorizedCashOutflowsPaise, 40000);
  assert.equal(staffPrev.expectedClosingWithSuggestedOpeningPaise, 410000); // 3000 + 1500 - 400 = 4100

  // 2. Submitting DayClose with variance and NO reason -> 400 CASH_VARIANCE_REASON_REQUIRED
  const badDc = await fetch(`${baseUrl}/api/shop/dayclose`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.billingStaff}` },
    body: JSON.stringify({
      date: todayKey,
      physicalCount: {},
      openingCashPaise: 300000,
      denominations: [{ denominationPaise: 50000, denominationLabel: '₹500', count: 8 }], // Rs 4,000 (-100 shortage)
    }),
  });
  assert.equal(badDc.status, 400);
  assert.equal((await badDc.json()).code, 'CASH_VARIANCE_REASON_REQUIRED');

  // Submit with reason -> 201, then Owner approves (snapshot locked)
  const goodDc = await fetch(`${baseUrl}/api/shop/dayclose`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.billingStaff}` },
    body: JSON.stringify({
      date: todayKey,
      physicalCount: {},
      openingCashPaise: 300000,
      denominations: [{ denominationPaise: 50000, denominationLabel: '₹500', count: 8 }],
      cashVarianceReason: 'Loose change shortage',
    }),
  });
  assert.equal(goodDc.status, 201);
  const dcCreated = await goodDc.json();
  assert.equal(dcCreated.expectedCashBalancePaise, 410000);
  assert.equal(dcCreated.actualCashBalancePaise, 400000);
  assert.equal(dcCreated.cashVariancePaise, -10000);

  const appDc = await fetch(`${baseUrl}/api/shop/dayclose/${dcCreated._id}/approve`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({ ownerNotes: 'Approved variance' }),
  });
  assert.equal(appDc.status, 200);
  const approvedDc = await appDc.json();
  assert.ok(approvedDc.snapshotLockedAt);
  assert.equal(approvedDc.snapshotData.actualCashBalancePaise, 400000);

  // Backdated transaction on todayKey MUST NOT mutate frozen snapshot; audited adjustment preserves baseline
  await postFinancialTransaction({
    transactionDate: todayKey,
    sourceModule: 'CAPITAL_CONTRIBUTION',
    sourceId: new mongoose.Types.ObjectId(),
    sourceEventKey: 'BACKDATED-1',
    financialAccountId: String(cashAccId),
    direction: 'MONEY_IN',
    amountPaise: 50000,
    paymentMethod: 'Cash',
    recordedBy: tokens.ownerId,
  });
  const adjDc = await fetch(`${baseUrl}/api/shop/dayclose/${dcCreated._id}/adjustment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.owner}` },
    body: JSON.stringify({
      newActualCashBalance: 4100,
      reason: 'Found misplaced Rs 100 note under counter tray',
      postCashAccountAdjustment: true,
    }),
  });
  assert.equal(adjDc.status, 200);
  const adjDcJson = await adjDc.json();
  assert.equal(adjDcJson.snapshotData.actualCashBalancePaise, 400000);
  assert.equal(adjDcJson.actualCashBalancePaise, 410000);
  assert.equal(adjDcJson.adjustmentHistory.length, 1);

  // 3. RBAC enforcement: billingStaff and non-financial shopManager denied Finance & Reports endpoints
  const blockedUrls = [
    '/api/shop/finance/accounts',
    '/api/shop/finance/transactions',
    '/api/shop/reports/cash-book',
    '/api/shop/reports/bank-book',
    '/api/shop/reports/receipts-payments',
    '/api/shop/reports/supplier-outstanding',
    '/api/shop/reports/operating-expenses',
    '/api/shop/reports/operating-profit',
    '/api/shop/reports/profit',
  ];
  for (const tok of [tokens.billingStaff, tokens.shopManager]) {
    for (const u of blockedUrls) {
      const r = await fetch(`${baseUrl}${u}`, { headers: { Authorization: `Bearer ${tok}` } });
      assert.equal(r.status, 403, `Expected 403 on ${u}`);
    }
  }

  // 4. Verify all 10 Financial Reports & Canonical Parity + Incomplete COGS warnings
  const reportEndpoints = [
    `/api/shop/reports/cash-book?from=${todayKey}&to=${todayKey}`,
    `/api/shop/reports/bank-book?from=${todayKey}&to=${todayKey}`,
    `/api/shop/reports/account-statement?accountId=${cashAccId}&from=${todayKey}&to=${todayKey}`,
    `/api/shop/reports/receipts-payments?from=${todayKey}&to=${todayKey}`,
    `/api/shop/reports/supplier-outstanding`,
    `/api/shop/reports/farmer-outstanding`,
    `/api/shop/reports/operating-expenses?from=${todayKey}&to=${todayKey}`,
    `/api/shop/reports/day-closings?from=${todayKey}&to=${todayKey}`,
    `/api/shop/reports/profit?from=${todayKey}&to=${todayKey}`,
    `/api/shop/reports/operating-profit?from=${todayKey}&to=${todayKey}`,
  ];
  for (const ep of reportEndpoints) {
    const r = await fetch(`${baseUrl}${ep}`, { headers: { Authorization: `Bearer ${tokens.owner}` } });
    assert.equal(r.status, 200, `Expected 200 on ${ep}`);
  }

  const profitJson = await (
    await fetch(`${baseUrl}/api/shop/reports/profit?from=${todayKey}&to=${todayKey}`, {
      headers: { Authorization: `Bearer ${tokens.owner}` },
    })
  ).json();
  assert.equal(profitJson.incompleteCostCount, 1);
  assert.ok(profitJson.completenessWarning);

  const farmerOutJson = await (
    await fetch(`${baseUrl}/api/shop/reports/farmer-outstanding`, {
      headers: { Authorization: `Bearer ${tokens.owner}` },
    })
  ).json();
  assert.equal(farmerOutJson.totalOutstandingPaise, 450000);

  const supOutJson = await (
    await fetch(`${baseUrl}/api/shop/reports/supplier-outstanding`, {
      headers: { Authorization: `Bearer ${tokens.owner}` },
    })
  ).json();
  const canonicalDirect = await computeSupplierDirectoryMetricsBatch([]);
  assert.equal(supOutJson.summary.totalBookedPurchasesPaise, canonicalDirect.directoryTotals.totalBookedPurchasesPaise);
});
