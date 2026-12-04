// auditLog.ts — immutable audit logging utility (supports MongoDB transaction sessions)
import mongoose from 'mongoose';

const AuditLogSchema = new mongoose.Schema(
  {
    tenantId: { type: String, required: true, index: true },
    action: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    collection: { type: String, required: true },
    documentId: { type: mongoose.Schema.Types.ObjectId, required: true },
    before: { type: mongoose.Schema.Types.Mixed },
    after: { type: mongoose.Schema.Types.Mixed },
    reason: { type: String },
    metadata: { type: mongoose.Schema.Types.Mixed },
  },
  { timestamps: true }
);

AuditLogSchema.index({ collection: 1, documentId: 1, createdAt: -1 });
AuditLogSchema.index({ tenantId: 1, action: 1, createdAt: -1 });

export const AuditLog = mongoose.models['AuditLog'] ?? mongoose.model('AuditLog', AuditLogSchema);

export interface LogAuditParams {
  tenantId: string;
  action: string;
  userId: string;
  collection: string;
  documentId: mongoose.Types.ObjectId;
  before: any;
  after: any;
  reason?: string;
  metadata?: Record<string, any>;
  session?: mongoose.ClientSession;
}

/** Log an immutable audit entry (optionally participating inside an active transaction session). */
export async function logAudit(params: LogAuditParams) {
  const { session, ...doc } = params;
  if (session) {
    const [created] = await AuditLog.create([doc], { session });
    return created;
  }
  return AuditLog.create(doc);
}
