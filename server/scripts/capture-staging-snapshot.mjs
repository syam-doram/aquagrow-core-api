/**
 * Pre/Post-Migration Snapshot Utility (`aquagrow_staging` ONLY)
 * ─────────────────────────────────────────────────────────────────────────────
 * Strictly non-mutating: captures collection counts, full index definitions,
 * and SHA-256 verified ERP collection documents to a local snapshot file.
 * Strips auth secret/password hashes before serialization.
 */
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import {
  assertStagingUserIsolated,
  validateStagingConnectionUri,
} from './inspect-shop-erp-staging.mjs';

const ERP_SNAPSHOT_COLLECTIONS = [
  'shoporders',
  'shoperporders',
  'shoproles',
  'companymasters',
  'products',
  'batches',
  'receipts',
  'purchaseorders',
  'goodsreceipts',
  'purchaseexpenses',
  'suppliers',
  'supplierpayments',
  'shopfarmers',
  'shopculturecycles',
  'invoices',
  'payments',
  'ledgerentries',
  'salereturns',
  'stockmovements',
  'harvestdrafts',
  'harvestsettlements',
  'daycloses',
  'sequencecounters',
  'auditlogs',
  'staffusers',
];

function redactSecrets(doc) {
  if (!doc || typeof doc !== 'object') return doc;
  const clone = { ...doc };
  if ('password' in clone) clone.password = '[REDACTED]';
  if ('refreshToken' in clone) clone.refreshToken = '[REDACTED]';
  return clone;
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

  const outPath = getArgValue('--out');
  if (!outPath) {
    throw new Error('Usage: node scripts/capture-staging-snapshot.mjs --out <snapshot-path.json>');
  }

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
    const isolation = assertStagingUserIsolated(statusDoc);

    const cols = await db.listCollections({}, { nameOnly: true }).toArray();
    const existingColNames = cols.map((c) => c.name).sort();

    const collectionMetadata = {};
    for (const colName of existingColNames) {
      const col = db.collection(colName);
      const [count, indexes] = await Promise.all([
        col.countDocuments({}),
        col.indexes(),
      ]);
      collectionMetadata[colName] = {
        count,
        indexes: indexes.map((idx) => ({
          name: idx.name,
          key: idx.key,
          unique: Boolean(idx.unique),
          sparse: Boolean(idx.sparse),
          background: idx.background,
          partialFilterExpression: idx.partialFilterExpression || null,
          expireAfterSeconds: idx.expireAfterSeconds ?? null,
        })),
      };
    }

    const erpDocuments = {};
    for (const colName of ERP_SNAPSHOT_COLLECTIONS) {
      if (!existingColNames.includes(colName)) continue;
      const docs = await db.collection(colName).find({}).sort({ _id: 1 }).toArray();
      erpDocuments[colName] = docs.map(redactSecrets);
    }

    const totalDocumentsAllCollections = Object.values(collectionMetadata).reduce((s, c) => s + c.count, 0);
    const payloadString = JSON.stringify({ collectionMetadata, erpDocuments });
    const sha256 = crypto.createHash('sha256').update(payloadString).digest('hex');

    const snapshot = {
      capturedAt: new Date().toISOString(),
      mode: 'NON_MUTATING_SNAPSHOT',
      database: uriInfo.dbName,
      isolation,
      totalCollections: existingColNames.length,
      totalDocumentsAllCollections,
      sha256,
      collectionMetadata,
      erpDocuments,
    };

    const resolved = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, JSON.stringify(snapshot, null, 2), 'utf8');
    console.log(
      JSON.stringify(
        {
          snapshotWrittenTo: resolved,
          database: snapshot.database,
          totalCollections: snapshot.totalCollections,
          totalDocumentsAllCollections: snapshot.totalDocumentsAllCollections,
          sha256: snapshot.sha256,
        },
        null,
        2
      )
    );
  } finally {
    await conn.close();
  }
}

const isMainModule =
  process.argv[1] &&
  import.meta.url.endsWith(path.basename(process.argv[1]).replace(/\\/g, '/'));

if (isMainModule) {
  runCli().catch((err) => {
    console.error('[capture-staging-snapshot]', err?.message || err);
    process.exit(1);
  });
}
