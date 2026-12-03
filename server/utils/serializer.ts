/**
 * Field-level security and response serializer
 * ─────────────────────────────────────────────────────────────────────────────
 * Enforces role-based field redaction directly at the backend API layer.
 *
 * Rules:
 * Non-financial roles (billing_staff, stock_staff, shop_manager, etc.) must NEVER receive:
 *  - purchaseRate / purchaseCost / unitCost / purchaseCostDetails
 *  - landedCost / landedCostPerUnit / allocatedCosts
 *  - supplierPricing / supplierId / purchaseDiscountPercent
 *  - profit / margin / transportCharges
 *  - confidential farmer notes/documents/credit summaries unless permitted
 */
import { FINANCIAL_AUTHORIZED_ROLES } from '../constants/roles.js';

export const FINANCIAL_ROLES = FINANCIAL_AUTHORIZED_ROLES;

export function isFinancialAuthorized(role?: string): boolean {
  if (!role) return false;
  return FINANCIAL_AUTHORIZED_ROLES.has(role);
}

/**
 * Serializes a Product document or plain object according to the user's role.
 */
export function serializeProduct(product: any, userRole?: string): any {
  if (!product) return null;
  const doc = typeof product.toObject === 'function' ? product.toObject() : { ...product };

  if (!isFinancialAuthorized(userRole)) {
    delete doc.purchaseRate;
    delete doc.rateTaxBasis;
    delete doc.totalPurchaseCost;
    delete doc.landedCostPerUnit;
    delete doc.discountAmount;
    delete doc.discountPercentage;
    delete doc.gstAmount;
  }

  return doc;
}

export function serializeProducts(products: any[], userRole?: string): any[] {
  return products.map(p => serializeProduct(p, userRole));
}

/**
 * Serializes a Batch document according to the user's role.
 */
export function serializeBatch(batch: any, userRole?: string): any {
  if (!batch) return null;
  const doc = typeof batch.toObject === 'function' ? batch.toObject() : { ...batch };

  if (!isFinancialAuthorized(userRole)) {
    delete doc.unitCost;
    delete doc.purchaseRate;
    delete doc.landedCost;
    delete doc.gst;
    delete doc.supplierId;
  }

  return doc;
}

export function serializeBatches(batches: any[], userRole?: string): any[] {
  return batches.map(b => serializeBatch(b, userRole));
}

/**
 * Serializes a Stock Receipt according to the user's role.
 * Hides owner purchase costing & financial breakdown from non-financial users.
 */
export function serializeReceipt(receipt: any, userRole?: string): any {
  if (!receipt) return null;
  const doc = typeof receipt.toObject === 'function' ? receipt.toObject() : { ...receipt };

  if (!isFinancialAuthorized(userRole)) {
    delete doc.purchaseCostDetails;
    delete doc.attachmentUrl;
  }

  return doc;
}

export function serializeReceipts(receipts: any[], userRole?: string): any[] {
  return receipts.map(r => serializeReceipt(r, userRole));
}

/**
 * Serializes a Purchase Order according to the user's role.
 */
export function serializePurchaseOrder(po: any, userRole?: string): any {
  if (!po) return null;
  const doc = typeof po.toObject === 'function' ? po.toObject() : { ...po };

  if (!isFinancialAuthorized(userRole)) {
    delete doc.totalExpectedAmount;
    delete doc.totalReceivedAmount;
    if (Array.isArray(doc.items)) {
      doc.items = doc.items.map((item: any) => {
        const i = { ...item };
        delete i.rate;
        delete i.discountPercent;
        delete i.gstPercent;
        delete i.totalAmount;
        return i;
      });
    }
  }

  return doc;
}

export function serializePurchaseOrders(pos: any[], userRole?: string): any[] {
  return pos.map(p => serializePurchaseOrder(p, userRole));
}

/**
 * Serializes a Supplier record for non-financial roles (strips GSTIN/notes/email).
 */
export function serializeSupplier(supplier: any, userRole?: string): any {
  if (!supplier) return null;
  const doc = typeof supplier.toObject === 'function' ? supplier.toObject() : { ...supplier };

  if (!isFinancialAuthorized(userRole)) {
    delete doc.gstin;
    delete doc.notes;
    delete doc.email;
  }

  return doc;
}

export function serializeSuppliers(suppliers: any[], userRole?: string): any[] {
  return suppliers.map(s => serializeSupplier(s, userRole));
}

/**
 * Serializes a ShopFarmer record; redacts confidential notes/email and optional totalCredit
 * for roles that do not have credit/admin access.
 */
export function serializeShopFarmer(farmer: any, userRole?: string, allowCreditView = false): any {
  if (!farmer) return null;
  const doc = typeof farmer.toObject === 'function' ? farmer.toObject() : { ...farmer };

  if (!isFinancialAuthorized(userRole) && !['shop_manager', 'sales_admin', 'operations_admin'].includes(userRole || '')) {
    delete doc.notes;
    delete doc.email;
    if (!allowCreditView) {
      delete doc.totalCredit;
    }
  }

  return doc;
}

export function serializeShopFarmers(farmers: any[], userRole?: string, allowCreditView = false): any[] {
  return farmers.map(f => serializeShopFarmer(f, userRole, allowCreditView));
}
