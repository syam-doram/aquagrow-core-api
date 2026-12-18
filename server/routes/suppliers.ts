/**
 * Suppliers Route — Wholesale Suppliers, Products, Confidential Ledger, Payments, Consignment & Returns
 * Mounted at /api/suppliers, /api/shop/suppliers, and /api/v1/shop/suppliers
 */
import express from 'express';
import mongoose from 'mongoose';
import { Supplier } from '../models/supplier.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import { SupplierReturn } from '../models/supplierReturn.js';
import { ConsignmentSettlement } from '../models/consignmentSettlement.js';
import { Batch, Product } from '../db.js';
import {
  authenticate,
  requireAnyAdmin,
  requireAnyPermission,
  requireFinancialAccess,
  requirePermission,
  requireSuperAdmin,
} from '../middleware/auth.js';
import {
  isFinancialAuthorized,
  serializeBatches,
  serializeProducts,
  serializePurchaseOrders,
  serializeSupplier,
  serializeSupplierPayment,
  serializeSupplierReturn,
  serializeSuppliers,
} from '../utils/serializer.js';
import { fromPaise, toPaise, toPaiseOptional } from '../utils/money.js';
import { AuditLog, logAudit } from '../utils/auditLog.js';
import { recordSupplierPayment } from '../services/procurementService.js';
import { CompanyMaster } from '../models/companyMaster.js';
import {
  allocateSupplierAdvance,
  buildSupplierLedgerData,
  computeSupplierBalancesFromDb,
  computeSupplierDirectoryMetricsBatch,
  getSupplierDocumentsList,
  getSupplierProductPurchaseHistory,
  getSupplierProductsWithRateHistory,
  getSupplierPurchasesWithOrphans,
  isQueryReady,
  rejectSupplierPayment,
  reverseSupplierPayment,
  updateSupplierChequeStatus,
  verifySupplierPayment,
} from '../services/supplierPayableService.js';
import { generateSupplierStatementPdfBuffer } from '../services/supplierStatementPdfService.js';
import {
  approveAndExecuteSupplierReturn,
  createSupplierReturn,
  settleConsignmentStock,
} from '../services/supplierReturnService.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

