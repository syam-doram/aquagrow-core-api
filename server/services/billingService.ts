import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { Invoice, Payment, LedgerEntry, Product } from '../db.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { ShopCulture } from '../models/culture.js';
import { SaleReturn } from '../models/saleReturn.js';
import { DiscountApprovalRequest } from '../models/discountApprovalRequest.js';
import {
  computeLinePricingPaise,
  divideBigIntHalfAway,
  fromPaise,
  toPaise,
  toPaiseOptional,
} from '../utils/money.js';
import { evaluateProductBillingReadiness } from '../utils/productReadiness.js';
import { computeBaseUnitsPerPackage, isPackageContainerUnit } from '../utils/packageConversion.js';
import { isFinancialAuthorized, serializeCompanyMaster, serializeInvoice } from '../utils/serializer.js';
import { withTransaction } from '../utils/transaction.js';
import { logAudit } from '../utils/auditLog.js';
import { deductStockFEFO, restoreStockToBatches } from './inventoryService.js';
import {
  BillingLineDiscountInput,
  OverallBillDiscountInput,
  calculateBillingTotalsAndDiscounts,
  computeAccountingInvoiceProfit,
  computeAllocationsCostExclGst,
  computeDraftFingerprint,
  computeReceiptDisplaySummary,
} from './billingPricingEngine.js';
import {
  evaluateDiscountGovernance,
  getEffectiveDiscountSettings,
  resolveCallerDiscountLimits,
} from './discountService.js';
import {
  getFarmerOutstandingPaise,
  requireShopFarmer,
  validateFarmerCreditEligibility,
} from './farmerCreditService.js';
import { nextSequenceNumber, getIstDateKey } from './sequenceService.js';
import { ErpError } from './erpErrors.js';
import { postFinancialTransaction } from './cashBankService.js';

export interface PaymentAllocationSlice {
  method: 'Cash' | 'UPI' | 'Bank';
  amountPaise: number;
  amount: number;
  financialAccountId?: string;
  transactionId?: string;
  notes?: string;
}

export interface NormalizedPaymentResult {
  paidAmountPaise: number;
  creditAmountPaise: number;
  paymentMode: 'Cash' | 'UPI' | 'Bank' | 'Credit' | 'Mixed';
  allocations: PaymentAllocationSlice[];
}

/**
 * Normalizes Cash, UPI, Bank, Credit, and Mixed split payment payloads using integer paise.
 */
export function normalizeSalePaymentInput(paymentInput: any, totalAmountPaise: number): NormalizedPaymentResult {
  if (!paymentInput || totalAmountPaise === 0) {
    return {
      paidAmountPaise: 0,
      creditAmountPaise: totalAmountPaise,
      paymentMode: 'Credit',
      allocations: [],
    };
  }

  const allocations: PaymentAllocationSlice[] = [];
  if (Array.isArray(paymentInput.allocations) && paymentInput.allocations.length > 0) {
    for (const rawSlice of paymentInput.allocations) {
      const mode = rawSlice?.method;
      if (!['Cash', 'UPI', 'Bank'].includes(mode)) {
        throw new ErpError(400, 'INVALID_PAYMENT_METHOD', `Split allocation method must be Cash, UPI, or Bank (got ${mode})`);
      }
      const amtPaise =
        rawSlice.amountPaise != null
          ? Math.round(Number(rawSlice.amountPaise))
          : toPaise(rawSlice.amount ?? 0);
      if (!Number.isSafeInteger(amtPaise) || amtPaise <= 0) {
        throw new ErpError(400, 'INVALID_PAYMENT_AMOUNT', 'Each payment allocation amount must be positive.');
      }
      allocations.push({
        method: mode,
        amountPaise: amtPaise,
        amount: fromPaise(amtPaise),
        ...(rawSlice.financialAccountId ? { financialAccountId: String(rawSlice.financialAccountId).trim() } : {}),
        transactionId: rawSlice.transactionId ? String(rawSlice.transactionId).trim() : undefined,
        notes: rawSlice.notes ? String(rawSlice.notes).trim() : undefined,
      });
    }
  } else {
    const cashPaise = paymentInput.cashAmountPaise != null
      ? Math.round(Number(paymentInput.cashAmountPaise))
      : toPaiseOptional(paymentInput.cashAmount) ?? 0;
    const upiPaise = paymentInput.upiAmountPaise != null
      ? Math.round(Number(paymentInput.upiAmountPaise))
      : toPaiseOptional(paymentInput.upiAmount) ?? 0;
    const bankPaise = paymentInput.bankAmountPaise != null
      ? Math.round(Number(paymentInput.bankAmountPaise))
      : toPaiseOptional(paymentInput.bankAmount) ?? 0;

    if (cashPaise > 0) allocations.push({ method: 'Cash', amountPaise: cashPaise, amount: fromPaise(cashPaise) });
    if (upiPaise > 0) allocations.push({ method: 'UPI', amountPaise: upiPaise, amount: fromPaise(upiPaise) });
    if (bankPaise > 0) allocations.push({ method: 'Bank', amountPaise: bankPaise, amount: fromPaise(bankPaise) });

    if (allocations.length === 0) {
      const method = paymentInput.method || 'Cash';
      const hasExplicitAmount =
        paymentInput.amountPaise != null ||
        paymentInput.amount != null ||
        paymentInput.paidAmount != null;
      const paidPaise =
        method === 'Credit'
          ? 0
          : paymentInput.amountPaise != null
            ? Math.round(Number(paymentInput.amountPaise))
            : hasExplicitAmount
              ? toPaise(paymentInput.amount ?? paymentInput.paidAmount ?? 0)
              : ['Cash', 'UPI', 'Bank'].includes(method)
                ? totalAmountPaise
                : 0;
      if (paidPaise < 0) {
        throw new ErpError(400, 'INVALID_PAYMENT_AMOUNT', 'Payment amount cannot be negative.');
      }
      if (paidPaise > 0) {
        const effectiveMode = ['Cash', 'UPI', 'Bank'].includes(method) ? method : 'Cash';
        allocations.push({
          method: effectiveMode,
          amountPaise: paidPaise,
          amount: fromPaise(paidPaise),
          ...(paymentInput.financialAccountId ? { financialAccountId: String(paymentInput.financialAccountId).trim() } : {}),
          transactionId: paymentInput.details?.transactionId ? String(paymentInput.details.transactionId) : undefined,
        });
      }
    }
  }

  const paidAmountPaise = allocations.reduce((sum, s) => sum + s.amountPaise, 0);
  if (paidAmountPaise > totalAmountPaise) {
    throw new ErpError(
      400,
      'OVERPAYMENT_NOT_ALLOWED',
      `Paid amount (₹${fromPaise(paidAmountPaise)}) cannot exceed invoice total (₹${fromPaise(totalAmountPaise)}).`
    );
  }

  const creditAmountPaise = totalAmountPaise - paidAmountPaise;
  const distinctModes = [...new Set(allocations.map((s) => s.method))];
  let paymentMode: NormalizedPaymentResult['paymentMode'];
  if (paidAmountPaise === 0) {
    paymentMode = 'Credit';
  } else if (distinctModes.length > 1 || (creditAmountPaise > 0 && paidAmountPaise > 0)) {
    paymentMode = 'Mixed';
  } else {
    paymentMode = distinctModes[0];
  }

  return { paidAmountPaise, creditAmountPaise, paymentMode, allocations };
}

