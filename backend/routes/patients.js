import { Router } from 'express';
import crypto from 'crypto';
import { Patient } from '../models/Patient.js';
import { requireRole } from '../middleware/auth.js';
import { assessRisk } from '../services/risk.js';
import { logEvent } from '../services/events.js';
import { AuditLog } from '../models/AuditLog.js';

const router = Router();
const CLINICAL = ['nurse', 'doctor', 'admin'];

// Helper to find patient by _id or upid
function getPatientFilter(param) {
  const isObjectId = /^[0-9a-fA-F]{24}$/.test(param);
  return isObjectId ? { $or: [{ _id: param }, { upid: param }] } : { upid: param };
}

/** SHA-256 of the bytes inside a data: URL, as 0x-prefixed hex. null if not a data URL. */
export function hashDataUrl(url) {
  const m = /^data:[^,]*?(;base64)?,(.*)$/s.exec(String(url || ''));
  if (!m) return null;
  const bytes = m[1] ? Buffer.from(m[2], 'base64') : Buffer.from(decodeURIComponent(m[2]), 'utf8');
  return '0x' + crypto.createHash('sha256').update(bytes).digest('hex');
}

const normHash = (h) => (h ? '0x' + String(h).toLowerCase().replace(/^0x/, '') : '');

function applyRisk(patient, nurseLevel) {
  const risk = assessRisk(patient, nurseLevel);
  patient.riskLevel = risk.level;
  patient.riskReasons = risk.reasons;
  return risk;
}

// GET /api/patients
router.get('/', async (_req, res) => {
  try {
    const patients = await Patient.find().sort({ createdAt: -1 });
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

    await patient.save();
    await logEvent(req, {
      action: `New patient registered — ${patient.name} (${patient.upid}), risk ${patient.riskLevel}`,
      category: 'triage',
      entityType: 'patient',
      entityId: patient._id,
      data: { upid: patient.upid, riskLevel: patient.riskLevel, riskReasons: risk.reasons },
    });
    res.status(201).json(patient);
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
    res.json(patient);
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
  await patient.save();
  await logEvent(req, {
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
    res.status(201).json(patient);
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
    const serverHash = hashDataUrl(req.body.url);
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

    const newDoc = {
      name: req.body.name || 'Document.pdf',
      type: req.body.type || 'PCPNDT Record',
      hash,
      url: req.body.url || '',
      verified: Boolean(serverHash),
      pcpndtCompliant: req.body.pcpndtCompliant !== false,
      uploadedBy: req.user.name,
    };

    patient.documents.push(newDoc);
    await patient.save();
    const saved = patient.documents[patient.documents.length - 1];
    await logEvent(req, {
      action: `PCPNDT document uploaded — ${newDoc.name} for ${patient.name} (${patient.upid}), SHA-256 ${hash.slice(0, 18)}…`,
      category: 'imaging',
      entityType: 'document',
      entityId: saved._id,
      data: { upid: patient.upid, documentId: String(saved._id), name: newDoc.name, sha256: hash },
    });
    res.status(201).json(patient);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// GET /api/patients/:id/documents/:docId/verify — re-hash the stored file and compare with the ledger
router.get('/:id/documents/:docId/verify', async (req, res) => {
  try {
    const patient = await Patient.findOne(getPatientFilter(req.params.id));
    if (!patient) return res.status(404).json({ error: 'Patient not found' });
    const doc = patient.documents.id(req.params.docId);
    if (!doc) return res.status(404).json({ error: 'Document not found' });

    const recomputed = hashDataUrl(doc.url);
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
      await patient.save();
      if (rest.status && rest.status !== previousStatus) {
        await logEvent(req, {
          action: `Patient ${patient.name} (${patient.upid}) moved to ${rest.status.replace('_', ' ')}`,
          category: 'triage',
          entityType: 'patient',
          entityId: patient._id,
          data: { upid: patient.upid, from: previousStatus, to: rest.status },
        });
      } else if (rest.notes !== undefined) {
        await logEvent(req, {
          action: `Clinical notes updated — ${patient.name} (${patient.upid})`,
          category: 'triage',
          entityType: 'patient',
          entityId: patient._id,
          data: { upid: patient.upid, notesSha256: '0x' + crypto.createHash('sha256').update(String(rest.notes)).digest('hex') },
        });
      }
    }

    res.json(patient);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

export default router;
