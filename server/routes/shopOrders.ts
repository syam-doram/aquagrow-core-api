/**
 * Shop ERP Orders Route — Farmer Pre-Orders & Partial Deliveries
 * Mounted at /api/shop/erp-orders (and backward-compatible /api/shop-orders, /api/v1/shop/erp-orders)
 * Isolated cleanly on `ShopErpOrder` (`shoperporders`), leaving Mobile AquaShop (`shoporders`) untouched.
 */
import express from 'express';
import { ShopErpOrder } from '../models/order.js';
import { Product } from '../db.js';
import { authenticate, requireAnyAdmin, requirePermission } from '../middleware/auth.js';
import { logAudit } from '../utils/auditLog.js';
import { fromPaise, multiplyRatePaiseByQty, toPaise, toPaiseOptional } from '../utils/money.js';
import { withTransaction } from '../utils/transaction.js';
import { requireShopFarmer } from '../services/farmerCreditService.js';
import { deductStockFEFO } from '../services/inventoryService.js';
import { nextSequenceNumber } from '../services/sequenceService.js';
import { sendErpError, ErpError } from '../services/erpErrors.js';
import { evaluateProductBillingReadiness } from '../utils/productReadiness.js';

const router = express.Router();
router.use(authenticate);

router.get('/calendar', requirePermission('orders:view'), async (_req, res) => {
  try {
    const orders = await ShopErpOrder.find({
      status: { $in: ['Pending', 'Confirmed', 'Partially Delivered'] },
    }).sort({ expectedDeliveryDate: 1 });

    const grouped: Record<string, any[]> = {};
    for (const ord of orders) {
      const dateKey = ord.expectedDeliveryDate
        ? ord.expectedDeliveryDate.toISOString().slice(0, 10)
        : 'Unscheduled';
      if (!grouped[dateKey]) grouped[dateKey] = [];
      grouped[dateKey].push(ord);
    }

    res.json(grouped);
  } catch (err) {
    sendErpError(res, err, '[shopOrders/calendar]');
  }
});

router.get('/', requirePermission('orders:view'), async (req, res) => {
  try {
    const filter: any = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.farmerId) filter.farmerId = req.query.farmerId;
    if (req.query.from || req.query.to) {
      filter.orderDate = {};
      if (req.query.from) filter.orderDate.$gte = new Date(req.query.from as string);
      if (req.query.to) filter.orderDate.$lte = new Date(req.query.to as string);
    }

    const orders = await ShopErpOrder.find(filter).sort({ orderDate: -1 });
    res.json(orders);
  } catch (err) {
    sendErpError(res, err, '[shopOrders GET]');
  }
});

router.get('/:id', requirePermission('orders:view'), async (req, res) => {
  try {
    const order = await ShopErpOrder.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    res.json(order);
  } catch (err) {
    sendErpError(res, err, '[shopOrders GET/:id]');
  }
});

