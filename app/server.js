#!/usr/bin/env node
/**
 * Vyrelith HS Triage — backend
 * Zero-dependency Node HTTP server, port 7788.
 * See CONTRACT.md (authoritative) for API shapes, delta rules, claude -p integration.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = parseInt(process.env.PORT, 10) || 7788;
const APP_DIR = __dirname;
const PUBLIC_DIR = path.join(APP_DIR, 'public');
const DATA_DIR = path.join(APP_DIR, 'data');
const RECORDS_DIR = path.join(DATA_DIR, 'records');
const HS_DATASET = path.join(DATA_DIR, 'synthetic-ambient-fhir-hs-10.jsonl');
const SAMPLE_DATASET = path.join(DATA_DIR, 'sample-dev.jsonl');

// ---------------------------------------------------------------------------
// Minimal zero-dep .env loader. Checks <repo>/.env then app/.env (first found
// wins). Real environment variables always win over .env values.
// SECURITY: never log credential values — only where the key came from.
// ---------------------------------------------------------------------------

const HAD_API_KEY_IN_ENV = !!process.env.ANTHROPIC_API_KEY;

(function loadDotEnv() {
  const candidates = [path.join(APP_DIR, '..', '.env'), path.join(APP_DIR, '.env')];
  for (const file of candidates) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const rawLine of raw.split('\n')) {
      const line = rawLine.replace(/\r$/, '');
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
      if (!m) continue;
      const key = m[1];
      let val = m[2];
      if ((val.startsWith('"') && val.endsWith('"') && val.length >= 2)
        || (val.startsWith("'") && val.endsWith("'") && val.length >= 2)) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = val; // real env wins
    }
    return; // first found wins
  }
})();

const API_KEY_FROM_DOTENV = !HAD_API_KEY_IN_ENV && !!process.env.ANTHROPIC_API_KEY;

function anthropicApiKey() {
  return process.env.ANTHROPIC_API_KEY || '';
}

/** true -> direct Anthropic API transport; false -> claude -p CLI transport */
function useApiTransport() {
  return !!anthropicApiKey();
}

function transportLabel() {
  if (!useApiTransport()) return 'cli';
  return API_KEY_FROM_DOTENV ? 'api (key from .env)' : 'api (key from env)';
}

const MOCK_AGENT = process.env.MOCK_AGENT === '1';
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'opus';
const CLAUDE_TRACE_MODEL = process.env.CLAUDE_TRACE_MODEL || 'sonnet';
const CLAUDE_TIMEOUT_MS = 180000; // Opus is slower than Sonnet; give the agent headroom
const TRACE_TIMEOUT_MS = 120000;
const RECORD_MARKER = '===RECORD==='; // v2 streaming: plain-text reply, then this line, then the record JSON
const MARKER_TAIL = 15; // buffer this many trailing chars so a partially-generated marker never streams
const HEARTBEAT_MS = 15000;
const MAX_BODY = 1024 * 1024; // 1MB
const MAX_AGENT_STDOUT = 32 * 1024 * 1024; // generous collection cap

// ---------------------------------------------------------------------------
// Dataset loading (tolerant: file may be missing or partially written)
// ---------------------------------------------------------------------------

const dataset = {
  patients: new Map(), // patientId -> { record, sample }
  loadedPath: null,
  mtimeMs: 0,
  size: 0,
};

function tryStat(p) {
  try { return fs.statSync(p); } catch { return null; }
}

function loadDatasetFile(filePath, isSample) {
  let raw;
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch (e) {
    console.warn(`[dataset] could not read ${filePath}: ${e.message}`);
    return false;
  }
  const map = new Map();
  const lines = raw.split('\n');
  let skipped = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let rec;
    try { rec = JSON.parse(line); } catch {
      skipped++;
      console.warn(`[dataset] skipping unparseable line ${i + 1} of ${path.basename(filePath)} (likely partial write)`);
      continue;
    }
    if (!rec || typeof rec !== 'object' || !rec.metadata || !rec.patient_context) {
      skipped++;
      console.warn(`[dataset] skipping malformed record at line ${i + 1} of ${path.basename(filePath)}`);
      continue;
    }
    const pid = rec.metadata.patient_id || String(rec.id || '').split('::')[0];
    if (!pid) { skipped++; continue; }
    const existing = map.get(pid);
    // keep latest encounter per patient
    if (!existing || String(rec.metadata.date || '') > String(existing.record.metadata.date || '')) {
      map.set(pid, { record: rec, sample: !!isSample });
    }
  }
  dataset.patients = map;
  dataset.loadedPath = filePath;
  const st = tryStat(filePath);
  dataset.mtimeMs = st ? st.mtimeMs : 0;
  dataset.size = st ? st.size : 0;
  console.log(`[dataset] loaded ${map.size} patient(s) from ${path.basename(filePath)}${skipped ? ` (${skipped} line(s) skipped)` : ''}${isSample ? ' [sample]' : ''}`);
  return map.size > 0;
}

/** Re-check on each API call: prefer the real hs-10 file, reload on mtime/size change; sample-dev only as fallback. */
function ensureDataset() {
  const hs = tryStat(HS_DATASET);
  if (hs) {
    if (dataset.loadedPath !== HS_DATASET || hs.mtimeMs !== dataset.mtimeMs || hs.size !== dataset.size) {
      loadDatasetFile(HS_DATASET, false);
    }
    return;
  }
  if (dataset.loadedPath === HS_DATASET) {
    // real file disappeared; fall through to sample
    dataset.loadedPath = null;
    dataset.patients = new Map();
  }
  const sample = tryStat(SAMPLE_DATASET);
  if (sample) {
    if (dataset.loadedPath !== SAMPLE_DATASET || sample.mtimeMs !== dataset.mtimeMs || sample.size !== dataset.size) {
      loadDatasetFile(SAMPLE_DATASET, true);
    }
  }
}

// ---------------------------------------------------------------------------
// FHIR extraction helpers
// ---------------------------------------------------------------------------

function fhirHumanName(patient) {
  const names = (patient && patient.name) || [];
  const n = names.find((x) => x.use === 'official') || names[0];
  if (!n) return 'Unknown';
  const given = Array.isArray(n.given) ? n.given.join(' ') : '';
  return [given, n.family].filter(Boolean).join(' ').trim() || 'Unknown';
}

function ageFromBirthDate(birthDate) {
  if (!birthDate) return null;
  const b = new Date(birthDate);
  if (isNaN(b)) return null;
  const now = new Date();
  let age = now.getFullYear() - b.getFullYear();
  const m = now.getMonth() - b.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < b.getDate())) age--;
  return age >= 0 ? age : null;
}

function extractHurleyStage(record) {
  const text = `${record.note || ''}\n${record.transcript || ''}\n${record.after_visit_summary || ''}`;
  const m = /hurley\s*(?:stage\s*)?[\s:\-]*\b(iii|ii|i|3|2|1)\b/i.exec(text);
  if (!m) return 'unknown';
  const v = m[1].toLowerCase();
  return { '1': 'I', '2': 'II', '3': 'III', i: 'I', ii: 'II', iii: 'III' }[v] || 'unknown';
}

function codeText(codeable) {
  if (!codeable) return null;
  if (codeable.text) return codeable.text;
  const c = (codeable.coding || [])[0];
  return (c && (c.display || c.code)) || null;
}

function observationValue(obs) {
  if (obs.valueQuantity) {
    const v = obs.valueQuantity;
    const num = typeof v.value === 'number' ? Math.round(v.value * 100) / 100 : v.value;
    return `${num}${v.unit ? ' ' + v.unit : ''}`;
  }
  if (obs.valueCodeableConcept) return codeText(obs.valueCodeableConcept);
  if (typeof obs.valueString === 'string') return obs.valueString;
  if (typeof obs.valueBoolean === 'boolean') return String(obs.valueBoolean);
  if (obs.valueInteger != null) return String(obs.valueInteger);
  if (Array.isArray(obs.component) && obs.component.length) {
    return obs.component
      .map((c) => `${codeText(c.code) || '?'}: ${c.valueQuantity ? `${Math.round((c.valueQuantity.value || 0) * 100) / 100}${c.valueQuantity.unit ? ' ' + c.valueQuantity.unit : ''}` : codeText(c.valueCodeableConcept) || '?'}`)
      .join('; ');
  }
  return null;
}

const OBS_RELEVANT = /temperature|pain|c\s*reactive|crp|leukocyt|white blood|wbc|body weight|bmi|body mass|heart rate|blood pressure|phq|gad|lesion|sedimentation|hemoglobin a1c|glucose/i;

function extractObservations(record, limit = 12) {
  const rr = (record.encounter_fhir && record.encounter_fhir.related_resources) || {};
  const obs = Array.isArray(rr.Observation) ? rr.Observation : [];
  const scored = obs.map((o) => {
    const display = codeText(o.code) || 'Observation';
    let score = 0;
    if (OBS_RELEVANT.test(display)) score += 2;
    const cats = (o.category || []).flatMap((c) => c.coding || []).map((c) => c.code);
    if (cats.includes('vital-signs')) score += 1;
    return {
      display,
      value: observationValue(o),
      date: o.effectiveDateTime || o.issued || null,
      _score: score,
    };
  });
  scored.sort((a, b) => (b._score - a._score) || String(b.date || '').localeCompare(String(a.date || '')));
  return scored.slice(0, limit).map(({ display, value, date }) => ({ display, value, date }));
}

