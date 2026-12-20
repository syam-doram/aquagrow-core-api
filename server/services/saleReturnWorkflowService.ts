/**
 * Farmer Product Returns, Inspection, Batch/Quarantine Disposition,
 * Completed-Culture Statement Revision & Inventory Quarantine Write-Off Service.
 */
import mongoose from 'mongoose';
import { Batch, Invoice, LedgerEntry, Product } from '../db.js';
import { ShopCulture } from '../models/culture.js';
import { InventoryQuarantine } from '../models/inventoryQuarantine.js';
import { SaleReturn } from '../models/saleReturn.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { StockMovement } from '../models/stockMovement.js';
import { logAudit } from '../utils/auditLog.js';
import { computeLinePricingPaise, divideBigIntHalfAway, fromPaise, multiplyRatePaiseByQty, toPaise } from '../utils/money.js';
import { isFinancialAuthorized, serializeInvoices } from '../utils/serializer.js';
import { withTransaction } from '../utils/transaction.js';
import { postFinancialTransaction } from './cashBankService.js';
import { ErpError } from './erpErrors.js';
import { getFarmerOutstandingPaise } from './farmerCreditService.js';
import { restoreStockToBatches } from './inventoryService.js';
import { getIstDateKey, nextSequenceNumber } from './sequenceService.js';

export type ReturnConditionGrade =
  | 'SEALED_SALEABLE'
  | 'OPENED'
  | 'DAMAGED'
  | 'EXPIRED'
  | 'BATCH_UNCERTAIN';

const VALID_GRADES = new Set<ReturnConditionGrade>([
  'SEALED_SALEABLE',
  'OPENED',
  'DAMAGED',
  'EXPIRED',
  'BATCH_UNCERTAIN',
]);

function isQueryable(Model: any): boolean {
  return mongoose.connection.readyState === 1 || Boolean(Model?.find?.mock || Model?.findOne?.mock);
}

export function normalizeConditionGrade(grade?: unknown, legacyCondition?: unknown): ReturnConditionGrade {
  const g = String(grade || '').toUpperCase() as ReturnConditionGrade;
  if (VALID_GRADES.has(g)) return g;
  if (legacyCondition === 'expired') return 'EXPIRED';
  if (legacyCondition === 'damaged') return 'DAMAGED';
  return 'SEALED_SALEABLE';
}

export function gradeToLegacyCondition(grade: ReturnConditionGrade): 'resalable' | 'damaged' | 'expired' {
  if (grade === 'SEALED_SALEABLE') return 'resalable';
  if (grade === 'EXPIRED') return 'expired';
  return 'damaged';
}

export function computeHistoricalItemReturnBreakdown(params: {
  invItem: any;
  returnQty: number;
  previouslyReturned: { qty: number; taxablePaise: number; gstPaise: number; totalPaise: number; discSharePaise: number };
}) {
  const { invItem, returnQty, previouslyReturned } = params;
  const invQty = Number(invItem.quantity || 0);
  const returnableQty = Math.max(0, invQty - previouslyReturned.qty);
  const ratePaise = Number(invItem.unitPricePaise ?? invItem.approvedRatePaise ?? toPaise(invItem.unitPrice || 0));

  let refundTaxablePaise: number;
  let refundGstPaise: number;
  let refundLineTotalPaise: number;
  let appliedDiscountSharePaise = 0;

  if (invItem.totalPaise != null && invItem.taxableAmountPaise != null && invQty > 0) {
    const lineTotalOrig = Number(invItem.totalPaise);
    const lineTaxOrig = Number(invItem.taxableAmountPaise);
    const lineGstOrig = Number(invItem.gstAmountPaise ?? Math.max(0, lineTotalOrig - lineTaxOrig));
    const lineDiscOrig = Number(
      invItem.discountAmountPaise ??
        (Number(invItem.productDiscountPaise || 0) + Number(invItem.allocatedBillDiscountPaise || 0))
    );

    if (Math.abs(returnQty - returnableQty) <= 1e-6) {
      refundLineTotalPaise = Math.max(0, lineTotalOrig - previouslyReturned.totalPaise);
      refundTaxablePaise = Math.max(0, lineTaxOrig - previouslyReturned.taxablePaise);
      refundGstPaise = Math.max(0, refundLineTotalPaise - refundTaxablePaise);
      appliedDiscountSharePaise = Math.max(0, lineDiscOrig - previouslyReturned.discSharePaise);
    } else {
      const qtyScaled = BigInt(Math.round(returnQty * 1_000_000));
      const invQtyScaled = BigInt(Math.max(1, Math.round(invQty * 1_000_000)));
      refundLineTotalPaise = divideBigIntHalfAway(BigInt(lineTotalOrig) * qtyScaled, invQtyScaled);
      refundGstPaise = divideBigIntHalfAway(BigInt(lineGstOrig) * qtyScaled, invQtyScaled);
      refundTaxablePaise = Math.max(0, refundLineTotalPaise - refundGstPaise);
      appliedDiscountSharePaise = divideBigIntHalfAway(BigInt(lineDiscOrig) * qtyScaled, invQtyScaled);
    }
  } else {
    const calc = computeLinePricingPaise({
      ratePaise,
      quantity: returnQty,
      discountPercent: invItem.discountPercent || 0,
      gstPercent: invItem.gstPercent || 0,
      gstInclusive: invItem.gstInclusive !== false,
    });
    refundTaxablePaise = calc.taxablePaise;
    refundGstPaise = calc.gstPaise;
    refundLineTotalPaise = calc.totalPaise;
  }

  const baseFactor = invItem.baseQuantity && invQty > 0 ? Number(invItem.baseQuantity) / invQty : 1;
  const baseReturnQty = Math.round(returnQty * baseFactor * 1_000_000) / 1_000_000;

  let invTotalCostPaise = Number(invItem.costExclGstSnapshotPaise ?? invItem.costSnapshotPaise ?? 0);
  if (invTotalCostPaise <= 0 && Array.isArray(invItem.batchAllocations)) {
    invTotalCostPaise = invItem.batchAllocations.reduce(
      (s: number, a: any) => s + multiplyRatePaiseByQty(Number(a.unitCostPaise || 0), Number(a.quantity || 0)),
      0
    );
  }
  const returnedCostPaise =
    invTotalCostPaise > 0 && invQty > 0
      ? divideBigIntHalfAway(BigInt(invTotalCostPaise) * BigInt(Math.round(returnQty * 1_000_000)), BigInt(Math.max(1, Math.round(invQty * 1_000_000))))
      : 0;
  const unitCostSnapshotPaise = baseReturnQty > 0 && returnedCostPaise > 0 ? Math.round(returnedCostPaise / baseReturnQty) : 0;

  return {
    ratePaise,
    taxablePaise: refundTaxablePaise,
    gstPaise: refundGstPaise,
    totalPaise: refundLineTotalPaise,
    appliedDiscountSharePaise,
    baseReturnQty,
    returnedCostPaise,
    unitCostSnapshotPaise,
  };
}

