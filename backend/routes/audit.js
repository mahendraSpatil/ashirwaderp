import { Router } from 'express';
import { AuditLog } from '../models/AuditLog.js';
import { Anchor } from '../models/Anchor.js';
import { appendBlock, verifyChain, createAnchor, proofForBlock, CATEGORIES } from '../services/ledger.js';
import { chainConfig, verifyAnchorOnChain } from '../services/chain.js';
import { requireRole, actorOf } from '../middleware/auth.js';

const router = Router();

// GET /api/audit?limit=100 — newest blocks first (admin only)
router.get('/', requireRole('admin'), async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const entries = await AuditLog.find().sort({ blockNumber: -1 }).limit(limit).lean();
    res.json(entries);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/audit — record a UI-level event (e.g. a bill printed). The actor is taken from the
// signed-in user's token; clinical data changes are recorded by their own routes automatically.
router.post('/', async (req, res) => {
  try {
    const category = CATEGORIES.includes(req.body.category) ? req.body.category : 'system';
    if (!req.body.action) return res.status(400).json({ error: 'action is required' });
    const entry = await appendBlock({
      action: String(req.body.action).slice(0, 500),
      actor: actorOf(req),
      actorId: req.user.id,
      category,
      entityType: req.body.entityType,
      entityId: req.body.entityId,
      data: { source: 'client' },
    });
    res.status(201).json(entry);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// GET /api/audit/verify — recompute every hash and link in the chain
router.get('/verify', requireRole('admin'), async (_req, res) => {
  try {
    res.json(await verifyChain());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/audit/anchors — Merkle roots published so far
router.get('/anchors', requireRole('admin'), async (_req, res) => {
  try {
    const anchors = await Anchor.find().sort({ toBlock: -1 }).limit(50).lean();
    res.json({ chainEnabled: chainConfig().enabled, anchors });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/audit/anchor — Merkle-root all new blocks and publish on-chain (if configured)
router.post('/anchor', requireRole('admin'), async (req, res) => {
  try {
    const anchor = await createAnchor({ anchoredBy: actorOf(req) });
    res.status(201).json(anchor);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// GET /api/audit/anchors/:id/verify — re-read the anchor transaction from the public chain
router.get('/anchors/:id/verify', requireRole('admin'), async (req, res) => {
  try {
    const anchor = await Anchor.findById(req.params.id).lean();
    if (!anchor) return res.status(404).json({ error: 'Anchor not found' });
    res.json({ anchor, chain: await verifyAnchorOnChain(anchor) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/audit/proof/:blockNumber — Merkle inclusion proof for one block
router.get('/proof/:blockNumber', requireRole('admin'), async (req, res) => {
  try {
    const n = Number(req.params.blockNumber);
    if (!Number.isInteger(n) || n < 1) return res.status(400).json({ error: 'Invalid block number' });
    const result = await proofForBlock(n);
    if (!result) return res.status(404).json({ error: 'Block not found' });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
