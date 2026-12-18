/**
 * Phase 6 — Idempotent Historical Reconciliation & Financial Backfill Script (Staging Only)
 * -----------------------------------------------------------------------------------------
 * Usage:
 *   Dry-run (default, 0 mutations):
 *     node --import tsx server/scripts/reconcile-phase6-staging.mjs [--out path.json]
 *   Apply (requires BOTH flags + STAGING_MONGODB_URI scoped to aquagrow_staging / aquagrow_staging_user):
 *     node --import tsx server/scripts/reconcile-phase6-staging.mjs --apply --confirm-staging-reconcile YES [--out path.json]
 */

import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import {
  assertStagingUserIsolated,
  validateStagingConnectionUri,
} from './inspect-shop-erp-staging.mjs';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import { FinancialAccount } from '../models/financialAccount.js';
import { FinancialReconciliationItem } from '../models/financialReconciliationItem.js';
import { Batch, Product } from '../db.js';
import { AuditLog } from '../utils/auditLog.js';
import { recalculatePurchaseOrderPayableState, recalculateSupplierPayableState } from '../services/supplierPayableService.js';
import { recomputeProductProcurementSync } from '../services/procurementSyncService.js';
import { fromPaise } from '../utils/money.js';

const SHOP_TENANT_ID = 'shop';
const TARGET_MISSING_POS = [
  { id: '6b16c00b26b89815e57795b0', poNumber: 'PO-20261207-0003', kind: 'GRN_LINKED' },
  { id: '6b237bc6cb10b5b491d52df0', poNumber: 'PO-20261217-0001', kind: 'GRN_LINKED_DISCREPANCY' },
  { id: '6b13f91ff713ecc19d40898e', poNumber: 'PO-20261205-0001', kind: 'CANCELLED_ORPHAN_EXPENSE_PARENT' },
  { id: '6b16d537c39c6055f538efc6', poNumber: 'PO-20261207-0004', kind: 'CANCELLED_DUPLICATE_CLONE' },
];
const TARGET_SPAY_NUMBER = 'SPAY-20261217-0001';
const TARGET_SPAY_SPLIT = [
  { purchaseOrderId: '6b16baeb26b89815e57790ef', poNumber: 'PO-20261207-0002', amountPaise: 5306189 },
  { purchaseOrderId: '6b23812ccb10b5b491d5310f', poNumber: 'PO-20261217-0002', amountPaise: 4950000 },
];
const MISCLASSIFIED_EXPENSE_ID = '6b1668683cf991b1ba19c805';
const UNALLOCATED_ORPHAN_FREIGHT_IDS = ['6b1666713cf991b1ba19c731', '6b16d82cc39c6055f538f41d'];
const TARGET_PRODUCT_NAMES = ['Yeast', 'IFB Agro-1mm', 'IFB-Agro-2mm', 'Blanca-1mm', 'Blanca-2mm'];

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return null;
  return process.argv[idx + 1];
}

function toIstDateKey(dt) {
  const d = dt ? new Date(dt) : new Date();
  if (Number.isNaN(d.getTime())) return '2026-12-18';
  const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().slice(0, 10);
}

function pickPoSnapshotFromAuditLogs(auditLogs) {
  const priority = ['PO_CANCELLED', 'PO_ORDERED', 'PO_APPROVED', 'PO_CLONE', 'PO_CREATE'];
  for (const act of priority) {
    const found = [...auditLogs]
      .reverse()
      .find((l) => l.action === act && (l.after || l.before));
    if (found) return { action: found.action, doc: found.after || found.before };
  }
  return null;
}

