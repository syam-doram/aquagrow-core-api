# KAKATIYA AQUA NEEDS — Phase 4B API Contract & Workflow Specification

**Branch Scope (Staging Only):**
- Backend (`aquagrow-core-api`): `feat/shop-erp-phase4b`
- Admin Portal (`aquagrow-admin`): `feat/shop-erp-phase4b`
- Staff Portal (`aquagrow-staff`): `feat/shop-erp-phase4b`
- Database: `aquagrow_staging` (`aquagrow_staging_user`)

---

## 1. Product Master Catalog (`POST /api/products`, `PUT /api/products/:id`)

Allows Admin to create master product records without mandatory purchase cost, MRP, batch number, expiry date, or opening stock. Initial `stockQuantity` is always `0` and never creates inventory on master creation.

- **Auth:** `authenticate`, `requireAnyAdmin`, `requirePermission('products:create' | 'products:edit')`
- **Fields added / updated (`server/db.ts`, `server/routes/products.ts`):**
  - `companyId` / `brandId` (`CompanyMaster` ObjectId) and/or `company` (auto-resolved from `CompanyMaster` if `companyId`/`brandId` supplied)
  - `category`: `Feed | Medicine | Mineral | Minerals | Probiotic | Disinfectant | Chemical | Equipment | IoT | Packaging | Other`
  - `name` (required), `code` (optional uppercase SKU — auto-generated if omitted)
  - `packageType`: `Bag | Bottle | Packet | Box | Can | Piece` (validated against `PACKAGE_TYPES`)
  - `packSize`: positive number (e.g. `25`)
  - `unit`: measurement unit (`kg`, `g`, `L`, `ml`, `pcs`, etc.)
  - `baseStockUnit`: stock accounting unit (defaults to `unit` or package unit if omitted)
  - `allowLooseSale`: boolean (`false` by default)
  - Optional at catalog creation: `purchaseRate`, `mrp`, `hsnCode`, `gstRate`, `approvedSellingRate`, `batchTracking`, `expiryTracking`
- **Computed Serializer Output (`serializeProduct`):**
  - `packageType`, `baseUnitsPerPackage` (e.g. `25` for 25 kg Bag with `baseStockUnit: 'kg'`, `0.5` for 500 ml Bottle with `baseStockUnit: 'L'`)
  - Non-financial roles never receive `purchaseRate`, `purchaseRatePaise`, `landedCostPerUnit`, `landedCostPerUnitPaise`, `grossProfitPaise`, `profitMarginPercent`, `markupPercent`.

---

## 2. Wholesale Purchase Order (`POST /api/purchase-orders`)

Creates wholesale Purchase Orders in package quantities and agreed wholesale rate per package.

- **Auth:** `authenticate`, `requireAnyAdmin`, `requirePermission('purchases:create')`
- **Request Body Additions (`server/models/purchaseOrder.ts`, `server/services/procurementService.ts`):**
  - `supplierId` (active registered `Supplier`), `orderDate`, `expectedDeliveryDate`, `companyId`
  - `items[]`:
    - `productId`, `companyId`, `category`, `packageType`, `packSize`, `measurementUnit`
    - `orderedPackages` (positive number; defaults `orderedQty = orderedPackages`)
    - `freeQty` (packages, default `0`)
    - `ratePerPackage` / `ratePerPackagePaise` (wholesale agreed rate per package)
    - `gstPercent`, `taxBasis` (`exclusive` | `inclusive`), `discountPercent`, `discountAmount`
- **Status Flow Preserved:** `DRAFT -> APPROVED -> ORDERED -> DISPATCHED -> PARTIALLY_RECEIVED -> RECEIVED -> CLOSED`
- **Closure Guard:** `POST /api/purchase-orders/:id/close` rejects premature closure (`409 PO_RECONCILIATION_INCOMPLETE` or `409 PO_PENDING_QTY_REMAINING`) if linked `SupplierPurchaseInvoice` submissions are unposted/unresolved or ordered packages remain pending (unless authorized close-short resolution provided).

---

## 3. Stock Inward Cascading Endpoints (`/api/shop/stock-inward/*`)

