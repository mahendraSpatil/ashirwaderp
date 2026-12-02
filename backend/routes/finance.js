import express from 'express';
import { Revenue, ClinicalRevenue, PharmacyRevenue } from '../models/Finance.js';
import { requireRole } from '../middleware/auth.js';
import { forecastInventory } from '../services/forecast.js';
import { logEvent } from '../services/events.js';

const router = express.Router();
const DAY = 24 * 60 * 60 * 1000;

/**
 * GET /api/finance/revenue — last 7 days of revenue built from the registries.
 * Falls back to the seeded demo rows only when no registry entries exist yet.
 */
router.get('/revenue', requireRole('admin', 'pharmacist'), async (_req, res) => {
  try {
    const since = new Date(Date.now() - 6 * DAY);
    since.setHours(0, 0, 0, 0);
    const [clinical, pharmacy] = await Promise.all([
      ClinicalRevenue.find({ date: { $gte: since } }).lean(),
      PharmacyRevenue.find({ date: { $gte: since } }).lean(),
    ]);
    if (clinical.length === 0 && pharmacy.length === 0) {
      const demo = await Revenue.find({}).lean();
      return res.json(demo.map((d) => ({ ...d, source: 'demo' })));
    }
    const days = [];
    for (let i = 0; i < 7; i++) {
      const start = new Date(since.getTime() + i * DAY);
      const end = new Date(start.getTime() + DAY);
      const inDay = (r) => new Date(r.date) >= start && new Date(r.date) < end;
      const c = clinical.filter(inDay);
      const consultationRevenue = c.filter((r) => r.category === 'Consultation').reduce((s, r) => s + r.amount, 0);
      const procedureRevenue = c.filter((r) => r.category !== 'Consultation').reduce((s, r) => s + r.amount, 0);
      days.push({
        day: start.toLocaleDateString('en-IN', { weekday: 'short' }),
        date: start.toISOString().slice(0, 10),
        clinicRevenue: consultationRevenue + procedureRevenue,
        consultationRevenue,
        procedureRevenue,
        pharmacyRevenue: pharmacy.filter(inDay).reduce((s, r) => s + r.amount, 0),
        source: 'registry',
      });
    }
    res.json(days);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /api/finance/forecast — weekly clinic-wide stock vs forecast demand (admin chart).
 * Previously returned seeded rows; now computed by the AI forecaster.
 */
router.get('/forecast', async (_req, res) => {
  try {
    const f = await forecastInventory();
    res.json(f.summary.map((row) => ({ ...row, model: f.model, upcomingDeliveries: f.upcomingDeliveries })));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ---- Clinical revenue registry (admin) ----
router.get('/clinical-revenue', requireRole('admin'), async (_req, res) => {
  try {
    res.json(await ClinicalRevenue.find().sort({ date: -1 }).limit(500));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/clinical-revenue', requireRole('admin'), async (req, res) => {
  try {
    const { date, patientId, patientName, category, amount, paymentMethod, project } = req.body;
    const entry = await ClinicalRevenue.create({
      date: date || new Date(),
      patientId,
      patientName,
      category,
      amount: Number(amount),
      paymentMethod,
      project,
      recordedBy: req.user.name,
    });
    await logEvent(req, {
      action: `Clinical revenue recorded — ${category} ₹${entry.amount}${patientName ? ` (${patientName})` : ''}`,
      category: 'payment',
      entityType: 'clinical-revenue',
      entityId: entry._id,
      data: { category, amount: entry.amount, paymentMethod: entry.paymentMethod, patientId: patientId || null },
    });
    res.status(201).json(entry);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.delete('/clinical-revenue/:id', requireRole('admin'), async (req, res) => {
  try {
    const entry = await ClinicalRevenue.findByIdAndDelete(req.params.id);
    if (!entry) return res.status(404).json({ error: 'Entry not found' });
    await logEvent(req, {
      action: `Clinical revenue entry deleted — ${entry.category} ₹${entry.amount}`,
      category: 'payment',
      entityType: 'clinical-revenue',
      entityId: entry._id,
      data: { category: entry.category, amount: entry.amount },
    });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ---- Pharmacy revenue registry ----
router.get('/pharmacy-revenue', requireRole('pharmacist', 'admin'), async (_req, res) => {
  try {
    res.json(await PharmacyRevenue.find().sort({ date: -1 }).limit(500));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Manual entries (OTC sales, consumables). Prescription sales are created automatically on dispense.
router.post('/pharmacy-revenue', requireRole('pharmacist', 'admin'), async (req, res) => {
  try {
    const { items, quantity, amount, paymentMethod, category, patientId } = req.body;
    const entry = await PharmacyRevenue.create({
      billId: `BILL-${Date.now().toString(36).toUpperCase()}`,
      items,
      quantity: Number(quantity) || 0,
      amount: Number(amount),
      paymentMethod,
      category: category || 'OTC Sales',
      patientId,
      recordedBy: req.user.name,
    });
    await logEvent(req, {
      action: `Pharmacy sale recorded — ${entry.items} ₹${entry.amount} (${entry.category})`,
      category: 'payment',
      entityType: 'pharmacy-revenue',
      entityId: entry._id,
      data: { billId: entry.billId, amount: entry.amount, category: entry.category },
    });
    res.status(201).json(entry);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.delete('/pharmacy-revenue/:id', requireRole('pharmacist', 'admin'), async (req, res) => {
  try {
    const entry = await PharmacyRevenue.findByIdAndDelete(req.params.id);
    if (!entry) return res.status(404).json({ error: 'Entry not found' });
    await logEvent(req, {
      action: `Pharmacy revenue entry deleted — bill ${entry.billId} ₹${entry.amount}`,
      category: 'payment',
      entityType: 'pharmacy-revenue',
      entityId: entry._id,
      data: { billId: entry.billId, amount: entry.amount },
    });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
