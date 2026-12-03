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
const phone = requireEnv('SEED_ADMIN_PHONE');
const password = requireEnv('SEED_ADMIN_PASSWORD');
const name = process.env.SEED_ADMIN_NAME?.trim() || 'Super Admin';
const email = process.env.SEED_ADMIN_EMAIL?.trim() || 'superadmin@aquagrow.app';

async function run() {
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db();
  console.log(`Connected to MongoDB database: ${db.databaseName}`);

  const inUsers = await db.collection('users').findOne({ phoneNumber: phone });
  const inAdminUsers = await db.collection('adminusers').findOne({ phoneNumber: phone });

  if (inUsers && inUsers.role !== 'admin') {
    await db.collection('users').updateOne(
      { phoneNumber: phone },
      { $set: { role: 'admin' } }
    );
    console.log('Updated existing legacy user role to admin.');
  }

  if (!inAdminUsers) {
    const hash = await bcrypt.hash(password, 12);
    const result = await db.collection('adminusers').insertOne({
      name,
      phoneNumber: phone,
      email,
      password: hash,
      role: 'super_admin',
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    console.log(`Created super_admin in adminusers: _id=${result.insertedId}`);
  } else {
    console.log('adminusers entry already exists - skipping insert.');
  }

  await client.close();
}

run().catch((e) => {
  console.error('Seed error:', e.message);
  process.exit(1);
});
