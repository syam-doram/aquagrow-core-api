/**
 * Non-Mutating Phase 2C Additive Index Plan (`aquagrow_staging`)
 * ───────────────────────────────────────────────────────────────────────────
 * Default (`--dry-run`): non-mutating scan checking additive Phase 2C indexes
 * (`shopfarmers.farmerCode_1`, `salereturns.creditNoteNumber_1`, `daycloses.status_1_dateKey_1`,
 * `invoices.customerType_1_createdAt_-1`) WITHOUT modifying DB until owner approves.
 */
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import {
  assertStagingUserIsolated,
  validateStagingConnectionUri,
} from './inspect-shop-erp-staging.mjs';

export const PHASE2C_ADDITIVE_INDEX_SPECS = [
  { collection: 'shopfarmers', key: { farmerCode: 1 }, options: { name: 'farmerCode_1', unique: true, sparse: true, background: true } },
  { collection: 'salereturns', key: { creditNoteNumber: 1 }, options: { name: 'creditNoteNumber_1', unique: true, sparse: true, background: true } },
  { collection: 'daycloses', key: { status: 1, dateKey: -1 }, options: { name: 'status_1_dateKey_-1', background: true } },
  { collection: 'invoices', key: { customerType: 1, createdAt: -1 }, options: { name: 'customerType_1_createdAt_-1', background: true } },
];

export async function planPhase2cAdditiveIndexes(db) {
  const existingCols = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const existingKeysByCol = new Map();
  const missingIndexes = [];

  for (const spec of PHASE2C_ADDITIVE_INDEX_SPECS) {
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
  const confirmExecute = getArgValue('--confirm-phase2c-indexes') === 'YES';
  const outPath = getArgValue('--out');

  if (executeFlag && !confirmExecute) {
    throw new Error('Explicit owner approval required: pass --confirm-phase2c-indexes YES to execute.');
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

    const plan = await planPhase2cAdditiveIndexes(db);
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
      console.log(`Phase 2C index plan written to ${resolved}`);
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
    console.error('[migrate-phase2c-indexes]', err?.message || err);
    process.exit(1);
  });
}
