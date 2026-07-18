# Handoff: Vyrelith Flare Triage Agent (Hackathon Demo)

## Overview
A demo frontend for an agentic autoimmune triage system built for the Abridge Hackathon. A patient (Maya, 29, SLE) checks in by **voice call or SMS**; a conversational agent asks clinician-style follow-up questions, then runs a 7-step triage trace against her full multi-specialty chart (rheumatology, nephrology, dermatology), produces a signable **flare packet** with a cross-specialty timeline, shows the **clinician's EHR in-basket view** with drafted next steps, and — on signature — **writes back to the EMR (FHIR)** and closes the loop with the patient (booking confirmation, lab slip, med hold).

## About the Design Files
The file in this bundle (`Flare Triage Agent.dc.html`, plus its runtime `support.js`) is a **design reference created in HTML** — a prototype showing intended look and behavior, not production code. The task is to **recreate this design in the target codebase's environment** (e.g. React/Next.js) using its established patterns, wired to a real agent backend. If no environment exists yet, React + a simple state machine is the natural fit.

## Fidelity
**High-fidelity.** Colors, typography, spacing, copy, and interaction sequencing are final and should be recreated closely. All timing values below are demo pacing and may be replaced by real backend latency.

## Screens / Views

### 1. Mode chooser (entry screen)
- **Purpose**: Patient picks a check-in modality. Centered card, max-width 640px, on the warm parchment page background.
- Patient chip: pill, `rgba(255,255,255,.6)` bg, 1px `rgba(43,36,48,.1)` border, radius 99px, 12px/600 text — "Maya · 29 · living with lupus · three care teams".
- Headline: Lora 34px/500 — "It's Saturday. Maya feels *off*." ("off" italic, #a84d63).
- Subline: 15px, `rgba(43,36,48,.65)` — "No portal, no forms. She checks in however feels easiest today."
- Two cards side by side (flex, gap 14px, radius 20px, padding 22px, hover: border #a84d63 + translateY(-2px), transition .18s):
  - **Voice check-in** — dark card (#2b2430 bg, #faf5ef text), phone icon in 38px circle `rgba(168,77,99,.35)`; copy "A two-minute call. Vyrelith asks, Maya talks."
  - **Text message** — white card, 2px `rgba(43,36,48,.12)` border, chat icon in #ede5ee circle (#a84d63 stroke); copy "Her own words, anytime. No app, no portal."
- Footer note 12px: "Either way, the same agent triages against her full chart — all three specialties."

### 2. Console (three-column layout, min-width 1280px)
Header bar (#2b2430, #faf5ef): "VYRELITH" (Lora, letter-spacing .22em) · "FLARE TRIAGE AGENT · CROSS-SPECIALTY AUTOIMMUNE FRONT DOOR" · "HACKATHON DEMO" amber pill · Reset button (ghost pill).

#### Left column (350px, #f4efe7): patient panel — warm, non-clinical register
Header: "Maya's check-in" (Lora 15px) / "Voice · Saturday morning" or "Text · Saturday morning" (12px, 55% ink).

**Voice mode**: dark call card (#2b2430, radius 18px) with avatar circle (#87997f, "M"), "Vyrelith Care Line", live state "● live · listening" (#e7b7c3, pulsing) → "Call ended · 1:47 · transcript parsed". Below, transcript lines reveal sequentially (~1.5s apart): speaker label 10.5px/700 (VYRELITH #a84d63 / MAYA 50% ink), Maya's lines italic in quotes. 8 lines (see Copy). After trace completes: white card "TEXT SENT TO MAYA" with the follow-up text; after signing: booking text card + green "Added to her chart" confirmation.

**SMS mode**: chat bubbles — agent: white, radius 16/16/16/4, 1px `rgba(43,36,48,.08)` border; patient: #a84d63 bg, #faf5ef text, radius 16/16/4/16. Composer at bottom: prefilled draft in a white card + dark "Send ↑" pill button. Three question rounds (see Interactions). While the trace runs: "Vyrelith is taking a look…" (pulsing, 12px). After trace: warm agent reply + safety note; after signing: booking bubble, green chart-confirmation card, patient reply "thank you. seriously."

#### Center column (flex): agent trace — clinical register
Title row: "AGENT TRACE — EVERY STEP SHOWS ITS WORK" + status ("● running" pulsing #a84d63 / "✓ complete · 7 steps" #87997f). Idle state: centered Lora italic 22px "Waiting for the check-in." Steps reveal ~1.1s apart, each a white card (radius 14px, padding 14–18px, rise animation) with a colored tag chip (10.5px/700, radius 6px), 14px/600 title, 13px detail, and citation chips (11.5px/600 pills tinted per specialty):

1. **PARSE INTAKE** (#ede5ee/#a84d63) — "4 symptoms extracted from her check-in": malar rash (cheeks + nose, new today), polyarthralgia, ankle edema, **foamy urine (elicited by follow-up — possible proteinuria)**, fatigue; red flags none; HCQ adherence confirmed.
2. **READ CHART · FHIR** (#e8ecef/#5f7891) — SLE (2022), HCQ 400mg, **MTX tapered 15→10mg Jun 24**, lisinopril. Cite: Rheum note · Jun 24.
3. **WEAVE SIGNALS** (#f7e9dd/#b3822f, left edge #dfae5f) — UPCR 0.8 ↑ from 0.3 (nephro, unseen by rheum), derm photosensitivity May 12, wearable resting HR +8bpm / sleep −1.4h. Cites: Nephro labs, Derm note, Wearable trend.
4. **APPLY CRITERIA** (left edge #a84d63) — "Moderate–severe SLE flare · possible renal involvement"; foamy urine corroborates lab trend; no ED red flags.
5. **PATHWAY CHECK** (#e8ecef/#5f7891) — visit agenda (taper vs escalate), home/ambulatory infusion pre-flag (30–60% lower cost), SDOH scan, mental-health offer.
6. **ROUTE & DRAFT** (#eaefe4/#6f8367) — rheum owns, urgent ≤48h, CC nephro w/ draft orders (UPCR, C3/C4, anti-dsDNA), CC derm, RN coordinator, pharmacist.
7. **SAFETY REPLY** (#f0e8dd) — escalation guidance; nothing executes without human signature.

#### Right column (390px, `rgba(255,255,255,.45)`): flare packet
- Title "FLARE PACKET" + "DRAFT · AWAITING SIGNATURE" (#b3822f) once complete. Idle: muted placeholder text.
- **Patient card**: name (Lora 19px), assessment line (#a84d63 600), routing rows (label 60% ink left, bold right): Rheumatology · Dr. Okafor · ≤48h / CC Nephrology · Dr. Lin / CC Dermatology · Dr. Reyes / RN coordinator + pharmacist / If infusion: home-ambulatory eligible.
- **Shared timeline card**: "SHARED TIMELINE · ALL SPECIALTIES, ONE AXIS" — vertical timeline, 9px dots colored per source (Derm #dfae5f, Rheum #a84d63, Nephro #5f7891, Patient #87997f), connector 1.5px 12% ink. Five events May 12 → Jul 18.
- **Clinician view (pre-signature)**: dark card "WHAT DR. OKAFOR'S TEAM SEES · EHR IN-BASKET" with high-priority message summary; white card "SUGGESTED NEXT STEPS · DRAFTED, NOT DONE" — 4 rows each tagged "ready" (#87997f): held visit slot Tue Jul 21 9:40 AM, pre-visit labs, MTX taper hold, nurse call. Primary button "Sign all & write back to EMR" (full-width dark pill).
- **Post-signature**: green confirmation "✓ Signed by Dr. Okafor's team · Sat 11:02 AM"; white card "WRITTEN BACK TO THE EMR · FHIR" mapping actions to resources — Appointment, ServiceRequest, MedicationRequest, DocumentReference (filed to all 3 specialties). Footer note re: loop closing + de-identified RWE.

## Interactions & Behavior
State machine (single component):
- `mode: null | 'voice' | 'sms'` — chooser → console.
- **Voice**: on select, transcript lines `vline 1..8` reveal at ~1.5s intervals; ~0.9s after line 8 the trace begins automatically.
- **SMS**: `send` posts Maya's first message; ~1.1s later question 1 appears (`q=1`); each of 3 composer drafts is sent via `reply` (`r++`), next question ~1.1s later; after reply 3, trace begins (~0.8s).
- **Trace**: `step 1..7` at ~1.1s intervals; `done` after step 7 (+1 interval) → patient follow-up message + packet + clinician view appear.
- **Sign**: `signed=true` → EMR write-back view + patient loop-close messages (staggered rise animations, .15s/.3s delays).
- **Reset** (header): returns to chooser, clears all timers/state.
- All timing divided by a `speed` prop (0.5–3, default 1); `autoplay` prop auto-runs the voice path.
- Animations: `rise` (opacity + translateY(10px), .3–.35s ease), `fadein`, `pulse` (opacity .35↔1, 1.4s) for live indicators.

## State Management
`{ mode, sent, q, r, began, step, done, vline, signed }` — all monotonic booleans/counters; derived flags (e.g. `running = began && !done`, `inCall = voice && !began`, composer visibility `cN = q>=N && r<N`). Timers must be cleared on reset/unmount. In production, `step` advancement maps to real agent events streamed from the backend (each trace card = one agent tool call), and `signed` triggers actual FHIR writes.

## Design Tokens
- **Colors**: page #eae4da; panel #f4efe7; ink #2b2430; cream #faf5ef; primary rose #a84d63 (light #e7b7c3, tint #ede5ee); sage #87997f (text #6f8367, tint #eaefe4); amber #dfae5f (text #b3822f, tint #f7e9dd); slate blue #5f7891 (tint #e8ecef); neutral tint #f0e8dd; borders `rgba(43,36,48,.08–.14)`; muted text = ink at 50–65%.
- **Type**: Lora (serif — brand mark, headlines, patient-panel headers, italic accents); Archivo (everything else). Labels: 10.5–12px/700, letter-spacing .05em, uppercase. Body 13–13.5px, titles 14px/600.
- **Radii**: cards 14–20px, chat bubbles 16px (4px on speaker corner), pills/buttons 99px, tag chips 6px.
- **Spacing**: card padding 14–22px; column gaps via flex `gap` 8–14px.

## Assets
None external. Two inline SVG icons (phone, message bubble — feather-style strokes). Google Fonts: Lora + Archivo.

## Files
- `Flare Triage Agent.dc.html` — the full prototype (template + logic + demo props).
- `support.js` — prototype runtime; reference only, do not port.

## Backend integration notes (hackathon context)
Each trace step corresponds to a real agent capability: NLP intake parsing → FHIR chart read (Abridge dataset) → multi-source signal fusion → criteria application → pathway/site-of-care check → routing + document drafting → patient reply. The frontend should subscribe to a stream of step events and reveal cards as they arrive. Human-in-the-loop is a hard requirement: nothing books/orders/messages without the clinician signature action.
