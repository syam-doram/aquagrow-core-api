// buyerService.ts — Validation, code generation, duplicate detection, and audit diff helpers for Buyer Master
import { Buyer } from '../models/buyer.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { ErpError } from './erpErrors.js';
import { getIstDateKey, nextSequenceNumber } from './sequenceService.js';

const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const IFSC_REGEX = /^[A-Z]{4}0[A-Z0-9]{6}$/;

export function normalizeBuyerPhone(raw: any): string {
  if (!raw) return '';
  const digits = String(raw).replace(/\D+/g, '');
  if (!digits) return '';
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

export function validateBuyerMobile(raw: any, label: string, required: boolean): { clean?: string; normalized?: string } {
  const trimmed = raw == null ? '' : String(raw).trim();
  if (!trimmed) {
    if (required) {
      throw new ErpError(400, 'INVALID_MOBILE_NUMBER', `${label} is required.`);
    }
    return {};
  }
  const digits = trimmed.replace(/\D+/g, '');
  if (digits.length < 10 || digits.length > 13 || !/^[6-9]\d{9}$/.test(digits.slice(-10))) {
    throw new ErpError(
      400,
      'INVALID_MOBILE_NUMBER',
      `${label} must be a valid 10-digit Indian mobile number.`
    );
  }
  return { clean: trimmed, normalized: digits.slice(-10) };
}

export function validateBuyerGstin(raw: any): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = String(raw).trim().toUpperCase();
  if (!trimmed) return undefined;
  if (!GSTIN_REGEX.test(trimmed)) {
    throw new ErpError(
      400,
      'INVALID_GSTIN',
      'GSTIN must be a valid 15-character Indian GST registration number (e.g. 36ABCDE1234F1Z5).'
    );
  }
  return trimmed;
}

export function validateCommissionPercent(raw: any): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    throw new ErpError(
      400,
      'INVALID_COMMISSION_PERCENT',
      'Default commission percentage must be a valid number between 0 and 100.'
    );
  }
  return Math.round(num * 100) / 100;
}

export function validatePaymentDueDays(raw: any): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0 || num > 3650 || !Number.isInteger(num)) {
    throw new ErpError(
      400,
      'INVALID_PAYMENT_DUE_DAYS',
      'Payment due days must be a whole number between 0 and 3650.'
    );
  }
  return num;
}

export function validateBuyerBankDetails(raw: any): {
  accountHolderName?: string;
  bankName?: string;
  accountNumber?: string;
  ifscCode?: string;
} | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ErpError(400, 'INVALID_BANK_DETAILS', 'Bank details must be an object.');
  }

  const accountHolderName = raw.accountHolderName != null ? String(raw.accountHolderName).trim() : '';
  const bankName = raw.bankName != null ? String(raw.bankName).trim() : '';
  const accountNumberRaw = raw.accountNumber != null ? String(raw.accountNumber).replace(/\s+/g, '') : '';
  const ifscRaw = raw.ifscCode != null ? String(raw.ifscCode).trim().toUpperCase() : '';

  if (accountNumberRaw && !/^\d{9,18}$/.test(accountNumberRaw)) {
    throw new ErpError(400, 'INVALID_BANK_ACCOUNT', 'Bank account number must contain 9 to 18 digits.');
  }
  if (ifscRaw && !IFSC_REGEX.test(ifscRaw)) {
    throw new ErpError(400, 'INVALID_IFSC_CODE', 'IFSC code must be 11 characters (e.g. SBIN0001234).');
  }

  if (!accountHolderName && !bankName && !accountNumberRaw && !ifscRaw) {
    return undefined;
  }

  return {
    ...(accountHolderName ? { accountHolderName } : {}),
    ...(bankName ? { bankName } : {}),
    ...(accountNumberRaw ? { accountNumber: accountNumberRaw } : {}),
    ...(ifscRaw ? { ifscCode: ifscRaw } : {}),
  };
}

