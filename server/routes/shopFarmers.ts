/**
 * Shop Farmers Route — Canonical Shop ERP farmer identity, credit approvals, agreements & ledger
 * Mounted at /api/shop/farmers
 */
import express from 'express';
import { ShopFarmer } from '../models/shopFarmer.js';
import { ShopCulture } from '../models/culture.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { SaleReturn } from '../models/saleReturn.js';
import { LedgerEntry, Invoice, Payment } from '../db.js';
import { AuditLog } from '../utils/auditLog.js';
import {
  authenticate,
  requireAnyAdmin,
  requireAnyPermission,
  requireFinancialAccess,
  requirePermission,
} from '../middleware/auth.js';
import { serializeInvoices, serializeShopFarmer, serializeShopFarmers } from '../utils/serializer.js';
import { logAudit } from '../utils/auditLog.js';
import { fromPaise, toPaise, toPaiseOptional } from '../utils/money.js';
import {
  addFarmerAgreementDocument,
  addFarmerChequeReference,
  buildFarmerLedgerAndCreditStatement,
  evaluateAgreementStatus,
  getFarmerApprovedLimitPaise,
  getFarmerOutstandingPaise,
  normalizePhoneNumber,
  recordFarmerLedgerAdjustment,
  recordFarmerOpeningBalance,
  requireShopFarmer,
  suspendOrReactivateFarmerCredit,
  updateFarmerCreditApproval,
} from '../services/farmerCreditService.js';
import { recordPaymentOrCreditCollection } from '../services/billingService.js';
import { getIstDateKey, nextSequenceNumber, parseIstDateRange } from '../services/sequenceService.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

// ── GET / — list shop farmers (filter, search & pagination) ───────────────────
router.get('/', requirePermission('farmers:view'), async (req: any, res) => {
  try {
    const filter: any = { isActive: req.query.isActive === 'false' ? false : true };
    if (req.query.isActive === 'all') delete filter.isActive;
    if (req.query.creditStatus) filter.creditStatus = req.query.creditStatus;
    if (req.query.village) {
      filter.village = new RegExp(String(req.query.village).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    }
    if (req.query.hasOutstanding === 'true') {
      filter.$or = [{ totalCreditPaise: { $gt: 0 } }, { totalCredit: { $gt: 0 } }];
    }
    if (req.query.q) {
      const escaped = String(req.query.q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      const searchOr = [
        { name: regex },
        { phoneNumber: regex },
        { normalizedPhone: regex },
        { alternatePhone: regex },
        { farmerCode: regex },
        { village: regex },
      ];
      if (filter.$or) {
        filter.$and = [{ $or: filter.$or }, { $or: searchOr }];
        delete filter.$or;
      } else {
        filter.$or = searchOr;
      }
    }

    const paginate = req.query.paginate === 'true' || req.query.page !== undefined;
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || (paginate ? 50 : 200)));

    const [farmers, total] = await Promise.all([
      ShopFarmer.find(filter)
        .sort({ name: 1 })
        .skip(paginate ? (page - 1) * limit : 0)
        .limit(limit),
      ShopFarmer.countDocuments(filter),
    ]);

    const allowCredit = Boolean(
      req.userPermissions?.has('farmers:credit:manage') ||
      req.userPermissions?.has('finance:ledger:view')
    );
    const serialized = serializeShopFarmers(farmers, req.user?.role, allowCredit);
    res.setHeader('X-Total-Count', String(total));

    if (paginate) {
      return res.json({ items: serialized, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) });
    }
    res.json(serialized);
  } catch (err) {
    sendErpError(res, err, '[shopFarmers GET]');
  }
});

