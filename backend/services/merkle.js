import crypto from 'crypto';

/**
 * Binary Merkle tree over 32-byte hex hashes (with or without a 0x prefix).
 * Parent = SHA-256(left || right). When a level has an odd number of nodes the last node is
 * paired with itself (the Bitcoin convention).
 */

const strip = (h) => String(h).replace(/^0x/, '').toLowerCase();
const parent = (a, b) =>
  crypto.createHash('sha256').update(Buffer.concat([Buffer.from(a, 'hex'), Buffer.from(b, 'hex')])).digest('hex');

export function merkleRoot(leaves) {
  if (!leaves.length) throw new Error('Cannot build a Merkle tree with no leaves');
  let level = leaves.map(strip);
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(parent(level[i], level[i + 1] ?? level[i]));
    }
    level = next;
  }
  return '0x' + level[0];
}

/** Proof for leaves[index]: the sibling hashes from the leaf up to the root. */
export function merkleProof(leaves, index) {
  if (index < 0 || index >= leaves.length) throw new Error('Leaf index out of range');
  const proof = [];
  let level = leaves.map(strip);
  let i = index;
  while (level.length > 1) {
    const isRight = i % 2 === 1;
    const siblingIndex = isRight ? i - 1 : i + 1;
    const sibling = level[siblingIndex] ?? level[i];
    proof.push({ position: isRight ? 'left' : 'right', hash: '0x' + sibling });
    const next = [];
    for (let j = 0; j < level.length; j += 2) next.push(parent(level[j], level[j + 1] ?? level[j]));
    level = next;
    i = Math.floor(i / 2);
  }
  return proof;
}

export function verifyMerkleProof(leaf, proof, root) {
  let acc = strip(leaf);
  for (const step of proof) {
    acc = step.position === 'left' ? parent(strip(step.hash), acc) : parent(acc, strip(step.hash));
  }
  return '0x' + acc === '0x' + strip(root);
}
