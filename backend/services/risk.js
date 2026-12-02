/**
 * Rule-based maternal risk scoring (clinical decision support, not a diagnosis).
 *
 * Every rule is a widely used antenatal screening threshold and returns a human-readable reason,
 * so the doctor can see exactly why a patient was escalated. The nurse's own assessment is
 * treated as a floor: the computed level can raise it but never lower it.
 */

const LEVELS = ['Low', 'Medium', 'High'];
const rank = (level) => Math.max(0, LEVELS.indexOf(level));

export function parseBp(bp) {
  const m = String(bp || '').match(/^\s*(\d{2,3})\s*\/\s*(\d{2,3})\s*$/);
  return m ? { systolic: Number(m[1]), diastolic: Number(m[2]) } : null;
}

const RULES = [
  {
    id: 'severe-hypertension',
    level: 'High',
    test: ({ bp }) => bp && (bp.systolic >= 160 || bp.diastolic >= 110),
    reason: ({ bp }) => `Severe-range blood pressure ${bp.systolic}/${bp.diastolic} mmHg (≥160/110)`,
  },
  {
    id: 'hypertension',
    level: 'High',
    test: ({ bp }) => bp && bp.systolic < 160 && bp.diastolic < 110 && (bp.systolic >= 140 || bp.diastolic >= 90),
    reason: ({ bp }) => `High blood pressure ${bp.systolic}/${bp.diastolic} mmHg (≥140/90)`,
  },
  {
    id: 'fetal-heart-rate',
    level: 'Medium',
    test: ({ fhr }) => fhr !== null && (fhr < 110 || fhr > 160),
    reason: ({ fhr }) => `Fetal heart rate ${fhr} bpm is outside the 110–160 bpm baseline range`,
  },
  {
    id: 'advanced-maternal-age',
    level: 'Medium',
    test: ({ age }) => age !== null && age >= 35,
    reason: ({ age }) => `Maternal age ${age} (≥35)`,
  },
  {
    id: 'adolescent-pregnancy',
    level: 'Medium',
    test: ({ age }) => age !== null && age < 18,
    reason: ({ age }) => `Maternal age ${age} (<18)`,
  },
  {
    id: 'grand-multiparity',
    level: 'Medium',
    test: ({ para }) => para !== null && para >= 5,
    reason: ({ para }) => `Grand multiparity (para ${para}, ≥5 previous births)`,
  },
  {
    id: 'post-term',
    level: 'Medium',
    test: ({ ga }) => ga !== null && ga >= 41,
    reason: ({ ga }) => `Gestational age ${ga} weeks (≥41, post-term)`,
  },
];

const num = (v) => {
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * @param {object} p  patient-like object: bp ("120/80"), fetalHeartRate, age, para, gestationalAgeWeeks
 * @param {string} [nurseLevel]  level chosen by the nurse (Low/Medium/High)
 * @returns {{ level: 'Low'|'Medium'|'High', reasons: string[], rules: string[] }}
 */
export function assessRisk(p = {}, nurseLevel = 'Low') {
  const ctx = {
    bp: parseBp(p.bp),
    fhr: num(p.fetalHeartRate),
    age: num(p.age),
    para: num(p.para),
    ga: num(p.gestationalAgeWeeks),
  };
  let level = LEVELS.includes(nurseLevel) ? nurseLevel : 'Low';
  const reasons = [];
  const rules = [];
  for (const rule of RULES) {
    if (rule.test(ctx)) {
      rules.push(rule.id);
      reasons.push(rule.reason(ctx));
      if (rank(rule.level) > rank(level)) level = rule.level;
    }
  }
  return { level, reasons, rules };
}
