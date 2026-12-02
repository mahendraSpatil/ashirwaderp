import mongoose from 'mongoose';

/**
 * A Merkle root covering a contiguous range of ledger blocks.
 * status 'anchored' = the root was written into a public blockchain transaction (txHash);
 * status 'local'    = recorded only in this database (no chain credentials configured).
 */
const anchorSchema = new mongoose.Schema(
  {
    fromBlock: { type: Number, required: true },
    toBlock: { type: Number, required: true, index: true },
    leafCount: { type: Number, required: true },
    merkleRoot: { type: String, required: true },
    status: { type: String, enum: ['anchored', 'local'], required: true },
    network: { type: String },
    chainId: { type: Number },
    txHash: { type: String },
    explorerUrl: { type: String },
    anchoredBy: { type: String },
  },
  { timestamps: true }
);

export const Anchor = mongoose.model('Anchor', anchorSchema);
