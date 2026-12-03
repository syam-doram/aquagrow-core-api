/**
 * Real MongoDB Atlas Phase 2B Integration Test Suite (`aquagrow_staging`)
 * ──────────────────────────────────────────────────────────────────────────────
 * Connects ONLY to `aquagrow_staging` as `aquagrow_staging_user` with `autoIndex: false`
 * (zero unapproved persistent schema/index mutations).
 *
 * Uses isolated synthetic `tenantId = "itest_phase2b_<ts>"` and cleans up every
 * created synthetic document in `finally`, verifying `baselineCounts === postCleanupCounts`
 * across all real collections (15 real products, 3 real farmers, 1 real supplier, mobile/IoT).
 */
import assert from 'node:assert/strict';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import {
  assertStagingUserIsolated,
  validateStagingConnectionUri,
} from './inspect-shop-erp-staging.mjs';
import { ROLES } from '../constants/roles.js';
import { Batch, Product } from '../db.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { CompanyDeal } from '../models/companyDeal.js';
import { Supplier } from '../models/supplier.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import { SupplierReturn } from '../models/supplierReturn.js';
import { ConsignmentSettlement } from '../models/consignmentSettlement.js';
import { StockMovement } from '../models/stockMovement.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { AuditLog } from '../utils/auditLog.js';
import {
  addPurchaseOrderExpense,
  allocatePurchaseOrderExpenses,
  createPurchaseOrder,
  receivePurchaseOrderGoods,
  recordSupplierPayment,
  transitionPurchaseOrderStatus,
} from '../services/procurementService.js';
import {
  adjustBatchAndProductStock,
  buildInventoryReconciliationSummary,
  deductStockFEFO,
} from '../services/inventoryService.js';
import {
  approveAndExecuteSupplierReturn,
  createSupplierReturn,
  settleConsignmentStock,
} from '../services/supplierReturnService.js';
import { serializeBatch, serializeProduct, serializePurchaseOrder, serializeSupplier } from '../utils/serializer.js';
import { withTransaction } from '../utils/transaction.js';

function getArgValue(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return null;
  return process.argv[idx + 1];
}

const TRACKED_COLLECTIONS = [
  'products',
  'batches',
  'stockmovements',
  'companymasters',
  'suppliers',
  'purchaseorders',
  'goodsreceipts',
  'purchaseexpenses',
  'supplierpayments',
  'shopfarmers',
  'users',
  'ponds',
  'shoporders',
  'shoperporders',
  'auditlogs',
  'companydeals',
  'consignmentsettlements',
  'supplierreturns',
];

async function captureState(db: mongoose.mongo.Db) {
  const existingCols = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const counts: Record<string, number> = {};
  for (const name of TRACKED_COLLECTIONS) {
    counts[name] = existingCols.has(name) ? await db.collection(name).countDocuments({}) : 0;
  }
  return { existingCols, counts };
}

