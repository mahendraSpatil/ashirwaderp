import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import request from 'supertest';
import { startDb, stopDb, clearDb, auth } from './setup.js';
import { AuditLog } from '../models/AuditLog.js';
import { Medicine, Batch } from '../models/Medicine.js';
import { StockMovement } from '../models/StockMovement.js';
import { Patient } from '../models/Patient.js';
import { PharmacyRevenue } from '../models/Finance.js';
import { verifyChain } from '../services/ledger.js';
import { DocumentFile } from '../models/DocumentFile.js';
import { migrateEmbeddedDocuments } from '../services/documents.js';

let app;
before(async () => { app = await startDb(); });
after(stopDb);
beforeEach(clearDb);

const DAY = 86400000;

async function seedStock() {
  const med = await Medicine.create({ medicineName: 'Labetalol 200mg', category: 'Antihypertensive', rate: 4, reorderLevel: 20 });
  const now = Date.now();
  await Batch.create([
    { medicine: med._id, batchId: 'LATE', quantity: 50, rate: 4, expiryDate: new Date(now + 300 * DAY) },
    { medicine: med._id, batchId: 'SOON', quantity: 20, rate: 4, expiryDate: new Date(now + 30 * DAY) },
    { medicine: med._id, batchId: 'EXPIRED', quantity: 99, rate: 4, expiryDate: new Date(now - DAY) },
  ]);
  return med;
}

// ---------- security ----------
test('data routes reject missing and invalid tokens', async () => {
  for (const path of ['/api/patients', '/api/prescriptions', '/api/inventory', '/api/audit', '/api/finance/revenue']) {
    assert.equal((await request(app).get(path)).status, 401, path);
  }
  assert.equal((await request(app).get('/api/patients').set('Authorization', 'Bearer abc.def.ghi')).status, 401);
  assert.equal((await request(app).get('/api/health')).status, 200);
});

test('roles are enforced', async () => {
  const rx = { patientId: 'p1', patientName: 'A', upid: 'U1', medicineName: 'X', dosage: '1 tab' };
  assert.equal((await request(app).post('/api/prescriptions').set(auth('nurse')).send(rx)).status, 403);
  assert.equal((await request(app).post('/api/prescriptions').set(auth('doctor')).send(rx)).status, 201);
  assert.equal((await request(app).get('/api/audit').set(auth('nurse'))).status, 403);
  assert.equal((await request(app).post('/api/inventory/add').set(auth('doctor')).send({})).status, 403);
});

