import mongoose from 'mongoose';
import { HarvestDraft } from '../db.js';
import { BuyerPayment } from '../models/buyerPayment.js';
import { ExternalHarvestCustomer } from '../models/externalHarvestCustomer.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { logAudit } from '../utils/auditLog.js';
import { withTransaction } from '../utils/transaction.js';
import { ErpError } from './erpErrors.js';
import { getIstDateKey, nextSequenceNumber } from './sequenceService.js';

export function normalizeIndianMobileRequired(raw: unknown, label = 'Mobile number'): { clean: string; normalized: string } {
  const trimmed = raw == null ? '' : String(raw).trim();
  if (!trimmed) {
    throw new ErpError(400, 'INVALID_MOBILE_NUMBER', `${label} is required.`);
  }
  const digits = trimmed.replace(/\D+/g, '');
  const ten = digits.length >= 10 ? digits.slice(-10) : digits;
  if (digits.length < 10 || digits.length > 13 || !/^[6-9]\d{9}$/.test(ten)) {
    throw new ErpError(400, 'INVALID_MOBILE_NUMBER', `${label} must be a valid 10-digit Indian mobile number.`);
  }
  return { clean: trimmed, normalized: ten };
}

function isQueryable(Model: any): boolean {
  if (mongoose.connection.readyState === 1) return true;
  return Boolean(Model?.find?.mock || Model?.findOne?.mock || Model?.findById?.mock || Model?.create?.mock);
}

async function allocateUniqueOutsideCode(tenantId = 'shop', session?: mongoose.ClientSession): Promise<string> {
  const candidate = await nextSequenceNumber('OHC', { tenantId, dateScope: 'year', padDigits: 4, session });
  if (!(await ExternalHarvestCustomer.findOne({ customerCode: candidate }).select('_id').session(session || null).lean())) {
    return candidate;
  }
  const yyyy = getIstDateKey().slice(0, 4);
  const existing = await ExternalHarvestCustomer.find({ customerCode: new RegExp(`^OHC-${yyyy}-\\d+$`) })
    .select('customerCode')
    .session(session || null)
    .lean();
  let maxSeq = 0;
  for (const row of existing as any[]) {
    const n = Number(String(row.customerCode || '').split('-').pop());
    if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
  }
  return `OHC-${yyyy}-${String(maxSeq + 1).padStart(4, '0')}`;
}

