import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import express from 'express';
import mongoose from 'mongoose';

import { Batch, DayClose, HarvestDraft, Invoice, LedgerEntry, Payment, Product } from '../db.js';
import { Buyer } from '../models/buyer.js';
import { BuyerPayment } from '../models/buyerPayment.js';
import { ShopCulture } from '../models/culture.js';
import { CultureStatementSnapshot } from '../models/cultureStatementSnapshot.js';
import { ExternalHarvestCustomer } from '../models/externalHarvestCustomer.js';
import { FarmerCashAdvance } from '../models/farmerCashAdvance.js';
import { FinancialAccount } from '../models/financialAccount.js';
import { FinancialTransaction } from '../models/financialTransaction.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { InventoryQuarantine } from '../models/inventoryQuarantine.js';
import { ShopRole } from '../models/role.js';
import { SaleReturn } from '../models/saleReturn.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { ShopAttendance } from '../models/shopAttendance.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { ShopGeneralExpense } from '../models/shopGeneralExpense.js';
import { ShopPayrollPayment, ShopPayrollRecord } from '../models/shopPayroll.js';
import { StockMovement } from '../models/stockMovement.js';
import { Supplier } from '../models/supplier.js';
import buyerPaymentsRouter from '../routes/buyerPayments.js';
import harvestsRouter from '../routes/harvests.js';
import inventoryRouter from '../routes/inventory.js';
import reportsRouter from '../routes/reports.js';
import salesRouter from '../routes/sales.js';
import shopCulturesRouter from '../routes/shopCultures.js';
import shopFarmersRouter from '../routes/shopFarmers.js';
import { buildCultureFinalStatementData, generateCultureFinalStatementPdfBuffer } from '../services/cultureFinalStatementPdfService.js';
import { AuditLog } from '../utils/auditLog.js';
import { signAccess } from '../utils/auth.js';

function deepClone<T>(v: T): T {
  return v === null || v === undefined ? v : JSON.parse(JSON.stringify(v));
}

function getVals(doc: any, parts: string[]): any[] {
  if (parts.length === 0) return [doc];
  if (Array.isArray(doc)) return doc.flatMap((x) => getVals(x, parts));
  if (doc == null || typeof doc !== 'object') return [];
  const [h, ...t] = parts;
  return getVals(doc[h], t);
}

function matches(doc: any, filter: any = {}): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  if (Array.isArray(filter.$or) && !filter.$or.some((sub: any) => matches(doc, sub))) return false;
  for (const [k, exp] of Object.entries(filter)) {
    if (k === '$or') continue;
    const vals = k.includes('.') ? getVals(doc, k.split('.')) : [doc?.[k]];
    const ok = vals.some((act) => {
      if (exp instanceof RegExp) return exp.test(String(act ?? ''));
      if (exp && typeof exp === 'object' && !Array.isArray(exp)) {
        if ('$in' in exp) {
          const list = (exp as any).$in.map((x: any) => (x == null ? x : String(x)));
          if (!list.includes(act == null ? act : String(act))) return false;
        }
        if ('$nin' in exp) {
          const list = (exp as any).$nin.map((x: any) => (x == null ? x : String(x)));
          if (list.includes(act == null ? act : String(act))) return false;
        }
        if ('$ne' in exp && String(act ?? '') === String((exp as any).$ne ?? '')) return false;
        if ('$gte' in exp && new Date(act).getTime() < new Date((exp as any).$gte).getTime()) return false;
        if ('$lte' in exp && new Date(act).getTime() > new Date((exp as any).$lte).getTime()) return false;
        return true;
      }
      return String(act ?? '') === String(exp ?? '');
    });
    if (!ok) return false;
  }
  return true;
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

function wrapQuery(val: any, populateResolver?: (doc: any, fields: string[]) => any) {
  let limitN = Infinity;
  let sortSpec: Record<string, 1 | -1> | null = null;
  const popFields: string[] = [];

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
      if (Number.isFinite(limitN)) out = out.slice(0, limitN);
      if (populateResolver && popFields.length > 0) out = out.map((x) => populateResolver(x, popFields));
    } else if (out && populateResolver && popFields.length > 0) {
      out = populateResolver(out, popFields);
    }
    return out;
  };

  const q: any = {
    select() { return q; },
    populate(field: string) { popFields.push(field); return q; },
    sort(s: Record<string, 1 | -1>) { sortSpec = s; return q; },
    limit(n: number) { limitN = n; return q; },
    skip() { return q; },
    session() { return q; },
    lean() { return Promise.resolve(evalVal(true)); },
    then(ok: any, err: any) { return Promise.resolve(evalVal(false)).then(ok, err); },
    catch(err: any) { return Promise.resolve(evalVal(false)).catch(err); },
  };
  return q;
}

