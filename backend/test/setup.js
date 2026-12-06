// Shared test harness: in-memory MongoDB + the Express app + signed tokens per role.
process.env.JWT_SECRET = 'test-secret';
process.env.ADMIN_INVITE_CODE = 'let-me-in';
delete process.env.CHAIN_RPC_URL;
delete process.env.CHAIN_PRIVATE_KEY;

import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { signToken } from '../utils/auth.js';

let mongod;

export async function startDb() {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  const { createApp } = await import('../app.js');
  return createApp();
}

export async function stopDb() {
  await mongoose.disconnect();
  await mongod?.stop();
}

export async function clearDb() {
  (await import('../services/forecast.js')).invalidateForecastCache();
  (await import('../services/ledger.js')).resetLedgerHead();
  const collections = await mongoose.connection.db.collections();
  for (const c of collections) await c.deleteMany({});
}

const ids = {
  doctor: '64b000000000000000000001',
  nurse: '64b000000000000000000002',
  pharmacist: '64b000000000000000000003',
  admin: '64b000000000000000000004',
};
const names = { doctor: 'Dr. Test', nurse: 'Nurse Test', pharmacist: 'Pharma Test', admin: 'Admin Test' };

export const auth = (role) => ({ Authorization: `Bearer ${signToken({ userId: ids[role], role, name: names[role] })}` });
