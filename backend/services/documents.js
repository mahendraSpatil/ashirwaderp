import crypto from 'crypto';
import { DocumentFile } from '../models/DocumentFile.js';
import { Patient } from '../models/Patient.js';

export const MAX_FILE_BYTES = 15 * 1024 * 1024; // stays under MongoDB's 16 MB document limit

/** Decode a data: URL into { contentType, bytes }. null if it isn't one. */
export function parseDataUrl(url) {
  const m = /^data:([^,;]*)((?:;[^,;]*)*?)(;base64)?,(.*)$/s.exec(String(url || ''));
  if (!m) return null;
  const bytes = m[3] ? Buffer.from(m[4], 'base64') : Buffer.from(decodeURIComponent(m[4]), 'utf8');
  return { contentType: m[1] || 'application/octet-stream', bytes };
}

export const sha256Hex = (bytes) => '0x' + crypto.createHash('sha256').update(bytes).digest('hex');

/** The bytes of a patient document, from DocumentFile or (legacy) its embedded data URL. */
export async function loadDocumentBytes(doc) {
  if (doc.fileId) {
    const file = await DocumentFile.findById(doc.fileId).lean();
    if (file) return { contentType: file.contentType, bytes: Buffer.from(file.data.buffer ?? file.data) };
  }
  if (doc.url) return parseDataUrl(doc.url);
  return null;
}

/** Strip file contents from a patient before sending it to the browser. */
export function lightPatient(patient) {
  if (!patient) return patient;
  const o = typeof patient.toObject === 'function' ? patient.toObject() : { ...patient };
  o.documents = (o.documents || []).map(({ url, ...d }) => d);
  return o;
}

/**
 * One-off, idempotent: move legacy base64 files out of Patient records into DocumentFile.
 * The file row is written first and the patient is only updated if the data URL is unchanged,
 * so nothing is lost if the process stops halfway.
 */
export async function migrateEmbeddedDocuments({ log = console.log } = {}) {
  let moved = 0;
  const cursor = Patient.find({ 'documents.url': /^data:/ }).select('_id documents').cursor();
  for await (const patient of cursor) {
    for (const doc of patient.documents) {
      if (!doc.url || !doc.url.startsWith('data:')) continue;
      const parsed = parseDataUrl(doc.url);
      if (!parsed) continue;
      const file = await DocumentFile.create({
        patient: patient._id,
        name: doc.name,
        contentType: parsed.contentType,
        size: parsed.bytes.length,
        sha256: sha256Hex(parsed.bytes),
        data: parsed.bytes,
      });
      const res = await Patient.updateOne(
        { _id: patient._id, documents: { $elemMatch: { _id: doc._id, url: doc.url } } },
        { $set: { 'documents.$.fileId': file._id, 'documents.$.contentType': parsed.contentType, 'documents.$.size': parsed.bytes.length, 'documents.$.url': '' } }
      );
      if (res.modifiedCount === 1) moved++;
      else await DocumentFile.deleteOne({ _id: file._id });
    }
  }
  if (moved) log(`[documents] moved ${moved} embedded file(s) out of patient records`);
  return moved;
}
