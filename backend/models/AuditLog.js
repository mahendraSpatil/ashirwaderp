import mongoose from 'mongoose';

/**
 * One block of the hash-chained audit ledger.
 *
 * v2 hash = SHA-256( blockNumber | timestamp | action | actor | category | dataHash | previousHash )
 * v1 (legacy) hash = SHA-256( action | actor | blockNumber | previousHash )
 *
 * Every block stores the hash of the block before it, so editing or deleting any block
 * breaks every later link. See services/ledger.js.
 */
const auditSchema = new mongoose.Schema(
  {
    blockNumber: { type: Number, required: true, unique: true, index: true },
    timestamp: { type: Date },
    action: { type: String, required: true },
    actor: { type: String, required: true },
    actorId: { type: String },
    category: {
      type: String,
      enum: ['imaging', 'prescription', 'triage', 'system', 'payment', 'inventory'],
      required: true,
    },
    entityType: { type: String },
    entityId: { type: String },
    data: { type: mongoose.Schema.Types.Mixed },
    dataHash: { type: String },
    hash: { type: String, required: true, unique: true, index: true },
    previousHash: {
      type: String,
      default: '0x0000000000000000000000000000000000000000000000000000000000000000',
    },
    version: { type: Number, default: 1 },
  },
  { timestamps: true }
);

export const AuditLog = mongoose.model('AuditLog', auditSchema);
