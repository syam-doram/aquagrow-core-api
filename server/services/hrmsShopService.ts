import mongoose from 'mongoose';
import { AdminUser as StaffUser } from '../models/adminUser.js';
import { ShopAttendance, ShopLeaveRequest, type AttendanceStatus } from '../models/shopAttendance.js';
import {
  SALARY_CALCULATION_POLICIES,
  ShopPayrollPayment,
  ShopPayrollRecord,
  ShopSalaryAdvance,
  ShopStaffSalaryProfile,
  type SalaryCalculationPolicy,
} from '../models/shopPayroll.js';
import { CompanyMaster } from '../models/companyMaster.js';
import { fromPaise, toPaiseOptional } from '../utils/money.js';
import { logAudit } from '../utils/auditLog.js';
import { withTransaction } from '../utils/transaction.js';
import {
  enumerateIstDates,
  getIstDateKey,
  getIstMonthBounds,
  getIstMonthKey,
  nextSequenceNumber,
} from './sequenceService.js';
import { ErpError } from './erpErrors.js';
import { postFinancialTransaction } from './cashBankService.js';

function computeWorkingHours(checkInAt?: Date | string, checkOutAt?: Date | string): number {
  if (!checkInAt || !checkOutAt) return 0;
  const s = new Date(checkInAt).getTime();
  const e = new Date(checkOutAt).getTime();
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return 0;
  return Math.min(24, Math.round(((e - s) / 3600000) * 100) / 100);
}

async function resolveShopStaffMember(staffId: string, session?: mongoose.ClientSession) {
  if (!staffId || !mongoose.Types.ObjectId.isValid(staffId)) {
    throw new ErpError(400, 'INVALID_STAFF_ID', 'Valid staffId is required');
  }
  const staff: any = await StaffUser.findById(staffId).select('-password').session(session || null);
  if (!staff) throw new ErpError(404, 'STAFF_NOT_FOUND', 'Shop staff user not found');
  return staff;
}

// ══════════════════════════════════════════════════════════════════════════════
// 1. STAFF ATTENDANCE & LEAVE MANAGEMENT (IST-Anchored)
// ══════════════════════════════════════════════════════════════════════════════

export async function markStaffAttendance(params: {
  tenantId?: string;
  staffId: string;
  dateKey?: string;
  status: AttendanceStatus;
  checkInAt?: string | Date;
  checkOutAt?: string | Date;
  workingHours?: number;
  notes?: string;
  markedBy: string;
}) {
  const { tenantId = 'shop', staffId, status, notes, markedBy } = params;
  const dateKey = (params.dateKey || getIstDateKey()).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    throw new ErpError(400, 'INVALID_DATE_KEY', 'dateKey must be YYYY-MM-DD (IST)');
  }
  const monthKey = dateKey.slice(0, 7);

  return withTransaction(async (session) => {
    const staff = await resolveShopStaffMember(staffId, session);
    const existing = await ShopAttendance.findOne({ staffId: staff._id, dateKey }).session(session);
    if (existing) {
      throw new ErpError(
        409,
        'ATTENDANCE_ALREADY_EXISTS',
        `Attendance already recorded for ${staff.name} on ${dateKey}. Use attendance correction with reason instead.`
      );
    }

    const cin = params.checkInAt ? new Date(params.checkInAt) : undefined;
    const cout = params.checkOutAt ? new Date(params.checkOutAt) : undefined;
    const hrs =
      params.workingHours != null
        ? Math.max(0, Math.min(24, Number(params.workingHours)))
        : computeWorkingHours(cin, cout) || (status === 'present' ? 8 : status === 'half_day' ? 4 : 0);

    const [created] = await ShopAttendance.create(
      [
        {
          tenantId,
          staffId: staff._id,
          staffName: staff.name,
          staffRole: staff.role,
          dateKey,
          monthKey,
          status,
          checkInAt: cin,
          checkOutAt: cout,
          workingHours: hrs,
          notes: notes?.trim(),
          markedBy,
        },
      ],
      { session }
    );

    await logAudit({
      tenantId,
      action: 'ATTENDANCE_MARK',
      userId: markedBy,
      collection: 'shopattendance',
      documentId: created._id as mongoose.Types.ObjectId,
      before: null,
      after: created.toObject(),
      session,
    });

    return created;
  });
}

