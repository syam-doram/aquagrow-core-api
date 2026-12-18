/**
 * Purchase Orders Route — Full Procurement Lifecycle, Printable PO, Batch GRN & Expense Allocation
 * Mounted at /api/purchase-orders, /api/shop/purchases, and /api/v1/shop/purchases
 */
import express from 'express';
import mongoose from 'mongoose';
import { PurchaseShipment } from '../models/purchaseShipment.js';
import { serializePurchaseShipment } from '../utils/serializer.js';
import { FINANCIAL_AUTHORIZED_ROLES } from '../constants/roles.js';
import { getIstDateKey, getIstDayBounds, getIstMonthBounds, getIstMonthKey } from '../services/sequenceService.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { SupplierPayment } from '../models/supplierPayment.js';
import { SupplierPurchaseInvoice } from '../models/supplierPurchaseInvoice.js';
import { SupplierReturn } from '../models/supplierReturn.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { AdminUser as CoreAdminUser } from '../db.js';
import { AdminUser as StaffUser } from '../models/adminUser.js';
import { AuditLog } from '../utils/auditLog.js';
import {
  authenticate,
  requireAnyAdmin,
  requireAnyPermission,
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
  serializeSupplierPayment,
  serializeSupplierPurchaseInvoices,
} from '../utils/serializer.js';
import { fromPaise, toPaise } from '../utils/money.js';
import {
  addPurchaseOrderExpense,
  allocatePurchaseOrderExpenses,
  buildPoCopyDraft,
  createPurchaseOrder,
  normalizePoStatus,
  PO_CANCELLATION_REASONS,
  receivePurchaseOrderGoods,
  recordSupplierPayment,
  transitionPurchaseOrderStatus,
  updateDraftPurchaseOrder,
  upsertPurchaseShipmentLogistics,
} from '../services/procurementService.js';
import {
  computePoPayableBreakdownPure,
  inspectGrnReversalEligibility,
  inspectPurchaseOrderDependencies,
  isQueryReady,
  recordPurchaseExpensePayment,
  reverseGoodsReceipt,
  reversePurchaseExpense,
} from '../services/supplierPayableService.js';
import { sendErpError } from '../services/erpErrors.js';

function expandPoStatusFilter(rawStatus: string): string[] {
  const s = String(rawStatus || '').trim();
  const canonical = normalizePoStatus(s);
  const map: Record<string, string[]> = {
    DRAFT: ['DRAFT', 'draft'],
    APPROVED: ['APPROVED', 'approved'],
    ORDERED: ['ORDERED', 'ordered', 'sent'],
    DISPATCHED: ['DISPATCHED', 'dispatched'],
    PARTIALLY_RECEIVED: ['PARTIALLY_RECEIVED', 'partially_received'],
    RECEIVED: ['RECEIVED', 'received'],
    CLOSED: ['CLOSED', 'closed'],
    CANCELLED: ['CANCELLED', 'cancelled'],
  };
  return map[canonical] || [s];
}

const router = express.Router();
router.use(authenticate);

router.get('/calendar', requireAnyAdmin, requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const monthKey = String(req.query.month || getIstMonthKey()).slice(0, 7);
    const bounds = getIstMonthBounds(monthKey);
    const isFinancial = FINANCIAL_AUTHORIZED_ROLES.has(req.user?.role);

    const pos: any[] = await PurchaseOrder.find({
      orderDate: { $gte: bounds.start, $lte: bounds.end },
    })
      .populate('supplierId', 'name supplierCode')
      .sort({ orderDate: 1 })
      .lean();

    const poIds = pos.map((p) => p._id);
    const [shipments, expenses] = await Promise.all([
      poIds.length > 0 ? PurchaseShipment.find({ purchaseOrderId: { $in: poIds } }).lean() : [],
      poIds.length > 0 && isFinancial
        ? PurchaseExpense.find({ purchaseOrderId: { $in: poIds } }).lean()
        : [],
    ]);

    const expByPo = new Map<string, number>();
    for (const e of expenses as any[]) {
      const k = String(e.purchaseOrderId);
      expByPo.set(k, (expByPo.get(k) || 0) + Number(e.amountPaise ?? toPaise(e.amount || 0)));
    }

    const shipByPo = new Map<string, any>();
    for (const s of shipments as any[]) {
      const k = String(s.purchaseOrderId);
      if (!shipByPo.has(k)) shipByPo.set(k, s);
    }

    const dayMap = new Map<string, any>();
    for (const dk of bounds.dateKeys) {
      dayMap.set(dk, {
        dateKey: dk,
        poCount: 0,
        orderedCount: 0,
        dispatchedCount: 0,
        receivedCount: 0,
        cancelledCount: 0,
        ...(isFinancial
          ? {
              totalAmountPaise: 0,
              totalAmount: 0,
              paidAmountPaise: 0,
              pendingAmountPaise: 0,
              transportExpensesPaise: 0,
            }
          : {}),
        orders: [] as any[],
      });
    }

    let monthPoCount = 0;
    let monthTotalPaise = 0;
    let monthPaidPaise = 0;
    let monthExpensesPaise = 0;

    for (const po of pos) {
      const dk = getIstDateKey(new Date(po.orderDate || po.createdAt));
      const day = dayMap.get(dk);
      if (!day) continue;
      let canonicalStatus = 'DRAFT';
      try {
        canonicalStatus = normalizePoStatus(po.status);
      } catch {
        canonicalStatus = String(po.status || '').toUpperCase();
      }
      monthPoCount += 1;
      day.poCount += 1;
      if (canonicalStatus === 'DRAFT' || canonicalStatus === 'APPROVED' || canonicalStatus === 'ORDERED') {
        day.orderedCount += 1;
      } else if (canonicalStatus === 'DISPATCHED' || canonicalStatus === 'PARTIALLY_RECEIVED') {
        day.dispatchedCount += 1;
      } else if (canonicalStatus === 'RECEIVED' || canonicalStatus === 'CLOSED') {
        day.receivedCount += 1;
      } else if (canonicalStatus === 'CANCELLED') {
        day.cancelledCount += 1;
      }

      const ship = shipByPo.get(String(po._id));
      const totalP = Number(
        po.totalExpectedAmountPaise ??
          po.totalAmountPaise ??
          toPaise(po.totalExpectedAmount ?? po.totalAmount ?? 0)
      );
      const paidP = Number(po.paidAmountPaise ?? toPaise(po.paidAmount || 0));
      const expP = expByPo.get(String(po._id)) || 0;

      if (isFinancial && canonicalStatus !== 'CANCELLED') {
        day.totalAmountPaise += totalP;
        day.totalAmount = fromPaise(day.totalAmountPaise);
        day.paidAmountPaise += paidP;
        day.pendingAmountPaise += Math.max(0, totalP - paidP);
        day.transportExpensesPaise += expP;
        monthTotalPaise += totalP;
        monthPaidPaise += paidP;
        monthExpensesPaise += expP;
      }

      day.orders.push({
        _id: po._id,
        poNumber: po.poNumber,
        status: po.status,
        reconciliationStatus: canonicalStatus === 'CANCELLED' ? 'Not Applicable' : po.reconciliationStatus || 'Pending',
        logisticsStatus: ship?.logisticsStatus || po.logisticsStatus || 'awaiting_loading',
        vehicleOwnership:
          ship?.ownership ||
          ship?.vehicleOwnership ||
          po.vehicleDetails?.ownership ||
          po.vehicleDetails?.vehicleOwnership,
        vehicleNumber: ship?.vehicleNumber || po.vehicleDetails?.vehicleNumber,
        supplierName: po.supplierId?.name || po.supplierName || 'Supplier',
        itemCount: (po.items || []).length,
        ...(isFinancial
          ? {
              totalAmountPaise: totalP,
              totalAmount: fromPaise(totalP),
              paidAmountPaise: paidP,
              paymentStatus: po.paymentStatus,
              transportExpensesPaise: expP,
            }
          : { redactedFinancials: true }),
      });
    }

    res.json({
      monthKey: bounds.monthKey,
      from: bounds.from,
      to: bounds.to,
      redactedFinancials: !isFinancial,
      summary: isFinancial
        ? {
            poCount: monthPoCount,
            totalAmountPaise: monthTotalPaise,
            totalAmount: fromPaise(monthTotalPaise),
            paidAmountPaise: monthPaidPaise,
            pendingAmountPaise: Math.max(0, monthTotalPaise - monthPaidPaise),
            transportExpensesPaise: monthExpensesPaise,
          }
        : {
            poCount: monthPoCount,
            redactedFinancials: true,
          },
      days: [...dayMap.values()],
    });
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders calendar GET]');
  }
});

