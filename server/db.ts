import mongoose from 'mongoose';
import {
  BuyerAllocationDef,
  CountLineDef,
  ExpenseBreakdownDef,
  OperationalExpenseDef,
  SupportingDocDef,
  VehicleAllocationDef,
  WeightReconciliationDef,
} from './models/harvestAllocationSchemas.js';


// --- MONGODB SCHEMA ---
const SubscriptionSchema = new mongoose.Schema({
  userId: { type: String, required: true },
  planName: { type: String, enum: ['free', 'pro', 'enterprise'], default: 'free' },
  status: { type: String, enum: ['active', 'inactive', 'expired'], default: 'active' },
  startDate: { type: Date, default: Date.now },
  endDate: { type: Date },
  features: [String],
}, { timestamps: true });

const UserSchema = new mongoose.Schema({
  name: { type: String, required: true },
  // NOTE: phoneNumber is NOT globally unique — the compound index below
  // enforces uniqueness per ROLE so the same phone can register as both
  // a farmer AND a service provider independently.
  phoneNumber: { type: String, required: true },
  email: { type: String },
  password: { type: String, required: true },
  location: { type: String },
  farmSize: { type: Number, default: 0 },
  language: { type: String, default: 'English' },
  theme: { type: String, enum: ['light', 'dark', 'midnight'], default: 'dark' },
  // User collection is ONLY for farmers and service providers.
  // Admin users live in the separate `adminusers` collection (see AdminUser model below).
  role: { type: String, enum: ['farmer', 'provider'], default: 'farmer' },
  subscriptionStatus: {
    type: String,
    enum: ['free', 'pro', 'pro_silver', 'pro_gold', 'pro_diamond'],
    default: 'free'
  },
  subscriptionExpiry: { type: String },          // ISO date string
  fcmToken: { type: String },
  notifications: {
    water: { type: Boolean, default: true },
    feed: { type: Boolean, default: true },
    market: { type: Boolean, default: false }
  },
  completedReminders: [String],
  notificationHistory: [{
    id: String,
    title: String,
    body: String,
    type: { type: String, default: 'alert' },
    date: { type: String },
    isRead: { type: Boolean, default: false }
  }]
}, { timestamps: true });

// Compound unique index: same phone can exist once per role
// (a farmer can also be a provider with the same phone number)
UserSchema.index({ phoneNumber: 1, role: 1 }, { unique: true });



const PondSchema = new mongoose.Schema({
  userId: { type: String, required: true },
  name: { type: String, required: true },
  size: { type: Number },
  stockingDate: { type: String },
  seedCount: { type: Number },
  seedSource: { type: String },
  species: { type: String, enum: ['Vannamei', 'Tiger'], default: 'Vannamei' },
  status: { type: String, enum: ['active', 'harvested', 'archive', 'planned', 'harvest_pending'], default: 'active' },
  harvestData: { type: Map, of: String },
  waterType: { type: String, default: 'Borewell' },
  initialSalinity: { type: Number, default: 0 },
  aeratorSnoozedUntil: { type: String },
  // Current aerator state + cumulative logs
  aerators: {
    count: { type: Number, default: 0 },
    hp: { type: Number, default: 1 },
    positions: [{ type: String }],
    addedNew: { type: Boolean, default: false },
    lastUpdated: { type: String },
    lastDoc: { type: Number, default: 0 },
    log: [{
      doc: { type: Number },
      date: { type: String },
      count: { type: Number },
      hp: { type: Number },
      positions: [{ type: String }],
      addedNew: { type: Boolean, default: false },
      notes: { type: String },
    }],
  },
}, { timestamps: true });

// Separate aerator log collection for cross-pond queries & history
const AeratorLogSchema = new mongoose.Schema({
  userId: { type: String, required: true },
  pondId: { type: String, required: true },
  pondName: { type: String },
  doc: { type: Number, required: true },
  date: { type: String },
  count: { type: Number },
  hp: { type: Number },
  positions: [{ type: String }],
  addedNew: { type: Boolean, default: false },
  notes: { type: String },
  sopMet: { type: Boolean, default: false },    // was count >= recommended?
  recommended: { type: Number },                   // recommended at time of log
  source: { type: String, default: 'pond_detail' }, // 'pond_detail' | 'alert_confirm'
}, { timestamps: true });


const FeedLogSchema = new mongoose.Schema({
  pondId: { type: String, required: true },
  userId: { type: String, required: true },
  date: { type: String },
  time: { type: String },           // slot time e.g. '06:00 AM'
  brand: { type: String },           // feed brand name
  feedType: { type: String },           // 'Starter' | 'Grower' | 'Finisher'
  feedNo: { type: String },           // 'Pellet No. 2' etc.
  quantity: { type: Number },           // kg applied
  cost: { type: Number },           // estimated cost (₹)
  doc: { type: Number },           // day of culture
  slotLabel: { type: String },           // 'Morning 1', 'Afternoon' etc.
  notes: { type: String },           // any free-form note
  fcr: { type: Number },           // FCR value at time of logging
  adjustmentFactor: { type: Number },      // lunar/weather adjustment applied
}, { timestamps: true });

const MedicineLogSchema = new mongoose.Schema({
  pondId: { type: String, required: true },
  userId: { type: String, required: true },
  date: { type: String },
  name: { type: String },           // product / medicine name
  category: { type: String },           // 'probiotic' | 'antibiotic' | 'mineral' | 'pond_prep' | 'supplement'
  dosage: { type: String },           // dose string e.g. '2 kg/acre'
  dosageKg: { type: Number },           // numeric kg
  applicationMethod: { type: String },       // 'broadcast' | 'dissolved'
  purpose: { type: String },           // reason for application
  doc: { type: Number },           // day of culture
  notes: { type: String },
  soakedInWater: { type: Boolean },
  appliedAt: { type: String },           // time of application
  sopTag: { type: String },           // which SOP triggered this log
}, { timestamps: true });

const RefreshTokenSchema = new mongoose.Schema({
  token: { type: String, required: true, unique: true },
  userId: { type: String, required: true },
  expiryDate: { type: Date, required: true }
}, { timestamps: true });

const WaterLogSchema = new mongoose.Schema({
  pondId: { type: String, required: true },
  userId: { type: String, required: true },
  date: { type: String, required: true },
  time: { type: String },              // time of reading
  ph: { type: Number },
  do: { type: Number },              // dissolved oxygen mg/L
  temp: { type: Number },              // °C
  temperature: { type: Number },              // alias for temp (backward compat)
  salinity: { type: Number },              // ppt
  ammonia: { type: Number },              // mg/L
  alkalinity: { type: Number },              // mg/L
  turbidity: { type: Number },              // NTU / Secchi
  tds: { type: Number },
  nitrite: { type: Number },
  nitrate: { type: Number },
  mortality: { type: Number },              // count of dead shrimp
  waterColor: { type: String },              // farmer's observation
  notes: { type: String },
  doc: { type: Number },
  alerts: [{ type: String }],            // auto-generated alert strings
  isSynced: { type: Boolean, default: true }
}, { timestamps: true });

const SOPLogSchema = new mongoose.Schema({
  pondId: { type: String, required: true },
  userId: { type: String, required: true },
  date: { type: String, required: true },
  sopType: { type: String },              // 'daily' | 'weekly' | 'disease' | 'feed' | 'water'
  doc: { type: Number },
  avgWeight: { type: Number },              // g
  feedQty: { type: Number },              // kg
  mortality: { type: Number },
  checks: { type: Map, of: Boolean },    // completed SOP checkboxes
  actions: [{ type: String }],            // list of actions taken
  notes: { type: String },
  diseaseFlag: { type: String },              // if triggered by disease detection
  severity: { type: String },              // 'safe' | 'warning' | 'critical'
  completedBy: { type: String },              // user name
  isSynced: { type: Boolean, default: true }
}, { timestamps: true, strict: false });       // strict:false allows extra dynamic fields

