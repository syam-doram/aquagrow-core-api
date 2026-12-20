import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import express from 'express';
import mongoose from 'mongoose';

import { HarvestDraft, Invoice, LedgerEntry, Payment } from '../db.js';
import { BuyerPayment } from '../models/buyerPayment.js';
import { ShopCulture } from '../models/culture.js';
import { CultureStatementSnapshot } from '../models/cultureStatementSnapshot.js';
import { FarmerCashAdvance } from '../models/farmerCashAdvance.js';
import { HarvestSettlement } from '../models/harvestSettlement.js';
import { ShopRole } from '../models/role.js';
import { SaleReturn } from '../models/saleReturn.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { AuditLog } from '../utils/auditLog.js';
import shopCulturesRouter from '../routes/shopCultures.js';
import {
  buildCultureFinalStatementData,
  generateCultureFinalStatementPdfBuffer,
  type StatementRenderTrace,
} from '../services/cultureFinalStatementPdfService.js';
import { computeCultureFinancialSnapshot } from '../services/cultureLifecycleService.js';
import { signAccess } from '../utils/auth.js';

function deepClone<T>(v: T): T {
  return v === null || v === undefined ? v : JSON.parse(JSON.stringify(v));
}

function getVals(doc: any, parts: string[]): any[] {
  if (parts.length === 0) return [doc];
  if (Array.isArray(doc)) return doc.flatMap((x) => getVals(x, parts));
  if (doc == null || typeof doc !== 'object') return [];
  const [h, ...t] = parts;
  return getVals(doc[h], t);
}

function matches(doc: any, filter: any = {}): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  if (Array.isArray(filter.$or) && !filter.$or.some((sub: any) => matches(doc, sub))) return false;
  for (const [k, exp] of Object.entries(filter)) {
    if (k === '$or') continue;
    const vals = k.includes('.') ? getVals(doc, k.split('.')) : [doc?.[k]];
    const ok = vals.some((act) => {
      if (exp && typeof exp === 'object' && !Array.isArray(exp)) {
        if ('$in' in exp) {
          const list = (exp as any).$in.map((x: any) => (x == null ? x : String(x)));
          if (!list.includes(act == null ? act : String(act))) return false;
        }
        if ('$nin' in exp) {
          const list = (exp as any).$nin.map((x: any) => (x == null ? x : String(x)));
          if (list.includes(act == null ? act : String(act))) return false;
        }
        if ('$ne' in exp && String(act ?? '') === String((exp as any).$ne ?? '')) return false;
        return true;
      }
      return String(act ?? '') === String(exp ?? '');
    });
    if (!ok) return false;
  }
  return true;
}

function wrapQuery(val: any, populateResolver?: (doc: any, fields: string[]) => any) {
  let limitN = Infinity;
  let sortSpec: Record<string, 1 | -1> | null = null;
  const popFields: string[] = [];

  const evalVal = () => {
    let out = Array.isArray(val) ? deepClone(val) : val ? deepClone(val) : val;
    if (Array.isArray(out)) {
      if (sortSpec) {
        out.sort((a: any, b: any) => {
          for (const [k, dir] of Object.entries(sortSpec!)) {
            if (a?.[k] === b?.[k]) continue;
            return a?.[k] < b?.[k] ? -1 * dir : 1 * dir;
          }
          return 0;
        });
      }
      if (Number.isFinite(limitN)) out = out.slice(0, limitN);
      if (populateResolver && popFields.length > 0) out = out.map((x) => populateResolver(x, popFields));
    } else if (out && populateResolver && popFields.length > 0) {
      out = populateResolver(out, popFields);
    }
    return out;
  };

  const q: any = {
    select() { return q; },
    populate(field: string) { popFields.push(field); return q; },
    sort(s: Record<string, 1 | -1>) { sortSpec = s; return q; },
    limit(n: number) { limitN = n; return q; },
    session() { return q; },
    lean() { return Promise.resolve(evalVal()); },
    then(ok: any, err: any) { return Promise.resolve(evalVal()).then(ok, err); },
    catch(err: any) { return Promise.resolve(evalVal()).catch(err); },
  };
  return q;
}

