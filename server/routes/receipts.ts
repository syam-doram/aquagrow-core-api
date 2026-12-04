/**
 * Receipts Route — Transactional Direct Inward Receipts & Owner Costing
 * Mounted at /api/receipts and /api/shop/receipts
 */
import express from 'express';
import { Receipt } from '../db.js';
import {
  authenticate,
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission,
} from '../middleware/auth.js';
import { serializeReceipt, serializeReceipts } from '../utils/serializer.js';
import { completeReceiptCosting, createDirectReceipt } from '../services/procurementService.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

// ── GET /pending-costing — MUST be before /:id ────────────────────────────────
router.get('/pending-costing', requireAnyAdmin, requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const receipts = await Receipt.find({ purchaseCostPending: true })
      .populate('items.productId', 'name code unit baseStockUnit category company')
      .sort({ createdAt: -1 });
    res.json(serializeReceipts(receipts, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[receipts/pending-costing]');
  }
});

// ── GET / ─────────────────────────────────────────────────────────────────────
router.get('/', requireAnyAdmin, requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const filter: any = {};
    if (req.query.pending === 'true') filter.purchaseCostPending = true;
    if (req.query.from) filter.receiptDate = { $gte: new Date(req.query.from as string) };
    if (req.query.to) filter.receiptDate = { ...(filter.receiptDate || {}), $lte: new Date(req.query.to as string) };

    const receipts = await Receipt.find(filter)
      .populate('items.productId', 'name code unit baseStockUnit category company')
      .sort({ createdAt: -1 });
    res.json(serializeReceipts(receipts, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[receipts GET]');
  }
});

// ── GET /:id ──────────────────────────────────────────────────────────────────
router.get('/:id', requireAnyAdmin, requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const receipt = await Receipt.findById(req.params.id)
      .populate('items.productId', 'name code unit baseStockUnit category company');
    if (!receipt) return res.status(404).json({ error: 'Receipt not found' });
    res.json(serializeReceipt(receipt, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[receipts GET/:id]');
  }
});

// ── POST / — staff creates stock inward (atomic batch + StockMovement IN) ─────
router.post('/', requirePermission('purchases:receive'), async (req: any, res) => {
  try {
    const { supplier, supplierId, invoiceNumber, receiptDate, items, idempotencyKey } = req.body;
    const { receipt, _idempotent } = await createDirectReceipt({
      tenantId: req.user.tenantId || 'shop',
      supplier,
      supplierId,
      invoiceNumber,
      receiptDate,
      items,
      idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
      createdBy: req.user.id,
    });

    const safe = serializeReceipt(receipt, req.user?.role);
    res.status(_idempotent ? 200 : 201).json(_idempotent ? { ...safe, _idempotent: true } : safe);
  } catch (err) {
    sendErpError(res, err, '[receipts POST]');
  }
});

// ── PUT /:id/costing — owner completes purchase cost & landed batch allocation ─
router.put('/:id/costing', requireAnyAdmin, requireFinancialAccess, requirePermission('purchases:rates:view'), async (req: any, res) => {
  try {
    const {
      purchaseDiscountPercent,
      purchaseCost,
      taxAmount,
      transportCharges,
      totalEffectiveCost,
      productId,
      approvedSellingRate,
      maxDiscountPercent,
    } = req.body;

    if (totalEffectiveCost == null) {
      return res.status(400).json({ error: 'totalEffectiveCost is required' });
    }

    const updated = await completeReceiptCosting({
      tenantId: req.user.tenantId || 'shop',
      receiptId: req.params.id,
      purchaseDiscountPercent,
      purchaseCost,
      taxAmount,
      transportCharges,
      totalEffectiveCost,
      productId,
      approvedSellingRate,
      maxDiscountPercent,
      updatedBy: req.user.id,
    });

    res.json(serializeReceipt(updated, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[receipts costing]');
  }
});

export default router;
