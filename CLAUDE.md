# Gemini Spark Automations — Navigation Guide

Google Apps Script monorepo: shared `SparkCore` library (`core/`) + 5 production Workspace pipelines (`projects/`) + offline Python pre-chunking tools (`scripts/`).

## Commands
- `bun test` — Run all TypeScript/GAS unit tests and `test/architecture.test.ts` guardrails.
- `bun install --frozen-lockfile && bun run typecheck` — Typecheck (CI uses Bun `1.4.4`).
- `python3 -m pytest -v tests/python` — Run Python QA, parser, and pre-chunker tests.
- `python3 scripts/sync_docs_code.py` — Keep `docs/*_Code.gs.md` mirrors synced with `projects/*/Code.gs`.

## Key Guardrails & Docs
- `test/architecture.test.ts` — `SparkCore` top-level GAS export parity, consumer manifest parity, dynamic model ladder, doc/BOM, and ratcheted debt checks.
- `docs/Automation_Architecture_Learnings_and_Best_Practices.md` — Operational patterns and recurring GAS/review gotchas.
- `docs/Automation_Decision_Rubric.md` — Automation tiering and decision rubric.
- `README.md` — Repository architecture and Production Pipeline Matrix.
