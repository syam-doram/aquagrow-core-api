import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import express from 'express';
import mongoose from 'mongoose';

import { Batch, DayClose, Invoice, LedgerEntry, Payment, Product } from '../db.js';
import { ShopCulture } from '../models/culture.js';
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
import inventoryRouter from '../routes/inventory.js';
import reportsRouter from '../routes/reports.js';
import salesRouter from '../routes/sales.js';
import shopCulturesRouter from '../routes/shopCultures.js';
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
      if ('$nin' in exp) {
        const vals = (exp as any).$nin.map((x: any) => (x == null ? x : String(x)));
        if (vals.includes(act == null ? act : String(act))) return false;
      }
      if ('$ne' in exp && String(act ?? '') === String((exp as any).$ne ?? '')) return false;
      if ('$gte' in exp && String(act ?? '') < String((exp as any).$gte)) continue;
      continue;
    }
    if (String(act ?? '') !== String(exp ?? '')) return false;
  }
  return true;
}

function wrapQuery(val: any, populateFields?: (doc: any) => any) {
  const resolveVal = () => {
    const res = deepClone(val);
    if (!populateFields) return res;
    if (Array.isArray(res)) return res.map(populateFields);
    return res ? populateFields(res) : res;
  };
  const q: any = {
    select() { return q; },
    populate() { return q; },
    sort() { return q; },
    limit() { return q; },
    session() { return q; },
    lean() { return Promise.resolve(resolveVal()); },
    then(ok: any, err: any) { return Promise.resolve(val).then(ok, err); },
    catch(err: any) { return Promise.resolve(val).catch(err); },
  };
  return q;
}

