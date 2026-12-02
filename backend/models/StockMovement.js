import mongoose from 'mongoose';

/**
 * Every change to stock, one row per batch touched. Dispense rows are the history the demand
 * forecaster learns from (services/forecast.js).
 */
const stockMovementSchema = new mongoose.Schema(
  {
    medicine: { type: mongoose.Schema.Types.ObjectId, ref: 'Medicine', required: true, index: true },
    medicineName: { type: String, required: true },
    batch: { type: mongoose.Schema.Types.ObjectId, ref: 'Batch' },
    batchId: { type: String },
    type: { type: String, enum: ['dispense', 'receive', 'adjust', 'remove'], required: true },
    quantity: { type: Number, required: true }, // positive = stock in, negative = stock out
    prescription: { type: mongoose.Schema.Types.ObjectId, ref: 'Prescription' },
    at: { type: Date, default: Date.now, index: true },
    by: { type: String },
  },
  { timestamps: false }
);

stockMovementSchema.index({ medicine: 1, type: 1, at: 1 });

export const StockMovement = mongoose.model('StockMovement', stockMovementSchema);
