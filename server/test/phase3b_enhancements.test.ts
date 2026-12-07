import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import { ROLES } from '../constants/roles.js';
import { signAccess } from '../utils/auth.js';
import {
  DayClose,
  Invoice,
  Payment,
  Product,
} from '../db.js';
import { AdminUser as StaffUser } from '../models/adminUser.js';
import { AdminUser as CoreAdminUser } from '../db.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { PurchaseOrder } from '../models/purchaseOrder.js';
import { PurchaseExpense } from '../models/purchaseExpense.js';
import { PurchaseShipment } from '../models/purchaseShipment.js';
import { ShopFarmer } from '../models/shopFarmer.js';
import { ShopCulture } from '../models/culture.js';
import { SaleReturn } from '../models/saleReturn.js';
import { ShopRole } from '../models/role.js';
import { ShopExpenseCategory } from '../models/shopExpenseCategory.js';
import { ShopGeneralExpense } from '../models/shopGeneralExpense.js';
import { ShopAttendance, ShopLeaveRequest } from '../models/shopAttendance.js';
import {
  ShopPayrollPayment,
  ShopPayrollRecord,
  ShopSalaryAdvance,
  ShopStaffSalaryProfile,
} from '../models/shopPayroll.js';
import { SequenceCounter } from '../models/sequenceCounter.js';
import { AuditLog } from '../utils/auditLog.js';
import { computeDailyCashSummary } from '../routes/dayclose.js';
import {
  approveGeneralExpense,
  createGeneralExpense,
  reverseOrAdjustGeneralExpense,
} from '../services/expenseService.js';
import {
  calculatePayrollBreakdown,
  correctStaffAttendance,
  createLeaveRequest,
  generateMonthlyPayroll,
  markStaffAttendance,
  recordPayrollPayment,
  recordSalaryAdvance,
  reviewLeaveRequest,
  upsertStaffSalaryProfile,
} from '../services/hrmsShopService.js';
import { addPurchaseOrderExpense, upsertPurchaseShipmentLogistics } from '../services/procurementService.js';

let server: Server;
let baseUrl: string;

