/**
 * ERP Harvest Drafts & Harvest Settlements Route
 * Mounted at /api/harvests and /api/shop/harvests
 * Pond-level tracking (`pondId`) is optional for Shop ERP (Req 13).
 */
import express from 'express';
import mongoose from 'mongoose';
import { AdminUser as CoreAdminUser, HarvestDraft } from '../db.js';
import { AdminUser as StaffUser } from '../models/adminUser.js';
import { Buyer } from '../models/buyer.js';
import { ShopCulture } from '../models/culture.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { authenticate, requireAnyAdmin, requireAnyPermission, requirePermission } from '../middleware/auth.js';
import { requireShopFarmer } from '../services/farmerCreditService.js';
import {
  linkExternalCustomerToShopFarmer,
  listExternalHarvestCustomers,
  resolveOrRegisterExternalHarvestCustomer,
} from '../services/externalHarvestCustomerService.js';
import {
  approveAndSettleHarvest,
  createHarvestSettlement,
  recalculateHarvestDraft,
} from '../services/harvestSettlementService.js';
import {
  applyPostApprovalOperationalCorrection,
  approveOperationalHarvest,
  assignOperationalHarvestStaff,
  cancelOperationalHarvest,
  createInitialOperationalHarvest,
  getOperationalHarvestById,
  listOperationalHarvests,
  requestOperationalHarvestCorrection,
  saveOperationalHarvestProgress,
  startOperationalHarvest,
  submitOperationalHarvestForReview,
} from '../services/harvestOperationalService.js';
import { sendErpError } from '../services/erpErrors.js';
import {
  isFinancialAuthorized,
  serializeHarvestSettlement,
  serializeHarvestSettlements,
  serializeOperationalHarvest,
} from '../utils/serializer.js';

const router = express.Router();
router.use(authenticate);

// ── Stage C/D/E Operational Harvest Lifecycle Subroutes (MUST precede /:id) ───

router.get('/operations/assignable-staff', requireAnyPermission('harvests:view', 'harvests:create', 'harvests:assign'), async (_req: any, res) => {
  try {
    const [staffUsers, adminUsers] = await Promise.all([
      StaffUser.find({ active: { $ne: false } }).select('_id name role').sort({ name: 1 }).lean(),
      CoreAdminUser.find({
        isActive: { $ne: false },
        role: { $in: ['owner', 'super_admin', 'admin', 'operations_admin', 'sales_admin', 'inventory_admin'] },
      })
        .select('_id name role')
        .sort({ name: 1 })
        .lean(),
    ]);
    const list = [
      ...(staffUsers as any[]).map((u) => ({ _id: String(u._id), name: u.name, role: u.role, userType: 'staff' })),
      ...(adminUsers as any[]).map((u) => ({ _id: String(u._id), name: u.name, role: u.role, userType: 'admin' })),
    ];
    res.json({ staff: list });
  } catch (err) {
    sendErpError(res, err, '[harvests/operations assignable-staff]');
  }
});

router.get('/operations', requirePermission('harvests:view'), async (req: any, res) => {
  try {
    const result = await listOperationalHarvests({
      statusGroup: req.query.statusGroup ? String(req.query.statusGroup) : undefined,
      operationalStatus: req.query.operationalStatus ? String(req.query.operationalStatus) : undefined,
      farmerType: req.query.farmerType ? String(req.query.farmerType) : undefined,
      farmerId: req.query.farmerId ? String(req.query.farmerId) : undefined,
      externalFarmerId: req.query.externalFarmerId ? String(req.query.externalFarmerId) : undefined,
      cultureId: req.query.cultureId ? String(req.query.cultureId) : undefined,
      settlementType: req.query.settlementType ? String(req.query.settlementType) : undefined,
      assignedStaffId: req.query.assignedStaffId ? String(req.query.assignedStaffId) : undefined,
      harvestReference: req.query.harvestReference ? String(req.query.harvestReference) : undefined,
      from: req.query.from ? String(req.query.from) : undefined,
      to: req.query.to ? String(req.query.to) : undefined,
      q: req.query.q ? String(req.query.q) : undefined,
      userRole: req.user?.role,
    });
    res.json(result);
  } catch (err) {
    sendErpError(res, err, '[harvests/operations GET]');
  }
});

