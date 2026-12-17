import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import {
  assertAuthConfig,
  getJwtSecret,
  getRefreshSecret,
  JWT_AUDIENCE,
  JWT_ISSUER,
  signAccess,
  verifyAccessToken,
} from '../utils/auth.js';
import {
  ADMIN_ROLES,
  isAdminRole,
  isErpRole,
  requireAnyAdmin,
  requireErpAccess,
  requireFinancialAccess,
  requirePermission,
  resolveRolePermissions,
} from '../middleware/auth.js';
import { ROLES } from '../constants/roles.js';
import { isIsolatedTestOtpValid } from '../controllers/authController.js';
import {
  isFinancialAuthorized,
  serializeProduct,
  serializePurchaseOrder,
  serializeReceipt,
  serializeShopFarmer,
  serializeSupplier,
} from '../utils/serializer.js';
import { ShopErpOrder } from '../models/order.js';
import { Invoice as ReexportedInvoice } from '../models/invoice.js';
import { Invoice as CanonicalInvoice } from '../db.js';
import { ShopCulture } from '../models/culture.js';
import {
  assertStagingUserIsolated,
  buildMigrationPlan,
  classifyShopOrderDoc,
  summarizeCollectionSchema,
  validateStagingConnectionUri,
} from '../scripts/inspect-shop-erp-staging.mjs';
import { generateDryRunMigrationManifest } from '../scripts/dry-run-shop-erp-reconciliation.mjs';
import { spawn } from 'node:child_process';

function runCliAsync(args: string[], env: Record<string, string | undefined>) {
  return new Promise<{ status: number | null }>((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: env as NodeJS.ProcessEnv,
      stdio: 'ignore',
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ status: code }));
  });
}

let server: Server;
let baseUrl: string;

before(async () => {
  process.env.NODE_ENV = 'test';
  const { default: app } = await import('../index.js');
  server = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  // Keep test keep-alive sockets open across multi-second CLI subprocess checks
  server.keepAliveTimeout = 60000;
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

function tokenFor(role: string, id = '507f1f77bcf86cd799439011', extra: Record<string, any> = {}): string {
  return signAccess({ id, role, ...extra });
}

function invokeMiddleware(mw: any, user?: any) {
  let nextCalled = false;
  let statusCode = 200;
  let body: any = null;
  const req: any = { user, headers: {}, body: {}, query: {}, params: {} };
  const res: any = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: any) {
      body = payload;
      return this;
    },
  };
  const promise = Promise.resolve(
    mw(req, res, () => {
      nextCalled = true;
    })
  );
  return promise.then(() => ({ nextCalled, statusCode, body, req }));
}

// ── 1. JWT Configuration & Verification ───────────────────────────────────────

test('JWT signs expected issuer, audience, and HS256 claims and rejects tampered/wrong tokens', () => {
  const tok = tokenFor(ROLES.OWNER);
  const decoded: any = verifyAccessToken(tok);
  assert.equal(decoded.role, ROLES.OWNER);
  assert.equal(decoded.iss, JWT_ISSUER);
  assert.equal(decoded.aud, JWT_AUDIENCE);

  const wrongIssuer = jwt.sign({ id: '1', role: ROLES.OWNER }, getJwtSecret(), {
    algorithm: 'HS256',
    issuer: 'wrong-issuer',
    audience: JWT_AUDIENCE,
  });
  assert.throws(() => verifyAccessToken(wrongIssuer));

  const wrongAudience = jwt.sign({ id: '1', role: ROLES.OWNER }, getJwtSecret(), {
    algorithm: 'HS256',
    issuer: JWT_ISSUER,
    audience: 'wrong-audience',
  });
  assert.throws(() => verifyAccessToken(wrongAudience));

  const expired = jwt.sign({ id: '1', role: ROLES.OWNER }, getJwtSecret(), {
    algorithm: 'HS256',
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
    expiresIn: '-10s',
  });
  assert.throws(() => verifyAccessToken(expired));
});

