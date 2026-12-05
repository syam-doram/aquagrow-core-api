/**
 * Non-Mutating Phase 4B Additive Index Plan (`aquagrow_staging`)
 * ───────────────────────────────────────────────────────────────────────────
 * Default (`--dry-run`): non-mutating scan checking additive Phase 4B indexes
 * (`supplierpurchaseinvoices.supplierId_1_normalizedInvoiceNumber_1`,
 *  `supplierpurchaseinvoices.purchaseOrderId_1_createdAt_-1`,
 *  `supplierpurchaseinvoices.reviewStatus_1_createdAt_-1`,
 *  `purchaseorders.supplierId_1_status_1_orderDate_-1`)
 * WITHOUT modifying DB until explicit Owner approval.
 */
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import {
  assertStagingUserIsolated,
  validateStagingConnectionUri,
} from './inspect-shop-erp-staging.mjs';

export const PHASE4B_ADDITIVE_INDEX_SPECS = [
  {
    collection: 'supplierpurchaseinvoices',
    key: { supplierId: 1, normalizedInvoiceNumber: 1 },
    options: {
      name: 'supplierId_1_normalizedInvoiceNumber_1',
      unique: true,
      partialFilterExpression: {
        reviewStatus: { $in: ['PENDING_REVIEW', 'DISCREPANCY_REVIEW', 'RESOLVED_READY_TO_POST', 'GRN_POSTED'] },
      },
      background: true,
    },
  },
  {
    collection: 'supplierpurchaseinvoices',
    key: { purchaseOrderId: 1, createdAt: -1 },
    options: { name: 'purchaseOrderId_1_createdAt_-1', background: true },
  },
  {
    collection: 'supplierpurchaseinvoices',
    key: { reviewStatus: 1, createdAt: -1 },
    options: { name: 'reviewStatus_1_createdAt_-1', background: true },
  },
  {
    collection: 'purchaseorders',
    key: { supplierId: 1, status: 1, orderDate: -1 },
    options: { name: 'supplierId_1_status_1_orderDate_-1', background: true },
  },
];

export async function planPhase4bAdditiveIndexes(db) {
  const existingCols = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const existingKeysByCol = new Map();
  const missingIndexes = [];

  for (const spec of PHASE4B_ADDITIVE_INDEX_SPECS) {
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
  return { missingIndexes };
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
  const confirmExecute = getArgValue('--confirm-phase4b-indexes') === 'YES';
  const outPath = getArgValue('--out');

  if (executeFlag && !confirmExecute) {
    throw new Error('Explicit owner approval required: pass --confirm-phase4b-indexes YES to execute.');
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

    const plan = await planPhase4bAdditiveIndexes(db);
    const createdIndexes = [];

    if (executeFlag && confirmExecute) {
      for (const spec of plan.missingIndexes) {
        const colExists = (await db.listCollections({ name: spec.collection }, { nameOnly: true }).toArray()).length > 0;
        if (!colExists) {
          await db.createCollection(spec.collection);
        }
        await db.collection(spec.collection).createIndex(spec.key, spec.options);
        createdIndexes.push(`${spec.collection}.${spec.options.name}`);
      }
    }

    const report = {
      mode: executeFlag ? 'execute' : 'dry-run',
      database: db.databaseName,
      totalProposedIndexes: PHASE4B_ADDITIVE_INDEX_SPECS.length,
      missingIndexes: plan.missingIndexes.map((m) => `${m.collection}.${m.options.name}`),
      createdIndexes,
      specs: PHASE4B_ADDITIVE_INDEX_SPECS,
      timestamp: new Date().toISOString(),
    };

    if (outPath) {
      fs.writeFileSync(path.resolve(outPath), JSON.stringify(report, null, 2), 'utf-8');
    }

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await conn.close();
  }
}

const isMain =
  process.argv[1] &&
  import.meta.url.endsWith(path.basename(process.argv[1]).replace(/\\/g, '/'));
if (isMain) {
  runCli().catch((err) => {
    console.error('[migrate-phase4b-indexes] Failed:', err.message);
    process.exit(1);
  });
}
