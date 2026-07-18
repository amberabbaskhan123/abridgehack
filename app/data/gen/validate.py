#!/usr/bin/env python3
"""
Validator for the 10 synthetic hidradenitis suppurativa (HS) ambient-FHIR encounter
records in app/data/gen/hs-01.json .. hs-10.json.

(a) Validates each record against ../../synthetic-ambient-fhir-25/schema.json using
    the `jsonschema` package if it is installed; otherwise falls back to a hand-rolled
    check of required top-level fields, their types, and additionalProperties=False.
(b) Additional domain checks:
    - metadata.related_resource_counts matches the actual counts of resources present
      in encounter_fhir.related_resources
    - id field == "<patient_id>::<encounter_id>" and matches metadata.patient_id /
      metadata.encounter_id, and encounter_fhir.encounter.id == metadata.encounter_id,
      patient_context.patient.id == metadata.patient_id
    - metadata.date and encounter_fhir.encounter.period.start/end parse as valid
      ISO-8601 datetimes
    - transcript contains at least one "DR:" line and at least one "PT:" line
    - the SNOMED code for hidradenitis suppurativa (59393003) appears in at least one
      Condition resource's code.coding in encounter_fhir.related_resources.Condition
"""
import json
import os
import re
import sys
from datetime import datetime

GEN_DIR = os.path.dirname(os.path.abspath(__file__))
SCHEMA_PATH = os.path.join(GEN_DIR, "..", "..", "..", "synthetic-ambient-fhir-25", "schema.json")
HS_SNOMED_CODE = "59393003"

TOP_LEVEL_REQUIRED = [
    "id", "metadata", "patient_context", "encounter_fhir",
    "transcript", "note", "after_visit_summary", "after_visit_summary_provenance",
]
TOP_LEVEL_TYPES = {
    "id": str,
    "metadata": dict,
    "patient_context": dict,
    "encounter_fhir": dict,
    "transcript": str,
    "note": str,
    "after_visit_summary": str,
    "after_visit_summary_provenance": dict,
}


def try_import_jsonschema():
    try:
        import jsonschema  # noqa
        return jsonschema
    except ImportError:
        return None


def hand_rolled_schema_check(record, errors):
    for field in TOP_LEVEL_REQUIRED:
        if field not in record:
            errors.append(f"missing required top-level field: {field}")
    for field, expected_type in TOP_LEVEL_TYPES.items():
        if field in record and not isinstance(record[field], expected_type):
            errors.append(f"field '{field}' expected type {expected_type.__name__}, got {type(record[field]).__name__}")
    extra = set(record.keys()) - set(TOP_LEVEL_TYPES.keys())
    if extra:
        errors.append(f"additionalProperties not allowed at top level, found: {sorted(extra)}")


def parse_dt(value):
    # Python's fromisoformat handles "YYYY-MM-DDTHH:MM:SS-05:00" style offsets in 3.11+;
    # normalize a trailing 'Z' just in case, and strip fractional-second edge cases.
    v = value.replace("Z", "+00:00")
    return datetime.fromisoformat(v)


def collect_condition_codes(related_resources):
    codes = []
    for cond in related_resources.get("Condition", []):
        for coding in cond.get("code", {}).get("coding", []):
            codes.append(coding.get("code"))
    return codes


