# ADR-0003: Decisions API Zero-Output-Token Seam

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Several pipelines (such as `gtd-state-machine` and `writing-style-index`) perform high-volume classification and triage decisions where free-form LLM output adds latency, token cost, and JSON parsing fragility.

## Decision

Expose `SparkCore.callDecisionsAPI` targeting `POST /v1beta/decisions` with `gemini-decision-1` (0 output tokens) as the shared classification seam for supported pipelines.

## Alternatives Considered

- **Standard `generateContent` with JSON prompting for every classification:** Rejected due to higher output-token cost and parsing overhead.
- **Per-pipeline HTTP calls:** Rejected to keep endpoint handling, retries, and auth centralized in `SparkCore`.

## Consequences

- High-volume triage stays fast, deterministic, and low-cost.
- Callers remain insulated from endpoint details behind `SparkCore.callDecisionsAPI`.
