import mongoose from 'mongoose';
import { SequenceCounter } from '../models/sequenceCounter.js';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function getIstDateKey(date = new Date()): string {
  return new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export function getIstYyyymmdd(date = new Date()): string {
  return getIstDateKey(date).replace(/-/g, '');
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

  const counter = await SequenceCounter.findOneAndUpdate(
    { tenantId, sequenceKey },
    { $inc: { seq: 1 } },
    { new: true, upsert: true, session }
  );

  const seq = counter?.seq ?? 1;
  if (dateScope === 'global') {
    return `${prefix}-${String(seq).padStart(padDigits, '0')}`;
  }
  return `${prefix}-${scopePart}-${String(seq).padStart(padDigits, '0')}`;
}