before(async () => {
  process.env.NODE_ENV = 'test';
  const { default: app } = await import('../index.js');
  server = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

function createPhase3bHarness(t: any) {
  const store = {
    counters: new Map<string, number>(),
    audits: [] as any[],
    companies: [] as any[],
    staffUsers: new Map<string, any>(),
    adminUsers: new Map<string, any>(),
    roles: new Map<string, any>(),
    products: new Map<string, any>(),
    farmers: new Map<string, any>(),
    cultures: new Map<string, any>(),
    invoices: [] as any[],
    payments: [] as any[],
    returns: [] as any[],
    purchaseOrders: new Map<string, any>(),
    purchaseExpenses: [] as any[],
    shipments: new Map<string, any>(),
    expenseCategories: new Map<string, any>(),
    generalExpenses: new Map<string, any>(),
    attendances: new Map<string, any>(),
    leaves: new Map<string, any>(),
    salaryProfiles: new Map<string, any>(),
    salaryAdvances: new Map<string, any>(),
    payrolls: new Map<string, any>(),
    payrollPayments: new Map<string, any>(),
    dayCloses: [] as any[],
  };

  function deepClone(val: any): any {
    if (val == null || typeof val !== 'object') return val;
    if (val instanceof mongoose.Types.ObjectId) return new mongoose.Types.ObjectId(val.toString());
    if (val instanceof Date) return new Date(val.getTime());
    if (Array.isArray(val)) return val.map(deepClone);
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      if (typeof v === 'function') continue;
      out[k] = deepClone(v);
    }
    return out;
  }

  function wrapQuery(val: any) {
    const q: any = Promise.resolve(val);
    q.session = () => q;
    q.sort = () => q;
    q.skip = () => q;
    q.limit = () => q;
    q.select = () => q;
    q.populate = () => {
      if (Array.isArray(val)) {
        for (const doc of val) {
          if (doc?.items && Array.isArray(doc.items)) {
            for (const it of doc.items) {
              if (it.productId && !(it.productId as any).name) {
                const p = store.products.get(String(it.productId));
                if (p) it.productId = deepClone(p);
              }
            }
          }
        }
      }
      return q;
    };
    q.lean = () => q;
    return q;
  }

  function attachSave(map: Map<string, any>, doc: any) {
    return {
      ...doc,
      toObject() {
        const { toObject: _t, save: _s, ...rest } = this;
        return deepClone(rest);
      },
      async save() {
        const { toObject: _t, save: _s, ...rest } = this;
        map.set(String(rest._id), deepClone(rest));
        return this;
      },
    };
  }

  function matchSimple(doc: any, filter: any): boolean {
    if (!filter) return true;
    for (const [k, cond] of Object.entries(filter)) {
      if (k === '$or' && Array.isArray(cond)) {
        if (!cond.some((c) => matchSimple(doc, c))) return false;
        continue;
      }
      const v = doc[k];
      if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId)) {
        const c: any = cond;
        if (c.$ne !== undefined && String(v ?? '') === String(c.$ne)) return false;
        if (c.$in !== undefined && !c.$in.map(String).includes(String(v))) return false;
        if (c.$nin !== undefined && c.$nin.map(String).includes(String(v))) return false;
        if (c.$gt !== undefined && !(Number(v) > Number(c.$gt))) return false;
        if (c.$gte !== undefined) {
          if (c.$gte instanceof Date) {
            if (!(new Date(v).getTime() >= c.$gte.getTime())) return false;
          } else if (typeof c.$gte === 'string') {
            if (!(String(v) >= c.$gte)) return false;
          } else if (!(Number(v) >= Number(c.$gte))) return false;
        }
        if (c.$lt !== undefined) {
          if (c.$lt instanceof Date) {
            if (!(new Date(v).getTime() < c.$lt.getTime())) return false;
          } else if (typeof c.$lt === 'string') {
            if (!(String(v) < c.$lt)) return false;
          } else if (!(Number(v) < Number(c.$lt))) return false;
        }
        if (c.$lte !== undefined) {
          if (c.$lte instanceof Date) {
            if (!(new Date(v).getTime() <= c.$lte.getTime())) return false;
          } else if (typeof c.$lte === 'string') {
            if (!(String(v) <= c.$lte)) return false;
          } else if (!(Number(v) <= Number(c.$lte))) return false;
        }
        if (c.$regex !== undefined) {
          const rx = c.$regex instanceof RegExp ? c.$regex : new RegExp(c.$regex);
          if (!rx.test(String(v || ''))) return false;
        }
      } else {
        if (String(v ?? '') !== String(cond ?? '')) return false;
      }
    }
    return true;
  }

  t.mock.method(mongoose, 'startSession', async () => {
    const sessionObj: any = {
      async withTransaction(fn: () => Promise<any>) {
        return await fn();
      },
      async endSession() {
        return;
      },
    };
    return sessionObj;
  });

  t.mock.method(SequenceCounter, 'findOneAndUpdate', async (filter: any) => {
    const key = `${filter.tenantId}:${filter.sequenceKey}`;
    const next = (store.counters.get(key) || 0) + 1;
    store.counters.set(key, next);
    return { seq: next };
  });

  t.mock.method(AuditLog, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const created = arr.map((d) => ({ ...deepClone(d), _id: new mongoose.Types.ObjectId(), createdAt: new Date() }));
    store.audits.push(...created);
    return created;
  });

  t.mock.method(CompanyMaster, 'findOne', () => wrapQuery(store.companies[0] || { name: 'Kakatiya Aqua Needs' }));

  // Staff / Core Admin users
  t.mock.method(StaffUser, 'findById', (id: string) => {
    const d = store.staffUsers.get(String(id));
    return wrapQuery(d ? attachSave(store.staffUsers, d) : null);
  });
  t.mock.method(StaffUser, 'find', (filter: any = {}) =>
    wrapQuery(Array.from(store.staffUsers.values()).filter((d) => matchSimple(d, filter)).map((d) => deepClone(d)))
  );
  t.mock.method(CoreAdminUser, 'findById', (id: string) => {
    const d = store.adminUsers.get(String(id));
    return wrapQuery(d ? attachSave(store.adminUsers, d) : null);
  });
  t.mock.method(CoreAdminUser, 'find', (filter: any = {}) =>
    wrapQuery(Array.from(store.adminUsers.values()).filter((d) => matchSimple(d, filter)).map((d) => deepClone(d)))
  );

  // Roles
  t.mock.method(ShopRole, 'find', () => wrapQuery(Array.from(store.roles.values()).map((r) => deepClone(r))));
  t.mock.method(ShopRole, 'findOne', (filter: any) => {
    const found = Array.from(store.roles.values()).find((r) => matchSimple(r, filter));
    return wrapQuery(found ? deepClone(found) : null);
  });
  t.mock.method(ShopRole, 'findById', (id: string) => {
    const r = store.roles.get(String(id));
    return wrapQuery(r ? attachSave(store.roles, r) : null);
  });
  t.mock.method(ShopRole, 'create', async (data: any) => {
    for (const r of store.roles.values()) {
      if (r.roleKey === data.roleKey || r.name === data.name) {
        const err: any = new Error('dup');
        err.code = 11000;
        throw err;
      }
    }
    const doc = { _id: new mongoose.Types.ObjectId(), ...deepClone(data), createdAt: new Date() };
    store.roles.set(String(doc._id), doc);
    return attachSave(store.roles, doc);
  });

  // Invoices, Payments, Returns, DayCloses, Farmers, Cultures
  t.mock.method(Invoice, 'find', (filter: any = {}) =>
    wrapQuery(store.invoices.filter((i) => matchSimple(i, filter)).map((i) => deepClone(i)))
  );
  t.mock.method(Payment, 'find', (filter: any = {}) =>
    wrapQuery(store.payments.filter((p) => matchSimple(p, filter)).map((p) => deepClone(p)))
  );
  t.mock.method(SaleReturn, 'find', (filter: any = {}) =>
    wrapQuery(store.returns.filter((r) => matchSimple(r, filter)).map((r) => deepClone(r)))
  );
  t.mock.method(DayClose, 'find', (filter: any = {}) =>
    wrapQuery(store.dayCloses.filter((d) => matchSimple(d, filter)).map((d) => deepClone(d)))
  );
  t.mock.method(ShopFarmer, 'findById', (id: string) => {
    const f = store.farmers.get(String(id));
    return wrapQuery(f ? attachSave(store.farmers, f) : null);
  });
  t.mock.method(ShopCulture, 'find', (filter: any = {}) =>
    wrapQuery(Array.from(store.cultures.values()).filter((c) => matchSimple(c, filter)).map((c) => deepClone(c)))
  );

  // POs, Expenses, Shipments
  t.mock.method(PurchaseOrder, 'find', (filter: any = {}) =>
    wrapQuery(Array.from(store.purchaseOrders.values()).filter((p) => matchSimple(p, filter)).map((p) => deepClone(p)))
  );
  t.mock.method(PurchaseOrder, 'findById', (id: string) => {
    const p = store.purchaseOrders.get(String(id));
    return wrapQuery(p ? attachSave(store.purchaseOrders, p) : null);
  });
  t.mock.method(PurchaseExpense, 'find', (filter: any = {}) =>
    wrapQuery(store.purchaseExpenses.filter((e) => matchSimple(e, filter)).map((e) => deepClone(e)))
  );
  t.mock.method(PurchaseExpense, 'findOne', (filter: any = {}) => {
    const found = store.purchaseExpenses.find((e) => matchSimple(e, filter));
    return wrapQuery(found ? deepClone(found) : null);
  });
  t.mock.method(PurchaseExpense, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const created = arr.map((d) => {
      const validationErr = new PurchaseExpense(d).validateSync();
      if (validationErr) throw validationErr;
      const doc = { _id: new mongoose.Types.ObjectId(), ...deepClone(d), createdAt: new Date(), updatedAt: new Date() };
      store.purchaseExpenses.push(doc);
      return attachSave(new Map([[String(doc._id), doc]]), doc);
    });
    return created;
  });
  t.mock.method(PurchaseShipment, 'find', (filter: any = {}) =>
    wrapQuery(Array.from(store.shipments.values()).filter((s) => matchSimple(s, filter)).map((s) => deepClone(s)))
  );
  t.mock.method(PurchaseShipment, 'findOne', (filter: any) => {
    const found = Array.from(store.shipments.values()).find((s) => matchSimple(s, filter));
    return wrapQuery(found ? attachSave(store.shipments, found) : null);
  });
  t.mock.method(PurchaseShipment, 'findById', (id: string) => {
    const s = store.shipments.get(String(id));
    return wrapQuery(s ? attachSave(store.shipments, s) : null);
  });
  t.mock.method(PurchaseShipment, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const created = arr.map((d) => {
      const validationErr = new PurchaseShipment(d).validateSync();
      if (validationErr) throw validationErr;
      const doc = { _id: new mongoose.Types.ObjectId(), ...deepClone(d), createdAt: new Date(), updatedAt: new Date() };
      store.shipments.set(String(doc._id), doc);
      return attachSave(store.shipments, doc);
    });
    return created;
  });

  // General Expenses & Categories
  t.mock.method(ShopExpenseCategory, 'find', (filter: any = {}) =>
    wrapQuery(Array.from(store.expenseCategories.values()).filter((c) => matchSimple(c, filter)).map((c) => deepClone(c)))
  );
  t.mock.method(ShopExpenseCategory, 'findOne', (filter: any) => {
    const found = Array.from(store.expenseCategories.values()).find((c) => matchSimple(c, filter));
    return wrapQuery(found ? deepClone(found) : null);
  });
  t.mock.method(ShopGeneralExpense, 'find', (filter: any = {}) =>
    wrapQuery(Array.from(store.generalExpenses.values()).filter((e) => matchSimple(e, filter)).map((e) => deepClone(e)))
  );
  t.mock.method(ShopGeneralExpense, 'countDocuments', async (filter: any = {}) =>
    Array.from(store.generalExpenses.values()).filter((e) => matchSimple(e, filter)).length
  );
  t.mock.method(ShopGeneralExpense, 'findOne', (filter: any) => {
    const found = Array.from(store.generalExpenses.values()).find((e) => matchSimple(e, filter));
    return wrapQuery(found ? attachSave(store.generalExpenses, found) : null);
  });
  t.mock.method(ShopGeneralExpense, 'findById', (id: string) => {
    const e = store.generalExpenses.get(String(id));
    return wrapQuery(e ? attachSave(store.generalExpenses, e) : null);
  });
  t.mock.method(ShopGeneralExpense, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    return arr.map((d) => {
      const doc = { _id: new mongoose.Types.ObjectId(), ...deepClone(d), createdAt: new Date() };
      store.generalExpenses.set(String(doc._id), doc);
      return attachSave(store.generalExpenses, doc);
    });
  });

  // Attendance & Leaves
  t.mock.method(ShopAttendance, 'find', (filter: any = {}) =>
    wrapQuery(Array.from(store.attendances.values()).filter((a) => matchSimple(a, filter)).map((a) => deepClone(a)))
  );
  t.mock.method(ShopAttendance, 'findOne', (filter: any) => {
    const found = Array.from(store.attendances.values()).find((a) => matchSimple(a, filter));
    return wrapQuery(found ? attachSave(store.attendances, found) : null);
  });
  t.mock.method(ShopAttendance, 'findById', (id: string) => {
    const a = store.attendances.get(String(id));
    return wrapQuery(a ? attachSave(store.attendances, a) : null);
  });
  t.mock.method(ShopAttendance, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    return arr.map((d) => {
      const doc = { _id: new mongoose.Types.ObjectId(), ...deepClone(d), createdAt: new Date() };
      store.attendances.set(String(doc._id), doc);
      return attachSave(store.attendances, doc);
    });
  });
  t.mock.method(ShopLeaveRequest, 'find', (filter: any = {}) =>
    wrapQuery(Array.from(store.leaves.values()).filter((l) => matchSimple(l, filter)).map((l) => deepClone(l)))
  );
  t.mock.method(ShopLeaveRequest, 'findById', (id: string) => {
    const l = store.leaves.get(String(id));
    return wrapQuery(l ? attachSave(store.leaves, l) : null);
  });
  t.mock.method(ShopLeaveRequest, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    return arr.map((d) => {
      const doc = { _id: new mongoose.Types.ObjectId(), ...deepClone(d), createdAt: new Date() };
      store.leaves.set(String(doc._id), doc);
      return attachSave(store.leaves, doc);
    });
  });

  // Payroll Profiles, Advances, Records, Payments
  t.mock.method(ShopStaffSalaryProfile, 'find', (filter: any = {}) =>
    wrapQuery(Array.from(store.salaryProfiles.values()).filter((p) => matchSimple(p, filter)).map((p) => deepClone(p)))
  );
  t.mock.method(ShopStaffSalaryProfile, 'findOne', (filter: any) => {
    const found = Array.from(store.salaryProfiles.values()).find((p) => matchSimple(p, filter));
    return wrapQuery(found ? attachSave(store.salaryProfiles, found) : null);
  });
  t.mock.method(ShopStaffSalaryProfile, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    return arr.map((d) => {
      const doc = { _id: new mongoose.Types.ObjectId(), ...deepClone(d), createdAt: new Date() };
      store.salaryProfiles.set(String(doc._id), doc);
      return attachSave(store.salaryProfiles, doc);
    });
  });
  t.mock.method(ShopSalaryAdvance, 'find', (filter: any = {}) =>
    wrapQuery(Array.from(store.salaryAdvances.values()).filter((a) => matchSimple(a, filter)).map((a) => deepClone(a)))
  );
  t.mock.method(ShopSalaryAdvance, 'findOne', (filter: any) => {
    const found = Array.from(store.salaryAdvances.values()).find((a) => matchSimple(a, filter));
    return wrapQuery(found ? attachSave(store.salaryAdvances, found) : null);
  });
  t.mock.method(ShopSalaryAdvance, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    return arr.map((d) => {
      const doc = { _id: new mongoose.Types.ObjectId(), ...deepClone(d), recoveredInPayrolls: [], createdAt: new Date() };
      store.salaryAdvances.set(String(doc._id), doc);
      return attachSave(store.salaryAdvances, doc);
    });
  });
  t.mock.method(ShopSalaryAdvance, 'findOneAndUpdate', (filter: any, update: any) => {
    const adv = store.salaryAdvances.get(String(filter._id));
    if (!adv) return wrapQuery(null);
    if (filter.remainingPaise?.$gte != null && Number(adv.remainingPaise) < Number(filter.remainingPaise.$gte)) {
      return wrapQuery(null);
    }
    if (filter['recoveredInPayrolls.payrollId']?.$ne) {
      const pid = String(filter['recoveredInPayrolls.payrollId'].$ne);
      if ((adv.recoveredInPayrolls || []).some((x: any) => String(x.payrollId) === pid)) {
        return wrapQuery(null);
      }
    }
    if (update.$inc?.recoveredPaise != null) adv.recoveredPaise = Number(adv.recoveredPaise || 0) + update.$inc.recoveredPaise;
    if (update.$inc?.remainingPaise != null) adv.remainingPaise = Number(adv.remainingPaise || 0) + update.$inc.remainingPaise;
    if (update.$set?.status) adv.status = update.$set.status;
    if (update.$push?.recoveredInPayrolls) {
      adv.recoveredInPayrolls = adv.recoveredInPayrolls || [];
      adv.recoveredInPayrolls.push(deepClone(update.$push.recoveredInPayrolls));
    }
    store.salaryAdvances.set(String(adv._id), adv);
    return wrapQuery(attachSave(store.salaryAdvances, adv));
  });
  t.mock.method(ShopPayrollRecord, 'find', (filter: any = {}) =>
    wrapQuery(Array.from(store.payrolls.values()).filter((r) => matchSimple(r, filter)).map((r) => deepClone(r)))
  );
  t.mock.method(ShopPayrollRecord, 'findOne', (filter: any) => {
    const found = Array.from(store.payrolls.values()).find((r) => matchSimple(r, filter));
    return wrapQuery(found ? attachSave(store.payrolls, found) : null);
  });
  t.mock.method(ShopPayrollRecord, 'findById', (id: string) => {
    const r = store.payrolls.get(String(id));
    return wrapQuery(r ? attachSave(store.payrolls, r) : null);
  });
  t.mock.method(ShopPayrollRecord, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    return arr.map((d) => {
      const doc = { _id: d._id || new mongoose.Types.ObjectId(), ...deepClone(d), createdAt: new Date() };
      store.payrolls.set(String(doc._id), doc);
      return attachSave(store.payrolls, doc);
    });
  });
  t.mock.method(ShopPayrollPayment, 'find', (filter: any = {}) =>
    wrapQuery(Array.from(store.payrollPayments.values()).filter((p) => matchSimple(p, filter)).map((p) => deepClone(p)))
  );
  t.mock.method(ShopPayrollPayment, 'findOne', (filter: any) => {
    const found = Array.from(store.payrollPayments.values()).find((p) => matchSimple(p, filter));
    return wrapQuery(found ? attachSave(store.payrollPayments, found) : null);
  });
  t.mock.method(ShopPayrollPayment, 'create', async (docs: any) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    return arr.map((d) => {
      const doc = { _id: new mongoose.Types.ObjectId(), ...deepClone(d), createdAt: new Date() };
      store.payrollPayments.set(String(doc._id), doc);
      return attachSave(store.payrollPayments, doc);
    });
  });

  return store;
}