export async function correctStaffAttendance(params: {
  tenantId?: string;
  attendanceId: string;
  status: AttendanceStatus;
  checkInAt?: string | Date;
  checkOutAt?: string | Date;
  workingHours?: number;
  notes?: string;
  reason: string;
  correctedBy: string;
}) {
  const { tenantId = 'shop', attendanceId, status, notes, reason, correctedBy } = params;
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) {
    throw new ErpError(400, 'CORRECTION_REASON_REQUIRED', 'Mandatory correction reason is required');
  }

  return withTransaction(async (session) => {
    const rec: any = await ShopAttendance.findById(attendanceId).session(session);
    if (!rec) throw new ErpError(404, 'ATTENDANCE_NOT_FOUND', 'Attendance record not found');

    const before = rec.toObject();
    const cin = params.checkInAt !== undefined ? (params.checkInAt ? new Date(params.checkInAt) : undefined) : rec.checkInAt;
    const cout = params.checkOutAt !== undefined ? (params.checkOutAt ? new Date(params.checkOutAt) : undefined) : rec.checkOutAt;
    const hrs =
      params.workingHours != null
        ? Math.max(0, Math.min(24, Number(params.workingHours)))
        : computeWorkingHours(cin, cout) || (status === 'present' ? 8 : status === 'half_day' ? 4 : 0);

    rec.correctionHistory = rec.correctionHistory || [];
    rec.correctionHistory.push({
      previousStatus: rec.status,
      newStatus: status,
      previousHours: rec.workingHours,
      newHours: hrs,
      reason: cleanReason,
      correctedBy,
      correctedAt: new Date(),
    });
    rec.status = status;
    rec.checkInAt = cin;
    rec.checkOutAt = cout;
    rec.workingHours = hrs;
    if (notes !== undefined) rec.notes = String(notes).trim();
    rec.isCorrected = true;
    rec.updatedBy = correctedBy;
    await rec.save({ session });

    await logAudit({
      tenantId,
      action: 'ATTENDANCE_CORRECT',
      userId: correctedBy,
      collection: 'shopattendance',
      documentId: rec._id,
      before,
      after: rec.toObject(),
      reason: cleanReason,
      session,
    });

    return rec;
  });
}

export async function createLeaveRequest(params: {
  tenantId?: string;
  staffId: string;
  fromDateKey: string;
  toDateKey: string;
  leaveType: 'paid_leave' | 'unpaid_leave' | 'weekly_holiday';
  reason: string;
  createdBy: string;
}) {
  const { tenantId = 'shop', staffId, fromDateKey, toDateKey, leaveType, reason, createdBy } = params;
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) throw new ErpError(400, 'REASON_REQUIRED', 'Leave reason is required');

  const dates = enumerateIstDates(fromDateKey, toDateKey, 62);
  if (dates.length === 0) throw new ErpError(400, 'INVALID_LEAVE_DATES', 'Invalid leave date range');

  return withTransaction(async (session) => {
    const staff = await resolveShopStaffMember(staffId, session);
    const leaveNumber = await nextSequenceNumber('LVE', { tenantId, dateScope: 'day', session });
    const [leave] = await ShopLeaveRequest.create(
      [
        {
          tenantId,
          leaveNumber,
          staffId: staff._id,
          staffName: staff.name,
          fromDateKey: dates[0],
          toDateKey: dates[dates.length - 1],
          totalDays: dates.length,
          leaveType,
          reason: cleanReason,
          status: 'pending',
          createdBy,
        },
      ],
      { session }
    );
    await logAudit({
      tenantId,
      action: 'LEAVE_REQUEST_CREATE',
      userId: createdBy,
      collection: 'shopleaverequests',
      documentId: leave._id as mongoose.Types.ObjectId,
      before: null,
      after: leave.toObject(),
      session,
    });
    return leave;
  });
}

export async function reviewLeaveRequest(params: {
  tenantId?: string;
  leaveId: string;
  approve: boolean;
  reviewNotes?: string;
  reviewedBy: string;
}) {
  const { tenantId = 'shop', leaveId, approve, reviewNotes, reviewedBy } = params;
  return withTransaction(async (session) => {
    const leave: any = await ShopLeaveRequest.findById(leaveId).session(session);
    if (!leave) throw new ErpError(404, 'LEAVE_NOT_FOUND', 'Leave request not found');
    if (leave.status !== 'pending') {
      throw new ErpError(409, 'INVALID_LEAVE_STATE', `Leave request is already ${leave.status}`);
    }

    const before = leave.toObject();
    leave.status = approve ? 'approved' : 'rejected';
    leave.reviewedBy = reviewedBy;
    leave.reviewedAt = new Date();
    if (reviewNotes) leave.reviewNotes = reviewNotes.trim();
    await leave.save({ session });

    if (approve) {
      const staff = await resolveShopStaffMember(String(leave.staffId), session);
      const dates = enumerateIstDates(leave.fromDateKey, leave.toDateKey, 62);
      for (const dKey of dates) {
        const existing: any = await ShopAttendance.findOne({ staffId: staff._id, dateKey: dKey }).session(session);
        if (!existing) {
          await ShopAttendance.create(
            [
              {
                tenantId,
                staffId: staff._id,
                staffName: staff.name,
                staffRole: staff.role,
                dateKey: dKey,
                monthKey: dKey.slice(0, 7),
                status: leave.leaveType,
                workingHours: 0,
                leaveRequestId: leave._id,
                notes: `Leave approved (${leave.leaveNumber}): ${leave.reason}`,
                markedBy: reviewedBy,
              },
            ],
            { session }
          );
        } else {
          existing.correctionHistory = existing.correctionHistory || [];
          existing.correctionHistory.push({
            previousStatus: existing.status,
            newStatus: leave.leaveType,
            previousHours: existing.workingHours,
            newHours: 0,
            reason: `Approved leave ${leave.leaveNumber}`,
            correctedBy: reviewedBy,
            correctedAt: new Date(),
          });
          existing.status = leave.leaveType;
          existing.leaveRequestId = leave._id;
          existing.isCorrected = true;
          existing.updatedBy = reviewedBy;
          await existing.save({ session });
        }
      }
    }

    await logAudit({
      tenantId,
      action: approve ? 'LEAVE_REQUEST_APPROVE' : 'LEAVE_REQUEST_REJECT',
      userId: reviewedBy,
      collection: 'shopleaverequests',
      documentId: leave._id,
      before,
      after: leave.toObject(),
      reason: reviewNotes?.trim(),
      session,
    });

    return leave;
  });
}

