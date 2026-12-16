/**
 * Buyers Route — Shop ERP Canonical Buyer Master
 * Mounted at /api/shop/buyers, /api/buyers, and /api/v1/shop/buyers
 *
 * Strictly scoped to Buyer Master CRUD, search, duplicate checks, status toggle,
 * agreement document references, financial confidentiality & immutable audit history.
 */
import express from 'express';
import mongoose from 'mongoose';
import { HarvestDraft } from '../db.js';
import { Buyer } from '../models/buyer.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { mergeCanonicalHarvestRecords } from '../services/harvestOperationalService.js';
import {
  projectHarvestForBuyer,
  summarizeCanonicalHarvestRecords,
} from '../services/harvestMultiAllocationEngine.js';
import { getBuyerPaymentProfileSummary } from '../services/buyerPaymentService.js';
import { AuditLog, logAudit } from '../utils/auditLog.js';
import {
  authenticate,
  requireAnyAdmin,
  requireAnyPermission,
  requireFinancialAccess,
  requirePermission,
} from '../middleware/auth.js';
import {
  isFinancialAuthorized,
  serializeBuyer,
  serializeBuyers,
} from '../utils/serializer.js';
import {
  allocateUniqueBuyerCode,
  detectBuyerDuplicates,
  normalizeBuyerPhone,
  sanitizeAuditSnapshotForBuyerRole,
  validateBuyerBankDetails,
  validateBuyerGstin,
  validateBuyerMobile,
  validateCommissionPercent,
  validatePaymentDueDays,
} from '../services/buyerService.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function canManageBuyerFinance(req: any): boolean {
  return Boolean(isFinancialAuthorized(req.user?.role) && req.userPermissions?.has('buyers:finance:manage'));
}

function hasNonEmptyBankInput(bank: any): boolean {
  if (!bank || typeof bank !== 'object') return false;
  return ['accountHolderName', 'bankName', 'accountNumber', 'ifscCode'].some(
    (k) => bank[k] !== undefined && bank[k] !== null && String(bank[k]).trim() !== ''
  );
}

// ── GET /check-duplicates — live duplicate detection (MUST precede /:id) ──────
router.get('/check-duplicates', requireAnyAdmin, requirePermission('buyers:view'), async (req: any, res) => {
  try {
    const tenantId = req.user?.tenantId || 'shop';
    const normPrimary = normalizeBuyerPhone(req.query.mobileNumber);
    const normAlt = normalizeBuyerPhone(req.query.alternateMobileNumber);
    const gstin = req.query.gstin ? String(req.query.gstin).trim().toUpperCase() : undefined;

    const result = await detectBuyerDuplicates({
      tenantId,
      excludeId: req.query.excludeId ? String(req.query.excludeId) : undefined,
      buyerName: req.query.buyerName ? String(req.query.buyerName) : undefined,
      companyName: req.query.companyName ? String(req.query.companyName) : undefined,
      location: req.query.location ? String(req.query.location) : undefined,
      normalizedMobile: normPrimary.length === 10 ? normPrimary : undefined,
      normalizedAlternateMobile: normAlt.length === 10 ? normAlt : undefined,
      gstin: gstin || undefined,
    });

    res.json({
      hasHardConflict: result.hardConflicts.length > 0,
      hasPotentialDuplicate: result.potentialDuplicates.length > 0,
      hardConflicts: result.hardConflicts,
      potentialDuplicates: result.potentialDuplicates,
    });
  } catch (err) {
    sendErpError(res, err, '[buyers check-duplicates GET]');
  }
});