// ── Test 1: Sales Calendar IST Boundary, Mixed Split & Credit Recovery Separation ──
test('1. Sales Calendar uses IST dates, separates credit_recovery from Cash/UPI sales, and computes netSales', async (t) => {
  const store = createPhase3bHarness(t);

  // 2026-12-02T19:30:00.000Z === 2026-12-03T01:00:00.000+05:30 IST (must group into 2026-12-03!)
  const istBoundary = new Date('2026-12-02T19:30:00.000Z');
  const invId = new mongoose.Types.ObjectId();
  const oldInvId = new mongoose.Types.ObjectId();

  store.invoices.push({
    _id: invId,
    invoiceNumber: 'INV-IST-1',
    status: 'issued',
    paymentMode: 'Mixed',
    totalAmountPaise: 100000, // ₹1,000
    paidAmountPaise: 50000, // ₹500
    creditAmountPaise: 50000, // ₹500
    createdAt: istBoundary,
    items: [{ productId: new mongoose.Types.ObjectId(), productName: 'ProFeed', quantity: 2, totalPaise: 100000 }],
  });

  store.payments.push(
    {
      _id: new mongoose.Types.ObjectId(),
      invoiceId: invId,
      paymentType: 'sale_payment',
      method: 'Mixed',
      amountPaise: 50000,
      allocations: [
        { method: 'Cash', amountPaise: 30000 },
        { method: 'UPI', amountPaise: 20000 },
      ],
      createdAt: istBoundary,
    },
    {
      _id: new mongoose.Types.ObjectId(),
      invoiceId: oldInvId,
      paymentType: 'credit_recovery',
      method: 'Cash',
      amountPaise: 40000,
      allocations: [{ method: 'Cash', amountPaise: 40000 }],
      createdAt: new Date('2026-12-03T06:00:00.000Z'), // 11:30 IST
    }
  );

  store.returns.push({
    _id: new mongoose.Types.ObjectId(),
    invoiceId: invId,
    refundMethod: 'Cash',
    refundStatus: 'approved',
    totalRefundPaise: 10000, // ₹100
    createdAt: new Date('2026-12-03T07:00:00.000Z'),
  });

  const ownerToken = signAccess({ id: '507f1f77bcf86cd799439011', role: ROLES.OWNER, col: 'admin', name: 'Owner' });
  const calRes = await fetch(`${baseUrl}/api/shop/sales/calendar?month=2026-12`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(calRes.status, 200);
  const body: any = await calRes.json();
  const dec03 = body.days.find((d: any) => d.dateKey === '2026-12-03');
  const dec02 = body.days.find((d: any) => d.dateKey === '2026-12-02');

  assert.ok(dec03);
  assert.equal(dec02.billCount, 0, 'Must not attribute IST Dec 03 01:00 AM to UTC Dec 02');
  assert.equal(dec03.billCount, 1);
  assert.equal(dec03.totalSalesPaise, 100000);
  assert.equal(dec03.cashSalesPaise, 30000, 'Cash recovery must NOT inflate Cash Sales');
  assert.equal(dec03.upiSalesPaise, 20000);
  assert.equal(dec03.creditSalesPaise, 50000);
  assert.equal(dec03.creditRecoveredPaise, 40000);
  assert.equal(dec03.collectionReceivedPaise, 90000);
  assert.equal(dec03.returnsPaise, 10000);
  assert.equal(dec03.netSalesPaise, 90000);

  const dayRes = await fetch(`${baseUrl}/api/shop/sales/daily/2026-12-03`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(dayRes.status, 200);
  const daily: any = await dayRes.json();
  assert.equal(daily.creditRecoveredPaise, 40000);
  assert.equal(daily.recoveries.length, 1);
  assert.equal(daily.topProducts[0].name, 'ProFeed');
});

// ── Test 2: PO Calendar Redaction & Logistics vs GRN Stock Guard ──
test('2. PO Calendar redacts financials for non-financial roles and logistics blocks GRN bypass/cost entry', async (t) => {
  const store = createPhase3bHarness(t);
  const poId = new mongoose.Types.ObjectId();
  store.purchaseOrders.set(String(poId), {
    _id: poId,
    poNumber: 'PO-2026-009',
    status: 'ordered',
    logisticsStatus: 'awaiting_loading',
    orderDate: new Date('2026-12-04T06:00:00.000Z'),
    totalAmountPaise: 250000,
    paidAmountPaise: 50000,
    supplierId: { _id: new mongoose.Types.ObjectId(), name: 'Avanti Feeds Ltd', supplierCode: 'SUP-001' },
    items: [{ productId: new mongoose.Types.ObjectId(), productName: 'Avanti Starter', orderedQty: 10, unitPricePaise: 25000, totalAmountPaise: 250000 }],
  });

  const ownerToken = signAccess({ id: '507f1f77bcf86cd799439011', role: ROLES.OWNER, col: 'admin', name: 'Owner' });
  const invToken = signAccess({ id: '507f1f77bcf86cd799439012', role: ROLES.INVENTORY_ADMIN, col: 'admin', name: 'InvAdmin' });

  const ownerCal = await (await fetch(`${baseUrl}/api/purchase-orders/calendar?month=2026-12`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  })).json() as any;
  assert.equal(ownerCal.redactedFinancials, false);
  assert.equal(ownerCal.summary.totalAmountPaise, 250000);

  const invCal = await (await fetch(`${baseUrl}/api/purchase-orders/calendar?month=2026-12`, {
    headers: { Authorization: `Bearer ${invToken}` },
  })).json() as any;
  assert.equal(invCal.redactedFinancials, true);
  assert.equal(invCal.summary.totalAmountPaise, undefined);
  assert.equal(invCal.summary.poCount, 1);

  // Inventory admin cannot post transport cost amounts
  const costRes = await fetch(`${baseUrl}/api/purchase-orders/${poId}/logistics`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${invToken}` },
    body: JSON.stringify({ ownership: 'hired', vehicleNumber: 'AP39T1234', freightCost: 1500 }),
  });
  assert.equal(costRes.status, 403);

  // Inventory admin CAN update vehicle & stage without cost
  const okRes = await fetch(`${baseUrl}/api/purchase-orders/${poId}/logistics`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${invToken}` },
    body: JSON.stringify({
      ownership: 'hired',
      vehicleType: 'lorry',
      vehicleNumber: 'AP39T1234',
      driverName: 'Ramesh',
      logisticsStatus: 'dispatched',
    }),
  });
  assert.equal(okRes.status, 201);
  const okBody: any = await okRes.json();
  assert.equal(okBody.shipment?.logisticsStatus, 'dispatched');
  assert.ok(okBody.shipment?.shipmentNumber);

  // Direct jump to grn_completed without GoodsReceipt is blocked (422)
  await assert.rejects(
    () =>
      upsertPurchaseShipmentLogistics({
        purchaseOrderId: String(poId),
        logisticsStatus: 'grn_completed',
        actedBy: '507f1f77bcf86cd799439012',
      }),
    (e: any) => e.statusCode === 422 && e.code === 'GRN_REQUIRED_FOR_STOCK'
  );
});