// ── GET /:id/credit-eligibility — staff/admin credit gate & active cultures ─
router.get('/:id/credit-eligibility', requirePermission('farmers:view'), async (req: any, res) => {
  try {
    const farmer: any = await requireShopFarmer(req.params.id);
    const activeCultures = await ShopCulture.find({ farmerId: farmer._id, status: 'active' })
      .select('cultureId cropType pondId pondLabel startDate expectedHarvestDate status')
      .sort({ startDate: -1 })
      .lean();

    const limitPaise = getFarmerApprovedLimitPaise(farmer);
    const outstandingPaise = getFarmerOutstandingPaise(farmer);
    const availableCreditPaise = farmer.creditStatus === 'approved' ? Math.max(0, limitPaise - outstandingPaise) : 0;
    const agreementStatusSummary = evaluateAgreementStatus(farmer);

    const reasons: string[] = [];
    if (farmer.isActive === false) reasons.push('Shop farmer account is inactive.');
    if (farmer.creditStatus !== 'approved') reasons.push(`Credit status is "${farmer.creditStatus || 'none'}" (Owner approval required).`);
    if (limitPaise <= 0) reasons.push('Approved credit limit is ₹0.00.');
    if (availableCreditPaise <= 0) reasons.push('No available credit remaining within approved limit.');
    if (!agreementStatusSummary.hasVerifiedAgreement) {
      reasons.push(
        agreementStatusSummary.status === 'expired'
          ? 'Signed credit agreement has expired.'
          : 'Verified signed credit agreement is required.'
      );
    }
    if (activeCultures.length === 0) {
      reasons.push('At least one active culture cycle is required for credit billing (pond optional).');
    }

    res.json({
      farmerId: String(farmer._id),
      farmerCode: farmer.farmerCode,
      name: farmer.name,
      phoneNumber: farmer.phoneNumber,
      isActive: farmer.isActive !== false,
      whatsappOptIn: Boolean(farmer.whatsappOptIn),
      creditStatus: farmer.creditStatus || 'none',
      creditLimitPaise: limitPaise,
      creditLimit: fromPaise(limitPaise),
      currentOutstandingPaise: outstandingPaise,
      currentOutstanding: fromPaise(outstandingPaise),
      availableCreditPaise,
      availableCredit: fromPaise(availableCreditPaise),
      agreementStatusSummary,
      activeCultures,
      canBillCredit: reasons.length === 0,
      reasons,
    });
  } catch (err) {
    sendErpError(res, err, '[shopFarmers credit-eligibility GET]');
  }
});

// ── GET /:id — single farmer ──────────────────────────────────────────────────
router.get('/:id', requirePermission('farmers:view'), async (req: any, res) => {
  try {
    const farmer = await ShopFarmer.findById(req.params.id);
    if (!farmer) return res.status(404).json({ error: 'Farmer not found' });
    const allowCredit = Boolean(
      req.userPermissions?.has('farmers:credit:manage') ||
      req.userPermissions?.has('finance:ledger:view')
    );
    res.json(serializeShopFarmer(farmer, req.user?.role, allowCredit));
  } catch (err) {
    sendErpError(res, err, '[shopFarmers GET/:id]');
  }
});

// ── POST / — register shop farmer (separate from mobile User) ─────────────────
router.post('/', requirePermission('farmers:create'), async (req: any, res) => {
  try {
    const {
      name,
      phoneNumber,
      alternatePhone,
      email,
      address,
      village,
      district,
      notes,
      creditDueDays,
      customerCategory,
      whatsappOptIn,
    } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'Name is required' });
    if (!phoneNumber?.trim()) return res.status(400).json({ error: 'Phone number is required' });

    const cleanPhone = String(phoneNumber).trim();
    const normPhone = normalizePhoneNumber(cleanPhone);

    const exists = await ShopFarmer.findOne({
      $or: [
        { phoneNumber: cleanPhone },
        ...(normPhone ? [{ normalizedPhone: normPhone }] : []),
      ],
    });
    if (exists) {
      return res.status(409).json({
        error: 'Farmer with this phone number already exists',
        existingFarmer: serializeShopFarmer(exists, req.user?.role, true),
      });
    }

    const tenantId = req.user.tenantId || 'shop';
    const farmerCode = await nextSequenceNumber('FRM', { tenantId, dateScope: 'year', padDigits: 4 });

    const farmer = await ShopFarmer.create({
      tenantId,
      farmerCode,
      name: String(name).trim(),
      phoneNumber: cleanPhone,
      normalizedPhone: normPhone || undefined,
      alternatePhone: alternatePhone ? String(alternatePhone).trim() : undefined,
      email: email?.trim(),
      address: address?.trim(),
      village: village?.trim(),
      district: district?.trim(),
      notes: notes?.trim(),
      customerCategory: customerCategory === 'cash_customer' ? 'cash_customer' : 'shop_farmer',
      whatsappOptIn: Boolean(whatsappOptIn),
      creditDueDays: creditDueDays != null ? Math.max(0, Number(creditDueDays)) : 30,
      totalCredit: 0,
      totalCreditPaise: 0,
      creditStatus: 'none',
      createdBy: req.user.id,
    });

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'FARMER_CREATE',
      userId: req.user.id,
      collection: 'shopfarmers',
      documentId: farmer._id,
      before: null,
      after: farmer.toObject(),
    });

    res.status(201).json(serializeShopFarmer(farmer, req.user?.role, true));
  } catch (err) {
    sendErpError(res, err, '[shopFarmers POST]');
  }
});

