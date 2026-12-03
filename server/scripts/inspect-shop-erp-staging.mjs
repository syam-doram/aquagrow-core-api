/**
 * inspect-shop-erp-staging.mjs
 *
 * Phase 1.5 Non-Mutating Staging Database Inspection & Schema/Data Auditor.
 *
 * IMPORTANT PERMISSION & SAFETY MODEL:
 *   - Uses the existing `aquagrow_staging_user` whose Atlas permissions are `readWrite`
 *     restricted exclusively to `aquagrow_staging` (no permissions on `aquagrow`, prod, or other DBs).
 *   - Non-mutating behavior during inspection is ENFORCED BY THIS SCRIPT'S CODE
 *     (only `find`, `countDocuments`, `listCollections`, `listIndexes`, and `connectionStatus`
 *     / `hello` / aborted read-only `startTransaction` checks), NOT by database-level
 *     read-only permissions.
 *   - Strictly NEVER executes insert, update, delete, migration, createIndex, or drop operations.
 *
 * Isolation Guarantees:
 *   1. Reads ONLY STAGING_MONGODB_URI (never falls back to MONGODB_URI).
 *   2. Rejects any URI not explicitly targeting user `aquagrow_staging_user` and database `/aquagrow_staging`
 *      (blocks `aquagrow`, `test`, any `*prod*`, and empty/unspecified DB paths BEFORE connecting).
 *   3. Verifies via `connectionStatus` that the authenticated user has zero permissions
 *      on any database other than `aquagrow_staging`.
 */
import mongoose from 'mongoose';
import dns from 'node:dns';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const { MongoClient, ObjectId } = mongoose.mongo;

export const ALLOWED_STAGING_DB = 'aquagrow_staging';
export const ALLOWED_STAGING_USER = 'aquagrow_staging_user';

const ALLOWED_STAGING_ROLES = new Set(['read', 'readwrite']);
const DISALLOWED_PRIVILEGE_ACTIONS = new Set([
  'anyAction',
  'createRole',
  'createUser',
  'dropDatabase',
  'dropRole',
  'dropUser',
  'grantRole',
  'revokeRole',
]);
const MOBILE_STATUSES = new Set(['assigned', 'confirmed', 'shipped', 'delivered']);
const ERP_TYPES = new Set(['whatsapp', 'phone', 'walkin']);

/**
 * Parses and validates STAGING_MONGODB_URI before connecting.
 * Rejects `aquagrow`, `test`, `*prod*`, unspecified DBs, or non-`aquagrow_staging_user` users.
 */
export function validateStagingConnectionUri(rawUri) {
  const trimmed = typeof rawUri === 'string' ? rawUri.trim() : '';
  if (!trimmed) {
    throw new Error('Missing STAGING_MONGODB_URI. Refusing to connect or fall back to MONGODB_URI.');
  }

  const schemeMatch = /^(mongodb(?:\+srv)?):\/\/(.+)$/i.exec(trimmed);
  if (!schemeMatch) {
    throw new Error('Invalid STAGING_MONGODB_URI scheme. Expected mongodb:// or mongodb+srv://.');
  }

  const remainder = schemeMatch[2];
  const atIdx = remainder.lastIndexOf('@');
  const credsPart = atIdx !== -1 ? remainder.slice(0, atIdx) : '';
  const colonIdx = credsPart.indexOf(':');
  const rawUser = credsPart ? decodeURIComponent(colonIdx !== -1 ? credsPart.slice(0, colonIdx) : credsPart) : '';
  if (rawUser && rawUser !== ALLOWED_STAGING_USER) {
    throw new Error(
      `Rejected STAGING_MONGODB_URI user "${rawUser}". Expected dedicated staging user "${ALLOWED_STAGING_USER}".`
    );
  }

  const hostAndPath = atIdx !== -1 ? remainder.slice(atIdx + 1) : remainder;
  const slashIdx = hostAndPath.indexOf('/');
  if (slashIdx === -1) {
    throw new Error(`STAGING_MONGODB_URI must explicitly specify /${ALLOWED_STAGING_DB}.`);
  }

  const hostsRaw = hostAndPath.slice(0, slashIdx).trim();
  const pathAndQuery = hostAndPath.slice(slashIdx + 1);
  const qIdx = pathAndQuery.indexOf('?');
  const dbName = (qIdx !== -1 ? pathAndQuery.slice(0, qIdx) : pathAndQuery).trim();

  if (!dbName) {
    throw new Error(`STAGING_MONGODB_URI has an unspecified database name. Must be /${ALLOWED_STAGING_DB}.`);
  }
  const lowerDb = dbName.toLowerCase();
  if (lowerDb === 'aquagrow' || lowerDb === 'test' || lowerDb.includes('prod') || lowerDb !== ALLOWED_STAGING_DB) {
    throw new Error(
      `Rejected STAGING_MONGODB_URI target database "${dbName}". Only isolated "${ALLOWED_STAGING_DB}" is permitted.`
    );
  }

  return {
    protocol: `${schemeMatch[1].toLowerCase()}:`,
    username: rawUser || null,
    hosts: hostsRaw.split(',').map((h) => h.trim()).filter(Boolean),
    dbName,
    hasCredentials: atIdx !== -1,
  };
}