function extractConditions(record) {
  const rr = (record.encounter_fhir && record.encounter_fhir.related_resources) || {};
  const conds = Array.isArray(rr.Condition) ? rr.Condition : [];
  return conds.map((c) => ({
    display: codeText(c.code) || 'Condition',
    clinical_status: (((c.clinicalStatus || {}).coding || [])[0] || {}).code || null,
    onset: c.onsetDateTime || null,
  }));
}

function longitudinal(record) {
  return (record.patient_context && record.patient_context.longitudinal_summary) || {};
}

/**
 * Care team (v2 connected workflow): Encounter.participant displays, with the
 * role guessed from the visit/note context (and the display itself for nurses).
 * Falls back to a generic dermatology team so notifications always have a target.
 */
function extractCareTeam(record) {
  const enc = (record.encounter_fhir && record.encounter_fhir.encounter) || {};
  const guessRole = (text, includePrimary) => {
    if (!text) return null;
    if (/dermatolog/i.test(text)) return 'dermatologist';
    if (/\bED\b|emergency (?:department|room|visit)/i.test(text)) return 'ER';
    // "primary care" appears incidentally in many notes, so only trust it in title/type
    if (includePrimary && /primary care|family medicine|internal medicine|\bPCP\b/i.test(text)) return 'primary_care';
    return null;
  };
  // visit title is the most reliable signal; encounter type + note are fallbacks
  const contextRole = guessRole((record.metadata && record.metadata.visit_title) || '', true)
    || guessRole(codeText((enc.type || [])[0]), true)
    || guessRole(record.note || '', false)
    || 'dermatologist';
  const team = [];
  const seen = new Set();
  for (const part of (Array.isArray(enc.participant) ? enc.participant : [])) {
    const display = part && part.individual && part.individual.display;
    if (!display || seen.has(display)) continue;
    seen.add(display);
    let role = contextRole;
    if (/\b(?:RN|NP|PA)\b|nurse/i.test(display)) role = 'nurse_coordinator';
    team.push({ name: display, role });
  }
  if (!team.length) team.push({ name: 'Dermatology team', role: 'dermatologist' });
  return team;
}

// ---------------------------------------------------------------------------
// Check-in record persistence (data/records/<patientId>.json)
// ---------------------------------------------------------------------------

function recordPath(patientId) {
  // patientId is always validated against the dataset before use; basename() as defense in depth
  return path.join(RECORDS_DIR, path.basename(patientId) + '.json');
}

function readCheckins(patientId) {
  try {
    const raw = fs.readFileSync(recordPath(patientId), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed.checkins) ? parsed.checkins : [];
  } catch { return []; }
}

function writeCheckins(patientId, checkins) {
  fs.mkdirSync(RECORDS_DIR, { recursive: true });
  fs.writeFileSync(recordPath(patientId), JSON.stringify({ checkins }, null, 2));
}

// ---------------------------------------------------------------------------
// Delta computation (pure; exported)
// ---------------------------------------------------------------------------

const DRAINAGE_RANK = { none: 0, serous: 1, bloody: 2, purulent: 3 };

function dirNumeric(before, after) {
  if (before == null && after == null) return null;
  if (before == null) return 'new';
  if (after == null) return 'resolved';
  if (after === before) return 'same';
  return after > before ? 'worse' : 'better';
}

function symKey(s) {
  return `${String(s.name || '').toLowerCase().trim()}|${String(s.location || '').toLowerCase().trim()}`;
}

function flagKey(f) {
  return `${String(f.type || '').toLowerCase()}|${String(f.severity || '').toLowerCase()}`;
}

/**
 * Compute the change set between two agent outputs.
 * prevAgent === null means "diff against baseline": prior pain/symptoms/etc. are
 * treated as absent, so everything present in nextAgent shows as "new".
 * Covers exactly: pain, per-symptom severity (name+location, case-insensitive),
 * sites added/removed, drainage, new_lesion_count, systemic added/removed,
 * med_adherence, escalation, new/cleared flags (keyed by type+severity).
 */
function computeDelta(prevAgent, nextAgent) {
  const pr = (prevAgent && prevAgent.record_update) || {};
  const nr = (nextAgent && nextAgent.record_update) || {};
  const changes = [];

  // pain
  const painDir = dirNumeric(pr.pain_0_10 ?? null, nr.pain_0_10 ?? null);
  if (painDir && painDir !== 'same') {
    changes.push({ field: 'pain_0_10', label: 'Pain', before: pr.pain_0_10 ?? null, after: nr.pain_0_10 ?? null, direction: painDir });
  }

  // per-symptom severity, matched by name+location (case-insensitive); unmatched
  // symptoms fall back to a location-only pairing so an agent rewording a symptom
  // name between check-ins reads as a severity change, not resolved+new.
  const locKey = (s) => String(s.location || '').toLowerCase().trim();
  const prevSyms = new Map((Array.isArray(pr.symptoms) ? pr.symptoms : []).map((s) => [symKey(s), s]));
  const nextSyms = new Map((Array.isArray(nr.symptoms) ? nr.symptoms : []).map((s) => [symKey(s), s]));
  const matchedPrev = new Set();
  const pairs = []; // { p: prev|null, s: next }
  for (const [k, s] of nextSyms) {
    if (prevSyms.has(k)) { pairs.push({ p: prevSyms.get(k), s }); matchedPrev.add(k); }
    else pairs.push({ p: null, s });
  }
  // location-only fallback for the leftovers (each prev symptom pairs at most once)
  const leftoverPrev = [...prevSyms.entries()].filter(([k]) => !matchedPrev.has(k));
  for (const pair of pairs) {
    if (pair.p || !locKey(pair.s)) continue;
    const idx = leftoverPrev.findIndex(([, p]) => locKey(p) && locKey(p) === locKey(pair.s));
    if (idx !== -1) { pair.p = leftoverPrev[idx][1]; matchedPrev.add(leftoverPrev[idx][0]); leftoverPrev.splice(idx, 1); }
  }
  const STATUS_DIR = { worsening: 'worse', improving: 'better', resolved: 'resolved', new: 'new' };
  for (const { p, s } of pairs) {
    const before = p ? (p.severity_0_10 ?? null) : null;
    const after = s.severity_0_10 ?? null;
    let d = p ? dirNumeric(before, after) : 'new';
    // provenance (v2): carry the patient's verbatim quote onto the change row
    const quote = (typeof s.quote === 'string' && s.quote.trim()) ? { quote: s.quote } : null;
    // severity unchanged/absent but the agent moved the symptom's status → still a change
    if ((!d || d === 'same') && p && String(p.status || '') !== String(s.status || '') && s.status) {
      changes.push({
        field: 'symptoms', label: `Symptom: ${s.name}${s.location ? ` (${s.location})` : ''}`,
        before: p.status || null, after: s.status, direction: STATUS_DIR[s.status] || 'new',
        ...quote,
      });
      continue;
    }
    if (d && d !== 'same') {
      changes.push({
        field: 'symptoms', label: `Symptom: ${s.name}${s.location ? ` (${s.location})` : ''}`,
        before, after, direction: d,
        ...quote,
      });
    }
  }
  for (const [k, p] of prevSyms) {
    if (!matchedPrev.has(k)) {
      changes.push({
        field: 'symptoms', label: `Symptom: ${p.name}${p.location ? ` (${p.location})` : ''}`,
        before: p.severity_0_10 ?? null, after: null, direction: 'resolved',
      });
    }
  }

  // sites added / removed
  const prevSites = new Set((Array.isArray(pr.sites) ? pr.sites : []).map((s) => String(s).toLowerCase().trim()));
  const nextSitesArr = Array.isArray(nr.sites) ? nr.sites : [];
  const nextSites = new Set(nextSitesArr.map((s) => String(s).toLowerCase().trim()));
  for (const s of nextSitesArr) {
    if (!prevSites.has(String(s).toLowerCase().trim())) {
      changes.push({ field: 'sites', label: 'Site', before: null, after: s, direction: 'new' });
    }
  }
  for (const s of (Array.isArray(pr.sites) ? pr.sites : [])) {
    if (!nextSites.has(String(s).toLowerCase().trim())) {
      changes.push({ field: 'sites', label: 'Site', before: s, after: null, direction: 'resolved' });
    }
  }

  // drainage
  const pd = pr.drainage, nd = nr.drainage;
  if (pd !== nd && !(pd == null && nd == null) && nd !== undefined) {
    const pRank = DRAINAGE_RANK[pd], nRank = DRAINAGE_RANK[nd];
    let d;
    if (pRank == null && nRank == null) d = 'new';
    else if (pRank == null) d = 'new';
    else if (nRank == null) d = 'new';
    else d = nRank === pRank ? 'same' : (nRank > pRank ? 'worse' : 'better');
    if (d !== 'same') changes.push({ field: 'drainage', label: 'Drainage', before: pd ?? null, after: nd ?? null, direction: d });
  }

  // new_lesion_count
  const lesDir = dirNumeric(pr.new_lesion_count ?? null, nr.new_lesion_count ?? null);
  if (lesDir && lesDir !== 'same') {
    changes.push({ field: 'new_lesion_count', label: 'New lesions', before: pr.new_lesion_count ?? null, after: nr.new_lesion_count ?? null, direction: lesDir });
  }

  // systemic added / removed
  const prevSysArr = Array.isArray(pr.systemic) ? pr.systemic : [];
  const nextSysArr = Array.isArray(nr.systemic) ? nr.systemic : [];
  const prevSys = new Set(prevSysArr.map((s) => String(s).toLowerCase().trim()));
  const nextSys = new Set(nextSysArr.map((s) => String(s).toLowerCase().trim()));
  for (const s of nextSysArr) {
    if (!prevSys.has(String(s).toLowerCase().trim())) {
      changes.push({ field: 'systemic', label: 'Systemic symptom', before: null, after: s, direction: 'new' });
    }
  }
  for (const s of prevSysArr) {
    if (!nextSys.has(String(s).toLowerCase().trim())) {
      changes.push({ field: 'systemic', label: 'Systemic symptom', before: s, after: null, direction: 'resolved' });
    }
  }

  // med_adherence
  const pm = pr.med_adherence, nm = nr.med_adherence;
  if (pm !== nm && nm !== undefined && !(pm == null && nm == null)) {
    let d;
    if (nm === 'missed') d = 'worse';
    else if (nm === 'on_track' && pm === 'missed') d = 'better';
    else d = 'new';
    changes.push({ field: 'med_adherence', label: 'Medication adherence', before: pm ?? null, after: nm ?? null, direction: d });
  }

  // flags (keyed by type+severity)
  const prevFlags = Array.isArray(prevAgent && prevAgent.flags) ? prevAgent.flags : [];
  const nextFlags = Array.isArray(nextAgent && nextAgent.flags) ? nextAgent.flags : [];
  const prevFlagKeys = new Set(prevFlags.map(flagKey));
  const nextFlagKeys = new Set(nextFlags.map(flagKey));
  const new_flags = nextFlags.filter((f) => !prevFlagKeys.has(flagKey(f)));
  const cleared_flags = prevFlags.filter((f) => !nextFlagKeys.has(flagKey(f)));

  // escalation
  const escalation_change = {
    before: (prevAgent && prevAgent.escalation) || 'none',
    after: (nextAgent && nextAgent.escalation) || 'none',
  };

  return { changes, new_flags, cleared_flags, escalation_change };
}