export async function listReturnEligibleInvoices(params: {
  farmerId?: string;
  cultureId?: string;
  invoiceId?: string;
  userRole?: string;
}) {
  const filter: any = { status: { $nin: ['cancelled', 'draft', 'void', 'rejected'] } };
  if (params.invoiceId && mongoose.Types.ObjectId.isValid(params.invoiceId)) {
    filter._id = params.invoiceId;
  }
  if (params.farmerId) filter.farmerId = String(params.farmerId);
  if (params.cultureId && mongoose.Types.ObjectId.isValid(params.cultureId)) {
    filter.cultureId = params.cultureId;
  }

  const invoices: any[] = await Invoice.find(filter)
    .populate('items.productId', 'name code category isReturnable baseStockUnit')
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();

  if (invoices.length === 0) return [];

  const invIds = invoices.map((inv) => inv._id);
  const returns: any[] = isQueryable(SaleReturn)
    ? await SaleReturn.find({
        invoiceId: { $in: invIds },
        approvalStatus: { $nin: ['REJECTED', 'REVERSED'] },
        refundStatus: { $ne: 'rejected' },
      })
        .select('invoiceId approvalStatus refundStatus items')
        .lean()
    : [];

  const approvedByInvProd = new Map<string, number>();
  const pendingByInvProd = new Map<string, number>();
  for (const r of returns) {
    const isPending = r.approvalStatus === 'PENDING_APPROVAL' || r.refundStatus === 'pending_approval';
    const map = isPending ? pendingByInvProd : approvedByInvProd;
    for (const it of r.items || []) {
      const k = `${String(r.invoiceId)}::${String(it.productId)}`;
      map.set(k, (map.get(k) || 0) + Number(it.quantity || 0));
    }
  }

  const safeInvoices = serializeInvoices(invoices, params.userRole);
  return safeInvoices.map((inv: any) => {
    const items = (inv.items || []).map((it: any) => {
      const pid = String(it.productId?._id || it.productId);
      const k = `${String(inv._id)}::${pid}`;
      const billedQty = Number(it.quantity || 0);
      const approvedQty = approvedByInvProd.get(k) || 0;
      const pendingQty = pendingByInvProd.get(k) || 0;
      const returnableQty = Math.max(0, Math.round((billedQty - approvedQty - pendingQty) * 1_000_000) / 1_000_000);
      const prodObj = it.productId && typeof it.productId === 'object' ? it.productId : {};
      return {
        ...it,
        productId: pid,
        productName: it.productName || prodObj.name || 'Product',
        isReturnable: prodObj.isReturnable !== false,
        billedQuantity: billedQty,
        approvedReturnedQuantity: approvedQty,
        pendingReturnedQuantity: pendingQty,
        remainingReturnableQuantity: returnableQty,
      };
    });
    return {
      ...inv,
      items,
      hasReturnableItems: items.some((x: any) => x.isReturnable && x.remainingReturnableQuantity > 0),
    };
  });
}

