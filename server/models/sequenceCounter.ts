// sequenceCounter.ts — Atomic monotonic counters for ERP document numbers
import mongoose from 'mongoose';

const SequenceCounterSchema = new mongoose.Schema(
  {
    tenantId:    { type: String, required: true, default: 'shop' },
    sequenceKey: { type: String, required: true },
    seq:         { type: Number, required: true, default: 0 },
  },
  { timestamps: true, collection: 'sequencecounters' }
);

SequenceCounterSchema.index({ tenantId: 1, sequenceKey: 1 }, { unique: true });

export const SequenceCounter =
  mongoose.models['SequenceCounter'] ?? mongoose.model('SequenceCounter', SequenceCounterSchema);