router.get('/daily/:date', requireAnyAdmin, requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const bounds = getIstDayBounds(String(req.params.date).slice(0, 10));
    const isFinancial = FINANCIAL_AUTHORIZED_ROLES.has(req.user?.role);
    const pos: any[] = await PurchaseOrder.find({
      orderDate: { $gte: bounds.start, $lte: bounds.end },
    })
      .populate('supplierId', 'name supplierCode phoneNumber')
      .sort({ orderDate: 1, createdAt: 1 })
      .lean();

    const poIds = pos.map((p) => p._id);
    const [shipments, expenses] = await Promise.all([
      poIds.length > 0 ? PurchaseShipment.find({ purchaseOrderId: { $in: poIds } }).lean() : [],
      poIds.length > 0 && isFinancial
        ? PurchaseExpense.find({ purchaseOrderId: { $in: poIds } }).lean()
        : [],
    ]);

    const orders = pos.map((po) => {
      const poShipments = (shipments as any[])
        .filter((s) => String(s.purchaseOrderId) === String(po._id))
        .map((s) => serializePurchaseShipment(s));
      const poExpenses = (expenses as any[]).filter((e) => String(e.purchaseOrderId) === String(po._id));
      const base: any = {
        _id: po._id,
        poNumber: po.poNumber,
        orderDate: po.orderDate,
        expectedDeliveryDate: po.expectedDeliveryDate,
        status: po.status,
        logisticsStatus: poShipments[0]?.logisticsStatus || po.logisticsStatus || 'awaiting_loading',
        supplier: po.supplierId,
        shipments: poShipments,
        items: (po.items || []).map((it: any) => ({
          productId: it.productId,
          productName: it.productName,
          sku: it.sku,
          orderedQty: it.orderedQty,
          receivedQty: it.receivedQty,
          unit: it.unit,
          ...(isFinancial
            ? {
                unitPricePaise: it.unitPricePaise,
                unitPrice: fromPaise(it.unitPricePaise || 0),
                totalAmountPaise: it.totalAmountPaise,
                totalAmount: fromPaise(it.totalAmountPaise || 0),
              }
            : {}),
        })),
      };
      if (isFinancial) {
        const totalP = Number(
          po.totalExpectedAmountPaise ??
            po.totalAmountPaise ??
            toPaise(po.totalExpectedAmount ?? po.totalAmount ?? 0)
        );
        const paidP = Number(po.paidAmountPaise ?? toPaise(po.paidAmount || 0));
        base.totalAmountPaise = totalP;
        base.totalAmount = fromPaise(totalP);
        base.paidAmountPaise = paidP;
        base.paymentStatus = po.paymentStatus;
        base.expenses = poExpenses;
      } else {
        base.redactedFinancials = true;
      }
      return base;
    });

    res.json({
      dateKey: bounds.dateKey,
      redactedFinancials: !isFinancial,
      orders,
      count: orders.length,
    });
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders daily GET]');
  }
});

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

router.get('/cancellation-reasons', requireAnyAdmin, requirePermission('purchases:view'), (_req, res) => {
  res.json({ reasons: PO_CANCELLATION_REASONS });
});

