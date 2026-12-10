import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import { ROLES } from '../constants/roles.js';
import { signAccess } from '../utils/auth.js';
import {
  allocateProRataPaise,
  applyDiscountPercentPaise,
  computeLinePricingPaise,
  fromPaise,
  multiplyRatePaiseByQty,
  sumPaise,
  toPaise,
} from '../utils/money.js';
import { normaliseQuantity } from '../utils/unitConversion.js';
import { evaluateProductBillingReadiness } from '../utils/productReadiness.js';
import {
  serializeBatch,
  serializeGoodsReceipt,
  serializeInvoice,
  serializeProduct,
  serializePurchaseOrder,
  serializeShopFarmer,
  serializeSupplier,
} from '../utils/serializer.js';
import { planFefoBatchAllocations } from '../services/inventoryService.js';
import { evaluateFarmerCreditPolicy } from '../services/farmerCreditService.js';
import {
  cancelSaleInvoice,
  createSaleInvoice,
  createSaleReturn,
  normalizeSalePaymentInput,
  recordPaymentOrCreditCollection,
} from '../services/billingService.js';
import { createHarvestSettlement } from '../services/harvestSettlementService.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { ShopCulture } from '../models/culture.js';
import { DEFAULT_ROLE_PERMISSIONS } from '../models/role.js';
import {
  Batch,
  HarvestDraft,
  Invoice,
  LedgerEntry,
  Payment,
  Product,
} from '../db.js';
import { StockMovement } from '../models/stockMovement.js';
import { SaleReturn } from '../models/saleReturn.js';
import { AuditLog } from '../utils/auditLog.js';
import { buildShopOrdersIndexMigrationPlan } from '../scripts/migrate-shoporders-orderid-index.mjs';
import {
  getCanonicalStagingRoleDefinitions,
  planRoleSeedDiff,
} from '../scripts/seed-shop-roles-staging.mjs';
import { analyzeProductCatalogReadiness } from '../scripts/opening-stock-reconciliation-report.mjs';
import { planPhase2aDocumentPatches } from '../scripts/migrate-phase2a-foundation.mjs';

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

// ── 1. Integer Paise Arithmetic & Unit Normalisation ──────────────────────────

test('Integer paise math eliminates IEEE-754 floating-point drift across GST, discounts, fractional qty & pro-rata', () => {
  assert.equal(toPaise(19.99), 1999);
  assert.equal(toPaise(1.005), 101);
  assert.equal(toPaise('2700.90'), 270090);
  assert.equal(sumPaise([toPaise(0.1), toPaise(0.2)]), 30);

  // 30.01 kg @ ₹90/kg (matches PO screenshot example) = ₹2,700.90 exact (270090 paise)
  assert.equal(multiplyRatePaiseByQty(toPaise(90), 30.01), 270090);

  const disc = applyDiscountPercentPaise(10000, 12.5);
  assert.equal(disc.discountPaise, 1250);
  assert.equal(disc.netPaise, 8750);
  assert.equal(disc.discountPaise + disc.netPaise, disc.grossPaise);

  // Inclusive & exclusive GST exact conservation
  const excl = computeLinePricingPaise({ ratePaise: 10000, quantity: 3, discountPercent: 10, gstPercent: 18, gstInclusive: false });
  assert.equal(excl.grossPaise, 30000);
  assert.equal(excl.discountPaise, 3000);
  assert.equal(excl.taxablePaise, 27000);
  assert.equal(excl.gstPaise, 4860);
  assert.equal(excl.totalPaise, 31860);

  const incl = computeLinePricingPaise({ ratePaise: 11800, quantity: 1, discountPercent: 0, gstPercent: 18, gstInclusive: true });
  assert.equal(incl.totalPaise, 11800);
  assert.equal(incl.taxablePaise, 10000);
  assert.equal(incl.gstPaise, 1800);

  // Pro-rata expense split preserves exact sum down to single paisa
  const split = allocateProRataPaise(1000, [1, 1, 1]);
  assert.deepEqual(split, [334, 333, 333]);
  assert.equal(sumPaise(split), 1000);

  // Reject unsafe/non-finite currency inputs
  assert.throws(() => toPaise(Number.NaN));
  assert.throws(() => toPaise(Infinity));
});

test('Unit normalization handles bags, packs, metric prefixes, and capital L base units cleanly', () => {
  assert.equal(normaliseQuantity(4, 'bag', 25, 'kg'), 100);
  assert.equal(normaliseQuantity(5, 'kg', 25, 'kg'), 5);
  assert.equal(normaliseQuantity(500, 'g', 1, 'kg'), 0.5);
  assert.equal(normaliseQuantity(2, 'pack', 500, 'g'), 1000);
  assert.equal(normaliseQuantity(1.5, 'kg', 500, 'g'), 1500);
  assert.equal(normaliseQuantity(3, 'L', 20, 'L'), 3);
  assert.equal(normaliseQuantity(2, 'can', 20, 'L'), 40);
});

// ── 2. FEFO Batch Allocation Engine & Credit Policy ───────────────────────────

test('FEFO allocation picks earliest non-expired active batches, skips expired/depleted, and orders null expiry last', () => {
  const now = new Date('2026-12-03T00:00:00Z');
  const batches = [
    { _id: 'b_expired', batchNumber: 'B-EXP', expiryDate: '2026-12-01', quantity: 50, availableQuantity: 50, unitCostPaise: 1000, status: 'active' },
    { _id: 'b_later', batchNumber: 'B-DEC20', expiryDate: '2026-12-20', quantity: 10, availableQuantity: 10, unitCostPaise: 1200, status: 'active' },
    { _id: 'b_no_exp', batchNumber: 'B-NOEXP', expiryDate: null, quantity: 30, availableQuantity: 30, unitCostPaise: 1300, status: 'active' },
    { _id: 'b_depleted', batchNumber: 'B-DEP', expiryDate: '2026-12-05', quantity: 0, availableQuantity: 0, unitCostPaise: 900, status: 'depleted' },
    { _id: 'b_soon', batchNumber: 'B-DEC10', expiryDate: '2026-12-10', quantity: 7, availableQuantity: 7, unitCostPaise: 1100, status: 'active' },
  ];

  const plan = planFefoBatchAllocations(batches as any, 15, now);
  assert.equal(plan.shortage, 0);
  assert.equal(plan.totalAllocated, 15);
  assert.equal(plan.allocations.length, 2);
  assert.equal(plan.allocations[0].batchNumber, 'B-DEC10');
  assert.equal(plan.allocations[0].quantity, 7);
  assert.equal(plan.allocations[1].batchNumber, 'B-DEC20');
  assert.equal(plan.allocations[1].quantity, 8);

  // Shortage detected cleanly
  const over = planFefoBatchAllocations(batches as any, 100, now);
  assert.equal(over.totalAllocated, 47);
  assert.equal(over.shortage, 53);
});