// ── Test 3: Farmer Purchase History Filters & Printable Statement ──
test('3. Farmer purchases filter cleanly by cultureId, category, search query, and expose statement', async (t) => {
  const store = createPhase3bHarness(t);
  const farmerId = new mongoose.Types.ObjectId();
  const c1 = new mongoose.Types.ObjectId();
  const c2 = new mongoose.Types.ObjectId();
  const feedProd = new mongoose.Types.ObjectId();
  const medProd = new mongoose.Types.ObjectId();

  store.farmers.set(String(farmerId), { _id: farmerId, name: 'Venkat Rao', farmerCode: 'F-101', phoneNumber: '9000000101' });
  store.cultures.set(String(c1), { _id: c1, farmerId, cultureId: 'CULT-1', species: 'Vannamei', status: 'active' });
  store.cultures.set(String(c2), { _id: c2, farmerId, cultureId: 'CULT-2', species: 'Tiger', status: 'completed' });
  store.products.set(String(feedProd), { _id: feedProd, name: 'Titan Feed', code: 'TF-01', category: 'Feed', baseStockUnit: 'kg' });
  store.products.set(String(medProd), { _id: medProd, name: 'BioGuard Probiotic', code: 'BG-02', category: 'Probiotic', baseStockUnit: 'litre' });

  store.invoices.push(
    {
      _id: new mongoose.Types.ObjectId(),
      invoiceNumber: 'INV-F1',
      farmerId: String(farmerId),
      cultureId: String(c1),
      status: 'issued',
      totalAmountPaise: 120000,
      paidAmountPaise: 120000,
      creditAmountPaise: 0,
      createdAt: new Date('2026-12-01T08:00:00.000Z'),
      items: [{ productId: feedProd, productName: 'Titan Feed', quantity: 10, totalPaise: 120000, ratePaise: 12000 }],
    },
    {
      _id: new mongoose.Types.ObjectId(),
      invoiceNumber: 'INV-F2',
      farmerId: String(farmerId),
      cultureId: String(c2),
      status: 'issued',
      totalAmountPaise: 80000,
      paidAmountPaise: 0,
      creditAmountPaise: 80000,
      createdAt: new Date('2026-12-03T08:00:00.000Z'),
      items: [{ productId: medProd, productName: 'BioGuard Probiotic', quantity: 4, totalPaise: 80000, ratePaise: 20000 }],
    }
  );

  const ownerToken = signAccess({ id: '507f1f77bcf86cd799439011', role: ROLES.OWNER, col: 'admin', name: 'Owner' });

  const allRes = await (await fetch(`${baseUrl}/api/shop/farmers/${farmerId}/purchases?cultureId=all`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  })).json() as any;
  assert.equal(allRes.billCount, 2);
  assert.equal(allRes.productRows.length, 2);

  const feedOnly = await (await fetch(`${baseUrl}/api/shop/farmers/${farmerId}/purchases?category=Feed`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  })).json() as any;
  assert.equal(feedOnly.billCount, 1);
  assert.equal(feedOnly.productRows[0].productName, 'Titan Feed');

  const stmt = await (await fetch(`${baseUrl}/api/shop/farmers/${farmerId}/purchases/statement?cultureId=${c2}`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  })).json() as any;
  assert.equal(stmt.documentType, 'FARMER_PURCHASE_HISTORY_STATEMENT');
  assert.equal(stmt.billCount, 1);
  assert.equal(stmt.totalCreditPaise, 80000);
});