// ── GET / — list buyers with search, filters, summary KPIs & pagination ───────
router.get('/', requirePermission('buyers:view'), async (req: any, res) => {
  try {
    const tenantId = req.user?.tenantId || 'shop';
    const filter: any = { tenantId };

    if (req.query.isActive === 'true') filter.isActive = true;
    else if (req.query.isActive === 'false') filter.isActive = false;

    if (req.query.location && String(req.query.location).trim()) {
      filter.location = new RegExp(escapeRegex(String(req.query.location).trim()), 'i');
    }

    if (req.query.q && String(req.query.q).trim()) {
      const qRaw = String(req.query.q).trim();
      const regex = new RegExp(escapeRegex(qRaw), 'i');
      const digitsOnly = normalizeBuyerPhone(qRaw);
      const searchOr: any[] = [
        { buyerName: regex },
        { buyerCode: regex },
        { companyName: regex },
        { mobileNumber: regex },
        { alternateMobileNumber: regex },
        { location: regex },
        { contactPerson: regex },
      ];
      if (digitsOnly) {
        searchOr.push({ normalizedMobile: new RegExp(escapeRegex(digitsOnly), 'i') });
      }
      filter.$or = searchOr;
    }

    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 25));

    const [buyers, filteredTotal, totalBuyers, activeBuyers, inactiveBuyers] = await Promise.all([
      Buyer.find(filter)
        .sort({ isActive: -1, buyerName: 1, createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Buyer.countDocuments(filter),
      Buyer.countDocuments({ tenantId }),
      Buyer.countDocuments({ tenantId, isActive: true }),
      Buyer.countDocuments({ tenantId, isActive: false }),
    ]);

    const allowFinance = canManageBuyerFinance(req);
    const items = serializeBuyers(buyers, req.user?.role, allowFinance);
    res.setHeader('X-Total-Count', String(filteredTotal));

    res.json({
      items,
      summary: { totalBuyers, activeBuyers, inactiveBuyers },
      total: filteredTotal,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(filteredTotal / limit)),
    });
  } catch (err) {
    sendErpError(res, err, '[buyers GET]');
  }
});

// ── GET /:id — buyer details ──────────────────────────────────────────────────
router.get('/:id', requirePermission('buyers:view'), async (req: any, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid buyer ID format', code: 'INVALID_BUYER_ID' });
    }
    const buyer = await Buyer.findById(req.params.id);
    if (!buyer) {
      return res.status(404).json({ error: 'Buyer not found', code: 'BUYER_NOT_FOUND' });
    }
    const allowFinance = canManageBuyerFinance(req);
    res.json(serializeBuyer(buyer, req.user?.role, allowFinance));
  } catch (err) {
    sendErpError(res, err, '[buyers GET/:id]');
  }
});

// ── GET /:id/harvests — Read-only linked harvest records for Buyer Profile ───
router.get(
  '/:id/harvests',
  requirePermission('buyers:view'),
  async (req: any, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ error: 'Invalid buyer ID format', code: 'INVALID_BUYER_ID' });
      }
      const buyer: any = await Buyer.findById(req.params.id).select('_id buyerCode buyerName').lean();
      if (!buyer) {
        return res.status(404).json({ error: 'Buyer not found', code: 'BUYER_NOT_FOUND' });
      }

      const draftQueryable =
        mongoose.connection.readyState === 1 || Boolean((HarvestDraft as any)?.find?.mock);
      const buyerMatchFilter = { $or: [{ buyerId: buyer._id }, { 'buyerAllocations.buyerId': buyer._id }] };
      const limitCount = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
      const [rows, draftRows] = await Promise.all([
        HarvestSettlement.find(buyerMatchFilter)
          .populate('farmerId', 'name farmerCode phoneNumber')
          .populate('cultureId', 'cultureId cropType status')
          .populate('buyerAllocations.buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
          .sort({ harvestDate: -1, createdAt: -1 })
          .limit(limitCount)
          .lean(),
        draftQueryable
          ? HarvestDraft.find(buyerMatchFilter)
              .populate('cultureId', 'cultureId cropType status')
              .populate('buyerAllocations.buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
              .sort({ date: -1, createdAt: -1 })
              .limit(limitCount)
              .lean()
          : Promise.resolve([]),
      ]);

      const merged = mergeCanonicalHarvestRecords({
        settlements: rows as any[],
        drafts: draftRows as any[],
        userRole: req.user?.role,
      });

      const projectedItems = merged.records
        .map((rec: any) => projectHarvestForBuyer(rec, String(buyer._id), req.user?.role))
        .filter(Boolean);
      const buyerSummary = summarizeCanonicalHarvestRecords(projectedItems);

      res.json({
        buyerId: String(buyer._id),
        buyerCode: buyer.buyerCode,
        buyerName: buyer.buyerName,
        total: projectedItems.length,
        items: projectedItems,
        summary: buyerSummary,
      });
    } catch (err) {
      sendErpError(res, err, '[buyers harvests GET]');
    }
  }
);

