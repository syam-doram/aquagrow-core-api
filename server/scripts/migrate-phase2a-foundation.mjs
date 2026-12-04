/**
 * Additive Phase 2A Database Migration & Rollback Utility (`aquagrow_staging`)
 * ─────────────────────────────────────────────────────────────────────────────
 * Default (`--dry-run`): non-mutating scan computing exact additive paise mirrors,
 * normalized phones, and missing indexes across `aquagrow_staging`.
 *
 * Execute (`--execute --confirm-phase2a-migrate YES [--snapshot-out <file>]`):
 *   1. Captures pre-migration JSON snapshot with SHA-256 digest of touched docs.
 *   2. Adds additive `*Paise` / `normalizedPhone` / `creditStatus` fields ONLY where missing
 *      (NEVER overwrites existing non-zero balances or fabricates stock/batches/prices).
 *   3. Syncs additive MongoDB indexes defined on Phase 2A models WITHOUT dropping legacy indexes.
 *
 * Rollback (`--rollback --snapshot <file> --confirm-rollback YES`):
 *   Restores pre-migration fields on modified docs using the SHA-256-verified snapshot.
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

function toPaise(rupees) {
  const raw = typeof rupees === 'string' ? rupees.trim() : Number(rupees).toString();
  const neg = raw.startsWith('-');
  const clean = raw.replace(/^[+-]/, '');
  const [intPart = '0', fracPart = ''] = clean.split('.');
  const cleanFrac = fracPart.replace(/0+$/, '');
  const digits = BigInt(`${intPart}${cleanFrac}` || '0');
  const signed = neg ? -digits : digits;
  if (cleanFrac.length <= 2) {
    return Number(signed * (10n ** BigInt(2 - cleanFrac.length)));
  }
  const div = 10n ** BigInt(cleanFrac.length - 2);
  const abs = signed < 0n ? -signed : signed;
  const q = abs / div;
  const r = abs % div;
  const rounded = r * 2n >= div ? q + 1n : q;
  return Number(signed < 0n ? -rounded : rounded);
}

function normalizePhoneNumber(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return digits;
}

export function planPhase2aDocumentPatches(snapshotData) {
  const productPatches = [];
  for (const p of snapshotData.products || []) {
    const set = {};
    if (p.tenantId === undefined) set.tenantId = 'shop';
    if (p.mrp != null && p.mrpPaise === undefined) set.mrpPaise = toPaise(p.mrp);
    if (p.approvedSellingRate != null && p.approvedSellingRatePaise === undefined) {
      set.approvedSellingRatePaise = toPaise(p.approvedSellingRate);
    }
    if (p.purchaseRate != null && p.purchaseRatePaise === undefined) {
      set.purchaseRatePaise = toPaise(p.purchaseRate);
    }
    if (p.landedCostPerUnit != null && p.landedCostPerUnitPaise === undefined) {
      set.landedCostPerUnitPaise = toPaise(p.landedCostPerUnit);
    }
    if (p.totalPurchaseCost != null && p.totalPurchaseCostPaise === undefined) {
      set.totalPurchaseCostPaise = toPaise(p.totalPurchaseCost);
    }
    if (Object.keys(set).length > 0) {
      productPatches.push({ _id: p._id, $set: set });
    }
  }

  const farmerPatches = [];
  for (const f of snapshotData.shopfarmers || []) {
    const set = {};
    if (f.tenantId === undefined) set.tenantId = 'shop';
    const norm = normalizePhoneNumber(f.phoneNumber || '');
    if (norm && f.normalizedPhone !== norm) set.normalizedPhone = norm;
    if (f.totalCreditPaise === undefined) set.totalCreditPaise = toPaise(f.totalCredit ?? 0);
    if (f.creditLimitPaise === undefined) set.creditLimitPaise = toPaise(f.creditLimit ?? 0);
    if (f.creditStatus === undefined) set.creditStatus = 'none';
    if (f.creditApproval === undefined) {
      set.creditApproval = {
        status: 'not_requested',
        requestedLimitPaise: 0,
        approvedLimitPaise: 0,
      };
    }
    if (Object.keys(set).length > 0) {
      farmerPatches.push({ _id: f._id, $set: set });
    }
  }

  const supplierPatches = [];
  for (const s of snapshotData.suppliers || []) {
    const set = {};
    if (s.tenantId === undefined) set.tenantId = 'shop';
    if (s.creditLimitPaise === undefined) set.creditLimitPaise = 0;
    if (s.outstandingPayablePaise === undefined) set.outstandingPayablePaise = 0;
    if (Object.keys(set).length > 0) {
      supplierPatches.push({ _id: s._id, $set: set });
    }
  }

  const invoicePatches = [];
  for (const inv of snapshotData.invoices || []) {
    const set = {};
    if (inv.tenantId === undefined) set.tenantId = 'shop';
    if (inv.totalAmount != null && inv.totalAmountPaise === undefined) {
      set.totalAmountPaise = toPaise(inv.totalAmount);
    }
    if (inv.paidAmount != null && inv.paidAmountPaise === undefined) {
      set.paidAmountPaise = toPaise(inv.paidAmount);
    }
    if (Object.keys(set).length > 0) {
      invoicePatches.push({ _id: inv._id, $set: set });
    }
  }

  const batchPatches = [];
  return {
    productPatchCount: productPatches.length,
    farmerPatchCount: farmerPatches.length,
    supplierPatchCount: supplierPatches.length,
    invoicePatchCount: invoicePatches.length,
    productPatches,
    farmerPatches,
    supplierPatches,
    invoicePatches,
    batchPatches,
  };
}

export const PHASE2A_ADDITIVE_INDEX_SPECS = [
  { collection: 'companymasters', key: { code: 1 }, options: { name: 'code_1', unique: true, sparse: true, background: true } },
  { collection: 'companymasters', key: { tenantId: 1, recordType: 1, isActive: 1 }, options: { name: 'tenantId_1_recordType_1_isActive_1', background: true } },
  { collection: 'shoproles', key: { roleKey: 1 }, options: { name: 'roleKey_1', unique: true, background: true } },
  { collection: 'shoproles', key: { name: 1 }, options: { name: 'name_1', unique: true, background: true } },
  { collection: 'sequencecounters', key: { tenantId: 1, sequenceKey: 1 }, options: { name: 'tenantId_1_sequenceKey_1', unique: true, background: true } },
  { collection: 'shopfarmers', key: { normalizedPhone: 1 }, options: { name: 'normalizedPhone_1', sparse: true, background: true } },
  { collection: 'shopfarmers', key: { tenantId: 1, isActive: 1, name: 1 }, options: { name: 'tenantId_1_isActive_1_name_1', background: true } },
  { collection: 'shopfarmers', key: { creditStatus: 1, totalCreditPaise: -1 }, options: { name: 'creditStatus_1_totalCreditPaise_-1', background: true } },
  { collection: 'products', key: { tenantId: 1, isActive: 1, category: 1, name: 1 }, options: { name: 'tenantId_1_isActive_1_category_1_name_1', background: true } },
  { collection: 'batches', key: { productId: 1, batchNumber: 1 }, options: { name: 'productId_1_batchNumber_1', unique: true, background: true } },
  { collection: 'batches', key: { productId: 1, status: 1, availableQuantity: 1, expiryDate: 1, createdAt: 1 }, options: { name: 'fefo_lookup_idx', background: true } },
  { collection: 'batches', key: { expiryDate: 1, status: 1 }, options: { name: 'expiryDate_1_status_1', background: true } },
  { collection: 'suppliers', key: { code: 1 }, options: { name: 'code_1', unique: true, sparse: true, background: true } },
  { collection: 'suppliers', key: { gstin: 1 }, options: { name: 'gstin_1', sparse: true, background: true } },
  { collection: 'supplierpayments', key: { paymentNumber: 1 }, options: { name: 'paymentNumber_1', unique: true, sparse: true, background: true } },
  { collection: 'supplierpayments', key: { idempotencyKey: 1 }, options: { name: 'idempotencyKey_1', unique: true, sparse: true, background: true } },
  { collection: 'invoices', key: { invoiceNumber: 1 }, options: { name: 'invoiceNumber_1', unique: true, sparse: true, background: true } },
  { collection: 'invoices', key: { idempotencyKey: 1 }, options: { name: 'idempotencyKey_1', unique: true, sparse: true, background: true } },
  { collection: 'invoices', key: { farmerId: 1, createdAt: -1 }, options: { name: 'farmerId_1_createdAt_-1', background: true } },
  { collection: 'payments', key: { paymentNumber: 1 }, options: { name: 'paymentNumber_1', unique: true, sparse: true, background: true } },
  { collection: 'payments', key: { idempotencyKey: 1 }, options: { name: 'idempotencyKey_1', unique: true, sparse: true, background: true } },
  { collection: 'ledgerentries', key: { farmerId: 1, entryDate: 1, createdAt: 1 }, options: { name: 'farmerId_1_entryDate_1_createdAt_1', background: true } },
  { collection: 'ledgerentries', key: { idempotencyKey: 1 }, options: { name: 'idempotencyKey_1', unique: true, sparse: true, background: true } },
  { collection: 'salereturns', key: { returnNumber: 1 }, options: { name: 'returnNumber_1', unique: true, sparse: true, background: true } },
  { collection: 'salereturns', key: { idempotencyKey: 1 }, options: { name: 'idempotencyKey_1', unique: true, sparse: true, background: true } },
  { collection: 'shoperporders', key: { orderId: 1 }, options: { name: 'orderId_1', unique: true, background: true } },
  { collection: 'shoperporders', key: { idempotencyKey: 1 }, options: { name: 'idempotencyKey_1', unique: true, sparse: true, background: true } },
  { collection: 'harvestsettlements', key: { settlementNumber: 1 }, options: { name: 'settlementNumber_1', unique: true, sparse: true, background: true } },
  { collection: 'harvestsettlements', key: { idempotencyKey: 1 }, options: { name: 'idempotencyKey_1', unique: true, sparse: true, background: true } },
  { collection: 'stockmovements', key: { productId: 1, createdAt: -1 }, options: { name: 'productId_1_createdAt_-1', background: true } },
  { collection: 'stockmovements', key: { idempotencyKey: 1 }, options: { name: 'idempotencyKey_1', unique: true, sparse: true, background: true } },
];

export async function planMissingAdditiveIndexes(db) {
  const existingCols = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const existingKeysByCol = new Map();
  const toCreate = [];

  for (const spec of PHASE2A_ADDITIVE_INDEX_SPECS) {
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
      toCreate.push(spec);
      existingKeysByCol.get(spec.collection).add(keyJson);
    }
  }
  return toCreate;
}

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return null;
  return process.argv[idx + 1];
}

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

async function runCli() {
  if (process.env.NODE_ENV !== 'test' && !process.env.STAGING_MONGODB_URI) {
    await import('dotenv/config');
  }

  const executeFlag = process.argv.includes('--execute');
  const rollbackFlag = process.argv.includes('--rollback');
  const confirmExecute = getArgValue('--confirm-phase2a-migrate') === 'YES';
  const confirmRollback = getArgValue('--confirm-rollback') === 'YES';
  const snapshotIn = getArgValue('--snapshot');
  const snapshotOut = getArgValue('--snapshot-out');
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

    if (rollbackFlag) {
      if (!confirmRollback || !snapshotIn) {
        throw new Error('Rollback requires --snapshot <path> and --confirm-rollback YES');
      }
      const raw = fs.readFileSync(path.resolve(snapshotIn), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed.sha256 && sha256(JSON.stringify(parsed.collections)) !== parsed.sha256) {
        throw new Error('Snapshot SHA-256 verification failed');
      }
      const restoredCounts = {};
      for (const [colName, docs] of Object.entries(parsed.collections || {})) {
        const col = db.collection(colName);
        let count = 0;
        for (const doc of docs) {
          await col.replaceOne({ _id: new mongoose.Types.ObjectId(String(doc._id)) }, { ...doc, _id: new mongoose.Types.ObjectId(String(doc._id)) });
          count++;
        }
        restoredCounts[colName] = count;
      }
      console.log(JSON.stringify({ mode: 'ROLLBACK', restoredCounts }, null, 2));
      return;
    }

    const [products, shopfarmers, suppliers, invoices] = await Promise.all([
      db.collection('products').find({}).toArray(),
      db.collection('shopfarmers').find({}).toArray(),
      db.collection('suppliers').find({}).toArray(),
      db.collection('invoices').find({}).toArray(),
    ]);

    const snapshotPayload = { products, shopfarmers, suppliers, invoices };
    const plan = planPhase2aDocumentPatches(snapshotPayload);
    const missingIndexes = await planMissingAdditiveIndexes(db);

    const output = {
      generatedAt: new Date().toISOString(),
      database: db.databaseName,
      mode: executeFlag ? 'EXECUTE' : 'DRY_RUN',
      executed: false,
      summary: {
        productPatchCount: plan.productPatchCount,
        farmerPatchCount: plan.farmerPatchCount,
        supplierPatchCount: plan.supplierPatchCount,
        invoicePatchCount: plan.invoicePatchCount,
        missingAdditiveIndexCount: missingIndexes.length,
      },
      plannedAdditiveIndexes: missingIndexes.map((i) => ({ collection: i.collection, key: i.key, name: i.options.name })),
      samplePatches: {
        products: plan.productPatches.slice(0, 5),
        shopfarmers: plan.farmerPatches.slice(0, 5),
        suppliers: plan.supplierPatches.slice(0, 5),
      },
    };

    if (executeFlag) {
      if (!confirmExecute) {
        throw new Error('Explicit confirmation required: pass --confirm-phase2a-migrate YES');
      }

      const collectionsJson = JSON.stringify(snapshotPayload);
      const snapshotBundle = {
        capturedAt: new Date().toISOString(),
        database: db.databaseName,
        sha256: sha256(collectionsJson),
        collections: snapshotPayload,
      };
      if (snapshotOut) {
        fs.writeFileSync(path.resolve(snapshotOut), JSON.stringify(snapshotBundle, null, 2), 'utf8');
      }

      const applySetPatches = async (colName, patches) => {
        if (!patches.length) return 0;
        const ops = patches.map((p) => ({
          updateOne: { filter: { _id: p._id }, update: { $set: p.$set } },
        }));
        const res = await db.collection(colName).bulkWrite(ops, { ordered: true });
        return res.modifiedCount;
      };

      const createdIndexes = [];
      for (const spec of missingIndexes) {
        await db.collection(spec.collection).createIndex(spec.key, spec.options);
        createdIndexes.push(`${spec.collection}.${spec.options.name}`);
      }

      output.applied = {
        products: await applySetPatches('products', plan.productPatches),
        shopfarmers: await applySetPatches('shopfarmers', plan.farmerPatches),
        suppliers: await applySetPatches('suppliers', plan.supplierPatches),
        invoices: await applySetPatches('invoices', plan.invoicePatches),
        createdAdditiveIndexesCount: createdIndexes.length,
        createdAdditiveIndexes: createdIndexes,
      };
      output.executed = true;
    }

    const json = JSON.stringify(output, null, 2);
    if (outPath) {
      fs.writeFileSync(path.resolve(outPath), json, 'utf8');
      console.log(`Phase 2A migration report written to ${path.resolve(outPath)}`);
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
    console.error('[migrate-phase2a-foundation]', err?.message || err);
    process.exit(1);
  });
}