router.get('/', requireAnyAdmin, requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const filter: any = {};
    if (req.query.status) {
      const variants = expandPoStatusFilter(String(req.query.status));
      filter.status = variants.length > 1 ? { $in: variants } : variants[0];
    }
    if (req.query.supplierId) filter.supplierId = req.query.supplierId;
    if (req.query.companyId) filter.companyId = req.query.companyId;
    if (req.query.purchaseType) filter.purchaseType = req.query.purchaseType;

    const parseIstBound = (raw: string, endOfDay: boolean) => {
      const s = String(raw).trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        return new Date(`${s}${endOfDay ? 'T23:59:59.999+05:30' : 'T00:00:00.000+05:30'}`);
      }
      return new Date(s);
    };
    const fromDate = req.query.from ? parseIstBound(String(req.query.from), false) : null;
    const toDate = req.query.to ? parseIstBound(String(req.query.to), true) : null;
    if (fromDate || toDate) {
      const dateCond: any = {};
      if (fromDate && !Number.isNaN(fromDate.getTime())) dateCond.$gte = fromDate;
      if (toDate && !Number.isNaN(toDate.getTime())) dateCond.$lte = toDate;
      if (Object.keys(dateCond).length > 0) {
        filter.$or = [
          { orderDate: dateCond },
          { orderDate: { $exists: false }, createdAt: dateCond },
        ];
      }
    }

    const pos = await PurchaseOrder.find(filter)
      .populate('supplierId', 'name phoneNumber email paymentTermsDays')
      .sort({ createdAt: -1 });

    const financialOk = isFinancialAuthorized(req.user?.role);
    const nowMs = Date.now();
    let rows = serializePurchaseOrders(pos, req.user?.role);

    if (fromDate || toDate) {
      rows = rows.filter((r: any) => {
        const dt = new Date(r.orderDate || r.createdAt).getTime();
        if (Number.isNaN(dt)) return true;
        if (fromDate && !Number.isNaN(fromDate.getTime()) && dt < fromDate.getTime()) return false;
        if (toDate && !Number.isNaN(toDate.getTime()) && dt > toDate.getTime()) return false;
        return true;
      });
    }

    if (financialOk) {
      rows = rows.map((r: any) => {
        const confirmedPayablePaise = Number(r.confirmedPayablePaise ?? r.totalReceivedAmountPaise ?? 0);
        const supplierReimbursablePaise = Number(r.supplierReimbursableExpensePaise ?? 0);
        const creditNotePaise = Number(r.creditNoteAdjustedPaise ?? 0);
        const totalSupplierPayablePaise = Math.max(0, confirmedPayablePaise + supplierReimbursablePaise - creditNotePaise);
        const paidPaise = Number(r.paidAmountPaise ?? 0);
        const remainingPayablePaise =
          String(r.status || '').toUpperCase() === 'CANCELLED'
            ? 0
            : Math.max(0, Number(r.balancePaise ?? Math.max(0, totalSupplierPayablePaise - paidPaise)));
        const termsDays = Math.max(0, Number(r.paymentTermsDays ?? r.supplierId?.paymentTermsDays ?? 0));
        let due: Date | null = r.paymentDueDate ? new Date(r.paymentDueDate) : null;
        if (!due && totalSupplierPayablePaise > 0) {
          const anchor = r.supplierInvoiceDate || r.receivedDate || r.orderDate || r.createdAt;
          if (anchor) due = new Date(new Date(anchor).getTime() + termsDays * 86_400_000);
        }
        const overdueDays =
          remainingPayablePaise > 0 && due && !Number.isNaN(due.getTime()) && nowMs > due.getTime()
            ? Math.max(1, Math.floor((nowMs - due.getTime()) / 86_400_000))
            : 0;
        return {
          ...r,
          confirmedPayablePaise,
          totalSupplierPayablePaise,
          remainingPayablePaise,
          paymentDueDate: due || r.paymentDueDate || null,
          isOverdue: overdueDays > 0,
          overdueDays,
          paymentStatus: r.paymentStatus || (totalSupplierPayablePaise > 0 && remainingPayablePaise === 0 ? 'paid' : paidPaise > 0 ? 'partial' : 'unpaid'),
        };
      });

      if (req.query.paymentStatus) {
        const targetPay = String(req.query.paymentStatus).trim().toLowerCase();
        if (targetPay === 'overdue') {
          rows = rows.filter((r: any) => Boolean(r.isOverdue));
        } else {
          rows = rows.filter((r: any) => String(r.paymentStatus || 'unpaid').toLowerCase() === targetPay);
        }
      }
    }

    res.json(rows);
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders GET]');
  }
});