function parseIstBound(raw: unknown, endOfDay: boolean): Date | null {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const dt = /^\d{4}-\d{2}-\d{2}$/.test(s)
    ? new Date(`${s}${endOfDay ? 'T23:59:59.999+05:30' : 'T00:00:00.000+05:30'}`)
    : new Date(s);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

async function resolveSupplierCompanyMap(suppliers: any[]): Promise<Map<string, { _id: string; name: string; code?: string }>> {
  const map = new Map<string, { _id: string; name: string; code?: string }>();
  if (!isQueryReady(CompanyMaster, 'find') || !Array.isArray(suppliers) || suppliers.length === 0) {
    return map;
  }
  const idSet = new Set<string>();
  for (const s of suppliers) {
    if (Array.isArray(s?.companyIds)) {
      for (const cid of s.companyIds) {
        const key = String(cid?._id || cid || '');
        if (mongoose.Types.ObjectId.isValid(key)) idSet.add(key);
      }
    }
  }
  if (idSet.size === 0) return map;
  const companies = await CompanyMaster.find({ _id: { $in: Array.from(idSet) } })
    .select('_id name code')
    .lean();
  for (const c of companies as any[]) {
    map.set(String(c._id), { _id: String(c._id), name: c.name, code: c.code });
  }
  return map;
}

function attachCompaniesToSupplier(item: any, companyMap: Map<string, { _id: string; name: string; code?: string }>) {
  const cids = Array.isArray(item?.companyIds) ? item.companyIds : [];
  const companies = cids
    .map((cid: any) => companyMap.get(String(cid?._id || cid || '')))
    .filter(Boolean) as Array<{ _id: string; name: string; code?: string }>;
  return {
    ...item,
    companies,
    companyNames: companies.map((c) => c.name),
  };
}

// ── Supplier Payment Global & Verification Routes (MUST precede /:id) ────────

router.get(
  '/payments',
  requireAnyAdmin,
  requireFinancialAccess,
  requireAnyPermission('purchases:rates:view', 'purchases:payments:verify'),
  async (req: any, res) => {
    try {
      const filter: any = {};
      if (req.query.supplierId) filter.supplierId = req.query.supplierId;
      if (req.query.verificationStatus) filter.verificationStatus = req.query.verificationStatus;
      if (req.query.method) filter.method = req.query.method;
      if (req.query.purchaseOrderId) {
        filter.$or = [
          { purchaseOrderId: req.query.purchaseOrderId },
          { 'poAllocations.purchaseOrderId': req.query.purchaseOrderId },
        ];
      }
      const parseBound = (raw: string, endOfDay: boolean) => {
        const s = String(raw).trim();
        return /^\d{4}-\d{2}-\d{2}$/.test(s)
          ? new Date(`${s}${endOfDay ? 'T23:59:59.999+05:30' : 'T00:00:00.000+05:30'}`)
          : new Date(s);
      };
      const fromDt = req.query.from ? parseBound(String(req.query.from), false) : null;
      const toDt = req.query.to ? parseBound(String(req.query.to), true) : null;
      if (fromDt || toDt) {
        filter.paidAt = {};
        if (fromDt && !Number.isNaN(fromDt.getTime())) filter.paidAt.$gte = fromDt;
        if (toDt && !Number.isNaN(toDt.getTime())) filter.paidAt.$lte = toDt;
      }

      let rows = await SupplierPayment.find(filter)
        .populate('supplierId', 'name code phoneNumber')
        .sort({ paidAt: -1, createdAt: -1 })
        .limit(Math.min(500, Math.max(1, Number(req.query.limit) || 200)));

      if (fromDt || toDt) {
        rows = (rows as any[]).filter((r: any) => {
          const t = new Date(r.paidAt || r.createdAt).getTime();
          if (Number.isNaN(t)) return true;
          if (fromDt && !Number.isNaN(fromDt.getTime()) && t < fromDt.getTime()) return false;
          if (toDt && !Number.isNaN(toDt.getTime()) && t > toDt.getTime()) return false;
          return true;
        });
      }

      res.json(rows.map((r) => serializeSupplierPayment(r, req.user?.role)));
    } catch (err) {
      sendErpError(res, err, '[suppliers payments list GET]');
    }
  }
);

router.get(
  '/payments/:paymentId',
  requireAnyAdmin,
  requireFinancialAccess,
  requireAnyPermission('purchases:rates:view', 'purchases:payments:verify'),
  async (req: any, res) => {
    try {
      const sp: any = await SupplierPayment.findById(req.params.paymentId)
        .populate('supplierId', 'name code phoneNumber city outstandingPayablePaise unallocatedAdvancePaise');
      if (!sp) return res.status(404).json({ error: 'Supplier payment not found' });

      const allocPoIds = [
        ...new Set(
          [
            sp.purchaseOrderId,
            ...((sp.poAllocations || []) as any[]).map((a) => a.purchaseOrderId),
            ...((sp.requestedAllocations || []) as any[]).map((a) => a.purchaseOrderId),
          ]
            .filter(Boolean)
            .map(String)
        ),
      ];
      const [linkedPos, auditLogs] = await Promise.all([
        allocPoIds.length > 0
          ? PurchaseOrder.find({ _id: { $in: allocPoIds } })
              .select('poNumber status orderDate paymentStatus confirmedPayablePaise paidAmountPaise balancePaise')
          : Promise.resolve([]),
        mongoose.connection.readyState === 1 || Boolean((AuditLog.find as any)?.mock)
          ? AuditLog.find({ collection: 'supplierpayments', documentId: sp._id }).sort({ createdAt: -1 }).limit(25).lean()
          : Promise.resolve([]),
      ]);

      res.json({
        supplierPayment: serializeSupplierPayment(sp, req.user?.role),
        linkedPurchaseOrders: serializePurchaseOrders(linkedPos as any[], req.user?.role),
        auditHistory: auditLogs,
      });
    } catch (err) {
      sendErpError(res, err, '[suppliers payment detail GET]');
    }
  }
);

router.post(
  '/payments/:paymentId/verify',
  requireAnyAdmin,
  requireFinancialAccess,
  requireAnyPermission('purchases:payments:verify', 'purchases:rates:view'),
  async (req: any, res) => {
    try {
      const result = await verifySupplierPayment({
        tenantId: req.user.tenantId || 'shop',
        paymentId: req.params.paymentId,
        poAllocations: req.body?.poAllocations,
        allowAdvanceOnExcess: req.body?.allowAdvanceOnExcess,
        financialAccountId: req.body?.financialAccountId,
        notes: req.body?.notes,
        actorId: req.user.id,
        actorName: req.user.name || req.user.email,
        actorRole: req.user.role,
      });
      res.json(result);
    } catch (err) {
      sendErpError(res, err, '[suppliers payment verify POST]');
    }
  }
);

router.post(
  '/payments/:paymentId/reject',
  requireAnyAdmin,
  requireFinancialAccess,
  requireAnyPermission('purchases:payments:verify', 'purchases:rates:view'),
  async (req: any, res) => {
    try {
      const result = await rejectSupplierPayment({
        tenantId: req.user.tenantId || 'shop',
        paymentId: req.params.paymentId,
        reason: req.body?.reason,
        actorId: req.user.id,
        actorName: req.user.name || req.user.email,
        actorRole: req.user.role,
      });
      res.json(result);
    } catch (err) {
      sendErpError(res, err, '[suppliers payment reject POST]');
    }
  }
);

router.put(
  '/payments/:paymentId/cheque-status',
  requireAnyAdmin,
  requireFinancialAccess,
  requireAnyPermission('purchases:payments:verify', 'purchases:rates:view'),
  async (req: any, res) => {
    try {
      const status = req.body?.chequeClearanceStatus;
      if (!['CLEARED', 'BOUNCED'].includes(status)) {
        return res.status(400).json({ error: 'chequeClearanceStatus must be CLEARED or BOUNCED' });
      }
      const result = await updateSupplierChequeStatus({
        tenantId: req.user.tenantId || 'shop',
        paymentId: req.params.paymentId,
        chequeClearanceStatus: status,
        reason: req.body?.chequeBounceReason ?? req.body?.reason,
        actorId: req.user.id,
        actorName: req.user.name || req.user.email,
        actorRole: req.user.role,
      });
      res.json(result);
    } catch (err) {
      sendErpError(res, err, '[suppliers cheque status PUT]');
    }
  }
);

router.post(
  '/payments/:paymentId/reverse',
  requireAnyAdmin,
  requireFinancialAccess,
  requireAnyPermission('purchases:payments:reverse', 'purchases:rates:view'),
  async (req: any, res) => {
    try {
      const result = await reverseSupplierPayment({
        tenantId: req.user.tenantId || 'shop',
        paymentId: req.params.paymentId,
        reason: req.body?.reason,
        actorId: req.user.id,
        actorName: req.user.name || req.user.email,
        actorRole: req.user.role,
      });
      res.json(result);
    } catch (err) {
      sendErpError(res, err, '[suppliers payment reverse POST]');
    }
  }
);

// ── Static / Consignment / Supplier-Return routes (MUST precede /:id) ─────────

router.get('/consignments/summary', requireAnyAdmin, requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const filter: any = { ownershipType: 'consignment' };
    if (req.query.supplierId) filter.supplierId = req.query.supplierId;
    const batches = await Batch.find(filter)
      .populate('productId', 'name code baseStockUnit')
      .sort({ expiryDate: 1, createdAt: 1 });

    const serialized = serializeBatches(batches, req.user?.role).map((b: any) => ({
      ...b,
      unsettledSoldQuantity: Math.max(
        0,
        Math.round(((b.soldQuantity || 0) - (b.settledQuantity || 0)) * 1_000_000) / 1_000_000
      ),
    }));

    res.json({ totalConsignmentBatches: serialized.length, batches: serialized });
  } catch (err) {
    sendErpError(res, err, '[suppliers consignments summary]');
  }
});