// ── GET /:id/payments — buyer payment summary, harvest receivables & transactions ─
router.get(
  '/:id/payments',
  requirePermission('buyers:view'),
  async (req: any, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ error: 'Invalid buyer ID format', code: 'INVALID_BUYER_ID' });
      }
      const buyer: any = await Buyer.findById(req.params.id).select('_id buyerCode buyerName').lean();
      if (!buyer) {
        return res.status(404).json({ error: 'Buyer not found', code: 'BUYER_NOT_FOUND' });
      }
      const profilePayments = await getBuyerPaymentProfileSummary(req.params.id, req.user?.role);
      res.json({
        buyerId: String(buyer._id),
        buyerCode: buyer.buyerCode,
        buyerName: buyer.buyerName,
        ...profilePayments,
      });
    } catch (err) {
      sendErpError(res, err, '[buyers payments GET]');
    }
  }
);

// ── GET /:id/audit-history — chronological buyer modification trail ───────────
router.get(
  '/:id/audit-history',
  requireAnyAdmin,
  requireAnyPermission('buyers:view', 'audit:view'),
  async (req: any, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ error: 'Invalid buyer ID format', code: 'INVALID_BUYER_ID' });
      }
      const buyer: any = await Buyer.findById(req.params.id).select('_id buyerCode buyerName').lean();
      if (!buyer) {
        return res.status(404).json({ error: 'Buyer not found', code: 'BUYER_NOT_FOUND' });
      }

      const logs = await AuditLog.find({
        collection: 'buyers',
        documentId: buyer._id,
      })
        .sort({ createdAt: -1 })
        .limit(Math.min(200, Number(req.query.limit) || 100))
        .lean();

      const allowFinance = canManageBuyerFinance(req);
      const safeLogs = logs.map((entry: any) => {
        if (allowFinance) return entry;
        const meta = entry.metadata ? { ...entry.metadata } : undefined;
        if (meta && Array.isArray(meta.changedFields)) {
          meta.changedFields = meta.changedFields.map((cf: any) => {
            if (['defaultCommissionPercent', 'paymentDueDays', 'bankDetails'].includes(cf.field)) {
              return {
                field: cf.field,
                oldValue: '[REDACTED_FINANCIAL]',
                newValue: '[REDACTED_FINANCIAL]',
              };
            }
            return cf;
          });
        }
        return {
          ...entry,
          before: sanitizeAuditSnapshotForBuyerRole(entry.before, false),
          after: sanitizeAuditSnapshotForBuyerRole(entry.after, false),
          ...(meta ? { metadata: meta } : {}),
        };
      });

      res.json({
        buyerId: String(buyer._id),
        buyerCode: buyer.buyerCode,
        buyerName: buyer.buyerName,
        total: safeLogs.length,
        logs: safeLogs,
      });
    } catch (err) {
      sendErpError(res, err, '[buyers audit-history GET]');
    }
  }
);