function hashSalePayload(input: {
  farmerId?: string;
  customerType?: string;
  billingMode?: string;
  cultureId?: string;
  items: any[];
  overallDiscount?: OverallBillDiscountInput;
  discountReason?: string;
  discountApprovalId?: string;
  payment?: any;
}): string {
  const canonical = JSON.stringify({
    farmerId: input.farmerId ? String(input.farmerId) : 'WALK_IN',
    customerType: input.customerType || 'shop_farmer',
    billingMode: input.billingMode || null,
    cultureId: input.cultureId ? String(input.cultureId) : null,
    items: (input.items || []).map((it) => ({
      productId: String(it.productId),
      batchId: it.batchId ? String(it.batchId) : null,
      unit: it.unit || null,
      quantity: Number(it.quantity),
      discountMode: it.discountMode || null,
      discountPercent: Number(it.discountPercent || 0),
      discountAmount: Number(it.discountAmount || 0),
      discountAmountPaise: Number(it.discountAmountPaise || 0),
    })),
    overallDiscount: input.overallDiscount || null,
    discountReason: input.discountReason || null,
    discountApprovalId: input.discountApprovalId || null,
    paymentAmount: input.payment?.amountPaise ?? input.payment?.amount ?? 0,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export interface CreateSaleInvoiceParams {
  tenantId?: string;
  customerType?: 'shop_farmer' | 'walk_in';
  customerCategory?: 'walk_in' | 'cash_customer' | 'shop_farmer';
  billingMode?: 'cash' | 'credit';
  strictCreditValidation?: boolean;
  whatsappOptIn?: boolean;
  farmerId?: string;
  walkInCustomer?: { name?: string; phoneNumber?: string; address?: string; village?: string; whatsappOptIn?: boolean };
  customerAcknowledgement?: { acknowledged?: boolean; reference?: string; acknowledgedBy?: string; notes?: string };
  cultureId?: string;
  pondId?: string;
  items: BillingLineDiscountInput[];
  overallDiscount?: OverallBillDiscountInput;
  discountReason?: string;
  discountApprovalId?: string;
  payment?: any;
  idempotencyKey?: string;
  canOverrideDiscount?: boolean;
  userRole?: string;
  createdBy: string;
}

export async function createSaleInvoice(params: CreateSaleInvoiceParams) {
  const {
    tenantId = 'shop',
    customerType,
    customerCategory,
    billingMode,
    strictCreditValidation = false,
    whatsappOptIn,
    farmerId,
    walkInCustomer,
    customerAcknowledgement,
    cultureId,
    pondId,
    items,
    overallDiscount,
    discountReason,
    discountApprovalId,
    payment,
    idempotencyKey,
    canOverrideDiscount = false,
    userRole,
    createdBy,
  } = params;

  const isFinancialAdmin = isFinancialAuthorized(userRole);
  const isWalkIn = customerType === 'walk_in' || (!farmerId && Boolean(walkInCustomer));
  const enforceStrictCredit = Boolean(strictCreditValidation || billingMode === 'credit');
  if ((!farmerId && !isWalkIn) || !Array.isArray(items) || items.length === 0) {
    throw new ErpError(400, 'INVALID_INVOICE_PAYLOAD', 'farmerId (or walk_in customerType) and non-empty items array are required.');
  }
  if (isWalkIn && cultureId) {
    throw new ErpError(400, 'WALKIN_CULTURE_INVALID', 'Walk-in cash invoices cannot be linked to a culture cycle.');
  }

  const resolvedBillingMode: 'cash' | 'credit' =
    billingMode === 'credit'
      ? 'credit'
      : billingMode === 'cash'
        ? 'cash'
        : enforceStrictCredit || payment?.method === 'Credit' || payment?.method === 'Mixed'
          ? 'credit'
          : 'cash';

  const cleanIdempotencyKey = idempotencyKey ? String(idempotencyKey).trim() : undefined;
  const payloadHash = hashSalePayload({
    farmerId: isWalkIn ? 'WALK_IN' : farmerId,
    customerType: isWalkIn ? 'walk_in' : 'shop_farmer',
    billingMode: resolvedBillingMode,
    cultureId,
    items,
    overallDiscount,
    discountReason,
    discountApprovalId,
    payment,
  });

  return withTransaction(async (session) => {
    if (cleanIdempotencyKey) {
      const existing: any = await Invoice.findOne({ idempotencyKey: cleanIdempotencyKey }).session(session);
      if (existing) {
        if (existing.payloadHash && existing.payloadHash !== payloadHash) {
          throw new ErpError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Idempotency key already used with a different invoice payload.'
          );
        }
        const populatedExisting = await Invoice.findById(existing._id)
          .populate('items.productId', 'name code hsnCode unit baseStockUnit usageInstructions')
          .session(session);
        const existingPayments = await Payment.find({ invoiceId: existing._id }).session(session);
        return { invoice: populatedExisting || existing, payments: existingPayments, _idempotent: true };
      }
    }

    // 1. Validate ShopFarmer for registered customers; walk-in requires zero farmer credit approval
    let registeredFarmer: any = null;
    if (!isWalkIn) {
      registeredFarmer = await requireShopFarmer(farmerId!, session);
    }

    // 2. Validate optional (or mandatory for strict credit mode) ShopCulture cycle; pondId always optional
    let linkedCulture: any = null;
    if (enforceStrictCredit && !cultureId && !isWalkIn) {
      throw new ErpError(
        422,
        'ACTIVE_CULTURE_REQUIRED',
        'An active culture cycle is required for Credit Billing (pond selection is optional).'
      );
    }
    if (cultureId) {
      if (!mongoose.Types.ObjectId.isValid(cultureId)) {
        throw new ErpError(400, 'INVALID_CULTURE_ID', 'Invalid cultureId.');
      }
      linkedCulture = await ShopCulture.findById(cultureId).session(session);
      if (!linkedCulture) {
        throw new ErpError(404, 'CULTURE_NOT_FOUND', 'Shop culture cycle not found.');
      }
      if (String(linkedCulture.farmerId) !== String(farmerId)) {
        throw new ErpError(400, 'CULTURE_FARMER_MISMATCH', 'Culture cycle does not belong to selected farmer.');
      }
      if (['closed', 'completed', 'cancelled'].includes(linkedCulture.status)) {
        throw new ErpError(409, 'CULTURE_CLOSED', `Culture cycle ${linkedCulture.cultureId} is ${linkedCulture.status}.`);
      }
    }

    const invoiceId = new mongoose.Types.ObjectId();
    const invoiceNumber = await nextSequenceNumber('INV', { tenantId, dateScope: 'day', session });

    const deductedEntries: Array<{
      prod: any;
      clientItem: BillingLineDiscountInput;
      qty: number;
      effBilledUnit: string;
      deduction: Awaited<ReturnType<typeof deductStockFEFO>>;
    }> = [];

    for (const clientItem of items) {
      const qty = Number(clientItem.quantity);
      if (!clientItem.productId || !Number.isFinite(qty) || qty <= 0) {
        throw new ErpError(400, 'INVALID_LINE_ITEM', 'Each item needs a valid productId and positive quantity.');
      }

      const preCheckProd: any = await Product.findById(clientItem.productId).session(session);
      if (!preCheckProd || !preCheckProd.isActive) {
        throw new ErpError(404, 'PRODUCT_NOT_FOUND', `Product not found or inactive: ${clientItem.productId}`);
      }
      const preBaseUnitsPerPkg = computeBaseUnitsPerPackage(preCheckProd);
      const reqUnit = clientItem.unit ? String(clientItem.unit).trim() : undefined;
      if (!preCheckProd.allowLooseSale) {
        if (!Number.isInteger(qty)) {
          throw new ErpError(
            422,
            'FRACTIONAL_QUANTITY_NOT_ALLOWED',
            `Product "${preCheckProd.name}" is sealed-pack only; fractional quantities require loose-sale approval.`
          );
        }
        const usesPackagePackaging = preCheckProd.pricingBasis === 'per_package' || Boolean(preCheckProd.packageType);
        if (reqUnit && usesPackagePackaging && !isPackageContainerUnit(reqUnit, preCheckProd.packageType)) {
          const sameSingleUnitAsPackage =
            reqUnit.toLowerCase() === String(preCheckProd.baseStockUnit || '').trim().toLowerCase() &&
            Math.abs(preBaseUnitsPerPkg - 1) < 1e-6;
          if (!sameSingleUnitAsPackage) {
            throw new ErpError(
              422,
              'LOOSE_SALE_NOT_ALLOWED',
              `Product "${preCheckProd.name}" is sealed-pack (${preCheckProd.packageType || 'Package'} of ${preCheckProd.packSize || 1} ${preCheckProd.unit || preCheckProd.baseStockUnit}); selling in "${reqUnit}" requires loose-sale approval.`
            );
          }
        }
      }
      const preReadiness = evaluateProductBillingReadiness(preCheckProd);
      if (!preReadiness.billingEligible) {
        throw new ErpError(
          422,
          preReadiness.primaryErrorCode || 'INVALID_PRODUCT_PRICING',
          preReadiness.primaryErrorMessage || `Product "${preCheckProd.name}" has incomplete or invalid pricing.`,
          {
            productId: String(preCheckProd._id),
            code: preCheckProd.code,
            billingErrors: preReadiness.billingErrors,
            adminReviewFlags: preReadiness.adminReviewFlags,
          }
        );
      }

      const effBilledUnit =
        reqUnit ||
        (preCheckProd.pricingBasis === 'per_package' || preCheckProd.packageType
          ? preCheckProd.packageType || preCheckProd.baseStockUnit
          : preCheckProd.baseStockUnit);

      const deduction = await deductStockFEFO({
        tenantId,
        productId: clientItem.productId,
        requestedQuantity: qty,
        requestedUnit: effBilledUnit,
        preferredBatchId: clientItem.batchId,
        referenceType: 'Invoice',
        referenceId: invoiceId,
        reason: 'sale_invoice',
        createdBy,
        notes: `Invoice ${invoiceNumber}`,
        session,
      });

      deductedEntries.push({
        prod: deduction.product,
        clientItem,
        qty,
        effBilledUnit,
        deduction,
      });
    }

    const summary = calculateBillingTotalsAndDiscounts({
      billingMode: resolvedBillingMode,
      items: deductedEntries.map((entry) => ({
        product: entry.prod,
        unit: entry.effBilledUnit,
        quantity: entry.qty,
        baseQuantity: entry.deduction.baseQuantity,
        discount: entry.clientItem,
      })),
      overallDiscount,
    });

    const lineCosts = summary.lines.map((sLine, idx) => {
      const entry = deductedEntries[idx];
      return computeAllocationsCostExclGst({
        allocations: entry.deduction.allocations,
        gstPercent: sLine.gstPercent,
        taxClassificationStatus: entry.prod.taxClassificationStatus,
        fallbackUnitCostPaise: entry.prod.landedCostPerUnitPaise ?? entry.prod.purchaseRatePaise ?? 0,
        totalBaseQuantity: entry.deduction.baseQuantity,
      });
    });

    const profitInfo = computeAccountingInvoiceProfit({ summary, lineCosts });

    const draftFingerprint = computeDraftFingerprint({
      billingMode: resolvedBillingMode,
      customerType: isWalkIn ? 'walk_in' : 'shop_farmer',
      farmerId: isWalkIn ? 'WALK_IN' : String(registeredFarmer?._id || farmerId || ''),
      lines: summary.lines,
      overallDiscountMode: summary.overallDiscountMode,
      overallDiscountValue: summary.overallDiscountValue,
      totalDiscountPaise: summary.discountTotalPaise,
    });

    let consumedApprovalDoc: any = null;
    let effectiveDiscountReason = discountReason ? String(discountReason).trim() : '';

    if (summary.discountTotalPaise > 0) {
      const settings = await getEffectiveDiscountSettings(tenantId);
      const limits = resolveCallerDiscountLimits(settings, createdBy);
      const governance = evaluateDiscountGovernance({
        summary,
        limits,
        profitInfo,
        discountReason: effectiveDiscountReason,
      });

      if (discountApprovalId) {
        if (!mongoose.Types.ObjectId.isValid(String(discountApprovalId))) {
          throw new ErpError(400, 'INVALID_APPROVAL_ID', 'Invalid discountApprovalId.');
        }
        const existingApproval: any = await DiscountApprovalRequest.findOne({
          _id: discountApprovalId,
          tenantId,
        }).session(session);
        if (!existingApproval) {
          throw new ErpError(404, 'DISCOUNT_APPROVAL_NOT_FOUND', 'Approved discount request not found.');
        }
        if (existingApproval.status === 'CONSUMED') {
          throw new ErpError(409, 'DISCOUNT_APPROVAL_ALREADY_USED', 'Discount approval request has already been used for another invoice.');
        }
        if (existingApproval.status !== 'APPROVED') {
          throw new ErpError(
            409,
            'DISCOUNT_APPROVAL_NOT_ACTIVE',
            `Discount request is ${existingApproval.status}. Admin approval is required before completing this sale.`
          );
        }
        if (existingApproval.draftFingerprint !== draftFingerprint) {
          throw new ErpError(
            409,
            'DISCOUNT_APPROVAL_MISMATCH',
            'Invoice items, quantities, or discounts changed after Admin approval. Submit a fresh approval request.'
          );
        }
        consumedApprovalDoc = await DiscountApprovalRequest.findOneAndUpdate(
          { _id: existingApproval._id, status: 'APPROVED', draftFingerprint },
          { $set: { status: 'CONSUMED', consumedAt: new Date(), consumedInvoiceId: invoiceId } },
          { new: true, session }
        );
        if (!consumedApprovalDoc) {
          throw new ErpError(409, 'DISCOUNT_APPROVAL_ALREADY_USED', 'Approval could not be consumed atomically.');
        }
        if (!effectiveDiscountReason && (existingApproval.discountReason || existingApproval.reason)) {
          effectiveDiscountReason = String(existingApproval.discountReason || existingApproval.reason).trim();
        }
      } else {
        if (limits.mandatoryDiscountReason && !effectiveDiscountReason) {
          throw new ErpError(
            400,
            'DISCOUNT_REASON_REQUIRED',
            'A discount reason is mandatory whenever an additional discount is applied.'
          );
        }
        if (governance.requiresFinancialAdminApproval && !isFinancialAdmin) {
          throw new ErpError(
            403,
            'DISCOUNT_APPROVAL_REQUIRED',
            governance.exceededReasons.includes('MISSING_BATCH_COST_REQUIRES_APPROVAL')
              ? 'Batch landed cost is missing; Financial Admin approval is required before discounting this item.'
              : 'Additional discount pushes net invoice revenue below cost / minimum margin; Financial Admin approval is required.',
            {
              exceededReasons: governance.exceededReasons,
              requiresFinancialAdminApproval: true,
              effectiveCapPaise: governance.effectiveCapPaise,
              requestedDiscountPaise: governance.requestedDiscountPaise,
              draftFingerprint,
            }
          );
        }
        const canDirectOverride = canOverrideDiscount || isFinancialAdmin;
        if (!governance.withinStandardLimit && !canDirectOverride) {
          throw new ErpError(
            403,
            limits.requireAdminApprovalAboveLimit ? 'DISCOUNT_APPROVAL_REQUIRED' : 'DISCOUNT_LIMIT_EXCEEDED',
            `Additional discount ₹${fromPaise(summary.discountTotalPaise).toFixed(2)} exceeds permitted limit (max ${governance.maxPercent}% and ₹${fromPaise(governance.invoiceCapPaise).toFixed(2)} per invoice).`,
            {
              exceededReasons: governance.exceededReasons,
              requiresFinancialAdminApproval: governance.requiresFinancialAdminApproval,
              effectiveCapPaise: governance.effectiveCapPaise,
              requestedDiscountPaise: governance.requestedDiscountPaise,
              draftFingerprint,
            }
          );
        }
      }
    }

    const subtotalPaise = summary.subtotalPaise;
    const discountTotalPaise = summary.discountTotalPaise;
    const gstTotalPaise = summary.gstTotalPaise;
    const totalAmountPaise = summary.totalAmountPaise;
    const costOfGoodsPaise = deductedEntries.reduce((s, d) => s + d.deduction.costSnapshotPaise, 0);

    const resolvedItems = summary.lines.map((sLine, idx) => {
      const entry = deductedEntries[idx];
      const lCost = lineCosts[idx];
      const primaryAlloc = entry.deduction.allocations[0];
      return {
        productId: entry.prod._id,
        productName: entry.prod.name,
        productCode: entry.prod.code,
        hsnCode: entry.prod.hsnCode,
        unit: entry.effBilledUnit,
        appliedRateMode: sLine.appliedRateMode,
        mrpPerPackagePaise: sLine.mrpPerPackagePaise,
        approvedRatePaise: sLine.approvedRatePaise,
        sellingTaxBasis: sLine.sellingTaxBasis,
        gstInclusive: sLine.gstInclusive,
        originalTaxablePaise: sLine.originalTaxablePaise,
        originalGstPaise: sLine.originalGstPaise,
        originalTotalPaise: sLine.originalTotalPaise,
        productDiscountMode: sLine.productDiscountMode,
        productDiscountValue: sLine.productDiscountValue,
        productDiscountPaise: sLine.productDiscountPaise,
        allocatedBillDiscountPaise: sLine.allocatedBillDiscountPaise,
        usageInstructions: entry.prod.usageInstructions
          ? {
              purpose: entry.prod.usageInstructions.purpose,
              dosage: entry.prod.usageInstructions.dosage,
              timing: entry.prod.usageInstructions.timing,
              applicationMethod: entry.prod.usageInstructions.applicationMethod,
              mixingInstructions: entry.prod.usageInstructions.mixingInstructions,
              precautions: entry.prod.usageInstructions.precautions,
            }
          : undefined,
        batchId: primaryAlloc?.batchId || entry.clientItem.batchId,
        batchNumber: primaryAlloc?.batchNumber,
        batchAllocations: entry.deduction.allocations,
        quantity: entry.qty,
        baseQuantity: entry.deduction.baseQuantity,
        unitPrice: fromPaise(sLine.finalUnitPricePaise),
        unitPricePaise: sLine.finalUnitPricePaise,
        grossAmountPaise: sLine.originalTotalPaise,
        discountPercent: sLine.effectiveDiscountPercent,
        discountAmountPaise: sLine.totalDiscountPaise,
        taxableAmountPaise: sLine.taxableAmountPaise,
        gstPercent: sLine.gstPercent,
        gstAmountPaise: sLine.gstAmountPaise,
        total: fromPaise(sLine.totalPaise),
        totalPaise: sLine.totalPaise,
        costSnapshotPaise: lCost.grossLandedCostPaise || entry.deduction.costSnapshotPaise,
        costExclGstSnapshotPaise: lCost.costExclGstPaise,
        hasMissingCostSnapshot: lCost.hasMissingCost,
      };
    });

    const { paidAmountPaise, creditAmountPaise, paymentMode, allocations } = normalizeSalePaymentInput(
      payment,
      totalAmountPaise
    );

    if (isWalkIn && creditAmountPaise > 0) {
      throw new ErpError(
        422,
        'WALKIN_CREDIT_NOT_ALLOWED',
        'Walk-in cash customers must pay 100% upfront via Cash, UPI, or Bank.'
      );
    }

    if (billingMode === 'cash' && creditAmountPaise > 0) {
      throw new ErpError(
        422,
        'CASH_BILLING_REQUIRES_FULL_PAYMENT',
        'Cash billing requires 100% upfront payment via Cash, UPI, or Bank.'
      );
    }

    let creditEval: { approvedLimitPaise: number; currentCreditPaise: number } | null = null;
    if (!isWalkIn) {
      const resEval = await validateFarmerCreditEligibility({
        farmerId: farmerId!,
        tenantId,
        additionalCreditPaise: creditAmountPaise,
        requireAgreement: enforceStrictCredit && creditAmountPaise > 0,
        session,
      });
      registeredFarmer = resEval.farmer;
      creditEval = resEval.evaluation;
    }

    const effectiveFarmerKey = isWalkIn ? 'WALK_IN' : String(registeredFarmer._id);

    const invoiceStatus =
      creditAmountPaise === 0
        ? 'paid'
        : paidAmountPaise > 0
          ? 'finalized'
          : 'draft';

    const paymentStatus =
      paidAmountPaise === 0
        ? 'unpaid'
        : creditAmountPaise === 0
          ? 'paid'
          : 'partial';

    const grossProfitPaise = profitInfo.postDiscountProfitPaise;

    const [invoice] = await Invoice.create(
      [
        {
          _id: invoiceId,
          tenantId,
          invoiceNumber,
          customerType: isWalkIn ? 'walk_in' : 'shop_farmer',
          customerCategory: isWalkIn
            ? 'walk_in'
            : (customerCategory || registeredFarmer?.customerCategory || 'shop_farmer'),
          farmerId: effectiveFarmerKey,
          ...(isWalkIn && walkInCustomer
            ? {
                walkInCustomer: {
                  name: walkInCustomer.name?.trim() || 'Walk-in Customer',
                  phoneNumber: walkInCustomer.phoneNumber?.trim(),
                  address: walkInCustomer.address?.trim(),
                  village: walkInCustomer.village?.trim(),
                  whatsappOptIn: Boolean(walkInCustomer.whatsappOptIn ?? whatsappOptIn),
                },
                farmerSnapshot: {
                  name: walkInCustomer.name?.trim() || 'Walk-in Customer',
                  phoneNumber: walkInCustomer.phoneNumber?.trim(),
                  village: walkInCustomer.village?.trim(),
                  address: walkInCustomer.address?.trim(),
                },
              }
            : {
                ...(registeredFarmer
                  ? {
                      farmerSnapshot: {
                        name: registeredFarmer.name,
                        farmerCode: registeredFarmer.farmerCode,
                        phoneNumber: registeredFarmer.phoneNumber,
                        alternatePhone: registeredFarmer.alternatePhone,
                        whatsappNumber: registeredFarmer.whatsappNumber || registeredFarmer.phoneNumber,
                        village: registeredFarmer.village,
                        address: registeredFarmer.address,
                      },
                    }
                  : {}),
              }),
          whatsappOptIn: Boolean(whatsappOptIn ?? walkInCustomer?.whatsappOptIn ?? registeredFarmer?.whatsappOptIn),
          cultureId: linkedCulture?._id,
          pondId: pondId || linkedCulture?.pondId,
          items: resolvedItems,
          billingMode: enforceStrictCredit || resolvedBillingMode === 'credit' ? 'credit' : 'cash',
          originalTaxablePaise: summary.originalTaxablePaise,
          originalGstPaise: summary.originalGstPaise,
          originalSubtotalPaise: summary.originalSubtotalPaise,
          productDiscountTotalPaise: summary.productDiscountTotalPaise,
          overallDiscountMode: summary.overallDiscountMode,
          overallDiscountValue: summary.overallDiscountValue,
          overallDiscountPaise: summary.overallDiscountPaise,
          discountReason: effectiveDiscountReason || undefined,
          discountApprovalId: consumedApprovalDoc?._id || undefined,
          discountApprovedBy: consumedApprovalDoc?.reviewedBy || undefined,
          discountApprovedAt: consumedApprovalDoc?.reviewedAt || undefined,
          preDiscountProfitPaise: profitInfo.preDiscountProfitPaise,
          postDiscountMarginPercent: profitInfo.postDiscountMarginPercent,
          hasMissingCostBatches: profitInfo.hasMissingCostBatches,
          subtotalPaise,
          discountTotalPaise,
          additionalDiscountPercent: summary.additionalDiscountPercent,
          gstTotalPaise,
          totalAmount: fromPaise(totalAmountPaise),
          totalAmountPaise,
          paidAmount: fromPaise(paidAmountPaise),
          paidAmountPaise,
          creditAmount: fromPaise(creditAmountPaise),
          creditAmountPaise,
          costOfGoodsPaise,
          grossProfitPaise,
          paymentMode,
          paymentStatus,
          status: invoiceStatus,
          ...(customerAcknowledgement
            ? {
                customerAcknowledgement: {
                  acknowledged: customerAcknowledgement.acknowledged ?? true,
                  reference: customerAcknowledgement.reference?.trim(),
                  acknowledgedBy: customerAcknowledgement.acknowledgedBy?.trim(),
                  acknowledgedAt: new Date(),
                  notes: customerAcknowledgement.notes?.trim(),
                },
              }
            : {}),
          payloadHash,
          ...(cleanIdempotencyKey ? { idempotencyKey: cleanIdempotencyKey } : {}),
          createdBy,
        },
      ],
      { session }
    );

    let runningBalancePaise = registeredFarmer ? getFarmerOutstandingPaise(registeredFarmer) + totalAmountPaise : 0;
    if (!isWalkIn) {
      await LedgerEntry.create(
        [
          {
            tenantId,
            farmerId: effectiveFarmerKey,
            cultureId: linkedCulture?._id,
            entryDate: new Date(),
            type: 'Sale',
            direction: 'DEBIT',
            amount: fromPaise(totalAmountPaise),
            amountPaise: totalAmountPaise,
            balanceAfter: fromPaise(runningBalancePaise),
            balanceAfterPaise: runningBalancePaise,
            referenceType: 'Invoice',
            referenceId: invoice._id,
            relatedId: invoice._id,
            notes: `Sale Invoice ${invoiceNumber}`,
            createdBy,
          },
        ],
        { session }
      );
    }

    const createdPayments: any[] = [];
    if (paidAmountPaise > 0) {
      const paymentNumber = await nextSequenceNumber('PAY', { tenantId, dateScope: 'day', session });
      const [pmt] = await Payment.create(
        [
          {
            tenantId,
            paymentNumber,
            invoiceId: invoice._id,
            farmerId: effectiveFarmerKey,
            cultureId: linkedCulture?._id,
            paymentType: allocations.length > 1 ? 'mixed_split' : 'invoice_payment',
            amount: fromPaise(paidAmountPaise),
            amountPaise: paidAmountPaise,
            method: allocations.length > 1 ? 'Mixed' : (allocations[0]?.method || 'Cash'),
            allocations,
            invoiceAllocations: [
              {
                invoiceId: invoice._id,
                allocatedAmountPaise: paidAmountPaise,
                allocatedAmount: fromPaise(paidAmountPaise),
              },
            ],
            notes: `Payment on invoice ${invoiceNumber}`,
            ...(payment?.financialAccountId ? { financialAccountId: payment.financialAccountId } : {}),
            createdBy,
          },
        ],
        { session }
      );
      createdPayments.push(pmt);

      // Post each Cash / UPI / Bank slice into canonical Cash & Bank Money Movement Register
      for (let sIdx = 0; sIdx < allocations.length; sIdx++) {
        const sl = allocations[sIdx];
        if (!sl || sl.amountPaise <= 0) continue;
        await postFinancialTransaction(
          {
            tenantId,
            transactionDate: invoice.createdAt || new Date(),
            postingDate: new Date(),
            sourceModule: 'SALE_PAYMENT',
            sourceId: String(pmt._id),
            sourceNumber: `${invoiceNumber} / ${paymentNumber}`,
            sourceEventKey: `slice:${sIdx}`,
            financialAccountId: sl.financialAccountId || payment?.financialAccountId,
            direction: 'MONEY_IN',
            amountPaise: sl.amountPaise,
            paymentMethod: sl.method,
            referenceNumber: sl.transactionId || payment?.details?.transactionId,
            counterpartyType: 'FARMER',
            counterpartyId: effectiveFarmerKey,
            counterpartyName: registeredFarmer?.name || walkInCustomer?.name || 'Walk-in Customer',
            notes: sl.notes || `Sale invoice ${invoiceNumber} (${sl.method})`,
            recordedBy: createdBy,
            verifiedBy: createdBy,
          },
          session
        );
      }

      if (!isWalkIn) {
        runningBalancePaise -= paidAmountPaise;
        await LedgerEntry.create(
          [
            {
              tenantId,
              farmerId: effectiveFarmerKey,
              cultureId: linkedCulture?._id,
              entryDate: new Date(),
              type: 'Payment',
              direction: 'CREDIT',
              amount: fromPaise(paidAmountPaise),
              amountPaise: paidAmountPaise,
              balanceAfter: fromPaise(runningBalancePaise),
              balanceAfterPaise: runningBalancePaise,
              referenceType: 'Payment',
              referenceId: pmt._id,
              relatedId: invoice._id,
              notes: `Payment ${paymentNumber} (${pmt.method})`,
              createdBy,
            },
          ],
          { session }
        );
      }
    }

    // Atomically update ShopFarmer outstanding credit with conditional limit guard against concurrent credit races
    if (!isWalkIn && creditAmountPaise > 0 && registeredFarmer) {
      const limitPaise = creditEval?.approvedLimitPaise ?? 0;
      const condFilter: any = {
        _id: registeredFarmer._id,
        ...(limitPaise > 0
          ? {
              $or: [
                { totalCreditPaise: { $lte: Math.max(0, limitPaise - creditAmountPaise) } },
                { totalCreditPaise: { $exists: false } },
              ],
            }
          : {}),
      };

      const updatedFarmer: any = await ShopFarmer.findOneAndUpdate(
        condFilter,
        { $inc: { totalCreditPaise: creditAmountPaise } },
        { session, new: true }
      );
      if (!updatedFarmer) {
        throw new ErpError(
          409,
          'CONCURRENT_CREDIT_LIMIT_EXCEEDED',
          `Concurrent credit limit conflict on "${registeredFarmer.name}". Transaction aborted cleanly.`
        );
      }
      const nextFarmerCreditPaise = Number(updatedFarmer.totalCreditPaise ?? getFarmerOutstandingPaise(registeredFarmer) + creditAmountPaise);
      if (limitPaise > 0 && nextFarmerCreditPaise > limitPaise) {
        throw new ErpError(
          422,
          'CREDIT_LIMIT_EXCEEDED',
          `Credit limit exceeded for "${registeredFarmer.name}".`
        );
      }
      updatedFarmer.totalCredit = fromPaise(nextFarmerCreditPaise);
      await updatedFarmer.save({ session });
    }

    if (linkedCulture) {
      const nextPurchPaise = (linkedCulture.totalPurchasedPaise ?? toPaise(linkedCulture.totalPurchased ?? 0)) + totalAmountPaise;
      const nextPaidPaise = (linkedCulture.totalPaidPaise ?? toPaise(linkedCulture.totalPaid ?? 0)) + paidAmountPaise;
      linkedCulture.totalPurchasedPaise = nextPurchPaise;
      linkedCulture.totalPurchased = fromPaise(nextPurchPaise);
      linkedCulture.totalPaidPaise = nextPaidPaise;
      linkedCulture.totalPaid = fromPaise(nextPaidPaise);
      await linkedCulture.save({ session });
    }

    await logAudit({
      tenantId,
      action: discountTotalPaise > 0 ? 'BILL_CREATE_WITH_DISCOUNT' : 'BILL_CREATE',
      userId: createdBy,
      collection: 'invoices',
      documentId: invoice._id,
      before: null,
      after: {
        ...invoice.toObject(),
        discountApprovalId: consumedApprovalDoc?._id,
        discountApprovedBy: consumedApprovalDoc?.reviewedBy,
      },
      session,
    });

    const populated = await Invoice.findById(invoice._id)
      .populate('items.productId', 'name code unit baseStockUnit packageType packSize usageInstructions')
      .session(session);

    return { invoice: populated || invoice, payments: createdPayments, _idempotent: false };
  });
}

export interface RecordPaymentParams {
  tenantId?: string;
  farmerId?: string;
  invoiceId?: string;
  cultureId?: string;
  amount?: number | string;
  amountPaise?: number;
  method?: string;
  financialAccountId?: string;
  allocations?: any[];
  details?: Record<string, string>;
  notes?: string;
  idempotencyKey?: string;
  createdBy: string;
}

/**
 * Records either a bill-specific payment or a standalone farmer credit recovery payment
 * inside an atomic transaction, allocating FIFO across open invoices without orphan random IDs.
 */
export async function recordPaymentOrCreditCollection(params: RecordPaymentParams) {
  const {
    tenantId = 'shop',
    invoiceId,
    cultureId,
    details,
    notes,
    idempotencyKey,
    createdBy,
  } = params;

  const cleanKey = idempotencyKey ? String(idempotencyKey).trim() : undefined;

  return withTransaction(async (session) => {
    if (cleanKey) {
      const existingPayment: any = await Payment.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existingPayment) {
        const existingFarmer: any = existingPayment.farmerId
          ? await ShopFarmer.findById(existingPayment.farmerId).session(session)
          : null;
        const existingInvoice: any = existingPayment.invoiceId
          ? await Invoice.findById(existingPayment.invoiceId).session(session)
          : null;
        return {
          payment: existingPayment,
          invoice: existingInvoice,
          updatedFarmerCredit: existingFarmer?.totalCredit,
          updatedFarmerCreditPaise: existingFarmer ? getFarmerOutstandingPaise(existingFarmer) : undefined,
          _idempotent: true,
        };
      }
    }

    let targetInvoice: any = null;
    if (invoiceId) {
      if (!mongoose.Types.ObjectId.isValid(invoiceId)) {
        throw new ErpError(400, 'INVALID_INVOICE_ID', 'Invalid invoiceId.');
      }
      targetInvoice = await Invoice.findById(invoiceId).session(session);
      if (!targetInvoice) {
        throw new ErpError(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
      }
      if (targetInvoice.status === 'cancelled') {
        throw new ErpError(400, 'INVOICE_CANCELLED', 'Cannot add payment to a cancelled invoice.');
      }
    }

    const effectiveFarmerId = params.farmerId || targetInvoice?.farmerId;
    if (!effectiveFarmerId) {
      throw new ErpError(400, 'FARMER_ID_REQUIRED', 'farmerId or valid invoiceId is required.');
    }

    const farmer = await requireShopFarmer(String(effectiveFarmerId), session);

      const paymentNormalized = normalizeSalePaymentInput(
      {
        amount: params.amount,
        amountPaise: params.amountPaise,
        method: params.method || 'Cash',
        financialAccountId: params.financialAccountId,
        allocations: params.allocations,
        details,
      },
      Number.MAX_SAFE_INTEGER // checked per invoice/outstanding below
    );

    const amtPaise = paymentNormalized.paidAmountPaise;
    if (amtPaise <= 0) {
      throw new ErpError(400, 'INVALID_PAYMENT_AMOUNT', 'Positive payment amount is required.');
    }

    const invoiceAllocations: Array<{ invoiceId: mongoose.Types.ObjectId; allocatedAmountPaise: number; allocatedAmount: number }> = [];

    if (targetInvoice) {
      const invTotalPaise = targetInvoice.totalAmountPaise ?? toPaise(targetInvoice.totalAmount || 0);
      const invPaidPaise = targetInvoice.paidAmountPaise ?? toPaise(targetInvoice.paidAmount || 0);
      const invRemainingPaise = Math.max(0, invTotalPaise - invPaidPaise);
      if (amtPaise > invRemainingPaise) {
        throw new ErpError(
          400,
          'OVERPAYMENT_NOT_ALLOWED',
          `Payment ₹${fromPaise(amtPaise)} exceeds invoice balance due ₹${fromPaise(invRemainingPaise)}.`
        );
      }

      const nextPaidPaise = invPaidPaise + amtPaise;
      const nextCreditPaise = Math.max(0, invTotalPaise - nextPaidPaise);
      targetInvoice.paidAmountPaise = nextPaidPaise;
      targetInvoice.paidAmount = fromPaise(nextPaidPaise);
      targetInvoice.creditAmountPaise = nextCreditPaise;
      targetInvoice.creditAmount = fromPaise(nextCreditPaise);
      targetInvoice.paymentStatus = nextCreditPaise === 0 ? 'paid' : 'partial';
      targetInvoice.status = nextCreditPaise === 0 ? 'paid' : 'finalized';
      await targetInvoice.save({ session });

      invoiceAllocations.push({
        invoiceId: targetInvoice._id,
        allocatedAmountPaise: amtPaise,
        allocatedAmount: fromPaise(amtPaise),
      });
    } else {
      // Standalone farmer credit recovery: FIFO settle open credit invoices
      const openInvoices: any[] = await Invoice.find({
        farmerId: String(farmer._id),
        status: { $ne: 'cancelled' },
      })
        .sort({ createdAt: 1 })
        .session(session);

      let remainingToAllocate = amtPaise;
      for (const inv of openInvoices) {
        if (remainingToAllocate <= 0) break;
        const invTotalPaise = inv.totalAmountPaise ?? toPaise(inv.totalAmount || 0);
        const invPaidPaise = inv.paidAmountPaise ?? toPaise(inv.paidAmount || 0);
        const duePaise = Math.max(0, invTotalPaise - invPaidPaise);
        if (duePaise <= 0) continue;

        const allocPaise = Math.min(duePaise, remainingToAllocate);
        const nextPaidPaise = invPaidPaise + allocPaise;
        const nextCreditPaise = Math.max(0, invTotalPaise - nextPaidPaise);
        inv.paidAmountPaise = nextPaidPaise;
        inv.paidAmount = fromPaise(nextPaidPaise);
        inv.creditAmountPaise = nextCreditPaise;
        inv.creditAmount = fromPaise(nextCreditPaise);
        inv.paymentStatus = nextCreditPaise === 0 ? 'paid' : 'partial';
        inv.status = nextCreditPaise === 0 ? 'paid' : 'finalized';
        await inv.save({ session });

        invoiceAllocations.push({
          invoiceId: inv._id,
          allocatedAmountPaise: allocPaise,
          allocatedAmount: fromPaise(allocPaise),
        });
        remainingToAllocate -= allocPaise;
      }
    }

    const paymentNumber = await nextSequenceNumber('PAY', { tenantId, dateScope: 'day', session });
    const [paymentDoc] = await Payment.create(
      [
        {
          tenantId,
          paymentNumber,
          invoiceId: targetInvoice?._id ?? invoiceAllocations[0]?.invoiceId ?? undefined,
          farmerId: String(farmer._id),
          cultureId: cultureId || targetInvoice?.cultureId,
          paymentType: targetInvoice ? 'invoice_payment' : 'credit_recovery',
          amount: fromPaise(amtPaise),
          amountPaise: amtPaise,
          method:
            paymentNormalized.allocations.length > 1
              ? 'Mixed'
              : (params.method || paymentNormalized.allocations[0]?.method || 'Cash'),
          allocations: paymentNormalized.allocations,
          invoiceAllocations,
          details: details || (notes ? { notes } : {}),
          notes: notes || (targetInvoice ? `Payment for ${targetInvoice.invoiceNumber || targetInvoice._id}` : 'Credit collection'),
          ...(params.financialAccountId ? { financialAccountId: params.financialAccountId } : {}),
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
          createdBy,
        },
      ],
      { session }
    );

    const recSlices = paymentNormalized.allocations;
    for (let sIdx = 0; sIdx < recSlices.length; sIdx++) {
      const sl = recSlices[sIdx];
      if (!sl || sl.amountPaise <= 0) continue;
      await postFinancialTransaction(
        {
          tenantId,
          transactionDate: paymentDoc.createdAt || new Date(),
          postingDate: new Date(),
          sourceModule: 'FARMER_CREDIT_RECOVERY',
          sourceId: String(paymentDoc._id),
          sourceNumber: paymentNumber,
          sourceEventKey: `slice:${sIdx}`,
          financialAccountId: sl.financialAccountId || params.financialAccountId,
          direction: 'MONEY_IN',
          amountPaise: sl.amountPaise,
          paymentMethod: sl.method,
          referenceNumber: sl.transactionId || details?.transactionId || details?.utr,
          counterpartyType: 'FARMER',
          counterpartyId: String(farmer._id),
          counterpartyName: farmer.name,
          notes: notes || `Farmer credit collection ${paymentNumber} (${sl.method})`,
          recordedBy: createdBy,
          verifiedBy: createdBy,
        },
        session
      );
    }

    const prevCreditPaise = getFarmerOutstandingPaise(farmer);
    const nextCreditPaise = Math.max(0, prevCreditPaise - amtPaise);
    farmer.totalCreditPaise = nextCreditPaise;
    farmer.totalCredit = fromPaise(nextCreditPaise);
    await farmer.save({ session });

    const effectiveCultureId = cultureId || targetInvoice?.cultureId;
    if (effectiveCultureId) {
      const culture: any = await ShopCulture.findById(effectiveCultureId).session(session);
      if (culture) {
        const nextPaid = (culture.totalPaidPaise ?? toPaise(culture.totalPaid ?? 0)) + amtPaise;
        culture.totalPaidPaise = nextPaid;
        culture.totalPaid = fromPaise(nextPaid);
        await culture.save({ session });
      }
    }

    await LedgerEntry.create(
      [
        {
          tenantId,
          farmerId: String(farmer._id),
          cultureId: effectiveCultureId,
          entryDate: new Date(),
          type: 'Payment',
          direction: 'CREDIT',
          amount: fromPaise(amtPaise),
          amountPaise: amtPaise,
          balanceAfter: fromPaise(nextCreditPaise),
          balanceAfterPaise: nextCreditPaise,
          referenceType: 'Payment',
          referenceId: paymentDoc._id,
          relatedId: targetInvoice?._id ?? paymentDoc._id,
          notes: notes || `Payment ${paymentNumber} (${paymentDoc.method})`,
          createdBy,
        },
      ],
      { session }
    );

    await logAudit({
      tenantId,
      action: targetInvoice ? 'INVOICE_PAYMENT' : 'CREDIT_COLLECTION',
      userId: createdBy,
      collection: 'payments',
      documentId: paymentDoc._id,
      before: null,
      after: paymentDoc.toObject(),
      session,
    });

    return {
      payment: paymentDoc,
      invoice: targetInvoice,
      updatedFarmerCredit: farmer.totalCredit,
      updatedFarmerCreditPaise: farmer.totalCreditPaise,
      _idempotent: false,
    };
  });
}

export async function createSaleReturn(params: {
  tenantId?: string;
  invoiceId: string;
  items: Array<{ productId: string; quantity: number; condition?: 'resalable' | 'damaged' | 'expired'; batchId?: string }>;
  refundMethod?: 'Cash' | 'Credit Adjustment' | 'UPI' | 'Bank';
  financialAccountId?: string;
  reason?: string;
  approvedBy?: string;
  idempotencyKey?: string;
  createdBy: string;
}) {
  const { tenantId = 'shop', invoiceId, items, refundMethod = 'Credit Adjustment', financialAccountId, reason, approvedBy, idempotencyKey, createdBy } = params;
  if (!Array.isArray(items) || items.length === 0) {
    throw new ErpError(400, 'INVALID_RETURN', 'Return items array is required.');
  }

  const cleanKey = idempotencyKey ? String(idempotencyKey).trim() : undefined;

  return withTransaction(async (session) => {
    if (cleanKey) {
      const existing: any = await SaleReturn.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existing) return { saleReturn: existing, _idempotent: true };
    }

    const invoice: any = await Invoice.findById(invoiceId).session(session);
    if (!invoice) throw new ErpError(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
    if (invoice.status === 'cancelled') {
      throw new ErpError(400, 'INVOICE_CANCELLED', 'Cannot create return against a cancelled invoice.');
    }
    if (invoice.customerType === 'walk_in' && refundMethod === 'Credit Adjustment') {
      throw new ErpError(400, 'WALKIN_CREDIT_REFUND_INVALID', 'Walk-in cash invoices require Cash, UPI, or Bank refund.');
    }

    // Track prior returned qty per productId to block duplicate over-returns
    const priorReturns: any[] = await SaleReturn.find({
      invoiceId: invoice._id,
      approvalStatus: { $nin: ['REJECTED', 'REVERSED'] },
      refundStatus: { $ne: 'rejected' },
    }).session(session);
    const alreadyReturnedByProduct = new Map<string, number>();
    const alreadyReturnedAmountsByProduct = new Map<string, { taxablePaise: number; gstPaise: number; totalPaise: number }>();
    for (const pr of priorReturns) {
      for (const it of pr.items || []) {
        const pid = String(it.productId);
        alreadyReturnedByProduct.set(pid, (alreadyReturnedByProduct.get(pid) || 0) + Number(it.quantity || 0));
        const curAmt = alreadyReturnedAmountsByProduct.get(pid) || { taxablePaise: 0, gstPaise: 0, totalPaise: 0 };
        curAmt.taxablePaise += Number(it.taxableAdjustmentPaise || 0);
        curAmt.gstPaise += Number(it.gstAdjustmentPaise || 0);
        curAmt.totalPaise += Number(it.refundAmountPaise ?? toPaise(it.refundAmount || 0));
        alreadyReturnedAmountsByProduct.set(pid, curAmt);
      }
    }

    const returnId = new mongoose.Types.ObjectId();
    const returnNumber = await nextSequenceNumber('RET', { tenantId, dateScope: 'day', session });
    const creditNoteNumber = await nextSequenceNumber('CN', { tenantId, dateScope: 'day', session });
    const returnItems: any[] = [];
    let subtotalRefundPaise = 0;
    let gstAdjustmentPaise = 0;
    let totalRefundPaise = 0;

    for (const item of items) {
      const qty = Number(item.quantity);
      if (!item.productId || !Number.isFinite(qty) || qty <= 0) {
        throw new ErpError(400, 'INVALID_RETURN_ITEM', 'Each return item must specify valid productId and positive quantity.');
      }

      const invItem = invoice.items.find((i: any) => String(i.productId) === String(item.productId));
      if (!invItem) {
        throw new ErpError(400, 'PRODUCT_NOT_ON_INVOICE', `Product ${item.productId} is not present on invoice.`);
      }

      const prod: any = await Product.findById(invItem.productId).session(session);
      if (prod && prod.isReturnable === false) {
        throw new ErpError(422, 'PRODUCT_NOT_RETURNABLE', `Product "${prod.name}" is marked non-returnable.`);
      }

      const pid = String(invItem.productId);
      const invQty = Number(invItem.quantity || 0);
      const previouslyReturned = alreadyReturnedByProduct.get(pid) || 0;
      const returnableQty = invQty - previouslyReturned;
      if (qty > returnableQty + 1e-6) {
        throw new ErpError(
          409,
          'RETURN_QUANTITY_EXCEEDED',
          `Return quantity ${qty} exceeds remaining returnable quantity (${returnableQty}) for product ${invItem.productName || invItem.productId}.`
        );
      }

      const ratePaise = invItem.unitPricePaise ?? toPaise(invItem.unitPrice || 0);
      const prevAmt = alreadyReturnedAmountsByProduct.get(pid) || { taxablePaise: 0, gstPaise: 0, totalPaise: 0 };

      let refundTaxablePaise: number;
      let refundGstPaise: number;
      let refundLineTotalPaise: number;

      if (invItem.totalPaise != null && invItem.taxableAmountPaise != null && invQty > 0) {
        const lineTotalOrig = Number(invItem.totalPaise);
        const lineTaxOrig = Number(invItem.taxableAmountPaise);
        const lineGstOrig = Number(invItem.gstAmountPaise ?? (lineTotalOrig - lineTaxOrig));

        if (Math.abs(qty - returnableQty) <= 1e-6) {
          refundLineTotalPaise = Math.max(0, lineTotalOrig - prevAmt.totalPaise);
          refundTaxablePaise = Math.max(0, lineTaxOrig - prevAmt.taxablePaise);
          refundGstPaise = Math.max(0, refundLineTotalPaise - refundTaxablePaise);
        } else {
          const qtyScaled = BigInt(Math.round(qty * 1_000_000));
          const invQtyScaled = BigInt(Math.max(1, Math.round(invQty * 1_000_000)));
          refundLineTotalPaise = divideBigIntHalfAway(BigInt(lineTotalOrig) * qtyScaled, invQtyScaled);
          refundGstPaise = divideBigIntHalfAway(BigInt(lineGstOrig) * qtyScaled, invQtyScaled);
          refundTaxablePaise = Math.max(0, refundLineTotalPaise - refundGstPaise);
        }
      } else {
        const effectiveLinePricing = computeLinePricingPaise({
          ratePaise,
          quantity: qty,
          discountPercent: invItem.discountPercent || 0,
          gstPercent: invItem.gstPercent || 0,
          gstInclusive: invItem.gstInclusive !== false,
        });
        refundTaxablePaise = effectiveLinePricing.taxablePaise;
        refundGstPaise = effectiveLinePricing.gstPaise;
        refundLineTotalPaise = effectiveLinePricing.totalPaise;
      }

      const effectiveLinePricing = {
        taxablePaise: refundTaxablePaise,
        gstPaise: refundGstPaise,
        totalPaise: refundLineTotalPaise,
      };
      alreadyReturnedAmountsByProduct.set(pid, {
        taxablePaise: prevAmt.taxablePaise + refundTaxablePaise,
        gstPaise: prevAmt.gstPaise + refundGstPaise,
        totalPaise: prevAmt.totalPaise + refundLineTotalPaise,
      });

      subtotalRefundPaise += effectiveLinePricing.taxablePaise;
      gstAdjustmentPaise += effectiveLinePricing.gstPaise;
      totalRefundPaise += effectiveLinePricing.totalPaise;

      const rawCondition = item.condition === 'expired' ? 'expired' : item.condition === 'damaged' ? 'damaged' : 'resalable';
      const conditionGrade =
        rawCondition === 'resalable' ? 'SEALED_SALEABLE' : rawCondition === 'expired' ? 'EXPIRED' : 'DAMAGED';
      const stockCondition: 'resalable' | 'damaged' = rawCondition === 'resalable' ? 'resalable' : 'damaged';
      const baseFactor = invItem.baseQuantity && invItem.quantity ? invItem.baseQuantity / invItem.quantity : 1;
      const baseReturnQty = Math.round(qty * baseFactor * 1_000_000) / 1_000_000;

      const restored = await restoreStockToBatches({
        tenantId,
        productId: invItem.productId,
        quantityBase: baseReturnQty,
        batchAllocations: invItem.batchAllocations || [],
        fallbackBatchId: item.batchId || invItem.batchId,
        condition: stockCondition,
        referenceType: 'SaleReturn',
        referenceId: returnId,
        reason: 'sale_return',
        createdBy,
        notes: `Return ${returnNumber} (${rawCondition})`,
        session,
      });

      const invCostOrigP = Number(invItem.costExclGstSnapshotPaise ?? invItem.costSnapshotPaise ?? 0);
      const returnedCostPaise =
        invCostOrigP > 0 && invQty > 0
          ? divideBigIntHalfAway(BigInt(invCostOrigP) * BigInt(Math.round(qty * 1_000_000)), BigInt(Math.max(1, Math.round(invQty * 1_000_000))))
          : 0;
      const firstRestored = (restored as any)?.restoredSlices?.[0];

      alreadyReturnedByProduct.set(String(invItem.productId), previouslyReturned + qty);

      returnItems.push({
        productId: invItem.productId,
        productName: invItem.productName || prod?.name || 'Product',
        hsnCode: invItem.hsnCode || prod?.hsnCode,
        quantity: qty,
        baseQuantity: baseReturnQty,
        unit: invItem.unit || prod?.baseStockUnit || 'kg',
        rate: fromPaise(ratePaise),
        ratePaise,
        taxableAdjustmentPaise: effectiveLinePricing.taxablePaise,
        gstPercent: invItem.gstPercent || 0,
        gstAdjustmentPaise: effectiveLinePricing.gstPaise,
        refundAmount: fromPaise(effectiveLinePricing.totalPaise),
        refundAmountPaise: effectiveLinePricing.totalPaise,
        batchId: item.batchId || invItem.batchId,
        ...(firstRestored?.batchId ? { returnedBatchId: firstRestored.batchId } : {}),
        ...(firstRestored?.batchNumber || invItem.batchNumber ? { batchNumber: firstRestored?.batchNumber || invItem.batchNumber } : {}),
        condition: rawCondition,
        conditionGrade,
        stockDisposition: stockCondition === 'resalable' ? 'RESTOCK_ORIGINAL_BATCH' : 'QUARANTINED_NON_SALEABLE',
        returnedCostPaise,
      });
    }

    const isWalkInInv = invoice.customerType === 'walk_in' || invoice.farmerId === 'WALK_IN';
    const farmer: any = !isWalkInInv ? await ShopFarmer.findById(invoice.farmerId).session(session) : null;
    let nextBalancePaise = farmer ? getFarmerOutstandingPaise(farmer) : 0;

    const prevBalanceForExcess = farmer ? getFarmerOutstandingPaise(farmer) : 0;
    const excessRefundPaise = refundMethod === 'Credit Adjustment' && farmer ? Math.max(0, totalRefundPaise - prevBalanceForExcess) : 0;
    let completedCultureRet = false;

    if (refundMethod === 'Credit Adjustment' && farmer) {
      nextBalancePaise = Math.max(0, nextBalancePaise - totalRefundPaise);
      farmer.totalCreditPaise = nextBalancePaise;
      farmer.totalCredit = fromPaise(nextBalancePaise);
      await farmer.save({ session });

      const invCreditPaise = invoice.creditAmountPaise ?? toPaise(invoice.creditAmount ?? 0);
      const nextInvCreditPaise = Math.max(0, invCreditPaise - totalRefundPaise);
      invoice.creditAmountPaise = nextInvCreditPaise;
      invoice.creditAmount = fromPaise(nextInvCreditPaise);
      if (nextInvCreditPaise === 0 && invoice.status !== 'cancelled') {
        invoice.paymentStatus = 'paid';
      }
      await invoice.save({ session });
    }

    if (invoice.cultureId && refundMethod === 'Credit Adjustment') {
      const culture: any = await ShopCulture.findById(invoice.cultureId).session(session);
      if (culture) {
        culture.totalReturnsPaise = (culture.totalReturnsPaise ?? 0) + totalRefundPaise;
        culture.lastReturnAdjustedAt = new Date();
        if (culture.status !== 'active') {
          completedCultureRet = true;
          culture.statementRevision = Number(culture.statementRevision || 0) + 1;
          culture.lastStatementRevisionAt = new Date();
        }
        await culture.save({ session });
      }
    }

    let ledgerEntryId: mongoose.Types.ObjectId | undefined;
    if (!isWalkInInv) {
      const [ledgerDoc] = await LedgerEntry.create(
        [
          {
            tenantId,
            farmerId: String(invoice.farmerId),
            cultureId: invoice.cultureId,
            entryDate: new Date(),
            type: 'Return',
            direction: 'CREDIT',
            amount: fromPaise(totalRefundPaise),
            amountPaise: totalRefundPaise,
            balanceAfter: fromPaise(nextBalancePaise),
            balanceAfterPaise: nextBalancePaise,
            referenceType: 'SaleReturn',
            referenceId: returnId,
            relatedId: invoice._id,
            notes: `Sales Return ${returnNumber} / ${creditNoteNumber} (${refundMethod})`,
            createdBy,
          },
        ],
        { session }
      );
      ledgerEntryId = ledgerDoc._id;
    }

    const [saleReturn] = await SaleReturn.create(
      [
        {
          _id: returnId,
          tenantId,
          invoiceId: invoice._id,
          farmerId: invoice.farmerId,
          cultureId: invoice.cultureId,
          returnNumber,
          creditNoteNumber,
          items: returnItems,
          subtotalRefundPaise,
          gstAdjustmentPaise,
          totalRefund: fromPaise(totalRefundPaise),
          totalRefundPaise,
          refundMethod,
          ...(financialAccountId ? { financialAccountId } : {}),
          returnDate: new Date(),
          dateKey: getIstDateKey(),
          approvalStatus: 'APPROVED',
          refundStatus: 'processed',
          excessRefundPaise,
          cultureCompletedAtReturn: completedCultureRet,
          settlementHandling:
            refundMethod === 'Credit Adjustment'
              ? excessRefundPaise > 0
                ? 'POST_RECOVERY_EXCESS_PAYABLE'
                : 'REDUCE_CULTURE_DEBT'
              : refundMethod === 'Cash'
                ? 'CASH_REFUND'
                : refundMethod === 'UPI'
                  ? 'UPI_REFUND'
                  : 'BANK_REFUND',
          approvedBy: approvedBy || createdBy,
          approvedAt: new Date(),
          reason,
          ...(ledgerEntryId ? { ledgerEntryId } : {}),
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
          createdBy,
        },
      ],
      { session }
    );

    if (totalRefundPaise > 0 && ['Cash', 'UPI', 'Bank'].includes(refundMethod)) {
      await postFinancialTransaction(
        {
          tenantId,
          transactionDate: saleReturn.createdAt || new Date(),
          postingDate: new Date(),
          sourceModule: 'SALE_REFUND',
          sourceId: String(saleReturn._id),
          sourceNumber: returnNumber,
          sourceEventKey: 'refund:processed',
          financialAccountId,
          direction: 'MONEY_OUT',
          amountPaise: totalRefundPaise,
          paymentMethod: refundMethod as 'Cash' | 'UPI' | 'Bank',
          counterpartyType: 'FARMER',
          counterpartyId: String(invoice.farmerId),
          counterpartyName: farmer?.name || invoice.walkInCustomer?.name || 'Customer Refund',
          notes: reason || `Sales Return ${returnNumber} refund (${refundMethod})`,
          recordedBy: createdBy,
          verifiedBy: approvedBy || createdBy,
        },
        session
      );
    }

    await logAudit({
      tenantId,
      action: 'BILL_RETURN',
      userId: createdBy,
      collection: 'salereturns',
      documentId: saleReturn._id,
      before: null,
      after: saleReturn.toObject(),
      session,
    });

    return { saleReturn, _idempotent: false };
  });
}

export async function cancelSaleInvoice(params: {
  tenantId?: string;
  invoiceId: string;
  reason?: string;
  cancelledBy: string;
}) {
  const { tenantId = 'shop', invoiceId, reason, cancelledBy } = params;

  return withTransaction(async (session) => {
    const invoice: any = await Invoice.findById(invoiceId).session(session);
    if (!invoice) throw new ErpError(404, 'INVOICE_NOT_FOUND', 'Bill not found.');
    if (invoice.status === 'cancelled') {
      throw new ErpError(400, 'ALREADY_CANCELLED', 'Bill is already cancelled.');
    }

    const before = invoice.toObject();
    invoice.status = 'cancelled';
    invoice.paymentStatus = 'cancelled';
    await invoice.save({ session });

    for (const item of invoice.items || []) {
      const qtyBase = Number(item.baseQuantity || item.quantity || 0);
      if (qtyBase <= 0) continue;
      await restoreStockToBatches({
        tenantId,
        productId: item.productId,
        quantityBase: qtyBase,
        batchAllocations: item.batchAllocations || [],
        fallbackBatchId: item.batchId,
        condition: 'resalable',
        referenceType: 'Invoice',
        referenceId: invoice._id,
        reason: 'sale_cancel',
        createdBy: cancelledBy,
        notes: `Cancel Invoice ${invoice.invoiceNumber || invoice._id}`,
        session,
      });
    }

    const invTotalPaise = invoice.totalAmountPaise ?? toPaise(invoice.totalAmount || 0);
    const invPaidPaise = invoice.paidAmountPaise ?? toPaise(invoice.paidAmount || 0);
    const unpaidCreditPaise = invoice.creditAmountPaise ?? Math.max(0, invTotalPaise - invPaidPaise);

    let nextBalancePaise = 0;
    const farmer: any = await ShopFarmer.findById(invoice.farmerId).session(session);
    if (farmer) {
      const prevCreditPaise = getFarmerOutstandingPaise(farmer);
      nextBalancePaise = Math.max(0, prevCreditPaise - unpaidCreditPaise);
      farmer.totalCreditPaise = nextBalancePaise;
      farmer.totalCredit = fromPaise(nextBalancePaise);
      await farmer.save({ session });
    }

    if (invoice.cultureId) {
      const culture: any = await ShopCulture.findById(invoice.cultureId).session(session);
      if (culture) {
        const nextPurch = Math.max(0, (culture.totalPurchasedPaise ?? toPaise(culture.totalPurchased ?? 0)) - invTotalPaise);
        culture.totalPurchasedPaise = nextPurch;
        culture.totalPurchased = fromPaise(nextPurch);
        await culture.save({ session });
      }
    }

    await LedgerEntry.create(
      [
        {
          tenantId,
          farmerId: String(invoice.farmerId),
          cultureId: invoice.cultureId,
          entryDate: new Date(),
          type: 'Adjustment',
          direction: 'CREDIT',
          amount: fromPaise(invTotalPaise),
          amountPaise: invTotalPaise,
          balanceAfter: fromPaise(nextBalancePaise),
          balanceAfterPaise: nextBalancePaise,
          referenceType: 'Invoice',
          referenceId: invoice._id,
          relatedId: invoice._id,
          notes: reason ? `Cancelled ${invoice.invoiceNumber || invoice._id}: ${reason}` : `Cancelled Invoice ${invoice.invoiceNumber || invoice._id}`,
          createdBy: cancelledBy,
        },
      ],
      { session }
    );

    await logAudit({
      tenantId,
      action: 'BILL_CANCEL',
      userId: cancelledBy,
      collection: 'invoices',
      documentId: invoice._id,
      before,
      after: invoice.toObject(),
      reason,
      session,
    });

    return invoice;
  });
}

/** Shared stable PDF print payload builder for Invoices (guarantees staff cost/profit redaction). */
export async function buildInvoicePrintContract(invoiceId: string, userRole?: string) {
  const invoice: any = await Invoice.findById(invoiceId)
    .populate('items.productId', 'name code hsnCode unit baseStockUnit usageInstructions')
    .lean();
  if (!invoice) throw new ErpError(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');

  const isWalkInInv = invoice.customerType === 'walk_in' || invoice.farmerId === 'WALK_IN';
  const [company, farmer, culture, payments] = await Promise.all([
    CompanyMaster.findOne({ recordType: 'shop_entity', isActive: true }).lean(),
    !isWalkInInv && mongoose.Types.ObjectId.isValid(String(invoice.farmerId))
      ? ShopFarmer.findById(invoice.farmerId).select('name farmerCode phoneNumber alternatePhone whatsappNumber village address').lean()
      : Promise.resolve(null),
    invoice.cultureId
      ? ShopCulture.findById(invoice.cultureId).select('cultureId cropType startDate').lean()
      : Promise.resolve(null),
    Payment.find({ invoiceId: invoice._id }).sort({ createdAt: 1 }).lean(),
  ]);

  const safeInvoice = serializeInvoice(invoice, userRole);
  const safeCompany = serializeCompanyMaster(company, userRole);
  const fDoc: any = Array.isArray(farmer) ? farmer[0] : farmer;
  const snap = invoice.farmerSnapshot && typeof invoice.farmerSnapshot === 'object' ? invoice.farmerSnapshot : null;
  const resolvedFarmerCustomer = snap
    ? {
        customerType: 'shop_farmer',
        _id: invoice.farmerId,
        name: snap.name || fDoc?.name,
        farmerCode: snap.farmerCode || fDoc?.farmerCode,
        phoneNumber: snap.phoneNumber || fDoc?.phoneNumber,
        alternatePhone: snap.alternatePhone ?? fDoc?.alternatePhone,
        whatsappNumber: snap.whatsappNumber ?? fDoc?.whatsappNumber,
        village: snap.village ?? fDoc?.village,
        address: snap.address ?? fDoc?.address,
      }
    : { customerType: 'shop_farmer', ...(fDoc || { _id: invoice.farmerId }) };

  // HSN + GST slab summary
  const hsnGroups = new Map<string, { hsnCode: string; gstPercent: number; taxablePaise: number; gstPaise: number; cgstPaise: number; sgstPaise: number; totalPaise: number }>();
  for (const item of safeInvoice.items || []) {
    const hsn = item.hsnCode || item.productId?.hsnCode || 'UNSPECIFIED';
    const gstPct = Number(item.gstPercent || 0);
    const key = `${hsn}|${gstPct}`;
    const g = hsnGroups.get(key) || { hsnCode: hsn, gstPercent: gstPct, taxablePaise: 0, gstPaise: 0, cgstPaise: 0, sgstPaise: 0, totalPaise: 0 };
    const taxP = Number(item.taxableAmountPaise || 0);
    const gstP = Number(item.gstAmountPaise || 0);
    const halfGst = Math.floor(gstP / 2);
    g.taxablePaise += taxP;
    g.gstPaise += gstP;
    g.cgstPaise += halfGst;
    g.sgstPaise += gstP - halfGst;
    g.totalPaise += Number(item.totalPaise || 0);
    hsnGroups.set(key, g);
  }

  // The shop's own GSTIN is statutory customer-facing invoice header info even when purchase costs/bank details are redacted.
  const shopGstin = String((company as any)?.gstin || safeCompany?.gstin || '').trim();
  const safeCompanyForPrint = safeCompany
    ? { ...safeCompany, ...(shopGstin ? { gstin: shopGstin } : {}) }
    : null;
  const hasRegisteredGstin = Boolean(shopGstin);
  const hasPositiveGst = Number(safeInvoice.gstTotalPaise || 0) > 0;
  const documentType =
    hasRegisteredGstin && hasPositiveGst
      ? 'TAX_INVOICE'
      : hasRegisteredGstin
        ? 'BILL_OF_SUPPLY'
        : 'RETAIL_INVOICE';
  const documentTitle =
    documentType === 'TAX_INVOICE'
      ? 'TAX INVOICE'
      : documentType === 'BILL_OF_SUPPLY'
        ? 'BILL OF SUPPLY'
        : 'RETAIL INVOICE';

  const discountSummary = {
    originalTaxablePaise: safeInvoice.originalTaxablePaise ?? safeInvoice.subtotalPaise,
    originalGstPaise: safeInvoice.originalGstPaise ?? safeInvoice.gstTotalPaise,
    originalSubtotalPaise:
      safeInvoice.originalSubtotalPaise ??
      (Number(safeInvoice.totalAmountPaise || 0) + Number(safeInvoice.discountTotalPaise || 0)),
    productDiscountTotalPaise: safeInvoice.productDiscountTotalPaise ?? 0,
    overallDiscountMode: safeInvoice.overallDiscountMode || 'none',
    overallDiscountValue: safeInvoice.overallDiscountValue ?? 0,
    overallDiscountPaise: safeInvoice.overallDiscountPaise ?? 0,
    discountTotalPaise: safeInvoice.discountTotalPaise ?? 0,
    additionalDiscountPercent: safeInvoice.additionalDiscountPercent ?? 0,
    discountReason: safeInvoice.discountReason,
  };

  return {
    documentType,
    documentTitle,
    taxRegistration: {
      isGstRegistered: hasRegisteredGstin,
      gstin: shopGstin || null,
      invoiceTitle: documentTitle,
      note: hasRegisteredGstin ? undefined : 'GSTIN not registered in Shop Master — printed as Retail Invoice / Bill of Supply.',
    },
    generatedAt: new Date().toISOString(),
    company: safeCompanyForPrint,
    customer: isWalkInInv
      ? { customerType: 'walk_in', ...(safeInvoice.walkInCustomer || snap || { name: 'Walk-in Customer' }) }
      : resolvedFarmerCustomer,
    culture,
    invoice: safeInvoice,
    discountSummary,
    receiptSummary: computeReceiptDisplaySummary(safeInvoice, discountSummary),
    hsnTaxSummary: [...hsnGroups.values()],
    payments,
    dosageSummary: (safeInvoice.items || [])
      .map((i: any) => ({
        productName: i.productName || i.productId?.name,
        dosage: i.usageInstructions?.dosage || i.productId?.usageInstructions?.dosage,
        timing: i.usageInstructions?.timing || i.productId?.usageInstructions?.timing,
        applicationMethod: i.usageInstructions?.applicationMethod || i.productId?.usageInstructions?.applicationMethod,
        precautions: i.usageInstructions?.precautions || i.productId?.usageInstructions?.precautions,
      }))
      .filter((d: any) => d.dosage || d.timing || d.applicationMethod || d.precautions),
  };
}
