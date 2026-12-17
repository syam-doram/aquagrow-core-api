import mongoose from 'mongoose';
import { CompanyMaster } from '../models/companyMaster.js';
import { Supplier } from '../models/supplier.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { GoodsReceipt } from '../models/goodsReceipt.js';
import { SupplierPurchaseInvoice, type LineResolutionAction, type ReconciliationStatus } from '../models/supplierPurchaseInvoice.js';
import { Product } from '../db.js';
import {
  computePurchaseLineCostPaise,
  fromPaise,
  toPaiseOptional,
} from '../utils/money.js';
import {
  computeBaseUnitsPerPackage,
  normalizeInvoiceNumberKey,
  normalizePackageType,
} from '../utils/packageConversion.js';
import {
  isFinancialAuthorized,
  serializeProducts,
  serializePurchaseOrder,
  serializeSupplierPurchaseInvoice,
  serializeSuppliers,
} from '../utils/serializer.js';
import { withTransaction } from '../utils/transaction.js';
import { logAudit } from '../utils/auditLog.js';
import { receiveStockIntoBatch } from './inventoryService.js';
import { nextSequenceNumber } from './sequenceService.js';
import { ErpError } from './erpErrors.js';
import { normalizePoStatus } from './procurementService.js';
import { recomputeProductProcurementSync } from './procurementSyncService.js';
import {
  computeDueDateFromAnchor,
  recalculatePurchaseOrderPayableState,
  recalculateSupplierPayableState,
} from './supplierPayableService.js';
import { validateSafeAttachmentInput } from '../utils/attachmentValidation.js';

const PENDING_PO_STATUSES = [
  'APPROVED',
  'ORDERED',
  'DISPATCHED',
  'PARTIALLY_RECEIVED',
  'approved',
  'sent',
  'ordered',
  'dispatched',
  'partially_received',
];

