import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import express from 'express';
import { createServer } from 'node:http';
import {
  AdminUser,
  Batch,
  Invoice,
  LedgerEntry,
  Payment,
  Product,
} from '../db.js';
import { AdminUser as StaffUser } from '../models/adminUser.js';
import { StockMovement } from '../models/stockMovement.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { PhysicalStockVerification } from '../models/physicalStockVerification.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { ShopCulture } from '../models/culture.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { Supplier } from '../models/supplier.js';
import { ShopRole } from '../models/role.js';
import { AuditLog } from '../utils/auditLog.js';
import { signAccess } from '../utils/auth.js';
import inventoryRouter from '../routes/inventory.js';
import reportsRouter from '../routes/reports.js';
import shopFarmersRouter from '../routes/shopFarmers.js';
import productsRouter from '../routes/products.js';
import { computeInventoryValuationSummary } from '../services/inventoryService.js';
import { buildInvoicePrintContract } from '../services/billingService.js';
import {
  baseQtyToPackages,
  computeBaseUnitsPerPackage,
  isValidStockUnit,
  validateProductUnitConfig,
} from '../utils/packageConversion.js';
import { evaluateProductBillingReadiness } from '../utils/productReadiness.js';

function deepClone<T>(v: T): T {
  if (v === null || v === undefined) return v;
  return JSON.parse(JSON.stringify(v));
}

function wrapQuery(val: any) {
  const q: any = {
    select() { return q; },
    populate() { return q; },
    sort() { return q; },
    skip() { return q; },
    limit() { return q; },
    session() { return q; },
    lean() { return Promise.resolve(deepClone(val)); },
    then(onFulfilled: any, onRejected: any) {
      return Promise.resolve(val).then(onFulfilled, onRejected);
    },
    catch(onRejected: any) {
      return Promise.resolve(val).catch(onRejected);
    },
  };
  return q;
}

function attachSave(arr: any[], doc: any) {
  const clone = { ...doc };
  clone.toObject = () => deepClone(clone);
  clone.save = async () => {
    const idx = arr.findIndex((x) => String(x._id) === String(clone._id));
    if (idx >= 0) arr[idx] = deepClone(clone);
    else arr.push(deepClone(clone));
    return clone;
  };
  return clone;
}

test('Shared validated unit conversion fixes Virkon 500g display and flags invalid numeric baseStockUnit', () => {
  for (const invalid of ['1', '2', '4', '5', '10', '']) {
    assert.equal(isValidStockUnit(invalid), false);
  }

  const virkon = {
    _id: 'virkon-1',
    name: 'Virkon',
    code: 'CPF-010',
    packageType: 'Bottle',
    packSize: 500,
    unit: 'g',
    baseStockUnit: '2',
    mrp: 1300,
    mrpPaise: 130000,
    cashSellingRate: 1100,
    cashSellingRatePaise: 110000,
    approvedSellingRate: 1100,
    approvedSellingRatePaise: 110000,
    gstRate: 18,
    hsnCode: '3808',
    stockQuantity: 1000,
  };

  const unitCheck = validateProductUnitConfig(virkon);
  assert.equal(unitCheck.valid, false);
  assert.equal(unitCheck.suggestedBaseStockUnit, 'g');
  assert.match(unitCheck.reason || '', /Invalid Base Stock Unit "2"/i);

  const factor = computeBaseUnitsPerPackage(virkon);
  assert.equal(factor, 500);
  assert.equal(baseQtyToPackages(1000, factor), 2); // NOT 1000 Bottles!

  const readiness = evaluateProductBillingReadiness(virkon, { checkStock: true });
  assert.equal(readiness.billingEligible, false);
  assert.equal(readiness.primaryErrorCode, 'INVALID_UNIT_CONFIGURATION');
  assert.ok(readiness.adminReviewFlags.includes('INVALID_UNIT_CONFIGURATION'));
});