export async function runPhase6Reconciliation({ apply = false, actorId = 'phase6-reconcile' } = {}) {
  const db = mongoose.connection.db;
  const now = new Date();

  const [
    suppliers,
    existingPos,
    grns,
    batches,
    purchaseExpenses,
    supplierPayments,
    products,
    invoices,
    payments,
    generalExpenses,
    dayCloses,
    auditLogs,
    existingAccounts,
    existingReconItems,
  ] = await Promise.all([
    db.collection('suppliers').find({}).toArray(),
    db.collection('purchaseorders').find({}).toArray(),
    db.collection('goodsreceipts').find({}).toArray(),
    db.collection('batches').find({}).toArray(),
    db.collection('purchaseexpenses').find({}).toArray(),
    db.collection('supplierpayments').find({}).toArray(),
    db.collection('products').find({}).toArray(),
    db.collection('invoices').find({}).toArray(),
    db.collection('payments').find({}).toArray(),
    db.collection('shopgeneralexpenses').find({}).toArray(),
    db.collection('daycloses').find({}).toArray(),
    db.collection('auditlogs').find({
      $or: [
        { documentId: { $in: TARGET_MISSING_POS.map((p) => new mongoose.Types.ObjectId(p.id)) } },
        { collection: 'supplierpayments' },
      ],
    }).toArray(),
    db.collection('financialaccounts').find({ tenantId: SHOP_TENANT_ID }).toArray(),
    db.collection('financialreconciliationitems').find({ tenantId: SHOP_TENANT_ID }).toArray(),
  ]);

  const poById = new Map(existingPos.map((p) => [String(p._id), p]));
  const grnByPoId = new Map();
  for (const g of grns) {
    const pid = g.purchaseOrderId ? String(g.purchaseOrderId) : '';
    if (!pid) continue;
    if (!grnByPoId.has(pid)) grnByPoId.set(pid, []);
    grnByPoId.get(pid).push(g);
  }
  const reconByKey = new Map(existingReconItems.map((r) => [r.queueKey, r]));

  const plan = {
    mode: apply ? 'APPLY' : 'DRY_RUN',
    executedAt: now.toISOString(),
    database: db.databaseName,
    mutations: {
      posRestored: [],
      grnsUpdated: [],
      batchesPoLinked: [],
      supplierPaymentsReallocated: [],
      expensesReclassifiedOrFlagged: [],
      productsSynced: [],
      accountsBootstrapped: [],
      reconciliationQueueInserted: [],
      supplierBalancesRecalculated: [],
    },
    beforeSummary: {
      purchaseOrdersCount: existingPos.length,
      orphanGrnsCount: grns.filter((g) => g.purchaseOrderId && !poById.has(String(g.purchaseOrderId))).length,
      orphanExpensesCount: purchaseExpenses.filter((e) => e.purchaseOrderId && !poById.has(String(e.purchaseOrderId))).length,
      sriRajasekarStoredPayablePaise: suppliers.find((s) => s.name === 'Sri Rajasekar')?.outstandingPayablePaise ?? 0,
      dayCloseStatus: dayCloses[0]?.status || null,
      financialAccountsCount: existingAccounts.length,
      reconciliationQueueCount: existingReconItems.length,
    },
    productChecklist: [],
    forensicNotes: [],
  };

  // 1. Plan & Apply Missing PO Restoration from reliable AuditLog snapshots
  for (const target of TARGET_MISSING_POS) {
    if (poById.has(target.id)) continue;
    const logsForPo = auditLogs.filter((l) => String(l.documentId) === target.id && l.collection === 'purchaseorders');
    const picked = pickPoSnapshotFromAuditLogs(logsForPo);
    if (!picked?.doc) {
      plan.forensicNotes.push(`NO_AUDIT_SNAPSHOT_FOR_${target.poNumber} (${target.id})`);
      continue;
    }

    const snap = JSON.parse(JSON.stringify(picked.doc));
    snap._id = new mongoose.Types.ObjectId(target.id);
    if (snap.supplierId) snap.supplierId = new mongoose.Types.ObjectId(String(snap.supplierId));
    if (snap.companyId) snap.companyId = new mongoose.Types.ObjectId(String(snap.companyId));
    snap.items = (snap.items || []).map((it) => ({
      ...it,
      _id: it._id ? new mongoose.Types.ObjectId(String(it._id)) : new mongoose.Types.ObjectId(),
      productId: new mongoose.Types.ObjectId(String(it.productId)),
      ...(it.companyId ? { companyId: new mongoose.Types.ObjectId(String(it.companyId)) } : {}),
      ...(it.brandId ? { brandId: new mongoose.Types.ObjectId(String(it.brandId)) } : {}),
    }));

    const linkedGrns = grnByPoId.get(target.id) || [];
    const linkedExps = purchaseExpenses.filter(
      (e) => String(e.purchaseOrderId) === target.id && e.status !== 'REVERSED' && String(e._id) !== MISCLASSIFIED_EXPENSE_ID
    );
    const activeExpSumPaise = linkedExps.reduce((s, e) => s + Number(e.amountPaise || 0), 0);

    if (target.kind === 'GRN_LINKED' || target.kind === 'GRN_LINKED_DISCREPANCY') {
      const receivedSum = linkedGrns.reduce((s, g) => s + Number(g.totalExpectedCostPaise || 0), 0) || Number(snap.totalExpectedAmountPaise || 0);
      snap.status = 'RECEIVED';
      snap.totalReceivedAmountPaise = receivedSum;
      snap.totalReceivedAmount = fromPaise(receivedSum);
      snap.confirmedPayablePaise = receivedSum;
      snap.allocatedExpenseTotalPaise = activeExpSumPaise;
      snap.totalLandedCostPaise = receivedSum + activeExpSumPaise;
      snap.receivedDate = linkedGrns[0]?.receiptDate || linkedGrns[0]?.receivedDate || snap.orderDate || now;
      snap.supplierInvoiceNumber = linkedGrns[0]?.supplierInvoiceNumber || snap.supplierInvoiceNumber;
      snap.supplierInvoiceDate = linkedGrns[0]?.supplierInvoiceDate || snap.supplierInvoiceDate;
      for (const it of snap.items) {
        const matchedGrnItems = linkedGrns.flatMap((g) => g.items || []).filter((gi) => String(gi.productId) === String(it.productId));
        const recPkg = matchedGrnItems.reduce((s, gi) => s + Number(gi.acceptedPackages ?? gi.acceptedQty ?? 0), 0);
        if (recPkg > 0) {
          it.receivedPackages = recPkg;
          it.receivedQty = recPkg;
        }
      }
      if (target.kind === 'GRN_LINKED_DISCREPANCY') {
        snap.reconciliationStatus = 'Discrepancy';
        snap.hasUnresolvedDiscrepancies = true;
        snap.notes = [
          snap.notes || '',
          '[Phase 6 Restored from AuditLog] Option B preserved GR-20261217-0001 stock; flag for owner verification against PO-20261217-0002 (GR-20261217-0002, identical Blanca 20 bags INR 49,500 received 23 min later).',
        ].filter(Boolean).join(' ');
      } else {
        snap.reconciliationStatus = 'Completed';
        snap.hasUnresolvedDiscrepancies = false;
        snap.notes = [
          snap.notes || '',
          '[Phase 6 Restored from AuditLog] Restored canonical PO matching GR-20261207-0002 (SRAFC/C3046) without duplicating inventory.',
        ].filter(Boolean).join(' ');
      }
    } else {
      // Cancelled / Duplicate Clone without GRN -> restore safely as CANCELLED so zero open commitments or liability are created
      snap.status = 'CANCELLED';
      snap.reconciliationStatus = 'Not Applicable';
      snap.hasUnresolvedDiscrepancies = false;
      snap.cancelledAt = snap.cancelledAt || now;
      snap.cancelledBy = snap.cancelledBy || actorId;
      snap.cancellationReason =
        target.kind === 'CANCELLED_ORPHAN_EXPENSE_PARENT'
          ? 'Historical cancelled draft restored for expense/shipment FK integrity (PO-20261205-0001)'
          : 'Duplicate cloned PO without GRNs restored as CANCELLED for shipment/expense FK integrity (PO-20261207-0004)';
    }
    snap.updatedBy = actorId;
    snap.updatedAt = now;

    plan.mutations.posRestored.push({
      _id: target.id,
      poNumber: target.poNumber,
      kind: target.kind,
      restoredStatus: snap.status,
      totalReceivedAmountPaise: snap.totalReceivedAmountPaise || 0,
      hasUnresolvedDiscrepancies: Boolean(snap.hasUnresolvedDiscrepancies),
    });

    if (apply) {
      await PurchaseOrder.collection.insertOne(snap);
      await AuditLog.create({
        tenantId: SHOP_TENANT_ID,
        action: 'PO_RECOVERED_FROM_AUDIT_PHASE6',
        userId: actorId,
        collection: 'purchaseorders',
        documentId: snap._id,
        before: null,
        after: snap,
        reason: `Phase 6 restoration of ${target.poNumber} from audit log (${picked.action}) preserving Option B inventory`,
      });
    }
  }

  // 2. Link missing poNumber on GoodsReceipts & missing purchaseOrderId on GRN-backed Batches
  const refreshedPos = apply ? await db.collection('purchaseorders').find({}).toArray() : [...existingPos];
  const refreshedPoMap = new Map(refreshedPos.map((p) => [String(p._id), p]));
  for (const planPo of plan.mutations.posRestored) {
    if (!refreshedPoMap.has(planPo._id)) {
      refreshedPoMap.set(planPo._id, { _id: new mongoose.Types.ObjectId(planPo._id), poNumber: planPo.poNumber });
    }
  }

  for (const g of grns) {
    const pid = g.purchaseOrderId ? String(g.purchaseOrderId) : '';
    const poDoc = pid ? refreshedPoMap.get(pid) : null;
    if (poDoc) {
      plan.mutations.grnsUpdated.push({
        grnId: String(g._id),
        receiptNumber: g.receiptNumber || g.grnNumber,
        linkedPoId: String(poDoc._id),
        linkedPoNumber: poDoc.poNumber,
      });
    }
  }

  const grnById = new Map(grns.map((g) => [String(g._id), g]));
  for (const b of batches) {
    if (!b.purchaseOrderId && b.goodsReceiptId) {
      const parentGrn = grnById.get(String(b.goodsReceiptId));
      if (parentGrn?.purchaseOrderId) {
        plan.mutations.batchesPoLinked.push({
          batchId: String(b._id),
          batchNumber: b.batchNumber,
          grnNumber: parentGrn.grnNumber || parentGrn.receiptNumber,
          purchaseOrderId: String(parentGrn.purchaseOrderId),
        });
        if (apply) {
          await Batch.updateOne(
            { _id: b._id },
            { $set: { purchaseOrderId: parentGrn.purchaseOrderId } }
          );
        }
      }
    }
  }

  // 3. Supplier Payment Allocation Correction (SPAY-20261217-0001 -> INR 53,061.89 + INR 49,500.00)
  const spay = supplierPayments.find((sp) => sp.paymentNumber === TARGET_SPAY_NUMBER);
  if (spay) {
    const currentAllocs = spay.poAllocations || [];
    const alreadyAligned =
      currentAllocs.length === 2 &&
      TARGET_SPAY_SPLIT.every((targetAlloc) =>
        currentAllocs.some(
          (a) =>
            String(a.purchaseOrderId) === targetAlloc.purchaseOrderId &&
            Number(a.allocatedAmountPaise) === targetAlloc.amountPaise
        )
      );

    if (!alreadyAligned) {
      plan.mutations.supplierPaymentsReallocated.push({
        paymentId: String(spay._id),
        paymentNumber: spay.paymentNumber,
        amountPaise: spay.amountPaise,
        beforeAllocations: currentAllocs.map((a) => ({
          purchaseOrderId: String(a.purchaseOrderId),
          allocatedAmountPaise: a.allocatedAmountPaise,
        })),
        afterAllocations: TARGET_SPAY_SPLIT,
      });

      if (apply) {
        const nextAllocs = TARGET_SPAY_SPLIT.map((a) => ({
          purchaseOrderId: new mongoose.Types.ObjectId(a.purchaseOrderId),
          allocatedAmountPaise: a.amountPaise,
          allocatedAmount: fromPaise(a.amountPaise),
        }));
        await SupplierPayment.updateOne(
          { _id: spay._id },
          {
            $set: {
              allocationMode: 'manual_multi_po',
              verificationStatus: spay.verificationStatus || 'VERIFIED',
              poAllocations: nextAllocs,
              notes: [
                spay.notes || '',
                '[Phase 6 Reconciled] Allocation split INR 53,061.89 (PO-20261207-0002) + INR 49,500.00 (PO-20261217-0002); no extra cash outflow created.',
              ].filter(Boolean).join(' '),
            },
            $unset: { purchaseOrderId: '' },
          }
        );
        await AuditLog.create({
          tenantId: SHOP_TENANT_ID,
          action: 'SUPPLIER_PAYMENT_ALLOCATION_RECONCILED',
          userId: actorId,
          collection: 'supplierpayments',
          documentId: spay._id,
          before: { poAllocations: spay.poAllocations },
          after: { poAllocations: nextAllocs },
          reason: 'Phase 6 allocation correction for SPAY-20261217-0001 across PO-20261207-0002 and PO-20261217-0002',
        });
      }
    }
  }

  // 4. Procurement Expense Reclassification (INR 103,000 + INR 7,600 orphan freight check)
  const misExpense = purchaseExpenses.find((e) => String(e._id) === MISCLASSIFIED_EXPENSE_ID);
  if (misExpense && misExpense.excludedFromLogisticsCost !== true) {
    plan.mutations.expensesReclassifiedOrFlagged.push({
      expenseId: MISCLASSIFIED_EXPENSE_ID,
      beforeCategory: misExpense.category,
      beforeStatus: misExpense.status || 'ACTIVE',
      afterCategory: 'reclassified_non_logistics',
      afterReclassificationStatus: 'RECLASSIFIED_PRODUCT_PURCHASE',
      excludedFromLogisticsCost: true,
      amountPaise: misExpense.amountPaise,
      notes: misExpense.notes,
    });
    if (apply) {
      await PurchaseExpense.updateOne(
        { _id: misExpense._id },
        {
          $set: {
            category: 'reclassified_non_logistics',
            reclassificationStatus: 'RECLASSIFIED_PRODUCT_PURCHASE',
            excludedFromLogisticsCost: true,
            status: 'REVERSED',
            reversedBy: actorId,
            reversedAt: now,
            reversalReason:
              'Phase 6 audited reclassification: INR 103,000 "Minaral & Medicine" is non-freight product purchase note on cancelled PO-20261205-0001; excluded from logistics without fabricating stock/liability/cash outflow.',
            correctionReason:
              'Misclassified as transport during early PO-20261205-0001 draft entry prior to itemized PO-20261207-0002 / GR-20261207-0001.',
            correctedBy: actorId,
            correctedAt: now,
          },
        }
      );
      await AuditLog.create({
        tenantId: SHOP_TENANT_ID,
        action: 'PURCHASE_EXPENSE_RECLASSIFIED_PHASE6',
        userId: actorId,
        collection: 'purchaseexpenses',
        documentId: misExpense._id,
        before: { category: misExpense.category, excludedFromLogisticsCost: misExpense.excludedFromLogisticsCost },
        after: { category: 'reclassified_non_logistics', reclassificationStatus: 'RECLASSIFIED_PRODUCT_PURCHASE', excludedFromLogisticsCost: true, status: 'REVERSED' },
        reason: 'Phase 6 audited reclassification of INR 103,000 "Minaral & Medicine" entry',
      });
    }
  }

  for (const expId of UNALLOCATED_ORPHAN_FREIGHT_IDS) {
    const expDoc = purchaseExpenses.find((e) => String(e._id) === expId);
    if (expDoc && expDoc.reclassificationStatus !== 'RECONCILIATION_REQUIRED') {
      plan.mutations.expensesReclassifiedOrFlagged.push({
        expenseId: expId,
        beforeCategory: expDoc.category,
        afterReclassificationStatus: 'RECONCILIATION_REQUIRED',
        amountPaise: expDoc.amountPaise,
        notes: expDoc.notes,
      });
      if (apply) {
        await PurchaseExpense.updateOne(
          { _id: expDoc._id },
          {
            $set: {
              reclassificationStatus: 'RECONCILIATION_REQUIRED',
              correctionReason: 'Unallocated freight on cancelled/duplicate PO using AP26TL3183 Sardhar — confirm whether duplicate or separate trip before allocation.',
            },
          }
        );
      }
    }
  }

  // 5. Canonical Payable Recalculation across all POs and Suppliers
  const supplierIdsToRecalc = [...new Set(refreshedPos.map((p) => String(p.supplierId)).filter(Boolean))];
  if (apply) {
    const finalPos = await db.collection('purchaseorders').find({}).toArray();
    for (const po of finalPos) {
      await recalculatePurchaseOrderPayableState(po._id);
    }
    for (const sid of supplierIdsToRecalc) {
      const updated = await recalculateSupplierPayableState(sid);
      plan.mutations.supplierBalancesRecalculated.push({
        supplierId: sid,
        supplierName: updated?.supplierName,
        totalPurchasedAmountPaise: updated?.balances?.totalPurchasedAmountPaise,
        totalPaidPaise: updated?.balances?.totalPaidPaise,
        outstandingPayablePaise: updated?.balances?.outstandingPayablePaise,
      });
    }
  }

  // 6. Product Master Procurement Sync Backfill (GRN-backed products + 5 target SKUs checklist)
  const productIdsWithGrns = [...new Set(grns.flatMap((g) => (g.items || []).map((i) => String(i.productId))))];
  for (const pid of productIdsWithGrns) {
    const prod = products.find((p) => String(p._id) === pid);
    if (!prod) continue;
    const syncNeeded =
      !prod.latestProcurementGoodsReceiptId ||
      !prod.latestPurchaseDate ||
      prod.latestPurchaseRatePaise == null;
    plan.mutations.productsSynced.push({
      productId: pid,
      productName: prod.name,
      syncNeededBefore: syncNeeded,
      taxVerifiedPreserved: prod.taxVerified === true,
    });
    if (apply) {
      await recomputeProductProcurementSync({ productId: pid });
    }
  }

  const finalProducts = apply ? await db.collection('products').find({}).toArray() : products;
  for (const targetName of TARGET_PRODUCT_NAMES) {
    const p = finalProducts.find((x) => x.name === targetName);
    const prodBatches = batches.filter((b) => p && String(b.productId) === String(p._id));
    plan.productChecklist.push({
      productName: targetName,
      found: Boolean(p),
      productId: p ? String(p._id) : null,
      stockQuantity: p?.stockQuantity ?? 0,
      batchesCount: prodBatches.length,
      latestPurchaseRatePaise: p?.latestPurchaseRatePaise ?? null,
      latestReceivedMrpPaise: p?.latestReceivedMrpPaise ?? null,
      latestBatchLandedCostPerPackagePaise: p?.latestBatchLandedCostPerPackagePaise ?? null,
      mrpPaise: p?.mrpPaise ?? (p?.mrp ? Math.round(Number(p.mrp) * 100) : null),
      hsnCode: p?.hsnCode || null,
      gstRate: p?.gstRate ?? null,
      taxVerified: p?.taxVerified === true,
      cashSellingRatePaise: p?.cashSellingRatePaise ?? null,
      creditSellingRatePaise: p?.creditSellingRatePaise ?? null,
      adminReviewActionRequired:
        !p
          ? 'CREATE_PRODUCT'
          : p.taxVerified !== true || !p.hsnCode || !p.cashSellingRatePaise
            ? 'ADMIN_PRICING_AND_TAX_REVIEW_REQUIRED'
            : 'VERIFIED',
    });
  }

  // 7. Bootstrap Unconfigured Shop Cash Counter ONLY (never fabricate non-zero or arbitrary Bank account)
  const existingCashCounter = existingAccounts.find((a) => a.accountType === 'CASH_COUNTER');
  if (!existingCashCounter) {
    plan.mutations.accountsBootstrapped.push({
      accountCode: 'CASH-MAIN',
      accountName: 'Shop Cash Counter',
      accountType: 'CASH_COUNTER',
      openingBalanceApproved: false,
      openingBalanceMode: 'UNCONFIGURED',
      openingBalancePaise: 0,
    });
    if (apply) {
      await FinancialAccount.updateOne(
        { tenantId: SHOP_TENANT_ID, accountCode: 'CASH-MAIN' },
        {
          $setOnInsert: {
            tenantId: SHOP_TENANT_ID,
            accountCode: 'CASH-MAIN',
            accountName: 'Shop Cash Counter',
            accountType: 'CASH_COUNTER',
            isDefaultCashCounter: true,
            isDefaultBank: false,
            isDefaultUpi: false,
            directToLinkedBank: false,
            openingBalancePaise: 0,
            openingBalance: 0,
            openingBalanceMode: 'UNCONFIGURED',
            openingBalanceApproved: false,
            openingBalanceNotes:
              'Unconfigured Shop Cash Counter created in Phase 6 backfill. Owner must explicitly verify opening cash (or approve INR 0.00) and select Cutoff vs Full Backfill mode.',
            currentBalancePaise: 0,
            currentBalance: 0,
            isActive: true,
            isSystem: true,
            auditHistory: [
              {
                action: 'PHASE6_BOOTSTRAP_UNCONFIGURED',
                actorId,
                at: now,
                reason: 'Initialized unconfigured Shop Cash Counter without fabricating balance',
                newBalancePaise: 0,
              },
            ],
            createdBy: actorId,
            createdByName: 'Phase 6 Reconcile',
          },
        },
        { upsert: true }
      );
    }
  }

  // 8. Build Historical Financial Register & Anomaly Reconciliation Queue (idempotent upserts by queueKey)
  const queueCandidates = [];
  const invById = new Map(invoices.map((inv) => [String(inv._id), inv]));

  // 8a. All 6 Farmer Payments (no financialAccountId / no opening cutoff configured yet)
  for (const pay of payments) {
    const inv = pay.invoiceId ? invById.get(String(pay.invoiceId)) : null;
    const isCash = pay.method === 'Cash';
    const srcMod = pay.paymentType === 'credit_recovery' ? 'FARMER_CREDIT_RECOVERY' : 'SALE_PAYMENT';
    queueCandidates.push({
      queueKey: `pay:${String(pay._id)}`,
      category: 'HISTORICAL_MONEY_MOVEMENT',
      sourceModule: srcMod,
      sourceId: String(pay._id),
      sourceNumber: pay.paymentNumber,
      transactionDate: pay.createdAt,
      transactionDateKey: toIstDateKey(pay.createdAt),
      direction: 'MONEY_IN',
      amountPaise: Number(pay.amountPaise || 0),
      amount: fromPaise(Number(pay.amountPaise || 0)),
      paymentMethod: pay.method || 'Cash',
      suggestedAccountType: isCash ? 'CASH_COUNTER' : 'BANK',
      counterpartyId: pay.farmerId ? String(pay.farmerId) : undefined,
      counterpartyName: inv?.farmerName || pay.notes || 'Farmer Payment',
      reasonCode: isCash ? 'UNCONFIGURED_CASH_OPENING_OR_CUTOFF' : 'MISSING_UPI_BANK_ACCOUNT_MAPPING',
      summary: `${pay.paymentNumber} (${pay.method} INR ${fromPaise(pay.amountPaise)}) for ${inv?.invoiceNumber || pay.notes || 'credit recovery'} — await Owner opening cutoff / destination bank verification before posting.`,
      evidence: {
        invoiceId: pay.invoiceId ? String(pay.invoiceId) : null,
        invoiceNumber: inv?.invoiceNumber || null,
        paymentType: pay.paymentType,
        originalTenantId: pay.tenantId,
        counterpartyType: 'FARMER',
        sourceEventKey: `hist-pay-${String(pay._id)}`,
      },
    });
  }

  // 8b. Verified Supplier Payment SPAY-20261217-0001 (UPI lacks bank mapping)
  if (spay) {
    queueCandidates.push({
      queueKey: `spay:${String(spay._id)}`,
      category: 'HISTORICAL_MONEY_MOVEMENT',
      sourceModule: 'SUPPLIER_PAYMENT',
      sourceId: String(spay._id),
      sourceNumber: spay.paymentNumber,
      transactionDate: spay.paidAt || spay.createdAt,
      transactionDateKey: toIstDateKey(spay.paidAt || spay.createdAt),
      direction: 'MONEY_OUT',
      amountPaise: Number(spay.amountPaise || 0),
      amount: fromPaise(Number(spay.amountPaise || 0)),
      paymentMethod: spay.method || 'UPI',
      suggestedAccountType: 'BANK',
      counterpartyId: String(spay.supplierId),
      counterpartyName: 'Sri Rajasekar',
      reasonCode: 'MISSING_BANK_ACCOUNT_MAPPING',
      summary: `${spay.paymentNumber} (INR 102,561.89 UPI) split across PO-20261207-0002 (INR 53,061.89) & PO-20261217-0002 (INR 49,500.00) — select actual payer Bank Account or mark Pre-Cutoff.`,
      evidence: {
        counterpartyType: 'SUPPLIER',
        sourceEventKey: `hist-spay-${String(spay._id)}`,
      },
    });
  }

  // 8c. Deleted SPAY-20261205-0001 audit clue (INR 100,300 UPI ref 350626646408 "Nellore")
  const deletedSpayAudit = auditLogs.find(
    (l) => l.collection === 'supplierpayments' && l.after?.paymentNumber === 'SPAY-20261205-0001'
  );
  if (deletedSpayAudit?.after) {
    const a = deletedSpayAudit.after;
    queueCandidates.push({
      queueKey: `audit-spay:${String(a._id)}`,
      category: 'DELETED_AUDIT_PAYMENT_CLUE',
      sourceModule: 'SUPPLIER_PAYMENT',
      sourceId: String(a._id),
      sourceNumber: a.paymentNumber,
      transactionDate: a.paidAt || deletedSpayAudit.createdAt,
      transactionDateKey: toIstDateKey(a.paidAt || deletedSpayAudit.createdAt),
      direction: 'NONE',
      amountPaise: Number(a.amountPaise || 0),
      amount: fromPaise(Number(a.amountPaise || 0)),
      paymentMethod: a.method || 'UPI',
      suggestedAccountType: 'NONE',
      counterpartyId: String(a.supplierId || ''),
      counterpartyName: 'Sri Rajasekar',
      reasonCode: 'DELETED_AUDIT_PAYMENT_CLUE',
      summary: `AuditLog shows deleted payment SPAY-20261205-0001 (INR 100,300 UPI ref ${a.referenceNumber || '350626646408'}, notes "${a.notes || ''}") not in supplierpayments — Owner confirm whether test entry or real transfer related to Mineral & Medicine.`,
      evidence: { auditLogId: String(deletedSpayAudit._id), referenceNumber: a.referenceNumber },
    });
  }

  // 8d. Approved Shop Rent Operating Expense EXP-20261210-0001 (INR 9,000 UPI lacks bank mapping)
  for (const ge of generalExpenses) {
    const isCash = ge.paymentMethod === 'Cash';
    queueCandidates.push({
      queueKey: `gexp:${String(ge._id)}`,
      category: 'HISTORICAL_MONEY_MOVEMENT',
      sourceModule: 'OPERATING_EXPENSE',
      sourceId: String(ge._id),
      sourceNumber: ge.expenseNumber,
      transactionDate: ge.expenseDate || ge.createdAt,
      transactionDateKey: ge.dateKey || toIstDateKey(ge.expenseDate),
      direction: 'MONEY_OUT',
      amountPaise: Number(ge.amountPaise || 0),
      amount: fromPaise(Number(ge.amountPaise || 0)),
      paymentMethod: ge.paymentMethod || 'UPI',
      suggestedAccountType: isCash ? 'CASH_COUNTER' : 'BANK',
      counterpartyName: ge.paidTo || ge.categoryLabel || 'Operating Expense',
      reasonCode: isCash ? 'UNCONFIGURED_CASH_OPENING_OR_CUTOFF' : 'MISSING_BANK_ACCOUNT_MAPPING',
      summary: `${ge.expenseNumber} (${ge.categoryLabel}: ${ge.description || ''}, INR ${fromPaise(ge.amountPaise)} ${ge.paymentMethod} to ${ge.paidTo || 'Vendor'}) — assign actual payer account or mark Pre-Cutoff.`,
      evidence: {
        counterpartyType: 'TRANSPORTER_OR_VENDOR',
        sourceEventKey: `hist-gexp-${String(ge._id)}`,
      },
    });
  }

  // 8e. Historical PurchaseExpenses (distinguish reclassified INR 103,000, unallocated AP26TL3183 INR 5,000, and allocated INR 9,000)
  for (const pe of purchaseExpenses) {
    const idStr = String(pe._id);
    const poDoc = pe.purchaseOrderId ? refreshedPoMap.get(String(pe.purchaseOrderId)) : null;
    if (idStr === MISCLASSIFIED_EXPENSE_ID) {
      queueCandidates.push({
        queueKey: `pexp:${idStr}`,
        category: 'PROCUREMENT_EXPENSE_ANOMALY',
        sourceModule: 'PROCUREMENT_EXPENSE',
        sourceId: idStr,
        sourceNumber: poDoc?.poNumber || 'PO-20261205-0001',
        transactionDate: pe.expenseDate,
        transactionDateKey: toIstDateKey(pe.expenseDate),
        direction: 'NONE',
        amountPaise: Number(pe.amountPaise || 0),
        amount: fromPaise(Number(pe.amountPaise || 0)),
        paymentMethod: pe.paymentMethod || 'Cash',
        suggestedAccountType: 'NONE',
        counterpartyName: 'Sri Rajasekar (Suspected) / Sardhar Note',
        reasonCode: 'MISCLASSIFIED_PRODUCT_PURCHASE',
        summary: `Reclassified INR 103,000 "Minaral & Medicine" entry off PO-20261205-0001. Excluded from logistics cost with 0 extra stock/liability/cash created; Owner confirm original supplier invoice & whether goods are already in PO-20261207-0002 / GR-20261207-0002.`,
        evidence: { vehicleNumber: pe.vehicleDetails?.vehicleNumber, driverName: pe.vehicleDetails?.driverName, notes: pe.notes },
      });
    } else if (UNALLOCATED_ORPHAN_FREIGHT_IDS.includes(idStr)) {
      queueCandidates.push({
        queueKey: `pexp:${idStr}`,
        category: 'PROCUREMENT_EXPENSE_ANOMALY',
        sourceModule: 'PROCUREMENT_EXPENSE',
        sourceId: idStr,
        sourceNumber: poDoc?.poNumber || String(pe.purchaseOrderId),
        transactionDate: pe.expenseDate,
        transactionDateKey: toIstDateKey(pe.expenseDate),
        direction: 'NONE',
        amountPaise: Number(pe.amountPaise || 0),
        amount: fromPaise(Number(pe.amountPaise || 0)),
        paymentMethod: pe.paymentMethod || 'Cash',
        suggestedAccountType: 'NONE',
        counterpartyName: pe.vehicleDetails?.driverName || 'Sardhar (AP26TL3183)',
        reasonCode: 'UNALLOCATED_CANCELLED_PO_FREIGHT',
        summary: `Unallocated INR ${fromPaise(pe.amountPaise)} ${pe.category} on cancelled PO (${poDoc?.poNumber || pe.purchaseOrderId}, truck AP26TL3183 Sardhar) — confirm if duplicate with PO-20261207-0002 (2x INR 2,500) before posting cash outflow.`,
        evidence: { vehicleDetails: pe.vehicleDetails, notes: pe.notes },
      });
    } else {
      queueCandidates.push({
        queueKey: `pexp:${idStr}`,
        category: 'HISTORICAL_MONEY_MOVEMENT',
        sourceModule: 'PROCUREMENT_EXPENSE',
        sourceId: idStr,
        sourceNumber: poDoc?.poNumber || String(pe.purchaseOrderId),
        transactionDate: pe.expenseDate,
        transactionDateKey: toIstDateKey(pe.expenseDate),
        direction: 'MONEY_OUT',
        amountPaise: Number(pe.amountPaise || 0),
        amount: fromPaise(Number(pe.amountPaise || 0)),
        paymentMethod: pe.paymentMethod || 'Cash',
        suggestedAccountType: 'CASH_COUNTER',
        counterpartyName: `${pe.vehicleDetails?.driverName || 'Transporter'} (${pe.vehicleDetails?.vehicleNumber || ''})`,
        reasonCode: 'MISSING_PAYMENT_VOUCHER_AND_CUTOFF',
        summary: `Allocated ${pe.category} INR ${fromPaise(pe.amountPaise)} on ${poDoc?.poNumber || pe.purchaseOrderId} has no Phase 2 ExpensePayment voucher or opening cutoff confirmation — verify trip & Cash/Bank account or mark Pre-Cutoff.`,
        evidence: {
          vehicleDetails: pe.vehicleDetails,
          counterpartyType: 'TRANSPORTER_OR_VENDOR',
          sourceEventKey: `hist-pexp-${idStr}`,
        },
      });
    }
  }

  // 8f. GR-20261217-0001 vs GR-20261217-0002 Duplicate-Delivery Verification Item
  const grn1217a = grns.find((g) => (g.receiptNumber || g.grnNumber) === 'GR-20261217-0001');
  if (grn1217a) {
    queueCandidates.push({
      queueKey: `grn-discrepancy:${String(grn1217a._id)}`,
      category: 'ORPHAN_GRN_DISCREPANCY',
      sourceModule: 'GOODS_RECEIPT',
      sourceId: String(grn1217a._id),
      sourceNumber: 'GR-20261217-0001 / PO-20261217-0001',
      transactionDate: grn1217a.receiptDate || grn1217a.createdAt,
      transactionDateKey: toIstDateKey(grn1217a.receiptDate || grn1217a.createdAt),
      direction: 'NONE',
      amountPaise: 4950000,
      amount: 49500,
      paymentMethod: 'N/A',
      suggestedAccountType: 'NONE',
      counterpartyId: String(grn1217a.supplierId),
      counterpartyName: 'Sri Rajasekar',
      reasonCode: 'POSSIBLE_DUPLICATE_RECEIPT_NEEDS_OWNER_VERIFICATION',
      summary: 'GR-20261217-0001 (20 bags Blanca-1mm/2mm INR 49,500, Vasu AP-26-27436, no supplier invoice #, no expiry) occurred 7 min before PO-20261217-0002 / GR-20261217-0002 (SUV/AUV-26346 DO521 Vasu AP-36-25437 INR 49,500). Stock preserved (Option B); Owner confirm physical 40 bags (1,000 kg) vs 20 bags (500 kg).',
      evidence: {
        grnId1: String(grn1217a._id),
        grnNumber2: 'GR-20261217-0002',
        conditionalBookedPayableIfBothGenuinePaise: 16011269,
        conditionalBookedPayableIfDuplicatePaise: 11061269,
      },
    });
  }

  // 8g. Rejected 2026-12-09 DayClose Unresolved Reconciliation Note
  for (const dc of dayCloses) {
    queueCandidates.push({
      queueKey: `dayclose:${String(dc._id)}`,
      category: 'DAYCLOSE_UNRESOLVED',
      sourceModule: 'DAY_CLOSE',
      sourceId: String(dc._id),
      sourceNumber: `DayClose ${dc.dateKey}`,
      transactionDate: dc.date,
      transactionDateKey: dc.dateKey,
      direction: 'NONE',
      amountPaise: Number(dc.upiTotalPaise || 0),
      amount: fromPaise(Number(dc.upiTotalPaise || 0)),
      paymentMethod: 'Cash / UPI',
      suggestedAccountType: 'NONE',
      counterpartyName: dc.submittedByName || 'Staff',
      reasonCode: 'REJECTED_DAYCLOSE_UNCONFIGURED_OPENING',
      summary: `Historical 2026-12-09 DayClose preserved as REJECTED ("Rejected by admin"). Recorded INR 1,909.30 UPI sale while INV-20261209-0002 (INR 1,997.26 UPI) posted 7 min later & openingCashPaise=0 — review and supersede with fresh closing after setup.`,
      evidence: { status: dc.status, salesTotalPaise: dc.salesTotalPaise, actualCashBalancePaise: dc.actualCashBalancePaise },
    });
  }

  // 8h. Historical oversold PRO SOFT batch anomaly (received 10, sold 12, avail 0)
  const oversoldProSoft = batches.find((b) => String(b._id) === '6b16bc7b26b89815e57792ec' && Number(b.soldQuantity) > Number(b.receivedQuantity));
  if (oversoldProSoft) {
    queueCandidates.push({
      queueKey: `batch-discrepancy:${String(oversoldProSoft._id)}`,
      category: 'PRODUCT_TAX_PRICING_REVIEW',
      sourceModule: 'BATCH',
      sourceId: String(oversoldProSoft._id),
      sourceNumber: `Batch ${oversoldProSoft.batchNumber} (PRO SOFT)`,
      transactionDate: oversoldProSoft.createdAt,
      transactionDateKey: toIstDateKey(oversoldProSoft.createdAt),
      direction: 'NONE',
      amountPaise: 0,
      amount: 0,
      paymentMethod: 'N/A',
      suggestedAccountType: 'NONE',
      counterpartyName: 'PRO SOFT (CPF-005)',
      reasonCode: 'HISTORICAL_OVERSOLD_BATCH_ANOMALY',
      summary: `PRO SOFT batch ${oversoldProSoft.batchNumber} shows receivedQuantity=10, soldQuantity=12, availableQuantity=0 due to historical manual audit adjustment prior to Phase 4B. Inspect & adjust if needed.`,
      evidence: { receivedQuantity: oversoldProSoft.receivedQuantity, soldQuantity: oversoldProSoft.soldQuantity, availableQuantity: oversoldProSoft.availableQuantity },
    });
  }

  for (const cand of queueCandidates) {
    if (!reconByKey.has(cand.queueKey)) {
      plan.mutations.reconciliationQueueInserted.push({
        queueKey: cand.queueKey,
        category: cand.category,
        sourceNumber: cand.sourceNumber,
        amountPaise: cand.amountPaise,
        reasonCode: cand.reasonCode,
      });
      if (apply) {
        await FinancialReconciliationItem.updateOne(
          { tenantId: SHOP_TENANT_ID, queueKey: cand.queueKey },
          {
            $setOnInsert: {
              tenantId: SHOP_TENANT_ID,
              ...cand,
              status: 'RECONCILIATION_REQUIRED',
              auditHistory: [
                {
                  action: 'PHASE6_QUEUED_FOR_RECONCILIATION',
                  actorId,
                  actorName: 'Phase 6 Reconcile',
                  at: now,
                  reason: cand.reasonCode,
                },
              ],
            },
          },
          { upsert: true }
        );
      }
    }
  }

  // Final assertion summary for post-apply check
  if (apply) {
    const [afterPos, afterGrns, afterExpenses, afterSuppliers, afterDayClose, afterRecon] = await Promise.all([
      db.collection('purchaseorders').countDocuments(),
      db.collection('goodsreceipts').find({}).toArray(),
      db.collection('purchaseexpenses').find({ excludedFromLogisticsCost: { $ne: true }, status: { $ne: 'REVERSED' } }).toArray(),
      db.collection('suppliers').find({}).toArray(),
      db.collection('daycloses').findOne({ dateKey: '2026-12-09' }),
      db.collection('financialreconciliationitems').countDocuments({ tenantId: SHOP_TENANT_ID, status: 'RECONCILIATION_REQUIRED' }),
    ]);
    const finalPoSet = new Set((await db.collection('purchaseorders').find({}, { projection: { _id: 1 } }).toArray()).map((x) => String(x._id)));
    plan.afterSummary = {
      purchaseOrdersCount: afterPos,
      orphanGrnsCount: afterGrns.filter((g) => g.purchaseOrderId && !finalPoSet.has(String(g.purchaseOrderId))).length,
      activeLogisticsExpensesCount: afterExpenses.length,
      activeLogisticsExpensesPaise: afterExpenses.reduce((s, e) => s + Number(e.amountPaise || 0), 0),
      sriRajasekarStoredPayablePaise: afterSuppliers.find((s) => s.name === 'Sri Rajasekar')?.outstandingPayablePaise ?? 0,
      dayCloseStatusPreserved: afterDayClose?.status,
      dayCloseIsApproved: afterDayClose?.isApproved,
      reconciliationQueuePendingCount: afterRecon,
    };
  }

  return plan;
}