router.post(
  '/consignments/settlements',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('purchases:rates:view'),
  async (req: any, res) => {
    try {
      const {
        supplierId,
        companyId,
        companyDealId,
        items,
        recordImmediatePayment,
        paymentMethod,
        referenceNumber,
        notes,
        idempotencyKey,
      } = req.body;

      const result = await settleConsignmentStock({
        tenantId: req.user.tenantId || 'shop',
        supplierId,
        companyId,
        companyDealId,
        items,
        recordImmediatePayment: Boolean(recordImmediatePayment),
        paymentMethod,
        referenceNumber,
        notes,
        idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
        createdBy: req.user.id,
      });

      res.status(result._idempotent ? 200 : 201).json(result);
    } catch (err) {
      sendErpError(res, err, '[suppliers consignments settlements POST]');
    }
  }
);

router.get('/returns', requireAnyAdmin, requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const filter: any = {};
    if (req.query.supplierId) filter.supplierId = req.query.supplierId;
    if (req.query.status) filter.status = req.query.status;
    const returns = await SupplierReturn.find(filter)
      .populate('supplierId', 'name code')
      .sort({ createdAt: -1 });
    res.json(returns.map((r) => serializeSupplierReturn(r, req.user?.role)));
  } catch (err) {
    sendErpError(res, err, '[suppliers returns GET]');
  }
});

router.post('/returns', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const {
      supplierId,
      companyId,
      purchaseOrderId,
      goodsReceiptId,
      reasonCategory,
      settlementMode,
      creditNoteNumber,
      creditNoteDate,
      reason,
      notes,
      items,
      idempotencyKey,
    } = req.body;

    const { supplierReturn, _idempotent } = await createSupplierReturn({
      tenantId: req.user.tenantId || 'shop',
      supplierId,
      companyId,
      purchaseOrderId,
      goodsReceiptId,
      reasonCategory,
      settlementMode,
      creditNoteNumber,
      creditNoteDate,
      reason,
      notes,
      items,
      idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
      createdBy: req.user.id,
    });

    const payload = serializeSupplierReturn(supplierReturn, req.user?.role);
    res.status(_idempotent ? 200 : 201).json(_idempotent ? { ...payload, _idempotent: true } : payload);
  } catch (err) {
    sendErpError(res, err, '[suppliers returns POST]');
  }
});

router.post(
  '/returns/:returnId/approve',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('purchases:rates:view'),
  async (req: any, res) => {
    try {
      const { creditNoteNumber, creditNoteDate, refundAmount, refundMethod } = req.body;
      const { supplierReturn, _idempotent } = await approveAndExecuteSupplierReturn({
        tenantId: req.user.tenantId || 'shop',
        returnId: req.params.returnId,
        creditNoteNumber,
        creditNoteDate,
        refundAmount,
        refundMethod,
        approvedBy: req.user.id,
      });
      const payload = serializeSupplierReturn(supplierReturn, req.user?.role);
      res.status(_idempotent ? 200 : 200).json(_idempotent ? { ...payload, _idempotent: true } : payload);
    } catch (err) {
      sendErpError(res, err, '[suppliers returns approve POST]');
    }
  }
);

