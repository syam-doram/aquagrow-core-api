/**
 * Field-level security and response serializer
 * ─────────────────────────────────────────────────────────────────────────────
 * Enforces role-based field redaction directly at the backend API layer.
 *
 * Non-financial roles (billing_staff, stock_staff, shop_manager, etc.) must NEVER receive:
 *  - purchaseRate / purchaseRatePaise / purchaseCost / unitCost / purchaseCostDetails
 *  - landedCost / landedCostPerUnit / landedCostPaise / allocatedCosts
 *  - supplierPricing / supplierId on batches / purchaseDiscountPercent / gstAmount on cost
 *  - profit / margin / grossProfitPaise / costSnapshotPaise / transportCharges
 *  - confidential farmer notes/documents unless permitted
 */
import { FINANCIAL_AUTHORIZED_ROLES } from '../constants/roles.js';
import { evaluateProductBillingReadiness } from './productReadiness.js';

export const FINANCIAL_ROLES = FINANCIAL_AUTHORIZED_ROLES;

export function isFinancialAuthorized(role?: string): boolean {
  if (!role) return false;
  return FINANCIAL_AUTHORIZED_ROLES.has(role);
}

function toPlainObject(input: any): Record<string, any> {
  if (!input) return input;
  return typeof input.toObject === 'function' ? input.toObject() : { ...input };
}

/** Strip cost/purchase/margin fields from Product docs for non-financial roles & compute review flags. */
export function serializeProduct(product: any, userRole?: string): any {
  if (!product) return null;
  const doc = toPlainObject(product);
  const readiness = evaluateProductBillingReadiness(doc);
  const financialAuthorized = isFinancialAuthorized(userRole);

  if (!financialAuthorized) {
    delete doc.purchaseRate;
    delete doc.purchaseRatePaise;
    delete doc.rateTaxBasis;
    delete doc.totalPurchaseCost;
    delete doc.totalPurchaseCostPaise;
    delete doc.landedCostPerUnit;
    delete doc.landedCostPerUnitPaise;
    delete doc.discountAmount;
    delete doc.discountAmountPaise;
    delete doc.discountPercentage;
    delete doc.gstAmount;
    delete doc.gstAmountPaise;
  }

  doc.billingEligible = readiness.billingEligible;
  doc.adminReviewFlags = financialAuthorized
    ? readiness.adminReviewFlags
    : readiness.adminReviewFlags.filter((f) => f !== 'MISSING_PURCHASE_RATE');
  doc.adminReviewRequired = doc.adminReviewFlags.length > 0;

  return doc;
}

export function serializeProducts(products: any[], userRole?: string): any[] {
  return products.map((p) => serializeProduct(p, userRole));
}

/** Strip unitCost / landedCost / supplierId from Batch docs for non-financial roles. */
export function serializeBatch(batch: any, userRole?: string): any {
  if (!batch) return null;
  const doc = toPlainObject(batch);

  if (!isFinancialAuthorized(userRole)) {
    delete doc.unitCost;
    delete doc.unitCostPaise;
    delete doc.purchaseRate;
    delete doc.purchaseRatePaise;
    delete doc.landedCost;
    delete doc.landedCostPaise;
    delete doc.gst;
    delete doc.gstPaise;
    delete doc.supplierId;
  }

  return doc;
}

export function serializeBatches(batches: any[], userRole?: string): any[] {
  return batches.map((b) => serializeBatch(b, userRole));
}

/** Strip purchase costing & attachment details from inward Receipts for non-financial roles. */
export function serializeReceipt(receipt: any, userRole?: string): any {
  if (!receipt) return null;
  const doc = toPlainObject(receipt);

  if (!isFinancialAuthorized(userRole)) {
    delete doc.purchaseCostDetails;
    delete doc.attachmentUrl;
  }

  return doc;
}

export function serializeReceipts(receipts: any[], userRole?: string): any[] {
  return receipts.map((r) => serializeReceipt(r, userRole));
}

/** Strip PO item costs & totals from GoodsReceipt responses for non-financial roles. */
export function serializeGoodsReceipt(gr: any, userRole?: string): any {
  if (!gr) return null;
  const doc = toPlainObject(gr);

  if (!isFinancialAuthorized(userRole)) {
    delete doc.totalExpectedCostPaise;
    if (Array.isArray(doc.items)) {
      doc.items = doc.items.map((item: any) => {
        const clean = { ...item };
        delete clean.unitCostPaise;
        delete clean.landedCostPaise;
        delete clean.purchaseRatePaise;
        return clean;
      });
    }
  }

  return doc;
}