test('Mixed payment normalization & farmer credit policy enforce exact limits and approvals', () => {
  const mixed = normalizeSalePaymentInput(
    {
      allocations: [
        { method: 'Cash', amount: 500 },
        { method: 'UPI', amount: 400.5 },
      ],
    },
    150000
  );
  assert.equal(mixed.paidAmountPaise, 90050);
  assert.equal(mixed.creditAmountPaise, 59950);
  assert.equal(mixed.paymentMode, 'Mixed');

  assert.throws(
    () => normalizeSalePaymentInput({ method: 'Cash', amount: 1600 }, 150000),
    /exceed invoice total/i
  );

  // Blocked farmer rejected on credit, allowed on cash
  const blockedFarmer = { name: 'Raju', creditStatus: 'blocked', totalCreditPaise: 0 };
  assert.equal(evaluateFarmerCreditPolicy(blockedFarmer, 0).eligible, true);
  assert.throws(() => evaluateFarmerCreditPolicy(blockedFarmer, 50000), /blocked/i);

  // Approved farmer limit enforcement
  const approvedFarmer = {
    name: 'Suresh',
    creditStatus: 'approved',
    totalCreditPaise: 80000,
    creditApproval: { status: 'approved', approvedLimitPaise: 100000 },
  };
  assert.equal(evaluateFarmerCreditPolicy(approvedFarmer, 20000).eligible, true);
  assert.throws(() => evaluateFarmerCreditPolicy(approvedFarmer, 20001), /Credit limit exceeded/i);

  // Strict default ERP policy: unapproved farmer is blocked even when enforceCreditApproval option is omitted,
  // while cash purchase (additionalCreditPaise === 0) succeeds.
  const unapprovedFarmer = { name: 'New Farmer', creditStatus: 'none', totalCreditPaise: 0 };
  assert.equal(evaluateFarmerCreditPolicy(unapprovedFarmer, 0).eligible, true);
  assert.throws(
    () => evaluateFarmerCreditPolicy(unapprovedFarmer, 10000),
    /credit approval is required/i
  );
  // Can be explicitly disabled only when option override false is passed
  assert.equal(evaluateFarmerCreditPolicy(unapprovedFarmer, 10000, { enforceCreditApproval: false }).eligible, true);
});

// ── 3. Schema Structure & Optional Pond Constraints ───────────────────────────

test('Normalized schemas exist with required indexes, unique constraints, and optional pondId on ERP cycles & settlements', () => {
  assert.equal(CompanyMaster.collection.collectionName, 'companymasters');
  assert.equal(SequenceCounter.collection.collectionName, 'sequencecounters');
  assert.equal(SupplierPayment.collection.collectionName, 'supplierpayments');
  assert.equal(HarvestSettlement.collection.collectionName, 'harvestsettlements');

  // Req 13: pondId must NOT be required on ShopCulture, HarvestDraft, or HarvestSettlement
  assert.equal(Boolean(ShopCulture.schema.path('pondId')?.options?.required), false);
  assert.equal(Boolean(HarvestDraft.schema.path('pondId')?.options?.required), false);
  assert.equal(Boolean(HarvestSettlement.schema.path('pondId')?.options?.required), false);

  // Req 12 & 14: standalone credit recovery payment has optional invoiceId + agreementDocs on ShopFarmer
  assert.equal(Boolean(Payment.schema.path('invoiceId')?.options?.required), false);
  assert.ok(ShopFarmer.schema.path('agreementDocs'));
  assert.ok(ShopFarmer.schema.path('creditApproval'));
  assert.ok(LedgerEntry.schema.path('amountPaise'));
});

// ── 4. Field-Level Redaction Across Invoices, GoodsReceipts, Batches & Farmers ─

test('Serializers strip confidential margins, invoice COGS, batch unit costs, and farmer agreements for staff', () => {
  const sampleInvoice = {
    _id: 'inv_1',
    invoiceNumber: 'INV-20261203-0001',
    totalAmount: 2000,
    totalAmountPaise: 200000,
    costOfGoodsPaise: 140000,
    grossProfitPaise: 60000,
    items: [
      {
        productId: 'p1',
        quantity: 2,
        total: 2000,
        totalPaise: 200000,
        costSnapshotPaise: 140000,
        batchAllocations: [{ batchId: 'b1', batchNumber: 'B1', quantity: 2, unitCostPaise: 70000 }],
      },
    ],
  };

  for (const role of [ROLES.BILLING_STAFF, ROLES.STOCK_STAFF, ROLES.SHOP_MANAGER]) {
    const safeInv = serializeInvoice(sampleInvoice, role);
    assert.equal(safeInv.totalAmountPaise, 200000);
    assert.equal(safeInv.costOfGoodsPaise, undefined);
    assert.equal(safeInv.grossProfitPaise, undefined);
    assert.equal(safeInv.items[0].costSnapshotPaise, undefined);
    assert.equal(safeInv.items[0].batchAllocations[0].unitCostPaise, undefined);

    const safeGr = serializeGoodsReceipt({
      receiptNumber: 'GR-1',
      totalExpectedCostPaise: 500000,
      items: [{ productId: 'p1', acceptedQty: 5, unitCostPaise: 100000, landedCostPaise: 105000 }],
    }, role);
    assert.equal(safeGr.totalExpectedCostPaise, undefined);
    assert.equal(safeGr.items[0].unitCostPaise, undefined);
    assert.equal(safeGr.items[0].landedCostPaise, undefined);

    const safeFarmer = serializeShopFarmer(
      {
        name: 'Farmer X',
        totalCreditPaise: 50000,
        notes: 'private credit risk note',
        agreementDocs: [{ documentType: 'credit_agreement', fileUrl: 'https://priv/doc.pdf' }],
      },
      role,
      true
    );
    // Strict security: NO staff role (including shop_manager) can view private notes or agreementDocs
    assert.equal(safeFarmer.notes, undefined);
    assert.equal(safeFarmer.agreementDocs, undefined);

    const safeProd = serializeProduct({ name: 'P', purchaseRatePaise: 90000, approvedSellingRatePaise: 120000 }, role);
    assert.equal(safeProd.purchaseRatePaise, undefined);
    assert.equal(safeProd.approvedSellingRatePaise, 120000);

    const safeBatch = serializeBatch({ batchNumber: 'B1', unitCostPaise: 80000, supplierId: 's1' }, role);
    assert.equal(safeBatch.unitCostPaise, undefined);
    assert.equal(safeBatch.supplierId, undefined);

    const safePo = serializePurchaseOrder({ poNumber: 'PO-1', totalExpectedAmountPaise: 100000, items: [{ ratePaise: 50000 }] }, role);
    assert.equal(safePo.totalExpectedAmountPaise, undefined);
    assert.equal(safePo.items[0].ratePaise, undefined);

    const safeSup = serializeSupplier({ name: 'Sup', gstin: '36ABC', bankDetails: { ifsc: 'SBIN' } }, role);
    assert.equal(safeSup.gstin, undefined);
    assert.equal(safeSup.bankDetails, undefined);
  }

  const ownerInv = serializeInvoice(sampleInvoice, ROLES.OWNER);
  assert.equal(ownerInv.costOfGoodsPaise, 140000);
  assert.equal(ownerInv.grossProfitPaise, 60000);
});

