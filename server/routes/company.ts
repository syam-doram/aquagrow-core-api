/**
 * CompanyMaster Route — Shop Entity & Manufacturer Master
 * Mounted at /api/shop/company and /api/v1/shop/company
 */
import express from 'express';
import { CompanyMaster } from '../models/companyMaster.js';
import {
  authenticate,
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission,
} from '../middleware/auth.js';
import { isFinancialAuthorized } from '../utils/serializer.js';
import { logAudit } from '../utils/auditLog.js';
import { toPaiseOptional } from '../utils/money.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

function serializeCompany(doc: any, role?: string) {
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  if (!isFinancialAuthorized(role)) {
    delete obj.bankDetails;
    delete obj.gstin;
    delete obj.licenses;
    delete obj.enforceFarmerCreditApproval;
    delete obj.defaultCreditLimitPaise;
  }
  return obj;
}

router.get('/', requirePermission('products:view'), async (req: any, res) => {
  try {
    const filter: any = { isActive: true };
    if (req.query.recordType) filter.recordType = req.query.recordType;
    const companies = await CompanyMaster.find(filter).sort({ isDefault: -1, name: 1 });
    res.json(companies.map((c) => serializeCompany(c, req.user?.role)));
  } catch (err) {
    sendErpError(res, err, '[company GET]');
  }
});

router.post('/', requireAnyAdmin, requirePermission('roles:manage'), async (req: any, res) => {
  try {
    const {
      recordType,
      code,
      name,
      legalName,
      gstin,
      stateCode,
      invoicePrefix,
      address,
      phoneNumber,
      email,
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
      code: code ? String(code).trim().toUpperCase() : undefined,
      name: String(name).trim(),
      legalName: legalName ? String(legalName).trim() : undefined,
      gstin: gstin ? String(gstin).trim().toUpperCase() : undefined,
      stateCode,
      invoicePrefix: invoicePrefix ? String(invoicePrefix).trim().toUpperCase() : undefined,
      address,
      phoneNumber,
      email,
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

    res.status(201).json(serializeCompany(created, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[company POST]');
  }
});

router.put('/:id', requireAnyAdmin, requireFinancialAccess, requirePermission('roles:manage'), async (req: any, res) => {
  try {
    const before = await CompanyMaster.findById(req.params.id);
    if (!before) return res.status(404).json({ error: 'Company master not found' });

    const allowedFields = [
      'name',
      'legalName',
      'gstin',
      'stateCode',
      'invoicePrefix',
      'address',
      'phoneNumber',
      'email',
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

    res.json(serializeCompany(updated, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[company PUT]');
  }
});

export default router;