// ── POST / — create buyer master entry ────────────────────────────────────────
router.post('/', requireAnyAdmin, requirePermission('buyers:create'), async (req: any, res) => {
  try {
    const tenantId = req.user?.tenantId || 'shop';
    const allowFinance = canManageBuyerFinance(req);

    const {
      buyerName,
      companyName,
      mobileNumber,
      alternateMobileNumber,
      contactPerson,
      location,
      officeAddress,
      factoryAddress,
      gstin,
      defaultCommissionPercent,
      paymentDueDays,
      bankDetails,
      agreementDocuments,
      notes,
      allowPotentialDuplicate,
    } = req.body || {};

    if (!buyerName || !String(buyerName).trim()) {
      return res.status(400).json({ error: 'Buyer name is required.', code: 'BUYER_NAME_REQUIRED' });
    }

    const touchedFinance =
      (defaultCommissionPercent !== undefined && defaultCommissionPercent !== null && defaultCommissionPercent !== '') ||
      (paymentDueDays !== undefined && paymentDueDays !== null && paymentDueDays !== '') ||
      hasNonEmptyBankInput(bankDetails);

    if (touchedFinance && !allowFinance) {
      return res.status(403).json({
        error: 'Commission percentage, payment terms, and bank details can only be configured by authorized Finance roles.',
        code: 'BUYER_FINANCE_RESTRICTED',
      });
    }

    const primaryMob = validateBuyerMobile(mobileNumber, 'Mobile number', true);
    const altMob = validateBuyerMobile(alternateMobileNumber, 'Alternate mobile number', false);
    if (altMob.normalized && altMob.normalized === primaryMob.normalized) {
      return res.status(400).json({
        error: 'Alternate mobile number must differ from primary mobile number.',
        code: 'INVALID_MOBILE_NUMBER',
      });
    }

    const cleanGstin = validateBuyerGstin(gstin);
    const cleanCommission = allowFinance ? validateCommissionPercent(defaultCommissionPercent) : undefined;
    const cleanDueDays = allowFinance ? validatePaymentDueDays(paymentDueDays) : undefined;
    const cleanBank = allowFinance ? validateBuyerBankDetails(bankDetails) : undefined;

    const dupCheck = await detectBuyerDuplicates({
      tenantId,
      buyerName: String(buyerName).trim(),
      companyName: companyName ? String(companyName).trim() : undefined,
      location: location ? String(location).trim() : undefined,
      normalizedMobile: primaryMob.normalized,
      normalizedAlternateMobile: altMob.normalized,
      gstin: cleanGstin,
    });

    if (dupCheck.hardConflicts.length > 0) {
      const first = dupCheck.hardConflicts[0];
      return res.status(409).json({
        error: `Duplicate buyer detected: "${first.buyerName}" (${first.buyerCode}) — ${first.reason}.`,
        code: first.reason.includes('GSTIN') ? 'DUPLICATE_BUYER_GSTIN' : 'DUPLICATE_BUYER_MOBILE',
        conflicts: dupCheck.hardConflicts,
      });
    }

    if (dupCheck.potentialDuplicates.length > 0 && !allowPotentialDuplicate) {
      const first = dupCheck.potentialDuplicates[0];
      return res.status(409).json({
        error: `Potential duplicate buyer found: "${first.buyerName}" (${first.buyerCode}) — ${first.reason}. Review existing buyer or confirm override.`,
        code: 'POTENTIAL_DUPLICATE_BUYER',
        potentialDuplicates: dupCheck.potentialDuplicates,
      });
    }

    const normalizedAgrDocs = Array.isArray(agreementDocuments)
      ? agreementDocuments
          .filter((d: any) => d && (d.title || d.documentNumber))
          .map((d: any) => ({
            documentType: d.documentType || 'procurement_agreement',
            documentNumber: d.documentNumber ? String(d.documentNumber).trim() : undefined,
            title: String(d.title || d.documentNumber || 'Buyer Agreement').trim(),
            fileUrl: d.fileUrl ? String(d.fileUrl).trim() : undefined,
            signedAt: d.signedAt ? new Date(d.signedAt) : undefined,
            validUntil: d.validUntil ? new Date(d.validUntil) : undefined,
            status: d.status || 'verified',
            notes: d.notes ? String(d.notes).trim() : undefined,
            uploadedBy: req.user.id,
            uploadedAt: new Date(),
          }))
      : [];

    const buyerCode = await allocateUniqueBuyerCode(tenantId);

    const created = await Buyer.create({
      tenantId,
      buyerCode,
      buyerName: String(buyerName).trim(),
      companyName: companyName ? String(companyName).trim() : undefined,
      mobileNumber: primaryMob.clean,
      normalizedMobile: primaryMob.normalized,
      alternateMobileNumber: altMob.clean,
      normalizedAlternateMobile: altMob.normalized,
      contactPerson: contactPerson ? String(contactPerson).trim() : undefined,
      location: location ? String(location).trim() : undefined,
      officeAddress: officeAddress ? String(officeAddress).trim() : undefined,
      factoryAddress: factoryAddress ? String(factoryAddress).trim() : undefined,
      gstin: cleanGstin,
      ...(allowFinance && cleanCommission !== undefined ? { defaultCommissionPercent: cleanCommission } : {}),
      ...(allowFinance && cleanDueDays !== undefined ? { paymentDueDays: cleanDueDays } : {}),
      ...(allowFinance && cleanBank ? { bankDetails: cleanBank } : {}),
      agreementDocuments: normalizedAgrDocs,
      notes: notes ? String(notes).trim() : undefined,
      isActive: true,
      createdBy: req.user.id,
      updatedBy: req.user.id,
    });

    await logAudit({
      tenantId,
      action: 'BUYER_CREATE',
      userId: req.user.id,
      collection: 'buyers',
      documentId: created._id,
      before: null,
      after: created.toObject(),
      reason: 'Buyer master profile registered',
      metadata: {
        updatedByName: req.user?.name || req.user?.email || req.user?.id,
        updatedAt: new Date().toISOString(),
      },
    });

    res.status(201).json(serializeBuyer(created, req.user?.role, allowFinance));
  } catch (err) {
    sendErpError(res, err, '[buyers POST]');
  }
});