// ── GET / — search, filter, sort, metrics & paginate suppliers ────────────────

router.get('/', requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const financialAccess = isFinancialAuthorized(req.user?.role);
    const isActiveParam = req.query.isActive !== undefined ? String(req.query.isActive) : 'true';
    const supplierTypeParam = req.query.supplierType ? String(req.query.supplierType) : '';
    const companyIdParam = req.query.companyId ? String(req.query.companyId) : '';
    const qParam = req.query.q ? String(req.query.q).trim() : '';
    const paymentStatusParam = req.query.paymentStatus ? String(req.query.paymentStatus).toUpperCase() : '';
    const sortBy = req.query.sortBy ? String(req.query.sortBy) : 'name';
    const sortDir = String(req.query.sortDir || 'asc').toLowerCase() === 'desc' ? -1 : 1;

    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const page = Math.max(1, Number(req.query.page) || 1);
    const paginate = req.query.paginate === 'true' || req.query.page !== undefined;

    const filter: any = {};
    if (isActiveParam !== 'all') {
      filter.isActive = isActiveParam === 'false' ? false : true;
    }
    if (supplierTypeParam) filter.supplierType = supplierTypeParam;
    if (companyIdParam) filter.companyIds = companyIdParam;
    if (qParam) {
      const regex = new RegExp(qParam, 'i');
      const orClauses: any[] = [
        { name: regex },
        { code: regex },
        { phoneNumber: regex },
        { city: regex },
        { state: regex },
      ];
      if (financialAccess) {
        orClauses.push({ gstin: regex });
      }
      filter.$or = orClauses;
    }

    const canBatchMetrics =
      isQueryReady(PurchaseOrder, 'find') &&
      isQueryReady(GoodsReceipt, 'find') &&
      isQueryReady(SupplierPayment, 'find');

    if (paginate) {
      // Load full active/inactive set once when paginated so directory KPI totals & financial sort/filter match canonical DB state.
      const allSuppliersRaw = await Supplier.find({}).sort({ name: 1 });
      const metricsResult = canBatchMetrics
        ? await computeSupplierDirectoryMetricsBatch(allSuppliersRaw).catch(() => null)
        : null;
      const companyMap = await resolveSupplierCompanyMap(allSuppliersRaw).catch(() => new Map());

      const qLower = qParam.toLowerCase();
      const filteredRaw = (allSuppliersRaw as any[]).filter((sup: any) => {
        if (isActiveParam !== 'all') {
          const wantActive = isActiveParam !== 'false';
          if ((sup.isActive !== false) !== wantActive) return false;
        }
        if (supplierTypeParam && sup.supplierType !== supplierTypeParam) return false;
        if (companyIdParam) {
          const cids = Array.isArray(sup.companyIds) ? sup.companyIds.map((c: any) => String(c)) : [];
          if (!cids.includes(companyIdParam)) return false;
        }
        if (qLower) {
          const companiesForSup = (Array.isArray(sup.companyIds) ? sup.companyIds : [])
            .map((cid: any) => companyMap.get(String(cid))?.name || '')
            .join(' ');
          const haystack = [
            sup.name,
            sup.code,
            sup.phoneNumber,
            sup.city,
            sup.state,
            sup.address,
            companiesForSup,
            financialAccess ? sup.gstin : '',
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          if (!haystack.includes(qLower)) return false;
        }
        if (financialAccess && paymentStatusParam && paymentStatusParam !== 'ALL') {
          const b = metricsResult?.bySupplierId.get(String(sup._id));
          if (paymentStatusParam === 'OVERDUE') {
            if (!b || b.overduePayablePaise <= 0) return false;
          } else if ((b?.paymentStatus || 'NO_DUES') !== paymentStatusParam) {
            return false;
          }
        }
        return true;
      });

      // Enrich filtered set before sorting & slicing
      const enrichedAll = filteredRaw.map((sup: any) => {
        const serialized = attachCompaniesToSupplier(serializeSupplier(sup, req.user?.role), companyMap);
        const b = metricsResult?.bySupplierId.get(String(sup._id));
        if (!b) return serialized;
        const baseFields = {
          ...serialized,
          totalPurchaseOrders: b.totalPurchaseOrders,
          lastPurchaseDate: b.lastPurchaseDate,
        };
        if (!financialAccess) return baseFields;
        return {
          ...baseFields,
          totalBookedPurchasesPaise: b.bookedGrnPayablePaise,
          totalVerifiedPaymentsPaise: b.totalConfirmedPaidOverallPaise,
          totalConfirmedAllocatedPaidPaise: b.totalConfirmedAllocatedPaidPaise,
          totalReturnsCreditedPaise: b.totalReturnsCreditedPaise,
          outstandingPayablePaise: b.outstandingPayablePaise,
          unallocatedAdvancePaise: b.unallocatedAdvancePaise,
          openPoCommitmentPaise: b.openPoCommitmentPaise,
          overduePayablePaise: b.overduePayablePaise,
          pendingVerificationPaymentsPaise: b.pendingVerificationPaymentsPaise,
          paymentStatus: b.paymentStatus,
        };
      });

      enrichedAll.sort((a: any, b: any) => {
        let cmp = 0;
        if (sortBy === 'code') {
          cmp = String(a.code || '').localeCompare(String(b.code || ''));
        } else if (sortBy === 'lastPurchaseDate') {
          const ta = a.lastPurchaseDate ? new Date(a.lastPurchaseDate).getTime() : 0;
          const tb = b.lastPurchaseDate ? new Date(b.lastPurchaseDate).getTime() : 0;
          cmp = ta - tb;
        } else if (sortBy === 'totalPurchaseOrders') {
          cmp = Number(a.totalPurchaseOrders || 0) - Number(b.totalPurchaseOrders || 0);
        } else if (financialAccess && sortBy === 'outstanding') {
          cmp = Number(a.outstandingPayablePaise || 0) - Number(b.outstandingPayablePaise || 0);
        } else if (financialAccess && sortBy === 'purchased') {
          cmp = Number(a.totalBookedPurchasesPaise || 0) - Number(b.totalBookedPurchasesPaise || 0);
        } else if (financialAccess && sortBy === 'paid') {
          cmp = Number(a.totalVerifiedPaymentsPaise || 0) - Number(b.totalVerifiedPaymentsPaise || 0);
        } else {
          cmp = String(a.name || '').localeCompare(String(b.name || ''));
        }
        return cmp !== 0 ? cmp * sortDir : String(a.name || '').localeCompare(String(b.name || ''));
      });

      const total = enrichedAll.length;
      const items = enrichedAll.slice((page - 1) * limit, (page - 1) * limit + limit);
      const totals = metricsResult?.directoryTotals;
      const activeSuppliersCount = (allSuppliersRaw as any[]).filter((s: any) => s.isActive !== false).length;
      const inactiveSuppliersCount = allSuppliersRaw.length - activeSuppliersCount;
      const summary = {
        totalSuppliers: allSuppliersRaw.length,
        activeSuppliers: activeSuppliersCount,
        inactiveSuppliers: inactiveSuppliersCount,
        ...(financialAccess && totals
          ? {
              totalBookedPurchasesPaise: totals.totalBookedPurchasesPaise,
              totalVerifiedPaymentsPaise: totals.totalVerifiedPaymentsPaise,
              outstandingPayablePaise: totals.outstandingPayablePaise,
              overduePayablePaise: totals.overduePayablePaise,
              unallocatedAdvancePaise: totals.unallocatedAdvancePaise,
              openPoCommitmentPaise: totals.openPoCommitmentPaise,
            }
          : {}),
      };

      res.setHeader('X-Total-Count', String(total));
      return res.json({
        items,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        summary,
      });
    }

    const [suppliers, total] = await Promise.all([
      Supplier.find(filter)
        .sort({ name: 1 })
        .skip(0)
        .limit(limit),
      Supplier.countDocuments(filter),
    ]);

    const companyMap = await resolveSupplierCompanyMap(suppliers).catch(() => new Map());
    let items = serializeSuppliers(suppliers, req.user?.role).map((s: any) =>
      attachCompaniesToSupplier(s, companyMap)
    );
    if (canBatchMetrics) {
      const batchMetrics = await computeSupplierDirectoryMetricsBatch(suppliers).catch(() => null);
      if (batchMetrics) {
        items = items.map((item: any) => {
          const b = batchMetrics.bySupplierId.get(String(item._id));
          if (!b) return item;
          const op = {
            ...item,
            totalPurchaseOrders: b.totalPurchaseOrders,
            lastPurchaseDate: b.lastPurchaseDate,
          };
          if (!financialAccess) return op;
          return {
            ...op,
            totalBookedPurchasesPaise: b.bookedGrnPayablePaise,
            totalVerifiedPaymentsPaise: b.totalConfirmedPaidOverallPaise,
            totalConfirmedAllocatedPaidPaise: b.totalConfirmedAllocatedPaidPaise,
            outstandingPayablePaise: b.outstandingPayablePaise,
            unallocatedAdvancePaise: b.unallocatedAdvancePaise,
            openPoCommitmentPaise: b.openPoCommitmentPaise,
            overduePayablePaise: b.overduePayablePaise,
            paymentStatus: b.paymentStatus,
          };
        });
      }
    }
    res.setHeader('X-Total-Count', String(total));
    res.json(items);
  } catch (err) {
    sendErpError(res, err, '[suppliers GET]');
  }
});

