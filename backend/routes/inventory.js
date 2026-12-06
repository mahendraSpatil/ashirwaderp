import { Router } from 'express';
import mongoose from 'mongoose';
import { Medicine, Batch } from '../models/Medicine.js';
import { requireRole } from '../middleware/auth.js';
import { deductFifo, recordMovement, StockError } from '../services/stock.js';
import { forecastInventory } from '../services/forecast.js';
import { logEvent } from '../services/events.js';

const router = Router();
const STOCK_ROLES = ['pharmacist', 'admin'];
const dbReady = () => mongoose.connection.readyState === 1;

// In-memory fallback, used only when MongoDB is not connected (offline demo mode)
const memoryBatches = [];

// GET /api/inventory — live stock levels (FIFO sorted: nearest expiry first)
router.get('/', async (_req, res) => {
  try {
    if (!dbReady()) return res.json(memoryBatches.filter((b) => b.quantity > 0));
    // One aggregation instead of find + populate (two round trips)
    const batches = await Batch.aggregate([
      { $match: { quantity: { $gt: 0 } } },
      { $sort: { expiryDate: 1 } },
      { $lookup: { from: Medicine.collection.name, localField: 'medicine', foreignField: '_id', as: 'medicine' } },
      { $unwind: { path: '$medicine', preserveNullAndEmptyArrays: true } },
    ]);
    res.json(batches);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/inventory/add — add new medicine and batch stock
router.post('/add', requireRole(...STOCK_ROLES), async (req, res) => {
  try {
    const {
      medicineName,
      category = 'Other',
      unit = 'Tablet',
      rate = 0,
      batchId,
      quantity = 0,
      expiryDate,
      reorderLevel = 50,
      supplier = '',
    } = req.body;

    if (!medicineName || !batchId || !expiryDate || quantity === undefined) {
      return res.status(400).json({
        error: 'Medicine name, batch number, expiry date, and stock quantity are required',
      });
    }

    const cleanMedName = String(medicineName).trim();
    const cleanBatchId = String(batchId).trim().toUpperCase();
    const numQty = Math.max(0, Number(quantity) || 0);
    const numRate = Math.max(0, Number(rate) || 0);
    const numReorder = Math.max(1, Number(reorderLevel) || 50);
    const expDate = new Date(expiryDate);

    if (isNaN(expDate.getTime())) {
      return res.status(400).json({ error: 'Invalid expiry date format' });
    }

    if (!dbReady()) {
      const memBatch = {
        _id: `batch_${Date.now()}`,
        medicine: { _id: `med_${Date.now()}`, medicineName: cleanMedName, category, unit, rate: numRate, reorderLevel: numReorder },
        batchId: cleanBatchId,
        quantity: numQty,
        rate: numRate,
        expiryDate: expDate.toISOString(),
        supplier,
      };
      memoryBatches.push(memBatch);
      return res.status(201).json({ success: true, message: `Stock batch ${cleanBatchId} added in memory (offline)`, batch: memBatch });
    }

    let medicine = await Medicine.findOne({
      medicineName: new RegExp(`^${cleanMedName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
    });

    if (!medicine) {
      medicine = await Medicine.create({
        medicineName: cleanMedName,
        category,
        unit,
        rate: numRate,
        reorderLevel: numReorder,
      });
    } else {
      if (category && category !== 'Other') medicine.category = category;
      if (unit) medicine.unit = unit;
      if (numRate > 0) medicine.rate = numRate;
      if (numReorder) medicine.reorderLevel = numReorder;
      await medicine.save();
    }

    let savedBatch = await Batch.findOne({ medicine: medicine._id, batchId: cleanBatchId });
    if (savedBatch) {
      savedBatch.quantity += numQty;
      savedBatch.rate = numRate || savedBatch.rate || medicine.rate || 0;
      savedBatch.expiryDate = expDate;
      if (supplier) savedBatch.supplier = supplier;
      await savedBatch.save();
    } else {
      savedBatch = await Batch.create({
        medicine: medicine._id,
        batchId: cleanBatchId,
        quantity: numQty,
        rate: numRate || medicine.rate || 0,
        expiryDate: expDate,
        supplier,
      });
    }

    const [, , populated] = await Promise.all([
      recordMovement({
        medicine: medicine._id,
        medicineName: medicine.medicineName,
        batch: savedBatch._id,
        batchId: cleanBatchId,
        type: 'receive',
        quantity: numQty,
        by: req.user.name,
      }),
      logEvent(req, {
        action: `Stock received — ${numQty} × ${medicine.medicineName}, batch ${cleanBatchId} (exp ${expDate.toISOString().slice(0, 10)})`,
        category: 'inventory',
        entityType: 'batch',
        entityId: savedBatch._id,
        data: { medicine: medicine.medicineName, batchId: cleanBatchId, quantity: numQty, expiryDate: expDate.toISOString(), supplier },
      }),
      Batch.findById(savedBatch._id).populate('medicine'),
    ]);
    return res.status(201).json({
      success: true,
      message: `Stock batch ${cleanBatchId} for ${cleanMedName} added successfully`,
      batch: populated,
    });
  } catch (err) {
    console.error('Error adding medicine batch:', err);
    res.status(500).json({ error: err.message || 'Failed to add medicine batch' });
  }
});

// PUT /api/inventory/batch/:id — update batch stock or rate
router.put('/batch/:id', requireRole(...STOCK_ROLES), async (req, res) => {
  try {
    const { quantity, rate, expiryDate, supplier } = req.body;
    const batch = await Batch.findById(req.params.id).populate('medicine');
    if (!batch) return res.status(404).json({ error: 'Batch not found' });

    const before = batch.quantity;
    if (quantity !== undefined) batch.quantity = Math.max(0, Number(quantity));
    if (rate !== undefined) batch.rate = Math.max(0, Number(rate));
    if (expiryDate) batch.expiryDate = new Date(expiryDate);
    if (supplier !== undefined) batch.supplier = supplier;
    await batch.save();

    const delta = batch.quantity - before;
    const medName = batch.medicine?.medicineName || 'Unknown';
    if (delta !== 0) {
      await recordMovement({
        medicine: batch.medicine?._id || batch.medicine,
        medicineName: medName,
        batch: batch._id,
        batchId: batch.batchId,
        type: 'adjust',
        quantity: delta,
        by: req.user.name,
      });
    }
    await logEvent(req, {
      action: `Batch ${batch.batchId} (${medName}) edited${delta ? ` — stock ${before} → ${batch.quantity}` : ''}`,
      category: 'inventory',
      entityType: 'batch',
      entityId: batch._id,
      data: { batchId: batch.batchId, before, after: batch.quantity, rate: batch.rate, expiryDate: batch.expiryDate },
    });
    res.json({ success: true, batch });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/inventory/batch/:id — delete a batch
router.delete('/batch/:id', requireRole(...STOCK_ROLES), async (req, res) => {
  try {
    const deleted = await Batch.findByIdAndDelete(req.params.id).populate('medicine');
    if (!deleted) return res.status(404).json({ error: 'Batch not found' });
    const medName = deleted.medicine?.medicineName || 'Unknown';
    if (deleted.quantity > 0) {
      await recordMovement({
        medicine: deleted.medicine?._id || deleted.medicine,
        medicineName: medName,
        batchId: deleted.batchId,
        type: 'remove',
        quantity: -deleted.quantity,
        by: req.user.name,
      });
    }
    await logEvent(req, {
      action: `Removed stock batch ${deleted.batchId} (${medName}, ${deleted.quantity} units)`,
      category: 'inventory',
      entityType: 'batch',
      entityId: deleted._id,
      data: { batchId: deleted.batchId, medicine: medName, quantity: deleted.quantity },
    });
    res.json({ success: true, message: 'Batch removed successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/inventory/deduct — FIFO deduction (prefer dispensing through /prescriptions/:id/advance)
router.post('/deduct', requireRole(...STOCK_ROLES), async (req, res) => {
  try {
    const result = await deductFifo({
      medicineName: req.body.medicineName,
      quantity: req.body.quantity,
      by: req.user.name,
    });
    await logEvent(req, {
      action: `Stock dispensed — ${result.quantityDeducted} × ${result.medicine} (FIFO: ${result.batches.map((b) => `${b.batchId}×${b.taken}`).join(', ')})`,
      category: 'inventory',
      entityType: 'medicine',
      data: result,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    if (err instanceof StockError) {
      return res.status(err.status).json({ error: err.message, available: err.available, shortfall: err.shortfall });
    }
    res.status(500).json({ error: err.message });
  }
});

// GET /api/inventory/forecast — AI demand forecast per medicine + clinic-wide weekly summary
router.get('/forecast', async (_req, res) => {
  try {
    res.json(await forecastInventory());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