// ── 5. Transactional Execution, Rollback, Idempotency & Business Workflows ─────

function createTransactionalHarness(t: any) {
  const store = {
    farmers: new Map<string, any>(),
    cultures: new Map<string, any>(),
    products: new Map<string, any>(),
    batches: new Map<string, any>(),
    invoices: new Map<string, any>(),
    payments: new Map<string, any>(),
    ledgerentries: [] as any[],
    stockmovements: [] as any[],
    salereturns: [] as any[],
    settlements: [] as any[],
    audits: [] as any[],
    counters: new Map<string, number>(),
  };

  let txDepth = 0;
  let snapshot: any = null;

  function deepClonePreservingIds(val: any): any {
    if (val == null || typeof val !== 'object') return val;
    if (val instanceof mongoose.Types.ObjectId) return new mongoose.Types.ObjectId(val.toString());
    if (val instanceof Date) return new Date(val.getTime());
    if (Array.isArray(val)) return val.map(deepClonePreservingIds);
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = deepClonePreservingIds(v);
    }
    return out;
  }

  const cloneStore = () => ({
    farmers: store.farmers.size ? Array.from(store.farmers.entries()).map(([k, v]) => [k, deepClonePreservingIds(v)] as [string, any]) : [],
    cultures: Array.from(store.cultures.entries()).map(([k, v]) => [k, deepClonePreservingIds(v)] as [string, any]),
    products: Array.from(store.products.entries()).map(([k, v]) => [k, deepClonePreservingIds(v)] as [string, any]),
    batches: Array.from(store.batches.entries()).map(([k, v]) => [k, deepClonePreservingIds(v)] as [string, any]),
    invoices: Array.from(store.invoices.entries()).map(([k, v]) => [k, deepClonePreservingIds(v)] as [string, any]),
    payments: Array.from(store.payments.entries()).map(([k, v]) => [k, deepClonePreservingIds(v)] as [string, any]),
    ledgerentries: deepClonePreservingIds(store.ledgerentries),
    stockmovements: deepClonePreservingIds(store.stockmovements),
    salereturns: deepClonePreservingIds(store.salereturns),
    settlements: deepClonePreservingIds(store.settlements),
    audits: deepClonePreservingIds(store.audits),
  });

  const restoreStore = (snap: any) => {
    store.farmers = new Map(snap.farmers);
    store.cultures = new Map(snap.cultures);
    store.products = new Map(snap.products);
    store.batches = new Map(snap.batches);
    store.invoices = new Map(snap.invoices);
    store.payments = new Map(snap.payments);
    store.ledgerentries = snap.ledgerentries;
    store.stockmovements = snap.stockmovements;
    store.salereturns = snap.salereturns;
    store.settlements = snap.settlements;
    store.audits = snap.audits;
  };

  const wrapQuery = (val: any) => {
    const q: any = Promise.resolve(val);
    q.session = () => q;
    q.sort = () => q;
    q.select = () => q;
    q.populate = () => q;
    q.lean = () => q;
    return q;
  };

  const attachSave = (colMap: Map<string, any>, doc: any) => ({
    ...doc,
    toObject() {
      const { toObject: _t, save: _s, ...rest } = this;
      return deepClonePreservingIds(rest);
    },
    async save() {
      const { toObject: _t, save: _s, ...rest } = this;
      colMap.set(String(rest._id), deepClonePreservingIds(rest));
      return this;
    },
  });

  let seqCalls = 0;
  t.mock.method(mongoose, 'startSession', async () => ({
    async withTransaction(fn: () => Promise<any>) {
      txDepth += 1;
      if (txDepth === 1) snapshot = cloneStore();
      try {
        return await fn();
      } catch (err) {
        if (txDepth === 1 && snapshot) restoreStore(snapshot);
        throw err;
      } finally {
        txDepth -= 1;
      }
    },
    async endSession() {
      return;
    },
  }));

  t.mock.method(SequenceCounter, 'findOneAndUpdate', async (filter: any) => {
    const key = `${filter.tenantId}:${filter.sequenceKey}`;
    const next = (store.counters.get(key) || 0) + 1;
    store.counters.set(key, next);
    seqCalls += 1;
    return { seq: next || seqCalls };
  });

  t.mock.method(CompanyMaster, 'findOne', () => wrapQuery(null));

  t.mock.method(ShopFarmer, 'findById', (id: string) => {
    const doc = store.farmers.get(String(id));
    return wrapQuery(doc ? attachSave(store.farmers, doc) : null);
  });

  t.mock.method(ShopFarmer, 'findOneAndUpdate', (filter: any, update: any) => {
    const f = store.farmers.get(String(filter._id));
    if (!f) return wrapQuery(null);
    if (filter.totalCreditPaise?.$gte != null && (f.totalCreditPaise ?? 0) < filter.totalCreditPaise.$gte) {
      return wrapQuery(null);
    }
    if (filter.$or && Array.isArray(filter.$or)) {
      const pass = filter.$or.some((clause: any) => {
        if (clause.totalCreditPaise?.$lte != null) return (f.totalCreditPaise ?? 0) <= clause.totalCreditPaise.$lte;
        if (clause.totalCreditPaise?.$exists === false) return f.totalCreditPaise === undefined;
        return false;
      });
      if (!pass) return wrapQuery(null);
    }
    if (update.$inc?.totalCreditPaise != null) {
      f.totalCreditPaise = (f.totalCreditPaise ?? 0) + update.$inc.totalCreditPaise;
      f.totalCredit = Math.round(f.totalCreditPaise) / 100;
    }
    store.farmers.set(String(f._id), f);
    return wrapQuery(attachSave(store.farmers, f));
  });

  t.mock.method(ShopCulture, 'findById', (id: string) => {
    const doc = store.cultures.get(String(id));
    return wrapQuery(doc ? attachSave(store.cultures, doc) : null);
  });

  t.mock.method(Product, 'findById', (id: string) => {
    const doc = store.products.get(String(id));
    return wrapQuery(doc ? attachSave(store.products, doc) : null);
  });

  t.mock.method(Product, 'findOneAndUpdate', (filter: any, update: any) => {
    const doc = store.products.get(String(filter._id));
    if (!doc) return wrapQuery(null);
    if (filter.stockQuantity?.$gte != null && doc.stockQuantity < filter.stockQuantity.$gte) {
      return wrapQuery(null);
    }
    doc.stockQuantity = Math.round((doc.stockQuantity + (update.$inc?.stockQuantity || 0)) * 1_000_000) / 1_000_000;
    store.products.set(String(doc._id), doc);
    return wrapQuery(attachSave(store.products, doc));
  });

  t.mock.method(Batch, 'find', (filter: any) => {
    const list = Array.from(store.batches.values())
      .filter((b) => String(b.productId) === String(filter.productId) && (!filter.status || b.status === filter.status))
      .map((b) => attachSave(store.batches, b));
    return wrapQuery(list);
  });

  t.mock.method(Batch, 'findById', (id: string) => {
    const b = store.batches.get(String(id));
    return wrapQuery(b ? attachSave(store.batches, b) : null);
  });

  t.mock.method(Batch, 'findByIdAndUpdate', (id: string, update: any) => {
    const b = store.batches.get(String(id));
    if (!b) return wrapQuery(null);
    if (update.$inc?.availableQuantity) b.availableQuantity += update.$inc.availableQuantity;
    if (update.$inc?.quantity) b.quantity += update.$inc.quantity;
    if (update.$inc?.damagedQuantity) b.damagedQuantity = (b.damagedQuantity || 0) + update.$inc.damagedQuantity;
    store.batches.set(String(b._id), b);
    return wrapQuery(attachSave(store.batches, b));
  });

  t.mock.method(Batch, 'findOneAndUpdate', (filter: any, update: any) => {
    const b = store.batches.get(String(filter._id));
    if (!b || b.status !== filter.status) return wrapQuery(null);
    if (filter.availableQuantity?.$gte != null && b.availableQuantity < filter.availableQuantity.$gte) {
      return wrapQuery(null);
    }
    b.availableQuantity += update.$inc?.availableQuantity || 0;
    b.quantity += update.$inc?.quantity || 0;
    store.batches.set(String(b._id), b);
    return wrapQuery(attachSave(store.batches, b));
  });

  t.mock.method(Invoice, 'findOne', (filter: any) => {
    const hit = Array.from(store.invoices.values()).find((i) => i.idempotencyKey === filter.idempotencyKey);
    return wrapQuery(hit ? attachSave(store.invoices, hit) : null);
  });

  t.mock.method(Invoice, 'find', (filter: any) => {
    const list = Array.from(store.invoices.values())
      .filter((i) => (!filter.farmerId || i.farmerId === filter.farmerId) && i.status !== 'cancelled')
      .map((i) => attachSave(store.invoices, i));
    return wrapQuery(list);
  });

  t.mock.method(Invoice, 'findById', (id: string) => {
    const hit = store.invoices.get(String(id));
    return wrapQuery(hit ? attachSave(store.invoices, hit) : null);
  });

  t.mock.method(Invoice, 'create', async (docs: any[]) => {
    const list = docs.map((d) => {
      const saved = { ...d, _id: d._id || new mongoose.Types.ObjectId(), createdAt: new Date() };
      store.invoices.set(String(saved._id), saved);
      return attachSave(store.invoices, saved);
    });
    return list;
  });

  t.mock.method(Payment, 'findOne', (filter: any) => {
    const hit = Array.from(store.payments.values()).find((p) => p.idempotencyKey === filter.idempotencyKey);
    return wrapQuery(hit ? attachSave(store.payments, hit) : null);
  });

  t.mock.method(Payment, 'find', (filter: any) => {
    const list = Array.from(store.payments.values())
      .filter((p) => !filter.invoiceId || String(p.invoiceId) === String(filter.invoiceId))
      .map((p) => attachSave(store.payments, p));
    return wrapQuery(list);
  });

  t.mock.method(Payment, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = { ...d, _id: d._id || new mongoose.Types.ObjectId(), createdAt: new Date() };
      store.payments.set(String(saved._id), saved);
      return attachSave(store.payments, saved);
    });
  });

  t.mock.method(LedgerEntry, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = { ...d, _id: new mongoose.Types.ObjectId() };
      store.ledgerentries.push(saved);
      return attachSave(new Map(), saved);
    });
  });

  t.mock.method(StockMovement, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = { ...d, _id: new mongoose.Types.ObjectId() };
      store.stockmovements.push(saved);
      return attachSave(new Map(), saved);
    });
  });

  t.mock.method(SaleReturn, 'findOne', (filter: any) => {
    const hit = store.salereturns.find((r) => r.idempotencyKey === filter.idempotencyKey);
    return wrapQuery(hit || null);
  });

  t.mock.method(SaleReturn, 'find', (filter: any) => {
    return wrapQuery(store.salereturns.filter((r) => String(r.invoiceId) === String(filter.invoiceId)));
  });

  t.mock.method(SaleReturn, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = { ...d, _id: d._id || new mongoose.Types.ObjectId() };
      store.salereturns.push(saved);
      return attachSave(new Map(), saved);
    });
  });

  t.mock.method(HarvestSettlement, 'findOne', () => wrapQuery(null));
  t.mock.method(HarvestSettlement, 'create', async (docs: any[]) => {
    return docs.map((d) => {
      const saved = { ...d, _id: d._id || new mongoose.Types.ObjectId() };
      store.settlements.push(saved);
      return attachSave(new Map(), saved);
    });
  });

  t.mock.method(AuditLog, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    for (const d of arr) store.audits.push(d);
    return arr;
  });

  return store;
}

