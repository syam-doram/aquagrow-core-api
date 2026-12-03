/**
 * Non-Mutating Phase 2B Index & Collection Plan Utility (`aquagrow_staging`)
 * ───────────────────────────────────────────────────────────────────────────
 * Default (`--dry-run`): non-mutating scan verifying new Phase 2B collections
 * (`companydeals`, `consignmentsettlements`, `supplierreturns`) and additive indexes
 * WITHOUT creating or modifying any indexes/documents without owner approval.
 *
 * Usage (Dry-Run ONLY unless explicit owner approval + confirmation flag):
 *   node scripts/migrate-phase2b-indexes.mjs --dry-run
 */
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import {
  assertStagingUserIsolated,
  validateStagingConnectionUri,
} from './inspect-shop-erp-staging.mjs';

export const PHASE2B_NEW_COLLECTIONS = [
  'companydeals',
  'consignmentsettlements',
  'supplierreturns',
];

export const PHASE2B_ADDITIVE_INDEX_SPECS = [
  // New collection: companydeals
  { collection: 'companydeals', key: { code: 1 }, options: { name: 'code_1', unique: true, sparse: true, background: true } },
  { collection: 'companydeals', key: { tenantId: 1, status: 1, dealType: 1 }, options: { name: 'tenantId_1_status_1_dealType_1', background: true } },
  { collection: 'companydeals', key: { supplierId: 1, status: 1 }, options: { name: 'supplierId_1_status_1', background: true } },
  { collection: 'companydeals', key: { companyId: 1 }, options: { name: 'companyId_1', background: true } },

  // New collection: consignmentsettlements
  { collection: 'consignmentsettlements', key: { settlementNumber: 1 }, options: { name: 'settlementNumber_1', unique: true, background: true } },
  { collection: 'consignmentsettlements', key: { supplierId: 1, settlementDate: -1 }, options: { name: 'supplierId_1_settlementDate_-1', background: true } },
  { collection: 'consignmentsettlements', key: { idempotencyKey: 1 }, options: { name: 'idempotencyKey_1', unique: true, sparse: true, background: true } },

  // New collection: supplierreturns
  { collection: 'supplierreturns', key: { returnNumber: 1 }, options: { name: 'returnNumber_1', unique: true, background: true } },
  { collection: 'supplierreturns', key: { supplierId: 1, createdAt: -1 }, options: { name: 'supplierId_1_createdAt_-1', background: true } },
  { collection: 'supplierreturns', key: { idempotencyKey: 1 }, options: { name: 'idempotencyKey_1', unique: true, sparse: true, background: true } },
  { collection: 'supplierreturns', key: { status: 1 }, options: { name: 'status_1', background: true } },

  // Additive indexes on existing collections for Phase 2B queries
  { collection: 'batches', key: { productId: 1, ownershipType: 1, status: 1, availableQuantity: 1 }, options: { name: 'product_ownership_status_avail_idx', background: true } },
  { collection: 'purchaseorders', key: { poNumber: 1 }, options: { name: 'poNumber_1', unique: true, sparse: true, background: true } },
  { collection: 'purchaseorders', key: { tenantId: 1, status: 1, createdAt: -1 }, options: { name: 'tenantId_1_status_1_createdAt_-1', background: true } },
  { collection: 'purchaseorders', key: { supplierId: 1, status: 1 }, options: { name: 'supplierId_1_status_1', background: true } },
  { collection: 'goodsreceipts', key: { receiptNumber: 1 }, options: { name: 'receiptNumber_1', unique: true, sparse: true, background: true } },
  { collection: 'goodsreceipts', key: { purchaseOrderId: 1, createdAt: -1 }, options: { name: 'purchaseOrderId_1_createdAt_-1', background: true } },
  { collection: 'goodsreceipts', key: { idempotencyKey: 1 }, options: { name: 'idempotencyKey_1', unique: true, sparse: true, background: true } },
  { collection: 'purchaseexpenses', key: { purchaseOrderId: 1, createdAt: -1 }, options: { name: 'purchaseOrderId_1_createdAt_-1', background: true } },
];

export async function planPhase2bSchemaAndIndexes(db) {
  const existingCols = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const missingCollections = PHASE2B_NEW_COLLECTIONS.filter((c) => !existingCols.has(c));

  const existingKeysByCol = new Map();
  const missingIndexes = [];

  for (const spec of PHASE2B_ADDITIVE_INDEX_SPECS) {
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

  return {
    existingCollectionsCount: existingCols.size,
    missingCollections,
    missingIndexes,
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
  const confirmExecute = getArgValue('--confirm-phase2b-indexes') === 'YES';
  const outPath = getArgValue('--out');

  if (executeFlag && !confirmExecute) {
    throw new Error('Explicit owner approval required: pass --confirm-phase2b-indexes YES to execute index creation.');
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

    const plan = await planPhase2bSchemaAndIndexes(db);
    const createdIndexes = [];

    if (executeFlag) {
      for (const spec of plan.missingIndexes) {
        await db.collection(spec.collection).createIndex(spec.key, spec.options);
        createdIndexes.push({ collection: spec.collection, name: spec.options.name, key: spec.key });
      }
    }

    const report = {
      generatedAt: new Date().toISOString(),
      database: db.databaseName,
      mode: executeFlag ? 'EXECUTE' : 'DRY_RUN',
      executed: executeFlag,
      missingCollectionsCount: plan.missingCollections.length,
      missingCollections: plan.missingCollections,
      missingAdditiveIndexCount: plan.missingIndexes.length,
      plannedAdditiveIndexes: plan.missingIndexes.map((s) => ({
        collection: s.collection,
        name: s.options.name,
        key: s.key,
        unique: Boolean(s.options.unique),
        sparse: Boolean(s.options.sparse),
      })),
      createdIndexesCount: createdIndexes.length,
      createdIndexes,
    };

    const json = JSON.stringify(report, null, 2);
    if (outPath) {
      const resolved = path.resolve(outPath);
      fs.writeFileSync(resolved, json, 'utf8');
      console.log(`Phase 2B index plan written to ${resolved}`);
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
    console.error('[migrate-phase2b-indexes]', err?.message || err);
    process.exit(1);
  });
}