/** Wrap computeDelta with the contract's at/against timestamps. */
function deltaForEntries(prevEntry, nextEntry) {
  const core = computeDelta(prevEntry ? prevEntry.agent : null, nextEntry.agent);
  return {
    at: nextEntry.at,
    against: prevEntry ? prevEntry.at : 'baseline',
    ...core,
  };
}

// ---------------------------------------------------------------------------
// Agent output validation / defaults
// ---------------------------------------------------------------------------

const ESCALATIONS = ['none', 'routine_visit', 'urgent_visit', 'emergency'];

function defaultRecordUpdate() {
  return {
    pain_0_10: null, symptoms: [], sites: [], drainage: 'unknown',
    new_lesion_count: null, systemic: [], triggers: [], meds_taken: [],
    med_adherence: 'unknown', functional_impact: null, mood: null,
  };
}

function normalizeAgent(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  // required keys
  if (typeof obj.reply !== 'string' || !obj.reply.trim()) return null;
  if (!obj.record_update || typeof obj.record_update !== 'object') return null;
  if (!Array.isArray(obj.flags)) return null;
  if (!Array.isArray(obj.advice)) return null;
  if (typeof obj.escalation !== 'string' || !ESCALATIONS.includes(obj.escalation)) return null;
  if (typeof obj.clinician_summary !== 'string') return null;

  const ru = { ...defaultRecordUpdate(), ...obj.record_update };
  ru.symptoms = Array.isArray(ru.symptoms) ? ru.symptoms.filter((s) => s && typeof s === 'object') : [];
  ru.sites = Array.isArray(ru.sites) ? ru.sites.map(String) : [];
  ru.systemic = Array.isArray(ru.systemic) ? ru.systemic.map(String) : [];
  ru.triggers = Array.isArray(ru.triggers) ? ru.triggers.map(String) : [];
  ru.meds_taken = Array.isArray(ru.meds_taken) ? ru.meds_taken.map(String) : [];

  return {
    reply: obj.reply,
    follow_up_questions: Array.isArray(obj.follow_up_questions) ? obj.follow_up_questions.map(String).slice(0, 3) : [],
    record_update: ru,
    flags: obj.flags.filter((f) => f && typeof f === 'object').map((f) => ({
      type: String(f.type || 'anomaly'),
      severity: String(f.severity || 'info'),
      rationale: String(f.rationale || ''),
      evidence: Array.isArray(f.evidence) ? f.evidence.map(String) : [],
    })),
    anomalies: Array.isArray(obj.anomalies) ? obj.anomalies.map(String) : [],
    advice: obj.advice.map(String),
    escalation: obj.escalation,
    clinician_summary: obj.clinician_summary,
    notifications: Array.isArray(obj.notifications)
      ? obj.notifications.filter((n) => n && typeof n === 'object').map((n) => ({
          to: String(n.to || ''),
          role: String(n.role || ''),
          urgency: String(n.urgency || 'routine'),
          message: String(n.message || ''),
        }))
      : [],
  };
}

function degradedAgent() {
  return {
    reply: "I'm sorry — I had trouble processing your check-in just now, but your message has been saved and will still be visible to your care team. If you are feeling seriously unwell (high fever, spreading redness, feeling faint), please seek urgent care rather than waiting.",
    follow_up_questions: [],
    record_update: defaultRecordUpdate(),
    flags: [{ type: 'anomaly', severity: 'info', rationale: 'agent parse failure', evidence: [] }],
    anomalies: ['Automated triage agent output could not be parsed; raw patient message retained.'],
    advice: ['Your check-in was saved. Please try sending it again in a few minutes.'],
    escalation: 'none',
    clinician_summary: 'Triage agent failed to produce structured output; raw patient message saved for manual review.',
    notifications: [],
  };
}

