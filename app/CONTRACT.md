# Vyrelith HS Triage — Shared Contract

Vyrelith is a private symptom-tracking + flare-triage app for people living with
**hidradenitis suppurativa (HS)**. Flow: a patient checks in in their own words →
the agent (Claude, called via the `claude -p` CLI) reads their FHIR chart + check-in
history → updates the record, asks follow-up questions, gives advice, and flags
flares / oddities / anomalies. Clinicians see a **delta view**: what changed since
the previous update.

## File layout (all under `/Users/amberkhan/Downloads/vyrelith/app/`)

- `server.js` — zero-dependency Node HTTP server, port **7788**. Serves `public/` and the API.
- `data/synthetic-ambient-fhir-hs-10.jsonl` — 10 generated HS records (same schema as `../synthetic-ambient-fhir-25/schema.json`).
- `data/records/<patientId>.json` — per-patient check-in state: `{ "checkins": [CheckinEntry, ...] }` (oldest first).
- `public/index.html` — landing: pick Patient view or Clinician view.
- `public/patient.html` — patient check-in chat.
- `public/clinician.html` — clinician delta/review view.

## API (JSON everywhere; server computes deltas)

### GET /api/patients
```json
[{ "id": "…", "name": "…", "age": 34, "gender": "female", "hurley_stage": "II",
   "conditions": ["…"], "medications": ["…"], "visit_title": "…",
   "last_checkin_at": "ISO-8601 | null", "open_flags": 2, "escalation": "none" }]
```

### GET /api/patients/:id
```json
{ "id": "…", "demographics": { "name": "…", "age": 34, "gender": "…" },
  "fhir": { "patient": {...}, "conditions": [...], "medications": [...],
            "observations_recent": [...], "encounter_note": "SOAP markdown",
            "after_visit_summary": "…", "visit_title": "…", "visit_date": "…" },
  "checkins": [CheckinEntry, ...],
  "deltas": [Delta, ...] }
```

### POST /api/checkins  — body `{ "patientId": "…", "message": "…" }`
Runs the triage agent (`claude -p`), persists a CheckinEntry, returns:
```json
{ "checkin": CheckinEntry, "delta": Delta }
```
Answers to follow-up questions are just sent as another POST /api/checkins message
(the agent sees prior turns in history).

### CheckinEntry (this exact shape is what the agent must return, plus server-added fields)
```json
{
  "at": "ISO-8601 (server adds)",
  "patient_message": "verbatim (server adds)",
  "agent": {
    "reply": "warm, plain-language reply to the patient (no medical jargon, no diagnosis claims)",
    "follow_up_questions": ["0–3 short questions"],
    "record_update": {
      "pain_0_10": 6,
      "symptoms": [{ "name": "…", "location": "left axilla", "severity_0_10": 6,
                     "status": "new|worsening|stable|improving|resolved" }],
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
    "flags": [{ "type": "flare|infection|abscess|systemic|med_adherence|mood|anomaly",
                "severity": "info|watch|urgent|emergency",
                "rationale": "…",
                "evidence": ["chart or message facts backing it"] }],
    "anomalies": ["oddities vs chart/history, e.g. new site never documented, atypical drainage"],
    "advice": ["2–4 concrete self-care / next-step items"],
    "escalation": "none|routine_visit|urgent_visit|emergency",
    "clinician_summary": "1–2 sentence SBAR-style line for the doctor"
  }
}
```

### Delta (server-computed between consecutive checkins; first checkin diffs against the FHIR baseline)
```json
{
  "at": "ISO of the newer checkin",
  "against": "ISO of previous checkin | \"baseline\"",
  "changes": [{ "field": "pain_0_10", "label": "Pain", "before": 4, "after": 7,
                "direction": "worse|better|same|new|resolved" }],
  "new_flags": [Flag], "cleared_flags": [Flag],
  "escalation_change": { "before": "none", "after": "urgent_visit" }
}
```
Delta fields covered: pain, per-symptom severity (matched by name+location), sites
added/removed, drainage, new_lesion_count, systemic list, med_adherence, escalation.

## `claude -p` integration (backend)

