# ADR-0009: Weekly Log Rotation and Tasks/Calendar Idempotency

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

In the GTD State Machine pipeline, appending execution logs, state transitions, and audit findings to a single spreadsheet indefinitely degrades Google Sheets performance and risks hitting cell limits. Retrying failed runs can also duplicate Google Tasks or Calendar events.

## Decision

1. Rotate weekly audit spreadsheets (`Execution_Log`, `State_Transitions`, `Weekly_Audit_Findings`) into `GTD_Weekly_Logs` on a weekly cadence rather than appending forever.
2. Enforce deterministic idempotency keys on Google Tasks and Calendar sync operations so repeated runs never create duplicate commitments.

## Alternatives Considered

- **Single unbounded log spreadsheet:** Rejected due to Sheets latency and cell-limit degradation over time.
- **Best-effort non-idempotent sync:** Rejected due to duplicate task/event creation on trigger retries.

## Consequences

- Weekly spreadsheets stay fast and human-auditable.
- Safe retry semantics across scheduled and manual GTD runs.
