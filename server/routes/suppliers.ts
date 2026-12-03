/**
 * Suppliers Route — Wholesale Suppliers, Confidential Ledger & Supplier Payments
 * Mounted at /api/suppliers and /api/shop/suppliers
 */
import express from 'express';
import { Supplier } from '../models/supplier.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import {
  authenticate,
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission,
  requireSuperAdmin,
} from '../middleware/auth.js';
import { serializeSupplier, serializeSuppliers } from '../utils/serializer.js';
import { fromPaise, toPaise, toPaiseOptional } from '../utils/money.js';
import { recordSupplierPayment } from '../services/procurementService.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

// ── GET / — list active suppliers (financial details stripped for staff) ───────
router.get('/', requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const filter: any = { isActive: true };
    if (req.query.q) {
      filter.name = new RegExp(String(req.query.q).trim(), 'i');
    }
    const suppliers = await Supplier.find(filter).sort({ name: 1 });
    res.json(serializeSuppliers(suppliers, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[suppliers GET]');
  }
});

// ── GET /:id — single supplier ────────────────────────────────────────────────
router.get('/:id', requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const supplier = await Supplier.findById(req.params.id);
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });
    res.json(serializeSupplier(supplier, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[suppliers GET/:id]');
  }
});

// ── GET /:id/ledger — financial ledger (financial roles only) ─────────────────
router.get('/:id/ledger', requireAnyAdmin, requireFinancialAccess, requirePermission('purchases:rates:view'), async (req, res) => {
  try {
    const supplier = await Supplier.findById(req.params.id);
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });

    const [pos, supplierPayments] = await Promise.all([
      PurchaseOrder.find({ supplierId: req.params.id, status: { $ne: 'cancelled' } })
        .select('poNumber orderDate totalExpectedAmount totalExpectedAmountPaise paidAmountPaise paymentStatus status')
        .sort({ orderDate: -1 }),
      SupplierPayment.find({ supplierId: req.params.id }).sort({ paidAt: -1 }),
    ]);

    const totalPurchasedPaise = pos.reduce(
      (sum, po: any) => sum + (po.totalExpectedAmountPaise ?? toPaise(po.totalExpectedAmount || 0)),
      0
    );
    const totalPaymentsPaise = supplierPayments.reduce(
      (sum, sp: any) => sum + (sp.amountPaise ?? toPaise(sp.amount || 0)),
      0
    );
    const legacyPaidPosPaise = supplierPayments.length > 0
      ? 0
      : pos.reduce(
          (sum, po: any) =>
            po.paymentStatus === 'paid'
              ? sum + (po.totalExpectedAmountPaise ?? toPaise(po.totalExpectedAmount || 0))
              : sum,
          0
        );
    const totalPaidPaise = totalPaymentsPaise + legacyPaidPosPaise;
    const outstandingPaise = totalPurchasedPaise - totalPaidPaise;

    res.json({
      supplierId: supplier._id,
      supplierName: supplier.name,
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
      totalPurchased: fromPaise(totalPurchasedPaise),
      totalPaid: fromPaise(totalPaidPaise),
      outstanding: fromPaise(outstandingPaise),
      totalPurchasedPaise,
      totalPaidPaise,
      outstandingPaise,
    });
  } catch (err) {
    sendErpError(res, err, '[suppliers ledger]');
  }
});

// ── POST /:id/payments — record supplier payment atomically (financial only) ───
router.post('/:id/payments', requireAnyAdmin, requireFinancialAccess, requirePermission('purchases:rates:view'), async (req: any, res) => {
  try {
    const { purchaseOrderId, amount, method, referenceNumber, paidAt, notes, idempotencyKey } = req.body;
    const result = await recordSupplierPayment({
      tenantId: req.user.tenantId || 'shop',
      supplierId: req.params.id,
      purchaseOrderId,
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

// ── POST / — create supplier ──────────────────────────────────────────────────
router.post('/', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const {
      code,
      name,
      phoneNumber,
      email,
      address,
      gstin,
      stateCode,
      paymentTermsDays,
      creditLimit,
      bankDetails,
      notes,
    } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'name is required' });

    const supplier = await Supplier.create({
      tenantId: req.user.tenantId || 'shop',
      code: code ? String(code).trim().toUpperCase() : undefined,
      name: String(name).trim(),
      phoneNumber: phoneNumber ? String(phoneNumber).trim() : undefined,
      email,
      address,
      gstin: gstin ? String(gstin).trim().toUpperCase() : undefined,
      stateCode,
      paymentTermsDays: paymentTermsDays != null ? Number(paymentTermsDays) : 0,
      creditLimitPaise: toPaiseOptional(creditLimit) ?? 0,
      bankDetails,
      notes,
      createdBy: req.user.id,
    });
    res.status(201).json(serializeSupplier(supplier, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[suppliers POST]');
  }
});

// ── PUT /:id — update supplier ────────────────────────────────────────────────
router.put('/:id', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const {
      code,
      name,
      phoneNumber,
      email,
      address,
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
    if (phoneNumber !== undefined) updates.phoneNumber = phoneNumber;
    if (email !== undefined) updates.email = email;
    if (address !== undefined) updates.address = address;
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
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });
    res.json(serializeSupplier(supplier, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[suppliers PUT]');
  }
});

// ── DELETE /:id — soft delete (superAdmin/owner only) ─────────────────────────
router.delete('/:id', requireSuperAdmin, async (req, res) => {
  try {
    const supplier = await Supplier.findByIdAndUpdate(
      req.params.id,
      { $set: { isActive: false } },
      { new: true }
    );
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });
    res.json({ message: 'Supplier deactivated', supplier });
  } catch (err) {
    sendErpError(res, err, '[suppliers DELETE]');
  }
});

export default router;