router.post('/', requirePermission('orders:manage'), async (req: any, res) => {
  try {
    const {
      farmerId,
      farmerName,
      farmerPhone,
      cultureId,
      expectedDeliveryDate,
      items,
      advancePaid,
      notes,
      idempotencyKey,
    } = req.body;

    if (!farmerId || !items?.length) {
      return res.status(400).json({ error: 'farmerId and items array are required' });
    }

    const tenantId = req.user.tenantId || 'shop';
    const cleanKey = (idempotencyKey || req.headers['idempotency-key'])
      ? String(idempotencyKey || req.headers['idempotency-key']).trim()
      : undefined;

    const result = await withTransaction(async (session) => {
      if (cleanKey) {
        const existing = await ShopErpOrder.findOne({ idempotencyKey: cleanKey }).session(session);
        if (existing) return { order: existing, _idempotent: true };
      }

      const farmer: any = await requireShopFarmer(farmerId, session);
      const orderId = await nextSequenceNumber('ORD', { tenantId, dateScope: 'day', session });

      let totalAmountPaise = 0;
      const resolvedItems: any[] = [];

      for (const item of items) {
        const product: any = await Product.findById(item.productId).session(session);
        if (!product) throw new ErpError(404, 'PRODUCT_NOT_FOUND', `Product not found: ${item.productId}`);

        if (item.rate == null && item.ratePaise == null) {
          const readiness = evaluateProductBillingReadiness(product);
          if (!readiness.billingEligible) {
            throw new ErpError(
              422,
              readiness.primaryErrorCode || 'INVALID_PRODUCT_PRICING',
              readiness.primaryErrorMessage || `Product "${product.name}" has incomplete or invalid pricing.`
            );
          }
        }

        const ratePaise =
          item.ratePaise != null
            ? Math.round(Number(item.ratePaise))
            : item.rate != null
              ? toPaise(item.rate)
              : product.approvedSellingRatePaise ?? toPaiseOptional(product.approvedSellingRate) ?? 0;

        const qty = Number(item.orderedQuantity);
        if (!Number.isFinite(qty) || qty <= 0) {
          throw new ErpError(400, 'INVALID_ORDER_QTY', 'Each item requires positive orderedQuantity.');
        }

        const totalPaise = multiplyRatePaiseByQty(ratePaise, qty);
        totalAmountPaise += totalPaise;

        resolvedItems.push({
          productId: product._id,
          productName: product.name || item.productName || 'Product',
          unit: product.baseStockUnit || product.unit || item.unit || 'kg',
          orderedQuantity: qty,
          deliveredQuantity: 0,
          remainingQuantity: qty,
          rate: fromPaise(ratePaise),
          ratePaise,
          total: fromPaise(totalPaise),
          totalPaise,
        });
      }

      const advancePaise = toPaiseOptional(advancePaid) ?? 0;
      if (advancePaise > totalAmountPaise) {
        throw new ErpError(400, 'OVERPAYMENT_NOT_ALLOWED', 'Advance payment cannot exceed total order amount.');
      }
      const balancePaise = Math.max(0, totalAmountPaise - advancePaise);

      const [order] = await ShopErpOrder.create(
        [
          {
            tenantId,
            orderId,
            farmerId: String(farmer._id),
            cultureId: cultureId || undefined,
            farmerName: farmerName || farmer.name,
            farmerPhone: farmerPhone || farmer.phoneNumber,
            expectedDeliveryDate: expectedDeliveryDate ? new Date(expectedDeliveryDate) : undefined,
            items: resolvedItems,
            totalAmount: fromPaise(totalAmountPaise),
            totalAmountPaise,
            advancePaid: fromPaise(advancePaise),
            advancePaidPaise: advancePaise,
            paymentBalance: fromPaise(balancePaise),
            paymentBalancePaise: balancePaise,
            payments:
              advancePaise > 0
                ? [
                    {
                      amount: fromPaise(advancePaise),
                      amountPaise: advancePaise,
                      method: 'Cash',
                      createdBy: req.user.id,
                    },
                  ]
                : [],
            notes,
            ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
            createdBy: req.user.id,
          },
        ],
        { session }
      );

      await logAudit({
        tenantId,
        action: 'ORDER_CREATE',
        userId: req.user.id,
        collection: 'shoperporders',
        documentId: order._id,
        before: null,
        after: order.toObject(),
        session,
      });

      return { order, _idempotent: false };
    });

    res.status(result._idempotent ? 200 : 201).json(result.order);
  } catch (err) {
    sendErpError(res, err, '[shopOrders POST]');
  }
});

router.put('/:id/status', requireAnyAdmin, requirePermission('orders:manage'), async (req: any, res) => {
  try {
    const { status } = req.body;
    const allowed = ['Pending', 'Confirmed', 'Partially Delivered', 'Delivered', 'Cancelled'];
    if (!status || !allowed.includes(status)) {
      return res.status(400).json({ error: `Invalid status. Allowed: ${allowed.join(', ')}` });
    }

    const order = await ShopErpOrder.findByIdAndUpdate(
      req.params.id,
      { $set: { status } },
      { new: true, runValidators: true }
    );
    if (!order) return res.status(404).json({ error: 'Order not found' });
    res.json(order);
  } catch (err) {
    sendErpError(res, err, '[shopOrders status PUT]');
  }
});