router.get('/:id/print', requireAnyAdmin, requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const po: any = await PurchaseOrder.findById(req.params.id).populate('supplierId');
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });

    const role = req.user?.role;
    const financialOk = isFinancialAuthorized(role);

    const [buyerEntity, poCompanyEntity, goodsReceipts, shipments, expenses] = await Promise.all([
      CompanyMaster.findOne({ recordType: 'shop_entity', isActive: true }).sort({ isDefault: -1 }),
      po.companyId && !po.companyName
        ? CompanyMaster.findById(po.companyId).select('name shortName code').catch(() => null)
        : Promise.resolve(null),
      GoodsReceipt.find({ purchaseOrderId: po._id }).sort({ receiptDate: -1 }),
      PurchaseShipment.find({ purchaseOrderId: po._id }).sort({ createdAt: -1 }),
      PurchaseExpense.find({ purchaseOrderId: po._id }).sort({ expenseDate: -1 }),
    ]);

    const serializedPo = serializePurchaseOrder(po, role);
    if (!serializedPo.companyName && poCompanyEntity?.name) {
      serializedPo.companyName = poCompanyEntity.name;
    }

    const serializedGrs = (goodsReceipts || []).map((gr: any) => serializeGoodsReceipt(gr, role));
    const serializedShipments = (shipments || []).map((s: any) => serializePurchaseShipment(s));
    const safeExpenses = financialOk
      ? (expenses || []).map((e: any) => serializePurchaseExpense(e, role))
      : [];

    const resolvedReceivedDate =
      serializedPo.receivedDate ||
      serializedPo.grnCompletedAt ||
      serializedGrs[0]?.receiptDate ||
      serializedGrs[0]?.createdAt ||
      null;
    if (resolvedReceivedDate && !serializedPo.receivedDate) {
      serializedPo.receivedDate = resolvedReceivedDate;
    }

    const latestShipment = serializedShipments[0] || null;
    const expWithVehicle = (expenses || []).find(
      (e: any) =>
        e?.vehicleDetails &&
        (e.vehicleDetails.vehicleNumber ||
          e.vehicleDetails.driverName ||
          e.vehicleDetails.driverPhone ||
          e.vehicleDetails.ownership ||
          e.vehicleDetails.vehicleType ||
          e.vehicleDetails.from ||
          e.vehicleDetails.to)
    );
    const expVehicle = expWithVehicle?.vehicleDetails;

    const vehicleDetails = {
      ownership: latestShipment?.ownership || po.vehicleDetails?.ownership || expVehicle?.ownership || null,
      vehicleType: latestShipment?.vehicleType || po.vehicleDetails?.vehicleType || expVehicle?.vehicleType || null,
      vehicleNumber: latestShipment?.vehicleNumber || po.vehicleDetails?.vehicleNumber || expVehicle?.vehicleNumber || null,
      driverName: latestShipment?.driverName || po.vehicleDetails?.driverName || expVehicle?.driverName || null,
      driverPhone: latestShipment?.driverPhone || po.vehicleDetails?.driverPhone || expVehicle?.driverPhone || null,
    };
    const hasVehicleDetails = Object.values(vehicleDetails).some(Boolean);

    const logistics = {
      shipmentNumber: latestShipment?.shipmentNumber || null,
      logisticsStatus: latestShipment?.logisticsStatus || po.logisticsStatus || 'awaiting_loading',
      supplierLoadingLocation:
        latestShipment?.supplierLoadingLocation || po.supplierLoadingLocation || expVehicle?.from || null,
      shopUnloadingLocation:
        latestShipment?.shopUnloadingLocation || po.shopUnloadingLocation || expVehicle?.to || null,
      loadingAt: latestShipment?.loadingAt || po.loadedAt || null,
      dispatchedAt: latestShipment?.dispatchedAt || po.dispatchedAt || null,
      arrivedAt: latestShipment?.arrivedAt || po.arrivedAt || null,
      unloadedAt: latestShipment?.unloadedAt || po.unloadedAt || null,
      grnCompletedAt: latestShipment?.grnCompletedAt || po.grnCompletedAt || null,
      notes: latestShipment?.notes || null,
      vehicleDetails: hasVehicleDetails ? vehicleDetails : null,
    };

    let totals: any = undefined;
    if (financialOk) {
      const poItems = Array.isArray(po.items) ? po.items : [];
      const itemsSubtotalFallbackPaise = poItems.reduce((sum: number, it: any) => {
        const taxable = Number(it.taxableAmountPaise ?? 0);
        if (taxable > 0) return sum + taxable;
        const total = Number(it.totalAmountPaise ?? toPaise(it.totalAmount || 0));
        const gst = Number(it.gstAmountPaise ?? 0);
        return sum + Math.max(0, total - gst);
      }, 0);
      const itemsGstFallbackPaise = poItems.reduce(
        (sum: number, it: any) => sum + Number(it.gstAmountPaise ?? 0),
        0
      );
      const itemsTotalFallbackPaise = poItems.reduce(
        (sum: number, it: any) => sum + Number(it.totalAmountPaise ?? toPaise(it.totalAmount || 0)),
        0
      );

      const subtotalPaise =
        Number(po.subtotalPaise ?? 0) > 0 ? Number(po.subtotalPaise) : itemsSubtotalFallbackPaise;
      const itemDiscountTotalPaise = Number(po.itemDiscountTotalPaise ?? 0);
      const orderDiscountPercent = Number(po.orderDiscountPercent ?? 0);
      const orderDiscountPaise = Number(po.orderDiscountPaise ?? 0);
      const gstTotalPaise = po.gstTotalPaise != null ? Number(po.gstTotalPaise) : itemsGstFallbackPaise;
      const totalExpectedAmountPaise = Number(
        po.totalExpectedAmountPaise ??
          (po.totalExpectedAmount != null ? toPaise(po.totalExpectedAmount) : itemsTotalFallbackPaise)
      );
      const activeGrs = (goodsReceipts || []).filter((gr: any) => gr.status !== 'REVERSED' && gr.status !== 'VOIDED');
      const activeExps = (expenses || []).filter((e: any) => e.status !== 'REVERSED');
      const grSumPaise = activeGrs.reduce(
        (sum: number, gr: any) => sum + Number(gr.totalExpectedCostPaise ?? 0),
        0
      );
      const totalReceivedAmountPaise = Number(
        po.totalReceivedAmountPaise ??
          (po.totalReceivedAmount != null ? toPaise(po.totalReceivedAmount) : grSumPaise)
      );
      const totalExpensesPaise = activeExps.reduce(
        (sum: number, e: any) => sum + Number(e.amountPaise ?? toPaise(e.amount || 0)),
        0
      );
      const allocatedExpenseTotalPaise = Number(
        po.allocatedExpenseTotalPaise ??
          activeExps
            .filter((e: any) => e.allocatedToBatches === true)
            .reduce((sum: number, e: any) => sum + Number(e.amountPaise ?? toPaise(e.amount || 0)), 0)
      );
      const unallocatedExpensesPaise = Math.max(0, totalExpensesPaise - allocatedExpenseTotalPaise);
      const landedBasePaise =
        totalReceivedAmountPaise > 0 ? totalReceivedAmountPaise : totalExpectedAmountPaise;
      const totalLandedCostPaise =
        Number(po.totalLandedCostPaise ?? 0) > 0 && unallocatedExpensesPaise === 0
          ? Number(po.totalLandedCostPaise)
          : landedBasePaise + totalExpensesPaise;
      const paidAmountPaise = Number(po.paidAmountPaise ?? toPaise(po.paidAmount || 0));
      const creditNoteAdjustedPaise = Number(po.creditNoteAdjustedPaise ?? 0);
      const isCancelledPo = normalizePoStatus(po.status) === 'CANCELLED';
      const rawBalance = Math.max(
        0,
        (totalReceivedAmountPaise > 0 ? totalReceivedAmountPaise : totalExpectedAmountPaise) -
          paidAmountPaise -
          creditNoteAdjustedPaise
      );
      const balancePaise = isCancelledPo
        ? 0
        : Number(po.balancePaise != null ? po.balancePaise : rawBalance);

      totals = {
        subtotalPaise,
        itemDiscountTotalPaise,
        orderDiscountPercent,
        orderDiscountPaise,
        gstTotalPaise,
        totalExpectedAmountPaise,
        totalReceivedAmountPaise,
        totalExpensesPaise,
        allocatedExpenseTotalPaise,
        unallocatedExpensesPaise,
        totalLandedCostPaise,
        paidAmountPaise,
        creditNoteAdjustedPaise,
        balancePaise,
        paymentStatus: po.paymentStatus || 'unpaid',
        totalExpectedAmount: fromPaise(totalExpectedAmountPaise),
        totalReceivedAmount: fromPaise(totalReceivedAmountPaise),
        totalExpenses: fromPaise(totalExpensesPaise),
        totalLandedCost: fromPaise(totalLandedCostPaise),
        paidAmount: fromPaise(paidAmountPaise),
        balance: fromPaise(balancePaise),
      };
    }

    res.json({
      printedAt: new Date().toISOString(),
      redactedFinancials: !financialOk,
      buyer: serializeCompanyMaster(buyerEntity, role),
      supplier: serializeSupplier(po.supplierId, role),
      purchaseOrder: serializedPo,
      goodsReceipts: serializedGrs,
      shipments: serializedShipments,
      logistics,
      ...(financialOk ? { expenses: safeExpenses, totals } : {}),
    });
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders print GET]');
  }
});

router.get('/:id/copy-draft', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const mode = req.query.mode === 'reorder' ? 'reorder' : 'clone';
    const draft = await buildPoCopyDraft({
      purchaseOrderId: req.params.id,
      mode,
      isFinancial: isFinancialAuthorized(req.user?.role),
    });
    res.json(draft);
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders copy-draft GET]');
  }
});

