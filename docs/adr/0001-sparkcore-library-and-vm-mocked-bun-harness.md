# ADR-0001: Standalone SparkCore Library and VM-Mocked Bun Test Harness

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

All five container-bound Google Apps Script pipelines share Gemini model fleet management, Drive metadata handling, safe I/O, and Sheet hygiene utilities. Google Apps Script lacks a native package manager or fast local test runner.

## Decision

1. Package shared utilities as a standalone Apps Script library (`SparkCore` in `core/`) referenced by every production pipeline via `appsscript.json`.
2. Test `core/src/*.js` and `projects/*/Code.gs` locally using `bun test` with Node `vm.runInContext` execution and mocked Google Workspace globals, paired with architectural parity tests (`test/architecture*.test.ts`).

## Alternatives Considered

- **Copy-pasting utilities into each project:** Rejected due to drift across 5 pipelines.
- **Live-only Apps Script testing:** Rejected as too slow, non-deterministic, and unsafe for CI.

## Consequences

- Shared behavior changes propagate from one library source of truth.
- Coverage tools that rely on static imports (such as `infigraph test-coverage`) report `0%` for VM-loaded files; `bun test` is the authoritative test/coverage runner.