// ── PUT /:id — update shop farmer (validated allowlist — no mass assignment) ──
router.put('/:id', requireAnyAdmin, requirePermission('farmers:edit'), async (req: any, res) => {
  try {
    const before = await ShopFarmer.findById(req.params.id);
    if (!before) return res.status(404).json({ error: 'Farmer not found' });

    const { name, phoneNumber, alternatePhone, email, address, village, district, notes, creditDueDays, isActive } = req.body;
    const updates: Record<string, any> = {};

    if (name !== undefined) {
      if (!String(name).trim()) return res.status(400).json({ error: 'Name cannot be empty' });
      updates.name = String(name).trim();
    }
    if (phoneNumber !== undefined) {
      const cleanPhone = String(phoneNumber).trim();
      if (!cleanPhone) return res.status(400).json({ error: 'Phone number cannot be empty' });
      updates.phoneNumber = cleanPhone;
      updates.normalizedPhone = normalizePhoneNumber(cleanPhone) || undefined;
    }
    if (alternatePhone !== undefined) updates.alternatePhone = alternatePhone ? String(alternatePhone).trim() : undefined;
    if (creditDueDays !== undefined) updates.creditDueDays = Math.max(0, Number(creditDueDays));
    if (email !== undefined)          updates.email = email ? String(email).trim() : undefined;
    if (address !== undefined)  updates.address = address ? String(address).trim() : undefined;
    if (village !== undefined)  updates.village = village ? String(village).trim() : undefined;
    if (district !== undefined) updates.district = district ? String(district).trim() : undefined;
    if (notes !== undefined)    updates.notes = notes ? String(notes).trim() : undefined;
    if (isActive !== undefined) updates.isActive = Boolean(isActive);

    const farmer = await ShopFarmer.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'FARMER_UPDATE',
      userId: req.user.id,
      collection: 'shopfarmers',
      documentId: farmer!._id,
      before: before.toObject(),
      after: farmer!.toObject(),
    });

    res.json(serializeShopFarmer(farmer, req.user?.role, true));
  } catch (err) {
    sendErpError(res, err, '[shopFarmers PUT]');
  }
});

// ── DELETE /:id — soft-delete shop farmer (admin only) ──────────────────────
router.delete('/:id', requireAnyAdmin, requirePermission('farmers:edit'), async (req: any, res) => {
  try {
    const farmer = await ShopFarmer.findById(req.params.id);
    if (!farmer) return res.status(404).json({ error: 'Farmer not found' });

    const before = farmer.toObject();
    farmer.isActive = false;
    await farmer.save();

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'FARMER_DELETE',
      userId: req.user.id,
      collection: 'shopfarmers',
      documentId: farmer._id,
      before,
      after: farmer.toObject(),
    });

    res.json({ success: true, message: 'Farmer deactivated' });
  } catch (err) {
    sendErpError(res, err, '[shopFarmers DELETE]');
  }
});