// ── Test 4: General Expenses Lifecycle, Audited Reversal & DayClose Cash Separation ──
test('4. General expenses reverse cleanly without silent deletion and reconcile in DayClose without double counting', async (t) => {
  const store = createPhase3bHarness(t);

  const { expense } = await createGeneralExpense({
    expenseDate: '2026-12-03',
    categoryKey: 'electricity',
    description: 'November Shop Power Bill',
    amount: 1200,
    paymentMethod: 'Cash',
    paidTo: 'TSSPDCL',
    approveImmediately: false,
    createdBy: '507f1f77bcf86cd799439011',
  });
  assert.equal(expense.approvalStatus, 'pending');

  await approveGeneralExpense({
    expenseId: String(expense._id),
    approvedBy: '507f1f77bcf86cd799439011',
  });

  // Delete endpoint explicitly returns 405 Method Not Allowed
  const ownerToken = signAccess({ id: '507f1f77bcf86cd799439011', role: ROLES.OWNER, col: 'admin', name: 'Owner' });
  const delRes = await fetch(`${baseUrl}/api/shop/expenses/${expense._id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(delRes.status, 405);

  // Reversal without reason is rejected; reversal with replacement creates adjusted ₹1,000 Cash entry
  await assert.rejects(
    () => reverseOrAdjustGeneralExpense({ expenseId: String(expense._id), actedBy: '507f1f77bcf86cd799439011', reason: '' }),
    (e: any) => e.statusCode === 400
  );

  await reverseOrAdjustGeneralExpense({
    expenseId: String(expense._id),
    actedBy: '507f1f77bcf86cd799439011',
    reason: 'Wrong meter reading entered initially',
    replacement: { amount: 1000, paymentMethod: 'Cash', dateKey: '2026-12-03' },
  });

  // DayClose computes only active approved ₹1,000 Cash general expense (+ salary cash payouts) without double-counting reversed entry
  const dcSummary = await computeDailyCashSummary('2026-12-03');
  assert.equal(dcSummary.generalCashExpensesPaise, 100000);
});

// ── Test 5: Staff Attendance Duplicate Guard, Reason Correction & Leave Sync ──
test('5. Attendance prevents same-day duplicates, requires correction reason, and leave approval syncs attendance', async (t) => {
  const store = createPhase3bHarness(t);
  const staffId = new mongoose.Types.ObjectId();
  store.staffUsers.set(String(staffId), {
    _id: staffId,
    name: 'Kiran Kumar',
    email: 'kiran@aquagrow.local',
    role: ROLES.BILLING_STAFF,
    active: true,
  });

  const att = await markStaffAttendance({
    staffId: String(staffId),
    dateKey: '2026-12-01',
    status: 'present',
    workingHours: 8,
    markedBy: '507f1f77bcf86cd799439011',
  });

  // Duplicate same day -> 409
  await assert.rejects(
    () =>
      markStaffAttendance({
        staffId: String(staffId),
        dateKey: '2026-12-01',
        status: 'absent',
        markedBy: '507f1f77bcf86cd799439011',
      }),
    (e: any) => e.statusCode === 409 && e.code === 'ATTENDANCE_ALREADY_EXISTS'
  );

  // Correction without reason -> 400
  await assert.rejects(
    () =>
      correctStaffAttendance({
        attendanceId: String(att._id),
        status: 'half_day',
        reason: '   ',
        correctedBy: '507f1f77bcf86cd799439011',
      }),
    (e: any) => e.statusCode === 400 && e.code === 'CORRECTION_REASON_REQUIRED'
  );

  const leave = await createLeaveRequest({
    staffId: String(staffId),
    fromDateKey: '2026-12-04',
    toDateKey: '2026-12-05',
    leaveType: 'paid_leave',
    reason: 'Family wedding',
    createdBy: '507f1f77bcf86cd799439011',
  });
  await reviewLeaveRequest({ leaveId: String(leave._id), approve: true, reviewedBy: '507f1f77bcf86cd799439011' });

  const synced = Array.from(store.attendances.values()).filter((a) => String(a.staffId) === String(staffId) && a.status === 'paid_leave');
  assert.equal(synced.length, 2, 'Approved 2-day leave must sync both IST dates into ShopAttendance');
});

// ── Test 6: Configurable Payroll Policies, Advance Recovery Lock, Overpayment & Confidentiality ──
test('6. Payroll supports configurable calculation policies, atomic advance locks, partial payments & confidentiality', async (t) => {
  // Pure policy calculation tests (Feb 28 vs Dec 31 vs Working Days vs Custom Days vs Fixed 30)
  const feb = calculatePayrollBreakdown({
    monthlySalaryPaise: 2800000, // ₹28,000
    monthKey: '2026-02',
    salaryPolicy: 'actual_month_days',
    presentDays: 14,
    halfDays: 0,
    paidLeaveDays: 0,
    unpaidLeaveDays: 14,
    absentDays: 0,
    weeklyHolidayDays: 0,
  });
  assert.equal(feb.denominatorDays, 28);
  assert.equal(feb.baseEarnedPaise, 1400000);

  const exclHolidays = calculatePayrollBreakdown({
    monthlySalaryPaise: 2700000, // ₹27,000
    monthKey: '2026-12', // 31 days
    salaryPolicy: 'working_days_excluding_holidays',
    weeklyHolidayPaid: false,
    presentDays: 27,
    halfDays: 0,
    paidLeaveDays: 0,
    unpaidLeaveDays: 0,
    absentDays: 0,
    weeklyHolidayDays: 4,
  });
  assert.equal(exclHolidays.denominatorDays, 27);
  assert.equal(exclHolidays.baseEarnedPaise, 2700000);

  const customDays = calculatePayrollBreakdown({
    monthlySalaryPaise: 2600000,
    monthKey: '2026-12',
    salaryPolicy: 'custom_days',
    customMonthDays: 26,
    presentDays: 13,
    halfDays: 0,
    paidLeaveDays: 0,
    unpaidLeaveDays: 0,
    absentDays: 0,
    weeklyHolidayDays: 0,
  });
  assert.equal(customDays.denominatorDays, 26);
  assert.equal(customDays.baseEarnedPaise, 1300000);

  const store = createPhase3bHarness(t);
  const staffId = new mongoose.Types.ObjectId();
  store.staffUsers.set(String(staffId), {
    _id: staffId,
    name: 'Suresh Billing',
    email: 'suresh@aquagrow.local',
    role: ROLES.BILLING_STAFF,
    active: true,
  });

  await upsertStaffSalaryProfile({
    staffId: String(staffId),
    monthlySalary: 15500,
    salaryPolicy: 'actual_month_days',
    actedBy: '507f1f77bcf86cd799439011',
  });
  for (let d = 1; d <= 31; d++) {
    await markStaffAttendance({
      staffId: String(staffId),
      dateKey: `2026-12-${String(d).padStart(2, '0')}`,
      status: 'present',
      markedBy: '507f1f77bcf86cd799439011',
    });
  }
  const { advance } = await recordSalaryAdvance({
    staffId: String(staffId),
    amount: 2000,
    paymentMethod: 'Cash',
    dateKey: '2026-12-03',
    createdBy: '507f1f77bcf86cd799439011',
  });

  const { payroll } = await generateMonthlyPayroll({
    staffId: String(staffId),
    monthKey: '2026-12',
    createdBy: '507f1f77bcf86cd799439011',
  });
  assert.equal(payroll.grossCompensationPaise, 1550000);
  assert.equal(payroll.advanceDeductedPaise, 200000);
  assert.equal(payroll.netPayablePaise, 1350000);

  // Duplicate payroll generation for same staff+month -> 409
  await assert.rejects(
    () => generateMonthlyPayroll({ staffId: String(staffId), monthKey: '2026-12', createdBy: '507f1f77bcf86cd799439011' }),
    (e: any) => e.statusCode === 409 && e.code === 'PAYROLL_ALREADY_EXISTS'
  );

  // Approve + Partial payment + Overpayment block
  const rec = store.payrolls.get(String(payroll._id));
  rec.status = 'approved';
  store.payrolls.set(String(payroll._id), rec);

  const part = await recordPayrollPayment({
    payrollId: String(payroll._id),
    amount: 5000,
    paymentMethod: 'Bank',
    createdBy: '507f1f77bcf86cd799439011',
  });
  assert.equal(part.payroll.status, 'partially_paid');
  assert.equal(part.payroll.pendingBalancePaise, 850000);

  await assert.rejects(
    () =>
      recordPayrollPayment({
        payrollId: String(payroll._id),
        amount: 9000,
        paymentMethod: 'Bank',
        createdBy: '507f1f77bcf86cd799439011',
      }),
    (e: any) => e.statusCode === 422 && e.code === 'PAYROLL_OVERPAYMENT'
  );

  // Verify advance is marked recovered (cannot be recovered again)
  assert.equal(store.salaryAdvances.get(String(advance._id)).status, 'recovered');

  // Strict RBAC check: hr_admin & inventory_admin cannot access payroll or financial expenses endpoints
  const hrToken = signAccess({ id: '507f1f77bcf86cd799439040', role: ROLES.HR_ADMIN, col: 'admin', name: 'HR' });
  const invToken = signAccess({ id: '507f1f77bcf86cd799439041', role: ROLES.INVENTORY_ADMIN, col: 'admin', name: 'Inv' });
  assert.equal((await fetch(`${baseUrl}/api/shop/payroll`, { headers: { Authorization: `Bearer ${hrToken}` } })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/shop/payroll`, { headers: { Authorization: `Bearer ${invToken}` } })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/shop/expenses`, { headers: { Authorization: `Bearer ${hrToken}` } })).status, 403);
});

// ── Test 7: RBAC Custom Role Creation & Escalation / Self-Change Guards ──
test('7. RBAC custom role validation, self-role block, and owner escalation guard', async (t) => {
  const store = createPhase3bHarness(t);
  const superId = '507f1f77bcf86cd799439070';
  const targetStaffId = new mongoose.Types.ObjectId();

  store.staffUsers.set(String(targetStaffId), {
    _id: targetStaffId,
    name: 'Dispatch Lead',
    email: 'dispatch@aquagrow.local',
    role: ROLES.STOCK_STAFF,
    active: true,
  });

  const superToken = signAccess({ id: superId, role: ROLES.SUPER_ADMIN, col: 'admin', name: 'Super' });

  // Reject unknown permission keys
  const badPermRes = await fetch(`${baseUrl}/api/shop/roles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({ name: 'Bad Role', roleKey: 'bad_role', permissions: ['fake:god:mode'] }),
  });
  assert.equal(badPermRes.status, 400);

  // Create valid custom role
  const createRes = await fetch(`${baseUrl}/api/shop/roles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({
      name: 'Logistics Coordinator',
      roleKey: 'logistics_coord',
      permissions: ['purchases:view', 'purchases:logistics:manage'],
    }),
  });
  assert.equal(createRes.status, 201);

  // Self role change forbidden (403)
  const selfRes = await fetch(`${baseUrl}/api/shop/roles/users/${superId}/roles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({ role: 'owner' }),
  });
  assert.equal(selfRes.status, 403);

  // Non-owner super_admin cannot escalate another user to owner (403)
  const escRes = await fetch(`${baseUrl}/api/shop/roles/users/${targetStaffId}/roles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({ role: 'owner' }),
  });
  assert.equal(escRes.status, 403);

  // Assigning valid custom ShopRole succeeds
  const assignRes = await fetch(`${baseUrl}/api/shop/roles/users/${targetStaffId}/roles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({ role: 'logistics_coord', userType: 'staff' }),
  });
  assert.equal(assignRes.status, 200);
  assert.equal(store.staffUsers.get(String(targetStaffId)).role, 'logistics_coord');
});

