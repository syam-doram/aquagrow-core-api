/**
 * Idempotent Staging Role Seeder (`aquagrow_staging.shoproles`)
 * ─────────────────────────────────────────────────────────────────────────────
 * Default mode (`--dry-run`): inspects live `shoproles` without writing any documents.
 * Execution mode (`--execute --confirm-staging-seed YES`): performs idempotent upsert
 * for canonical Admin & Staff ShopRole permission matrices (`owner`, `super_admin`,
 * `shop_admin`, `finance_admin`, `inventory_admin`, `sales_admin`, `operations_admin`,
 * `support_admin`, `hr_admin`, `technical_admin`, `shop_manager`, `billing_staff`, `stock_staff`).
 */
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import {
  assertStagingUserIsolated,
  validateStagingConnectionUri,
} from './inspect-shop-erp-staging.mjs';

const ALL_SYSTEM_PERMISSIONS = [
  'products:view',
  'products:create',
  'products:edit',
  'products:delete',
  'products:rates:view',
  'products:pricing:manage',
  'sales:view',
  'sales:create',
  'sales:discount:override',
  'sales:return',
  'sales:return:request',
  'sales:return:approve',
  'sales:cancel',
  'inventory:quarantine:writeoff',
  'purchases:view',
  'purchases:create',
  'purchases:receive',
  'purchases:expenses',
  'purchases:rates:view',
  'purchases:logistics:manage',
  'purchases:payments:submit',
  'purchases:payments:verify',
  'purchases:payments:reverse',
  'farmers:view',
  'farmers:create',
  'farmers:edit',
  'farmers:credit:manage',
  'farmers:advances:request',
  'farmers:advances:approve',
  'farmers:advances:reverse',
  'cultures:manage',
  'orders:view',
  'orders:manage',
  'dayclose:submit',
  'dayclose:approve',
  'harvests:view',
  'harvests:create',
  'harvests:update',
  'harvests:submit',
  'harvests:assign',
  'harvests:review',
  'harvests:approve',
  'harvests:cancel',
  'buyer_payments:view',
  'buyer_payments:create',
  'buyer_payments:verify',
  'buyer_payments:reject',
  'buyer_payments:allocate',
  'buyer_payments:reverse',
  'buyers:view',
  'buyers:create',
  'buyers:edit',
  'buyers:finance:manage',
  'finance:ledger:view',
  'finance:reports:view',
  'finance:profit:view',
  'finance:expenses:manage',
  'finance:accounts:view',
  'finance:accounts:manage',
  'finance:transfers:manage',
  'finance:entries:manage',
  'dayclose:reopen',
  'staff:manage',
  'attendance:view',
  'attendance:manage',
  'payroll:view',
  'payroll:manage',
  'roles:manage',
  'audit:view',
  'whatsapp:manage',
];