// ── PUT /:id — update buyer details (code immutable; finance guarded) ─────────
router.put('/:id', requireAnyAdmin, requireAnyPermission('buyers:edit', 'buyers:finance:manage'), async (req: any, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid buyer ID format', code: 'INVALID_BUYER_ID' });
    }
    const before: any = await Buyer.findById(req.params.id);
    if (!before) {
      return res.status(404).json({ error: 'Buyer not found', code: 'BUYER_NOT_FOUND' });
    }

    const canEditProfile = Boolean(req.userPermissions?.has('buyers:edit'));
    const allowFinance = canManageBuyerFinance(req);
    const body = req.body || {};

    if (
      body.buyerCode !== undefined &&
      String(body.buyerCode).trim().toUpperCase() !== String(before.buyerCode).toUpperCase()
    ) {
      return res.status(400).json({
        error: 'Buyer code is permanent and cannot be modified.',
        code: 'BUYER_CODE_IMMUTABLE',
      });
    }

    const financeTouched =
      body.defaultCommissionPercent !== undefined ||
      body.paymentDueDays !== undefined ||
      body.bankDetails !== undefined;

    if (financeTouched && !allowFinance) {
      return res.status(403).json({
        error: 'Commission percentage, payment due days, and bank details can only be modified by authorized Finance roles.',
        code: 'BUYER_FINANCE_RESTRICTED',
      });
    }

    const profileKeys = [
      'buyerName',
      'companyName',
      'mobileNumber',
      'alternateMobileNumber',
      'contactPerson',
      'location',
      'officeAddress',
      'factoryAddress',
      'gstin',
      'notes',
      'isActive',
    ];
    if (!canEditProfile && profileKeys.some((k) => body[k] !== undefined)) {
      return res.status(403).json({
        error: 'Missing buyers:edit permission to modify general buyer details.',
        code: 'PERMISSION_DENIED',
      });
    }

    const updates: Record<string, any> = { updatedBy: req.user.id };

    if (canEditProfile) {
      if (body.buyerName !== undefined) {
        if (!String(body.buyerName).trim()) {
          return res.status(400).json({ error: 'Buyer name cannot be empty.', code: 'BUYER_NAME_REQUIRED' });
        }
        updates.buyerName = String(body.buyerName).trim();
      }
      if (body.companyName !== undefined) updates.companyName = body.companyName ? String(body.companyName).trim() : '';
      if (body.mobileNumber !== undefined) {
        const prim = validateBuyerMobile(body.mobileNumber, 'Mobile number', true);
        updates.mobileNumber = prim.clean;
        updates.normalizedMobile = prim.normalized;
      }
      if (body.alternateMobileNumber !== undefined) {
        const alt = validateBuyerMobile(body.alternateMobileNumber, 'Alternate mobile number', false);
        const effPrimaryNorm = updates.normalizedMobile ?? before.normalizedMobile;
        if (alt.normalized && alt.normalized === effPrimaryNorm) {
          return res.status(400).json({
            error: 'Alternate mobile number must differ from primary mobile number.',
            code: 'INVALID_MOBILE_NUMBER',
          });
        }
        updates.alternateMobileNumber = alt.clean || '';
        updates.normalizedAlternateMobile = alt.normalized || undefined;
      }
      if (body.contactPerson !== undefined) updates.contactPerson = body.contactPerson ? String(body.contactPerson).trim() : '';
      if (body.location !== undefined) updates.location = body.location ? String(body.location).trim() : '';
      if (body.officeAddress !== undefined) updates.officeAddress = body.officeAddress ? String(body.officeAddress).trim() : '';
      if (body.factoryAddress !== undefined) updates.factoryAddress = body.factoryAddress ? String(body.factoryAddress).trim() : '';
      if (body.gstin !== undefined) updates.gstin = validateBuyerGstin(body.gstin) || '';
      if (body.notes !== undefined) updates.notes = body.notes ? String(body.notes).trim() : '';
      if (body.isActive !== undefined) {
        updates.isActive = Boolean(body.isActive);
        if (!updates.isActive) {
          updates.deactivatedAt = new Date();
          updates.deactivatedBy = req.user.id;
        } else {
          updates.deactivatedAt = undefined;
          updates.deactivatedBy = undefined;
        }
      }
    }

    if (allowFinance) {
      if (body.defaultCommissionPercent !== undefined) {
        const comm = validateCommissionPercent(body.defaultCommissionPercent);
        updates.defaultCommissionPercent = comm ?? null;
      }
      if (body.paymentDueDays !== undefined) {
        const due = validatePaymentDueDays(body.paymentDueDays);
        updates.paymentDueDays = due ?? 0;
      }
      if (body.bankDetails !== undefined) {
        const bank = validateBuyerBankDetails(body.bankDetails);
        updates.bankDetails = bank || {};
      }
    }

    const dupCheck = await detectBuyerDuplicates({
      tenantId: before.tenantId || req.user?.tenantId || 'shop',
      excludeId: String(before._id),
      buyerName: updates.buyerName ?? before.buyerName,
      companyName: updates.companyName !== undefined ? updates.companyName : before.companyName,
      location: updates.location !== undefined ? updates.location : before.location,
      normalizedMobile: updates.normalizedMobile ?? before.normalizedMobile,
      normalizedAlternateMobile:
        'normalizedAlternateMobile' in updates
          ? updates.normalizedAlternateMobile
          : before.normalizedAlternateMobile,
      gstin: updates.gstin !== undefined ? updates.gstin || undefined : before.gstin,
    });

    if (dupCheck.hardConflicts.length > 0) {
      const first = dupCheck.hardConflicts[0];
      return res.status(409).json({
        error: `Duplicate buyer conflict with "${first.buyerName}" (${first.buyerCode}): ${first.reason}.`,
        code: first.reason.includes('GSTIN') ? 'DUPLICATE_BUYER_GSTIN' : 'DUPLICATE_BUYER_MOBILE',
        conflicts: dupCheck.hardConflicts,
      });
    }

    if (dupCheck.potentialDuplicates.length > 0 && !body.allowPotentialDuplicate) {
      const first = dupCheck.potentialDuplicates[0];
      return res.status(409).json({
        error: `Potential duplicate buyer found: "${first.buyerName}" (${first.buyerCode}) — ${first.reason}.`,
        code: 'POTENTIAL_DUPLICATE_BUYER',
        potentialDuplicates: dupCheck.potentialDuplicates,
      });
    }

    const beforePlain = before.toObject();
    const unsetFields: Record<string, 1> = {};
    const setFields: Record<string, any> = {};
    for (const [k, v] of Object.entries(updates)) {
      if (v === undefined) unsetFields[k] = 1;
      else setFields[k] = v;
    }

    const updated: any = await Buyer.findByIdAndUpdate(
      req.params.id,
      {
        $set: setFields,
        ...(Object.keys(unsetFields).length > 0 ? { $unset: unsetFields } : {}),
      },
      { new: true, runValidators: true }
    );

    const changedFields: Array<{ field: string; oldValue: any; newValue: any }> = [];
    for (const [k, nextVal] of Object.entries(updates)) {
      if (['updatedBy', 'normalizedMobile', 'normalizedAlternateMobile', 'deactivatedAt', 'deactivatedBy'].includes(k)) {
        continue;
      }
      const prevStr = JSON.stringify(beforePlain[k] ?? null);
      const nextStr = JSON.stringify(nextVal === '' || nextVal === undefined ? null : nextVal);
      if (prevStr !== nextStr) {
        changedFields.push({
          field: k,
          oldValue: beforePlain[k] ?? null,
          newValue: nextVal === '' || nextVal === undefined ? null : nextVal,
        });
      }
    }

    await logAudit({
      tenantId: before.tenantId || req.user?.tenantId || 'shop',
      action: 'BUYER_UPDATE',
      userId: req.user.id,
      collection: 'buyers',
      documentId: updated._id,
      before: beforePlain,
      after: updated.toObject(),
      reason: body.reason ? String(body.reason).trim() : 'Buyer master profile updated',
      metadata: {
        updatedByName: req.user?.name || req.user?.email || req.user?.id,
        updatedAt: new Date().toISOString(),
        changedFields,
      },
    });

    res.json(serializeBuyer(updated, req.user?.role, allowFinance));
  } catch (err) {
    sendErpError(res, err, '[buyers PUT/:id]');
  }
});