router.get('/:id', requireAnyAdmin, requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const po: any = await PurchaseOrder.findById(req.params.id)
      .populate('supplierId', 'name code phoneNumber email address gstin paymentTermsDays outstandingPayablePaise unallocatedAdvancePaise');
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });

    const canQueryAudit =
      mongoose.connection.readyState === 1 || Boolean((AuditLog.find as any)?.mock);
    const canQueryUsers =
      mongoose.connection.readyState === 1 || Boolean((CoreAdminUser.find as any)?.mock);
    const financialOk = isFinancialAuthorized(req.user?.role);

    const [goodsReceipts, expenses, auditLogs, poPayments, poReturns, supplierInvoices] = await Promise.all([
      GoodsReceipt.find({ purchaseOrderId: req.params.id }).sort({ receiptDate: -1 }),
      PurchaseExpense.find({ purchaseOrderId: req.params.id }).sort({ expenseDate: -1 }),
      canQueryAudit
        ? AuditLog.find({ collection: 'purchaseorders', documentId: po._id })
            .sort({ createdAt: -1 })
            .limit(30)
            .lean()
        : Promise.resolve([]),
      financialOk && isQueryReady(SupplierPayment, 'find')
        ? SupplierPayment.find({
            $or: [
              { purchaseOrderId: req.params.id },
              { 'poAllocations.purchaseOrderId': req.params.id },
              { 'requestedAllocations.purchaseOrderId': req.params.id },
            ],
          }).sort({ paidAt: -1, createdAt: -1 })
        : Promise.resolve(undefined),
      financialOk && isQueryReady(SupplierReturn, 'find')
        ? SupplierReturn.find({ purchaseOrderId: req.params.id })
        : Promise.resolve(undefined),
      isQueryReady(SupplierPurchaseInvoice, 'find')
        ? SupplierPurchaseInvoice.find({ purchaseOrderId: req.params.id }).sort({ createdAt: -1 })
        : Promise.resolve([]),
    ]);

    const serializedPo = serializePurchaseOrder(po, req.user?.role);
    const serializedGrs = goodsReceipts.map((gr) => serializeGoodsReceipt(gr, req.user?.role));
    const safeExpenses = financialOk
      ? expenses.map((e) => serializePurchaseExpense(e, req.user?.role))
      : [];
    const safeInvoices = serializeSupplierPurchaseInvoices(supplierInvoices as any[], req.user?.role);
    const payableSummary = financialOk
      ? computePoPayableBreakdownPure({
          po,
          supplierTermsDays: (po.supplierId as any)?.paymentTermsDays ?? 0,
          activeOwnedGrns: goodsReceipts as any[],
          activeExpenses: expenses as any[],
          activeReturns: poReturns as any[] | undefined,
          supplierPayments: poPayments as any[] | undefined,
        })
      : undefined;

    const userIdsToResolve = [
      ...new Set(
        [
          po.cancelledBy,
          po.createdBy,
          po.approvedBy,
          ...(auditLogs as any[]).map((a) => a.userId),
          ...((poPayments || []) as any[]).flatMap((p) => [p.createdBy, p.verifiedBy, p.rejectedBy, p.reversedBy]),
        ]
          .filter((id) => id && mongoose.Types.ObjectId.isValid(String(id)))
          .map(String)
      ),
    ];
    const userNameMap = new Map<string, string>();
    if (canQueryUsers && userIdsToResolve.length > 0) {
      const [admins, staff] = await Promise.all([
        CoreAdminUser.find({ _id: { $in: userIdsToResolve } }).select('name email').lean().catch(() => []),
        StaffUser.find({ _id: { $in: userIdsToResolve } }).select('name email').lean().catch(() => []),
      ]);
      for (const u of [...(admins as any[]), ...(staff as any[])]) {
        userNameMap.set(String(u._id), u.name || u.email || String(u._id));
      }
    }

    if (serializedPo.cancelledBy && !serializedPo.cancelledByName) {
      serializedPo.cancelledByName = userNameMap.get(String(serializedPo.cancelledBy)) || serializedPo.cancelledBy;
    }

    const safePayments = financialOk && Array.isArray(poPayments)
      ? poPayments.map((p: any) => {
          const sp = serializeSupplierPayment(p, req.user?.role);
          const allocs = Array.isArray(sp.poAllocations) ? sp.poAllocations : [];
          const matchingActive = allocs.filter(
            (a: any) => String(a.purchaseOrderId) === String(po._id) && a.status !== 'REVERSED'
          );
          const matchingAny = allocs.filter((a: any) => String(a.purchaseOrderId) === String(po._id));
          const reqAny = (Array.isArray(sp.requestedAllocations) ? sp.requestedAllocations : []).filter(
            (a: any) => String(a.purchaseOrderId) === String(po._id)
          );
          const activeToPoPaise = matchingActive.reduce(
            (s: number, a: any) => s + Math.max(0, Number(a.allocatedAmountPaise || 0)),
            0
          );
          const recordedToPoPaise =
            activeToPoPaise > 0
              ? activeToPoPaise
              : matchingAny.length > 0
                ? matchingAny.reduce((s: number, a: any) => s + Math.max(0, Number(a.allocatedAmountPaise || 0)), 0)
                : reqAny.length > 0
                  ? reqAny.reduce((s: number, a: any) => s + Math.max(0, Number(a.allocatedAmountPaise || 0)), 0)
                  : allocs.length === 0 && String(sp.purchaseOrderId) === String(po._id)
                    ? Number(sp.amountPaise || 0)
                    : 0;
          return {
            ...sp,
            allocatedToCurrentPoPaise: recordedToPoPaise,
            activeAllocatedToCurrentPoPaise: activeToPoPaise,
            createdByName: sp.createdByName || userNameMap.get(String(sp.createdBy)) || sp.createdBy,
            verifiedByName: sp.verifiedByName || (sp.verifiedBy ? userNameMap.get(String(sp.verifiedBy)) || sp.verifiedBy : undefined),
            reversedByName: sp.reversedByName || (sp.reversedBy ? userNameMap.get(String(sp.reversedBy)) || sp.reversedBy : undefined),
          };
        })
      : [];

    const safeAuditHistory = (auditLogs as any[]).map((a) => ({
      _id: a._id,
      action: a.action,
      userId: a.userId,
      userName: userNameMap.get(String(a.userId)) || a.metadata?.cancelledByName || a.userId,
      reason: a.reason,
      createdAt: a.createdAt,
      ...(financialOk && a.metadata ? { metadata: a.metadata } : {}),
    }));

    res.json({
      ...serializedPo,
      goodsReceipts: serializedGrs,
      supplierInvoices: safeInvoices,
      expenses: safeExpenses,
      ...(financialOk ? { payments: safePayments, payableSummary } : {}),
      auditHistory: safeAuditHistory,
    });
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders GET/:id]');
  }
});

router.post('/', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const financialOk = isFinancialAuthorized(req.user?.role);
    if (!financialOk) {
      const bodyHasRates =
        Number(req.body?.orderDiscountPercent || 0) > 0 ||
        Number(req.body?.orderDiscountAmount || 0) > 0 ||
        (Array.isArray(req.body?.items) &&
          req.body.items.some(
            (it: any) =>
              it.rate != null ||
              it.ratePaise != null ||
              it.ratePerPackage != null ||
              it.ratePerPackagePaise != null ||
              Number(it.discountPercent || 0) > 0
          ));
      if (bodyHasRates) {
        return res.status(403).json({
          error: 'Financial authorization is required to set wholesale purchase rates or discounts.',
          code: 'FINANCIAL_ACCESS_REQUIRED',
        });
      }
    }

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
      orderDate,
      notes,
      sourcePoId,
      sourceAction,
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
      orderDiscountPercent: financialOk ? orderDiscountPercent : 0,
      orderDiscountAmount: financialOk ? orderDiscountAmount : 0,
      orderDiscountPaise: financialOk ? orderDiscountPaise : 0,
      items,
      expectedDeliveryDate,
      orderDate,
      notes,
      sourcePoId,
      sourceAction,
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
      allowCloseShort: Boolean(req.body?.allowCloseShort),
      updatedBy: req.user.id,
    });
    res.json(serializePurchaseOrder(po, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders close POST]');
  }
});