const CANONICAL_DEFAULT_ROLE_PERMISSIONS = {
  super_admin: [...ALL_SYSTEM_PERMISSIONS],
  admin: [...ALL_SYSTEM_PERMISSIONS],
  owner: [...ALL_SYSTEM_PERMISSIONS],
  shop_admin: ALL_SYSTEM_PERMISSIONS.filter((p) => p !== 'roles:manage'),
  finance_admin: [
    'products:view', 'products:rates:view', 'products:pricing:manage',
    'sales:view', 'sales:return', 'sales:return:request', 'sales:return:approve', 'sales:cancel',
    'inventory:quarantine:writeoff',
    'purchases:view', 'purchases:rates:view', 'purchases:expenses',
    'purchases:payments:submit', 'purchases:payments:verify', 'purchases:payments:reverse',
    'farmers:view', 'farmers:credit:manage', 'farmers:advances:request', 'farmers:advances:approve', 'farmers:advances:reverse', 'cultures:manage',
    'orders:view', 'dayclose:approve', 'harvests:view', 'harvests:review',
    'buyer_payments:view', 'buyer_payments:create', 'buyer_payments:verify',
    'buyer_payments:reject', 'buyer_payments:allocate', 'buyer_payments:reverse',
    'buyers:view', 'buyers:edit', 'buyers:finance:manage',
    'finance:ledger:view', 'finance:reports:view', 'finance:profit:view', 'finance:expenses:manage',
    'finance:accounts:view', 'finance:accounts:manage', 'finance:transfers:manage', 'finance:entries:manage',
    'dayclose:reopen',
    'attendance:view', 'payroll:view', 'payroll:manage',
    'audit:view',
  ],
  inventory_admin: [
    'products:view', 'products:create', 'products:edit', 'products:pricing:manage',
    'purchases:view', 'purchases:create', 'purchases:receive', 'purchases:logistics:manage',
    'farmers:view', 'orders:view', 'orders:manage',
    'buyers:view',
    'dayclose:submit', 'dayclose:approve', 'harvests:view', 'harvests:review',
  ],
  sales_admin: [
    'products:view',
    'sales:view', 'sales:create', 'sales:discount:override', 'sales:return', 'sales:return:request', 'sales:cancel',
    'farmers:view', 'farmers:create', 'farmers:edit', 'farmers:credit:manage', 'farmers:advances:request', 'cultures:manage',
    'orders:view', 'orders:manage', 'dayclose:approve', 'harvests:view', 'harvests:review',
    'buyer_payments:view', 'buyer_payments:create',
    'buyers:view', 'buyers:create', 'buyers:edit',
    'finance:ledger:view', 'finance:reports:view',
    'whatsapp:manage',
  ],
  operations_admin: [
    'products:view', 'products:create', 'products:edit',
    'sales:view', 'sales:create', 'sales:return', 'sales:return:request',
    'purchases:view', 'purchases:create', 'purchases:receive', 'purchases:logistics:manage',
    'farmers:view', 'farmers:create', 'farmers:edit', 'farmers:credit:manage', 'farmers:advances:request', 'cultures:manage',
    'orders:view', 'orders:manage', 'dayclose:submit', 'dayclose:approve',
    'harvests:view', 'harvests:create', 'harvests:update', 'harvests:submit',
    'harvests:assign', 'harvests:review', 'harvests:approve', 'harvests:cancel',
    'buyer_payments:view', 'buyer_payments:create',
    'buyers:view', 'buyers:create', 'buyers:edit',
    'finance:ledger:view', 'finance:reports:view',
    'staff:manage', 'attendance:view', 'attendance:manage', 'whatsapp:manage',
  ],
  shop_manager: [
    'products:view', 'products:create', 'products:edit',
    'sales:view', 'sales:create', 'sales:return', 'sales:return:request',
    'purchases:view', 'purchases:receive', 'purchases:logistics:manage',
    'farmers:view', 'farmers:create', 'farmers:edit', 'farmers:credit:manage', 'farmers:advances:request', 'cultures:manage',
    'orders:view', 'orders:manage', 'dayclose:submit',
    'harvests:view', 'harvests:create', 'harvests:update', 'harvests:submit', 'harvests:assign',
    'buyer_payments:view', 'buyer_payments:create',
    'buyers:view',
    'finance:ledger:view', 'attendance:view',
  ],
  billing_staff: [
    'products:view',
    'sales:view', 'sales:create', 'sales:return:request',
    'farmers:view', 'farmers:create', 'farmers:credit:manage', 'farmers:advances:request', 'cultures:manage',
    'orders:view', 'dayclose:submit',
    'harvests:view',
    'buyer_payments:view', 'buyer_payments:create',
    'buyers:view',
    'finance:ledger:view',
  ],
  stock_staff: [
    'products:view',
    'purchases:view',
    'purchases:receive',
    'purchases:logistics:manage',
    'dayclose:submit',
    'harvests:view',
    'orders:view',
    'buyers:view',
  ],
  support_admin: ['farmers:view', 'buyers:view', 'orders:view'],
  hr_admin: ['staff:manage', 'attendance:view', 'attendance:manage'],
  technical_admin: ['audit:view'],
};