// ── PATCH /:id/finance — Authorized Finance update for commission, terms & bank ─
router.patch(
  '/:id/finance',
  requireAnyAdmin,
  requireFinancialAccess,
  requirePermission('buyers:finance:manage'),
  async (req: any, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ error: 'Invalid buyer ID format', code: 'INVALID_BUYER_ID' });
      }
      const before: any = await Buyer.findById(req.params.id);
      if (!before) {
        return res.status(404).json({ error: 'Buyer not found', code: 'BUYER_NOT_FOUND' });
      }

      const body = req.body || {};
      const updates: Record<string, any> = { updatedBy: req.user.id };

      if (body.defaultCommissionPercent !== undefined) {
        const comm = validateCommissionPercent(body.defaultCommissionPercent);
        updates.defaultCommissionPercent = comm ?? null;
      }
      if (body.paymentDueDays !== undefined) {
        const due = validatePaymentDueDays(body.paymentDueDays);
        updates.paymentDueDays = due ?? 0;
      }
      if (body.bankDetails !== undefined) {
        updates.bankDetails = validateBuyerBankDetails(body.bankDetails) || {};
      }

      const beforePlain = before.toObject();
      const updated: any = await Buyer.findByIdAndUpdate(
        req.params.id,
        { $set: updates },
        { new: true, runValidators: true }
      );

      const changedFields: Array<{ field: string; oldValue: any; newValue: any }> = [];
      for (const field of ['defaultCommissionPercent', 'paymentDueDays', 'bankDetails']) {
        if (updates[field] !== undefined && JSON.stringify(beforePlain[field] ?? null) !== JSON.stringify(updates[field])) {
          changedFields.push({ field, oldValue: beforePlain[field] ?? null, newValue: updates[field] });
        }
      }

      await logAudit({
        tenantId: before.tenantId || req.user?.tenantId || 'shop',
        action: 'BUYER_FINANCE_UPDATE',
        userId: req.user.id,
        collection: 'buyers',
        documentId: updated._id,
        before: beforePlain,
        after: updated.toObject(),
        reason: body.reason ? String(body.reason).trim() : 'Buyer commission & bank details updated',
        metadata: {
          updatedByName: req.user?.name || req.user?.email || req.user?.id,
          updatedAt: new Date().toISOString(),
          changedFields,
        },
      });

      res.json(serializeBuyer(updated, req.user?.role, true));
    } catch (err) {
      sendErpError(res, err, '[buyers PATCH/:id/finance]');
    }
  }
);

