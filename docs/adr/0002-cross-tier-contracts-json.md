# ADR-0002: Cross-Tier Contracts JSON (`contracts.json`)

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

This repository spans two runtimes: Google Apps Script (JS/GS) and local Python tooling (`scripts/`). Constants such as `schema_v`, `max_description_chars`, `max_chunk_mb`, `gas_max_pdf_mb`, and `extracted_chapters_dir` previously risked drifting between tiers.

## Decision

Store shared cross-tier constants in a single root `contracts.json` file, loaded dynamically by `core/src/DriveMetadata.js` (with fallback defaults for standalone GAS) and `scripts/_contracts.py`, and enforced by `tests/python/test_cross_tier_contracts.py`.

## Alternatives Considered

- **Duplicating constants in JS and Python:** Rejected due to silent cross-tier drift.
- **Code generation step:** Rejected as unnecessary build complexity for five static constants.

## Consequences

- Changing a contract value requires updating `contracts.json` once and passes automated cross-tier verification.
- New Python scripts must import `load_contracts` from `scripts/_contracts.py` rather than hardcoding contract values.
