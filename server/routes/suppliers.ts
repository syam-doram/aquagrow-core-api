/**
 * Suppliers Route — ERP supplier management
 * Mounted at /api/suppliers and /api/shop/suppliers in index.ts
 */
import express from 'express';
import { Supplier } from '../models/supplier.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import {
  authenticate,
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission,
  requireSuperAdmin,
} from '../middleware/auth.js';
import { serializeSupplier, serializeSuppliers } from '../utils/serializer.js';

const router = express.Router();
router.use(authenticate);

// ── GET / — list active suppliers (financial details stripped for staff) ───────
router.get('/', requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const filter: any = { isActive: true };
    if (req.query.q) {
      filter.name = new RegExp(String(req.query.q), 'i');
    }
    const suppliers = await Supplier.find(filter).sort({ name: 1 });
    res.json(serializeSuppliers(suppliers, req.user?.role));
  } catch (e: any) {
    console.error('[suppliers GET]', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── GET /:id — single supplier ────────────────────────────────────────────────
router.get('/:id', requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const supplier = await Supplier.findById(req.params.id);
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });
    res.json(serializeSupplier(supplier, req.user?.role));
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

// ── GET /:id/ledger — financial ledger (financial roles only) ─────────────────
router.get('/:id/ledger', requireAnyAdmin, requireFinancialAccess, requirePermission('purchases:rates:view'), async (req, res) => {
  try {
    const supplier = await Supplier.findById(req.params.id);
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });

    const pos = await PurchaseOrder.find({ supplierId: req.params.id })
      .select('poNumber orderDate totalExpectedAmount paymentStatus status')
      .sort({ orderDate: -1 });

    const totalPurchased = pos.reduce((sum, po) => sum + (po.totalExpectedAmount || 0), 0);
    const totalPaid = pos.reduce((sum, po) => {
      if (po.paymentStatus === 'paid') return sum + (po.totalExpectedAmount || 0);
      return sum;
    }, 0);
    const outstanding = totalPurchased - totalPaid;

    res.json({
      supplierId: supplier._id,
      supplierName: supplier.name,
      purchases: pos.map(po => ({
        poNumber: po.poNumber,
        orderDate: po.orderDate,
        totalExpectedAmount: po.totalExpectedAmount,
        paymentStatus: po.paymentStatus,
        status: po.status,
      })),
      totalPurchased,
      totalPaid,
      outstanding,
    });
  } catch (e: any) {
    console.error('[suppliers ledger]', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── POST / — create supplier ──────────────────────────────────────────────────
router.post('/', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const { name, phoneNumber, email, address, gstin, notes } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });

    const supplier = await Supplier.create({
      name: String(name).trim(),
      phoneNumber,
      email,
      address,
      gstin,
      notes,
    });
    res.status(201).json(supplier);
  } catch (e: any) {
    console.error('[suppliers POST]', e);
    if (e.code === 11000) return res.status(409).json({ error: 'Supplier already exists' });
    res.status(500).json({ error: 'Server error' });
  }
});

// ── PUT /:id — update supplier ────────────────────────────────────────────────
router.put('/:id', requireAnyAdmin, requirePermission('purchases:create'), async (req, res) => {
  try {
    const { name, phoneNumber, email, address, gstin, notes, isActive } = req.body;
    const updates: Record<string, any> = {};
    if (name !== undefined) updates.name = String(name).trim();
    if (phoneNumber !== undefined) updates.phoneNumber = phoneNumber;
    if (email !== undefined) updates.email = email;
    if (address !== undefined) updates.address = address;
    if (gstin !== undefined) updates.gstin = gstin;
    if (notes !== undefined) updates.notes = notes;
    if (isActive !== undefined) updates.isActive = Boolean(isActive);

    const supplier = await Supplier.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });
    res.json(supplier);
  } catch (e: any) {
    console.error('[suppliers PUT]', e);
    res.status(500).json({ error: 'Server error' });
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
  } catch (e: any) {
    console.error('[suppliers DELETE]', e);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