const ExpenseSchema = new mongoose.Schema({
  pondId: { type: String, required: true },
  userId: { type: String, required: true },
  date: { type: String, required: true },
  category: { type: String },
  categoryLabel: { type: String },
  amount: { type: Number },
  quantity: { type: Number },
  notes: { type: String },
  isSynced: { type: Boolean, default: true }
}, { timestamps: true });

const HarvestRequestSchema = new mongoose.Schema({
  pondId: { type: String, required: true },
  userId: { type: String, required: true },
  providerId: { type: String }, // The buyer/agent who accepts
  biomass: { type: Number, required: true },
  avgWeight: { type: Number, required: true },
  targetedBuyers: [String],
  broadcastRadius: { type: Number, default: 150 },
  status: {
    type: String,
    enum: ['pending', 'accepted', 'quality_checked', 'weighed', 'rate_confirmed', 'harvested', 'paid', 'completed', 'cancelled'],
    default: 'pending'
  },
  cancellationReason: { type: String },
  qualityReports: [{
    parameter: String,
    value: String,
    status: String,
    date: { type: Date, default: Date.now }
  }],
  finalWeight: { type: Number },
  finalTotal: { type: Number },
  price: { type: Number }, // confirmed final price per kg
  chatMessages: [{
    senderId: { type: String, required: true },
    senderName: { type: String },
    senderRole: { type: String, enum: ['farmer', 'provider', 'admin'], default: 'farmer' },
    message: { type: String, required: true },
    proposedPrice: { type: Number }, // optional price proposal in message
    timestamp: { type: Date, default: Date.now }
  }],
}, { timestamps: true });

const ROIEntrySchema = new mongoose.Schema({
  userId: { type: String, required: true },
  pondId: { type: String, required: true },
  harvestDate: { type: String },
  harvestWeightKg: { type: Number },
  countPerKg: { type: Number },
  survivalRate: { type: Number },
  gradeA: { type: Number },
  gradeB: { type: Number },
  // Investments
  seedCost: { type: Number, default: 0 },
  feedCost: { type: Number, default: 0 },
  medicineCost: { type: Number, default: 0 },
  laborCost: { type: Number, default: 0 },
  utilityCost: { type: Number, default: 0 },
  infrastructureCost: { type: Number, default: 0 },
  otherCost: { type: Number, default: 0 },
  cultureDays: { type: Number },
  // Revenue
  saleAmountTotal: { type: Number, default: 0 },
  buyerName: { type: String },
  pricePerKg: { type: Number },
  subsidyAmount: { type: Number, default: 0 },
  notes: { type: String },
  // Computed
  totalInvested: { type: Number },
  totalRevenue: { type: Number },
  netProfit: { type: Number },
  roi: { type: Number },
}, { timestamps: true });

const NotificationLogSchema = new mongoose.Schema({
  userId: { type: String, required: true },
  title: { type: String },
  body: { type: String },
  type: { type: String, default: 'alert' },  // 'alert' | 'harvest' | 'aerator' | 'feed'
  deepLink: { type: String },
  isRead: { type: Boolean, default: false },
  date: { type: String },
}, { timestamps: true });

// ═══════════════════════════════════════════════════════════════
//  ADMIN USER COLLECTION (separate from farmers & providers)               ║
//  Collection name: `adminusers`                                            ║
//  One record = one admin staff member.                                     ║
//  Never mix with `User` (farmers/providers).                               ║
// ═══════════════════════════════════════════════════════════════
export const ADMIN_ROLES_ENUM = [
  'super_admin',
  'finance_admin',
  'operations_admin',
  'sales_admin',
  'support_admin',
  'inventory_admin',
  'technical_admin',
  'hr_admin',
] as const;

export type AdminRoleType = typeof ADMIN_ROLES_ENUM[number];

const AdminUserSchema = new mongoose.Schema({
  name: { type: String, required: true },
  phoneNumber: { type: String, required: true, unique: true },   // phone is globally unique for admins
  email: { type: String },
  password: { type: String, required: true },
  role: {
    type: String,
    enum: ADMIN_ROLES_ENUM,
    default: 'super_admin',
  },
  isActive: { type: Boolean, default: true },      // soft disable without deleting
  location: { type: String },
  lastLogin: { type: Date },
  createdBy: { type: String },                      // _id of admin who created this row
  permissions: [String],                              // optional fine-grained overrides
}, { timestamps: true, collection: 'adminusers' });

export const User = mongoose.model('User', UserSchema);
export const AdminUser = mongoose.model('AdminUser', AdminUserSchema);
export const Subscription = mongoose.model('Subscription', SubscriptionSchema);
export const Pond = mongoose.model('Pond', PondSchema);
export const FeedLog = mongoose.model('FeedLog', FeedLogSchema);
export const MedicineLog = mongoose.model('MedicineLog', MedicineLogSchema);
export const WaterLog = mongoose.model('WaterLog', WaterLogSchema);
export const SOPLog = mongoose.model('SOPLog', SOPLogSchema);
export const Expense = mongoose.model('Expense', ExpenseSchema);
export const RefreshToken = mongoose.model('RefreshToken', RefreshTokenSchema);
export const HarvestRequest = mongoose.model('HarvestRequest', HarvestRequestSchema);
export const ROIEntry = mongoose.model('ROIEntry', ROIEntrySchema);
export const NotificationLog = mongoose.model('NotificationLog', NotificationLogSchema);
export const AeratorLog = mongoose.model('AeratorLog', AeratorLogSchema);

// ═══════════════════════════════════════════════════════════════
//  ESP-NOW IoT DEVICE SCHEMAS                                    ║
//  Collections for ESP32 device management:                      ║
//    espdevices       — registered Master/Smart Box nodes        ║
//    espsensorreadings — high-frequency telemetry from Master    ║
//    espcommands      — aerator commands (app → Master → SB)    ║
//    espdiscoverqueue — unassigned DISCOVER packets inbox        ║
// ═══════════════════════════════════════════════════════════════

/**
 * EspDevice — one record per registered ESP32 board.
 *
 * Identity model: devices use boxId (e.g. SB001, MB001) as the stable,
 * human-readable identifier. The MAC address is kept internally for
 * ESP-NOW firmware routing but is NEVER exposed to farmers in the UI.
 *
 * Roles:
 *   master — gateway (WiFi + ESP-NOW hub). One per farm or per cluster.
 *   slave  — Smart Box (field sensor/relay). N per master.
 */
const EspDeviceSchema = new mongoose.Schema({
  userId: { type: String, required: true },          // owning farmer
  pondId: { type: String, required: true },          // primary pond (first selected, used by firmware)
  pondIds: [{ type: String }],                        // all ponds covered (Master Box multi-pond array)
  mac: { type: String, required: true, unique: true }, // internal MAC — never shown to farmers
  role: { type: String, enum: ['master', 'slave'], required: true },
  masterMac: { type: String },                          // internal: slave's master MAC for ESP-NOW routing
  // ── Box ID System (farmer-visible identity) ───────────────────────────────
  boxId: { type: String, sparse: true },            // e.g. 'SB001', 'MB001' — pre-programmed in firmware
  masterId: { type: String },                          // boxId of the paired Master (for slaves)
  displayName: { type: String },                          // farmer-assigned name e.g. 'Pond 1 Aerator'
  deviceType: {
    type: String,
    enum: ['AERATOR', 'SENSOR', 'FEEDER', 'PUMP', 'CUSTOM', 'MASTER'],
    default: 'AERATOR',
  },
  pairingStatus: {
    type: String,
    enum: ['unpaired', 'discovered', 'assigned'],
    default: 'unpaired',
  },
  // ── Legacy label field (keep for backward compatibility) ──────────────────
  label: { type: String },                          // deprecated: use displayName
  apiKey: { type: String, required: true, unique: true }, // 64-char hex secret stored on device
  firmwareVersion: { type: String },                      // optional: OTA tracking
  isActive: { type: Boolean, default: true },
  lastSeen: { type: Date },                            // updated on every ingest/poll
  heartbeatAt: { type: Date },                            // updated on every /heartbeat call
  // ── Real-time state (updated on every ingest + ACK) ──────────────────────
  aeratorState: { type: String, enum: ['ON', 'OFF', 'UNKNOWN'], default: 'UNKNOWN' },
  voltage: { type: Number },                        // last reported voltage (V)
  current: { type: Number },                        // last reported current (A)
  powerWatts: { type: Number },                        // last reported power (W)
  // ── Real motor status (derived from relay + voltage + current) ────────────
  motorStatus: {
    type: String,
    enum: ['RUNNING', 'STOPPED', 'POWER_FAILURE', 'FAULT', 'OVERCURRENT'],
    default: 'STOPPED',
  },
  motorRunning: { type: Boolean, default: false },      // true = aerator actually spinning
  powerAvailable: { type: Boolean, default: true },       // false = EB off / MCB tripped
  relayStatus: { type: Boolean, default: false },      // physical relay state
  signalStrength: { type: Number },                        // RSSI from slave (dBm)
  metadata: { type: Map, of: String },               // flexible extra fields
  aeratorLabels: [{ type: String }],                      // which aerators this Smart Box controls
}, { timestamps: true, collection: 'espdevices' });

