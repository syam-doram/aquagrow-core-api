/**
 * Immutable Culture Final Statement Snapshot Model
 * Preserves audit checksum, revision number, and parameters for every finalized
 * or revised Culture Account & Harvest Settlement PDF issued.
 */
import mongoose from 'mongoose';

const CultureStatementSnapshotSchema = new mongoose.Schema(
  {
    tenantId: { type: String, default: 'shop', index: true },
    statementNumber: { type: String, required: true, unique: true, trim: true }, // CSTMT-YYYYMMDD-XXXX
    cultureId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShopCulture', required: true, index: true },
    cultureCode: { type: String, required: true, trim: true },
    farmerId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShopFarmer', required: true, index: true },
    farmerCode: { type: String, trim: true },
    revision: { type: Number, required: true, default: 0, min: 0 },
    variant: { type: String, enum: ['farmer', 'internal'], default: 'farmer' },
    includeCash: { type: Boolean, default: true },
    cultureStatusAtGeneration: { type: String, trim: true },
    isInterim: { type: Boolean, default: false },
    isRevisedAfterClosure: { type: Boolean, default: false },
    summaryChecksum: { type: String, required: true },
    financialTotalsPaise: {
      grossCreditPurchasesPaise: { type: Number, default: 0 },
      grossCashPurchasesPaise: { type: Number, default: 0 },
      approvedCreditReturnsPaise: { type: Number, default: 0 },
      approvedCashReturnsPaise: { type: Number, default: 0 },
      netCreditPurchasesPaise: { type: Number, default: 0 },
      approvedCashAdvancesPaise: { type: Number, default: 0 },
      confirmedRepaymentsPaise: { type: Number, default: 0 },
      confirmedHarvestRecoveryPaise: { type: Number, default: 0 },
      netCreditAccountBalancePaise: { type: Number, default: 0 }, // positive = owed by farmer, negative = excess refundable
      totalGrossHarvestValuePaise: { type: Number, default: 0 },
      verifiedDirectToFarmerPaise: { type: Number, default: 0 },
      verifiedViaKakatiyaPaise: { type: Number, default: 0 },
      verifiedKakatiyaPayoutPaise: { type: Number, default: 0 },
      netFarmerEntitlementPaise: { type: Number, default: 0 },
      remainingFarmerPayablePaise: { type: Number, default: 0 },
    },
    frozenPayload: { type: mongoose.Schema.Types.Mixed },
    generatedBy: { type: String, required: true },
    generatedByName: { type: String, trim: true },
    generatedAt: { type: Date, default: Date.now },
  },
  { timestamps: true, collection: 'culturestatementsnapshots' }
);

CultureStatementSnapshotSchema.index({ cultureId: 1, revision: -1, createdAt: -1 });

export const CultureStatementSnapshot =
  mongoose.models['CultureStatementSnapshot'] ??
  mongoose.model('CultureStatementSnapshot', CultureStatementSnapshotSchema);
