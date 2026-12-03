/**
 * Shop Farmers Route — Canonical Shop ERP farmer identity, credit approvals, agreements & ledger
 * Mounted at /api/shop/farmers
 */
import express from 'express';
import { ShopFarmer } from '../models/shopFarmer.js';
import { LedgerEntry, Invoice, Payment } from '../db.js';
import {
  authenticate,
  requireAnyAdmin,
  requireAnyPermission,
  requireFinancialAccess,
  requirePermission,
} from '../middleware/auth.js';
import { serializeShopFarmer, serializeShopFarmers } from '../utils/serializer.js';
import { logAudit } from '../utils/auditLog.js';
import { fromPaise, toPaise, toPaiseOptional } from '../utils/money.js';
import {
  addFarmerAgreementDocument,
  normalizePhoneNumber,
  updateFarmerCreditApproval,
} from '../services/farmerCreditService.js';
import { recordPaymentOrCreditCollection } from '../services/billingService.js';
import { sendErpError } from '../services/erpErrors.js';

const router = express.Router();
router.use(authenticate);

// ── GET / — list shop farmers ─────────────────────────────────────────────────
router.get('/', requirePermission('farmers:view'), async (req: any, res) => {
  try {
    const filter: any = { isActive: true };
    if (req.query.q) {
      const regex = new RegExp(String(req.query.q).trim(), 'i');
      filter.$or = [{ name: regex }, { phoneNumber: regex }, { village: regex }];
    }
    const farmers = await ShopFarmer.find(filter)
      .sort({ name: 1 })
      .limit(Number(req.query.limit) || 200);
    const allowCredit = Boolean(
      req.userPermissions?.has('farmers:credit:manage') ||
      req.userPermissions?.has('finance:ledger:view')
    );
    res.json(serializeShopFarmers(farmers, req.user?.role, allowCredit));
  } catch (err) {
    sendErpError(res, err, '[shopFarmers GET]');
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
    const { name, phoneNumber, email, address, village, district, notes } = req.body;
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
    if (exists) return res.status(409).json({ error: 'Farmer with this phone number already exists' });

    const farmer = await ShopFarmer.create({
      tenantId: req.user.tenantId || 'shop',
      name: String(name).trim(),
      phoneNumber: cleanPhone,
      normalizedPhone: normPhone || undefined,
      email: email?.trim(),
      address: address?.trim(),
      village: village?.trim(),
      district: district?.trim(),
      notes: notes?.trim(),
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

    const { name, phoneNumber, email, address, village, district, notes, isActive } = req.body;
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
    if (email !== undefined)    updates.email = email ? String(email).trim() : undefined;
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

// ── GET/POST /:id/agreements — farmer agreement document references ──────────
router.get(
  '/:id/agreements',
  requireAnyAdmin,
  requireAnyPermission('farmers:credit:manage', 'farmers:edit', 'finance:ledger:view'),
  async (req: any, res) => {
  try {
    const farmer: any = await ShopFarmer.findById(req.params.id).select('name creditStatus creditApproval agreementDocs');
    if (!farmer) return res.status(404).json({ error: 'Farmer not found' });
    res.json({
      farmerId: farmer._id,
      name: farmer.name,
      creditStatus: farmer.creditStatus,
      creditApproval: farmer.creditApproval,
      agreementDocs: farmer.agreementDocs || [],
    });
  } catch (err) {
    sendErpError(res, err, '[shopFarmers agreements GET]');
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
    const farmer: any = await ShopFarmer.findById(req.params.id);
    if (!farmer) return res.status(404).json({ error: 'Farmer not found' });

    const { from, to } = req.query as Record<string, string>;
    const entryFilter: any = { farmerId: req.params.id };
    if (from || to) {
      entryFilter.entryDate = {};
      if (from) entryFilter.entryDate.$gte = new Date(from);
      if (to) entryFilter.entryDate.$lte = new Date(to);
    }

    const entries = await LedgerEntry.find(entryFilter).sort({ entryDate: 1, createdAt: 1 });
    let ledger: any[] = [];

    if (entries.length > 0) {
      ledger = entries.map((e: any) => {
        const amtPaise = e.amountPaise ?? toPaise(e.amount || 0);
        const isDebit = e.direction ? e.direction === 'DEBIT' : ['Sale', 'Purchase'].includes(e.type);
        return {
          type: e.type,
          direction: isDebit ? 'DEBIT' : 'CREDIT',
          date: e.entryDate || e.createdAt,
          description: e.notes || e.type,
          debitPaise: isDebit ? amtPaise : 0,
          creditPaise: isDebit ? 0 : amtPaise,
          debit: isDebit ? fromPaise(amtPaise) : 0,
          credit: isDebit ? 0 : fromPaise(amtPaise),
          referenceType: e.referenceType,
          referenceId: e.referenceId || e.relatedId,
          cultureId: e.cultureId,
        };
      });
    } else {
      // Backwards-compatible synthesis if older test/staging docs predate LedgerEntry creation
      const dateFilter: any = {};
      if (from || to) {
        dateFilter.createdAt = {};
        if (from) dateFilter.createdAt.$gte = new Date(from);
        if (to) dateFilter.createdAt.$lte = new Date(to);
      }

      const invoices = await Invoice.find({
        farmerId: req.params.id,
        status: { $ne: 'cancelled' },
        ...dateFilter,
      }).sort({ createdAt: 1 });

      const invoiceIds = invoices.map((i) => i._id);
      const payments = await Payment.find({
        $or: [
          { farmerId: req.params.id, ...dateFilter },
          { invoiceId: { $in: invoiceIds }, ...dateFilter },
        ],
      }).sort({ createdAt: 1 });

      for (const inv of invoices) {
        const amtPaise = (inv as any).totalAmountPaise ?? toPaise(inv.totalAmount || 0);
        ledger.push({
          type: 'Invoice',
          direction: 'DEBIT',
          date: inv.createdAt,
          description: `Sale Bill ${(inv as any).invoiceNumber || `#${inv._id.toString().slice(-6).toUpperCase()}`}`,
          debitPaise: amtPaise,
          creditPaise: 0,
          debit: fromPaise(amtPaise),
          credit: 0,
          invoiceId: inv._id,
          status: inv.status,
        });
      }

      for (const pmt of payments) {
        const amtPaise = (pmt as any).amountPaise ?? toPaise(pmt.amount || 0);
        ledger.push({
          type: 'Payment',
          direction: 'CREDIT',
          date: pmt.createdAt,
          description: `Payment Received (${pmt.method})`,
          debitPaise: 0,
          creditPaise: amtPaise,
          debit: 0,
          credit: fromPaise(amtPaise),
          paymentId: pmt._id,
          invoiceId: pmt.invoiceId,
        });
      }
      ledger.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
    }

    let runningBalancePaise = 0;
    for (const row of ledger) {
      runningBalancePaise += (row.debitPaise || 0) - (row.creditPaise || 0);
      row.balancePaise = runningBalancePaise;
      row.balance = fromPaise(runningBalancePaise);
    }

    const totalDebitPaise = ledger.reduce((s, r) => s + (r.debitPaise || 0), 0);
    const totalCreditPaise = ledger.reduce((s, r) => s + (r.creditPaise || 0), 0);
    const outstandingPaise = totalDebitPaise - totalCreditPaise;

    res.json({
      farmerId: farmer._id,
      farmerName: farmer.name,
      phoneNumber: farmer.phoneNumber,
      ledger,
      totalDebit: fromPaise(totalDebitPaise),
      totalCredit: fromPaise(totalCreditPaise),
      outstanding: fromPaise(outstandingPaise),
      totalDebitPaise,
      totalCreditPaise,
      outstandingPaise,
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