export async function createSaleReturnRequest(params: {
  tenantId?: string;
  invoiceId: string;
  items: Array<{ productId: string; quantity: number; conditionGrade?: ReturnConditionGrade; condition?: string; batchId?: string }>;
  refundMethod?: 'Cash' | 'Credit Adjustment' | 'UPI' | 'Bank';
  returnDate?: string | Date;
  reason: string;
  idempotencyKey?: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  const tenantId = params.tenantId || 'shop';
  const refundMethod = params.refundMethod || 'Credit Adjustment';
  const reason = String(params.reason || '').trim();
  if (!reason) throw new ErpError(400, 'RETURN_REASON_REQUIRED', 'Return reason is required.');
  if (!Array.isArray(params.items) || params.items.length === 0) {
    throw new ErpError(400, 'INVALID_RETURN', 'At least one return item is required.');
  }
  const cleanKey = params.idempotencyKey ? String(params.idempotencyKey).trim() : undefined;
  const retDate = params.returnDate ? new Date(params.returnDate) : new Date();
  if (Number.isNaN(retDate.getTime())) throw new ErpError(400, 'INVALID_RETURN_DATE', 'Invalid return date.');

  return withTransaction(async (session) => {
    if (cleanKey) {
      const existing: any = await SaleReturn.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existing) return { saleReturn: existing, _idempotent: true };
    }

    const invoice: any = await Invoice.findById(params.invoiceId).session(session);
    if (!invoice) throw new ErpError(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
    if (invoice.status === 'cancelled') {
      throw new ErpError(400, 'INVOICE_CANCELLED', 'Cannot request a return against a cancelled invoice.');
    }
    if ((invoice.customerType === 'walk_in' || invoice.farmerId === 'WALK_IN') && refundMethod === 'Credit Adjustment') {
      throw new ErpError(400, 'WALKIN_CREDIT_REFUND_INVALID', 'Walk-in cash invoices require Cash, UPI, or Bank refund.');
    }

    const priorReturns: any[] = await SaleReturn.find({
      invoiceId: invoice._id,
      approvalStatus: { $nin: ['REJECTED', 'REVERSED'] },
      refundStatus: { $ne: 'rejected' },
    }).session(session);

    const priorMap = new Map<string, { qty: number; taxablePaise: number; gstPaise: number; totalPaise: number; discSharePaise: number }>();
    for (const pr of priorReturns) {
      for (const it of pr.items || []) {
        const pid = String(it.productId);
        const cur = priorMap.get(pid) || { qty: 0, taxablePaise: 0, gstPaise: 0, totalPaise: 0, discSharePaise: 0 };
        cur.qty += Number(it.quantity || 0);
        cur.taxablePaise += Number(it.taxableAdjustmentPaise || 0);
        cur.gstPaise += Number(it.gstAdjustmentPaise || 0);
        cur.totalPaise += Number(it.refundAmountPaise ?? toPaise(it.refundAmount || 0));
        cur.discSharePaise += Number(it.appliedDiscountSharePaise || 0);
        priorMap.set(pid, cur);
      }
    }

    const returnItems: any[] = [];
    let subtotalRefundPaise = 0;
    let gstAdjustmentPaise = 0;
    let totalRefundPaise = 0;

    for (const rawItem of params.items) {
      const qty = Number(rawItem.quantity);
      if (!rawItem.productId || !Number.isFinite(qty) || qty <= 0) {
        throw new ErpError(400, 'INVALID_RETURN_ITEM', 'Valid productId and positive quantity are required.');
      }
      const invItem = invoice.items.find((i: any) => String(i.productId) === String(rawItem.productId));
      if (!invItem) {
        throw new ErpError(400, 'PRODUCT_NOT_ON_INVOICE', `Product ${rawItem.productId} is not on invoice ${invoice.invoiceNumber}.`);
      }

      const prod: any = await Product.findById(invItem.productId).session(session);
      if (prod && prod.isReturnable === false) {
        throw new ErpError(422, 'PRODUCT_NOT_RETURNABLE', `Product "${prod.name}" is marked non-returnable.`);
      }

      const pid = String(invItem.productId);
      const invQty = Number(invItem.quantity || 0);
      const prev = priorMap.get(pid) || { qty: 0, taxablePaise: 0, gstPaise: 0, totalPaise: 0, discSharePaise: 0 };
      const remainingQty = invQty - prev.qty;
      if (qty > remainingQty + 1e-6) {
        throw new ErpError(
          409,
          'RETURN_QUANTITY_EXCEEDED',
          `Requested return quantity ${qty} exceeds remaining returnable quantity (${remainingQty}) for ${invItem.productName}.`
        );
      }

      const calc = computeHistoricalItemReturnBreakdown({ invItem, returnQty: qty, previouslyReturned: prev });
      priorMap.set(pid, {
        qty: prev.qty + qty,
        taxablePaise: prev.taxablePaise + calc.taxablePaise,
        gstPaise: prev.gstPaise + calc.gstPaise,
        totalPaise: prev.totalPaise + calc.totalPaise,
        discSharePaise: prev.discSharePaise + calc.appliedDiscountSharePaise,
      });

      const grade = normalizeConditionGrade(rawItem.conditionGrade, rawItem.condition);
      const allocBatch = invItem.batchAllocations?.[0] || {};
      const batchId = rawItem.batchId || invItem.batchId || allocBatch.batchId;

      subtotalRefundPaise += calc.taxablePaise;
      gstAdjustmentPaise += calc.gstPaise;
      totalRefundPaise += calc.totalPaise;

      returnItems.push({
        productId: invItem.productId,
        productName: invItem.productName || prod?.name || 'Product',
        hsnCode: invItem.hsnCode || prod?.hsnCode,
        quantity: qty,
        baseQuantity: calc.baseReturnQty,
        unit: invItem.unit || prod?.baseStockUnit || 'kg',
        rate: fromPaise(calc.ratePaise),
        ratePaise: calc.ratePaise,
        appliedDiscountSharePaise: calc.appliedDiscountSharePaise,
        taxableAdjustmentPaise: calc.taxablePaise,
        gstPercent: invItem.gstPercent || 0,
        gstAdjustmentPaise: calc.gstPaise,
        refundAmount: fromPaise(calc.totalPaise),
        refundAmountPaise: calc.totalPaise,
        ...(batchId ? { batchId } : {}),
        ...(invItem.batchNumber || allocBatch.batchNumber ? { batchNumber: invItem.batchNumber || allocBatch.batchNumber } : {}),
        ...(allocBatch.expiryDate ? { expiryDateSnapshot: allocBatch.expiryDate } : {}),
        condition: gradeToLegacyCondition(grade),
        conditionGrade: grade,
        stockDisposition: 'PENDING_INSPECTION',
        unitCostSnapshotPaise: calc.unitCostSnapshotPaise,
        returnedCostPaise: 0,
      });
    }

    const returnNumber = await nextSequenceNumber('RET', { tenantId, dateScope: 'day', session });
    const [created] = await SaleReturn.create(
      [
        {
          tenantId,
          invoiceId: invoice._id,
          farmerId: invoice.farmerId,
          cultureId: invoice.cultureId,
          returnNumber,
          items: returnItems,
          subtotalRefundPaise,
          gstAdjustmentPaise,
          totalRefund: fromPaise(totalRefundPaise),
          totalRefundPaise,
          refundMethod,
          returnDate: retDate,
          dateKey: getIstDateKey(retDate),
          approvalStatus: 'PENDING_APPROVAL',
          refundStatus: 'pending_approval',
          requiresAdminApproval: true,
          reason,
          submittedBy: params.actorId,
          submittedByName: params.actorName || params.actorId,
          submittedAt: new Date(),
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
          createdBy: params.actorId,
        },
      ],
      { session }
    );

    await logAudit({
      tenantId,
      action: 'SALE_RETURN_REQUESTED',
      userId: params.actorId,
      collection: 'salereturns',
      documentId: created._id,
      before: null,
      after: created.toObject(),
      reason,
      session,
    });

    return { saleReturn: created, _idempotent: false };
  });
}

export async function inspectAndApproveSaleReturn(params: {
  tenantId?: string;
  returnId: string;
  inspectedItems?: Array<{ productId: string; conditionGrade: ReturnConditionGrade }>;
  refundMethod?: 'Cash' | 'Credit Adjustment' | 'UPI' | 'Bank';
  financialAccountId?: string;
  inspectionNotes?: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!isFinancialAuthorized(params.actorRole)) {
    throw new ErpError(403, 'FINANCIAL_AUTH_REQUIRED', 'Financial Admin authorization is required to inspect and approve product returns.');
  }
  const tenantId = params.tenantId || 'shop';

  return withTransaction(async (session) => {
    const saleReturn: any = await SaleReturn.findById(params.returnId).session(session);
    if (!saleReturn) throw new ErpError(404, 'RETURN_NOT_FOUND', 'Sales return request not found.');
    if (saleReturn.approvalStatus === 'APPROVED' && saleReturn.refundStatus === 'processed') {
      return { saleReturn, _idempotent: true };
    }
    if (saleReturn.approvalStatus === 'REJECTED' || saleReturn.approvalStatus === 'REVERSED') {
      throw new ErpError(409, 'INVALID_RETURN_STATE', `Cannot approve return ${saleReturn.returnNumber} in status ${saleReturn.approvalStatus}.`);
    }

    const before = saleReturn.toObject();
    const invoice: any = await Invoice.findById(saleReturn.invoiceId).session(session);
    if (!invoice) throw new ErpError(404, 'INVOICE_NOT_FOUND', 'Original invoice not found.');
    if (invoice.status === 'cancelled') {
      throw new ErpError(409, 'INVOICE_CANCELLED', 'Original invoice was cancelled; reject this pending return.');
    }

    const refundMethod = params.refundMethod || saleReturn.refundMethod || 'Credit Adjustment';
    const isWalkInInv = invoice.customerType === 'walk_in' || invoice.farmerId === 'WALK_IN';
    if (isWalkInInv && refundMethod === 'Credit Adjustment') {
      throw new ErpError(400, 'WALKIN_CREDIT_REFUND_INVALID', 'Walk-in invoices require Cash, UPI, or Bank refund.');
    }

    // Re-check atomic over-return limit against all ALREADY APPROVED returns
    const approvedOthers: any[] = await SaleReturn.find({
      _id: { $ne: saleReturn._id },
      invoiceId: invoice._id,
      approvalStatus: 'APPROVED',
      refundStatus: { $ne: 'rejected' },
    }).session(session);

    const otherApprovedQty = new Map<string, number>();
    for (const r of approvedOthers) {
      for (const it of r.items || []) {
        const k = String(it.productId);
        otherApprovedQty.set(k, (otherApprovedQty.get(k) || 0) + Number(it.quantity || 0));
      }
    }

    const overrideMap = new Map<string, ReturnConditionGrade>();
    for (const ov of params.inspectedItems || []) {
      if (ov.productId && VALID_GRADES.has(ov.conditionGrade)) {
        overrideMap.set(String(ov.productId), ov.conditionGrade);
      }
    }

    const creditNoteNumber = saleReturn.creditNoteNumber || (await nextSequenceNumber('CN', { tenantId, dateScope: 'day', session }));

    for (const retItem of saleReturn.items || []) {
      const pid = String(retItem.productId);
      const invItem = invoice.items.find((i: any) => String(i.productId) === pid);
      if (!invItem) throw new ErpError(400, 'PRODUCT_NOT_ON_INVOICE', `Product ${pid} missing from invoice.`);
      const invQty = Number(invItem.quantity || 0);
      const prevAppr = otherApprovedQty.get(pid) || 0;
      const qty = Number(retItem.quantity || 0);
      if (prevAppr + qty > invQty + 1e-6) {
        throw new ErpError(409, 'RETURN_QUANTITY_EXCEEDED', `Concurrent return limit exceeded for ${retItem.productName}.`);
      }
      otherApprovedQty.set(pid, prevAppr + qty);

      const finalGrade = overrideMap.get(pid) || normalizeConditionGrade(retItem.conditionGrade, retItem.condition);
      retItem.conditionGrade = finalGrade;
      retItem.condition = gradeToLegacyCondition(finalGrade);

      const baseQty = Number(retItem.baseQuantity || qty);
      let invTotalCostP = Number(invItem.costExclGstSnapshotPaise ?? invItem.costSnapshotPaise ?? 0);
      if (invTotalCostP <= 0 && Array.isArray(invItem.batchAllocations)) {
        invTotalCostP = invItem.batchAllocations.reduce(
          (s: number, a: any) => s + multiplyRatePaiseByQty(Number(a.unitCostPaise || 0), Number(a.quantity || 0)),
          0
        );
      }
      const lineCostP =
        invTotalCostP > 0 && invQty > 0
          ? divideBigIntHalfAway(BigInt(invTotalCostP) * BigInt(Math.round(qty * 1_000_000)), BigInt(Math.max(1, Math.round(invQty * 1_000_000))))
          : 0;
      const unitCostP = baseQty > 0 && lineCostP > 0 ? Math.round(lineCostP / baseQty) : Number(retItem.unitCostSnapshotPaise || 0);
      retItem.unitCostSnapshotPaise = unitCostP;
      retItem.returnedCostPaise = lineCostP;

      if (finalGrade === 'SEALED_SALEABLE') {
        // Verify original batch is NOT expired before restoring sellable stock
        const allocs = Array.isArray(invItem.batchAllocations) ? invItem.batchAllocations : [];
        const targetIds = allocs.map((a: any) => a.batchId).filter(Boolean);
        if (targetIds.length === 0 && (retItem.batchId || invItem.batchId)) {
          targetIds.push(retItem.batchId || invItem.batchId);
        }
        if (targetIds.length > 0 && isQueryable(Batch)) {
          const batches: any[] = await Batch.find({ _id: { $in: targetIds } }).session(session).lean();
          for (const b of batches) {
            if (b.expiryDate && new Date(b.expiryDate).getTime() <= Date.now()) {
              throw new ErpError(
                422,
                'BATCH_EXPIRED_CANNOT_RESTOCK',
                `Batch ${b.batchNumber} expired on ${getIstDateKey(new Date(b.expiryDate))}. Grade this return as EXPIRED to route into quarantine instead of sellable inventory.`
              );
            }
          }
        }

        const restored = await restoreStockToBatches({
          tenantId,
          productId: invItem.productId,
          quantityBase: baseQty,
          batchAllocations: allocs,
          fallbackBatchId: retItem.batchId || invItem.batchId,
          condition: 'resalable',
          referenceType: 'SaleReturn',
          referenceId: saleReturn._id,
          reason: 'sale_return',
          createdBy: params.actorId,
          notes: `Approved SEALED_SALEABLE return ${saleReturn.returnNumber}`,
          session,
        });
        const firstSlice = restored.restoredSlices?.[0];
        if (firstSlice) {
          retItem.returnedBatchId = firstSlice.batchId;
          retItem.batchNumber = firstSlice.batchNumber || retItem.batchNumber;
          if (firstSlice.manufactureDate) retItem.mfgDateSnapshot = firstSlice.manufactureDate;
          if (firstSlice.expiryDate) retItem.expiryDateSnapshot = firstSlice.expiryDate;
          if (lineCostP === 0 && firstSlice.unitCostPaise > 0) {
            retItem.unitCostSnapshotPaise = firstSlice.unitCostPaise;
            retItem.returnedCostPaise = multiplyRatePaiseByQty(firstSlice.unitCostPaise, baseQty);
          }
        }
        retItem.stockDisposition = 'RESTOCK_ORIGINAL_BATCH';
      } else {
        // Non-saleable (OPENED, DAMAGED, EXPIRED, BATCH_UNCERTAIN): route strictly to InventoryQuarantine (0 sellable stock increase!)
        const srcBatchId = retItem.batchId || invItem.batchId || invItem.batchAllocations?.[0]?.batchId;
        let srcBatch: any = null;
        if (srcBatchId && isQueryable(Batch)) {
          srcBatch = await Batch.findByIdAndUpdate(
            srcBatchId,
            { $inc: { damagedQuantity: baseQty } },
            { session, new: true }
          );
        }
        const prod: any = await Product.findById(invItem.productId).session(session);
        const curStock = Number(prod?.stockQuantity || 0);
        const qCode = await nextSequenceNumber('QRN', { tenantId, dateScope: 'day', session });
        const [qDoc] = await InventoryQuarantine.create(
          [
            {
              tenantId,
              quarantineCode: qCode,
              saleReturnId: saleReturn._id,
              returnNumber: saleReturn.returnNumber,
              invoiceId: invoice._id,
              invoiceNumber: invoice.invoiceNumber,
              farmerId: invoice.farmerId,
              cultureId: invoice.cultureId,
              productId: invItem.productId,
              productName: retItem.productName,
              productCode: invItem.productCode,
              ...(srcBatchId ? { sourceBatchId: srcBatchId } : {}),
              batchNumber: srcBatch?.batchNumber || retItem.batchNumber,
              mfgDateSnapshot: srcBatch?.manufactureDate,
              expiryDateSnapshot: srcBatch?.expiryDate || retItem.expiryDateSnapshot,
              quantity: qty,
              baseQuantity: baseQty,
              unit: retItem.unit || 'kg',
              conditionGrade: finalGrade,
              unitCostPaise: unitCostP,
              totalCostLossPaise: lineCostP,
              status: 'QUARANTINED',
              dispositionNotes: params.inspectionNotes || `Quarantined from ${saleReturn.returnNumber} (${finalGrade})`,
              createdBy: params.actorId,
            },
          ],
          { session }
        );

        await StockMovement.create(
          [
            {
              tenantId,
              productId: invItem.productId,
              ...(srcBatchId ? { batchId: srcBatchId } : {}),
              quantity: 0, // Zero change to sellable inventory!
              type: 'IN',
              reason: 'quarantine_in',
              referenceType: 'InventoryQuarantine',
              referenceId: qDoc._id,
              unit: retItem.unit || 'kg',
              balanceBefore: curStock,
              balanceAfter: curStock,
              unitCostPaise: unitCostP,
              notes: `Quarantined non-saleable return ${qty} ${retItem.unit || ''} (${finalGrade}) -> ${qCode}`,
              createdBy: params.actorId,
            },
          ],
          { session }
        );

        retItem.stockDisposition = 'QUARANTINED_NON_SALEABLE';
        retItem.quarantineId = qDoc._id;
        if (srcBatch?.manufactureDate) retItem.mfgDateSnapshot = srcBatch.manufactureDate;
        if (srcBatch?.expiryDate) retItem.expiryDateSnapshot = srcBatch.expiryDate;
      }
    }

    const totalRefundPaise = Number(saleReturn.totalRefundPaise || 0);
    const farmer: any = !isWalkInInv ? await ShopFarmer.findById(invoice.farmerId).session(session) : null;
    let nextBalancePaise = farmer ? getFarmerOutstandingPaise(farmer) : 0;
    let excessRefundPaise = 0;

    if (refundMethod === 'Credit Adjustment' && farmer) {
      excessRefundPaise = Math.max(0, totalRefundPaise - nextBalancePaise);
      nextBalancePaise = Math.max(0, nextBalancePaise - totalRefundPaise);
      farmer.totalCreditPaise = nextBalancePaise;
      farmer.totalCredit = fromPaise(nextBalancePaise);
      await farmer.save({ session });

      const invCreditP = Number(invoice.creditAmountPaise ?? toPaise(invoice.creditAmount || 0));
      const nextInvCreditP = Math.max(0, invCreditP - totalRefundPaise);
      invoice.creditAmountPaise = nextInvCreditP;
      invoice.creditAmount = fromPaise(nextInvCreditP);
      if (nextInvCreditP === 0 && invoice.status !== 'cancelled') invoice.paymentStatus = 'paid';
      await invoice.save({ session });

      const [ledgerDoc] = await LedgerEntry.create(
        [
          {
            tenantId,
            farmerId: String(invoice.farmerId),
            cultureId: invoice.cultureId,
            entryDate: saleReturn.returnDate || new Date(),
            type: 'Return',
            direction: 'CREDIT',
            amount: fromPaise(totalRefundPaise),
            amountPaise: totalRefundPaise,
            balanceAfter: fromPaise(nextBalancePaise),
            balanceAfterPaise: nextBalancePaise,
            referenceType: 'SaleReturn',
            referenceId: saleReturn._id,
            relatedId: invoice._id,
            notes:
              excessRefundPaise > 0
                ? `Sales Return ${saleReturn.returnNumber} / ${creditNoteNumber} (Excess ₹${fromPaise(excessRefundPaise)} payable after recovery)`
                : `Sales Return ${saleReturn.returnNumber} / ${creditNoteNumber}`,
            createdBy: params.actorId,
          },
        ],
        { session }
      );
      saleReturn.ledgerEntryId = ledgerDoc._id;
      saleReturn.settlementHandling = excessRefundPaise > 0 ? 'POST_RECOVERY_EXCESS_PAYABLE' : 'REDUCE_CULTURE_DEBT';
    } else if (totalRefundPaise > 0 && ['Cash', 'UPI', 'Bank'].includes(refundMethod)) {
      const cashRes = await postFinancialTransaction(
        {
          tenantId,
          transactionDate: saleReturn.returnDate || new Date(),
          postingDate: new Date(),
          sourceModule: 'SALE_REFUND',
          sourceId: String(saleReturn._id),
          sourceNumber: saleReturn.returnNumber,
          sourceEventKey: `return-approved:${String(saleReturn._id)}`,
          financialAccountId: params.financialAccountId,
          direction: 'MONEY_OUT',
          amountPaise: totalRefundPaise,
          paymentMethod: refundMethod as 'Cash' | 'UPI' | 'Bank',
          counterpartyType: 'FARMER',
          counterpartyId: String(invoice.farmerId),
          counterpartyName: farmer?.name || invoice.walkInCustomer?.name || 'Customer Refund',
          notes: params.inspectionNotes || `Approved return ${saleReturn.returnNumber} (${refundMethod})`,
          recordedBy: saleReturn.submittedBy || params.actorId,
          verifiedBy: params.actorId,
          verifiedByName: params.actorName || params.actorId,
        },
        session
      );
      if (cashRes.transaction) {
        saleReturn.financialAccountId = cashRes.transaction.accountId;
        saleReturn.financialAccountName = cashRes.transaction.accountName;
      }
      saleReturn.settlementHandling =
        refundMethod === 'Cash' ? 'CASH_REFUND' : refundMethod === 'UPI' ? 'UPI_REFUND' : 'BANK_REFUND';
    }

    if (invoice.cultureId) {
      const culture: any = await ShopCulture.findById(invoice.cultureId).session(session);
      if (culture) {
        culture.totalReturnsPaise = Number(culture.totalReturnsPaise || 0) + totalRefundPaise;
        culture.lastReturnAdjustedAt = new Date();
        if (culture.status !== 'active') {
          // Completed culture post-closure return: keep status & original endDate untouched; bump revision!
          saleReturn.cultureCompletedAtReturn = true;
          culture.statementRevision = Number(culture.statementRevision || 0) + 1;
          culture.lastStatementRevisionAt = new Date();
        }
        await culture.save({ session });
      }
    }

    saleReturn.creditNoteNumber = creditNoteNumber;
    saleReturn.refundMethod = refundMethod;
    saleReturn.excessRefundPaise = excessRefundPaise;
    saleReturn.approvalStatus = 'APPROVED';
    saleReturn.refundStatus = 'processed';
    saleReturn.requiresAdminApproval = false;
    saleReturn.inspectedBy = params.actorId;
    saleReturn.inspectedByName = params.actorName || params.actorId;
    saleReturn.inspectedAt = new Date();
    saleReturn.approvedBy = params.actorId;
    saleReturn.approvedAt = new Date();
    if (params.inspectionNotes) saleReturn.inspectionNotes = params.inspectionNotes.trim();
    await saleReturn.save({ session });

    await logAudit({
      tenantId,
      action: saleReturn.cultureCompletedAtReturn ? 'POST_CLOSURE_RETURN_APPROVED' : 'SALE_RETURN_APPROVED',
      userId: params.actorId,
      collection: 'salereturns',
      documentId: saleReturn._id,
      before,
      after: saleReturn.toObject(),
      reason: params.inspectionNotes || saleReturn.reason,
      session,
    });

    return { saleReturn, _idempotent: false };
  });
}

export async function rejectSaleReturnRequest(params: {
  tenantId?: string;
  returnId: string;
  reason: string;
  actorId: string;
  actorRole?: string;
}) {
  if (!isFinancialAuthorized(params.actorRole)) {
    throw new ErpError(403, 'FINANCIAL_AUTH_REQUIRED', 'Financial Admin authorization is required to reject return requests.');
  }
  const reason = String(params.reason || '').trim();
  if (!reason) throw new ErpError(400, 'REJECTION_REASON_REQUIRED', 'Mandatory rejection reason is required.');

  return withTransaction(async (session) => {
    const saleReturn: any = await SaleReturn.findById(params.returnId).session(session);
    if (!saleReturn) throw new ErpError(404, 'RETURN_NOT_FOUND', 'Sales return request not found.');
    if (saleReturn.approvalStatus !== 'PENDING_APPROVAL') {
      throw new ErpError(409, 'INVALID_RETURN_STATE', 'Only PENDING_APPROVAL return requests can be rejected.');
    }
    const before = saleReturn.toObject();
    saleReturn.approvalStatus = 'REJECTED';
    saleReturn.refundStatus = 'rejected';
    saleReturn.rejectedBy = params.actorId;
    saleReturn.rejectedAt = new Date();
    saleReturn.rejectionReason = reason;
    await saleReturn.save({ session });

    await logAudit({
      tenantId: params.tenantId || saleReturn.tenantId || 'shop',
      action: 'SALE_RETURN_REJECTED',
      userId: params.actorId,
      collection: 'salereturns',
      documentId: saleReturn._id,
      before,
      after: saleReturn.toObject(),
      reason,
      session,
    });

    return saleReturn;
  });
}

export async function reverseApprovedSaleReturn(params: {
  tenantId?: string;
  returnId: string;
  reason: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!isFinancialAuthorized(params.actorRole)) {
    throw new ErpError(403, 'FINANCIAL_AUTH_REQUIRED', 'Financial Admin authorization is required to reverse an approved return.');
  }
  const reason = String(params.reason || '').trim();
  if (!reason) throw new ErpError(400, 'REVERSAL_REASON_REQUIRED', 'Mandatory reversal reason is required.');
  const tenantId = params.tenantId || 'shop';

  return withTransaction(async (session) => {
    const saleReturn: any = await SaleReturn.findById(params.returnId).session(session);
    if (!saleReturn) throw new ErpError(404, 'RETURN_NOT_FOUND', 'Sales return not found.');
    if (saleReturn.approvalStatus === 'REVERSED') return { saleReturn, _idempotent: true };
    if (saleReturn.approvalStatus !== 'APPROVED' && saleReturn.refundStatus !== 'processed') {
      throw new ErpError(409, 'INVALID_RETURN_STATE', 'Only APPROVED sales returns can be reversed.');
    }
    const before = saleReturn.toObject();

    // Reverse stock restoration / quarantine
    for (const retItem of saleReturn.items || []) {
      const baseQty = Number(retItem.baseQuantity || retItem.quantity || 0);
      if (retItem.stockDisposition === 'RESTOCK_ORIGINAL_BATCH') {
        const bId = retItem.returnedBatchId || retItem.batchId;
        if (bId && isQueryable(Batch)) {
          const b: any = await Batch.findById(bId).session(session);
          if (!b || Number(b.availableQuantity || 0) < baseQty) {
            throw new ErpError(409, 'RESTOCKED_STOCK_ALREADY_SOLD', `Restocked stock on batch ${retItem.batchNumber || bId} has already been consumed.`);
          }
          b.availableQuantity = Number(b.availableQuantity || 0) - baseQty;
          b.quantity = Math.max(0, Number(b.quantity || 0) - baseQty);
          b.soldQuantity = Number(b.soldQuantity || 0) + baseQty;
          if (b.availableQuantity <= 0) b.status = 'depleted';
          await b.save({ session });
        }
        const prod: any = await Product.findByIdAndUpdate(
          retItem.productId,
          { $inc: { stockQuantity: -baseQty } },
          { session, new: true }
        );
        await StockMovement.create(
          [
            {
              tenantId,
              productId: retItem.productId,
              ...(bId ? { batchId: bId } : {}),
              quantity: -baseQty,
              type: 'OUT',
              reason: 'sale_return_reversal',
              referenceType: 'SaleReturn',
              referenceId: saleReturn._id,
              unit: retItem.unit || 'kg',
              balanceBefore: Number(prod?.stockQuantity || 0) + baseQty,
              balanceAfter: Number(prod?.stockQuantity || 0),
              notes: `Reversal of ${saleReturn.returnNumber}: ${reason}`,
              createdBy: params.actorId,
            },
          ],
          { session }
        );
      } else if (retItem.quarantineId && isQueryable(InventoryQuarantine)) {
        const qDoc: any = await InventoryQuarantine.findById(retItem.quarantineId).session(session);
        if (qDoc && qDoc.status === 'WRITTEN_OFF') {
          throw new ErpError(409, 'QUARANTINE_ALREADY_WRITTEN_OFF', `Quarantine ${qDoc.quarantineCode} has already been written off.`);
        }
        if (qDoc) {
          qDoc.status = 'WRITTEN_OFF';
          qDoc.disposalMethod = 'RETURN_REVERSED';
          qDoc.dispositionNotes = `Reversed via ${saleReturn.returnNumber}: ${reason}`;
          qDoc.disposedBy = params.actorId;
          qDoc.disposedAt = new Date();
          await qDoc.save({ session });
        }
      }
    }

    const totalRefundPaise = Number(saleReturn.totalRefundPaise || 0);
    if (saleReturn.refundMethod === 'Credit Adjustment' && saleReturn.farmerId !== 'WALK_IN') {
      const farmer: any = await ShopFarmer.findById(saleReturn.farmerId).session(session);
      const prevC = farmer ? getFarmerOutstandingPaise(farmer) : 0;
      const absorbed = Math.max(0, totalRefundPaise - Number(saleReturn.excessRefundPaise || 0));
      const nextC = prevC + absorbed;
      if (farmer) {
        farmer.totalCreditPaise = nextC;
        farmer.totalCredit = fromPaise(nextC);
        await farmer.save({ session });
      }
      await LedgerEntry.create(
        [
          {
            tenantId,
            farmerId: String(saleReturn.farmerId),
            cultureId: saleReturn.cultureId,
            entryDate: new Date(),
            type: 'ReturnReversal',
            direction: 'DEBIT',
            amount: fromPaise(totalRefundPaise),
            amountPaise: totalRefundPaise,
            balanceAfter: fromPaise(nextC),
            balanceAfterPaise: nextC,
            referenceType: 'SaleReturn',
            referenceId: saleReturn._id,
            notes: `Reversal of Sales Return ${saleReturn.returnNumber}: ${reason}`,
            createdBy: params.actorId,
          },
        ],
        { session }
      );
    } else if (totalRefundPaise > 0 && ['Cash', 'UPI', 'Bank'].includes(saleReturn.refundMethod)) {
      await postFinancialTransaction(
        {
          tenantId,
          transactionDate: new Date(),
          postingDate: new Date(),
          sourceModule: 'SALE_REFUND_REVERSAL',
          sourceId: String(saleReturn._id),
          sourceNumber: `${saleReturn.returnNumber}-REV`,
          sourceEventKey: `return-rev:${String(saleReturn._id)}`,
          financialAccountId: saleReturn.financialAccountId ? String(saleReturn.financialAccountId) : undefined,
          direction: 'MONEY_IN',
          amountPaise: totalRefundPaise,
          paymentMethod: saleReturn.refundMethod as 'Cash' | 'UPI' | 'Bank',
          counterpartyType: 'FARMER',
          counterpartyId: String(saleReturn.farmerId),
          isReversal: true,
          reversalReason: reason,
          notes: `Reversal of return ${saleReturn.returnNumber}: ${reason}`,
          recordedBy: params.actorId,
          verifiedBy: params.actorId,
          verifiedByName: params.actorName || params.actorId,
        },
        session
      );
    }

    if (saleReturn.cultureId) {
      const culture: any = await ShopCulture.findById(saleReturn.cultureId).session(session);
      if (culture) {
        culture.totalReturnsPaise = Math.max(0, Number(culture.totalReturnsPaise || 0) - totalRefundPaise);
        if (culture.status !== 'active') {
          culture.statementRevision = Number(culture.statementRevision || 0) + 1;
          culture.lastStatementRevisionAt = new Date();
        }
        await culture.save({ session });
      }
    }

    saleReturn.approvalStatus = 'REVERSED';
    saleReturn.refundStatus = 'rejected';
    saleReturn.reversedBy = params.actorId;
    saleReturn.reversedAt = new Date();
    saleReturn.reversalReason = reason;
    await saleReturn.save({ session });

    await logAudit({
      tenantId,
      action: 'SALE_RETURN_REVERSED',
      userId: params.actorId,
      collection: 'salereturns',
      documentId: saleReturn._id,
      before,
      after: saleReturn.toObject(),
      reason,
      session,
    });

    return { saleReturn, _idempotent: false };
  });
}

export async function listQuarantinedInventory(params: { status?: string; productId?: string; userRole?: string }) {
  if (!isQueryable(InventoryQuarantine)) return [];
  const filter: any = {};
  if (params.status && params.status !== 'all') filter.status = params.status;
  if (params.productId && mongoose.Types.ObjectId.isValid(params.productId)) filter.productId = params.productId;
  const rows: any[] = await InventoryQuarantine.find(filter).sort({ createdAt: -1 }).limit(200).lean();
  const isFin = isFinancialAuthorized(params.userRole);
  return rows.map((r) => {
    if (!isFin) {
      const { unitCostPaise, totalCostLossPaise, ...rest } = r;
      return rest;
    }
    return r;
  });
}

export async function writeOffQuarantinedItem(params: {
  tenantId?: string;
  quarantineId: string;
  disposalMethod: 'SPOILAGE_WRITEOFF' | 'EXPIRED_DISPOSAL' | 'SUPPLIER_RETURNED';
  notes: string;
  actorId: string;
  actorName?: string;
  actorRole?: string;
}) {
  if (!isFinancialAuthorized(params.actorRole)) {
    throw new ErpError(403, 'FINANCIAL_AUTH_REQUIRED', 'Financial Admin authorization is required to write off quarantined stock.');
  }
  const notes = String(params.notes || '').trim();
  if (!notes) throw new ErpError(400, 'DISPOSAL_NOTES_REQUIRED', 'Mandatory disposal / write-off notes are required.');

  return withTransaction(async (session) => {
    const qDoc: any = await InventoryQuarantine.findById(params.quarantineId).session(session);
    if (!qDoc) throw new ErpError(404, 'QUARANTINE_NOT_FOUND', 'Quarantined inventory entry not found.');
    if (qDoc.status !== 'QUARANTINED') {
      throw new ErpError(409, 'ALREADY_DISPOSED', `Quarantine ${qDoc.quarantineCode} is already ${qDoc.status}.`);
    }
    const before = qDoc.toObject();
    qDoc.status = params.disposalMethod === 'SUPPLIER_RETURNED' ? 'SUPPLIER_RETURNED' : 'WRITTEN_OFF';
    qDoc.disposalMethod = params.disposalMethod;
    qDoc.dispositionNotes = notes;
    qDoc.disposedBy = params.actorId;
    qDoc.disposedByName = params.actorName || params.actorId;
    qDoc.disposedAt = new Date();
    await qDoc.save({ session });

    await StockMovement.create(
      [
        {
          tenantId: params.tenantId || qDoc.tenantId || 'shop',
          productId: qDoc.productId,
          ...(qDoc.sourceBatchId ? { batchId: qDoc.sourceBatchId } : {}),
          quantity: 0,
          type: 'OUT',
          reason: qDoc.conditionGrade === 'EXPIRED' ? 'expiry_writeoff' : 'damage_writeoff',
          referenceType: 'InventoryQuarantine',
          referenceId: qDoc._id,
          unit: qDoc.unit || 'kg',
          unitCostPaise: qDoc.unitCostPaise,
          notes: `${qDoc.quarantineCode} ${qDoc.status} (${params.disposalMethod}): ${notes}`,
          createdBy: params.actorId,
        },
      ],
      { session }
    );

    await logAudit({
      tenantId: params.tenantId || qDoc.tenantId || 'shop',
      action: 'QUARANTINE_INVENTORY_DISPOSED',
      userId: params.actorId,
      collection: 'inventoryquarantines',
      documentId: qDoc._id,
      before,
      after: qDoc.toObject(),
      reason: notes,
      session,
    });

    return qDoc;
  });
}