// Unique sparse index on boxId (sparse = allows multiple nulls for legacy devices)
EspDeviceSchema.index({ boxId: 1 }, { unique: true, sparse: true });
// Compound index so we can quickly look up all slaves of a master
EspDeviceSchema.index({ masterMac: 1, role: 1 });
EspDeviceSchema.index({ masterId: 1, role: 1 });
EspDeviceSchema.index({ userId: 1, pondId: 1 });
// Multi-pond Master Box: index pondIds array for fast $elemMatch / $in queries
EspDeviceSchema.index({ pondIds: 1, role: 1 });

/**
 * EspSensorReading — one record per sensor snapshot pushed by a Master.
 * Kept separate from WaterLog so manual entries and IoT telemetry don't mix.
 * High-frequency: potentially every 30 s per pond.
 */
const EspSensorReadingSchema = new mongoose.Schema({
  deviceId: { type: String, required: true },          // EspDevice._id (master)
  pondId: { type: String, required: true },
  userId: { type: String, required: true },
  // Water quality parameters
  do: { type: Number },                          // dissolved oxygen mg/L
  ph: { type: Number },
  temp: { type: Number },                          // °C
  salinity: { type: Number },                          // ppt
  ammonia: { type: Number },                          // mg/L
  turbidity: { type: Number },                          // NTU
  tds: { type: Number },                          // mg/L
  nitrite: { type: Number },
  nitrate: { type: Number },
  // Power telemetry from Master
  voltage: { type: Number },                          // V
  current: { type: Number },                          // A
  powerWatts: { type: Number },                          // W
  aeratorState: { type: String, enum: ['ON', 'OFF', 'UNKNOWN'] }, // master aerator state at this reading
  // Per-slave data reported by Master via ESP-NOW
  slaveReadings: [{
    mac: { type: String },                       // slave MAC
    aeratorState: { type: String, enum: ['ON', 'OFF', 'UNKNOWN'] },
    voltage: { type: Number },
    current: { type: Number },
    powerWatts: { type: Number },
    rssi: { type: Number },                       // ESP-NOW signal strength (dBm)
  }],
  // Status flags auto-computed on ingest
  alerts: [{ type: String }],                        // e.g. ['DO_LOW', 'PH_HIGH']
  rawPayload: { type: Map, of: mongoose.Schema.Types.Mixed }, // preserve any extra fields from firmware
  recordedAt: { type: Date, required: true },            // timestamp from ESP32 (or server time if missing)
}, { timestamps: true, collection: 'espsensorreadings' });

// TTL: auto-delete readings older than 90 days to keep collection lean
EspSensorReadingSchema.index({ recordedAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });
EspSensorReadingSchema.index({ pondId: 1, recordedAt: -1 });
EspSensorReadingSchema.index({ deviceId: 1, recordedAt: -1 });

/**
 * EspAeratorCommand — a command issued by the farmer app to a specific slave aerator.
 * Lifecycle: pending → sent → confirmed | failed | timeout
 *
 *  pending   : stored by server, waiting for Master to poll
 *  sent      : Master has picked it up and forwarded via ESP-NOW
 *  confirmed : Slave acknowledged execution
 *  failed    : Slave reported failure
 *  timeout   : Master never polled within TTL (5 min default)
 */
const EspAeratorCommandSchema = new mongoose.Schema({
  userId: { type: String, required: true },          // farmer who issued it
  pondId: { type: String, required: true },
  masterMac: { type: String, required: true },          // internal: which master should relay this
  targetMac: { type: String, required: true },          // internal: slave MAC for ESP-NOW routing
  // ── Box ID references (farmer-facing identifiers) ────────────────────────
  targetBoxId: { type: String },                          // e.g. 'SB001' — shown in UI
  targetDisplayName: { type: String },                    // e.g. 'Pond 1 Aerator' — shown in UI
  action: { type: String, enum: ['ON', 'OFF', 'SPEED', 'RESET'], required: true },
  params: {
    speed: { type: Number, min: 0, max: 100 },  // % for SPEED command
    durationMinutes: { type: Number },                    // optional timed ON
  },
  status: {
    type: String,
    enum: ['pending', 'sent', 'confirmed', 'failed', 'timeout'],
    default: 'pending',
  },
  issuedAt: { type: Date, default: Date.now },
  sentAt: { type: Date },                            // when Master picked it up
  confirmedAt: { type: Date },                            // when Slave acknowledged
  errorMessage: { type: String },                         // for failed status
  notes: { type: String },                          // optional note from farmer
}, { timestamps: true, collection: 'espcommands' });

// Index for fast pending poll query
EspAeratorCommandSchema.index({ masterMac: 1, status: 1, issuedAt: 1 });
EspAeratorCommandSchema.index({ pondId: 1, createdAt: -1 });
EspAeratorCommandSchema.index({ targetBoxId: 1 });

// ─── EspHeartbeat — lightweight ping log (TTL: 2 hours) ─────────────────────
// One document per heartbeat from a Master. Used for uptime analysis.
// The important online/offline signal lives on EspDevice.lastSeen / heartbeatAt.
const EspHeartbeatSchema = new mongoose.Schema({
  deviceId: { type: String, required: true },
  pondId: { type: String, required: true },
  mac: { type: String, required: true },
  at: { type: Date, default: Date.now },
}, { timestamps: false, collection: 'espheartbeats' });

// TTL: auto-delete heartbeat docs older than 2 hours
EspHeartbeatSchema.index({ at: 1 }, { expireAfterSeconds: 2 * 60 * 60 });
EspHeartbeatSchema.index({ deviceId: 1, at: -1 });

// ─── EspDiscoverQueue — auto-pairing inbox ───────────────────────────────────
// When a Smart Box broadcasts DISCOVER, the Master forwards it here.
// The farmer app polls this to show "New Device Found" banners.
// Entries expire after 24 hours if not assigned.
const EspDiscoverQueueSchema = new mongoose.Schema({
  boxId: { type: String, required: true },         // e.g. 'SB001' from firmware
  senderMac: { type: String },                         // internal MAC of the Smart Box
  masterId: { type: String, required: true },         // boxId of the Master that forwarded this
  masterMac: { type: String },                         // internal MAC of the Master
  userId: { type: String, required: true },         // owning farmer
  pondId: { type: String, required: true },         // pond the Master belongs to
  discoveredAt: { type: Date, default: Date.now },        // when DISCOVER was received
}, { timestamps: false, collection: 'espdiscoverqueue' });