export async function getMonthlyAttendanceSummary(monthKeyRaw?: string, staffIdFilter?: string) {
  const monthBounds = getIstMonthBounds(monthKeyRaw || getIstMonthKey());
  const staffFilter: any = { role: { $nin: ['farmer', 'provider'] } };
  if (staffIdFilter) staffFilter._id = staffIdFilter;

  const [staffList, records, leaveRequests] = await Promise.all([
    StaffUser.find(staffFilter).select('-password').sort({ name: 1 }).lean(),
    ShopAttendance.find({
      monthKey: monthBounds.monthKey,
      ...(staffIdFilter ? { staffId: staffIdFilter } : {}),
    })
      .sort({ dateKey: 1 })
      .lean(),
    ShopLeaveRequest.find({
      ...(staffIdFilter ? { staffId: staffIdFilter } : {}),
      fromDateKey: { $lte: monthBounds.to },
      toDateKey: { $gte: monthBounds.from },
    })
      .sort({ createdAt: -1 })
      .lean(),
  ]);

  const byStaff = new Map<string, any>();
  for (const s of staffList as any[]) {
    byStaff.set(String(s._id), {
      staffId: String(s._id),
      staffName: s.name,
      staffRole: s.role,
      active: s.active,
      presentDays: 0,
      halfDays: 0,
      absentDays: 0,
      weeklyHolidayDays: 0,
      paidLeaveDays: 0,
      unpaidLeaveDays: 0,
      totalMarkedDays: 0,
      totalWorkingHours: 0,
    });
  }

  const byDate: Record<string, any[]> = {};
  for (const r of records as any[]) {
    const sid = String(r.staffId);
    if (!byStaff.has(sid)) {
      byStaff.set(sid, {
        staffId: sid,
        staffName: r.staffName,
        staffRole: r.staffRole || 'staff',
        active: true,
        presentDays: 0,
        halfDays: 0,
        absentDays: 0,
        weeklyHolidayDays: 0,
        paidLeaveDays: 0,
        unpaidLeaveDays: 0,
        totalMarkedDays: 0,
        totalWorkingHours: 0,
      });
    }
    const stat = byStaff.get(sid);
    stat.totalMarkedDays += 1;
    stat.totalWorkingHours = Math.round((stat.totalWorkingHours + Number(r.workingHours || 0)) * 100) / 100;
    if (r.status === 'present') stat.presentDays += 1;
    else if (r.status === 'half_day') stat.halfDays += 1;
    else if (r.status === 'absent') stat.absentDays += 1;
    else if (r.status === 'weekly_holiday') stat.weeklyHolidayDays += 1;
    else if (r.status === 'paid_leave') stat.paidLeaveDays += 1;
    else if (r.status === 'unpaid_leave') stat.unpaidLeaveDays += 1;

    if (!byDate[r.dateKey]) byDate[r.dateKey] = [];
    byDate[r.dateKey].push(r);
  }

  return {
    monthKey: monthBounds.monthKey,
    daysInMonth: monthBounds.daysInMonth,
    from: monthBounds.from,
    to: monthBounds.to,
    dateKeys: monthBounds.dateKeys,
    staffSummaries: [...byStaff.values()],
    byDate,
    records,
    leaveRequests,
  };
}

// ══════════════════════════════════════════════════════════════════════════════
// 2. CONFIGURABLE STAFF PAYROLL, ADVANCES & SALARY SLIPS (Integer Paise)
// ══════════════════════════════════════════════════════════════════════════════

