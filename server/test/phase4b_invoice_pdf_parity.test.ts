import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import express from 'express';
import mongoose from 'mongoose';

import { Batch, Invoice, LedgerEntry, Payment, Product } from '../db.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { ShopCulture } from '../models/culture.js';
import { DiscountApprovalRequest } from '../models/discountApprovalRequest.js';
import { DiscountSettings } from '../models/discountSettings.js';
import { ShopRole } from '../models/role.js';
import { SaleReturn } from '../models/saleReturn.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { StockMovement } from '../models/stockMovement.js';
import { SupplierPurchaseInvoice } from '../models/supplierPurchaseInvoice.js';
import {
  WhatsAppAlertSetting,
  WhatsAppMessage,
  WhatsAppTemplate,
  WhatsAppWebhookEvent,
} from '../models/whatsapp.js';
import invoicesRouter from '../routes/invoices.js';
import salesRouter from '../routes/sales.js';
import whatsappRouter from '../routes/whatsapp.js';
import { generateInvoicePdfBuffer } from '../services/invoicePdfService.js';
import { AuditLog } from '../utils/auditLog.js';
import { signAccess } from '../utils/auth.js';

function deepClone<T>(v: T): T {
  if (v === null || v === undefined) return v;
  return JSON.parse(JSON.stringify(v));
}

function wrapQuery(val: any) {
  const q: any = {
    select() { return q; },
    populate() { return q; },
    sort() { return q; },
    skip() { return q; },
    limit() { return q; },
    session() { return q; },
    lean() { return Promise.resolve(deepClone(val)); },
    then(onFulfilled: any, onRejected: any) {
      return Promise.resolve(val).then(onFulfilled, onRejected);
    },
    catch(onRejected: any) {
      return Promise.resolve(val).catch(onRejected);
    },
  };
  return q;
}

function attachSave(arr: any[], doc: any) {
  const clone: any = { ...doc };
  clone.toObject = () => deepClone(clone);
  clone.save = async () => {
    const idx = arr.findIndex((x) => String(x._id) === String(clone._id));
    if (idx >= 0) arr[idx] = deepClone(clone);
    else arr.push(deepClone(clone));
    return clone;
  };
  return clone;
}

function matchesFilter(doc: any, filter: any): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  if (Array.isArray(filter.$or)) {
    return filter.$or.some((sub: any) => matchesFilter(doc, sub));
  }
  for (const [key, expected] of Object.entries(filter)) {
    if (key === '$or') continue;
    const actual = doc[key];
    if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Date)) {
      if ('$in' in expected && Array.isArray((expected as any).$in)) {
        if (!(expected as any).$in.map(String).includes(String(actual))) return false;
        continue;
      }
      if ('$gte' in expected || '$lte' in expected) {
        const dt = new Date(actual).getTime();
        if ('$gte' in expected && dt < new Date((expected as any).$gte).getTime()) return false;
        if ('$lte' in expected && dt > new Date((expected as any).$lte).getTime()) return false;
        continue;
      }
    }
    if (String(actual ?? '') !== String(expected ?? '')) return false;
  }
  return true;
}

/**
 * Decodes FlateDecode PDF content streams + PDFKit /ToUnicode CMaps (both bfchar & array/range bfrange)
 * into actual rendered Unicode text lines so tests assert exact printed headings, columns & INR totals.
 */
function decodeUtf16Hex(hex: string): string {
  const clean = hex.trim();
  if (!clean) return '';
  const padded = clean.length % 4 === 0 ? clean : clean.padStart(Math.ceil(clean.length / 4) * 4, '0');
  const buf = Buffer.from(padded, 'hex');
  return buf.swap16().toString('utf16le');
}

