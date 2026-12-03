/**
 * Shop ERP Orders Route — Farmer Pre-Orders & Partial Deliveries
 * Mounted at /api/shop/erp-orders (and backward-compatible /api/shop-orders, /api/v1/shop/erp-orders)
 * Note: Mobile AquaShop /api/shop/orders remains untouched and handled separately in index.ts.
 */
import express from 'express';
import { ShopErpOrder } from '../models/order.js';
import { Product } from '../db.js';
import { authenticate, requireAnyAdmin, requirePermission } from '../middleware/auth.js';
import { logAudit } from '../utils/auditLog.js';

const router = express.Router();
router.use(authenticate);

function yyyymmdd(d = new Date()): string {
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}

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
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/', requirePermission('orders:view'), async (req, res) => {
  try {
    const filter: any = {};
    if (req.query.status)   filter.status = req.query.status;
    if (req.query.farmerId) filter.farmerId = req.query.farmerId;
    if (req.query.from || req.query.to) {
      filter.orderDate = {};
      if (req.query.from) filter.orderDate.$gte = new Date(req.query.from as string);
      if (req.query.to)   filter.orderDate.$lte = new Date(req.query.to as string);
    }

    const orders = await ShopErpOrder.find(filter).sort({ orderDate: -1 });
    res.json(orders);
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/:id', requirePermission('orders:view'), async (req, res) => {
  try {
    const order = await ShopErpOrder.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    res.json(order);
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/', requirePermission('orders:manage'), async (req: any, res) => {
  try {
    const { farmerId, farmerName, farmerPhone, expectedDeliveryDate, items, advancePaid, notes } = req.body;
    if (!farmerId || !farmerName || !items?.length) {
      return res.status(400).json({ error: 'farmerId, farmerName and items array are required' });
    }

    const dateStr = yyyymmdd();
    const count = await ShopErpOrder.countDocuments();
    const orderId = `ORD-${dateStr}-${String(count + 1).padStart(3, '0')}`;

    let totalAmount = 0;
    const resolvedItems: any[] = [];

    for (const item of items) {
      const product = await Product.findById(item.productId);
      const rate = item.rate || product?.approvedSellingRate || 0;
      const qty = Number(item.orderedQuantity);
      const total = Math.round(rate * qty * 100) / 100;
      totalAmount += total;

      resolvedItems.push({
        productId: item.productId,
        productName: product?.name || item.productName || 'Product',
        unit: product?.unit || item.unit || 'kg',
        orderedQuantity: qty,
        deliveredQuantity: 0,
        remainingQuantity: qty,
        rate,
        total,
      });
    }

    const advance = Number(advancePaid) || 0;
    const paymentBalance = Math.max(0, totalAmount - advance);

    const order = await ShopErpOrder.create({
      orderId,
      farmerId,
      farmerName,
      farmerPhone,
      expectedDeliveryDate: expectedDeliveryDate ? new Date(expectedDeliveryDate) : undefined,
      items: resolvedItems,
      totalAmount,
      advancePaid: advance,
      paymentBalance,
      payments: advance > 0 ? [{ amount: advance, method: 'Cash', createdBy: req.user.id }] : [],
      notes,
      createdBy: req.user.id,
    });

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'ORDER_CREATE',
      userId: req.user.id,
      collection: 'shoperporders',
      documentId: order._id,
      before: null,
      after: order.toObject(),
    });

    res.status(201).json(order);
  } catch (e: any) {
    console.error('[shopOrders POST]', e);
    res.status(500).json({ error: 'Server error: ' + e.message });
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
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/:id/deliveries', requirePermission('orders:manage'), async (req: any, res) => {
  try {
    const order = await ShopErpOrder.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const { items, notes } = req.body;
    if (!items?.length) return res.status(400).json({ error: 'Delivered items array required' });

    for (const delItem of items) {
      const line = order.items.find((i: any) => String(i.productId) === String(delItem.productId));
      if (line) {
        line.deliveredQuantity = (line.deliveredQuantity || 0) + Number(delItem.quantity);
        line.remainingQuantity = Math.max(0, line.orderedQuantity - line.deliveredQuantity);
      }
    }

    const allDelivered = order.items.every((i: any) => (i.remainingQuantity || 0) <= 0);
    order.status = allDelivered ? 'Delivered' : 'Partially Delivered';

    order.deliveries.push({
      deliveryNumber: `DEL-${Date.now().toString().slice(-6)}`,
      deliveryDate: new Date(),
      deliveredBy: req.user.name || req.user.id,
      items,
      notes,
    } as any);

    await order.save();
    res.json(order);
  } catch (e: any) {
    console.error('[shopOrders deliveries POST]', e);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/:id/payments', requirePermission('orders:manage'), async (req: any, res) => {
  try {
    const order = await ShopErpOrder.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const { amount, method, details } = req.body;
    if (!amount || Number(amount) <= 0) return res.status(400).json({ error: 'Positive amount required' });

    const numAmount = Number(amount);
    order.payments.push({
      amount: numAmount,
      method: method || 'Cash',
      date: new Date(),
      details: details || {},
      createdBy: req.user.id,
    } as any);

    order.advancePaid = (order.advancePaid || 0) + numAmount;
    order.paymentBalance = Math.max(0, order.totalAmount - order.advancePaid);
    await order.save();

    res.json(order);
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