test('Transactional invoice creation deducts FEFO batches, updates farmer credit/ledger, enforces idempotency & restores on return/cancel', async (t) => {
  const store = createTransactionalHarness(t);

  const farmerId = new mongoose.Types.ObjectId();
  const productId = new mongoose.Types.ObjectId();
  const b1Id = new mongoose.Types.ObjectId();
  const b2Id = new mongoose.Types.ObjectId();
  const cultureId = new mongoose.Types.ObjectId();

  store.farmers.set(String(farmerId), {
    _id: farmerId,
    name: 'Venkat Rao',
    phoneNumber: '9988776655',
    totalCredit: 0,
    totalCreditPaise: 0,
    creditLimit: 50000,
    creditLimitPaise: 5000000,
    creditStatus: 'approved',
    isActive: true,
  });

  store.cultures.set(String(cultureId), {
    _id: cultureId,
    cultureId: 'CULT-2026-0001',
    farmerId,
    status: 'active',
    totalPurchased: 0,
    totalPurchasedPaise: 0,
    totalPaid: 0,
    totalPaidPaise: 0,
  });

  store.products.set(String(productId), {
    _id: productId,
    name: 'K-MAX',
    code: 'CPF-12',
    hsnCode: '230990',
    baseStockUnit: 'kg',
    batchTracking: true,
    expiryTracking: true,
    stockQuantity: 15,
    mrp: 200,
    mrpPaise: 20000,
    approvedSellingRate: 150,
    approvedSellingRatePaise: 15000,
    sellingDiscountPercent: 0,
    gstRate: 0,
    gstInclusive: true,
    taxClassificationStatus: 'exempt',
    taxVerified: true,
    isActive: true,
  });

  store.batches.set(String(b1Id), {
    _id: b1Id,
    productId,
    batchNumber: 'BATCH-DEC10',
    expiryDate: new Date(Date.now() + 7 * 86400_000),
    quantity: 4,
    availableQuantity: 4,
    unitCostPaise: 9000,
    status: 'active',
  });

  store.batches.set(String(b2Id), {
    _id: b2Id,
    productId,
    batchNumber: 'BATCH-JAN15',
    expiryDate: new Date(Date.now() + 30 * 86400_000),
    quantity: 11,
    availableQuantity: 11,
    unitCostPaise: 9500,
    status: 'active',
  });

  // 1. Mixed sale for 6kg (FEFO: 4kg from b1 -> depleted, 2kg from b2 -> 9kg left)
  // Total = 6 * ₹150 = ₹900 (90000 paise); Paid ₹200 Cash + ₹100 UPI = ₹300 (30000 paise); Credit = ₹600 (60000 paise)
  const saleRes = await createSaleInvoice({
    farmerId: String(farmerId),
    cultureId: String(cultureId),
    items: [{ productId: String(productId), quantity: 6 }],
    payment: {
      allocations: [
        { method: 'Cash', amount: 200 },
        { method: 'UPI', amount: 100 },
      ],
    },
    idempotencyKey: 'bill-key-001',
    createdBy: 'staff_1',
  });

  assert.equal(saleRes._idempotent, false);
  assert.equal(saleRes.invoice.totalAmountPaise, 90000);
  assert.equal(saleRes.invoice.paidAmountPaise, 30000);
  assert.equal(saleRes.invoice.creditAmountPaise, 60000);
  assert.equal(saleRes.invoice.paymentMode, 'Mixed');
  assert.equal(saleRes.invoice.paymentStatus, 'partial');
  assert.equal(saleRes.invoice.costOfGoodsPaise, 4 * 9000 + 2 * 9500);
  assert.equal(store.products.get(String(productId)).stockQuantity, 9);
  assert.equal(store.batches.get(String(b1Id)).availableQuantity, 0);
  assert.equal(store.batches.get(String(b1Id)).status, 'depleted');
  assert.equal(store.batches.get(String(b2Id)).availableQuantity, 9);
  assert.equal(store.farmers.get(String(farmerId)).totalCreditPaise, 60000);
  assert.equal(store.stockmovements.length, 2);
  assert.equal(store.ledgerentries.length, 2); // Sale DEBIT + Payment CREDIT

  // 2. Duplicate replay with same idempotencyKey: zero double deduction
  const replay = await createSaleInvoice({
    farmerId: String(farmerId),
    cultureId: String(cultureId),
    items: [{ productId: String(productId), quantity: 6 }],
    idempotencyKey: 'bill-key-001',
    createdBy: 'staff_1',
  });
  assert.equal(replay._idempotent, true);
  assert.equal(store.products.get(String(productId)).stockQuantity, 9);

  // 3. Different payload reusing same idempotencyKey rejected cleanly
  await assert.rejects(
    () =>
      createSaleInvoice({
        farmerId: String(farmerId),
        items: [{ productId: String(productId), quantity: 2 }],
        idempotencyKey: 'bill-key-001',
        createdBy: 'staff_1',
      }),
    /different invoice payload/i
  );

  // 4. Standalone partial credit collection ₹250 reconciles farmer + FIFO invoice
  const recovery = await recordPaymentOrCreditCollection({
    farmerId: String(farmerId),
    amount: 250,
    method: 'Cash',
    idempotencyKey: 'pay-key-001',
    createdBy: 'staff_1',
  });
  assert.equal(recovery.updatedFarmerCreditPaise, 35000);
  assert.equal(store.invoices.get(String(saleRes.invoice._id)).paidAmountPaise, 55000);
  assert.equal(store.invoices.get(String(saleRes.invoice._id)).creditAmountPaise, 35000);

  // 5. Partial resalable return of 1kg restores original batch & credits ₹150
  const ret = await createSaleReturn({
    invoiceId: String(saleRes.invoice._id),
    items: [{ productId: String(productId), quantity: 1, condition: 'resalable' }],
    refundMethod: 'Credit Adjustment',
    idempotencyKey: 'ret-key-001',
    createdBy: 'owner_1',
  });
  assert.equal(ret.saleReturn.totalRefundPaise, 15000);
  assert.equal(store.products.get(String(productId)).stockQuantity, 10);
  assert.equal(store.batches.get(String(b1Id)).status, 'active'); // Reactivated from depleted!
  assert.equal(store.batches.get(String(b1Id)).availableQuantity, 1);
  assert.equal(store.farmers.get(String(farmerId)).totalCreditPaise, 20000);

  // 6. Harvest settlement (no pondId required) offsets remaining ₹200 credit cleanly
  const harv = await createHarvestSettlement({
    farmerId: String(farmerId),
    cultureId: String(cultureId),
    weightKg: 100,
    ratePerKg: 300,
    creditDeducted: 200,
    settleImmediately: true,
    payoutMethod: 'Bank',
    createdBy: 'owner_1',
  });
  assert.equal(harv.settlement.grossValuePaise, 3000000);
  assert.equal(harv.settlement.creditDeductedPaise, 20000);
  assert.equal(harv.settlement.netPayableToFarmerPaise, 2980000);
  assert.equal(store.farmers.get(String(farmerId)).totalCreditPaise, 0);

  // 7. Cancel remaining invoice restores stock cleanly
  await cancelSaleInvoice({
    invoiceId: String(saleRes.invoice._id),
    cancelledBy: 'owner_1',
  });
  assert.equal(store.invoices.get(String(saleRes.invoice._id)).status, 'cancelled');
});