// Unique per boxId so duplicate DISCOVER packets don't stack up
EspDiscoverQueueSchema.index({ boxId: 1 }, { unique: true });
EspDiscoverQueueSchema.index({ userId: 1, pondId: 1 });
// TTL: auto-delete unassigned entries after 24 hours
EspDiscoverQueueSchema.index({ discoveredAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 });

export const EspDevice = mongoose.model('EspDevice', EspDeviceSchema);
export const EspSensorReading = mongoose.model('EspSensorReading', EspSensorReadingSchema);
export const EspAeratorCommand = mongoose.model('EspAeratorCommand', EspAeratorCommandSchema);
export const EspHeartbeat = mongoose.model('EspHeartbeat', EspHeartbeatSchema);
export const EspDiscoverQueue = mongoose.model('EspDiscoverQueue', EspDiscoverQueueSchema);


export const connectDB = async () => {
  const uri = process.env.MONGODB_URI;
  if (!uri?.trim()) throw new Error('MONGODB_URI is required');

  try {
    await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 8000,
    ...(process.env.DISABLE_AUTO_INDEX === 'true' ? { autoIndex: false } : {}),
  });
    console.log('✅ MongoDB Connected — Production Mode');
  } catch (error) {
    console.error('❌ CRITICAL: MongoDB connection failed. Exiting process so the host can restart.');
    console.error(error);
    process.exit(1); // Let Render/PM2 restart automatically
  }
};

// ===================== New ERP Schemas =====================

