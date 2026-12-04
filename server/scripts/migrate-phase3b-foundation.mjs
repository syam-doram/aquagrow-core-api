/**
 * Non-Mutating Phase 3B Additive Foundation Migration (`aquagrow_staging`)
 * ───────────────────────────────────────────────────────────────────────────
 * Default (`--dry-run` / no `--execute`): non-mutating inspection reporting
 * additive collections, indexes, default expense categories, and role permission
 * additions WITHOUT modifying MongoDB.
 *
 * Persistent execution requires explicit owner approval flags:
 *   node scripts/migrate-phase3b-foundation.mjs --execute --confirm-phase3b YES
 */
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import {
  assertStagingUserIsolated,
  validateStagingConnectionUri,
} from './inspect-shop-erp-staging.mjs';

export const PHASE3B_ADDITIVE_INDEX_SPECS = [
  // 1. Purchase Shipments & Logistics
  { collection: 'purchaseshipments', key: { purchaseOrderId: 1, createdAt: -1 }, options: { name: 'purchaseOrderId_1_createdAt_-1', background: true } },
  { collection: 'purchaseshipments', key: { shipmentNumber: 1 }, options: { name: 'shipmentNumber_1', unique: true, background: true } },
  { collection: 'purchaseshipments', key: { logisticsStatus: 1, updatedAt: -1 }, options: { name: 'logisticsStatus_1_updatedAt_-1', background: true } },
  { collection: 'purchaseorders', key: { logisticsStatus: 1, orderDate: -1 }, options: { name: 'logisticsStatus_1_orderDate_-1', background: true } },
  { collection: 'purchaseexpenses', key: { shipmentId: 1 }, options: { name: 'shipmentId_1', sparse: true, background: true } },

  // 2. General Shop Expense Categories & Operating Expenses
  { collection: 'shopexpensecategories', key: { tenantId: 1, key: 1 }, options: { name: 'tenantId_1_key_1', unique: true, background: true } },
  { collection: 'shopgeneralexpenses', key: { expenseNumber: 1 }, options: { name: 'expenseNumber_1', unique: true, background: true } },
  { collection: 'shopgeneralexpenses', key: { idempotencyKey: 1 }, options: { name: 'idempotencyKey_1', unique: true, sparse: true, background: true } },
  { collection: 'shopgeneralexpenses', key: { tenantId: 1, dateKey: -1, approvalStatus: 1 }, options: { name: 'tenantId_1_dateKey_-1_approvalStatus_1', background: true } },
  { collection: 'shopgeneralexpenses', key: { categoryKey: 1, dateKey: -1 }, options: { name: 'categoryKey_1_dateKey_-1', background: true } },

  // 3. Staff Attendance & Leave Management
  { collection: 'shopattendance', key: { staffId: 1, dateKey: 1 }, options: { name: 'staffId_1_dateKey_1', unique: true, background: true } },
  { collection: 'shopattendance', key: { monthKey: 1, staffId: 1 }, options: { name: 'monthKey_1_staffId_1', background: true } },
  { collection: 'shopattendance', key: { dateKey: -1 }, options: { name: 'dateKey_-1', background: true } },
  { collection: 'shopleaverequests', key: { leaveNumber: 1 }, options: { name: 'leaveNumber_1', unique: true, background: true } },
  { collection: 'shopleaverequests', key: { staffId: 1, fromDateKey: 1 }, options: { name: 'staffId_1_fromDateKey_1', background: true } },
  { collection: 'shopleaverequests', key: { status: 1, createdAt: -1 }, options: { name: 'status_1_createdAt_-1', background: true } },

  // 4. Configurable Staff Payroll, Advances & Salary Payouts
  { collection: 'shopsalaryprofiles', key: { staffId: 1, isActive: 1, effectiveFrom: -1 }, options: { name: 'staffId_1_isActive_1_effectiveFrom_-1', background: true } },
  { collection: 'shopsalaryadvances', key: { advanceNumber: 1 }, options: { name: 'advanceNumber_1', unique: true, background: true } },
  { collection: 'shopsalaryadvances', key: { idempotencyKey: 1 }, options: { name: 'idempotencyKey_1', unique: true, sparse: true, background: true } },
  { collection: 'shopsalaryadvances', key: { staffId: 1, status: 1, dateKey: -1 }, options: { name: 'staffId_1_status_1_dateKey_-1', background: true } },
  { collection: 'shoppayrollrecords', key: { payrollNumber: 1 }, options: { name: 'payrollNumber_1', unique: true, background: true } },
  { collection: 'shoppayrollrecords', key: { idempotencyKey: 1 }, options: { name: 'idempotencyKey_1', unique: true, sparse: true, background: true } },
  {
    collection: 'shoppayrollrecords',
    key: { staffId: 1, monthKey: 1 },
    options: { name: 'staffId_1_monthKey_1_active', unique: true, partialFilterExpression: { status: { $in: ['draft', 'approved', 'partially_paid', 'paid'] } }, background: true },
  },
  { collection: 'shoppayrollrecords', key: { monthKey: -1, status: 1 }, options: { name: 'monthKey_-1_status_1', background: true } },
  { collection: 'shoppayrollpayments', key: { paymentNumber: 1 }, options: { name: 'paymentNumber_1', unique: true, background: true } },
  { collection: 'shoppayrollpayments', key: { idempotencyKey: 1 }, options: { name: 'idempotencyKey_1', unique: true, sparse: true, background: true } },
  { collection: 'shoppayrollpayments', key: { payrollId: 1, paidAt: -1 }, options: { name: 'payrollId_1_paidAt_-1', background: true } },
  { collection: 'shoppayrollpayments', key: { dateKey: -1, paymentMethod: 1 }, options: { name: 'dateKey_-1_paymentMethod_1', background: true } },
];