function roundQty(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function getPoItemOrderedPackages(poItem: any): number {
  return Number(poItem?.orderedPackages ?? poItem?.orderedQty ?? 0);
}

function getPoItemReceivedPackages(poItem: any): number {
  return Number(poItem?.receivedPackages ?? poItem?.receivedQty ?? 0);
}

function getPoItemRatePerPackagePaise(poItem: any): number {
  if (poItem?.ratePerPackagePaise != null) return Math.round(Number(poItem.ratePerPackagePaise));
  if (poItem?.ratePaise != null) return Math.round(Number(poItem.ratePaise));
  return toPaiseOptional(poItem?.ratePerPackage ?? poItem?.rate) ?? 0;
}

/**
 * Loads active Admin Suppliers, CompanyMaster brands/manufacturers, and Product Master
 * for strict cascading dropdowns in Staff Stock Inward & Admin Procurement UI.
 */
export async function getStockInwardBootstrap(params: { userRole?: string }) {
  const [suppliers, companies, products] = await Promise.all([
    Supplier.find({ isActive: { $ne: false } }).sort({ name: 1 }),
    CompanyMaster.find({ isActive: { $ne: false } }).sort({ isDefault: -1, name: 1 }),
    Product.find({ isActive: { $ne: false } }).sort({ company: 1, category: 1, name: 1 }),
  ]);

  return {
    suppliers: serializeSuppliers(suppliers, params.userRole),
    companies: companies.map((c: any) => (typeof c.toObject === 'function' ? c.toObject() : c)),
    products: serializeProducts(products, params.userRole),
  };
}

/**
 * Lists confirmed/pending Purchase Orders (optionally filtered by supplierId) with
 * package-level ordered, previously received, pending, and in-review quantities.
 */
export async function getPendingPurchaseOrdersForInward(params: {
  supplierId?: string;
  userRole?: string;
}) {
  const filter: any = {
    status: { $in: PENDING_PO_STATUSES },
  };
  if (params.supplierId && mongoose.Types.ObjectId.isValid(params.supplierId)) {
    filter.supplierId = params.supplierId;
  }

  const [pos, openInvoices] = await Promise.all([
    PurchaseOrder.find(filter)
      .populate('supplierId', 'name code phoneNumber supplierType')
      .populate('companyId', 'name code recordType')
      .populate(
        'items.productId',
        'name code company companyId brand brandId category packageType packSize unit baseStockUnit allowLooseSale mrp mrpPaise hsnCode gstRate gstInclusive rateTaxBasis unitConversions'
      )
      .sort({ orderDate: -1, createdAt: -1 })
      .lean(),
    SupplierPurchaseInvoice.find({
      reviewStatus: { $in: ['PENDING_REVIEW', 'DISCREPANCY_REVIEW', 'RESOLVED_READY_TO_POST'] },
    })
      .select('purchaseOrderId items')
      .lean(),
  ]);

  const inReviewByPoAndItem = new Map<string, number>();
  for (const inv of openInvoices as any[]) {
    for (const it of inv.items || []) {
      const key = `${String(inv.purchaseOrderId)}::${String(it.purchaseOrderItemId || it.productId)}`;
      inReviewByPoAndItem.set(key, (inReviewByPoAndItem.get(key) || 0) + Number(it.receivedPackages || 0));
    }
  }

  return (pos as any[]).map((po) => {
    const items = (po.items || []).map((it: any) => {
      const prod = typeof it.productId === 'object' && it.productId !== null ? it.productId : null;
      const pid = prod?._id ?? it.productId;
      const orderedPkgs = getPoItemOrderedPackages(it);
      const postedPkgs = getPoItemReceivedPackages(it);
      const inReviewPkgs =
        inReviewByPoAndItem.get(`${String(po._id)}::${String(it._id)}`) ??
        inReviewByPoAndItem.get(`${String(po._id)}::${String(pid)}`) ??
        0;
      const pendingPkgs = Math.max(0, roundQty(orderedPkgs - postedPkgs));

      const packageType = normalizePackageType(
        it.packageType || prod?.packageType,
        it.measurementUnit || prod?.unit || it.unit
      );
      const packSize = Number(it.packSize ?? prod?.packSize ?? 1);
      const measurementUnit = it.measurementUnit || prod?.unit || prod?.baseStockUnit || it.unit || 'kg';

      return {
        ...it,
        productId: String(pid),
        productCode: it.productCode || prod?.code,
        productName: it.productName || prod?.name || '',
        brandName: it.brandName || prod?.brand || prod?.company || po.companyName || '',
        companyId: it.companyId || prod?.companyId || po.companyId?._id || po.companyId,
        brandId: it.brandId || prod?.brandId,
        category: it.category || prod?.category || 'Other',
        packageType,
        packSize,
        measurementUnit,
        baseStockUnit: prod?.baseStockUnit || measurementUnit,
        baseUnitsPerPackage:
          it.baseUnitsPerPackage ||
          computeBaseUnitsPerPackage({
            packageType,
            packSize,
            unit: measurementUnit,
            baseStockUnit: prod?.baseStockUnit || measurementUnit,
            unitConversions: prod?.unitConversions,
          }),
        allowLooseSale: Boolean(prod?.allowLooseSale),
        hsnCode: prod?.hsnCode,
        gstPercent: it.gstPercent ?? prod?.gstRate ?? 0,
        taxBasis: it.taxBasis || prod?.rateTaxBasis || 'exclusive',
        mrpPaise: it.mrpPaise ?? prod?.mrpPaise,
        mrp: it.mrpPaise != null ? fromPaise(it.mrpPaise) : prod?.mrp,
        orderedPackages: orderedPkgs,
        receivedPackages: postedPkgs,
        inReviewPackages: inReviewPkgs,
        pendingPackages: pendingPkgs,
      };
    });

    const serialized = serializePurchaseOrder({ ...po, items }, params.userRole);
    return serialized;
  });
}

export interface SubmitSupplierInvoiceLineInput {
  companyId?: string;
  brandName?: string;
  category?: string;
  productId: string;
  receivedPackages: number;
  freeQtyPackages?: number;
  damagedQtyPackages?: number;
  rejectedQtyPackages?: number;
  batchNumber: string;
  manufactureDate?: string | Date;
  expiryDate?: string | Date;
  printedMrpPerPackage?: number;
  printedMrpPerPackagePaise?: number;
  wholesaleRatePerPackage?: number;
  wholesaleRatePerPackagePaise?: number;
  hsnCode?: string;
  gstPercent?: number;
  taxBasis?: 'inclusive' | 'exclusive';
  discountPercent?: number;
  discountAmount?: number;
  discountAmountPaise?: number;
  staffFlaggedRateMismatch?: boolean;
  staffCommercialNote?: string;
  remarks?: string;
}

/**
 * Staff submits a multi-product, multi-batch Supplier Invoice against a pending PO FOR REVIEW.
 * Automatically reconciles PO vs physical invoice lines without mutating the PO or sellable inventory.
 */
export async function submitSupplierPurchaseInvoice(params: {
  tenantId?: string;
  supplierId: string;
  purchaseOrderId: string;
  invoiceNumber: string;
  invoiceDate: string | Date;
  receivedDate?: string | Date;
  attachmentUrl?: string;
  attachmentName?: string;
  invoiceNotes?: string;
  staffFlaggedCommercialIssue?: boolean;
  staffCommercialIssueNote?: string;
  items: SubmitSupplierInvoiceLineInput[];
  idempotencyKey?: string;
  submittedBy: string;
  userRole?: string;
}) {
  const {
    tenantId = 'shop',
    supplierId,
    purchaseOrderId,
    invoiceNumber,
    invoiceDate,
    receivedDate,
    attachmentUrl,
    attachmentName,
    invoiceNotes,
    staffFlaggedCommercialIssue = false,
    staffCommercialIssueNote,
    items,
    idempotencyKey,
    submittedBy,
    userRole,
  } = params;
  const submitterIsFinancial = isFinancialAuthorized(userRole);

  if (!supplierId || !mongoose.Types.ObjectId.isValid(supplierId)) {
    throw new ErpError(400, 'SUPPLIER_REQUIRED', 'Valid active supplierId is required');
  }
  if (!purchaseOrderId || !mongoose.Types.ObjectId.isValid(purchaseOrderId)) {
    throw new ErpError(400, 'PURCHASE_ORDER_REQUIRED', 'Valid pending purchaseOrderId is required');
  }
  const cleanInvNo = String(invoiceNumber || '').trim();
  if (!cleanInvNo) {
    throw new ErpError(400, 'INVOICE_NUMBER_REQUIRED', 'Supplier invoiceNumber is required');
  }
  if (!invoiceDate) {
    throw new ErpError(400, 'INVOICE_DATE_REQUIRED', 'invoiceDate is required');
  }
  if (!Array.isArray(items) || items.length === 0) {
    throw new ErpError(400, 'INVOICE_ITEMS_REQUIRED', 'At least one product batch line is required');
  }

  const normalizedInvoiceNumber = normalizeInvoiceNumberKey(cleanInvNo);
  const cleanKey = idempotencyKey ? String(idempotencyKey).trim() : undefined;
  const safeAttachment = validateSafeAttachmentInput({ attachmentUrl, attachmentName });

  return withTransaction(async (session) => {
    if (cleanKey) {
      const existingByKey: any = await SupplierPurchaseInvoice.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existingByKey) {
        return { invoice: existingByKey, _idempotent: true };
      }
    }

    const dupInv: any = await SupplierPurchaseInvoice.findOne({
      supplierId,
      normalizedInvoiceNumber,
      reviewStatus: { $ne: 'REJECTED' },
    }).session(session);
    if (dupInv) {
      throw new ErpError(
        409,
        'DUPLICATE_SUPPLIER_INVOICE',
        `Supplier invoice "${cleanInvNo}" (${dupInv.submissionNumber}) already exists for this supplier.`
      );
    }

    const supplier: any = await Supplier.findById(supplierId).session(session);
    if (!supplier || supplier.isActive === false) {
      throw new ErpError(404, 'SUPPLIER_NOT_FOUND', 'Active supplier not found');
    }

    const po: any = await PurchaseOrder.findById(purchaseOrderId).session(session);
    if (!po) {
      throw new ErpError(404, 'PO_NOT_FOUND', 'Purchase order not found');
    }
    if (String(po.supplierId) !== String(supplier._id)) {
      throw new ErpError(
        400,
        'SUPPLIER_PO_MISMATCH',
        `Purchase Order ${po.poNumber} does not belong to selected supplier ${supplier.name}.`
      );
    }

    const canonicalPoStatus = normalizePoStatus(po.status);
    if (!['APPROVED', 'ORDERED', 'DISPATCHED', 'PARTIALLY_RECEIVED'].includes(canonicalPoStatus)) {
      throw new ErpError(
        409,
        'PO_NOT_PENDING_RECEIPT',
        `Purchase Order ${po.poNumber} in status ${canonicalPoStatus} cannot accept new supplier invoices.`
      );
    }

    // Track prior unposted/open invoice quantities on the same PO so multi-batch/multi-invoice reconciliation sees true cumulative total
    const priorOpenInvoices: any[] = await SupplierPurchaseInvoice.find({
      purchaseOrderId: po._id,
      reviewStatus: { $in: ['PENDING_REVIEW', 'DISCREPANCY_REVIEW', 'RESOLVED_READY_TO_POST'] },
    }).session(session);

    const inFlightByPoItem = new Map<string, number>();
    for (const prevInv of priorOpenInvoices) {
      for (const prevLine of prevInv.items || []) {
        if (prevLine.purchaseOrderItemId) {
          const k = String(prevLine.purchaseOrderItemId);
          inFlightByPoItem.set(k, (inFlightByPoItem.get(k) || 0) + Number(prevLine.receivedPackages || 0));
        }
      }
    }

    // Load all products referenced on this invoice
    const productIds = [...new Set(items.map((i) => String(i.productId || '')).filter((id) => mongoose.Types.ObjectId.isValid(id)))];
    if (productIds.length !== [...new Set(items.map((i) => String(i.productId || '')))].length) {
      throw new ErpError(400, 'INVALID_PRODUCT_ID', 'Every line item must reference a valid existing Admin Product ID');
    }
    const productDocs: any[] = await Product.find({ _id: { $in: productIds } }).session(session);
    const productMap = new Map<string, any>();
    for (const p of productDocs) productMap.set(String(p._id), p);

    // Build PO item lookup by productId and sum incoming received packages per PO item across multi-batch lines
    const poItemByProductId = new Map<string, any>();
    for (const poItem of po.items || []) {
      poItemByProductId.set(String(poItem.productId), poItem);
    }

    const thisInvoicePackagesByPoItem = new Map<string, number>();
    for (const rawLine of items) {
      const pid = String(rawLine.productId);
      const poItem = poItemByProductId.get(pid);
      const recPkgs = Number(rawLine.receivedPackages ?? 0);
      if (!Number.isFinite(recPkgs) || recPkgs < 0) {
        throw new ErpError(400, 'INVALID_QUANTITY', 'receivedPackages must be a non-negative number');
      }
      const freePkgs = Number(rawLine.freeQtyPackages ?? 0);
      const dmgPkgs = Number(rawLine.damagedQtyPackages ?? 0);
      const rejPkgs = Number(rawLine.rejectedQtyPackages ?? 0);
      if (freePkgs < 0 || dmgPkgs < 0 || rejPkgs < 0) {
        throw new ErpError(400, 'INVALID_QUANTITY', 'Free, damaged, and rejected quantities cannot be negative');
      }
      if (recPkgs + freePkgs + dmgPkgs + rejPkgs <= 0) {
        throw new ErpError(400, 'INVALID_QUANTITY', 'Each invoice line must have at least one positive quantity');
      }
      const cleanBatch = String(rawLine.batchNumber || '').trim();
      if (!cleanBatch) {
        throw new ErpError(400, 'BATCH_NUMBER_REQUIRED', 'Every invoice line requires a batchNumber');
      }
      if (poItem) {
        const k = String(poItem._id);
        thisInvoicePackagesByPoItem.set(k, (thisInvoicePackagesByPoItem.get(k) || 0) + recPkgs);
      }
    }

    const reconciledItems: any[] = [];
    const discrepancySummarySet = new Set<string>();
    let actualSubtotalPaise = 0;
    let actualDiscountTotalPaise = 0;
    let actualGstTotalPaise = 0;
    let actualInvoiceTotalPaise = 0;
    let expectedComparableTotalPaise = 0;
    let hasAnyDiscrepancy = false;

    for (const rawLine of items) {
      const product = productMap.get(String(rawLine.productId));
      if (!product) {
        throw new ErpError(404, 'PRODUCT_NOT_FOUND', `Admin Product Master not found: ${rawLine.productId}`);
      }
      if (product.isActive === false) {
        throw new ErpError(400, 'PRODUCT_INACTIVE', `Product "${product.name}" is inactive.`);
      }

      const poItem = poItemByProductId.get(String(product._id)) || null;
      const isUnexpectedProduct = !poItem;

      const packageType = normalizePackageType(
        poItem?.packageType || product.packageType,
        poItem?.measurementUnit || product.unit || product.baseStockUnit
      );
      const packSize = Number(poItem?.packSize ?? product.packSize ?? 1);
      const measurementUnit = poItem?.measurementUnit || product.unit || product.baseStockUnit;
      const baseUnitsPerPackage =
        Number(poItem?.baseUnitsPerPackage) ||
        computeBaseUnitsPerPackage({
          packageType,
          packSize,
          unit: measurementUnit,
          baseStockUnit: product.baseStockUnit,
          unitConversions: product.unitConversions,
        });

      const receivedPackages = Number(rawLine.receivedPackages ?? 0);
      const freeQtyPackages = Number(rawLine.freeQtyPackages ?? 0);
      const damagedQtyPackages = Number(rawLine.damagedQtyPackages ?? 0);
      const rejectedQtyPackages = Number(rawLine.rejectedQtyPackages ?? 0);

      const printedMrpPerPackagePaise =
        rawLine.printedMrpPerPackagePaise != null
          ? Math.round(Number(rawLine.printedMrpPerPackagePaise))
          : toPaiseOptional(rawLine.printedMrpPerPackage) ?? poItem?.mrpPaise ?? product.mrpPaise ?? 0;

      const poOrderedPkgsForDisc = poItem ? getPoItemOrderedPackages(poItem) : 0;
      const poProRataDiscPaise =
        poItem && poOrderedPkgsForDisc > 0 && Number(poItem.discountAmountPaise || 0) > 0
          ? Math.round((Number(poItem.discountAmountPaise) * receivedPackages) / poOrderedPkgsForDisc)
          : 0;

      // Record invoice billed commercial values when provided (triggering Admin Discrepancy Review on mismatch),
      // while NEVER allowing non-financial staff to auto-approve non-PO rates into GRN/inventory.
      const wholesaleRatePerPackagePaise =
        rawLine.wholesaleRatePerPackagePaise != null
          ? Math.round(Number(rawLine.wholesaleRatePerPackagePaise))
          : toPaiseOptional(rawLine.wholesaleRatePerPackage) ??
            (poItem ? getPoItemRatePerPackagePaise(poItem) : product.purchaseRatePaise ?? 0);

      const hsnCode = String(rawLine.hsnCode ?? product.hsnCode ?? '').trim() || undefined;
      const gstPercent =
        rawLine.gstPercent != null ? Number(rawLine.gstPercent) : Number(poItem?.gstPercent ?? product.gstRate ?? 0);
      const taxBasis: 'inclusive' | 'exclusive' =
        rawLine.taxBasis === 'inclusive' || rawLine.taxBasis === 'exclusive'
          ? rawLine.taxBasis
          : (poItem?.taxBasis || product.rateTaxBasis || 'exclusive');
      const discountPercent =
        rawLine.discountPercent != null ? Number(rawLine.discountPercent) : Number(poItem?.discountPercent ?? 0);
      const discountFlatPaise =
        rawLine.discountAmountPaise != null
          ? Math.round(Number(rawLine.discountAmountPaise))
          : toPaiseOptional(rawLine.discountAmount) ?? poProRataDiscPaise;

      const staffFlaggedRateMismatch = Boolean(rawLine.staffFlaggedRateMismatch);
      const staffCommercialNote = rawLine.staffCommercialNote ? String(rawLine.staffCommercialNote).trim() : undefined;

      if (gstPercent < 0 || gstPercent > 100 || discountPercent < 0 || discountPercent > 100) {
        throw new ErpError(400, 'INVALID_TAX_OR_DISCOUNT', 'GST and discount percentages must be between 0 and 100');
      }
      if (printedMrpPerPackagePaise < 0 || wholesaleRatePerPackagePaise < 0 || discountFlatPaise < 0) {
        throw new ErpError(400, 'NEGATIVE_PRICE_NOT_ALLOWED', 'Prices and discounts cannot be negative');
      }

      const actualCost = computePurchaseLineCostPaise({
        ratePaise: wholesaleRatePerPackagePaise,
        billedQty: receivedPackages,
        freeQty: freeQtyPackages,
        discountPercent,
        discountAmountPaise: discountFlatPaise,
        gstPercent,
        rateTaxBasis: taxBasis,
      });

      actualSubtotalPaise += actualCost.taxablePaise;
      actualDiscountTotalPaise += actualCost.discountPaise;
      actualGstTotalPaise += actualCost.gstPaise;
      actualInvoiceTotalPaise += actualCost.totalPayablePaise;

      // Reconcile against matched PO item & Product Master
      const discrepancyFlags: string[] = [];
      let orderedPackages = 0;
      let previouslyReceivedPackages = 0;
      let cumulativeReceivedPackages = receivedPackages;
      let pendingPackagesAfter = 0;
      let excessPackages = 0;
      let agreedRatePerPackagePaise: number | undefined;
      let rateVariancePerPackagePaise: number | undefined;
      let expectedGstPercent: number | undefined;
      let expectedTaxBasis: string | undefined;
      let expectedGstAmountPaise: number | undefined;
      let gstVariancePaise: number | undefined;
      let expectedDiscountAmountPaise: number | undefined;
      let discountVariancePaise: number | undefined;
      let expectedLineTotalPaise: number | undefined;
      let lineTotalVariancePaise: number | undefined;

      const masterMrpPerPackagePaise = product.mrpPaise ?? toPaiseOptional(product.mrp) ?? undefined;
      const mrpVariancePaise =
        masterMrpPerPackagePaise != null && masterMrpPerPackagePaise > 0 && printedMrpPerPackagePaise > 0
          ? printedMrpPerPackagePaise - masterMrpPerPackagePaise
          : 0;

      if (mrpVariancePaise !== 0) {
        discrepancyFlags.push('MRP_MISMATCH');
        discrepancySummarySet.add(`${product.name}: Printed MRP differs from Product Master MRP`);
      }

      if (product.hsnCode && hsnCode && String(product.hsnCode).trim().toUpperCase() !== hsnCode.toUpperCase()) {
        discrepancyFlags.push('HSN_MISMATCH');
        discrepancySummarySet.add(`${product.name}: HSN (${hsnCode}) differs from Master HSN (${product.hsnCode})`);
      }

      const wholesaleInclGstPerPkgPaise =
        taxBasis === 'exclusive' && gstPercent > 0
          ? Math.round((wholesaleRatePerPackagePaise * (100 + gstPercent)) / 100)
          : wholesaleRatePerPackagePaise;
      const mrpCeilingPerPkgPaise =
        printedMrpPerPackagePaise > 0 ? printedMrpPerPackagePaise : masterMrpPerPackagePaise;
      if (mrpCeilingPerPkgPaise && mrpCeilingPerPkgPaise > 0 && wholesaleInclGstPerPkgPaise > mrpCeilingPerPkgPaise) {
        discrepancyFlags.push('WHOLESALE_EXCEEDS_MRP');
        discrepancySummarySet.add(`${product.name}: GST-inclusive wholesale rate exceeds MRP`);
      }

      if (staffFlaggedRateMismatch) {
        discrepancyFlags.push('STAFF_FLAGGED_RATE_MISMATCH');
        discrepancySummarySet.add(
          `${product.name}: Staff flagged supplier paper bill rate/commercial mismatch${staffCommercialNote ? ` (${staffCommercialNote})` : ''} for Admin review`
        );
      }

      if (damagedQtyPackages > 0 || rejectedQtyPackages > 0) {
        discrepancyFlags.push('DAMAGED_OR_REJECTED');
        discrepancySummarySet.add(`${product.name}: Damaged (${damagedQtyPackages}) or Rejected (${rejectedQtyPackages}) packages reported`);
      }

      if (isUnexpectedProduct) {
        discrepancyFlags.push('UNEXPECTED_PRODUCT');
        discrepancySummarySet.add(`${product.name}: Unexpected product not listed on PO ${po.poNumber}`);
      } else {
        orderedPackages = getPoItemOrderedPackages(poItem);
        const postedBefore = getPoItemReceivedPackages(poItem);
        const priorInFlight = inFlightByPoItem.get(String(poItem._id)) || 0;
        previouslyReceivedPackages = roundQty(postedBefore + priorInFlight);
        const totalInThisInvoice = thisInvoicePackagesByPoItem.get(String(poItem._id)) || receivedPackages;
        cumulativeReceivedPackages = roundQty(previouslyReceivedPackages + totalInThisInvoice);
        pendingPackagesAfter = Math.max(0, roundQty(orderedPackages - cumulativeReceivedPackages));
        excessPackages = Math.max(0, roundQty(cumulativeReceivedPackages - orderedPackages));

        if (excessPackages > 0.0001) {
          discrepancyFlags.push('EXCESS_RECEIPT');
          discrepancySummarySet.add(
            `${product.name}: Cumulative received (${cumulativeReceivedPackages}) exceeds ordered (${orderedPackages}) by ${excessPackages} ${packageType}(s)`
          );
        }

        agreedRatePerPackagePaise = getPoItemRatePerPackagePaise(poItem);
        expectedGstPercent = Number(poItem.gstPercent ?? product.gstRate ?? 0);
        expectedTaxBasis = poItem.taxBasis || product.rateTaxBasis || 'exclusive';

        const proRataExpectedDiscPaise =
          orderedPackages > 0 && poItem.discountAmountPaise > 0
            ? Math.round((Number(poItem.discountAmountPaise) * receivedPackages) / orderedPackages)
            : 0;

        const expectedCost = computePurchaseLineCostPaise({
          ratePaise: agreedRatePerPackagePaise,
          billedQty: receivedPackages,
          freeQty: freeQtyPackages,
          discountPercent: Number(poItem.discountPercent || 0),
          discountAmountPaise: proRataExpectedDiscPaise,
          gstPercent: expectedGstPercent,
          rateTaxBasis: expectedTaxBasis === 'inclusive' ? 'inclusive' : 'exclusive',
        });

        expectedDiscountAmountPaise = expectedCost.discountPaise;
        expectedGstAmountPaise = expectedCost.gstPaise;
        expectedLineTotalPaise = expectedCost.totalPayablePaise;
        expectedComparableTotalPaise += expectedCost.totalPayablePaise;

        rateVariancePerPackagePaise = wholesaleRatePerPackagePaise - agreedRatePerPackagePaise;
        gstVariancePaise = actualCost.gstPaise - expectedCost.gstPaise;
        discountVariancePaise = actualCost.discountPaise - expectedCost.discountPaise;
        lineTotalVariancePaise = actualCost.totalPayablePaise - expectedCost.totalPayablePaise;

        if (rateVariancePerPackagePaise !== 0) {
          discrepancyFlags.push('RATE_MISMATCH');
          discrepancySummarySet.add(`${product.name}: Invoice wholesale rate differs from PO agreed rate`);
        }
        if (gstPercent !== expectedGstPercent || taxBasis !== expectedTaxBasis || Math.abs(gstVariancePaise) > 2) {
          discrepancyFlags.push('GST_MISMATCH');
          discrepancySummarySet.add(`${product.name}: Invoice GST (${gstPercent}% ${taxBasis}) differs from PO GST (${expectedGstPercent}% ${expectedTaxBasis})`);
        }
        if (Math.abs(discountVariancePaise) > 2 && !discrepancyFlags.includes('RATE_MISMATCH')) {
          discrepancyFlags.push('DISCOUNT_MISMATCH');
          discrepancySummarySet.add(`${product.name}: Invoice discount differs from expected PO discount`);
        }
      }

      let lineStatus: ReconciliationStatus = 'Matched';
      if (discrepancyFlags.length > 0) {
        lineStatus = 'Discrepancy';
        hasAnyDiscrepancy = true;
      } else if (cumulativeReceivedPackages === 0) {
        lineStatus = 'Pending';
      } else if (pendingPackagesAfter > 0.0001) {
        lineStatus = 'Partially Received';
      }

      const submissionDefaultApprovedPkgs = excessPackages > 0 || isUnexpectedProduct ? 0 : receivedPackages;

      reconciledItems.push({
        companyId: rawLine.companyId && mongoose.Types.ObjectId.isValid(rawLine.companyId)
          ? rawLine.companyId
          : product.companyId,
        brandName: rawLine.brandName || product.brand || product.company,
        category: rawLine.category || product.category,
        productId: product._id,
        productCode: product.code,
        productName: product.name,
        packageType,
        packSize,
        measurementUnit,
        baseStockUnit: product.baseStockUnit,
        baseUnitsPerPackage,
        purchaseOrderItemId: poItem?._id,
        isUnexpectedProduct,

        receivedPackages,
        freeQtyPackages,
        damagedQtyPackages,
        rejectedQtyPackages,
        missingQtyPackages: 0,
        batchNumber: String(rawLine.batchNumber).trim(),
        manufactureDate: rawLine.manufactureDate ? new Date(rawLine.manufactureDate) : undefined,
        expiryDate: rawLine.expiryDate ? new Date(rawLine.expiryDate) : undefined,
        printedMrpPerPackage: fromPaise(printedMrpPerPackagePaise),
        printedMrpPerPackagePaise,
        wholesaleRatePerPackage: fromPaise(wholesaleRatePerPackagePaise),
        wholesaleRatePerPackagePaise,
        hsnCode,
        gstPercent,
        taxBasis,
        discountPercent,
        discountAmount: fromPaise(actualCost.discountPaise),
        discountAmountPaise: actualCost.discountPaise,
        taxableAmountPaise: actualCost.taxablePaise,
        gstAmountPaise: actualCost.gstPaise,
        lineTotalAmount: fromPaise(actualCost.totalPayablePaise),
        lineTotalAmountPaise: actualCost.totalPayablePaise,
        staffFlaggedRateMismatch,
        staffCommercialNote,
        remarks: rawLine.remarks?.trim() || undefined,

        orderedPackages,
        previouslyReceivedPackages,
        cumulativeReceivedPackages,
        pendingPackagesAfter,
        excessPackages,
        agreedRatePerPackagePaise,
        rateVariancePerPackagePaise,
        expectedGstPercent,
        expectedTaxBasis,
        expectedGstAmountPaise,
        gstVariancePaise,
        expectedDiscountAmountPaise,
        discountVariancePaise,
        expectedLineTotalPaise,
        lineTotalVariancePaise,
        masterMrpPerPackagePaise,
        mrpVariancePaise,
        discrepancyFlags,
        lineStatus,

        resolutionAction: 'NONE',
        approvedPackages: submissionDefaultApprovedPkgs,
        approvedFreePackages: freeQtyPackages,
        approvedRatePerPackagePaise: submitterIsFinancial
          ? wholesaleRatePerPackagePaise
          : (agreedRatePerPackagePaise ?? (poItem ? getPoItemRatePerPackagePaise(poItem) : wholesaleRatePerPackagePaise)),
      });
    }

    // Identify remaining/missing PO items after accounting for prior + this invoice
    const missingProductsSummary: any[] = [];
    for (const poItem of po.items || []) {
      const poItemIdStr = String(poItem._id);
      const ordPkgs = getPoItemOrderedPackages(poItem);
      const postedBefore = getPoItemReceivedPackages(poItem);
      const priorInFlight = inFlightByPoItem.get(poItemIdStr) || 0;
      const inThisInv = thisInvoicePackagesByPoItem.get(poItemIdStr) || 0;
      const cumPkgs = roundQty(postedBefore + priorInFlight + inThisInv);
      const rem = Math.max(0, roundQty(ordPkgs - cumPkgs));
      if (rem > 0.0001) {
        missingProductsSummary.push({
          purchaseOrderItemId: poItem._id,
          productId: poItem.productId,
          productName: poItem.productName,
          packageType: poItem.packageType || 'Bag',
          packSize: poItem.packSize,
          measurementUnit: poItem.measurementUnit || poItem.unit,
          orderedPackages: ordPkgs,
          previouslyReceivedPackages: roundQty(postedBefore + priorInFlight),
          remainingPackages: rem,
        });
      }
    }

    if (staffFlaggedCommercialIssue) {
      hasAnyDiscrepancy = true;
      discrepancySummarySet.add(
        `Header commercial mismatch flagged by Staff${staffCommercialIssueNote ? `: ${String(staffCommercialIssueNote).trim()}` : ''}`
      );
    }

    let reconciliationStatus: ReconciliationStatus = 'Matched';
    if (hasAnyDiscrepancy) {
      reconciliationStatus = 'Discrepancy';
    } else if (missingProductsSummary.length > 0) {
      reconciliationStatus = 'Partially Received';
    }

    const reviewStatus = hasAnyDiscrepancy ? 'DISCREPANCY_REVIEW' : 'PENDING_REVIEW';
    const submissionNumber = await nextSequenceNumber('SINV', { tenantId, dateScope: 'day', session });
    const discrepancySummary = [...discrepancySummarySet];
    const totalVariancePaise = actualInvoiceTotalPaise - expectedComparableTotalPaise;

    const [createdInvoice] = await SupplierPurchaseInvoice.create(
      [
        {
          tenantId,
          submissionNumber,
          supplierId: supplier._id,
          supplierName: supplier.name,
          purchaseOrderId: po._id,
          poNumber: po.poNumber,
          invoiceNumber: cleanInvNo,
          normalizedInvoiceNumber,
          invoiceDate: new Date(invoiceDate),
          receivedDate: receivedDate ? new Date(receivedDate) : new Date(),
          attachmentUrl: safeAttachment.attachmentUrl,
          attachmentName: safeAttachment.attachmentName,
          invoiceNotes: invoiceNotes?.trim() || undefined,
          staffFlaggedCommercialIssue: Boolean(staffFlaggedCommercialIssue),
          staffCommercialIssueNote: staffCommercialIssueNote?.trim() || undefined,
          items: reconciledItems,
          missingProductsSummary,
          actualSubtotalPaise,
          actualDiscountTotalPaise,
          actualGstTotalPaise,
          actualInvoiceTotalPaise,
          expectedComparableTotalPaise,
          totalVariancePaise,
          reconciliationStatus,
          reviewStatus,
          discrepancyCount: reconciledItems.filter((i) => i.lineStatus === 'Discrepancy').length,
          discrepancySummary,
          submittedBy,
          submittedAt: new Date(),
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
        },
      ],
      { session }
    );

    if (hasAnyDiscrepancy) {
      po.hasUnresolvedDiscrepancies = true;
      po.reconciliationStatus = 'Discrepancy';
    } else if (po.reconciliationStatus === 'Pending') {
      po.reconciliationStatus = reconciliationStatus;
    }
    await po.save({ session });

    await logAudit({
      tenantId,
      action: 'SUPPLIER_INVOICE_SUBMIT_FOR_REVIEW',
      userId: submittedBy,
      collection: 'supplierpurchaseinvoices',
      documentId: createdInvoice._id,
      before: null,
      after: createdInvoice.toObject(),
      session,
    });

    return { invoice: createdInvoice, _idempotent: false };
  });
}

