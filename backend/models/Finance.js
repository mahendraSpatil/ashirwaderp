import mongoose from 'mongoose';

// Schema for the Area Chart (Revenue)
const revenueSchema = new mongoose.Schema({
  day: { type: String, required: true },
  clinicRevenue: { type: Number, required: true },
  pharmacyRevenue: { type: Number, required: true }
});

// Schema for the Line Chart (Inventory Forecast)
const forecastSchema = new mongoose.Schema({
  week: { type: String, required: true },
  currentStock: { type: Number, required: true },
  forecastedDemand: { type: Number, required: true }
});

// We must export BOTH of these so the route file can import them!
export const Revenue = mongoose.model('Revenue', revenueSchema);
export const Forecast = mongoose.model('Forecast', forecastSchema);

// Clinical revenue registry (consultations, procedures, scans …) — Admin dashboard
const clinicalRevenueSchema = new mongoose.Schema(
  {
    date: { type: Date, default: Date.now, index: true },
    patientId: { type: String },
    patientName: { type: String },
    category: {
      type: String,
      enum: ['Consultation', 'IPD & Room Rent', 'Procedure/Surgery', 'Diagnostic Scan', 'Lab Test'],
      required: true,
    },
    amount: { type: Number, required: true, min: 0 },
    paymentMethod: { type: String, enum: ['Cash', 'Card', 'UPI', 'Insurance'], default: 'Cash' },
    project: { type: String, default: 'OPD' },
    recordedBy: { type: String },
  },
  { timestamps: true }
);

// Pharmacy revenue registry — one row per bill (created automatically when an e-Rx is dispensed)
const pharmacyRevenueSchema = new mongoose.Schema(
  {
    date: { type: Date, default: Date.now, index: true },
    billId: { type: String, required: true, unique: true },
    patientId: { type: String },
    items: { type: String, required: true },
    quantity: { type: Number, default: 0 },
    amount: { type: Number, required: true, min: 0 },
    paymentMethod: { type: String, enum: ['Cash', 'Card', 'UPI'], default: 'UPI' },
    category: { type: String, enum: ['Prescription Sales', 'OTC Sales', 'Consumables'], default: 'Prescription Sales' },
    prescription: { type: mongoose.Schema.Types.ObjectId, ref: 'Prescription' },
    recordedBy: { type: String },
  },
  { timestamps: true }
);

export const ClinicalRevenue = mongoose.model('ClinicalRevenue', clinicalRevenueSchema);
export const PharmacyRevenue = mongoose.model('PharmacyRevenue', pharmacyRevenueSchema);
