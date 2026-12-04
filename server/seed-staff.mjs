/**
 * seed-staff.mjs
 * Seeds 'staffusers' with initial owner/staff accounts using environment variables only.
 * Required env vars:
 *   MONGODB_URI, SEED_OWNER_PASSWORD, SEED_STAFF_PASSWORD
 * Optional env vars:
 *   SEED_OWNER_EMAIL, SEED_STOCK_EMAIL, SEED_BILLING_EMAIL
 */
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';

const { MongoClient } = mongoose.mongo;

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

const uri = requireEnv('MONGODB_URI');
const ownerPassword = requireEnv('SEED_OWNER_PASSWORD');
const staffPassword = requireEnv('SEED_STAFF_PASSWORD');

const accounts = [
  {
    name: 'Shop Owner',
    email: process.env.SEED_OWNER_EMAIL?.trim() || 'owner@aquagrow.app',
    password: ownerPassword,
    role: 'owner',
  },
  {
    name: 'Stock Staff',
    email: process.env.SEED_STOCK_EMAIL?.trim() || 'stock@aquagrow.app',
    password: staffPassword,
    role: 'stock_staff',
  },
  {
    name: 'Billing Staff',
    email: process.env.SEED_BILLING_EMAIL?.trim() || 'billing@aquagrow.app',
    password: staffPassword,
    role: 'billing_staff',
  },
];

async function run() {
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db();
  const col = db.collection('staffusers');
  console.log(`Connected to MongoDB database: ${db.databaseName}`);

  for (const acc of accounts) {
    const existing = await col.findOne({ email: acc.email });
    if (existing) {
      console.log(`Already exists (${acc.role}) - skipping`);
      continue;
    }
    const hash = await bcrypt.hash(acc.password, 12);
    await col.insertOne({
      name: acc.name,
      email: acc.email,
      password: hash,
      role: acc.role,
      active: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    console.log(`Created account with role=${acc.role}`);
  }

  await client.close();
  console.log('Done.');
}

run().catch((e) => {
  console.error('Seed error:', e.message);
  process.exit(1);
});