// ── POST /:id/credit-approval — owner/finance approves credit limit & status ─
router.post(
  '/:id/credit-approval',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('farmers:credit:manage'),
  async (req: any, res) => {
    try {
      const {
        status,
        approvedLimit,
        approvedLimitPaise,
        requestedLimit,
        agreementNumber,
        agreementDocumentUrl,
        agreementValidUntil,
        remarks,
      } = req.body;

      if (!status || !['pending', 'approved', 'rejected', 'suspended', 'blocked'].includes(status)) {
        return res.status(400).json({ error: 'Valid credit approval status is required' });
      }

      const limitPaise =
        approvedLimitPaise != null ? Math.round(Number(approvedLimitPaise)) : toPaiseOptional(approvedLimit);

      const farmer = await updateFarmerCreditApproval({
        tenantId: req.user.tenantId || 'shop',
        farmerId: req.params.id,
        status,
        approvedLimitPaise: limitPaise,
        requestedLimitPaise: toPaiseOptional(requestedLimit),
        agreementNumber,
        agreementDocumentUrl,
        agreementValidUntil,
        remarks,
        reviewedBy: req.user.id,
      });

      res.json(serializeShopFarmer(farmer, req.user?.role, true));
    } catch (err) {
      sendErpError(res, err, '[shopFarmers credit-approval]');
    }
  }
);

// ── GET/POST /:id/agreements — farmer agreement document references (Admin only) ─
router.get(
  '/:id/agreements',
  requireAnyAdmin,
  requireAnyPermission('farmers:credit:manage', 'farmers:edit'),
  async (req: any, res) => {
  try {
    const farmer: any = await ShopFarmer.findById(req.params.id).select('name farmerCode creditStatus creditApproval agreementDocs');
    if (!farmer) return res.status(404).json({ error: 'Farmer not found' });
    res.json({
      farmerId: farmer._id,
      farmerCode: farmer.farmerCode,
      name: farmer.name,
      creditStatus: farmer.creditStatus,
      creditApproval: farmer.creditApproval,
      agreementDocs: farmer.agreementDocs || [],
    });
  } catch (err) {
    sendErpError(res, err, '[shopFarmers agreements GET]');
  }
});

// ── GET/POST /:id/cheques — confidential cheque security refs (Admin + Financial only) ─
router.get(
  '/:id/cheques',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('farmers:credit:manage'),
  async (req: any, res) => {
    try {
      const farmer: any = await ShopFarmer.findById(req.params.id).select('name farmerCode chequeReferences');
      if (!farmer) return res.status(404).json({ error: 'Farmer not found' });
      res.json({
        farmerId: farmer._id,
        farmerCode: farmer.farmerCode,
        name: farmer.name,
        chequeReferences: farmer.chequeReferences || [],
      });
    } catch (err) {
      sendErpError(res, err, '[shopFarmers cheques GET]');
    }
  }
);

router.post(
  '/:id/cheques',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('farmers:credit:manage'),
  async (req: any, res) => {
    try {
      const { chequeNumber, bankName, branchName, accountLast4, chequeDate, amount, amountPaise, notes } = req.body;
      const amtPaise = amountPaise != null ? Math.round(Number(amountPaise)) : toPaiseOptional(amount);
      const farmer = await addFarmerChequeReference({
        tenantId: req.user.tenantId || 'shop',
        farmerId: req.params.id,
        chequeNumber,
        bankName,
        branchName,
        accountLast4,
        chequeDate,
        amountPaise: amtPaise,
        notes,
        recordedBy: req.user.id,
      });
      res.status(201).json(serializeShopFarmer(farmer, req.user?.role, true));
    } catch (err) {
      sendErpError(res, err, '[shopFarmers cheques POST]');
    }
  }
);

// ── POST /:id/credit-suspend & credit-reactivate (Admin + Financial only) ─────
router.post(
  '/:id/credit-suspend',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('farmers:credit:manage'),
  async (req: any, res) => {
    try {
      const farmer = await suspendOrReactivateFarmerCredit({
        tenantId: req.user.tenantId || 'shop',
        farmerId: req.params.id,
        action: 'suspend',
        reason: req.body?.reason || req.body?.remarks,
        actorId: req.user.id,
      });
      res.json(serializeShopFarmer(farmer, req.user?.role, true));
    } catch (err) {
      sendErpError(res, err, '[shopFarmers credit-suspend]');
    }
  }
);