/** Extract a JSON object from a string that may contain markdown fences or prose. */
function extractJsonObject(text) {
  if (typeof text !== 'string') return null;
  let s = text.trim();
  // strip markdown fences
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '');
  const start = s.indexOf('{');
  if (start === -1) return null;
  // brace-match from the first '{', respecting strings/escapes
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (esc) { esc = false; continue; }
    if (inStr) {
      if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(s.slice(start, i + 1)); } catch { break; }
      }
    }
  }
  // fallback: first '{' to last '}'
  const end = s.lastIndexOf('}');
  if (end > start) {
    try { return JSON.parse(s.slice(start, end + 1)); } catch { return null; }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Prompt builder
// ---------------------------------------------------------------------------

function compactCheckinForHistory(entry) {
  const a = entry.agent || {};
  return {
    at: entry.at,
    patient_said: entry.patient_message,
    agent: {
      record_update: a.record_update,
      flags: (a.flags || []).map((f) => ({ type: f.type, severity: f.severity, rationale: f.rationale })),
      anomalies: a.anomalies || [],
      follow_up_questions: a.follow_up_questions || [],
      escalation: a.escalation,
      clinician_summary: a.clinician_summary,
    },
  };
}

function truncateMiddle(s, max) {
  if (typeof s !== 'string' || s.length <= max) return s;
  const half = Math.floor((max - 60) / 2);
  return `${s.slice(0, half)}\n\n[... transcript truncated for length ...]\n\n${s.slice(-half)}`;
}

/**
 * Split prompt builder (API transport / prompt caching): returns
 * { system, user } where `system` holds the stable persona/rules/output
 * instructions (byte-identical across patients for a given `opts.stream`,
 * so it caches well) and `user` holds the per-patient chart grounding,
 * note, transcript, AVS, history and the new message.
 * buildPrompt() below joins the two, so the CLI path sees one string.
 */
function buildPromptParts(patient, checkins, newMessage, opts = {}) {
  const stream = opts.stream !== false; // v2 default: plain-text reply + ===RECORD=== + JSON
  const rec = patient.record;
  const p = (rec.patient_context && rec.patient_context.patient) || {};
  const ls = longitudinal(rec);
  const grounding = {
    name: fhirHumanName(p),
    age: ageFromBirthDate(p.birthDate),
    gender: p.gender || 'unknown',
    hurley_stage: extractHurleyStage(rec),
    condition_labels: ls.condition_labels || [],
    medication_labels: ls.medication_labels || [],
    encounter_conditions: extractConditions(rec),
    key_observations: extractObservations(rec, 12),
    care_team: extractCareTeam(rec),
    visit_title: (rec.metadata && rec.metadata.visit_title) || null,
    visit_date: (rec.metadata && rec.metadata.date) || null,
  };
  const history = checkins.slice(-6).map(compactCheckinForHistory);

  const replyLine = '  "reply": "warm, plain-language reply to the patient (no medical jargon, no diagnosis claims)",\n';
  const schemaExample = `{
${stream ? '' : replyLine}  "follow_up_questions": ["0-3 short questions"],
  "record_update": {
    "pain_0_10": 6,
    "symptoms": [{"name": "...", "location": "left axilla", "severity_0_10": 6, "status": "new|worsening|stable|improving|resolved", "quote": "shortest verbatim patient phrase that caused this update"}],
    "sites": ["left axilla"],
    "drainage": "none|serous|purulent|bloody|unknown",
    "new_lesion_count": 1,
    "systemic": ["fever", "fatigue"],
    "triggers": ["friction", "stress"],
    "meds_taken": ["adalimumab on schedule"],
    "med_adherence": "on_track|missed|unknown",
    "functional_impact": "one line",
    "mood": "one line or null"
  },
  "flags": [{"type": "flare|infection|abscess|systemic|med_adherence|mood|anomaly", "severity": "info|watch|urgent|emergency", "rationale": "...", "evidence": ["patient: \\"verbatim quote\\"", "chart: fact from the chart"]}],
  "anomalies": ["oddities vs chart/history"],
  "advice": ["2-4 concrete self-care / next-step items"],
  "escalation": "none|routine_visit|urgent_visit|emergency",
  "clinician_summary": "1-2 sentence SBAR-style line for the doctor",
  "notifications": [{"to": "care-team member name or role", "role": "dermatologist|primary_care|nurse_coordinator|ER", "urgency": "routine|urgent|emergency", "message": "1-2 line SBAR for that recipient"}]
}`;

  const outputInstructions = stream
    ? [
        '=== OUTPUT INSTRUCTIONS (strict) ===',
        'Respond in EXACTLY this format, in this order:',
        '1. The patient-facing reply as PLAIN TEXT (no JSON, no markdown fences, no headings): warm, spoken, 2-4 short sentences, following every patient-facing voice rule above. This text is streamed to the patient as you write it.',
        `2. Then a line containing exactly: ${RECORD_MARKER}`,
        '3. Then a single JSON object — no markdown fences, no prose before or after — with ALL remaining fields, exactly matching this shape (note: NO "reply" field in the JSON; the plain text above IS the reply):',
        schemaExample,
        '',
        'Requirements: "record_update", "flags", "advice", "escalation", "clinician_summary", and "notifications" are mandatory in the JSON. record_update must reflect the CURRENT overall state (carry forward known sites/symptoms from history, updating status), not only what changed in this one message. Use "unknown" / null / [] when the patient has not told you something — do not guess. 0-3 follow_up_questions.',
      ]
    : [
        '=== OUTPUT INSTRUCTIONS (strict) ===',
        'Respond with ONLY a single JSON object — no markdown fences, no prose before or after — exactly matching this shape:',
        schemaExample,
        '',
        'Requirements: "reply", "record_update", "flags", "advice", "escalation", "clinician_summary", and "notifications" are mandatory. record_update must reflect the CURRENT overall state (carry forward known sites/symptoms from history, updating status), not only what changed in this one message. Use "unknown" / null / [] when the patient has not told you something — do not guess. 0-3 follow_up_questions.',
      ];

  const system = [
    'You are Vyrelith, a careful record-keeping triage assistant for a patient with hidradenitis suppurativa (HS).',
    '',
    'Core rules:',
    '- Ground every statement in the chart below or in the patient\'s own words. Never invent chart facts.',
    '- When something does not match the chart or prior check-ins (new undocumented site, atypical drainage, contradictory history), record it under "anomalies" rather than silently accepting or rejecting it.',
    '- Ask follow-up questions instead of assuming when information is missing or ambiguous.',
    '- Speak to the patient in warm, plain language. You do not diagnose and must never claim to.',
    '',
    'Patient-facing voice (apply to "reply", "follow_up_questions", and "advice"; the structured record_update/flags/clinician_summary stay clinical — e.g. drainage:"purulent" is fine there):',
    '- Write like a knowledgeable friend texting back, not a clinic. Warm, spoken, everyday English. Short sentences. The reader may know NOTHING about medicine or this condition — never assume they know what a biologic, Hurley stage, flare protocol, or triage means.',
    '- Zero jargon. If a medical word is unavoidable, explain it in passing in the same sentence, in plain words (e.g. "a tunnel — a little channel under the skin", "your biologic — the weekly injection that calms the immune system down").',
    '- Follow-up questions sound like a caring person asking, not an intake form: "Is it warm when you touch it?" not "Does the lesion exhibit warmth?"',
    '- Say: "chronic auto-inflammatory disease" (you can gloss it: "the kind where the immune system overreacts"), "flares", "drainage", "tunnels", "lesions" (or just "spots"/"bumps" in casual context).',
    '- Never say: "boils", "pus", "infection", "contagious" — except to explicitly reassure that HS is NOT contagious and NOT caused by hygiene.',
    '- Never blame the patient\'s body or choices (weight, smoking, hygiene). Triggers may be recorded clinically in record_update, but the reply never moralizes.',
    '- No diagnosis and no new treatment advice in the reply — self-care and logistics only; for medical decisions, do not answer them yourself: pass the question to the care team via "notifications" and tell the patient you have passed it along.',
    '- Brief: 2-4 short sentences in "reply". No emoji.',
    '- Safety: fever plus spreading redness or red streaks, severe systemic illness, or inability to move a limb -> set "escalation": "emergency" and tell the patient to seek urgent/emergency care now. Fever or significant systemic symptoms with worsening local signs -> at least "urgent_visit".',
    '',
    'Connected care workflow (the patient and their care team are CONNECTED through this system — you can message the care team directly via "notifications"):',
    '- NEVER tell the patient to contact someone as the primary action. YOU notify the right care-team member via "notifications" and SAY SO in the reply (e.g. "I\'ve sent this to Dr. Okonjo\'s team — they\'ll see it today").',
    '- The people you can notify are listed as "care_team" in the chart grounding. Address each notification to a listed member (or their role), with urgency and a 1-2 line SBAR-style message written for that recipient.',
    '- Emergency escalation: notify the ER AND the care team via "notifications" AND tell the patient to go now — both, not either.',
    '',
    'Provenance (patient words -> record changes):',
    '- For each symptom in record_update, set "quote" to the SHORTEST verbatim phrase from the patient\'s messages that caused or supports that entry (omit "quote" only when there is no such phrase, e.g. carried forward unchanged from history).',
    '- Flag "evidence" entries must each be either a verbatim patient quote prefixed exactly `patient: "..."` or a chart fact prefixed exactly `chart: ...`.',
    '',
    'HS-specific guidance (be a realistic HS record-keeper):',
    '- Track affected sites precisely (axillae, groin, inframammary folds, buttocks, inner thighs), left/right.',
    '- Track drainage character (none/serous/purulent/bloody) and whether lesions are new versus known/recurrent at a documented site.',
    '- Keep the patient\'s Hurley stage context in mind when judging severity of a report.',
    '- Track biologic adherence (e.g. adalimumab injection schedule) and other meds; missed doses matter.',
    '- Ask about and record common triggers: friction/clothing, heat and sweating, stress, menses.',
    '- HS carries a real mood and isolation burden; note mood and functional impact without being intrusive.',
    '',
    ...outputInstructions,
    'Symptom/site naming stability: when a symptom or site from CHECK-IN HISTORY is the same lesion/area, REUSE its exact "name" and "location"/site strings verbatim so changes track over time — keep names short and canonical (e.g. "inflamed nodule"), and put descriptors like drainage character or redness in drainage/flags/functional_impact, not in the name. Only change a location string to refine it when the patient clarifies (e.g. adding left/right).',
  ].join('\n');

  const user = [
    '=== PATIENT CHART (FHIR grounding — source of truth) ===',
    JSON.stringify(grounding, null, 2),
    '',
    '=== ENCOUNTER NOTE (most recent visit) ===',
    rec.note || '(none)',
    '',
    '=== VISIT TRANSCRIPT (word-for-word ambient recording of the most recent visit; you may refer to what the clinician and patient actually said) ===',
    truncateMiddle(rec.transcript || '(none)', 16000),
    '',
    '=== AFTER-VISIT SUMMARY ===',
    rec.after_visit_summary || '(none)',
    '',
    '=== CHECK-IN HISTORY (oldest first, up to last 6) ===',
    history.length ? JSON.stringify(history, null, 1) : '(no prior check-ins — this is the first; treat the chart as baseline)',
    '',
    '=== NEW PATIENT MESSAGE ===',
    newMessage,
  ].join('\n');

  return { system, user };
}

/** Joined single-string prompt (CLI transport). Exactly system + '\n\n' + user. */
function buildPrompt(patient, checkins, newMessage, opts = {}) {
  const parts = buildPromptParts(patient, checkins, newMessage, opts);
  return `${parts.system}\n\n${parts.user}`;
}

// ---------------------------------------------------------------------------
// claude -p invocation (+ mock)
// ---------------------------------------------------------------------------

function spawnClaude(prompt, opts = {}) {
  const model = opts.model || CLAUDE_MODEL;
  const timeoutMs = opts.timeoutMs || CLAUDE_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = spawn('claude', ['-p', '--output-format', 'json', '--model', model], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`claude -p timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
    child.stdout.on('data', (d) => { if (out.length < MAX_AGENT_STDOUT) out += d; });
    child.stderr.on('data', (d) => { if (err.length < 65536) err += d; });
    child.on('error', (e) => {
      if (done) return;
      done = true; clearTimeout(timer);
      reject(new Error(`failed to spawn claude: ${e.message}`));
    });
    child.on('close', (code) => {
      if (done) return;
      done = true; clearTimeout(timer);
      if (code !== 0) return reject(new Error(`claude exited ${code}: ${err.slice(0, 500)}`));
      resolve(out);
    });
    child.stdin.on('error', () => {}); // EPIPE if child dies early
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

/**
 * v2 streaming spawn: `claude -p --output-format stream-json --include-partial-messages`.
 * Parses the NDJSON stream and calls onTextDelta(deltaText, accumulatedText) for
 * every assistant text_delta. Resolves { text } — the full accumulated text (or,
 * if no deltas were seen, the final `result` string as a fallback).
 */
function spawnClaudeStream(prompt, opts = {}) {
  const model = opts.model || CLAUDE_MODEL;
  const timeoutMs = opts.timeoutMs || CLAUDE_TIMEOUT_MS;
  const onTextDelta = typeof opts.onTextDelta === 'function' ? opts.onTextDelta : null;
  return new Promise((resolve, reject) => {
    const child = spawn('claude', [
      '-p', '--verbose', '--output-format', 'stream-json', '--include-partial-messages', '--model', model,
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    let err = '';
    let full = '';
    let resultText = null;
    let sawDelta = false;
    let total = 0;
    let done = false;

    function handleLine(line) {
      line = line.trim();
      if (!line) return;
      let obj;
      try { obj = JSON.parse(line); } catch { return; } // tolerate non-JSON noise
      // partial-message events wrap the Messages-API SSE event under .event
      const ev = obj && obj.type === 'stream_event' ? obj.event : (obj && obj.event) || null;
      if (ev && ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string') {
        sawDelta = true;
        full += ev.delta.text;
        if (onTextDelta) {
          try { onTextDelta(ev.delta.text, full); } catch (e) { console.warn(`[stream] onTextDelta failed: ${e.message}`); }
        }
      } else if (obj && obj.type === 'result' && typeof obj.result === 'string') {
        resultText = obj.result; // fallback if partial deltas were unavailable
      }
    }

    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`claude -p (stream) timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      total += d.length;
      if (total > MAX_AGENT_STDOUT) return;
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        handleLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr.on('data', (d) => { if (err.length < 65536) err += d; });
    child.on('error', (e) => {
      if (done) return;
      done = true; clearTimeout(timer);
      reject(new Error(`failed to spawn claude: ${e.message}`));
    });
    child.on('close', (code) => {
      if (done) return;
      done = true; clearTimeout(timer);
      handleLine(buf);
      if (code !== 0) return reject(new Error(`claude exited ${code}: ${err.slice(0, 500)}`));
      resolve({ text: sawDelta ? full : (resultText || full) });
    });
    child.stdin.on('error', () => {}); // EPIPE if child dies early
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

// ---------------------------------------------------------------------------
// Direct Anthropic API transport (used when ANTHROPIC_API_KEY is set)
// ---------------------------------------------------------------------------

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';
const API_MAX_TOKENS = 8000;

/** CLI aliases -> API model ids; full 'claude-…' ids pass through untouched. */
const API_MODEL_IDS = {
  opus: 'claude-opus-4-8',
  sonnet: 'claude-sonnet-5',
  haiku: 'claude-haiku-4-5',
};

function apiModelId(alias) {
  if (typeof alias === 'string' && alias.startsWith('claude-')) return alias;
  return API_MODEL_IDS[alias] || API_MODEL_IDS.opus;
}

/**
 * Incremental SSE frame parser. Feed raw chunks via push(); frames are split
 * on '\n\n' (frames may arrive split across chunks). For each complete frame
 * the `data:` payload is JSON-parsed and onEvent(eventName, data) is called.
 */
function createSSEParser(onEvent) {
  let buf = '';
  const emitFrame = (frame) => {
    let event = 'message';
    const dataLines = [];
    for (const line of frame.split('\n')) {
      if (line.startsWith('event:')) event = line.slice('event:'.length).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).replace(/^ /, ''));
    }
    if (!dataLines.length) return;
    let data;
    try { data = JSON.parse(dataLines.join('\n')); } catch { return; } // tolerate non-JSON frames (pings)
    onEvent(event, data);
  };
  return {
    push(chunk) {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        emitFrame(buf.slice(0, i));
        buf = buf.slice(i + 2);
      }
    },
    flush() {
      if (buf.trim()) emitFrame(buf);
      buf = '';
    },
  };
}