router.get('/:id', requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const supplier = await Supplier.findById(req.params.id);
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });
    const companyMap = await resolveSupplierCompanyMap([supplier]).catch(() => new Map());
    const serialized = attachCompaniesToSupplier(serializeSupplier(supplier, req.user?.role), companyMap);
    const financialAccess = isFinancialAuthorized(req.user?.role);

    if (isQueryReady(PurchaseOrder, 'find') && isQueryReady(GoodsReceipt, 'find') && isQueryReady(SupplierPayment, 'find')) {
      const b = await computeSupplierBalancesFromDb(String(supplier._id)).catch(() => null);
      if (b) {
        Object.assign(serialized, {
          totalPurchaseOrders: b.totalPurchaseOrders,
          lastPurchaseDate: b.lastPurchaseDate,
          ...(financialAccess
            ? {
                totalBookedPurchasesPaise: b.bookedGrnPayablePaise,
                totalVerifiedPaymentsPaise: b.totalConfirmedPaidOverallPaise,
                totalConfirmedAllocatedPaidPaise: b.totalConfirmedAllocatedPaidPaise,
                totalReturnsCreditedPaise: b.totalReturnsCreditedPaise,
                outstandingPayablePaise: b.outstandingPayablePaise,
                unallocatedAdvancePaise: b.unallocatedAdvancePaise,
                openPoCommitmentPaise: b.openPoCommitmentPaise,
                overduePayablePaise: b.overduePayablePaise,
                pendingVerificationPaymentsPaise: b.pendingVerificationPaymentsPaise,
                paymentStatus: b.paymentStatus,
              }
            : {}),
        });
      }
    }
    res.json(serialized);
  } catch (err) {
    sendErpError(res, err, '[suppliers GET/:id]');
  }
});