test('Auth secrets fail fast outside test mode when JWT_SECRET or REFRESH_TOKEN_SECRET are missing', () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevJwt = process.env.JWT_SECRET;
  const prevRefresh = process.env.REFRESH_TOKEN_SECRET;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.JWT_SECRET;
    delete process.env.REFRESH_TOKEN_SECRET;
    assert.throws(() => getJwtSecret(), /JWT_SECRET/i);
    assert.throws(() => getRefreshSecret(), /REFRESH_TOKEN_SECRET/i);
    assert.throws(() => assertAuthConfig(), /JWT_SECRET/i);
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
    if (prevRefresh !== undefined) process.env.REFRESH_TOKEN_SECRET = prevRefresh;
  }
});

test('Legacy static OTP bypass codes (1234 / 998974) are disabled across environments', () => {
  const prevEnv = process.env.NODE_ENV;
  const prevBypass = process.env.ENABLE_TEST_AUTH_BYPASS;
  const prevOtp = process.env.TEST_OTP_CODE;

  try {
    delete process.env.ENABLE_TEST_AUTH_BYPASS;
    delete process.env.TEST_OTP_CODE;
    process.env.NODE_ENV = 'test';
    assert.equal(isIsolatedTestOtpValid('1234'), false);
    assert.equal(isIsolatedTestOtpValid('998974'), false);

    // Even if enabled manually, never works outside NODE_ENV=test
    process.env.NODE_ENV = 'production';
    process.env.ENABLE_TEST_AUTH_BYPASS = 'true';
    process.env.TEST_OTP_CODE = '1234';
    assert.equal(isIsolatedTestOtpValid('1234'), false);

    // Works ONLY when explicitly isolated in NODE_ENV=test with matching TEST_OTP_CODE
    process.env.NODE_ENV = 'test';
    process.env.ENABLE_TEST_AUTH_BYPASS = 'true';
    process.env.TEST_OTP_CODE = '777888';
    assert.equal(isIsolatedTestOtpValid('777888'), true);
    assert.equal(isIsolatedTestOtpValid('1234'), false);
  } finally {
    process.env.NODE_ENV = prevEnv;
    if (prevBypass !== undefined) process.env.ENABLE_TEST_AUTH_BYPASS = prevBypass;
    else delete process.env.ENABLE_TEST_AUTH_BYPASS;
    if (prevOtp !== undefined) process.env.TEST_OTP_CODE = prevOtp;
    else delete process.env.TEST_OTP_CODE;
  }
});

// ── 2. Role Hierarchy & Shop ERP HTTP RBAC Matrix ─────────────────────────────

test('Owner role is included in ADMIN_ROLES while mobile farmer/provider are excluded', () => {
  assert.equal(ADMIN_ROLES.has(ROLES.OWNER), true);
  assert.equal(isAdminRole(ROLES.OWNER), true);
  assert.equal(isFinancialAuthorized(ROLES.OWNER), true);

  assert.equal(isAdminRole(ROLES.FARMER), false);
  assert.equal(isAdminRole(ROLES.PROVIDER), false);
  assert.equal(isErpRole(ROLES.FARMER), false);
  assert.equal(isErpRole(ROLES.PROVIDER), false);
});

test('Unauthenticated and malformed JWT requests are rejected with 401 on Shop ERP and Admin AI routes', async () => {
  const endpoints = [
    ['GET', '/api/products'],
    ['GET', '/api/shop/farmers'],
    ['GET', '/api/shop/erp-orders'],
    ['GET', '/api/shop-orders'],
    ['GET', '/api/staff'],
    ['GET', '/api/shop/permissions'],
    ['POST', '/api/admin/ai/chat'],
  ] as const;

  for (const [method, path] of endpoints) {
    const resNoAuth = await fetch(baseUrl + path, { method });
    assert.equal(resNoAuth.status, 401, `${method} ${path} without token must return 401`);

    const resBadToken = await fetch(baseUrl + path, {
      method,
      headers: { Authorization: 'Bearer not-a-valid-jwt' },
    });
    assert.equal(resBadToken.status, 401, `${method} ${path} with invalid token must return 401`);
  }
});

