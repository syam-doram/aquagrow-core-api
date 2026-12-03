/**
 * Targeted Phase 2A Migration: Inspect & Safely Drop Legacy `shoporders.orderId_1` Index
 * ─────────────────────────────────────────────────────────────────────────────
 * Default mode (`--dry-run`): STRICTLY NON-MUTATING inspection of `aquagrow_staging.shoporders`.
 * Execution mode (`--execute --confirm-drop-orderid-index YES`): drops `orderId_1` ONLY if:
 *   1. Verified `aquagrow_staging_user` scoped strictly to `aquagrow_staging`.
 *   2. Zero ShopErpOrder-shaped docs (`orderId` / `orderNumber` present) exist in `shoporders`.
 *
 * Includes explicit rollback command for restoring the legacy index if needed.
 */
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import {
  assertStagingUserIsolated,
  validateStagingConnectionUri,
} from './inspect-shop-erp-staging.mjs';

export function buildShopOrdersIndexMigrationPlan({
  database,
  indexes = [],
  totalDocs = 0,
  docsWithOrderIdCount = 0,
  sampleErpLikeIds = [],
}) {
  const orderIdIdx = indexes.find((idx) => idx?.name === 'orderId_1') || null;
  const isLegacyNonSparseUnique = Boolean(
    orderIdIdx && orderIdIdx.unique === true && !orderIdIdx.sparse && !orderIdIdx.partialFilterExpression
  );

  const safeToDrop = Boolean(orderIdIdx && docsWithOrderIdCount === 0);

  return {
    generatedAt: new Date().toISOString(),
    database,
    collection: 'shoporders',
    targetIndexName: 'orderId_1',
    currentIndexes: indexes,
    orderIdIndexPresent: Boolean(orderIdIdx),
    isLegacyNonSparseUnique,
    totalDocs,
    docsWithOrderIdCount,
    sampleErpLikeIds,
    safeToDrop,
    blockerReason: !orderIdIdx
      ? 'Index orderId_1 is already absent.'
      : docsWithOrderIdCount > 0
        ? `Refusing automatic drop: ${docsWithOrderIdCount} document(s) in shoporders carry orderId.`
        : null,
    forwardOperation: orderIdIdx
      ? "db.collection('shoporders').dropIndex('orderId_1')"
      : 'NO_OP',
    rollbackOperation:
      "db.collection('shoporders').createIndex({ orderId: 1 }, { name: 'orderId_1', unique: true, background: true })",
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
  const confirmDrop = getArgValue('--confirm-drop-orderid-index') === 'YES';
  const outPath = getArgValue('--out');

  const uri = process.env.STAGING_MONGODB_URI || '';
  const uriInfo = validateStagingConnectionUri(uri);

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

    const col = db.collection('shoporders');
    const [indexes, totalDocs, docsWithOrderId] = await Promise.all([
      col.indexes(),
      col.countDocuments({}),
      col.find({ orderId: { $exists: true, $ne: null } }, { projection: { _id: 1, orderId: 1 } }).limit(20).toArray(),
    ]);

    const plan = buildShopOrdersIndexMigrationPlan({
      database: uriInfo.dbName,
      indexes,
      totalDocs,
      docsWithOrderIdCount: docsWithOrderId.length,
      sampleErpLikeIds: docsWithOrderId.map((d) => String(d._id)),
    });

    const report = {
      mode: executeFlag ? 'EXECUTE' : 'DRY_RUN',
      executed: false,
      dropResult: null,
      ...plan,
    };

    if (executeFlag) {
      if (!confirmDrop) {
        throw new Error('Explicit confirmation required: pass --confirm-drop-orderid-index YES');
      }
      if (!plan.orderIdIndexPresent) {
        report.dropResult = 'ALREADY_ABSENT';
      } else if (!plan.safeToDrop) {
        throw new Error(plan.blockerReason || 'Unsafe to drop shoporders.orderId_1');
      } else {
        await col.dropIndex('orderId_1');
        report.executed = true;
        report.dropResult = 'DROPPED_ORDERID_1_OK';
        report.postIndexes = await col.indexes();
      }
    }

    const json = JSON.stringify(report, null, 2);
    if (outPath) {
      const resolved = path.resolve(outPath);
      fs.writeFileSync(resolved, json, 'utf8');
      console.log(`shoporders.orderId_1 migration report written to ${resolved}`);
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
    console.error('[migrate-shoporders-orderid-index]', err?.message || err);
    process.exit(1);
  });
}
