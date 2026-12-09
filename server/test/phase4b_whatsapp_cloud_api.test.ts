import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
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
import whatsappWebhookRouter from '../routes/whatsappWebhook.js';
import { generateInvoicePdfBuffer, splitScriptRuns } from '../services/invoicePdfService.js';
import {
  formatWaPhone,
  maskIdentifier,
  resolveGraphApiVersion,
  verifyWebhookChallenge,
  verifyWebhookSignature,
  WhatsAppService,
} from '../services/whatsappService.js';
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
      if ('$regex' in expected) {
        const re = new RegExp((expected as any).$regex, (expected as any).$options || '');
        if (!re.test(String(actual ?? ''))) return false;
        continue;
      }
    }
    if (String(actual ?? '') !== String(expected ?? '')) return false;
  }
  return true;
}

test('Stage B Unit: Graph API versioning, identifier masking, Telugu script runs & HMAC webhook verification', () => {
  const envBackup = { ...process.env };
  try {
    delete process.env.WHATSAPP_GRAPH_VERSION;
    assert.equal(resolveGraphApiVersion(), 'v22.0');
    assert.equal(resolveGraphApiVersion('v23.0'), 'v23.0');
    assert.equal(resolveGraphApiVersion('bad-version'), 'v22.0');

    process.env.WHATSAPP_GRAPH_VERSION = 'v23.0';
    process.env.WHATSAPP_API_TOKEN = 'synthetic-secret-token-never-expose';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '1492104770655248';
    process.env.WHATSAPP_WABA_ID = '4793462374314104';
    process.env.WHATSAPP_VERIFY_TOKEN = 'stage-verify-token-42';
    process.env.WHATSAPP_APP_SECRET = 'stage-app-secret-42';

    const cfg = WhatsAppService.getSafeConfigSummary();
    assert.equal(cfg.configured, true);
    assert.equal(cfg.graphVersion, 'v23.0');
    assert.equal(cfg.phoneNumberIdMasked, '••••5248');
    assert.equal(cfg.wabaIdMasked, '••••4104');
    assert.equal(maskIdentifier('123456'), '••••3456');
    assert.equal(formatWaPhone('9876543210'), '919876543210');
    assert.equal(formatWaPhone('+91 98765-43210'), '919876543210');

    const serializedCfg = JSON.stringify(cfg);
    assert.equal(serializedCfg.includes('synthetic-secret-token'), false);
    assert.equal(serializedCfg.includes('stage-app-secret-42'), false);
    assert.equal(serializedCfg.includes('stage-verify-token-42'), false);

    // Webhook GET challenge verification
    const okChallenge = verifyWebhookChallenge({
      mode: 'subscribe',
      token: 'stage-verify-token-42',
      challenge: 'hub_challenge_12345',
    });
    assert.equal(okChallenge.statusCode, 200);
    assert.equal(okChallenge.body, 'hub_challenge_12345');

    const badChallenge = verifyWebhookChallenge({
      mode: 'subscribe',
      token: 'wrong-token',
      challenge: 'hub_challenge_12345',
    });
    assert.equal(badChallenge.statusCode, 403);

    // Webhook POST HMAC-SHA256 verification
    const payloadBuf = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account', entry: [] }), 'utf8');
    const validSig =
      'sha256=' +
      crypto.createHmac('sha256', 'stage-app-secret-42').update(payloadBuf).digest('hex');

    assert.equal(verifyWebhookSignature(payloadBuf, validSig), true);
    assert.equal(verifyWebhookSignature(Buffer.from('tampered', 'utf8'), validSig), false);
    assert.equal(verifyWebhookSignature(payloadBuf, 'sha256=deadbeef'), false);
    assert.equal(verifyWebhookSignature(payloadBuf, undefined), false);

    // Mixed script runs for PDF rendering (English + Telugu + ₹)
    const runs = splitScriptRuns('కాకతీయ అక్వా నీడ్స్ · Invoice ₹1,400.00 Paid');
    assert.equal(runs[0].script, 'te');
    assert.ok(runs[0].text.includes('కాకతీయ'));
    assert.ok(runs.some((r) => r.script === 'en' && r.text.includes('₹1,400.00')));
  } finally {
    process.env = envBackup;
  }
});

