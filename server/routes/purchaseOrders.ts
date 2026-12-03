/**
 * Purchase Orders Route — Full Procurement Lifecycle, Printable PO, Batch GRN & Expense Allocation
 * Mounted at /api/purchase-orders, /api/shop/purchases, and /api/v1/shop/purchases
 */
import express from 'express';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { CompanyMaster } from '../models/companyMaster.js';
import {
  authenticate,
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission,
} from '../middleware/auth.js';
import {
  isFinancialAuthorized,
  serializeCompanyMaster,
  serializeGoodsReceipt,
  serializePurchaseExpense,
  serializePurchaseOrder,
  serializePurchaseOrders,
  serializeSupplier,
} from '../utils/serializer.js';
import { fromPaise, toPaise } from '../utils/money.js';
import {
  addPurchaseOrderExpense,
  allocatePurchaseOrderExpenses,
  createPurchaseOrder,
  receivePurchaseOrderGoods,
  transitionPurchaseOrderStatus,
} from '../services/procurementService.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

router.get('/pending-deliveries', requireAnyAdmin, requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const pos = await PurchaseOrder.find({
      status: {
        $in: [
          'DRAFT',
          'APPROVED',
          'ORDERED',
          'DISPATCHED',
          'PARTIALLY_RECEIVED',
          'draft',
          'sent',
          'partially_received',
        ],
      },
    })
      .populate('supplierId', 'name phoneNumber')
      .sort({ createdAt: -1 });
    res.json(serializePurchaseOrders(pos, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders/pending-deliveries]');
  }
});

router.get('/', requireAnyAdmin, requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const filter: any = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.supplierId) filter.supplierId = req.query.supplierId;
    if (req.query.companyId) filter.companyId = req.query.companyId;
    if (req.query.purchaseType) filter.purchaseType = req.query.purchaseType;
    if (req.query.from || req.query.to) {
      filter.createdAt = {};
      if (req.query.from) filter.createdAt.$gte = new Date(String(req.query.from));
      if (req.query.to) filter.createdAt.$lte = new Date(String(req.query.to));
    }
    const pos = await PurchaseOrder.find(filter)
      .populate('supplierId', 'name phoneNumber email')
      .sort({ createdAt: -1 });
    res.json(serializePurchaseOrders(pos, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders GET]');
  }
});

router.get('/:id/print', requireAnyAdmin, requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const po: any = await PurchaseOrder.findById(req.params.id).populate('supplierId');
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });

    const buyerEntity = await CompanyMaster.findOne({ recordType: 'shop_entity', isActive: true }).sort({ isDefault: -1 });
    const role = req.user?.role;

    res.json({
      printedAt: new Date().toISOString(),
      buyer: serializeCompanyMaster(buyerEntity, role),
      supplier: serializeSupplier(po.supplierId, role),
      purchaseOrder: serializePurchaseOrder(po, role),
    });
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders print GET]');
  }
});

router.get('/:id', requireAnyAdmin, requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const po = await PurchaseOrder.findById(req.params.id)
      .populate('supplierId', 'name phoneNumber email address gstin');
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });

    const [goodsReceipts, expenses] = await Promise.all([
      GoodsReceipt.find({ purchaseOrderId: req.params.id }).sort({ receiptDate: -1 }),
      PurchaseExpense.find({ purchaseOrderId: req.params.id }).sort({ expenseDate: -1 }),
    ]);

    const serializedPo = serializePurchaseOrder(po, req.user?.role);
    const serializedGrs = goodsReceipts.map((gr) => serializeGoodsReceipt(gr, req.user?.role));
    const safeExpenses = isFinancialAuthorized(req.user?.role)
      ? expenses.map((e) => serializePurchaseExpense(e, req.user?.role))
      : [];

    res.json({ ...serializedPo, goodsReceipts: serializedGrs, expenses: safeExpenses });
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders GET/:id]');
  }
});