/**
 * Authorized financial Admin reviews & resolves invoice discrepancies without mutating original PO terms.
 */
export async function resolveSupplierInvoiceDiscrepancies(params: {
  tenantId?: string;
  invoiceId: string;
  resolutions: Array<{
    lineId: string;
    resolutionAction: LineResolutionAction;
    approvedPackages?: number;
    approvedFreePackages?: number;
    approvedRatePerPackage?: number;
    approvedRatePerPackagePaise?: number;
    updateProductMasterMrp?: boolean;
    resolutionNote?: string;
  }>;
  adminResolutionNotes?: string;
  resolvedBy: string;
}) {
  const { tenantId = 'shop', invoiceId, resolutions, adminResolutionNotes, resolvedBy } = params;
  if (!Array.isArray(resolutions) || resolutions.length === 0) {
    throw new ErpError(400, 'RESOLUTIONS_REQUIRED', 'At least one line resolution entry is required');
  }

  return withTransaction(async (session) => {
    const inv: any = await SupplierPurchaseInvoice.findById(invoiceId).session(session);
    if (!inv) throw new ErpError(404, 'SUPPLIER_INVOICE_NOT_FOUND', 'Supplier invoice not found');
    if (inv.reviewStatus === 'GRN_POSTED' || inv.goodsReceiptId) {
      throw new ErpError(409, 'ALREADY_POSTED_TO_GRN', 'Cannot resolve an invoice already posted to GRN');
    }
    if (inv.reviewStatus === 'REJECTED') {
      throw new ErpError(409, 'INVOICE_REJECTED', 'Cannot resolve a rejected supplier invoice');
    }

    const before = inv.toObject();
    const resMap = new Map<string, (typeof resolutions)[number]>();
    for (const r of resolutions) resMap.set(String(r.lineId), r);

    const now = new Date();
    for (const line of inv.items || []) {
      const r = resMap.get(String(line._id));
      if (!r) {
        if (line.lineStatus === 'Discrepancy' && (!line.resolutionAction || line.resolutionAction === 'NONE')) {
          throw new ErpError(
            400,
            'DISCREPANCY_LINE_UNRESOLVED',
            `Discrepancy line "${line.productName}" (Batch ${line.batchNumber}) requires an explicit resolution action.`
          );
        }
        continue;
      }

      if (!r.resolutionNote?.trim() && !adminResolutionNotes?.trim()) {
        throw new ErpError(
          400,
          'RESOLUTION_NOTE_REQUIRED',
          `Documented resolution note is required for resolving "${line.productName}".`
        );
      }

      const appPkgs =
        r.approvedPackages != null
          ? Number(r.approvedPackages)
          : r.resolutionAction === 'REJECT_LINE'
            ? 0
            : r.resolutionAction === 'ACCEPT_UP_TO_PO' && !line.isUnexpectedProduct
              ? Math.max(0, roundQty(line.orderedPackages - line.previouslyReceivedPackages))
              : Number(line.receivedPackages);

      const appFreePkgs =
        r.approvedFreePackages != null
          ? Number(r.approvedFreePackages)
          : r.resolutionAction === 'REJECT_LINE'
            ? 0
            : Number(line.freeQtyPackages || 0);

      if (!Number.isFinite(appPkgs) || appPkgs < 0 || !Number.isFinite(appFreePkgs) || appFreePkgs < 0) {
        throw new ErpError(400, 'INVALID_APPROVED_QUANTITY', 'Approved quantities cannot be negative');
      }

      const appRatePaise =
        r.approvedRatePerPackagePaise != null
          ? Math.round(Number(r.approvedRatePerPackagePaise))
          : r.approvedRatePerPackage != null
            ? toPaiseOptional(r.approvedRatePerPackage) ?? line.wholesaleRatePerPackagePaise
            : line.wholesaleRatePerPackagePaise;

      if (appRatePaise < 0) {
        throw new ErpError(400, 'INVALID_APPROVED_RATE', 'Approved wholesale rate cannot be negative');
      }

      line.resolutionAction = r.resolutionAction;
      line.approvedPackages = appPkgs;
      line.approvedFreePackages = appFreePkgs;
      line.approvedRatePerPackagePaise = appRatePaise;
      line.updateProductMasterMrp = Boolean(r.updateProductMasterMrp);
      line.resolutionNote = r.resolutionNote?.trim() || adminResolutionNotes?.trim();
      line.resolvedBy = resolvedBy;
      line.resolvedAt = now;
    }

    inv.reviewStatus = 'RESOLVED_READY_TO_POST';
    inv.adminResolutionNotes = adminResolutionNotes?.trim() || inv.adminResolutionNotes;
    inv.reviewedBy = resolvedBy;
    inv.reviewedAt = now;
    await inv.save({ session });

    await logAudit({
      tenantId,
      action: 'SUPPLIER_INVOICE_DISCREPANCIES_RESOLVED',
      userId: resolvedBy,
      collection: 'supplierpurchaseinvoices',
      documentId: inv._id,
      before,
      after: inv.toObject(),
      reason: inv.adminResolutionNotes,
      session,
    });

    return inv;
  });
}