// ── Phase B: Outside Farmer Harvest Customers (MUST precede /:id) ─────────────

router.get('/outside-customers', requirePermission('harvests:view'), async (req: any, res) => {
  try {
    const items = await listExternalHarvestCustomers({
      q: req.query.q ? String(req.query.q) : undefined,
      linked: req.query.linked === 'linked' || req.query.linked === 'unlinked' ? req.query.linked : 'all',
      limit: req.query.limit ? Number(req.query.limit) : 100,
    });
    res.json({ items, total: items.length });
  } catch (err) {
    sendErpError(res, err, '[harvests/outside-customers GET]');
  }
});

router.post('/outside-customers', requireAnyPermission('harvests:create', 'harvests:submit'), async (req: any, res) => {
  try {
    const out = await resolveOrRegisterExternalHarvestCustomer({
      tenantId: req.user?.tenantId || 'shop',
      name: req.body?.name,
      mobileNumber: req.body?.mobileNumber,
      village: req.body?.village,
      address: req.body?.address,
      notes: req.body?.notes,
      actorId: req.user.id,
      actorName: req.user?.name || req.user?.email || req.user.id,
    });
    res.status(out.created ? 201 : 200).json(out);
  } catch (err) {
    sendErpError(res, err, '[harvests/outside-customers POST]');
  }
});

router.get('/outside-customers/:id/history', requirePermission('harvests:view'), async (req: any, res) => {
  try {
    const items = await listExternalHarvestCustomers({ limit: 200 });
    const customer = items.find((c: any) => String(c._id) === String(req.params.id));
    if (!customer) {
      return res.status(404).json({ error: 'Outside farmer customer not found', code: 'EXTERNAL_FARMER_NOT_FOUND' });
    }
    const harvestsRes = await listOperationalHarvests({
      externalFarmerId: String(req.params.id),
      userRole: req.user?.role,
    });
    res.json({ customer, ...harvestsRes });
  } catch (err) {
    sendErpError(res, err, '[harvests/outside-customers history GET]');
  }
});

router.post(
  '/outside-customers/:id/link-farmer',
  requireAnyAdmin,
  requirePermission('farmers:edit'),
  async (req: any, res) => {
    try {
      const result = await linkExternalCustomerToShopFarmer({
        externalFarmerId: req.params.id,
        shopFarmerId: req.body?.shopFarmerId,
        createShopFarmer: req.body?.createShopFarmer,
        actorId: req.user.id,
        actorName: req.user?.name || req.user?.email || req.user.id,
      });
      res.status(result._idempotent ? 200 : 201).json(result);
    } catch (err) {
      sendErpError(res, err, '[harvests/outside-customers link-farmer POST]');
    }
  }
);

router.get('/operations/:id', requirePermission('harvests:view'), async (req: any, res) => {
  try {
    const detail = await getOperationalHarvestById(req.params.id, req.user?.role);
    res.json(detail);
  } catch (err) {
    sendErpError(res, err, '[harvests/operations GET/:id]');
  }
});