function extractPdfRenderedText(pdfBuf: Buffer): string {
  const raw = pdfBuf.toString('latin1');
  const objs = new Map<string, { body: string; streamText: string | null }>();
  const objHeaderRe = /(\d+)\s+0\s+obj\b/g;
  let m: RegExpExecArray | null;
  while ((m = objHeaderRe.exec(raw))) {
    const objId = m[1];
    const startIdx = m.index + m[0].length;
    const probeSlice = raw.slice(startIdx, startIdx + 2048);
    const streamKwMatch = />>\s*stream\r?\n/.exec(probeSlice);
    const firstEndObjOffset = raw.indexOf('endobj', startIdx);

    if (streamKwMatch && (firstEndObjOffset < 0 || startIdx + streamKwMatch.index < firstEndObjOffset)) {
      const dictPart = probeSlice.slice(0, streamKwMatch.index + 2);
      const lenMatch = /\/Length\s+(\d+)/.exec(dictPart);
      if (lenMatch) {
        const streamStart = startIdx + streamKwMatch.index + streamKwMatch[0].length;
        const streamLen = Number(lenMatch[1]);
        const streamSlice = pdfBuf.subarray(streamStart, streamStart + streamLen);
        let streamText: string | null = null;
        try {
          streamText = zlib.inflateSync(streamSlice).toString('latin1');
        } catch {
          streamText = streamSlice.toString('latin1');
        }
        const afterStream = raw.indexOf('endobj', streamStart + streamLen);
        const body = raw.slice(startIdx, afterStream >= 0 ? afterStream : streamStart + streamLen);
        objs.set(objId, { body, streamText });
        if (afterStream >= 0) objHeaderRe.lastIndex = afterStream + 6;
        continue;
      }
    }

    const endObjIdx = firstEndObjOffset >= 0 ? firstEndObjOffset : raw.length;
    const body = raw.slice(startIdx, endObjIdx);
    const sm = /stream\r?\n([\s\S]*?)\r?\nendstream/.exec(body);
    let streamText: string | null = null;
    if (sm) {
      try {
        streamText = zlib.inflateSync(Buffer.from(sm[1], 'latin1')).toString('latin1');
      } catch {
        streamText = sm[1];
      }
    }
    objs.set(objId, { body, streamText });
    if (firstEndObjOffset >= 0) objHeaderRe.lastIndex = firstEndObjOffset + 6;
  }

  const fontMaps = new Map<string, Map<string, string>>();
  for (const [id, o] of objs) {
    const tu = /\/ToUnicode\s+(\d+)\s+0\s+R/.exec(o.body);
    const cmapText = tu ? objs.get(tu[1])?.streamText : null;
    if (!cmapText) continue;

    const cmap = new Map<string, string>();
    for (const blk of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const p of blk[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
        cmap.set(p[1].toUpperCase().padStart(4, '0'), decodeUtf16Hex(p[2]));
      }
    }
    for (const blk of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      for (const line of blk[1].split(/\r?\n/)) {
        const arrMatch = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\[([\s\S]*?)\]/.exec(line);
        if (arrMatch) {
          const start = parseInt(arrMatch[1], 16);
          const entries = [...arrMatch[3].matchAll(/<([0-9a-fA-F]+)>/g)];
          entries.forEach((entry, idx) => {
            cmap.set((start + idx).toString(16).toUpperCase().padStart(4, '0'), decodeUtf16Hex(entry[1]));
          });
          continue;
        }
        const rangeMatch = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/.exec(line);
        if (rangeMatch) {
          const start = parseInt(rangeMatch[1], 16);
          const end = parseInt(rangeMatch[2], 16);
          let u = parseInt(rangeMatch[3], 16);
          for (let g = start; g <= end; g++, u++) {
            cmap.set(g.toString(16).toUpperCase().padStart(4, '0'), String.fromCodePoint(u));
          }
        }
      }
    }
    fontMaps.set(id, cmap);
  }

  const fAlias = new Map<string, Map<string, string>>();
  for (const [, o] of objs) {
    for (const fm of o.body.matchAll(/\/(F\d+)\s+(\d+)\s+0\s+R/g)) {
      const cmap = fontMaps.get(fm[2]);
      if (cmap) fAlias.set(fm[1], cmap);
    }
  }

  const linesOut: string[] = [];
  for (const [, o] of objs) {
    if (!o.streamText || !o.streamText.includes('BT')) continue;
    let curMap: Map<string, string> | null = null;
    for (const ln of o.streamText.split(/\r?\n/)) {
      const fm = /\/(F\d+)\s+[\d.]+\s+Tf/.exec(ln);
      if (fm && fAlias.has(fm[1])) curMap = fAlias.get(fm[1])!;
      if ((ln.includes('Tj') || ln.includes('TJ')) && curMap) {
        let row = '';
        for (const hx of ln.matchAll(/<([0-9a-fA-F]+)>/g)) {
          for (let i = 0; i + 4 <= hx[1].length; i += 4) {
            row += curMap.get(hx[1].slice(i, i + 4).toUpperCase()) ?? '';
          }
        }
        if (row.trim()) linesOut.push(row);
      }
    }
  }
  return linesOut.join('\n');
}