export async function resolveOrRegisterExternalHarvestCustomer(params: {
  tenantId?: string;
  externalFarmerId?: string;
  name?: string;
  mobileNumber?: string;
  village?: string;
  address?: string;
  notes?: string;
  actorId?: string;
  actorName?: string;
  session?: mongoose.ClientSession;
}): Promise<{
  customer: any;
  linkedShopFarmer: any | null;
  created: boolean;
}> {
  const session = params.session;
  const tenantId = params.tenantId || 'shop';

  if (params.externalFarmerId) {
    if (!mongoose.Types.ObjectId.isValid(String(params.externalFarmerId))) {
      throw new ErpError(400, 'INVALID_EXTERNAL_FARMER_ID', 'Invalid externalFarmerId format.');
    }
    const existing: any = await ExternalHarvestCustomer.findById(params.externalFarmerId).session(session || null);
    if (!existing) {
      throw new ErpError(404, 'EXTERNAL_FARMER_NOT_FOUND', 'Outside farmer record not found.');
    }
    let linkedShopFarmer: any = null;
    if (existing.linkedFarmerId) {
      linkedShopFarmer = await ShopFarmer.findById(existing.linkedFarmerId).session(session || null).lean();
    }
    return { customer: existing, linkedShopFarmer, created: false };
  }

  const cleanName = params.name ? String(params.name).trim() : '';
  const cleanVillage = params.village ? String(params.village).trim() : '';
  if (!cleanName) {
    throw new ErpError(400, 'OUTSIDE_FARMER_NAME_REQUIRED', 'Outside farmer name is required.');
  }
  if (!cleanVillage) {
    throw new ErpError(400, 'OUTSIDE_FARMER_VILLAGE_REQUIRED', 'Outside farmer village / location is required.');
  }
  const mob = normalizeIndianMobileRequired(params.mobileNumber, 'Outside farmer mobile number');

  // 1. Check if an outside harvest customer already exists for this normalized mobile -> reuse stable identity
  const existingByMob: any = await ExternalHarvestCustomer.findOne({ normalizedMobile: mob.normalized }).session(session || null);
  if (existingByMob) {
    let linkedShopFarmer: any = null;
    if (existingByMob.linkedFarmerId) {
      linkedShopFarmer = await ShopFarmer.findById(existingByMob.linkedFarmerId).session(session || null).lean();
    }
    // Refresh missing village/notes cleanly without creating duplicate record
    let dirty = false;
    if (cleanVillage && !existingByMob.village) {
      existingByMob.village = cleanVillage;
      dirty = true;
    }
    if (params.notes && !existingByMob.notes) {
      existingByMob.notes = String(params.notes).trim();
      dirty = true;
    }
    if (dirty && typeof existingByMob.save === 'function') {
      existingByMob.updatedBy = params.actorId;
      await existingByMob.save(session ? { session } : undefined);
    }
    return { customer: existingByMob, linkedShopFarmer, created: false };
  }

  // 2. Check if mobile already belongs to an existing registered ShopFarmer to prevent duplicate identities
  if (isQueryable(ShopFarmer)) {
    const existingShopFarmer: any = await ShopFarmer.findOne({
      $or: [
        { phoneNumber: mob.normalized },
        { phoneNumber: new RegExp(`${mob.normalized}$`) },
        { alternatePhone: mob.normalized },
        { alternatePhone: new RegExp(`${mob.normalized}$`) },
      ],
    })
      .select('_id name farmerCode phoneNumber village creditStatus')
      .session(session || null)
      .lean();

    if (existingShopFarmer) {
      throw new ErpError(
        409,
        'EXISTING_SHOP_FARMER_MOBILE',
        `Mobile ${mob.normalized} is already registered in Farmer Master (${existingShopFarmer.farmerCode} — ${existingShopFarmer.name}). Select the existing Shop Farmer instead.`,
        { existingShopFarmer }
      );
    }
  }

  const customerCode = await allocateUniqueOutsideCode(tenantId, session);
  const payload = {
    tenantId,
    customerCode,
    name: cleanName,
    mobileNumber: mob.clean,
    normalizedMobile: mob.normalized,
    village: cleanVillage,
    ...(params.address ? { address: String(params.address).trim() } : {}),
    ...(params.notes ? { notes: String(params.notes).trim() } : {}),
    isActive: true,
    createdBy: params.actorId,
    createdByName: params.actorName,
  };

  let created: any;
  if (session) {
    const docs = await ExternalHarvestCustomer.create([payload], { session });
    created = docs[0];
  } else {
    created = await ExternalHarvestCustomer.create(payload);
  }

  return { customer: created, linkedShopFarmer: null, created: true };
}