router.post('/operations', requireAnyPermission('harvests:create', 'harvests:submit'), async (req: any, res) => {
  try {
    const result = await createInitialOperationalHarvest({
      tenantId: req.user?.tenantId || 'shop',
      ...req.body,
      idempotencyKey: req.body?.idempotencyKey || req.headers['idempotency-key'],
      actorId: req.user.id,
      actorName: req.user?.name || req.user?.email || req.user.id,
      actorRole: req.user?.role,
    });
    res.status(result._idempotent ? 200 : 201).json(serializeOperationalHarvest(result.harvest, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[harvests/operations POST]');
  }
});

router.post('/operations/:id/start', requirePermission('harvests:update'), async (req: any, res) => {
  try {
    const result = await startOperationalHarvest({
      harvestId: req.params.id,
      actualStartDateTime: req.body?.actualStartDateTime,
      harvestLocation: req.body?.harvestLocation,
      notes: req.body?.notes,
      actorId: req.user.id,
      actorName: req.user?.name || req.user?.email || req.user.id,
      actorRole: req.user?.role,
    });
    res.json(serializeOperationalHarvest(result.harvest, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[harvests/operations start]');
  }
});

router.put('/operations/:id/progress', requirePermission('harvests:update'), async (req: any, res) => {
  try {
    const result = await saveOperationalHarvestProgress({
      harvestId: req.params.id,
      payload: req.body,
      actorId: req.user.id,
      actorName: req.user?.name || req.user?.email || req.user.id,
      actorRole: req.user?.role,
    });
    res.json(serializeOperationalHarvest(result.harvest, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[harvests/operations progress PUT]');
  }
});

router.post('/operations/:id/assign', requirePermission('harvests:assign'), async (req: any, res) => {
  try {
    const result = await assignOperationalHarvestStaff({
      harvestId: req.params.id,
      assignedStaffId: req.body?.assignedStaffId,
      reason: req.body?.reason,
      actorId: req.user.id,
      actorName: req.user?.name || req.user?.email || req.user.id,
      actorRole: req.user?.role,
    });
    res.json(serializeOperationalHarvest(result.harvest, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[harvests/operations assign]');
  }
});

router.post('/operations/:id/submit', requireAnyPermission('harvests:submit', 'harvests:update'), async (req: any, res) => {
  try {
    const result = await submitOperationalHarvestForReview({
      harvestId: req.params.id,
      payload: req.body,
      actorId: req.user.id,
      actorName: req.user?.name || req.user?.email || req.user.id,
      actorRole: req.user?.role,
    });
    res.json(serializeOperationalHarvest(result.harvest, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[harvests/operations submit]');
  }
});

router.post('/operations/:id/request-correction', requireAnyPermission('harvests:review', 'harvests:approve'), async (req: any, res) => {
  try {
    const result = await requestOperationalHarvestCorrection({
      harvestId: req.params.id,
      reason: req.body?.reason,
      actorId: req.user.id,
      actorName: req.user?.name || req.user?.email || req.user.id,
      actorRole: req.user?.role,
    });
    res.json(serializeOperationalHarvest(result.harvest, req.user?.role));
  } catch (err) {
    sendErpError(res, err, '[harvests/operations request-correction]');
  }
});

router.post('/operations/:id/approve', requirePermission('harvests:approve'), async (req: any, res) => {
  try {
    const result = await approveOperationalHarvest({
      harvestId: req.params.id,
      approvalNotes: req.body?.approvalNotes,
      proposedCreditRecovery: req.body?.proposedCreditRecovery,
      proposedCreditRecoveryPaise: req.body?.proposedCreditRecoveryPaise,
      paymentArrangement: req.body?.paymentArrangement,
      buyerAllocations: req.body?.buyerAllocations,
      actorId: req.user.id,
      actorName: req.user?.name || req.user?.email || req.user.id,
      actorRole: req.user?.role,
    });
    res.json({
      harvest: serializeOperationalHarvest(result.harvest, req.user?.role),
      settlement: result.settlement ? serializeHarvestSettlement(result.settlement, req.user?.role) : null,
    });
  } catch (err) {
    sendErpError(res, err, '[harvests/operations approve]');
  }
});

router.post('/operations/:id/post-approval-correction', requireAnyAdmin, requirePermission('harvests:approve'), async (req: any, res) => {
  try {
    const result = await applyPostApprovalOperationalCorrection({
      harvestId: req.params.id,
      reason: req.body?.reason,
      payload: req.body,
      actorId: req.user.id,
      actorName: req.user?.name || req.user?.email || req.user.id,
      actorRole: req.user?.role,
    });
    res.json({
      harvest: serializeOperationalHarvest(result.harvest, req.user?.role),
      settlement: result.settlement ? serializeHarvestSettlement(result.settlement, req.user?.role) : null,
    });
  } catch (err) {
    sendErpError(res, err, '[harvests/operations post-approval-correction]');
  }
});

router.post('/operations/:id/cancel', requirePermission('harvests:cancel'), async (req: any, res) => {
  try {
    const result = await cancelOperationalHarvest({
      harvestId: req.params.id,
      reason: req.body?.reason,
      allowApprovedCancel: Boolean(req.userPermissions?.has('harvests:approve')),
      actorId: req.user.id,
      actorName: req.user?.name || req.user?.email || req.user.id,
      actorRole: req.user?.role,
    });
    res.json({
      harvest: serializeOperationalHarvest(result.harvest, req.user?.role),
      settlement: result.settlement ? serializeHarvestSettlement(result.settlement, req.user?.role) : null,
    });
  } catch (err) {
    sendErpError(res, err, '[harvests/operations cancel]');
  }
});

// ── Harvest Settlement Subroutes (MUST precede /:id) ──────────────────────────
router.get('/settlements', requireAnyAdmin, requirePermission('harvests:review'), async (req: any, res) => {
  try {
    const filter: any = {};
    if (req.query.farmerType && ['SHOP_FARMER', 'OUTSIDE_FARMER'].includes(String(req.query.farmerType))) {
      filter.farmerType = req.query.farmerType;
    }
    if (req.query.farmerId) filter.farmerId = req.query.farmerId;
    if (req.query.externalFarmerId) filter.externalFarmerId = req.query.externalFarmerId;
    if (req.query.cultureId) filter.cultureId = req.query.cultureId;
    if (req.query.status) filter.status = req.query.status;
    if (req.query.buyerId) {
      if (!mongoose.Types.ObjectId.isValid(String(req.query.buyerId))) {
        return res.status(400).json({ error: 'Invalid buyerId filter', code: 'INVALID_BUYER_ID' });
      }
      filter.$or = [{ buyerId: req.query.buyerId }, { 'buyerAllocations.buyerId': req.query.buyerId }];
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
      .populate('buyerAllocations.buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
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
      .populate('buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
      .populate('buyerAllocations.buyerId', 'buyerCode buyerName companyName mobileNumber location isActive');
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
      .populate('buyerAllocations.buyerId', 'buyerCode buyerName companyName mobileNumber location isActive')
      .lean();
    if (!doc) return res.status(404).json({ error: 'Harvest settlement not found' });

    const financial = isFinancialAuthorized(req.user?.role);
    const serializedDoc = serializeHarvestSettlement(doc, req.user?.role);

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
        countLines: serializedDoc?.countLines || [],
      },
      buyerAllocations: serializedDoc?.buyerAllocations || [],
      vehicleAllocations: serializedDoc?.vehicleAllocations || [],
      weightReconciliation: serializedDoc?.weightReconciliation || null,
      expenseBreakdown: serializedDoc?.expenseBreakdown || null,
      operationalExpenses: serializedDoc?.operationalExpenses || [],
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
              combinedBuyerObligationPaise: doc.combinedBuyerObligationPaise ?? doc.totalBuyerObligationPaise ?? doc.grossValuePaise ?? 0,
              expectedBuyerPaymentToKakatiyaPaise: doc.expectedBuyerPaymentToKakatiyaPaise ?? 0,
              kakatiyaEarningsPaise: doc.kakatiyaEarningsPaise ?? doc.buyerCommissionPaise ?? 0,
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

// ── POST / — staff submits harvest draft OR Stage 1 initial entry (pondId optional) ────
router.post('/', requireAnyPermission('harvests:submit', 'harvests:create'), async (req: any, res) => {
  try {
    const isInitialMode = req.body?.mode === 'initial';
    if (!isInitialMode && (req.body?.weightKg == null || Number(req.body.weightKg) <= 0)) {
      return res.status(400).json({ error: 'weightKg must be a positive number' });
    }
    const result = await createInitialOperationalHarvest({
      tenantId: req.user.tenantId || 'shop',
      ...req.body,
      plannedHarvestDate: req.body?.plannedHarvestDate || req.body?.date,
      legacyImmediateSubmit: !isInitialMode,
      idempotencyKey: req.body?.idempotencyKey || req.headers['idempotency-key'],
      actorId: req.user.id,
      actorName: req.user?.name || req.user?.email || req.user.id,
      actorRole: req.user?.role,
    });
    res.status(result._idempotent ? 200 : 201).json(serializeOperationalHarvest(result.harvest, req.user?.role));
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
    const nextOpStatus =
      newStatus === 'cancelled'
        ? 'CANCELLED'
        : newStatus === 'reviewed' || newStatus === 'settled'
          ? 'APPROVED'
          : undefined;

    const draft = await HarvestDraft.findByIdAndUpdate(
      req.params.id,
      {
        status: newStatus,
        ...(nextOpStatus ? { operationalStatus: nextOpStatus } : {}),
        ...(newStatus === 'cancelled' ? { cancellationReason: reviewNotes || 'Cancelled on review', cancelledBy: req.user.id, cancelledAt: new Date() } : {}),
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