// Product schema: represents a catalog item (dual integer-paise + rupee mirrors).
const ProductSchema = new mongoose.Schema({
  tenantId: { type: String, default: 'shop', index: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'CompanyMaster' },
  company: { type: String, required: true }, // manufacturer / company
  brand: { type: String },                   // brand name
  name: { type: String, required: true },
  code: { type: String, unique: true, required: true }, // SKU
  subcategory: { type: String },             // granular subcategory
  brandId: { type: mongoose.Schema.Types.ObjectId, ref: 'CompanyMaster', index: true },
  preferredSupplierId: { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier', index: true },
  supplierIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Supplier' }],
  category: { type: String, enum: ['Feed', 'Medicine', 'Mineral', 'Minerals', 'Probiotic', 'Disinfectant', 'Chemical', 'Equipment', 'IoT', 'Packaging', 'Other'], required: true },
  productType: { type: String },             // type/subcategory
  hsnCode: { type: String },                 // HSN code for GST compliance
  packageType: { type: String, enum: ['Bag', 'Bottle', 'Packet', 'Box', 'Can', 'Piece'], default: 'Bag' },
  packSize: { type: Number },                // e.g., 25 for 25kg bag
  unit: { type: String },                    // e.g., 'kg', 'g', 'L', 'ml', 'pcs'
  baseStockUnit: { type: String, required: true }, // unit used for stock accounting, e.g., 'kg'
  unitConversions: [{ unit: String, factorToBase: Number }],
  batchTracking: { type: Boolean, default: false },
  expiryTracking: { type: Boolean, default: false },
  minStockAlert: { type: Number, default: 0, min: 0 },
  mrp: { type: Number },                     // Manufacturer Retail Price (₹)
  mrpPaise: { type: Number, min: 0 },
  purchaseRate: { type: Number },            // confidential purchase rate (₹)
  purchaseRatePaise: { type: Number, min: 0 },
  purchaseRateInclGst: { type: Number },     // auto-calculated GST-inclusive purchase rate (₹)
  purchaseRateInclGstPaise: { type: Number, min: 0 },
  purchaseDiscountPercent: { type: Number }, // ((MRP - PurchaseInclGst) / MRP) * 100
  pricingBasis: { type: String, enum: ['per_package', 'per_base_unit'] },
  rateTaxBasis: { type: String, enum: ['inclusive', 'exclusive'], default: 'inclusive' },
  gstRate: { type: Number, default: 0, min: 0, max: 100 }, // GST % e.g. 5, 12, 18
  gstInclusive: { type: Boolean, default: true },
  allowLooseSale: { type: Boolean, default: false },
  taxClassificationStatus: { type: String, enum: ['unverified', 'taxable', 'exempt', 'nil_rated', 'zero_rated'], default: 'unverified' },
  taxVerified: { type: Boolean, default: false },
  defaultScheme: {
    buyQty: { type: Number, min: 0 },
    freeQty: { type: Number, min: 0 },
    notes: { type: String },
  },
  isReturnable: { type: Boolean, default: true },
  returnPolicyNotes: { type: String },
  discountAmount: { type: Number, default: 0 },
  discountAmountPaise: { type: Number, default: 0, min: 0 },
  discountPercentage: { type: Number, default: 0, min: 0, max: 100 },
  gstAmount: { type: Number, default: 0 },
  gstAmountPaise: { type: Number, default: 0, min: 0 },
  totalPurchaseCost: { type: Number },       // total purchase invoice cost (₹)
  totalPurchaseCostPaise: { type: Number, min: 0 },
  landedCostPerUnit: { type: Number },       // rate + allocated transport/loading (₹)
  landedCostPerUnitPaise: { type: Number, min: 0 },
  stockQuantity: { type: Number, default: 0, min: 0 }, // current aggregate on-hand stock
  image: { type: String },                   // product image URL
  usageInstructions: {
    purpose: { type: String },
    dosage: { type: String },
    timing: { type: String },
    applicationMethod: { type: String },
    mixingInstructions: { type: String },
    precautions: { type: String },
  },
  approvedSellingRate: { type: Number },     // Owner approved rate (₹)
  approvedSellingRatePaise: { type: Number, min: 0 },
  sellingDiscountPercent: { type: Number, default: 0, min: 0, max: 100 }, // % discount for farmer
  cashSellingDiscountPercent: { type: Number, min: 0, max: 100 },
  cashSellingRate: { type: Number },
  cashSellingRatePaise: { type: Number, min: 0 },
  creditSellingDiscountPercent: { type: Number, min: 0, max: 100 },
  creditSellingRate: { type: Number },
  creditSellingRatePaise: { type: Number, min: 0 },
  pendingPriceReview: {
    hasPending: { type: Boolean, default: false },
    mrp: { type: Number },
    mrpPaise: { type: Number, min: 0 },
    gstRate: { type: Number, min: 0, max: 100 },
    cashSellingDiscountPercent: { type: Number, min: 0, max: 100 },
    cashSellingRate: { type: Number },
    cashSellingRatePaise: { type: Number, min: 0 },
    creditSellingDiscountPercent: { type: Number, min: 0, max: 100 },
    creditSellingRate: { type: Number },
    creditSellingRatePaise: { type: Number, min: 0 },
    belowCostWarning: { type: Boolean, default: false },
    warnings: [{ type: String }],
    submittedBy: { type: String },
    submittedAt: { type: Date },
    reviewedBy: { type: String },
    reviewedAt: { type: Date },
  },
  // Phase 4: Synchronized latest confirmed procurement snapshot (populated chronologically from non-reversed GRNs)
  latestPurchaseRate: { type: Number },
  latestPurchaseRatePaise: { type: Number, min: 0 },
  previousPurchaseRate: { type: Number },
  previousPurchaseRatePaise: { type: Number, min: 0 },
  latestPurchaseRateTaxBasis: { type: String, enum: ['inclusive', 'exclusive'] },
  latestPurchaseGstPercent: { type: Number, min: 0, max: 100 },
  latestPurchaseDiscountPercent: { type: Number, min: 0, max: 100 },
  latestPurchaseDiscountPaise: { type: Number, min: 0 },
  latestSupplierId: { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier' },
  latestSupplierName: { type: String },
  latestPurchaseDate: { type: Date },
  latestReceivedMrp: { type: Number },
  latestReceivedMrpPaise: { type: Number, min: 0 },
  latestAllocatedExpensePerPackagePaise: { type: Number, min: 0 },
  latestBatchLandedCostPerPackage: { type: Number },
  latestBatchLandedCostPerPackagePaise: { type: Number, min: 0 },
  latestProcurementRef: { type: String },
  latestProcurementGoodsReceiptId: { type: mongoose.Schema.Types.ObjectId, ref: 'GoodsReceipt' },
  latestProcurementPurchaseOrderId: { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseOrder' },
  isActive: { type: Boolean, default: true },
}, { timestamps: true });
ProductSchema.index({ tenantId: 1, isActive: 1, category: 1, name: 1 });

// Batch schema: specific inventory batch supporting FEFO deduction & cost confidentiality.
const BatchSchema = new mongoose.Schema({
  tenantId: { type: String, default: 'shop', index: true },
  productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
  batchNumber: { type: String, required: true },
  manufacturerBatchNumber: { type: String, trim: true },
  supplierId: { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier' },
  purchaseOrderId: { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseOrder' },
  goodsReceiptId: { type: mongoose.Schema.Types.ObjectId, ref: 'GoodsReceipt' },
  receiptId: { type: mongoose.Schema.Types.ObjectId, ref: 'Receipt' },
  companyDealId: { type: mongoose.Schema.Types.ObjectId, ref: 'CompanyDeal' },
  ownershipType: { type: String, enum: ['owned', 'consignment'], default: 'owned', index: true },
  manufactureDate: { type: Date },
  purchaseDate: { type: Date },
  receivedDate: { type: Date, default: Date.now },
  expiryDate: { type: Date },
  mrp: { type: Number },
  mrpPaise: { type: Number, min: 0 },
  quantity: { type: Number, required: true, min: 0 }, // stored in baseStockUnit (available)
  purchasedQuantity: { type: Number, min: 0 },
  receivedQuantity: { type: Number, min: 0 },
  freeQuantity: { type: Number, default: 0, min: 0 },
  availableQuantity: { type: Number, min: 0 },
  reservedQuantity: { type: Number, default: 0, min: 0 },
  damagedQuantity: { type: Number, default: 0, min: 0 },
  rejectedQuantity: { type: Number, default: 0, min: 0 },
  soldQuantity: { type: Number, default: 0, min: 0 },
  settledQuantity: { type: Number, default: 0, min: 0 },
  returnedQuantity: { type: Number, default: 0, min: 0 },
  purchaseRate: { type: Number },            // confidential purchase rate (₹)
  purchaseRatePaise: { type: Number, min: 0 },
  gst: { type: Number },                     // GST % or amount
  gstPaise: { type: Number, min: 0 },
  taxBasis: { type: String, enum: ['inclusive', 'exclusive'] },
  gstPercent: { type: Number, min: 0, max: 28 },
  purchaseDiscountPercent: { type: Number, min: 0, max: 100 },
  purchaseDiscountPaise: { type: Number, min: 0 },
  allocatedExpensePaise: { type: Number, default: 0, min: 0 },
  allocationMethod: { type: String },
  landedCost: { type: Number },              // unit landed cost (₹)
  landedCostPaise: { type: Number, min: 0 },
  unitCost: { type: Number },                // purchase cost per base unit (₹)
  unitCostPaise: { type: Number, min: 0 },
  sellingRatePaise: { type: Number, min: 0 },
  notes: { type: String, trim: true },
  lastModifiedBy: { type: String },
  lastModifiedAt: { type: Date },
  status: { type: String, enum: ['active', 'depleted', 'expired', 'quarantined'], default: 'active' },
}, { timestamps: true });
BatchSchema.index({ productId: 1, batchNumber: 1 }, { unique: true });
BatchSchema.index({ productId: 1, status: 1, availableQuantity: 1, expiryDate: 1, createdAt: 1 });
BatchSchema.index({ productId: 1, ownershipType: 1, status: 1 });
BatchSchema.index({ expiryDate: 1, status: 1 });

// Receipt schema: staff inward stock entry.
const ReceiptSchema = new mongoose.Schema({
  tenantId: { type: String, default: 'shop', index: true },
  supplierId: { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier' },
  supplier: { type: String, required: true },
  invoiceNumber: { type: String, required: true },
  receiptDate: { type: Date, default: Date.now },
  items: [{
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    batchId: { type: mongoose.Schema.Types.ObjectId, ref: 'Batch' },
    batchNumber: { type: String },
    expiryDate: { type: Date },
    quantity: { type: Number, required: true, min: 0.001 }, // in baseStockUnit
    packSize: { type: Number }, // if applicable (e.g., 25kg bag)
    unit: { type: String },
    // staff does NOT see purchaseCost fields
  }],
  // Owner will fill these later.
  purchaseCostPending: { type: Boolean, default: true },
  purchaseCostDetails: {
    purchaseDiscountPercent: { type: Number },
    purchaseCost: { type: Number }, // actual cost after discount and taxes (₹)
    purchaseCostPaise: { type: Number, min: 0 },
    taxAmount: { type: Number },
    taxAmountPaise: { type: Number, min: 0 },
    transportCharges: { type: Number },
    transportChargesPaise: { type: Number, min: 0 },
    totalEffectiveCost: { type: Number },
    totalEffectiveCostPaise: { type: Number, min: 0 },
  },
  attachmentUrl: { type: String },
  idempotencyKey: { type: String, sparse: true, unique: true },
  createdBy: { type: String, required: true }, // admin/staff user id
}, { timestamps: true });
ReceiptSchema.index({ invoiceNumber: 1 }, { unique: true });
ReceiptSchema.index({ purchaseCostPending: 1, createdAt: -1 });

// Invoice schema: Shop ERP farmer billing (paise-canonical with FEFO batch allocation snapshots).
const InvoiceSchema = new mongoose.Schema({
  tenantId: { type: String, default: 'shop', index: true },
  invoiceNumber: { type: String, sparse: true, unique: true },
  customerType: { type: String, enum: ['shop_farmer', 'walk_in'], default: 'shop_farmer' },
  customerCategory: { type: String, enum: ['walk_in', 'cash_customer', 'shop_farmer'], default: 'shop_farmer' },
  farmerId: { type: String, required: true, index: true }, // ShopFarmer._id or 'WALK_IN'
  walkInCustomer: {
    name: { type: String, trim: true },
    phoneNumber: { type: String, trim: true },
    address: { type: String, trim: true },
    village: { type: String, trim: true },
    whatsappOptIn: { type: Boolean, default: false },
  },
  farmerSnapshot: {
    name: { type: String, trim: true },
    farmerCode: { type: String, trim: true },
    phoneNumber: { type: String, trim: true },
    alternatePhone: { type: String, trim: true },
    whatsappNumber: { type: String, trim: true },
    village: { type: String, trim: true },
    address: { type: String, trim: true },
  },
  whatsappOptIn: { type: Boolean, default: false },
  cultureId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShopCulture' },
  pondId: { type: String }, // Optional: not mandatory for Shop ERP
  items: [{
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    productName: { type: String },
    productCode: { type: String },
    hsnCode: { type: String },
    unit: { type: String },
    appliedRateMode: { type: String, enum: ['cash', 'credit'] },
    packageType: { type: String },
    packSize: { type: Number },
    mrpPerPackagePaise: { type: Number, min: 0 },
    approvedRatePaise: { type: Number, min: 0 },
    sellingTaxBasis: { type: String, enum: ['inclusive', 'exclusive'] },
    gstInclusive: { type: Boolean },
    usageInstructions: {
      purpose: { type: String },
      dosage: { type: String },
      timing: { type: String },
      applicationMethod: { type: String },
      mixingInstructions: { type: String },
      precautions: { type: String },
    },
    batchId: { type: mongoose.Schema.Types.ObjectId, ref: 'Batch' },
    batchNumber: { type: String },
    batchAllocations: [{
      batchId: { type: mongoose.Schema.Types.ObjectId, ref: 'Batch' },
      batchNumber: { type: String },
      expiryDate: { type: Date },
      quantity: { type: Number, min: 0 },
      unitCostPaise: { type: Number, min: 0 }, // redacted for non-financial staff
    }],
    quantity: { type: Number, required: true, min: 0.001 }, // billed quantity
    baseQuantity: { type: Number, min: 0.001 }, // baseStockUnit quantity deducted
    unitPrice: { type: Number, required: true, min: 0 }, // approved selling rate (₹)
    unitPricePaise: { type: Number, min: 0 },
    finalUnitPricePaise: { type: Number, min: 0 },
    grossAmountPaise: { type: Number, min: 0 },
    originalLineTotalPaise: { type: Number, min: 0 },
    originalLineTaxablePaise: { type: Number, min: 0 },
    originalLineGstPaise: { type: Number, min: 0 },
    additionalDiscountMode: { type: String, enum: ['none', 'percent', 'amount'], default: 'none' },
    additionalDiscountValue: { type: Number, default: 0, min: 0 },
    productDiscountPaise: { type: Number, default: 0, min: 0 },
    allocatedBillDiscountPaise: { type: Number, default: 0, min: 0 },
    discountPercent: { type: Number, default: 0, min: 0, max: 100 },
    discountAmountPaise: { type: Number, default: 0, min: 0 },
    taxableAmountPaise: { type: Number, min: 0 },
    gstPercent: { type: Number, default: 0, min: 0, max: 100 },
    gstAmountPaise: { type: Number, default: 0, min: 0 },
    total: { type: Number, required: true, min: 0 },
    totalPaise: { type: Number, min: 0 },
    costSnapshotPaise: { type: Number, min: 0 }, // redacted for non-financial staff
    costExclGstSnapshotPaise: { type: Number, min: 0 }, // redacted for non-financial staff
    hasMissingCostSnapshot: { type: Boolean },
  }],
  originalSubtotalPaise: { type: Number, min: 0 },
  productDiscountTotalPaise: { type: Number, default: 0, min: 0 },
  overallDiscountMode: { type: String, enum: ['none', 'percent', 'amount'], default: 'none' },
  overallDiscountValue: { type: Number, default: 0, min: 0 },
  overallDiscountPaise: { type: Number, default: 0, min: 0 },
  subtotalPaise: { type: Number, min: 0 },
  discountTotalPaise: { type: Number, default: 0, min: 0 },
  additionalDiscountPercent: { type: Number, default: 0, min: 0, max: 100 },
  discountReason: { type: String, trim: true },
  discountApprovalId: { type: mongoose.Schema.Types.ObjectId, ref: 'DiscountApprovalRequest' },
  discountApprovalStatus: {
    type: String,
    enum: ['not_required', 'within_limit', 'admin_approved', 'admin_override'],
    default: 'not_required',
  },
  discountApprovedBy: { type: String },
  discountApprovedByName: { type: String },
  gstTotalPaise: { type: Number, default: 0, min: 0 },
  totalAmount: { type: Number, required: true, min: 0 },
  totalAmountPaise: { type: Number, min: 0 },
  paidAmount: { type: Number, default: 0, min: 0 },
  paidAmountPaise: { type: Number, default: 0, min: 0 },
  creditAmount: { type: Number, default: 0, min: 0 },
  creditAmountPaise: { type: Number, default: 0, min: 0 },
  costOfGoodsPaise: { type: Number, min: 0 }, // redacted for non-financial staff
  preDiscountProfitPaise: { type: Number },   // redacted for non-financial staff
  grossProfitPaise: { type: Number },         // redacted for non-financial staff
  marginPercent: { type: Number },            // redacted for non-financial staff
  hasMissingCostBatches: { type: Boolean },   // redacted for non-financial staff
  paymentMode: { type: String, enum: ['Cash', 'UPI', 'Bank', 'Credit', 'Mixed'] },
  billingMode: { type: String, enum: ['cash', 'credit'] },
  paymentStatus: { type: String, enum: ['unpaid', 'partial', 'paid', 'refunded', 'cancelled'], default: 'unpaid' },
  status: { type: String, enum: ['draft', 'finalized', 'paid', 'cancelled'], default: 'draft' },
  customerAcknowledgement: {
    acknowledged: { type: Boolean, default: false },
    reference: { type: String, trim: true },
    acknowledgedBy: { type: String, trim: true },
    acknowledgedAt: { type: Date },
    notes: { type: String, trim: true },
  },
  payloadHash: { type: String },
  idempotencyKey: { type: String, sparse: true, unique: true },
  createdBy: { type: String, required: true },
}, { timestamps: true });
InvoiceSchema.index({ farmerId: 1, createdAt: -1 });
InvoiceSchema.index({ cultureId: 1, createdAt: -1 });
InvoiceSchema.index({ status: 1, createdAt: -1 });
InvoiceSchema.index({ createdAt: -1 });

// Payment schema: invoice payment, mixed split payment, and standalone farmer credit recovery.
const PaymentSchema = new mongoose.Schema({
  tenantId: { type: String, default: 'shop', index: true },
  paymentNumber: { type: String, sparse: true, unique: true },
  invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice', required: false, index: true },
  farmerId: { type: String, index: true }, // ShopFarmer._id
  cultureId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShopCulture' },
  paymentType: {
    type: String,
    enum: ['invoice_payment', 'credit_recovery', 'advance', 'mixed_split'],
    default: 'invoice_payment',
  },
  amount: { type: Number, required: true, min: 0.01 },
  amountPaise: { type: Number, min: 1 },
  method: { type: String, enum: ['Cash', 'UPI', 'Bank', 'Credit', 'Mixed'], required: true },
  financialAccountId: { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialAccount' },
  financialAccountName: { type: String, trim: true },
  allocations: [{
    method: { type: String, enum: ['Cash', 'UPI', 'Bank'], required: true },
    amountPaise: { type: Number, required: true, min: 1 },
    amount: { type: Number, required: true, min: 0.01 },
    financialAccountId: { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialAccount' },
    transactionId: { type: String },
    notes: { type: String },
  }],
  invoiceAllocations: [{
    invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice', required: true },
    allocatedAmountPaise: { type: Number, required: true, min: 1 },
    allocatedAmount: { type: Number, required: true, min: 0.01 },
  }],
  details: { type: Map, of: String }, // optional key/value e.g., transactionId
  notes: { type: String },
  idempotencyKey: { type: String, sparse: true, unique: true },
  createdBy: { type: String, required: true },
}, { timestamps: true });
PaymentSchema.index({ farmerId: 1, createdAt: -1 });
PaymentSchema.index({ invoiceId: 1, createdAt: -1 });

// Day close / stock reconciliation.
const DayCloseSchema = new mongoose.Schema({
  tenantId: { type: String, default: 'shop', index: true },
  dateKey: { type: String, index: true }, // YYYY-MM-DD (IST/canonical date key)
  date: { type: Date, required: true },
  openingSnapshot: { type: Map, of: Number }, // productId -> quantity
  receiptSnapshot: { type: Map, of: Number },
  salesSnapshot: { type: Map, of: Number },
  physicalCount: { type: Map, of: Number },
  variances: { type: Map, of: Number }, // positive = excess, negative = shortage
  salesTotalPaise: { type: Number, default: 0, min: 0 },
  cashTotalPaise: { type: Number, default: 0, min: 0 },
  upiTotalPaise: { type: Number, default: 0, min: 0 },
  bankTotalPaise: { type: Number, default: 0, min: 0 },
  creditTotalPaise: { type: Number, default: 0, min: 0 },
  openingCashPaise: { type: Number, default: 0, min: 0 },
  creditRecoveriesPaise: { type: Number, default: 0, min: 0 },
  cashCreditRecoveriesPaise: { type: Number, default: 0, min: 0 },
  cashRefundsPaise: { type: Number, default: 0, min: 0 },
  authorizedExpensesPaise: { type: Number, default: 0, min: 0 },
  generalCashExpensesPaise: { type: Number, default: 0, min: 0 },
  salaryCashPayoutsPaise: { type: Number, default: 0, min: 0 },
  supplierCashPaymentsPaise: { type: Number, default: 0, min: 0 },
  procurementCashExpensesPaise: { type: Number, default: 0, min: 0 },
  cashTransfersReceivedPaise: { type: Number, default: 0, min: 0 },
  cashTransfersSentPaise: { type: Number, default: 0, min: 0 },
  otherCashReceiptsPaise: { type: Number, default: 0, min: 0 },
  otherCashPaymentsPaise: { type: Number, default: 0, min: 0 },
  financialAccountId: { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialAccount' },
  denominations: [{
    noteValuePaise: { type: Number, required: true, min: 1 },
    label: { type: String, trim: true },
    denominationPaise: { type: Number, min: 1 },
    denominationLabel: { type: String, trim: true },
    count: { type: Number, required: true, min: 0 },
    subtotalPaise: { type: Number, required: true, min: 0 },
    totalPaise: { type: Number, min: 0 },
  }],
  denominationsTotalPaise: { type: Number, default: 0, min: 0 },
  cashVarianceReason: { type: String, trim: true },
  snapshotData: { type: mongoose.Schema.Types.Mixed },
  snapshotLockedAt: { type: Date },
  adjustmentHistory: [{
    adjustedBy: { type: String },
    adjustedByName: { type: String, trim: true },
    adjustedAt: { type: Date, default: Date.now },
    reason: { type: String, trim: true },
    previousActualCashPaise: { type: Number },
    newActualCashPaise: { type: Number },
    previousVariancePaise: { type: Number },
    newVariancePaise: { type: Number },
    financialTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'FinancialTransaction' },
  }],
  dailyExpenses: [{
    category: { type: String, trim: true },
    description: { type: String, trim: true },
    amountPaise: { type: Number, min: 0 },
    paidFromCash: { type: Boolean, default: true },
    authorizedBy: { type: String, trim: true },
  }],
  expectedCashBalancePaise: { type: Number, default: 0 },
  actualCashBalancePaise: { type: Number, default: 0 },
  cashVariancePaise: { type: Number, default: 0 },
  status: { type: String, enum: ['pending', 'approved', 'rejected', 'reopened'], default: 'pending' },
  adjustmentApplied: { type: Boolean, default: false },
  adjustedAt: { type: Date },
  approvedBy: { type: String }, // owner admin id
  isApproved: { type: Boolean, default: false },
  isRejected: { type: Boolean, default: false },
  reopenHistory: [{
    reopenedBy: { type: String },
    reopenedAt: { type: Date },
    reason: { type: String },
  }],
  staffNotes: { type: String },
  ownerNotes: { type: String },
  submittedBy: { type: String }, // staff user id
  submittedByName: { type: String },
  idempotencyKey: { type: String, sparse: true, unique: true },
}, { timestamps: true });
DayCloseSchema.index({ date: 1 }, { unique: true });

// Canonical Farmer & Culture Financial Ledger Entry (integer paise source of truth).
const LedgerEntrySchema = new mongoose.Schema({
  tenantId: { type: String, default: 'shop', index: true },
  farmerId: { type: String, index: true }, // ShopFarmer._id
  cultureId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShopCulture', required: false, index: true },
  entryDate: { type: Date, default: Date.now },
  type: { type: String, enum: ['Purchase', 'Sale', 'Payment', 'Discount', 'Harvest', 'Adjustment', 'Return', 'ReturnReversal', 'OpeningBalance', 'CashAdvance', 'CashAdvanceReversal'], required: true },
  direction: { type: String, enum: ['DEBIT', 'CREDIT'], default: 'DEBIT' },
  amount: { type: Number, required: true, min: 0 },
  amountPaise: { type: Number, min: 0 },
  balanceAfter: { type: Number },
  balanceAfterPaise: { type: Number },
  referenceType: { type: String, enum: ['Invoice', 'Payment', 'SaleReturn', 'PurchaseOrder', 'HarvestSettlement', 'DiscountNote', 'Adjustment', 'FarmerCashAdvance', 'Other'] },
  referenceId: { type: mongoose.Schema.Types.ObjectId },
  relatedId: { type: mongoose.Schema.Types.ObjectId }, // backwards-compatible link
  reason: { type: String },
  notes: { type: String },
  idempotencyKey: { type: String, sparse: true, unique: true },
  createdBy: { type: String },
}, { timestamps: true });
LedgerEntrySchema.index({ farmerId: 1, entryDate: 1, createdAt: 1 });
LedgerEntrySchema.index({ cultureId: 1, entryDate: 1 });
LedgerEntrySchema.index({ relatedId: 1 });

// Culture schema linking AquaGrow mobile farmer, pond and crop (preserved untouched for Mobile/IoT).
const CultureSchema = new mongoose.Schema({
  farmerId: { type: String, required: true },
  pondId: { type: String, required: true },
  crop: { type: String, required: true },
  startDate: { type: Date, required: true },
  endDate: { type: Date },
  status: { type: String, enum: ['active', 'harvest_pending', 'closed'], default: 'active' },
}, { timestamps: true });

// Harvest schema – partial or final (extended cleanly for optional ShopCulture).
const HarvestSchema = new mongoose.Schema({
  cultureId: { type: mongoose.Schema.Types.ObjectId, ref: 'Culture', required: true },
  quantityKg: { type: Number, required: true },
  date: { type: Date, default: Date.now },
  isFinal: { type: Boolean, default: false },
  draftSettlement: { type: Boolean, default: true },
  notes: { type: String },
}, { timestamps: true });
HarvestSchema.index({ cultureId: 1, date: 1 });

// Discount note – owner‑only additional discounts.
const DiscountNoteSchema = new mongoose.Schema({
  cultureId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShopCulture', required: true },
  farmerId: { type: String, index: true },
  amount: { type: Number, required: true },
  amountPaise: { type: Number, min: 0 },
  type: { type: String, enum: ['percentage', 'fixed'], required: true },
  baseReference: { type: String }, // e.g., 'sellingRate' or 'totalDue'
  createdBy: { type: String, required: true },
  notes: { type: String },
}, { timestamps: true });
DiscountNoteSchema.index({ cultureId: 1, createdBy: 1 }, { unique: true, partialFilterExpression: { isFinal: true } });

// WhatsApp job for PDF delivery.
const WhatsAppJobSchema = new mongoose.Schema({
  farmerId: { type: String, required: true },
  pdfPath: { type: String, required: true },
  status: { type: String, enum: ['pending', 'sent', 'failed'], default: 'pending' },
  attempts: { type: Number, default: 0 },
  lastError: { type: String },
}, { timestamps: true });

// ERP Harvest Draft — Shop ERP staff manages two-stage harvest lifecycle; pondId is OPTIONAL.
const HarvestDraftSchema = new mongoose.Schema({
  tenantId: { type: String, default: 'shop', index: true },
  harvestReference: { type: String, unique: true, sparse: true, trim: true, uppercase: true }, // HARV-YYYYMMDD-XXXX
  operationalStatus: {
    type: String,
    enum: ['CREATED', 'IN_PROGRESS', 'SUBMITTED_FOR_REVIEW', 'CORRECTION_REQUIRED', 'APPROVED', 'CANCELLED'],
    index: true,
  },
  farmerType: {
    type: String,
    enum: ['SHOP_FARMER', 'OUTSIDE_FARMER'],
    default: 'SHOP_FARMER',
    index: true,
  },
  farmerId: { type: String, required: false, index: true }, // ShopFarmer._id (optional for Outside Farmers)
  farmerName: { type: String },
  externalFarmerId: { type: mongoose.Schema.Types.ObjectId, ref: 'ExternalHarvestCustomer', index: true },
  externalFarmerCode: { type: String, trim: true, uppercase: true },
  externalFarmerName: { type: String, trim: true },
  externalFarmerMobile: { type: String, trim: true },
  externalFarmerVillage: { type: String, trim: true },
  pondId: { type: String, required: false }, // Optional: pond-level tracking not mandatory in Shop ERP
  harvestLocation: { type: String, trim: true },
  species: { type: String, trim: true, default: 'Vannamei' },
  weightKg: { type: Number, default: 0, min: 0 },
  expectedWeightKg: { type: Number, min: 0 },
  expectedCountPerKg: { type: Number, min: 0 },
  actualWeightKg: { type: Number, min: 0 },
  countPerKg: { type: Number, min: 0 },
  confirmedRatePerKgPaise: { type: Number, min: 0 },
  confirmedRatePerKg: { type: Number, min: 0 },
  estimatedValuePaise: { type: Number, min: 0, default: 0 },
  grossValuePaise: { type: Number, min: 0, default: 0 },
  grossValue: { type: Number, min: 0, default: 0 },
  countLines: [CountLineDef],
  buyerAllocations: [BuyerAllocationDef],
  vehicleAllocations: [VehicleAllocationDef],
  rejectedWeightKg: { type: Number, default: 0, min: 0 },
  combinedBuyerObligationPaise: { type: Number, min: 0, default: 0 },
  combinedBuyerObligation: { type: Number, min: 0, default: 0 },
  kakatiyaEarningsPaise: { type: Number, min: 0, default: 0 },
  verifiedPaidToKakatiyaPaise: { type: Number, min: 0, default: 0 },
  verifiedPaidDirectToFarmerPaise: { type: Number, min: 0, default: 0 },
  verifiedCommissionPaidPaise: { type: Number, min: 0, default: 0 },
  verifiedRecoveryEarmarkedPaise: { type: Number, min: 0, default: 0 },
  verifiedTotalPaidPaise: { type: Number, min: 0, default: 0 },
  pendingVerificationPaise: { type: Number, min: 0, default: 0 },
  pendingKakatiyaReceivablePaise: { type: Number, min: 0, default: 0 },
  pendingDirectFarmerPaise: { type: Number, min: 0, default: 0 },
  buyerPaymentStatus: { type: String, enum: ['UNPAID', 'PARTIALLY_PAID', 'PAID'], default: 'UNPAID' },
  paymentDueDate: { type: Date },
  lastPaymentVerifiedAt: { type: Date },
  weightReconciliation: WeightReconciliationDef,
  vehicleDetails: {
    vehicleNumber: { type: String, trim: true, uppercase: true },
    driverName: { type: String, trim: true },
    driverPhone: { type: String, trim: true },
    transporterName: { type: String, trim: true },
    deliveryDestination: { type: String, trim: true },
    dispatchTime: { type: Date },
  },
  supportingDocuments: [SupportingDocDef],
  operationalExpenses: [OperationalExpenseDef],
  expenseBreakdown: ExpenseBreakdownDef,
  totalOperationalExpensesPaise: { type: Number, min: 0, default: 0 },
  date: { type: Date, default: Date.now },
  plannedHarvestDate: { type: Date },
  actualHarvestDate: { type: Date },
  startedAt: { type: Date },
  startedBy: { type: String },
  startedByName: { type: String, trim: true },
  completedAt: { type: Date },
  completedBy: { type: String },
  completedByName: { type: String, trim: true },
  completionNotes: { type: String, trim: true },
  submittedForReviewAt: { type: Date },
  contactPerson: { type: String, trim: true },
  contactPhone: { type: String, trim: true },
  assignedStaffId: { type: String, index: true },
  assignedStaffName: { type: String, trim: true },
  assignedStaffRole: { type: String, trim: true },
  assignmentHistory: [{
    fromStaffId: { type: String },
    fromStaffName: { type: String, trim: true },
    toStaffId: { type: String },
    toStaffName: { type: String, trim: true },
    reason: { type: String, trim: true },
    reassignedBy: { type: String },
    reassignedByName: { type: String, trim: true },
    timestamp: { type: Date, default: Date.now },
  }],
  notes: { type: String },
  status: { type: String, enum: ['draft', 'reviewed', 'settled', 'cancelled'], default: 'draft' },
  createdBy: { type: String },
  createdByName: { type: String, trim: true },
  submittedBy: { type: String },  // staff user id
  submittedByName: { type: String },
  lastSavedAt: { type: Date },
  lastSavedBy: { type: String },
  lastSavedByName: { type: String, trim: true },
  reviewedBy: { type: String },  // owner / manager user id
  reviewNotes: { type: String },
  correctionReason: { type: String, trim: true },
  correctionRequestedBy: { type: String },
  correctionRequestedByName: { type: String, trim: true },
  correctionRequestedAt: { type: Date },
  approvedBy: { type: String },
  approvedByName: { type: String, trim: true },
  approvedAt: { type: Date },
  approvalNotes: { type: String, trim: true },
  cancelledBy: { type: String },
  cancelledByName: { type: String, trim: true },
  cancelledAt: { type: Date },
  cancellationReason: { type: String, trim: true },
  statusHistory: [{
    fromStatus: { type: String },
    toStatus: { type: String, required: true },
    action: { type: String, required: true },
    actorId: { type: String, required: true },
    actorName: { type: String, trim: true },
    actorRole: { type: String, trim: true },
    reason: { type: String, trim: true },
    notes: { type: String, trim: true },
    timestamp: { type: Date, default: Date.now },
  }],
  cultureId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShopCulture', index: true }, // optional for legacy
  settlementType: { type: String, enum: ['partial', 'final'], default: 'partial' },
  harvestArrangementType: { type: String, enum: ['KAKATIYA_ARRANGED', 'FARMER_ARRANGED'] },
  buyerSource: { type: String, enum: ['registered_master', 'external_farmer_buyer', 'legacy_manual'] },
  buyerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Buyer', index: true },
  buyerCodeSnapshot: { type: String, trim: true, uppercase: true },
  buyerName: { type: String, trim: true },
  buyerPhone: { type: String, trim: true },
  buyerCompanyNameSnapshot: { type: String, trim: true },
  buyerLocationSnapshot: { type: String, trim: true },
  externalBuyerName: { type: String, trim: true },
  externalBuyerMobile: { type: String, trim: true },
  externalBuyerCompany: { type: String, trim: true },
  externalBuyerLocation: { type: String, trim: true },
  paymentArrangement: { type: String, enum: ['FULL_VIA_KAKATIYA', 'CREDIT_RECOVERY_ONLY', 'DIRECT_TO_FARMER'] },
  idempotencyKey: { type: String, sparse: true, unique: true },
  settlementId: { type: mongoose.Schema.Types.ObjectId, ref: 'HarvestSettlement', unique: true, sparse: true },
}, { timestamps: true });
HarvestDraftSchema.index({ farmerId: 1, date: -1 });
HarvestDraftSchema.index({ operationalStatus: 1, createdAt: -1 });
HarvestDraftSchema.index({ cultureId: 1, operationalStatus: 1 });
HarvestDraftSchema.index({ 'buyerAllocations.buyerId': 1 }, { sparse: true });

// Export new models
export const Product = mongoose.model('Product', ProductSchema);
export const Batch = mongoose.model('Batch', BatchSchema);
export const Receipt = mongoose.model('Receipt', ReceiptSchema);
export const Invoice = mongoose.model('Invoice', InvoiceSchema);
export const Payment = mongoose.model('Payment', PaymentSchema);
export const DayClose = mongoose.model('DayClose', DayCloseSchema);
export const LedgerEntry = mongoose.model('LedgerEntry', LedgerEntrySchema);
export const Culture = mongoose.model('Culture', CultureSchema);
export const Harvest = mongoose.model('Harvest', HarvestSchema);
export const HarvestDraft = mongoose.model('HarvestDraft', HarvestDraftSchema);
export const DiscountNote = mongoose.model('DiscountNote', DiscountNoteSchema);
export const WhatsAppJob = mongoose.model('WhatsAppJob', WhatsAppJobSchema);