/**
 * Verifies via `connectionStatus` that the authenticated user is `aquagrow_staging_user`
 * with roles/privileges restricted exclusively to `aquagrow_staging` (no permissions on
 * `aquagrow`, production, `test`, or other databases). Accepts staging-scoped `readWrite`.
 */
export function assertStagingUserIsolated(connectionStatus) {
  const authInfo = connectionStatus?.authInfo || {};
  const users = Array.isArray(authInfo.authenticatedUsers) ? authInfo.authenticatedUsers : [];
  const roles = Array.isArray(authInfo.authenticatedUserRoles) ? authInfo.authenticatedUserRoles : [];
  const privileges = Array.isArray(authInfo.authenticatedUserPrivileges) ? authInfo.authenticatedUserPrivileges : [];

  if (roles.length === 0 && privileges.length === 0) {
    throw new Error('Authenticated staging user has no verifiable roles or privileges in connectionStatus.');
  }

  const unsafeFindings = [];

  if (users.length > 0) {
    const matchedStagingUser = users.some((u) => u?.user === ALLOWED_STAGING_USER);
    const foreignUsers = users.filter((u) => u?.user && u.user !== ALLOWED_STAGING_USER).map((u) => u.user);
    if (!matchedStagingUser || foreignUsers.length > 0) {
      unsafeFindings.push(
        `Unexpected authenticated user(s) [${users.map((u) => u?.user).join(', ')}]; expected only "${ALLOWED_STAGING_USER}"`
      );
    }
  }

  for (const r of roles) {
    const roleDb = String(r?.db || '').toLowerCase();
    const roleName = String(r?.role || '').toLowerCase();
    if (roleDb !== ALLOWED_STAGING_DB) {
      unsafeFindings.push(`Role "${r.role}" targets disallowed database "${r.db}"`);
    }
    if (!ALLOWED_STAGING_ROLES.has(roleName)) {
      unsafeFindings.push(`Disallowed role "${r.role}" on "${r.db}" (expected only read or readWrite on ${ALLOWED_STAGING_DB})`);
    }
  }

  for (const p of privileges) {
    const res = p?.resource || {};
    const actions = Array.isArray(p?.actions) ? p.actions : [];
    const resDb = typeof res.db === 'string' ? res.db.toLowerCase() : '';

    if (res.anyResource || res.cluster) {
      unsafeFindings.push('Privilege grants cluster or anyResource access outside aquagrow_staging');
    }
    if (!resDb || resDb !== ALLOWED_STAGING_DB) {
      unsafeFindings.push(`Privilege targets disallowed database "${res.db || '*'}"`);
    }
    const dangerousActions = actions.filter((a) => DISALLOWED_PRIVILEGE_ACTIONS.has(a));
    if (dangerousActions.length > 0) {
      unsafeFindings.push(`Privilege grants disallowed admin actions [${dangerousActions.join(', ')}]`);
    }
  }

  if (unsafeFindings.length > 0) {
    throw new Error(`Staging DB isolation check failed: ${unsafeFindings.join('; ')}`);
  }

  return {
    stagingDbScopedVerified: true,
    username: users[0]?.user || ALLOWED_STAGING_USER,
    roles: roles.map((r) => ({ role: r.role, db: r.db })),
    privilegeCount: privileges.length,
    nonMutatingEnforcement: 'APPLICATION_CODE_ONLY (DB user holds staging-scoped readWrite on aquagrow_staging)',
  };
}

