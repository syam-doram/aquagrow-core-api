/**
 * Stock Inward & Reconciliation Route
 * ─────────────────────────────────────────────────────────────────────────────
 * Supports Staff cascading Stock Inward selection:
 *   Supplier -> Pending PO -> Company/Brand -> Category -> Product
 * Multi-product, multi-batch Supplier Invoice submission FOR REVIEW (no stock change),
 * PO-vs-Invoice reconciliation, Admin discrepancy resolution, and Atomic GRN Posting.
 *
 * Mounted at /api/shop/stock-inward, /api/stock-inward, /api/v1/shop/stock-inward
 */
import express from 'express';
import { SupplierPurchaseInvoice } from '../models/supplierPurchaseInvoice.js';
import {
  authenticate,
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission,
} from '../middleware/auth.js';
import {
  isFinancialAuthorized,
  serializePurchaseOrder,
  serializeSupplierPurchaseInvoice,
  serializeSupplierPurchaseInvoices,
} from '../utils/serializer.js';
import {
  getPendingPurchaseOrdersForInward,
  getStockInwardBootstrap,
  postSupplierInvoiceGrn,
  rejectSupplierInvoice,
  resolveSupplierInvoiceDiscrepancies,
  submitSupplierPurchaseInvoice,
} from '../services/stockInwardService.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

// ── GET /bootstrap — active Suppliers, CompanyMaster brands, Product Master ─
router.get('/bootstrap', requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const data = await getStockInwardBootstrap({ userRole: req.user?.role });
    res.json(data);
  } catch (err) {
    sendErpError(res, err, '[stock-inward bootstrap GET]');
  }
});

// ── GET /pending-pos — pending POs filtered optionally by supplierId ──────────
router.get('/pending-pos', requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const pos = await getPendingPurchaseOrdersForInward({
      supplierId: req.query.supplierId ? String(req.query.supplierId) : undefined,
      userRole: req.user?.role,
    });
    res.json(pos);
  } catch (err) {
    sendErpError(res, err, '[stock-inward pending-pos GET]');
  }
});

// ── GET /invoices — list submitted supplier invoices with reconciliation ──────
router.get('/invoices', requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const filter: any = {};
    if (req.query.purchaseOrderId) filter.purchaseOrderId = req.query.purchaseOrderId;
    if (req.query.supplierId) filter.supplierId = req.query.supplierId;
    if (req.query.reviewStatus) filter.reviewStatus = req.query.reviewStatus;
    if (req.query.reconciliationStatus) filter.reconciliationStatus = req.query.reconciliationStatus;
    if (req.query.from || req.query.to) {
      filter.invoiceDate = {};
      if (req.query.from) filter.invoiceDate.$gte = new Date(`${String(req.query.from).slice(0, 10)}T00:00:00.000Z`);
      if (req.query.to) filter.invoiceDate.$lte = new Date(`${String(req.query.to).slice(0, 10)}T23:59:59.999Z`);
    }

    const invoices = await SupplierPurchaseInvoice.find(filter)
      .sort({ createdAt: -1 })
      .limit(Math.min(500, Math.max(1, Number(req.query.limit) || 200)));

    res.json(serializeSupplierPurchaseInvoices(invoices, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[stock-inward invoices GET]');
  }
});

// ── GET /invoices/:id — detailed invoice reconciliation breakdown ─────────────
router.get('/invoices/:id', requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const invoice = await SupplierPurchaseInvoice.findById(req.params.id);
    if (!invoice) return res.status(404).json({ error: 'Supplier invoice not found' });
    res.json(serializeSupplierPurchaseInvoice(invoice, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[stock-inward invoices GET/:id]');
  }
});

// ── POST /invoices — Staff submits multi-product, multi-batch invoice FOR REVIEW
router.post('/invoices', requirePermission('purchases:receive'), async (req: any, res) => {
  try {
    const {
      supplierId,
      purchaseOrderId,
      invoiceNumber,
      invoiceDate,
      receivedDate,
      attachmentUrl,
      attachmentName,
      invoiceNotes,
      staffFlaggedCommercialIssue,
      staffCommercialIssueNote,
      items,
      idempotencyKey,
    } = req.body;

    const { invoice, _idempotent } = await submitSupplierPurchaseInvoice({
      tenantId: req.user.tenantId || 'shop',
      supplierId,
      purchaseOrderId,
      invoiceNumber,
      invoiceDate,
      receivedDate,
      attachmentUrl,
      attachmentName,
      invoiceNotes,
      staffFlaggedCommercialIssue,
      staffCommercialIssueNote,
      items,
      idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
      submittedBy: req.user.id,
      userRole: req.user?.role,
    });

    const payload = serializeSupplierPurchaseInvoice(invoice, req.user?.role);
    res.status(_idempotent ? 200 : 201).json(_idempotent ? { ...payload, _idempotent: true } : payload);
  } catch (err) {
    sendErpError(res, err, '[stock-inward invoices POST]');
  }
});

// ── POST /invoices/:id/resolve — authorized Admin resolves discrepancies ──────
router.post(
  '/invoices/:id/resolve',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('purchases:rates:view'),
  async (req: any, res) => {
    try {
      const updated = await resolveSupplierInvoiceDiscrepancies({
        tenantId: req.user.tenantId || 'shop',
        invoiceId: req.params.id,
        resolutions: req.body?.resolutions || [],
        adminResolutionNotes: req.body?.adminResolutionNotes,
        resolvedBy: req.user.id,
      });
      res.json(serializeSupplierPurchaseInvoice(updated, req.user?.role));
    } catch (err) {
      sendErpError(res, err, '[stock-inward invoices resolve POST]');
    }
  }
);

// ── POST /invoices/:id/post-grn — authorized Admin posts GRN & increases stock ─
router.post(
  '/invoices/:id/post-grn',
  requireAnyAdmin,
  requirePermission('purchases:receive'),
  async (req: any, res) => {
    try {
      const { goodsReceipt, invoice, purchaseOrder } = await postSupplierInvoiceGrn({
        tenantId: req.user.tenantId || 'shop',
        invoiceId: req.params.id,
        notes: req.body?.notes,
        postedBy: req.user.id,
        isFinancialUser: isFinancialAuthorized(req.user?.role),
      });
      res.status(201).json({
        goodsReceipt,
        invoice: serializeSupplierPurchaseInvoice(invoice, req.user?.role),
        purchaseOrder: serializePurchaseOrder(purchaseOrder, req.user?.role),
      });
    } catch (err) {
      sendErpError(res, err, '[stock-inward invoices post-grn POST]');
    }
  }
);

// ── POST /invoices/:id/reject — authorized Admin rejects submitted invoice ────
router.post(
  '/invoices/:id/reject',
  requireAnyAdmin,
  requirePermission('purchases:receive'),
  async (req: any, res) => {
    try {
      const rejected = await rejectSupplierInvoice({
        tenantId: req.user.tenantId || 'shop',
        invoiceId: req.params.id,
        reason: req.body?.reason,
        rejectedBy: req.user.id,
      });
      res.json(rejected);
    } catch (err) {
      sendErpError(res, err, '[stock-inward invoices reject POST]');
    }
  }
);

export default router;
