import { Router } from 'express';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { Prescription } from '../models/Prescription.js';
import { PharmacyRevenue } from '../models/Finance.js';
import { StockMovement } from '../models/StockMovement.js';
import { invalidateForecastCache } from '../services/forecast.js';
import { requireRole } from '../middleware/auth.js';
import { deductFifo, StockError } from '../services/stock.js';
import { logEvent } from '../services/events.js';

const router = Router();

// GET /api/prescriptions?status=Pending
router.get('/', async (req, res) => {
  try {
    const filter = {};
    if (req.query.status) filter.status = String(req.query.status);
    const prescriptions = await Prescription.find(filter).sort({ createdAt: -1 }).limit(500).lean();
    res.json(prescriptions);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/prescriptions — doctor sends an e-Rx to the pharmacy (always starts at Pending)
router.post('/', requireRole('doctor', 'admin'), async (req, res) => {
  try {
    const { patientId, patientName, upid, medicineName, dosage, instructions } = req.body;
    if (!patientId || !patientName || !upid || !medicineName || !dosage) {
      return res.status(400).json({ error: 'patientId, patientName, upid, medicineName and dosage are required' });
    }
    // Write the ledger block first so the prescription is created once, already carrying its
    // block hash (two database round trips instead of three).
    const _id = new mongoose.Types.ObjectId();
    const block = await logEvent(req, {
      action: `E-Rx sent to pharmacy — ${medicineName} (${dosage}) for ${patientName} (${upid})`,
      category: 'prescription',
      entityType: 'prescription',
      entityId: _id,
      data: { upid, medicineName, dosage, instructions: instructions || '' },
    });
    const rx = await Prescription.create({
      _id,
      patientId,
      patientName,
      upid,
      medicineName,
      dosage,
      instructions,
      status: 'Pending',
      prescribedBy: req.user.name,
      blockHash: block?.hash,
    });
    res.status(201).json(rx);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

async function findRx(id) {
  if (mongoose.isValidObjectId(id)) {
    const rx = await Prescription.findById(id);
    if (rx) return rx;
  }
  return Prescription.findOne({ upid: id, status: { $ne: 'Paid_And_Dispensed' } }).sort({ createdAt: 1 });
}

/**
 * PATCH /api/prescriptions/:id/advance — the 3-step lock.
 *   Pending → Approved_Pending_Payment            (pharmacist approves)
 *   Approved_Pending_Payment → Paid_And_Dispensed (payment taken; stock deducted FIFO; bill created)
 * Body for the dispense step: { dispenseQuantity, paymentMethod }.
 * If stock is insufficient the prescription stays where it is (409).
 */
router.patch('/:id/advance', requireRole('pharmacist', 'admin'), async (req, res) => {
  try {
    const rx = await findRx(req.params.id);
    if (!rx) return res.status(404).json({ error: 'Prescription not found' });

    if (rx.status === 'Pending') {
      rx.status = 'Approved_Pending_Payment';
      rx.approvedBy = req.user.name;
      await Promise.all([
        rx.save(),
        logEvent(req, {
          action: `E-Rx approved — ${rx.medicineName} for ${rx.patientName} (${rx.upid}), waiting for payment`,
          category: 'prescription',
          entityType: 'prescription',
          entityId: rx._id,
          data: { upid: rx.upid, status: rx.status },
        }),
      ]);
      return res.json(rx);
    }

    if (rx.status === 'Approved_Pending_Payment') {
      const qty = Number(req.body.dispenseQuantity);
      let dispense = null;
      if (qty > 0) {
        dispense = await deductFifo({
          medicineName: rx.medicineName,
          quantity: qty,
          prescriptionId: rx._id,
          by: req.user.name,
          deferMovements: true,
        });
      }
      const amount = dispense ? dispense.batches.reduce((s, b) => s + b.taken * (b.rate || 0), 0) : 0;
      const billId = `BILL-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const paymentMethod = ['Cash', 'Card', 'UPI'].includes(req.body.paymentMethod) ? req.body.paymentMethod : 'UPI';

      rx.status = 'Paid_And_Dispensed';
      rx.dispensedBy = req.user.name;
      rx.dispensedQuantity = dispense?.quantityDeducted || 0;
      rx.dispensedBatches = dispense?.batches || [];
      rx.billId = billId;
      rx.billAmount = amount;

      // Stock is already deducted; the remaining writes don't depend on each other,
      // so they go to the database together (one round trip instead of four).
      const [, revenue] = await Promise.all([
        rx.save(),
        PharmacyRevenue.create({
          billId,
          patientId: rx.upid,
          items: `${rx.medicineName} (${rx.dispensedQuantity})`,
          quantity: rx.dispensedQuantity,
          amount,
          paymentMethod,
          category: 'Prescription Sales',
          prescription: rx._id,
          recordedBy: req.user.name,
        }),
        dispense?.movements?.length ? StockMovement.insertMany(dispense.movements) : null,
        logEvent(req, {
          action: `Paid & dispensed — ${rx.dispensedQuantity} × ${rx.medicineName} for ${rx.patientName} (${rx.upid}), bill ${billId} ₹${amount}`,
          category: 'payment',
          entityType: 'prescription',
          entityId: rx._id,
          data: { upid: rx.upid, billId, amount, paymentMethod, batches: rx.dispensedBatches.map((b) => ({ batchId: b.batchId, taken: b.taken })) },
        }),
      ]);
      invalidateForecastCache();
      return res.json({ ...rx.toObject(), bill: revenue });
    }

    return res.status(409).json({ error: 'This prescription has already been paid and dispensed' });
  } catch (err) {
    if (err instanceof StockError) {
      return res.status(err.status).json({ error: err.message, available: err.available, shortfall: err.shortfall });
    }
    res.status(400).json({ error: err.message });
  }
});

export default router;
