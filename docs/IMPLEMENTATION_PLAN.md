# Gemini Spark Automations — Architecture & Implementation Plan

**Repository:** [`wryenmeek/gemini-spark-automations`](https://github.com/wryenmeek/gemini-spark-automations)
**Status:** **Implemented, Verified & Deployed**
**Author:** Wryen Meek & Gemini (Antigravity)
**Target Environments:** Google Apps Script (V8 runtime), Node.js / Bun (CI & Unit Testing), Python 3.12+ (Offline Processing & Wheel Bridge)

---

## 1. Executive Summary & Purpose

The `gemini-spark-automations` repository centralizes the architecture, shared infrastructure, and deployment automation for the Google Workspace pipelines powering the `gemini-spark` ecosystem.

Historically, automations were created as container-bound Google Apps Scripts attached to individual Google Sheets, accompanied by Google Docs in Google Drive representing system code and operational SOPs. While functional, this introduced three critical maintenance bottlenecks:
1. **Redundant Infrastructure:** Duplicate model rotation, quota handling, regex parsing, and Drive crawler code copied across every project.
2. **Missing Local Verification:** Inability to run automated CI/CD unit tests, linting, or type checking before pushing code live via clasp.
3. **Execution Boundary Limits:** Large asset workflows (such as multi-megabyte PDFs and binary archives) frequently exceeded Apps Script's 6-minute execution window and 15 MB payload limits without an offline companion processing tier.

This implementation plan establishes a unified, dual-runtime architecture:
- **`core/` (SparkCore):** A reusable standalone Google Apps Script library and CommonJS module providing robust shared services (model fleet routing, zero-token Drive metadata, safe document handling, sheet hygiene, and execution supervisors).
- **`projects/`:** Clean container-bound implementations linking directly to production Google Sheets via `@google/clasp`.
- **`scripts/` & `spark-wheels/`:** An offline Python tier handling high-throughput Drive crawling, PDF pre-chunking, and offline dependency distribution.
- **`test/` & `tests/`:** Dual-language automated verification suites running in GitHub Actions CI with fail-closed quality gates.

---

## 2. System Architecture

```mermaid
flowchart TD
    subgraph Offline["Offline Companion Tier (Python 3.12+)"]
        Prechunker["fleet_prechunker.py<br><i>TOC & Bisection PDF Slicing</i>"]
        Scanner["scan_3rd_party_archives.py<br><i>Recursive Metadata Crawl</i>"]
        Wheels["spark-wheels/<br><i>Offline Wheel Depot</i>"]
    end

    subgraph Contracts["Shared Cross-Tier Contract"]
        ContractsJSON["contracts.json<br><i>schema_v, limits, Extracted_Chapters</i>"]
    end

    subgraph Core["Shared Library Tier (core/src)"]
        SparkCore["SparkCore Facade<br><i>+ callDecisionsAPI (/v1beta/decisions)</i>"]
        Fleet["GeminiFleet<br><i>Dynamic Ladder, 429 Tracking & Decisions API</i>"]
        Meta["DriveMetadata<br><i>Schema v1 JSONL</i>"]
        Utils["DriveUtils<br><i>Safe I/O & BFS Crawler</i>"]
        Sheets["SheetKit<br><i>Hygiene & Formula Defense</i>"]
        Harness["Harness<br><i>Budget Supervisor</i>"]
        SparkCore --> Fleet & Meta & Utils & Sheets & Harness
    end

    subgraph Pipelines["Production Pipelines (projects/)"]
        P1["Receipts Ingestion<br><i>Gmail to Sheets</i>"]
        P2["Writing Style Index<br><i>Prose Analysis & Taxonomy</i>"]
        P3["Drive Tagging<br><i>Multimodal Classifier</i>"]
        P4["Knowledge Graph<br><i>ArcadeDB Cypher Seeds</i>"]
        P5["GTD State Machine<br><i>Gmail Triage & Tasks/Calendar Sync</i>"]
    end

    subgraph CI["Quality & CI/CD Gates (.github/workflows)"]
        BunCI["Bun Test Harness<br><i>Apps Script VM Simulation</i>"]
        PyCI["Pytest & Ruff<br><i>Fail-Closed Python Quality</i>"]
        ClaspCD["deploy-gas.yml / deploy.sh<br><i>Core-First Clasp CD</i>"]
    end

    ContractsJSON -.-> Offline & Core
    Offline -->|Pre-chunked sub-14MB assets| Core
    Core --> Pipelines
    CI --> Core & Pipelines & Offline
```

---

## 3. Core Library Subsystem Requirements & Design

All shared infrastructure resides in [`core/src/`](file:///Users/wryen/.gemini/antigravity/scratch/gemini-spark-automations/core/src) and must satisfy dual-runtime compatibility (Apps Script V8 global scope and Bun/Node CommonJS module loading).

### 3.1 SparkCore Facade & Module Resolution (`SparkCore.js`)
- **Universal Export:** Subsystems must resolve cleanly in both browser/Apps Script global scope and CommonJS (`require("./src/...")`) environments without throwing `ReferenceError`.
- **Lazy Getter Resolution:** Subsystems (`GeminiFleet`, `DriveMetadata`, `DriveUtils`, `SheetKit`, `Harness`) must be bound through dynamic getter properties on `SparkCore` so that load order differences in Apps Script or test harnesses do not cause undefined references.
- **Convenience Delegation:** Direct facade methods must validate subsystem availability and throw actionable diagnostic errors if an underlying module is missing.

### 3.2 Dynamic Gemini Model Fleet (`GeminiFleet.js`)
- **Flash-First Prioritization:** Model ranking must prioritize fast, cost-effective Flash models (`gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-3.5-flash`) before escalating to heavy reasoning tiers (`gemini-2.5-pro`, `gemini-4-argon`).
- **Dynamic Model Discovery:** Actively query `GET /v1beta/models`, keeping only `gemini-*` models that support `generateContent` and filtering out non-generative or single-modality endpoints (`tts`, `image`, `lyria`, `robotics`, `embed`/`embedding`, `audio`, `live`, `veo`, `decision`, `transcribe`, `computer-use`, `gemma`). Cached discovery lists are re-filtered on read; daily-quota bans still expire at Pacific midnight.
- **Decisions API (`callDecisionsAPI`):** Classification questions go to `POST /v1beta/decisions` with model `gemini-decision-1` (0 output tokens) and header auth (`x-goog-api-key`), sending `{ model, input, questions }` and reading `{ answers, usage }`; failures return `{ ok: false, reason }` instead of throwing, and a daily-quota 429 bans the model until Pacific midnight. `gtd-state-machine` (`callGeminiDecisionsApi`) delegates to it for Tier 2 email classification (enforced by Guardrail `2b` in `test/consumer_architecture.test.ts`), and `writing-style-index` uses it for its Rule 1 pre-screen before full taxonomy extraction (disable with script property `RULE1_DECISIONS_PRESCREEN=off`). A file is rejected only when the pre-screen's `ai_generated` confidence meets the System_Config key `AI_REJECTION_CONFIDENCE_THRESHOLD` (default 0.90), which is separate from the auto-index `CONFIDENCE_THRESHOLD`.
- **Canonical Model Ladder Export:** Expose the centralized 18-tier priority ladder via `DEFAULT_MODEL_LADDER` and `getDynamicModelLadder(apiKey, configLadder)` on both `GeminiFleet` and `SparkCore`, providing a single point of truth across all sister pipelines.
- **Canonical Model Naming:** Automatically strip any leading `models/` prefix from requested model strings to ensure URLs never construct invalid paths like `models/models/...`.
- **Quota Separation (RPM vs. RPD):**
  - Transient HTTP 429 / 503 limits must trigger exponential backoff pauses (default: 1,500ms) and inline retries.
  - Hard daily exhaustion (Resource Exhausted / RPD) must ban the model across `CacheService` and `ScriptProperties` until UTC midnight, rotating immediately to the next ladder tier.
- **Deterministic Fast-Exit on Safety Filtering:** If a response candidate contains a `finishReason` of `SAFETY`, `RECITATION`, or `BLOCKLIST`, or if `promptFeedback.blockReason` is present, execution must exit immediately with `{ error: "BLOCKED_BY_SAFETY" }` rather than wasting API quota rotating through remaining models.
- **Execution Budget Checks:** Model ladder iteration must accept an optional `isTimeExpiring()` callback, halting rotation before exceeding script runtime thresholds.
- **Session-Level Token Budget Helpers:** Expose `createTokenBudget(maxTokens)`, `getSessionTokenUsage()`, and `resetSessionTokenBudget(maxTokens)` on both `GeminiFleet` and `SparkCore` to passively track run-level token usage (including `thoughtsTokenCount` in output), enforce optional cumulative caps across `callGeminiAPI` / `callDecisionsAPI` (via `resetSessionTokenBudget` or per-call `{ tokenBudget }` / `{ maxTokensPerSession }`), and stay unbounded by default when `maxTokens` is `null`/`""`/`NaN` (while `0` or negative blocks immediately).
- **Conversational Code Block Extraction:** Extract structured JSON from responses using robust regex patterns (`/```(?:json)?\s*([\s\S]*?)\s*```/`) to tolerate conversational preambles or postscripts generated by LLMs.
- **Single Source of Model Priority:** Model priority rankings must be derived dynamically from the position in `DEFAULT_MODEL_LADDER` rather than maintaining duplicate lookup tables.

### 3.3 Zero-Token Storage Metadata (`DriveMetadata.js`)
- **Schema v1 JSONL Specification:** Machine-readable JSONL formatted metadata stored directly in the Google Drive file `description` property (max 1,024 characters).
- **Strict Schema Enforcement:** `parseMetadata` must require `schema_v === 1` to prevent false positive classification from unstructured user descriptions or arbitrary JSON.
- **Zero-Token Pre-Flight Screening:** Scheduled crawlers can identify pre-processed files with zero LLM API spend by verifying `description.includes('"schema_v"')`.
- **Progressive Tag Trimming:** If the serialized metadata payload exceeds 1,024 bytes, tags must be progressively trimmed down to zero tags if necessary to satisfy Drive API limits before failing.

### 3.4 Safe Drive I/O & Bounded Extraction (`DriveUtils.js`)
- **MIME Type Trap Prevention:** Never invoke `DriveApp.Folder.createFile` with `MimeType.GOOGLE_DOCS` (which throws a runtime exception in Apps Script). Use `DocumentApp.create()` followed by `file.moveTo(targetFolder)`.
- **Heap OOM Defense:** When extracting text snippets from multi-megabyte documents, pre-slice a character sampling window (`Math.max(1000, wordLimit * 30)`) before executing regex whitespace splitting, preventing Apps Script V8 heap exhaustion.
- **25+ Character ID Extraction:** Use regex pattern `/([-\w]{25,})/` to reliably parse pure Google Drive File IDs from arbitrary URLs, sharing links, or raw ID strings.
- **Bounded BFS Tree Crawling:** Implement recursive folder discovery with depth bounding, visited ID tracking, and execution time budget checks to guard against cyclic folder links.
- **Parent ID & Hierarchy Filtering:** Provide `getPrimaryParentId(file)` and `isFolderExcluded(file, excludedFolderIds)` to verify folder membership against blacklists without repetitive `while(parents.hasNext())` boilerplate.
- **Excluded Title Pre-Filtering:** Provide `isTitleExcluded(title, keywords)` for fast, zero-token regex/substring screening.
- **Multi-Format Shape Extraction:** Support text extraction across Google Docs, text/markdown files, and Google Slides presentation shapes (`SlidesApp.openById`) within configured word limits.

### 3.5 Spreadsheet Hygiene & Injection Defense (`SheetKit.js`)
- **Queue Deduplication:** Extract pending IDs from sheets before queuing to prevent unbounded duplicate queue growth.
- **Data Normalizers:**
  - Standardize float years (`2025.0` -> `"2025"`).
  - Convert Excel serial date numbers (`46241.0` -> `"2026-08-07"`).
  - Parse ISO date strings (`"2025-08-15"` -> `"2025"` or `"2025-08-15"`).
- **Dynamic Grid Expansion:** Automatically expand both rows (`insertRowsAfter`) and columns (`insertColumnsAfter`) when appending data that exceeds existing spreadsheet boundaries.
- **Formula Injection (CSV Injection) Sanitization:** Sanitize all string cell values by prefixing dangerous characters (`=`, `+`, `-`, `@`, `\t`, `\r`) with a single quote (`'`), ensuring untrusted file titles or LLM output cannot execute malicious spreadsheet formulas.
- **In-Place Column Hygiene:** Provide `deduplicateRowsByColumn(sheet, colIndex, options)` to remove duplicate rows from bottom to top, `normalizeDateColumn(sheet, colIndex, options)` for in-place date cleaning, and `backfillEmptyCells(sheet, targetColIndex, options)` for taxonomy backfills.

### 3.6 Execution Supervisor & Trigger Lifecycle (`Harness.js`)
- **Runtime Budget Supervisor:** Monitor execution time against Google's hard 6-minute cutoff (default budget: 240,000ms), allowing loops to exit cleanly, persist state checkpoints, and reschedule without script crashes.
- **Chunked `PropertiesService` State Persistence:** Provide `writeChunkedState(key, value, options)`, `readChunkedState(key, options)`, and `clearChunkedState(key, options)` (exposed via `Harness` and `SparkCore`) to serialize and persist multi-step suspend/resume state beyond Google Apps Script's 9KB per-property limit using UTF-8 byte-bounded chunks (default 8,000 bytes), manifest checksum verification, automatic stale-chunk cleanup on shrinking overwrites, and safe fallback on corrupt or missing chunks.
- **Idempotent Trigger Lifecycle Management:** Provide `clearTriggers(handlerNames)`, `installDailyTrigger(handlerName, hour, minute)`, `installIntervalTrigger(handlerName, intervalMinutes)`, and `installWeeklyTrigger(handlerName, dayOfWeek, hour)` to prevent stale or duplicate trigger accumulation across script redeployments.
- **Consolidated Alerting & Notifications:** Standardize `createTaskAlert(title, notes, options)` for actionable Google Tasks creation with fallback email routing, and `sendEmailDigest(options)` for multi-recipient digest delivery.
- **Safe Execution Wrapping:** Standardize `safeExecute` wrappers for resilient execution with default fallback return values.

---

## 4. Offline Processing & Tooling Requirements (`scripts/`)

To support documents exceeding Google Apps Script limits (such as 100MB+ rulebooks and high-resolution PDFs), offline Python tools complement the cloud pipelines.

### 4.1 Fleet Pre-Chunker (`fleet_prechunker.py`)
- **Smart TOC & Recursive Bisection:** Slices PDFs using Level 1/2 Table of Contents bookmarks. Slices exceeding 13.5 MB are recursively bisected; single pages exceeding limits are re-rasterized at 150 DPI.
- **Subprocess Safety & Timeouts:** All external CLI calls (`gdrive readonly`, `gdrive mutate`) must specify explicit timeouts (minimum 15s; 60s for metadata/mkdir, 300s for file upload/download) and handle `subprocess.TimeoutExpired`.
- **4-Token Output Parsing:** Parser must robustly extract filenames on variable-token CLI output, correctly distinguishing folder lines from multi-word filenames.
- **Path Traversal Protection:** Sanitize downloaded filenames via `os.path.basename` and enforce that file destination paths resolve strictly within the designated temporary workspace directory.
- **Fail-Closed Folder Creation:** If remote directory creation fails, return `None` and abort rather than dumping sliced chunks into parent or publisher root folders.
- **Atomic Upload Verification:** Only mark a document as `completed` in persistent state if 100% of chunks are verified in Google Drive; partial uploads must be recorded as `partial_failure`.
- **Resource Cleanup:** All PyMuPDF document instances (`chunk_doc`, `opt_doc`, `doc`) must be closed in `finally` blocks to prevent descriptor leaks.
- **Portability:** Use `os.path.expanduser("~/Downloads")` instead of hardcoded user directories, and make binary dependencies optional at import time.

### 4.2 3rd Party Archive Scanner (`scan_3rd_party_archives.py`)
- **Recursive BFS Crawler:** Discovers publisher archives, categorizes regular vs. oversized PDFs, and persists `parent_id` and `parent_path` metadata for automated pipeline targeting.

---

## 5. Deployment & Security Standards

### 5.1 Multi-Project Clasp Deployment (`deploy.sh`)
- **Uniform Project Structure:** All 5 production pipelines (`projects/receipts-ingestion`, `projects/writing-style-index`, `projects/drive-tagging`, `projects/knowledge-graph-ingestion`, `projects/gtd-state-machine`) and the standalone library (`core/`) must deploy via standardized `deploy_bound_project` and `deploy_standalone_library` functions.
- **Idempotent Push:** Verify `.clasp.json` configuration and execute clasp push with clear error reporting.
- **Continuous Deployment:** `.github/workflows/deploy-gas.yml` pushes `core/` first, then changed `projects/*` directories, after CI passes on `main` (see [`GAS_Continuous_Deployment.md`](GAS_Continuous_Deployment.md)).

### 5.2 Least-Privilege OAuth Scopes (`appsscript.json`)
- Standalone libraries and pipelines must request only required functional scopes (`drive`, `documents`, `spreadsheets`, `script.external_request`, `script.send_mail`).
- Overprivileged scopes (such as `userinfo.email` and `script.storage`) are pruned unless explicitly required by user identity flows.

### 5.3 SparkCore Standalone Script & Library Linking
- **Standalone Script ID:** `1ivaQzWjBEYWT0bfohNiZR9acwhrIGJSF9TXSsDmM_wvxeqN2f3RgmWVh`
- **Current Version:** `1` (`SparkCore v1.0.0`)
- **Editor URL:** [https://script.google.com/d/1ivaQzWjBEYWT0bfohNiZR9acwhrIGJSF9TXSsDmM_wvxeqN2f3RgmWVh/edit](https://script.google.com/d/1ivaQzWjBEYWT0bfohNiZR9acwhrIGJSF9TXSsDmM_wvxeqN2f3RgmWVh/edit)
- **Pipeline Wiring:** All 5 container-bound pipelines (`projects/receipts-ingestion`, `projects/writing-style-index`, `projects/drive-tagging`, `projects/knowledge-graph-ingestion`, `projects/gtd-state-machine`) declare `SparkCore` as an external library dependency in `appsscript.json`. `projects/gtd-state-machine` and `projects/writing-style-index` additionally consume `SparkCore.callDecisionsAPI` (`POST /v1beta/decisions` with `gemini-decision-1`, 0 output tokens), while shared cross-tier constants (`schema_v`, `max_description_chars`, `max_chunk_mb`, `gas_max_pdf_mb`, `extracted_chapters_dir`) live in root `contracts.json`.
  ```json
  "dependencies": {
    "libraries": [
      {
        "userSymbol": "SparkCore",
        "libraryId": "1ivaQzWjBEYWT0bfohNiZR9acwhrIGJSF9TXSsDmM_wvxeqN2f3RgmWVh",
        "version": "1",
        "developmentMode": true
      }
    ]
  }
  ```

### 5.4 Offline Python Wheel Depot (`spark-wheels/`)
- **Dependency Manifest:** Pinned `spark-wheels/requirements.txt` containing `pymupdf>=1.24.0`, `google-api-python-client>=2.100.0`, `google-auth>=2.20.0`, `requests>=2.31.0`.
- **Airgapped Staging:** Staged locally via `pip download -r requirements.txt -d .` and installed in network-isolated sandboxes via `pip install --no-index --find-links . -r requirements.txt`.
- **Automated CI Validation:** Verified on every PR and main branch push via `pip install --dry-run -r spark-wheels/requirements.txt`.

---

## 6. Verification & Quality Assurance Architecture

```mermaid
flowchart LR
    subgraph TS["TypeScript / Bun Suite"]
        CoreTest["test/core.test.ts<br><i>Unit Tests</i>"]
        AppsTest["test/apps_script.test.ts<br><i>Pipeline Tests</i>"]
        Typecheck["tsc --noEmit<br><i>Strict Static Typing</i>"]
    end

    subgraph PY["Python Quality Suite"]
        Pytest["pytest -v tests/python<br><i>11 Tests</i>"]
        RuffLint["ruff check scripts/ tests/<br><i>Fast Linter</i>"]
        RuffFmt["ruff format --check<br><i>Code Formatter</i>"]
    end

    subgraph CI["GitHub Actions CI (.github/workflows/ci.yml)"]
        RunBun["Bun Test Run"]
        RunPy["Fail-Closed Pytest"]
        RunWheel["Offline Wheel Bridge Dry-Run"]
    end

    TS --> RunBun
    PY --> RunPy & RunWheel
```

### 6.1 Test Suite Breakdown
1. **SparkCore Test Suite ([`test/core.test.ts`](file:///Users/wryen/.gemini/antigravity/scratch/gemini-spark-automations/test/core.test.ts)):**
   - Comprehensive unit tests verifying CommonJS/TS module resolution, safety filter fast-exit, heap OOM sampling, quota tracking, formula injection escaping, column expansion, tag trimming, trigger management, slide extraction, sheet hygiene, chunked `PropertiesService` state persistence, and task/email alerting.
2. **Production Pipeline Regression Suite ([`test/apps_script.test.ts`](file:///Users/wryen/.gemini/antigravity/scratch/gemini-spark-automations/test/apps_script.test.ts)):**
   - End-to-end simulated tests for receipt extraction, writing style delta indexing, drive tagging vision payloads, and knowledge graph Cypher generation.
3. **Python Regression Suite ([`tests/python/`](file:///Users/wryen/.gemini/antigravity/scratch/gemini-spark-automations/tests/python)):**
   - Unit tests covering 4-token CLI parsing, subprocess timeout handling, partial upload failure marking, path traversal sanitization, and fail-closed folder creation.
4. **Total Repository Test Coverage:**
   - Automated Bun tests (unit, pipeline, and architecture guardrails) plus Pytest tests are executed across local runs and CI.

### 6.2 CI Fail-Closed Guarantees
- Continuous integration in [`.github/workflows/ci.yml`](file:///Users/wryen/.gemini/antigravity/scratch/gemini-spark-automations/.github/workflows/ci.yml) runs Python tests directly via `pytest -v tests/python` without skip conditions, ensuring tests cannot be silently bypassed.
- Strict static type checking via `tsc --noEmit` ensures all subsystem facade types match across implementations.
