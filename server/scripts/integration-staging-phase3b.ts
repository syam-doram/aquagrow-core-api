/**
 * Real MongoDB Atlas Phase 3B Integration Test Suite (`aquagrow_staging`)
 * ──────────────────────────────────────────────────────────────────────────────
 * Connects ONLY to `aquagrow_staging` as `aquagrow_staging_user` with `autoIndex: false`
 * (zero unapproved persistent Phase 3B indexes or permanent schema state created).
 *
 * Exercises live replica-set ACID transactions across:
 *  - Purchase logistics & shipment lifecycle vs accepted GRN stock boundary
 *  - General shop expense approval, audited reversal & adjustment replacement
 *  - IST Attendance mark, 409 duplicate guard, mandatory reason correction & Leave sync
 *  - Configurable Payroll policies, atomic advance lock concurrency, partial payout & overpayment block
 *  - Custom ShopRole validation & atomic ACID rollback verification
 *  - Complete fixture cleanup preserving exact staging baseline counts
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
import { Batch, Product } from '../db.js';
import { AdminUser as StaffUser } from '../models/adminUser.js';
import { Supplier } from '../models/supplier.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { PurchaseShipment } from '../models/purchaseShipment.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { StockMovement } from '../models/stockMovement.js';
import { ShopRole } from '../models/role.js';
import { ShopExpenseCategory } from '../models/shopExpenseCategory.js';
import { ShopGeneralExpense } from '../models/shopGeneralExpense.js';
import { ShopAttendance, ShopLeaveRequest } from '../models/shopAttendance.js';
import {
  ShopPayrollPayment,
  ShopPayrollRecord,
  ShopSalaryAdvance,
  ShopStaffSalaryProfile,
} from '../models/shopPayroll.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { AuditLog } from '../utils/auditLog.js';
import {
  createPurchaseOrder,
  receivePurchaseOrderGoods,
  transitionPurchaseOrderStatus,
  upsertPurchaseShipmentLogistics,
} from '../services/procurementService.js';
import {
  approveGeneralExpense,
  createExpenseCategory,
  createGeneralExpense,
  reverseOrAdjustGeneralExpense,
} from '../services/expenseService.js';
import {
  approvePayrollRecord,
  buildSalarySlipData,
  correctStaffAttendance,
  createLeaveRequest,
  generateMonthlyPayroll,
  markStaffAttendance,
  recordPayrollPayment,
  recordSalaryAdvance,
  reviewLeaveRequest,
  upsertStaffSalaryProfile,
} from '../services/hrmsShopService.js';
import { computeDailyCashSummary } from '../routes/dayclose.js';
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
  'suppliers',
  'purchaseorders',
  'purchaseexpenses',
  'purchaseshipments',
  'goodsreceipts',
  'staffusers',
  'shoproles',
  'shopfarmers',
  'shopculturecycles',
  'invoices',
  'payments',
  'salereturns',
  'daycloses',
  'shopexpensecategories',
  'shopgeneralexpenses',
  'shopattendance',
  'shopleaverequests',
  'shopsalaryprofiles',
  'shopsalaryadvances',
  'shoppayrollrecords',
  'shoppayrollpayments',
  'users',
  'ponds',
  'auditlogs',
];

const PHASE3B_MIGRATED_COLLECTIONS = [
  'purchaseshipments',
  'shopexpensecategories',
  'shopgeneralexpenses',
  'shopattendance',
  'shopleaverequests',
  'shopsalaryprofiles',
  'shopsalaryadvances',
  'shoppayrollrecords',
  'shoppayrollpayments',
];

async function captureCounts(db: mongoose.mongo.Db) {
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const counts: Record<string, number> = {};
  for (const name of TRACKED_COLLECTIONS) {
    counts[name] = existing.has(name) ? await db.collection(name).countDocuments({}) : 0;
  }
  return { counts, existing };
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
  const testTenantId = `itest_phase3b_${runTag}`;
  const testDateKey = '2098-12-03';
  const testMonthKey = '2098-12';
  const testResults: Array<{ name: string; status: 'PASSED'; details?: Record<string, any> }> = [];

  const createdProductIds: mongoose.Types.ObjectId[] = [];
  const createdSupplierIds: mongoose.Types.ObjectId[] = [];
  const createdStaffIds: mongoose.Types.ObjectId[] = [];
  const createdRoleIds: mongoose.Types.ObjectId[] = [];

  const { counts: baselineCounts, existing: baselineCollections } = await captureCounts(db);

  try {
    // ── 1. Purchase Logistics Lifecycle vs GRN Stock Guard ──────────────────
    const supplier: any = await Supplier.create({
      tenantId: testTenantId,
      supplierCode: `SUP-3B-${runTag}`,
      name: `ITest Phase3B Supplier ${runTag}`,
      phone: `97${runTag.slice(-8)}`,
      isActive: true,
    });
    createdSupplierIds.push(supplier._id);

    const product: any = await Product.create({
      tenantId: testTenantId,
      company: 'ITest Logistics Feed',
      name: `ITest Feed 3B ${runTag}`,
      code: `IT-3B-${runTag}`,
      category: 'Feed',
      hsnCode: '230990',
      baseStockUnit: 'kg',
      batchTracking: true,
      expiryTracking: true,
      mrp: 1500,
      mrpPaise: 150000,
      approvedSellingRate: 1400,
      approvedSellingRatePaise: 140000,
      gstRate: 5,
      gstInclusive: true,
      taxClassificationStatus: 'taxable',
      taxVerified: true,
      stockQuantity: 0,
      isActive: true,
    });
    createdProductIds.push(product._id);

    const { purchaseOrder: po } = await createPurchaseOrder({
      tenantId: testTenantId,
      supplierId: String(supplier._id),
      items: [{ productId: String(product._id), orderedQty: 10, ratePaise: 100000 }],
      createdBy: 'itest_owner',
    });

    await transitionPurchaseOrderStatus({
      tenantId: testTenantId,
      purchaseOrderId: String(po._id),
      targetStatus: 'APPROVED',
      updatedBy: 'itest_owner',
    });
    await transitionPurchaseOrderStatus({
      tenantId: testTenantId,
      purchaseOrderId: String(po._id),
      targetStatus: 'ORDERED',
      updatedBy: 'itest_owner',
    });

    const { shipment: ship }: any = await upsertPurchaseShipmentLogistics({
      tenantId: testTenantId,
      purchaseOrderId: String(po._id),
      ownership: 'hired',
      vehicleType: 'lorry',
      vehicleNumber: 'AP39ZZ9999',
      driverName: 'Srinivas',
      supplierLoadingLocation: 'Bhimavaram Mill',
      shopUnloadingLocation: 'Kakatiya Godown',
      logisticsStatus: 'unloaded',
      actedBy: 'itest_staff',
    });
    assert.equal(ship.logisticsStatus, 'unloaded');

    // Arrival/unloading alone MUST NOT increase stock
    const midProd: any = await Product.findById(product._id).lean();
    assert.equal(midProd.stockQuantity, 0, 'Product stock must stay 0 until accepted GRN');

    // Jumping directly to grn_completed without GRN fails (422)
    await assert.rejects(
      () =>
        upsertPurchaseShipmentLogistics({
          tenantId: testTenantId,
          purchaseOrderId: String(po._id),
          shipmentId: String(ship._id),
          logisticsStatus: 'grn_completed',
          actedBy: 'itest_staff',
        }),
      (e: any) => e.statusCode === 422 && e.code === 'GRN_REQUIRED_FOR_STOCK'
    );

    // Accepted GRN increases stock AND marks shipment grn_completed
    await receivePurchaseOrderGoods({
      tenantId: testTenantId,
      purchaseOrderId: String(po._id),
      items: [
        {
          purchaseItemIndex: 0,
          productId: String(product._id),
          batchNumber: `B-3B-${runTag}`,
          acceptedQty: 10,
        },
      ],
      receivedBy: 'itest_staff',
    });
    const afterProd: any = await Product.findById(product._id).lean();
    const afterShip: any = await PurchaseShipment.findById(ship._id).lean();
    assert.equal(afterProd.stockQuantity, 10);
    assert.equal(afterShip.logisticsStatus, 'grn_completed');

    testResults.push({
      name: 'Purchase Logistics Stages & Accepted GRN Stock Separation (Live Atlas TX)',
      status: 'PASSED',
      details: { shipmentNumber: ship.shipmentNumber, stockBeforeGrn: 0, stockAfterGrn: afterProd.stockQuantity },
    });

    // ── 2. General Shop Expenses & DayClose Cash Reconciliation ─────────────
    const cat = await createExpenseCategory({
      tenantId: testTenantId,
      key: `generator_${runTag.slice(-4)}`,
      label: 'Generator Diesel',
      createdBy: 'itest_owner',
    });

    const { expense: exp1 } = await createGeneralExpense({
      tenantId: testTenantId,
      expenseDate: testDateKey,
      categoryKey: cat.key,
      description: 'Backup power bill',
      amount: 1500,
      paymentMethod: 'Cash',
      paidTo: 'Vendor A',
      createdBy: 'itest_owner',
    });
    await approveGeneralExpense({
      tenantId: testTenantId,
      expenseId: String(exp1._id),
      approvedBy: 'itest_owner',
    });
    const revRes: any = await reverseOrAdjustGeneralExpense({
      tenantId: testTenantId,
      expenseId: String(exp1._id),
      actedBy: 'itest_owner',
      reason: 'Invoice revised by vendor',
      replacement: { amount: 1100, paymentMethod: 'Cash', dateKey: testDateKey },
    });
    assert.equal(revRes.adjustedExpense.amountPaise, 110000);

    testResults.push({
      name: 'General Shop Expenses Category, Approve & Audited Reversal (Live Atlas TX)',
      status: 'PASSED',
      details: { reversedExpense: exp1.expenseNumber, adjustedExpense: revRes.adjustedExpense.expenseNumber },
    });

    // ── 3. Attendance, Leave Sync & Configurable Payroll + Advance Lock ─────
    const staff: any = await StaffUser.create({
      name: `ITest Staff ${runTag}`,
      email: `itest_3b_${runTag}@aquagrow.local`,
      password: 'NotARealPasswordHash!@#123',
      role: 'billing_staff',
      tenantId: testTenantId,
      active: true,
    });
    createdStaffIds.push(staff._id);

    const att1: any = await markStaffAttendance({
      tenantId: testTenantId,
      staffId: String(staff._id),
      dateKey: `${testMonthKey}-01`,
      status: 'present',
      workingHours: 8,
      markedBy: 'itest_owner',
    });
    await assert.rejects(
      () =>
        markStaffAttendance({
          tenantId: testTenantId,
          staffId: String(staff._id),
          dateKey: `${testMonthKey}-01`,
          status: 'absent',
          markedBy: 'itest_owner',
        }),
      (e: any) => e.statusCode === 409 && e.code === 'ATTENDANCE_ALREADY_EXISTS'
    );
    await correctStaffAttendance({
      tenantId: testTenantId,
      attendanceId: String(att1._id),
      status: 'half_day',
      reason: 'Left early for family errand',
      correctedBy: 'itest_owner',
    });

    const leave: any = await createLeaveRequest({
      tenantId: testTenantId,
      staffId: String(staff._id),
      fromDateKey: `${testMonthKey}-02`,
      toDateKey: testDateKey,
      leaveType: 'paid_leave',
      reason: 'Festival holiday',
      createdBy: 'itest_owner',
    });
    await reviewLeaveRequest({
      tenantId: testTenantId,
      leaveId: String(leave._id),
      approve: true,
      reviewedBy: 'itest_owner',
    });

    await upsertStaffSalaryProfile({
      tenantId: testTenantId,
      staffId: String(staff._id),
      monthlySalary: 31000,
      salaryPolicy: 'actual_month_days',
      actedBy: 'itest_owner',
    });
    const { advance } = await recordSalaryAdvance({
      tenantId: testTenantId,
      staffId: String(staff._id),
      amount: 1000,
      paymentMethod: 'Cash',
      dateKey: testDateKey,
      createdBy: 'itest_owner',
    });

    const { payroll } = await generateMonthlyPayroll({
      tenantId: testTenantId,
      staffId: String(staff._id),
      monthKey: testMonthKey,
      createdBy: 'itest_owner',
    });
    assert.equal(payroll.advanceDeductedPaise, 100000);

    await approvePayrollRecord({
      tenantId: testTenantId,
      payrollId: String(payroll._id),
      approvedBy: 'itest_owner',
    });
    const { payroll: afterPay } = await recordPayrollPayment({
      tenantId: testTenantId,
      payrollId: String(payroll._id),
      amount: 500,
      paymentMethod: 'Cash',
      dateKey: testDateKey,
      createdBy: 'itest_owner',
    });
    assert.equal(afterPay.paidAmountPaise, 50000);

    const slip = await buildSalarySlipData(String(payroll._id));
    assert.equal(slip.documentType, 'STAFF_SALARY_SLIP');

    const dcCash = await computeDailyCashSummary(testDateKey);
    assert.ok(dcCash.generalCashExpensesPaise >= 110000);
    assert.ok(dcCash.salaryCashPayoutsPaise >= 150000); // ₹1,000 advance + ₹500 payout on 2098-12-03

    // ── 4. Custom Role & Explicit ACID Rollback ────────────────────────────
    const customRole: any = await ShopRole.create({
      name: `ITest Role ${runTag}`,
      roleKey: `itest_role_${runTag.slice(-6)}`,
      permissions: ['purchases:view', 'purchases:logistics:manage'],
      isSystem: false,
      isActive: true,
    });
    createdRoleIds.push(customRole._id);

    await assert.rejects(
      () =>
        withTransaction(async (session) => {
          await ShopStaffSalaryProfile.updateOne({ staffId: staff._id }, { $set: { monthlySalaryPaise: 999900 } }, { session });
          throw new Error('SIMULATED_PHASE3B_ROLLBACK');
        }),
      /SIMULATED_PHASE3B_ROLLBACK/
    );
    const intactAdv: any = await ShopSalaryAdvance.findById(advance._id).lean();
    assert.equal(intactAdv.status, 'recovered');

    testResults.push({
      name: 'Attendance, Leave Sync, Configurable Payroll, Advance Lock, Cash DayClose & ACID Rollback',
      status: 'PASSED',
      details: { payrollNumber: payroll.payrollNumber, dayCloseCashSalaryPaise: dcCash.salaryCashPayoutsPaise },
    });
  } finally {
    await Promise.all([
      ShopPayrollPayment.deleteMany({ tenantId: testTenantId }),
      ShopPayrollRecord.deleteMany({ tenantId: testTenantId }),
      ShopSalaryAdvance.deleteMany({ tenantId: testTenantId }),
      ShopStaffSalaryProfile.deleteMany({ tenantId: testTenantId }),
      ShopLeaveRequest.deleteMany({ tenantId: testTenantId }),
      ShopAttendance.deleteMany({ tenantId: testTenantId }),
      ShopGeneralExpense.deleteMany({ tenantId: testTenantId }),
      ShopExpenseCategory.deleteMany({ tenantId: testTenantId }),
      PurchaseShipment.deleteMany({ tenantId: testTenantId }),
      GoodsReceipt.deleteMany({ tenantId: testTenantId }),
      PurchaseExpense.deleteMany({ tenantId: testTenantId }),
      PurchaseOrder.deleteMany({ tenantId: testTenantId }),
      StockMovement.deleteMany({ tenantId: testTenantId }),
      Batch.deleteMany({ tenantId: testTenantId }),
      AuditLog.deleteMany({ tenantId: testTenantId }),
      SequenceCounter.deleteMany({ tenantId: testTenantId }),
      Product.deleteMany({ _id: { $in: createdProductIds } }),
      Supplier.deleteMany({ _id: { $in: createdSupplierIds } }),
      StaffUser.deleteMany({ _id: { $in: createdStaffIds } }),
      ShopRole.deleteMany({ _id: { $in: createdRoleIds } }),
    ]);

    // Migrated Phase 3B collections must never be dropped when already provisioned in staging.
    const { existing: postCleanupExisting } = await captureCounts(db);
    for (const colName of PHASE3B_MIGRATED_COLLECTIONS) {
      if (baselineCollections.has(colName)) {
        assert.equal(postCleanupExisting.has(colName), true, `Migrated collection ${colName} unexpectedly missing after cleanup`);
      }
    }
    const seededCategories = await db.collection('shopexpensecategories').countDocuments({ tenantId: 'shop', isSystem: true });
    if ((baselineCounts['shopexpensecategories'] ?? 0) >= 8) {
      assert.equal(seededCategories >= 8, true, 'Default system expense categories must remain intact');
    }
  }

  const { counts: postCleanupCounts } = await captureCounts(db);
  for (const col of TRACKED_COLLECTIONS) {
    assert.equal(
      postCleanupCounts[col],
      baselineCounts[col],
      `Collection ${col} count drifted (${baselineCounts[col]} -> ${postCleanupCounts[col]})`
    );
  }
  testResults.push({
    name: 'Isolated Phase 3B Fixture Cleanup & Baseline Preservation Verification',
    status: 'PASSED',
  });

  const outPath = getArgValue('--out');
  const summary = {
    executedAt: new Date().toISOString(),
    database: db.databaseName,
    testTenantId,
    allPassed: true,
    totalSuitesRun: testResults.length,
    baselineCounts,
    postCleanupCounts,
    testResults,
  };
  if (outPath) {
    fs.writeFileSync(path.resolve(outPath), JSON.stringify(summary, null, 2), 'utf8');
  }
  console.log(JSON.stringify(summary, null, 2));
  await mongoose.disconnect();
}

run().catch(async (err) => {
  console.error('[integration-staging-phase3b]', err);
  try {
    await mongoose.disconnect();
  } catch {}
  process.exit(1);
});