/** Pure configurable payroll calculator — never hardcodes a 30-day policy unless configured. */
export function calculatePayrollBreakdown(params: {
  monthlySalaryPaise: number;
  monthKey: string;
  salaryPolicy: SalaryCalculationPolicy;
  customMonthDays?: number;
  halfDayFactor?: number;
  weeklyHolidayPaid?: boolean;
  presentDays: number;
  halfDays: number;
  paidLeaveDays: number;
  unpaidLeaveDays: number;
  absentDays: number;
  weeklyHolidayDays: number;
  bonusPaise?: number;
  incentivesPaise?: number;
  otherDeductionsPaise?: number;
  advanceDeductedPaise?: number;
}) {
  const { daysInMonth } = getIstMonthBounds(params.monthKey);
  const halfDayFactor = params.halfDayFactor ?? 0.5;
  const weeklyHolidayPaid = params.weeklyHolidayPaid !== false;

  let denominatorDays = daysInMonth;
  if (params.salaryPolicy === 'working_days_excluding_holidays') {
    denominatorDays = Math.max(1, daysInMonth - params.weeklyHolidayDays);
  } else if (params.salaryPolicy === 'fixed_30_days') {
    denominatorDays = 30;
  } else if (params.salaryPolicy === 'custom_days') {
    denominatorDays = Math.max(1, Math.min(31, Number(params.customMonthDays || daysInMonth)));
  }

  const payableDaysRaw =
    params.presentDays +
    params.halfDays * halfDayFactor +
    params.paidLeaveDays +
    (weeklyHolidayPaid ? params.weeklyHolidayDays : 0);
  const payableDays = Math.round(payableDaysRaw * 100) / 100;

  const baseEarnedPaise = Math.max(0, Math.round((params.monthlySalaryPaise * payableDays) / denominatorDays));
  const bonusPaise = Math.max(0, Math.round(params.bonusPaise || 0));
  const incentivesPaise = Math.max(0, Math.round(params.incentivesPaise || 0));
  const otherDeductionsPaise = Math.max(0, Math.round(params.otherDeductionsPaise || 0));
  const grossCompensationPaise = Math.max(0, baseEarnedPaise + bonusPaise + incentivesPaise - otherDeductionsPaise);
  const maxAdvanceDeductiblePaise = grossCompensationPaise;
  const advanceDeductedPaise = Math.max(0, Math.min(maxAdvanceDeductiblePaise, Math.round(params.advanceDeductedPaise || 0)));
  const netPayablePaise = Math.max(0, grossCompensationPaise - advanceDeductedPaise);

  return {
    calendarDaysInMonth: daysInMonth,
    denominatorDays,
    payableDays,
    baseEarnedPaise,
    bonusPaise,
    incentivesPaise,
    otherDeductionsPaise,
    grossCompensationPaise,
    advanceDeductedPaise,
    netPayablePaise,
  };
}

export async function upsertStaffSalaryProfile(params: {
  tenantId?: string;
  staffId: string;
  monthlySalary?: number;
  monthlySalaryPaise?: number;
  effectiveFrom?: string;
  effectiveTo?: string;
  salaryPolicy?: SalaryCalculationPolicy;
  customMonthDays?: number;
  standardDailyHours?: number;
  halfDayFactor?: number;
  weeklyHolidayPaid?: boolean;
  bankSummary?: string;
  notes?: string;
  actedBy: string;
}) {
  const {
    tenantId = 'shop',
    staffId,
    salaryPolicy = 'actual_month_days',
    customMonthDays,
    standardDailyHours = 8,
    halfDayFactor = 0.5,
    weeklyHolidayPaid = true,
    bankSummary,
    notes,
    actedBy,
  } = params;

  if (!SALARY_CALCULATION_POLICIES.includes(salaryPolicy)) {
    throw new ErpError(400, 'INVALID_SALARY_POLICY', `Invalid salaryPolicy: ${salaryPolicy}`);
  }

  const salaryPaise =
    params.monthlySalaryPaise != null
      ? Math.round(Number(params.monthlySalaryPaise))
      : toPaiseOptional(params.monthlySalary) ?? 0;
  if (!Number.isFinite(salaryPaise) || salaryPaise <= 0) {
    throw new ErpError(400, 'INVALID_SALARY', 'monthlySalary must be > 0');
  }

  const effectiveFrom = (params.effectiveFrom || getIstDateKey()).slice(0, 10);

  return withTransaction(async (session) => {
    const staff = await resolveShopStaffMember(staffId, session);
    const prev = await ShopStaffSalaryProfile.findOne({ staffId: staff._id, isActive: true }).session(session);
    if (prev) {
      prev.isActive = false;
      prev.effectiveTo = effectiveFrom;
      prev.updatedBy = actedBy;
      await prev.save({ session });
    }

    const [created] = await ShopStaffSalaryProfile.create(
      [
        {
          tenantId,
          staffId: staff._id,
          staffName: staff.name,
          staffRole: staff.role,
          monthlySalaryPaise: salaryPaise,
          monthlySalary: fromPaise(salaryPaise),
          effectiveFrom,
          effectiveTo: params.effectiveTo?.slice(0, 10),
          salaryPolicy,
          customMonthDays: salaryPolicy === 'custom_days' ? Number(customMonthDays || 26) : undefined,
          standardDailyHours,
          halfDayFactor,
          weeklyHolidayPaid,
          bankSummary: bankSummary?.trim(),
          notes: notes?.trim(),
          isActive: true,
          createdBy: actedBy,
        },
      ],
      { session }
    );

    await logAudit({
      tenantId,
      action: 'SALARY_PROFILE_UPSERT',
      userId: actedBy,
      collection: 'shopsalaryprofiles',
      documentId: created._id as mongoose.Types.ObjectId,
      before: prev ? prev.toObject() : null,
      after: created.toObject(),
      session,
    });

    return created;
  });
}

