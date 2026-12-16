/**
 * AdminUser model for ERP staff portal.
 * Stored in 'staffusers' collection to avoid conflict with the main 'adminusers' collection
 * in db.ts (which uses phoneNumber for farmer-side admin login).
 *
 * ERP staff log in with email + password.
 */
import mongoose from 'mongoose';

const StaffUserSchema = new mongoose.Schema(
  {
    name:     { type: String, required: true },
    email:    { type: String, required: true, unique: true, lowercase: true, trim: true },
    password: { type: String, required: true },
    role: {
      type: String,
      required: true,
      trim: true,
    },
    tenantId: { type: String },     // shop / branch
    permissions: [{ type: String }], // optional owner-granted operational overrides (non-financial for staff)
    active:   { type: Boolean, default: true },
  },
  { timestamps: true, collection: 'staffusers' }
);

// Avoid OverwriteModelError in hot-reload / tsx environments
export const AdminUser =
  (mongoose.models['StaffUser'] as mongoose.Model<any>) ||
  mongoose.model('StaffUser', StaffUserSchema);