export async function allocateUniqueBuyerCode(tenantId = 'shop'): Promise<string> {
  const yyyy = getIstDateKey().slice(0, 4);
  const candidate = await nextSequenceNumber('BUY', { tenantId, dateScope: 'year', padDigits: 4 });
  if (!(await Buyer.findOne({ buyerCode: candidate }).select('_id').lean())) {
    return candidate;
  }
  const existing = await Buyer.find({ buyerCode: { $regex: `^BUY-${yyyy}-\\d+$` } })
    .select('buyerCode')
    .lean();
  let maxSeq = 0;
  for (const row of existing as any[]) {
    const n = Number(String(row.buyerCode || '').split('-').pop());
    if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
  }
  await SequenceCounter.updateOne(
    { tenantId, sequenceKey: `BUY:${yyyy}`, seq: { $lt: maxSeq } },
    { $set: { seq: maxSeq } }
  );
  return nextSequenceNumber('BUY', { tenantId, dateScope: 'year', padDigits: 4 });
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface DuplicateMatchItem {
  _id: string;
  buyerCode: string;
  buyerName: string;
  companyName?: string;
  mobileNumber: string;
  location?: string;
  isActive: boolean;
  reason: string;
}

export async function detectBuyerDuplicates(params: {
  tenantId?: string;
  excludeId?: string;
  buyerName?: string;
  companyName?: string;
  location?: string;
  normalizedMobile?: string;
  normalizedAlternateMobile?: string;
  gstin?: string;
}): Promise<{
  hardConflicts: DuplicateMatchItem[];
  potentialDuplicates: DuplicateMatchItem[];
}> {
  const {
    excludeId,
    buyerName,
    companyName,
    location,
    normalizedMobile,
    normalizedAlternateMobile,
    gstin,
  } = params;

  // Buyers are shared across the single Kakatiya Aqua Needs shop master even when staff accounts carry branch tenantId tags.
  const baseFilter: any = {};
  if (excludeId) baseFilter._id = { $ne: excludeId };

  const orClauses: any[] = [];
  if (normalizedMobile) {
    orClauses.push({ normalizedMobile });
    orClauses.push({ normalizedAlternateMobile: normalizedMobile });
  }
  if (normalizedAlternateMobile) {
    orClauses.push({ normalizedMobile: normalizedAlternateMobile });
  }
  if (gstin) {
    orClauses.push({ gstin });
  }
  if (buyerName && companyName) {
    orClauses.push({
      buyerName: new RegExp(`^${escapeRegex(buyerName.trim())}$`, 'i'),
      companyName: new RegExp(`^${escapeRegex(companyName.trim())}$`, 'i'),
    });
  }
  if (buyerName && location) {
    orClauses.push({
      buyerName: new RegExp(`^${escapeRegex(buyerName.trim())}$`, 'i'),
      location: new RegExp(`^${escapeRegex(location.trim())}$`, 'i'),
    });
  }

  if (orClauses.length === 0) {
    return { hardConflicts: [], potentialDuplicates: [] };
  }

  const candidates = await Buyer.find({ ...baseFilter, $or: orClauses })
    .select('buyerCode buyerName companyName mobileNumber alternateMobileNumber normalizedMobile normalizedAlternateMobile gstin location isActive')
    .limit(15)
    .lean();

  const hardConflicts: DuplicateMatchItem[] = [];
  const potentialDuplicates: DuplicateMatchItem[] = [];

  const cleanNameLower = buyerName?.trim().toLowerCase() || '';
  const cleanCompanyLower = companyName?.trim().toLowerCase() || '';
  const cleanLocationLower = location?.trim().toLowerCase() || '';

  for (const row of candidates as any[]) {
    const reasons: string[] = [];
    let isHard = false;

    if (normalizedMobile && row.normalizedMobile === normalizedMobile) {
      reasons.push('Same primary mobile number');
      isHard = true;
    }
    if (gstin && row.gstin && row.gstin === gstin) {
      reasons.push('Same GSTIN');
      isHard = true;
    }
    if (!isHard && normalizedMobile && row.normalizedAlternateMobile === normalizedMobile) {
      reasons.push('Primary mobile matches existing buyer alternate mobile');
    }
    if (!isHard && normalizedAlternateMobile && row.normalizedMobile === normalizedAlternateMobile) {
      reasons.push('Alternate mobile matches existing buyer primary mobile');
    }
    if (
      cleanNameLower &&
      cleanCompanyLower &&
      String(row.buyerName || '').trim().toLowerCase() === cleanNameLower &&
      String(row.companyName || '').trim().toLowerCase() === cleanCompanyLower
    ) {
      reasons.push('Same buyer & company name');
    }
    if (
      cleanNameLower &&
      cleanLocationLower &&
      String(row.buyerName || '').trim().toLowerCase() === cleanNameLower &&
      String(row.location || '').trim().toLowerCase() === cleanLocationLower
    ) {
      reasons.push('Same buyer name & location');
    }

    const summary: DuplicateMatchItem = {
      _id: String(row._id),
      buyerCode: row.buyerCode,
      buyerName: row.buyerName,
      companyName: row.companyName,
      mobileNumber: row.mobileNumber,
      location: row.location,
      isActive: row.isActive !== false,
      reason: reasons.join('; '),
    };

    if (isHard) hardConflicts.push(summary);
    else if (reasons.length > 0) potentialDuplicates.push(summary);
  }

  return { hardConflicts, potentialDuplicates };
}

export function sanitizeAuditSnapshotForBuyerRole(snapshot: any, allowFinance: boolean): any {
  if (!snapshot || typeof snapshot !== 'object') return snapshot;
  const copy = { ...snapshot };
  delete copy.normalizedMobile;
  delete copy.normalizedAlternateMobile;
  if (!allowFinance) {
    if (copy.defaultCommissionPercent !== undefined) copy.defaultCommissionPercent = '[REDACTED_FINANCIAL]';
    if (copy.paymentDueDays !== undefined) copy.paymentDueDays = '[REDACTED_FINANCIAL]';
    if (copy.bankDetails !== undefined) copy.bankDetails = '[REDACTED_FINANCIAL]';
  }
  return copy;
}