export async function recordSalaryAdvance(params: {
  tenantId?: string;
  staffId: string;
  amount?: number;
  amountPaise?: number;
  dateKey?: string;
  paymentMethod?: 'Cash' | 'UPI' | 'Bank' | 'Cheque';
  financialAccountId?: string;
  referenceNumber?: string;
  notes?: string;
  idempotencyKey?: string;
  createdBy: string;
}) {
  const { tenantId = 'shop', staffId, paymentMethod = 'Cash', financialAccountId, referenceNumber, notes, idempotencyKey, createdBy } = params;
  const amtP = params.amountPaise != null ? Math.round(Number(params.amountPaise)) : toPaiseOptional(params.amount) ?? 0;
  if (!Number.isFinite(amtP) || amtP <= 0) throw new ErpError(400, 'INVALID_ADVANCE_AMOUNT', 'Advance amount must be > 0');

  const dateKey = (params.dateKey || getIstDateKey()).slice(0, 10);
  const cleanKey = idempotencyKey ? String(idempotencyKey).trim() : undefined;

  return withTransaction(async (session) => {
    if (cleanKey) {
      const existing: any = await ShopSalaryAdvance.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existing) return { advance: existing, _idempotent: true };
    }
    const staff = await resolveShopStaffMember(staffId, session);
    const advanceNumber = await nextSequenceNumber('ADV', { tenantId, dateScope: 'day', session });
    const [adv] = await ShopSalaryAdvance.create(
      [
        {
          tenantId,
          advanceNumber,
          staffId: staff._id,
          staffName: staff.name,
          dateKey,
          advanceDate: new Date(),
          amountPaise: amtP,
          amount: fromPaise(amtP),
          recoveredPaise: 0,
          remainingPaise: amtP,
          paymentMethod,
          ...(financialAccountId ? { financialAccountId } : {}),
          referenceNumber: referenceNumber?.trim(),
          notes: notes?.trim(),
          status: 'pending_recovery',
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
          createdBy,
        },
      ],
      { session }
    );

    if (['Cash', 'UPI', 'Bank'].includes(paymentMethod)) {
      await postFinancialTransaction(
        {
          tenantId,
          transactionDate: adv.advanceDate || new Date(),
          postingDate: new Date(),
          sourceModule: 'PAYROLL_ADVANCE',
          sourceId: String(adv._id),
          sourceNumber: advanceNumber,
          sourceEventKey: 'salary_advance:paid',
          financialAccountId,
          direction: 'MONEY_OUT',
          amountPaise: amtP,
          paymentMethod,
          referenceNumber,
          counterpartyType: 'STAFF',
          counterpartyId: String(staff._id),
          counterpartyName: staff.name,
          notes: notes || `Staff salary advance ${advanceNumber} (${staff.name})`,
          recordedBy: createdBy,
          verifiedBy: createdBy,
        },
        session
      );
    }

    await logAudit({
      tenantId,
      action: 'SALARY_ADVANCE_ISSUE',
      userId: createdBy,
      collection: 'shopsalaryadvances',
      documentId: adv._id as mongoose.Types.ObjectId,
      before: null,
      after: adv.toObject(),
      session,
    });

    return { advance: adv, _idempotent: false };
  });
}

