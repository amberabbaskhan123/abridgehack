# Vyrelith build status — 2026-07-18

## V3 (latest)
- **Streaming via Anthropic API**: server auto-loads ANTHROPIC_API_KEY from ../.env;
  transport "api" streams claude-opus-4-8 token deltas (TTFT ~4s vs ~45s before),
  trace via claude-sonnet-5; CLI fallback when no key. /api/health shows transport.
- **Dataset cleaned**: non-clinical findings ("Received higher education" etc.) swept
  from condition lists (4 records affected), validator 10/10.
- **Contrast fixed**: .upd amber wash no longer repaints escalation banners (was
  cream-on-amber ~1.1:1); 6 more failing pairs fixed across both views (full audit
  in the contrast agent report).
- Live-verified: streamed check-in (Brianna #4), connected-workflow notification,
  quote-bearing deltas, cleared flags, escalation de-escalation urgent→none,
  async trace ready (6 steps), FHIR hashes unchanged.

## Done
- **Dataset**: 10 HS records authored (Sonnet) → adversarial audit → per-record fixes →
  re-verified by original auditor (GO) → merged to `data/synthetic-ambient-fhir-hs-10.jsonl`
  (+ `.json`, `summary.json` rebuilt). Validator: 10/10, 0 errors/warnings.
  Fingerprint sweep clean (no shared openers/tropes, no bad LOINC/SNOMED, no name collisions).
- **Backend** (`server.js`, zero-dep plumbing — the brain is `claude -p`):
  - Model: **Opus** (`CLAUDE_MODEL` env, default `opus`), 180s timeout.
  - Prompt: FHIR grounding + clinic note + AVS + **visit transcript** (truncateMiddle 16k) +
    last ≤6 check-ins + strict JSON output; anomaly rule; symptom/site naming-stability rule;
    patient-facing voice recalibrated: warm spoken everyday English, zero jargon,
    explain terms in-sentence, HS-community language rules, safety escalations.
  - Delta: `computeDelta` with name+location symptom matching + location-only fallback.
- **Frontend**: patient chat (full history rendered, follow-up chips, advice, escalation
  banners) + clinician console. Clinician "CURRENT STATE" column now highlights everything
  the model updated in the newest check-in (`latestHighlights()` → `.upd` amber tint,
  direction-colored left edge, UPDATED/worse/better chips; new flags get NEW chip;
  escalation banner ringed on change; baseline check-ins show a single note instead).
- **E2E verified with real calls**: anomaly catch (undocumented site), med self-stop flag,
  urgent→emergency escalation, transcript grounding (agent referenced in-office injection
  details). FHIR dataset is read-only; check-ins persist only to `data/records/`.

## Architecture (one line)
Chat message → `claude -p` (Opus, FHIR+history-grounded) → JSON record_update/flags/anomalies
→ persisted to `data/records/<pid>.json` → server computes delta → doctor sees "since last
update" + highlighted current state. EHR/FHIR files are never mutated.

## In flight / next
- Confidence test PASSED (Brianna Holt, 2 Opus messages): warm plain replies, breastfeeding
  answer grounded in her own chart, 2 anomalies caught (undocumented site + missed follow-up
  window), mixed-direction delta incl. status-only symptom change, FHIR hashes unchanged.
- computeDelta now also emits rows for status-only symptom changes (null severities).
- Note: subagent session limit hit at ~4:45pm PT (resets 5:20pm); prompt recalibration and
  clinician highlighting were applied in main loop instead of by agents.

## Run
`node server.js` (port 7788) · `MOCK_AGENT=1` for canned agent · wipe `data/records/` to reset demos.
Seeded histories: Marisol Vega (2 check-ins, escalation story), Chidinma Okafor (1, injection-site).