test('Mobile farmer and provider tokens are blocked (403) from private Shop ERP & AI endpoints while mobile AquaShop stays accessible', async () => {
  const privateErpRoutes = [
    ['GET', '/api/products'],
    ['GET', '/api/suppliers'],
    ['GET', '/api/purchase-orders'],
    ['GET', '/api/receipts'],
    ['GET', '/api/sales'],
    ['GET', '/api/invoices'],
    ['GET', '/api/shop/farmers'],
    ['GET', '/api/shop/erp-orders'],
    ['GET', '/api/shop-orders'],
    ['GET', '/api/staff'],
    ['GET', '/api/shop/roles'],
    ['GET', '/api/shop/permissions'],
    ['GET', '/api/reports/sales'],
    ['GET', '/api/dayclose/pending'],
    ['GET', '/api/harvests'],
    ['GET', '/api/whatsapp/messages'],
    ['GET', '/api/shop/dashboard/staff-summary'],
    ['POST', '/api/admin/ai/chat'],
    ['POST', '/api/admin/ai/market-insights'],
  ] as const;

  for (const mobileRole of [ROLES.FARMER, ROLES.PROVIDER]) {
    const tok = tokenFor(mobileRole, '507f1f77bcf86cd799439022', { col: 'user' });
    for (const [method, path] of privateErpRoutes) {
      const res = await fetch(baseUrl + path, {
        method,
        headers: {
          Authorization: `Bearer ${tok}`,
          'Content-Type': 'application/json',
        },
        body: method === 'POST' ? '{}' : undefined,
      });
      assert.equal(res.status, 403, `${mobileRole} must receive 403 on ${method} ${path}`);
    }

    // Mobile AquaShop contract preserved: reaches handler (503 db offline in test, never 401/403)
    const mobileOrders = await fetch(baseUrl + '/api/shop/orders', {
      headers: { Authorization: `Bearer ${tok}` },
    });
    assert.equal(mobileOrders.status, 503, `${mobileRole} must remain authorized on mobile /api/shop/orders`);
  }
});