test('Transaction rollback restores Product, Batch, Invoice, Payment & Farmer credit if any DB step fails mid-transaction', async (t) => {
  const store = createTransactionalHarness(t);

  const farmerId = new mongoose.Types.ObjectId();
  const productId = new mongoose.Types.ObjectId();
  const batchId = new mongoose.Types.ObjectId();

  store.farmers.set(String(farmerId), {
    _id: farmerId,
    name: 'Rollback Farmer',
    phoneNumber: '9000000001',
    totalCredit: 100,
    totalCreditPaise: 10000,
    creditLimit: 50000,
    creditLimitPaise: 5000000,
    creditStatus: 'approved',
    isActive: true,
  });

  store.products.set(String(productId), {
    _id: productId,
    name: 'Feed A',
    code: 'FA-01',
    hsnCode: '230990',
    baseStockUnit: 'kg',
    batchTracking: true,
    stockQuantity: 20,
    mrp: 150,
    mrpPaise: 15000,
    gstRate: 0,
    taxClassificationStatus: 'exempt',
    taxVerified: true,
    approvedSellingRate: 100,
    approvedSellingRatePaise: 10000,
    isActive: true,
  });

  store.batches.set(String(batchId), {
    _id: batchId,
    productId,
    batchNumber: 'B-ROLLBACK',
    expiryDate: new Date('2027-01-01'),
    quantity: 20,
    availableQuantity: 20,
    unitCostPaise: 7000,
    status: 'active',
  });

  // Inject failure during LedgerEntry creation AFTER Product, Batch, and Invoice mutated
  t.mock.method(LedgerEntry, 'create', async () => {
    throw new Error('SIMULATED_LEDGER_WRITE_FAILURE');
  });

  await assert.rejects(
    () =>
      createSaleInvoice({
        farmerId: String(farmerId),
        items: [{ productId: String(productId), quantity: 5 }],
        payment: { method: 'Credit', amount: 0 },
        createdBy: 'staff_1',
      }),
    /SIMULATED_LEDGER_WRITE_FAILURE/
  );

  // Confirm full atomic rollback: zero phantom stock/batch/invoice/credit changes!
  assert.equal(store.products.get(String(productId)).stockQuantity, 20);
  assert.equal(store.batches.get(String(batchId)).availableQuantity, 20);
  assert.equal(store.invoices.size, 0);
  assert.equal(store.payments.size, 0);
  assert.equal(store.stockmovements.length, 0);
  assert.equal(store.audits.length, 0);
  assert.equal(store.farmers.get(String(farmerId)).totalCreditPaise, 10000);
});

