import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { merkleRoot, merkleProof, verifyMerkleProof } from '../services/merkle.js';
import { fitForecast, holtDamped, simulateExpiry } from '../services/forecast.js';
import { assessRisk } from '../services/risk.js';
import { canonicalJson } from '../services/ledger.js';

const h = (s) => '0x' + crypto.createHash('sha256').update(String(s)).digest('hex');

test('Merkle proofs verify for every leaf, including odd-sized trees', () => {
  for (const n of [1, 2, 3, 5, 8, 13]) {
    const leaves = Array.from({ length: n }, (_, i) => h(i));
    const root = merkleRoot(leaves);
    leaves.forEach((leaf, i) => {
      assert.ok(verifyMerkleProof(leaf, merkleProof(leaves, i), root), `n=${n} i=${i}`);
    });
    if (n > 1) assert.ok(!verifyMerkleProof(h('forged'), merkleProof(leaves, 0), root));
  }
});

test('canonical JSON is independent of key order', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: [3, { y: 1, x: 2 }] } }), canonicalJson({ a: { c: [3, { x: 2, y: 1 }], d: 2 }, b: 1 }));
});

test('Holt forecast follows a rising trend and fits parameters', () => {
  const series = [10, 12, 14, 16, 18, 20, 22, 24];
  const fit = fitForecast(series, 4);
  assert.equal(fit.method, 'holt-damped');
  assert.ok(fit.forecast[0] > 24 && fit.forecast[0] < 28, `next week ${fit.forecast[0]}`);
  assert.ok(fit.forecast[3] > fit.forecast[0], 'trend continues');
  assert.ok(fit.rmse < 2);
});

test('short or empty histories fall back safely', () => {
  assert.deepEqual(fitForecast([], 3).forecast, [0, 0, 0]);
  assert.equal(fitForecast([0, 0, 0, 0, 0], 2).method, 'none');
  const avg = fitForecast([10, 20], 2);
  assert.equal(avg.method, 'average');
  assert.deepEqual(avg.forecast, [15, 15]);
  assert.ok(holtDamped([5, 5, 5, 5], 0.5, 0.1, 3).forecast.every((x) => Math.abs(x - 5) < 1e-9));
});

test('FIFO expiry simulation finds stock that will expire unused', () => {
  const now = new Date('2026-01-01T00:00:00Z');
  const day = 86400000;
  const batches = [
    { batchId: 'A', quantity: 100, expiryDate: new Date(now.getTime() + 10 * day) }, // 10/day × 10 days = 100 → all used
    { batchId: 'B', quantity: 100, expiryDate: new Date(now.getTime() + 15 * day) }, // only 5 days left for B → 50 wasted
    { batchId: 'C', quantity: 100, expiryDate: new Date(now.getTime() + 365 * day) },
  ];
  const r = simulateExpiry(batches, 10, now);
  assert.equal(r.quantity, 50);
  assert.deepEqual(r.batches.map((b) => b.batchId), ['B']);
});

test('risk engine escalates with reasons and respects the nurse floor', () => {
  assert.equal(assessRisk({ bp: '120/80', age: 26 }).level, 'Low');
  const htn = assessRisk({ bp: '150/95', age: 26 });
  assert.equal(htn.level, 'High');
  assert.match(htn.reasons[0], /150\/95/);
  assert.equal(assessRisk({ bp: '170/115' }).rules[0], 'severe-hypertension');
  assert.equal(assessRisk({ bp: '118/76', fetalHeartRate: '172' }).level, 'Medium');
  assert.equal(assessRisk({ bp: '118/76', age: 37 }).level, 'Medium');
  assert.equal(assessRisk({ bp: '118/76' }, 'High').level, 'High');
  assert.equal(assessRisk({ bp: '--/--', fetalHeartRate: '--' }).reasons.length, 0);
});

test('CORS allows the configured site and its preview builds, nothing else', async () => {
  process.env.FRONTEND_URL = 'https://ashirwad-erp.pages.dev';
  const { createApp } = await import('../app.js');
  const { default: request } = await import('supertest');
  const app = createApp();
  const pre = (origin) => request(app).options('/api/health').set('Origin', origin).set('Access-Control-Request-Method', 'GET');
  assert.equal((await pre('https://ashirwad-erp.pages.dev')).headers['access-control-allow-origin'], 'https://ashirwad-erp.pages.dev');
  assert.equal((await pre('https://3f2a1b.ashirwad-erp.pages.dev')).headers['access-control-allow-origin'], 'https://3f2a1b.ashirwad-erp.pages.dev');
  assert.equal((await pre('https://evil-ashirwad-erp.pages.dev')).headers['access-control-allow-origin'], undefined);
  assert.equal((await pre('https://example.com')).headers['access-control-allow-origin'], undefined);
  delete process.env.FRONTEND_URL;
});