export function getCanonicalStagingRoleDefinitions() {
  return [
    {
      name: 'Owner',
      roleKey: 'owner',
      description: 'Shop Owner with full financial, approval, pricing, RBAC, and ERP authority',
      permissions: CANONICAL_DEFAULT_ROLE_PERMISSIONS.owner,
      isSystem: true,
      isActive: true,
    },
    {
      name: 'Super Admin',
      roleKey: 'super_admin',
      description: 'System Super Admin with full administrative and Shop ERP permissions',
      permissions: CANONICAL_DEFAULT_ROLE_PERMISSIONS.super_admin,
      isSystem: true,
      isActive: true,
    },
    {
      name: 'Shop Admin',
      roleKey: 'shop_admin',
      description: 'Shop administrator across catalog, sales, inventory, and operations (excludes roles:manage)',
      permissions: CANONICAL_DEFAULT_ROLE_PERMISSIONS.shop_admin,
      isSystem: true,
      isActive: true,
    },
    {
      name: 'Finance Admin / Accountant',
      roleKey: 'finance_admin',
      description: 'Financial oversight: purchase rates, supplier ledger, profit reports, approvals',
      permissions: CANONICAL_DEFAULT_ROLE_PERMISSIONS.finance_admin,
      isSystem: true,
      isActive: true,
    },
    {
      name: 'Inventory Admin',
      roleKey: 'inventory_admin',
      description: 'Catalog, purchase order lifecycle, stock inward, dayclose & harvest review',
      permissions: CANONICAL_DEFAULT_ROLE_PERMISSIONS.inventory_admin,
      isSystem: true,
      isActive: true,
    },
    {
      name: 'Sales Admin',
      roleKey: 'sales_admin',
      description: 'Sales billing, discount overrides, farmer credit, cultures, WhatsApp alerts',
      permissions: CANONICAL_DEFAULT_ROLE_PERMISSIONS.sales_admin,
      isSystem: true,
      isActive: true,
    },
    {
      name: 'Operations Admin',
      roleKey: 'operations_admin',
      description: 'Daily shop operations, billing, inward, staff management, approvals (no profit/rates)',
      permissions: CANONICAL_DEFAULT_ROLE_PERMISSIONS.operations_admin,
      isSystem: true,
      isActive: true,
    },
    {
      name: 'Support Admin',
      roleKey: 'support_admin',
      description: 'Read-only farmer and order lookup support role',
      permissions: CANONICAL_DEFAULT_ROLE_PERMISSIONS.support_admin,
      isSystem: true,
      isActive: true,
    },
    {
      name: 'HR Admin',
      roleKey: 'hr_admin',
      description: 'Staff lifecycle management without access to financial or sales ledgers',
      permissions: CANONICAL_DEFAULT_ROLE_PERMISSIONS.hr_admin,
      isSystem: true,
      isActive: true,
    },
    {
      name: 'Technical Admin',
      roleKey: 'technical_admin',
      description: 'Audit log inspection and technical observability',
      permissions: CANONICAL_DEFAULT_ROLE_PERMISSIONS.technical_admin,
      isSystem: true,
      isActive: true,
    },
    {
      name: 'Shop Manager',
      roleKey: 'shop_manager',
      description: 'Shop-floor supervisor (no confidential purchase rates, supplier GSTIN, or business profit)',
      permissions: CANONICAL_DEFAULT_ROLE_PERMISSIONS.shop_manager,
      isSystem: true,
      isActive: true,
    },
    {
      name: 'Billing Staff / Cashier',
      roleKey: 'billing_staff',
      description: 'POS billing, customer registration, credit collection, culture lookup, dayclose submit',
      permissions: CANONICAL_DEFAULT_ROLE_PERMISSIONS.billing_staff,
      isSystem: true,
      isActive: true,
    },
    {
      name: 'Stock Staff / Warehouse',
      roleKey: 'stock_staff',
      description: 'Blind stock inward receiving, PO goods receipt quantities, dayclose physical count submit',
      permissions: CANONICAL_DEFAULT_ROLE_PERMISSIONS.stock_staff,
      isSystem: true,
      isActive: true,
    },
  ];
}

