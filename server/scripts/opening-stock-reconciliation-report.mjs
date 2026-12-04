/**
 * Read-Only Opening Stock & Catalog Completeness Audit (`aquagrow_staging`)
 * ─────────────────────────────────────────────────────────────────────────────
 * Strictly non-mutating: NEVER invents or writes stock quantities, purchase prices,
 * selling rates, expiry dates, or batch numbers.
 */
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import {
  assertStagingUserIsolated,
  validateStagingConnectionUri,
} from './inspect-shop-erp-staging.mjs';

export function analyzeProductCatalogReadiness(products = [], batches = []) {
  const batchesByProduct = new Map();
  for (const b of batches) {
    const pid = String(b.productId);
    if (!batchesByProduct.has(pid)) batchesByProduct.set(pid, []);
    batchesByProduct.get(pid).push(b);
  }

  const companyCaseVariants = new Map();
  for (const p of products) {
    const raw = String(p.company || '').trim();
    const key = raw.toLowerCase();
    if (!companyCaseVariants.has(key)) companyCaseVariants.set(key, new Set());
    companyCaseVariants.get(key).add(raw);
  }

  const inconsistentCompanyNames = [];
  for (const [, variants] of companyCaseVariants.entries()) {
    if (variants.size > 1) inconsistentCompanyNames.push([...variants]);
  }

  const rows = products.map((p) => {
    const pid = String(p._id);
    const prodBatches = batchesByProduct.get(pid) || [];
    const missingFields = [];
    const anomalies = [];

    if (p.purchaseRate == null && p.purchaseRatePaise == null) missingFields.push('purchaseRate');
    if (p.approvedSellingRate == null && p.approvedSellingRatePaise == null) missingFields.push('approvedSellingRate');
    if (!p.hsnCode) missingFields.push('hsnCode');
    if (!p.unit) missingFields.push('unit');
    if (!p.brand) missingFields.push('brand');
    if (p.batchTracking && prodBatches.length === 0) missingFields.push('batches (0 records)');

    const gstRate = p.gstRate ?? 0;
    const taxClassificationStatus = p.taxClassificationStatus || 'unverified';
    const taxVerified = Boolean(p.taxVerified);
    const isZeroTaxVerified =
      taxVerified && ['exempt', 'nil_rated', 'zero_rated'].includes(taxClassificationStatus);

    if (
      p.approvedSellingRate != null &&
      p.mrp != null &&
      Number(p.approvedSellingRate) > Number(p.mrp)
    ) {
      anomalies.push(`approvedSellingRate (${p.approvedSellingRate}) exceeds MRP (${p.mrp}) — verify pack vs base unit`);
    }
    if (gstRate === 0 && !isZeroTaxVerified) {
      missingFields.push('taxClassificationStatus (UNVERIFIED_DEFAULT_ZERO_GST)');
      anomalies.push('gstRate is 0% (unverified default — DO NOT treat as exempt; Admin must verify HSN & GST slab)');
    }

    return {
      _id: pid,
      code: p.code,
      name: p.name,
      company: p.company,
      category: p.category,
      packSize: p.packSize ?? null,
      baseStockUnit: p.baseStockUnit,
      batchTracking: Boolean(p.batchTracking),
      expiryTracking: Boolean(p.expiryTracking),
      stockQuantity: p.stockQuantity ?? 0,
      batchCount: prodBatches.length,
      mrp: p.mrp ?? null,
      approvedSellingRate: p.approvedSellingRate ?? null,
      purchaseRate: p.purchaseRate ?? null,
      gstRate,
      taxClassificationStatus,
      taxVerified,
      hsnCode: p.hsnCode ?? null,
      missingFields,
      anomalies,
    };
  });

  return {
    totalProducts: products.length,
    totalBatches: batches.length,
    withStockPositiveCount: rows.filter((r) => r.stockQuantity > 0).length,
    withZeroStockCount: rows.filter((r) => r.stockQuantity === 0).length,
    missingPurchaseRateCount: rows.filter((r) => r.purchaseRate == null).length,
    missingSellingRateCount: rows.filter((r) => r.approvedSellingRate == null).length,
    missingHsnCount: rows.filter((r) => !r.hsnCode).length,
    unverifiedZeroGstCount: rows.filter((r) => r.gstRate === 0 && !(r.taxVerified && ['exempt', 'nil_rated', 'zero_rated'].includes(r.taxClassificationStatus))).length,
    inconsistentCompanyNames,
    rows,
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

  const outPath = getArgValue('--out');
  const uri = process.env.STAGING_MONGODB_URI || '';
  validateStagingConnectionUri(uri);

  const currentDns = dns.getServers();
  if (uri.startsWith('mongodb+srv://') && currentDns.every((ip) => ip === '127.0.0.1' || ip === '::1')) {
    dns.setServers(['8.8.8.8', '1.1.1.1']);
  }

  const conn = await mongoose.createConnection(uri, {
    serverSelectionTimeoutMS: 20000,
    readPreference: 'secondaryPreferred',
    retryWrites: false,
  }).asPromise();

  try {
    const db = conn.db;
    const statusDoc = await db.command({ connectionStatus: 1, showPrivileges: true });
    assertStagingUserIsolated(statusDoc);

    const [products, batches] = await Promise.all([
      db.collection('products').find({}).sort({ code: 1 }).toArray(),
      db.collection('batches').find({}).toArray(),
    ]);

    const analysis = analyzeProductCatalogReadiness(products, batches);
    const report = {
      generatedAt: new Date().toISOString(),
      mode: 'NON_MUTATING_AUDIT',
      database: db.databaseName,
      ...analysis,
    };

    const json = JSON.stringify(report, null, 2);
    if (outPath) {
      const resolved = path.resolve(outPath);
      fs.writeFileSync(resolved, json, 'utf8');
      console.log(`Opening-stock reconciliation JSON written to ${resolved}`);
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
    console.error('[opening-stock-reconciliation-report]', err?.message || err);
    process.exit(1);
  });
}