router.post(
  '/:id/credit-reactivate',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('farmers:credit:manage'),
  async (req: any, res) => {
    try {
      const limitPaise =
        req.body?.approvedLimitPaise != null
          ? Math.round(Number(req.body.approvedLimitPaise))
          : toPaiseOptional(req.body?.approvedLimit);
      const farmer = await suspendOrReactivateFarmerCredit({
        tenantId: req.user.tenantId || 'shop',
        farmerId: req.params.id,
        action: 'reactivate',
        reason: req.body?.reason || req.body?.remarks || 'Credit facility reactivated by Admin',
        approvedLimitPaise: limitPaise,
        actorId: req.user.id,
      });
      res.json(serializeShopFarmer(farmer, req.user?.role, true));
    } catch (err) {
      sendErpError(res, err, '[shopFarmers credit-reactivate]');
    }
  }
);

// ── GET /:id/audit-history — approval & modification trail (Admin only) ───────
router.get(
  '/:id/audit-history',
  requireAnyAdmin,
  requireAnyPermission('farmers:credit:manage', 'audit:view'),
  async (req: any, res) => {
    try {
      const logs = await AuditLog.find({ documentId: req.params.id })
        .sort({ createdAt: -1 })
        .limit(Math.min(200, Number(req.query.limit) || 100));
      res.json({ farmerId: req.params.id, total: logs.length, logs });
    } catch (err) {
      sendErpError(res, err, '[shopFarmers audit-history]');
    }
  }
);

