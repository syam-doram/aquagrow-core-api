import mongoose from 'mongoose';
import { SequenceCounter } from '../models/sequenceCounter.js';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function getIstDateKey(date = new Date()): string {
  return new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export function getIstMonthKey(date = new Date()): string {
  return getIstDateKey(date).slice(0, 7);
}

export function getIstYyyymmdd(date = new Date()): string {
  return getIstDateKey(date).replace(/-/g, '');
}

/** Returns inclusive-start / exclusive-end UTC Date bounds matching an IST calendar date (YYYY-MM-DD). */
export function getIstDayBounds(dateKey: string): { dateKey: string; start: Date; end: Date } {
  const clean = String(dateKey || getIstDateKey()).slice(0, 10);
  const start = new Date(new Date(`${clean}T00:00:00.000Z`).getTime() - IST_OFFSET_MS);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { dateKey: clean, start, end };
}

/** Returns exact IST month bounds, calendar day count, and ordered YYYY-MM-DD keys for a month (YYYY-MM). */
export function getIstMonthBounds(monthKey: string): {
  monthKey: string;
  year: number;
  month: number;
  daysInMonth: number;
  from: string;
  to: string;
  start: Date;
  end: Date;
  dateKeys: string[];
} {
  const clean = /^\d{4}-\d{2}$/.test(String(monthKey || '')) ? String(monthKey) : getIstMonthKey();
  const [yStr, mStr] = clean.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const from = `${clean}-01`;
  const to = `${clean}-${String(daysInMonth).padStart(2, '0')}`;
  const start = getIstDayBounds(from).start;
  const end = getIstDayBounds(to).end;
  const dateKeys = Array.from({ length: daysInMonth }, (_, i) => `${clean}-${String(i + 1).padStart(2, '0')}`);
  return { monthKey: clean, year, month, daysInMonth, from, to, start, end, dateKeys };
}

/** Parses optional from/to IST YYYY-MM-DD range with fallback N-day window ending today IST. */
export function parseIstDateRange(fromRaw?: string, toRaw?: string, defaultDays = 30): {
  fromStr: string;
  toStr: string;
  start: Date;
  end: Date;
} {
  const todayKey = getIstDateKey();
  const defaultFrom = getIstDateKey(new Date(Date.now() - defaultDays * 24 * 60 * 60 * 1000));
  const fromStr = fromRaw && /^\d{4}-\d{2}-\d{2}/.test(fromRaw) ? fromRaw.slice(0, 10) : defaultFrom;
  const toStr = toRaw && /^\d{4}-\d{2}-\d{2}/.test(toRaw) ? toRaw.slice(0, 10) : todayKey;
  const start = getIstDayBounds(fromStr).start;
  const end = getIstDayBounds(toStr).end;
  return { fromStr, toStr, start, end };
}

/** Enumerates inclusive IST YYYY-MM-DD keys between fromDateKey and toDateKey (capped cleanly). */
export function enumerateIstDates(fromDateKey: string, toDateKey: string, maxDays = 93): string[] {
  const out: string[] = [];
  const startMs = new Date(`${fromDateKey.slice(0, 10)}T00:00:00.000Z`).getTime();
  const endMs = new Date(`${toDateKey.slice(0, 10)}T00:00:00.000Z`).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return out;
  for (let ms = startMs; ms <= endMs && out.length < maxDays; ms += 86400000) {
    out.push(new Date(ms).toISOString().slice(0, 10));
  }
  return out;
}

/**
 * Generates concurrency-safe document numbers using SequenceCounter.
 * Example: INV-20261203-0001
 */
export async function nextSequenceNumber(
  prefix: string,
  options: {
    tenantId?: string;
    dateScope?: 'day' | 'year' | 'global';
    padDigits?: number;
    session?: mongoose.ClientSession;
    now?: Date;
  } = {}
): Promise<string> {
  const {
    tenantId = 'shop',
    dateScope = 'day',
    padDigits = 4,
    session,
    now = new Date(),
  } = options;

  const yyyymmdd = getIstYyyymmdd(now);
  const yyyy = yyyymmdd.slice(0, 4);
  const scopePart = dateScope === 'day' ? yyyymmdd : dateScope === 'year' ? yyyy : 'GLOBAL';
  const sequenceKey = `${prefix}:${scopePart}`;

  const canonicalScope = '__global__';
  let counter = await SequenceCounter.findOneAndUpdate(
    { tenantId: canonicalScope, sequenceKey },
    { $inc: { seq: 1 } },
    { new: true, session }
  );

  if (!counter) {
    const legacyRows = await SequenceCounter.find({ sequenceKey })
      .session(session || null)
      .select('seq')
      .lean();
    const maxLegacySeq = legacyRows.reduce((m: number, r: any) => Math.max(m, Number(r.seq || 0)), 0);
    await SequenceCounter.updateOne(
      { tenantId: canonicalScope, sequenceKey },
      { $setOnInsert: { tenantId: canonicalScope, sequenceKey, seq: maxLegacySeq } },
      { upsert: true, session }
    );
    counter = await SequenceCounter.findOneAndUpdate(
      { tenantId: canonicalScope, sequenceKey },
      { $inc: { seq: 1 } },
      { new: true, upsert: true, session }
    );
  }

  const seq = counter?.seq ?? 1;
  if (dateScope === 'global') {
    return `${prefix}-${String(seq).padStart(padDigits, '0')}`;
  }
  return `${prefix}-${scopePart}-${String(seq).padStart(padDigits, '0')}`;
}
