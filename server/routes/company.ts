/**
 * CompanyMaster & Deals Route — Shop Entity, Manufacturer/Brand/Distributor Master & Company Deals
 * Mounted at /api/shop/company and /api/v1/shop/company
 */
import express from 'express';
import mongoose from 'mongoose';
import { CompanyMaster } from '../models/companyMaster.js';
import { CompanyDeal } from '../models/companyDeal.js';
import { Supplier } from '../models/supplier.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { Product } from '../db.js';
import {
  authenticate,
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission,
} from '../middleware/auth.js';
import {
  isFinancialAuthorized,
  serializeCompanyDeal,
  serializeCompanyMaster,
  serializeProducts,
  serializePurchaseOrders,
} from '../utils/serializer.js';
import { fromPaise, toPaise, toPaiseOptional } from '../utils/money.js';
import { logAudit } from '../utils/auditLog.js';
import { withTransaction } from '../utils/transaction.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

// ── Company Deals / Promotional Schemes & Consignment Terms (before /:id) ───

router.get('/deals', requirePermission('products:view'), async (req: any, res) => {
  try {
    const filter: any = {};
    if (req.query.status && req.query.status !== 'all') filter.status = req.query.status;
    if (req.query.dealType) filter.dealType = req.query.dealType;
    if (req.query.companyId) filter.companyId = req.query.companyId;
    if (req.query.supplierId) filter.supplierId = req.query.supplierId;

    const deals = await CompanyDeal.find(filter)
      .populate('companyId', 'name code recordType')
      .populate('supplierId', 'name code')
      .sort({ createdAt: -1 });

    res.json(deals.map((d) => serializeCompanyDeal(d, req.user?.role)));
  } catch (err) {
    sendErpError(res, err, '[company deals GET]');
  }
});

router.post('/deals', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const { code, title, dealType, companyId, supplierId, validFrom, validTo, rules, notes } = req.body;
    if (!title?.trim() || !dealType) {
      return res.status(400).json({ error: 'title and dealType are required' });
    }

    const isFinancial = isFinancialAuthorized(req.user?.role);
    const cleanRules: Record<string, any> = rules ? { ...rules } : {};
    if (!isFinancial) {
      delete cleanRules.discountPercent;
      delete cleanRules.discountAmountPaise;
      delete cleanRules.discountAmount;
      delete cleanRules.consignmentCommissionPercent;
    } else if (cleanRules.discountAmount != null && cleanRules.discountAmountPaise == null) {
      cleanRules.discountAmountPaise = toPaiseOptional(cleanRules.discountAmount);
      delete cleanRules.discountAmount;
    }

    const deal = await CompanyDeal.create({
      tenantId: req.user.tenantId || 'shop',
      code: code ? String(code).trim().toUpperCase() : undefined,
      title: String(title).trim(),
      dealType,
      companyId: companyId && mongoose.Types.ObjectId.isValid(companyId) ? companyId : undefined,
      supplierId: supplierId && mongoose.Types.ObjectId.isValid(supplierId) ? supplierId : undefined,
      validFrom: validFrom ? new Date(validFrom) : undefined,
      validTo: validTo ? new Date(validTo) : undefined,
      rules: cleanRules,
      notes: isFinancial ? notes : undefined,
      createdBy: req.user.id,
    });

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'COMPANY_DEAL_CREATE',
      userId: req.user.id,
      collection: 'companydeals',
      documentId: deal._id,
      before: null,
      after: deal.toObject(),
    });

    res.status(201).json(serializeCompanyDeal(deal, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[company deals POST]');
  }
});

router.put('/deals/:dealId', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const before = await CompanyDeal.findById(req.params.dealId);
    if (!before) return res.status(404).json({ error: 'Deal not found' });

    const updates: Record<string, any> = {};
    for (const f of ['title', 'status', 'validFrom', 'validTo', 'notes'] as const) {
      if (req.body[f] !== undefined) updates[f] = req.body[f];
    }
    if (req.body.rules !== undefined) {
      const cleanRules = { ...req.body.rules };
      if (!isFinancialAuthorized(req.user?.role)) {
        delete cleanRules.discountPercent;
        delete cleanRules.discountAmountPaise;
        delete cleanRules.consignmentCommissionPercent;
      }
      updates.rules = cleanRules;
    }

    const updated = await CompanyDeal.findByIdAndUpdate(
      req.params.dealId,
      { $set: updates },
      { new: true, runValidators: true }
    );

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'COMPANY_DEAL_UPDATE',
      userId: req.user.id,
      collection: 'companydeals',
      documentId: updated!._id,
      before: before.toObject(),
      after: updated!.toObject(),
    });

    res.json(serializeCompanyDeal(updated, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[company deals PUT]');
  }
});