// ── GET /:id/purchases — filtered date-wise & culture-wise purchase history ─────
async function buildFarmerPurchaseHistory(farmerId: string, query: any, userRole?: string) {
  const farmer = await ShopFarmer.findById(farmerId).select('name farmerCode phoneNumber village');
  if (!farmer) return null;

  const cultures: any[] = await ShopCulture.find({ farmerId: farmer._id })
    .select('cultureId species pondId pondName startDate endDate status')
    .sort({ startDate: -1, createdAt: -1 })
    .lean();

  const cultureMap = new Map<string, any>();
  for (const c of cultures) cultureMap.set(String(c._id), c);

  const filter: any = { farmerId: String(farmer._id), status: { $ne: 'cancelled' } };
  const rawCulture = String(query.cultureId || '').trim();
  if (rawCulture && rawCulture !== 'all') {
    filter.cultureId = rawCulture;
  }

  let fromStr: string | undefined;
  let toStr: string | undefined;
  if (query.from || query.to) {
    const r = parseIstDateRange(query.from ? String(query.from) : undefined, query.to ? String(query.to) : undefined, 365);
    fromStr = r.fromStr;
    toStr = r.toStr;
    filter.createdAt = { $gte: r.start, $lte: r.end };
  }

  const categoryFilter = String(query.category || '').trim().toLowerCase();
  const searchQ = String(query.q || '').trim().toLowerCase();

  const [invoices, returns] = await Promise.all([
    Invoice.find(filter)
      .populate('items.productId', 'name code category baseStockUnit company')
      .sort({ createdAt: -1 })
      .limit(Math.min(1000, Number(query.limit) || 500)),
    SaleReturn.find({
      farmerId: String(farmer._id),
      ...(filter.createdAt ? { createdAt: filter.createdAt } : {}),
    })
      .select('totalRefundPaise totalRefund invoiceId createdAt creditNoteNumber')
      .lean(),
  ]);

  const safeInvoices = serializeInvoices(invoices, userRole);
  const filteredInvoices: any[] = [];
  const productRows: any[] = [];

  let totalPurchasedPaise = 0;
  let totalPaidPaise = 0;
  let totalCreditPaise = 0;
  let totalOutstandingPaise = 0;

  for (let idx = 0; idx < safeInvoices.length; idx++) {
    const inv: any = safeInvoices[idx];
    const rawInv: any = invoices[idx];
    const invCultureId = inv.cultureId ? String(inv.cultureId) : undefined;
    const cMeta = invCultureId ? cultureMap.get(invCultureId) : undefined;
    const dateKey = getIstDateKey(new Date(inv.createdAt || Date.now()));
    const matchedItems: any[] = [];

    for (const it of inv.items || []) {
      const prodObj = it.productId && typeof it.productId === 'object' ? it.productId : {};
      const itemCategory = String(prodObj.category || it.category || '').trim();
      const itemName = String(it.productName || prodObj.name || '').trim();
      const itemCode = String(it.productCode || prodObj.code || '').trim();

      if (categoryFilter && categoryFilter !== 'all' && itemCategory.toLowerCase() !== categoryFilter) {
        continue;
      }
      if (searchQ) {
        const hay = `${itemName} ${itemCode} ${inv.invoiceNumber || ''} ${it.batchNumber || ''}`.toLowerCase();
        if (!hay.includes(searchQ)) continue;
      }

      matchedItems.push(it);
      productRows.push({
        invoiceId: inv._id,
        invoiceNumber: inv.invoiceNumber,
        dateKey,
        createdAt: inv.createdAt,
        cultureId: invCultureId || null,
        cultureCode: cMeta?.cultureId || null,
        productId: prodObj._id || it.productId,
        productName: itemName,
        productCode: itemCode,
        category: itemCategory || 'General',
        batchNumber: it.batchNumber || null,
        quantity: Number(it.quantity || 0),
        unit: it.unit || prodObj.baseStockUnit || 'unit',
        unitPricePaise: Number(it.ratePaise ?? toPaise(it.unitPrice || it.rate || 0)),
        discountPaise: Number(it.discountPaise || 0),
        gstPaise: Number(it.gstPaise ?? it.taxPaise ?? 0),
        lineTotalPaise: Number(it.totalPaise ?? toPaise(it.total || 0)),
        paymentMode: inv.paymentMode || inv.paymentType,
        balanceDuePaise: Number(inv.balanceDuePaise ?? toPaise(inv.balanceDue || 0)),
      });
    }

    // If category or item search active, include only invoices with matching items (or invoiceNumber match when category unset)
    const invoiceMatch = !categoryFilter && (!searchQ || String(inv.invoiceNumber || '').toLowerCase().includes(searchQ));
    if (matchedItems.length > 0 || invoiceMatch) {
      const invTotalP = Number((rawInv as any).totalAmountPaise ?? toPaise(rawInv.totalAmount || 0));
      const invPaidP = Number((rawInv as any).paidAmountPaise ?? toPaise(rawInv.paidAmount || 0));
      const invCredP = Number((rawInv as any).creditAmountPaise ?? toPaise(rawInv.creditAmount || 0));
      const invBalP = Number((rawInv as any).balanceDuePaise ?? Math.max(0, invTotalP - invPaidP));

      totalPurchasedPaise += invTotalP;
      totalPaidPaise += invPaidP;
      totalCreditPaise += invCredP;
      totalOutstandingPaise += invBalP;

      filteredInvoices.push({
        ...inv,
        dateKey,
        cultureCode: cMeta?.cultureId || null,
        items: matchedItems.length > 0 ? matchedItems : inv.items,
      });
    }
  }

  const totalReturnedPaise = (returns as any[]).reduce(
    (s, r) => s + Number(r.totalRefundPaise ?? toPaise(r.totalRefund || 0)),
    0
  );

  return {
    farmerId: farmer._id,
    farmerCode: (farmer as any).farmerCode,
    farmerName: (farmer as any).name,
    phoneNumber: (farmer as any).phoneNumber,
    village: (farmer as any).village,
    filters: {
      from: fromStr || null,
      to: toStr || null,
      cultureId: rawCulture || 'all',
      category: query.category || 'all',
      q: query.q || '',
    },
    cultures,
    billCount: filteredInvoices.length,
    totalPurchasedPaise,
    totalPurchased: fromPaise(totalPurchasedPaise),
    totalPaidPaise,
    totalPaid: fromPaise(totalPaidPaise),
    totalCreditPaise,
    totalCredit: fromPaise(totalCreditPaise),
    totalOutstandingPaise,
    totalOutstanding: fromPaise(totalOutstandingPaise),
    totalReturnedPaise,
    totalReturned: fromPaise(totalReturnedPaise),
    summary: {
      invoiceCount: filteredInvoices.length,
      itemCount: productRows.length,
      totalPurchasedPaise,
      totalPaidPaise,
      totalCreditPaise,
      totalOutstandingPaise,
      totalReturnedPaise,
    },
    invoices: filteredInvoices,
    productRows,
  };
}