async function runCli() {
  if (!process.env.STAGING_MONGODB_URI) {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    dotenv.config({ path: path.resolve(__dirname, '../.env') });
    dotenv.config({ path: path.resolve(__dirname, '../../.env') });
  }

  const apply = process.argv.includes('--apply');
  const confirm = getArgValue('--confirm-staging-reconcile') === 'YES';
  const outPath = getArgValue('--out');

  if (apply && !confirm) {
    throw new Error('Explicit confirmation required for mutations: pass --apply --confirm-staging-reconcile YES');
  }

  const uri = process.env.STAGING_MONGODB_URI || '';
  validateStagingConnectionUri(uri);

  const currentDns = dns.getServers();
  if (uri.startsWith('mongodb+srv://') && currentDns.every((ip) => ip === '127.0.0.1' || ip === '::1')) {
    dns.setServers(['8.8.8.8', '1.1.1.1']);
  }

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 20000,
    readPreference: 'primary',
    retryWrites: false,
  });

  try {
    const statusDoc = await mongoose.connection.db.command({ connectionStatus: 1, showPrivileges: true });
    assertStagingUserIsolated(statusDoc);
    const result = await runPhase6Reconciliation({ apply });
    const json = JSON.stringify(result, null, 2);
    if (outPath) {
      const resolved = path.resolve(outPath);
      fs.writeFileSync(resolved, json, 'utf8');
      console.log(`PHASE6_REPORT_WRITTEN: ${resolved}`);
    } else {
      console.log(json);
    }
  } finally {
    await mongoose.disconnect();
  }
}

const isMainModule =
  process.argv[1] &&
  import.meta.url.endsWith(path.basename(process.argv[1]).replace(/\\/g, '/'));

if (isMainModule) {
  runCli().catch((err) => {
    console.error('[reconcile-phase6-staging]', err?.message || err);
    process.exit(1);
  });
}
