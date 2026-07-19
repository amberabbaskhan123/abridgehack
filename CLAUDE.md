# Vyrelith — build standards

AI front door for hidradenitis suppurativa (HS): patients check in in plain words,
Claude keeps the record, clinicians see deltas. Hackathon demo; synthetic data only.

## Authoritative documents (in precedence order)
1. `docs/VYRELITH_SPEC.md` — app design spec. **Everything built must follow it.**
   (If this file is missing, ask for it before large UI work.)
2. `app/CONTRACT.md` — API shapes, agent JSON schema, delta rules, streaming protocol.
3. `design_handoff_flare_triage_agent/README.md` — design tokens, component styles.
4. `app/STATUS.md` — current implementation state.

## Hard rules
- **The brain is the model, not the code.** `app/server.js` is zero-dependency Node
  plumbing (no npm installs). All triage/record decisions come from Claude calls —
  Anthropic API when `ANTHROPIC_API_KEY` is set (loaded from `.env`, never commit or
  log it), `claude` CLI fallback otherwise. Chat = Opus, traces = Sonnet.
- **FHIR is read-only.** The dataset under `app/data/` is grounding; check-ins persist
  only to `app/data/records/`. Never mutate the FHIR files at runtime.
- **Patient-facing language** (HS community rules): say "flares", "drainage",
  "tunnels"; never "boils", "pus", "infection", "contagious" (except to reassure
  not-contagious/not-hygiene). Never blame the patient. No diagnosis, no new
  treatment advice. Warm, spoken, zero-jargon — explain terms in-sentence.
- **Connected workflow**: the agent notifies the care team itself and tells the
  patient it did — never "contact your doctor" as the primary action.
- **Frontend**: vanilla HTML/CSS/JS, no build step. All model/patient-derived strings
  go through esc()/textContent — no raw innerHTML. Design tokens: page #eae4da,
  ink #2b2430, cream #faf5ef, rose #a84d63, sage #87997f, amber #dfae5f
  (amber TEXT on light bg is always #b3822f); Lora (headlines) + Archivo (UI).
  Contrast ≥4.5:1 — cream text only on solid dark backgrounds.
- **Dataset edits**: any change to `app/data/gen/hs-*.json` must pass
  `python3 app/data/gen/validate.py` (10/10) and be followed by rebuilding
  the merged `.jsonl`/`.json`.

## Run
`cd app && node server.js` → http://localhost:7788 (`MOCK_AGENT=1` for no-cost UI dev).