test('Phase E & F: Final statement API supports INTERIM/FINAL/REVISED_FINAL, includeCash toggle, RBAC variant=internal vs redacted farmer copy, snapshots & Telugu glyphs', async (t) => {
  const farmerId = new mongoose.Types.ObjectId();
  const activeCultureId = new mongoose.Types.ObjectId();
  const completedCultureId = new mongoose.Types.ObjectId();

  const farmer = {
    _id: farmerId,
    farmerCode: 'FRM-2026-077',
    name: 'రామకృష్ణ / Ramakrishna',
    phoneNumber: '9876543210',
    whatsappNumber: '9876543210',
    whatsappOptIn: true,
    village: 'భీమవరం / Bhimavaram',
  };

  const cultures = [
    {
      _id: activeCultureId,
      cultureId: 'CUL-2026-A1',
      tenantId: 'shop',
      farmerId,
      cropType: 'Vannamei',
      status: 'active',
      statementRevision: 0,
      startDate: new Date('2026-10-01T00:00:00.000Z'),
    },
    {
      _id: completedCultureId,
      cultureId: 'CUL-2026-F2',
      tenantId: 'shop',
      farmerId,
      cropType: 'Black Tiger',
      status: 'completed',
      statementRevision: 2,
      startDate: new Date('2026-06-01T00:00:00.000Z'),
      endDate: new Date('2026-09-20T00:00:00.000Z'),
      closedByName: 'Owner',
      completionNotes: 'Final close approved',
    },
  ];

  const invoices = [
    {
      _id: new mongoose.Types.ObjectId(),
      invoiceNumber: 'INV-STMT-001',
      farmerId: String(farmerId),
      cultureId: activeCultureId,
      isCreditPurchase: true,
      billingMode: 'credit',
      status: 'completed',
      paymentStatus: 'unpaid',
      createdAt: '2026-10-05T06:00:00.000Z',
      dateKey: '2026-10-05',
      totalAmountPaise: 250000,
      totalCostSnapshotPaise: 190000,
      items: [
        {
          productId: { _id: new mongoose.Types.ObjectId(), name: 'Mega Feed', category: 'Feed', company: 'CPF', baseStockUnit: 'Bag' },
          productName: 'Mega Feed (మెగా ఫీడ్)',
          quantity: 2,
          unit: 'Bag',
          approvedRatePaise: 125000,
          discountAmountPaise: 0,
          gstPercent: 0,
          totalPaise: 250000,
          costSnapshotPaise: 95000,
        },
      ],
    },
    {
      _id: new mongoose.Types.ObjectId(),
      invoiceNumber: 'INV-STMT-CASH',
      farmerId: String(farmerId),
      cultureId: activeCultureId,
      isCreditPurchase: false,
      billingMode: 'cash',
      paymentMode: 'UPI',
      status: 'completed',
      paymentStatus: 'paid',
      createdAt: '2026-10-06T06:00:00.000Z',
      dateKey: '2026-10-06',
      totalAmountPaise: 118000,
      totalCostSnapshotPaise: 85000,
      items: [
        {
          productId: { _id: new mongoose.Types.ObjectId(), name: 'Bio Cure', category: 'Medicine', company: 'Biostadt', baseStockUnit: 'Litre' },
          productName: 'Bio Cure',
          quantity: 1,
          unit: 'Litre',
          approvedRatePaise: 118000,
          discountAmountPaise: 0,
          gstPercent: 18,
          sellingTaxBasis: 'inclusive',
          totalPaise: 118000,
          costSnapshotPaise: 85000,
        },
      ],
    },
    {
      _id: new mongoose.Types.ObjectId(),
      invoiceNumber: 'INV-REV-001',
      farmerId: String(farmerId),
      cultureId: completedCultureId,
      isCreditPurchase: true,
      billingMode: 'credit',
      status: 'completed',
      paymentStatus: 'unpaid',
      createdAt: '2026-06-15T06:00:00.000Z',
      dateKey: '2026-06-15',
      totalAmountPaise: 100000,
      items: [
        {
          productId: { _id: new mongoose.Types.ObjectId(), name: 'Pro Mineral', category: 'Minerals', company: 'Grobest', baseStockUnit: 'Bag' },
          productName: 'Pro Mineral',
          quantity: 2,
          unit: 'Bag',
          approvedRatePaise: 50000,
          discountAmountPaise: 0,
          gstPercent: 5,
          totalPaise: 100000,
        },
      ],
    },
  ];

  const returns = [
    {
      _id: new mongoose.Types.ObjectId(),
      returnNumber: 'RET-2026-01',
      creditNoteNumber: 'CN-2026-01',
      invoiceId: invoices[2]._id,
      farmerId,
      cultureId: completedCultureId,
      refundMethod: 'Credit Adjustment',
      approvalStatus: 'APPROVED',
      refundStatus: 'completed',
      returnDate: new Date('2026-09-25T08:00:00.000Z'),
      dateKey: '2026-09-25',
      totalRefundPaise: 50000,
      returnedCostPaise: 32000,
      cultureCompletedAtReturn: true,
      items: [
        {
          productName: 'Pro Mineral',
          quantity: 1,
          unit: 'Bag',
          conditionGrade: 'SEALED_SALEABLE',
          ratePaise: 50000,
          refundAmountPaise: 50000,
          gstPercent: 5,
          restoredBatchBreakdown: [{ unitCostPaise: 32000, qtyBaseUnits: 1 }],
        },
      ],
    },
  ];

  const advances = [
    {
      _id: new mongoose.Types.ObjectId(),
      advanceNumber: 'FADV-2026-001',
      farmerId,
      cultureId: activeCultureId,
      status: 'APPROVED',
      advanceDate: new Date('2026-10-10T06:00:00.000Z'),
      dateKey: '2026-10-10',
      purpose: 'Seed Transport',
      paymentMethod: 'Cash',
      amountPaise: 50000,
    },
  ];

  const settlements = [
    {
      _id: new mongoose.Types.ObjectId(),
      settlementNumber: 'HAR-2026-01',
      harvestReference: 'HRV-2026-001',
      farmerId,
      cultureId: activeCultureId,
      settlementType: 'parcel',
      operationalStatus: 'REVIEWED_APPROVED',
      status: 'approved',
      acceptedWeightKg: 500,
      grossValuePaise: 1500000,
      totalBuyerCommissionPaise: 45000,
      verifiedPaidDirectToFarmerPaise: 1000000,
      verifiedPaidToKakatiyaPaise: 300000,
      actualHarvestDate: new Date('2026-11-01T06:00:00.000Z'),
      expenses: [],
    },
  ];

  const snapshots: any[] = [];
  let seq = 0;

  const populateCulture = (row: any, fields: string[]) => {
    const out = { ...row };
    if (fields.includes('farmerId') && String(out.farmerId?._id || out.farmerId) === String(farmerId)) {
      out.farmerId = deepClone(farmer);
    }
    return out;
  };

  t.mock.method(ShopRole, 'findOne', () => wrapQuery(null));
  t.mock.method(SequenceCounter, 'findOneAndUpdate', async () => ({ seq: ++seq }));
  t.mock.method(ShopFarmer, 'findById', () => wrapQuery(farmer));
  t.mock.method(ShopCulture, 'findById', (id: any) =>
    wrapQuery(cultures.find((c) => String(c._id) === String(id)) || null, populateCulture)
  );
  t.mock.method(Invoice, 'find', (f: any = {}) => wrapQuery(invoices.filter((x) => matches(x, f))));
  t.mock.method(Payment, 'find', () => wrapQuery([]));
  t.mock.method(SaleReturn, 'find', (f: any = {}) => wrapQuery(returns.filter((x) => matches(x, f))));
  t.mock.method(HarvestSettlement, 'find', (f: any = {}) => wrapQuery(settlements.filter((x) => matches(x, f))));
  t.mock.method(HarvestDraft, 'find', () => wrapQuery([]));
  t.mock.method(LedgerEntry, 'find', () => wrapQuery([]));
  t.mock.method(BuyerPayment, 'find', () => wrapQuery([]));
  t.mock.method(AuditLog, 'find', () => wrapQuery([]));
  t.mock.method(FarmerCashAdvance, 'find', (f: any = {}) => wrapQuery(advances.filter((x) => matches(x, f))));
  t.mock.method(CultureStatementSnapshot, 'create', async (doc: any) => {
    const saved = { _id: new mongoose.Types.ObjectId(), ...deepClone(doc) };
    snapshots.push(saved);
    return saved;
  });
  t.mock.method(CultureStatementSnapshot, 'find', (f: any = {}) =>
    wrapQuery(snapshots.filter((x) => matches(x, f)))
  );

  const app = express();
  app.use('/api/shop/cultures', shopCulturesRouter);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as any;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  const staffToken = signAccess({ sub: 'st-1', id: 'st-1', role: 'billing_staff', tenantId: 'shop', userType: 'staff' });
  const adminToken = signAccess({ sub: 'adm-1', id: 'adm-1', role: 'super_admin', tenantId: 'shop', userType: 'admin' });

  // 1. Staff requesting variant=internal -> 403
  const forbiddenRes = await fetch(`${baseUrl}/api/shop/cultures/${activeCultureId}/final-statement?variant=internal`, {
    headers: { Authorization: `Bearer ${staffToken}` },
  });
  assert.equal(forbiddenRes.status, 403);

  // 2. Staff requesting farmer copy (INTERIM + includeCash=false)
  const interimNoCashRes = await fetch(
    `${baseUrl}/api/shop/cultures/${activeCultureId}/final-statement?variant=farmer&includeCash=false`,
    { headers: { Authorization: `Bearer ${staffToken}` } }
  );
  assert.equal(interimNoCashRes.status, 200);
  const interimData: any = await interimNoCashRes.json();
  assert.equal(interimData.statementType, 'INTERIM');
  assert.equal(interimData.variant, 'farmer');
  assert.equal(interimData.purchaseReturnTimeline.length, 1); // excludes CASH invoice
  assert.equal(interimData.whatsappReadiness.autoSendEnabled, false);
  assert.equal('buyerCommissionPaise' in interimData.harvestSummary, false);
  assert.equal(JSON.stringify(interimData).includes('costSnapshotPaise'), false);

  // 3. Financial Admin requesting variant=internal gets buyerCommissionPaise
  const internalRes = await fetch(`${baseUrl}/api/shop/cultures/${activeCultureId}/final-statement?variant=internal`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(internalRes.status, 200);
  const internalData: any = await internalRes.json();
  assert.equal(internalData.harvestSummary.buyerCommissionPaise, 45000);
  assert.equal(internalData.purchaseReturnTimeline.length, 2); // Credit + Cash

  // 4. Completed culture with statementRevision=2 -> REVISED_FINAL + redaction on returns
  const revRes = await fetch(`${baseUrl}/api/shop/cultures/${completedCultureId}/final-statement?variant=farmer`, {
    headers: { Authorization: `Bearer ${staffToken}` },
  });
  assert.equal(revRes.status, 200);
  const revData: any = await revRes.json();
  assert.equal(revData.statementType, 'REVISED_FINAL');
  assert.equal(revData.revision, 2);
  assert.equal(revData.creditAccountSummary.approvedCreditReturnsPaise, 50000);
  assert.equal(JSON.stringify(revData.returns).includes('returnedCostPaise'), false);
  assert.equal(JSON.stringify(revData.returns).includes('unitCostPaise'), false);

  // 5. PDF stream with ?persist=true stores snapshot and updates /final-statement snapshots[]
  const pdfRes = await fetch(
    `${baseUrl}/api/shop/cultures/${completedCultureId}/final-statement/pdf?variant=farmer&persist=true`,
    { headers: { Authorization: `Bearer ${adminToken}` } }
  );
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
  assert.equal(pdfRes.headers.get('x-statement-type'), 'REVISED_FINAL');
  assert.equal(pdfRes.headers.get('x-statement-revision'), '2');
  const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
  assert.equal(pdfBuf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(pdfBuf.length > 2000);

  const afterSnapRes = await fetch(`${baseUrl}/api/shop/cultures/${completedCultureId}/final-statement?variant=farmer`, {
    headers: { Authorization: `Bearer ${staffToken}` },
  });
  const afterSnapData: any = await afterSnapRes.json();
  assert.equal(afterSnapData.snapshots.length, 1);
  assert.equal(afterSnapData.snapshots[0].revision, 2);
  assert.equal(afterSnapData.snapshots[0].isRevisedAfterClosure, true);
});

test('Phase H Stress: 105 invoices + 28-item multi-page invoice renders 6+ pages with exact C/F == B/F arithmetic and non-duplicated invoice totals', async (t) => {
  const farmerId = new mongoose.Types.ObjectId();
  const cultureId = new mongoose.Types.ObjectId();
  const farmer = {
    _id: farmerId,
    farmerCode: 'FRM-STRESS-105',
    name: 'వెంకట రావు / Venkata Rao',
    phoneNumber: '9123456789',
    village: 'కాకినాడ / Kakinada',
    whatsappOptIn: false,
  };
  const culture = {
    _id: cultureId,
    cultureId: 'CUL-2026-STRESS',
    tenantId: 'shop',
    farmerId,
    cropType: 'Vannamei',
    status: 'completed',
    statementRevision: 0,
    startDate: new Date('2026-07-01T00:00:00.000Z'),
    endDate: new Date('2026-11-15T00:00:00.000Z'),
  };

  const invoices: any[] = [];
  let expectedNetTimelinePaise = 0;

  // 104 regular invoices (Credit & Cash mix)
  for (let i = 1; i <= 104; i++) {
    const isCredit = i % 4 !== 0;
    const amt = 100000 + i * 100; // ₹1,001 .. ₹1,104
    expectedNetTimelinePaise += amt;
    const dt = new Date(Date.UTC(2026, 6, 1 + Math.floor(i / 2), 8, i % 60));
    invoices.push({
      _id: new mongoose.Types.ObjectId(),
      invoiceNumber: `INV-STR-${String(i).padStart(3, '0')}`,
      farmerId: String(farmerId),
      cultureId,
      isCreditPurchase: isCredit,
      billingMode: isCredit ? 'credit' : 'cash',
      paymentMode: isCredit ? undefined : 'UPI',
      status: 'completed',
      createdAt: dt.toISOString(),
      dateKey: dt.toISOString().slice(0, 10),
      totalAmountPaise: amt,
      items: [
        {
          productId: { _id: new mongoose.Types.ObjectId(), name: 'Feed Plus', category: i % 3 === 0 ? 'Medicine' : 'Feed', company: 'CP', baseStockUnit: 'Bag' },
          productName: `ఫీడ్ ఐటమ్ #${i}`,
          quantity: 1,
          unit: 'Bag',
          approvedRatePaise: amt,
          discountAmountPaise: 0,
          gstPercent: 0,
          totalPaise: amt,
        },
      ],
    });
  }

  // 105th invoice: 28 line items forcing a mid-invoice page break!
  const bigItems = Array.from({ length: 28 }, (_, idx) => ({
    productId: { _id: new mongoose.Types.ObjectId(), name: `Mineral Mix ${idx + 1}`, category: 'Minerals', company: 'Avanti', baseStockUnit: 'Kg' },
    productName: `మినరల్ మిక్స్ Line ${idx + 1}`,
    quantity: 1,
    unit: 'Kg',
    approvedRatePaise: 5000,
    discountAmountPaise: 0,
    gstPercent: 5,
    totalPaise: 5000,
  }));
  const bigTotal = 28 * 5000;
  expectedNetTimelinePaise += bigTotal;
  invoices.push({
    _id: new mongoose.Types.ObjectId(),
    invoiceNumber: 'INV-BIG-028',
    farmerId: String(farmerId),
    cultureId,
    isCreditPurchase: true,
    billingMode: 'credit',
    status: 'completed',
    createdAt: '2026-10-15T08:00:00.000Z',
    dateKey: '2026-10-15',
    totalAmountPaise: bigTotal,
    items: bigItems,
  });

  t.mock.method(ShopCulture, 'findById', () => wrapQuery({ ...culture, farmerId: farmer }));
  t.mock.method(Invoice, 'find', () => wrapQuery(invoices));
  t.mock.method(Payment, 'find', () => wrapQuery([{ _id: new mongoose.Types.ObjectId(), paymentNumber: 'PAY-1', createdAt: '2026-11-01T00:00:00Z', amountPaise: 200000, status: 'completed' }]));
  t.mock.method(SaleReturn, 'find', () => wrapQuery([]));
  t.mock.method(HarvestSettlement, 'find', () => wrapQuery([
    {
      _id: new mongoose.Types.ObjectId(),
      harvestReference: 'HRV-S1',
      farmerId,
      cultureId,
      settlementType: 'parcel',
      operationalStatus: 'REVIEWED_APPROVED',
      acceptedWeightKg: 400,
      grossValuePaise: 1200000,
      verifiedPaidDirectToFarmerPaise: 1200000,
      verifiedPaidToKakatiyaPaise: 0,
      totalBuyerCommissionPaise: 99999,
      actualHarvestDate: new Date('2026-10-20T00:00:00Z'),
    },
    {
      _id: new mongoose.Types.ObjectId(),
      harvestReference: 'HRV-S2',
      farmerId,
      cultureId,
      settlementType: 'final',
      operationalStatus: 'REVIEWED_APPROVED',
      acceptedWeightKg: 800,
      grossValuePaise: 2800000,
      verifiedPaidDirectToFarmerPaise: 0,
      verifiedPaidToKakatiyaPaise: 2800000,
      totalBuyerCommissionPaise: 120000,
      actualHarvestDate: new Date('2026-11-12T00:00:00Z'),
    },
  ]));
  t.mock.method(HarvestDraft, 'find', () => wrapQuery([]));
  t.mock.method(LedgerEntry, 'find', () => wrapQuery([]));
  t.mock.method(BuyerPayment, 'find', () => wrapQuery([]));
  t.mock.method(AuditLog, 'find', () => wrapQuery([]));
  t.mock.method(FarmerCashAdvance, 'find', () => wrapQuery([
    { _id: new mongoose.Types.ObjectId(), advanceNumber: 'FADV-S1', farmerId, cultureId, status: 'APPROVED', advanceDate: new Date('2026-08-10T00:00:00Z'), purpose: 'Harvest Labour', paymentMethod: 'Cash', amountPaise: 75000 },
  ]));

  const payload = await buildCultureFinalStatementData({
    cultureId: String(cultureId),
    variant: 'farmer',
    includeCash: true,
    userRole: 'staff',
  });

  let capturedTrace: StatementRenderTrace | null = null;
  const pdfBuf = await generateCultureFinalStatementPdfBuffer(payload, {
    persistSnapshot: false,
    onRenderTrace: (tr) => {
      capturedTrace = tr;
    },
  });

  assert.equal(pdfBuf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(capturedTrace !== null);
  const tr = capturedTrace as StatementRenderTrace;

  // Verify raw PDF page object count matches PDFKit bufferedPageRange count (>= 6 pages)
  const rawPdfLatin1 = pdfBuf.toString('latin1');
  const rawPageMatches = rawPdfLatin1.match(/\/Type \/Page\b/g) || [];
  assert.equal(rawPageMatches.length, tr.pageCount);
  assert.ok(tr.pageCount >= 6, `Expected >= 6 pages for 105+ invoices, got ${tr.pageCount}`);
  assert.ok(tr.page1ContentEndY > 400 && tr.page1ContentEndY < 760, `Page 1 summary must fit comfortably on A4 Page 1 (endY=${tr.page1ContentEndY})`);
  assert.ok(tr.timelinePageTotals.length >= 2, 'Expected per-page subtotals across Purchases & Returns pages');
  const sumPageNets = tr.timelinePageTotals.reduce((s, p) => {
    assert.equal(p.pagePurchaseGrossPaise - p.pageReturnCreditPaise, p.pageNetPaise);
    return s + p.pageNetPaise;
  }, 0);
  assert.equal(sumPageNets, tr.finalTimelineTotalPaise);

  // Verify Page X of Y footer formatting across every single page
  assert.equal(tr.pageFooters.length, tr.pageCount);
  tr.pageFooters.forEach((f, idx) => {
    assert.ok(f.includes(`Page ${idx + 1} of ${tr.pageCount}`), `Mismatch in footer: ${f}`);
  });

  // Verify C/F == B/F arithmetic across every page boundary and monotonic running total
  assert.ok(tr.timelineBreaks.length >= 2, 'Expected multiple C/F -> B/F carry-forward breaks');
  let prevCf = -1;
  for (const br of tr.timelineBreaks) {
    assert.equal(br.cfPaise, br.bfPaise, 'C/F must equal B/F across page boundary');
    assert.ok(br.cfPaise >= prevCf, 'Running timeline cumulative total must stay monotonic on positive invoices');
    prevCf = br.cfPaise;
  }

  // Verify exact final sum & multi-page spanning invoice appears ONCE in invoiceTotalRefs
  assert.equal(tr.finalTimelineTotalPaise, expectedNetTimelinePaise);
  const bigInvoicePrintCount = tr.invoiceTotalRefs.filter((r) => r === 'INV-BIG-028').length;
  assert.equal(bigInvoicePrintCount, 1, 'Multi-page invoice total must be printed exactly once');
  assert.equal(tr.invoiceTotalRefs.length, 105);
  assert.ok(tr.timelineBreaks.some((b) => String(b.continuationNote || '').includes('INV-BIG-028 (contd.)')));
});

test('Phase G: computeCultureFinancialSnapshot exposes categoryBreakdown, remainingFarmerPayoutPaise, pendingReturn blocker & masked buyerCommissionSummary', () => {
  const cId = new mongoose.Types.ObjectId();
  const invs = [
    {
      _id: 'i1',
      billingMode: 'credit',
      totalAmountPaise: 300000,
      items: [
        { productId: { _id: 'p1', category: 'Feed' }, totalPaise: 200000 },
        { productId: { _id: 'p2', category: 'Medicine' }, totalPaise: 100000 },
      ],
    },
    {
      _id: 'i2',
      billingMode: 'cash',
      totalAmountPaise: 50000,
      items: [{ productId: { _id: 'p3', category: 'Minerals' }, totalPaise: 50000 }],
    },
  ];
  const returns = [
    {
      _id: 'r1',
      refundMethod: 'Credit Adjustment',
      approvalStatus: 'APPROVED',
      refundStatus: 'completed',
      totalRefundPaise: 40000,
      items: [{ productId: 'p1', refundAmountPaise: 40000 }],
    },
    {
      _id: 'r2',
      refundMethod: 'Credit Adjustment',
      approvalStatus: 'PENDING_APPROVAL',
      refundStatus: 'pending_approval',
      totalRefundPaise: 15000,
      items: [{ productId: 'p2', refundAmountPaise: 15000 }],
    },
  ];
  const settlements = [
    {
      _id: 's1',
      cultureId: cId,
      settlementType: 'final',
      operationalStatus: 'APPROVED',
      status: 'settled',
      acceptedWeightKg: 500,
      weightKg: 500,
      grossValuePaise: 1000000,
      creditDeductedPaise: 150000,
      verifiedPaidDirectToFarmerPaise: 400000,
      verifiedPaidToKakatiyaPaise: 500000,
      totalBuyerCommissionPaise: 30000,
      commissionApplicable: true,
      expenses: [{ responsibleParty: 'FARMER', amountPaise: 25000 }],
    },
  ];

  const adminSnap = computeCultureFinancialSnapshot({
    culture: { _id: cId, status: 'active', startDate: new Date('2026-10-01T00:00:00Z') },
    invoices: invs,
    payments: [],
    returns,
    settlements,
    drafts: [],
    ledgerEntries: [],
    advances: [{ status: 'APPROVED', amountPaise: 20000 }],
    userRole: 'super_admin',
  });

  assert.equal(adminSnap.categoryBreakdown.Feed.grossCreditPaise, 200000);
  assert.equal(adminSnap.categoryBreakdown.Feed.creditReturnsPaise, 40000);
  assert.equal(adminSnap.categoryBreakdown.Feed.netCreditPaise, 160000);
  assert.equal(adminSnap.categoryBreakdown.Medicine.grossCreditPaise, 100000);
  assert.equal(adminSnap.categoryBreakdown.Minerals.grossCashPaise, 50000);
  assert.equal(adminSnap.pendingReturnsCount, 1);
  assert.equal(adminSnap.closureReady, false);
  assert.ok(adminSnap.closureBlockers.some((b) => b.toLowerCase().includes('product return')));
  assert.equal(adminSnap.remainingFarmerPayoutPaise, 1000000 - 150000 - 400000 - 25000);
  assert.equal(adminSnap.verifiedViaKakatiyaNetPayablePaise, 500000 - 150000);
  assert.equal((adminSnap.buyerCommissionSummary as any).restricted, false);
  assert.equal((adminSnap.buyerCommissionSummary as any).totalCommissionPaise, 30000);

  const staffSnap = computeCultureFinancialSnapshot({
    culture: { _id: cId, status: 'active', startDate: new Date('2026-10-01T00:00:00Z') },
    invoices: invs,
    payments: [],
    returns: [returns[0]],
    settlements,
    drafts: [],
    ledgerEntries: [],
    userRole: 'billing_staff',
  });
  assert.equal(staffSnap.closureReady, true);
  assert.equal((staffSnap.buyerCommissionSummary as any).restricted, true);
  assert.equal('totalCommissionPaise' in (staffSnap.buyerCommissionSummary as any), false);
});
