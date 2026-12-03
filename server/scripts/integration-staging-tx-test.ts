/**
 * Real MongoDB Atlas Staging Transaction, Rollback, Idempotency & Concurrency Suite
 * ─────────────────────────────────────────────────────────────────────────────
 * Connects ONLY to `aquagrow_staging` as `aquagrow_staging_user`.
 * Uses isolated synthetic tenantId `itest_phase2a_<ts>` and cleans up all test
 * fixtures in `finally`, verifying zero impact on real business records.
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
import { ShopRole } from '../models/role.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { ShopCulture } from '../models/culture.js';
import { SaleReturn } from '../models/saleReturn.js';
import { StockMovement } from '../models/stockMovement.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { AuditLog } from '../utils/auditLog.js';
import { Batch, Invoice, LedgerEntry, Payment, Product } from '../db.js';
import {
  createSaleInvoice,
  createSaleReturn,
  recordPaymentOrCreditCollection,
} from '../services/billingService.js';
import { updateFarmerCreditApproval } from '../services/farmerCreditService.js';
import { createHarvestSettlement } from '../services/harvestSettlementService.js';
import { invalidateRolePermissionCache, resolveRolePermissions } from '../middleware/auth.js';
import { serializeBatch, serializeInvoice, serializeProduct, serializeShopFarmer } from '../utils/serializer.js';
import { evaluateProductBillingReadiness } from '../utils/productReadiness.js';

function getArgValue(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return null;
  return process.argv[idx + 1];
}

const PROTECTED_COLLECTIONS = [
  'products',
  'shopfarmers',
  'suppliers',
  'shoproles',
  'users',
  'ponds',
  'cultures',
  'adminusers',
  'staffusers',
  'shoporders',
  'shoperporders',
  'invoices',
  'payments',
  'ledgerentries',
  'batches',
  'stockmovements',
  'salereturns',
  'harvestsettlements',
  'auditlogs',
];

async function captureCounts(db: mongoose.mongo.Db) {
  const out: Record<string, number> = {};
  for (const name of PROTECTED_COLLECTIONS) {
    out[name] = await db.collection(name).countDocuments({});
  }
  return out;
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
    serverSelectionTimeoutMS: 20000,
    readPreference: 'primary',
    retryWrites: true,
  });

  const db = mongoose.connection.db!;
  const statusDoc = await db.command({ connectionStatus: 1, showPrivileges: true });
  assertStagingUserIsolated(statusDoc);

  const runTag = `${Date.now()}`;
  const testTenantId = `itest_phase2a_${runTag}`;
  const testResults: Array<{ name: string; status: 'PASSED'; details?: Record<string, any> }> = [];
  const baselineCounts = await captureCounts(db);

  const createdCompanyIds: mongoose.Types.ObjectId[] = [];
  const createdFarmerIds: mongoose.Types.ObjectId[] = [];
  const createdCultureIds: mongoose.Types.ObjectId[] = [];
  const createdProductIds: mongoose.Types.ObjectId[] = [];
  const createdBatchIds: mongoose.Types.ObjectId[] = [];

  try {
    // ── 1. Verify seeded roles & RBAC resolution + live 15 product rules on aquagrow_staging
    const seededRoles = await ShopRole.find({ isActive: true }).lean() as any[];
    assert.equal(seededRoles.length, 13, 'Expected 13 active canonical ShopRole documents in aquagrow_staging');
    const STAFF_FORBIDDEN_PERMS = [
      'products:rates:view',
      'products:pricing:manage',
      'purchases:rates:view',
      'purchases:expenses',
      'finance:profit:view',
      'finance:reports:view',
      'roles:manage',
      'staff:manage',
    ];
    for (const sr of seededRoles) {
      if (['shop_manager', 'billing_staff', 'stock_staff'].includes(sr.roleKey)) {
        for (const forbidden of STAFF_FORBIDDEN_PERMS) {
          assert.equal(
            (sr.permissions || []).includes(forbidden),
            false,
            `Staff role ${sr.roleKey} must NEVER hold ${forbidden}`
          );
        }
      }
    }

    const liveProducts = await Product.find({}).lean() as any[];
    assert.equal(liveProducts.length, 15, 'All 15 real products must be preserved intact');
    const cpf12Live = liveProducts.find((p) => p.code === 'CPF-12');
    assert.ok(cpf12Live, 'CPF-12 K-MAX must remain preserved');
    const cpf12LiveReady = evaluateProductBillingReadiness(cpf12Live);
    assert.equal(cpf12LiveReady.billingEligible, false);
    assert.equal(cpf12LiveReady.primaryErrorCode, 'SELLING_RATE_EXCEEDS_MRP');
    for (const lp of liveProducts) {
      const lr = evaluateProductBillingReadiness(lp);
      assert.equal(lr.billingEligible, false, `Existing product ${lp.code} must be blocked from billing until Owner approves pricing`);
      assert.ok(lr.adminReviewFlags.includes('MISSING_PURCHASE_RATE'));
      assert.ok(lr.adminReviewFlags.includes('MISSING_HSN_CODE'));
    }

    invalidateRolePermissionCache();
    const billingPerms = await resolveRolePermissions(ROLES.BILLING_STAFF);
    const stockPerms = await resolveRolePermissions(ROLES.STOCK_STAFF);
    const ownerPerms = await resolveRolePermissions(ROLES.OWNER);

    assert.equal(billingPerms.has('sales:create'), true);
    assert.equal(billingPerms.has('products:rates:view'), false);
    assert.equal(billingPerms.has('purchases:rates:view'), false);
    assert.equal(billingPerms.has('finance:profit:view'), false);
    assert.equal(billingPerms.has('roles:manage'), false);
    assert.equal(stockPerms.has('purchases:receive'), true);
    assert.equal(stockPerms.has('sales:create'), false);
    assert.equal(stockPerms.has('roles:manage'), false);
    assert.equal(ownerPerms.has('roles:manage'), true);
    testResults.push({
      name: 'Live Staging 13 ShopRoles & 15 Preserved Product Review / Escalation Guard',
      status: 'PASSED',
      details: {
        seededRoleCount: seededRoles.length,
        preservedProductCount: liveProducts.length,
        ownerPermCount: ownerPerms.size,
        billingStaffPermCount: billingPerms.size,
        stockStaffPermCount: stockPerms.size,
      },
    });

    // ── 2. Provision completely isolated test fixtures under tenantId = testTenantId
    const company = await CompanyMaster.create({
      tenantId: testTenantId,
      recordType: 'shop_entity',
      code: `ITEST_${runTag}`,
      name: 'Isolation Test Shop',
      enforceFarmerCreditApproval: true,
    });
    createdCompanyIds.push(company._id);

    const unapprovedFarmer = await ShopFarmer.create({
      tenantId: testTenantId,
      name: '__ITEST_UNAPPROVED',
      phoneNumber: `99900${runTag.slice(-5)}`,
      creditStatus: 'none',
      totalCredit: 0,
      totalCreditPaise: 0,
      creditLimit: 0,
      creditLimitPaise: 0,
    });
    const approvedFarmer = await ShopFarmer.create({
      tenantId: testTenantId,
      name: '__ITEST_APPROVED',
      phoneNumber: `99911${runTag.slice(-5)}`,
      creditStatus: 'none',
      totalCredit: 0,
      totalCreditPaise: 0,
      creditLimit: 0,
      creditLimitPaise: 0,
    });
    createdFarmerIds.push(unapprovedFarmer._id, approvedFarmer._id);

    // Approve farmer credit with audit trail + agreement ref
    await updateFarmerCreditApproval({
      tenantId: testTenantId,
      farmerId: String(approvedFarmer._id),
      status: 'approved',
      approvedLimitPaise: 500000, // ₹5,000
      agreementNumber: `AGR-${runTag}`,
      agreementDocumentUrl: `https://vault.local/agreements/${runTag}.pdf`,
      remarks: 'Verified integration test limit',
      reviewedBy: 'owner_test_admin',
    });

    const cultureNoPond = await ShopCulture.create({
      tenantId: testTenantId,
      cultureId: `CULT-ITEST-${runTag}`,
      farmerId: approvedFarmer._id,
      status: 'active', // Notice: NO pondId provided
    });
    createdCultureIds.push(cultureNoPond._id);

    const validProduct = await Product.create({
      tenantId: testTenantId,
      company: 'TestCo',
      name: '__ITEST_VALID_PROD',
      code: `ITEST-VAL-${runTag}`,
      category: 'Feed',
      baseStockUnit: 'kg',
      batchTracking: true,
      expiryTracking: true,
      mrp: 500,
      mrpPaise: 50000,
      approvedSellingRate: 400,
      approvedSellingRatePaise: 40000,
      purchaseRate: 250,
      purchaseRatePaise: 25000,
      gstRate: 0,
      stockQuantity: 14,
    });
    const invalidPriceProd = await Product.create({
      tenantId: testTenantId,
      company: 'CPF',
      name: '__ITEST_CPF12_INVALID',
      code: `ITEST-CPF12-${runTag}`,
      category: 'Minerals',
      baseStockUnit: 'kg',
      batchTracking: true,
      expiryTracking: true,
      mrp: 900,
      mrpPaise: 90000,
      approvedSellingRate: 1500,
      approvedSellingRatePaise: 150000,
      gstRate: 0,
      stockQuantity: 10,
    });
    const unpricedProd = await Product.create({
      tenantId: testTenantId,
      company: 'Synergy',
      name: '__ITEST_UNPRICED',
      code: `ITEST-UNP-${runTag}`,
      category: 'Medicine',
      baseStockUnit: 'kg',
      batchTracking: true,
      mrp: 2699,
      mrpPaise: 269900,
      gstRate: 0,
      stockQuantity: 10,
    });
    const concurrentProd = await Product.create({
      tenantId: testTenantId,
      company: 'Growel',
      name: '__ITEST_CONC_PROD',
      code: `ITEST-CONC-${runTag}`,
      category: 'Feed',
      baseStockUnit: 'kg',
      batchTracking: true,
      mrp: 300,
      mrpPaise: 30000,
      approvedSellingRate: 250,
      approvedSellingRatePaise: 25000,
      purchaseRate: 180,
      purchaseRatePaise: 18000,
      gstRate: 0,
      stockQuantity: 10,
    });
    createdProductIds.push(validProduct._id, invalidPriceProd._id, unpricedProd._id, concurrentProd._id);

    const [bExpired, bSoon, bLater, bInvalid, bUnpriced, bConc] = await Batch.create([
      {
        tenantId: testTenantId,
        productId: validProduct._id,
        batchNumber: `B-EXP-${runTag}`,
        expiryDate: new Date('2020-01-01'),
        quantity: 50,
        availableQuantity: 50,
        unitCost: 200,
        unitCostPaise: 20000,
        status: 'active',
      },
      {
        tenantId: testTenantId,
        productId: validProduct._id,
        batchNumber: `B-SOON-${runTag}`,
        expiryDate: new Date('2027-01-10'),
        quantity: 4,
        availableQuantity: 4,
        unitCost: 240,
        unitCostPaise: 24000,
        status: 'active',
      },
      {
        tenantId: testTenantId,
        productId: validProduct._id,
        batchNumber: `B-LATER-${runTag}`,
        expiryDate: new Date('2027-03-15'),
        quantity: 10,
        availableQuantity: 10,
        unitCost: 260,
        unitCostPaise: 26000,
        status: 'active',
      },
      {
        tenantId: testTenantId,
        productId: invalidPriceProd._id,
        batchNumber: `B-INV-${runTag}`,
        expiryDate: new Date('2027-06-01'),
        quantity: 10,
        availableQuantity: 10,
        unitCost: 500,
        unitCostPaise: 50000,
        status: 'active',
      },
      {
        tenantId: testTenantId,
        productId: unpricedProd._id,
        batchNumber: `B-UNP-${runTag}`,
        expiryDate: new Date('2027-06-01'),
        quantity: 10,
        availableQuantity: 10,
        unitCost: 1500,
        unitCostPaise: 150000,
        status: 'active',
      },
      {
        tenantId: testTenantId,
        productId: concurrentProd._id,
        batchNumber: `B-CONC-${runTag}`,
        expiryDate: new Date('2027-06-01'),
        quantity: 10,
        availableQuantity: 10,
        unitCost: 180,
        unitCostPaise: 18000,
        status: 'active',
      },
    ]);
    createdBatchIds.push(bExpired._id, bSoon._id, bLater._id, bInvalid._id, bUnpriced._id, bConc._id);

    // ── 3. Strict Default Credit Policy (Real MongoDB)
    await assert.rejects(
      () =>
        createSaleInvoice({
          tenantId: testTenantId,
          farmerId: String(unapprovedFarmer._id),
          items: [{ productId: String(validProduct._id), quantity: 1 }],
          payment: { method: 'Credit', amount: 0 },
          idempotencyKey: `itest-unapp-cred-${runTag}`,
          createdBy: 'staff_test',
        }),
      /credit approval is required/i
    );
    await assert.rejects(
      () =>
        createSaleInvoice({
          tenantId: testTenantId,
          farmerId: String(unapprovedFarmer._id),
          items: [{ productId: String(validProduct._id), quantity: 1 }],
          payment: { allocations: [{ method: 'Cash', amount: 100 }] },
          idempotencyKey: `itest-unapp-mix-${runTag}`,
          createdBy: 'staff_test',
        }),
      /credit approval is required/i
    );

    const cashSale = await createSaleInvoice({
      tenantId: testTenantId,
      farmerId: String(unapprovedFarmer._id),
      items: [{ productId: String(validProduct._id), quantity: 1 }],
      payment: { method: 'Cash', amount: 400 },
      idempotencyKey: `itest-unapp-cash-${runTag}`,
      createdBy: 'staff_test',
    });
    assert.equal(cashSale.invoice.paymentMode, 'Cash');
    assert.equal(cashSale.invoice.creditAmountPaise, 0);
    testResults.push({
      name: 'Strict Farmer Credit Policy (Unapproved Cash OK / Credit & Mixed Blocked)',
      status: 'PASSED',
    });

    // ── 4. Invalid & Incomplete Product Pricing Block
    await assert.rejects(
      () =>
        createSaleInvoice({
          tenantId: testTenantId,
          farmerId: String(unapprovedFarmer._id),
          items: [{ productId: String(invalidPriceProd._id), quantity: 1 }],
          payment: { method: 'Cash', amount: 1500 },
          idempotencyKey: `itest-cpf12-block-${runTag}`,
          createdBy: 'staff_test',
        }),
      /above MRP/i
    );
    await assert.rejects(
      () =>
        createSaleInvoice({
          tenantId: testTenantId,
          farmerId: String(unapprovedFarmer._id),
          items: [{ productId: String(unpricedProd._id), quantity: 1 }],
          payment: { method: 'Cash', amount: 2699 },
          idempotencyKey: `itest-unpriced-block-${runTag}`,
          createdBy: 'staff_test',
        }),
      /no approved selling rate/i
    );
    const invProdPost = await Product.findById(invalidPriceProd._id).lean() as any;
    assert.equal(invProdPost.stockQuantity, 10, 'Blocked product billing must deduct 0 stock');
    testResults.push({
      name: 'Product Pricing Guard (Blocks SELLING_RATE_EXCEEDS_MRP & Unpriced SKUs)',
      status: 'PASSED',
    });

    // ── 5. FEFO Multi-Batch Transaction Commit + Optional Pond Culture + Redaction
    // Remaining on B-SOON = 3 kg (@ ₹240), B-LATER = 10 kg (@ ₹260).
    // Selling 6 kg (@ ₹400 = ₹2,400): 3 kg from B-SOON -> depleted + 3 kg from B-LATER -> 7 kg left.
    // Mixed Payment: ₹500 Cash + ₹500 UPI + ₹1,400 Credit.
    const mixedKey = `itest-mixed-${runTag}`;
    const saleRes = await createSaleInvoice({
      tenantId: testTenantId,
      farmerId: String(approvedFarmer._id),
      cultureId: String(cultureNoPond._id),
      items: [{ productId: String(validProduct._id), quantity: 6 }],
      payment: {
        allocations: [
          { method: 'Cash', amount: 500 },
          { method: 'UPI', amount: 500 },
        ],
      },
      idempotencyKey: mixedKey,
      createdBy: 'staff_test',
    });
    assert.equal(saleRes.invoice.totalAmountPaise, 240000);
    assert.equal(saleRes.invoice.paidAmountPaise, 100000);
    assert.equal(saleRes.invoice.creditAmountPaise, 140000);
    assert.equal(saleRes.invoice.costOfGoodsPaise, 3 * 24000 + 3 * 26000);
    assert.equal(saleRes.invoice.grossProfitPaise, 240000 - 150000);

    const [pAfter, bExpAfter, bSoonAfter, bLatAfter, farmerAfter] = await Promise.all([
      Product.findById(validProduct._id).lean() as any,
      Batch.findById(bExpired._id).lean() as any,
      Batch.findById(bSoon._id).lean() as any,
      Batch.findById(bLater._id).lean() as any,
      ShopFarmer.findById(approvedFarmer._id).lean() as any,
    ]);
    assert.equal(pAfter.stockQuantity, 7);
    assert.equal(bExpAfter.availableQuantity, 50, 'Expired batch must never be allocated');
    assert.equal(bSoonAfter.availableQuantity, 0);
    assert.equal(bSoonAfter.status, 'depleted');
    assert.equal(bLatAfter.availableQuantity, 7);
    assert.equal(farmerAfter.totalCreditPaise, 140000);

    // Verify serializer redaction on persisted MongoDB docs
    const staffInv = serializeInvoice(saleRes.invoice, ROLES.BILLING_STAFF);
    assert.equal(staffInv.costOfGoodsPaise, undefined);
    assert.equal(staffInv.grossProfitPaise, undefined);
    assert.equal(staffInv.items[0].costSnapshotPaise, undefined);
    assert.equal(staffInv.items[0].batchAllocations[0].unitCostPaise, undefined);
    const staffProd = serializeProduct(pAfter, ROLES.STOCK_STAFF);
    assert.equal(staffProd.purchaseRatePaise, undefined);
    const staffBatch = serializeBatch(bLatAfter, ROLES.STOCK_STAFF);
    assert.equal(staffBatch.unitCostPaise, undefined);
    const staffFarmer = serializeShopFarmer(farmerAfter, ROLES.SHOP_MANAGER, true);
    assert.equal(staffFarmer.agreementDocs, undefined);
    assert.equal(staffFarmer.notes, undefined);

    testResults.push({
      name: 'Real MongoDB Multi-Batch FEFO Commit, Ledger & Staff Redaction',
      status: 'PASSED',
      details: {
        costOfGoodsPaise: saleRes.invoice.costOfGoodsPaise,
        grossProfitPaise: saleRes.invoice.grossProfitPaise,
      },
    });

    // ── 6. Idempotency Replay & Payload Conflict
    const replayRes = await createSaleInvoice({
      tenantId: testTenantId,
      farmerId: String(approvedFarmer._id),
      cultureId: String(cultureNoPond._id),
      items: [{ productId: String(validProduct._id), quantity: 6 }],
      idempotencyKey: mixedKey,
      createdBy: 'staff_test',
    });
    assert.equal(replayRes._idempotent, true);
    assert.equal(String(replayRes.invoice._id), String(saleRes.invoice._id));
    await assert.rejects(
      () =>
        createSaleInvoice({
          tenantId: testTenantId,
          farmerId: String(approvedFarmer._id),
          items: [{ productId: String(validProduct._id), quantity: 2 }],
          idempotencyKey: mixedKey,
          createdBy: 'staff_test',
        }),
      /different invoice payload/i
    );
    testResults.push({
      name: 'Idempotency Replay & Payload Mismatch Conflict (409)',
      status: 'PASSED',
    });

    // ── 7. Real MongoDB Transaction Rollback Proof (mutates Batch + Product inside session, then aborts on limit error)
    // Lower limit to ₹1,800 (180000 paise); current credit is ₹1,400. Asking 2kg on Credit = ₹800 -> projected ₹2,200 > ₹1,800.
    // Because deductStockFEFO runs before validateFarmerCreditEligibility, Batch/Product are mutated inside the session
    // and then MongoDB ABORTS the entire transaction!
    await ShopFarmer.findByIdAndUpdate(approvedFarmer._id, {
      $set: { creditLimit: 1800, creditLimitPaise: 180000, 'creditApproval.approvedLimitPaise': 180000 },
    });
    const invCountBeforeRollback = await Invoice.countDocuments({ tenantId: testTenantId });
    const moveCountBeforeRollback = await StockMovement.countDocuments({ tenantId: testTenantId });
    await assert.rejects(
      () =>
        createSaleInvoice({
          tenantId: testTenantId,
          farmerId: String(approvedFarmer._id),
          items: [{ productId: String(validProduct._id), quantity: 2 }],
          payment: { method: 'Credit', amount: 0 },
          idempotencyKey: `itest-rollback-${runTag}`,
          createdBy: 'staff_test',
        }),
      /Credit limit exceeded/i
    );
    const [pPostRb, bLatPostRb, fPostRb, invCountAfterRb, moveCountAfterRb] = await Promise.all([
      Product.findById(validProduct._id).lean() as any,
      Batch.findById(bLater._id).lean() as any,
      ShopFarmer.findById(approvedFarmer._id).lean() as any,
      Invoice.countDocuments({ tenantId: testTenantId }),
      StockMovement.countDocuments({ tenantId: testTenantId }),
    ]);
    assert.equal(pPostRb.stockQuantity, 7, 'Product stock must roll back completely on transaction abort');
    assert.equal(bLatPostRb.availableQuantity, 7, 'Batch stock must roll back completely on transaction abort');
    assert.equal(fPostRb.totalCreditPaise, 140000, 'Farmer credit must roll back cleanly');
    assert.equal(invCountAfterRb, invCountBeforeRollback, 'Zero phantom invoice created on abort');
    assert.equal(moveCountAfterRb, moveCountBeforeRollback, 'Zero phantom stock movements on abort');
    testResults.push({
      name: 'Real MongoDB Multi-Document ACID Rollback Verification',
      status: 'PASSED',
    });

    // ── 8. Real Concurrent Invoice / Stock Deduction Contention (10 kg total, 2x concurrent 6 kg Cash bills)
    const [concA, concB] = await Promise.allSettled([
      createSaleInvoice({
        tenantId: testTenantId,
        farmerId: String(unapprovedFarmer._id),
        items: [{ productId: String(concurrentProd._id), quantity: 6 }],
        payment: { method: 'Cash', amount: 1500 },
        idempotencyKey: `itest-conc-a-${runTag}`,
        createdBy: 'staff_1',
      }),
      createSaleInvoice({
        tenantId: testTenantId,
        farmerId: String(unapprovedFarmer._id),
        items: [{ productId: String(concurrentProd._id), quantity: 6 }],
        payment: { method: 'Cash', amount: 1500 },
        idempotencyKey: `itest-conc-b-${runTag}`,
        createdBy: 'staff_2',
      }),
    ]);
    const settledStatuses = [concA.status, concB.status].sort();
    assert.deepEqual(
      settledStatuses,
      ['fulfilled', 'rejected'],
      `Expected exactly 1 fulfilled and 1 rejected concurrent 6kg sale out of 10kg stock, got ${JSON.stringify(settledStatuses)}`
    );
    const [concProdAfter, concBatchAfter, concInvCount] = await Promise.all([
      Product.findById(concurrentProd._id).lean() as any,
      Batch.findById(bConc._id).lean() as any,
      Invoice.countDocuments({ tenantId: testTenantId, 'items.productId': concurrentProd._id }),
    ]);
    assert.equal(concProdAfter.stockQuantity, 4);
    assert.equal(concBatchAfter.availableQuantity, 4);
    assert.equal(concInvCount, 1);
    testResults.push({
      name: 'Concurrent Invoice & FEFO Stock Contention Serialization (0 Oversell)',
      status: 'PASSED',
      details: { outcomes: settledStatuses, finalStockKg: concProdAfter.stockQuantity },
    });

    // ── 9. Partial Recovery, Resalable Return & Optional-Pond Harvest Settlement
    await recordPaymentOrCreditCollection({
      tenantId: testTenantId,
      farmerId: String(approvedFarmer._id),
      amount: 400, // ₹400 recovery -> credit ₹1,400 -> ₹1,000
      method: 'UPI',
      idempotencyKey: `itest-rec-${runTag}`,
      createdBy: 'staff_test',
    });
    const ret = await createSaleReturn({
      tenantId: testTenantId,
      invoiceId: String(saleRes.invoice._id),
      items: [{ productId: String(validProduct._id), quantity: 1, condition: 'resalable' }],
      refundMethod: 'Credit Adjustment',
      idempotencyKey: `itest-ret-${runTag}`,
      createdBy: 'owner_test',
    });
    assert.equal(ret.saleReturn.totalRefundPaise, 40000); // credit ₹1,000 -> ₹600
    const bSoonRestored = await Batch.findById(bSoon._id).lean() as any;
    assert.equal(bSoonRestored.status, 'active');
    assert.equal(bSoonRestored.availableQuantity, 1);

    const settle = await createHarvestSettlement({
      tenantId: testTenantId,
      farmerId: String(approvedFarmer._id),
      cultureId: String(cultureNoPond._id),
      // Notice NO pondId provided
      weightKg: 100,
      ratePerKg: 350,
      creditDeducted: 600,
      settleImmediately: true,
      payoutMethod: 'Bank',
      idempotencyKey: `itest-harv-${runTag}`,
      createdBy: 'owner_test',
    });
    assert.equal(settle.settlement.grossValuePaise, 3500000);
    assert.equal(settle.settlement.creditDeductedPaise, 60000);
    assert.equal(settle.settlement.netPayableToFarmerPaise, 3440000);
    const farmerSettled = await ShopFarmer.findById(approvedFarmer._id).lean() as any;
    assert.equal(farmerSettled.totalCreditPaise, 0);
    testResults.push({
      name: 'Credit Recovery, Resalable Return & Optional-Pond Harvest Settlement',
      status: 'PASSED',
    });
  } finally {
    // Strictly clean up ONLY isolated synthetic tenant & explicit test fixture IDs
    await Promise.all([
      Invoice.deleteMany({ tenantId: testTenantId }),
      Payment.deleteMany({ tenantId: testTenantId }),
      LedgerEntry.deleteMany({ tenantId: testTenantId }),
      StockMovement.deleteMany({ tenantId: testTenantId }),
      SaleReturn.deleteMany({ tenantId: testTenantId }),
      HarvestSettlement.deleteMany({ tenantId: testTenantId }),
      AuditLog.deleteMany({ tenantId: testTenantId }),
      SequenceCounter.deleteMany({ tenantId: testTenantId }),
      Batch.deleteMany({ _id: { $in: createdBatchIds } }),
      Product.deleteMany({ _id: { $in: createdProductIds } }),
      ShopCulture.deleteMany({ _id: { $in: createdCultureIds } }),
      ShopFarmer.deleteMany({ _id: { $in: createdFarmerIds } }),
      CompanyMaster.deleteMany({ _id: { $in: createdCompanyIds } }),
    ]);
  }

  const postCleanupCounts = await captureCounts(db);
  for (const col of PROTECTED_COLLECTIONS) {
    assert.equal(
      postCleanupCounts[col],
      baselineCounts[col],
      `Collection ${col} count changed unexpectedly (${baselineCounts[col]} -> ${postCleanupCounts[col]})`
    );
  }
  testResults.push({
    name: 'Isolated Fixture Cleanup & Business Record Preservation Verification',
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
  console.error('[integration-staging-tx-test]', err);
  try { await mongoose.disconnect(); } catch {}
  process.exit(1);
});