/**
 * Authorized Admin posts an approved/resolved Supplier Invoice into GoodsReceipt + sellable Batch + StockMovement IN.
 * Updates PO received quantities (never ordered quantities or agreed pricing) and keeps partial POs open.
 */
export async function postSupplierInvoiceGrn(params: {
  tenantId?: string;
  invoiceId: string;
  notes?: string;
  postedBy: string;
  isFinancialUser: boolean;
}) {
  const { tenantId = 'shop', invoiceId, notes, postedBy, isFinancialUser } = params;

  return withTransaction(async (session) => {
    const inv: any = await SupplierPurchaseInvoice.findById(invoiceId).session(session);
    if (!inv) throw new ErpError(404, 'SUPPLIER_INVOICE_NOT_FOUND', 'Supplier invoice not found');

    if (inv.goodsReceiptId || inv.reviewStatus === 'GRN_POSTED') {
      throw new ErpError(
        409,
        'DUPLICATE_GRN_POSTING',
        `GRN ${inv.grnNumber || ''} has already been posted for invoice ${inv.invoiceNumber}.`
      );
    }
    if (inv.reviewStatus === 'REJECTED') {
      throw new ErpError(409, 'CANNOT_POST_REJECTED_INVOICE', 'Rejected supplier invoice cannot be posted to inventory');
    }

    const hasFinancialOrQtyDiscrepancy = inv.reconciliationStatus === 'Discrepancy' || inv.discrepancyCount > 0;
    if (hasFinancialOrQtyDiscrepancy) {
      if (!isFinancialUser) {
        throw new ErpError(
          403,
          'FINANCIAL_ADMIN_APPROVAL_REQUIRED',
          'Invoices with price, GST, MRP, excess quantity, or unexpected product discrepancies require authorized financial Admin resolution before GRN posting.'
        );
      }
      if (inv.reviewStatus !== 'RESOLVED_READY_TO_POST') {
        throw new ErpError(
          409,
          'DISCREPANCY_RESOLUTION_REQUIRED',
          'All discrepancies on this supplier invoice must be formally resolved before GRN posting.'
        );
      }
    }

    const po: any = await PurchaseOrder.findById(inv.purchaseOrderId).session(session);
    if (!po) throw new ErpError(404, 'PO_NOT_FOUND', 'Linked Purchase Order not found');
    const canonicalPoStatus = normalizePoStatus(po.status);
    if (canonicalPoStatus === 'CANCELLED') {
      throw new ErpError(409, 'PO_CANCELLED', `Cannot post Goods Receipt for cancelled Purchase Order ${po.poNumber}.`);
    }
    if (!['APPROVED', 'ORDERED', 'DISPATCHED', 'PARTIALLY_RECEIVED'].includes(canonicalPoStatus)) {
      throw new ErpError(
        409,
        'PO_NOT_RECEIVABLE',
        `Purchase Order ${po.poNumber} in status ${canonicalPoStatus} cannot accept Goods Receipt posting.`
      );
    }

    const grId = new mongoose.Types.ObjectId();
    const receiptNumber = await nextSequenceNumber('GR', { tenantId, dateScope: 'day', session });
    const ownershipType: 'owned' | 'consignment' = po.purchaseType === 'consignment' ? 'consignment' : 'owned';

    const grItems: any[] = [];
    const touchedProductIds = new Set<string>();
    let totalAcceptedPackages = 0;
    let totalGrnPayablePaise = 0;

    for (const line of inv.items || []) {
      if (line.resolutionAction === 'REJECT_LINE') continue;

      const acceptedPkgs = Number(line.approvedPackages ?? line.receivedPackages ?? 0);
      const freePkgs = Number(line.approvedFreePackages ?? line.freeQtyPackages ?? 0);
      const damagedPkgs = Number(line.damagedQtyPackages ?? 0);
      const rejectedPkgs = Number(line.rejectedQtyPackages ?? 0);
      if (acceptedPkgs < 0 || freePkgs < 0) {
        throw new ErpError(400, 'INVALID_QUANTITY', 'GRN accepted quantities cannot be negative');
      }

      const product: any = await Product.findById(line.productId).session(session);
      if (!product) throw new ErpError(404, 'PRODUCT_NOT_FOUND', `Product not found: ${line.productId}`);

      const factor =
        Number(line.baseUnitsPerPackage) ||
        computeBaseUnitsPerPackage({
          packageType: line.packageType || product.packageType,
          packSize: line.packSize ?? product.packSize,
          unit: line.measurementUnit || product.unit,
          baseStockUnit: product.baseStockUnit,
          unitConversions: product.unitConversions,
        });

      const acceptedBaseQty = roundQty(acceptedPkgs * factor);
      const freeBaseQty = roundQty(freePkgs * factor);
      const damagedBaseQty = roundQty(damagedPkgs * factor);
      const rejectedBaseQty = roundQty(rejectedPkgs * factor);
      const totalSellableBaseQty = roundQty(acceptedBaseQty + freeBaseQty);

      const approvedPkgRatePaise = Number(line.approvedRatePerPackagePaise ?? line.wholesaleRatePerPackagePaise ?? 0);
      const proRataDisc =
        Number(line.receivedPackages || 0) > 0 && Number(line.discountAmountPaise || 0) > 0 && line.discountPercent === 0
          ? Math.round((Number(line.discountAmountPaise) * acceptedPkgs) / Number(line.receivedPackages))
          : 0;

      const linePricing = computePurchaseLineCostPaise({
        ratePaise: approvedPkgRatePaise,
        billedQty: acceptedPkgs,
        freeQty: freePkgs,
        discountPercent: Number(line.discountPercent || 0),
        discountAmountPaise: proRataDisc,
        gstPercent: Number(line.gstPercent || 0),
        rateTaxBasis: line.taxBasis === 'inclusive' ? 'inclusive' : 'exclusive',
      });

      const unitBaseCostPaise =
        totalSellableBaseQty > 0 && linePricing.totalPayablePaise > 0
          ? Math.round(linePricing.totalPayablePaise / totalSellableBaseQty)
          : 0;

      const batchMrpPaise = line.printedMrpPerPackagePaise ?? product.mrpPaise ?? undefined;

      // Optional explicit opt-in ONLY by authorized financial Admin to sync printed MRP if lower/higher and valid
      if (line.updateProductMasterMrp && isFinancialUser && batchMrpPaise && batchMrpPaise > 0) {
        const sellingPaise = product.approvedSellingRatePaise ?? 0;
        if (sellingPaise > 0 && batchMrpPaise < sellingPaise) {
          throw new ErpError(
            409,
            'MRP_BELOW_SELLING_RATE',
            `Cannot auto-update Product "${product.name}" MRP below approved selling rate.`
          );
        }
        product.mrpPaise = batchMrpPaise;
        product.mrp = fromPaise(batchMrpPaise);
        await product.save({ session });
      }

      let createdBatchId: mongoose.Types.ObjectId | undefined;
      if (totalSellableBaseQty > 0) {
        const { batch } = await receiveStockIntoBatch({
          tenantId,
          productId: product._id,
          supplierId: inv.supplierId,
          purchaseOrderId: po._id,
          companyDealId: po.companyDealId,
          ownershipType,
          batchNumber: line.batchNumber,
          manufacturerBatchNumber: line.batchNumber,
          manufactureDate: line.manufactureDate,
          expiryDate: line.expiryDate,
          purchaseDate: inv.invoiceDate || new Date(),
          mrpPaise: batchMrpPaise,
          acceptedQtyBase: totalSellableBaseQty,
          freeQtyBase: freeBaseQty,
          damagedQtyBase: damagedBaseQty,
          rejectedQtyBase: rejectedBaseQty,
          purchaseRatePaise: unitBaseCostPaise,
          taxBasis: line.taxBasis === 'inclusive' ? 'inclusive' : 'exclusive',
          gstPercent: Number(line.gstPercent || 0),
          purchaseDiscountPercent: Number(line.discountPercent || 0),
          purchaseDiscountPaise: linePricing.discountPaise,
          gstPaise: linePricing.gstPaise,
          landedCostPaise: unitBaseCostPaise,
          goodsReceiptId: grId,
          referenceType: 'GoodsReceipt',
          referenceId: grId,
          reason: 'goods_receipt',
          createdBy: postedBy,
          notes: `Invoice ${inv.invoiceNumber} / PO ${po.poNumber} / GR ${receiptNumber}`,
          session,
        });
        createdBatchId = batch._id;
      }
      touchedProductIds.add(String(product._id));

      if (line.purchaseOrderItemId) {
        const poItem = (po.items || []).id(line.purchaseOrderItemId);
        if (poItem) {
          poItem.receivedPackages = roundQty(getPoItemReceivedPackages(poItem) + acceptedPkgs);
          poItem.receivedQty = roundQty(Number(poItem.receivedQty || 0) + acceptedPkgs);
          if (freePkgs > 0) poItem.receivedFreeQty = roundQty(Number(poItem.receivedFreeQty || 0) + freePkgs);
          if (damagedPkgs > 0) poItem.damagedQty = roundQty(Number(poItem.damagedQty || 0) + damagedPkgs);
          if (rejectedPkgs > 0) poItem.rejectedQty = roundQty(Number(poItem.rejectedQty || 0) + rejectedPkgs);
        }
      }

      line.lineStatus = 'Completed';
      totalAcceptedPackages = roundQty(totalAcceptedPackages + acceptedPkgs + freePkgs);
      totalGrnPayablePaise += linePricing.totalPayablePaise;

      grItems.push({
        purchaseItemId: line.purchaseOrderItemId,
        productId: product._id,
        productName: product.name,
        batchId: createdBatchId,
        ownershipType,
        acceptedQty: acceptedPkgs,
        freeAcceptedQty: freePkgs,
        acceptedPackages: acceptedPkgs,
        freeAcceptedPackages: freePkgs,
        acceptedBaseQty: totalSellableBaseQty,
        packageType: line.packageType,
        packSize: line.packSize,
        measurementUnit: line.measurementUnit,
        damagedQty: damagedPkgs,
        rejectedQty: rejectedPkgs,
        pendingQty: line.purchaseOrderItemId
          ? Math.max(0, roundQty(getPoItemOrderedPackages((po.items || []).id(line.purchaseOrderItemId)) - getPoItemReceivedPackages((po.items || []).id(line.purchaseOrderItemId))))
          : 0,
        unit: product.baseStockUnit,
        batchNumber: line.batchNumber,
        manufactureDate: line.manufactureDate,
        expiryDate: line.expiryDate,
        mrpPaise: batchMrpPaise,
        purchaseRatePaise: unitBaseCostPaise,
        purchaseRatePerPackagePaise: approvedPkgRatePaise,
        taxBasis: line.taxBasis === 'inclusive' ? 'inclusive' : 'exclusive',
        gstPercent: Number(line.gstPercent || 0),
        discountPercent: Number(line.discountPercent || 0),
        discountPaise: linePricing.discountPaise,
        hsnCode: line.hsnCode || undefined,
        unitCostPaise: unitBaseCostPaise,
        landedCostPaise: unitBaseCostPaise,
      });
    }

    if (grItems.length === 0) {
      throw new ErpError(400, 'NO_APPROVED_GRN_ITEMS', 'No approved items remain to post to GRN.');
    }

    const [goodsReceipt] = await GoodsReceipt.create(
      [
        {
          _id: grId,
          tenantId,
          purchaseOrderId: po._id,
          supplierPurchaseInvoiceId: inv._id,
          companyId: po.companyId,
          supplierId: po.supplierId,
          ownershipType,
          supplierInvoiceNumber: inv.invoiceNumber,
          supplierInvoiceDate: inv.invoiceDate,
          receiptNumber,
          receiptDate: new Date(),
          receivedBy: postedBy,
          items: grItems,
          totalAcceptedQty: totalAcceptedPackages,
          totalExpectedCostPaise: totalGrnPayablePaise,
          notes: notes?.trim() || `Posted from reviewed invoice ${inv.submissionNumber} (${inv.invoiceNumber})`,
        },
      ],
      { session }
    );

    inv.goodsReceiptId = goodsReceipt._id;
    inv.grnNumber = receiptNumber;
    inv.grnPostedBy = postedBy;
    inv.grnPostedAt = new Date();
    inv.reviewStatus = 'GRN_POSTED';
    inv.reconciliationStatus = 'Completed';
    await inv.save({ session });

    // Chronological GRN -> Product Master synchronization (never overwrites approved selling rates)
    for (const pid of touchedProductIds) {
      await recomputeProductProcurementSync({ productId: pid, session });
    }

    // Re-evaluate remaining unposted / unresolved invoices on this PO
    const remainingOpenInvoices = await SupplierPurchaseInvoice.countDocuments({
      purchaseOrderId: po._id,
      _id: { $ne: inv._id },
      reviewStatus: { $in: ['PENDING_REVIEW', 'DISCREPANCY_REVIEW', 'RESOLVED_READY_TO_POST'] },
    }).session(session);

    const remainingDiscrepancyInvoices = await SupplierPurchaseInvoice.countDocuments({
      purchaseOrderId: po._id,
      _id: { $ne: inv._id },
      reviewStatus: 'DISCREPANCY_REVIEW',
    }).session(session);

    const allPoItemsReceived = (po.items || []).every(
      (it: any) => getPoItemReceivedPackages(it) + 0.0001 >= getPoItemOrderedPackages(it)
    );

    const nextRecPaise = (po.totalReceivedAmountPaise ?? toPaiseOptional(po.totalReceivedAmount) ?? 0) + totalGrnPayablePaise;
    po.totalReceivedAmountPaise = nextRecPaise;
    po.totalReceivedAmount = fromPaise(nextRecPaise);
    po.confirmedPayablePaise = ownershipType === 'consignment' ? 0 : nextRecPaise;
    if (po.allocatedExpenseTotalPaise != null) {
      po.totalLandedCostPaise = nextRecPaise + Number(po.allocatedExpenseTotalPaise || 0);
    }
    po.receivedDate = new Date();
    if (!po.supplierInvoiceDate && inv.invoiceDate) po.supplierInvoiceDate = inv.invoiceDate;
    if (!po.supplierInvoiceNumber && inv.invoiceNumber) po.supplierInvoiceNumber = inv.invoiceNumber;
    if (!po.paymentDueDate && ownershipType === 'owned') {
      const supForTerms: any = await Supplier.findById(po.supplierId).session(session);
      const termsDays = po.paymentTermsDays ?? supForTerms?.paymentTermsDays ?? 0;
      po.paymentDueDate = computeDueDateFromAnchor(po.supplierInvoiceDate || po.receivedDate || po.orderDate, termsDays);
    }
    po.hasUnresolvedDiscrepancies = remainingDiscrepancyInvoices > 0;

    if (allPoItemsReceived && remainingOpenInvoices === 0) {
      po.status = 'RECEIVED';
      po.reconciliationStatus = 'Completed';
      po.logisticsStatus = 'grn_completed';
      po.grnCompletedAt = new Date();
    } else {
      po.status = 'PARTIALLY_RECEIVED';
      po.reconciliationStatus = remainingDiscrepancyInvoices > 0 ? 'Discrepancy' : 'Partially Received';
    }
    await recalculatePurchaseOrderPayableState(po, session);

    if (ownershipType === 'owned' && totalGrnPayablePaise > 0) {
      const supModelReady = Boolean((mongoose.models['SupplierPayment']?.find as any)?.mock || mongoose.connection.readyState === 1) && Boolean((GoodsReceipt.find as any)?.mock || mongoose.connection.readyState === 1);
      if (supModelReady) {
        await recalculateSupplierPayableState(po.supplierId, session);
      } else {
        await Supplier.findByIdAndUpdate(
          po.supplierId,
          { $inc: { outstandingPayablePaise: totalGrnPayablePaise } },
          { session }
        );
      }
    }

    await logAudit({
      tenantId,
      action: 'SUPPLIER_INVOICE_GRN_POSTED',
      userId: postedBy,
      collection: 'goodsreceipts',
      documentId: goodsReceipt._id,
      before: null,
      after: goodsReceipt.toObject(),
      session,
    });

    return {
      goodsReceipt,
      invoice: inv,
      purchaseOrder: po,
    };
  });
}