export async function generateMonthlyPayroll(params: {
  tenantId?: string;
  staffId: string;
  monthKey: string;
  bonus?: number;
  bonusPaise?: number;
  incentives?: number;
  incentivesPaise?: number;
  otherDeductions?: number;
  otherDeductionsPaise?: number;
  recoverAdvanceIds?: string[];
  notes?: string;
  idempotencyKey?: string;
  createdBy: string;
}) {
  const { tenantId = 'shop', staffId, monthKey, notes, idempotencyKey, createdBy } = params;
  if (!/^\d{4}-\d{2}$/.test(monthKey || '')) {
    throw new ErpError(400, 'INVALID_MONTH_KEY', 'monthKey must be YYYY-MM');
  }
  const cleanKey = idempotencyKey ? String(idempotencyKey).trim() : undefined;

  return withTransaction(async (session) => {
    if (cleanKey) {
      const idem: any = await ShopPayrollRecord.findOne({ idempotencyKey: cleanKey }).session(session);
      if (idem) return { payroll: idem, _idempotent: true };
    }

    const staff = await resolveShopStaffMember(staffId, session);
    const duplicate = await ShopPayrollRecord.findOne({
      staffId: staff._id,
      monthKey,
      status: { $ne: 'cancelled' },
    }).session(session);
    if (duplicate) {
      throw new ErpError(
        409,
        'PAYROLL_ALREADY_EXISTS',
        `Payroll ${duplicate.payrollNumber} has already been generated for ${staff.name} (${monthKey})`
      );
    }

    const profile: any = await ShopStaffSalaryProfile.findOne({ staffId: staff._id, isActive: true })
      .sort({ effectiveFrom: -1, createdAt: -1 })
      .session(session);
    if (!profile) {
      throw new ErpError(400, 'SALARY_PROFILE_REQUIRED', `Configure monthly salary profile for ${staff.name} before generating payroll`);
    }

    const attRows: any[] = await ShopAttendance.find({ staffId: staff._id, monthKey }).session(session);
    let presentDays = 0;
    let halfDays = 0;
    let paidLeaveDays = 0;
    let unpaidLeaveDays = 0;
    let absentDays = 0;
    let weeklyHolidayDays = 0;
    for (const a of attRows) {
      if (a.status === 'present') presentDays += 1;
      else if (a.status === 'half_day') halfDays += 1;
      else if (a.status === 'paid_leave') paidLeaveDays += 1;
      else if (a.status === 'unpaid_leave') unpaidLeaveDays += 1;
      else if (a.status === 'absent') absentDays += 1;
      else if (a.status === 'weekly_holiday') weeklyHolidayDays += 1;
    }

    const bonusP = params.bonusPaise != null ? Math.round(Number(params.bonusPaise)) : toPaiseOptional(params.bonus) ?? 0;
    const incP = params.incentivesPaise != null ? Math.round(Number(params.incentivesPaise)) : toPaiseOptional(params.incentives) ?? 0;
    const dedP =
      params.otherDeductionsPaise != null
        ? Math.round(Number(params.otherDeductionsPaise))
        : toPaiseOptional(params.otherDeductions) ?? 0;

    // Preview gross before advance recovery
    const preCalc = calculatePayrollBreakdown({
      monthlySalaryPaise: profile.monthlySalaryPaise,
      monthKey,
      salaryPolicy: profile.salaryPolicy,
      customMonthDays: profile.customMonthDays,
      halfDayFactor: profile.halfDayFactor,
      weeklyHolidayPaid: profile.weeklyHolidayPaid,
      presentDays,
      halfDays,
      paidLeaveDays,
      unpaidLeaveDays,
      absentDays,
      weeklyHolidayDays,
      bonusPaise: bonusP,
      incentivesPaise: incP,
      otherDeductionsPaise: dedP,
      advanceDeductedPaise: 0,
    });

    const advFilter: any = {
      staffId: staff._id,
      status: { $in: ['pending_recovery', 'partially_recovered'] },
      remainingPaise: { $gt: 0 },
    };
    if (Array.isArray(params.recoverAdvanceIds)) {
      advFilter._id = { $in: params.recoverAdvanceIds };
    }
    const pendingAdvances: any[] = await ShopSalaryAdvance.find(advFilter).sort({ dateKey: 1, createdAt: 1 }).session(session);

    const payrollId = new mongoose.Types.ObjectId();
    const deductedAdvances: Array<{ advanceId: mongoose.Types.ObjectId; advanceNumber: string; amountPaise: number }> = [];
    let remainingCapacity = preCalc.grossCompensationPaise;
    let totalAdvDeductedP = 0;

    for (const adv of pendingAdvances) {
      if (remainingCapacity <= 0) break;
      const deductP = Math.min(remainingCapacity, Number(adv.remainingPaise || 0));
      if (deductP <= 0) continue;

      // Atomic recovery lock: cannot deduct the same advance twice or over-deduct remaining balance
      const nextRem = Number(adv.remainingPaise) - deductP;
      const lockedAdv = await ShopSalaryAdvance.findOneAndUpdate(
        {
          _id: adv._id,
          remainingPaise: { $gte: deductP },
          'recoveredInPayrolls.payrollId': { $ne: payrollId },
        },
        {
          $inc: { recoveredPaise: deductP, remainingPaise: -deductP },
          $set: { status: nextRem === 0 ? 'recovered' : 'partially_recovered' },
          $push: {
            recoveredInPayrolls: {
              payrollId,
              monthKey,
              amountPaise: deductP,
              deductedAt: new Date(),
            },
          },
        },
        { new: true, session }
      );
      if (!lockedAdv) {
        throw new ErpError(409, 'ADVANCE_ALREADY_RECOVERED', `Salary advance ${adv.advanceNumber} was concurrently modified/recovered`);
      }

      deductedAdvances.push({
        advanceId: adv._id,
        advanceNumber: adv.advanceNumber,
        amountPaise: deductP,
      });
      totalAdvDeductedP += deductP;
      remainingCapacity -= deductP;
    }

    const finalCalc = calculatePayrollBreakdown({
      monthlySalaryPaise: profile.monthlySalaryPaise,
      monthKey,
      salaryPolicy: profile.salaryPolicy,
      customMonthDays: profile.customMonthDays,
      halfDayFactor: profile.halfDayFactor,
      weeklyHolidayPaid: profile.weeklyHolidayPaid,
      presentDays,
      halfDays,
      paidLeaveDays,
      unpaidLeaveDays,
      absentDays,
      weeklyHolidayDays,
      bonusPaise: bonusP,
      incentivesPaise: incP,
      otherDeductionsPaise: dedP,
      advanceDeductedPaise: totalAdvDeductedP,
    });

    const payrollNumber = await nextSequenceNumber('PAY', { tenantId, dateScope: 'year', session });
    const [payroll] = await ShopPayrollRecord.create(
      [
        {
          _id: payrollId,
          tenantId,
          payrollNumber,
          staffId: staff._id,
          staffName: staff.name,
          staffRole: staff.role,
          monthKey,
          salaryProfileId: profile._id,
          monthlySalaryPaise: profile.monthlySalaryPaise,
          salaryPolicy: profile.salaryPolicy,
          ...finalCalc,
          presentDays,
          halfDays,
          paidLeaveDays,
          unpaidLeaveDays,
          absentDays,
          weeklyHolidayDays,
          paidAmountPaise: 0,
          pendingBalancePaise: finalCalc.netPayablePaise,
          deductedAdvances,
          status: 'draft',
          notes: notes?.trim(),
          createdBy,
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
        },
      ],
      { session }
    );

    await logAudit({
      tenantId,
      action: 'PAYROLL_GENERATE',
      userId: createdBy,
      collection: 'shoppayrollrecords',
      documentId: payroll._id,
      before: null,
      after: payroll.toObject(),
      session,
    });

    return { payroll, _idempotent: false };
  });
}

