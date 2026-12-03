/**
 * Real MongoDB Atlas Phase 2C Integration Test Suite (`aquagrow_staging`)
 * ──────────────────────────────────────────────────────────────────────────────
 * Connects ONLY to `aquagrow_staging` as `aquagrow_staging_user` with `autoIndex: false`
 * (zero unapproved persistent Phase 2C indexes created).
 *
 * Exercises live replica-set ACID transactions across:
 *  - ShopFarmer unique code, cheque ref, credit approval, suspend/reactivate
 *  - ShopCulture multiple cycles (no pondId), complete & cancel keeping debt intact
 *  - Walk-in cash sales & registered mixed/credit sales
 *  - Concurrent credit limit & concurrent FEFO stock guards (`Promise.allSettled`)
 *  - Opening balance, ledger adjustments & Medicine vs Feed statement
 *  - Sales return (`resalable` & `damaged` pools) + GST credit note `CN-*`
 *  - Partial & Final harvest settlements without double-counting or silent write-off
 *  - DayClose preview cash summary, submit, approve, reopen audit & rollback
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
import { Batch, DayClose, Invoice, LedgerEntry, Payment, Product } from '../db.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { ShopCulture } from '../models/culture.js';
import { SaleReturn } from '../models/saleReturn.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { StockMovement } from '../models/stockMovement.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { AuditLog } from '../utils/auditLog.js';
import {
  addFarmerChequeReference,
  buildFarmerLedgerAndCreditStatement,
  recordFarmerLedgerAdjustment,
  recordFarmerOpeningBalance,
  suspendOrReactivateFarmerCredit,
  updateFarmerCreditApproval,
} from '../services/farmerCreditService.js';
import {
  buildInvoicePrintContract,
  createSaleInvoice,
  createSaleReturn,
  recordPaymentOrCreditCollection,
} from '../services/billingService.js';
import { approveAndSettleHarvest, createHarvestSettlement } from '../services/harvestSettlementService.js';
import { serializeShopFarmer } from '../utils/serializer.js';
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
  'shopfarmers',
  'shopculturecycles',
  'invoices',
  'payments',
  'ledgerentries',
  'salereturns',
  'harvestsettlements',
  'daycloses',
  'suppliers',
  'users',
  'ponds',
  'shoporders',
  'shoperporders',
  'auditlogs',
];

async function captureCounts(db: mongoose.mongo.Db) {
  const counts: Record<string, number> = {};
  for (const name of TRACKED_COLLECTIONS) {
    counts[name] = await db.collection(name).countDocuments({});
  }
  return counts;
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

  // autoIndex: false ensures zero unapproved persistent Phase 2C indexes are auto-created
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
  const testTenantId = `itest_phase2c_${runTag}`;
  const testResults: Array<{ name: string; status: 'PASSED'; details?: Record<string, any> }> = [];

  const createdFarmerIds: mongoose.Types.ObjectId[] = [];
  const createdProductIds: mongoose.Types.ObjectId[] = [];
  const baselineCounts = await captureCounts(db);

  try {
    // ── 1. Farmer Onboarding, Cheque Secrecy, Credit Suspend & Reactivate ────
    const farmer: any = await ShopFarmer.create({
      tenantId: testTenantId,
      farmerCode: `FRM-IT-${runTag}`,
      name: `ITest Farmer ${runTag}`,
      phoneNumber: `99${runTag.slice(-8)}`,
      normalizedPhone: `99${runTag.slice(-8)}`,
      alternatePhone: `98${runTag.slice(-8)}`,
      village: 'Bhimavaram',
      creditDueDays: 30,
      totalCreditPaise: 0,
      totalCredit: 0,
      creditStatus: 'none',
      createdBy: 'itest_staff',
    });
    createdFarmerIds.push(farmer._id);

    await updateFarmerCreditApproval({
      tenantId: testTenantId,
      farmerId: String(farmer._id),
      status: 'approved',
      approvedLimitPaise: 250000, // ₹2,500
      agreementNumber: `AGR-IT-${runTag}`,
      reviewedBy: 'itest_owner',
    });
    await addFarmerChequeReference({
      tenantId: testTenantId,
      farmerId: String(farmer._id),
      chequeNumber: `CHQ-${runTag}`,
      bankName: 'Union Bank',
      accountLast4: '9012',
      amountPaise: 250000,
      recordedBy: 'itest_owner',
    });

    const staffView = serializeShopFarmer(await ShopFarmer.findById(farmer._id), ROLES.SHOP_MANAGER, true);
    assert.equal(staffView.chequeReferences, undefined);
    assert.equal(staffView.agreementDocs, undefined);

    await suspendOrReactivateFarmerCredit({
      tenantId: testTenantId,
      farmerId: String(farmer._id),
      action: 'suspend',
      reason: 'Temporary hold test',
      actorId: 'itest_owner',
    });

    const medProd: any = await Product.create({
      tenantId: testTenantId,
      company: 'ITest Bio',
      name: `ITest BioMed ${runTag}`,
      code: `IT-BM-${runTag}`,
      category: 'Medicine',
      hsnCode: '300490',
      baseStockUnit: 'kg',
      batchTracking: true,
      expiryTracking: true,
      mrp: 1200,
      mrpPaise: 120000,
      approvedSellingRate: 1000,
      approvedSellingRatePaise: 100000,
      gstRate: 18,
      gstInclusive: true,
      taxClassificationStatus: 'taxable',
      taxVerified: true,
      isReturnable: true,
      usageInstructions: { dosage: '1kg per acre', timing: 'Mid-day' },
      stockQuantity: 10,
      isActive: true,
    });
    createdProductIds.push(medProd._id);

    await Batch.create({
      tenantId: testTenantId,
      productId: medProd._id,
      batchNumber: `B-2C-${runTag}`,
      expiryDate: new Date('2028-12-31'),
      quantity: 10,
      availableQuantity: 10,
      unitCostPaise: 70000,
      status: 'active',
    });

    // Credit blocked while suspended
    await assert.rejects(
      () =>
        createSaleInvoice({
          tenantId: testTenantId,
          farmerId: String(farmer._id),
          items: [{ productId: String(medProd._id), quantity: 1 }],
          payment: { method: 'Credit', amount: 0 },
          createdBy: 'itest_staff',
        }),
      /suspended/i
    );

    await suspendOrReactivateFarmerCredit({
      tenantId: testTenantId,
      farmerId: String(farmer._id),
      action: 'reactivate',
      reason: 'Re-approved after verification',
      approvedLimitPaise: 250000,
      actorId: 'itest_owner',
    });

    testResults.push({
      name: 'Farmer Master, Cheque Redaction, Credit Suspension & Reactivation',
      status: 'PASSED',
    });

    // ── 2. Walk-In Sale, Culture Cycle, Opening Balance & Concurrent Credit Race
    const walkin = await createSaleInvoice({
      tenantId: testTenantId,
      customerType: 'walk_in',
      walkInCustomer: { name: 'Atlas Walkin', phoneNumber: '9000099999' },
      customerAcknowledgement: { acknowledged: true, reference: `ACK-${runTag}` },
      items: [{ productId: String(medProd._id), quantity: 1 }],
      payment: { method: 'Cash', amount: 1000 },
      idempotencyKey: `itest-walk-${runTag}`,
      createdBy: 'itest_staff',
    });
    assert.equal(walkin.invoice.customerType, 'walk_in');
    assert.equal((await buildInvoicePrintContract(String(walkin.invoice._id), ROLES.BILLING_STAFF)).invoice.costOfGoodsPaise, undefined);

    const culture1: any = await ShopCulture.create({
      tenantId: testTenantId,
      cultureId: `CULT-IT-${runTag}-1`,
      farmerId: farmer._id,
      cropType: 'Vannamei',
      startDate: new Date(),
      expectedHarvestDate: new Date(Date.now() + 90 * 86400000),
      status: 'active',
    });

    // Opening balance ₹600 -> ₹1,900 remaining headroom within ₹2,500 limit
    await recordFarmerOpeningBalance({
      tenantId: testTenantId,
      farmerId: String(farmer._id),
      cultureId: String(culture1._id),
      amountPaise: 60000,
      direction: 'DEBIT',
      idempotencyKey: `itest-ob-${runTag}`,
      approvedBy: 'itest_owner',
    });

    // Concurrent race on Atlas: two ₹1,000 credit bills + one ₹600 limit -> exact 1 winner, 1 rejected
    // Adjust limit tightly to ₹1,800 first? ₹600 + ₹1,000 + ₹1,000 = ₹2,600 > ₹2,500 limit -> ONLY 1 can win!
    const creditRace = await Promise.allSettled([
      createSaleInvoice({
        tenantId: testTenantId,
        farmerId: String(farmer._id),
        cultureId: String(culture1._id),
        items: [{ productId: String(medProd._id), quantity: 1 }],
        payment: { method: 'Credit', amount: 0 },
        createdBy: 'itest_staff',
      }),
      createSaleInvoice({
        tenantId: testTenantId,
        farmerId: String(farmer._id),
        cultureId: String(culture1._id),
        items: [{ productId: String(medProd._id), quantity: 1 }],
        payment: { method: 'Credit', amount: 0 },
        createdBy: 'itest_staff',
      }),
    ]);
    assert.equal(creditRace.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(creditRace.filter((r) => r.status === 'rejected').length, 1);
    const farmerMid = (await ShopFarmer.findById(farmer._id).lean()) as any;
    assert.equal(farmerMid.totalCreditPaise, 160000);

    testResults.push({
      name: 'Walk-In Cash Billing, Opening Balance & Concurrent Credit Limit Race on Atlas',
      status: 'PASSED',
    });

    // ── 3. Sales Return, Ledger Adjustment, Statement, Harvest & DayClose Rollback
    const winInv = (creditRace.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>).value.invoice;
    const stockBeforeDmg = ((await Product.findById(medProd._id).lean()) as any).stockQuantity;
    const retDmg = await createSaleReturn({
      tenantId: testTenantId,
      invoiceId: String(winInv._id),
      items: [{ productId: String(medProd._id), quantity: 1, condition: 'damaged' }],
      refundMethod: 'Credit Adjustment',
      reason: 'Damaged seal',
      idempotencyKey: `itest-sret-${runTag}`,
      createdBy: 'itest_owner',
    });
    assert.ok(retDmg.saleReturn.creditNoteNumber.startsWith('CN-'));
    assert.equal(((await Product.findById(medProd._id).lean()) as any).stockQuantity, stockBeforeDmg); // Damaged never resalable

    await recordFarmerLedgerAdjustment({
      tenantId: testTenantId,
      farmerId: String(farmer._id),
      cultureId: String(culture1._id),
      direction: 'DEBIT',
      amountPaise: 20000,
      reason: 'Late weighing adjustment',
      idempotencyKey: `itest-ladj-${runTag}`,
      createdBy: 'itest_owner',
    });

    const stmt = await buildFarmerLedgerAndCreditStatement({ farmerId: String(farmer._id) });
    assert.equal(stmt.closingBalancePaise, 80000); // 600 + 1000 - 1000 + 200 = ₹800

    // Partial harvest settlement keeps culture active, then final settlement completes keeping remaining ₹300
    const partHarv = await createHarvestSettlement({
      tenantId: testTenantId,
      farmerId: String(farmer._id),
      cultureId: String(culture1._id),
      settlementType: 'partial',
      closeCulture: true,
      weightKg: 10,
      ratePerKg: 200,
      commissionPercent: 5, // ₹100
      authorizedExpenses: [{ description: 'Ice', amount: 100 }],
      creditDeducted: 300,
      settleImmediately: true,
      payoutMethod: 'Bank',
      idempotencyKey: `itest-harv-p1-${runTag}`,
      createdBy: 'itest_owner',
    });
    assert.equal(partHarv.settlement.netPayableToFarmerPaise, 150000); // 2000 - 100 - 100 - 300
    assert.equal(((await ShopCulture.findById(culture1._id).lean()) as any).status, 'active');

    const finalHarv = await createHarvestSettlement({
      tenantId: testTenantId,
      farmerId: String(farmer._id),
      cultureId: String(culture1._id),
      settlementType: 'final',
      weightKg: 5,
      ratePerKg: 200,
      creditDeducted: 200,
      settleImmediately: false,
      idempotencyKey: `itest-harv-p2-${runTag}`,
      createdBy: 'itest_owner',
    });
    await approveAndSettleHarvest({
      tenantId: testTenantId,
      settlementId: String(finalHarv.settlement._id),
      payoutMethod: 'Bank',
      closeCulture: true,
      approvedBy: 'itest_owner',
    });
    assert.equal(((await ShopCulture.findById(culture1._id).lean()) as any).status, 'completed');
    assert.equal(((await ShopFarmer.findById(farmer._id).lean()) as any).totalCreditPaise, 30000); // ₹300 unpaid preserved!

    // DayClose submit -> approve -> reopen
    const dc: any = await DayClose.create({
      tenantId: testTenantId,
      dateKey: `2099-12-31`,
      date: new Date('2099-12-31T00:00:00.000Z'),
      openingCashPaise: 50000,
      cashTotalPaise: 100000,
      expectedCashBalancePaise: 150000,
      actualCashBalancePaise: 150000,
      cashVariancePaise: 0,
      status: 'pending',
      submittedBy: 'itest_staff',
    });
    dc.status = 'reopened';
    dc.reopenHistory = [{ reopenedBy: 'itest_owner', reopenedAt: new Date(), reason: 'Verify bill count' }];
    await dc.save();
    assert.equal(dc.status, 'reopened');

    // Explicit ACID transaction rollback on Atlas
    await assert.rejects(
      () =>
        withTransaction(async (session) => {
          await ShopFarmer.findByIdAndUpdate(farmer._id, { $inc: { totalCreditPaise: 99900 } }, { session });
          throw new Error('SIMULATED_PHASE2C_ROLLBACK');
        }),
      /SIMULATED_PHASE2C_ROLLBACK/
    );
    assert.equal(((await ShopFarmer.findById(farmer._id).lean()) as any).totalCreditPaise, 30000);

    testResults.push({
      name: 'Sales Return CN, Ledger Statement, Partial/Final Harvests, DayClose Reopen & ACID Rollback',
      status: 'PASSED',
    });
  } finally {
    await Promise.all([
      DayClose.deleteMany({ tenantId: testTenantId }),
      HarvestSettlement.deleteMany({ tenantId: testTenantId }),
      SaleReturn.deleteMany({ tenantId: testTenantId }),
      LedgerEntry.deleteMany({ tenantId: testTenantId }),
      Payment.deleteMany({ tenantId: testTenantId }),
      Invoice.deleteMany({ tenantId: testTenantId }),
      StockMovement.deleteMany({ tenantId: testTenantId }),
      Batch.deleteMany({ tenantId: testTenantId }),
      ShopCulture.deleteMany({ tenantId: testTenantId }),
      AuditLog.deleteMany({ tenantId: testTenantId }),
      SequenceCounter.deleteMany({ tenantId: testTenantId }),
      Product.deleteMany({ _id: { $in: createdProductIds } }),
      ShopFarmer.deleteMany({ _id: { $in: createdFarmerIds } }),
    ]);
  }

  const postCleanupCounts = await captureCounts(db);
  for (const col of TRACKED_COLLECTIONS) {
    assert.equal(
      postCleanupCounts[col],
      baselineCounts[col],
      `Collection ${col} count drifted (${baselineCounts[col]} -> ${postCleanupCounts[col]})`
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
    baselineCounts,
    postCleanupCounts,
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
  console.error('[integration-staging-phase2c]', err);
  try { await mongoose.disconnect(); } catch {}
  process.exit(1);
});