export async function listExternalHarvestCustomers(params: {
  q?: string;
  linked?: 'all' | 'unlinked' | 'linked';
  limit?: number;
}) {
  const filter: any = {};
  if (params.linked === 'unlinked') filter.linkedFarmerId = { $in: [null, undefined] };
  if (params.linked === 'linked') filter.linkedFarmerId = { $exists: true, $ne: null };
  if (params.q && params.q.trim()) {
    const rx = new RegExp(params.q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ name: rx }, { mobileNumber: rx }, { normalizedMobile: rx }, { village: rx }, { customerCode: rx }];
  }
  const limit = Math.min(200, Math.max(1, Number(params.limit) || 100));
  const customers: any[] = isQueryable(ExternalHarvestCustomer)
    ? await ExternalHarvestCustomer.find(filter)
        .populate('linkedFarmerId', 'name farmerCode phoneNumber village creditStatus')
        .sort({ createdAt: -1 })
        .limit(limit)
        .lean()
    : [];

  if (customers.length === 0) return [];

  const extIds = customers.map((c) => c._id);
  const [drafts, settlements] = await Promise.all([
    isQueryable(HarvestDraft)
      ? HarvestDraft.find({ externalFarmerId: { $in: extIds } })
          .select('externalFarmerId operationalStatus date actualHarvestDate plannedHarvestDate settlementId')
          .lean()
      : Promise.resolve([]),
    isQueryable(HarvestSettlement)
      ? HarvestSettlement.find({ externalFarmerId: { $in: extIds } })
          .select('externalFarmerId operationalStatus harvestDate weightKg grossValuePaise')
          .lean()
      : Promise.resolve([]),
  ]);

  const metricsMap = new Map<string, { harvestCount: number; approvedCount: number; totalWeightKg: number; latestHarvestDate: any }>();
  const pairedDraftIds = new Set<string>();
  for (const s of settlements as any[]) {
    if (s.operationalStatus === 'CANCELLED') continue;
    const key = String(s.externalFarmerId || '');
    if (!key) continue;
    const cur = metricsMap.get(key) || { harvestCount: 0, approvedCount: 0, totalWeightKg: 0, latestHarvestDate: null };
    cur.harvestCount += 1;
    if (s.operationalStatus === 'APPROVED') cur.approvedCount += 1;
    cur.totalWeightKg += Number(s.weightKg || 0);
    if (!cur.latestHarvestDate || new Date(s.harvestDate) > new Date(cur.latestHarvestDate)) {
      cur.latestHarvestDate = s.harvestDate;
    }
    metricsMap.set(key, cur);
  }
  for (const d of drafts as any[]) {
    if (d.operationalStatus === 'CANCELLED' || d.settlementId || pairedDraftIds.has(String(d._id))) continue;
    const key = String(d.externalFarmerId || '');
    if (!key) continue;
    const cur = metricsMap.get(key) || { harvestCount: 0, approvedCount: 0, totalWeightKg: 0, latestHarvestDate: null };
    cur.harvestCount += 1;
    const dt = d.actualHarvestDate || d.plannedHarvestDate || d.date;
    if (dt && (!cur.latestHarvestDate || new Date(dt) > new Date(cur.latestHarvestDate))) {
      cur.latestHarvestDate = dt;
    }
    metricsMap.set(key, cur);
  }

  return customers.map((c) => {
    const m = metricsMap.get(String(c._id)) || { harvestCount: 0, approvedCount: 0, totalWeightKg: 0, latestHarvestDate: null };
    return {
      ...c,
      harvestCount: m.harvestCount,
      approvedHarvestCount: m.approvedCount,
      totalWeightKg: Math.round(m.totalWeightKg * 1000) / 1000,
      latestHarvestDate: m.latestHarvestDate,
    };
  });
}

