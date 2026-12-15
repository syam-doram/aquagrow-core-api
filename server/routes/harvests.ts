/**
 * ERP Harvest Drafts & Harvest Settlements Route
 * Mounted at /api/harvests and /api/shop/harvests
 * Pond-level tracking (`pondId`) is optional for Shop ERP (Req 13).
 */
import express from 'express';
import mongoose from 'mongoose';
import { HarvestDraft } from '../db.js';
import { Buyer } from '../models/buyer.js';
import { ShopCulture } from '../models/culture.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { authenticate, requireAnyAdmin, requirePermission } from '../middleware/auth.js';
import { requireShopFarmer } from '../services/farmerCreditService.js';
import {
  approveAndSettleHarvest,
  createHarvestSettlement,
  recalculateHarvestDraft,
} from '../services/harvestSettlementService.js';
import { sendErpError } from '../services/erpErrors.js';
import {
  isFinancialAuthorized,
  serializeHarvestSettlement,
  serializeHarvestSettlements,
} from '../utils/serializer.js';

const router = express.Router();
router.use(authenticate);

// ── Harvest Settlement Subroutes (MUST precede /:id) ──────────────────────────
router.get('/settlements', requireAnyAdmin, requirePermission('harvests:review'), async (req: any, res) => {
  try {
    const filter: any = {};
    if (req.query.farmerId) filter.farmerId = req.query.farmerId;
    if (req.query.cultureId) filter.cultureId = req.query.cultureId;
    if (req.query.status) filter.status = req.query.status;
    if (req.query.buyerId) {
      if (!mongoose.Types.ObjectId.isValid(String(req.query.buyerId))) {
        return res.status(400).json({ error: 'Invalid buyerId filter', code: 'INVALID_BUYER_ID' });
      }
      filter.buyerId = req.query.buyerId;
    }
    if (req.query.settlementType && ['partial', 'final'].includes(String(req.query.settlementType))) {
      filter.settlementType = req.query.settlementType;
    }
    if (
      req.query.harvestArrangementType &&
      ['KAKATIYA_ARRANGED', 'FARMER_ARRANGED'].includes(String(req.query.harvestArrangementType))
    ) {
      filter.harvestArrangementType = req.query.harvestArrangementType;
    }
    if (
      req.query.paymentArrangement &&
      ['FULL_VIA_KAKATIYA', 'CREDIT_RECOVERY_ONLY', 'DIRECT_TO_FARMER'].includes(
        String(req.query.paymentArrangement)
      )
    ) {
      filter.paymentArrangement = req.query.paymentArrangement;
    }
    const rows = await HarvestSettlement.find(filter)
      .populate('farmerId', 'name farmerCode phoneNumber village')
      .populate('cultureId', 'cultureId cropType status')
      .populate('buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
      .sort({ harvestDate: -1, createdAt: -1 });
    res.json(serializeHarvestSettlements(rows, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[harvests/settlements GET]');
  }
});

router.get('/settlements/:id', requireAnyAdmin, requirePermission('harvests:review'), async (req: any, res) => {
  try {
    const doc = await HarvestSettlement.findById(req.params.id)
      .populate('farmerId', 'name farmerCode phoneNumber village address')
      .populate('cultureId', 'cultureId cropType status startDate expectedHarvestDate actualCompletionDate')
      .populate('buyerId', 'buyerCode buyerName companyName mobileNumber location isActive');
    if (!doc) return res.status(404).json({ error: 'Harvest settlement not found' });
    res.json(serializeHarvestSettlement(doc, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[harvests/settlements GET/:id]');
  }
});

// ── GET /settlements/:id/statement — printable harvest settlement statement ───
router.get('/settlements/:id/statement', requireAnyAdmin, requirePermission('harvests:review'), async (req: any, res) => {
  try {
    const doc: any = await HarvestSettlement.findById(req.params.id)
      .populate('farmerId', 'name farmerCode phoneNumber village address creditDueDays')
      .populate('cultureId', 'cultureId cropType status startDate expectedHarvestDate actualCompletionDate')
      .populate('buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
      .lean();
    if (!doc) return res.status(404).json({ error: 'Harvest settlement not found' });

    const financial = isFinancialAuthorized(req.user?.role);

    res.json({
      documentType: 'HARVEST_SETTLEMENT_STATEMENT',
      generatedAt: new Date().toISOString(),
      settlementNumber: doc.settlementNumber,
      settlementType: doc.settlementType || 'partial',
      harvestTypeLabel: doc.settlementType === 'final' ? 'Final Harvest' : 'Parcel Harvest',
      harvestArrangementType: doc.harvestArrangementType,
      paymentArrangement: doc.paymentArrangement,
      buyerSource: doc.buyerSource,
      status: doc.status,
      harvestDate: doc.harvestDate,
      shopAuthorizedToHandleProceeds: doc.shopAuthorizedToHandleProceeds !== false,
      farmer: doc.farmerId,
      culture: doc.cultureId || null,
      buyer: {
        buyerId: doc.buyerId?._id ? String(doc.buyerId._id) : doc.buyerId ? String(doc.buyerId) : undefined,
        buyerSource: doc.buyerSource || (doc.buyerId ? 'registered_master' : 'legacy_manual'),
        buyerCode: doc.buyerCodeSnapshot || doc.buyerId?.buyerCode,
        companyName: doc.buyerCompanyNameSnapshot || doc.buyerId?.companyName || doc.externalBuyerCompany,
        buyerName: doc.buyerName || doc.buyerId?.buyerName || doc.externalBuyerName,
        buyerPhone: doc.buyerPhone || doc.buyerId?.mobileNumber || doc.externalBuyerMobile,
        location: doc.buyerLocationSnapshot || doc.buyerId?.location || doc.externalBuyerLocation,
        buyerReference: doc.buyerReference,
      },
      produce: {
        species: doc.species,
        countPerKg: doc.countPerKg,
        weightKg: doc.weightKg,
        ratePerKgPaise: doc.ratePerKgPaise,
        grossValuePaise: doc.grossValuePaise,
      },
      creditContext: {
        farmerCreditOutstandingPaise: doc.farmerCreditOutstandingPaise ?? 0,
        medicineTotalPaise: doc.medicineTotalPaise || 0,
        feedTotalPaise: doc.feedTotalPaise || 0,
        otherCategoryTotalPaise: doc.otherCategoryTotalPaise || 0,
        totalPurchasedPaise: doc.totalPurchasedPaise || 0,
        previousRepaymentsPaise: doc.previousRepaymentsPaise || 0,
        approvedReturnsPaise: doc.approvedReturnsPaise || 0,
      },
      financialSeparation: {
        grossValuePaise: doc.grossValuePaise || 0,
        farmerCreditOutstandingPaise: doc.farmerCreditOutstandingPaise ?? 0,
        proposedCreditRecoveryPaise: doc.proposedCreditRecoveryPaise ?? doc.creditDeductedPaise ?? 0,
        expectedBuyerPaymentToFarmerPaise: doc.expectedBuyerPaymentToFarmerPaise ?? 0,
        expectedKakatiyaPayoutToFarmerPaise: doc.expectedKakatiyaPayoutToFarmerPaise ?? doc.netPayableToFarmerPaise ?? 0,
        ...(financial
          ? {
              buyerCommissionPaise: doc.buyerCommissionPaise ?? doc.commissionAmountPaise ?? 0,
              totalBuyerObligationPaise: doc.totalBuyerObligationPaise ?? doc.grossValuePaise ?? 0,
              expectedBuyerPaymentToKakatiyaPaise: doc.expectedBuyerPaymentToKakatiyaPaise ?? 0,
            }
          : { commissionRestricted: true }),
      },
      deductions: {
        ...(financial
          ? {
              commissionApplicable: Boolean(doc.commissionApplicable),
              commissionWaived: Boolean(doc.commissionWaived),
              commissionPercent: doc.commissionPercent || 0,
              appliedCommissionPercent: doc.appliedCommissionPercent ?? doc.commissionPercent ?? 0,
              defaultCommissionPercentSnapshot: doc.defaultCommissionPercentSnapshot,
              commissionOverridden: Boolean(doc.commissionOverridden),
              commissionOverrideReason: doc.commissionOverrideReason,
              commissionAmountPaise: doc.commissionAmountPaise || 0,
            }
          : { commissionRestricted: true }),
        authorizedExpenses: doc.authorizedExpenses || [],
        totalExpensesPaise: doc.totalExpensesPaise || 0,
        creditDeductedPaise: doc.creditDeductedPaise || 0,
      },
      totals: {
        netProceedsAfterChargesPaise: doc.netProceedsAfterChargesPaise ?? doc.grossValuePaise,
        netPayableToFarmerPaise: doc.netPayableToFarmerPaise,
        remainingRecoverableCreditPaise: doc.remainingRecoverableCreditPaise || 0,
        payoutMethod: doc.payoutMethod,
        settlementPaymentStatus: doc.settlementPaymentStatus || 'pending',
        payoutReference: doc.payoutReference,
      },
    });
  } catch (err) {
    sendErpError(res, err, '[harvests/settlements statement]');
  }
});

router.post('/settlements', requireAnyAdmin, requirePermission('harvests:review'), async (req: any, res) => {
  try {
    if (req.body?.closeCulture === true && !req.userPermissions?.has('cultures:manage')) {
      return res.status(403).json({
        error: 'Access denied. Closing a culture cycle requires cultures:manage permission.',
        code: 'CULTURE_CLOSE_FORBIDDEN',
      });
    }
    const result = await createHarvestSettlement({
      tenantId: req.user.tenantId || 'shop',
      ...req.body,
      allowCommissionOverride: isFinancialAuthorized(req.user?.role),
      requireRegisteredBuyer: true,
      requireCultureId: true,
      requireExplicitProceedsAuth: true,
      requirePhase2APostingLock: true,
      idempotencyKey: req.body?.idempotencyKey || req.headers['idempotency-key'],
      createdBy: req.user.id,
      createdByName: req.user?.name || req.user?.email || req.user?.id,
    });
    res.status(result._idempotent ? 200 : 201).json(serializeHarvestSettlement(result.settlement, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[harvests/settlements POST]');
  }
});

// ── PUT /settlements/:id — safe recalculation of unposted draft harvests only ──
router.put('/settlements/:id', requireAnyAdmin, requirePermission('harvests:review'), async (req: any, res) => {
  try {
    const result = await recalculateHarvestDraft({
      tenantId: req.user.tenantId || 'shop',
      ...req.body,
      settlementId: req.params.id,
      allowCommissionOverride: isFinancialAuthorized(req.user?.role),
      updatedBy: req.user.id,
      updatedByName: req.user?.name || req.user?.email || req.user?.id,
    });
    res.json(serializeHarvestSettlement(result.settlement, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[harvests/settlements PUT/:id]');
  }
});

router.put('/settlements/:id/approve', requireAnyAdmin, requirePermission('harvests:review'), async (req: any, res) => {
  try {
    if (req.body?.closeCulture === true && !req.userPermissions?.has('cultures:manage')) {
      return res.status(403).json({
        error: 'Access denied. Closing a culture cycle requires cultures:manage permission.',
        code: 'CULTURE_CLOSE_FORBIDDEN',
      });
    }
    const result = await approveAndSettleHarvest({
      tenantId: req.user.tenantId || 'shop',
      settlementId: req.params.id,
      payoutMethod: req.body?.payoutMethod,
      payoutReference: req.body?.payoutReference,
      shopAuthorizedToHandleProceeds: req.body?.shopAuthorizedToHandleProceeds,
      closeCulture: Boolean(req.body?.closeCulture),
      approvedBy: req.user.id,
    });
    res.json(serializeHarvestSettlement(result.settlement, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[harvests/settlements approve]');
  }
});

// ── POST / — staff submits harvest draft (pondId & optional external/registered buyer) ────
router.post('/', requirePermission('harvests:submit'), async (req: any, res) => {
  try {
    const {
      farmerId,
      farmerName,
      pondId,
      cultureId,
      buyerId,
      harvestArrangementType,
      externalBuyerName,
      externalBuyerMobile,
      externalBuyerCompany,
      externalBuyerLocation,
      paymentArrangement,
      settlementType,
      weightKg,
      date,
      notes,
    } = req.body;

    if (!farmerId) return res.status(400).json({ error: 'farmerId is required' });
    if (weightKg == null || Number(weightKg) <= 0) {
      return res.status(400).json({ error: 'weightKg must be a positive number' });
    }

    if (
      harvestArrangementType &&
      !['KAKATIYA_ARRANGED', 'FARMER_ARRANGED'].includes(String(harvestArrangementType))
    ) {
      return res.status(400).json({
        error: 'harvestArrangementType must be KAKATIYA_ARRANGED or FARMER_ARRANGED',
        code: 'INVALID_HARVEST_ARRANGEMENT',
      });
    }
    if (
      paymentArrangement &&
      !['FULL_VIA_KAKATIYA', 'CREDIT_RECOVERY_ONLY', 'DIRECT_TO_FARMER'].includes(String(paymentArrangement))
    ) {
      return res.status(400).json({
        error: 'Invalid paymentArrangement value',
        code: 'INVALID_PAYMENT_ARRANGEMENT',
      });
    }

    const arrangement: 'KAKATIYA_ARRANGED' | 'FARMER_ARRANGED' | undefined =
      harvestArrangementType === 'KAKATIYA_ARRANGED' || harvestArrangementType === 'FARMER_ARRANGED'
        ? harvestArrangementType
        : buyerId
          ? 'KAKATIYA_ARRANGED'
          : externalBuyerName
            ? 'FARMER_ARRANGED'
            : undefined;

    if (arrangement === 'KAKATIYA_ARRANGED' && !buyerId) {
      return res.status(400).json({
        error: 'Registered buyer selection is required for Kakatiya-arranged harvests.',
        code: 'BUYER_REQUIRED',
      });
    }
    if (arrangement === 'FARMER_ARRANGED' && !buyerId && !String(externalBuyerName || '').trim()) {
      return res.status(400).json({
        error: 'Select a registered buyer or enter the external buyer name.',
        code: 'EXTERNAL_BUYER_REQUIRED',
      });
    }

    const farmer = await requireShopFarmer(farmerId);

    if (cultureId) {
      if (!mongoose.Types.ObjectId.isValid(String(cultureId))) {
        return res.status(400).json({ error: 'Invalid cultureId format', code: 'INVALID_CULTURE_ID' });
      }
      const culture: any = await ShopCulture.findById(cultureId).select('_id farmerId cultureId status').lean();
      if (!culture) {
        return res.status(404).json({ error: 'Shop culture cycle not found', code: 'CULTURE_NOT_FOUND' });
      }
      if (String(culture.farmerId) !== String(farmer._id)) {
        return res.status(400).json({ error: 'Selected culture cycle does not belong to farmer', code: 'CULTURE_FARMER_MISMATCH' });
      }
      if (['closed', 'completed', 'cancelled'].includes(culture.status)) {
        return res.status(409).json({
          error: `Culture cycle ${culture.cultureId} is ${culture.status} and cannot accept new harvest entries.`,
          code: 'CULTURE_CLOSED',
        });
      }
    }

    let buyerDoc: any = null;
    if (buyerId) {
      if (!mongoose.Types.ObjectId.isValid(String(buyerId))) {
        return res.status(400).json({ error: 'Invalid buyerId format', code: 'INVALID_BUYER_ID' });
      }
      buyerDoc = await Buyer.findById(buyerId).select('_id buyerCode buyerName companyName mobileNumber location isActive').lean();
      if (!buyerDoc) {
        return res.status(404).json({ error: 'Registered buyer not found', code: 'BUYER_NOT_FOUND' });
      }
      if (buyerDoc.isActive === false) {
        return res.status(422).json({ error: 'Inactive buyer cannot be selected for new harvest drafts', code: 'BUYER_INACTIVE' });
      }
    }

    const cleanExtName = !buyerDoc && externalBuyerName ? String(externalBuyerName).trim() : undefined;
    const cleanExtMobile = !buyerDoc && externalBuyerMobile ? String(externalBuyerMobile).trim() : undefined;
    const cleanExtCompany = !buyerDoc && externalBuyerCompany ? String(externalBuyerCompany).trim() : undefined;
    const cleanExtLocation = !buyerDoc && externalBuyerLocation ? String(externalBuyerLocation).trim() : undefined;

    const draft = await HarvestDraft.create({
      tenantId: req.user.tenantId || 'shop',
      farmerId: String(farmer._id),
      farmerName: farmerName ?? farmer.name ?? '',
      ...(pondId ? { pondId: String(pondId).trim() } : {}),
      ...(cultureId ? { cultureId } : {}),
      settlementType: settlementType === 'final' ? 'final' : 'partial',
      ...(arrangement ? { harvestArrangementType: arrangement } : {}),
      ...(paymentArrangement ? { paymentArrangement } : {}),
      buyerSource: buyerDoc ? 'registered_master' : cleanExtName ? 'external_farmer_buyer' : 'legacy_manual',
      ...(buyerDoc
        ? {
            buyerId: buyerDoc._id,
            buyerCodeSnapshot: buyerDoc.buyerCode,
            buyerName: buyerDoc.buyerName,
            buyerPhone: buyerDoc.mobileNumber,
            buyerCompanyNameSnapshot: buyerDoc.companyName,
            buyerLocationSnapshot: buyerDoc.location,
          }
        : cleanExtName
          ? {
              externalBuyerName: cleanExtName,
              buyerName: cleanExtName,
              ...(cleanExtMobile ? { externalBuyerMobile: cleanExtMobile, buyerPhone: cleanExtMobile } : {}),
              ...(cleanExtCompany ? { externalBuyerCompany: cleanExtCompany, buyerCompanyNameSnapshot: cleanExtCompany } : {}),
              ...(cleanExtLocation ? { externalBuyerLocation: cleanExtLocation, buyerLocationSnapshot: cleanExtLocation } : {}),
            }
          : {}),
      weightKg: Number(weightKg),
      date: date ? new Date(date) : new Date(),
      notes: notes ?? '',
      status: 'draft',
      submittedBy: req.user.id,
      submittedByName: req.user.name ?? req.user.email ?? '',
    });

    res.status(201).json(draft);
  } catch (err) {
    sendErpError(res, err, '[harvests POST]');
  }
});

// ── GET / — owner lists all harvest drafts ────────────────────────────────────
router.get('/', requireAnyAdmin, requirePermission('harvests:review'), async (req, res) => {
  try {
    const filter: any = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.farmerId) filter.farmerId = req.query.farmerId;
    if (req.query.from || req.query.to) {
      filter.date = {};
      if (req.query.from) filter.date.$gte = new Date(req.query.from as string);
      if (req.query.to) filter.date.$lte = new Date(req.query.to as string);
    }
    const drafts = await HarvestDraft.find(filter).sort({ date: -1 });
    res.json(drafts);
  } catch (err) {
    sendErpError(res, err, '[harvests GET]');
  }
});

// ── GET /:id ──────────────────────────────────────────────────────────────────
router.get('/:id', requireAnyAdmin, requirePermission('harvests:review'), async (req, res) => {
  try {
    const draft = await HarvestDraft.findById(req.params.id);
    if (!draft) return res.status(404).json({ error: 'Harvest draft not found' });
    res.json(draft);
  } catch (err) {
    sendErpError(res, err, '[harvests GET/:id]');
  }
});

// ── PUT /:id/review — owner marks reviewed ────────────────────────────────────
router.put('/:id/review', requireAnyAdmin, requirePermission('harvests:review'), async (req: any, res) => {
  try {
    const { reviewNotes, status, cultureId } = req.body;
    const allowedStatus = ['draft', 'reviewed', 'settled', 'cancelled'];
    const newStatus = allowedStatus.includes(status) ? status : 'reviewed';

    const draft = await HarvestDraft.findByIdAndUpdate(
      req.params.id,
      {
        status: newStatus,
        reviewedBy: req.user.id,
        reviewNotes: reviewNotes ?? '',
        ...(cultureId ? { cultureId } : {}),
      },
      { new: true }
    );
    if (!draft) return res.status(404).json({ error: 'Harvest draft not found' });
    res.json(draft);
  } catch (err) {
    sendErpError(res, err, '[harvests review]');
  }
});

export default router;