async function run() {
  if (!process.env.STAGING_MONGODB_URI) {
    await import('dotenv/config');
  }

  const uri = process.env.STAGING_MONGODB_URI || '';
  validateStagingConnectionUri(uri);

  const currentDns = dns.getServers();
  if (uri.startsWith('mongodb+srv://') && currentDns.every((ip) => ip === '127.0.0.1' || ip === '::1')) {
    dns.setServers(['8.8.8.8', '1.1.1.1']);
  }

  // autoIndex: false ensures test connection NEVER creates persistent Phase 2B indexes without approval
  await mongoose.connect(uri, {
    autoIndex: false,
    serverSelectionTimeoutMS: 20000,
    readPreference: 'primary',
    retryWrites: true,
  });

  const db = mongoose.connection.db!;
  const statusDoc = await db.command({ connectionStatus: 1, showPrivileges: true });
  assertStagingUserIsolated(statusDoc);

  const runTag = `${Date.now()}`;
  const testTenantId = `itest_phase2b_${runTag}`;
  const testResults: Array<{ name: string; status: 'PASSED'; details?: Record<string, any> }> = [];

  const createdCompanyIds: mongoose.Types.ObjectId[] = [];
  const createdDealIds: mongoose.Types.ObjectId[] = [];
  const createdSupplierIds: mongoose.Types.ObjectId[] = [];
  const createdProductIds: mongoose.Types.ObjectId[] = [];

  const baseline = await captureState(db);

  try {
    // ── 1. Create isolated Company, Deal, Supplier & Verified Products ─────────
    const company: any = await CompanyMaster.create({
      tenantId: testTenantId,
      code: `COMP-${runTag}`,
      name: `Test Aquatech ${runTag}`,
      recordType: 'manufacturer',
      paymentTermsDays: 30,
      isActive: true,
    });
    createdCompanyIds.push(company._id);

    const supplier: any = await Supplier.create({
      tenantId: testTenantId,
      code: `SUP-${runTag}`,
      name: `Test Wholesaler ${runTag}`,
      supplierType: 'distributor',
      companyIds: [company._id],
      phone: '9000000101',
      outstandingPayablePaise: 0,
      isActive: true,
    });
    createdSupplierIds.push(supplier._id);

    const deal: any = await CompanyDeal.create({
      tenantId: testTenantId,
      code: `DEAL-${runTag}`,
      title: '10+2 Promotional Scheme',
      dealType: 'promotional_scheme',
      companyId: company._id,
      supplierId: supplier._id,
      rules: { buyQty: 10, freeQty: 2, discountPercent: 5 },
      createdBy: 'itest_owner',
    });
    createdDealIds.push(deal._id);

    const prodA: any = await Product.create({
      tenantId: testTenantId,
      companyId: company._id,
      company: company.name,
      preferredSupplierId: supplier._id,
      supplierIds: [supplier._id],
      name: `ITest Probiotic ${runTag}`,
      code: `IT-PROB-${runTag}`,
      category: 'Probiotic',
      hsnCode: '230990',
      packSize: 10,
      unit: 'bag',
      baseStockUnit: 'kg',
      unitConversions: [{ unit: 'bag', factorToBase: 10 }],
      batchTracking: true,
      expiryTracking: true,
      mrp: 150,
      mrpPaise: 15000,
      approvedSellingRate: 120,
      approvedSellingRatePaise: 12000,
      gstRate: 12,
      gstInclusive: false,
      taxClassificationStatus: 'taxable',
      taxVerified: true,
      isReturnable: true,
      stockQuantity: 0,
      isActive: true,
    });
    const prodCons: any = await Product.create({
      tenantId: testTenantId,
      companyId: company._id,
      company: company.name,
      preferredSupplierId: supplier._id,
      name: `ITest Consign Mineral ${runTag}`,
      code: `IT-CONS-${runTag}`,
      category: 'Minerals',
      hsnCode: '230990',
      baseStockUnit: 'kg',
      batchTracking: true,
      expiryTracking: true,
      mrp: 200,
      mrpPaise: 20000,
      approvedSellingRate: 160,
      approvedSellingRatePaise: 16000,
      gstRate: 0,
      taxClassificationStatus: 'exempt',
      taxVerified: true,
      isReturnable: true,
      stockQuantity: 0,
      isActive: true,
    });
    createdProductIds.push(prodA._id, prodCons._id);

    // ── 2. Full Owned PO Lifecycle + Partial GRN + Expense Allocation + Multi-PO Payment
    const { purchaseOrder: po1 } = await createPurchaseOrder({
      tenantId: testTenantId,
      companyId: String(company._id),
      companyDealId: String(deal._id),
      supplierId: String(supplier._id),
      purchaseType: 'owned',
      paymentType: 'credit',
      items: [
        { productId: String(prodA._id), orderedQty: 10, freeQty: 2, rate: 100, gstPercent: 12, taxBasis: 'exclusive' },
      ],
      idempotencyKey: `itest-po1-${runTag}`,
      createdBy: 'itest_owner',
    });
    assert.equal(po1.status, 'DRAFT');

    await transitionPurchaseOrderStatus({ tenantId: testTenantId, purchaseOrderId: String(po1._id), targetStatus: 'APPROVED', updatedBy: 'itest_owner' });
    await transitionPurchaseOrderStatus({ tenantId: testTenantId, purchaseOrderId: String(po1._id), targetStatus: 'ORDERED', updatedBy: 'itest_owner' });

    const gr1 = await receivePurchaseOrderGoods({
      tenantId: testTenantId,
      purchaseOrderId: String(po1._id),
      supplierInvoiceNumber: `SI-1-${runTag}`,
      items: [
        {
          purchaseItemIndex: 0,
          acceptedQty: 6,
          freeAcceptedQty: 1,
          damagedQty: 1,
          batchNumber: `B-IT-A-${runTag}`,
          manufactureDate: '2026-01-10',
          expiryDate: '2028-06-30',
        },
      ],
      idempotencyKey: `itest-gr1-${runTag}`,
      receivedBy: 'itest_stock',
    });
    assert.equal(gr1.updatedPO.status, 'PARTIALLY_RECEIVED');

    const gr2 = await receivePurchaseOrderGoods({
      tenantId: testTenantId,
      purchaseOrderId: String(po1._id),
      supplierInvoiceNumber: `SI-2-${runTag}`,
      items: [
        {
          purchaseItemIndex: 0,
          acceptedQty: 4,
          freeAcceptedQty: 1,
          batchNumber: `B-IT-B-${runTag}`,
          manufactureDate: '2026-02-10',
          expiryDate: '2028-12-31',
        },
      ],
      idempotencyKey: `itest-gr2-${runTag}`,
      receivedBy: 'itest_stock',
    });
    assert.equal(gr2.updatedPO.status, 'RECEIVED');

    const prodAfterGr = await Product.findById(prodA._id).lean() as any;
    assert.equal(prodAfterGr.stockQuantity, 12); // 10 billed + 2 free

    const exp = await addPurchaseOrderExpense({
      tenantId: testTenantId,
      purchaseOrderId: String(po1._id),
      category: 'truck_rent',
      amount: 600,
      createdBy: 'itest_fin',
    });
    const alloc = await allocatePurchaseOrderExpenses({
      tenantId: testTenantId,
      purchaseOrderId: String(po1._id),
      allocationMethod: 'by_value',
      allocatedBy: 'itest_fin',
    });
    assert.equal(alloc.totalExpensePaise, exp.expense.amountPaise);

    // Duplicate allocation blocked cleanly in real Atlas transaction
    await assert.rejects(
      () => allocatePurchaseOrderExpenses({ tenantId: testTenantId, purchaseOrderId: String(po1._id), allocatedBy: 'itest_fin' }),
      /No unallocated purchase expenses found/i
    );
    await assert.rejects(
      () =>
        allocatePurchaseOrderExpenses({
          tenantId: testTenantId,
          purchaseOrderId: String(po1._id),
          expenseIds: [String(exp.expense._id)],
          allocatedBy: 'itest_fin',
        }),
      /already been allocated/i
    );

    const supPaidBefore = ((await Supplier.findById(supplier._id).lean()) as any).outstandingPayablePaise;
    const payRes = await recordSupplierPayment({
      tenantId: testTenantId,
      supplierId: String(supplier._id),
      purchaseOrderId: String(po1._id),
      amount: 500,
      method: 'Bank',
      idempotencyKey: `itest-spay-${runTag}`,
      createdBy: 'itest_fin',
    });
    const supPaidAfter = ((await Supplier.findById(supplier._id).lean()) as any).outstandingPayablePaise;
    assert.equal(supPaidBefore - supPaidAfter, payRes.supplierPayment.amountPaise);

    testResults.push({
      name: 'Owned PO Lifecycle, Partial GRNs, Free Scheme, Expense Pro-Rata Allocation & Supplier Payment',
      status: 'PASSED',
      details: { poNumber: po1.poNumber, stockAfterGr: prodAfterGr.stockQuantity, allocatedPaise: alloc.totalExpensePaise },
    });

    // ── 3. Consignment Stock Inward, FEFO Sale, Partial Settlement & Unsold Return
    const { purchaseOrder: consPo } = await createPurchaseOrder({
      tenantId: testTenantId,
      companyId: String(company._id),
      supplierId: String(supplier._id),
      purchaseType: 'consignment',
      items: [{ productId: String(prodCons._id), orderedQty: 8, rate: 100 }],
      createdBy: 'itest_owner',
    });
    await transitionPurchaseOrderStatus({ tenantId: testTenantId, purchaseOrderId: String(consPo._id), targetStatus: 'APPROVED', updatedBy: 'itest_owner' });
    await receivePurchaseOrderGoods({
      tenantId: testTenantId,
      purchaseOrderId: String(consPo._id),
      items: [{ purchaseItemIndex: 0, acceptedQty: 8, batchNumber: `B-CONS-${runTag}`, expiryDate: '2028-09-30' }],
      receivedBy: 'itest_stock',
    });
    // Zero payable accrued on consignment receipt
    assert.equal(((await Supplier.findById(supplier._id).lean()) as any).outstandingPayablePaise, supPaidAfter);

    const consBatch: any = await Batch.findOne({ batchNumber: `B-CONS-${runTag}` }).lean();
    await withTransaction(async (session) => {
      await deductStockFEFO({
        tenantId: testTenantId,
        productId: String(prodCons._id),
        requestedQuantity: 3,
        referenceType: 'Invoice',
        referenceId: new mongoose.Types.ObjectId(),
        reason: 'sale_invoice',
        createdBy: 'itest_staff',
        session,
      });
    });

    const settle = await settleConsignmentStock({
      tenantId: testTenantId,
      supplierId: String(supplier._id),
      companyId: String(company._id),
      items: [{ batchId: String(consBatch._id), settleQty: 3, unitPayout: 100 }],
      idempotencyKey: `itest-cset-${runTag}`,
      createdBy: 'itest_fin',
    });
    assert.equal(settle.settlement.totalPayablePaise, 30000);

    const consReturn = await createSupplierReturn({
      tenantId: testTenantId,
      supplierId: String(supplier._id),
      reasonCategory: 'unsold_consignment',
      items: [
        {
          productId: String(prodCons._id),
          batchId: String(consBatch._id),
          quantity: 5,
          condition: 'consignment_unsold',
          stockPool: 'sellable',
        },
      ],
      createdBy: 'itest_stock',
    });
    await approveAndExecuteSupplierReturn({
      tenantId: testTenantId,
      returnId: String(consReturn.supplierReturn._id),
      approvedBy: 'itest_owner',
    });
    assert.equal(((await Product.findById(prodCons._id).lean()) as any).stockQuantity, 0);

    testResults.push({
      name: 'Consignment Inward, FEFO Sale Tracking, Sold Settlement & Unsold Return',
      status: 'PASSED',
    });

    // ── 4. Owned Damaged/Sellable Return, Transaction Rollback & Staff Serializer Redaction
    const batchA1: any = await Batch.findOne({ batchNumber: `B-IT-A-${runTag}` }).lean();
    const dmgRet = await createSupplierReturn({
      tenantId: testTenantId,
      supplierId: String(supplier._id),
      purchaseOrderId: String(po1._id),
      reasonCategory: 'damaged',
      items: [{ productId: String(prodA._id), batchId: String(batchA1._id), quantity: 1, condition: 'damaged', stockPool: 'damaged' }],
      createdBy: 'itest_stock',
    });
    await approveAndExecuteSupplierReturn({
      tenantId: testTenantId,
      returnId: String(dmgRet.supplierReturn._id),
      approvedBy: 'itest_owner',
    });
    assert.equal(((await Batch.findById(batchA1._id).lean()) as any).damagedQuantity, 0);

    // Non-negative adjustment guard
    await assert.rejects(
      () =>
        adjustBatchAndProductStock({
          tenantId: testTenantId,
          productId: String(prodA._id),
          batchId: String(batchA1._id),
          deltaQuantity: -999,
          reason: 'manual_adjustment',
          notes: 'Must fail non-negative',
          createdBy: 'itest_owner',
        }),
      /below zero/i
    );

    // Concurrent stock deduction contention on Atlas
    const bLowBefore = ((await Batch.findById(batchA1._id).lean()) as any).availableQuantity;
    const pLowBefore = ((await Product.findById(prodA._id).lean()) as any).stockQuantity;
    const adj1 = await adjustBatchAndProductStock({
      tenantId: testTenantId,
      productId: String(prodA._id),
      batchId: String(batchA1._id),
      deltaQuantity: -2,
      reason: 'audit_correction',
      notes: 'Live Atlas adjustment verification',
      idempotencyKey: `itest-adj-${runTag}`,
      createdBy: 'itest_owner',
    });
    assert.equal(adj1.batch.availableQuantity, bLowBefore - 2);
    assert.equal(adj1.product.stockQuantity, pLowBefore - 2);

    // Explicit ACID transaction rollback on live Atlas
    const preRollbackStock = ((await Product.findById(prodA._id).lean()) as any).stockQuantity;
    await assert.rejects(
      () =>
        withTransaction(async (session) => {
          await Product.findByIdAndUpdate(prodA._id, { $inc: { stockQuantity: 99 } }, { session });
          throw new Error('SIMULATED_LIVE_ROLLBACK');
        }),
      /SIMULATED_LIVE_ROLLBACK/
    );
    assert.equal(((await Product.findById(prodA._id).lean()) as any).stockQuantity, preRollbackStock);

    // Concurrent contention: two racing reductions exceeding remaining batch stock (only 1 can win, never negative)
    const remainingOnBatch = ((await Batch.findById(batchA1._id).lean()) as any).availableQuantity;
    const halfPlus = Math.floor(remainingOnBatch / 2) + 1;
    const race = await Promise.allSettled([
      adjustBatchAndProductStock({
        tenantId: testTenantId,
        productId: String(prodA._id),
        batchId: String(batchA1._id),
        deltaQuantity: -halfPlus,
        reason: 'manual_adjustment',
        notes: 'Race worker 1',
        createdBy: 'itest_owner',
      }),
      adjustBatchAndProductStock({
        tenantId: testTenantId,
        productId: String(prodA._id),
        batchId: String(batchA1._id),
        deltaQuantity: -halfPlus,
        reason: 'manual_adjustment',
        notes: 'Race worker 2',
        createdBy: 'itest_owner',
      }),
    ]);
    const raceSuccessCount = race.filter((r) => r.status === 'fulfilled').length;
    const raceRejectCount = race.filter((r) => r.status === 'rejected').length;
    assert.equal(raceSuccessCount, 1);
    assert.equal(raceRejectCount, 1);
    const postRaceBatch = ((await Batch.findById(batchA1._id).lean()) as any).availableQuantity;
    assert.ok(postRaceBatch >= 0 && postRaceBatch < halfPlus);

    // Serializer check on persisted DB documents
    const staffSafeProd = serializeProduct(adj1.product, ROLES.STOCK_STAFF);
    assert.equal(staffSafeProd.purchaseRatePaise, undefined);
    assert.equal(staffSafeProd.landedCostPerUnitPaise, undefined);
    assert.equal(staffSafeProd.grossProfitPaise, undefined);
    const staffSafeBatch = serializeBatch(adj1.batch, ROLES.BILLING_STAFF);
    assert.equal(staffSafeBatch.allocatedExpensePaise, undefined);
    const staffSafePo = serializePurchaseOrder(po1, ROLES.SHOP_MANAGER);
    assert.equal(staffSafePo.totalExpectedAmountPaise, undefined);
    const staffSafeSup = serializeSupplier(supplier, ROLES.SHOP_MANAGER);
    assert.equal(staffSafeSup.outstandingPayablePaise, undefined);

    // Live reconciliation check across synthetic docs
    const [testProds, testBatches, testMovs] = await Promise.all([
      Product.find({ tenantId: testTenantId }).lean(),
      Batch.find({ tenantId: testTenantId }).lean(),
      StockMovement.find({ tenantId: testTenantId }).lean(),
    ]);
    const recon = buildInventoryReconciliationSummary(testProds, testBatches, testMovs);
    assert.equal(recon.discrepancyCount, 0);

    testResults.push({
      name: 'Owned Supplier Return, Non-Negative Guard, Stock Adjustment, Staff Redaction & Reconciliation',
      status: 'PASSED',
    });
  } finally {
    await Promise.all([
      ConsignmentSettlement.deleteMany({ tenantId: testTenantId }),
      SupplierReturn.deleteMany({ tenantId: testTenantId }),
      SupplierPayment.deleteMany({ tenantId: testTenantId }),
      PurchaseExpense.deleteMany({ tenantId: testTenantId }),
      GoodsReceipt.deleteMany({ tenantId: testTenantId }),
      PurchaseOrder.deleteMany({ tenantId: testTenantId }),
      StockMovement.deleteMany({ tenantId: testTenantId }),
      Batch.deleteMany({ tenantId: testTenantId }),
      AuditLog.deleteMany({ tenantId: testTenantId }),
      SequenceCounter.deleteMany({ tenantId: testTenantId }),
      CompanyDeal.deleteMany({ _id: { $in: createdDealIds } }),
      Product.deleteMany({ _id: { $in: createdProductIds } }),
      Supplier.deleteMany({ _id: { $in: createdSupplierIds } }),
      CompanyMaster.deleteMany({ _id: { $in: createdCompanyIds } }),
    ]);

    // Remove empty newly-touched Phase 2B collections if they did not exist at baseline
    for (const newCol of ['companydeals', 'consignmentsettlements', 'supplierreturns']) {
      if (!baseline.existingCols.has(newCol)) {
        const remaining = await db.collection(newCol).countDocuments({});
        if (remaining === 0) {
          await db.collection(newCol).drop().catch(() => {});
        }
      }
    }
  }

  const postCleanup = await captureState(db);
  for (const col of TRACKED_COLLECTIONS) {
    assert.equal(
      postCleanup.counts[col],
      baseline.counts[col],
      `Collection ${col} count changed unexpectedly (${baseline.counts[col]} -> ${postCleanup.counts[col]})`
    );
  }
  testResults.push({
    name: 'Isolated Fixture Cleanup & Baseline Preservation Verification',
    status: 'PASSED',
  });

  const outPath = getArgValue('--out');
  const summary = {
    executedAt: new Date().toISOString(),
    database: db.databaseName,
    testTenantId,
    allPassed: true,
    totalSuitesRun: testResults.length,
    baselineCounts: baseline.counts,
    postCleanupCounts: postCleanup.counts,
    testResults,
  };

  if (outPath) {
    const resolved = path.resolve(outPath);
    fs.writeFileSync(resolved, JSON.stringify(summary, null, 2), 'utf8');
  }
  console.log(JSON.stringify(summary, null, 2));
  await mongoose.disconnect();
}

run().catch(async (err) => {
  console.error('[integration-staging-phase2b]', err);
  try { await mongoose.disconnect(); } catch {}
  process.exit(1);
});