test('Normalized Inventory Valuation fixes retail inflation and flags missing-cost batches without fabricating GP', () => {
  const pVirkon = {
    _id: new mongoose.Types.ObjectId(),
    name: 'Virkon',
    code: 'CPF-010',
    company: 'CPF',
    packageType: 'Bottle',
    packSize: 500,
    unit: 'g',
    baseStockUnit: '2',
    pricingBasis: 'per_package',
    gstRate: 18,
    mrp: 1300,
    mrpPaise: 130000,
    cashSellingDiscountPercent: 10,
    creditSellingDiscountPercent: 5,
    cashSellingRate: 1170,
    cashSellingRatePaise: 117000,
    creditSellingRate: 1235,
    creditSellingRatePaise: 123500,
    stockQuantity: 1500,
  };
  const pZeroCost = {
    _id: new mongoose.Types.ObjectId(),
    name: 'Alpha Pro Advance',
    code: 'CPF-002',
    company: 'CPF',
    packageType: 'Packet',
    packSize: 2,
    unit: 'kg',
    baseStockUnit: 'kg',
    pricingBasis: 'per_package',
    gstRate: 18,
    cashSellingRate: 2174.65,
    cashSellingRatePaise: 217465,
    creditSellingRate: 2673.75,
    creditSellingRatePaise: 267375,
    stockQuantity: 2,
  };

  const b1 = {
    _id: new mongoose.Types.ObjectId(),
    productId: pVirkon._id,
    batchNumber: '0002-7296',
    status: 'active',
    ownershipType: 'owned',
    availableQuantity: 1000,
    receivedQuantity: 1000,
    landedCostPaise: 204,
    purchaseRatePaise: 204,
  };
  const b2 = {
    _id: new mongoose.Types.ObjectId(),
    productId: pVirkon._id,
    batchNumber: '0003-7296',
    status: 'active',
    ownershipType: 'consignment',
    availableQuantity: 500,
    receivedQuantity: 500,
    landedCostPaise: 214,
    purchaseRatePaise: 214,
  };
  const bMissingCost = {
    _id: new mongoose.Types.ObjectId(),
    productId: pZeroCost._id,
    batchNumber: 'BT-001',
    status: 'active',
    ownershipType: 'owned',
    availableQuantity: 2, // 1 Packet missing cost
    receivedQuantity: 4,
    unitCostPaise: 0,
    landedCostPaise: 0,
  };

  const summary = computeInventoryValuationSummary([pVirkon, pZeroCost], [b1, b2, bMissingCost]);
  assert.equal(summary.ownedCostPaise, 204000); // ₹2,040.00
  assert.equal(summary.consignmentCostPaise, 107000); // ₹1,070.00
  // Cash retail: Virkon (3 Bottles × ₹1,170) + Alpha (1 Packet × ₹2,174.65) = ₹5,684.65 (never ₹1,77,71,526!)
  assert.equal(summary.expectedCashSellingValuePaise, 3 * 117000 + 217465);
  assert.equal(summary.expectedCreditSellingValuePaise, 3 * 123500 + 267375);
  assert.equal(summary.missingCostBatchCount, 1);
  assert.equal(summary.missingCostBatches[0].batchNumber, 'BT-001');
  // Uncosted BT-001 is excluded from expected GP so it never fakes 100% margin!
  assert.equal(summary.costedNetCashRevenuePaise < summary.expectedCashSellingValuePaise, true);
});

