# ADR-0006: Offline Python Pre-Chunking and Airgapped Wheel Depot

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Google Apps Script enforces a hard 15 MB V8 memory/payload ceiling for PDF processing and a 360s execution timeout, making it unsuitable for slicing 100 MB+ reference rulebooks.

## Decision

Offload oversized PDFs (`>= 14 MB`) to local Python tooling (`scripts/fleet_prechunker.py` using PyMuPDF and `Extracted_Chapters` Drive routing, backed by pre-staged wheels in `spark-wheels/`), keeping Apps Script focused on sub-14 MB chunks.

## Alternatives Considered

- **In-GAS PDF splitting:** Rejected due to V8 heap exhaustion and lack of native PDF parsing libraries.
- **Dedicated cloud worker service:** Rejected as unnecessary infrastructure and billing overhead for periodic batch ingestion.

## Consequences

- Large PDFs are cleanly pre-sliced below `gas_max_pdf_mb` and routed deterministically via `contracts.json`.
- Maintains a dual-runtime architecture (GAS + local Python) tested independently in CI.
