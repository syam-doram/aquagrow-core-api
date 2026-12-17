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
import {
  allocateSupplierAdvance,
  buildSupplierLedgerData,
  computeSupplierBalancesFromDb,
  isQueryReady,
  rejectSupplierPayment,
  reverseSupplierPayment,
  updateSupplierChequeStatus,
  verifySupplierPayment,
} from '../services/supplierPayableService.js';
import {
  approveAndExecuteSupplierReturn,
  createSupplierReturn,
  settleConsignmentStock,
} from '../services/supplierReturnService.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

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

// ── GET / — search, filter & paginate suppliers (financial fields stripped) ─

router.get('/', requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const filter: any = {};
    if (req.query.isActive !== 'all') {
      filter.isActive = req.query.isActive === 'false' ? false : true;
    }
    if (req.query.supplierType) filter.supplierType = req.query.supplierType;
    if (req.query.companyId) filter.companyIds = req.query.companyId;
    if (req.query.q) {
      const regex = new RegExp(String(req.query.q).trim(), 'i');
      filter.$or = [{ name: regex }, { code: regex }, { phoneNumber: regex }, { city: regex }];
    }

    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const page = Math.max(1, Number(req.query.page) || 1);
    const paginate = req.query.paginate === 'true' || req.query.page !== undefined;

    const [suppliers, total] = await Promise.all([
      Supplier.find(filter)
        .sort({ name: 1 })
        .skip(paginate ? (page - 1) * limit : 0)
        .limit(limit),
      Supplier.countDocuments(filter),
    ]);

    let items = serializeSuppliers(suppliers, req.user?.role);
    if (isFinancialAuthorized(req.user?.role) && isQueryReady(GoodsReceipt, 'find') && isQueryReady(SupplierPayment, 'find')) {
      const enriched = await Promise.all(
        items.map(async (item: any) => {
          const b = await computeSupplierBalancesFromDb(String(item._id)).catch(() => null);
          if (!b) return item;
          return {
            ...item,
            outstandingPayablePaise: b.outstandingPayablePaise,
            unallocatedAdvancePaise: b.unallocatedAdvancePaise,
            openPoCommitmentPaise: b.openPoCommitmentPaise,
            overduePayablePaise: b.overduePayablePaise,
          };
        })
      );
      items = enriched;
    }
    res.setHeader('X-Total-Count', String(total));
    if (paginate) {
      return res.json({ items, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) });
    }
    res.json(items);
  } catch (err) {
    sendErpError(res, err, '[suppliers GET]');
  }
});

router.get('/:id', requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const supplier = await Supplier.findById(req.params.id);
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });
    const serialized = serializeSupplier(supplier, req.user?.role);
    if (isFinancialAuthorized(req.user?.role) && isQueryReady(GoodsReceipt, 'find') && isQueryReady(SupplierPayment, 'find')) {
      const b = await computeSupplierBalancesFromDb(String(supplier._id)).catch(() => null);
      if (b) {
        Object.assign(serialized, {
          outstandingPayablePaise: b.outstandingPayablePaise,
          unallocatedAdvancePaise: b.unallocatedAdvancePaise,
          openPoCommitmentPaise: b.openPoCommitmentPaise,
          overduePayablePaise: b.overduePayablePaise,
        });
      }
    }
    res.json(serialized);
  } catch (err) {
    sendErpError(res, err, '[suppliers GET/:id]');
  }
});

// ── GET /:id/products — products mapped to this supplier ──────────────────────

router.get('/:id/products', requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const supplier: any = await Supplier.findById(req.params.id);
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });

    const orConditions: any[] = [
      { preferredSupplierId: supplier._id },
      { supplierIds: supplier._id },
    ];
    if (Array.isArray(supplier.companyIds) && supplier.companyIds.length > 0) {
      orConditions.push({ companyId: { $in: supplier.companyIds } });
    }

    const products = await Product.find({
      isActive: true,
      $or: orConditions,
    }).sort({ category: 1, name: 1 });

    res.json({
      supplier: serializeSupplier(supplier, req.user?.role),
      totalProducts: products.length,
      products: serializeProducts(products, req.user?.role),
    });
  } catch (err) {
    sendErpError(res, err, '[suppliers products GET]');
  }
});

// ── GET /:id/purchases — purchase history for this supplier ──────────────────

router.get('/:id/purchases', requireAnyAdmin, requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const filter: any = { supplierId: req.params.id };
    if (req.query.status) filter.status = req.query.status;
    if (req.query.from || req.query.to) {
      filter.orderDate = {};
      if (req.query.from) filter.orderDate.$gte = new Date(String(req.query.from));
      if (req.query.to) filter.orderDate.$lte = new Date(String(req.query.to));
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
    const fromDate = req.query.from ? new Date(String(req.query.from)) : null;
    const toDate = req.query.to ? new Date(String(req.query.to)) : null;
    const data = await buildSupplierLedgerData({
      supplierId: req.params.id,
      fromDate,
      toDate,
    });
    res.json(data);
  } catch (err) {
    sendErpError(res, err, '[suppliers ledger]');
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
      const { paymentId, poAllocations, autoAllocateFifo } = req.body || {};
      if (!paymentId) return res.status(400).json({ error: 'paymentId is required' });
      const result = await allocateSupplierAdvance({
        tenantId: req.user.tenantId || 'shop',
        supplierId: req.params.id,
        paymentId,
        poAllocations,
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
