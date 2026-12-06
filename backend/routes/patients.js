import { Router } from 'express';
import mongoose from 'mongoose';
import crypto from 'crypto';
import { Patient } from '../models/Patient.js';
import { requireRole } from '../middleware/auth.js';
import { assessRisk } from '../services/risk.js';
import { logEvent } from '../services/events.js';
import { AuditLog } from '../models/AuditLog.js';
import { DocumentFile } from '../models/DocumentFile.js';
import { parseDataUrl, sha256Hex, loadDocumentBytes, lightPatient, MAX_FILE_BYTES } from '../services/documents.js';

const router = Router();
const CLINICAL = ['nurse', 'doctor', 'admin'];

// Helper to find patient by _id or upid
function getPatientFilter(param) {
  const isObjectId = /^[0-9a-fA-F]{24}$/.test(param);
  return isObjectId ? { $or: [{ _id: param }, { upid: param }] } : { upid: param };
}

const normHash = (h) => (h ? '0x' + String(h).toLowerCase().replace(/^0x/, '') : '');

/**
 * Save a patient and write its ledger block in the same round trip. Validation runs first
 * (in memory), so the ledger never records a change that the database would reject.
 */
async function saveWithEvent(req, patient, event, ...extra) {
  await patient.validate();
  const [, block] = await Promise.all([patient.save(), event ? logEvent(req, event) : null, ...extra]);
  return block;
}

function applyRisk(patient, nurseLevel) {
  const risk = assessRisk(patient, nurseLevel);
  patient.riskLevel = risk.level;
  patient.riskReasons = risk.reasons;
  return risk;
}