### 3.1 `GET /api/shop/stock-inward/bootstrap`
- **Auth:** `authenticate`, `requirePermission('purchases:view')`
- **Returns:** `{ suppliers, companies, products }`
  - Only active Admin Suppliers, active `CompanyMaster` brands/manufacturers, and active Product Master items serialized with `serializeProducts(..., req.user?.role)` (redacting confidential wholesale prices & margins for non-financial roles).

### 3.2 `GET /api/shop/stock-inward/pending-pos?supplierId=<id>`
- **Auth:** `authenticate`, `requirePermission('purchases:view')`
- **Returns:** Confirmed/pending POs (`APPROVED`, `ORDERED`, `DISPATCHED`, `PARTIALLY_RECEIVED`) filtered by `supplierId`.
- **Line Fields:** `productId`, `productCode`, `productName`, `brandName`, `category`, `packageType`, `packSize`, `measurementUnit`, `baseStockUnit`, `baseUnitsPerPackage`, `orderedPackages`, `receivedPackages`, `inReviewPackages`, `pendingPackages`, `mrp`, `hsnCode`, `gstPercent`, `taxBasis`.
- **Confidentiality:** Wholesale PO rates (`ratePerPackagePaise`, `totalExpectedAmountPaise`, etc.) are redacted via `serializePurchaseOrder` for non-financial roles.

### 3.3 `POST /api/shop/stock-inward/invoices`
Submits a multi-product, multi-batch Supplier Invoice **FOR REVIEW** (zero `Product.stockQuantity` increase and zero `Batch` creation on submission; original PO is never modified).

- **Auth:** `authenticate`, `requirePermission('purchases:receive')`
- **Duplicate Prevention:** Enforces unique `(supplierId, normalizedInvoiceNumber)` across active/posted submissions (`409 DUPLICATE_SUPPLIER_INVOICE`). Also supports `Idempotency-Key`.
- **Request Body:**
  ```json
  {
    "supplierId": "<ObjectId>",
    "purchaseOrderId": "<ObjectId>",
    "invoiceNumber": "INV-1042",
    "invoiceDate": "2026-12-05",
    "receivedDate": "2026-12-05",
    "attachmentUrl": "https://...",
    "attachmentName": "inv-1042.pdf",
    "invoiceNotes": "Optional delivery note",
    "items": [
      {
        "productId": "<ObjectId>",
        "receivedPackages": 6,
        "freeQtyPackages": 0,
        "damagedQtyPackages": 0,
        "rejectedQtyPackages": 0,
        "batchNumber": "B-01",
        "manufactureDate": "2026-10-01",
        "expiryDate": "2027-09-30",
        "printedMrpPerPackage": 1600,
        "wholesaleRatePerPackage": 1200,
        "hsnCode": "230990",
        "gstPercent": 5,
        "taxBasis": "exclusive",
        "discountPercent": 0,
        "discountAmount": 0,
        "remarks": "Batch 1 clean"
      }
    ]
  }
  ```
- **Reconciliation Engine Output (`SupplierPurchaseInvoice`):**
  - Computes cumulative received packages per PO line (including multi-batch lines & prior open/posted invoices on the same PO).
  - Detects discrepancies (`EXCESS_RECEIPT`, `UNEXPECTED_PRODUCT`, `RATE_MISMATCH`, `GST_MISMATCH`, `DISCOUNT_MISMATCH`, `MRP_MISMATCH`, `HSN_MISMATCH`, `DAMAGED_OR_REJECTED`).
  - Sets per-line `lineStatus` & invoice `reconciliationStatus` in `Pending | Partially Received | Matched | Discrepancy | Completed`.
  - Sets `reviewStatus`: `'PENDING_REVIEW'` (no discrepancies) or `'DISCREPANCY_REVIEW'` (any discrepancy detected).

### 3.4 `GET /api/shop/stock-inward/invoices` & `GET /api/shop/stock-inward/invoices/:id`
- **Auth:** `authenticate`, `requirePermission('purchases:view')`
- **Confidentiality:** Non-financial roles receive quantity reconciliation & discrepancy flags (`hasRateMismatch`, `hasGstMismatch`, `discrepancyFlags`, `lineStatus`, `reconciliationStatus`) with rupee rate/variance fields stripped via `serializeSupplierPurchaseInvoice`. Authorized financial Admin roles receive complete financial variances.