router.post('/:id/deliveries', requirePermission('orders:manage'), async (req: any, res) => {
  try {
    const { items, notes, deductStock = false, idempotencyKey } = req.body;
    if (!items?.length) return res.status(400).json({ error: 'Delivered items array required' });

    const tenantId = req.user.tenantId || 'shop';
    const order = await withTransaction(async (session) => {
      const ord: any = await ShopErpOrder.findById(req.params.id).session(session);
      if (!ord) throw new ErpError(404, 'ORDER_NOT_FOUND', 'Order not found');
      if (ord.status === 'Cancelled') throw new ErpError(400, 'ORDER_CANCELLED', 'Order is cancelled');

      const deliveryItems: any[] = [];
      for (const delItem of items) {
        const line = ord.items.find((i: any) => String(i.productId) === String(delItem.productId));
        if (!line) throw new ErpError(400, 'ORDER_ITEM_NOT_FOUND', `Product ${delItem.productId} not on order`);

        const delQty = Number(delItem.quantity);
        if (!Number.isFinite(delQty) || delQty <= 0) {
          throw new ErpError(400, 'INVALID_DELIVERY_QTY', 'Delivery quantity must be positive.');
        }

        let batchAllocations: any[] = [];
        if (deductStock) {
          const deduction = await deductStockFEFO({
            tenantId,
            productId: line.productId,
            requestedQuantity: delQty,
            requestedUnit: line.unit,
            preferredBatchId: delItem.batchId,
            referenceType: 'ShopErpOrder',
            referenceId: ord._id,
            reason: 'order_delivery',
            createdBy: req.user.id,
            notes: `Order ${ord.orderId} delivery`,
            session,
          });
          batchAllocations = deduction.allocations.map((a) => ({
            batchId: a.batchId,
            batchNumber: a.batchNumber,
            quantity: a.quantity,
          }));
        }

        line.deliveredQuantity = (line.deliveredQuantity || 0) + delQty;
        line.remainingQuantity = Math.max(0, line.orderedQuantity - line.deliveredQuantity);

        deliveryItems.push({
          productId: line.productId,
          batchId: delItem.batchId || batchAllocations[0]?.batchId,
          quantity: delQty,
          batchAllocations,
        });
      }

      const allDelivered = ord.items.every((i: any) => (i.remainingQuantity || 0) <= 0);
      ord.status = allDelivered ? 'Delivered' : 'Partially Delivered';
      const deliveryNumber = await nextSequenceNumber('DEL', { tenantId, dateScope: 'day', session });

      ord.deliveries.push({
        deliveryNumber,
        deliveryDate: new Date(),
        deliveredBy: req.user.name || req.user.id,
        idempotencyKey,
        items: deliveryItems,
        notes,
      } as any);

      await ord.save({ session });

      await logAudit({
        tenantId,
        action: 'ORDER_DELIVERY',
        userId: req.user.id,
        collection: 'shoperporders',
        documentId: ord._id,
        before: null,
        after: { deliveryNumber, items: deliveryItems, status: ord.status },
        session,
      });

      return ord;
    });

    res.json(order);
  } catch (err) {
    sendErpError(res, err, '[shopOrders deliveries POST]');
  }
});

router.post('/:id/payments', requirePermission('orders:manage'), async (req: any, res) => {
  try {
    const { amount, method, details } = req.body;
    if (!amount || Number(amount) <= 0) return res.status(400).json({ error: 'Positive amount required' });

    const amountPaise = toPaise(amount);
    const order = await withTransaction(async (session) => {
      const ord: any = await ShopErpOrder.findById(req.params.id).session(session);
      if (!ord) throw new ErpError(404, 'ORDER_NOT_FOUND', 'Order not found');

      const totalPaise = ord.totalAmountPaise ?? toPaise(ord.totalAmount || 0);
      const prevPaidPaise = ord.advancePaidPaise ?? toPaise(ord.advancePaid || 0);
      if (prevPaidPaise + amountPaise > totalPaise) {
        throw new ErpError(400, 'OVERPAYMENT_NOT_ALLOWED', 'Payment exceeds remaining order balance.');
      }

      ord.payments.push({
        amount: fromPaise(amountPaise),
        amountPaise,
        method: method || 'Cash',
        date: new Date(),
        details: details || {},
        createdBy: req.user.id,
      } as any);

      const nextPaidPaise = prevPaidPaise + amountPaise;
      const nextBalPaise = Math.max(0, totalPaise - nextPaidPaise);
      ord.advancePaidPaise = nextPaidPaise;
      ord.advancePaid = fromPaise(nextPaidPaise);
      ord.paymentBalancePaise = nextBalPaise;
      ord.paymentBalance = fromPaise(nextBalPaise);
      await ord.save({ session });
      return ord;
    });

    res.json(order);
  } catch (err) {
    sendErpError(res, err, '[shopOrders payments POST]');
  }
});

export default router;