// ── GET /:id/products — products & purchase rate history for this supplier ────

router.get('/:id/products', requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const supplier: any = await Supplier.findById(req.params.id);
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });

    const financialAccess = isFinancialAuthorized(req.user?.role);
    const products = await getSupplierProductsWithRateHistory({
      supplierId: String(supplier._id),
      q: req.query.q ? String(req.query.q) : undefined,
      isFinancial: financialAccess,
    });

    res.json({
      supplier: serializeSupplier(supplier, req.user?.role),
      totalProducts: products.length,
      products,
    });
  } catch (err) {
    sendErpError(res, err, '[suppliers products GET]');
  }
});

// ── GET /:id/products/:productId/history — date-wise PO/GRN/Batch rate history

router.get('/:id/products/:productId/history', requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const data = await getSupplierProductPurchaseHistory({
      supplierId: req.params.id,
      productId: req.params.productId,
      isFinancial: isFinancialAuthorized(req.user?.role),
    });
    res.json(data);
  } catch (err) {
    sendErpError(res, err, '[suppliers product history GET]');
  }
});

// ── GET /:id/purchases — purchase history & orphan GRNs for this supplier ────

router.get('/:id/purchases', requireAnyAdmin, requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const fromDate = parseIstBound(req.query.from, false);
    const toDate = parseIstBound(req.query.to, true);
    const enriched = req.query.enriched === 'true';

    if (enriched) {
      const result = await getSupplierPurchasesWithOrphans({
        supplierId: req.params.id,
        status: req.query.status ? String(req.query.status) : undefined,
        fromDate,
        toDate,
        isFinancial: isFinancialAuthorized(req.user?.role),
      });
      return res.json(result);
    }

    const filter: any = { supplierId: req.params.id };
    if (req.query.status) filter.status = req.query.status;
    if (fromDate || toDate) {
      filter.orderDate = {};
      if (fromDate) filter.orderDate.$gte = fromDate;
      if (toDate) filter.orderDate.$lte = toDate;
    }

    const pos = await PurchaseOrder.find(filter).sort({ orderDate: -1 });
    res.json(serializePurchaseOrders(pos, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[suppliers purchases GET]');
  }
});

// ── GET /:id/ledger — date-wise chronological supplier financial ledger ───────

router.get('/:id/ledger', requireAnyAdmin, requireFinancialAccess, requirePermission('purchases:rates:view'), async (req, res) => {
  try {
    const fromDate = parseIstBound(req.query.from, false);
    const toDate = parseIstBound(req.query.to, true);
    const page = req.query.page !== undefined ? Math.max(1, Number(req.query.page) || 1) : undefined;
    const limit = req.query.limit !== undefined ? Math.min(200, Math.max(1, Number(req.query.limit) || 50)) : undefined;

    const data = await buildSupplierLedgerData({
      supplierId: req.params.id,
      fromDate,
      toDate,
      page,
      limit,
    });
    res.json(data);
  } catch (err) {
    sendErpError(res, err, '[suppliers ledger]');
  }
});

// ── GET /:id/statement.pdf — A4 printable supplier financial statement PDF ───

router.get('/:id/statement.pdf', requireAnyAdmin, requireFinancialAccess, requirePermission('purchases:rates:view'), async (req: any, res) => {
  try {
    const supplier = await Supplier.findById(req.params.id);
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });

    const fromDate = parseIstBound(req.query.from, false);
    const toDate = parseIstBound(req.query.to, true);
    const ledgerData = await buildSupplierLedgerData({
      supplierId: req.params.id,
      fromDate,
      toDate,
    });

    const pdfBuffer = await generateSupplierStatementPdfBuffer({
      supplier: serializeSupplier(supplier, req.user?.role),
      ledgerData,
      fromDate: req.query.from ? String(req.query.from) : undefined,
      toDate: req.query.to ? String(req.query.to) : undefined,
    });

    const safeCode = String(supplier.code || supplier._id).replace(/[^a-zA-Z0-9_-]/g, '');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="supplier-statement-${safeCode}.pdf"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(pdfBuffer);
  } catch (err) {
    sendErpError(res, err, '[suppliers statement.pdf]');
  }
});