- Spawn: `claude -p --output-format json --model sonnet` with the **prompt on stdin**.
- Timeout 120s. Parse stdout as JSON → take `.result` (a string) → extract the JSON
  object (strip ``` fences if present) → validate required keys; on failure retry once,
  then return a degraded entry (`reply` apologizing, `flags:[{type:"anomaly",severity:"info",rationale:"agent parse failure"}]`).
- The prompt must include: (1) the patient's FHIR grounding — condition labels, meds,
  key observations, the encounter note + AVS from their dataset record; (2) the last
  up-to-6 checkins (agent JSON compacted); (3) the new message; (4) strict instructions
  to answer **ONLY** with the CheckinEntry `agent` JSON object, to behave like a careful
  record-keeper (never invent chart facts, mark uncertainties as anomalies, ask questions
  when data is missing rather than assume), and safety rules (fever+spreading redness /
  severe systemic symptoms → escalate; never claim to diagnose; advise ER for emergencies).

## V2 CHANGES (authoritative; supersedes conflicting v1 text above)

### 1. Streaming check-ins
POST /api/checkins responds as **SSE** (`Content-Type: text/event-stream`). Events:
- `event: reply_delta` · `data: {"text":"..."}` — incremental patient-facing reply text
- `event: done` · `data: {"checkin": CheckinEntry, "delta": Delta}` — final, after persistence
- `event: error` · `data: {"message":"..."}`
Model output format change: the agent writes the patient-facing reply as PLAIN TEXT first
(streamed as it generates), then a line containing exactly `===RECORD===`, then the JSON
object with ALL remaining fields (follow_up_questions, record_update, flags, anomalies,
advice, escalation, clinician_summary, notifications). Server splits on the marker, streams
the text portion, parses the JSON portion, sets agent.reply = streamed text. `claude -p`
is spawned with `--output-format stream-json --include-partial-messages` and text deltas
are forwarded live. MOCK_AGENT=1 also streams (fake deltas, ~40ms apart).

### 2. Connected care workflow (no "go call your doctor")
Patient and care team are CONNECTED through this system. Agent JSON gains:
`"notifications": [{"to":"<care-team member name or role>", "role":"dermatologist|primary_care|nurse_coordinator|ER", "urgency":"routine|urgent|emergency", "message":"1-2 line SBAR for that recipient"}]`
Prompt rules: the agent NEVER tells the patient to contact someone as the primary action —
it notifies the right care-team member itself and tells the patient it has done so
("I've sent this to Dr. Okonjo's team — they'll see it today"). For emergency escalation:
notify ER + care team AND tell the patient to go now (both, not either). Care team is
extracted from the FHIR record (Encounter.participant / note signature) and provided in
the grounding as `fhir.care_team: [{name, role}]` (also returned by GET /api/patients/:id).

### 3. Agent traces (clinician-only)
After a check-in is persisted, the server fires a SECOND, parallel `claude -p` call
(model env CLAUDE_TRACE_MODEL, default `sonnet`) that reconstructs the reasoning as a
trace: input = grounding summary + patient message + the agent's final JSON; output =
`{"steps":[{"title":"PARSE INTAKE","tag":"intake|chart|signals|criteria|route|safety","detail":"...","citations":["patient: \"...\"","chart: ..."]}]}` (5–7 steps, Flare-Triage style).
The check-in entry gains `trace: {"status":"pending|ready|failed","steps":[...]}` —
persisted into the record file when ready (patient response NEVER waits on it).
Clinician view shows traces in a separate tab; NEVER shown in patient view.

### 4. Provenance (patient words → record changes)
Every symptom in record_update gains optional `"quote"`: the shortest verbatim patient
phrase that caused it. Flag `evidence` entries should be verbatim patient quotes
(prefixed `patient: "..."`) or chart facts (prefixed `chart: ...`). Clinician delta rows
display the quote so a demo can trace message → update directly.

### 5. Views
- patient.html: ONE logged-in patient. Account-style dropdown top right (avatar initial +
  name + chevron) switches patient (still `?patient=` param); no picker rail. Connected-
  workflow copy for notifications ("✓ Sent to Dr. X's team").
- clinician.html: decluttered. Two tabs: **"Today"** (default: escalation + new flags +
  since-last-update delta with provenance quotes + what the patient actually said + compact
  current state) and **"Chart"** (FHIR context, note, AVS, observations). Third tab
  **"Agent trace"** (per-checkin trace steps). Care-team notifications appear as an alert
  strip at top of Today. Show less, bigger: the delta and flags are the hero.

## Design tokens (both views; from Vyrelith design system)

Page `#eae4da`; panel `#f4efe7`; ink `#2b2430`; cream `#faf5ef`; rose `#a84d63`
(light `#e7b7c3`, tint `#ede5ee`); sage `#87997f` (text `#6f8367`, tint `#eaefe4`);
amber `#dfae5f` (text `#b3822f`, tint `#f7e9dd`); slate `#5f7891` (tint `#e8ecef`);
neutral tint `#f0e8dd`; borders `rgba(43,36,48,.08–.14)`; muted text ink@50–65%.
Fonts: **Lora** (serif; brand mark, headlines, italic accents) + **Archivo** (everything
else) via Google Fonts. Labels 10.5–12px/700 uppercase ls .05em; body 13–13.5px;
card radius 14–20px; chat bubbles 16px (4px speaker corner); pills 99px; tag chips 6px.
Patient bubbles: rose bg, cream text. Agent bubbles: white, thin ink border.
Severity chip colors: info=slate tint, watch=amber tint, urgent=rose tint, emergency=rose solid.