// Preserve backwards-compatible export name for existing callers/tests
export const assertStagingUserReadOnlyAndIsolated = assertStagingUserIsolated;

/**
 * Classifies a document from `shoporders` into Mobile AquaShop, Shop ERP Order, or Ambiguous.
 */
export function classifyShopOrderDoc(doc) {
  if (!doc || typeof doc !== 'object') {
    return { classification: 'AMBIGUOUS', reason: 'Empty or non-object document' };
  }

  const hasOrderId = typeof doc.orderId === 'string' && /^ORD-\d+/i.test(doc.orderId);
  const hasOrderNumber = typeof doc.orderNumber === 'string' && /^ORD-\d{4}-\d+/i.test(doc.orderNumber);
  const hasErpType = typeof doc.type === 'string' && ERP_TYPES.has(doc.type);
  const hasErpApprovalFields = doc.approvedBy !== undefined || doc.approvedAt !== undefined || doc.invoiceId !== undefined;
  const hasMobileSource = doc.source === 'aqua_shop';
  const hasMobileDeliveryFields =
    doc.providerId !== undefined ||
    doc.providerName !== undefined ||
    doc.deliveryFee !== undefined ||
    doc.subtotal !== undefined ||
    (doc.location && (doc.location.lat !== undefined || doc.location.lng !== undefined));
  const hasMobileStatus = typeof doc.status === 'string' && MOBILE_STATUSES.has(doc.status);

  const items = Array.isArray(doc.items) ? doc.items : [];
  const hasMobileItemShape = items.some((item) => item && item.qty !== undefined && item.quantity === undefined && item.orderedQuantity === undefined);
  const hasErpItemShape = items.some((item) => item && (item.quantity !== undefined || item.orderedQuantity !== undefined));

  const mobileScore =
    (hasMobileSource ? 2 : 0) +
    (hasMobileDeliveryFields ? 2 : 0) +
    (hasMobileStatus ? 1 : 0) +
    (hasMobileItemShape ? 1 : 0);

  const erpScore =
    (hasOrderId || hasOrderNumber ? 3 : 0) +
    (hasErpType ? 2 : 0) +
    (hasErpApprovalFields ? 2 : 0) +
    (hasErpItemShape ? 1 : 0);

  if (mobileScore > 0 && erpScore > 0) {
    return {
      classification: 'AMBIGUOUS',
      reason: `Mixed Mobile (score=${mobileScore}) and ERP (score=${erpScore}) fields`,
      mobileScore,
      erpScore,
    };
  }
  if (erpScore >= 2) {
    return {
      classification: 'SHOP_ERP_ORDER',
      reason: hasOrderId || hasOrderNumber ? 'Has ERP orderId/orderNumber workflow shape' : 'Matches Shop ERP order schema',
      mobileScore,
      erpScore,
    };
  }
  if (mobileScore >= 2) {
    return {
      classification: 'MOBILE_AQUASHOP',
      reason: 'Matches Mobile AquaShop delivery/provider schema',
      mobileScore,
      erpScore,
    };
  }
  return {
    classification: 'AMBIGUOUS',
    reason: 'Insufficient distinguishing Mobile vs ERP fields',
    mobileScore,
    erpScore,
  };
}