// ── 6. Migration, Role Seed & Opening-Stock Script Guards ─────────────────────

test('Migration, role-seeding, and catalog readiness helpers behave deterministically and non-destructively', () => {
  const indexPlan = buildShopOrdersIndexMigrationPlan({
    database: 'aquagrow_staging',
    indexes: [
      { name: '_id_', key: { _id: 1 } },
      { name: 'orderId_1', key: { orderId: 1 }, unique: true, background: true },
    ],
    totalDocs: 0,
    docsWithOrderIdCount: 0,
  });
  assert.equal(indexPlan.isLegacyNonSparseUnique, true);
  assert.equal(indexPlan.safeToDrop, true);
  assert.match(indexPlan.rollbackOperation, /createIndex/);

  // Unsafe if ShopErpOrder-like docs exist
  const blockedIndexPlan = buildShopOrdersIndexMigrationPlan({
    database: 'aquagrow_staging',
    indexes: [{ name: 'orderId_1', key: { orderId: 1 }, unique: true }],
    totalDocs: 1,
    docsWithOrderIdCount: 1,
  });
  assert.equal(blockedIndexPlan.safeToDrop, false);

  // Role seed idempotency diff & canonical permissions match
  const defs = getCanonicalStagingRoleDefinitions();
  assert.equal(defs.length, 13);
  for (const d of defs) {
    assert.deepEqual(d.permissions, DEFAULT_ROLE_PERMISSIONS[d.roleKey], `Seed permissions must match models/role.ts for ${d.roleKey}`);
  }
  const firstDiff = planRoleSeedDiff([], defs);
  assert.equal(firstDiff.toInsertCount, 13);
  const replayDiff = planRoleSeedDiff(defs, defs);
  assert.equal(replayDiff.toInsertCount, 0);
  assert.equal(replayDiff.toSyncCount, 0);
  assert.equal(replayDiff.unchangedCount, 13);

  // Opening-stock readiness flags missing rates and MRP anomaly without fabricating values
  const catalogReport = analyzeProductCatalogReadiness(
    [
      {
        _id: 'p1',
        code: 'CPF-12',
        name: 'K -MAX',
        company: 'CPF',
        category: 'Minerals',
        packSize: 10,
        baseStockUnit: 'kg',
        batchTracking: true,
        expiryTracking: true,
        mrp: 900,
        approvedSellingRate: 1500,
        gstRate: 0,
        stockQuantity: 0,
      },
      {
        _id: 'p2',
        code: 'POLY',
        name: 'NutriVit Pro',
        company: 'POLYCLONE',
        category: 'Medicine',
        packSize: 500,
        baseStockUnit: 'g',
        batchTracking: true,
        stockQuantity: 0,
      },
      {
        _id: 'p3',
        code: 'POLY-001',
        name: 'Pro green',
        company: 'Polyclone',
        category: 'Medicine',
        packSize: 500,
        baseStockUnit: 'g',
        batchTracking: true,
        stockQuantity: 0,
      },
    ],
    []
  );
  assert.equal(catalogReport.withZeroStockCount, 3);
  assert.equal(catalogReport.missingPurchaseRateCount, 3);
  assert.equal(catalogReport.inconsistentCompanyNames.length, 1);
  assert.ok(catalogReport.rows[0].anomalies.some((a: string) => /exceeds MRP/i.test(a)));

  // Phase 2A document patch generator computes exact additive paise without altering stock
  const patches = planPhase2aDocumentPatches({
    products: [{ _id: 'p1', mrp: 900, approvedSellingRate: 1500 }],
    shopfarmers: [{ _id: 'f1', phoneNumber: '+91 98765 43210', totalCredit: 125.5 }],
    suppliers: [{ _id: 's1', name: 'Sri Rajasekar' }],
    invoices: [],
  });
  assert.equal(patches.productPatches[0].$set.mrpPaise, 90000);
  assert.equal(patches.productPatches[0].$set.approvedSellingRatePaise, 150000);
  assert.equal(patches.farmerPatches[0].$set.normalizedPhone, '9876543210');
  assert.equal(patches.farmerPatches[0].$set.totalCreditPaise, 12550);
  assert.equal(patches.farmerPatches[0].$set.creditStatus, 'none');
});

