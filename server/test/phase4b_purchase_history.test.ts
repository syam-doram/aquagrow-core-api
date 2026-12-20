import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import express from 'express';
import mongoose from 'mongoose';

import { Invoice } from '../db.js';
import { ShopCulture } from '../models/culture.js';
import { ShopRole } from '../models/role.js';
import { SaleReturn } from '../models/saleReturn.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import shopCulturesRouter from '../routes/shopCultures.js';
import shopFarmersRouter from '../routes/shopFarmers.js';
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
        if ('$gte' in exp && new Date(act).getTime() < new Date((exp as any).$gte).getTime()) return false;
        if ('$lte' in exp && new Date(act).getTime() > new Date((exp as any).$lte).getTime()) return false;
        return true;
      }
      return String(act ?? '') === String(exp ?? '');
    });
    if (!ok) return false;
  }
  return true;
}

function wrapQuery(val: any, postMap?: (arr: any[]) => any[]) {
  let limitN = Infinity;
  let sortSpec: Record<string, 1 | -1> | null = null;
  const resolveVal = () => {
    let out = Array.isArray(val) ? deepClone(val) : val;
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
      if (postMap) out = postMap(out);
    }
    return out;
  };
  const q: any = {
    select() { return q; },
    populate() { return q; },
    sort(s: Record<string, 1 | -1>) { sortSpec = s; return q; },
    limit(n: number) { limitN = n; return q; },
    session() { return q; },
    lean() { return Promise.resolve(resolveVal()); },
    then(ok: any, err: any) { return Promise.resolve(resolveVal()).then(ok, err); },
    catch(err: any) { return Promise.resolve(resolveVal()).catch(err); },
  };
  return q;
}