// ── PATCH /:id/status — Activate / Deactivate Buyer (soft toggle only) ────────
router.patch('/:id/status', requireAnyAdmin, requirePermission('buyers:edit'), async (req: any, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid buyer ID format', code: 'INVALID_BUYER_ID' });
    }
    const before: any = await Buyer.findById(req.params.id);
    if (!before) {
      return res.status(404).json({ error: 'Buyer not found', code: 'BUYER_NOT_FOUND' });
    }

    if (typeof req.body?.isActive !== 'boolean') {
      return res.status(400).json({ error: 'isActive boolean is required.', code: 'INVALID_STATUS_PAYLOAD' });
    }
    const nextActive = req.body.isActive;
    const reason = req.body?.reason ? String(req.body.reason).trim() : undefined;

    const beforePlain = before.toObject();
    before.isActive = nextActive;
    before.statusReason = reason || (nextActive ? 'Reactivated by Admin' : 'Deactivated by Admin');
    before.updatedBy = req.user.id;
    if (!nextActive) {
      before.deactivatedAt = new Date();
      before.deactivatedBy = req.user.id;
    } else {
      before.deactivatedAt = undefined;
      before.deactivatedBy = undefined;
    }
    await before.save();

    await logAudit({
      tenantId: before.tenantId || req.user?.tenantId || 'shop',
      action: nextActive ? 'BUYER_ACTIVATE' : 'BUYER_DEACTIVATE',
      userId: req.user.id,
      collection: 'buyers',
      documentId: before._id,
      before: beforePlain,
      after: before.toObject(),
      reason: before.statusReason,
      metadata: {
        updatedByName: req.user?.name || req.user?.email || req.user?.id,
        updatedAt: new Date().toISOString(),
        changedFields: [{ field: 'isActive', oldValue: beforePlain.isActive, newValue: nextActive }],
      },
    });

    res.json(serializeBuyer(before, req.user?.role, canManageBuyerFinance(req)));
  } catch (err) {
    sendErpError(res, err, '[buyers PATCH/:id/status]');
  }
});

