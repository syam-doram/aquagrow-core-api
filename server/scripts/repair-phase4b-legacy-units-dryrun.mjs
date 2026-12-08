/**
 * Phase 4B UAT — Non-Destructive Dry-Run & Guarded Unit Repair Script
 *
 * Inspects legacy malformed `Product.baseStockUnit` ("1", "2", "5", ...) and
 * historical `StockMovement.unit` ("1", "2", "3", "4", "5", "10", ...) against
 * `aquagrow_staging`.
 *
 * Default mode is strict DRY-RUN (zero DB writes).
 * Applying changes requires explicit flags:
 *   node --import ./dns_preload.mjs scripts/repair-phase4b-legacy-units-dryrun.mjs --apply --confirm-aquagrow-staging
 */
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const APPLY_MODE = process.argv.includes('--apply');
const CONFIRMED_STAGING = process.argv.includes('--confirm-aquagrow-staging');

const VALID_UNIT_MAP = {
  kg: 'kg', kgs: 'kg',
  g: 'g', gram: 'g', grams: 'g',
  l: 'L', ltr: 'L', litre: 'L', litres: 'L', liter: 'L', liters: 'L',
  ml: 'ml',
  pcs: 'pcs', pc: 'pcs', piece: 'Piece', pieces: 'Piece',
  bag: 'Bag', bags: 'Bag',
  bottle: 'Bottle', bottles: 'Bottle',
  packet: 'Packet', packets: 'Packet', pkt: 'Packet',
  box: 'Box', boxes: 'Box',
  can: 'Can', cans: 'Can',
  unit: 'Piece', units: 'Piece',
};

function canonicalizeUnit(raw) {
  const clean = String(raw || '').trim();
  if (!clean || /^\d+(\.\d+)?$/.test(clean)) return null;
  return VALID_UNIT_MAP[clean.toLowerCase()] || null;
}

async function main() {
  const uri = process.env.MONGODB_URI || '';
  if (!uri.includes('aquagrow_staging')) {
    console.error('SAFETY ABORT: MONGODB_URI does not point to aquagrow_staging.');
    process.exit(1);
  }
  if (!uri.includes('aquagrow_staging_user')) {
    console.error('SAFETY ABORT: MONGODB_URI does not authenticate as aquagrow_staging_user.');
    process.exit(1);
  }
  if (APPLY_MODE && !CONFIRMED_STAGING) {
    console.error('SAFETY ABORT: --apply requires explicit --confirm-aquagrow-staging flag.');
    process.exit(1);
  }

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000 });
  const db = mongoose.connection.db;
  const dbName = db.databaseName;
  if (dbName !== 'aquagrow_staging') {
    console.error(`SAFETY ABORT: Connected DB "${dbName}" is not aquagrow_staging.`);
    await mongoose.disconnect();
    process.exit(1);
  }

  const products = await db.collection('products').find({}).sort({ code: 1 }).toArray();
  const batches = await db.collection('batches').find({}).toArray();
  const movements = await db.collection('stockmovements').find({}).sort({ createdAt: 1 }).toArray();

  const prodById = new Map(products.map((p) => [String(p._id), p]));
  const productPatches = [];

  for (const p of products) {
    const baseValid = canonicalizeUnit(p.baseStockUnit);
    const unitValid = canonicalizeUnit(p.unit);
    if (!baseValid) {
      const targetUnit = unitValid || 'kg';
      productPatches.push({
        _id: String(p._id),
        code: p.code,
        name: p.name,
        packageType: p.packageType,
        packSize: p.packSize,
        stockQuantity: p.stockQuantity,
        before: { baseStockUnit: p.baseStockUnit, unit: p.unit },
        after: { baseStockUnit: targetUnit, unit: unitValid || p.unit || targetUnit },
      });
    }
  }

  const movementPatches = [];
  for (const m of movements) {
    const unitValid = canonicalizeUnit(m.unit);
    if (!unitValid) {
      const prod = prodById.get(String(m.productId));
      const prodUnitValid = prod ? canonicalizeUnit(prod.baseStockUnit) || canonicalizeUnit(prod.unit) : null;
      const targetUnit = prodUnitValid || 'kg';
      movementPatches.push({
        _id: String(m._id),
        productId: String(m.productId),
        productCode: prod?.code || '?',
        productName: prod?.name || '?',
        type: m.type,
        reason: m.reason,
        quantity: m.quantity,
        before: { unit: m.unit },
        after: { unit: targetUnit },
      });
    }
  }

  const missingCostBatches = batches
    .filter((b) => Number(b.landedCostPaise ?? b.unitCostPaise ?? b.purchaseRatePaise ?? 0) <= 0)
    .map((b) => {
      const prod = prodById.get(String(b.productId));
      return {
        _id: String(b._id),
        batchNumber: b.batchNumber,
        productCode: prod?.code || '?',
        productName: prod?.name || '?',
        status: b.status,
        receivedQuantity: b.receivedQuantity,
        availableQuantity: b.availableQuantity,
      };
    });

  console.log('=== PHASE 4B STAGING LEGACY UNIT AUDIT ===');
  console.log(`Database: ${dbName} | Mode: ${APPLY_MODE ? 'APPLY' : 'DRY-RUN (read-only)'}`);
  console.log(`Total products scanned: ${products.length} | Products needing baseStockUnit repair: ${productPatches.length}`);
  console.table(
    productPatches.map((x) => ({
      code: x.code,
      name: x.name,
      pack: `${x.packageType || ''} ${x.packSize || ''}${x.after.unit}`,
      stockQty: x.stockQuantity,
      beforeBase: x.before.baseStockUnit,
      afterBase: x.after.baseStockUnit,
    }))
  );

  console.log(`Total stockmovements scanned: ${movements.length} | Movements needing unit label repair: ${movementPatches.length}`);
  console.table(
    movementPatches.map((m) => ({
      code: m.productCode,
      reason: m.reason,
      qty: m.quantity,
      beforeUnit: m.before.unit,
      afterUnit: m.after.unit,
    }))
  );

  console.log(`Batches with missing/zero purchase cost (flagged only, never fabricated): ${missingCostBatches.length}`);
  console.table(missingCostBatches);

  if (APPLY_MODE && CONFIRMED_STAGING) {
    let pUpdated = 0;
    let mUpdated = 0;
    for (const p of productPatches) {
      await db.collection('products').updateOne(
        { _id: new mongoose.Types.ObjectId(p._id) },
        { $set: { baseStockUnit: p.after.baseStockUnit, unit: p.after.unit } }
      );
      pUpdated += 1;
    }
    for (const m of movementPatches) {
      await db.collection('stockmovements').updateOne(
        { _id: new mongoose.Types.ObjectId(m._id) },
        { $set: { unit: m.after.unit } }
      );
      mUpdated += 1;
    }
    console.log(`APPLIED cleanly: ${pUpdated} product(s) updated, ${mUpdated} stockmovement(s) updated.`);
  } else {
    console.log('DRY-RUN COMPLETE: Zero documents were modified.');
  }

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error('Repair script error:', err);
  process.exit(1);
});
