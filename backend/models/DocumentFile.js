import mongoose from 'mongoose';

/**
 * The bytes of an uploaded PCPNDT document, stored apart from the Patient record so that
 * listing patients never drags scan files along (and a patient never hits MongoDB's 16 MB limit).
 */
const documentFileSchema = new mongoose.Schema(
  {
    patient: { type: mongoose.Schema.Types.ObjectId, ref: 'Patient', index: true },
    name: { type: String },
    contentType: { type: String, default: 'application/octet-stream' },
    size: { type: Number },
    sha256: { type: String, index: true },
    data: { type: Buffer, required: true },
  },
  { timestamps: true }
);

export const DocumentFile = mongoose.model('DocumentFile', documentFileSchema);