// ── GET / POST /:id/documents — supplier agreements & procurement docs ───────

router.get('/:id/documents', requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const data = await getSupplierDocumentsList({
      supplierId: req.params.id,
      isFinancial: isFinancialAuthorized(req.user?.role),
    });
    res.json(data);
  } catch (err) {
    sendErpError(res, err, '[suppliers documents GET]');
  }
});

router.post('/:id/documents', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const supplier: any = await Supplier.findById(req.params.id);
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });

    const title = String(req.body?.title || '').trim();
    const documentType = String(req.body?.documentType || 'agreement').trim() || 'agreement';
    const url = req.body?.url ? String(req.body.url).trim() : '';
    const notes = req.body?.notes ? String(req.body.notes).trim() : '';
    if (!title) {
      return res.status(400).json({ error: 'Document title is required' });
    }

    const docEntry = {
      title,
      documentType,
      url: url || undefined,
      notes: notes || undefined,
      uploadedBy: req.user?.username || req.user?.email || 'admin',
      uploadedAt: new Date(),
    };
    supplier.documents = Array.isArray(supplier.documents) ? supplier.documents : [];
    supplier.documents.push(docEntry);
    await supplier.save();

    await logAudit({
      tenantId: supplier.tenantId || 'shop',
      action: 'SUPPLIER_DOCUMENT_ADDED',
      userId: String(req.user?.id || req.user?._id || req.user?.username || 'admin'),
      collection: 'suppliers',
      documentId: supplier._id,
      before: null,
      after: docEntry,
      metadata: { userRole: req.user?.role, title },
    });

    const list = await getSupplierDocumentsList({
      supplierId: String(supplier._id),
      isFinancial: isFinancialAuthorized(req.user?.role),
    });
    res.status(201).json({
      document: supplier.documents[supplier.documents.length - 1],
      ...list,
    });
  } catch (err) {
    sendErpError(res, err, '[suppliers documents POST]');
  }
});

// ── POST /:id/advances/allocate — apply existing unallocated advance to POs ─

router.post(
  '/:id/advances/allocate',
  requireAnyAdmin,
  requireFinancialAccess,
  requireAnyPermission('purchases:payments:verify', 'purchases:rates:view'),
  async (req: any, res) => {
    try {
      const { paymentId, poAllocations, allocations, autoAllocateFifo } = req.body || {};
      if (!paymentId) return res.status(400).json({ error: 'paymentId is required' });
      const result = await allocateSupplierAdvance({
        tenantId: req.user.tenantId || 'shop',
        supplierId: req.params.id,
        paymentId,
        poAllocations: poAllocations ?? allocations,
        autoAllocateFifo,
        actorId: req.user.id,
        actorName: req.user.name || req.user.email,
        actorRole: req.user.role,
      });
      res.json(result);
    } catch (err) {
      sendErpError(res, err, '[suppliers advance allocate POST]');
    }
  }
);

// ── POST /:id/payments — multi-PO / partial / FIFO / advance supplier payment ─

router.post(
  '/:id/payments',
  requireAnyPermission('purchases:rates:view', 'purchases:payments:verify', 'purchases:payments:submit'),
  async (req: any, res) => {
    try {
      const perms: Set<string> = req.userPermissions || new Set();
      const canVerifyImmediate =
        isFinancialAuthorized(req.user?.role) &&
        (perms.has('purchases:rates:view') || perms.has('purchases:payments:verify'));

      const {
        purchaseOrderId,
        poAllocations,
        autoAllocateFifo,
        allocationMode,
        allowAdvanceOnExcess,
        amount,
        method,
        financialAccountId,
        referenceNumber,
        chequeNumber,
        chequeDate,
        chequeBankName,
        chequeClearedImmediate,
        proofType,
        proofUrl,
        proofName,
        paidAt,
        notes,
        submitForVerification,
        idempotencyKey,
      } = req.body;
      const result = await recordSupplierPayment({
        tenantId: req.user.tenantId || 'shop',
        supplierId: req.params.id,
        purchaseOrderId,
        poAllocations,
        autoAllocateFifo,
        allocationMode,
        allowAdvanceOnExcess,
        amount,
        method,
        financialAccountId: canVerifyImmediate ? financialAccountId : undefined,
        referenceNumber,
        chequeNumber,
        chequeDate,
        chequeBankName,
        chequeClearedImmediate: canVerifyImmediate ? Boolean(chequeClearedImmediate) : false,
        proofType,
        proofUrl,
        proofName,
        paidAt,
        notes,
        submitForVerification: canVerifyImmediate ? Boolean(submitForVerification) : true,
        actorIsFinancialAuthorized: canVerifyImmediate,
        idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
        createdBy: req.user.id,
        createdByName: req.user.name || req.user.email,
        createdByRole: req.user.role,
      });

      if (!canVerifyImmediate) {
        return res.status(result._idempotent ? 200 : 201).json({
          supplierPayment: serializeSupplierPayment(result.supplierPayment, req.user?.role),
          pendingVerification: true,
          _idempotent: result._idempotent,
        });
      }
      res.status(result._idempotent ? 200 : 201).json(result);
    } catch (err) {
      sendErpError(res, err, '[suppliers payments POST]');
    }
  }
);