test('Farmer Product Returns: Staff request -> Admin inspect/approve -> Sealed batch/Quarantine -> Post-recovery excess -> Completed culture revision -> COGS & GST reversal', async (t) => {
  const farmerId = new mongoose.Types.ObjectId();
  const activeCultId = new mongoose.Types.ObjectId();
  const closedCultId = new mongoose.Types.ObjectId();
  const feedProdId = new mongoose.Types.ObjectId();
  const medProdId = new mongoose.Types.ObjectId();
  const batchAId = new mongoose.Types.ObjectId();
  const batchBId = new mongoose.Types.ObjectId();
  const batchMedExpId = new mongoose.Types.ObjectId();
  const cashAccId = new mongoose.Types.ObjectId();

  const farmerStore: any[] = [
    {
      _id: farmerId,
      farmerCode: 'FRM-2026-0300',
      name: 'Suresh Farmer',
      phoneNumber: '9848055667',
      creditStatus: 'approved',
      creditLimitPaise: 5000000,
      totalCreditPaise: 300000, // Already partially recovered: only ₹3,000 currently open!
      totalCredit: 3000,
    },
  ];
  const cultureStore: any[] = [
    {
      _id: activeCultId,
      cultureId: 'CULT-2026-0020',
      farmerId,
      cropType: 'Vannamei',
      status: 'active',
      startDate: new Date('2026-12-01T00:00:00.000Z'),
      totalPurchasedPaise: 600000,
      totalReturnsPaise: 0,
      statementRevision: 0,
    },
    {
      _id: closedCultId,
      cultureId: 'CULT-2026-0018',
      farmerId,
      cropType: 'Vannamei',
      status: 'completed',
      startDate: new Date('2026-08-01T00:00:00.000Z'),
      endDate: new Date('2026-11-20T00:00:00.000Z'),
      actualCompletionDate: new Date('2026-11-20T00:00:00.000Z'),
      totalPurchasedPaise: 236000,
      totalReturnsPaise: 0,
      statementRevision: 0,
    },
  ];
  const productStore: any[] = [
    { _id: feedProdId, name: 'Pro Feed 25kg', code: 'PF-25', baseStockUnit: 'Bag', isReturnable: true, stockQuantity: 10 },
    { _id: medProdId, name: 'Bio Med 1L', code: 'BM-1', baseStockUnit: 'Bottle', isReturnable: true, stockQuantity: 5 },
  ];
  const batchStore: any[] = [
    {
      _id: batchAId,
      productId: feedProdId,
      batchNumber: 'B-OLD-A',
      availableQuantity: 0,
      quantity: 0,
      soldQuantity: 2,
      damagedQuantity: 0,
      landedCostPaise: 120000,
      unitCostPaise: 120000,
      expiryDate: new Date('2027-12-31T00:00:00.000Z'),
      status: 'depleted',
    },
    {
      _id: batchBId,
      productId: feedProdId,
      batchNumber: 'B-NEW-B',
      availableQuantity: 10,
      quantity: 10,
      soldQuantity: 2,
      damagedQuantity: 0,
      landedCostPaise: 130000,
      unitCostPaise: 130000,
      expiryDate: new Date('2028-03-31T00:00:00.000Z'),
      status: 'active',
    },
    {
      _id: batchMedExpId,
      productId: medProdId,
      batchNumber: 'B-MED-01',
      availableQuantity: 5,
      quantity: 5,
      soldQuantity: 2,
      damagedQuantity: 0,
      landedCostPaise: 80000,
      unitCostPaise: 80000,
      expiryDate: new Date('2025-01-01T00:00:00.000Z'), // already expired!
      status: 'expired',
    },
  ];
  const invoiceStore: any[] = [
    {
      _id: new mongoose.Types.ObjectId(),
      invoiceNumber: 'INV-2026-RET-1',
      farmerId: String(farmerId),
      cultureId: activeCultId,
      billingMode: 'credit',
      paymentMode: 'Credit',
      paymentStatus: 'partial',
      status: 'completed',
      createdAt: new Date('2026-12-10T06:00:00.000Z'),
      subtotalPaise: 600000,
      gstTotalPaise: 0,
      totalAmountPaise: 600000, // 4 bags @ 1500 after discounts
      totalAmount: 6000,
      paidAmountPaise: 0,
      creditAmountPaise: 300000,
      items: [
        {
          productId: feedProdId,
          productName: 'Pro Feed 25kg',
          productCode: 'PF-25',
          quantity: 4,
          baseQuantity: 4,
          unit: 'Bag',
          unitPricePaise: 150000,
          taxableAmountPaise: 600000,
          gstPercent: 0,
          gstAmountPaise: 0,
          totalPaise: 600000,
          costExclGstSnapshotPaise: 500000, // 2*120000 + 2*130000 = 500000
          batchAllocations: [
            { batchId: batchAId, batchNumber: 'B-OLD-A', quantity: 2, unitCostPaise: 120000 },
            { batchId: batchBId, batchNumber: 'B-NEW-B', quantity: 2, unitCostPaise: 130000 },
          ],
        },
      ],
    },
    {
      _id: new mongoose.Types.ObjectId(),
      invoiceNumber: 'INV-2026-CLOSED-2',
      farmerId: String(farmerId),
      cultureId: closedCultId,
      billingMode: 'credit',
      paymentMode: 'Credit',
      paymentStatus: 'unpaid',
      status: 'completed',
      createdAt: new Date('2026-10-10T06:00:00.000Z'),
      subtotalPaise: 200000,
      gstTotalPaise: 36000, // 18% GST
      totalAmountPaise: 236000,
      totalAmount: 2360,
      creditAmountPaise: 236000,
      items: [
        {
          productId: medProdId,
          productName: 'Bio Med 1L',
          productCode: 'BM-1',
          quantity: 2,
          baseQuantity: 2,
          unit: 'Bottle',
          unitPricePaise: 118000,
          taxableAmountPaise: 200000,
          gstPercent: 18,
          gstAmountPaise: 36000,
          totalPaise: 236000,
          costExclGstSnapshotPaise: 160000,
          batchAllocations: [{ batchId: batchMedExpId, batchNumber: 'B-MED-01', quantity: 2, unitCostPaise: 80000 }],
        },
      ],
    },
  ];
  const accountStore: any[] = [
    { _id: cashAccId, tenantId: 'shop', accountCode: 'CASH', accountName: 'Cash Counter', accountType: 'CASH_COUNTER', isDefaultCashCounter: true, currentBalancePaise: 1000000, isActive: true },
  ];
  const returnStore: any[] = [];
  const quarantineStore: any[] = [];
  const movementStore: any[] = [];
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
  t.mock.method(AuditLog, 'create', async (doc: any) => (Array.isArray(doc) ? doc : doc));
  t.mock.method(SequenceCounter, 'findOneAndUpdate', async (filter: any) => {
    const k = `${filter.tenantId}:${filter.sequenceKey}`;
    const n = (seqMap.get(k) || 0) + 1;
    seqMap.set(k, n);
    return { seq: n };
  });

  const mockModel = (Model: any, store: any[], pop?: (d: any) => any) => {
    t.mock.method(Model, 'find', (f: any = {}) => wrapQuery(store.filter((d) => matches(d, f)), pop));
    t.mock.method(Model, 'findOne', (f: any = {}) => {
      const m = store.find((d) => matches(d, f)) || null;
      return wrapQuery(m ? attachSave(store, m) : null);
    });
    t.mock.method(Model, 'findById', (id: any) => {
      const m = store.find((d) => String(d._id) === String(id)) || null;
      return wrapQuery(m ? attachSave(store, m) : null);
    });
    t.mock.method(Model, 'findByIdAndUpdate', async (id: any, upd: any) => {
      const idx = store.findIndex((d) => String(d._id) === String(id));
      if (idx < 0) return null;
      if (upd.$inc) {
        for (const [k, v] of Object.entries(upd.$inc)) {
          store[idx][k] = Number(store[idx][k] || 0) + Number(v);
        }
      }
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
      if (upd.$inc) {
        for (const [k, v] of Object.entries(upd.$inc)) store[idx][k] = Number(store[idx][k] || 0) + Number(v);
      }
      return deepClone(store[idx]);
    });
  };

  mockModel(ShopFarmer, farmerStore);
  mockModel(ShopCulture, cultureStore);
  mockModel(Product, productStore);
  mockModel(Batch, batchStore);
  mockModel(Invoice, invoiceStore);
  mockModel(SaleReturn, returnStore);
  mockModel(InventoryQuarantine, quarantineStore);
  mockModel(StockMovement, movementStore);
  mockModel(LedgerEntry, ledgerStore);
  mockModel(FinancialAccount, accountStore);
  mockModel(FinancialTransaction, txStore);
  mockModel(Payment, []);
  mockModel(HarvestSettlement, []);
  mockModel(FarmerCashAdvance, []);
  mockModel(DayClose, []);
  mockModel(ShopGeneralExpense, []);
  mockModel(ShopPayrollRecord, []);
  mockModel(ShopPayrollPayment, []);
  mockModel(ShopAttendance, []);
  mockModel(Supplier, []);

  const app = express();
  app.use(express.json());
  app.use('/api/shop/sales', salesRouter);
  app.use('/api/shop/inventory', inventoryRouter);
  app.use('/api/shop/cultures', shopCulturesRouter);
  app.use('/api/shop/reports', reportsRouter);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as any;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  const staffToken = signAccess({ sub: 'st-1', id: 'st-1', role: 'billing_staff', tenantId: 'shop', userType: 'staff' });
  const ownerToken = signAccess({ sub: 'own-1', id: 'own-1', role: 'owner', tenantId: 'shop', userType: 'admin' });
  const callApi = async (tok: string, m: string, p: string, b?: any) => {
    const res = await fetch(`${baseUrl}${p}`, {
      method: m,
      headers: { Authorization: `Bearer ${tok}`, ...(b ? { 'Content-Type': 'application/json' } : {}) },
      body: b ? JSON.stringify(b) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  // 1. Staff initiates partial return of 3 sealed feed bags -> PENDING_APPROVAL, zero stock/ledger mutation!
  const ret1Req = await callApi(staffToken, 'POST', `/api/shop/sales/${invoiceStore[0]._id}/return-requests`, {
    items: [{ productId: String(feedProdId), quantity: 3, conditionGrade: 'SEALED_SALEABLE' }],
    refundMethod: 'Credit Adjustment',
    returnDate: '2026-12-20',
    reason: 'Sealed bags leftover after partial harvest',
  });
  assert.equal(ret1Req.status, 201);
  assert.equal(ret1Req.data.saleReturn.approvalStatus, 'PENDING_APPROVAL');
  assert.equal(ret1Req.data.saleReturn.totalRefundPaise, 450000);
  assert.equal(productStore[0].stockQuantity, 10); // UNCHANGED while pending!
  assert.equal(farmerStore[0].totalCreditPaise, 300000); // UNCHANGED while pending!

  // Staff cannot over-return beyond remaining 1 bag
  const overErr = await callApi(staffToken, 'POST', `/api/shop/sales/${invoiceStore[0]._id}/return-requests`, {
    items: [{ productId: String(feedProdId), quantity: 2, conditionGrade: 'SEALED_SALEABLE' }],
    reason: 'Duplicate over return',
  });
  assert.equal(overErr.status, 409);

  // Culture closure blocked by PENDING return request
  const blockClose = await callApi(ownerToken, 'PUT', `/api/shop/cultures/${activeCultId}/complete`, {});
  assert.equal(blockClose.status, 409);
  assert.equal(blockClose.data.code, 'PENDING_SALE_RETURNS_EXIST');

  // Non-financial Staff cannot approve return!
  const unauthApp = await callApi(staffToken, 'POST', `/api/shop/sales/returns/${ret1Req.data.saleReturn._id}/approve`, {});
  assert.equal(unauthApp.status, 403);

  // 2. Owner approves return of 3 sealed bags:
  //    - Restores Batch A (+2, now active) and Batch B (+1) -> total sellable stock +3 (13 bags)
  //    - Historical COGS reversed: 3/4 of 500000 = 375000 paise
  //    - Farmer debt ₹3,000 reduced to ₹0, WITH ₹1,500 (150000 paise) Post-Recovery Excess Payable recorded!
  const app1 = await callApi(ownerToken, 'POST', `/api/shop/sales/returns/${ret1Req.data.saleReturn._id}/approve`, {
    refundMethod: 'Credit Adjustment',
    inspectionNotes: '3 sealed bags intact, returned to original batches',
  });
  assert.equal(app1.status, 200);
  assert.equal(app1.data.saleReturn.approvalStatus, 'APPROVED');
  assert.equal(app1.data.saleReturn.excessRefundPaise, 150000);
  assert.equal(app1.data.saleReturn.settlementHandling, 'POST_RECOVERY_EXCESS_PAYABLE');
  assert.equal(productStore[0].stockQuantity, 13);
  assert.equal(batchStore[0].availableQuantity, 2);
  assert.equal(batchStore[0].status, 'active');
  assert.equal(batchStore[1].availableQuantity, 11);
  assert.equal(farmerStore[0].totalCreditPaise, 0);

  // 3. Completed culture return: 1 bottle expired Bio Med (already expired Batch -> MUST quarantine, NOT restock!)
  const closedRetReq = await callApi(staffToken, 'POST', `/api/shop/sales/${invoiceStore[1]._id}/return-requests`, {
    items: [{ productId: String(medProdId), quantity: 1, conditionGrade: 'SEALED_SALEABLE' }],
    refundMethod: 'Credit Adjustment',
    reason: 'Returned leftover medicine after culture completion',
  });
  assert.equal(closedRetReq.status, 201);

  // Trying to approve expired batch as SEALED_SALEABLE is blocked (422)!
  const expBlock = await callApi(ownerToken, 'POST', `/api/shop/sales/returns/${closedRetReq.data.saleReturn._id}/approve`, {
    inspectedItems: [{ productId: String(medProdId), conditionGrade: 'SEALED_SALEABLE' }],
  });
  assert.equal(expBlock.status, 422);
  assert.equal(expBlock.data.code, 'BATCH_EXPIRED_CANNOT_RESTOCK');

  // Approving as EXPIRED routes into InventoryQuarantine (0 sellable stock added), keeps completed culture closed & endDate untouched, increments statementRevision!
  const closedApp = await callApi(ownerToken, 'POST', `/api/shop/sales/returns/${closedRetReq.data.saleReturn._id}/approve`, {
    inspectedItems: [{ productId: String(medProdId), conditionGrade: 'EXPIRED' }],
    inspectionNotes: 'Expired batch detected, quarantined',
  });
  assert.equal(closedApp.status, 200);
  assert.equal(closedApp.data.saleReturn.cultureCompletedAtReturn, true);
  assert.equal(productStore[1].stockQuantity, 5); // ZERO sellable increment!
  assert.equal(quarantineStore.length, 1);
  assert.equal(quarantineStore[0].conditionGrade, 'EXPIRED');
  assert.equal(quarantineStore[0].totalCostLossPaise, 80000);
  assert.equal(cultureStore[1].status, 'completed');
  assert.equal(cultureStore[1].statementRevision, 1);
  assert.equal(new Date(cultureStore[1].endDate).toISOString(), '2026-11-20T00:00:00.000Z');

  // Quarantine Write-off by Owner
  const writeOff = await callApi(ownerToken, 'POST', `/api/shop/inventory/quarantine/${quarantineStore[0]._id}/write-off`, {
    disposalMethod: 'EXPIRED_DISPOSAL',
    notes: 'Safely disposed expired bottle',
  });
  assert.equal(writeOff.status, 200);
  assert.equal(writeOff.data.quarantine.status, 'WRITTEN_OFF');

  // 4. Reports P&L reconciles GST adjustment (18000) & restocked COGS reversal (375000)
  const pl = await callApi(ownerToken, 'GET', '/api/shop/reports/operating-profit?from=2026-10-01&to=2026-12-31');
  assert.equal(pl.status, 200);
  assert.equal(pl.data.pnl.returnsGstAdjustmentPaise, 18000);
  assert.equal(pl.data.pnl.restockedCogsReversedPaise, 375000);
  assert.equal(pl.data.pnl.quarantinedReturnCostPaise, 80000);
});