router.post('/:id/cancel', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const po = await transitionPurchaseOrderStatus({
      tenantId: req.user.tenantId || 'shop',
      purchaseOrderId: req.params.id,
      targetStatus: 'CANCELLED',
      reason: req.body?.cancellationReason ?? req.body?.reason,
      cancellationReason: req.body?.cancellationReason ?? req.body?.reason,
      cancellationExplanation: req.body?.cancellationExplanation,
      updatedBy: req.user.id,
      updatedByName: req.user.name || req.user.email,
    });
    res.json({ message: 'Purchase order cancelled', po: serializePurchaseOrder(po, req.user?.role) });
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders cancel POST]');
  }
});

router.put('/:id', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const financialOk = isFinancialAuthorized(req.user?.role);

    if (req.body.status !== undefined) {
      const transitioned = await transitionPurchaseOrderStatus({
        tenantId: req.user.tenantId || 'shop',
        purchaseOrderId: req.params.id,
        targetStatus: req.body.status,
        reason: req.body?.cancellationReason ?? req.body?.reason,
        cancellationReason: req.body?.cancellationReason ?? req.body?.reason,
        cancellationExplanation: req.body?.cancellationExplanation,
        supplierInvoiceNumber: req.body.supplierInvoiceNumber,
        supplierInvoiceDate: req.body.supplierInvoiceDate,
        updatedBy: req.user.id,
        updatedByName: req.user.name || req.user.email,
      });
      const normAfter = normalizePoStatus(transitioned.status);
      if (normAfter === 'CANCELLED' || normAfter === 'CLOSED') {
        return res.json(serializePurchaseOrder(transitioned, req.user?.role));
      }
    }

    const updated = await updateDraftPurchaseOrder({
      tenantId: req.user.tenantId || 'shop',
      purchaseOrderId: req.params.id,
      isFinancial: financialOk,
      updatedBy: req.user.id,
      body: req.body || {},
    });

    const populated = await PurchaseOrder.findById(updated._id).populate('supplierId', 'name phoneNumber email');
    res.json(serializePurchaseOrder(populated || updated, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders PUT]');
  }
});

router.get('/:id/dependencies', requireAnyAdmin, requirePermission('purchases:view'), async (req: any, res) => {
  try {
    const report = await inspectPurchaseOrderDependencies(req.params.id);
    if (!isFinancialAuthorized(req.user?.role)) {
      return res.json({
        purchaseOrderId: report.purchaseOrderId,
        poNumber: report.poNumber,
        poStatus: report.poStatus,
        canHardDelete: report.canHardDelete,
        canCancel: report.canCancel,
        blockers: report.blockers.map((b) => ({ type: b.type, count: b.count })),
      });
    }
    res.json(report);
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders dependencies GET]');
  }
});

router.get(
  '/:id/goods-receipts/:grId/reversal-eligibility',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('purchases:view'),
  async (req: any, res) => {
    try {
      const check = await inspectGrnReversalEligibility(req.params.grId);
      if (String(check.purchaseOrder?._id) !== String(req.params.id)) {
        return res.status(400).json({ error: 'Goods receipt does not belong to specified purchase order' });
      }
      res.json({
        eligible: check.eligible,
        blockers: check.blockers,
        receiptNumber: check.goodsReceipt.receiptNumber,
        batchCount: check.batches.length,
      });
    } catch (err) {
      sendErpError(res, err, '[purchaseOrders grn eligibility GET]');
    }
  }
);

router.post(
  '/:id/goods-receipts/:grId/reverse',
  requireAnyAdmin,
  requireFinancialAccess,
  requireAnyPermission('purchases:payments:reverse', 'purchases:create'),
  async (req: any, res) => {
    try {
      const poCheck: any = await GoodsReceipt.findById(req.params.grId);
      if (!poCheck) return res.status(404).json({ error: 'Goods receipt not found' });
      if (String(poCheck.purchaseOrderId) !== String(req.params.id)) {
        return res.status(400).json({ error: 'Goods receipt does not belong to specified purchase order' });
      }
      const result = await reverseGoodsReceipt({
        tenantId: req.user.tenantId || 'shop',
        goodsReceiptId: req.params.grId,
        reason: req.body?.reason,
        reversedBy: req.user.id,
        reversedByName: req.user.name || req.user.email,
      });
      res.json({
        goodsReceipt: serializeGoodsReceipt(result.goodsReceipt, req.user?.role),
        purchaseOrder: serializePurchaseOrder(result.purchaseOrder, req.user?.role),
      });
    } catch (err) {
      sendErpError(res, err, '[purchaseOrders grn reverse POST]');
    }
  }
);

router.get(
  '/:id/payments',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('purchases:rates:view'),
  async (req: any, res) => {
    try {
      const po: any = await PurchaseOrder.findById(req.params.id).populate('supplierId', 'name code paymentTermsDays');
      if (!po) return res.status(404).json({ error: 'Purchase order not found' });
      const [grns, expenses, returns, payments] = await Promise.all([
        GoodsReceipt.find({ purchaseOrderId: po._id }),
        PurchaseExpense.find({ purchaseOrderId: po._id }),
        isQueryReady(SupplierReturn, 'find') ? SupplierReturn.find({ purchaseOrderId: po._id }) : Promise.resolve([]),
        SupplierPayment.find({
          $or: [
            { purchaseOrderId: po._id },
            { 'poAllocations.purchaseOrderId': po._id },
            { 'requestedAllocations.purchaseOrderId': po._id },
          ],
        }).sort({ paidAt: -1, createdAt: -1 }),
      ]);
      const summary = computePoPayableBreakdownPure({
        po,
        supplierTermsDays: (po.supplierId as any)?.paymentTermsDays ?? 0,
        activeOwnedGrns: grns as any[],
        activeExpenses: expenses as any[],
        activeReturns: returns as any[],
        supplierPayments: payments as any[],
      });

      const parseBound = (raw: string, endOfDay: boolean) => {
        const s = String(raw).trim();
        return /^\d{4}-\d{2}-\d{2}$/.test(s)
          ? new Date(`${s}${endOfDay ? 'T23:59:59.999+05:30' : 'T00:00:00.000+05:30'}`)
          : new Date(s);
      };
      const fromDt = req.query.from ? parseBound(String(req.query.from), false) : null;
      const toDt = req.query.to ? parseBound(String(req.query.to), true) : null;

      let filteredPayments = payments as any[];
      if (fromDt || toDt) {
        filteredPayments = filteredPayments.filter((p: any) => {
          const t = new Date(p.paidAt || p.createdAt).getTime();
          if (Number.isNaN(t)) return true;
          if (fromDt && !Number.isNaN(fromDt.getTime()) && t < fromDt.getTime()) return false;
          if (toDt && !Number.isNaN(toDt.getTime()) && t > toDt.getTime()) return false;
          return true;
        });
      }

      res.json({
        summary,
        payments: filteredPayments.map((p) => {
          const sp = serializeSupplierPayment(p, req.user?.role);
          const allocs = Array.isArray(sp.poAllocations) ? sp.poAllocations : [];
          const activeAllocPaise = allocs
            .filter((a: any) => String(a.purchaseOrderId) === String(po._id) && a.status !== 'REVERSED')
            .reduce((s: number, a: any) => s + Math.max(0, Number(a.allocatedAmountPaise || 0)), 0);
          return {
            ...sp,
            allocatedToCurrentPoPaise: activeAllocPaise,
          };
        }),
      });
    } catch (err) {
      sendErpError(res, err, '[purchaseOrders payments GET]');
    }
  }
);

