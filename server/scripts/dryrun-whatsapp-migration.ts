/**
 * Read-only Staging Migration Dry-Run for WhatsApp Cloud API Stage B
 * ─────────────────────────────────────────────────────────────────────────────
 * Strictly read-only inspection against `aquagrow_staging`.
 * - Verifies collection counts, missing Stage B fields, and planned indexes.
 * - Never writes, updates, deletes, or creates indexes/documents.
 * - Never prints farmer phone numbers, names, secrets, or connection strings.
 */
import dotenv from 'dotenv';
import dns from 'node:dns';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';

// Windows c-ares SRV lookups occasionally hit local router ECONNREFUSED; public resolvers avoid false negatives in read-only audits
try {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
} catch {
  // ignore if environment restricts DNS override
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

async function runDryRun() {
  const uri = process.env.STAGING_MONGODB_URI || process.env.MONGODB_URI;
  if (!uri) {
    console.error('Missing STAGING_MONGODB_URI / MONGODB_URI in server/.env');
    process.exit(1);
  }

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 12000 });
  const db = mongoose.connection.db;
  if (!db) throw new Error('MongoDB connection missing db handle');

  if (db.databaseName !== 'aquagrow_staging') {
    await mongoose.disconnect();
    throw new Error(`SAFETY ABORT: Expected database "aquagrow_staging", got "${db.databaseName}"`);
  }

  const collections = await db.listCollections().toArray();
  const colNames = new Set(collections.map((c) => c.name));

  const targetCols = [
    {
      name: 'whatsappmessages',
      plannedIndexes: ['dispatchKey_1 (partial unique)', 'referenceId_1_messageType_1_createdAt_-1', 'providerMessageId_1'],
    },
    {
      name: 'whatsappalertsettings',
      plannedIndexes: ['alertType_1 (unique)', 'batchId_1'],
    },
    {
      name: 'whatsapptemplates',
      plannedIndexes: ['name_1 (unique)'],
    },
    {
      name: 'whatsappwebhookevents',
      plannedIndexes: ['webhookEventKey_1 (sparse unique)', 'wamid_1_eventType_1'],
    },
  ];

  const report: any = {
    mode: 'READ_ONLY_DRY_RUN',
    database: db.databaseName,
    inspectedAt: new Date().toISOString(),
    collections: {},
    messageBackfillAudit: {
      totalDocs: 0,
      missingStatusTimeline: 0,
      missingCanRetrySafely: 0,
      missingAmbiguousFailureFlag: 0,
      legacySentWithoutProviderId: 0,
    },
    globalAutomationSettingPresent: false,
    safeDefaultIfMissing: {
      alertType: 'whatsapp_global',
      autoSendInvoiceOnBilling: false,
      requireCustomerConsent: true,
    },
  };

  for (const col of targetCols) {
    const exists = colNames.has(col.name);
    if (!exists) {
      report.collections[col.name] = {
        exists: false,
        documentCount: 0,
        existingIndexes: [],
        plannedIndexesToReview: col.plannedIndexes,
      };
      continue;
    }
    const handle = db.collection(col.name);
    const [count, idxs] = await Promise.all([handle.countDocuments({}), handle.indexes()]);
    report.collections[col.name] = {
      exists: true,
      documentCount: count,
      existingIndexes: idxs.map((ix: any) => ix.name),
      plannedIndexesToReview: col.plannedIndexes,
    };
  }

  if (colNames.has('whatsappmessages')) {
    const msgsCol = db.collection('whatsappmessages');
    const [total, noTimeline, noRetryFlag, noAmbigFlag, legacyNoWamid] = await Promise.all([
      msgsCol.countDocuments({}),
      msgsCol.countDocuments({ statusTimeline: { $exists: false } }),
      msgsCol.countDocuments({ canRetrySafely: { $exists: false } }),
      msgsCol.countDocuments({ ambiguousFailure: { $exists: false } }),
      msgsCol.countDocuments({ status: { $in: ['sent', 'delivered', 'read'] }, providerMessageId: { $exists: false } }),
    ]);
    report.messageBackfillAudit = {
      totalDocs: total,
      missingStatusTimeline: noTimeline,
      missingCanRetrySafely: noRetryFlag,
      missingAmbiguousFailureFlag: noAmbigFlag,
      legacySentWithoutProviderId: legacyNoWamid,
    };
  }

  if (colNames.has('whatsappalertsettings')) {
    const globalDoc = await db.collection('whatsappalertsettings').findOne(
      { alertType: 'whatsapp_global' },
      { projection: { _id: 1, alertType: 1, autoSendInvoiceOnBilling: 1, requireCustomerConsent: 1 } }
    );
    report.globalAutomationSettingPresent = Boolean(globalDoc);
    if (globalDoc) {
      report.globalAutomationCurrent = {
        autoSendInvoiceOnBilling: Boolean(globalDoc.autoSendInvoiceOnBilling),
        requireCustomerConsent: globalDoc.requireCustomerConsent !== false,
      };
    }
  }

  console.log(JSON.stringify(report, null, 2));
  await mongoose.disconnect();
}

runDryRun().catch(async (err) => {
  console.error('Dry-run failed:', err?.message || err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