export function normalizePhoneKey(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function detectNumberPattern(n) {
  if (typeof n !== 'number' || Number.isNaN(n)) return 'non_number';
  return Number.isInteger(n) ? 'integer' : 'decimal_fraction';
}

export function inspectInvoiceShape(inv) {
  const hasModelTotalAmount = typeof inv?.totalAmount === 'number';
  const hasGrandTotal = typeof inv?.grandTotal === 'number';
  const hasPaidAmount = typeof inv?.paidAmount === 'number';
  const items = Array.isArray(inv?.items) ? inv.items : [];
  const hasUnitPrice = items.some((i) => i && typeof i.unitPrice === 'number');
  const hasRate = items.some((i) => i && typeof i.rate === 'number');
  const hasDecimals =
    (hasModelTotalAmount && !Number.isInteger(inv.totalAmount)) ||
    items.some((i) => i && ((typeof i.unitPrice === 'number' && !Number.isInteger(i.unitPrice)) || (typeof i.total === 'number' && !Number.isInteger(i.total))));

  let unitAssessment = 'UNVERIFIED';
  if (hasModelTotalAmount && hasUnitPrice && !hasGrandTotal) {
    unitAssessment = 'ACTIVE_RUPEE_DECIMAL_SHAPE';
  } else if (hasGrandTotal || hasRate) {
    unitAssessment = 'LEGACY_OR_MIXED_SHAPE_REQUIRES_VERIFICATION';
  }

  return {
    id: String(inv?._id || ''),
    unitAssessment,
    hasModelTotalAmount,
    hasGrandTotal,
    hasPaidAmount,
    hasUnitPrice,
    hasRate,
    hasDecimals,
    totalAmountType: detectNumberPattern(inv?.totalAmount),
    farmerIdType: inv?.farmerId instanceof ObjectId ? 'ObjectId' : typeof inv?.farmerId,
  };
}

/**
 * Computes field presence and type summary without leaking PII or secret values.
 */
export function summarizeCollectionSchema(docs) {
  const fields = new Map();
  for (const doc of docs) {
    if (!doc || typeof doc !== 'object') continue;
    for (const [k, v] of Object.entries(doc)) {
      if (k === 'password') continue;
      const typeLabel =
        v === null
          ? 'null'
          : Array.isArray(v)
            ? 'array'
            : v instanceof ObjectId
              ? 'ObjectId'
              : v instanceof Date
                ? 'Date'
                : typeof v;
      const entry = fields.get(k) || { count: 0, types: new Set() };
      entry.count += 1;
      entry.types.add(typeLabel);
      fields.set(k, entry);
    }
  }
  const summary = {};
  for (const [k, v] of [...fields.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    summary[k] = { count: v.count, types: [...v.types].sort() };
  }
  return summary;
}

/**
 * Pure audit builder for staging snapshots (non-mutating metrics & dry-run plan).
 */
export function buildMigrationPlan(snapshot) {
  const shopOrderDocs = snapshot.shoporders || [];
  const erpOrderDocs = snapshot.shoperporders || [];
  const shopFarmers = snapshot.shopfarmers || [];
  const mobileUsers = snapshot.users || [];
  const invoices = snapshot.invoices || [];
  const payments = snapshot.payments || [];
  const ledgerEntries = snapshot.ledgerentries || [];
  const shopCultures = snapshot.shopculturecycles || [];
  const legacyCultures = snapshot.cultures || [];
  const harvestDrafts = snapshot.harvestdrafts || [];
  const saleReturns = snapshot.salereturns || [];
  const products = snapshot.products || [];
  const batches = snapshot.batches || [];
  const stockMovements = snapshot.stockmovements || [];

  const orderClassification = {
    MOBILE_AQUASHOP: [],
    SHOP_ERP_ORDER: [],
    AMBIGUOUS: [],
  };

  for (const doc of shopOrderDocs) {
    const res = classifyShopOrderDoc(doc);
    orderClassification[res.classification].push({
      _id: String(doc._id),
      createdAt: doc.createdAt || null,
      status: doc.status || null,
      source: doc.source || null,
      orderId: doc.orderId || null,
      orderNumber: doc.orderNumber || null,
      reason: res.reason,
    });
  }

  const shopFarmerIds = new Set(shopFarmers.map((f) => String(f._id)));
  const mobileUserIds = new Set(mobileUsers.map((u) => String(u._id)));
  const invoiceIds = new Set(invoices.map((i) => String(i._id)));
  const allCultureIds = new Set([...shopCultures.map((c) => String(c._id)), ...legacyCultures.map((c) => String(c._id))]);
  const batchIds = new Set(batches.map((b) => String(b._id)));

  const phoneBuckets = new Map();
  for (const f of shopFarmers) {
    const key = normalizePhoneKey(f.phoneNumber);
    if (!key) continue;
    const list = phoneBuckets.get(key) || [];
    list.push({ _id: String(f._id) });
    phoneBuckets.set(key, list);
  }
  const duplicateFarmerPhones = [...phoneBuckets.entries()]
    .filter(([, list]) => list.length > 1)
    .map(([phoneSuffix, matches]) => ({ phoneLast4: phoneSuffix.slice(-4), count: matches.length, farmerIds: matches.map((m) => m._id) }));

  const mobileFarmerPhoneSet = new Set(
    mobileUsers.filter((u) => u.role === 'farmer').map((u) => normalizePhoneKey(u.phoneNumber)).filter(Boolean)
  );
  let shopAndMobilePhoneOverlapCount = 0;
  for (const key of phoneBuckets.keys()) {
    if (mobileFarmerPhoneSet.has(key)) shopAndMobilePhoneOverlapCount += 1;
  }

  function auditFarmerRefs(rows, idField = 'farmerId') {
    const counts = { total: rows.length, matchedShopFarmer: 0, matchedMobileUser: 0, missingField: 0, orphaned: [] };
    for (const row of rows) {
      const fid = row?.[idField] ? String(row[idField]) : '';
      if (!fid) counts.missingField += 1;
      else if (shopFarmerIds.has(fid)) counts.matchedShopFarmer += 1;
      else if (mobileUserIds.has(fid)) counts.matchedMobileUser += 1;
      else counts.orphaned.push({ docId: String(row._id), farmerId: fid });
    }
    return {
      ...counts,
      orphanedCount: counts.orphaned.length,
      orphanedSample: counts.orphaned.slice(0, 50),
    };
  }

  const standalonePaymentsMissingInvoice = payments
    .filter((p) => !p.invoiceId || !invoiceIds.has(String(p.invoiceId)))
    .map((p) => ({
      paymentId: String(p._id),
      invoiceId: String(p.invoiceId || ''),
      amount: p.amount ?? null,
      method: p.method || null,
      farmerIdInDetails: p?.details?.farmerId ? String(p.details.farmerId) : null,
    }));

  const ledgerRelatedIds = new Set(ledgerEntries.map((l) => String(l.relatedId || '')).filter(Boolean));
  const nonCancelledInvoicesMissingLedgerEntry = invoices
    .filter((inv) => inv.status !== 'cancelled' && !ledgerRelatedIds.has(String(inv._id)))
    .map((inv) => String(inv._id));

  const ledgerEntriesWithOrphanCultureId = ledgerEntries
    .filter((l) => !l.cultureId || !allCultureIds.has(String(l.cultureId)))
    .map((l) => ({ entryId: String(l._id), type: l.type, cultureId: String(l.cultureId || '') }));

  const billedByFarmer = new Map();
  const invoiceToFarmer = new Map();
  for (const inv of invoices) {
    if (inv.status === 'cancelled') continue;
    const fid = String(inv.farmerId || '');
    invoiceToFarmer.set(String(inv._id), fid);
    billedByFarmer.set(fid, (billedByFarmer.get(fid) || 0) + Number(inv.totalAmount || 0));
  }
  const paidByFarmerViaInvoice = new Map();
  for (const p of payments) {
    const fid = invoiceToFarmer.get(String(p.invoiceId || ''));
    if (!fid) continue;
    paidByFarmerViaInvoice.set(fid, (paidByFarmerViaInvoice.get(fid) || 0) + Number(p.amount || 0));
  }
  const creditBalanceDiscrepancies = [];
  for (const f of shopFarmers) {
    const fid = String(f._id);
    const storedCredit = Number(f.totalCredit || 0);
    const netFromLinkedInvoices = Math.round(((billedByFarmer.get(fid) || 0) - (paidByFarmerViaInvoice.get(fid) || 0)) * 100) / 100;
    if (Math.abs(storedCredit - netFromLinkedInvoices) > 0.01) {
      creditBalanceDiscrepancies.push({
        farmerId: fid,
        storedTotalCredit: storedCredit,
        computedFromLinkedInvoices: netFromLinkedInvoices,
        delta: Math.round((storedCredit - netFromLinkedInvoices) * 100) / 100,
      });
    }
  }

  const batchQtyByProduct = new Map();
  const batchAvailByProduct = new Map();
  const negativeBatches = [];
  for (const b of batches) {
    const pid = String(b.productId || '');
    const qty = Number(b.quantity || 0);
    const avail = b.availableQuantity !== undefined ? Number(b.availableQuantity || 0) : qty;
    batchQtyByProduct.set(pid, (batchQtyByProduct.get(pid) || 0) + qty);
    batchAvailByProduct.set(pid, (batchAvailByProduct.get(pid) || 0) + avail);
    if (qty < 0 || avail < 0) {
      negativeBatches.push({ batchId: String(b._id), productId: pid, batchNumber: b.batchNumber, quantity: qty, availableQuantity: b.availableQuantity });
    }
  }

  const movementNetByProduct = new Map();
  for (const m of stockMovements) {
    const pid = String(m.productId || '');
    const q = Number(m.quantity || 0);
    const signed = m.type === 'OUT' && q > 0 ? -q : q;
    movementNetByProduct.set(pid, (movementNetByProduct.get(pid) || 0) + signed);
  }

  let invoiceItemsMissingBatchId = 0;
  let invoiceItemsWithOrphanBatchId = 0;
  for (const inv of invoices) {
    for (const it of inv.items || []) {
      if (!it?.batchId) invoiceItemsMissingBatchId += 1;
      else if (!batchIds.has(String(it.batchId))) invoiceItemsWithOrphanBatchId += 1;
    }
  }

  const stockAudit = {
    negativeProducts: products
      .filter((p) => Number(p.stockQuantity || 0) < 0)
      .map((p) => ({ productId: String(p._id), code: p.code, stockQuantity: p.stockQuantity })),
    negativeBatches,
    batchVsProductMismatches: products
      .map((p) => {
        const pid = String(p._id);
        const productQty = Number(p.stockQuantity || 0);
        const batchQty = Number(batchQtyByProduct.get(pid) || 0);
        const batchAvail = Number(batchAvailByProduct.get(pid) || 0);
        const movementNet = Number(movementNetByProduct.get(pid) || 0);
        return {
          productId: pid,
          code: p.code,
          productQty,
          batchQty,
          batchAvail,
          movementNet,
          deltaVsBatchQty: Math.round((productQty - batchQty) * 1000) / 1000,
          deltaVsMovementNet: Math.round((productQty - movementNet) * 1000) / 1000,
        };
      })
      .filter((r) => Math.abs(r.deltaVsBatchQty) > 0.0001 || Math.abs(r.deltaVsMovementNet) > 0.0001),
    invoiceItemsMissingBatchId,
    invoiceItemsWithOrphanBatchId,
  };

  const invoiceShapes = invoices.map(inspectInvoiceShape);

  return {
    mode: 'READ_ONLY_DRY_RUN',
    shopOrderClassificationSummary: {
      totalInShopOrders: shopOrderDocs.length,
      alreadyInShopErpOrders: erpOrderDocs.length,
      mobileAquaShopCount: orderClassification.MOBILE_AQUASHOP.length,
      erpOrderToMoveCount: orderClassification.SHOP_ERP_ORDER.length,
      ambiguousCount: orderClassification.AMBIGUOUS.length,
    },
    orderClassification,
    farmerAndReferenceAudit: {
      shopFarmersCount: shopFarmers.length,
      mobileUsersCount: mobileUsers.length,
      duplicateFarmerPhones,
      shopAndMobilePhoneOverlapCount,
      invoiceFarmerRefs: auditFarmerRefs(invoices),
      cultureFarmerRefs: auditFarmerRefs(shopCultures),
      erpOrderFarmerRefs: auditFarmerRefs(erpOrderDocs),
      harvestDraftFarmerRefs: auditFarmerRefs(harvestDrafts),
      saleReturnFarmerRefs: auditFarmerRefs(saleReturns),
      standalonePaymentsWithoutValidInvoiceCount: standalonePaymentsMissingInvoice.length,
      standalonePaymentsSample: standalonePaymentsMissingInvoice.slice(0, 50),
    },
    ledgerAudit: {
      ledgerEntriesCount: ledgerEntries.length,
      nonCancelledInvoicesMissingLedgerCount: nonCancelledInvoicesMissingLedgerEntry.length,
      nonCancelledInvoicesMissingLedgerSample: nonCancelledInvoicesMissingLedgerEntry.slice(0, 50),
      ledgerEntriesWithOrphanCultureIdCount: ledgerEntriesWithOrphanCultureId.length,
      ledgerEntriesWithOrphanCultureSample: ledgerEntriesWithOrphanCultureId.slice(0, 50),
      creditBalanceDiscrepancyCount: creditBalanceDiscrepancies.length,
      creditBalanceDiscrepancySample: creditBalanceDiscrepancies.slice(0, 50),
    },
    invoiceUnitAudit: {
      totalInvoices: invoices.length,
      activeRupeeShapeCount: invoiceShapes.filter((s) => s.unitAssessment === 'ACTIVE_RUPEE_DECIMAL_SHAPE').length,
      mixedOrUnverifiedCount: invoiceShapes.filter((s) => s.unitAssessment !== 'ACTIVE_RUPEE_DECIMAL_SHAPE').length,
      withDecimalFractionsCount: invoiceShapes.filter((s) => s.hasDecimals).length,
      allIntegerAmountsCount: invoiceShapes.filter((s) => !s.hasDecimals).length,
    },
    inventoryAudit: stockAudit,
  };
}

async function verifyTransactionSupport(client, db, existingCols) {
  const hello = await db.admin().command({ hello: 1 });
  const isReplicaSet = Boolean(hello.setName);
  let transactionSmokeResult = 'NOT_TESTED';
  let transactionSmokeError = null;

  if (isReplicaSet) {
    const session = client.startSession({
      defaultTransactionOptions: {
        readPreference: 'primary',
        readConcern: { level: 'snapshot' },
      },
    });
    try {
      session.startTransaction({ readPreference: 'primary', readConcern: { level: 'snapshot' } });
      const sampleCol = existingCols.has('shopfarmers')
        ? 'shopfarmers'
        : existingCols.has('users')
          ? 'users'
          : [...existingCols][0];
      if (sampleCol) {
        await db.collection(sampleCol).findOne({}, { session });
      }
      await session.abortTransaction();
      transactionSmokeResult = 'SUPPORTED_READ_TX_ABORTED_OK';
    } catch (err) {
      transactionSmokeResult = 'FAILED';
      transactionSmokeError = err.message;
      try { await session.abortTransaction(); } catch {}
    } finally {
      await session.endSession();
    }
  }

  return {
    setName: hello.setName || null,
    isWritablePrimary: Boolean(hello.isWritablePrimary),
    secondary: Boolean(hello.secondary),
    maxWireVersion: hello.maxWireVersion ?? null,
    logicalSessionTimeoutMinutes: hello.logicalSessionTimeoutMinutes ?? null,
    multiDocumentTransactionsSupported: isReplicaSet && transactionSmokeResult === 'SUPPORTED_READ_TX_ABORTED_OK',
    transactionSmokeResult,
    transactionSmokeError,
  };
}

async function main() {
  if (process.env.NODE_ENV !== 'test' && !process.env.STAGING_MONGODB_URI) {
    await import('dotenv/config');
  }
  const outIdx = process.argv.indexOf('--out');
  const outPath = outIdx !== -1 ? process.argv[outIdx + 1] : null;
  const rawUri = process.env.STAGING_MONGODB_URI;

  const parsedUri = validateStagingConnectionUri(rawUri);

  // On Windows hosts where c-ares defaults to loopback DNS and refuses SRV lookups,
  // fall back to public resolvers for mongodb+srv:// SRV/TXT discovery.
  if (parsedUri.protocol === 'mongodb+srv:') {
    const dnsServers = dns.getServers();
    if (!dnsServers.length || dnsServers.every((s) => s === '127.0.0.1' || s === '::1')) {
      dns.setServers(['8.8.8.8', '1.1.1.1']);
    }
  }

  const client = new MongoClient(rawUri.trim(), {
    readPreference: 'secondaryPreferred',
    retryWrites: false,
    serverSelectionTimeoutMS: 8000,
  });

  await client.connect();
  const db = client.db(parsedUri.dbName);

  try {
    const connStatus = await db.admin().command({ connectionStatus: 1, showPrivileges: true });
    const permissionVerification = assertStagingUserIsolated(connStatus);

    const colInfos = await db.listCollections({}, { nameOnly: true }).toArray();
    const existingCols = new Set(colInfos.map((c) => c.name));
    const readCol = async (name) => (existingCols.has(name) ? db.collection(name).find({}).toArray() : []);

    const collectionInventory = [];
    for (const colName of [...existingCols].sort()) {
      const col = db.collection(colName);
      const [count, indexes, sampleDocs] = await Promise.all([
        col.countDocuments(),
        col.listIndexes().toArray(),
        col.find({}).limit(250).toArray(),
      ]);
      collectionInventory.push({
        collection: colName,
        count,
        indexes: indexes.map((idx) => ({
          name: idx.name,
          key: idx.key,
          unique: Boolean(idx.unique),
          sparse: Boolean(idx.sparse),
          expireAfterSeconds: idx.expireAfterSeconds ?? null,
        })),
        schemaSummary: summarizeCollectionSchema(sampleDocs),
      });
    }

    const [
      shoporders,
      shoperporders,
      shopfarmers,
      users,
      invoices,
      payments,
      ledgerentries,
      shopculturecycles,
      cultures,
      harvestdrafts,
      salereturns,
      products,
      batches,
      stockmovements,
      transactionSupport,
    ] = await Promise.all([
      readCol('shoporders'),
      readCol('shoperporders'),
      readCol('shopfarmers'),
      readCol('users'),
      readCol('invoices'),
      readCol('payments'),
      readCol('ledgerentries'),
      readCol('shopculturecycles'),
      readCol('cultures'),
      readCol('harvestdrafts'),
      readCol('salereturns'),
      readCol('products'),
      readCol('batches'),
      readCol('stockmovements'),
      verifyTransactionSupport(client, db, existingCols),
    ]);

    const plan = buildMigrationPlan({
      shoporders,
      shoperporders,
      shopfarmers,
      users,
      invoices,
      payments,
      ledgerentries,
      shopculturecycles,
      cultures,
      harvestdrafts,
      salereturns,
      products,
      batches,
      stockmovements,
    });

    const output = {
      database: db.databaseName,
      hosts: parsedUri.hosts,
      inspectedAt: new Date().toISOString(),
      permissionVerification,
      transactionSupport,
      collectionInventory,
      ...plan,
    };

    const json = JSON.stringify(output, null, 2);
    if (outPath) {
      await fs.writeFile(outPath, json, 'utf8');
      console.log(`Non-mutating staging report written to ${outPath}`);
    } else {
      console.log(json);
    }
  } finally {
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('[inspect-shop-erp-staging]', err.message);
    process.exit(1);
  });
}