// ── POST /:id/agreements — Add agreement document reference ───────────────────
router.post(
  '/:id/agreements',
  requireAnyAdmin,
  requireAnyPermission('buyers:edit', 'buyers:finance:manage'),
  async (req: any, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ error: 'Invalid buyer ID format', code: 'INVALID_BUYER_ID' });
      }
      const buyer: any = await Buyer.findById(req.params.id);
      if (!buyer) {
        return res.status(404).json({ error: 'Buyer not found', code: 'BUYER_NOT_FOUND' });
      }

      const { title, documentType, documentNumber, fileUrl, signedAt, validUntil, status, notes } = req.body || {};
      if (!title && !documentNumber) {
        return res.status(400).json({
          error: 'Agreement title or document number is required.',
          code: 'AGREEMENT_TITLE_REQUIRED',
        });
      }

      const beforePlain = buyer.toObject();
      buyer.agreementDocuments = Array.isArray(buyer.agreementDocuments) ? buyer.agreementDocuments : [];
      buyer.agreementDocuments.push({
        documentType: documentType || 'procurement_agreement',
        documentNumber: documentNumber ? String(documentNumber).trim() : undefined,
        title: String(title || documentNumber).trim(),
        fileUrl: fileUrl ? String(fileUrl).trim() : undefined,
        signedAt: signedAt ? new Date(signedAt) : undefined,
        validUntil: validUntil ? new Date(validUntil) : undefined,
        status: status || 'verified',
        notes: notes ? String(notes).trim() : undefined,
        uploadedBy: req.user.id,
        uploadedAt: new Date(),
      });
      buyer.updatedBy = req.user.id;
      await buyer.save();

      await logAudit({
        tenantId: buyer.tenantId || req.user?.tenantId || 'shop',
        action: 'BUYER_AGREEMENT_ADD',
        userId: req.user.id,
        collection: 'buyers',
        documentId: buyer._id,
        before: beforePlain,
        after: buyer.toObject(),
        reason: `Added agreement reference: ${String(title || documentNumber).trim()}`,
        metadata: {
          updatedByName: req.user?.name || req.user?.email || req.user?.id,
          updatedAt: new Date().toISOString(),
        },
      });

      res.status(201).json(serializeBuyer(buyer, req.user?.role, canManageBuyerFinance(req)));
    } catch (err) {
      sendErpError(res, err, '[buyers agreements POST]');
    }
  }
);

// ── DELETE /:id — Hard delete strictly forbidden to preserve history ──────────
router.delete('/:id', requireAnyAdmin, requirePermission('buyers:edit'), (_req, res) => {
  res.status(405).json({
    error: 'Historical buyers cannot be hard-deleted. Use deactivate (PATCH /status) instead.',
    code: 'BUYER_HARD_DELETE_FORBIDDEN',
  });
});

export default router;
