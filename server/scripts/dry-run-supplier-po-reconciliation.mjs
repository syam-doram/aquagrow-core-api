/**
 * dry-run-supplier-po-reconciliation.mjs
 * ─────────────────────────────────────────────────────────────────────────────
 * STRICTLY READ-ONLY Staging Dry-Run Reconciliation Generator for Procurement & Supplier Payments.
 *
 * Never mutates any document in MongoDB. Reads isolated `aquagrow_staging` collections
 * (via STAGING_MONGODB_URI + aquagrow_staging_user verification) and emits a complete
 * before/after dry-run comparison covering:
 *   - Payment allocations (`SPAY-20261217-0001`)
 *   - Supplier liabilities (`Sri Rajasekar` & all suppliers)
 *   - Landed costs (`PO-20261207-0002`, `PO-20261217-0002`, orphan GRNs/expenses)
 *   - Inventory batch & product quantities (strict dependency checks, audited void/reversal only)
 *
 * Usage:
 *   node scripts/dry-run-supplier-po-reconciliation.mjs [--out path.json]
 */
import dns from 'node:dns';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import {
  assertStagingUserIsolated,
  validateStagingConnectionUri,
} from './inspect-shop-erp-staging.mjs';

const { MongoClient } = mongoose.mongo;

const fromPaise = (p) => Math.round(Number(p || 0)) / 100;

/**
 * Pure non-mutating dry-run analyzer comparing Current State vs Option A (Void Test Orphans + Split SPAY)
 * vs Option B (Retain Physical Stock + Split SPAY).
 */