export async function rejectSupplierInvoice(params: {
  tenantId?: string;
  invoiceId: string;
  reason: string;
  rejectedBy: string;
}) {
  const { tenantId = 'shop', invoiceId, reason, rejectedBy } = params;
  if (!reason?.trim()) throw new ErpError(400, 'REASON_REQUIRED', 'Rejection reason is required');

  return withTransaction(async (session) => {
    const inv: any = await SupplierPurchaseInvoice.findById(invoiceId).session(session);
    if (!inv) throw new ErpError(404, 'SUPPLIER_INVOICE_NOT_FOUND', 'Supplier invoice not found');
    if (inv.reviewStatus === 'GRN_POSTED' || inv.goodsReceiptId) {
      throw new ErpError(409, 'ALREADY_POSTED_TO_GRN', 'Cannot reject an invoice already posted to GRN');
    }

    const before = inv.toObject();
    inv.reviewStatus = 'REJECTED';
    inv.rejectionReason = reason.trim();
    inv.reviewedBy = rejectedBy;
    inv.reviewedAt = new Date();
    await inv.save({ session });

    const remainingDiscrepancies = await SupplierPurchaseInvoice.countDocuments({
      purchaseOrderId: inv.purchaseOrderId,
      _id: { $ne: inv._id },
      reviewStatus: 'DISCREPANCY_REVIEW',
    }).session(session);

    const po: any = await PurchaseOrder.findById(inv.purchaseOrderId).session(session);
    if (po) {
      po.hasUnresolvedDiscrepancies = remainingDiscrepancies > 0;
      if (remainingDiscrepancies === 0 && po.reconciliationStatus === 'Discrepancy') {
        const anyReceived = (po.items || []).some((it: any) => getPoItemReceivedPackages(it) > 0);
        po.reconciliationStatus = anyReceived ? 'Partially Received' : 'Pending';
      }
      await po.save({ session });
    }

    await logAudit({
      tenantId,
      action: 'SUPPLIER_INVOICE_REJECTED',
      userId: rejectedBy,
      collection: 'supplierpurchaseinvoices',
      documentId: inv._id,
      before,
      after: inv.toObject(),
      reason: inv.rejectionReason,
      session,
    });

    return serializeSupplierPurchaseInvoice(inv, 'owner');
  });
}