### 3.5 `POST /api/shop/stock-inward/invoices/:id/resolve`
- **Auth:** `authenticate`, `requireAnyAdmin`, `requireFinancialAccess`, `requirePermission('purchases:rates:view')`
- **Body:** `{ resolutions: [{ lineId, resolutionAction, approvedPackages, approvedFreePackages, approvedRatePerPackage, updateProductMasterMrp, resolutionNote }], adminResolutionNotes }`
- **Actions:** `ACCEPT_AS_BILLED | ACCEPT_UP_TO_PO | RETURN_EXCESS | CREDIT_NOTE_PENDING | ADD_TO_GRN | REJECT_LINE`
- **Behavior:** Records documented Admin resolution on the invoice without modifying original PO `orderedPackages` or `agreedRatePerPackage`. Moves `reviewStatus` to `'RESOLVED_READY_TO_POST'`.

### 3.6 `POST /api/shop/stock-inward/invoices/:id/post-grn`
- **Auth:** `authenticate`, `requireAnyAdmin`, `requirePermission('purchases:receive')` (additionally enforces `requireFinancialAccess` when discrepancies exist).
- **Behavior (Atomic MongoDB Transaction):**
  - Blocks duplicate GRN posting (`409 DUPLICATE_GRN_POSTING`).
  - Blocks posting unresolved discrepancies (`409 DISCREPANCY_RESOLUTION_REQUIRED`).
  - Creates `GoodsReceipt`, creates sellable `Batch` docs (converting approved packages + free packages into base stock units via `baseUnitsPerPackage`), writes `StockMovement` IN entries, increments `Product.stockQuantity`, and increments `Supplier.outstandingPayablePaise` (for `owned` POs).
  - Updates PO `receivedPackages` / `receivedQty`. Keeps PO in `'PARTIALLY_RECEIVED'` if remaining packages stay open; transitions to `'RECEIVED'` / `reconciliationStatus: 'Completed'` only when all ordered packages and invoices are resolved/fulfilled.

### 3.7 `POST /api/shop/stock-inward/invoices/:id/reject`
- **Auth:** `authenticate`, `requireAnyAdmin`, `requirePermission('purchases:receive')`
- **Body:** `{ reason }` — transitions unposted invoice to `'REJECTED'` with zero inventory impact.

---

## 4. Admin Wholesale Purchase Analysis (`GET /api/shop/reports/wholesale-analysis`)

- **Auth (Financial Confidential):** `authenticate`, `requireAnyAdmin`, `requireFinancialAccess`, `requirePermission('purchases:rates:view', 'finance:profit:view')`
- **Query Params:** `from`, `to`, `supplierId`, `companyId`, `category`, `reconciliationStatus`, `q`, `page`, `limit`, `paginate`
- **Response:**
  - `summary`: `{ totalPOs, totalLines, totalOrderedPackages, totalReceivedPackages, totalPendingPackages, totalDiscrepancyLines, totalAgreedPoValuePaise, totalActualInvoiceValuePaise, totalReconciliationDiffPaise, totalPoFreightExpensesPaise, totalProjectedGrossProfitPaise, weightedAvgMarginPercent }`
  - `items[]`: `{ poNumber, poDate, supplierName, companyName, category, productCode, productName, packageType, packSize, orderedPackages, actualReceivedPackages, inReviewPackages, pendingPackages, agreedRatePerPackagePaise, actualRatePerPackagePaise, rateVariancePerPackagePaise, expectedOrderLineTotalPaise, actualInvoiceTotalPaise, reconciliationDifferencePaise, reconciliationStatus, batches, nearestExpiryDate, landedCostPerUnitPaise, landedCostPerPackagePaise, mrpPaise, approvedSellingRatePaise, grossProfitPerUnitPaise, projectedGrossProfitPaise, grossMarginPercent, markupPercent, discrepancyFlags }`

---

## 5. Additive Index Migration Plan (`server/scripts/migrate-phase4b-indexes.mjs`)

- **Dry-Run Executed Only (`--dry-run`); Execution Deferred Until Owner Approval:**
  1. `supplierpurchaseinvoices.supplierId_1_normalizedInvoiceNumber_1` (`unique: true`, partial index on active/posted statuses)
  2. `supplierpurchaseinvoices.purchaseOrderId_1_createdAt_-1`
  3. `supplierpurchaseinvoices.reviewStatus_1_createdAt_-1`
  4. `purchaseorders.supplierId_1_status_1_orderDate_-1`