test('Phase C: Date-wise purchase history separates Cash/Credit, filters categories/cultures, redacts costs & renders EN+Telugu PDF', async (t) => {
  const farmerId = new mongoose.Types.ObjectId();
  const activeCultId = new mongoose.Types.ObjectId();
  const compCultId = new mongoose.Types.ObjectId();

  const farmers = [
    {
      _id: farmerId,
      farmerCode: 'FRM-2026-0101',
      name: 'రాజు ఫార్మర్ / Raju Farmer',
      phoneNumber: '9848099887',
      village: 'Bhimalapuram',
    },
  ];
  const cultures = [
    {
      _id: activeCultId,
      cultureId: 'CULT-2026-0002',
      farmerId,
      cropType: 'Vannamei',
      status: 'active',
      startDate: '2026-12-01T00:00:00.000Z',
    },
    {
      _id: compCultId,
      cultureId: 'CULT-2026-0001',
      farmerId,
      cropType: 'Vannamei',
      status: 'completed',
      startDate: '2026-08-01T00:00:00.000Z',
      endDate: '2026-11-15T00:00:00.000Z',
    },
  ];
  const invoices = [
    {
      _id: new mongoose.Types.ObjectId(),
      invoiceNumber: 'INV-2026-001',
      farmerId: String(farmerId),
      cultureId: activeCultId,
      billingMode: 'cash',
      paymentMode: 'Cash',
      paymentStatus: 'paid',
      status: 'completed',
      createdAt: '2026-12-10T05:30:00.000Z', // 10-12-2026 IST
      totalAmountPaise: 165000,
      paidAmountPaise: 165000,
      creditAmountPaise: 0,
      balanceDuePaise: 0,
      items: [
        {
          productId: { _id: 'p1', name: 'Manamei 1 Feed', code: 'FD-01', category: 'Feed', company: 'CPF', baseStockUnit: 'Bag' },
          productName: 'Manamei 1 Feed',
          productCode: 'FD-01',
          company: 'CPF',
          category: 'Feed',
          quantity: 1,
          unit: 'Bag',
          approvedRatePaise: 180000,
          unitPricePaise: 165000,
          discountAmountPaise: 15000,
          gstPercent: 0,
          sellingTaxBasis: 'inclusive',
          taxableAmountPaise: 165000,
          gstAmountPaise: 0,
          totalPaise: 165000,
          costSnapshotPaise: 140000, // confidential cost! Must never leak!
          costExclGstSnapshotPaise: 140000,
        },
      ],
    },
    {
      _id: new mongoose.Types.ObjectId(),
      invoiceNumber: 'INV-2026-002',
      farmerId: String(farmerId),
      cultureId: activeCultId,
      billingMode: 'credit',
      paymentMode: 'Credit',
      paymentStatus: 'unpaid',
      status: 'completed',
      createdAt: '2026-12-10T09:00:00.000Z', // Same IST date 10-12-2026
      totalAmountPaise: 236000,
      paidAmountPaise: 0,
      creditAmountPaise: 236000,
      balanceDuePaise: 236000,
      items: [
        {
          productId: { _id: 'p2', name: 'Virkon Aqua / మందు', code: 'MED-01', category: 'Medicine', company: 'Lanxess', baseStockUnit: 'Bottle' },
          productName: 'Virkon Aqua / మందు',
          productCode: 'MED-01',
          company: 'Lanxess',
          category: 'Medicine',
          quantity: 2,
          unit: 'Bottle',
          approvedRatePaise: 118000,
          unitPricePaise: 118000,
          discountAmountPaise: 0,
          gstPercent: 18,
          sellingTaxBasis: 'inclusive',
          taxableAmountPaise: 200000,
          gstAmountPaise: 36000,
          totalPaise: 236000,
          costSnapshotPaise: 150000,
        },
      ],
    },
    {
      _id: new mongoose.Types.ObjectId(),
      invoiceNumber: 'INV-2026-003',
      farmerId: String(farmerId),
      cultureId: compCultId,
      billingMode: 'credit',
      paymentMode: 'Credit',
      paymentStatus: 'paid',
      status: 'completed',
      createdAt: '2026-09-05T06:00:00.000Z', // 05-09-2026 completed culture
      totalAmountPaise: 90000,
      paidAmountPaise: 90000,
      creditAmountPaise: 90000,
      balanceDuePaise: 0,
      items: [
        {
          productId: { _id: 'p3', name: 'K-Max Minerals', code: 'MIN-01', category: 'Minerals', company: 'CPF', baseStockUnit: 'Bag' },
          productName: 'K-Max Minerals',
          productCode: 'MIN-01',
          company: 'CPF',
          category: 'Minerals',
          quantity: 1,
          unit: 'Bag',
          approvedRatePaise: 90000,
          unitPricePaise: 90000,
          discountAmountPaise: 0,
          gstPercent: 5,
          sellingTaxBasis: 'inclusive',
          taxableAmountPaise: 85714,
          gstAmountPaise: 4286,
          totalPaise: 90000,
          costSnapshotPaise: 70000,
        },
      ],
    },
    {
      _id: new mongoose.Types.ObjectId(),
      invoiceNumber: 'INV-2026-CANC',
      farmerId: String(farmerId),
      cultureId: activeCultId,
      billingMode: 'credit',
      paymentStatus: 'cancelled',
      status: 'cancelled',
      createdAt: '2026-12-11T06:00:00.000Z',
      totalAmountPaise: 500000,
      items: [],
    },
  ];

  t.mock.method(ShopRole, 'findOne', () => wrapQuery(null));
  t.mock.method(ShopFarmer, 'findById', (id: any) =>
    wrapQuery(farmers.find((f) => String(f._id) === String(id)) || null)
  );
  t.mock.method(ShopCulture, 'find', (f: any = {}) => wrapQuery(cultures.filter((c) => matches(c, f))));
  t.mock.method(ShopCulture, 'findById', (id: any) =>
    wrapQuery(cultures.find((c) => String(c._id) === String(id)) || null)
  );
  t.mock.method(Invoice, 'find', (f: any = {}) => wrapQuery(invoices.filter((inv) => matches(inv, f))));
  t.mock.method(SaleReturn, 'find', () => wrapQuery([]));

  const app = express();
  app.use('/api/shop/farmers', shopFarmersRouter);
  app.use('/api/shop/cultures', shopCulturesRouter);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as any;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  const staffToken = signAccess({ sub: 'st-1', id: 'st-1', role: 'billing_staff', tenantId: 'Juvvaladinne', userType: 'staff' });
  const callApi = async (p: string, asBuf = false) => {
    const res = await fetch(`${baseUrl}${p}`, { headers: { Authorization: `Bearer ${staffToken}` } });
    if (asBuf) return { status: res.status, ct: res.headers.get('content-type'), buf: Buffer.from(await res.arrayBuffer()) };
    return { status: res.status, data: await res.json() };
  };

  // 1. All purchases grouped by date: excludes cancelled INV-2026-CANC, separates Cash & Credit
  const allRes: any = await callApi(`/api/shop/farmers/${farmerId}/purchases`);
  assert.equal(allRes.status, 200);
  assert.equal(allRes.data.billCount, 3);
  assert.equal(allRes.data.totalPurchasedPaise, 491000);
  assert.equal(allRes.data.cashPurchasedPaise, 165000);
  assert.equal(allRes.data.creditPurchasedPaise, 326000); // 236000 + 90000 even though INV-003 was later paid
  assert.equal(allRes.data.dateGroups.length, 2); // 2026-12-10 and 2026-09-05
  assert.equal(allRes.data.categoryBreakdown.Feed.grossPaise, 165000);
  assert.equal(allRes.data.categoryBreakdown.Medicine.grossPaise, 236000);
  assert.equal(allRes.data.categoryBreakdown.Minerals.grossPaise, 90000);

  // Confidentiality guard: costSnapshotPaise stripped everywhere
  assert.equal(JSON.stringify(allRes.data).includes('costSnapshotPaise'), false);
  assert.equal(JSON.stringify(allRes.data).includes('landedCost'), false);

  // 2. Active culture filter + paymentMode=cash
  const activeCash: any = await callApi(`/api/shop/farmers/${farmerId}/purchases?cultureId=active&paymentMode=cash`);
  assert.equal(activeCash.status, 200);
  assert.equal(activeCash.data.billCount, 1);
  assert.equal(activeCash.data.cashPurchasedPaise, 165000);
  assert.equal(activeCash.data.creditPurchasedPaise, 0);

  // 3. Category filter (Medicine) + Completed culture check
  const compMinerals: any = await callApi(`/api/shop/farmers/${farmerId}/purchases?cultureId=completed&category=Minerals`);
  assert.equal(compMinerals.status, 200);
  assert.equal(compMinerals.data.billCount, 1);
  assert.equal(compMinerals.data.totalPurchasedPaise, 90000);

  // 4. Farmer PDF & Culture PDF render valid non-empty A4 PDF buffers with EN + Telugu support
  const farmerPdf: any = await callApi(`/api/shop/farmers/${farmerId}/purchases/pdf?cultureId=all&sortOrder=asc`, true);
  assert.equal(farmerPdf.status, 200);
  assert.equal(farmerPdf.ct, 'application/pdf');
  assert.equal(farmerPdf.buf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(farmerPdf.buf.length > 1500);

  const cultPdf: any = await callApi(`/api/shop/cultures/${activeCultId}/purchases/pdf`, true);
  assert.equal(cultPdf.status, 200);
  assert.equal(cultPdf.buf.subarray(0, 5).toString(), '%PDF-');
});