test('admin sign-up needs the invite code; actor names come from the token', async () => {
  const base = { email: 'a@x.com', password: 'longpassword', fullName: 'Asha Admin', role: 'Admin' };
  assert.equal((await request(app).post('/api/auth/signup').send(base)).status, 403);
  const ok = await request(app).post('/api/auth/signup').send({ ...base, inviteCode: 'let-me-in' });
  assert.equal(ok.status, 201);
  const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${ok.body.token}`);
  assert.equal(me.body.user.role, 'admin');
  // a forged actor in the body is ignored
  await request(app).post('/api/audit').set('Authorization', `Bearer ${ok.body.token}`).send({ action: 'test', actor: 'Somebody Else', category: 'system' });
  const block = await AuditLog.findOne({ action: 'test' });
  assert.equal(block.actor, 'Asha Admin (Admin)');
});

// ---------- blockchain ledger ----------
test('clinical actions are written to the ledger and the chain verifies', async () => {
  const p = await request(app).post('/api/patients').set(auth('nurse')).send({ name: 'Kavya', age: 29, bp: '150/96' });
  assert.equal(p.status, 201);
  assert.equal(p.body.riskLevel, 'High');
  assert.ok(p.body.riskReasons[0].includes('150/96'));
  await request(app).put(`/api/patients/${p.body.upid}`).set(auth('nurse')).send({ bp: '118/76', weight: '61' });
  await request(app).post('/api/prescriptions').set(auth('doctor')).send({ patientId: p.body._id, patientName: 'Kavya', upid: p.body.upid, medicineName: 'Labetalol', dosage: '100mg BD' });

  const blocks = await AuditLog.find().sort({ blockNumber: 1 });
  assert.equal(blocks.length, 3);
  assert.equal(blocks[1].previousHash, blocks[0].hash);
  const v = await request(app).get('/api/audit/verify').set(auth('admin'));
  assert.equal(v.body.valid, true);
  assert.equal(v.body.totalBlocks, 3);
});

test('tampering with any block is detected', async () => {
  for (let i = 0; i < 4; i++) {
    await request(app).post('/api/audit').set(auth('nurse')).send({ action: `event ${i}`, category: 'system' });
  }
  assert.equal((await verifyChain()).valid, true);

  await AuditLog.updateOne({ blockNumber: 2 }, { $set: { action: 'edited quietly' } });
  let v = await verifyChain();
  assert.equal(v.valid, false);
  assert.equal(v.invalidBlock, 2);

  await AuditLog.updateOne({ blockNumber: 2 }, { $set: { action: 'event 1' } });
  assert.equal((await verifyChain()).valid, true);

  await AuditLog.updateOne({ blockNumber: 3 }, { $set: { 'data.source': 'forged' } });
  v = await verifyChain();
  assert.equal(v.invalidBlock, 3);
  assert.match(v.reason, /data was modified/);

  await AuditLog.updateOne({ blockNumber: 3 }, { $set: { 'data.source': 'client' } });
  await AuditLog.deleteOne({ blockNumber: 2 });
  v = await verifyChain();
  assert.equal(v.valid, false);
  assert.match(v.reason, /missing/);
});

test('legacy v1 blocks still verify', async () => {
  const prev = '0x' + '0'.repeat(64);
  const hash = '0x' + crypto.createHash('sha256').update(`old|someone|1|${prev}`).digest('hex');
  await AuditLog.create({ blockNumber: 1, action: 'old', actor: 'someone', category: 'system', hash, previousHash: prev });
  await request(app).post('/api/audit').set(auth('admin')).send({ action: 'new', category: 'system' });
  assert.equal((await verifyChain()).valid, true);
});

test('anchoring produces a Merkle root and per-block inclusion proofs', async () => {
  for (let i = 0; i < 5; i++) await request(app).post('/api/audit').set(auth('admin')).send({ action: `e${i}` });
  const a = await request(app).post('/api/audit/anchor').set(auth('admin'));
  assert.equal(a.status, 201);
  assert.equal(a.body.status, 'local');
  assert.equal(a.body.fromBlock, 1);
  assert.equal(a.body.toBlock, 5);
  assert.equal((await request(app).post('/api/audit/anchor').set(auth('admin'))).status, 400); // nothing new
  for (const n of [1, 3, 5]) {
    const p = await request(app).get(`/api/audit/proof/${n}`).set(auth('admin'));
    assert.equal(p.body.verified, true, `block ${n}`);
  }
  await request(app).post('/api/audit').set(auth('admin')).send({ action: 'after anchor' });
  const p6 = await request(app).get('/api/audit/proof/6').set(auth('admin'));
  assert.equal(p6.body.anchor, null);
  const second = await request(app).post('/api/audit/anchor').set(auth('admin'));
  assert.equal(second.body.fromBlock, 6);
});

// ---------- documents ----------
test('document hashes are recomputed by the server and can be re-verified', async () => {
  const p = await request(app).post('/api/patients').set(auth('nurse')).send({ name: 'Meera', age: 30 });
  const bytes = Buffer.from('ultrasound report v1');
  const url = 'data:application/pdf;base64,' + bytes.toString('base64');
  const sha = '0x' + crypto.createHash('sha256').update(bytes).digest('hex');

  const bad = await request(app).post(`/api/patients/${p.body.upid}/documents`).set(auth('nurse')).send({ name: 'scan.pdf', url, hash: '0x' + 'ab'.repeat(32) });
  assert.equal(bad.status, 422);

  const ok = await request(app).post(`/api/patients/${p.body.upid}/documents`).set(auth('nurse')).send({ name: 'scan.pdf', url, hash: sha });
  assert.equal(ok.status, 201);
  const doc = ok.body.documents[0];
  assert.equal(doc.hash, sha);
  assert.equal(doc.verified, true);

  let v = await request(app).get(`/api/patients/${p.body.upid}/documents/${doc._id}/verify`).set(auth('doctor'));
  assert.equal(v.body.verified, true);
  assert.ok(v.body.ledgerBlock >= 1);

  // the file is served on demand, byte for byte
  const file = await request(app).get(`/api/patients/${p.body.upid}/documents/${doc._id}/file`).set(auth('doctor')).buffer(true).parse((res, cb) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
  assert.equal(file.status, 200);
  assert.equal(file.headers['content-type'], 'application/pdf');
  assert.ok(Buffer.compare(file.body, bytes) === 0);

  await DocumentFile.updateOne({ _id: doc.fileId }, { $set: { data: Buffer.from('edited') } });
  v = await request(app).get(`/api/patients/${p.body.upid}/documents/${doc._id}/verify`).set(auth('doctor'));
  assert.equal(v.body.fileIntact, false);
  assert.equal(v.body.verified, false);
});

test('patient list never carries file contents', async () => {
  const p = await request(app).post('/api/patients').set(auth('nurse')).send({ name: 'Big Scan', age: 30 });
  const big = Buffer.alloc(2 * 1024 * 1024, 7); // 2 MB scan
  const sha = '0x' + crypto.createHash('sha256').update(big).digest('hex');
  await request(app).post(`/api/patients/${p.body.upid}/documents`).set(auth('nurse')).send({ name: 'scan.png', url: 'data:image/png;base64,' + big.toString('base64'), hash: sha });
  const list = await request(app).get('/api/patients').set(auth('doctor'));
  assert.equal(list.body[0].documents.length, 1);
  assert.equal(list.body[0].documents[0].url, undefined);
  assert.ok(JSON.stringify(list.body).length < 5000, 'list stays tiny');
  // compressed responses
  const gz = await request(app).get('/api/patients').set(auth('doctor')).set('Accept-Encoding', 'gzip');
  assert.ok(gz.status === 200);
});

test('legacy embedded files are migrated out of patient records', async () => {
  const bytes = Buffer.from('old scan');
  const legacy = await Patient.create({
    upid: 'MC-OLD-1', name: 'Old', age: 30, edd: new Date(),
    documents: [{ name: 'old.pdf', hash: '0x' + crypto.createHash('sha256').update(bytes).digest('hex'), url: 'data:application/pdf;base64,' + bytes.toString('base64') }],
  });
  assert.equal(await migrateEmbeddedDocuments({ log: () => {} }), 1);
  assert.equal(await migrateEmbeddedDocuments({ log: () => {} }), 0); // idempotent
  const after = await Patient.findById(legacy._id).lean();
  assert.equal(after.documents[0].url, '');
  assert.ok(after.documents[0].fileId);
  const v = await request(app).get(`/api/patients/MC-OLD-1/documents/${after.documents[0]._id}/verify`).set(auth('doctor'));
  assert.equal(v.body.fileIntact, true);
});

// ---------- FIFO dispensing & billing ----------
test('3-step lock dispenses FIFO, skips expired stock and creates the bill', async () => {
  await seedStock();
  const rx = await request(app).post('/api/prescriptions').set(auth('doctor')).send({ patientId: 'p', patientName: 'Kavya', upid: 'U9', medicineName: 'Labetalol 200mg', dosage: '200mg BD' });
  const id = rx.body._id;

  const s1 = await request(app).patch(`/api/prescriptions/${id}/advance`).set(auth('pharmacist')).send({});
  assert.equal(s1.body.status, 'Approved_Pending_Payment');

  const s2 = await request(app).patch(`/api/prescriptions/${id}/advance`).set(auth('pharmacist')).send({ dispenseQuantity: 30, paymentMethod: 'Cash' });
  assert.equal(s2.status, 200);
  assert.equal(s2.body.status, 'Paid_And_Dispensed');
  assert.deepEqual(s2.body.dispensedBatches.map((b) => [b.batchId, b.taken]), [['SOON', 20], ['LATE', 10]]);
  assert.equal(s2.body.billAmount, 120);
  assert.equal((await Batch.findOne({ batchId: 'EXPIRED' })).quantity, 99);
  assert.equal((await PharmacyRevenue.findOne({ billId: s2.body.billId })).amount, 120);
  assert.equal(await StockMovement.countDocuments({ type: 'dispense' }), 2);

  assert.equal((await request(app).patch(`/api/prescriptions/${id}/advance`).set(auth('pharmacist')).send({})).status, 409);
});

test('insufficient stock leaves stock and prescription untouched', async () => {
  await seedStock();
  const rx = await request(app).post('/api/prescriptions').set(auth('doctor')).send({ patientId: 'p', patientName: 'K', upid: 'U9', medicineName: 'Labetalol 200mg', dosage: 'x' });
  await request(app).patch(`/api/prescriptions/${rx.body._id}/advance`).set(auth('pharmacist')).send({});
  const r = await request(app).patch(`/api/prescriptions/${rx.body._id}/advance`).set(auth('pharmacist')).send({ dispenseQuantity: 500 });
  assert.equal(r.status, 409);
  assert.equal(r.body.available, 70);
  assert.equal((await Batch.findOne({ batchId: 'SOON' })).quantity, 20);
  assert.equal((await Batch.findOne({ batchId: 'LATE' })).quantity, 50);
});

test('concurrent dispenses never oversell', async () => {
  await seedStock(); // 70 usable units
  const results = await Promise.all(
    Array.from({ length: 6 }, () => request(app).post('/api/inventory/deduct').set(auth('pharmacist')).send({ medicineName: 'Labetalol 200mg', quantity: 15 }))
  );
  const ok = results.filter((r) => r.status === 200).length;
  const remaining = (await Batch.find({ batchId: { $in: ['SOON', 'LATE'] } })).reduce((s, b) => s + b.quantity, 0);
  assert.equal(ok, 4);
  assert.equal(remaining, 70 - ok * 15);
  assert.ok(remaining >= 0);
});

// ---------- AI forecast ----------
test('forecast learns from dispensing history and flags reorders and expiry risk', async () => {
  const med = await seedStock();
  await Medicine.updateOne({ _id: med._id }, { $set: { createdAt: new Date(Date.now() - 90 * DAY) } });
  // 10 weeks of rising demand: 10, 12, … 28 units/week
  const rows = [];
  for (let w = 10; w >= 1; w--) {
    rows.push({ medicine: med._id, medicineName: med.medicineName, type: 'dispense', quantity: -(10 + (10 - w) * 2), at: new Date(Date.now() - w * 7 * DAY + DAY) });
  }
  await StockMovement.insertMany(rows);

  const f = await request(app).get('/api/inventory/forecast').set(auth('pharmacist'));
  assert.equal(f.status, 200);
  const item = f.body.items.find((i) => i.medicine === 'Labetalol 200mg');
  assert.equal(item.method, 'holt-damped');
  assert.equal(item.currentStock, 70);
  assert.equal(item.expiredStock, 99);
  assert.ok(item.predictedDemand > 100, `predicted ${item.predictedDemand}`);
  assert.equal(item.needsReorder, true);
  assert.ok(item.reorderQty > 0);

  const admin = await request(app).get('/api/finance/forecast').set(auth('admin'));
  assert.equal(admin.body.length, 10);
  assert.ok(admin.body.slice(4).every((r) => r.projected && r.forecastedDemand >= 0));
});

test('revenue registries persist and feed the revenue chart', async () => {
  const c = await request(app).post('/api/finance/clinical-revenue').set(auth('admin')).send({ category: 'Consultation', amount: 800, paymentMethod: 'UPI' });
  assert.equal(c.status, 201);
  await request(app).post('/api/finance/pharmacy-revenue').set(auth('pharmacist')).send({ items: 'ORS (2)', amount: 60, paymentMethod: 'Cash' });
  const rev = await request(app).get('/api/finance/revenue').set(auth('admin'));
  const today = rev.body[rev.body.length - 1];
  assert.equal(today.consultationRevenue, 800);
  assert.equal(today.pharmacyRevenue, 60);
  assert.equal((await request(app).get('/api/finance/clinical-revenue').set(auth('pharmacist'))).status, 403);
});