/**
 * Build a Messages API request body. Accepts either a plain prompt string
 * (goes entirely into the user turn) or { system, user } parts — the system
 * part is sent as a cache_control:ephemeral system block so the stable
 * persona/rules prefix is cached across patients.
 */
function anthropicRequestBody(promptOrParts, { model, maxTokens, stream }) {
  const parts = typeof promptOrParts === 'string'
    ? { system: null, user: promptOrParts }
    : (promptOrParts || {});
  const body = {
    model,
    max_tokens: maxTokens || API_MAX_TOKENS,
    stream: !!stream,
    messages: [{ role: 'user', content: String(parts.user || '') }],
  };
  if (parts.system) {
    body.system = [{ type: 'text', text: parts.system, cache_control: { type: 'ephemeral' } }];
  }
  return body;
}

function anthropicHeaders() {
  return {
    'x-api-key': anthropicApiKey(),
    'anthropic-version': ANTHROPIC_VERSION,
    'content-type': 'application/json',
  };
}

async function rejectNon200(res) {
  let snippet = '';
  try { snippet = (await res.text()).slice(0, 500); } catch {}
  throw new Error(`anthropic API HTTP ${res.status}: ${snippet}`);
}

/**
 * Streaming Messages API call. Calls onTextDelta(deltaText, accumulatedText)
 * for every content_block_delta/text_delta; resolves { text } on message_stop.
 * Rejects on HTTP != 200 (with a body snippet), on `error` events, and on a
 * 180s AbortController timeout.
 */