test('Phase H Requirement 4, 5 & 6: Complete E2E business flow, exact integer-paise financial reconciliation, snapshot reproduction & cross-module parity', async (t) => {
  const farmerId = new mongoose.Types.ObjectId();
  const cultureId = new mongoose.Types.ObjectId();
  const cashAccId = new mongoose.Types.ObjectId();
  const buyer1Id = new mongoose.Types.ObjectId();
  const buyer2Id = new mongoose.Types.ObjectId();

  const feedProdId = new mongoose.Types.ObjectId();
  const medProdId = new mongoose.Types.ObjectId();
  const minProdId = new mongoose.Types.ObjectId();
  const feedBatchId = new mongoose.Types.ObjectId();
  const medBatchId = new mongoose.Types.ObjectId();
  const minBatchId = new mongoose.Types.ObjectId();

  const farmerStore: any[] = [
    {
      _id: farmerId,
      farmerCode: 'FRM-2026-0900',
      name: 'కొండల్ రావు / Kondal Rao',
      phoneNumber: '9848099001',
      whatsappNumber: '9848099001',
      whatsappOptIn: true,
      village: 'అమలాపురం / Amalapuram',
      creditStatus: 'approved',
      creditLimitPaise: 100000000,
      totalCreditPaise: 45000000, // Start with ₹450,000 from credit invoices
      totalCredit: 450000,
    },
  ];
  const cultureStore: any[] = [
    {
      _id: cultureId,
      cultureId: 'CULT-2026-0901',
      tenantId: 'shop',
      farmerId,
      cropType: 'Vannamei',
      status: 'active',
      statementRevision: 0,
      startDate: new Date('2026-08-01T00:00:00.000Z'),
      totalPurchasedPaise: 47500000,
      totalReturnsPaise: 0,
    },
  ];
  const buyerStore: any[] = [
    { _id: buyer1Id, buyerCode: 'BUY-2026-0010', buyerName: 'Godavari Marines', mobileNumber: '9000011111', defaultCommissionPercent: 2, isActive: true },
    { _id: buyer2Id, buyerCode: 'BUY-2026-0011', buyerName: 'Coastal Exports', mobileNumber: '9000022222', defaultCommissionPercent: 2, isActive: true },
  ];
  const productStore: any[] = [
    { _id: feedProdId, name: 'CP Vannamei Feed', code: 'FEED-01', category: 'Feed', company: 'CP', baseStockUnit: 'Bag', isReturnable: true, stockQuantity: 100 },
    { _id: medProdId, name: 'Aqua Gut Probio', code: 'MED-01', category: 'Medicine', company: 'Biostadt', baseStockUnit: 'Bottle', isReturnable: true, stockQuantity: 80 },
    { _id: minProdId, name: 'Super Min', code: 'MIN-01', category: 'Minerals', company: 'Avanti', baseStockUnit: 'Bag', isReturnable: true, stockQuantity: 50 },
  ];
  const batchStore: any[] = [
    { _id: feedBatchId, productId: feedProdId, batchNumber: 'FB-100', availableQuantity: 100, quantity: 100, soldQuantity: 30, damagedQuantity: 0, landedCostPaise: 800000, unitCostPaise: 800000, expiryDate: new Date('2028-06-30T00:00:00Z'), status: 'active' },
    { _id: medBatchId, productId: medProdId, batchNumber: 'MB-200', availableQuantity: 80, quantity: 80, soldQuantity: 20, damagedQuantity: 0, landedCostPaise: 350000, unitCostPaise: 350000, expiryDate: new Date('2028-06-30T00:00:00Z'), status: 'active' },
    { _id: minBatchId, productId: minProdId, batchNumber: 'NB-300', availableQuantity: 50, quantity: 50, soldQuantity: 10, damagedQuantity: 0, landedCostPaise: 300000, unitCostPaise: 300000, expiryDate: new Date('2028-06-30T00:00:00Z'), status: 'active' },
  ];

  // 1 Cash purchase ₹25,000 + 3 Credit purchases: Feed ₹300,000 + Medicine ₹100,000 + Minerals ₹50,000 = ₹450,000
  const invCashId = new mongoose.Types.ObjectId();
  const invFeedId = new mongoose.Types.ObjectId();
  const invMedId = new mongoose.Types.ObjectId();
  const invMinId = new mongoose.Types.ObjectId();
  const invoiceStore: any[] = [
    {
      _id: invCashId,
      invoiceNumber: 'INV-H-CASH-01',
      farmerId: String(farmerId),
      cultureId,
      billingMode: 'cash',
      paymentMode: 'Cash',
      paymentStatus: 'paid',
      status: 'completed',
      createdAt: new Date('2026-08-05T06:00:00.000Z'),
      dateKey: '2026-08-05',
      subtotalPaise: 2500000,
      gstTotalPaise: 0,
      totalAmountPaise: 2500000,
      paidAmountPaise: 2500000,
      creditAmountPaise: 0,
      items: [
        { productId: feedProdId, productName: 'CP Vannamei Feed', category: 'Feed', company: 'CP', quantity: 2.5, baseQuantity: 2.5, unit: 'Bag', approvedRatePaise: 1000000, unitPricePaise: 1000000, gstPercent: 0, taxableAmountPaise: 2500000, gstAmountPaise: 0, totalPaise: 2500000, costExclGstSnapshotPaise: 2000000, batchAllocations: [{ batchId: feedBatchId, batchNumber: 'FB-100', quantity: 2.5, unitCostPaise: 800000 }] },
      ],
    },
    {
      _id: invFeedId,
      invoiceNumber: 'INV-H-FEED-01',
      farmerId: String(farmerId),
      cultureId,
      billingMode: 'credit',
      paymentMode: 'Credit',
      paymentStatus: 'unpaid',
      status: 'completed',
      createdAt: new Date('2026-08-10T06:00:00.000Z'),
      dateKey: '2026-08-10',
      subtotalPaise: 30000000,
      gstTotalPaise: 0,
      totalAmountPaise: 30000000,
      creditAmountPaise: 30000000,
      items: [
        { productId: feedProdId, productName: 'CP Vannamei Feed (ఫీడ్)', category: 'Feed', company: 'CP', quantity: 30, baseQuantity: 30, unit: 'Bag', approvedRatePaise: 1000000, unitPricePaise: 1000000, gstPercent: 0, taxableAmountPaise: 30000000, gstAmountPaise: 0, totalPaise: 30000000, costExclGstSnapshotPaise: 24000000, batchAllocations: [{ batchId: feedBatchId, batchNumber: 'FB-100', quantity: 30, unitCostPaise: 800000 }] },
      ],
    },
    {
      _id: invMedId,
      invoiceNumber: 'INV-H-MED-01',
      farmerId: String(farmerId),
      cultureId,
      billingMode: 'credit',
      paymentMode: 'Credit',
      paymentStatus: 'unpaid',
      status: 'completed',
      createdAt: new Date('2026-09-02T06:00:00.000Z'),
      dateKey: '2026-09-02',
      subtotalPaise: 10000000,
      gstTotalPaise: 0,
      totalAmountPaise: 10000000,
      creditAmountPaise: 10000000,
      items: [
        { productId: medProdId, productName: 'Aqua Gut Probio', category: 'Medicine', company: 'Biostadt', quantity: 20, baseQuantity: 20, unit: 'Bottle', approvedRatePaise: 500000, unitPricePaise: 500000, gstPercent: 0, taxableAmountPaise: 10000000, gstAmountPaise: 0, totalPaise: 10000000, costExclGstSnapshotPaise: 7000000, batchAllocations: [{ batchId: medBatchId, batchNumber: 'MB-200', quantity: 20, unitCostPaise: 350000 }] },
      ],
    },
    {
      _id: invMinId,
      invoiceNumber: 'INV-H-MIN-01',
      farmerId: String(farmerId),
      cultureId,
      billingMode: 'credit',
      paymentMode: 'Credit',
      paymentStatus: 'unpaid',
      status: 'completed',
      createdAt: new Date('2026-09-15T06:00:00.000Z'),
      dateKey: '2026-09-15',
      subtotalPaise: 5000000,
      gstTotalPaise: 0,
      totalAmountPaise: 5000000,
      creditAmountPaise: 5000000,
      items: [
        { productId: minProdId, productName: 'Super Min', category: 'Minerals', company: 'Avanti', quantity: 10, baseQuantity: 10, unit: 'Bag', approvedRatePaise: 500000, unitPricePaise: 500000, gstPercent: 0, taxableAmountPaise: 5000000, gstAmountPaise: 0, totalPaise: 5000000, costExclGstSnapshotPaise: 3000000, batchAllocations: [{ batchId: minBatchId, batchNumber: 'NB-300', quantity: 10, unitCostPaise: 300000 }] },
      ],
    },
  ];

  // Previous verified repayment ₹10,000 + Cash sale checkout payment ₹25,000
  const paymentStore: any[] = [
    { _id: new mongoose.Types.ObjectId(), paymentNumber: 'PAY-CASH-01', farmerId: String(farmerId), cultureId, invoiceId: invCashId, paymentType: 'invoice_payment', amountPaise: 2500000, method: 'Cash', createdAt: new Date('2026-08-05T06:00:00Z'), dateKey: '2026-08-05' },
    { _id: new mongoose.Types.ObjectId(), paymentNumber: 'PAY-REC-01', farmerId: String(farmerId), cultureId, paymentType: 'credit_recovery', amountPaise: 1000000, method: 'UPI', createdAt: new Date('2026-09-20T06:00:00Z'), dateKey: '2026-09-20' },
  ];

  // Pre-seed ledger entries matching opening purchases & repayment (and decrement initial farmer credit for ₹10,000 already repaid)
  farmerStore[0].totalCreditPaise = 44000000; // ₹450,000 credit invoices - ₹10,000 previous repayment
  const ledgerStore: any[] = [
    { _id: new mongoose.Types.ObjectId(), farmerId: String(farmerId), cultureId, type: 'Sale', direction: 'DEBIT', amountPaise: 30000000, entryDate: new Date('2026-08-10T06:00:00Z') },
    { _id: new mongoose.Types.ObjectId(), farmerId: String(farmerId), cultureId, type: 'Sale', direction: 'DEBIT', amountPaise: 10000000, entryDate: new Date('2026-09-02T06:00:00Z') },
    { _id: new mongoose.Types.ObjectId(), farmerId: String(farmerId), cultureId, type: 'Sale', direction: 'DEBIT', amountPaise: 5000000, entryDate: new Date('2026-09-15T06:00:00Z') },
    { _id: new mongoose.Types.ObjectId(), farmerId: String(farmerId), cultureId, type: 'Payment', direction: 'CREDIT', amountPaise: 1000000, entryDate: new Date('2026-09-20T06:00:00Z') },
  ];

  const accountStore: any[] = [
    { _id: cashAccId, tenantId: 'shop', accountCode: 'CASH', accountName: 'Shop Cash Counter', accountType: 'CASH_COUNTER', isDefaultCashCounter: true, currentBalancePaise: 10000000, isActive: true },
  ];
  const advanceStore: any[] = [];
  const returnStore: any[] = [];
  const quarantineStore: any[] = [];
  const movementStore: any[] = [];
  const txStore: any[] = [];
  const settlementStore: any[] = [];
  const draftStore: any[] = [];
  const buyerPaymentStore: any[] = [];
  const externalCustomerStore: any[] = [];
  const snapshotStore: any[] = [];
  const auditStore: any[] = [];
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
    auditStore.push(...deepClone(arr));
    return Array.isArray(doc) ? arr : arr[0];
  });
  t.mock.method(AuditLog, 'find', () => wrapQuery([]));
  t.mock.method(SequenceCounter, 'findOneAndUpdate', async (filter: any) => {
    const k = `${filter.tenantId}:${filter.sequenceKey}`;
    const n = (seqMap.get(k) || 0) + 1;
    seqMap.set(k, n);
    return { seq: n };
  });

  const popResolver = (row: any, fields: string[]) => {
    const out = { ...row };
    if (fields.includes('farmerId')) {
      const f = farmerStore.find((x) => String(x._id) === String(out.farmerId?._id || out.farmerId));
      if (f) out.farmerId = deepClone(f);
    }
    if (fields.includes('cultureId')) {
      const c = cultureStore.find((x) => String(x._id) === String(out.cultureId?._id || out.cultureId));
      if (c) out.cultureId = deepClone(c);
    }
    if (fields.includes('buyerId')) {
      const b = buyerStore.find((x) => String(x._id) === String(out.buyerId?._id || out.buyerId));
      if (b) out.buyerId = deepClone(b);
    }
    return out;
  };

  const mockModel = (Model: any, store: any[]) => {
    t.mock.method(Model, 'find', (f: any = {}) =>
      wrapQuery(
        store.filter((d) => matches(d, f)).map((d) => attachSave(store, d)),
        popResolver
      )
    );
    t.mock.method(Model, 'countDocuments', async (f: any = {}) => store.filter((d) => matches(d, f)).length);
    t.mock.method(Model, 'findOne', (f: any = {}) => {
      const m = store.find((d) => matches(d, f)) || null;
      return wrapQuery(m ? attachSave(store, m) : null, popResolver);
    });
    t.mock.method(Model, 'findById', (id: any) => {
      const m = store.find((d) => String(d._id) === String(id)) || null;
      return wrapQuery(m ? attachSave(store, m) : null, popResolver);
    });
    t.mock.method(Model, 'findByIdAndUpdate', async (id: any, upd: any) => {
      const idx = store.findIndex((d) => String(d._id) === String(id));
      if (idx < 0) return null;
      if (upd.$inc) for (const [k, v] of Object.entries(upd.$inc)) store[idx][k] = Number(store[idx][k] || 0) + Number(v);
      if (upd.$set) Object.assign(store[idx], deepClone(upd.$set));
      return attachSave(store, store[idx]);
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
      if (upd.$inc) for (const [k, v] of Object.entries(upd.$inc)) store[idx][k] = Number(store[idx][k] || 0) + Number(v);
      if (upd.$set) Object.assign(store[idx], deepClone(upd.$set));
      return attachSave(store, store[idx]);
    });
  };

  mockModel(ShopFarmer, farmerStore);
  mockModel(ShopCulture, cultureStore);
  mockModel(Buyer, buyerStore);
  mockModel(Product, productStore);
  mockModel(Batch, batchStore);
  mockModel(Invoice, invoiceStore);
  mockModel(Payment, paymentStore);
  mockModel(SaleReturn, returnStore);
  mockModel(InventoryQuarantine, quarantineStore);
  mockModel(StockMovement, movementStore);
  mockModel(LedgerEntry, ledgerStore);
  mockModel(FinancialAccount, accountStore);
  mockModel(FinancialTransaction, txStore);
  mockModel(FarmerCashAdvance, advanceStore);
  mockModel(HarvestSettlement, settlementStore);
  mockModel(HarvestDraft, draftStore);
  mockModel(BuyerPayment, buyerPaymentStore);
  mockModel(CultureStatementSnapshot, snapshotStore);
  mockModel(ExternalHarvestCustomer, externalCustomerStore);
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
  app.use('/api/shop/sales', salesRouter);
  app.use('/api/shop/inventory', inventoryRouter);
  app.use('/api/shop/harvests', harvestsRouter);
  app.use('/api/shop/buyer-payments', buyerPaymentsRouter);
  app.use('/api/shop/reports', reportsRouter);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as any;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  const staffToken = signAccess({ sub: 'st-h1', id: 'st-h1', role: 'billing_staff', tenantId: 'shop', userType: 'staff' });
  const mgrToken = signAccess({ sub: 'mgr-h1', id: 'mgr-h1', role: 'shop_manager', tenantId: 'shop', userType: 'staff' });
  const ownerToken = signAccess({ sub: 'own-h1', id: 'own-h1', role: 'owner', tenantId: 'shop', userType: 'admin' });

  const callApi = async (tok: string, m: string, p: string, body?: any) => {
    const res = await fetch(`${baseUrl}${p}`, {
      method: m,
      headers: { Authorization: `Bearer ${tok}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/pdf')) return { status: res.status, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()) };
    return { status: res.status, headers: res.headers, data: await res.json() };
  };

  // A. Product Returns: ₹10,000 Feed (Sealed -> Restock), ₹5,000 Med (Sealed -> Restock), ₹5,000 Min (Damaged -> Quarantine)
  const retFeedReq = await callApi(staffToken, 'POST', `/api/shop/sales/${invFeedId}/return-requests`, {
    returnDate: '2026-09-22',
    items: [{ productId: String(feedProdId), quantity: 1, conditionGrade: 'SEALED_SALEABLE' }],
    refundMethod: 'Credit Adjustment',
    reason: '1 sealed feed bag returned',
  });
  assert.equal(retFeedReq.status, 201);
  const retFeedApp = await callApi(ownerToken, 'POST', `/api/shop/sales/returns/${retFeedReq.data.saleReturn._id}/approve`, {
    refundMethod: 'Credit Adjustment',
  });
  assert.equal(retFeedApp.status, 200);
  assert.equal(productStore[0].stockQuantity, 101); // Restocked sealed bag!
  assert.equal(batchStore[0].availableQuantity, 101);

  const retMedReq = await callApi(staffToken, 'POST', `/api/shop/sales/${invMedId}/return-requests`, {
    returnDate: '2026-09-23',
    items: [{ productId: String(medProdId), quantity: 1, conditionGrade: 'SEALED_SALEABLE' }],
    refundMethod: 'Credit Adjustment',
    reason: '1 sealed medicine returned',
  });
  assert.equal(retMedReq.status, 201);
  const retMedApp = await callApi(ownerToken, 'POST', `/api/shop/sales/returns/${retMedReq.data.saleReturn._id}/approve`, {
    refundMethod: 'Credit Adjustment',
  });
  assert.equal(retMedApp.status, 200);
  assert.equal(batchStore[1].availableQuantity, 81);

  const retMinReq = await callApi(staffToken, 'POST', `/api/shop/sales/${invMinId}/return-requests`, {
    returnDate: '2026-09-24',
    items: [{ productId: String(minProdId), quantity: 1, conditionGrade: 'DAMAGED' }],
    refundMethod: 'Credit Adjustment',
    reason: '1 torn mineral bag damaged on pond bund',
  });
  assert.equal(retMinReq.status, 201);
  const retMinApp = await callApi(ownerToken, 'POST', `/api/shop/sales/returns/${retMinReq.data.saleReturn._id}/approve`, {
    refundMethod: 'Credit Adjustment',
  });
  assert.equal(retMinApp.status, 200);
  assert.equal(batchStore[2].availableQuantity, 50); // NOT restocked to saleable batch!
  assert.equal(quarantineStore.length, 1);
  // Write off quarantined mineral bag cleanly
  const woRes = await callApi(ownerToken, 'POST', `/api/shop/inventory/quarantine/${quarantineStore[0]._id}/write-off`, {
    reason: 'Moisture damage spoil',
  });
  assert.equal(woRes.status, 200);
  assert.equal(woRes.data.quarantine.status, 'WRITTEN_OFF');

  // B. Farmer Cash Advance: Staff request ₹30,000 -> Financial Admin approve
  const advReq = await callApi(staffToken, 'POST', `/api/shop/farmers/${farmerId}/advances`, {
    cultureId: String(cultureId),
    advanceDate: '2026-10-01',
    amount: 30000,
    paymentMethod: 'Cash',
    purposeCategory: 'HARVEST_LABOUR',
    purpose: 'Harvest labour & ice advance',
  });
  assert.equal(advReq.status, 201);
  const advApp = await callApi(ownerToken, 'POST', `/api/shop/farmers/advances/${advReq.data.advance._id}/approve`, {
    financialAccountId: String(cashAccId),
  });
  assert.equal(advApp.status, 200);
  assert.equal(accountStore[0].currentBalancePaise, 7000000); // ₹100,000 - ₹30,000 cash counter

  // Check exact Outstanding BEFORE Harvest Recovery: ₹430,000 net credit + ₹30,000 advance - ₹10,000 repayment = ₹450,000!
  assert.equal(farmerStore[0].totalCreditPaise, 45000000);
  const preHarvDetail = await callApi(ownerToken, 'GET', `/api/shop/cultures/${cultureId}/details`);
  assert.equal(preHarvDetail.status, 200);
  assert.equal(preHarvDetail.data.financialSummary.categoryBreakdown.Feed.netCreditPaise, 29000000);
  assert.equal(preHarvDetail.data.financialSummary.categoryBreakdown.Medicine.netCreditPaise, 9500000);
  assert.equal(preHarvDetail.data.financialSummary.categoryBreakdown.Minerals.netCreditPaise, 4500000);
  assert.equal(preHarvDetail.data.financialSummary.netCreditPurchasesPaise, 43000000);
  assert.equal(preHarvDetail.data.financialSummary.outstandingCreditPaise, 45000000);

  // C. Harvests: Parcel 1 (₹200k), Parcel 2 (₹300k), Final (₹500k) = ₹1,000k; Farmer exp ₹10k; Buyer Comm ₹20k; Recovery ₹450k; Paid ₹400k -> Rem ₹140k
  const h1Id = new mongoose.Types.ObjectId();
  const h2Id = new mongoose.Types.ObjectId();
  const h3Id = new mongoose.Types.ObjectId();
  settlementStore.push(
    {
      _id: h1Id,
      settlementNumber: 'HARV-H-001',
      harvestReference: 'HRV-2026-0901',
      farmerId,
      cultureId,
      settlementType: 'partial',
      operationalStatus: 'APPROVED',
      status: 'approved',
      actualHarvestDate: new Date('2026-10-20T06:00:00Z'),
      acceptedWeightKg: 800,
      weightKg: 800,
      grossValuePaise: 20000000, // ₹200,000
      totalBuyerCommissionPaise: 400000, // ₹4,000
      buyerCommissionPaise: 400000,
      commissionApplicable: true,
      verifiedPaidToKakatiyaPaise: 20000000,
      verifiedPaidDirectToFarmerPaise: 0,
      verifiedKakatiyaPayoutPaise: 0,
      expenses: [],
    },
    {
      _id: h2Id,
      settlementNumber: 'HARV-H-002',
      harvestReference: 'HRV-2026-0902',
      farmerId,
      cultureId,
      settlementType: 'partial',
      operationalStatus: 'APPROVED',
      status: 'approved',
      actualHarvestDate: new Date('2026-11-05T06:00:00Z'),
      acceptedWeightKg: 1200,
      weightKg: 1200,
      grossValuePaise: 30000000, // ₹300,000
      totalBuyerCommissionPaise: 600000, // ₹6,000
      buyerCommissionPaise: 600000,
      commissionApplicable: true,
      verifiedPaidToKakatiyaPaise: 15000000,
      verifiedPaidDirectToFarmerPaise: 15000000, // ₹150,000 direct farmer
      verifiedKakatiyaPayoutPaise: 0,
      expenses: [],
    },
    {
      _id: h3Id,
      settlementNumber: 'HARV-H-003',
      harvestReference: 'HRV-2026-0903',
      farmerId,
      cultureId,
      settlementType: 'final',
      operationalStatus: 'APPROVED',
      status: 'settled',
      actualHarvestDate: new Date('2026-11-20T06:00:00Z'),
      acceptedWeightKg: 2000,
      weightKg: 2000,
      grossValuePaise: 50000000, // ₹500,000
      totalBuyerCommissionPaise: 1000000, // ₹10,000 -> total commission ₹20,000
      buyerCommissionPaise: 1000000,
      commissionApplicable: true,
      verifiedPaidToKakatiyaPaise: 50000000,
      verifiedPaidDirectToFarmerPaise: 0,
      verifiedKakatiyaPayoutPaise: 25000000, // ₹250,000 paid by Kakatiya -> total payout ₹400,000
      creditDeductedPaise: 45000000, // ₹450,000 full credit recovery!
      expenses: [{ category: 'LABOUR', responsibleParty: 'FARMER', amountPaise: 1000000, description: 'Pond catch labour' }],
    }
  );
  // Apply settled harvest credit recovery ledger + farmer balance cleanly (zero outstanding credit remaining!)
  ledgerStore.push({ _id: new mongoose.Types.ObjectId(), farmerId: String(farmerId), cultureId, type: 'Harvest', direction: 'CREDIT', amountPaise: 45000000, entryDate: new Date('2026-11-20T06:00:00Z') });
  farmerStore[0].totalCreditPaise = 0;

  // D. Complete Culture safely + verify EXACT Requirement 5 math across modules & Statement!
  const endRes = await callApi(ownerToken, 'PUT', `/api/shop/cultures/${cultureId}/complete`, {
    actualCompletionDate: '2026-11-25',
    completionNotes: 'All batches harvested cleanly',
  });
  assert.equal(endRes.status, 200);
  assert.equal(cultureStore[0].status, 'completed');

  const auditBeforePreview = auditStore.length;
  const seqBeforePreview = Array.from(seqMap.values()).reduce((s, n) => s + n, 0);

  // Preview WITHOUT persist creates ZERO snapshots, ZERO audit logs, ZERO sequence increments!
  const previewInternal = await callApi(ownerToken, 'GET', `/api/shop/cultures/${cultureId}/final-statement?variant=internal`);
  assert.equal(previewInternal.status, 200);
  assert.equal(previewInternal.data.creditAccountSummary.netCreditPurchasesPaise, 43000000);
  assert.equal(previewInternal.data.creditAccountSummary.outstandingDebtPaise, 0);
  assert.equal(previewInternal.data.harvestSummary.totalGrossHarvestValuePaise, 100000000);
  assert.equal(previewInternal.data.harvestSummary.farmerBorneExpensesPaise, 1000000);
  assert.equal(previewInternal.data.harvestSummary.confirmedRecoveryPaise, 45000000);
  assert.equal(previewInternal.data.harvestSummary.netFarmerEntitlementPaise, 54000000);
  assert.equal(previewInternal.data.harvestSummary.verifiedTotalFarmerPayoutPaise, 40000000);
  assert.equal(previewInternal.data.harvestSummary.remainingFarmerPayablePaise, 14000000);
  assert.equal(previewInternal.data.harvestSummary.buyerCommissionPaise, 2000000);
  assert.equal(snapshotStore.length, 0);
  assert.equal(auditStore.length, auditBeforePreview);
  assert.equal(Array.from(seqMap.values()).reduce((s, n) => s + n, 0), seqBeforePreview);

  // Persist immutable Farmer Copy snapshot #1 BEFORE post-completion return
  const snap1Pdf: any = await callApi(ownerToken, 'GET', `/api/shop/cultures/${cultureId}/final-statement/pdf?variant=farmer&persist=true`);
  assert.equal(snap1Pdf.status, 200);
  assert.equal(snapshotStore.length, 1);
  assert.ok(snapshotStore[0].frozenPayload, 'Snapshot must persist full frozenPayload for exact historical reproducibility');
  const snap1Num = snapshotStore[0].statementNumber;
  const snap1Checksum = snapshotStore[0].summaryChecksum;

  // Post-completion product return of 1 bottle Medicine (₹5,000) -> Excess Refund Payable (no debt distortion!) & culture stays completed!
  const postRetReq = await callApi(staffToken, 'POST', `/api/shop/sales/${invMedId}/return-requests`, {
    returnDate: '2026-12-01',
    items: [{ productId: String(medProdId), quantity: 1, conditionGrade: 'SEALED_SALEABLE' }],
    refundMethod: 'Credit Adjustment',
    reason: 'Post-closure unused bottle return',
  });
  assert.equal(postRetReq.status, 201);
  const postRetApp = await callApi(ownerToken, 'POST', `/api/shop/sales/returns/${postRetReq.data.saleReturn._id}/approve`, {
    refundMethod: 'Credit Adjustment',
  });
  assert.equal(postRetApp.status, 200);
  assert.equal(postRetApp.data.saleReturn.excessRefundPaise, 500000);
  assert.equal(cultureStore[0].status, 'completed');
  assert.equal(cultureStore[0].statementRevision, 1);

  // Live statement is now REVISED_FINAL (REV-1) with ₹5,000 excess return refundable!
  const liveRev = await callApi(ownerToken, 'GET', `/api/shop/cultures/${cultureId}/final-statement?variant=farmer`);
  assert.equal(liveRev.status, 200);
  assert.equal(liveRev.data.statementType, 'REVISED_FINAL');
  assert.equal(liveRev.data.revision, 1);
  assert.equal(liveRev.data.creditAccountSummary.excessCreditPayablePaise, 500000);

  // Historical Snapshot #1 STILL reproduces exact pre-return frozen numbers & checksum!
  const reproSnap1 = await callApi(ownerToken, 'GET', `/api/shop/cultures/${cultureId}/final-statement?snapshotNumber=${snap1Num}`);
  assert.equal(reproSnap1.status, 200);
  assert.equal(reproSnap1.data.reproducedFromSnapshot, true);
  assert.equal(reproSnap1.data.statementType, 'FINAL');
  assert.equal(reproSnap1.data.revision, 0);
  assert.equal(reproSnap1.data.summaryChecksum, snap1Checksum);
  assert.equal(reproSnap1.data.creditAccountSummary.netCreditPurchasesPaise, 43000000);
  assert.equal(reproSnap1.data.creditAccountSummary.excessCreditPayablePaise, 0);

  const reproPdf: any = await callApi(ownerToken, 'GET', `/api/shop/cultures/${cultureId}/final-statement/pdf?snapshotNumber=${snap1Num}`);
  assert.equal(reproPdf.status, 200);
  assert.equal(reproPdf.headers.get('x-statement-checksum'), snap1Checksum);
  assert.equal(reproPdf.headers.get('x-snapshot-number'), snap1Num);
  assert.equal(snapshotStore.length, 1); // Reproducing does not create another snapshot!

  // E. Cross-Module P&L Report Parity: Cash advance excluded from P&L, COGS reversed for saleable returns (₹800k Feed + 2*₹350k Med = ₹1,500k)
  const plRes = await callApi(ownerToken, 'GET', '/api/shop/reports/operating-profit?from=2026-08-01&to=2026-12-31');
  assert.equal(plRes.status, 200);
  assert.equal(plRes.data.excludedNonPnlMovements.farmerCashAdvancesPaise, 3000000);
  assert.equal(plRes.data.pnl.restockedCogsReversedPaise, 800000 + 700000); // Feed 1*8000 + Med 2*3500

  // F. Outside Farmer harvest without mandatory culture or credit account + Buyer Payment Pending/Verified/Reversed edge cases!
  const billingBlockedHarv = await callApi(staffToken, 'POST', '/api/shop/harvests', {
    mode: 'initial',
    farmerType: 'OUTSIDE_FARMER',
    externalFarmerName: 'Srinivas Outside',
    externalFarmerMobile: '9988776655',
    externalFarmerVillage: 'Kakinada',
    settlementType: 'parcel',
    harvestArrangementType: 'KAKATIYA_ARRANGED',
    buyerId: String(buyer1Id),
    plannedHarvestDate: '2026-12-10',
    harvestLocation: 'Pond 4 Outer',
  });
  assert.equal(billingBlockedHarv.status, 403);

  const extHarv = await callApi(mgrToken, 'POST', '/api/shop/harvests', {
    mode: 'initial',
    farmerType: 'OUTSIDE_FARMER',
    externalFarmerName: 'Srinivas Outside',
    externalFarmerMobile: '9988776655',
    externalFarmerVillage: 'Kakinada',
    settlementType: 'parcel',
    harvestArrangementType: 'KAKATIYA_ARRANGED',
    buyerId: String(buyer1Id),
    plannedHarvestDate: '2026-12-10',
    harvestLocation: 'Pond 4 Outer',
  });
  assert.equal(extHarv.status, 201, JSON.stringify(extHarv.data));
  assert.equal(extHarv.data.farmerType, 'OUTSIDE_FARMER');
  assert.equal(Boolean(extHarv.data.cultureId), false);
  assert.equal(externalCustomerStore.length, 1);

  // Split payment pending verification & reversal check via BuyerPayment endpoints:
  // Link pending BuyerPayment to settlement h1 -> must NOT increment verifiedPaidToKakatiyaPaise until verified, then reverse decrements cleanly!
  settlementStore[0].buyerAllocations = [
    {
      allocationId: 'BAL-01',
      buyerId: buyer1Id,
      buyerName: 'Godavari Marines',
      harvestArrangementType: 'KAKATIYA_ARRANGED',
      paymentArrangement: 'FULL_VIA_KAKATIYA',
      acceptedWeightKg: 800,
      grossValuePaise: 20000000,
      buyerCommissionPaise: 400000,
      totalBuyerObligationPaise: 20400000,
      expectedBuyerPaymentToKakatiyaPaise: 20400000,
      expectedBuyerPaymentToFarmerPaise: 0,
    },
  ];
  settlementStore[0].verifiedPaidToKakatiyaPaise = 0;

  const pendBp = await callApi(staffToken, 'POST', '/api/shop/buyer-payments', {
    buyerId: String(buyer1Id),
    receivingParty: 'KAKATIYA',
    method: 'NEFT',
    paymentDate: '2026-12-12',
    amount: 50000,
    utrReference: 'NEFT-SPLIT-01',
    requestedAllocations: [
      {
        harvestSettlementId: String(h1Id),
        buyerAllocationId: 'BAL-01',
        purpose: 'HARVEST_PROCEEDS',
        allocatedAmount: 50000,
      },
    ],
  });
  assert.equal(pendBp.status, 201, JSON.stringify(pendBp.data));
  const pendPayment = pendBp.data.payment || pendBp.data;
  assert.equal(pendPayment.verificationStatus, 'PENDING_VERIFICATION');
  assert.equal(settlementStore[0].verifiedPaidToKakatiyaPaise, 0); // Still 0 while PENDING!

  const verBp = await callApi(ownerToken, 'POST', `/api/shop/buyer-payments/${pendPayment._id}/verify`, {
    proofEvidence: { proofType: 'BANK_STATEMENT', bankEntryConfirmed: true, reference: 'HDFC-STMT-01' },
  });
  assert.equal(verBp.status, 200, JSON.stringify(verBp.data));
  const verPayment = verBp.data.payment || verBp.data;
  assert.equal(verPayment.verificationStatus, 'VERIFIED');
  assert.equal(settlementStore[0].verifiedPaidToKakatiyaPaise, 5000000); // Partial verified receipt!

  const revBp = await callApi(ownerToken, 'POST', `/api/shop/buyer-payments/${pendPayment._id}/reverse`, {
    reason: 'NEFT recalled by bank',
  });
  assert.equal(revBp.status, 200, JSON.stringify(revBp.data));
  const revPayment = revBp.data.payment || revBp.data;
  assert.equal(revPayment.verificationStatus, 'REVERSED');
  assert.equal(settlementStore[0].verifiedPaidToKakatiyaPaise, 0); // Reversed cleanly!
});