export const PHASE3B_DEFAULT_EXPENSE_CATEGORIES = [
  { key: 'shop_rent', label: 'Shop Rent', description: 'Monthly premises & godown rent' },
  { key: 'electricity', label: 'Electricity', description: 'Shop electricity & generator power bills' },
  { key: 'internet', label: 'Internet', description: 'Broadband, Wi-Fi & billing connectivity' },
  { key: 'water', label: 'Water', description: 'Water supply & drinking utilities' },
  { key: 'maintenance', label: 'Maintenance', description: 'Shop repairs, electrical & cleaning upkeep' },
  { key: 'office_supplies', label: 'Office Supplies', description: 'Thermal paper, stationery & billing consumables' },
  { key: 'staff_related', label: 'Staff-Related Expenses', description: 'Tea, meals, uniforms & welfare (excludes Payroll)' },
  { key: 'miscellaneous', label: 'Miscellaneous Expenses', description: 'Authorized incidental shop operating expenses' },
];

export const PHASE3B_ROLE_PERMISSION_ADDITIONS = {
  owner: ['purchases:logistics:manage', 'finance:expenses:manage', 'attendance:view', 'attendance:manage', 'payroll:view', 'payroll:manage'],
  super_admin: ['purchases:logistics:manage', 'finance:expenses:manage', 'attendance:view', 'attendance:manage', 'payroll:view', 'payroll:manage'],
  finance_admin: ['finance:expenses:manage', 'attendance:view', 'payroll:view', 'payroll:manage'],
  operations_admin: ['purchases:logistics:manage', 'attendance:view', 'attendance:manage'],
  shop_manager: ['purchases:logistics:manage', 'attendance:view'],
  stock_staff: ['purchases:logistics:manage'],
  inventory_admin: ['purchases:logistics:manage'],
  hr_admin: ['attendance:view', 'attendance:manage'],
  accountant: ['attendance:view', 'finance:expenses:manage', 'payroll:view', 'payroll:manage'],
};

export async function planPhase3bFoundation(db) {
  const existingCols = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const targetNewCollections = [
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

  const newCollectionsToCreate = targetNewCollections.filter((c) => !existingCols.has(c));
  const existingKeysByCol = new Map();
  const missingIndexes = [];

  for (const spec of PHASE3B_ADDITIVE_INDEX_SPECS) {
    if (!existingKeysByCol.has(spec.collection)) {
      if (existingCols.has(spec.collection)) {
        const idxList = await db.collection(spec.collection).indexes();
        existingKeysByCol.set(
          spec.collection,
          new Set(idxList.map((idx) => JSON.stringify(idx.key)))
        );
      } else {
        existingKeysByCol.set(spec.collection, new Set());
      }
    }
    const keyJson = JSON.stringify(spec.key);
    if (!existingKeysByCol.get(spec.collection).has(keyJson)) {
      missingIndexes.push(spec);
      existingKeysByCol.get(spec.collection).add(keyJson);
    }
  }

  const existingCatKeys = new Set();
  if (existingCols.has('shopexpensecategories')) {
    const cats = await db.collection('shopexpensecategories').find({ tenantId: 'shop' }).project({ key: 1 }).toArray();
    for (const c of cats) existingCatKeys.add(c.key);
  }
  const missingExpenseCategories = PHASE3B_DEFAULT_EXPENSE_CATEGORIES.filter((c) => !existingCatKeys.has(c.key));

  const roleUpdates = [];
  if (existingCols.has('shoproles')) {
    const roles = await db.collection('shoproles').find({ roleKey: { $in: Object.keys(PHASE3B_ROLE_PERMISSION_ADDITIONS) } }).toArray();
    for (const r of roles) {
      const targetPerms = PHASE3B_ROLE_PERMISSION_ADDITIONS[r.roleKey] || [];
      const current = new Set(r.permissions || []);
      const toAdd = targetPerms.filter((p) => !current.has(p));
      if (toAdd.length > 0) {
        roleUpdates.push({ roleKey: r.roleKey, addPermissions: toAdd });
      }
    }
  }

  return {
    existingCollectionCount: existingCols.size,
    newCollectionsToCreate,
    missingIndexes,
    missingExpenseCategories,
    roleUpdates,
  };
}

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return null;
  return process.argv[idx + 1];
}

