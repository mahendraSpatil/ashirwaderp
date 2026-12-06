import crypto from 'crypto';
import { AuditLog } from '../models/AuditLog.js';
import { Anchor } from '../models/Anchor.js';
import { merkleRoot, merkleProof, verifyMerkleProof } from './merkle.js';
import { anchorOnChain, chainConfig } from './chain.js';

export const GENESIS_HASH = '0x' + '0'.repeat(64);
export const CATEGORIES = ['imaging', 'prescription', 'triage', 'system', 'payment', 'inventory'];

const sha256 = (s) => '0x' + crypto.createHash('sha256').update(s).digest('hex');

/** Deterministic JSON: object keys sorted at every level, so the same data always hashes the same. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  return (
    '{' +
    Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k]))
      .join(',') +
    '}'
  );
}

export function computeBlockHash(block) {
  if ((block.version ?? 1) < 2) {
    // Legacy format written by the original POST /api/audit route.
    return sha256(`${block.action}|${block.actor}|${block.blockNumber}|${block.previousHash}`);
  }
  return sha256(
    [
      block.blockNumber,
      new Date(block.timestamp).toISOString(),
      block.action,
      block.actor,
      block.category,
      block.dataHash,
      block.previousHash,
    ].join('|')
  );
}

// The chain head (last block number + hash) is kept in memory so an append costs one database
// round trip instead of two. Appends from this server run one at a time through a queue; if another
// process wrote a block meanwhile, the unique index rejects ours and the head is re-read.
let head = null; // { blockNumber, hash } | null when unknown
let queue = Promise.resolve();

export function resetLedgerHead() {
  head = null;
}

async function readHead() {
  const last = await AuditLog.findOne().sort({ blockNumber: -1 }).select('blockNumber hash').lean();
  return last ? { blockNumber: last.blockNumber, hash: last.hash } : { blockNumber: 0, hash: GENESIS_HASH };
}

/**
 * Append a block to the ledger. The unique index on blockNumber guarantees the chain can never fork.
 */
export function appendBlock(event) {
  const run = queue.then(() => appendNow(event));
  queue = run.catch(() => {}); // keep the queue going after a failure
  return run;
}

async function appendNow({ action, actor, actorId, category = 'system', entityType, entityId, data = {} }) {
  if (!action || !actor) throw new Error('action and actor are required');
  if (!CATEGORIES.includes(category)) throw new Error(`Invalid category: ${category}`);
  const cleanData = JSON.parse(JSON.stringify(data ?? {}));
  const dataHash = sha256(canonicalJson(cleanData));

  for (let attempt = 0; attempt < 8; attempt++) {
    if (!head) head = await readHead();
    const block = {
      version: 2,
      blockNumber: head.blockNumber + 1,
      timestamp: new Date(),
      action: String(action),
      actor: String(actor),
      actorId: actorId ? String(actorId) : undefined,
      category,
      entityType,
      entityId: entityId ? String(entityId) : undefined,
      data: cleanData,
      dataHash,
      previousHash: head.hash,
    };
    block.hash = computeBlockHash(block);
    try {
      const saved = await AuditLog.create(block);
      head = { blockNumber: saved.blockNumber, hash: saved.hash };
      return saved;
    } catch (err) {
      head = null; // someone else moved the chain (or the write failed) — re-read before retrying
      if (err?.code === 11000) continue;
      throw err;
    }
  }
  throw new Error('Could not append ledger block after several attempts');
}

/**
 * Walk the whole chain and recompute every hash.
 * Detects edited blocks (hash mismatch), deleted/inserted blocks (numbering gap or broken link)
 * and edited payloads (dataHash mismatch).
 */
export async function verifyChain() {
  let expectedNumber = 1;
  let previousHash = GENESIS_HASH;
  let total = 0;
  const cursor = AuditLog.find().sort({ blockNumber: 1 }).lean().cursor();
  for await (const block of cursor) {
    total++;
    const fail = (reason) => ({ valid: false, totalBlocks: total, invalidBlock: block.blockNumber, reason });
    if (block.blockNumber !== expectedNumber) return fail(`Expected block #${expectedNumber}, found #${block.blockNumber} (a block is missing)`);
    if (block.previousHash !== previousHash) return fail('previousHash does not match the hash of the block before it');
    if ((block.version ?? 1) >= 2 && block.dataHash !== sha256(canonicalJson(block.data ?? {}))) {
      return fail('Block data was modified after it was written');
    }
    if (computeBlockHash(block) !== block.hash) return fail('Block contents do not match its hash');
    previousHash = block.hash;
    expectedNumber++;
  }
  const lastAnchor = await Anchor.findOne().sort({ toBlock: -1 }).lean();
  return {
    valid: true,
    totalBlocks: total,
    headHash: previousHash,
    lastAnchor: lastAnchor || null,
    checkedAt: new Date().toISOString(),
  };
}

async function hashesInRange(fromBlock, toBlock) {
  const blocks = await AuditLog.find({ blockNumber: { $gte: fromBlock, $lte: toBlock } })
    .sort({ blockNumber: 1 })
    .select('blockNumber hash')
    .lean();
  return blocks.map((b) => b.hash);
}

/**
 * Compute the Merkle root of every block not yet covered by an anchor, store it, and — if
 * CHAIN_RPC_URL and CHAIN_PRIVATE_KEY are configured — publish it in a public blockchain transaction.
 */
export async function createAnchor({ anchoredBy } = {}) {
  const verification = await verifyChain();
  if (!verification.valid) {
    const err = new Error(`Refusing to anchor: ledger verification failed at block #${verification.invalidBlock}`);
    err.status = 409;
    throw err;
  }
  const lastAnchor = await Anchor.findOne().sort({ toBlock: -1 }).lean();
  const fromBlock = lastAnchor ? lastAnchor.toBlock + 1 : 1;
  const toBlock = verification.totalBlocks;
  if (toBlock < fromBlock) {
    const err = new Error('No new ledger blocks to anchor since the last anchor');
    err.status = 400;
    throw err;
  }
  const leaves = await hashesInRange(fromBlock, toBlock);
  const root = merkleRoot(leaves);

  let chain = { status: 'local' };
  if (chainConfig().enabled) {
    chain = { status: 'anchored', ...(await anchorOnChain(root, { fromBlock, toBlock })) };
  }

  return Anchor.create({
    fromBlock,
    toBlock,
    leafCount: leaves.length,
    merkleRoot: root,
    anchoredBy,
    ...chain,
  });
}

/** Merkle inclusion proof that a single block is covered by an anchor. */
export async function proofForBlock(blockNumber) {
  const block = await AuditLog.findOne({ blockNumber }).lean();
  if (!block) return null;
  const anchor = await Anchor.findOne({ fromBlock: { $lte: blockNumber }, toBlock: { $gte: blockNumber } }).lean();
  if (!anchor) return { block, anchor: null, proof: null, verified: false, note: 'This block has not been anchored yet' };
  const leaves = await hashesInRange(anchor.fromBlock, anchor.toBlock);
  const proof = merkleProof(leaves, blockNumber - anchor.fromBlock);
  const recomputedRoot = merkleRoot(leaves);
  return {
    block,
    anchor,
    proof,
    verified: recomputedRoot === anchor.merkleRoot && verifyMerkleProof(block.hash, proof, anchor.merkleRoot),
  };
}