async function streamClaudeAPI(promptOrParts, opts = {}) {
  const model = opts.model || apiModelId(CLAUDE_MODEL);
  const timeoutMs = opts.timeoutMs || CLAUDE_TIMEOUT_MS;
  const onTextDelta = typeof opts.onTextDelta === 'function' ? opts.onTextDelta : null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res;
    try {
      res = await fetch(ANTHROPIC_API_URL, {
        method: 'POST',
        headers: anthropicHeaders(),
        body: JSON.stringify(anthropicRequestBody(promptOrParts, { model, maxTokens: opts.maxTokens, stream: true })),
        signal: controller.signal,
      });
    } catch (e) {
      if (controller.signal.aborted) throw new Error(`anthropic API stream timed out after ${timeoutMs / 1000}s`);
      throw e;
    }
    if (res.status !== 200) await rejectNon200(res);

    let full = '';
    let stopped = false;
    let streamError = null;
    const parser = createSSEParser((event, data) => {
      const type = (data && data.type) || event;
      if (type === 'content_block_delta' && data.delta && data.delta.type === 'text_delta' && typeof data.delta.text === 'string') {
        full += data.delta.text;
        if (onTextDelta) {
          try { onTextDelta(data.delta.text, full); } catch (e) { console.warn(`[api-stream] onTextDelta failed: ${e.message}`); }
        }
      } else if (type === 'message_stop') {
        stopped = true;
      } else if (type === 'error') {
        const detail = data && (data.error ? `${data.error.type || 'error'}: ${data.error.message || ''}` : JSON.stringify(data));
        streamError = new Error(`anthropic API stream error event: ${String(detail).slice(0, 300)}`);
      }
    });

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    try {
      for (;;) {
        let step;
        try {
          step = await reader.read();
        } catch (e) {
          if (controller.signal.aborted) throw new Error(`anthropic API stream timed out after ${timeoutMs / 1000}s`);
          throw e;
        }
        if (step.done) break;
        parser.push(decoder.decode(step.value, { stream: true }));
        if (streamError) throw streamError;
        if (stopped) break;
      }
    } finally {
      try { await reader.cancel(); } catch {}
    }
    parser.flush();
    if (streamError) throw streamError;
    if (!stopped) throw new Error('anthropic API stream ended without message_stop');
    return { text: full };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Non-streaming Messages API call (retry path + trace generation). Resolves
 * the concatenated text of all `text` content blocks.
 */
async function callClaudeAPIOnce(promptOrParts, opts = {}) {
  const model = opts.model || apiModelId(CLAUDE_MODEL);
  const timeoutMs = opts.timeoutMs || CLAUDE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res;
    try {
      res = await fetch(ANTHROPIC_API_URL, {
        method: 'POST',
        headers: anthropicHeaders(),
        body: JSON.stringify(anthropicRequestBody(promptOrParts, { model, maxTokens: opts.maxTokens, stream: false })),
        signal: controller.signal,
      });
    } catch (e) {
      if (controller.signal.aborted) throw new Error(`anthropic API call timed out after ${timeoutMs / 1000}s`);
      throw e;
    }
    if (res.status !== 200) await rejectNon200(res);
    const msg = await res.json();
    const text = (Array.isArray(msg && msg.content) ? msg.content : [])
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('');
    if (!text) throw new Error(`anthropic API returned no text content (stop_reason: ${(msg && msg.stop_reason) || 'unknown'})`);
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function callClaudeOnce(prompt) {
  const stdout = await spawnClaude(prompt);
  let outer;
  try { outer = JSON.parse(stdout); } catch {
    throw new Error('claude stdout was not valid JSON');
  }
  const result = outer && typeof outer.result === 'string' ? outer.result : null;
  if (result == null) throw new Error('claude output missing .result string');
  const obj = extractJsonObject(result);
  const norm = normalizeAgent(obj);
  if (!norm) throw new Error('agent JSON missing/invalid required keys');
  return norm;
}

function mockAgent(patient, checkins, message) {
  const m = message.toLowerCase();
  const fever = /fever|feverish|chills|temperature|102|101|100\.4/.test(m);
  const painMatch = /(\d{1,2})\s*(?:\/\s*10|out of 10)/.exec(m) || /pain[^0-9]{0,20}(\d{1,2})\b/.exec(m);
  let pain = painMatch ? Math.min(10, parseInt(painMatch[1], 10)) : (fever ? 7 : 4);

  const sites = [];
  if (/axilla|armpit|underarm/.test(m)) sites.push(/right/.test(m) ? 'right axilla' : 'left axilla');
  if (/groin/.test(m)) sites.push(/right/.test(m) ? 'right groin' : 'left groin');
  if (/thigh/.test(m)) sites.push('inner thigh');
  if (/breast|inframammary/.test(m)) sites.push('inframammary fold');
  if (/buttock/.test(m)) sites.push('left buttock');
  if (!sites.length) sites.push('left axilla');

  const drainage = /pus|purulent|yellow|drain/.test(m) ? 'purulent' : (/blood/.test(m) ? 'bloody' : (/leak|fluid|weep/.test(m) ? 'serous' : 'none'));

  // provenance: shortest verbatim patient phrase (first clause of the message)
  const quote = (message.split(/(?<=[.!?])\s+/)[0] || message).trim().slice(0, 90);
  const team = extractCareTeam(patient.record);
  const lead = team[0];

  const agent = {
    reply: fever
      ? `Thank you for telling me — a fever alongside a flare is something we take seriously. I've sent this to ${lead.name} right away, so they'll see it today. If you notice redness spreading, red streaks, or you feel much worse, please seek urgent care right away.`
      : `Thanks for checking in — I've updated your record with what you described and your care team can see it. It sounds uncomfortable, and it makes sense to keep a close eye on it over the next day or two.`,
    follow_up_questions: fever
      ? ['Have you taken your temperature, and if so what was it?', 'Is any redness spreading beyond the lesion, or do you see red streaks?']
      : ['Is the area draining at all, and if so what does it look like?', 'Have you been able to take your medications as scheduled this week?'],
    record_update: {
      pain_0_10: pain,
      symptoms: sites.map((s) => ({ name: 'painful nodule', location: s, severity_0_10: pain, status: fever ? 'worsening' : 'stable', quote })),
      sites,
      drainage,
      new_lesion_count: /new (?:bump|lesion|nodule|spot)/.test(m) ? 1 : 0,
      systemic: fever ? ['fever'] : [],
      triggers: /stress/.test(m) ? ['stress'] : (/heat|sweat/.test(m) ? ['heat'] : []),
      meds_taken: [],
      med_adherence: /missed|forgot|skipped/.test(m) ? 'missed' : 'unknown',
      functional_impact: /work|sleep|walk/.test(m) ? 'Interfering with daily activities per patient report.' : 'Not reported.',
      mood: /down|sad|alone|isolat|depress/.test(m) ? 'Patient reports low mood.' : null,
    },
    flags: fever
      ? [{ type: 'infection', severity: 'urgent', rationale: 'Fever reported alongside active HS lesion — possible infection.', evidence: [`patient: "${quote}"`, 'chart: active HS documented at known sites.'] }]
      : [{ type: 'flare', severity: 'watch', rationale: 'Active symptoms at known HS site.', evidence: [`patient: "${quote}"`] }],
    anomalies: [],
    advice: fever
      ? ['Take and record your temperature every few hours.', 'Watch for spreading redness or red streaks — go to urgent care immediately if they appear.', 'Your dermatology team has been notified and will be in touch today — keep your phone handy.']
      : ['Use a warm compress on the area for 10 minutes a few times a day.', 'Wear loose, breathable clothing to reduce friction.', 'Keep taking your medications as scheduled.'],
    escalation: fever ? 'urgent_visit' : 'none',
    clinician_summary: fever
      ? `Patient reports fever with active HS symptoms (pain ${pain}/10, ${sites.join(', ')}); possible infection — urgent visit recommended.`
      : `Routine HS check-in: pain ${pain}/10 at ${sites.join(', ')}, drainage ${drainage}; no systemic symptoms reported.`,
    notifications: fever
      ? [{ to: lead.name, role: lead.role, urgency: 'urgent', message: `Fever with active HS flare (pain ${pain}/10, ${sites.join(', ')}); possible infection. Requesting same-day review.` }]
      : [],
  };
  return agent;
}

/**
 * v2 streaming agent runner. Streams the pre-marker reply text through
 * onTextDelta(deltaText, accumulatedText); on stream end, splits on
 * ===RECORD===, parses the JSON tail, and sets agent.reply = streamed text.
 * If the tail fails to parse: ONE non-streaming retry (old full-JSON output
 * instructions), then a degraded entry.
 */
async function runAgentStream(patient, checkins, message, onTextDelta) {
  const api = useApiTransport();
  try {
    let text;
    if (api) {
      const parts = buildPromptParts(patient, checkins, message, { stream: true });
      try {
        ({ text } = await streamClaudeAPI(parts, { onTextDelta, model: apiModelId(CLAUDE_MODEL) }));
      } catch (eApi) {
        // API unavailable (credits, auth, outage) — fall back to CLI streaming
        // (billed on the Claude plan) rather than degrading the check-in.
        console.warn(`[agent] API stream failed (${String(eApi.message).slice(0, 120)}); falling back to CLI streaming`);
        const prompt = buildPrompt(patient, checkins, message, { stream: true });
        ({ text } = await spawnClaudeStream(prompt, { onTextDelta }));
      }
    } else {
      const prompt = buildPrompt(patient, checkins, message, { stream: true });
      ({ text } = await spawnClaudeStream(prompt, { onTextDelta }));
    }
    const idx = text.indexOf(RECORD_MARKER);
    if (idx === -1) throw new Error(`no ${RECORD_MARKER} marker in stream output`);
    const pre = text.slice(0, idx).trim();
    const obj = extractJsonObject(text.slice(idx + RECORD_MARKER.length));
    if (!obj) throw new Error('record JSON tail failed to parse');
    obj.reply = pre || (typeof obj.reply === 'string' ? obj.reply : '');
    const norm = normalizeAgent(obj);
    if (!norm) throw new Error('agent JSON missing/invalid required keys');
    return norm;
  } catch (e1) {
    console.warn(`[agent] streaming attempt failed: ${e1.message}; retrying once non-streaming`);
    try {
      if (api) {
        try {
          const parts = buildPromptParts(patient, checkins, message, { stream: false });
          const raw = await callClaudeAPIOnce(parts, { model: apiModelId(CLAUDE_MODEL) });
          const obj = extractJsonObject(raw);
          const norm = normalizeAgent(obj);
          if (!norm) throw new Error('agent JSON missing/invalid required keys');
          return norm;
        } catch (eApi2) {
          console.warn(`[agent] API retry failed (${String(eApi2.message).slice(0, 120)}); falling back to CLI`);
        }
      }
      return await callClaudeOnce(buildPrompt(patient, checkins, message, { stream: false }));
    } catch (e2) {
      console.warn(`[agent] retry failed: ${e2.message}; returning degraded entry`);
      return degradedAgent();
    }
  }
}

// ---------------------------------------------------------------------------
// Agent traces (v2 §3 — clinician-only, async)
// ---------------------------------------------------------------------------

const TRACE_TAGS = ['intake', 'chart', 'signals', 'criteria', 'route', 'safety'];

function buildTracePrompt(patient, priorCheckins, message, agent) {
  const rec = patient.record;
  const ls = longitudinal(rec);
  const groundingSummary = {
    patient: fhirHumanName((rec.patient_context && rec.patient_context.patient) || {}),
    hurley_stage: extractHurleyStage(rec),
    conditions: ls.condition_labels || [],
    medications: ls.medication_labels || [],
    care_team: extractCareTeam(rec),
    visit_title: (rec.metadata && rec.metadata.visit_title) || null,
  };
  const priors = priorCheckins.slice(-6).map((c) =>
    `${c.at}: ${(c.agent && c.agent.clinician_summary) || '(no summary)'}`);

  return [
    'You are reconstructing, for a clinician audit view, the reasoning trace of a triage agent that just processed an HS (hidradenitis suppurativa) patient check-in.',
    '',
    '=== CHART GROUNDING SUMMARY ===',
    JSON.stringify(groundingSummary, null, 2),
    '',
    '=== PRIOR CHECK-INS (one line each, oldest first) ===',
    priors.length ? priors.join('\n') : '(none — this was the first check-in)',
    '',
    '=== PATIENT MESSAGE (this check-in) ===',
    message,
    '',
    '=== AGENT FINAL OUTPUT (what the agent actually decided) ===',
    JSON.stringify(agent, null, 1),
    '',
    '=== TASK ===',
    'Reconstruct how the agent plausibly got from those inputs to that output, as 5-7 ordered steps. Use these step titles/tags in this order (merge or drop a step only if genuinely inapplicable, staying within 5-7):',
    '1. "PARSE INTAKE" (tag "intake") — what was extracted from the patient\'s words.',
    '2. "READ CHART" (tag "chart") — which chart facts were pulled in.',
    '3. "WEAVE SIGNALS" (tag "signals") — how message + chart + history were combined.',
    '4. "APPLY CRITERIA" (tag "criteria") — how flags/escalation thresholds were applied.',
    '5. "ROUTE & NOTIFY" (tag "route") — who was notified and why.',
    '6. "SAFETY" (tag "safety") — safety-netting given to the patient.',
    '',
    'Rules:',
    '- Be HONEST to what the agent actually did (its final output is above). If the agent missed something, ignored evidence, or should have asked a question, say so in the relevant step\'s detail — critique is welcome.',
    '- Each step\'s "citations" must mix verbatim patient quotes, each prefixed exactly `patient: "..."`, and chart facts, each prefixed exactly `chart: ...`. Only quote words the patient actually wrote and facts actually in the grounding.',
    '- "detail" is 1-3 plain sentences for a clinician.',
    '',
    'Output ONLY this JSON object — no markdown fences, no prose before or after:',
    '{"steps": [{"title": "PARSE INTAKE", "tag": "intake", "detail": "...", "citations": ["patient: \\"...\\"", "chart: ..."]}]}',
  ].join('\n');
}

function normalizeTraceSteps(obj) {
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.steps) || !obj.steps.length) return null;
  const steps = obj.steps
    .filter((s) => s && typeof s === 'object')
    .slice(0, 10)
    .map((s) => ({
      title: String(s.title || ''),
      tag: TRACE_TAGS.includes(String(s.tag)) ? String(s.tag) : 'signals',
      detail: String(s.detail || ''),
      citations: Array.isArray(s.citations) ? s.citations.map(String) : [],
    }))
    .filter((s) => s.title && s.detail);
  return steps.length ? steps : null;
}

