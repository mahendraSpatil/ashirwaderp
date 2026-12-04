import mongoose from 'mongoose';

const PrescriptionStatusEnum = ['Pending', 'Approved_Pending_Payment', 'Paid_And_Dispensed'];

const prescriptionSchema = new mongoose.Schema(
  {
    patientId: { type: mongoose.Schema.Types.Mixed, required: true },
    patientName: { type: String, required: true },
    upid: { type: String, required: true },
    medicineName: { type: String, required: true },
    dosage: { type: String, required: true },
    instructions: { type: String, default: '' },
    status: {
      type: String,
      enum: PrescriptionStatusEnum,
      default: 'Pending',
      required: true,
    },
    prescribedBy: { type: mongoose.Schema.Types.Mixed, default: 'Dr. Ananya Iyer' },
    dispensedBy: { type: mongoose.Schema.Types.Mixed },
    approvedBy: { type: String },
    dispensedQuantity: { type: Number },
    dispensedBatches: [{ batchId: String, taken: Number, expiryDate: Date, rate: Number }],
    billId: { type: String },
    billAmount: { type: Number },
    blockHash: { type: String, default: '' },
  },
  { timestamps: true }
);

prescriptionSchema.index({ patientId: 1, status: 1 });
prescriptionSchema.index({ createdAt: -1 });
prescriptionSchema.index({ status: 1, createdAt: -1 });

export const Prescription = mongoose.model('Prescription', prescriptionSchema);