// ── GET / — search, filter & paginate companies / brands / distributors ───────

router.get('/', requirePermission('products:view'), async (req: any, res) => {
  try {
    const filter: any = {};
    if (req.query.isActive !== 'all') {
      filter.isActive = req.query.isActive === 'false' ? false : true;
    }
    if (req.query.recordType) filter.recordType = req.query.recordType;
    if (req.query.parentCompanyId) filter.parentCompanyId = req.query.parentCompanyId;
    if (req.query.q) {
      const regex = new RegExp(String(req.query.q).trim(), 'i');
      filter.$or = [{ name: regex }, { code: regex }, { legalName: regex }];
    }

    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const page = Math.max(1, Number(req.query.page) || 1);
    const paginate = req.query.paginate === 'true' || req.query.page !== undefined;

    const [companies, total] = await Promise.all([
      CompanyMaster.find(filter)
        .sort({ isDefault: -1, name: 1 })
        .skip(paginate ? (page - 1) * limit : 0)
        .limit(limit),
      CompanyMaster.countDocuments(filter),
    ]);

    const items = companies.map((c) => serializeCompanyMaster(c, req.user?.role));
    res.setHeader('X-Total-Count', String(total));

    if (paginate) {
      return res.json({
        items,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      });
    }
    res.json(items);
  } catch (err) {
    sendErpError(res, err, '[company GET]');
  }
});

// ── GET / & PUT /shop-profile — Safe Shop GSTIN & Legal Header Configuration ───

router.get('/shop-profile', requirePermission('products:view'), async (req: any, res) => {
  try {
    const doc = await CompanyMaster.findOne({ recordType: 'shop_entity', isActive: true }).lean();
    if (!doc) {
      return res.json({
        configured: false,
        recordType: 'shop_entity',
        name: 'KAKATIYA AQUA NEEDS',
        gstin: null,
        isGstRegistered: false,
      });
    }
    const serialized = serializeCompanyMaster(doc, req.user?.role);
    res.json({
      ...serialized,
      configured: true,
      isGstRegistered: Boolean(serialized?.gstin),
    });
  } catch (err) {
    sendErpError(res, err, '[company shop-profile GET]');
  }
});

router.put('/shop-profile', requireAnyAdmin, requireFinancialAccess, requirePermission('roles:manage'), async (req: any, res) => {
  try {
    const rawGstin = req.body?.gstin != null ? String(req.body.gstin).trim().toUpperCase() : '';
    if (rawGstin && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(rawGstin)) {
      return res.status(400).json({
        error: 'Invalid Indian GSTIN format (expected 15-character GSTIN like 36ABCDE1234F1Z5).',
        code: 'INVALID_GSTIN',
      });
    }
    const normalizeAddressString = (val: any): string | undefined => {
      if (val === undefined) return undefined;
      if (val == null) return '';
      if (typeof val === 'string') return val.trim();
      if (typeof val === 'object') {
        const parts = [val.line1, val.city, val.state, val.pincode]
          .map((p) => (p != null ? String(p).trim() : ''))
          .filter(Boolean);
        return parts.join(', ');
      }
      return String(val).trim();
    };
    const existing: any = await CompanyMaster.findOne({ recordType: 'shop_entity', isActive: true });
    const beforeObj = existing ? existing.toObject() : null;
    const resolvedAddress = normalizeAddressString(req.body?.address);
    const fields: Record<string, any> = {
      recordType: 'shop_entity',
      name: String(req.body?.name || existing?.name || 'KAKATIYA AQUA NEEDS').trim(),
      legalName: req.body?.legalName !== undefined ? String(req.body.legalName).trim() : existing?.legalName,
      gstin: req.body?.gstin !== undefined ? (rawGstin || undefined) : existing?.gstin,
      stateCode: req.body?.stateCode !== undefined ? String(req.body.stateCode).trim() : (rawGstin ? rawGstin.slice(0, 2) : existing?.stateCode),
      address: resolvedAddress !== undefined ? resolvedAddress : existing?.address,
      phoneNumber: req.body?.phoneNumber !== undefined ? String(req.body.phoneNumber).trim() : existing?.phoneNumber,
      email: req.body?.email !== undefined ? String(req.body.email).trim() : existing?.email,
      isDefault: true,
      isActive: true,
    };

    let saved: any;
    if (existing) {
      Object.assign(existing, fields);
      if (req.body?.gstin !== undefined && !rawGstin) {
        existing.gstin = undefined;
      }
      saved = await existing.save();
    } else {
      saved = await CompanyMaster.create({
        ...fields,
        tenantId: req.user.tenantId || 'shop',
        code: 'SHOP_MAIN',
        createdBy: req.user.id,
      });
    }

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: existing ? 'SHOP_PROFILE_UPDATE' : 'SHOP_PROFILE_CREATE',
      userId: req.user.id,
      collection: 'companymasters',
      documentId: saved._id,
      before: beforeObj,
      after: saved.toObject(),
    });

    const serialized = serializeCompanyMaster(saved, req.user?.role);
    res.json({
      ...serialized,
      configured: true,
      isGstRegistered: Boolean(serialized?.gstin),
    });
  } catch (err) {
    sendErpError(res, err, '[company shop-profile PUT]');
  }
});