/** Canned 6-step trace for MOCK_AGENT=1 (synchronous). */
function mockTrace(patient, message, agent) {
  const ls = longitudinal(patient.record);
  const ru = agent.record_update || {};
  const quote = (message.split(/(?<=[.!?])\s+/)[0] || message).trim().slice(0, 90);
  const conds = (ls.condition_labels || []).slice(0, 3).join(', ') || 'HS';
  const meds = (ls.medication_labels || []).slice(0, 3).join(', ') || '(none listed)';
  const team = extractCareTeam(patient.record);
  return [
    { title: 'PARSE INTAKE', tag: 'intake', detail: `Extracted pain ${ru.pain_0_10 ?? '?'}/10, sites [${(ru.sites || []).join(', ')}], drainage "${ru.drainage}" and systemic [${(ru.systemic || []).join(', ') || 'none'}] from the patient's own words.`, citations: [`patient: "${quote}"`] },
    { title: 'READ CHART', tag: 'chart', detail: `Grounded against documented conditions and current medications; Hurley stage ${extractHurleyStage(patient.record)} kept in mind when judging severity.`, citations: [`chart: conditions — ${conds}`, `chart: medications — ${meds}`] },
    { title: 'WEAVE SIGNALS', tag: 'signals', detail: 'Compared this report to the chart baseline and prior check-ins; matched symptoms by name+location so severity tracks over time.', citations: [`patient: "${quote}"`, `chart: Hurley stage ${extractHurleyStage(patient.record)}`] },
    { title: 'APPLY CRITERIA', tag: 'criteria', detail: `Applied flare/infection thresholds: ${agent.flags.length} flag(s) raised, escalation "${agent.escalation}".`, citations: (agent.flags[0] && agent.flags[0].evidence) || [] },
    { title: 'ROUTE & NOTIFY', tag: 'route', detail: agent.notifications.length ? `Notified ${agent.notifications.map((n) => `${n.to} (${n.urgency})`).join(', ')} directly through the connected workflow and told the patient so.` : `No care-team notification required at this severity; record visible to ${team[0].name}.`, citations: [`chart: care team — ${team.map((t) => t.name).join(', ')}`] },
    { title: 'SAFETY', tag: 'safety', detail: 'Gave the patient concrete watch-for signs (spreading redness, red streaks, feeling much worse) and when to seek urgent care.', citations: [`patient: "${quote}"`] },
  ];
}

/**
 * Fire-and-forget trace generation. Re-reads the record file and sets `trace`
 * on the entry matched by `at` (pending -> ready|failed). Never blocks the
 * patient response.
 */
function generateTrace(patientId, at, patient, priorCheckins, message, agent) {
  const finish = (status, steps) => {
    try {
      const checkins = readCheckins(patientId);
      const entry = checkins.find((c) => c.at === at);
      if (!entry) return;
      entry.trace = { status, steps };
      writeCheckins(patientId, checkins);
      console.log(`[trace] ${patientId} @ ${at}: ${status} (${steps.length} step(s))`);
    } catch (e) {
      console.warn(`[trace] failed to persist trace for ${patientId} @ ${at}: ${e.message}`);
    }
  };
  if (MOCK_AGENT) {
    finish('ready', mockTrace(patient, message, agent));
    return;
  }
  const prompt = buildTracePrompt(patient, priorCheckins, message, agent);
  const viaCli = () =>
    spawnClaude(prompt, { model: CLAUDE_TRACE_MODEL, timeoutMs: TRACE_TIMEOUT_MS }).then((stdout) => {
      const outer = JSON.parse(stdout);
      const result = outer && typeof outer.result === 'string' ? outer.result : null;
      if (result == null) throw new Error('claude output missing .result string');
      return result;
    });
  const traceText = useApiTransport()
    ? callClaudeAPIOnce(prompt, { model: apiModelId(CLAUDE_TRACE_MODEL), timeoutMs: TRACE_TIMEOUT_MS }).catch((eApi) => {
        console.warn(`[trace] API failed (${String(eApi.message).slice(0, 120)}); falling back to CLI`);
        return viaCli();
      })
    : viaCli();
  traceText
    .then((result) => {
      const steps = normalizeTraceSteps(extractJsonObject(result || ''));
      if (!steps) throw new Error('trace JSON missing/invalid steps');
      finish('ready', steps);
    })
    .catch((e) => {
      console.warn(`[trace] generation failed for ${patientId} @ ${at}: ${e.message}`);
      finish('failed', []);
    });
}

// ---------------------------------------------------------------------------
// API views
// ---------------------------------------------------------------------------

function patientListItem(patientId, entry) {
  const rec = entry.record;
  const p = (rec.patient_context && rec.patient_context.patient) || {};
  const ls = longitudinal(rec);
  const checkins = readCheckins(patientId);
  const last = checkins[checkins.length - 1] || null;
  const item = {
    id: patientId,
    name: fhirHumanName(p),
    age: ageFromBirthDate(p.birthDate),
    gender: p.gender || 'unknown',
    hurley_stage: extractHurleyStage(rec),
    conditions: ls.condition_labels || [],
    medications: ls.medication_labels || [],
    visit_title: (rec.metadata && rec.metadata.visit_title) || null,
    last_checkin_at: last ? last.at : null,
    open_flags: last && last.agent && Array.isArray(last.agent.flags) ? last.agent.flags.length : 0,
    escalation: (last && last.agent && last.agent.escalation) || 'none',
  };
  if (entry.sample) item.sample = true;
  return item;
}

