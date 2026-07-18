# Vyrelith — HS Triage & Record-Keeping Demo

A private front door for people living with **hidradenitis suppurativa (HS)**.
A patient checks in in their own words; the agent (Claude via the `claude -p` CLI)
reads their FHIR chart + check-in history, **updates the structured record**, asks
follow-up questions, gives self-care advice, and surfaces **flares, oddities, and
anomalies**. Clinicians get a **delta view**: exactly what changed since the last
update.

## Run

```bash
cd app
node server.js          # http://localhost:7788  (real agent — each check-in is one `claude -p` call, ~30–60s)
MOCK_AGENT=1 node server.js   # instant canned agent, for UI demos without model calls
```

- `/` — landing (patient vs clinician)
- `/patient.html` — SMS-style check-in chat (warm register; no clinical flags shown)
- `/clinician.html` — chart context · **SINCE LAST UPDATE** delta · current state + open flags

## Data

- `data/synthetic-ambient-fhir-hs-10.jsonl` — 10 authored synthetic HS patients in the
  same schema as `../synthetic-ambient-fhir-25/` (validated by `data/gen/validate.py`).
  7F/3M, ages 17–58, Hurley I–III, diverse scenarios and communication styles.
- `data/records/<patientId>.json` — check-in history (the app's own record-keeping).
  Delete files here to reset a patient. Marisol Vega ships with 2 seeded check-ins
  demonstrating anomaly detection (undocumented site), med self-discontinuation
  flagging, and an urgent_visit → emergency escalation delta.
- Deltas are computed server-side (`computeDelta` in `server.js`), never persisted.

## How the model is grounded

Each `claude -p` call receives: the patient's FHIR grounding (demographics, Hurley
stage, conditions, meds, key observations), the last clinic note + after-visit
summary from their dataset record, up to 6 prior check-ins, and the new message —
with strict rules: never invent chart facts, record chart mismatches as anomalies,
ask instead of assume, HS-community language (no "boils"/"pus"/"infection"/
"contagious", never blame the patient), no diagnosis, and hard safety escalations
(fever + spreading redness → emergency).

Synthetic data only. Hackathon demo — not a medical device.