router.get('/:id/purchases', requirePermission('farmers:view'), async (req: any, res) => {
  try {
    const history = await buildFarmerPurchaseHistory(req.params.id, req.query, req.user?.role);
    if (!history) return res.status(404).json({ error: 'Farmer not found' });
    res.json(history);
  } catch (err) {
    sendErpError(res, err, '[shopFarmers purchases]');
  }
});

router.get('/:id/purchases/statement', requirePermission('farmers:view'), async (req: any, res) => {
  try {
    const [history, shopEntity] = await Promise.all([
      buildFarmerPurchaseHistory(req.params.id, req.query, req.user?.role),
      CompanyMaster.findOne({ recordType: 'shop_entity', isActive: true }).sort({ isDefault: -1 }).lean(),
    ]);
    if (!history) return res.status(404).json({ error: 'Farmer not found' });
    res.json({
      documentType: 'FARMER_PURCHASE_HISTORY_STATEMENT',
      generatedAt: new Date().toISOString(),
      shop: shopEntity || { name: 'Kakatiya Aqua Needs' },
      ...history,
    });
  } catch (err) {
    sendErpError(res, err, '[shopFarmers purchases/statement]');
  }
});

// ── POST /:id/opening-balance & /:id/adjustments (Admin + Financial only) ─────
router.post(
  '/:id/opening-balance',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('farmers:credit:manage'),
  async (req: any, res) => {
    try {
      const { amount, amountPaise, direction, cultureId, effectiveDate, notes, idempotencyKey } = req.body;
      const amtPaise = amountPaise != null ? Math.round(Number(amountPaise)) : toPaise(amount ?? 0);
      const result = await recordFarmerOpeningBalance({
        tenantId: req.user.tenantId || 'shop',
        farmerId: req.params.id,
        cultureId,
        amountPaise: amtPaise,
        direction,
        effectiveDate,
        notes,
        idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
        approvedBy: req.user.id,
      });
      res.status(result._idempotent ? 200 : 201).json(result);
    } catch (err) {
      sendErpError(res, err, '[shopFarmers opening-balance]');
    }
  }
);

router.post(
  '/:id/adjustments',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('farmers:credit:manage'),
  async (req: any, res) => {
    try {
      const { amount, amountPaise, direction, cultureId, reason, notes, idempotencyKey } = req.body;
      const amtPaise = amountPaise != null ? Math.round(Number(amountPaise)) : toPaise(amount ?? 0);
      const result = await recordFarmerLedgerAdjustment({
        tenantId: req.user.tenantId || 'shop',
        farmerId: req.params.id,
        cultureId,
        direction,
        amountPaise: amtPaise,
        reason,
        notes,
        idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
        createdBy: req.user.id,
      });
      res.status(result._idempotent ? 200 : 201).json(result);
    } catch (err) {
      sendErpError(res, err, '[shopFarmers ledger adjustments]');
    }
  }
);

// ── GET /:id/outstanding & GET /:id/statement — printable statement & breakdown ─
router.get('/:id/outstanding', requirePermission('finance:ledger:view'), async (req, res) => {
  try {
    const statement = await buildFarmerLedgerAndCreditStatement({
      farmerId: req.params.id,
      cultureId: req.query.cultureId ? String(req.query.cultureId) : undefined,
      from: req.query.from ? String(req.query.from) : undefined,
      to: req.query.to ? String(req.query.to) : undefined,
    });
    res.json({
      farmer: statement.farmer,
      categoryBreakdown: statement.categoryBreakdown,
      overdueSummary: statement.overdueSummary,
      openInvoices: statement.openInvoices,
    });
  } catch (err) {
    sendErpError(res, err, '[shopFarmers outstanding]');
  }
});