router.get('/:id', requirePermission('products:view'), async (req: any, res) => {
  try {
    const company = await CompanyMaster.findById(req.params.id);
    if (!company) return res.status(404).json({ error: 'Company master not found' });
    res.json(serializeCompanyMaster(company, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[company GET/:id]');
  }
});

// ── GET /:id/products — company & brand product mapping ──────────────────────

router.get('/:id/products', requirePermission('products:view'), async (req: any, res) => {
  try {
    const company: any = await CompanyMaster.findById(req.params.id);
    if (!company) return res.status(404).json({ error: 'Company master not found' });

    const escaped = String(company.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const products = await Product.find({
      isActive: req.query.isActive === 'all' ? { $in: [true, false] } : true,
      $or: [
        { companyId: company._id },
        { brandId: company._id },
        { company: new RegExp(`^${escaped}$`, 'i') },
      ],
    }).sort({ category: 1, name: 1 });

    res.json({
      company: serializeCompanyMaster(company, req.user?.role),
      totalProducts: products.length,
      products: serializeProducts(products, req.user?.role),
    });
  } catch (err) {
    sendErpError(res, err, '[company products GET]');
  }
});

// ── GET /:id/purchases — company-wise wholesale PO history (financial only) ───

router.get(
  '/:id/purchases',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('purchases:rates:view'),
  async (req: any, res) => {
    try {
      const company: any = await CompanyMaster.findById(req.params.id);
      if (!company) return res.status(404).json({ error: 'Company master not found' });

      const filter: any = {
        status: { $nin: ['CANCELLED', 'cancelled'] },
        $or: [{ companyId: company._id }, { companyName: new RegExp(`^${String(company.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }],
      };
      if (req.query.from || req.query.to) {
        filter.orderDate = {};
        if (req.query.from) filter.orderDate.$gte = new Date(String(req.query.from));
        if (req.query.to) filter.orderDate.$lte = new Date(String(req.query.to));
      }

      const pos = await PurchaseOrder.find(filter).populate('supplierId', 'name code').sort({ orderDate: -1 });
      const totalOrderedPaise = pos.reduce(
        (s, po: any) => s + (po.totalExpectedAmountPaise ?? toPaise(po.totalExpectedAmount || 0)),
        0
      );
      const totalReceivedPaise = pos.reduce(
        (s, po: any) => s + (po.totalReceivedAmountPaise ?? toPaise(po.totalReceivedAmount || 0)),
        0
      );

      res.json({
        companyId: company._id,
        companyName: company.name,
        totalPOs: pos.length,
        totalOrderedPaise,
        totalOrdered: fromPaise(totalOrderedPaise),
        totalReceivedPaise,
        totalReceived: fromPaise(totalReceivedPaise),
        purchases: serializePurchaseOrders(pos, req.user?.role),
      });
    } catch (err) {
      sendErpError(res, err, '[company purchases GET]');
    }
  }
);

// ── PUT /:id/suppliers — bidirectional company <-> distributor/supplier link ──

router.put('/:id/suppliers', requireAnyAdmin, requirePermission('purchases:create'), async (req: any, res) => {
  try {
    const supplierIds: string[] = Array.isArray(req.body.supplierIds) ? req.body.supplierIds : [];
    const updated = await withTransaction(async (session) => {
      const company: any = await CompanyMaster.findById(req.params.id).session(session);
      if (!company) return null;
      const before = company.toObject();

      const validIds = supplierIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
      company.supplierIds = validIds;
      await company.save({ session });

      await Supplier.updateMany(
        { _id: { $in: validIds } },
        { $addToSet: { companyIds: company._id } },
        { session }
      );
      await Supplier.updateMany(
        { companyIds: company._id, _id: { $nin: validIds } },
        { $pull: { companyIds: company._id } },
        { session }
      );

      await logAudit({
        tenantId: req.user.tenantId || 'shop',
        action: 'COMPANY_SUPPLIERS_LINK',
        userId: req.user.id,
        collection: 'companymasters',
        documentId: company._id,
        before,
        after: company.toObject(),
        session,
      });

      return company;
    });

    if (!updated) return res.status(404).json({ error: 'Company master not found' });
    res.json(serializeCompanyMaster(updated, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[company suppliers PUT]');
  }
});

router.post('/', requireAnyAdmin, requirePermission('roles:manage'), async (req: any, res) => {
  try {
    const {
      recordType,
      parentCompanyId,
      code,
      name,
      legalName,
      gstin,
      stateCode,
      invoicePrefix,
      address,
      phoneNumber,
      email,
      website,
      contactPersons,
      supplierIds,
      paymentTermsDays,
      notes,
      licenses,
      bankDetails,
      enforceFarmerCreditApproval,
      defaultCreditLimit,
      isDefault,
    } = req.body;

    if (!name?.trim()) return res.status(400).json({ error: 'name is required' });

    const created = await CompanyMaster.create({
      tenantId: req.user.tenantId || 'shop',
      recordType: recordType || 'shop_entity',
      parentCompanyId: parentCompanyId && mongoose.Types.ObjectId.isValid(parentCompanyId) ? parentCompanyId : undefined,
      code: code ? String(code).trim().toUpperCase() : undefined,
      name: String(name).trim(),
      legalName: legalName ? String(legalName).trim() : undefined,
      gstin: gstin ? String(gstin).trim().toUpperCase() : undefined,
      stateCode,
      invoicePrefix: invoicePrefix ? String(invoicePrefix).trim().toUpperCase() : undefined,
      address,
      phoneNumber,
      email,
      website,
      contactPersons: Array.isArray(contactPersons) ? contactPersons : undefined,
      supplierIds: Array.isArray(supplierIds) ? supplierIds : undefined,
      paymentTermsDays: paymentTermsDays != null ? Number(paymentTermsDays) : 0,
      notes,
      licenses: Array.isArray(licenses) ? licenses : undefined,
      bankDetails,
      enforceFarmerCreditApproval: enforceFarmerCreditApproval !== undefined ? Boolean(enforceFarmerCreditApproval) : true,
      defaultCreditLimitPaise: toPaiseOptional(defaultCreditLimit) ?? 0,
      isDefault: Boolean(isDefault),
      isActive: true,
      createdBy: req.user.id,
    });

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'COMPANY_CREATE',
      userId: req.user.id,
      collection: 'companymasters',
      documentId: created._id,
      before: null,
      after: created.toObject(),
    });

    res.status(201).json(serializeCompanyMaster(created, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[company POST]');
  }
});

router.put('/:id', requireAnyAdmin, requireFinancialAccess, requirePermission('roles:manage'), async (req: any, res) => {
  try {
    const before = await CompanyMaster.findById(req.params.id);
    if (!before) return res.status(404).json({ error: 'Company master not found' });

    const allowedFields = [
      'recordType',
      'parentCompanyId',
      'name',
      'legalName',
      'gstin',
      'stateCode',
      'invoicePrefix',
      'address',
      'phoneNumber',
      'email',
      'website',
      'contactPersons',
      'supplierIds',
      'paymentTermsDays',
      'notes',
      'licenses',
      'bankDetails',
      'enforceFarmerCreditApproval',
      'isDefault',
      'isActive',
    ] as const;

    const updates: Record<string, any> = {};
    for (const f of allowedFields) {
      if (req.body[f] !== undefined) updates[f] = req.body[f];
    }
    if (req.body.defaultCreditLimit !== undefined) {
      updates.defaultCreditLimitPaise = toPaiseOptional(req.body.defaultCreditLimit) ?? 0;
    }

    const updated = await CompanyMaster.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'COMPANY_UPDATE',
      userId: req.user.id,
      collection: 'companymasters',
      documentId: updated!._id,
      before: before.toObject(),
      after: updated!.toObject(),
    });

    res.json(serializeCompanyMaster(updated, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[company PUT]');
  }
});

router.delete('/:id', requireAnyAdmin, requirePermission('roles:manage'), async (req: any, res) => {
  try {
    const company = await CompanyMaster.findById(req.params.id);
    if (!company) return res.status(404).json({ error: 'Company master not found' });
    const before = company.toObject();
    company.isActive = false;
    await company.save();

    await logAudit({
      tenantId: req.user.tenantId || 'shop',
      action: 'COMPANY_DELETE',
      userId: req.user.id,
      collection: 'companymasters',
      documentId: company._id,
      before,
      after: company.toObject(),
    });

    res.json({ message: 'Company deactivated', company: serializeCompanyMaster(company, req.user?.role) });
  } catch (err) {
    sendErpError(res, err, '[company DELETE]');
  }
});

export default router;
