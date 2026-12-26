# Glossary

Canonical domain terminology for `gemini-spark-automations`. Keep entries concise and free of implementation details.

## Core Architecture

- **SparkCore**: The shared standalone Google Apps Script library consumed by all production Workspace pipelines.
- **Production Pipeline**: One of the five container-bound Google Workspace automation projects deployed on top of SparkCore (`receipts-ingestion`, `writing-style-index`, `drive-tagging`, `knowledge-graph-ingestion`, `gtd-state-machine`).
- **Cross-Tier Contract**: A shared, canonical constant or limit enforced identically across both the Google Apps Script tier and the local Python tooling tier.
- **Decisions API Seam**: The zero-output-token structured classification boundary used by pipelines to triage or categorize items without free-form text generation.
- **Offline Companion**: Local Python tooling that handles work unsuitable for cloud Apps Script execution (such as large PDF slicing and pre-chunking).

## Data & Drive Conventions

- **Metadata Schema v1**: The compact, machine-readable JSONL description attached to managed Drive files for zero-token pre-flight filtering.
- **Extracted_Chapters**: The standardized Drive subfolder naming convention holding pre-chunked PDF chapters produced by offline tooling for downstream pipeline ingestion.
- **App-Managed Root Folder**: An immutable `My Drive` root folder owned by an external application (`Google AI Studio`, `Colab Notebooks`, `Homebrewery`); never moved, nested, or used for external files.
- **Drive Shortcut**: A lightweight pointer placed in a secondary domain folder when a file belongs to multiple domains, avoiding duplication or mis-nesting.

## Governance

- **Documentation Triad**: The three-part standard for every production system: (1) technical specification and code mirror, (2) operational SOP/QA procedure, and (3) live container-bound project or target asset.
- **Control Plane**: Bound master spreadsheets serving as authoritative runtime configuration (`System_Config`), run telemetry (`Run_Telemetry`), and incident queues (`Incident_&_Dispatch_Queue`).
- **Architecture Ratchet**: Diff-aware guardrail enforcing zero violations on touched files, blocking regressions on untouched files, and requiring baseline tightening when legacy debt is fixed.

## Execution & Inference

- **Tier 1 / Tier 2 Hybrid**: Execution model separating deterministic zero-token Workspace rules (Tier 1: Gmail filters, regex, Drive metadata) from probabilistic Gemini inference (Tier 2), promoting resolved exceptions back into Tier 1 rules.
- **Dynamic Model Ladder**: Flash-first failover chain discovered at runtime via `GET /v1beta/models` (excluding specialized/non-generative models) that distinguishes transient RPM throttles from daily RPD exhaustion.
- **Execution Budget**: Soft runtime timer (default 240s) checked inside loops and API failover so Apps Script runs yield cleanly before Google's hard 360s execution cutoff.
- **Mutually Exclusive GTD State Label**: Invariant ensuring each Gmail thread holds at most one active GTD state label at a time.
- **Rule Promotion Closure**: Closed-loop practice of promoting resolved Tier 2 LLM exceptions back into deterministic Tier 1 rules.