export function buildSupplierPoReconciliationDryRun(data) {
  const {
    suppliers = [],
    purchaseOrders = [],
    goodsReceipts = [],
    batches = [],
    purchaseExpenses = [],
    supplierPayments = [],
    supplierReturns = [],
    products = [],
    stockMovements = [],
  } = data;

  const poById = new Map(purchaseOrders.map((p) => [String(p._id), p]));
  const grById = new Map(goodsReceipts.map((g) => [String(g._id), g]));
  const prodById = new Map(products.map((p) => [String(p._id), p]));

  const orphanGrns = goodsReceipts.filter(
    (g) => g.purchaseOrderId && !poById.has(String(g.purchaseOrderId)) && g.status !== 'REVERSED' && g.status !== 'VOIDED'
  );
  const orphanGrIdSet = new Set(orphanGrns.map((g) => String(g._id)));
  const orphanPoIdSet = new Set(orphanGrns.map((g) => String(g.purchaseOrderId)));
  const orphanBatches = batches.filter((b) => orphanGrIdSet.has(String(b.goodsReceiptId || '')));
  const orphanExpenses = purchaseExpenses.filter(
    (e) => !poById.has(String(e.purchaseOrderId)) && e.status !== 'REVERSED'
  );

  // Evaluate strict inventory dependencies on orphan batches (never soldQuantity === 0 alone!)
  const orphanBatchChecks = orphanBatches.map((b) => {
    const receivedQty = Number(b.receivedQuantity ?? b.purchasedQuantity ?? b.quantity ?? 0);
    const availableQty = Number(b.availableQuantity ?? b.quantity ?? 0);
    const downMoves = stockMovements.filter(
      (m) =>
        String(m.batchId || '') === String(b._id) &&
        !['goods_receipt', 'purchase_receipt'].includes(String(m.reason || ''))
    );
    const prod = prodById.get(String(b.productId));
    const blockers = [];
    if (Number(b.soldQuantity || 0) > 0) blockers.push(`soldQuantity=${b.soldQuantity}`);
    if (Number(b.reservedQuantity || 0) > 0) blockers.push(`reservedQuantity=${b.reservedQuantity}`);
    if (Number(b.settledQuantity || 0) > 0) blockers.push(`settledQuantity=${b.settledQuantity}`);
    if (Number(b.returnedQuantity || 0) > 0) blockers.push(`returnedQuantity=${b.returnedQuantity}`);
    if (Number(b.damagedQuantity || 0) > 0 || Number(b.rejectedQuantity || 0) > 0) {
      blockers.push('damaged/rejected stock recorded');
    }
    if (Math.abs(availableQty - receivedQty) > 0.0001) {
      blockers.push(`available (${availableQty}) !== received (${receivedQty})`);
    }
    if (downMoves.length > 0) blockers.push(`${downMoves.length} downstream stock movement(s)`);
    if (prod && Number(prod.stockQuantity || 0) + 0.0001 < availableQty) {
      blockers.push(`product stock (${prod.stockQuantity}) < available (${availableQty})`);
    }

    return {
      batchId: String(b._id),
      batchNumber: b.batchNumber,
      goodsReceiptId: String(b.goodsReceiptId),
      productId: String(b.productId),
      productName: prod?.name || String(b.productId),
      baseStockUnit: prod?.baseStockUnit || 'unit',
      beforeBatchAvailableQty: availableQty,
      afterOptionAVoidBatchQty: 0,
      afterOptionBRetainBatchQty: availableQty,
      beforeProductStockQty: prod ? Number(prod.stockQuantity || 0) : null,
      afterOptionAProductStockQty: prod ? Math.max(0, Number(prod.stockQuantity || 0) - availableQty) : null,
      eligibleForAuditedVoid: blockers.length === 0,
      blockers,
    };
  });

  // Evaluate payment over-allocation and planned split
  const paymentPlans = supplierPayments.map((sp) => {
    const spAmt = Number(sp.amountPaise || 0);
    const currentAllocs = Array.isArray(sp.poAllocations) ? sp.poAllocations : [];
    const overAllocated = currentAllocs.some((a) => {
      const po = poById.get(String(a.purchaseOrderId));
      const poPayable = po ? Number(po.totalReceivedAmountPaise ?? po.totalExpectedAmountPaise ?? 0) : 0;
      return po && Number(a.allocatedAmountPaise || 0) > poPayable;
    });

    // Propose deterministic FIFO reallocation across active owned POs of this supplier
    const supPos = purchaseOrders
      .filter((p) => String(p.supplierId) === String(sp.supplierId) && p.status !== 'CANCELLED' && p.purchaseType !== 'consignment')
      .sort((a, b) => new Date(a.orderDate || a.createdAt).getTime() - new Date(b.orderDate || b.createdAt).getTime());

    let remaining = spAmt;
    const proposedAllocs = [];
    for (const po of supPos) {
      if (remaining <= 0) break;
      const payable = Math.max(
        0,
        Number(po.totalReceivedAmountPaise ?? po.totalExpectedAmountPaise ?? 0) - Number(po.creditNoteAdjustedPaise || 0)
      );
      if (payable <= 0) continue;
      const take = Math.min(remaining, payable);
      proposedAllocs.push({
        purchaseOrderId: String(po._id),
        poNumber: po.poNumber,
        beforeAllocatedPaise: Number(
          currentAllocs.find((a) => String(a.purchaseOrderId) === String(po._id))?.allocatedAmountPaise || 0
        ),
        afterAllocatedPaise: take,
        afterAllocatedINR: fromPaise(take),
      });
      remaining -= take;
    }

    return {
      paymentId: String(sp._id),
      paymentNumber: sp.paymentNumber,
      supplierId: String(sp.supplierId),
      amountPaise: spAmt,
      amountINR: fromPaise(spAmt),
      currentlyOverAllocated: overAllocated,
      beforeAllocations: currentAllocs.map((a) => ({
        purchaseOrderId: String(a.purchaseOrderId),
        poNumber: poById.get(String(a.purchaseOrderId))?.poNumber || String(a.purchaseOrderId),
        allocatedAmountPaise: Number(a.allocatedAmountPaise || 0),
        allocatedAmountINR: fromPaise(a.allocatedAmountPaise || 0),
      })),
      proposedAllocations: proposedAllocs,
      proposedUnallocatedAdvancePaise: remaining,
    };
  });

  // Per-supplier liability & landed cost comparison
  const supplierComparisons = suppliers.map((s) => {
    const sid = String(s._id);
    const activeGrnsAll = goodsReceipts.filter(
      (g) => String(g.supplierId) === sid && g.status !== 'REVERSED' && g.status !== 'VOIDED' && g.ownershipType !== 'consignment'
    );
    const validPoGrns = activeGrnsAll.filter((g) => poById.has(String(g.purchaseOrderId)));
    const supOrphanGrns = activeGrnsAll.filter((g) => !poById.has(String(g.purchaseOrderId)));
    const supPayments = supplierPayments.filter(
      (sp) => String(sp.supplierId) === sid && !['REVERSED', 'REJECTED'].includes(String(sp.verificationStatus || 'VERIFIED'))
    );
    const supReturnsAdj = supplierReturns
      .filter((r) => String(r.supplierId) === sid && ['APPROVED', 'SETTLED'].includes(String(r.status)))
      .reduce((sum, r) => sum + Number(r.adjustedPayablePaise || 0), 0);

    const paidTotal = supPayments.reduce((sum, sp) => sum + Number(sp.amountPaise || 0), 0);
    const grnAllSum = activeGrnsAll.reduce((sum, g) => sum + Number(g.totalExpectedCostPaise || 0), 0);
    const validGrnSum = validPoGrns.reduce((sum, g) => sum + Number(g.totalExpectedCostPaise || 0), 0);
    const orphanGrnSum = supOrphanGrns.reduce((sum, g) => sum + Number(g.totalExpectedCostPaise || 0), 0);

    return {
      supplierId: sid,
      supplierName: s.name,
      before: {
        directoryStoredPayablePaise: Number(s.outstandingPayablePaise || 0),
        directoryStoredPayableINR: fromPaise(s.outstandingPayablePaise || 0),
        allGrnAccruedPaise: grnAllSum,
        validPoGrnAccruedPaise: validGrnSum,
        orphanGrnLiabilityPaise: orphanGrnSum,
        orphanGrnLiabilityINR: fromPaise(orphanGrnSum),
        verifiedPaidPaise: paidTotal,
        verifiedPaidINR: fromPaise(paidTotal),
      },
      afterOptionA_VoidOrphansAndSplitSpay: {
        bookedPayablePaise: Math.max(0, validGrnSum - supReturnsAdj),
        verifiedPaidPaise: paidTotal,
        outstandingPayablePaise: Math.max(0, validGrnSum - supReturnsAdj - paidTotal),
        outstandingPayableINR: fromPaise(Math.max(0, validGrnSum - supReturnsAdj - paidTotal)),
        directoryAndLedgerAligned: true,
      },
      afterOptionB_RetainOrphansAndSplitSpay: {
        bookedPayablePaise: Math.max(0, grnAllSum - supReturnsAdj),
        verifiedPaidPaise: paidTotal,
        outstandingPayablePaise: Math.max(0, grnAllSum - supReturnsAdj - paidTotal),
        outstandingPayableINR: fromPaise(Math.max(0, grnAllSum - supReturnsAdj - paidTotal)),
        directoryAndLedgerAligned: true,
      },
    };
  });

  // Landed cost & PO balance comparison for active POs + orphan expenses
  const poLandedAndBalances = purchaseOrders.map((po) => {
    const pid = String(po._id);
    const exps = purchaseExpenses.filter((e) => String(e.purchaseOrderId) === pid && e.status !== 'REVERSED');
    const expTotal = exps.reduce((s, e) => s + Number(e.amountPaise ?? 0), 0);
    const baseRec = Number(po.totalReceivedAmountPaise ?? po.totalExpectedAmountPaise ?? 0);
    const planAlloc = paymentPlans
      .flatMap((pl) => pl.proposedAllocations)
      .filter((a) => a.purchaseOrderId === pid)
      .reduce((s, a) => s + a.afterAllocatedPaise, 0);

    return {
      purchaseOrderId: pid,
      poNumber: po.poNumber,
      status: po.status,
      before: {
        productPayablePaise: baseRec,
        allocatedExpenseTotalPaise: Number(po.allocatedExpenseTotalPaise ?? expTotal),
        totalLandedCostPaise: Number(po.totalLandedCostPaise ?? baseRec + expTotal),
        paidAmountPaise: Number(po.paidAmountPaise || 0),
        balancePaise: Number(po.balancePaise || 0),
        paymentStatus: po.paymentStatus,
      },
      afterPaymentSplit: {
        productPayablePaise: baseRec,
        allocatedExpenseTotalPaise: Number(po.allocatedExpenseTotalPaise ?? expTotal),
        totalLandedCostPaise: Number(po.totalLandedCostPaise ?? baseRec + expTotal),
        paidAmountPaise: planAlloc,
        balancePaise: Math.max(0, baseRec - Number(po.creditNoteAdjustedPaise || 0) - planAlloc),
        paymentStatus: baseRec > 0 && planAlloc >= baseRec ? 'paid' : planAlloc > 0 ? 'partial' : 'unpaid',
      },
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    dryRunOnly: true,
    mutationsExecuted: 0,
    orphanSummary: {
      orphanGrnCount: orphanGrns.length,
      orphanGrns: orphanGrns.map((g) => ({
        goodsReceiptId: String(g._id),
        receiptNumber: g.receiptNumber,
        missingPurchaseOrderId: String(g.purchaseOrderId),
        totalExpectedCostPaise: Number(g.totalExpectedCostPaise || 0),
        totalExpectedCostINR: fromPaise(g.totalExpectedCostPaise || 0),
      })),
      orphanBatchCount: orphanBatches.length,
      allOrphanBatchesEligibleForAuditedVoid: orphanBatchChecks.every((b) => b.eligibleForAuditedVoid),
      orphanBatchChecks,
      orphanExpenseCount: orphanExpenses.length,
      orphanExpenseTotalPaise: orphanExpenses.reduce((s, e) => s + Number(e.amountPaise || 0), 0),
      orphanPoIdsReferenced: [...orphanPoIdSet],
      recommendedVoidPolicy:
        'Prefer audited VOIDED/REVERSED status + quarantine batches + compensatory OUT StockMovement instead of hard deletes.',
    },
    paymentReallocationPlans: paymentPlans,
    poLandedAndBalances,
    supplierComparisons,
  };
}

async function runCli() {
  const envPath = path.resolve(process.cwd(), '.env');
  dotenv.config({ path: envPath });

  const outIdx = process.argv.indexOf('--out');
  const outPath = outIdx !== -1 ? process.argv[outIdx + 1] : null;

  const rawUri = process.env.STAGING_MONGODB_URI;
  const parsed = validateStagingConnectionUri(rawUri);
  if (parsed.protocol === 'mongodb+srv:') {
    const dnsServers = dns.getServers();
    if (!dnsServers.length || dnsServers.every((s) => s === '127.0.0.1' || s === '::1')) {
      dns.setServers(['8.8.8.8', '1.1.1.1']);
    }
  }

  const client = new MongoClient(rawUri.trim(), {
    readPreference: 'secondaryPreferred',
    retryWrites: false,
    serverSelectionTimeoutMS: 10000,
  });
  await client.connect();
  const db = client.db(parsed.dbName);

  try {
    const connStatus = await db.admin().command({ connectionStatus: 1, showPrivileges: true });
    assertStagingUserIsolated(connStatus);

    const [
      suppliers,
      purchaseOrders,
      goodsReceipts,
      batches,
      purchaseExpenses,
      supplierPayments,
      supplierReturns,
      products,
      stockMovements,
    ] = await Promise.all([
      db.collection('suppliers').find({}).toArray(),
      db.collection('purchaseorders').find({}).toArray(),
      db.collection('goodsreceipts').find({}).toArray(),
      db.collection('batches').find({}).toArray(),
      db.collection('purchaseexpenses').find({}).toArray(),
      db.collection('supplierpayments').find({}).toArray(),
      db.collection('supplierreturns').find({}).toArray(),
      db.collection('products').find({}).toArray(),
      db.collection('stockmovements').find({}).toArray(),
    ]);

    const report = buildSupplierPoReconciliationDryRun({
      suppliers,
      purchaseOrders,
      goodsReceipts,
      batches,
      purchaseExpenses,
      supplierPayments,
      supplierReturns,
      products,
      stockMovements,
    });

    const json = JSON.stringify(report, null, 2);
    if (outPath) {
      await fs.writeFile(outPath, json, 'utf8');
      console.log(`Read-only dry-run report written to ${outPath}`);
    } else {
      console.log(json);
    }
  } finally {
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((err) => {
    console.error('[dry-run-supplier-po-reconciliation]', err.message);
    process.exit(1);
  });
}
