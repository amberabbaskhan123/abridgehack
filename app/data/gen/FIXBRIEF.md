# Fix brief — applies to ALL record fixes (read fully before editing)

Edit ONLY your assigned `hs-XX.json` files (pretty-printed, in this directory).
Do NOT touch the merged `.jsonl`/`.json`/`summary.json` — they are rebuilt centrally after all fixes.
Keep: record ids, patient ids, encounter ids/references, encounter dates, overall record size (±20%).
Keep `metadata.related_resource_counts` consistent with actual arrays if you add/remove any resource.
Transcript, note, FHIR resources, and AVS must tell ONE consistent story after your edits.
Do not add new resource *types* (schema groups are fixed); express new facts in note/transcript instead.

## Central name map (fixes cross-record collisions — apply exactly)
- hs-02 doctor: Dr. Priya Sundaram → **Dr. Anjali Rao**
- hs-04 doctor: Dr. Felicity Nguyen-Marsh → **Dr. Camille Aubert**
- hs-05 doctor: Dr. Marcus Whitfield → **Dr. Tomás Herrera**
- hs-08 doctor: Dr. Helen Marsh → **Dr. Helen Okonjo**
(Rename everywhere: transcript labels/mentions, note signature, Encounter.participant, AVS.)

## Doctor register per record (re-voice: fix openers, remove shared cadence)
The one-author fingerprints to eliminate: the "[FirstName], hi, come (on) in" opener
(8/10 records — every record must open differently: mid-action, nurse handoff, doctor
reviewing chart aloud, patient speaking first, etc.); the universal validating
motivational-interviewing persona ("I want to name it clearly", "no pressure today",
"that's not a failure on your part"); uniform 45–53 turn counts (trim or extend yours
by a few turns); heavy em-dash habit (thin them out).
- hs-01: earnest, detail-oriented new attending (keep) — but new opener
- hs-02: methodical, checklist-driven, slightly formal
- hs-03: ED doc at 22:15 — brusque, efficient, kind but rushed; short sentences; NO motivational-interviewing phrasing
- hs-04: cheerful, chatty proceduralist
- hs-05: blunt older dermatologist; minimal validation-speak, dry
- hs-06: soft-spoken, unhurried
- hs-07: adolescent-medicine style — addresses the teen, not the parent; plain words
- hs-08: matter-of-fact with dry humor
- hs-09: collaborative and brisk
- hs-10: academic systems-thinker, precise with numbers

## Duplicated tropes — keep once, rewrite the other(s)
- Reluctant-husband beat ("my wife made me come" + wife-vindication joke): KEEP in hs-08, REWRITE hs-03 (he delayed because of work shifts / thought it would drain on its own; no wife joke).
- AVS bullet "keep tracking — it's genuinely helping guide your care": KEEP hs-04, REWRITE hs-09.
- Smoking reframe "not a generic quit-smoking lecture": KEEP hs-01, REWRITE hs-03 and hs-08 with different framings.

## Terminology codes — safe table (use these; NEVER invent codes)
LOINC: CRP **1988-5** (mg/L) · ESR **4537-7** (mm/h) · HbA1c **4548-4** (%) · BMI **39156-5**
· smoking status **72166-2** · PHQ-9 total **44261-6** · PHQ-2 total **55758-7**
· fecal calprotectin **38445-3** (ug/g) · total testosterone **2986-8** (ng/dL).
SNOMED: HS **59393003** · keep **225323000** ONLY for counseling that actually includes
smoking cessation (hs-01); all other counseling Procedures → text-only code.
Everything NOT in this table that the audit flagged or that you cannot be certain of
(DLQI, QuantiFERON, LH/FSH ratio, adalimumab trough, anti-drug antibodies, Hurley
staging, I&D, punch biopsy, DRE, 50mg doxycycline product, "inflammatory panel"
DiagnosticReport code) → **CodeableConcept with `text` only, no `coding` array**.
Specifically: delete LOINC 24111-7 everywhere (it is a gonorrhea NAA code, not an
inflammatory panel); delete SNOMED 444921000124101 from Hurley staging.

## After editing
Run: `python3 /Users/amberkhan/Downloads/vyrelith/app/data/gen/validate.py` — your
records must still pass (10/10 is checked centrally later; ensure no NEW failures for
your files). Report per record: what you changed, one quoted line showing the new
opener/voice.