export async function approvePayrollRecord(params: { tenantId?: string; payrollId: string; approvedBy: string }) {
  const { tenantId = 'shop', payrollId, approvedBy } = params;
  return withTransaction(async (session) => {
    const rec: any = await ShopPayrollRecord.findById(payrollId).session(session);
    if (!rec) throw new ErpError(404, 'PAYROLL_NOT_FOUND', 'Payroll record not found');
    if (rec.status !== 'draft') return rec;

    const before = rec.toObject();
    rec.status = rec.pendingBalancePaise === 0 ? 'paid' : 'approved';
    rec.approvedBy = approvedBy;
    rec.approvedAt = new Date();
    await rec.save({ session });

    await logAudit({
      tenantId,
      action: 'PAYROLL_APPROVE',
      userId: approvedBy,
      collection: 'shoppayrollrecords',
      documentId: rec._id,
      before,
      after: rec.toObject(),
      session,
    });
    return rec;
  });
}

export async function recordPayrollPayment(params: {
  tenantId?: string;
  payrollId: string;
  amount?: number;
  amountPaise?: number;
  paymentMethod?: 'Cash' | 'UPI' | 'Bank' | 'Cheque';
  financialAccountId?: string;
  dateKey?: string;
  referenceNumber?: string;
  notes?: string;
  idempotencyKey?: string;
  createdBy: string;
}) {
  const { tenantId = 'shop', payrollId, paymentMethod = 'Bank', financialAccountId, referenceNumber, notes, idempotencyKey, createdBy } = params;
  const payP = params.amountPaise != null ? Math.round(Number(params.amountPaise)) : toPaiseOptional(params.amount) ?? 0;
  if (!Number.isFinite(payP) || payP <= 0) {
    throw new ErpError(400, 'INVALID_PAYMENT_AMOUNT', 'Salary payment amount must be > 0');
  }
  const cleanKey = idempotencyKey ? String(idempotencyKey).trim() : undefined;
  const dateKey = (params.dateKey || getIstDateKey()).slice(0, 10);

  return withTransaction(async (session) => {
    if (cleanKey) {
      const existing: any = await ShopPayrollPayment.findOne({ idempotencyKey: cleanKey }).session(session);
      if (existing) {
        const payroll = await ShopPayrollRecord.findById(existing.payrollId).session(session);
        return { payment: existing, payroll, _idempotent: true };
      }
    }

    const payroll: any = await ShopPayrollRecord.findById(payrollId).session(session);
    if (!payroll) throw new ErpError(404, 'PAYROLL_NOT_FOUND', 'Payroll record not found');
    if (payroll.status === 'draft' || payroll.status === 'cancelled') {
      throw new ErpError(409, 'PAYROLL_NOT_APPROVED', `Payroll must be approved before payment (status: ${payroll.status})`);
    }
    if (payP > payroll.pendingBalancePaise) {
      throw new ErpError(
        422,
        'PAYROLL_OVERPAYMENT',
        `Payment ₹${fromPaise(payP)} exceeds pending salary balance ₹${fromPaise(payroll.pendingBalancePaise)}`
      );
    }

    const before = payroll.toObject();
    const paymentNumber = await nextSequenceNumber('SPAYR', { tenantId, dateScope: 'day', session });

    const [payment] = await ShopPayrollPayment.create(
      [
        {
          tenantId,
          paymentNumber,
          payrollId: payroll._id,
          staffId: payroll.staffId,
          staffName: payroll.staffName,
          monthKey: payroll.monthKey,
          dateKey,
          paidAt: new Date(),
          amountPaise: payP,
          amount: fromPaise(payP),
          paymentMethod,
          ...(financialAccountId ? { financialAccountId } : {}),
          referenceNumber: referenceNumber?.trim(),
          notes: notes?.trim(),
          ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
          createdBy,
        },
      ],
      { session }
    );

    if (['Cash', 'UPI', 'Bank'].includes(paymentMethod)) {
      await postFinancialTransaction(
        {
          tenantId,
          transactionDate: payment.paidAt || new Date(),
          postingDate: new Date(),
          sourceModule: 'PAYROLL_SALARY',
          sourceId: String(payment._id),
          sourceNumber: paymentNumber,
          sourceEventKey: 'payroll:paid',
          financialAccountId,
          direction: 'MONEY_OUT',
          amountPaise: payP,
          paymentMethod,
          referenceNumber,
          counterpartyType: 'STAFF',
          counterpartyId: String(payroll.staffId),
          counterpartyName: payroll.staffName,
          notes: notes || `Salary payout ${paymentNumber} (${payroll.monthKey})`,
          recordedBy: createdBy,
          verifiedBy: createdBy,
        },
        session
      );
    }

    const nextPaid = Number(payroll.paidAmountPaise || 0) + payP;
    const nextPending = Math.max(0, Number(payroll.netPayablePaise) - nextPaid);
    payroll.paidAmountPaise = nextPaid;
    payroll.pendingBalancePaise = nextPending;
    payroll.status = nextPending === 0 ? 'paid' : 'partially_paid';
    await payroll.save({ session });

    await logAudit({
      tenantId,
      action: 'PAYROLL_PAYMENT_POST',
      userId: createdBy,
      collection: 'shoppayrollpayments',
      documentId: payment._id as mongoose.Types.ObjectId,
      before,
      after: payroll.toObject(),
      session,
    });

    return { payment, payroll, _idempotent: false };
  });
}

