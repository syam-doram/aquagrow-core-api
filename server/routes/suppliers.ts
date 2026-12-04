/**
 * Suppliers Route — Wholesale Suppliers, Products, Confidential Ledger, Payments, Consignment & Returns
 * Mounted at /api/suppliers, /api/shop/suppliers, and /api/v1/shop/suppliers
 */
import express from 'express';
import mongoose from 'mongoose';
import { Supplier } from '../models/supplier.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import { SupplierReturn } from '../models/supplierReturn.js';
import { ConsignmentSettlement } from '../models/consignmentSettlement.js';
import { Batch, Product } from '../db.js';
import {
  authenticate,
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission,
  requireSuperAdmin,
} from '../middleware/auth.js';
import {
  serializeBatches,
  serializeProducts,
  serializePurchaseOrders,
  serializeSupplier,
  serializeSupplierReturn,
  serializeSuppliers,
} from '../utils/serializer.js';
import { fromPaise, toPaise, toPaiseOptional } from '../utils/money.js';
import { logAudit } from '../utils/auditLog.js';
import { recordSupplierPayment } from '../services/procurementService.js';
import {
  approveAndExecuteSupplierReturn,
  createSupplierReturn,
  settleConsignmentStock,
} from '../services/supplierReturnService.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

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

    const items = serializeSuppliers(suppliers, req.user?.role);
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
    res.json(serializeSupplier(supplier, req.user?.role));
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
    const supplier = await Supplier.findById(req.params.id);
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });

    const fromDate = req.query.from ? new Date(String(req.query.from)) : null;
    const toDate = req.query.to ? new Date(String(req.query.to)) : null;

    const poFilter: any = {
      supplierId: req.params.id,
      status: { $nin: ['CANCELLED', 'cancelled', 'DRAFT', 'draft'] },
      purchaseType: { $ne: 'consignment' },
    };
    const spFilter: any = { supplierId: req.params.id };
    const srFilter: any = { supplierId: req.params.id, status: { $in: ['APPROVED', 'SETTLED'] }, adjustedPayablePaise: { $gt: 0 } };
    const csetFilter: any = { supplierId: req.params.id, status: 'settled' };

    if (fromDate || toDate) {
      const range = {
        ...(fromDate ? { $gte: fromDate } : {}),
        ...(toDate ? { $lte: toDate } : {}),
      };
      poFilter.orderDate = range;
      spFilter.paidAt = range;
      srFilter.approvedAt = range;
      csetFilter.settlementDate = range;
    }

    const [pos, supplierPayments, returns, consignmentSettlements] = await Promise.all([
      PurchaseOrder.find(poFilter)
        .select('poNumber orderDate totalExpectedAmount totalExpectedAmountPaise totalReceivedAmountPaise paidAmountPaise paymentStatus status')
        .sort({ orderDate: 1 }),
      SupplierPayment.find(spFilter).sort({ paidAt: 1 }),
      SupplierReturn.find(srFilter).sort({ approvedAt: 1 }),
      ConsignmentSettlement.find(csetFilter).sort({ settlementDate: 1 }),
    ]);

    const entries: any[] = [];
    for (const po of pos as any[]) {
      const amtPaise = po.totalExpectedAmountPaise ?? toPaise(po.totalExpectedAmount || 0);
      entries.push({
        type: 'PurchaseOrder',
        direction: 'PAYABLE_CREDIT',
        date: po.orderDate,
        reference: po.poNumber,
        documentId: po._id,
        creditPaise: amtPaise,
        debitPaise: 0,
      });
    }
    for (const cs of consignmentSettlements as any[]) {
      entries.push({
        type: 'ConsignmentSettlement',
        direction: 'PAYABLE_CREDIT',
        date: cs.settlementDate || cs.createdAt,
        reference: cs.settlementNumber,
        documentId: cs._id,
        creditPaise: cs.totalPayablePaise || 0,
        debitPaise: 0,
      });
    }
    for (const sp of supplierPayments as any[]) {
      const amtPaise = sp.amountPaise ?? toPaise(sp.amount || 0);
      entries.push({
        type: 'SupplierPayment',
        direction: 'PAYABLE_DEBIT',
        date: sp.paidAt || sp.createdAt,
        reference: sp.paymentNumber || sp.referenceNumber || String(sp._id),
        method: sp.method,
        documentId: sp._id,
        creditPaise: 0,
        debitPaise: amtPaise,
      });
    }
    for (const sr of returns as any[]) {
      entries.push({
        type: 'SupplierReturnCreditNote',
        direction: 'PAYABLE_DEBIT',
        date: sr.approvedAt || sr.createdAt,
        reference: sr.creditNoteNumber || sr.returnNumber,
        documentId: sr._id,
        creditPaise: 0,
        debitPaise: sr.adjustedPayablePaise || 0,
      });
    }

    entries.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

    let runningBalancePaise = 0;
    for (const row of entries) {
      runningBalancePaise += (row.creditPaise || 0) - (row.debitPaise || 0);
      row.balanceAfterPaise = runningBalancePaise;
      row.balanceAfter = fromPaise(runningBalancePaise);
    }

    const totalPurchasedPaise = pos.reduce(
      (sum, po: any) => sum + (po.totalExpectedAmountPaise ?? toPaise(po.totalExpectedAmount || 0)),
      0
    );
    const totalConsignmentSettledPaise = consignmentSettlements.reduce(
      (sum, c: any) => sum + (c.totalPayablePaise || 0),
      0
    );
    const totalPaymentsPaise = supplierPayments.reduce(
      (sum, sp: any) => sum + (sp.amountPaise ?? toPaise(sp.amount || 0)),
      0
    );
    const totalReturnsCreditedPaise = returns.reduce(
      (sum, r: any) => sum + (r.adjustedPayablePaise || 0),
      0
    );
    const totalPaidPaise = totalPaymentsPaise;
    const outstandingPaise =
      totalPurchasedPaise + totalConsignmentSettledPaise - totalPaidPaise - totalReturnsCreditedPaise;

    res.json({
      supplierId: supplier._id,
      supplierName: supplier.name,
      entries,
      purchases: pos.map((po: any) => ({
        _id: po._id,
        poNumber: po.poNumber,
        orderDate: po.orderDate,
        totalExpectedAmount: po.totalExpectedAmount,
        totalExpectedAmountPaise: po.totalExpectedAmountPaise ?? toPaise(po.totalExpectedAmount || 0),
        paidAmountPaise: po.paidAmountPaise ?? 0,
        paymentStatus: po.paymentStatus,
        status: po.status,
      })),
      payments: supplierPayments,
      returns,
      consignmentSettlements,
      totalPurchased: fromPaise(totalPurchasedPaise),
      totalConsignmentSettled: fromPaise(totalConsignmentSettledPaise),
      totalPaid: fromPaise(totalPaidPaise),
      totalReturnsCredited: fromPaise(totalReturnsCreditedPaise),
      outstanding: fromPaise(outstandingPaise),
      totalPurchasedPaise,
      totalConsignmentSettledPaise,
      totalPaidPaise,
      totalReturnsCreditedPaise,
      outstandingPaise,
    });
  } catch (err) {
    sendErpError(res, err, '[suppliers ledger]');
  }
});

// ── POST /:id/payments — multi-PO / partial / FIFO supplier payment ──────────

router.post('/:id/payments', requireAnyAdmin, requireFinancialAccess, requirePermission('purchases:rates:view'), async (req: any, res) => {
  try {
    const {
      purchaseOrderId,
      poAllocations,
      autoAllocateFifo,
      amount,
      method,
      referenceNumber,
      paidAt,
      notes,
      idempotencyKey,
    } = req.body;
    const result = await recordSupplierPayment({
      tenantId: req.user.tenantId || 'shop',
      supplierId: req.params.id,
      purchaseOrderId,
      poAllocations,
      autoAllocateFifo,
      amount,
      method,
      referenceNumber,
      paidAt,
      notes,
      idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
      createdBy: req.user.id,
    });
    res.status(result._idempotent ? 200 : 201).json(result);
  } catch (err) {
    sendErpError(res, err, '[suppliers payments POST]');
  }
});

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
