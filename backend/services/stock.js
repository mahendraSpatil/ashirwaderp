import { Medicine, Batch } from '../models/Medicine.js';
import { StockMovement } from '../models/StockMovement.js';
import { invalidateForecastCache } from './forecast.js';

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export async function findMedicineByName(name) {
  const clean = String(name || '').trim();
  if (!clean) return null;
  // Exact (case-insensitive) match first, then "starts with" for names like "Labetalol" vs "Labetalol 200mg".
  return (
    (await Medicine.findOne({ medicineName: new RegExp(`^${escapeRegex(clean)}$`, 'i') })) ||
    (await Medicine.findOne({ medicineName: new RegExp(`^${escapeRegex(clean)}`, 'i') }))
  );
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
export async function deductFifo({ medicineName, quantity, prescriptionId, by }) {
  const qty = Math.floor(Number(quantity));
  if (!Number.isFinite(qty) || qty <= 0) throw new StockError('Quantity must be a positive number');

  const medicine = await findMedicineByName(medicineName);
  if (!medicine) throw new StockError(`Medicine "${medicineName}" not found in inventory`, 404);

  const now = new Date();
  for (let attempt = 0; attempt < 3; attempt++) {
    const batches = await Batch.find({ medicine: medicine._id, quantity: { $gt: 0 }, expiryDate: { $gt: now } })
      .sort({ expiryDate: 1 })
      .lean();
    const available = batches.reduce((s, b) => s + b.quantity, 0);
    if (available < qty) {
      throw new StockError(`Insufficient stock of ${medicine.medicineName}: ${available} available, ${qty} needed`, 409, {
        available,
        shortfall: qty - available,
      });
    }

    const taken = [];
    let remaining = qty;
    let lostRace = false;
    for (const b of batches) {
      if (remaining <= 0) break;
      const take = Math.min(b.quantity, remaining);
      const updated = await Batch.findOneAndUpdate(
        { _id: b._id, quantity: { $gte: take } },
        { $inc: { quantity: -take } },
        { new: true }
      );
      if (!updated) {
        lostRace = true;
        break;
      }
      taken.push({ batch: b, take });
      remaining -= take;
    }

    if (lostRace) {
      // Undo this attempt and try again with fresh batch quantities.
      for (const t of taken) await Batch.updateOne({ _id: t.batch._id }, { $inc: { quantity: t.take } });
      continue;
    }

    await StockMovement.insertMany(
      taken.map((t) => ({
        medicine: medicine._id,
        medicineName: medicine.medicineName,
        batch: t.batch._id,
        batchId: t.batch.batchId,
        type: 'dispense',
        quantity: -t.take,
        prescription: prescriptionId,
        at: now,
        by,
      }))
    );
    invalidateForecastCache();
    return {
      medicine: medicine.medicineName,
      quantityDeducted: qty,
      unitRate: medicine.rate || 0,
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