/** Strip supplier pricing, discounts, GST and PO totals from PurchaseOrder docs for non-financial roles. */
export function serializePurchaseOrder(po: any, userRole?: string): any {
  if (!po) return null;
  const doc = toPlainObject(po);

  if (!isFinancialAuthorized(userRole)) {
    delete doc.totalExpectedAmount;
    delete doc.totalExpectedAmountPaise;
    delete doc.totalReceivedAmount;
    delete doc.totalReceivedAmountPaise;
    delete doc.paidAmount;
    delete doc.paidAmountPaise;
    delete doc.balancePaise;
    if (Array.isArray(doc.items)) {
      doc.items = doc.items.map((item: any) => {
        const i = { ...item };
        delete i.rate;
        delete i.ratePaise;
        delete i.discountPercent;
        delete i.discountAmountPaise;
        delete i.gstPercent;
        delete i.gstAmountPaise;
        delete i.taxAmountPaise;
        delete i.totalAmount;
        delete i.totalAmountPaise;
        return i;
      });
    }
  }

  return doc;
}

export function serializePurchaseOrders(pos: any[], userRole?: string): any[] {
  return pos.map((p) => serializePurchaseOrder(p, userRole));
}

/** Strip confidential supplier financial/tax fields for non-financial roles. */
export function serializeSupplier(supplier: any, userRole?: string): any {
  if (!supplier) return null;
  const doc = toPlainObject(supplier);

  if (!isFinancialAuthorized(userRole)) {
    delete doc.gstin;
    delete doc.notes;
    delete doc.email;
    delete doc.bankDetails;
    delete doc.creditLimitPaise;
    delete doc.outstandingPayablePaise;
  }

  return doc;
}

export function serializeSuppliers(suppliers: any[], userRole?: string): any[] {
  return suppliers.map((s) => serializeSupplier(s, userRole));
}

/**
 * Strip confidential profit margins and batch purchase cost snapshots from Invoice docs
 * when viewed by non-financial staff.
 */
export function serializeInvoice(invoice: any, userRole?: string): any {
  if (!invoice) return null;
  const doc = toPlainObject(invoice);

  if (!isFinancialAuthorized(userRole)) {
    delete doc.grossProfitPaise;
    delete doc.costOfGoodsPaise;
    delete doc.marginPercent;
    if (Array.isArray(doc.items)) {
      doc.items = doc.items.map((item: any) => {
        const clean = { ...item };
        delete clean.costSnapshotPaise;
        delete clean.unitCostPaise;
        delete clean.purchaseRatePaise;
        delete clean.landedCostPaise;
        delete clean.grossProfitPaise;
        if (Array.isArray(clean.batchAllocations)) {
          clean.batchAllocations = clean.batchAllocations.map((alloc: any) => {
            const safeAlloc = { ...alloc };
            delete safeAlloc.unitCostPaise;
            return safeAlloc;
          });
        }
        return clean;
      });
    }
  }

  return doc;
}

export function serializeInvoices(invoices: any[], userRole?: string): any[] {
  return invoices.map((inv) => serializeInvoice(inv, userRole));
}

/**
 * Serialize a ShopFarmer record; redacts confidential notes, email, and agreement documents
 * for unauthorized staff, and hides credit balances unless explicitly permitted.
 */
export function serializeShopFarmer(farmer: any, userRole?: string, allowCreditView = false): any {
  if (!farmer) return null;
  const doc = toPlainObject(farmer);

  // Strict confidentiality: agreement documents and private notes are restricted to authorized Admins only
  const canSeeExtendedProfile =
    isFinancialAuthorized(userRole) ||
    ['sales_admin', 'operations_admin'].includes(userRole || '');

  if (!canSeeExtendedProfile) {
    delete doc.notes;
    delete doc.email;
    delete doc.agreementDocs;
    if (doc.creditApproval) {
      doc.creditApproval = {
        status: doc.creditApproval.status,
        approvedLimitPaise: doc.creditApproval.approvedLimitPaise,
      };
    }
    if (!allowCreditView) {
      delete doc.totalCredit;
      delete doc.totalCreditPaise;
      delete doc.creditLimit;
      delete doc.creditLimitPaise;
      delete doc.creditStatus;
      delete doc.creditApproval;
    }
  }

  return doc;
}

export function serializeShopFarmers(farmers: any[], userRole?: string, allowCreditView = false): any[] {
  return farmers.map((f) => serializeShopFarmer(f, userRole, allowCreditView));
}