def validate_record(path, record, jsonschema_mod, schema):
    errors = []
    warnings = []

    # --- (a) schema validation ---
    if jsonschema_mod is not None:
        validator_cls = jsonschema_mod.Draft202012Validator if hasattr(jsonschema_mod, "Draft202012Validator") else jsonschema_mod.Draft7Validator
        validator = validator_cls(schema)
        for err in sorted(validator.iter_errors(record), key=str):
            errors.append(f"jsonschema: {err.message} (path: {list(err.path)})")
    else:
        hand_rolled_schema_check(record, errors)

    # --- (b) domain / cross-reference checks ---
    metadata = record.get("metadata", {})
    patient_context = record.get("patient_context", {})
    encounter_fhir = record.get("encounter_fhir", {})
    encounter = encounter_fhir.get("encounter", {})
    related_resources = encounter_fhir.get("related_resources", {})

    patient_id = metadata.get("patient_id")
    encounter_id = metadata.get("encounter_id")

    expected_id = f"{patient_id}::{encounter_id}"
    if record.get("id") != expected_id:
        errors.append(f"id mismatch: record id '{record.get('id')}' != expected '{expected_id}'")

    if metadata.get("encounter_reference") != f"urn:uuid:{encounter_id}":
        errors.append("metadata.encounter_reference does not match urn:uuid:<encounter_id>")

    patient_res_id = patient_context.get("patient", {}).get("id")
    if patient_res_id != patient_id:
        errors.append(f"patient_context.patient.id '{patient_res_id}' != metadata.patient_id '{patient_id}'")

    encounter_res_id = encounter.get("id")
    if encounter_res_id != encounter_id:
        errors.append(f"encounter_fhir.encounter.id '{encounter_res_id}' != metadata.encounter_id '{encounter_id}'")

    subj_ref = encounter.get("subject", {}).get("reference")
    if subj_ref != f"urn:uuid:{patient_id}":
        errors.append(f"encounter.subject.reference '{subj_ref}' does not point at patient_id")

    # related_resource_counts must match actual counts
    declared_counts = metadata.get("related_resource_counts", {})
    actual_counts = {k: len(v) for k, v in related_resources.items() if isinstance(v, list)}
    if declared_counts != actual_counts:
        errors.append(f"related_resource_counts mismatch: declared={declared_counts} actual={actual_counts}")

    # every related resource's subject/patient + encounter reference should point back correctly,
    # and every resource id should be unique within the record
    seen_ids = set()
    for rtype, items in related_resources.items():
        for item in items:
            rid = item.get("id")
            if rid in seen_ids:
                errors.append(f"duplicate resource id within record: {rid}")
            seen_ids.add(rid)
            subj = item.get("subject") or item.get("patient")
            if subj is not None and subj.get("reference") != f"urn:uuid:{patient_id}":
                errors.append(f"{rtype} {rid}: subject/patient reference does not point at patient_id")
            enc_ref = item.get("encounter", {}).get("reference")
            if enc_ref is not None and enc_ref != f"urn:uuid:{encounter_id}":
                errors.append(f"{rtype} {rid}: encounter reference does not point at encounter_id")

    # dates parse
    date_fields_to_check = [("metadata.date", metadata.get("date"))]
    period = encounter.get("period", {})
    date_fields_to_check.append(("encounter.period.start", period.get("start")))
    date_fields_to_check.append(("encounter.period.end", period.get("end")))
    birth_date = patient_context.get("patient", {}).get("birthDate")
    for label, val in date_fields_to_check:
        if val is None:
            errors.append(f"missing date field: {label}")
            continue
        try:
            parse_dt(val)
        except Exception as e:
            errors.append(f"unparseable datetime for {label}: '{val}' ({e})")
    if birth_date:
        try:
            datetime.strptime(birth_date, "%Y-%m-%d")
        except Exception as e:
            errors.append(f"unparseable birthDate: '{birth_date}' ({e})")

    # encounter dates should fall in 2025-2026 per spec
    if period.get("start"):
        try:
            yr = parse_dt(period["start"]).year
            if yr not in (2025, 2026):
                warnings.append(f"encounter year {yr} outside expected 2025-2026 range")
        except Exception:
            pass

    # transcript must contain both DR: and PT: speaker labels
    transcript = record.get("transcript", "")
    if not re.search(r"(^|\n)DR:", transcript):
        errors.append("transcript missing 'DR:' speaker label")
    if not re.search(r"(^|\n)PT:", transcript):
        errors.append("transcript missing 'PT:' speaker label")

    # HS SNOMED code present in at least one Condition resource
    condition_codes = collect_condition_codes(related_resources)
    if HS_SNOMED_CODE not in condition_codes:
        errors.append(f"HS SNOMED code {HS_SNOMED_CODE} not found in any Condition.code.coding")

    # metadata.visit_type should be referenced in encounter.type text (sanity, informational)
    enc_type_text = None
    if encounter.get("type"):
        enc_type_text = encounter["type"][0].get("text")
    if enc_type_text != metadata.get("visit_type"):
        warnings.append(f"encounter.type text '{enc_type_text}' != metadata.visit_type '{metadata.get('visit_type')}'")

    # word-count sanity: transcript should look like a real multi-turn conversation
    turn_count = len(re.findall(r"(?:^|\n)(DR|PT|NURSE|FAMILY):", transcript))
    if turn_count < 45:
        warnings.append(f"transcript has only {turn_count} speaker turns (<45 expected)")
    elif turn_count > 90:
        warnings.append(f"transcript has {turn_count} speaker turns (>90 expected)")

    return errors, warnings


def main():
    jsonschema_mod = try_import_jsonschema()
    schema = None
    if jsonschema_mod is not None:
        try:
            with open(SCHEMA_PATH) as f:
                schema = json.load(f)
        except Exception as e:
            print(f"WARNING: could not load schema.json ({e}); falling back to hand-rolled checks")
            jsonschema_mod = None

    mode = "jsonschema" if jsonschema_mod is not None else "hand-rolled"
    print(f"Validation mode: {mode}\n")

    files = sorted(f for f in os.listdir(GEN_DIR) if re.match(r"hs-\d\d\.json$", f))
    if not files:
        print("No hs-NN.json files found in", GEN_DIR)
        sys.exit(1)

    total_errors = 0
    total_warnings = 0
    for fname in files:
        path = os.path.join(GEN_DIR, fname)
        with open(path) as f:
            record = json.load(f)
        errors, warnings = validate_record(path, record, jsonschema_mod, schema)
        status = "PASS" if not errors else "FAIL"
        print(f"[{status}] {fname}  (errors={len(errors)}, warnings={len(warnings)})")
        for e in errors:
            print(f"    ERROR:   {e}")
        for w in warnings:
            print(f"    WARNING: {w}")
        total_errors += len(errors)
        total_warnings += len(warnings)

    print()
    print(f"TOTAL: {len(files)} records checked, {total_errors} errors, {total_warnings} warnings")
    sys.exit(1 if total_errors else 0)


if __name__ == "__main__":
    main()