router.post('/', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const {
      companyId,
      companyDealId,
      supplierId,
      purchaseType,
      paymentType,
      paymentTermsDays,
      supplierInvoiceNumber,
      supplierInvoiceDate,
      orderDiscountPercent,
      orderDiscountAmount,
      orderDiscountPaise,
      items,
      expectedDeliveryDate,
      notes,
      idempotencyKey,
    } = req.body;
    const { purchaseOrder, _idempotent } = await createPurchaseOrder({
      tenantId: req.user.tenantId || 'shop',
      companyId,
      companyDealId,
      supplierId,
      purchaseType,
      paymentType,
      paymentTermsDays,
      supplierInvoiceNumber,
      supplierInvoiceDate,
      orderDiscountPercent,
      orderDiscountAmount,
      orderDiscountPaise,
      items,
      expectedDeliveryDate,
      notes,
      idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
      createdBy: req.user.id,
    });
    const payload = serializePurchaseOrder(purchaseOrder, req.user?.role);
    res.status(_idempotent ? 200 : 201).json(_idempotent ? { ...payload, _idempotent: true } : payload);
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders POST]');
  }
});

// ── Explicit Lifecycle State Transition Endpoints ─────────────────────────────

router.post(
  '/:id/approve',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('purchases:create'),
  async (req: any, res) => {
    try {
      const po = await transitionPurchaseOrderStatus({
        tenantId: req.user.tenantId || 'shop',
        purchaseOrderId: req.params.id,
        targetStatus: 'APPROVED',
        reason: req.body?.reason,
        updatedBy: req.user.id,
      });
      res.json(serializePurchaseOrder(po, req.user?.role));
    } catch (err) {
      sendErpError(res, err, '[purchaseOrders approve POST]');
    }
  }
);

router.post('/:id/order', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const po = await transitionPurchaseOrderStatus({
      tenantId: req.user.tenantId || 'shop',
      purchaseOrderId: req.params.id,
      targetStatus: 'ORDERED',
      reason: req.body?.reason,
      updatedBy: req.user.id,
    });
    res.json(serializePurchaseOrder(po, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders order POST]');
  }
});

router.post('/:id/dispatch', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const po = await transitionPurchaseOrderStatus({
      tenantId: req.user.tenantId || 'shop',
      purchaseOrderId: req.params.id,
      targetStatus: 'DISPATCHED',
      supplierInvoiceNumber: req.body?.supplierInvoiceNumber,
      supplierInvoiceDate: req.body?.supplierInvoiceDate,
      reason: req.body?.reason,
      updatedBy: req.user.id,
    });
    res.json(serializePurchaseOrder(po, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders dispatch POST]');
  }
});

router.post('/:id/close', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const po = await transitionPurchaseOrderStatus({
      tenantId: req.user.tenantId || 'shop',
      purchaseOrderId: req.params.id,
      targetStatus: 'CLOSED',
      reason: req.body?.reason,
      updatedBy: req.user.id,
    });
    res.json(serializePurchaseOrder(po, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders close POST]');
  }
});

router.put('/:id', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const po: any = await PurchaseOrder.findById(req.params.id);
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });
    if (['cancelled', 'CANCELLED', 'CLOSED'].includes(po.status)) {
      return res.status(400).json({ error: `Cannot update a PO in status ${po.status}` });
    }

    if (req.body.status !== undefined) {
      await transitionPurchaseOrderStatus({
        tenantId: req.user.tenantId || 'shop',
        purchaseOrderId: req.params.id,
        targetStatus: req.body.status,
        supplierInvoiceNumber: req.body.supplierInvoiceNumber,
        supplierInvoiceDate: req.body.supplierInvoiceDate,
        updatedBy: req.user.id,
      });
    }

    const allowedFields = ['expectedDeliveryDate', 'notes', 'supplierInvoiceNumber', 'supplierInvoiceDate', 'paymentTermsDays'];
    const update: any = {};
    for (const field of allowedFields) {
      if (req.body[field] !== undefined) update[field] = req.body[field];
    }

    const updated = Object.keys(update).length
      ? await PurchaseOrder.findByIdAndUpdate(
          req.params.id,
          { $set: update },
          { new: true, runValidators: true }
        ).populate('supplierId', 'name phoneNumber email')
      : await PurchaseOrder.findById(req.params.id).populate('supplierId', 'name phoneNumber email');

    res.json(serializePurchaseOrder(updated, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders PUT]');
  }
});

router.delete('/:id', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const po = await transitionPurchaseOrderStatus({
      tenantId: req.user.tenantId || 'shop',
      purchaseOrderId: req.params.id,
      targetStatus: 'CANCELLED',
      reason: req.body?.reason,
      updatedBy: req.user.id,
    });
    res.json({ message: 'Purchase order cancelled', po: serializePurchaseOrder(po, req.user?.role) });
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders DELETE]');
  }
});