export function planRoleSeedDiff(existingRoles = [], definitions = getCanonicalStagingRoleDefinitions()) {
  const existingByKey = new Map(existingRoles.map((r) => [r.roleKey, r]));
  const toInsert = [];
  const toSyncPermissions = [];
  const unchanged = [];

  for (const def of definitions) {
    const existing = existingByKey.get(def.roleKey);
    if (!existing) {
      toInsert.push(def.roleKey);
      continue;
    }

    const existingSet = new Set(existing.permissions || []);
    const desiredSet = new Set(def.permissions || []);
    const missingInExisting = def.permissions.filter((p) => !existingSet.has(p));
    const extraInExisting = (existing.permissions || []).filter((p) => !desiredSet.has(p));

    if (missingInExisting.length > 0 || extraInExisting.length > 0 || existing.isActive !== true) {
      toSyncPermissions.push({
        roleKey: def.roleKey,
        missingInExisting,
        extraInExisting,
      });
    } else {
      unchanged.push(def.roleKey);
    }
  }

  return {
    totalCanonicalRoles: definitions.length,
    existingCount: existingRoles.length,
    toInsertCount: toInsert.length,
    toInsert,
    toSyncCount: toSyncPermissions.length,
    toSyncPermissions,
    unchangedCount: unchanged.length,
    unchanged,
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
  const confirmSeed = getArgValue('--confirm-staging-seed') === 'YES';
  const outPath = getArgValue('--out');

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

    const col = db.collection('shoproles');
    const existingRoles = await col.find({}).toArray();
    const definitions = getCanonicalStagingRoleDefinitions();
    const plan = planRoleSeedDiff(existingRoles, definitions);

    const output = {
      mode: executeFlag ? 'EXECUTE' : 'DRY_RUN',
      executed: false,
      database: db.databaseName,
      collection: 'shoproles',
      plan,
      bulkWriteResult: null,
    };

    if (executeFlag) {
      if (!confirmSeed) {
        throw new Error('Explicit confirmation required: pass --confirm-staging-seed YES');
      }
      const now = new Date();
      const ops = definitions.map((def) => ({
        updateOne: {
          filter: { roleKey: def.roleKey },
          update: {
            $set: {
              name: def.name,
              description: def.description,
              permissions: def.permissions,
              isSystem: def.isSystem,
              isActive: def.isActive,
              updatedAt: now,
            },
            $setOnInsert: {
              roleKey: def.roleKey,
              createdAt: now,
            },
          },
          upsert: true,
        },
      }));

      const res = await col.bulkWrite(ops, { ordered: true });
      output.executed = true;
      output.bulkWriteResult = {
        upsertedCount: res.upsertedCount,
        modifiedCount: res.modifiedCount,
        matchedCount: res.matchedCount,
      };
    }

    const json = JSON.stringify(output, null, 2);
    if (outPath) {
      const resolved = path.resolve(outPath);
      fs.writeFileSync(resolved, json, 'utf8');
      console.log(`Staging role-seed report written to ${resolved}`);
    } else {
      console.log(json);
    }
  } finally {
    await conn.close();
  }
}

const isMainModule =
  process.argv[1] &&
  import.meta.url.endsWith(path.basename(process.argv[1]).replace(/\\/g, '/'));

if (isMainModule) {
  runCli().catch((err) => {
    console.error('[seed-shop-roles-staging]', err?.message || err);
    process.exit(1);
  });
}