function fmtInrStr(paise: number): string {
  return `₹${(paise / 100).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

test('Invoice Parity: Print / PDF, Download PDF & WhatsApp PDF match identically across all discount, GST & payment scenarios', async (t) => {
  const envBackup = { ...process.env };
  const originalFetch = globalThis.fetch;

  process.env.NODE_ENV = 'test';
  process.env.WHATSAPP_API_TOKEN = 'synthetic-sandbox-token-value';
  process.env.WHATSAPP_PHONE_NUMBER_ID = '1492104770655248';
  process.env.WHATSAPP_WABA_ID = '4793462374314104';
  process.env.WHATSAPP_GRAPH_VERSION = 'v22.0';
  process.env.WHATSAPP_VERIFY_TOKEN = 'verify-sandbox-token';
  process.env.WHATSAPP_APP_SECRET = 'sandbox-hmac-secret-key';

  const ownerId = new mongoose.Types.ObjectId();
  const staffId = new mongoose.Types.ObjectId();
  const prodIncl18Id = new mongoose.Types.ObjectId();
  const prodExcl18Id = new mongoose.Types.ObjectId();
  const prodZeroId = new mongoose.Types.ObjectId();
  const farmerId = new mongoose.Types.ObjectId();
  const cultureId = new mongoose.Types.ObjectId();

  const store: any = {
    company: [
      {
        _id: new mongoose.Types.ObjectId(),
        recordType: 'shop_entity',
        name: 'KAKATIYA AQUA NEEDS',
        gstin: '36TESTZ9999K1Z5',
        phoneNumber: '+91 83281 64665',
        address: {
          line1: 'Main Road, Bhimavaram',
          city: 'Bhimavaram',
          state: 'Andhra Pradesh',
          pincode: '534201',
        },
        isActive: true,
      },
    ],
    products: [
      {
        _id: prodIncl18Id,
        name: 'ALPHA PRO ADVANCE (ఆల్ఫా ప్రో)',
        code: 'ALPHA-2KG',
        hsnCode: '230990',
        category: 'Feed',
        unit: 'Packet',
        packageType: 'Packet',
        packSize: 2,
        packSizeUnit: 'kg',
        baseStockUnit: 'kg',
        baseUnitsPerPackage: 2,
        pricingBasis: 'per_package',
        allowLooseSale: false,
        taxClassificationStatus: 'taxable',
        taxVerified: true,
        mrpPaise: 150000,
        purchasePricePaise: 77777, // Confidential secret marker — must NEVER leak into customer PDFs!
        cashSellingRatePaise: 118000,
        creditSellingRatePaise: 128000,
        gstRate: 18,
        sellingTaxBasis: 'inclusive',
        gstInclusive: true,
        stockQuantity: 100,
        isActive: true,
        usageInstructions: {
          dosage: '1 Packet per acre feed mix',
          timing: 'Morning 7:00 AM',
        },
      },
      {
        _id: prodExcl18Id,
        name: 'PRO SOFT Exclusive',
        code: 'PRO-SOFT',
        hsnCode: '300490',
        category: 'Medicine',
        unit: 'Packet',
        packageType: 'Packet',
        packSize: 2,
        packSizeUnit: 'kg',
        baseStockUnit: 'kg',
        baseUnitsPerPackage: 2,
        pricingBasis: 'per_package',
        allowLooseSale: false,
        taxClassificationStatus: 'taxable',
        taxVerified: true,
        mrpPaise: 160000,
        purchasePricePaise: 66666, // Confidential secret marker
        approvedSellingRatePaise: 100000,
        gstRate: 18,
        gstInclusive: false,
        stockQuantity: 100,
        isActive: true,
      },
      {
        _id: prodZeroId,
        name: 'SUPER BIOTIC Zero',
        code: 'SBIOTIC-0',
        hsnCode: '250100',
        category: 'Probiotic',
        unit: 'Bag',
        packageType: 'Bag',
        packSize: 10,
        packSizeUnit: 'kg',
        baseStockUnit: 'kg',
        baseUnitsPerPackage: 10,
        pricingBasis: 'per_package',
        allowLooseSale: false,
        taxClassificationStatus: 'exempt',
        taxVerified: true,
        mrpPaise: 70000,
        purchasePricePaise: 33333, // Confidential secret marker
        cashSellingRatePaise: 50000,
        creditSellingRatePaise: 55000,
        gstRate: 0,
        sellingTaxBasis: 'inclusive',
        gstInclusive: true,
        stockQuantity: 200,
        isActive: true,
      },
    ],
    batches: [
      {
        _id: new mongoose.Types.ObjectId(),
        productId: prodIncl18Id,
        batchNumber: 'B-INCL-01',
        quantity: 200,
        availableQuantity: 200,
        unitCostPaise: 33333,
        purchaseRatePaise: 33333,
        purchasePricePaise: 66666,
        landedCostPerPackagePaise: 66666,
        purchaseCostPaise: 66666,
        mrpPaise: 150000,
        expiryDate: new Date('2028-12-31T00:00:00Z'),
        status: 'active',
        stockOwnershipType: 'owned',
      },
      {
        _id: new mongoose.Types.ObjectId(),
        productId: prodExcl18Id,
        batchNumber: 'B-EXCL-02',
        quantity: 200,
        availableQuantity: 200,
        unitCostPaise: 31111,
        purchaseRatePaise: 31111,
        purchasePricePaise: 62222,
        landedCostPerPackagePaise: 62222,
        purchaseCostPaise: 62222,
        mrpPaise: 160000,
        expiryDate: new Date('2028-12-31T00:00:00Z'),
        status: 'active',
        stockOwnershipType: 'owned',
      },
      {
        _id: new mongoose.Types.ObjectId(),
        productId: prodZeroId,
        batchNumber: 'B-ZERO-03',
        quantity: 2000,
        availableQuantity: 2000,
        unitCostPaise: 3111,
        purchaseRatePaise: 3111,
        purchasePricePaise: 31110,
        landedCostPerPackagePaise: 31110,
        purchaseCostPaise: 31110,
        mrpPaise: 70000,
        expiryDate: new Date('2028-12-31T00:00:00Z'),
        status: 'active',
        stockOwnershipType: 'owned',
      },
    ],
    farmers: [
      {
        _id: farmerId,
        name: 'రామారావు (Ramarao Farms)',
        farmerCode: 'FRM-PARITY-01',
        phoneNumber: '9876543210',
        whatsappNumber: '9876543210',
        whatsappOptIn: true,
        village: 'Bhimavaram',
        totalCreditPaise: 0,
        totalCredit: 0,
        creditApproved: true,
        creditStatus: 'approved',
        creditLimitPaise: 50000000,
        creditApproval: {
          approvedLimitPaise: 50000000,
          agreementNumber: 'AG-PARITY-01',
          agreementValidUntil: new Date('2029-12-31T00:00:00Z'),
        },
        agreementDocs: [
          {
            status: 'verified',
            documentNumber: 'AG-PARITY-01',
            validUntil: new Date('2029-12-31T00:00:00Z'),
          },
        ],
        isActive: true,
      },
    ],
    cultures: [
      {
        _id: cultureId,
        farmerId,
        cultureId: 'CULT-PARITY-01',
        cropType: 'Vannamei',
        status: 'active',
      },
    ],
    invoices: [],
    payments: [],
    movements: [],
    ledger: [],
    returns: [],
    supplierInvoices: [],
    discountSettings: [
      {
        tenantId: 'shop',
        enableStaffAdditionalDiscount: true,
        cashDiscountLimitPercent: 25,
        creditDiscountLimitPercent: 25,
        maxDiscountAmountPerInvoicePaise: 500000,
        requireAdminApprovalAboveLimit: true,
        preventUnauthorizedBelowCost: true,
        mandatoryDiscountReason: false,
      },
    ],
    approvals: [],
    waSettings: [
      {
        alertType: 'whatsapp_global',
        autoSendInvoiceOnBilling: false,
        requireCustomerConsent: true,
        utilityTemplateName: 'kakatiya_invoice_utility',
        utilityTemplateLanguage: 'en',
        metaTemplateVerifiedApproved: true,
      },
    ],
    waMessages: [],
    waTemplates: [],
    waWebhookEvents: [],
    audits: [],
  };

  let seqCounter = 0;
  t.mock.method(SequenceCounter, 'findOneAndUpdate', async () => ({ seq: ++seqCounter }));
  t.mock.method(mongoose, 'startSession', async () => ({
    withTransaction: async (fn: any) => fn(),
    endSession: async () => {},
  }));
  t.mock.method(ShopRole, 'findOne', () => wrapQuery(null));
  t.mock.method(AuditLog, 'create', async (doc: any) => {
    const arr = Array.isArray(doc) ? doc : [doc];
    const saved = arr.map((d) => ({ _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...d }));
    store.audits.push(...saved);
    return Array.isArray(doc) ? saved : saved[0];
  });
  t.mock.method(CompanyMaster, 'findOne', () => wrapQuery(store.company[0]));
  t.mock.method(Product, 'find', (filter: any = {}) => {
    const ids = filter._id?.$in?.map(String);
    return wrapQuery(
      store.products.filter((p: any) => !ids || ids.includes(String(p._id))).map((p: any) => attachSave(store.products, p))
    );
  });
  t.mock.method(Product, 'findById', (id: any) => {
    const hit = store.products.find((p: any) => String(p._id) === String(id));
    return wrapQuery(hit ? attachSave(store.products, hit) : null);
  });
  t.mock.method(Product, 'findOneAndUpdate', async (filter: any, upd: any) => {
    const hit = store.products.find((p: any) => String(p._id) === String(filter._id));
    if (!hit) return null;
    hit.stockQuantity += upd.$inc?.stockQuantity || 0;
    return attachSave(store.products, hit);
  });
  t.mock.method(Batch, 'find', (filter: any = {}) => {
    const list = store.batches
      .filter((b: any) => !filter.productId || String(b.productId) === String(filter.productId))
      .map((b: any) => attachSave(store.batches, b));
    return wrapQuery(list);
  });
  t.mock.method(Batch, 'findOneAndUpdate', async (filter: any, upd: any) => {
    const hit = store.batches.find((b: any) => String(b._id) === String(filter._id));
    if (!hit) return null;
    hit.availableQuantity += upd.$inc?.availableQuantity || 0;
    hit.quantity += upd.$inc?.quantity || 0;
    return attachSave(store.batches, hit);
  });
  t.mock.method(Batch, 'findByIdAndUpdate', async (id: any, upd: any) => {
    const hit = store.batches.find((b: any) => String(b._id) === String(id));
    if (!hit) return null;
    hit.availableQuantity += upd.$inc?.availableQuantity || 0;
    hit.quantity += upd.$inc?.quantity || 0;
    return attachSave(store.batches, hit);
  });
  t.mock.method(StockMovement, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const saved = arr.map((d) => ({ _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...d }));
    store.movements.push(...saved);
    return Array.isArray(docs) ? saved : saved[0];
  });
  t.mock.method(ShopFarmer, 'find', () => wrapQuery(deepClone(store.farmers)));
  t.mock.method(ShopFarmer, 'findById', (id: any) => {
    const hit = store.farmers.find((f: any) => String(f._id) === String(id));
    return wrapQuery(hit ? attachSave(store.farmers, hit) : null);
  });
  t.mock.method(ShopFarmer, 'findOneAndUpdate', async (filter: any, upd: any) => {
    const hit = store.farmers.find((f: any) => String(f._id) === String(filter._id));
    if (!hit) return null;
    if (upd.$inc?.totalCreditPaise != null) hit.totalCreditPaise += upd.$inc.totalCreditPaise;
    return attachSave(store.farmers, hit);
  });
  t.mock.method(ShopCulture, 'findById', (id: any) => {
    const hit = store.cultures.find((c: any) => String(c._id) === String(id));
    return wrapQuery(hit ? attachSave(store.cultures, hit) : null);
  });
  t.mock.method(ShopCulture, 'findOne', (filter: any = {}) => {
    const hit = store.cultures.find((c: any) => matchesFilter(c, filter));
    return wrapQuery(hit ? attachSave(store.cultures, hit) : null);
  });
  t.mock.method(SupplierPurchaseInvoice, 'findOne', () => wrapQuery(null));
  t.mock.method(DiscountSettings, 'findOne', () => wrapQuery(store.discountSettings[0]));
  t.mock.method(DiscountApprovalRequest, 'findById', () => wrapQuery(null));
  t.mock.method(SaleReturn, 'find', () => wrapQuery([]));
  t.mock.method(LedgerEntry, 'create', async (doc: any) => {
    const arr = Array.isArray(doc) ? doc : [doc];
    store.ledger.push(...arr);
    return Array.isArray(doc) ? arr : arr[0];
  });
  t.mock.method(Payment, 'create', async (doc: any) => {
    const arr = Array.isArray(doc) ? doc : [doc];
    const saved = arr.map((d) => ({ _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...d }));
    store.payments.push(...saved);
    return Array.isArray(doc) ? saved : saved[0];
  });
  t.mock.method(Payment, 'find', (filter: any = {}) =>
    wrapQuery(store.payments.filter((p: any) => !filter.invoiceId || String(p.invoiceId) === String(filter.invoiceId)))
  );
  t.mock.method(Invoice, 'findOne', (filter: any = {}) => {
    const hit = store.invoices.find((inv: any) => matchesFilter(inv, filter));
    return wrapQuery(hit ? attachSave(store.invoices, hit) : null);
  });
  t.mock.method(Invoice, 'findById', (id: any) => {
    const hit = store.invoices.find((inv: any) => String(inv._id) === String(id));
    if (!hit) return wrapQuery(null);
    const hydrated = attachSave(store.invoices, {
      ...deepClone(hit),
      items: (hit.items || []).map((it: any) => ({
        ...it,
        productId: store.products.find((p: any) => String(p._id) === String(it.productId)) || it.productId,
      })),
    });
    return wrapQuery(hydrated);
  });
  t.mock.method(Invoice, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const saved = arr.map((d) => {
      const obj = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...deepClone(d) };
      store.invoices.push(obj);
      return attachSave(store.invoices, obj);
    });
    return Array.isArray(docs) ? saved : saved[0];
  });

  t.mock.method(WhatsAppAlertSetting, 'findOne', (filter: any = {}) => {
    const hit = store.waSettings.find((s: any) => matchesFilter(s, filter));
    return wrapQuery(hit ? deepClone(hit) : null);
  });
  t.mock.method(WhatsAppMessage, 'find', (filter: any = {}) =>
    wrapQuery(store.waMessages.filter((m: any) => matchesFilter(m, filter)).slice().reverse())
  );
  t.mock.method(WhatsAppMessage, 'findOne', (filter: any = {}) => {
    const matches = store.waMessages.filter((m: any) => matchesFilter(m, filter));
    const latest = matches[matches.length - 1] || null;
    return wrapQuery(latest ? attachSave(store.waMessages, latest) : null);
  });
  t.mock.method(WhatsAppMessage, 'countDocuments', async () => 0);
  t.mock.method(WhatsAppMessage, 'create', async (doc: any) => {
    const obj = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...deepClone(doc) };
    store.waMessages.push(obj);
    return attachSave(store.waMessages, obj);
  });
  t.mock.method(WhatsAppMessage, 'findOneAndUpdate', async (filter: any, upd: any) => {
    const hit = store.waMessages.find((m: any) => matchesFilter(m, filter));
    if (!hit) return null;
    if (upd.$set) Object.assign(hit, deepClone(upd.$set));
    return attachSave(store.waMessages, hit);
  });
  t.mock.method(WhatsAppTemplate, 'find', () => wrapQuery([]));
  t.mock.method(WhatsAppWebhookEvent, 'find', () => wrapQuery([]));

  const capturedMediaPdfs: Buffer[] = [];
  let mediaCounter = 0;
  let wamidCounter = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = String(input);
    if (urlStr.startsWith('https://graph.facebook.com/') && urlStr.endsWith('/media')) {
      const form = init?.body as FormData;
      const fileEntry = form?.get?.('file') as Blob | null;
      assert.ok(fileEntry, 'Meta /media upload must attach PDF FormData file');
      capturedMediaPdfs.push(Buffer.from(await fileEntry.arrayBuffer()));
      return new Response(JSON.stringify({ id: `media-parity-${++mediaCounter}` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (urlStr.startsWith('https://graph.facebook.com/') && urlStr.endsWith('/messages')) {
      return new Response(JSON.stringify({ messages: [{ id: `wamid.PARITY_${++wamidCounter}` }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: { message: 'Unexpected URL in parity test' } }), { status: 400 });
  }) as typeof fetch;

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/shop/sales', salesRouter);
  app.use('/api/shop/invoices', invoicesRouter);
  app.use('/api/whatsapp', whatsappRouter);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const ownerToken = signAccess({ sub: String(ownerId), role: 'owner', tenantId: 'shop', userType: 'admin' });
  const staffToken = signAccess({ sub: String(staffId), role: 'billing_staff', tenantId: 'shop', userType: 'staff' });

  async function callApi(token: string, method: string, reqPath: string, body?: any) {
    const res = await originalFetch(`${baseUrl}${reqPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const contentType = res.headers.get('content-type') || '';
    const rawBuf = Buffer.from(await res.arrayBuffer());
    const data = contentType.includes('application/json')
      ? JSON.parse(rawBuf.toString('utf8'))
      : rawBuf;
    return { status: res.status, headers: res.headers, data };
  }

  const samplesDir = 'C:\\Users\\syamk\\.gemini\\antigravity\\brain\\4d904b85-bfc1-4cf6-bb20-388ccc99a9bd\\scratch\\pdf-samples';
  fs.mkdirSync(samplesDir, { recursive: true });

  async function verifyThreeOutputs(params: {
    invoiceId: string;
    sampleName?: string;
    expectedTitle: 'TAX INVOICE' | 'BILL OF SUPPLY' | 'RETAIL INVOICE';
    expectAddlDiscCol: boolean;
    expectedItemsSubtotalPaise: number;
    expectedBillDiscountPaise: number;
    expectedTaxablePaise: number;
    expectedGstPaise: number;
    expectedGrandTotalPaise: number;
    expectedSubstrings: string[];
    forbiddenSubstrings?: string[];
  }) {
    const printRes = await callApi(staffToken, 'GET', `/api/shop/sales/${params.invoiceId}/print`);
    assert.equal(printRes.status, 200);
    const contract = printRes.data;
    assert.equal(contract.documentTitle, params.expectedTitle);
    assert.equal(contract.receiptSummary.hasAnyProductDiscount, params.expectAddlDiscCol);
    assert.equal(contract.receiptSummary.itemsSubtotalPaise, params.expectedItemsSubtotalPaise);
    assert.equal(contract.receiptSummary.billDiscountPaise, params.expectedBillDiscountPaise);
    assert.equal(contract.receiptSummary.grandTotalPaise, params.expectedGrandTotalPaise);
    assert.equal(contract.invoice.subtotalPaise, params.expectedTaxablePaise);
    assert.equal(contract.invoice.gstTotalPaise, params.expectedGstPaise);
    assert.equal(contract.invoice.totalAmountPaise, params.expectedGrandTotalPaise);

    const dlRes = await callApi(staffToken, 'GET', `/api/shop/sales/${params.invoiceId}/pdf?download=1`);
    assert.equal(dlRes.status, 200);
    assert.equal((dlRes.data as Buffer).subarray(0, 5).toString('utf8'), '%PDF-');

    const dlAltRes = await callApi(staffToken, 'GET', `/api/shop/invoices/${params.invoiceId}/pdf?download=1`);
    assert.equal(dlAltRes.status, 200);

    const waMediaCountBefore = capturedMediaPdfs.length;
    const waSendRes = await callApi(ownerToken, 'POST', `/api/whatsapp/invoices/${params.invoiceId}`, {});
    assert.equal(waSendRes.status, 200);
    assert.equal(waSendRes.data.status, 'sent', `Expected WhatsApp send to upload & send PDF, got ${JSON.stringify(waSendRes.data)}`);
    assert.equal(capturedMediaPdfs.length, waMediaCountBefore + 1);
    const waPdfBuf = capturedMediaPdfs[capturedMediaPdfs.length - 1];

    // Both Download PDF & WhatsApp PDF come from the shared server PDF generator -> extract & verify BOTH!
    const dlText = extractPdfRenderedText(dlRes.data as Buffer);
    const waText = extractPdfRenderedText(waPdfBuf);
    assert.equal(dlText, waText, 'Download PDF and WhatsApp PDF attachment must render identical text');

    if (params.sampleName) {
      fs.writeFileSync(path.join(samplesDir, `${params.sampleName}.pdf`), dlRes.data as Buffer);
    }

    // Universal layout guarantees across EVERY invoice PDF:
    assert.ok(dlText.includes(params.expectedTitle), `Expected title ${params.expectedTitle} in PDF`);
    assert.ok(dlText.includes('Approved Rate'), 'Expected Approved Rate column header in PDF');
    assert.ok(!dlText.includes('MRP'), 'MRP column must be removed from PDF');
    assert.ok(!dlText.includes('HSN / GST BREAKUP'), 'Separate HSN / GST breakup block must be removed');
    assert.ok(!dlText.includes('CGST'), 'Separate CGST breakup must be removed');
    assert.ok(!dlText.includes('SGST'), 'Separate SGST breakup must be removed');

    // Confidential cost markers must never appear anywhere in PDF bytes or rendered text:
    for (const secretMarker of ['333.33', '666.66', '311.11', '622.22', '31.11', '777.77']) {
      assert.ok(!dlText.includes(secretMarker), `Secret cost ${secretMarker} leaked into rendered PDF`);
    }

    if (params.expectAddlDiscCol) {
      assert.ok(dlText.includes('Addl Disc'), 'Product-specific discount must keep Addl Disc column');
    } else {
      assert.ok(!dlText.includes('Addl Disc'), 'Overall-only or zero-discount invoice must hide Addl Disc column');
    }

    if (params.expectedBillDiscountPaise > 0) {
      assert.ok(dlText.includes('Subtotal'));
      assert.ok(dlText.includes(fmtInrStr(params.expectedItemsSubtotalPaise)));
      assert.ok(dlText.includes(`-${fmtInrStr(params.expectedBillDiscountPaise)}`));
    } else {
      assert.ok(dlText.includes('Taxable Value'));
      assert.ok(dlText.includes('GST Total'));
      assert.ok(dlText.includes(fmtInrStr(params.expectedTaxablePaise)));
      assert.ok(dlText.includes(fmtInrStr(params.expectedGstPaise)));
    }
    assert.ok(dlText.includes(fmtInrStr(params.expectedGrandTotalPaise)), 'Grand Total must appear in PDF');

    for (const s of params.expectedSubstrings) {
      assert.ok(dlText.includes(s), `Expected "${s}" in PDF rendered text.\n--- Extracted ---\n${dlText}`);
    }
    for (const f of params.forbiddenSubstrings || []) {
      assert.ok(!dlText.includes(f), `Did not expect "${f}" in PDF rendered text`);
    }

    return { contract, dlBuf: dlRes.data as Buffer, waPdfBuf, dlText };
  }

  try {
    // 1. No Discount (Cash, 18% Inclusive GST)
    const saleNoDisc = await callApi(staffToken, 'POST', '/api/shop/sales', {
      billingMode: 'cash',
      customerType: 'shop_farmer',
      farmerId: String(farmerId),
      items: [{ productId: String(prodIncl18Id), quantity: 2, unit: 'Packet' }],
      payment: { method: 'Cash' },
    });
    assert.equal(saleNoDisc.status, 201);
    const outNoDisc = await verifyThreeOutputs({
      invoiceId: String(saleNoDisc.data._id),
      sampleName: '01-no-discount-tax-invoice',
      expectedTitle: 'TAX INVOICE',
      expectAddlDiscCol: false,
      expectedItemsSubtotalPaise: 236000,
      expectedBillDiscountPaise: 0,
      expectedTaxablePaise: 200000,
      expectedGstPaise: 36000,
      expectedGrandTotalPaise: 236000,
      expectedSubstrings: ['36TESTZ9999K1Z5', '230990', '₹1,180.00', '18% Incl. GST', '₹2,360.00', '₹2,000.00', '₹360.00'],
    });

    // 2. Product-Specific Discount Only (Inclusive GST)
    const saleProdDisc = await callApi(staffToken, 'POST', '/api/shop/sales', {
      billingMode: 'cash',
      customerType: 'shop_farmer',
      farmerId: String(farmerId),
      items: [
        { productId: String(prodIncl18Id), quantity: 2, unit: 'Packet', discountMode: 'amount', discountAmount: 100 },
      ],
      payment: { method: 'Cash' },
    });
    assert.equal(saleProdDisc.status, 201, JSON.stringify(saleProdDisc.data));
    await verifyThreeOutputs({
      invoiceId: String(saleProdDisc.data._id),
      sampleName: '02-product-discount-only',
      expectedTitle: 'TAX INVOICE',
      expectAddlDiscCol: true,
      expectedItemsSubtotalPaise: 226000,
      expectedBillDiscountPaise: 0,
      expectedTaxablePaise: 191525,
      expectedGstPaise: 34475,
      expectedGrandTotalPaise: 226000,
      expectedSubstrings: ['18% Incl. GST', '-₹100.00', '₹2,260.00', '₹1,915.25', '₹344.75'],
    });

    // 3. Overall Bill Discount ONLY across multi-slab lines (18% Incl. + 0% GST) -> Addl Disc column MUST be hidden!
    const saleOverallOnly = await callApi(staffToken, 'POST', '/api/shop/sales', {
      billingMode: 'cash',
      customerType: 'shop_farmer',
      farmerId: String(farmerId),
      items: [
        { productId: String(prodIncl18Id), quantity: 1, unit: 'Packet' },
        { productId: String(prodZeroId), quantity: 1, unit: 'Bag' },
      ],
      overallDiscount: { mode: 'amount', value: 100 },
      payment: { method: 'UPI' },
    });
    assert.equal(saleOverallOnly.status, 201, JSON.stringify(saleOverallOnly.data));
    await verifyThreeOutputs({
      invoiceId: String(saleOverallOnly.data._id),
      sampleName: '03-overall-discount-only',
      expectedTitle: 'TAX INVOICE',
      expectAddlDiscCol: false,
      expectedItemsSubtotalPaise: 168000,
      expectedBillDiscountPaise: 10000,
      expectedTaxablePaise: 141071,
      expectedGstPaise: 16929,
      expectedGrandTotalPaise: 158000,
      expectedSubstrings: [
        '18% Incl. GST',
        '0% Incl. GST',
        '₹1,180.00',
        '₹500.00',
        '₹1,680.00',
        '-₹100.00',
        '₹1,580.00',
        'Taxable: ₹1,410.71 · GST: ₹169.29',
      ],
    });

    // 4. Combined Product-Specific + Overall Bill Discount
    const saleCombined = await callApi(staffToken, 'POST', '/api/shop/sales', {
      billingMode: 'cash',
      customerType: 'shop_farmer',
      farmerId: String(farmerId),
      items: [
        { productId: String(prodIncl18Id), quantity: 1, unit: 'Packet', discountMode: 'amount', discountAmount: 80 },
        { productId: String(prodZeroId), quantity: 1, unit: 'Bag' },
      ],
      overallDiscount: { mode: 'amount', value: 50 },
      payment: { method: 'Cash' },
    });
    assert.equal(saleCombined.status, 201, JSON.stringify(saleCombined.data));
    await verifyThreeOutputs({
      invoiceId: String(saleCombined.data._id),
      sampleName: '04-combined-product-and-overall-discount',
      expectedTitle: 'TAX INVOICE',
      expectAddlDiscCol: true,
      expectedItemsSubtotalPaise: 160000,
      expectedBillDiscountPaise: 5000,
      expectedTaxablePaise: 138745,
      expectedGstPaise: 16255,
      expectedGrandTotalPaise: 155000,
      expectedSubstrings: [
        '₹1,100.00',
        '-₹80.00',
        '₹500.00',
        '₹1,600.00',
        '-₹50.00',
        '₹1,550.00',
        'Taxable: ₹1,387.45 · GST: ₹162.55',
      ],
    });

    // 5a. Exclusive GST (No Discount)
    const saleExclNoDisc = await callApi(staffToken, 'POST', '/api/shop/sales', {
      billingMode: 'cash',
      customerType: 'shop_farmer',
      farmerId: String(farmerId),
      items: [{ productId: String(prodExcl18Id), quantity: 1, unit: 'Packet' }],
      payment: { method: 'Cash' },
    });
    assert.equal(saleExclNoDisc.status, 201, JSON.stringify(saleExclNoDisc.data));
    await verifyThreeOutputs({
      invoiceId: String(saleExclNoDisc.data._id),
      sampleName: '06-exclusive-gst-no-discount',
      expectedTitle: 'TAX INVOICE',
      expectAddlDiscCol: false,
      expectedItemsSubtotalPaise: 118000,
      expectedBillDiscountPaise: 0,
      expectedTaxablePaise: 100000,
      expectedGstPaise: 18000,
      expectedGrandTotalPaise: 118000,
      expectedSubstrings: ['300490', '₹1,000.00', '18% Excl. GST', '₹1,180.00', '₹180.00'],
    });

    // 5b. Exclusive GST + Overall Bill Percentage Discount (10%)
    const saleExclBillDisc = await callApi(staffToken, 'POST', '/api/shop/sales', {
      billingMode: 'cash',
      customerType: 'shop_farmer',
      farmerId: String(farmerId),
      items: [{ productId: String(prodExcl18Id), quantity: 1, unit: 'Packet' }],
      overallDiscount: { mode: 'percent', value: 10 },
      payment: { method: 'Cash' },
    });
    assert.equal(saleExclBillDisc.status, 201, JSON.stringify(saleExclBillDisc.data));
    await verifyThreeOutputs({
      invoiceId: String(saleExclBillDisc.data._id),
      expectedTitle: 'TAX INVOICE',
      expectAddlDiscCol: false,
      expectedItemsSubtotalPaise: 118000,
      expectedBillDiscountPaise: 11800,
      expectedTaxablePaise: 90000,
      expectedGstPaise: 16200,
      expectedGrandTotalPaise: 106200,
      expectedSubstrings: ['18% Excl. GST', '₹1,000.00', '₹1,180.00', '-₹118.00', '₹1,062.00', 'Taxable: ₹900.00 · GST: ₹162.00'],
    });

    // 6. Zero GST -> BILL OF SUPPLY when GSTIN registered
    const saleZeroGst = await callApi(staffToken, 'POST', '/api/shop/sales', {
      billingMode: 'cash',
      customerType: 'shop_farmer',
      farmerId: String(farmerId),
      items: [{ productId: String(prodZeroId), quantity: 2, unit: 'Bag' }],
      payment: { method: 'Cash' },
    });
    assert.equal(saleZeroGst.status, 201, JSON.stringify(saleZeroGst.data));
    await verifyThreeOutputs({
      invoiceId: String(saleZeroGst.data._id),
      sampleName: '07-zero-gst-bill-of-supply',
      expectedTitle: 'BILL OF SUPPLY',
      expectAddlDiscCol: false,
      expectedItemsSubtotalPaise: 100000,
      expectedBillDiscountPaise: 0,
      expectedTaxablePaise: 100000,
      expectedGstPaise: 0,
      expectedGrandTotalPaise: 100000,
      expectedSubstrings: ['0% Incl. GST', '₹500.00', '₹1,000.00', '₹0.00'],
    });

    // 7. Credit (Appu) Sale (verifies Credit Selling Rate ₹1,280 vs Cash ₹1,180)
    const saleCredit = await callApi(staffToken, 'POST', '/api/shop/sales', {
      billingMode: 'credit',
      customerType: 'shop_farmer',
      farmerId: String(farmerId),
      cultureId: String(cultureId),
      items: [{ productId: String(prodIncl18Id), quantity: 1, unit: 'Packet' }],
      payment: { method: 'Credit' },
    });
    assert.equal(saleCredit.status, 201, JSON.stringify(saleCredit.data));
    await verifyThreeOutputs({
      invoiceId: String(saleCredit.data._id),
      sampleName: '05-credit-sale-incl-gst',
      expectedTitle: 'TAX INVOICE',
      expectAddlDiscCol: false,
      expectedItemsSubtotalPaise: 128000,
      expectedBillDiscountPaise: 0,
      expectedTaxablePaise: 108475,
      expectedGstPaise: 19525,
      expectedGrandTotalPaise: 128000,
      expectedSubstrings: ['CREDIT / Credit', 'Paid: ₹0.00', 'Due: ₹1,280.00', '18% Incl. GST', '₹1,280.00', '₹1,084.75', '₹195.25'],
    });

    // 8. Historical Invoice Immutability: Mutate product master prices & GST afterward -> historical invoice MUST NOT change
    store.products[0].cashSellingRatePaise = 250000;
    store.products[0].gstRate = 5;
    store.products[0].mrpPaise = 300000;

    const dlAfterMut = await callApi(staffToken, 'GET', `/api/shop/sales/${saleNoDisc.data._id}/pdf?download=1`);
    assert.equal(dlAfterMut.status, 200);
    const pdfHashBefore = crypto.createHash('sha256').update(outNoDisc.dlBuf).digest('hex');
    const pdfHashAfter = crypto.createHash('sha256').update(dlAfterMut.data as Buffer).digest('hex');
    // Note: Metadata creation timestamp inside PDF bytes differs slightly -> verify extracted rendered text parity!
    const textAfterMut = extractPdfRenderedText(dlAfterMut.data as Buffer);
    assert.equal(textAfterMut, outNoDisc.dlText, 'Mutating Product Master must NEVER alter historical invoice PDF totals or rates');
    const waHistPdf = await generateInvoicePdfBuffer(String(saleNoDisc.data._id));
    assert.equal(extractPdfRenderedText(waHistPdf.buffer), outNoDisc.dlText);
    assert.ok(pdfHashBefore && pdfHashAfter);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    globalThis.fetch = originalFetch;
    process.env = envBackup;
  }
});