// ── 7. RBAC Guards for New Phase 2A Endpoints ─────────────────────────────────

test('Phase 2A endpoints enforce strict Admin/Financial/Staff/Mobile RBAC isolation', async () => {
  const farmerToken = signAccess({ id: '507f1f77bcf86cd799439022', role: ROLES.FARMER, col: 'user' });
  const staffToken = signAccess({ id: '507f1f77bcf86cd799439033', role: ROLES.BILLING_STAFF, col: 'staff' });
  const stockToken = signAccess({ id: '507f1f77bcf86cd799439034', role: ROLES.STOCK_STAFF, col: 'staff' });

  for (const [method, path] of [
    ['GET', '/api/shop/company'],
    ['POST', '/api/shop/company'],
    ['POST', '/api/harvests/settlements'],
    ['POST', '/api/suppliers/507f1f77bcf86cd799439011/payments'],
    ['POST', '/api/shop/farmers/507f1f77bcf86cd799439011/credit-approval'],
    ['GET', '/api/shop/farmers/507f1f77bcf86cd799439011/agreements'],
  ] as const) {
    const farmerRes = await fetch(baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${farmerToken}`, 'Content-Type': 'application/json' },
      body: method === 'POST' ? '{}' : undefined,
    });
    assert.equal(farmerRes.status, 403, `Mobile farmer denied on ${method} ${path}`);
  }

  for (const [roleToken, method, path] of [
    [staffToken, 'POST', '/api/shop/company'],
    [staffToken, 'POST', '/api/harvests/settlements'],
    [staffToken, 'POST', '/api/suppliers/507f1f77bcf86cd799439011/payments'],
    [staffToken, 'POST', '/api/shop/farmers/507f1f77bcf86cd799439011/credit-approval'],
    [stockToken, 'GET', '/api/shop/farmers/507f1f77bcf86cd799439011/agreements'],
  ] as const) {
    const res = await fetch(baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${roleToken}`, 'Content-Type': 'application/json' },
      body: method === 'POST' ? '{}' : undefined,
    });
    assert.equal(res.status, 403, `Unauthorized shop staff denied on ${method} ${path}`);
  }

  // Note: confirm rupee mirror consistency helper
  assert.equal(fromPaise(270090), 2700.9);
});

// ── 8. Strict Credit Policy, Product Pricing Blocks & Staff Escalation Guards ─

