# Gemini Spark Automations — Agent Guide

Google Apps Script monorepo: shared `SparkCore` library (`core/`) + 5 production Workspace pipelines (`projects/`) + offline Python pre-chunking tools (`scripts/`).

## Commands
- `bun test` — Run all TypeScript/GAS unit tests and `test/architecture.test.ts` guardrails.
- `bun install --frozen-lockfile && bun run typecheck` — Typecheck (CI uses Bun `1.4.4`).
- `ruff check . && ruff format --check .` — Lint and check Python formatting.
- `python3 -m pytest -v tests/python` — Run Python QA, parser, and pre-chunker tests.
- `python3 scripts/sync_docs_code.py` — Sync `docs/*_Code.gs.md` mirrors for the 4 mirrored pipelines (`receipts-ingestion`, `drive-tagging`, `knowledge-graph-ingestion`, `writing-style-index`; excludes `gtd-state-machine`).

## Key Guardrails & Docs
- `test/architecture.test.ts` — `SparkCore` top-level GAS export parity, core manifest/model-ladder checks, and ratcheted debt guards.
- `test/consumer_architecture.test.ts` — Consumer contract integrity, consumer manifest parity, `Code.gs`↔doc mirror/BOM sync, and consumer ratchet guards.
- `contracts.json` & `scripts/_contracts.py` — Single source of truth for cross-tier constants (`schema_v`, `max_description_chars`, `max_chunk_mb`, `gas_max_pdf_mb`, `extracted_chapters_dir` / `Extracted_Chapters`). In Python scripts, import `load_contracts` from `scripts/_contracts.py` instead of hardcoding these values (enforced by `tests/python/test_cross_tier_contracts.py`).
- Before modifying `core/` or `projects/`: `docs/Automation_Architecture_Learnings_and_Best_Practices.md` — Operational patterns and recurring GAS/review gotchas.
- When scoping new automations: `docs/Automation_Decision_Rubric.md` — Automation tiering and decision rubric.
- When checking pipeline inventory or deployment topology: `README.md` — Repository architecture and Production Pipeline Matrix.

<!-- infigraph-instructions -->
## Infigraph — Code Intelligence (CLI)

This project is indexed by Infigraph (`.infigraph/`). Use `infigraph` for fast AST/graph queries on `core/`, `scripts/`, and `test/`:

- `infigraph query "<cypher>"` — Cypher queries over symbol & `CALLS` edges (module/layer isolation checks).
- `infigraph complexity` — Cyclomatic complexity hotspots across indexed functions.
- `infigraph search-code "<regex>"` — Project-wide regex search. Pair `infigraph file-deps`/`impact` with `infigraph search-code` on JS/CommonJS modules, since graph edges do not resolve CommonJS `require()`.
- `infigraph skeleton <file>` — Compact file signatures, complexity, and fan-in.

### Infigraph Caveats
- **`.gs` files are invisible to `infigraph`:** `projects/*/Code.gs` is not indexed by `infigraph query`/`callers`/`impact`. Pair `infigraph` with `grep` on `projects/**/*.gs` before claiming zero callers of any `SparkCore` export.
- **VM-loaded GAS tests:** `infigraph test-coverage` reports `0%` for `core/src/*.js` because tests execute them via `vm.runInContext`; run `bun test` for real coverage.
<!-- infigraph-instructions -->