function patientDetail(patientId, entry) {
  const rec = entry.record;
  const p = (rec.patient_context && rec.patient_context.patient) || {};
  const ls = longitudinal(rec);
  const checkins = readCheckins(patientId);
  const deltas = checkins.map((c, i) => deltaForEntries(i > 0 ? checkins[i - 1] : null, c));
  const detail = {
    id: patientId,
    demographics: {
      name: fhirHumanName(p),
      age: ageFromBirthDate(p.birthDate),
      gender: p.gender || 'unknown',
    },
    fhir: {
      patient: {
        resourceType: 'Patient',
        id: p.id,
        name: p.name,
        gender: p.gender,
        birthDate: p.birthDate,
      },
      conditions: (ls.condition_labels && ls.condition_labels.length)
        ? ls.condition_labels.map((label) => {
            const enc = extractConditions(rec).find((c) => c.display === label);
            return enc || { display: label, clinical_status: null, onset: null };
          })
        : extractConditions(rec),
      medications: ls.medication_labels || [],
      observations_recent: extractObservations(rec, 12),
      encounter_note: rec.note || null,
      after_visit_summary: rec.after_visit_summary || null,
      visit_title: (rec.metadata && rec.metadata.visit_title) || null,
      visit_date: (rec.metadata && rec.metadata.date) || null,
      hurley_stage: extractHurleyStage(rec),
      care_team: extractCareTeam(rec),
    },
    checkins,
    deltas,
  };
  if (entry.sample) detail.sample = true;
  return detail;
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function sseWrite(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch {}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readBody(req, res) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    let aborted = false;
    req.on('data', (c) => {
      if (aborted) return;
      size += c.length;
      if (size > MAX_BODY) {
        aborted = true;
        sendJson(res, 413, { error: 'body too large (limit 1MB)' });
        req.destroy();
        resolve(null);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!aborted) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', () => { if (!aborted) resolve(null); });
  });
}

const FALLBACK_HTML = '<!doctype html><html><head><meta charset="utf-8"><title>Vyrelith</title></head><body style="font-family:sans-serif;padding:3rem;background:#eae4da;color:#2b2430"><h1>Vyrelith</h1><p>Frontend not built yet — the API is live at <code>/api/patients</code>.</p></body></html>';

function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { rel = pathname; }
  if (rel === '/') rel = '/index.html';
  const resolved = path.normalize(path.join(PUBLIC_DIR, rel));
  if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
    sendJson(res, 404, { error: 'not found' });
    return 404;
  }
  let data;
  try { data = fs.readFileSync(resolved); } catch {
    if (rel === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(FALLBACK_HTML);
      return 200;
    }
    sendJson(res, 404, { error: 'not found' });
    return 404;
  }
  const type = MIME[path.extname(resolved).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length });
  res.end(data);
  return 200;
}

async function handle(req, res) {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = url.pathname;

  // ---- API ----
  if (pathname === '/api/health' && req.method === 'GET') {
    ensureDataset();
    const api = useApiTransport();
    sendJson(res, 200, {
      ok: true,
      dataset_loaded: dataset.patients.size,
      transport: api ? 'api' : 'cli',
      model: api ? apiModelId(CLAUDE_MODEL) : `claude -p ${CLAUDE_MODEL}`,
      trace_model: api ? apiModelId(CLAUDE_TRACE_MODEL) : `claude -p ${CLAUDE_TRACE_MODEL}`,
      mock: MOCK_AGENT,
    });
    return 200;
  }

  if (pathname === '/api/patients' && req.method === 'GET') {
    ensureDataset();
    const list = [...dataset.patients.entries()].map(([id, entry]) => patientListItem(id, entry));
    sendJson(res, 200, list);
    return 200;
  }

  const patientMatch = /^\/api\/patients\/([^/]+)$/.exec(pathname);
  if (patientMatch && req.method === 'GET') {
    ensureDataset();
    const id = decodeURIComponent(patientMatch[1]);
    const entry = dataset.patients.get(id);
    if (!entry) { sendJson(res, 404, { error: `unknown patient: ${id}` }); return 404; }
    sendJson(res, 200, patientDetail(id, entry));
    return 200;
  }

  if (pathname === '/api/checkins' && req.method === 'POST') {
    ensureDataset();
    const raw = await readBody(req, res);
    if (raw === null) return 413;
    let body;
    try { body = JSON.parse(raw || '{}'); } catch {
      sendJson(res, 400, { error: 'invalid JSON body' }); return 400;
    }
    const patientId = body.patientId;
    const message = body.message;
    if (typeof patientId !== 'string' || !patientId || typeof message !== 'string' || !message.trim()) {
      sendJson(res, 400, { error: 'body must be { "patientId": "...", "message": "..." }' }); return 400;
    }
    const entry = dataset.patients.get(patientId);
    if (!entry) { sendJson(res, 404, { error: `unknown patient: ${patientId}` }); return 404; }
    const msg = message.trim();

    // ---- v2: SSE response (reply_delta* -> done | error) ----
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    // heartbeat comments so proxies don't kill the stream while the agent thinks
    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) { try { res.write(': ping\n\n'); } catch {} }
    }, HEARTBEAT_MS);

    try {
      const checkins = readCheckins(patientId);
      let agent;
      let sentChars = 0; // chars of reply text already streamed

      if (MOCK_AGENT) {
        agent = mockAgent(entry, checkins, msg);
        const tokens = agent.reply.match(/\S+\s*/g) || [agent.reply];
        for (const t of tokens) {
          sseWrite(res, 'reply_delta', { text: t });
          sentChars += t.length;
          await sleep(40);
        }
      } else {
        let markerSeen = false;
        agent = await runAgentStream(entry, checkins, msg, (_delta, full) => {
          if (markerSeen) return;
          const idx = full.indexOf(RECORD_MARKER);
          if (idx !== -1) {
            markerSeen = true;
            if (idx > sentChars) { sseWrite(res, 'reply_delta', { text: full.slice(sentChars, idx) }); sentChars = idx; }
            return;
          }
          // hold back a small tail so a partially-generated marker never streams
          const safe = full.length - MARKER_TAIL;
          if (safe > sentChars) { sseWrite(res, 'reply_delta', { text: full.slice(sentChars, safe) }); sentChars = safe; }
        });
        if (sentChars === 0 && agent.reply) {
          // nothing streamed (no partial deltas, or the non-streaming retry ran)
          sseWrite(res, 'reply_delta', { text: agent.reply });
        }
      }

      const checkin = {
        at: new Date().toISOString(),
        patient_message: msg,
        agent,
        trace: MOCK_AGENT
          ? { status: 'ready', steps: mockTrace(entry, msg, agent) } // synchronous canned trace
          : { status: 'pending', steps: [] },
      };
      const prev = checkins[checkins.length - 1] || null;
      checkins.push(checkin);
      writeCheckins(patientId, checkins);
      const delta = deltaForEntries(prev, checkin);
      sseWrite(res, 'done', { checkin, delta });
      if (!MOCK_AGENT) {
        // fire-and-forget: the patient response never waits on the trace
        generateTrace(patientId, checkin.at, entry, checkins.slice(0, -1), msg, agent);
      }
    } catch (e) {
      console.error(`[checkins] ${e.stack || e}`);
      sseWrite(res, 'error', { message: 'internal error running check-in' });
    } finally {
      clearInterval(heartbeat);
      try { res.end(); } catch {}
    }
    return 200;
  }

  if (pathname.startsWith('/api/')) {
    sendJson(res, 404, { error: 'not found' });
    return 404;
  }

  // ---- static ----
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'method not allowed' });
    return 405;
  }
  return serveStatic(req, res, pathname);
}

function createServer() {
  return http.createServer((req, res) => {
    const started = Date.now();
    Promise.resolve(handle(req, res))
      .then((status) => {
        console.log(`${new Date().toISOString()} ${req.method} ${req.url} ${status || res.statusCode} ${Date.now() - started}ms`);
      })
      .catch((e) => {
        console.error(`[error] ${req.method} ${req.url}: ${e.stack || e}`);
        if (!res.headersSent) sendJson(res, 500, { error: 'internal server error' });
        else try { res.end(); } catch {}
        console.log(`${new Date().toISOString()} ${req.method} ${req.url} 500 ${Date.now() - started}ms`);
      });
  });
}

if (require.main === module) {
  ensureDataset();
  const server = createServer();
  server.listen(PORT, () => {
    console.log(`Vyrelith backend listening on http://localhost:${PORT} (mock agent: ${MOCK_AGENT ? 'ON' : 'off'}, transport: ${transportLabel()})`);
  });
}

module.exports = {
  computeDelta,
  deltaForEntries,
  extractJsonObject,
  normalizeAgent,
  normalizeTraceSteps,
  buildPrompt,
  buildPromptParts,
  buildTracePrompt,
  createSSEParser,
  streamClaudeAPI,
  callClaudeAPIOnce,
  apiModelId,
  extractHurleyStage,
  extractCareTeam,
  createServer,
};