// GET /api/patients
router.get('/', async (_req, res) => {
  try {
    // Never send file contents in the list — scans are fetched one at a time when opened.
    const patients = await Patient.find().select('-documents.url').sort({ createdAt: -1 }).limit(500).lean();
    res.json(patients);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/patients — register a new patient
router.post('/', requireRole(...CLINICAL), async (req, res) => {
  try {
    const generatedUpid = req.body.upid || `MC-${new Date().getFullYear()}-${crypto.randomInt(1000, 10000)}`;

    let edd = req.body.edd;
    if (!edd && req.body.gestationalAgeWeeks) {
      const remainingWeeks = Math.max(0, 40 - Number(req.body.gestationalAgeWeeks));
      const targetDate = new Date();
      targetDate.setDate(targetDate.getDate() + remainingWeeks * 7);
      edd = targetDate;
    }

    const patient = new Patient({
      upid: generatedUpid,
      name: req.body.name,
      age: Number(req.body.age) || 25,
      gravida: Number(req.body.gravida) || 1,
      para: Number(req.body.para) || 0,
      gestationalAgeWeeks: Number(req.body.gestationalAgeWeeks) || 12,
      bloodGroup: req.body.bloodGroup || 'O+',
      riskFlags: req.body.riskFlags || [],
      bp: req.body.bp || '--/--',
      weight: req.body.weight || '--',
      fetalHeartRate: req.body.fetalHeartRate || '--',
      notes: req.body.notes || req.body.complaint || '',
      status: req.body.status || 'waiting',
      edd: edd || new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
      documents: [],
    });
    const risk = applyRisk(patient, req.body.riskLevel || 'Low');
    if (req.body.bp && req.body.bp !== '--/--') {
      patient.vitals.push({
        bp: req.body.bp,
        weight: req.body.weight || '--',
        fetalHeartRate: req.body.fetalHeartRate || '',
        riskFlag: risk.level,
        recordedBy: req.user.name,
      });
    }

    await saveWithEvent(req, patient, {
      action: `New patient registered — ${patient.name} (${patient.upid}), risk ${patient.riskLevel}`,
      category: 'triage',
      entityType: 'patient',
      entityId: patient._id,
      data: { upid: patient.upid, riskLevel: patient.riskLevel, riskReasons: risk.reasons },
    });
    res.status(201).json(lightPatient(patient));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// GET /api/patients/:id/risk — explain the current risk level
router.get('/:id/risk', async (req, res) => {
  try {
    const patient = await Patient.findOne(getPatientFilter(req.params.id));
    if (!patient) return res.status(404).json({ error: 'Patient not found' });
    res.json(assessRisk(patient, 'Low'));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/patients/:id
router.get('/:id', async (req, res) => {
  try {
    const patient = await Patient.findOne(getPatientFilter(req.params.id));
    if (!patient) return res.status(404).json({ error: 'Patient not found' });
    res.json(lightPatient(patient));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function recordVitals(req, patient, body) {
  if (body.bp) patient.bp = body.bp;
  if (body.weight) patient.weight = body.weight;
  if (body.fetalHeartRate) patient.fetalHeartRate = body.fetalHeartRate;
  const risk = applyRisk(patient, body.riskLevel || body.riskFlag || 'Low');
  patient.vitals.push({
    bp: body.bp || patient.bp,
    weight: body.weight || patient.weight,
    fetalHeartRate: body.fetalHeartRate || patient.fetalHeartRate || '',
    riskFlag: risk.level,
    recordedBy: req.user.name,
  });
  await saveWithEvent(req, patient, {
    action: `Patient triaged — ${patient.name} (${patient.upid}), BP ${patient.bp}, FHR ${patient.fetalHeartRate}, risk ${risk.level}`,
    category: 'triage',
    entityType: 'patient',
    entityId: patient._id,
    data: { upid: patient.upid, bp: patient.bp, weight: patient.weight, fhr: patient.fetalHeartRate, riskLevel: risk.level, riskReasons: risk.reasons },
  });
  return risk;
}

// POST /api/patients/:id/vitals  (Nurse triage)
router.post('/:id/vitals', requireRole(...CLINICAL), async (req, res) => {
  try {
    const patient = await Patient.findOne(getPatientFilter(req.params.id));
    if (!patient) return res.status(404).json({ error: 'Patient not found' });
    await recordVitals(req, patient, req.body);
    res.status(201).json(lightPatient(patient));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// POST /api/patients/:id/documents  (PCPNDT upload — hash recomputed server-side)
router.post('/:id/documents', requireRole(...CLINICAL), async (req, res) => {
  try {
    const patient = await Patient.findOne(getPatientFilter(req.params.id));
    if (!patient) return res.status(404).json({ error: 'Patient not found' });

    const clientHash = normHash(req.body.hash);
    const parsed = parseDataUrl(req.body.url);
    if (parsed && parsed.bytes.length > MAX_FILE_BYTES) {
      return res.status(413).json({ error: 'File is larger than 15 MB' });
    }
    const serverHash = parsed ? sha256Hex(parsed.bytes) : null;
    if (serverHash && clientHash && clientHash !== serverHash) {
      return res.status(422).json({
        error: 'Document hash mismatch — the file changed between the browser and the server. Please upload again.',
        clientHash,
        serverHash,
      });
    }
    const hash = serverHash || clientHash;
    if (!/^0x[0-9a-f]{64}$/.test(hash)) {
      return res.status(400).json({ error: 'A SHA-256 hash or the file content (data URL) is required' });
    }

    // File bytes live in their own collection; the patient record only keeps a reference.
    // The id is chosen up front so the file, the patient and the ledger block are all written
    // in one round trip.
    const fileId = parsed ? new mongoose.Types.ObjectId() : undefined;
    const newDoc = {
      name: req.body.name || 'Document.pdf',
      type: req.body.type || 'PCPNDT Record',
      hash,
      fileId,
      contentType: parsed?.contentType,
      size: parsed?.bytes.length,
      verified: Boolean(serverHash),
      pcpndtCompliant: req.body.pcpndtCompliant !== false,
      uploadedBy: req.user.name,
    };

    patient.documents.push(newDoc);
    const saved = patient.documents[patient.documents.length - 1];
    await saveWithEvent(
      req,
      patient,
      {
        action: `PCPNDT document uploaded — ${newDoc.name} for ${patient.name} (${patient.upid}), SHA-256 ${hash.slice(0, 18)}…`,
        category: 'imaging',
        entityType: 'document',
        entityId: saved._id,
        data: { upid: patient.upid, documentId: String(saved._id), name: newDoc.name, sha256: hash },
      },
      parsed
        ? DocumentFile.create({
            _id: fileId,
            patient: patient._id,
            name: req.body.name,
            contentType: parsed.contentType,
            size: parsed.bytes.length,
            sha256: hash,
            data: parsed.bytes,
          })
        : null
    );
    res.status(201).json(lightPatient(patient));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// GET /api/patients/:id/documents/:docId/file — the file itself, fetched only when someone opens it
router.get('/:id/documents/:docId/file', async (req, res) => {
  try {
    const patient = await Patient.findOne(getPatientFilter(req.params.id));
    if (!patient) return res.status(404).json({ error: 'Patient not found' });
    const doc = patient.documents.id(req.params.docId);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    const file = await loadDocumentBytes(doc);
    if (!file) return res.status(404).json({ error: 'No file stored for this document' });
    // Content never changes for a given document, so the browser may keep it.
    res.set('Cache-Control', 'private, max-age=86400, immutable');
    res.set('Content-Disposition', `inline; filename="${encodeURIComponent(doc.name)}"`);
    res.type(file.contentType || 'application/octet-stream').send(file.bytes);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/patients/:id/documents/:docId/verify — re-hash the stored file and compare with the ledger
router.get('/:id/documents/:docId/verify', async (req, res) => {
  try {
    const patient = await Patient.findOne(getPatientFilter(req.params.id));
    if (!patient) return res.status(404).json({ error: 'Patient not found' });
    const doc = patient.documents.id(req.params.docId);
    if (!doc) return res.status(404).json({ error: 'Document not found' });

    const file = await loadDocumentBytes(doc);
    const recomputed = file ? sha256Hex(file.bytes) : null;
    const block = await AuditLog.findOne({ entityType: 'document', entityId: String(doc._id) }).lean();
    const ledgerHash = block?.data?.sha256 || null;
    res.json({
      documentId: String(doc._id),
      name: doc.name,
      storedHash: doc.hash,
      recomputedHash: recomputed,
      ledgerHash,
      ledgerBlock: block ? block.blockNumber : null,
      fileIntact: recomputed ? recomputed === doc.hash : null,
      matchesLedger: ledgerHash ? ledgerHash === doc.hash : null,
      verified: Boolean(recomputed && recomputed === doc.hash && (!ledgerHash || ledgerHash === doc.hash)),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/patients/:id — notes, status, vitals. Documents and identifiers cannot be changed here.
router.put('/:id', requireRole(...CLINICAL), async (req, res) => {
  try {
    const patient = await Patient.findOne(getPatientFilter(req.params.id));
    if (!patient) return res.status(404).json({ error: 'Patient not found' });

    const { documents, vitals, upid, _id, riskReasons, riskLevel, riskFlag, bp, weight, fetalHeartRate, ...rest } = req.body;
    const previousStatus = patient.status;
    const editable = ['name', 'age', 'gravida', 'para', 'lmp', 'edd', 'gestationalAgeWeeks', 'bloodGroup', 'riskFlags', 'status', 'notes'];
    for (const key of editable) if (rest[key] !== undefined) patient[key] = rest[key];

    if (bp || weight || fetalHeartRate) {
      await recordVitals(req, patient, { bp, weight, fetalHeartRate, riskLevel: riskLevel || riskFlag });
    } else {
      if (riskLevel) applyRisk(patient, riskLevel);
      let event = null;
      if (rest.status && rest.status !== previousStatus) {
        event = {
          action: `Patient ${patient.name} (${patient.upid}) moved to ${rest.status.replace('_', ' ')}`,
          category: 'triage',
          entityType: 'patient',
          entityId: patient._id,
          data: { upid: patient.upid, from: previousStatus, to: rest.status },
        };
      } else if (rest.notes !== undefined) {
        event = {
          action: `Clinical notes updated — ${patient.name} (${patient.upid})`,
          category: 'triage',
          entityType: 'patient',
          entityId: patient._id,
          data: { upid: patient.upid, notesSha256: '0x' + crypto.createHash('sha256').update(String(rest.notes)).digest('hex') },
        };
      }
      await saveWithEvent(req, patient, event);
    }

    res.json(lightPatient(patient));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

export default router;
