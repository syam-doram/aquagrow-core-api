import mongoose from 'mongoose';
import { AdminUser, Batch, Invoice, Product } from '../db.js';
import { AdminUser as StaffUser } from '../models/adminUser.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { StockMovement } from '../models/stockMovement.js';
import { Supplier } from '../models/supplier.js';
import { PhysicalStockVerification } from '../models/physicalStockVerification.js';
import { isFinancialAuthorized } from '../utils/serializer.js';
import { multiplyRatePaiseByQty } from '../utils/money.js';
import {
  baseQtyToPackages,
  computeBaseUnitsPerPackage,
  isWholePackageQty,
  normalizePackageType,
  packagesToBaseQty,
  roundQtyPrecision,
  validateProductUnitConfig,
} from '../utils/packageConversion.js';
import { getIstDateKey, getIstDayBounds } from './sequenceService.js';
import { ErpError } from './erpErrors.js';
import { adjustBatchAndProductStock } from './inventoryService.js';
import { logAudit } from '../utils/auditLog.js';

function parseFilterDateBound(raw: string | undefined, bound: 'start' | 'end'): Date | undefined {
  if (!raw || !String(raw).trim()) return undefined;
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const b = getIstDayBounds(s);
    return bound === 'start' ? b.start : b.end;
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function getSignedMovementBaseQty(m: any): number {
  const raw = Number(m?.quantity || 0);
  return m?.type === 'OUT' ? -Math.abs(raw) : Math.abs(raw);
}

function classifyInvoicePaymentKind(inv: any): 'cash' | 'credit' {
  if (!inv) return 'cash';
  if (inv.billingMode === 'credit') return 'credit';
  if (inv.billingMode === 'cash') return 'cash';
  if (inv.paymentMode === 'Credit') return 'credit';
  if ((inv.creditAmountPaise || 0) > 0 && (inv.paidAmountPaise || 0) === 0) return 'credit';
  return 'cash';
}

function resolveMovementCategoryAndLabel(
  m: any,
  inv: any,
  batch: any
): { category: string; label: string } {
  const reason = String(m?.reason || 'manual_adjustment');
  switch (reason) {
    case 'opening_stock':
      return { category: 'opening_stock', label: 'Opening Stock' };
    case 'purchase_receipt':
    case 'goods_receipt':
      return batch?.ownershipType === 'consignment'
        ? { category: 'consignment_receipt', label: 'Consignment Receipt' }
        : { category: 'purchase_grn', label: 'Purchase GRN' };
    case 'sale_invoice':
    case 'order_delivery': {
      const kind = classifyInvoicePaymentKind(inv);
      return kind === 'credit'
        ? { category: 'credit_sale', label: 'Credit Sale' }
        : { category: 'cash_sale', label: 'Cash Sale' };
    }
    case 'sale_return':
      return { category: 'customer_return', label: 'Customer Return' };
    case 'sale_cancel':
      return { category: 'sale_reversal', label: 'Sale Reversal' };
    case 'supplier_return':
      return batch?.ownershipType === 'consignment'
        ? { category: 'consignment_return', label: 'Consignment Return' }
        : { category: 'supplier_return', label: 'Supplier Return' };
    case 'damage_writeoff':
      return { category: 'damaged_stock', label: 'Damaged Stock' };
    case 'expiry_writeoff':
      return { category: 'expired_stock', label: 'Expired Stock' };
    case 'consignment_settlement':
      return { category: 'consignment_settlement', label: 'Consignment Settlement' };
    default:
      return { category: 'stock_adjustment', label: 'Stock Adjustment' };
  }
}

async function resolvePerformerNames(userIds: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const validIds = [...new Set(userIds.map((u) => String(u || '').trim()).filter((id) => mongoose.Types.ObjectId.isValid(id)))];
  if (validIds.length === 0) return map;

  const [admins, staff] = await Promise.all([
    Promise.resolve(AdminUser.find({ _id: { $in: validIds } }).select('name email').lean()).catch(() => []),
    Promise.resolve(StaffUser.find({ _id: { $in: validIds } }).select('name email').lean()).catch(() => []),
  ]);
  for (const u of [...(admins as any[]), ...(staff as any[])]) {
    if (u?._id && u?.name) map.set(String(u._id), String(u.name));
    else if (u?._id && u?.email) map.set(String(u._id), String(u.email));
  }
  return map;
}

export async function buildEnhancedStockMovementsLedger(
  query: Record<string, any>,
  userRole?: string
) {
  const isFinancial = isFinancialAuthorized(userRole);
  const fromDate = parseFilterDateBound(query.from ? String(query.from) : undefined, 'start');
  const toDate = parseFilterDateBound(query.to ? String(query.to) : undefined, 'end');
  const filterProductId = query.productId ? String(query.productId).trim() : '';
  const filterCompany = query.company ? String(query.company).trim().toLowerCase() : '';
  const filterCategory = query.category ? String(query.category).trim().toLowerCase() : '';
  const filterBatchNumber = query.batchNumber ? String(query.batchNumber).trim().toLowerCase() : '';
  const filterBatchId = query.batchId ? String(query.batchId).trim() : '';
  const filterMovementCategory = query.movementCategory ? String(query.movementCategory).trim().toLowerCase() : '';
  const filterReason = query.reason ? String(query.reason).trim().toLowerCase() : '';
  const filterType = query.type ? String(query.type).trim().toUpperCase() : '';
  const filterSupplierId = isFinancial && query.supplierId ? String(query.supplierId).trim() : '';
  const filterInvoiceNumber = query.invoiceNumber ? String(query.invoiceNumber).trim().toLowerCase() : '';
  const searchQ = query.q ? String(query.q).trim().toLowerCase() : '';

  const prodFilter: any = {};
  if (filterProductId && mongoose.Types.ObjectId.isValid(filterProductId)) {
    prodFilter._id = filterProductId;
  }

  const [products, allMovements] = await Promise.all([
    Product.find(prodFilter)
      .select('name code company brand category packageType packSize unit baseStockUnit unitConversions allowLooseSale stockQuantity')
      .lean(),
    StockMovement.find(filterProductId ? { productId: filterProductId } : {})
      .sort({ createdAt: 1, _id: 1 })
      .lean(),
  ]);

  const prodMap = new Map<string, any>(products.map((p: any) => [String(p._id), p]));

  const batchIds = [...new Set((allMovements as any[]).map((m) => m.batchId).filter(Boolean).map(String))];
  const invoiceRefIds = [...new Set((allMovements as any[]).filter((m) => m.referenceType === 'Invoice' && m.referenceId).map((m) => String(m.referenceId)))];
  const grRefIds = [...new Set((allMovements as any[]).filter((m) => m.referenceType === 'GoodsReceipt' && m.referenceId).map((m) => String(m.referenceId)))];

  const [batches, invoices, goodsReceipts] = await Promise.all([
    batchIds.length > 0
      ? Batch.find({ _id: { $in: batchIds } })
          .select('batchNumber expiryDate manufactureDate ownershipType supplierId goodsReceiptId purchaseRatePaise landedCostPaise unitCostPaise')
          .lean()
      : Promise.resolve([]),
    invoiceRefIds.length > 0
      ? Invoice.find({ _id: { $in: invoiceRefIds } })
          .select('invoiceNumber billingMode paymentMode totalAmountPaise creditAmountPaise paidAmountPaise')
          .lean()
      : Promise.resolve([]),
    grRefIds.length > 0
      ? GoodsReceipt.find({ _id: { $in: grRefIds } })
          .select('receiptNumber supplierInvoiceNumber supplierId purchaseOrderId')
          .lean()
      : Promise.resolve([]),
  ]);

  const batchMap = new Map<string, any>((batches as any[]).map((b) => [String(b._id), b]));
  const invMap = new Map<string, any>((invoices as any[]).map((inv) => [String(inv._id), inv]));
  const grMap = new Map<string, any>((goodsReceipts as any[]).map((g) => [String(g._id), g]));

  const poIds = [...new Set((goodsReceipts as any[]).map((g) => g.purchaseOrderId).filter(Boolean).map(String))];
  const supplierIds = isFinancial
    ? [...new Set([...(batches as any[]).map((b) => b.supplierId), ...(goodsReceipts as any[]).map((g) => g.supplierId)].filter(Boolean).map(String))]
    : [];

  const [pos, suppliers, performerMap] = await Promise.all([
    poIds.length > 0 ? PurchaseOrder.find({ _id: { $in: poIds } }).select('poNumber').lean() : Promise.resolve([]),
    supplierIds.length > 0 ? Supplier.find({ _id: { $in: supplierIds } }).select('name').lean() : Promise.resolve([]),
    resolvePerformerNames((allMovements as any[]).map((m) => String(m.createdBy || ''))),
  ]);

  const poMap = new Map<string, any>((pos as any[]).map((po) => [String(po._id), po]));
  const supMap = new Map<string, any>((suppliers as any[]).map((s) => [String(s._id), s]));

  // Reconstruct exact chronological running balance per product
  const runningBalanceByProduct = new Map<string, number>();
  const enrichedAsc: any[] = [];

  for (const m of allMovements as any[]) {
    const pid = String(m.productId);
    const prod = prodMap.get(pid);
    if (!prod) continue;

    const batch = m.batchId ? batchMap.get(String(m.batchId)) : null;
    const inv = m.referenceType === 'Invoice' && m.referenceId ? invMap.get(String(m.referenceId)) : null;
    const gr =
      m.referenceType === 'GoodsReceipt' && m.referenceId
        ? grMap.get(String(m.referenceId))
        : batch?.goodsReceiptId
          ? grMap.get(String(batch.goodsReceiptId))
          : null;
    const po = gr?.purchaseOrderId ? poMap.get(String(gr.purchaseOrderId)) : null;

    const factor = computeBaseUnitsPerPackage(prod);
    const uInfo = validateProductUnitConfig(prod);
    const effectiveBaseUnit = uInfo.effectiveBaseUnit || prod.baseStockUnit || prod.unit || 'kg';
    const pkgType = normalizePackageType(prod.packageType, effectiveBaseUnit);

    const prevBase = roundQtyPrecision(runningBalanceByProduct.get(pid) || 0);
    const signedBase = roundQtyPrecision(getSignedMovementBaseQty(m));
    const nextBase = roundQtyPrecision(prevBase + signedBase);
    runningBalanceByProduct.set(pid, nextBase);

    const inwardBase = signedBase > 0 ? signedBase : 0;
    const outwardBase = signedBase < 0 ? Math.abs(signedBase) : 0;

    const { category: movementCategory, label: movementTypeLabel } = resolveMovementCategoryAndLabel(m, inv, batch);
    const refIdStr = m.referenceId ? String(m.referenceId) : '';
    const txReference = inv?.invoiceNumber
      ? inv.invoiceNumber
      : gr?.receiptNumber
        ? `${gr.receiptNumber}${gr.supplierInvoiceNumber ? ` (Inv ${gr.supplierInvoiceNumber})` : ''}${po?.poNumber ? ` · ${po.poNumber}` : ''}`
        : po?.poNumber
          ? po.poNumber
          : m.referenceType && m.referenceType !== 'Manual'
            ? `${m.referenceType} #${refIdStr.slice(-6).toUpperCase()}`
            : 'Manual Entry';

    const supplierIdStr = batch?.supplierId ? String(batch.supplierId) : gr?.supplierId ? String(gr.supplierId) : undefined;
    const supplierName = isFinancial && supplierIdStr ? supMap.get(supplierIdStr)?.name || null : undefined;

    const unitCostBase = isFinancial
      ? Number(m.unitCostPaise ?? batch?.landedCostPaise ?? batch?.unitCostPaise ?? batch?.purchaseRatePaise ?? 0)
      : undefined;
    const unitCostPerPackagePaise = isFinancial && unitCostBase != null ? Math.round(unitCostBase * factor) : undefined;
    const lineCostPaise = isFinancial && unitCostBase != null ? multiplyRatePaiseByQty(unitCostBase, Math.abs(signedBase)) : undefined;

    const row: any = {
      _id: m._id,
      createdAt: m.createdAt,
      dateKey: getIstDateKey(new Date(m.createdAt)),
      productId: {
        _id: prod._id,
        name: prod.name,
        code: prod.code,
        company: prod.company,
        category: prod.category,
        packageType: pkgType,
        packSize: prod.packSize,
        unit: uInfo.effectivePackUnit || prod.unit,
        baseStockUnit: effectiveBaseUnit,
        allowLooseSale: Boolean(prod.allowLooseSale),
      },
      batchId: batch
        ? {
            _id: batch._id,
            batchNumber: batch.batchNumber,
            expiryDate: batch.expiryDate,
            ownershipType: batch.ownershipType || 'owned',
          }
        : null,
      manufacturerBatchNumber: batch?.batchNumber || null,
      internalBatchRef: batch?._id ? String(batch._id) : null,
      type: m.type,
      reason: m.reason,
      movementCategory,
      movementTypeLabel,
      packageType: pkgType,
      packSize: prod.packSize ?? 1,
      baseUnitLabel: effectiveBaseUnit,
      baseUnitsPerPackage: factor,
      quantity: signedBase,
      unit: effectiveBaseUnit,
      openingBaseQty: prevBase,
      inwardBaseQty: inwardBase,
      outwardBaseQty: outwardBase,
      closingBaseQty: nextBase,
      balanceBefore: prevBase,
      balanceAfter: nextBase,
      openingPackages: baseQtyToPackages(prevBase, factor),
      inwardPackages: baseQtyToPackages(inwardBase, factor),
      outwardPackages: baseQtyToPackages(outwardBase, factor),
      closingPackages: baseQtyToPackages(nextBase, factor),
      packagesDelta: baseQtyToPackages(signedBase, factor),
      transactionReference: txReference,
      invoiceNumber: inv?.invoiceNumber || gr?.supplierInvoiceNumber || null,
      poNumber: po?.poNumber || null,
      performedBy: m.createdBy,
      performedByName: performerMap.get(String(m.createdBy || '')) || (m.createdBy === 'system' ? 'System' : String(m.createdBy || 'Staff')),
      notes: m.notes || '',
      ...(isFinancial
        ? {
            unitCostPaise: unitCostBase,
            unitCostPerPackagePaise,
            lineCostPaise,
            supplierId: supplierIdStr || null,
            supplierName,
          }
        : {}),
    };

    enrichedAsc.push(row);
  }

  // Apply filters while preserving true chronological balances above!
  const filtered = enrichedAsc.filter((row) => {
    const dt = new Date(row.createdAt).getTime();
    if (fromDate && dt < fromDate.getTime()) return false;
    if (toDate && dt > toDate.getTime()) return false;
    if (filterCompany && String(row.productId?.company || '').toLowerCase() !== filterCompany) return false;
    if (filterCategory && String(row.productId?.category || '').toLowerCase() !== filterCategory) return false;
    if (filterBatchId && String(row.batchId?._id || '') !== filterBatchId) return false;
    if (filterBatchNumber && !String(row.manufacturerBatchNumber || '').toLowerCase().includes(filterBatchNumber)) {
      return false;
    }
    if (filterType && ['IN', 'OUT'].includes(filterType) && row.type !== filterType) return false;
    if (filterReason && String(row.reason || '').toLowerCase() !== filterReason) return false;
    if (filterMovementCategory && String(row.movementCategory || '').toLowerCase() !== filterMovementCategory) {
      return false;
    }
    if (filterSupplierId && String(row.supplierId || '') !== filterSupplierId) return false;
    if (filterInvoiceNumber) {
      const invHay = `${row.invoiceNumber || ''} ${row.transactionReference || ''}`.toLowerCase();
      if (!invHay.includes(filterInvoiceNumber)) return false;
    }
    if (searchQ) {
      const hay = `${row.productId?.name || ''} ${row.productId?.code || ''} ${row.productId?.company || ''} ${row.manufacturerBatchNumber || ''} ${row.transactionReference || ''} ${row.movementTypeLabel || ''} ${row.performedByName || ''} ${row.notes || ''}`.toLowerCase();
      if (!hay.includes(searchQ)) return false;
    }
    return true;
  });

  // Return newest first by default
  const ordered = filtered.reverse();

  const limit = Math.min(500, Math.max(1, Number(query.limit) || 50));
  const page = Math.max(1, Number(query.page) || 1);
  const paginate = query.paginate === 'true' || query.page !== undefined;
  const total = ordered.length;
  const items = paginate ? ordered.slice((page - 1) * limit, page * limit) : ordered.slice(0, limit);

  return {
    items,
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    paginate,
  };
}

export async function buildDailyStockReport(
  query: Record<string, any>,
  userRole?: string
) {
  const isFinancial = isFinancialAuthorized(userRole);
  const dateStr = String(query.date || getIstDateKey(new Date()));
  const { start, end } = getIstDayBounds(dateStr);

  const filterCompany = query.company ? String(query.company).trim().toLowerCase() : '';
  const filterCategory = query.category ? String(query.category).trim().toLowerCase() : '';
  const filterProductId = query.productId ? String(query.productId).trim() : '';
  const stockFilter = String(query.stockFilter || 'all').toLowerCase();

  const prodQuery: any = { isActive: true };
  if (filterProductId && mongoose.Types.ObjectId.isValid(filterProductId)) {
    prodQuery._id = filterProductId;
  }

  const [products, allMovements, verifications, batches] = await Promise.all([
    Product.find(prodQuery)
      .select('name code company brand category packageType packSize unit baseStockUnit unitConversions allowLooseSale stockQuantity minStockAlert mrp mrpPaise approvedSellingRatePaise cashSellingRatePaise creditSellingRatePaise gstRate')
      .sort({ company: 1, name: 1 })
      .lean(),
    StockMovement.find({ createdAt: { $gte: start } })
      .select('productId batchId quantity type reason referenceType referenceId createdAt')
      .lean(),
    PhysicalStockVerification.find({ dateKey: dateStr })
      .sort({ createdAt: -1 })
      .lean(),
    Batch.find({ availableQuantity: { $gt: 0 } })
      .select('productId status ownershipType availableQuantity landedCostPaise unitCostPaise purchaseRatePaise')
      .lean(),
  ]);

  const saleInvIds = [
    ...new Set(
      (allMovements as any[])
        .filter((m) => {
          const dt = new Date(m.createdAt).getTime();
          return dt >= start.getTime() && dt <= end.getTime() && m.referenceType === 'Invoice' && m.referenceId;
        })
        .map((m) => String(m.referenceId))
    ),
  ];

  const dayInvoices =
    saleInvIds.length > 0
      ? await Invoice.find({ _id: { $in: saleInvIds } })
          .select('billingMode paymentMode creditAmountPaise paidAmountPaise')
          .lean()
      : [];
  const invMap = new Map<string, any>((dayInvoices as any[]).map((inv) => [String(inv._id), inv]));

  // Latest physical verification per product for dateStr
  const verificationByProd = new Map<string, any>();
  for (const v of verifications as any[]) {
    const pid = String(v.productId);
    if (!verificationByProd.has(pid)) verificationByProd.set(pid, v);
  }

  // Latest average landed cost per base unit per product (for financial valuation summary only)
  const costAggByProd = new Map<string, { qty: number; valPaise: number }>();
  if (isFinancial) {
    for (const b of batches as any[]) {
      const pid = String(b.productId);
      const q = Number(b.availableQuantity || 0);
      if (q <= 0) continue;
      const c = Number(b.landedCostPaise ?? b.unitCostPaise ?? b.purchaseRatePaise ?? 0);
      const cur = costAggByProd.get(pid) || { qty: 0, valPaise: 0 };
      cur.qty += q;
      cur.valPaise += multiplyRatePaiseByQty(c, q);
      costAggByProd.set(pid, cur);
    }
  }

  const bucketsByProd = new Map<
    string,
    {
      netAfterEndBase: number;
      purchaseInwardBase: number;
      cashSalesBase: number;
      creditSalesBase: number;
      customerReturnsBase: number;
      supplierReturnsBase: number;
      damagedExpiredBase: number;
      adjustmentsBase: number;
    }
  >();

  const ensureBucket = (pid: string) => {
    let b = bucketsByProd.get(pid);
    if (!b) {
      b = {
        netAfterEndBase: 0,
        purchaseInwardBase: 0,
        cashSalesBase: 0,
        creditSalesBase: 0,
        customerReturnsBase: 0,
        supplierReturnsBase: 0,
        damagedExpiredBase: 0,
        adjustmentsBase: 0,
      };
      bucketsByProd.set(pid, b);
    }
    return b;
  };

  for (const m of allMovements as any[]) {
    const pid = String(m.productId);
    const dt = new Date(m.createdAt).getTime();
    const signedBase = getSignedMovementBaseQty(m);
    const b = ensureBucket(pid);

    if (dt > end.getTime()) {
      b.netAfterEndBase = roundQtyPrecision(b.netAfterEndBase + signedBase);
      continue;
    }
    if (dt < start.getTime()) continue;

    const reason = String(m.reason || 'manual_adjustment');
    if (['opening_stock', 'purchase_receipt', 'goods_receipt'].includes(reason)) {
      b.purchaseInwardBase = roundQtyPrecision(b.purchaseInwardBase + signedBase);
    } else if (['sale_invoice', 'order_delivery'].includes(reason)) {
      const inv = m.referenceType === 'Invoice' && m.referenceId ? invMap.get(String(m.referenceId)) : null;
      const outMag = Math.abs(signedBase);
      if (classifyInvoicePaymentKind(inv) === 'credit') {
        b.creditSalesBase = roundQtyPrecision(b.creditSalesBase + outMag);
      } else {
        b.cashSalesBase = roundQtyPrecision(b.cashSalesBase + outMag);
      }
    } else if (['sale_return', 'sale_cancel'].includes(reason)) {
      b.customerReturnsBase = roundQtyPrecision(b.customerReturnsBase + Math.abs(signedBase));
    } else if (reason === 'supplier_return') {
      b.supplierReturnsBase = roundQtyPrecision(b.supplierReturnsBase + Math.abs(signedBase));
    } else if (['damage_writeoff', 'expiry_writeoff'].includes(reason)) {
      b.damagedExpiredBase = roundQtyPrecision(b.damagedExpiredBase + Math.abs(signedBase));
    } else {
      // manual_adjustment, dayclose_adjustment, audit_correction, consignment_settlement (signed)
      b.adjustmentsBase = roundQtyPrecision(b.adjustmentsBase + signedBase);
    }
  }

  const allRows: any[] = [];
  for (const p of products as any[]) {
    if (filterCompany && String(p.company || '').toLowerCase() !== filterCompany) continue;
    if (filterCategory && String(p.category || '').toLowerCase() !== filterCategory) continue;

    const pid = String(p._id);
    const factor = computeBaseUnitsPerPackage(p);
    const uInfo = validateProductUnitConfig(p);
    const effUnit = uInfo.effectiveBaseUnit || p.baseStockUnit || p.unit || 'kg';
    const pkgType = normalizePackageType(p.packageType, effUnit);
    const bucket = ensureBucket(pid);

    const liveStockBase = roundQtyPrecision(Number(p.stockQuantity || 0));
    const closingBase = roundQtyPrecision(liveStockBase - bucket.netAfterEndBase);
    const netDuringDayBase = roundQtyPrecision(
      bucket.purchaseInwardBase +
        bucket.customerReturnsBase -
        bucket.cashSalesBase -
        bucket.creditSalesBase -
        bucket.supplierReturnsBase -
        bucket.damagedExpiredBase +
        bucket.adjustmentsBase
    );
    const openingBase = roundQtyPrecision(closingBase - netDuringDayBase);

    const openingPackages = baseQtyToPackages(openingBase, factor);
    const purchaseInwardPackages = baseQtyToPackages(bucket.purchaseInwardBase, factor);
    const cashSalesPackages = baseQtyToPackages(bucket.cashSalesBase, factor);
    const creditSalesPackages = baseQtyToPackages(bucket.creditSalesBase, factor);
    const customerReturnsPackages = baseQtyToPackages(bucket.customerReturnsBase, factor);
    const supplierReturnsPackages = baseQtyToPackages(bucket.supplierReturnsBase, factor);
    const damagedExpiredPackages = baseQtyToPackages(bucket.damagedExpiredBase, factor);
    const stockAdjustmentsPackages = baseQtyToPackages(bucket.adjustmentsBase, factor);
    const closingPackages = baseQtyToPackages(closingBase, factor);

    const hasMovementToday =
      bucket.purchaseInwardBase !== 0 ||
      bucket.cashSalesBase !== 0 ||
      bucket.creditSalesBase !== 0 ||
      bucket.customerReturnsBase !== 0 ||
      bucket.supplierReturnsBase !== 0 ||
      bucket.damagedExpiredBase !== 0 ||
      bucket.adjustmentsBase !== 0;

    if (stockFilter === 'available' && closingPackages <= 0) continue;
    if (stockFilter === 'out_of_stock' && closingPackages > 0) continue;
    if (stockFilter === 'moved_today' && !hasMovementToday) continue;

    const verif = verificationByProd.get(pid) || null;
    const physicalCountPackages = verif ? Number(verif.physicalPackages) : null;
    const physicalCountBaseQty = verif ? Number(verif.physicalBaseQty) : null;
    const differencePackages =
      physicalCountPackages != null ? roundQtyPrecision(physicalCountPackages - closingPackages) : null;
    const differenceBaseQty =
      physicalCountBaseQty != null ? roundQtyPrecision(physicalCountBaseQty - closingBase) : null;

    let financialMeta: Record<string, any> = {};
    if (isFinancial) {
      const cAgg = costAggByProd.get(pid);
      const avgUnitCostBase = cAgg && cAgg.qty > 0 ? Math.round(cAgg.valPaise / cAgg.qty) : 0;
      const closingCostValuePaise = avgUnitCostBase > 0 ? multiplyRatePaiseByQty(avgUnitCostBase, Math.max(0, closingBase)) : 0;
      financialMeta = {
        closingCostValuePaise,
      };
    }

    allRows.push({
      sNo: allRows.length + 1,
      productId: pid,
      code: p.code,
      name: p.name,
      company: p.company || 'Unassigned',
      category: p.category || 'General',
      packageType: pkgType,
      packSize: p.packSize ?? 1,
      measurementUnit: uInfo.effectivePackUnit || effUnit,
      unit: effUnit,
      packageDescriptor: `${pkgType} (${p.packSize ?? 1} ${uInfo.effectivePackUnit || effUnit})`,
      baseUnitsPerPackage: factor,
      allowLooseSale: Boolean(p.allowLooseSale),
      minStockAlert: p.minStockAlert || 0,

      openingPackages,
      purchaseInwardPackages,
      cashSalesPackages,
      creditSalesPackages,
      customerReturnsPackages,
      supplierReturnsPackages,
      damagedExpiredPackages,
      stockAdjustmentsPackages,
      closingPackages,

      openingBaseQty: openingBase,
      inwardBaseQty: bucket.purchaseInwardBase,
      cashSalesBaseQty: bucket.cashSalesBase,
      creditSalesBaseQty: bucket.creditSalesBase,
      customerReturnsBaseQty: bucket.customerReturnsBase,
      supplierReturnsBaseQty: bucket.supplierReturnsBase,
      damagedExpiredBaseQty: bucket.damagedExpiredBase,
      adjustmentsBaseQty: bucket.adjustmentsBase,
      closingBaseQty: closingBase,

      // Backward compatible aliases
      inward: purchaseInwardPackages,
      sales: roundQtyPrecision(cashSalesPackages + creditSalesPackages),
      returnsIn: customerReturnsPackages,
      closingStock: closingPackages,

      verificationId: verif ? String(verif._id) : null,
      physicalCountPackages,
      physicalCountBaseQty,
      differencePackages,
      differenceBaseQty,
      verificationStatus: verif?.status || null,
      remarks: verif?.remarks || '',
      submittedByName: verif?.submittedByName || null,
      submittedAt: verif?.submittedAt || null,
      reviewedByName: verif?.reviewedByName || null,
      reviewedAt: verif?.reviewedAt || null,
      ...financialMeta,
    });
  }

  return {
    date: dateStr,
    timezone: 'Asia/Kolkata (IST)',
    totalProducts: allRows.length,
    totals: {
      openingPackages: roundQtyPrecision(allRows.reduce((s, r) => s + r.openingPackages, 0)),
      purchaseInwardPackages: roundQtyPrecision(allRows.reduce((s, r) => s + r.purchaseInwardPackages, 0)),
      cashSalesPackages: roundQtyPrecision(allRows.reduce((s, r) => s + r.cashSalesPackages, 0)),
      creditSalesPackages: roundQtyPrecision(allRows.reduce((s, r) => s + r.creditSalesPackages, 0)),
      customerReturnsPackages: roundQtyPrecision(allRows.reduce((s, r) => s + r.customerReturnsPackages, 0)),
      supplierReturnsPackages: roundQtyPrecision(allRows.reduce((s, r) => s + r.supplierReturnsPackages, 0)),
      damagedExpiredPackages: roundQtyPrecision(allRows.reduce((s, r) => s + r.damagedExpiredPackages, 0)),
      stockAdjustmentsPackages: roundQtyPrecision(allRows.reduce((s, r) => s + r.stockAdjustmentsPackages, 0)),
      closingPackages: roundQtyPrecision(allRows.reduce((s, r) => s + r.closingPackages, 0)),
      pendingVerifications: allRows.filter((r) => r.verificationStatus === 'pending_review').length,
      ...(isFinancial
        ? {
            closingCostValuePaise: allRows.reduce((s, r) => s + Number(r.closingCostValuePaise || 0), 0),
          }
        : {}),
    },
    rows: allRows,
  };
}

export async function submitPhysicalStockCount(params: {
  tenantId?: string;
  dateKey?: string;
  entries: Array<{ productId: string; batchId?: string; physicalPackages: number; remarks?: string }>;
  submittedBy: string;
  submittedByName?: string;
}) {
  const {
    tenantId = 'shop',
    dateKey = getIstDateKey(new Date()),
    entries,
    submittedBy,
    submittedByName,
  } = params;

  if (!Array.isArray(entries) || entries.length === 0) {
    throw new ErpError(400, 'ENTRIES_REQUIRED', 'At least one physical count entry is required.');
  }

  const report = await buildDailyStockReport({ date: dateKey }, 'owner');
  const rowByProd = new Map<string, any>(report.rows.map((r) => [String(r.productId), r]));
  const products = await Product.find({
    _id: { $in: entries.map((e) => e.productId).filter((id) => mongoose.Types.ObjectId.isValid(id)) },
  }).lean();
  const prodMap = new Map<string, any>((products as any[]).map((p) => [String(p._id), p]));

  const saved: any[] = [];
  for (const item of entries) {
    const prod = prodMap.get(String(item.productId));
    const reportRow = rowByProd.get(String(item.productId));
    if (!prod || !reportRow) {
      throw new ErpError(404, 'PRODUCT_NOT_FOUND', `Product not found: ${item.productId}`);
    }

    const physicalPackages = Number(item.physicalPackages);
    if (!Number.isFinite(physicalPackages) || physicalPackages < 0) {
      throw new ErpError(400, 'INVALID_PHYSICAL_COUNT', `Invalid physical count for "${prod.name}".`);
    }
    if (!prod.allowLooseSale && !isWholePackageQty(physicalPackages)) {
      throw new ErpError(
        400,
        'FRACTIONAL_PACKAGE_NOT_ALLOWED',
        `Physical count (${physicalPackages}) for sealed-pack product "${prod.name}" must be a whole number of packages.`
      );
    }

    const factor = computeBaseUnitsPerPackage(prod);
    const physicalBaseQty = packagesToBaseQty(physicalPackages, factor);
    const systemPackages = Number(reportRow.closingPackages || 0);
    const systemBaseQty = Number(reportRow.closingBaseQty || 0);
    const differencePackages = roundQtyPrecision(physicalPackages - systemPackages);
    const differenceBaseQty = roundQtyPrecision(physicalBaseQty - systemBaseQty);

    const status = Math.abs(differencePackages) < 1e-6 ? 'no_discrepancy' : 'pending_review';
    const doc = await PhysicalStockVerification.create({
      tenantId,
      dateKey,
      productId: prod._id,
      batchId: item.batchId && mongoose.Types.ObjectId.isValid(item.batchId) ? item.batchId : undefined,
      packageType: reportRow.packageType,
      packSize: reportRow.packSize,
      physicalPackages,
      physicalBaseQty,
      systemPackages,
      systemBaseQty,
      differencePackages,
      differenceBaseQty,
      remarks: item.remarks ? String(item.remarks).trim() : '',
      status,
      submittedBy,
      submittedByName: submittedByName || submittedBy,
      submittedAt: new Date(),
    });

    await logAudit({
      tenantId,
      action: 'PHYSICAL_STOCK_COUNT_SUBMITTED',
      userId: submittedBy,
      collection: 'physicalstockverifications',
      documentId: doc._id,
      before: null,
      after: doc.toObject(),
      reason: doc.remarks || 'Daily physical stock count verification recorded (no automatic inventory mutation)',
    });

    saved.push(doc.toObject());
  }

  return { dateKey, count: saved.length, verifications: saved };
}

export async function reviewPhysicalStockVerification(params: {
  tenantId?: string;
  verificationId: string;
  action: 'approve_adjustment' | 'reject';
  batchId?: string;
  reviewNotes: string;
  reviewedBy: string;
  reviewedByName?: string;
}) {
  const {
    tenantId = 'shop',
    verificationId,
    action,
    batchId,
    reviewNotes,
    reviewedBy,
    reviewedByName,
  } = params;

  if (!reviewNotes || !String(reviewNotes).trim()) {
    throw new ErpError(400, 'REVIEW_NOTES_REQUIRED', 'Mandatory review remarks are required.');
  }

  const doc: any = await PhysicalStockVerification.findById(verificationId);
  if (!doc) throw new ErpError(404, 'VERIFICATION_NOT_FOUND', 'Physical stock verification entry not found.');
  if (doc.status !== 'pending_review') {
    throw new ErpError(409, 'VERIFICATION_ALREADY_REVIEWED', `Verification entry is already "${doc.status}".`);
  }

  const before = doc.toObject();
  if (action === 'reject') {
    doc.status = 'rejected';
    doc.reviewedBy = reviewedBy;
    doc.reviewedByName = reviewedByName || reviewedBy;
    doc.reviewedAt = new Date();
    doc.reviewNotes = reviewNotes.trim();
    await doc.save();

    await logAudit({
      tenantId,
      action: 'PHYSICAL_STOCK_COUNT_REJECTED',
      userId: reviewedBy,
      collection: 'physicalstockverifications',
      documentId: doc._id,
      before,
      after: doc.toObject(),
      reason: reviewNotes.trim(),
    });
    return { verification: doc.toObject(), adjustment: null };
  }

  // Admin explicitly approves applying a stock adjustment for the discrepancy
  const prod: any = await Product.findById(doc.productId);
  if (!prod) throw new ErpError(404, 'PRODUCT_NOT_FOUND', 'Product not found.');

  let targetBatchId = batchId || (doc.batchId ? String(doc.batchId) : undefined);
  if (!targetBatchId) {
    const activeBatches: any[] = await Batch.find({ productId: prod._id }).sort({ expiryDate: 1, createdAt: 1 });
    if (doc.differenceBaseQty < 0) {
      const candidate = activeBatches.find((b) => Number(b.availableQuantity || 0) >= Math.abs(doc.differenceBaseQty));
      targetBatchId = candidate ? String(candidate._id) : activeBatches[0]?._id ? String(activeBatches[0]._id) : undefined;
    } else if (activeBatches.length > 0) {
      targetBatchId = String(activeBatches[0]._id);
    }
  }

  const adjResult = await adjustBatchAndProductStock({
    tenantId,
    productId: String(doc.productId),
    batchId: targetBatchId,
    quantityPackages: Math.abs(Number(doc.differencePackages)),
    action: doc.differencePackages >= 0 ? 'add' : 'remove',
    reason: 'audit_correction',
    notes: `Physical Count (${doc.dateKey}): ${reviewNotes.trim()}`,
    createdBy: reviewedBy,
    editedByName: reviewedByName || reviewedBy,
  });

  doc.status = 'approved';
  doc.reviewedBy = reviewedBy;
  doc.reviewedByName = reviewedByName || reviewedBy;
  doc.reviewedAt = new Date();
  doc.reviewNotes = reviewNotes.trim();
  doc.adjustmentMovementId = adjResult.movement._id;
  await doc.save();

  await logAudit({
    tenantId,
    action: 'PHYSICAL_STOCK_COUNT_APPROVED',
    userId: reviewedBy,
    collection: 'physicalstockverifications',
    documentId: doc._id,
    before,
    after: doc.toObject(),
    reason: reviewNotes.trim(),
  });

  return {
    verification: doc.toObject(),
    adjustment: {
      movement: adjResult.movement,
      productStockQuantity: adjResult.product?.stockQuantity,
    },
  };
}