router.post('/:id/receive', requireAnyAdmin, requirePermission('purchases:receive'), async (req: any, res) => {
  try {
    const { items, supplierInvoiceNumber, supplierInvoiceDate, notes, idempotencyKey } = req.body;
    const { goodsReceipt, updatedPO, _idempotent } = await receivePurchaseOrderGoods({
      tenantId: req.user.tenantId || 'shop',
      purchaseOrderId: req.params.id,
      items,
      supplierInvoiceNumber,
      supplierInvoiceDate,
      notes,
      idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
      receivedBy: req.user.id,
    });

    res.status(_idempotent ? 200 : 201).json({
      goodsReceipt: serializeGoodsReceipt(goodsReceipt, req.user?.role),
      updatedPO: serializePurchaseOrder(updatedPO, req.user?.role),
      ...(_idempotent ? { _idempotent: true } : {}),
    });
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders receive]');
  }
});

router.post(
  '/:id/expenses',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('purchases:expenses'),
  async (req: any, res) => {
    try {
      const {
        category,
        amount,
        expenseDate,
        paymentMethod,
        referenceNumber,
        paidBy,
        notes,
        vehicleDetails,
        attachmentUrl,
        idempotencyKey,
      } = req.body;
      if (!category) return res.status(400).json({ error: 'category is required' });
      if (amount == null || Number(amount) < 0) {
        return res.status(400).json({ error: 'amount is required and must be >= 0' });
      }

      const { expense, _idempotent } = await addPurchaseOrderExpense({
        tenantId: req.user.tenantId || 'shop',
        purchaseOrderId: req.params.id,
        category,
        amount: Number(amount),
        expenseDate,
        paymentMethod,
        referenceNumber,
        paidBy,
        notes,
        vehicleDetails,
        attachmentUrl,
        idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
        createdBy: req.user.id,
      });

      res.status(_idempotent ? 200 : 201).json(_idempotent ? { ...expense.toObject(), _idempotent: true } : expense);
    } catch (err) {
      sendErpError(res, err, '[purchaseOrders expenses POST]');
    }
  }
);

router.post(
  '/:id/expenses/allocate',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('purchases:expenses'),
  async (req: any, res) => {
    try {
      const { expenseIds, allocationMethod, idempotencyKey } = req.body;
      const result = await allocatePurchaseOrderExpenses({
        tenantId: req.user.tenantId || 'shop',
        purchaseOrderId: req.params.id,
        expenseIds,
        allocationMethod: allocationMethod === 'by_quantity' ? 'by_quantity' : 'by_value',
        idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
        allocatedBy: req.user.id,
      });
      res.status(200).json(result);
    } catch (err) {
      sendErpError(res, err, '[purchaseOrders expenses allocate POST]');
    }
  }
);

router.get('/:id/expenses', requireAnyAdmin, requireFinancialAccess, requirePermission('purchases:expenses'), async (req, res) => {
  try {
    const po = await PurchaseOrder.findById(req.params.id);
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });

    const expenses = await PurchaseExpense.find({ purchaseOrderId: req.params.id }).sort({ expenseDate: -1 });
    const productSubtotalPaise = (po.items || []).reduce(
      (sum: number, it: any) => sum + (it.totalAmountPaise ?? toPaise(it.totalAmount || 0)),
      0
    );
    const totalExpensesPaise = expenses.reduce(
      (sum: number, e: any) => sum + (e.amountPaise ?? toPaise(e.amount || 0)),
      0
    );
    const allocatedExpensesPaise = expenses
      .filter((e: any) => e.allocatedToBatches === true)
      .reduce((sum: number, e: any) => sum + (e.amountPaise ?? toPaise(e.amount || 0)), 0);
    const totalLandedCostPaise = productSubtotalPaise + totalExpensesPaise;

    res.json({
      expenses,
      productSubtotal: fromPaise(productSubtotalPaise),
      totalExpenses: fromPaise(totalExpensesPaise),
      allocatedExpenses: fromPaise(allocatedExpensesPaise),
      unallocatedExpenses: fromPaise(totalExpensesPaise - allocatedExpensesPaise),
      totalLandedCost: fromPaise(totalLandedCostPaise),
      productSubtotalPaise,
      totalExpensesPaise,
      allocatedExpensesPaise,
      unallocatedExpensesPaise: totalExpensesPaise - allocatedExpensesPaise,
      totalLandedCostPaise,
    });
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders expenses GET]');
  }
});

export default router;