async function runCli() {
  if (process.env.NODE_ENV !== 'test' && !process.env.STAGING_MONGODB_URI) {
    await import('dotenv/config');
  }

  const executeFlag = process.argv.includes('--execute');
  const confirmExecute = getArgValue('--confirm-phase3b') === 'YES';
  const outPath = getArgValue('--out');

  if (executeFlag && !confirmExecute) {
    throw new Error('Explicit owner approval required: pass --confirm-phase3b YES to execute Phase 3B persistent migration.');
  }

  const uri = process.env.STAGING_MONGODB_URI || '';
  validateStagingConnectionUri(uri);

  const currentDns = dns.getServers();
  if (uri.startsWith('mongodb+srv://') && currentDns.every((ip) => ip === '127.0.0.1' || ip === '::1')) {
    dns.setServers(['8.8.8.8', '1.1.1.1']);
  }

  const conn = await mongoose.createConnection(uri, {
    serverSelectionTimeoutMS: 20000,
    readPreference: 'primary',
    retryWrites: false,
  }).asPromise();

  try {
    const db = conn.db;
    const statusDoc = await db.command({ connectionStatus: 1, showPrivileges: true });
    assertStagingUserIsolated(statusDoc);

    const plan = await planPhase3bFoundation(db);
    const createdIndexes = [];
    let categoriesInserted = 0;
    let rolesUpdated = 0;

    if (executeFlag) {
      for (const spec of plan.missingIndexes) {
        await db.collection(spec.collection).createIndex(spec.key, spec.options);
        createdIndexes.push({ collection: spec.collection, name: spec.options.name, key: spec.key });
      }
      if (plan.missingExpenseCategories.length > 0) {
        const docs = plan.missingExpenseCategories.map((c) => ({
          tenantId: 'shop',
          key: c.key,
          label: c.label,
          description: c.description,
          isSystem: true,
          isActive: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        }));
        await db.collection('shopexpensecategories').insertMany(docs);
        categoriesInserted = docs.length;
      }
      for (const ru of plan.roleUpdates) {
        await db.collection('shoproles').updateOne(
          { roleKey: ru.roleKey },
          { $addToSet: { permissions: { $each: ru.addPermissions } }, $set: { updatedAt: new Date() } }
        );
        rolesUpdated += 1;
      }
    }

    const report = {
      generatedAt: new Date().toISOString(),
      mode: executeFlag ? 'executed' : 'dry_run',
      database: db.databaseName,
      newCollectionsToCreate: plan.newCollectionsToCreate,
      missingIndexesCount: plan.missingIndexes.length,
      missingIndexes: plan.missingIndexes,
      missingExpenseCategories: plan.missingExpenseCategories,
      roleUpdates: plan.roleUpdates,
      applied: executeFlag
        ? { createdIndexesCount: createdIndexes.length, createdIndexes, categoriesInserted, rolesUpdated }
        : { note: 'Dry-run only. No collections, indexes, categories, or role records were modified.' },
    };

    const json = JSON.stringify(report, null, 2);
    if (outPath) {
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      fs.writeFileSync(path.resolve(outPath), json, 'utf8');
    }
    console.log(json);
  } finally {
    await conn.close();
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  runCli().catch((err) => {
    console.error('[migrate-phase3b-foundation ERROR]', err?.message || err);
    process.exit(1);
  });
}
