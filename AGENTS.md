<!-- infigraph-instructions -->
# Infigraph — Code Intelligence (CLI)

This project is indexed by Infigraph (`.infigraph/`). Use the `infigraph` CLI for fast AST/graph queries on `core/`, `projects/`, `scripts/`, and `test/`:

- `infigraph query "<cypher>"` — Cypher queries over symbol & `CALLS` edges (fastest for module/layer isolation checks).
- `infigraph complexity` — Cyclomatic complexity hotspots across indexed functions.
- `infigraph search-code "<regex>"` — Project-wide regex search (always pair with `infigraph` on JS/CommonJS modules, since `file-deps` and `impact` do not resolve CommonJS `require()`).
- `infigraph skeleton <file>` — Compact file signatures, complexity, and fan-in.

## Repo-Specific Caveats
- **Cross-file `SparkCore` calls:** All 5 pipelines live in `projects/*/Code.js` and are indexed by `infigraph`, though cross-project `SparkCore.<fn>` calls are resolved dynamically by the GAS library runtime rather than static imports—pair `infigraph` with `infigraph search-code -f "projects/*/Code.js"` (so the default `--limit 50` cap does not silently truncate matches in `projects/*/Code.js`) before claiming zero callers of any `SparkCore` export.
- **VM-loaded GAS tests:** `infigraph test-coverage` reports `0%` for `core/src/*.js` and `projects/*/Code.js` because tests execute them via `vm.runInContext`; run `bun test` for real coverage.
- **Shared Cross-Tier Contracts (`contracts.json`):** Never hardcode `schema_v`, `max_description_chars`, `max_chunk_mb`, `gas_max_pdf_mb`, or `Extracted_Chapters` in new Python scripts; import `load_contracts` from `scripts/_contracts.py` (enforced by `tests/python/test_cross_tier_contracts.py`).
<!-- infigraph-instructions -->

# Gemini Spark Automations — Navigation Guide

Google Apps Script monorepo: shared `SparkCore` library (`core/`) + 5 production Workspace pipelines (`projects/`) + offline Python pre-chunking tools (`scripts/`).

## Commands
- `bun test` — Run all TypeScript/GAS unit tests and `test/architecture.test.ts` guardrails.
- `bun install --frozen-lockfile && bun run typecheck` — Typecheck (CI uses Bun `1.4.4`).
- `python3 -m pytest -v tests/python` — Run Python QA, parser, and pre-chunker tests.
- `python3 scripts/sync_docs_code.py` — Keep `docs/*_Code.gs.md` mirrors synced with `projects/*/Code.js`.

## Key Guardrails & Docs
- `test/architecture.test.ts` — `SparkCore` top-level GAS export parity, consumer manifest parity, dynamic model ladder, doc/BOM, and ratcheted debt checks.
- `docs/Automation_Architecture_Learnings_and_Best_Practices.md` — Operational patterns and recurring GAS/review gotchas.
- `docs/Automation_Decision_Rubric.md` — Automation tiering and decision rubric.
- `README.md` — Repository architecture and Production Pipeline Matrix.

## Agent skills

### Issue tracker

GitHub Issues on `wryenmeek/gemini-spark-automations` via `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five canonical labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`GLOSSARY.md` + `docs/adr/` at the repo root). See `docs/agents/domain.md`.

## PR-Time Drift Cue

When a PR diff modifies a **sheet schema**, **trigger cadence**, **active modality**, or **deployment flow**, include a single line in the PR summary naming the changed category (e.g., `External drift check: trigger cadence — human review needed for dependent Gemini Skills, Memories, and Scheduled Actions`). This keeps the check verifiable from the diff alone because external Gemini surfaces are not inventoried in this repository.
