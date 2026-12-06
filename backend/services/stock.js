import { Medicine, Batch } from '../models/Medicine.js';
import { StockMovement } from '../models/StockMovement.js';
import { invalidateForecastCache } from './forecast.js';

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export async function findMedicineByName(name) {
  const clean = String(name || '').trim();
  if (!clean) return null;
  // One query for names starting with the text; prefer the exact (case-insensitive) match,
  // so "Labetalol" still finds "Labetalol 200mg".
  const candidates = await Medicine.find({ medicineName: new RegExp(`^${escapeRegex(clean)}`, 'i') })
    .sort({ medicineName: 1 })
    .limit(10);
  return candidates.find((m) => m.medicineName.toLowerCase() === clean.toLowerCase()) || candidates[0] || null;
}

export class StockError extends Error {
  constructor(message, status = 400, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

/**
 * FIFO (first-expiry-first-out) deduction.
 *  1. Checks total non-expired stock first, so a short order never leaves a half-deducted state.
 *  2. Takes from the batch that expires soonest, then the next, until the quantity is met.
 *  3. Each batch update is conditional ($gte guard), so two pharmacists dispensing at the same
 *     moment cannot push a batch below zero; if a race is lost, completed steps are rolled back.
 * Returns the per-batch breakdown and writes one StockMovement row per batch.
 */
export async function deductFifo({ medicineName, quantity, prescriptionId, by, deferMovements = false }) {
  const qty = Math.floor(Number(quantity));
  if (!Number.isFinite(qty) || qty <= 0) throw new StockError('Quantity must be a positive number');

  const now = new Date();
  const clean = String(medicineName || '').trim();
  if (!clean) throw new StockError('Medicine name is required');

  // First attempt: the medicine and its usable batches in a single query (one round trip).
  const [candidates] = await Promise.all([
    Medicine.aggregate([
      { $match: { medicineName: new RegExp(`^${escapeRegex(clean)}`, 'i') } },
      { $sort: { medicineName: 1 } },
      { $limit: 10 },
      {
        $lookup: {
          from: Batch.collection.name,
          let: { med: '$_id' },
          pipeline: [
            { $match: { $expr: { $eq: ['$medicine', '$$med'] }, quantity: { $gt: 0 }, expiryDate: { $gt: now } } },
            { $sort: { expiryDate: 1 } },
          ],
          as: 'usableBatches',
        },
      },
    ]),
  ]);
  const medicine =
    candidates.find((m) => m.medicineName.toLowerCase() === clean.toLowerCase()) || candidates[0] || null;
  if (!medicine) throw new StockError(`Medicine "${medicineName}" not found in inventory`, 404);

  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 5 + Math.random() * 25 * attempt));
    const batches =
      attempt === 0
        ? medicine.usableBatches
        : await Batch.find({ medicine: medicine._id, quantity: { $gt: 0 }, expiryDate: { $gt: now } })
            .sort({ expiryDate: 1 })
            .lean();
    const available = batches.reduce((s, b) => s + b.quantity, 0);
    if (available < qty) {
      throw new StockError(`Insufficient stock of ${medicine.medicineName}: ${available} available, ${qty} needed`, 409, {
        available,
        shortfall: qty - available,
      });
    }

    // Work out the FIFO plan first, then apply every batch update at the same time
    // (one round trip instead of one per batch).
    const plan = [];
    let remaining = qty;
    for (const b of batches) {
      if (remaining <= 0) break;
      const take = Math.min(b.quantity, remaining);
      plan.push({ batch: b, take });
      remaining -= take;
    }
    const results = await Promise.all(
      plan.map((p) =>
        Batch.updateOne({ _id: p.batch._id, quantity: { $gte: p.take } }, { $inc: { quantity: -p.take } })
      )
    );
    const taken = plan.filter((_, i) => results[i].modifiedCount === 1);
    const lostRace = taken.length !== plan.length;

    if (lostRace) {
      // Undo this attempt and try again with fresh batch quantities.
      await Promise.all(taken.map((t) => Batch.updateOne({ _id: t.batch._id }, { $inc: { quantity: t.take } })));
      continue;
    }

    const movements = taken.map((t) => ({
      medicine: medicine._id,
      medicineName: medicine.medicineName,
      batch: t.batch._id,
      batchId: t.batch.batchId,
      type: 'dispense',
      quantity: -t.take,
      prescription: prescriptionId,
      at: now,
      by,
    }));
    // The caller may write the movement log together with its own writes (one round trip).
    if (!deferMovements) {
      await StockMovement.insertMany(movements);
      invalidateForecastCache();
    }
    return {
      medicine: medicine.medicineName,
      quantityDeducted: qty,
      unitRate: medicine.rate || 0,
      movements: deferMovements ? movements : undefined,
      batches: taken.map((t) => ({
        batchId: t.batch.batchId,
        taken: t.take,
        expiryDate: t.batch.expiryDate,
        rate: t.batch.rate || medicine.rate || 0,
      })),
    };
  }
  throw new StockError('Stock changed while dispensing — please try again', 409);
}

export async function recordMovement(doc) {
  try {
    await StockMovement.create(doc);
    invalidateForecastCache();
  } catch (err) {
    console.error('[stock] failed to record movement:', err.message);
  }
}