test('Shop staff roles (billing_staff, stock_staff, shop_manager) are denied financial, supplier ledger, payroll-adjacent, and admin-only routes', async () => {
  const ownerOnlyOrFinancialRoutes = [
    ['GET', '/api/suppliers/507f1f77bcf86cd799439011/ledger'],
    ['POST', '/api/suppliers'],
    ['GET', '/api/purchase-orders'],
    ['POST', '/api/purchase-orders'],
    ['POST', '/api/products'],
    ['PUT', '/api/products/507f1f77bcf86cd799439011/selling-price'],
    ['PUT', '/api/receipts/507f1f77bcf86cd799439011/costing'],
    ['GET', '/api/staff'],
    ['POST', '/api/staff'],
    ['GET', '/api/shop/roles'],
    ['GET', '/api/shop/permissions'],
    ['GET', '/api/reports/sales'],
    ['GET', '/api/reports/purchases'],
    ['GET', '/api/reports/expenses'],
    ['GET', '/api/reports/profit'],
    ['GET', '/api/reports/credit'],
    ['GET', '/api/dashboard/summary'],
    ['GET', '/api/whatsapp/config'],
    ['POST', '/api/sales/507f1f77bcf86cd799439011/returns'],
    ['POST', '/api/sales/507f1f77bcf86cd799439011/cancel'],
    ['PUT', '/api/dayclose/507f1f77bcf86cd799439011/approve'],
    ['PUT', '/api/harvests/507f1f77bcf86cd799439011/review'],
    ['POST', '/api/admin/ai/chat'],
  ] as const;

  for (const staffRole of [ROLES.BILLING_STAFF, ROLES.STOCK_STAFF, ROLES.SHOP_MANAGER]) {
    const tok = tokenFor(staffRole, '507f1f77bcf86cd799439033', { col: 'staff' });
    for (const [method, path] of ownerOnlyOrFinancialRoutes) {
      if (staffRole === ROLES.SHOP_MANAGER && (path === '/api/sales/507f1f77bcf86cd799439011/returns' || path === '/api/products')) {
        // shop_manager holds products:create and sales:return in role matrix, but route requires requireAnyAdmin
      }
      const res = await fetch(baseUrl + path, {
        method,
        headers: {
          Authorization: `Bearer ${tok}`,
          'Content-Type': 'application/json',
        },
        body: method === 'POST' || method === 'PUT' ? '{}' : undefined,
      });
      assert.equal(res.status, 403, `${staffRole} must get 403 on ${method} ${path}`);
    }
  }

  // Segregation within staff roles
  const stockToken = tokenFor(ROLES.STOCK_STAFF, '507f1f77bcf86cd799439034', { col: 'staff' });
  const stockBillingAttempt = await fetch(baseUrl + '/api/sales', {
    method: 'POST',
    headers: { Authorization: `Bearer ${stockToken}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(stockBillingAttempt.status, 403, 'stock_staff cannot create sales bills');

  const billingToken = tokenFor(ROLES.BILLING_STAFF, '507f1f77bcf86cd799439035', { col: 'staff' });
  const billingSupplierAttempt = await fetch(baseUrl + '/api/suppliers', {
    headers: { Authorization: `Bearer ${billingToken}` },
  });
  assert.equal(billingSupplierAttempt.status, 403, 'billing_staff cannot list suppliers');

  const billingReceiptAttempt = await fetch(baseUrl + '/api/receipts', {
    method: 'POST',
    headers: { Authorization: `Bearer ${billingToken}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(billingReceiptAttempt.status, 403, 'billing_staff cannot create stock receipts');
});

test('Owner role passes Admin, Permissions, WhatsApp config, and AI validation endpoints', async () => {
  const ownerToken = tokenFor(ROLES.OWNER, '507f1f77bcf86cd799439044', { col: 'staff' });

  const permsRes = await fetch(baseUrl + '/api/shop/permissions', {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(permsRes.status, 200);
  const permsJson = await permsRes.json();
  assert.ok(Array.isArray(permsJson.permissions) && permsJson.permissions.includes('staff:manage'));

  const waCfg = await fetch(baseUrl + '/api/whatsapp/config', {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(waCfg.status, 200);

  const aiEmptyRes = await fetch(baseUrl + '/api/admin/ai/chat', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.notEqual(aiEmptyRes.status, 401);
  assert.notEqual(aiEmptyRes.status, 403);
});

test('Permission middleware matrix allows exact role-permitted actions and blocks unauthorized roles', async () => {
  const cases: Array<{ role: string; perm: string; expectedAllowed: boolean }> = [
    { role: ROLES.OWNER, perm: 'staff:manage', expectedAllowed: true },
    { role: ROLES.OWNER, perm: 'roles:manage', expectedAllowed: true },
    { role: ROLES.FINANCE_ADMIN, perm: 'finance:reports:view', expectedAllowed: true },
    { role: ROLES.FINANCE_ADMIN, perm: 'staff:manage', expectedAllowed: false },
    { role: ROLES.SHOP_MANAGER, perm: 'cultures:manage', expectedAllowed: true },
    { role: ROLES.SHOP_MANAGER, perm: 'purchases:rates:view', expectedAllowed: false },
    { role: ROLES.BILLING_STAFF, perm: 'sales:create', expectedAllowed: true },
    { role: ROLES.BILLING_STAFF, perm: 'purchases:receive', expectedAllowed: false },
    { role: ROLES.STOCK_STAFF, perm: 'purchases:receive', expectedAllowed: true },
    { role: ROLES.STOCK_STAFF, perm: 'sales:create', expectedAllowed: false },
    { role: ROLES.FARMER, perm: 'products:view', expectedAllowed: false },
    { role: ROLES.PROVIDER, perm: 'orders:view', expectedAllowed: false },
  ];

  for (const tc of cases) {
    const res = await invokeMiddleware(requirePermission(tc.perm), { id: 'u1', role: tc.role });
    assert.equal(res.nextCalled, tc.expectedAllowed, `${tc.role} -> ${tc.perm}`);
    if (!tc.expectedAllowed) assert.equal(res.statusCode, 403);
  }

  const ownerAdmin = await invokeMiddleware(requireAnyAdmin, { id: 'u1', role: ROLES.OWNER });
  assert.equal(ownerAdmin.nextCalled, true);

  const ownerFin = await invokeMiddleware(requireFinancialAccess, { id: 'u1', role: ROLES.OWNER });
  assert.equal(ownerFin.nextCalled, true);

  const billingFin = await invokeMiddleware(requireFinancialAccess, { id: 'u1', role: ROLES.BILLING_STAFF });
  assert.equal(billingFin.nextCalled, false);
  assert.equal(billingFin.statusCode, 403);

  const farmerErp = await invokeMiddleware(requireErpAccess, { id: 'u1', role: ROLES.FARMER });
  assert.equal(farmerErp.nextCalled, false);
  assert.equal(farmerErp.statusCode, 403);

  const farmerResolved = await resolveRolePermissions(ROLES.FARMER);
  assert.equal(farmerResolved.size, 0);
});

// ── 3. Confidential Field Redaction ───────────────────────────────────────────

test('Serializers strip confidential purchase costs, supplier financials, and farmer notes for non-financial staff', () => {
  const receipt = {
    _id: 'r1',
    supplier: 'ABC Feeds',
    invoiceNumber: 'INV-1',
    purchaseCostDetails: { purchaseCost: 1200, taxAmount: 60, transportCharges: 100, totalEffectiveCost: 1360 },
    attachmentUrl: 'https://private.example.com/bill.pdf',
  };
  const po = {
    _id: 'po1',
    poNumber: 'PO-001',
    totalExpectedAmount: 50000,
    totalReceivedAmount: 45000,
    items: [{ productId: 'p1', orderedQty: 10, rate: 5000, discountPercent: 10, gstPercent: 5, totalAmount: 50000 }],
  };
  const supplier = { _id: 's1', name: 'Coastal Feeds', phoneNumber: '9999999999', gstin: '36ABCDE1234F1Z5', email: 'acc@coastal.in', notes: '5% secret rebate' };
  const farmer = { _id: 'f1', name: 'Raju', phoneNumber: '9888888888', village: 'Bhimavaram', email: 'raju@test.com', notes: 'Confidential KYC', totalCredit: 15000 };
  const product = { _id: 'p1', name: 'GrowMax', purchaseRate: 900, landedCostPerUnit: 950, totalPurchaseCost: 9500, approvedSellingRate: 1200 };

  for (const role of [ROLES.BILLING_STAFF, ROLES.STOCK_STAFF, ROLES.SHOP_MANAGER]) {
    const r = serializeReceipt(receipt, role);
    assert.equal(r.purchaseCostDetails, undefined);
    assert.equal(r.attachmentUrl, undefined);

    const p = serializePurchaseOrder(po, role);
    assert.equal(p.totalExpectedAmount, undefined);
    assert.equal(p.items[0].rate, undefined);
    assert.equal(p.items[0].discountPercent, undefined);

    const s = serializeSupplier(supplier, role);
    assert.equal(s.gstin, undefined);
    assert.equal(s.notes, undefined);
    assert.equal(s.email, undefined);

    const pr = serializeProduct(product, role);
    assert.equal(pr.purchaseRate, undefined);
    assert.equal(pr.landedCostPerUnit, undefined);
    assert.equal(pr.approvedSellingRate, 1200);
  }

  const stockFarmerRedacted = serializeShopFarmer(farmer, ROLES.STOCK_STAFF, false);
  assert.equal(stockFarmerRedacted.notes, undefined);
  assert.equal(stockFarmerRedacted.email, undefined);
  assert.equal(stockFarmerRedacted.totalCredit, undefined);

  const ownerReceipt = serializeReceipt(receipt, ROLES.OWNER);
  assert.equal(ownerReceipt.purchaseCostDetails.purchaseCost, 1200);
});

// ── 4. Model & Collection Isolation ───────────────────────────────────────────

test('ShopOrder vs ShopErpOrder, canonical Invoice, and ShopCulture collections are strictly isolated', () => {
  assert.equal(ShopErpOrder.modelName, 'ShopErpOrder');
  assert.equal(ShopErpOrder.collection.collectionName, 'shoperporders');

  const MobileShopOrder = mongoose.models['ShopOrder'];
  assert.ok(MobileShopOrder, 'Mobile ShopOrder model must remain registered');
  assert.equal(MobileShopOrder.collection.collectionName, 'shoporders');
  assert.notEqual(MobileShopOrder, ShopErpOrder);

  assert.equal(ReexportedInvoice, CanonicalInvoice);
  assert.equal(CanonicalInvoice.collection.collectionName, 'invoices');

  assert.equal(ShopCulture.collection.collectionName, 'shopculturecycles');
});

// ── 5. Dry-Run Classification & Staging Audit Helpers ─────────────────────────

test('Dry-run classifier accurately distinguishes Mobile AquaShop, Shop ERP Orders, and ambiguous docs', () => {
  const mobileDoc = {
    _id: 'm1',
    farmerId: 'u1',
    providerId: 'prov1',
    deliveryFee: 50,
    subtotal: 1200,
    totalAmount: 1250,
    status: 'assigned',
    source: 'aqua_shop',
    items: [{ productId: 'p1', qty: 2, unitPrice: 600, subtotal: 1200 }],
  };
  assert.equal(classifyShopOrderDoc(mobileDoc).classification, 'MOBILE_AQUASHOP');

  const erpDoc = {
    _id: 'e1',
    orderNumber: 'ORD-2026-001',
    type: 'whatsapp',
    farmerId: 'sf1',
    status: 'Confirmed',
    approvedBy: 'owner1',
    items: [{ productId: 'p1', productName: 'Feed', quantity: 5, rate: 1000, lineTotal: 5000 }],
  };
  assert.equal(classifyShopOrderDoc(erpDoc).classification, 'SHOP_ERP_ORDER');

  const ambiguousMixed = {
    _id: 'x1',
    orderNumber: 'ORD-2026-002',
    providerId: 'prov1',
    items: [],
  };
  assert.equal(classifyShopOrderDoc(ambiguousMixed).classification, 'AMBIGUOUS');

  const plan = buildMigrationPlan({
    shoporders: [mobileDoc, erpDoc, ambiguousMixed],
    shoperporders: [],
    shopfarmers: [{ _id: 'sf1', name: 'Farmer A', phoneNumber: '9876543210' }, { _id: 'sf2', name: 'Farmer B', phoneNumber: '+91 9876543210' }],
    users: [{ _id: 'u1', role: 'farmer' }],
    invoices: [{ _id: 'inv1', farmerId: 'sf1', status: 'paid', totalAmount: 1200.5, items: [{ unitPrice: 600.25 }] }],
    payments: [
      { _id: 'pay1', invoiceId: 'inv1', amount: 500, method: 'Cash' },
      { _id: 'pay2', invoiceId: 'random-standalone-id', amount: 300, method: 'UPI' },
    ],
    ledgerentries: [{ _id: 'led1', cultureId: 'synthetic-id', type: 'Sale' }],
    shopculturecycles: [{ _id: 'c1', farmerId: 'u1' }],
    cultures: [],
    harvestdrafts: [],
    salereturns: [],
    products: [{ _id: 'p1', name: 'Feed', code: 'F1', stockQuantity: 25 }],
    batches: [{ _id: 'b1', productId: 'p1', batchNumber: 'B1', quantity: 20, availableQuantity: 20 }],
    stockmovements: [{ _id: 'm1', productId: 'p1', type: 'IN', quantity: 22 }],
  });

  assert.equal(plan.mode, 'READ_ONLY_DRY_RUN');
  assert.equal(plan.shopOrderClassificationSummary.mobileAquaShopCount, 1);
  assert.equal(plan.shopOrderClassificationSummary.erpOrderToMoveCount, 1);
  assert.equal(plan.shopOrderClassificationSummary.ambiguousCount, 1);
  assert.equal(plan.farmerAndReferenceAudit.duplicateFarmerPhones.length, 1);
  assert.equal(plan.farmerAndReferenceAudit.standalonePaymentsWithoutValidInvoiceCount, 1);
  assert.equal(plan.farmerAndReferenceAudit.cultureFarmerRefs.matchedMobileUser, 1);
  assert.equal(plan.ledgerAudit.nonCancelledInvoicesMissingLedgerCount, 1);
  assert.equal(plan.ledgerAudit.ledgerEntriesWithOrphanCultureIdCount, 1);
  assert.equal(plan.invoiceUnitAudit.withDecimalFractionsCount, 1);
  assert.equal(plan.inventoryAudit.batchVsProductMismatches[0].deltaVsBatchQty, 5);
  assert.equal(plan.inventoryAudit.batchVsProductMismatches[0].deltaVsMovementNet, 3);
  assert.equal(plan.inventoryAudit.invoiceItemsMissingBatchId, 1);

  const schemaSummary = summarizeCollectionSchema([
    { _id: '1', name: 'A', password: 'secret', totalCredit: 100 },
  ]);
  assert.equal(schemaSummary.password, undefined, 'summarizeCollectionSchema must omit password');
  assert.deepEqual(schemaSummary.totalCredit.types, ['number']);

  const manifest = generateDryRunMigrationManifest({ database: 'aquagrow_staging', ...plan });
  assert.equal(manifest.dryRunOnly, true);
  assert.equal(manifest.steps.length, 6);
  assert.equal(manifest.reconciliationChecks.shopOrdersPreCount, 3);
  assert.equal(manifest.reconciliationChecks.expectedShopErpOrdersAdded, 1);
});

test('Staging inspection URI & user privilege checks enforce strict aquagrow_staging / aquagrow_staging_user isolation', async () => {
  const valid = validateStagingConnectionUri('mongodb+srv://aquagrow_staging_user:pass@cluster.mongodb.net/aquagrow_staging?retryWrites=false');
  assert.equal(valid.dbName, 'aquagrow_staging');
  assert.equal(valid.username, 'aquagrow_staging_user');
  assert.equal(valid.hasCredentials, true);

  for (const badUri of [
    '',
    'mongodb://aquagrow_staging_user:pass@host/aquagrow',
    'mongodb://syamkdoram_db_user:pass@host/aquagrow_staging',
    'mongodb+srv://aquagrow_staging_user:pass@host/aquagrow_prod',
    'mongodb://aquagrow_staging_user:pass@host/test',
    'mongodb://aquagrow_staging_user:pass@host/production_db',
    'mongodb://aquagrow_staging_user:pass@host/',
    'mongodb://aquagrow_staging_user:pass@host',
    'mongodb://aquagrow_staging_user:pass@host/other_db',
    'http://localhost:27017/aquagrow_staging',
  ]) {
    assert.throws(() => validateStagingConnectionUri(badUri), `Must reject unsafe URI: ${badUri}`);
  }

  // Accepts staging-scoped readWrite (and read) exclusively on aquagrow_staging for aquagrow_staging_user
  const safeReadWrite = assertStagingUserIsolated({
    authInfo: {
      authenticatedUsers: [{ user: 'aquagrow_staging_user', db: 'admin' }],
      authenticatedUserRoles: [{ role: 'readWrite', db: 'aquagrow_staging' }],
      authenticatedUserPrivileges: [
        { resource: { db: 'aquagrow_staging', collection: '' }, actions: ['find', 'insert', 'update', 'remove', 'listCollections', 'listIndexes'] },
      ],
    },
  });
  assert.equal(safeReadWrite.stagingDbScopedVerified, true);
  assert.match(safeReadWrite.nonMutatingEnforcement, /APPLICATION_CODE_ONLY/);

  for (const unsafeConn of [
    { authInfo: { authenticatedUsers: [{ user: 'syamkdoram_db_user', db: 'admin' }], authenticatedUserRoles: [{ role: 'readWrite', db: 'aquagrow_staging' }], authenticatedUserPrivileges: [] } },
    { authInfo: { authenticatedUsers: [{ user: 'aquagrow_staging_user', db: 'admin' }], authenticatedUserRoles: [{ role: 'read', db: 'aquagrow' }], authenticatedUserPrivileges: [] } },
    { authInfo: { authenticatedUsers: [{ user: 'aquagrow_staging_user', db: 'admin' }], authenticatedUserRoles: [{ role: 'readWrite', db: 'aquagrow_staging' }, { role: 'read', db: 'aquagrow' }], authenticatedUserPrivileges: [] } },
    { authInfo: { authenticatedUsers: [{ user: 'aquagrow_staging_user', db: 'admin' }], authenticatedUserRoles: [{ role: 'atlasAdmin', db: 'admin' }], authenticatedUserPrivileges: [] } },
    { authInfo: { authenticatedUsers: [{ user: 'aquagrow_staging_user', db: 'admin' }], authenticatedUserRoles: [{ role: 'readWrite', db: 'aquagrow_staging' }], authenticatedUserPrivileges: [{ resource: { db: 'aquagrow', collection: 'users' }, actions: ['find'] }] } },
    { authInfo: { authenticatedUsers: [{ user: 'aquagrow_staging_user', db: 'admin' }], authenticatedUserRoles: [{ role: 'readWrite', db: 'aquagrow_staging' }], authenticatedUserPrivileges: [{ resource: { db: 'aquagrow_staging', collection: '' }, actions: ['dropDatabase'] }] } },
    { authInfo: { authenticatedUsers: [{ user: 'aquagrow_staging_user', db: 'admin' }], authenticatedUserRoles: [{ role: 'readWrite', db: 'aquagrow_staging' }], authenticatedUserPrivileges: [{ resource: { anyResource: true }, actions: ['find'] }] } },
  ]) {
    assert.throws(() => assertStagingUserIsolated(unsafeConn));
  }

  // CLI end-to-end guard verification
  for (const envUri of ['', 'mongodb://syamkdoram_db_user:pass@127.0.0.1:27017/aquagrow', 'mongodb://aquagrow_staging_user:pass@127.0.0.1:27017/test']) {
    const child = await runCliAsync(['scripts/inspect-shop-erp-staging.mjs'], {
      ...process.env,
      STAGING_MONGODB_URI: envUri,
    });
    assert.notEqual(child.status, 0, 'Inspection CLI must reject missing/aquagrow/test STAGING_MONGODB_URI');
  }
});

test('Legitimate Mobile Farmer, Mobile Provider, Admin, and IoT auth paths remain intact', async () => {
  const farmerTok = tokenFor(ROLES.FARMER, '507f1f77bcf86cd799439022', { col: 'user' });
  const providerTok = tokenFor(ROLES.PROVIDER, '507f1f77bcf86cd799439023', { col: 'user' });
  const adminTok = tokenFor(ROLES.SUPER_ADMIN, '507f1f77bcf86cd799439044', { col: 'admin' });

  // Farmer own pond resource reaches handler (503 db offline, never 401/403)
  const farmerPonds = await fetch(baseUrl + '/api/user/507f1f77bcf86cd799439022/medicine-logs', {
    headers: { Authorization: `Bearer ${farmerTok}` },
  });
  assert.equal(farmerPonds.status, 503);

  // Mobile provider orders list reaches mobile handler (503 db offline)
  const providerOrders = await fetch(baseUrl + '/api/shop/orders', {
    headers: { Authorization: `Bearer ${providerTok}` },
  });
  assert.equal(providerOrders.status, 503);

  // Admin portal endpoints reach handler cleanly (503 dbOffline, never 401/403)
  const adminMe = await fetch(baseUrl + '/api/admin/me', {
    headers: { Authorization: `Bearer ${adminTok}` },
  });
  assert.equal(adminMe.status, 503);

  // IoT ESP-NOW device auth preserves X-API-Key & FACTORY_KEY validation
  const espNoKey = await fetch(baseUrl + '/api/espnow/reading', { method: 'POST', body: '{}' });
  assert.equal(espNoKey.status, 401);

  const prevFactory = process.env.FACTORY_KEY;
  try {
    process.env.FACTORY_KEY = 'TEST_FACTORY_KEY';
    const badFactory = await fetch(baseUrl + '/api/device/provision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ boxId: 'MB001', deviceType: 'MASTER', factoryKey: 'WRONG' }),
    });
    assert.equal(badFactory.status, 401);

    const validFactoryEmptyBox = await fetch(baseUrl + '/api/device/provision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ boxId: '', deviceType: 'MASTER', factoryKey: 'TEST_FACTORY_KEY' }),
    });
    assert.equal(validFactoryEmptyBox.status, 400);
  } finally {
    if (prevFactory !== undefined) process.env.FACTORY_KEY = prevFactory;
    else delete process.env.FACTORY_KEY;
  }
});