test('Phase 4B UAT HTTP Integration: Farmer Edit + Invoice Snapshot, Batch Edit + Financial Correction, Package Adjustment, Movements & Physical Count', async (t) => {
  const store = {
    farmers: [] as any[],
    invoices: [] as any[],
    products: [] as any[],
    batches: [] as any[],
    movements: [] as any[],
    verifications: [] as any[],
    audits: [] as any[],
    goodsReceipts: [] as any[],
    purchaseOrders: [] as any[],
    suppliers: [] as any[],
  };

  const f1Id = new mongoose.Types.ObjectId();
  const f2Id = new mongoose.Types.ObjectId();
  store.farmers.push(
    {
      _id: f1Id,
      tenantId: 'shop',
      farmerCode: 'FRM-2026-0001',
      name: 'Ramesh Rao',
      phoneNumber: '9876543210',
      normalizedPhone: '9876543210',
      whatsappNumber: '9876543210',
      village: 'Bhimavaram',
      whatsappOptIn: true,
      creditDueDays: 30,
      creditStatus: 'approved',
      creditLimitPaise: 5000000,
      totalCreditPaise: 120000,
      isActive: true,
    },
    {
      _id: f2Id,
      tenantId: 'shop',
      farmerCode: 'FRM-2026-0002',
      name: 'Suresh Babu',
      phoneNumber: '9123456789',
      normalizedPhone: '9123456789',
      village: 'Akividu',
      isActive: true,
    }
  );

  const pVirkonId = new mongoose.Types.ObjectId();
  const bVirkonId = new mongoose.Types.ObjectId();
  store.products.push({
    _id: pVirkonId,
    tenantId: 'shop',
    name: 'Virkon',
    code: 'CPF-010',
    company: 'CPF',
    category: 'Medicine',
    packageType: 'Bottle',
    packSize: 500,
    unit: 'g',
    baseStockUnit: 'g',
    allowLooseSale: false,
    stockQuantity: 1000,
    gstRate: 18,
    mrp: 1300,
    mrpPaise: 130000,
    cashSellingRate: 1100,
    cashSellingRatePaise: 110000,
    creditSellingRate: 1200,
    creditSellingRatePaise: 120000,
    isActive: true,
  });
  store.batches.push({
    _id: bVirkonId,
    tenantId: 'shop',
    productId: pVirkonId,
    batchNumber: '0002-7296',
    status: 'active',
    ownershipType: 'owned',
    receivedQuantity: 1500,
    soldQuantity: 500,
    availableQuantity: 1000,
    quantity: 1000,
    expiryDate: new Date('2027-06-30T00:00:00.000Z'),
    purchaseRatePaise: 180,
    landedCostPaise: 204,
    unitCostPaise: 204,
    mrpPaise: 130000,
  });

  const oldInvId = new mongoose.Types.ObjectId();
  store.invoices.push({
    _id: oldInvId,
    invoiceNumber: 'INV-OLD-001',
    customerType: 'shop_farmer',
    farmerId: String(f1Id),
    farmerSnapshot: {
      name: 'Ramesh Rao',
      farmerCode: 'FRM-2026-0001',
      phoneNumber: '9876543210',
      village: 'Bhimavaram',
    },
    billingMode: 'cash',
    status: 'paid',
    items: [{ productId: pVirkonId, productName: 'Virkon', quantity: 1, totalPaise: 110000, taxableAmountPaise: 93220, gstAmountPaise: 16780, gstPercent: 18 }],
    createdAt: new Date(Date.now() - 2 * 3600 * 1000),
  });
  store.movements.push(
    {
      _id: new mongoose.Types.ObjectId(),
      productId: pVirkonId,
      batchId: bVirkonId,
      type: 'IN',
      reason: 'goods_receipt',
      quantity: 1500,
      unit: 'g',
      createdAt: new Date(Date.now() - 4 * 3600 * 1000),
      createdBy: 'owner-1',
    },
    {
      _id: new mongoose.Types.ObjectId(),
      productId: pVirkonId,
      batchId: bVirkonId,
      type: 'OUT',
      reason: 'sale_invoice',
      referenceType: 'Invoice',
      referenceId: oldInvId,
      quantity: -500,
      unit: 'g',
      unitCostPaise: 204,
      createdAt: new Date(Date.now() - 2 * 3600 * 1000),
      createdBy: 'staff-1',
    }
  );

  // Mock Mongoose queries & transaction session
  t.mock.method(mongoose, 'startSession', async () => ({
    withTransaction: async (fn: any) => fn(),
    endSession: async () => {},
  }));
  t.mock.method(AuditLog, 'create', async (doc: any) => {
    const arr = Array.isArray(doc) ? doc : [doc];
    const saved = arr.map((d) => ({ _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...d }));
    store.audits.push(...saved);
    return Array.isArray(doc) ? saved : saved[0];
  });
  t.mock.method(AuditLog, 'find', (filter: any = {}) => {
    const list = store.audits.filter((a) => {
      if (filter.$or) {
        return filter.$or.some((cond: any) =>
          (cond.documentId && String(a.documentId) === String(cond.documentId)) ||
          (cond['metadata.batchId'] && String(a.metadata?.batchId) === String(cond['metadata.batchId']))
        );
      }
      return true;
    });
    return wrapQuery(list);
  });

  t.mock.method(ShopFarmer, 'findById', (id: any) => {
    const f = store.farmers.find((x) => String(x._id) === String(id));
    return wrapQuery(f ? attachSave(store.farmers, f) : null);
  });
  t.mock.method(ShopFarmer, 'findOne', (filter: any = {}) => {
    const match = store.farmers.find((f) => {
      if (filter._id?.$ne && String(f._id) === String(filter._id.$ne)) return false;
      if (filter.$or) {
        return filter.$or.some((c: any) =>
          (c.phoneNumber && f.phoneNumber === c.phoneNumber) ||
          (c.normalizedPhone && f.normalizedPhone === c.normalizedPhone)
        );
      }
      return true;
    });
    return wrapQuery(match ? attachSave(store.farmers, match) : null);
  });
  t.mock.method(ShopFarmer, 'findByIdAndUpdate', async (id: any, patch: any) => {
    const idx = store.farmers.findIndex((f) => String(f._id) === String(id));
    if (idx < 0) return null;
    store.farmers[idx] = { ...store.farmers[idx], ...(patch.$set || {}) };
    return attachSave(store.farmers, store.farmers[idx]);
  });

  t.mock.method(Product, 'find', () => wrapQuery(store.products.map((p) => attachSave(store.products, p))));
  t.mock.method(Product, 'findById', (id: any) => {
    const p = store.products.find((x) => String(x._id) === String(id));
    return wrapQuery(p ? attachSave(store.products, p) : null);
  });
  t.mock.method(Product, 'findOneAndUpdate', async (filter: any, upd: any) => {
    const p = store.products.find((x) => String(x._id) === String(filter._id));
    if (!p) return null;
    if (filter.stockQuantity?.$gte != null && Number(p.stockQuantity || 0) < filter.stockQuantity.$gte) return null;
    if (upd.$inc?.stockQuantity != null) p.stockQuantity = (p.stockQuantity || 0) + upd.$inc.stockQuantity;
    return attachSave(store.products, p);
  });

  t.mock.method(Batch, 'find', () => wrapQuery(store.batches.map((b) => {
    const prod = store.products.find((p) => String(p._id) === String(b.productId));
    return attachSave(store.batches, { ...b, productId: prod || b.productId });
  })));
  t.mock.method(Batch, 'findById', (id: any) => {
    const b = store.batches.find((x) => String(x._id) === String(id));
    const doc = b ? attachSave(store.batches, b) : null;
    const q = wrapQuery(doc);
    q.populate = (field: string) => {
      if (doc && field === 'productId') {
        const prod = store.products.find((p) => String(p._id) === String(doc.productId?._id || doc.productId));
        if (prod) doc.productId = deepClone(prod);
      }
      return q;
    };
    return q;
  });
  t.mock.method(Batch, 'findOne', (filter: any = {}) => {
    const hit = store.batches.find((b) => {
      if (filter._id?.$ne && String(b._id) === String(filter._id.$ne)) return false;
      if (filter.productId && String(b.productId) !== String(filter.productId)) return false;
      if (filter.batchNumber && b.batchNumber !== filter.batchNumber) return false;
      return true;
    });
    return wrapQuery(hit ? attachSave(store.batches, hit) : null);
  });

  t.mock.method(StockMovement, 'find', () => wrapQuery(deepClone(store.movements)));
  t.mock.method(StockMovement, 'findOne', () => wrapQuery(null));
  t.mock.method(StockMovement, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const saved = arr.map((d) => ({ _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...d }));
    store.movements.push(...saved);
    return Array.isArray(docs) ? saved : saved[0];
  });

  t.mock.method(Invoice, 'find', () => wrapQuery(deepClone(store.invoices)));
  t.mock.method(Invoice, 'findById', (id: any) => {
    const inv = store.invoices.find((i) => String(i._id) === String(id));
    return wrapQuery(deepClone(inv || null));
  });
  t.mock.method(GoodsReceipt, 'find', () => wrapQuery([]));
  t.mock.method(PurchaseOrder, 'find', () => wrapQuery([]));
  t.mock.method(Supplier, 'find', () => wrapQuery([]));
  t.mock.method(Payment, 'find', () => wrapQuery([]));
  t.mock.method(CompanyMaster, 'findOne', () => wrapQuery({ name: 'Kakatiya Aqua Needs' }));
  t.mock.method(AdminUser, 'find', () => wrapQuery([]));
  t.mock.method(StaffUser, 'find', () => wrapQuery([]));
  t.mock.method(ShopCulture, 'findById', () => wrapQuery(null));
  t.mock.method(PhysicalStockVerification, 'find', () => wrapQuery(deepClone(store.verifications)));
  t.mock.method(PhysicalStockVerification, 'findById', (id: any) => {
    const v = store.verifications.find((x) => String(x._id) === String(id));
    return wrapQuery(v ? attachSave(store.verifications, v) : null);
  });
  t.mock.method(PhysicalStockVerification, 'create', async (doc: any) => {
    const saved = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...doc };
    store.verifications.push(saved);
    return attachSave(store.verifications, saved);
  });

  t.mock.method(ShopRole, 'findOne', () => wrapQuery(null));
  const app = express();
  app.use(express.json());
  app.use('/api/shop/farmers', shopFarmersRouter);
  app.use('/api/shop/inventory', inventoryRouter);
  app.use('/api/shop/products', productsRouter);
  app.use('/api/shop/reports', reportsRouter);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as any;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  process.env.NODE_ENV = 'test';
  const ownerToken = signAccess({ id: 'owner-1', role: 'owner', name: 'Test Owner' });
  const opsToken = signAccess({ id: 'ops-1', role: 'operations_admin', name: 'Test Ops Admin' });
  const staffToken = signAccess({ id: 'staff-1', role: 'billing_staff', name: 'Test Billing Staff' });

  const callApi = async (token: string, method: string, path: string, body?: any) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };

  // 1. Farmer Edit preserves ID, code & old invoice snapshot, rejects duplicate phone, restricts financial edits
  const dupTry = await callApi(opsToken, 'PUT', `/api/shop/farmers/${f1Id}`, { phoneNumber: '9123456789' });
  assert.equal(dupTry.status, 409);

  const creditTamperTry = await callApi(opsToken, 'PUT', `/api/shop/farmers/${f1Id}`, { creditDueDays: 99 });
  assert.equal(creditTamperTry.status, 403);

  const fEditOk = await callApi(opsToken, 'PUT', `/api/shop/farmers/${f1Id}`, {
    name: 'Ramesh Rao K',
    phoneNumber: '9988112233',
    whatsappNumber: '9988112244',
    village: 'Undi',
    reason: 'Phone & WhatsApp corrected',
  });
  assert.equal(fEditOk.status, 200);
  assert.equal(fEditOk.data.farmerCode, 'FRM-2026-0001');
  assert.equal(fEditOk.data.phoneNumber, '9988112233');

  // Verify previously issued invoice keeps OLD snapshot!
  const oldPrint = await buildInvoicePrintContract(String(oldInvId), 'owner');
  assert.equal(oldPrint.customer.phoneNumber, '9876543210');
  assert.equal(oldPrint.customer.village, 'Bhimavaram');

  // 2. Reject invalid numeric baseStockUnit on Product Master save
  const badProd = await callApi(ownerToken, 'POST', '/api/shop/products', {
    company: 'CPF',
    name: 'Test Bad Unit',
    category: 'Medicine',
    packageType: 'Bottle',
    packSize: 500,
    unit: 'g',
    baseStockUnit: '2',
  });
  assert.equal(badProd.status, 400);
  assert.equal(badProd.data.code, 'INVALID_UNIT_CONFIGURATION');

  // 3. Batch Edit blocks quantity & financial tampering, supports metadata edits + financial correction
  const blockQtyEdit = await callApi(ownerToken, 'PUT', `/api/shop/inventory/batches/${bVirkonId}`, {
    availableQuantity: 5000,
    reason: 'Tamper try',
  });
  assert.equal(blockQtyEdit.status, 400);

  const bEditOk = await callApi(opsToken, 'PUT', `/api/shop/inventory/batches/${bVirkonId}`, {
    batchNumber: '0002-7296-REV',
    mrp: 1350,
    notes: 'Updated label MRP',
    reason: 'Label verification',
  });
  assert.equal(bEditOk.status, 200);
  assert.equal(bEditOk.data.batch.batchNumber, '0002-7296-REV');

  const staffFinDeny = await callApi(staffToken, 'POST', `/api/shop/inventory/batches/${bVirkonId}/financial-correction`, {
    purchaseRatePerPackage: 900,
    reason: 'Unauthorized try',
  });
  assert.equal(staffFinDeny.status, 403);

  const finCorrOk = await callApi(ownerToken, 'POST', `/api/shop/inventory/batches/${bVirkonId}/financial-correction`, {
    purchaseRatePerPackage: 950,
    gstPercent: 18,
    taxBasis: 'inclusive',
    allocatedExpensePerPackage: 50,
    reason: 'Added freight per supplier bill',
  });
  assert.equal(finCorrOk.status, 200);
  assert.equal(finCorrOk.data.batch.landedCostPerPackagePaise, 100000);

  const bHistStaff = await callApi(staffToken, 'GET', `/api/shop/inventory/batches/${bVirkonId}/history`);
  assert.equal(bHistStaff.status, 200);
  const finLog = bHistStaff.data.logs.find((l: any) => l.action === 'BATCH_FINANCIAL_CORRECTION');
  assert.equal(finLog.restricted, true);

  // 4. Package-based adjustment rejects fractional sealed package, accepts whole packages & converts cleanly
  const fracAdj = await callApi(ownerToken, 'POST', '/api/shop/inventory/adjustments', {
    productId: String(pVirkonId),
    batchId: String(bVirkonId),
    action: 'add',
    quantityPackages: 1.5,
    reason: 'manual_adjustment',
    notes: 'Invalid fractional bottle',
  });
  assert.equal(fracAdj.status, 400);

  const wholeAdj = await callApi(ownerToken, 'POST', '/api/shop/inventory/adjustments', {
    productId: String(pVirkonId),
    batchId: String(bVirkonId),
    action: 'add',
    quantityPackages: 1,
    reason: 'audit_correction',
    notes: 'Found 1 extra bottle in store',
  });
  assert.equal(wholeAdj.status, 201);
  assert.equal(wholeAdj.data.productStockQuantity, 1500); // +500g = 3 Bottles total

  // 5. Stock Movements reconstructs opening/inward/outward/closing packages & strips cost for staff
  const mvOwner = await callApi(ownerToken, 'GET', '/api/shop/inventory/movements?paginate=true');
  assert.equal(mvOwner.status, 200);
  assert.equal(mvOwner.data.total, 3);
  assert.equal(mvOwner.data.items[0].closingPackages, 3);
  assert.ok(mvOwner.data.items[0].unitCostPerPackagePaise != null);

  const mvStaff = await callApi(staffToken, 'GET', '/api/shop/inventory/movements?paginate=true');
  assert.equal(mvStaff.status, 200);
  assert.equal(mvStaff.data.items[0].unitCostPerPackagePaise, undefined);

  // 6. Daily Stock Report + Physical Count Verification workflow (no auto inventory mutation until Admin approval)
  const dayRes = await callApi(ownerToken, 'GET', '/api/shop/inventory/daily-report');
  assert.equal(dayRes.status, 200);
  const vRow = dayRes.data.rows.find((r: any) => String(r.productId) === String(pVirkonId));
  assert.equal(vRow.closingPackages, 3);
  assert.equal(vRow.cashSalesPackages, 1);

  const subPhys = await callApi(staffToken, 'POST', '/api/shop/inventory/daily-report/physical-count', {
    dateKey: dayRes.data.date,
    entries: [{ productId: String(pVirkonId), physicalPackages: 2, remarks: '1 bottle broken in rack' }],
  });
  assert.equal(subPhys.status, 201);
  assert.equal(store.products[0].stockQuantity, 1500); // Unchanged prior to Admin approval!

  const verifId = subPhys.data.verifications[0]._id;
  const revApprove = await callApi(ownerToken, 'POST', `/api/shop/inventory/daily-report/physical-count/${verifId}/review`, {
    action: 'approve_adjustment',
    batchId: String(bVirkonId),
    reviewNotes: 'Confirmed 1 damaged bottle write-off',
  });
  assert.equal(revApprove.status, 200);
  assert.equal(revApprove.data.adjustment.productStockQuantity, 1000); // Adjusted -1 Bottle -> 2 Bottles
});