test('Stage B E2E: PDF generation (Telugu + cost redaction), auto-send OFF default, Sandbox Media+Utility dispatch, duplicate & ambiguous locks, and Webhook events', async (t) => {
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
  const prodId = new mongoose.Types.ObjectId();
  const batchId = new mongoose.Types.ObjectId();
  const farmerOptInId = new mongoose.Types.ObjectId();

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
        _id: prodId,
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
        purchasePricePaise: 91000,
        cashSellingRatePaise: 118000,
        creditSellingRatePaise: 128000,
        gstRate: 18,
        gstInclusive: true,
        stockQuantity: 40,
        isActive: true,
        usageInstructions: {
          dosage: '1 Packet per acre feed mix',
          timing: 'Morning 7:00 AM',
          applicationMethod: 'Mix uniformly with pellet feed',
          precautions: 'Store dry away from sunlight',
        },
      },
    ],
    batches: [
      {
        _id: batchId,
        productId: prodId,
        batchNumber: 'B-TEST-01',
        quantity: 40,
        availableQuantity: 40,
        purchasePricePaise: 91000,
        landedCostPerPackagePaise: 93500,
        purchaseCostPaise: 91000,
        mrpPaise: 150000,
        expiryDate: new Date('2028-12-31T00:00:00Z'),
        status: 'active',
        stockOwnershipType: 'owned',
      },
    ],
    farmers: [
      {
        _id: farmerOptInId,
        name: 'రామారావు (Ramarao Aquaculture)',
        farmerCode: 'FRM-TE-01',
        phoneNumber: '9876543210',
        whatsappNumber: '9876543210',
        whatsappOptIn: true,
        village: 'భీమవరం',
        totalCreditPaise: 0,
        totalCredit: 0,
        creditApproved: true,
        creditLimitPaise: 5000000,
        isActive: true,
      },
    ],
    cultures: [],
    invoices: [],
    payments: [],
    movements: [],
    ledger: [],
    returns: [],
    supplierInvoices: [],
    discountSettings: [
      {
        tenantId: 'shop',
        enableStaffDiscount: true,
        cashLimitPercent: 5,
        creditLimitPercent: 2,
        maxDiscountPaise: 50000,
        requireApprovalAboveLimit: true,
        preventBelowCostSale: true,
        mandatoryReason: false,
      },
    ],
    approvals: [],
    waSettings: [],
    waMessages: [],
    waTemplates: [],
    waWebhookEvents: [],
    audits: [],
  };

  // Stub Mongoose models cleanly in-memory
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
  t.mock.method(ShopCulture, 'findById', () => wrapQuery(null));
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

  // WhatsApp models with atomic dispatchKey + findOneAndUpdate locking
  t.mock.method(WhatsAppAlertSetting, 'findOne', (filter: any = {}) => {
    const hit = store.waSettings.find((s: any) => matchesFilter(s, filter));
    return wrapQuery(hit ? deepClone(hit) : null);
  });
  t.mock.method(WhatsAppAlertSetting, 'create', async (doc: any) => {
    const obj = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...deepClone(doc) };
    store.waSettings.push(obj);
    return attachSave(store.waSettings, obj);
  });
  t.mock.method(WhatsAppAlertSetting, 'findOneAndUpdate', async (filter: any, upd: any) => {
    let hit = store.waSettings.find((s: any) => matchesFilter(s, filter));
    if (!hit) {
      hit = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...(upd.$set || {}) };
      store.waSettings.push(hit);
    } else {
      Object.assign(hit, upd.$set || {});
    }
    return deepClone(hit);
  });

  t.mock.method(WhatsAppMessage, 'find', (filter: any = {}) =>
    wrapQuery(store.waMessages.filter((m: any) => matchesFilter(m, filter)).slice().reverse())
  );
  t.mock.method(WhatsAppMessage, 'findById', (id: any) => {
    const hit = store.waMessages.find((m: any) => String(m._id) === String(id));
    return wrapQuery(hit ? attachSave(store.waMessages, hit) : null);
  });
  t.mock.method(WhatsAppMessage, 'findOne', (filter: any = {}) => {
    const matches = store.waMessages.filter((m: any) => matchesFilter(m, filter));
    const latest = matches[matches.length - 1] || null;
    return wrapQuery(latest ? attachSave(store.waMessages, latest) : null);
  });
  t.mock.method(WhatsAppMessage, 'countDocuments', async (filter: any = {}) =>
    store.waMessages.filter((m: any) => matchesFilter(m, filter)).length
  );
  t.mock.method(WhatsAppMessage, 'create', async (doc: any) => {
    if (doc.dispatchKey && store.waMessages.some((m: any) => m.dispatchKey === doc.dispatchKey)) {
      const err: any = new Error('E11000 duplicate key error collection: whatsappmessages index: dispatchKey');
      err.code = 11000;
      throw err;
    }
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

  t.mock.method(WhatsAppTemplate, 'find', () => wrapQuery(deepClone(store.waTemplates)));
  t.mock.method(WhatsAppTemplate, 'create', async (doc: any) => {
    const obj = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...deepClone(doc) };
    store.waTemplates.push(obj);
    return attachSave(store.waTemplates, obj);
  });
  t.mock.method(WhatsAppTemplate, 'updateOne', async (filter: any, upd: any) => {
    const hit = store.waTemplates.find((tpl: any) => matchesFilter(tpl, filter));
    if (hit && upd.$set) Object.assign(hit, deepClone(upd.$set));
    return { modifiedCount: hit ? 1 : 0 };
  });
  t.mock.method(WhatsAppTemplate, 'findOneAndUpdate', async (filter: any, upd: any) => {
    let hit = store.waTemplates.find((tpl: any) => matchesFilter(tpl, filter));
    if (!hit) {
      hit = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...(upd.$setOnInsert || {}), ...(upd.$set || {}) };
      store.waTemplates.push(hit);
    } else if (upd.$set) {
      Object.assign(hit, deepClone(upd.$set));
    }
    return deepClone(hit);
  });
  t.mock.method(WhatsAppWebhookEvent, 'create', async (doc: any) => {
    const obj = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...deepClone(doc) };
    store.waWebhookEvents.push(obj);
    return obj;
  });
  t.mock.method(WhatsAppWebhookEvent, 'find', () => wrapQuery(deepClone(store.waWebhookEvents)));

  // Mock Meta Graph API transport cleanly (records all calls & switches behavior by scenario)
  let metaScenario: 'ok' | '4xx' | 'timeout' | '502' | 'auth_fail' | 'tpl_pending' = 'ok';
  let mediaCounter = 0;
  let wamidCounter = 0;
  const metaCalls: Array<{ url: string; method: string; bodyText?: string }> = [];

  globalThis.fetch = (async (url: any, init: any = {}) => {
    const urlStr = String(url);
    // Let local test HTTP calls to 127.0.0.1 execute normally
    if (urlStr.startsWith('http://127.0.0.1:')) {
      return originalFetch(url, init);
    }

    assert.ok(urlStr.startsWith('https://graph.facebook.com/v22.0/'), `Unexpected Meta URL: ${urlStr}`);
    const method = String(init.method || 'GET').toUpperCase();

    if (method === 'GET') {
      if (metaScenario === 'auth_fail') {
        return new Response(
          JSON.stringify({ error: { message: 'Error validating access token: Session has expired', code: 190 } }),
          { status: 401, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('/v22.0/me')) {
        return new Response(JSON.stringify({ id: 'sys-user-1', name: 'Aquagrow System User' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr.includes('/v22.0/app')) {
        return new Response(JSON.stringify({ id: 'app-123456', name: 'Kakatiya ERP App' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr.includes('/1492104770655248?')) {
        return new Response(
          JSON.stringify({
            id: '1492104770655248',
            display_phone_number: '+1 555-168-9930',
            verified_name: 'Test Number',
            quality_rating: 'GREEN',
            account_mode: 'SANDBOX',
            code_verification_status: 'VERIFIED',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('/4793462374314104/subscribed_apps')) {
        return new Response(
          JSON.stringify({ data: [{ whatsapp_business_api_data: { id: 'app-123456', name: 'Kakatiya ERP App' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('/4793462374314104/message_templates')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                name: 'kakatiya_invoice_utility',
                status: metaScenario === 'tpl_pending' ? 'PENDING' : 'APPROVED',
                category: 'UTILITY',
                language: 'en',
                components: [
                  { type: 'HEADER', format: 'DOCUMENT' },
                  {
                    type: 'BODY',
                    text: 'Dear {{1}}, thank you for choosing {{2}}. Attached {{3}} #{{4}} dated {{5}}. Total ₹{{6}} ({{7}}).',
                  },
                ],
              },
              {
                name: 'hello_world',
                status: 'APPROVED',
                category: 'UTILITY',
                language: 'en_US',
                components: [{ type: 'BODY', text: 'Welcome and congratulations!! This message demonstrates your ability to send a WhatsApp message notification.' }],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('/4793462374314104?')) {
        return new Response(
          JSON.stringify({
            id: '4793462374314104',
            name: 'Sandbox WABA',
            currency: 'INR',
            timezone_id: '76',
            account_review_status: 'APPROVED',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: { message: 'Unhandled GET', code: 100 } }), { status: 400 });
    }

    assert.ok(urlStr.startsWith('https://graph.facebook.com/v22.0/1492104770655248/'), `Unexpected Meta URL: ${urlStr}`);
    if (urlStr.endsWith('/media')) {
      metaCalls.push({ url: urlStr, method: String(init.method || 'POST') });
      return new Response(JSON.stringify({ id: `media-sandbox-${++mediaCounter}` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const bodyText = typeof init.body === 'string' ? init.body : '';
    metaCalls.push({ url: urlStr, method: String(init.method || 'POST'), bodyText });

    if (metaScenario === 'timeout') {
      const err: any = new Error('The operation timed out');
      err.name = 'TimeoutError';
      throw err;
    }
    if (metaScenario === '502') {
      return new Response(JSON.stringify({ error: { message: 'Bad Gateway', code: 502 } }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (metaScenario === '4xx') {
      return new Response(
        JSON.stringify({ error: { message: 'Message undeliverable (recipient phone)', code: 131026 } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(JSON.stringify({ messages: [{ id: `wamid.SANDBOX_${++wamidCounter}` }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  // Build test Express server
  const app = express();
  app.use(
    express.json({
      limit: '5mb',
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );
  app.use('/api/webhooks/whatsapp', whatsappWebhookRouter);
  app.use('/api/whatsapp', whatsappRouter);
  app.use('/api/shop/sales', salesRouter);
  app.use('/api/shop/invoices', invoicesRouter);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const ownerToken = signAccess({ sub: String(ownerId), role: 'owner', tenantId: 'shop', userType: 'admin' });
  const salesAdminToken = signAccess({ sub: String(new mongoose.Types.ObjectId()), role: 'sales_admin', tenantId: 'shop', userType: 'admin' });
  const staffToken = signAccess({ sub: String(staffId), role: 'billing_staff', tenantId: 'shop', userType: 'staff' });

  async function callApi(token: string | null, method: string, reqPath: string, body?: any, headers: Record<string, string> = {}) {
    const res = await originalFetch(`${baseUrl}${reqPath}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    });
    const contentType = res.headers.get('content-type') || '';
    const rawBuf = Buffer.from(await res.arrayBuffer());
    const data = contentType.includes('application/json')
      ? JSON.parse(rawBuf.toString('utf8'))
      : contentType.includes('application/pdf')
        ? rawBuf
        : rawBuf.toString('utf8');
    return { status: res.status, headers: res.headers, data };
  }

  try {
    // 1. RBAC protection: billing_staff cannot access Admin WhatsApp endpoints
    const staffCfgRes = await callApi(staffToken, 'GET', '/api/whatsapp/config');
    assert.equal(staffCfgRes.status, 403);
    const staffToggleRes = await callApi(staffToken, 'PUT', '/api/whatsapp/settings', { autoSendInvoiceOnBilling: true });
    assert.equal(staffToggleRes.status, 403);

    // 2. Safe config never leaks access token or app secret
    const ownerCfgRes = await callApi(ownerToken, 'GET', '/api/whatsapp/config');
    assert.equal(ownerCfgRes.status, 200);
    assert.equal(ownerCfgRes.data.graphVersion, 'v22.0');
    assert.equal(JSON.stringify(ownerCfgRes.data).includes('synthetic-sandbox-token-value'), false);
    assert.equal(JSON.stringify(ownerCfgRes.data).includes('sandbox-hmac-secret-key'), false);

    // 3. Auto-send strictly defaults to OFF
    const defSettings = await callApi(ownerToken, 'GET', '/api/whatsapp/settings');
    assert.equal(defSettings.status, 200);
    assert.equal(defSettings.data.autoSendInvoiceOnBilling, false);
    assert.equal(defSettings.data.requireCustomerConsent, true);

    // 4. Create Cash Invoice while auto-send is OFF -> zero Meta calls & status=disabled_by_admin
    const bill1 = await callApi(staffToken, 'POST', '/api/shop/sales', {
      billingMode: 'cash',
      customerType: 'shop_farmer',
      farmerId: String(farmerOptInId),
      items: [{ productId: String(prodId), quantity: 1, unit: 'Packet' }],
      payment: { method: 'Cash' },
    });
    assert.equal(bill1.status, 201);
    assert.equal(bill1.data.whatsappDelivery.status, 'disabled_by_admin');
    assert.equal(metaCalls.length, 0);

    // 5. Download server-side Invoice PDF from BOTH /sales/:id/pdf & /invoices/:id/pdf & verify cost redaction
    const pdfRes1 = await callApi(staffToken, 'GET', `/api/shop/sales/${bill1.data._id}/pdf?download=1`);
    assert.equal(pdfRes1.status, 200);
    assert.match(pdfRes1.headers.get('content-type') || '', /application\/pdf/);
    assert.equal(pdfRes1.data.subarray(0, 5).toString('utf8'), '%PDF-');
    assert.ok(pdfRes1.data.length > 5000);
    assert.equal(pdfRes1.data.includes('91000'), false);
    assert.equal(pdfRes1.data.includes('93500'), false);

    const pdfRes2 = await callApi(staffToken, 'GET', `/api/shop/invoices/${bill1.data._id}/pdf`);
    assert.equal(pdfRes2.status, 200);
    assert.equal(pdfRes2.data.subarray(0, 5).toString('utf8'), '%PDF-');

    const pdfInfo = await generateInvoicePdfBuffer(String(bill1.data._id));
    assert.equal(pdfInfo.documentTitle, 'TAX INVOICE');
    assert.equal(pdfInfo.contract.invoice.grossProfitPaise, undefined);
    assert.equal(pdfInfo.contract.invoice.landedCostTotalPaise, undefined);

    // Save sample bilingual Telugu+EN PDF into scratch artifacts directory for visual inspection
    const scratchDir = 'C:\\Users\\syamk\\.gemini\\antigravity\\brain\\4d904b85-bfc1-4cf6-bb20-388ccc99a9bd\\scratch';
    fs.mkdirSync(scratchDir, { recursive: true });
    fs.writeFileSync(path.join(scratchDir, 'sample-telugu-invoice.pdf'), pdfInfo.buffer);

    // 6. Manual utilityTemplateApproved override is ignored until verified live via Meta Diagnostics
    const updSettings = await callApi(ownerToken, 'PUT', '/api/whatsapp/settings', {
      autoSendInvoiceOnBilling: true,
      requireCustomerConsent: true,
      utilityTemplateName: 'kakatiya_invoice_utility',
      utilityTemplateLanguage: 'en',
      utilityTemplateApproved: true, // must be ignored!
    });
    assert.equal(updSettings.status, 200);
    assert.equal(updSettings.data.autoSendInvoiceOnBilling, true);
    assert.equal(updSettings.data.utilityTemplateApproved, false);

    // Run Meta Diagnostics -> verifies token, phone, WABA, webhook subscription & kakatiya_invoice_utility -> sets utilityTemplateApproved=true
    const diagVerifyRes = await callApi(ownerToken, 'GET', '/api/whatsapp/meta/diagnostics');
    assert.equal(diagVerifyRes.status, 200);
    assert.equal(diagVerifyRes.data.overallStatus, 'verified');
    assert.equal(diagVerifyRes.data.checks.token.valid, true);
    assert.equal(diagVerifyRes.data.checks.phoneNumber.displayPhoneNumber, '+1 555-168-9930');
    assert.equal(diagVerifyRes.data.checks.waba.ok, true);
    assert.equal(diagVerifyRes.data.checks.webhookSubscription.subscribed, true);
    assert.equal(diagVerifyRes.data.checks.template.approved, true);
    assert.equal(diagVerifyRes.data.checks.template.invoicePayloadCompatible, true);
    assert.equal(diagVerifyRes.data.checks.template.bodyParamCount, 7);

    // 7. Non-opted-in walk-in customer stays skipped even when auto-send is ON
    const billOptOut = await callApi(staffToken, 'POST', '/api/shop/sales', {
      billingMode: 'cash',
      customerType: 'walk_in',
      walkInCustomer: { name: 'Walkin NoOptIn', phoneNumber: '9888811111', whatsappOptIn: false },
      items: [{ productId: String(prodId), quantity: 1, unit: 'Packet' }],
      payment: { method: 'Cash' },
    });
    assert.equal(billOptOut.status, 201);
    assert.equal(billOptOut.data.whatsappDelivery.status, 'skipped_not_opted_in');
    assert.equal(metaCalls.length, 0);

    // 8. Opted-in customer auto-sends PDF via Media upload + Utility template on Sandbox test number
    const billAutoOk = await callApi(staffToken, 'POST', '/api/shop/invoices', {
      billingMode: 'cash',
      customerType: 'shop_farmer',
      farmerId: String(farmerOptInId),
      items: [{ productId: String(prodId), quantity: 1, unit: 'Packet' }],
      payment: { method: 'Cash' },
    });
    assert.equal(billAutoOk.status, 201);
    assert.equal(billAutoOk.data.whatsappDelivery.status, 'sent');
    assert.equal(billAutoOk.data.whatsappDelivery.pdfGenerated, true);
    assert.equal(billAutoOk.data.whatsappDelivery.providerMessageId, 'wamid.SANDBOX_1');
    assert.equal(metaCalls.length, 2); // 1 media upload + 1 utility template send
    const sentMsgPayload = JSON.parse(metaCalls[1].bodyText || '{}');
    assert.equal(sentMsgPayload.type, 'template');
    assert.equal(sentMsgPayload.template.name, 'kakatiya_invoice_utility');
    assert.equal(sentMsgPayload.template.components[0].parameters[0].type, 'document');
    assert.equal(sentMsgPayload.template.components[0].parameters[0].document.id, 'media-sandbox-1');

    // 9. Duplicate-send protection (both sequential manual send and parallel calls on bill1)
    const dupManual = await callApi(staffToken, 'POST', `/api/whatsapp/invoices/${billAutoOk.data._id}`, {});
    assert.equal(dupManual.status, 200);
    assert.equal(dupManual.data.duplicatePrevented, true);
    assert.equal(metaCalls.length, 2); // No additional Meta request!

    const [c1, c2] = await Promise.all([
      callApi(staffToken, 'POST', `/api/whatsapp/invoices/${bill1.data._id}`, {}),
      callApi(staffToken, 'POST', `/api/whatsapp/invoices/${bill1.data._id}`, {}),
    ]);
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);
    assert.equal(metaCalls.length, 4); // Only 1 pair of /media + /messages across both parallel calls!

    // 10. Signed Meta Webhook: GET challenge, tampered 401, sent -> delivered -> read, echo & history skip
    const whGetOk = await callApi(
      null,
      'GET',
      '/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-sandbox-token&hub.challenge=ECHO_88'
    );
    assert.equal(whGetOk.status, 200);
    assert.equal(whGetOk.data, 'ECHO_88');

    const whBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '4793462374314104',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: '1492104770655248' },
                statuses: [
                  { id: 'wamid.SANDBOX_1', status: 'delivered', timestamp: '1765240000' },
                  { id: 'wamid.SANDBOX_1', status: 'read', timestamp: '1765240060' },
                ],
              },
            },
            {
              field: 'smb_message_echoes',
              value: {
                metadata: { phone_number_id: '1492104770655248' },
                message_echoes: [{ id: 'wamid.ECHO_1', type: 'text' }],
              },
            },
            {
              field: 'history',
              value: {
                metadata: { phone_number_id: '1492104770655248' },
                threads: [{ id: 't1', messages: [{ text: { body: 'old chat must not be imported' } }] }],
              },
            },
          ],
        },
      ],
    });
    const whTamper = await callApi(null, 'POST', '/api/webhooks/whatsapp', whBody, {
      'x-hub-signature-256': 'sha256=0000000000000000000000000000000000000000000000000000000000000000',
    });
    assert.equal(whTamper.status, 401);

    const whValidSig =
      'sha256=' + crypto.createHmac('sha256', 'sandbox-hmac-secret-key').update(Buffer.from(whBody, 'utf8')).digest('hex');
    const whOk = await callApi(null, 'POST', '/api/webhooks/whatsapp', whBody, {
      'x-hub-signature-256': whValidSig,
    });
    assert.equal(whOk.status, 200);
    assert.equal(whOk.data.statusesUpdated, 2);
    assert.equal(whOk.data.echoAcked, 1);
    assert.equal(whOk.data.historySkipped, 1);

    const histAfterRead = await callApi(staffToken, 'GET', `/api/whatsapp/invoices/${billAutoOk.data._id}/history`);
    assert.equal(histAfterRead.status, 200);
    assert.equal(histAfterRead.data.latest.status, 'read');

    // Out-of-order replay / regression must NOT downgrade `read` back to `sent` or `failed`
    const regressBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '4793462374314104',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: '1492104770655248' },
                statuses: [
                  { id: 'wamid.SANDBOX_1', status: 'delivered', timestamp: '1765240000' }, // duplicate
                  { id: 'wamid.SANDBOX_1', status: 'failed', timestamp: '1765240100' }, // must not regress delivered/read
                ],
              },
            },
          ],
        },
      ],
    });
    const regressSig =
      'sha256=' + crypto.createHmac('sha256', 'sandbox-hmac-secret-key').update(Buffer.from(regressBody, 'utf8')).digest('hex');
    await callApi(null, 'POST', '/api/webhooks/whatsapp', regressBody, { 'x-hub-signature-256': regressSig });
    const histNoRegress = await callApi(staffToken, 'GET', `/api/whatsapp/invoices/${billAutoOk.data._id}/history`);
    assert.equal(histNoRegress.data.latest.status, 'read');

    // 11. Deterministic 4xx error marks failed & allows safe retry -> succeeds
    metaScenario = '4xx';
    const bill4xx = await callApi(staffToken, 'POST', '/api/shop/sales', {
      billingMode: 'cash',
      customerType: 'shop_farmer',
      farmerId: String(farmerOptInId),
      items: [{ productId: String(prodId), quantity: 1, unit: 'Packet' }],
      payment: { method: 'Cash' },
    });
    assert.equal(bill4xx.data.whatsappDelivery.status, 'failed');
    assert.equal(bill4xx.data.whatsappDelivery.canRetrySafely, true);
    assert.equal(bill4xx.data.whatsappDelivery.ambiguousFailure, false);
    assert.equal(bill4xx.data.whatsappDelivery.metaErrorCode, '131026');

    metaScenario = 'ok';
    const safeRetryRes = await callApi(staffToken, 'POST', `/api/whatsapp/invoices/${bill4xx.data._id}/retry`, {});
    assert.equal(safeRetryRes.status, 200);
    assert.equal(safeRetryRes.data.status, 'sent');
    assert.equal(safeRetryRes.data.retryCount, 1);

    // 12. Ambiguous timeout locks auto/normal retry (409 AMBIGUOUS_SEND_LOCKED) until explicit Admin override
    metaScenario = 'timeout';
    const billTimeout = await callApi(staffToken, 'POST', '/api/shop/sales', {
      billingMode: 'cash',
      customerType: 'shop_farmer',
      farmerId: String(farmerOptInId),
      items: [{ productId: String(prodId), quantity: 1, unit: 'Packet' }],
      payment: { method: 'Cash' },
    });
    assert.equal(billTimeout.data.whatsappDelivery.status, 'ambiguous_review_required');
    assert.equal(billTimeout.data.whatsappDelivery.ambiguousFailure, true);
    assert.equal(billTimeout.data.whatsappDelivery.canRetrySafely, false);

    metaScenario = 'ok';
    const blockedStaffRetry = await callApi(staffToken, 'POST', `/api/whatsapp/invoices/${billTimeout.data._id}/retry`, {});
    assert.equal(blockedStaffRetry.status, 409);
    assert.equal(blockedStaffRetry.data.code, 'AMBIGUOUS_SEND_LOCKED');

    const blockedAdminRetry = await callApi(
      ownerToken,
      'POST',
      `/api/whatsapp/retry/${billTimeout.data.whatsappDelivery.logId}`,
      {}
    );
    assert.equal(blockedAdminRetry.status, 409);
    assert.equal(blockedAdminRetry.data.code, 'AMBIGUOUS_SEND_LOCKED');

    const adminOverrideRetry = await callApi(
      ownerToken,
      'POST',
      `/api/whatsapp/retry/${billTimeout.data.whatsappDelivery.logId}`,
      { confirmAmbiguousOverride: true }
    );
    assert.equal(adminOverrideRetry.status, 200);
    assert.equal(adminOverrideRetry.data.status, 'sent');

    // 13. Admin Stats, Messages & Templates API contracts match UI
    const statsRes = await callApi(ownerToken, 'GET', '/api/whatsapp/stats');
    assert.equal(statsRes.status, 200);
    assert.equal(statsRes.data.read, 1);
    assert.equal(statsRes.data.failedMessages, 0);
    assert.ok(statsRes.data.deliveryRate > 0);

    // 14. Meta Diagnostics & Sandbox Test RBAC, Safety Locks, Token Failure, & Idempotent Send
    // Non-Super-Admin (`sales_admin` even with `whatsapp:manage`, plus `billing_staff`) rejected 403
    assert.equal((await callApi(salesAdminToken, 'GET', '/api/whatsapp/meta/diagnostics')).status, 403);
    assert.equal((await callApi(staffToken, 'GET', '/api/whatsapp/meta/diagnostics')).status, 403);
    assert.equal(
      (
        await callApi(salesAdminToken, 'POST', '/api/whatsapp/meta/sandbox-test', {
          recipient: '+917382279533',
          templateName: 'hello_world',
          confirmSandboxSend: true,
        })
      ).status,
      403
    );

    // Auth failure returns actionable sanitized error without leaking secret tokens
    metaScenario = 'auth_fail';
    const failDiag = await callApi(ownerToken, 'GET', '/api/whatsapp/meta/diagnostics');
    assert.equal(failDiag.status, 200);
    assert.equal(failDiag.data.overallStatus, 'auth_failed');
    assert.equal(failDiag.data.checks.token.metaErrorCode, '190');
    assert.equal(JSON.stringify(failDiag.data).includes('synthetic-sandbox-token-value'), false);
    assert.equal(JSON.stringify(failDiag.data).includes('sandbox-hmac-secret-key'), false);

    // Pending template check revokes automatic approval & blocks sandbox test send (409)
    metaScenario = 'tpl_pending';
    const pendDiag = await callApi(ownerToken, 'GET', '/api/whatsapp/meta/diagnostics');
    assert.equal(pendDiag.data.checks.template.status, 'PENDING');
    assert.equal(pendDiag.data.checks.template.approved, false);
    const settingsAfterPend = await callApi(ownerToken, 'GET', '/api/whatsapp/settings');
    assert.equal(settingsAfterPend.data.utilityTemplateApproved, false);

    const pendSendRes = await callApi(ownerToken, 'POST', '/api/whatsapp/meta/sandbox-test', {
      recipient: '+917382279533',
      templateName: 'kakatiya_invoice_utility',
      confirmSandboxSend: true,
    });
    assert.equal(pendSendRes.status, 409);
    assert.equal(pendSendRes.data.code, 'TEMPLATE_NOT_APPROVED');

    // Enforce recipient & confirmation locks
    metaScenario = 'ok';
    const badRecipient = await callApi(ownerToken, 'POST', '/api/whatsapp/meta/sandbox-test', {
      recipient: '+919999999999',
      templateName: 'hello_world',
      confirmSandboxSend: true,
    });
    assert.equal(badRecipient.status, 403);
    assert.equal(badRecipient.data.code, 'SANDBOX_RECIPIENT_LOCKED');

    const noConfirm = await callApi(ownerToken, 'POST', '/api/whatsapp/meta/sandbox-test', {
      recipient: '+917382279533',
      templateName: 'hello_world',
      confirmSandboxSend: false,
    });
    assert.equal(noConfirm.status, 400);
    assert.equal(noConfirm.data.code, 'SANDBOX_CONFIRMATION_REQUIRED');

    // Enforce Sandbox Phone ID lock (shop number 1417953721411799 must be blocked!)
    process.env.WHATSAPP_PHONE_NUMBER_ID = '1417953721411799';
    const shopNumBlocked = await callApi(ownerToken, 'POST', '/api/whatsapp/meta/sandbox-test', {
      recipient: '+917382279533',
      templateName: 'hello_world',
      confirmSandboxSend: true,
    });
    assert.equal(shopNumBlocked.status, 403);
    assert.equal(shopNumBlocked.data.code, 'SANDBOX_ENV_LOCKED');
    process.env.WHATSAPP_PHONE_NUMBER_ID = '1492104770655248';

    // Successful Sandbox template send (`hello_world`) + duplicate lock + webhook delivered update
    const callsBeforeSandbox = metaCalls.length;
    const sbOk = await callApi(ownerToken, 'POST', '/api/whatsapp/meta/sandbox-test', {
      recipient: '+917382279533',
      templateName: 'hello_world',
      templateLanguage: 'en_US',
      confirmSandboxSend: true,
      idempotencyKey: 'sb-run-001',
    });
    assert.equal(sbOk.status, 200);
    assert.equal(sbOk.data.status, 'sent');
    assert.equal(metaCalls.length, callsBeforeSandbox + 1);

    const sbDup = await callApi(ownerToken, 'POST', '/api/whatsapp/meta/sandbox-test', {
      recipient: '+917382279533',
      templateName: 'hello_world',
      templateLanguage: 'en_US',
      confirmSandboxSend: true,
      idempotencyKey: 'sb-run-001',
    });
    assert.equal(sbDup.status, 200);
    assert.equal(sbDup.data.duplicatePrevented, true);
    assert.equal(metaCalls.length, callsBeforeSandbox + 1);

    const sbWamid = sbOk.data.providerMessageId;
    const sbWhBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '4793462374314104',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: '1492104770655248' },
                statuses: [{ id: sbWamid, status: 'delivered', timestamp: '1765240500' }],
              },
            },
          ],
        },
      ],
    });
    const sbSig =
      'sha256=' + crypto.createHmac('sha256', 'sandbox-hmac-secret-key').update(Buffer.from(sbWhBody, 'utf8')).digest('hex');
    await callApi(null, 'POST', '/api/webhooks/whatsapp', sbWhBody, { 'x-hub-signature-256': sbSig });
    const sbLogs = await callApi(ownerToken, 'GET', '/api/whatsapp/messages?farmerId=SANDBOX_TEST');
    assert.equal(sbLogs.status, 200);
    assert.equal(sbLogs.data[0].status, 'delivered');

    // Verify sandbox rate limiter blocks >5 burst requests when rate limiting is active
    process.env.NODE_ENV = 'production';
    const burstStatuses: number[] = [];
    for (let k = 0; k < 6; k += 1) {
      const r = await callApi(ownerToken, 'POST', '/api/whatsapp/meta/sandbox-test', {
        recipient: '+917382279533',
        templateName: 'hello_world',
        templateLanguage: 'en_US',
        confirmSandboxSend: true,
        idempotencyKey: 'sb-run-001',
      });
      burstStatuses.push(r.status);
    }
    assert.equal(burstStatuses[5], 429);
  } finally {
    globalThis.fetch = originalFetch;
    process.env = envBackup;
    server.close();
  }
});
