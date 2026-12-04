import mongoose from 'mongoose';

export const ATTENDANCE_STATUSES = [
  'present',
  'absent',
  'half_day',
  'paid_leave',
  'unpaid_leave',
  'weekly_holiday',
] as const;

export type AttendanceStatus = typeof ATTENDANCE_STATUSES[number];

const AttendanceCorrectionSchema = new mongoose.Schema(
  {
    previousStatus: { type: String, enum: ATTENDANCE_STATUSES },
    newStatus: { type: String, enum: ATTENDANCE_STATUSES, required: true },
    previousHours: { type: Number, default: 0 },
    newHours: { type: Number, default: 0 },
    reason: { type: String, required: true, trim: true },
    correctedBy: { type: String, required: true },
    correctedAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

const ShopAttendanceSchema = new mongoose.Schema(
  {
    tenantId: { type: String, default: 'shop' },
    staffId: { type: mongoose.Schema.Types.ObjectId, ref: 'StaffUser', required: true },
    staffName: { type: String, required: true, trim: true },
    staffRole: { type: String, trim: true },
    dateKey: { type: String, required: true, trim: true }, // YYYY-MM-DD (IST)
    monthKey: { type: String, required: true, trim: true }, // YYYY-MM (IST)
    status: {
      type: String,
      enum: ATTENDANCE_STATUSES,
      required: true,
    },
    checkInAt: { type: Date },
    checkOutAt: { type: Date },
    workingHours: { type: Number, default: 0, min: 0, max: 24 },
    leaveRequestId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShopLeaveRequest' },
    notes: { type: String, trim: true },
    isCorrected: { type: Boolean, default: false },
    correctionHistory: { type: [AttendanceCorrectionSchema], default: [] },
    markedBy: { type: String, required: true },
    updatedBy: { type: String },
  },
  { timestamps: true, collection: 'shopattendance', autoIndex: false }
);

ShopAttendanceSchema.index({ staffId: 1, dateKey: 1 }, { unique: true });
ShopAttendanceSchema.index({ monthKey: 1, staffId: 1 });
ShopAttendanceSchema.index({ dateKey: -1 });

export const ShopAttendance =
  mongoose.models['ShopAttendance'] ?? mongoose.model('ShopAttendance', ShopAttendanceSchema);

const ShopLeaveRequestSchema = new mongoose.Schema(
  {
    tenantId: { type: String, default: 'shop' },
    leaveNumber: { type: String, required: true, trim: true },
    staffId: { type: mongoose.Schema.Types.ObjectId, ref: 'StaffUser', required: true },
    staffName: { type: String, required: true, trim: true },
    fromDateKey: { type: String, required: true, trim: true }, // YYYY-MM-DD (IST)
    toDateKey: { type: String, required: true, trim: true }, // YYYY-MM-DD (IST)
    totalDays: { type: Number, required: true, min: 1 },
    leaveType: {
      type: String,
      enum: ['paid_leave', 'unpaid_leave', 'weekly_holiday'],
      required: true,
    },
    reason: { type: String, required: true, trim: true },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected'],
      default: 'pending',
    },
    reviewedBy: { type: String },
    reviewedAt: { type: Date },
    reviewNotes: { type: String, trim: true },
    createdBy: { type: String, required: true },
  },
  { timestamps: true, collection: 'shopleaverequests', autoIndex: false }
);

ShopLeaveRequestSchema.index({ leaveNumber: 1 }, { unique: true });
ShopLeaveRequestSchema.index({ staffId: 1, fromDateKey: 1 });
ShopLeaveRequestSchema.index({ status: 1, createdAt: -1 });

export const ShopLeaveRequest =
  mongoose.models['ShopLeaveRequest'] ?? mongoose.model('ShopLeaveRequest', ShopLeaveRequestSchema);