router.get('/:id/statement', requirePermission('finance:ledger:view'), async (req, res) => {
  try {
    const statement = await buildFarmerLedgerAndCreditStatement({
      farmerId: req.params.id,
      cultureId: req.query.cultureId ? String(req.query.cultureId) : undefined,
      from: req.query.from ? String(req.query.from) : undefined,
      to: req.query.to ? String(req.query.to) : undefined,
    });
    res.json({
      documentType: 'FARMER_CREDIT_STATEMENT',
      generatedAt: new Date().toISOString(),
      ...statement,
    });
  } catch (err) {
    sendErpError(res, err, '[shopFarmers statement]');
  }
});

router.post('/:id/agreements', requireAnyAdmin, requirePermission('farmers:edit'), async (req: any, res) => {
  try {
    const { documentType, documentNumber, title, fileUrl, signedAt, validUntil, notes, verifyImmediately } = req.body;
    if (!documentType) return res.status(400).json({ error: 'documentType is required' });

    const farmer = await addFarmerAgreementDocument({
      tenantId: req.user.tenantId || 'shop',
      farmerId: req.params.id,
      documentType,
      documentNumber,
      title,
      fileUrl,
      signedAt,
      validUntil,
      notes,
      uploadedBy: req.user.id,
      verifyImmediately: Boolean(verifyImmediately),
    });

    res.status(201).json(serializeShopFarmer(farmer, req.user?.role, true));
  } catch (err) {
    sendErpError(res, err, '[shopFarmers agreements POST]');
  }
});

// ── GET /:id/ledger — canonical farmer ledger (paise exact) ──────────────────
router.get('/:id/ledger', requirePermission('finance:ledger:view'), async (req, res) => {
  try {
    const { cultureId, from, to } = req.query as Record<string, string>;
    const statement = await buildFarmerLedgerAndCreditStatement({
      farmerId: req.params.id,
      cultureId,
      from,
      to,
    });

    res.json({
      farmerId: statement.farmer._id,
      farmerCode: statement.farmer.farmerCode,
      farmerName: statement.farmer.name,
      phoneNumber: statement.farmer.phoneNumber,
      ledger: statement.entries,
      openingBalancePaise: statement.openingBalancePaise,
      openingBalance: statement.openingBalance,
      totalDebit: statement.totalDebit,
      totalCredit: statement.totalCredit,
      outstanding: statement.closingBalance,
      totalDebitPaise: statement.totalDebitPaise,
      totalCreditPaise: statement.totalCreditPaise,
      outstandingPaise: statement.closingBalancePaise,
      categoryBreakdown: statement.categoryBreakdown,
      overdueSummary: statement.overdueSummary,
      limitUtilizationPercent: statement.farmer.limitUtilizationPercent,
      openInvoices: statement.openInvoices,
    });
  } catch (err) {
    sendErpError(res, err, '[shopFarmers ledger]');
  }
});

// ── POST /:id/payments — record credit collection atomically ─────────────────
router.post('/:id/payments', requirePermission('farmers:credit:manage'), async (req: any, res) => {
  try {
    const { amount, amountPaise, method, allocations, notes, referenceInvoiceId, cultureId, idempotencyKey } = req.body;
    const result = await recordPaymentOrCreditCollection({
      tenantId: req.user.tenantId || 'shop',
      farmerId: req.params.id,
      invoiceId: referenceInvoiceId,
      cultureId,
      amount,
      amountPaise,
      method,
      allocations,
      notes,
      idempotencyKey: idempotencyKey || req.headers['idempotency-key'],
      createdBy: req.user.id,
    });

    res.status(result._idempotent ? 200 : 201).json({ success: true, ...result });
  } catch (err) {
    sendErpError(res, err, '[shopFarmers payments POST]');
  }
});

export default router;