// ── Test 8: PO Logistics with Vehicle Details & Transport Expenses (Mongoose Schema Validated) ──
test('8. Financial PO logistics POST/PUT saves structured vehicleDetails expenses without 400 validation failure', async (t) => {
  const store = createPhase3bHarness(t);
  const poId = new mongoose.Types.ObjectId();
  const supplierId = new mongoose.Types.ObjectId();
  store.purchaseOrders.set(String(poId), {
    _id: poId,
    poNumber: 'PO-20261205-0001',
    status: 'DRAFT',
    logisticsStatus: 'awaiting_loading',
    orderDate: new Date('2026-12-05T06:00:00.000Z'),
    supplierId,
    supplierName: 'Avanti Feeds Ltd',
  });

  const superToken = signAccess({ id: '507f1f77bcf86cd799439099', role: ROLES.SUPER_ADMIN, col: 'admin', name: 'Super' });

  // Negative transport cost rejected cleanly with 400 BEFORE mutating shipment
  const badCostRes = await fetch(`${baseUrl}/api/purchase-orders/${poId}/logistics`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({
      ownership: 'hired',
      vehicleType: 'pickup',
      vehicleNumber: 'AP26TL3183',
      logisticsStatus: 'dispatched',
      freightCost: -50,
    }),
  });
  assert.equal(badCostRes.status, 400);
  assert.equal(store.shipments.size, 0);

  // Financial user saves logistics + pickup vehicleType + freight & loading expenses -> 201
  const okPostRes = await fetch(`${baseUrl}/api/purchase-orders/${poId}/logistics`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({
      ownership: 'hired',
      vehicleType: 'pickup',
      vehicleNumber: 'AP26TL3183',
      driverName: 'Sardhar',
      driverPhone: '9014093103',
      supplierLoadingLocation: 'Bustop Near',
      shopUnloadingLocation: 'Kakatiya Aqua Needs Main Godown',
      logisticsStatus: 'dispatched',
      freightCost: 1500,
      loadingCost: 300,
      paymentMethod: 'Bank',
      idempotencyKey: 'log-test-1',
    }),
  });
  assert.equal(okPostRes.status, 201);
  const okPostBody: any = await okPostRes.json();
  assert.equal(okPostBody.shipment?.vehicleNumber, 'AP26TL3183');
  assert.equal(okPostBody.createdExpenses?.length, 2);
  assert.equal(okPostBody.createdExpenses?.[0]?.vehicleDetails?.vehicleNumber, 'AP26TL3183');
  assert.equal(okPostBody.createdExpenses?.[0]?.vehicleDetails?.vehicleType, 'pickup');
  assert.equal(okPostBody.createdExpenses?.[0]?.vehicleDetails?.driverName, 'Sardhar');
  assert.equal(okPostBody.createdExpenses?.[0]?.vehicleDetails?.from, 'Bustop Near');
  assert.equal(okPostBody.createdExpenses?.[0]?.vehicleDetails?.to, 'Kakatiya Aqua Needs Main Godown');

  // Repeating with same idempotencyKey does not duplicate expenses on PUT
  const putRes = await fetch(`${baseUrl}/api/purchase-orders/${poId}/logistics`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` },
    body: JSON.stringify({
      shipmentId: String(okPostBody.shipment._id),
      ownership: 'hired',
      vehicleType: 'truck',
      vehicleNumber: 'AP26TL3183',
      logisticsStatus: 'arrived_at_shop',
      freightCost: 1500,
      loadingCost: 300,
      paymentMethod: 'Bank Transfer',
      idempotencyKey: 'log-test-1',
    }),
  });
  assert.equal(putRes.status, 200);
  assert.equal(store.purchaseExpenses.length, 2);

  // Direct service call with string vehicleDetails normalizes safely instead of CastError
  const direct = await addPurchaseOrderExpense({
    purchaseOrderId: String(poId),
    category: 'unloading',
    amount: 250,
    paymentMethod: 'Bank Transfer' as any,
    vehicleDetails: 'AP26TL3183',
    createdBy: '507f1f77bcf86cd799439099',
  });
  assert.equal(direct.expense.vehicleDetails?.vehicleNumber, 'AP26TL3183');
  assert.equal(direct.expense.paymentMethod, 'Bank');
});