export async function buildSalarySlipData(payrollId: string) {
  const payroll: any = await ShopPayrollRecord.findById(payrollId).lean();
  if (!payroll) throw new ErpError(404, 'PAYROLL_NOT_FOUND', 'Payroll record not found');

  const [payments, shopEntity, profile] = await Promise.all([
    ShopPayrollPayment.find({ payrollId: payroll._id }).sort({ paidAt: 1 }).lean(),
    CompanyMaster.findOne({ recordType: 'shop_entity', isActive: true }).sort({ isDefault: -1 }).lean(),
    payroll.salaryProfileId ? ShopStaffSalaryProfile.findById(payroll.salaryProfileId).lean() : null,
  ]);

  return {
    documentType: 'STAFF_SALARY_SLIP',
    generatedAt: new Date().toISOString(),
    shop: shopEntity || { name: 'Kakatiya Aqua Needs' },
    payroll,
    profilePolicySummary: {
      salaryPolicy: payroll.salaryPolicy,
      denominatorDays: payroll.denominatorDays,
      calendarDaysInMonth: payroll.calendarDaysInMonth,
      weeklyHolidayPaid: profile ? (profile as any).weeklyHolidayPaid !== false : true,
      bankSummary: (profile as any)?.bankSummary,
    },
    payments,
    accountingNote:
      'Salary slip reflects accrued monthly compensation less advance recoveries. Cash payouts post cleanly to Daily Cash Closing without duplicate expense entry.',
  };
}

/** Cash payouts leaving drawer today for salary advances + payroll payments (no double-counting). */
export async function getApprovedCashSalaryOutflowsForDay(dateKey: string) {
  const [advances, payRows] = await Promise.all([
    ShopSalaryAdvance.find({ dateKey, paymentMethod: 'Cash', status: { $ne: 'cancelled' } })
      .select('advanceNumber staffName amountPaise notes')
      .lean(),
    ShopPayrollPayment.find({ dateKey, paymentMethod: 'Cash' })
      .select('paymentNumber staffName monthKey amountPaise')
      .lean(),
  ]);
  const advanceCashPaise = advances.reduce((s: number, a: any) => s + Number(a.amountPaise || 0), 0);
  const salaryPaymentCashPaise = payRows.reduce((s: number, p: any) => s + Number(p.amountPaise || 0), 0);
  return {
    totalPaise: advanceCashPaise + salaryPaymentCashPaise,
    advanceCashPaise,
    salaryPaymentCashPaise,
    advances,
    payments: payRows,
  };
}