// ── POST / — create supplier ─────────────────────────────────────────────────

router.post('/', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const {
      code,
      name,
      supplierType,
      companyIds,
      contactPersons,
      phoneNumber,
      email,
      address,
      city,
      state,
      pincode,
      gstin,
      stateCode,
      paymentTermsDays,
      creditLimit,
      bankDetails,
      notes,
    } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'name is required' });

    const validCompanyIds = Array.isArray(companyIds)
      ? companyIds.filter((id) => mongoose.Types.ObjectId.isValid(id))
      : [];

    const supplier = await Supplier.create({
      tenantId: req.user.tenantId || 'shop',
      code: code ? String(code).trim().toUpperCase() : undefined,
      name: String(name).trim(),
      supplierType: supplierType || 'wholesaler',
      companyIds: validCompanyIds,
      contactPersons: Array.isArray(contactPersons) ? contactPersons : undefined,
      phoneNumber: phoneNumber ? String(phoneNumber).trim() : undefined,
      email,
      address,
      city,
      state,
      pincode,
      gstin: gstin ? String(gstin).trim().toUpperCase() : undefined,
      stateCode,
      paymentTermsDays: paymentTermsDays != null ? Number(paymentTermsDays) : 0,
      creditLimitPaise: toPaiseOptional(creditLimit) ?? 0,
      bankDetails,
      notes,
      createdBy: req.user.id,
    });

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'SUPPLIER_CREATE',
      userId: req.user.id,
      collection: 'suppliers',
      documentId: supplier._id,
      before: null,
      after: supplier.toObject(),
    });

    res.status(201).json(serializeSupplier(supplier, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[suppliers POST]');
  }
});

// ── PUT /:id — update supplier ───────────────────────────────────────────────

router.put('/:id', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const before = await Supplier.findById(req.params.id);
    if (!before) return res.status(404).json({ error: 'Supplier not found' });

    const {
      code,
      name,
      supplierType,
      companyIds,
      contactPersons,
      phoneNumber,
      email,
      address,
      city,
      state,
      pincode,
      gstin,
      stateCode,
      paymentTermsDays,
      creditLimit,
      bankDetails,
      notes,
      isActive,
    } = req.body;
    const updates: Record<string, any> = {};
    if (code !== undefined) updates.code = code ? String(code).trim().toUpperCase() : undefined;
    if (name !== undefined) updates.name = String(name).trim();
    if (supplierType !== undefined) updates.supplierType = supplierType;
    if (companyIds !== undefined && Array.isArray(companyIds)) {
      updates.companyIds = companyIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
    }
    if (contactPersons !== undefined) updates.contactPersons = contactPersons;
    if (phoneNumber !== undefined) updates.phoneNumber = phoneNumber;
    if (email !== undefined) updates.email = email;
    if (address !== undefined) updates.address = address;
    if (city !== undefined) updates.city = city;
    if (state !== undefined) updates.state = state;
    if (pincode !== undefined) updates.pincode = pincode;
    if (gstin !== undefined) updates.gstin = gstin ? String(gstin).trim().toUpperCase() : undefined;
    if (stateCode !== undefined) updates.stateCode = stateCode;
    if (paymentTermsDays !== undefined) updates.paymentTermsDays = Number(paymentTermsDays);
    if (creditLimit !== undefined) updates.creditLimitPaise = toPaiseOptional(creditLimit) ?? 0;
    if (bankDetails !== undefined) updates.bankDetails = bankDetails;
    if (notes !== undefined) updates.notes = notes;
    if (isActive !== undefined) updates.isActive = Boolean(isActive);

    const supplier = await Supplier.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'SUPPLIER_UPDATE',
      userId: req.user.id,
      collection: 'suppliers',
      documentId: supplier!._id,
      before: before.toObject(),
      after: supplier!.toObject(),
    });

    res.json(serializeSupplier(supplier, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[suppliers PUT]');
  }
});

// ── DELETE /:id — soft delete (superAdmin/owner only) ─────────────────────────

router.delete('/:id', requireSuperAdmin, async (req: any, res) => {
  try {
    const supplier = await Supplier.findByIdAndUpdate(
      req.params.id,
      { $set: { isActive: false } },
      { new: true }
    );
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });
    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'SUPPLIER_DELETE',
      userId: req.user.id,
      collection: 'suppliers',
      documentId: supplier._id,
      before: null,
      after: { isActive: false },
    });
    res.json({ message: 'Supplier deactivated', supplier: serializeSupplier(supplier, req.user?.role) });
  } catch (err) {
    sendErpError(res, err, '[suppliers DELETE]');
  }
});

export default router;