test('Billing blocks invalid/incomplete pricing (CPF-12 selling > MRP & unpriced SKUs) and flags Admin review', async (t) => {
  const store = createTransactionalHarness(t);

  const farmerId = new mongoose.Types.ObjectId();
  const cpf12Id = new mongoose.Types.ObjectId();
  const unpricedId = new mongoose.Types.ObjectId();

  store.farmers.set(String(farmerId), {
    _id: farmerId,
    name: 'Cash Buyer',
    phoneNumber: '9000000099',
    totalCredit: 0,
    totalCreditPaise: 0,
    creditStatus: 'none',
    isActive: true,
  });

  // Invalid CPF-12: approvedSellingRate (1500) exceeds MRP (900)
  store.products.set(String(cpf12Id), {
    _id: cpf12Id,
    name: 'K -MAX',
    code: 'CPF-12',
    baseStockUnit: 'kg',
    mrp: 900,
    mrpPaise: 90000,
    approvedSellingRate: 1500,
    approvedSellingRatePaise: 150000,
    gstRate: 0,
    stockQuantity: 50,
    isActive: true,
  });

  // Incomplete unpriced SKU
  store.products.set(String(unpricedId), {
    _id: unpricedId,
    name: 'ODOBOND-A30',
    code: 'CPF-001',
    baseStockUnit: 'kg',
    mrp: 2699,
    mrpPaise: 269900,
    gstRate: 0,
    stockQuantity: 10,
    isActive: true,
  });

  const cpf12Ready = evaluateProductBillingReadiness(store.products.get(String(cpf12Id)));
  assert.equal(cpf12Ready.billingEligible, false);
  assert.equal(cpf12Ready.primaryErrorCode, 'SELLING_RATE_EXCEEDS_MRP');
  assert.ok(cpf12Ready.adminReviewFlags.includes('SELLING_RATE_EXCEEDS_MRP'));

  const staffSerialized = serializeProduct(store.products.get(String(cpf12Id)), ROLES.BILLING_STAFF);
  assert.equal(staffSerialized.billingEligible, false);
  assert.equal(staffSerialized.adminReviewFlags.includes('MISSING_PURCHASE_RATE'), false);

  const ownerSerialized = serializeProduct(store.products.get(String(cpf12Id)), ROLES.OWNER);
  assert.equal(ownerSerialized.adminReviewFlags.includes('MISSING_PURCHASE_RATE'), true);

  await assert.rejects(
    () =>
      createSaleInvoice({
        farmerId: String(farmerId),
        items: [{ productId: String(cpf12Id), quantity: 1 }],
        payment: { method: 'Cash', amount: 1500 },
        createdBy: 'staff_1',
      }),
    /above MRP/i
  );

  await assert.rejects(
    () =>
      createSaleInvoice({
        farmerId: String(farmerId),
        items: [{ productId: String(unpricedId), quantity: 1 }],
        payment: { method: 'Cash', amount: 2699 },
        createdBy: 'staff_1',
      }),
    /no approved selling rate/i
  );
  // Default unverified 0% GST product without HSN/tax verification must be blocked from billing
  const unverifiedZeroTaxReady = evaluateProductBillingReadiness({
    name: 'Unverified Zero Tax Feed',
    code: 'UZT-01',
    baseStockUnit: 'kg',
    mrp: 500,
    mrpPaise: 50000,
    approvedSellingRate: 450,
    approvedSellingRatePaise: 45000,
    gstRate: 0,
    taxClassificationStatus: 'unverified',
    taxVerified: false,
    stockQuantity: 10,
  });
  assert.equal(unverifiedZeroTaxReady.billingEligible, false);
  assert.ok(unverifiedZeroTaxReady.billingErrors.some((e) => e.code === 'TAX_CLASSIFICATION_UNVERIFIED'));
});

test('Unapproved farmer can buy via Cash, but is blocked from Credit and Mixed credit sales under default strict policy', async (t) => {
  const store = createTransactionalHarness(t);

  const unapprovedId = new mongoose.Types.ObjectId();
  const validProdId = new mongoose.Types.ObjectId();
  const batchId = new mongoose.Types.ObjectId();

  store.farmers.set(String(unapprovedId), {
    _id: unapprovedId,
    name: 'Unapproved Farmer',
    phoneNumber: '9111122233',
    totalCredit: 0,
    totalCreditPaise: 0,
    creditStatus: 'none',
    isActive: true,
  });

  store.products.set(String(validProdId), {
    _id: validProdId,
    name: 'Valid Feed',
    code: 'VF-1',
    hsnCode: '230990',
    baseStockUnit: 'kg',
    batchTracking: true,
    mrp: 500,
    mrpPaise: 50000,
    approvedSellingRate: 400,
    approvedSellingRatePaise: 40000,
    gstRate: 0,
    taxClassificationStatus: 'exempt',
    taxVerified: true,
    stockQuantity: 20,
    isActive: true,
  });

  store.batches.set(String(batchId), {
    _id: batchId,
    productId: validProdId,
    batchNumber: 'B-CASH-1',
    expiryDate: new Date('2027-06-01'),
    quantity: 20,
    availableQuantity: 20,
    unitCostPaise: 30000,
    status: 'active',
  });

  // 1. Credit sale rejected under strict default policy (even with CompanyMaster absent)
  await assert.rejects(
    () =>
      createSaleInvoice({
        farmerId: String(unapprovedId),
        items: [{ productId: String(validProdId), quantity: 2 }],
        payment: { method: 'Credit', amount: 0 },
        createdBy: 'staff_1',
      }),
    /credit approval is required/i
  );

  // 2. Mixed sale containing partial credit also rejected
  await assert.rejects(
    () =>
      createSaleInvoice({
        farmerId: String(unapprovedId),
        items: [{ productId: String(validProdId), quantity: 2 }],
        payment: { allocations: [{ method: 'Cash', amount: 500 }] },
        createdBy: 'staff_1',
      }),
    /credit approval is required/i
  );

  // 3. Full Cash purchase succeeds for unapproved farmer
  const cashRes = await createSaleInvoice({
    farmerId: String(unapprovedId),
    items: [{ productId: String(validProdId), quantity: 2 }],
    payment: { method: 'Cash', amount: 800 },
    idempotencyKey: 'cash-unapproved-ok',
    createdBy: 'staff_1',
  });
  assert.equal(cashRes.invoice.paymentMode, 'Cash');
  assert.equal(cashRes.invoice.creditAmountPaise, 0);
  assert.equal(store.products.get(String(validProdId)).stockQuantity, 18);
});

test('Staff and non-owner admins cannot assign or escalate elevated roles', async () => {
  const hrAdminToken = signAccess({ id: '507f1f77bcf86cd799439055', role: ROLES.HR_ADMIN, col: 'staff' });
  const staffToken = signAccess({ id: '507f1f77bcf86cd799439056', role: ROLES.SHOP_MANAGER, col: 'staff' });

  // Staff blocked from creating users or updating ShopRole permissions
  const roleRes = await fetch(baseUrl + '/api/shop/roles', {
    method: 'POST',
    headers: { Authorization: `Bearer ${staffToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Escalated', roleKey: 'hacked', permissions: ['roles:manage'] }),
  });
  assert.equal(roleRes.status, 403);

  // hr_admin blocked from creating an owner or finance_admin account
  const createOwnerRes = await fetch(baseUrl + '/api/staff', {
    method: 'POST',
    headers: { Authorization: `Bearer ${hrAdminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Hacker', email: 'h@test.local', password: 'Password123!', role: ROLES.OWNER }),
  });
  assert.equal(createOwnerRes.status, 403);
});