router.post(
  '/:id/payments',
  requireAnyPermission('purchases:rates:view', 'purchases:payments:verify', 'purchases:payments:submit'),
  async (req: any, res) => {
    try {
      const po: any = await PurchaseOrder.findById(req.params.id);
      if (!po) return res.status(404).json({ error: 'Purchase order not found' });

      const perms: Set<string> = req.userPermissions || new Set();
      const canVerifyImmediate =
        isFinancialAuthorized(req.user?.role) &&
        (perms.has('purchases:rates:view') || perms.has('purchases:payments:verify'));

      const {
        poAllocations,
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
        supplierId: String(po.supplierId),
        purchaseOrderId: String(po._id),
        poAllocations,
        allocationMode: allocationMode || (poAllocations?.length ? 'manual_multi_po' : 'single_po'),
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
      sendErpError(res, err, '[purchaseOrders payments POST]');
    }
  }
);

router.delete('/:id', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const po = await transitionPurchaseOrderStatus({
      tenantId: req.user.tenantId || 'shop',
      purchaseOrderId: req.params.id,
      targetStatus: 'CANCELLED',
      reason: req.body?.cancellationReason ?? req.body?.reason,
      cancellationReason: req.body?.cancellationReason ?? req.body?.reason,
      cancellationExplanation: req.body?.cancellationExplanation,
      updatedBy: req.user.id,
      updatedByName: req.user.name || req.user.email,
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
        payableParty,
        paymentMethod,
        financialAccountId,
        paymentStatus,
        paidAmount,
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
        payableParty,
        paymentMethod,
        financialAccountId,
        paymentStatus,
        paidAmount,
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
  '/:id/expenses/:expId/pay',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('purchases:expenses'),
  async (req: any, res) => {
    try {
      const { amount, method, financialAccountId, chequeCleared, referenceNumber, paidAt, notes, idempotencyKey } = req.body || {};
      const result = await recordPurchaseExpensePayment({
        tenantId: req.user.tenantId || 'shop',
        purchaseOrderId: req.params.id,
        expenseId: req.params.expId,
        amount,
        method: method || 'Cash',
        financialAccountId,
        chequeCleared: Boolean(chequeCleared),
        referenceNumber,
        paidAt,
        notes,
        idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
        paidBy: req.user.id,
      });
      res.json(result);
    } catch (err) {
      sendErpError(res, err, '[purchaseOrders expense pay POST]');
    }
  }
);

router.post(
  '/:id/expenses/:expId/reverse',
  requireAnyAdmin,
  requireFinancialAccess,
  requireAnyPermission('purchases:payments:reverse', 'purchases:expenses'),
  async (req: any, res) => {
    try {
      const result = await reversePurchaseExpense({
        tenantId: req.user.tenantId || 'shop',
        purchaseOrderId: req.params.id,
        expenseId: req.params.expId,
        reason: req.body?.reason,
        reversedBy: req.user.id,
      });
      res.json(result);
    } catch (err) {
      sendErpError(res, err, '[purchaseOrders expense reverse POST]');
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
    const activeExps = expenses.filter((e: any) => e.status !== 'REVERSED');
    const productSubtotalPaise = (po.items || []).reduce(
      (sum: number, it: any) => sum + (it.totalAmountPaise ?? toPaise(it.totalAmount || 0)),
      0
    );
    const totalExpensesPaise = activeExps.reduce(
      (sum: number, e: any) => sum + (e.amountPaise ?? toPaise(e.amount || 0)),
      0
    );
    const allocatedExpensesPaise = activeExps
      .filter((e: any) => e.allocatedToBatches === true)
      .reduce((sum: number, e: any) => sum + (e.amountPaise ?? toPaise(e.amount || 0)), 0);
    const paidExpensesPaise = activeExps.reduce(
      (sum: number, e: any) =>
        sum +
        (e.paidAmountPaise != null
          ? Number(e.paidAmountPaise)
          : e.paymentStatus === 'paid'
            ? Number(e.amountPaise ?? toPaise(e.amount || 0))
            : 0),
      0
    );
    const totalLandedCostPaise = productSubtotalPaise + totalExpensesPaise;

    res.json({
      expenses,
      productSubtotal: fromPaise(productSubtotalPaise),
      totalExpenses: fromPaise(totalExpensesPaise),
      allocatedExpenses: fromPaise(allocatedExpensesPaise),
      unallocatedExpenses: fromPaise(totalExpensesPaise - allocatedExpensesPaise),
      paidExpenses: fromPaise(paidExpensesPaise),
      unpaidExpenses: fromPaise(Math.max(0, totalExpensesPaise - paidExpensesPaise)),
      totalLandedCost: fromPaise(totalLandedCostPaise),
      productSubtotalPaise,
      totalExpensesPaise,
      allocatedExpensesPaise,
      unallocatedExpensesPaise: totalExpensesPaise - allocatedExpensesPaise,
      paidExpensesPaise,
      unpaidExpensesPaise: Math.max(0, totalExpensesPaise - paidExpensesPaise),
      totalLandedCostPaise,
    });
  } catch (err) {
    sendErpError(res, err, '[purchaseOrders expenses GET]');
  }
});

// ── GET /:id/logistics — shipments, vehicle, driver & stage history ──────────
router.get(
  '/:id/logistics',
  requireAnyAdmin,
  requireAnyPermission('purchases:view', 'purchases:logistics:manage'),
  async (req: any, res) => {
    try {
      const po: any = await PurchaseOrder.findById(req.params.id).lean();
      if (!po) return res.status(404).json({ error: 'Purchase order not found' });
      const shipments = await PurchaseShipment.find({ purchaseOrderId: po._id })
        .sort({ createdAt: -1 })
        .lean();

      res.json({
        purchaseOrderId: po._id,
        poNumber: po.poNumber,
        poStatus: po.status,
        logisticsStatus: po.logisticsStatus || shipments[0]?.logisticsStatus || 'awaiting_loading',
        supplierLoadingLocation: po.supplierLoadingLocation || shipments[0]?.supplierLoadingLocation,
        shopUnloadingLocation: po.shopUnloadingLocation || shipments[0]?.shopUnloadingLocation,
        loadedAt: po.loadedAt || shipments[0]?.loadedAt,
        arrivedAt: po.arrivedAt || shipments[0]?.arrivedAt,
        unloadedAt: po.unloadedAt || shipments[0]?.unloadedAt,
        grnCompletedAt: po.grnCompletedAt || shipments[0]?.grnCompletedAt,
        vehicleDetails: po.vehicleDetails || null,
        shipments: shipments.map((s) => serializePurchaseShipment(s)),
      });
    } catch (err) {
      sendErpError(res, err, '[purchaseOrders logistics GET]');
    }
  }
);

// ── POST / PUT /:id/logistics — manage vehicle & delivery stages (no stock increase) ─
async function handleUpsertLogistics(req: any, res: any) {
  try {
    const isFinancial = FINANCIAL_AUTHORIZED_ROLES.has(req.user?.role);
    const expenseFields: Array<{ key: string; paiseKey: string; category: 'freight' | 'own_vehicle_fuel' | 'loading' | 'unloading' | 'other' }> = [
      { key: 'freightCost', paiseKey: 'freightCostPaise', category: 'freight' },
      { key: 'fuelCost', paiseKey: 'fuelCostPaise', category: 'own_vehicle_fuel' },
      { key: 'loadingCost', paiseKey: 'loadingCostPaise', category: 'loading' },
      { key: 'unloadingCost', paiseKey: 'unloadingCostPaise', category: 'unloading' },
      { key: 'otherTransportCost', paiseKey: 'otherTransportCostPaise', category: 'other' },
    ];
    const hasExpensePayload = expenseFields.some(
      (f) => Number(req.body?.[f.key] || 0) > 0 || Number(req.body?.[f.paiseKey] || 0) > 0
    );

    if (hasExpensePayload && !isFinancial) {
      return res.status(403).json({
        error: 'Financial authorization required to record transport freight/cost amounts.',
        code: 'FINANCIAL_ACCESS_REQUIRED',
      });
    }

    for (const f of expenseFields) {
      if (req.body?.[f.key] !== undefined && req.body?.[f.key] !== '') {
        const val = Number(req.body[f.key]);
        if (!Number.isFinite(val) || val < 0) {
          return res.status(400).json({ error: `Invalid transport expense amount for ${f.key}`, code: 'INVALID_EXPENSE_AMOUNT' });
        }
      }
      if (req.body?.[f.paiseKey] !== undefined && req.body?.[f.paiseKey] !== '') {
        const valP = Number(req.body[f.paiseKey]);
        if (!Number.isFinite(valP) || valP < 0) {
          return res.status(400).json({ error: `Invalid transport expense amount for ${f.paiseKey}`, code: 'INVALID_EXPENSE_AMOUNT' });
        }
      }
    }

    const { shipment }: any = await upsertPurchaseShipmentLogistics({
      tenantId: req.user?.tenantId || 'shop',
      purchaseOrderId: req.params.id,
      shipmentId: req.body?.shipmentId,
      ownership: req.body?.ownership || req.body?.vehicleOwnership,
      vehicleType: req.body?.vehicleType,
      vehicleNumber: req.body?.vehicleNumber,
      driverName: req.body?.driverName,
      driverPhone: req.body?.driverPhone,
      supplierLoadingLocation: req.body?.supplierLoadingLocation,
      shopUnloadingLocation: req.body?.shopUnloadingLocation,
      logisticsStatus: req.body?.logisticsStatus,
      loadingAt: req.body?.loadingAt || req.body?.loadedAt,
      dispatchedAt: req.body?.dispatchedAt,
      arrivedAt: req.body?.arrivedAt,
      unloadedAt: req.body?.unloadedAt,
      notes: req.body?.notes,
      actedBy: req.user.id,
    });

    const createdExpenses: any[] = [];
    if (hasExpensePayload && isFinancial) {
      const normalizedPaymentMethod =
        req.body?.paymentMethod === 'Bank Transfer' ? 'Bank' : (req.body?.paymentMethod || 'Cash');
      const expenseVehicleDetails: Record<string, string> = {};
      if (shipment.ownership) expenseVehicleDetails.ownership = shipment.ownership;
      if (shipment.vehicleType) expenseVehicleDetails.vehicleType = shipment.vehicleType;
      if (shipment.vehicleNumber) expenseVehicleDetails.vehicleNumber = shipment.vehicleNumber;
      if (shipment.driverName) expenseVehicleDetails.driverName = shipment.driverName;
      if (shipment.driverPhone) expenseVehicleDetails.driverPhone = shipment.driverPhone;
      if (shipment.supplierLoadingLocation) expenseVehicleDetails.from = shipment.supplierLoadingLocation;
      if (shipment.shopUnloadingLocation) expenseVehicleDetails.to = shipment.shopUnloadingLocation;

      for (const f of expenseFields) {
        const valRupees =
          req.body?.[f.paiseKey] != null
            ? Number(req.body[f.paiseKey]) / 100
            : Number(req.body?.[f.key] || 0);
        if (valRupees > 0) {
          const { expense } = await addPurchaseOrderExpense({
            tenantId: req.user?.tenantId || 'shop',
            purchaseOrderId: req.params.id,
            category: f.category,
            amount: valRupees,
            paymentMethod: normalizedPaymentMethod,
            paymentStatus: req.body?.paymentStatus || 'paid',
            paidBy: req.body?.paidBy || 'shop',
            shipmentId: String(shipment._id),
            vehicleDetails: Object.keys(expenseVehicleDetails).length > 0 ? expenseVehicleDetails : undefined,
            notes: req.body?.notes ? `Logistics (${shipment.shipmentNumber}): ${req.body.notes}` : `Logistics (${shipment.shipmentNumber})`,
            idempotencyKey: req.body?.idempotencyKey ? `${req.body.idempotencyKey}:${f.category}` : undefined,
            createdBy: req.user.id,
          });
          createdExpenses.push(expense);
        }
      }
    }

    res.status(req.method === 'POST' ? 201 : 200).json({
      shipment: serializePurchaseShipment(shipment),
      ...(createdExpenses.length > 0 ? { createdExpenses } : {}),
    });
  } catch (err) {
    sendErpError(res, err, `[purchaseOrders logistics ${req.method}]`);
  }
}

router.post(
  '/:id/logistics',
  requireAnyAdmin,
  requirePermission('purchases:logistics:manage'),
  handleUpsertLogistics
);
router.put(
  '/:id/logistics',
  requireAnyAdmin,
  requirePermission('purchases:logistics:manage'),
  handleUpsertLogistics
);

export default router;
