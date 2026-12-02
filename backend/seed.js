import mongoose from 'mongoose';
import dotenv from 'dotenv';
import { Revenue, Forecast } from './models/Finance.js';
dotenv.config();

import { User } from './models/User.js';
import { hashPassword } from './utils/auth.js';
import { Medicine, Batch } from './models/Medicine.js';
import { StockMovement } from './models/StockMovement.js';

const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/medichain';

const demoUsers = [
  { fullName: 'Dr. Ananya Iyer', email: 'doctor@medichain.com', role: 'Doctor' },
  { fullName: 'Priya Menon', email: 'nurse@medichain.com', role: 'Nurse' },
  { fullName: 'Karthik Rao', email: 'pharmacist@medichain.com', role: 'Pharmacist' },
  { fullName: 'Meera Krishnan', email: 'admin@medichain.com', role: 'Admin' },
];

// rate = ₹ per unit; weeklyUse = typical units dispensed per week (drives the demo dispensing history)
const demoMedicines = [
  { medicineName: 'Labetalol 200mg', category: 'Antihypertensive', unit: 'Tablet', rate: 4, reorderLevel: 60, weeklyUse: 45, trend: 1.5 },
  { medicineName: 'Oxytocin', category: 'Uterotonic', unit: 'Ampoule', rate: 18, reorderLevel: 20, weeklyUse: 12, trend: 0.4 },
  { medicineName: 'Folic Acid 5mg', category: 'Supplement', unit: 'Tablet', rate: 1, reorderLevel: 150, weeklyUse: 120, trend: 2 },
  { medicineName: 'Iron + Folic Acid', category: 'Supplement', unit: 'Tablet', rate: 2, reorderLevel: 150, weeklyUse: 140, trend: -1 },
  { medicineName: 'Calcium + Vitamin D3', category: 'Supplement', unit: 'Tablet', rate: 3, reorderLevel: 100, weeklyUse: 90, trend: 0.5 },
  { medicineName: 'Magnesium Sulphate 50%', category: 'Anticonvulsant', unit: 'Ampoule', rate: 25, reorderLevel: 10, weeklyUse: 4, trend: 0.1,
    // slow mover with a near-expiry batch, so the forecaster has expiry risk to flag
    nearExpiry: { quantity: 20, days: 21 } },
];

// Small deterministic PRNG so every seed run produces the same demo history.
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function getInitials(name) {
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }
  return name.slice(0, 2).toUpperCase();
}

async function seed() {
  console.log('Connecting to MongoDB…');
  await mongoose.connect(MONGODB_URI);
  console.log('Connected.\n');

  // --- SEED USERS ---
  console.log('Seeding Users...');
  for (const u of demoUsers) {
    const existing = await User.findOne({ email: u.email });
    if (existing) {
      console.log(`  ✓  ${u.email} already exists — skipping`);
      continue;
    }

    await User.create({
      fullName: u.fullName,
      email: u.email,
      passwordHash: hashPassword('medichain123'),
      role: u.role,
      avatarInitials: getInitials(u.fullName),
    });
    console.log(`  +  Created ${u.email} (${u.role})`);
  }

  // --- SEED INVENTORY + 12 WEEKS OF DISPENSING HISTORY (for the AI forecaster) ---
  console.log('\nClearing old inventory and seeding medicines, batches and dispensing history...');
  await Medicine.deleteMany({});
  await Batch.deleteMany({});
  await StockMovement.deleteMany({});

  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const rand = mulberry32(2026);
  for (const med of demoMedicines) {
    const { weeklyUse, trend, nearExpiry, ...profile } = med;
    const medicine = await Medicine.create(profile);
    await Medicine.updateOne({ _id: medicine._id }, { $set: { createdAt: new Date(now - 90 * DAY) } });

    const prefix = med.medicineName.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase();
    // Two batches: one expiring in ~5 weeks, one in ~14 months
    const batches = await Batch.create([
      { medicine: medicine._id, batchId: `${prefix}-A01`, quantity: nearExpiry?.quantity ?? Math.round(weeklyUse * 1.5), rate: med.rate, expiryDate: new Date(now + (nearExpiry?.days ?? 35) * DAY), supplier: 'MedPlus Distributors' },
      { medicine: medicine._id, batchId: `${prefix}-B02`, quantity: Math.round(weeklyUse * 2), rate: med.rate, expiryDate: new Date(now + 420 * DAY), supplier: 'Sun Pharma' },
    ]);

    const rows = [];
    for (let w = 12; w >= 1; w--) {
      const expected = Math.max(0, weeklyUse + trend * (12 - w) - trend * 6);
      // ~3 dispensing events per week with ±25% noise
      for (let k = 0; k < 3; k++) {
        const qty = Math.max(1, Math.round((expected / 3) * (0.75 + rand() * 0.5)));
        rows.push({
          medicine: medicine._id,
          medicineName: medicine.medicineName,
          batch: batches[0]._id,
          batchId: batches[0].batchId,
          type: 'dispense',
          quantity: -qty,
          at: new Date(now - w * 7 * DAY + (k * 2 + 1) * DAY),
          by: 'seed',
        });
      }
    }
    await StockMovement.insertMany(rows);
    console.log(`  +  ${med.medicineName}: 2 batches, ${rows.length} dispensing records`);
  }

  // --- SEED FINANCE & FORECAST DATA ---
  console.log('\nSeeding demo revenue chart data...');
  await Revenue.deleteMany({});
  await Forecast.deleteMany({});

  const sampleRevenue = [
    { day: 'Mon', clinicRevenue: 12500, pharmacyRevenue: 8400 },
    { day: 'Tue', clinicRevenue: 15200, pharmacyRevenue: 9100 },
    { day: 'Wed', clinicRevenue: 14800, pharmacyRevenue: 11200 },
    { day: 'Thu', clinicRevenue: 18500, pharmacyRevenue: 10500 },
    { day: 'Fri', clinicRevenue: 16900, pharmacyRevenue: 13400 },
    { day: 'Sat', clinicRevenue: 22400, pharmacyRevenue: 16800 },
    { day: 'Sun', clinicRevenue: 19800, pharmacyRevenue: 14200 },
  ];

  await Revenue.insertMany(sampleRevenue);
  console.log('  + Added demo revenue rows (shown until real registry entries exist)');

  console.log('\nDone. All demo users, inventory, and charts ready!');
  await mongoose.disconnect();
  process.exit(0);
}

seed().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});