export async function linkExternalCustomerToShopFarmer(params: {
  externalFarmerId: string;
  shopFarmerId?: string;
  createShopFarmer?: {
    name?: string;
    phoneNumber?: string;
    village?: string;
    address?: string;
    notes?: string;
  };
  actorId: string;
  actorName?: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(params.externalFarmerId)) {
    throw new ErpError(400, 'INVALID_EXTERNAL_FARMER_ID', 'Invalid externalFarmerId format.');
  }

  return withTransaction(async (session) => {
    const extCustomer: any = await ExternalHarvestCustomer.findById(params.externalFarmerId).session(session);
    if (!extCustomer) {
      throw new ErpError(404, 'EXTERNAL_FARMER_NOT_FOUND', 'Outside farmer record not found.');
    }

    if (extCustomer.linkedFarmerId) {
      if (params.shopFarmerId && String(extCustomer.linkedFarmerId) === String(params.shopFarmerId)) {
        const alreadyLinked = await ShopFarmer.findById(extCustomer.linkedFarmerId).session(session);
        return { externalCustomer: extCustomer, shopFarmer: alreadyLinked, _idempotent: true };
      }
      throw new ErpError(
        409,
        'ALREADY_LINKED_TO_FARMER',
        `Outside farmer ${extCustomer.customerCode} is already linked to Shop Farmer ${extCustomer.linkedFarmerCode || extCustomer.linkedFarmerId}.`
      );
    }

    let shopFarmer: any = null;
    if (params.shopFarmerId) {
      if (!mongoose.Types.ObjectId.isValid(params.shopFarmerId)) {
        throw new ErpError(400, 'INVALID_FARMER_ID', 'Invalid shopFarmerId format.');
      }
      shopFarmer = await ShopFarmer.findById(params.shopFarmerId).session(session);
      if (!shopFarmer) {
        throw new ErpError(404, 'FARMER_NOT_FOUND', 'Target Shop Farmer not found.');
      }
    } else {
      // Create new ShopFarmer without forcing credit/culture, reusing stable normalized phone
      const existingByPhone: any = await ShopFarmer.findOne({
        $or: [
          { phoneNumber: extCustomer.normalizedMobile },
          { phoneNumber: new RegExp(`${extCustomer.normalizedMobile}$`) },
        ],
      }).session(session);

      if (existingByPhone) {
        shopFarmer = existingByPhone;
      } else {
        const farmerCode = await nextSequenceNumber('FRM', { tenantId: 'shop', dateScope: 'year', padDigits: 4, session });
        const farmerPayload = {
          tenantId: extCustomer.tenantId || 'shop',
          farmerCode,
          name: params.createShopFarmer?.name?.trim() || extCustomer.name,
          phoneNumber: extCustomer.mobileNumber,
          village: params.createShopFarmer?.village?.trim() || extCustomer.village,
          address: params.createShopFarmer?.address?.trim() || extCustomer.address || extCustomer.village,
          notes: params.createShopFarmer?.notes?.trim() || extCustomer.notes || `Promoted from Outside Harvest Customer ${extCustomer.customerCode}`,
          creditStatus: 'none',
          totalCreditPaise: 0,
          totalCredit: 0,
          creditLimitPaise: 0,
          creditLimit: 0,
        };
        const created = await ShopFarmer.create([farmerPayload], { session });
        shopFarmer = created[0];
      }
    }

    // Atomically link existing historical harvests & buyer payments WITHOUT duplicating any harvest records
    await Promise.all([
      HarvestDraft.updateMany(
        { externalFarmerId: extCustomer._id, $or: [{ farmerId: { $exists: false } }, { farmerId: null }, { farmerId: '' }] },
        { $set: { farmerId: String(shopFarmer._id), farmerName: shopFarmer.name, farmerType: 'SHOP_FARMER' } },
        { session }
      ),
      HarvestSettlement.updateMany(
        { externalFarmerId: extCustomer._id, $or: [{ farmerId: { $exists: false } }, { farmerId: null }] },
        { $set: { farmerId: shopFarmer._id, farmerName: shopFarmer.name, farmerType: 'SHOP_FARMER' } },
        { session }
      ),
    ]);

    const matchedBuyerPayments: any[] = await BuyerPayment.find({
      $or: [
        { externalFarmerId: extCustomer._id },
        { 'allocations.externalFarmerId': extCustomer._id },
        { 'requestedAllocations.externalFarmerId': extCustomer._id },
      ],
    }).session(session);
    for (const bp of matchedBuyerPayments) {
      let dirty = false;
      if (
        (!bp.farmerId || String(bp.farmerId) === '') &&
        (!bp.externalFarmerId || String(bp.externalFarmerId) === String(extCustomer._id))
      ) {
        bp.farmerId = shopFarmer._id;
        dirty = true;
      }
      for (const arrKey of ['allocations', 'requestedAllocations'] as const) {
        if (Array.isArray(bp[arrKey])) {
          for (const line of bp[arrKey]) {
            if (String(line?.externalFarmerId || '') === String(extCustomer._id) && !line.farmerId) {
              line.farmerId = shopFarmer._id;
              dirty = true;
            }
          }
        }
      }
      if (dirty && typeof bp.save === 'function') {
        await bp.save({ session });
      }
    }

    extCustomer.linkedFarmerId = shopFarmer._id;
    extCustomer.linkedFarmerCode = shopFarmer.farmerCode;
    extCustomer.linkedAt = new Date();
    extCustomer.linkedBy = params.actorId;
    extCustomer.linkedByName = params.actorName;
    await extCustomer.save({ session });

    await logAudit({
      tenantId: extCustomer.tenantId || 'shop',
      action: 'EXTERNAL_HARVEST_CUSTOMER_LINKED',
      userId: params.actorId,
      collection: 'externalharvestcustomers',
      documentId: extCustomer._id,
      before: null,
      after: {
        externalCustomerCode: extCustomer.customerCode,
        linkedFarmerId: String(shopFarmer._id),
        linkedFarmerCode: shopFarmer.farmerCode,
      },
      reason: `Linked outside farmer ${extCustomer.customerCode} to Shop Farmer ${shopFarmer.farmerCode}`,
      session,
    });

    return { externalCustomer: extCustomer, shopFarmer, _idempotent: false };
  });
}
