# `gemini-spark`: Master Index & Systems Documentation Map

**Directory Location:** Google Drive / [`gemini-spark`](https://drive.google.com/drive/folders/1XQyRsEx8gQl8idUv_UhfRMYxS9dIx0tk) (`1XQyRsEx8gQl8idUv_UhfRMYxS9dIx0tk`)
**Maintained By:** Wryen Meek & Gemini (Antigravity)
**Last Verified & Audited:** December 26, 2026
**Status:** **100% Current, Canonical & Verified**

---

## 1. Overview of `gemini-spark`

`gemini-spark` is the central engineering repository and governance directory for all **Google Workspace background automations**, **knowledge extraction engines**, and **agentic data pipelines** across this account.

Every system in `gemini-spark` strictly adheres to the **Documentation Triad** defined in [`Automation_Architecture_Learnings_and_Best_Practices.md`](https://docs.google.com/document/d/1HgCvM8q9A19BfYb4AosPTsU7ZLyJAYYFww3qhTDI-6c/edit):
1. **Technical Specification & Code (`*.gs.md`):** Complete system architecture, schema definitions, and production source code.
2. **Operational SOP / QA Checklist (`*.md`):** Deterministic qualification criteria, collision avoidance rules, and validation steps.
3. **Live Container-Bound Project / Target Assets:** Bound directly to Google Sheets or target folders via `@google/clasp`.

---

## 2. Master Systems & Inventory Map

```mermaid
flowchart TD
    subgraph Gov["1. Architectural Governance & Shared Core"]
        Index["00_GEMINI_SPARK_INDEX<br><i>Master Systems Map</i>"]
        SparkCore["SparkCore (core/)<br><i>Standalone Library v1.0.0 + callDecisionsAPI</i>"]
        Contracts["contracts.json<br><i>Shared Cross-Tier Constants</i>"]
        DeployCD["deploy-gas.yml<br><i>Automated Core-First Clasp CD</i>"]
        Rubric["Automation Decision Rubric<br><i>Apps Script vs Local Python</i>"]
        BestPractices["Automation Architecture Learnings<br><i>Governing Engineering Standard</i>"]
        Clasp["Clasp Setup & Workflow<br><i>CLI Deployment Standard</i>"]
        Folders["Folder Creation vs Reuse<br><i>Drive Hierarchy Guidelines</i>"]
        ControlPlane["Automation_Control_Plane<br><i>12 Workflows / Telemetry / INC Queue</i>"]
        FeatureInc["Feature_Idea: INC-xxx Dispatch<br><i>Automated Triage & Remediation</i>"]
    end

    subgraph P1["2. Financial Receipts Ingestion"]
        P1_Code["Receipts_Ingestion_Automation_Code.gs.md"]
        P1_SOP["Financial_Receipts_Label_Refinement_Procedure"]
        P1_S26["2026 Receipts Inventory (82 rows)"]
        P1_S25["2025 Receipts Inventory (137 rows)"]
        P1_SOP --> P1_Code --> P1_S26 & P1_S25
    end

    subgraph P2["3. Writing Style & Tone Reference Index"]
        P2_Code["Writing_Style_Index_Automation_Code.gs.md"]
        P2_Sheet["Writing Style & Tone Reference Index<br><i>436 Master / 1,165 Rejected / 30 Proposals</i>"]
        P2_Code --> P2_Sheet
    end

    subgraph P3["4. Drive Root Tagging"]
        P3_Code["Drive_Tagging_Automation_Code.gs.md"]
        P3_QA["Drive_Tagging_QA_Procedures.md"]
        P3_Sheet["Drive Tagging Master Index<br><i>17 Root Tagged / 52 Queue Rows</i>"]
        P3_QA --> P3_Code --> P3_Sheet
    end

    subgraph P4["5. Universal Entity & Schema Extraction"]
        P4_Code["Entity_Extraction_Automation_Code.gs.md"]
        P4_QA["Entity_Extraction_QA_Procedures.md"]
        P4_Sub["Skill Resources Subfolder<br><i>campaign-entity-extraction</i>"]
        P4_QA --> P4_Code --> P4_Sub
    end

    subgraph P5["6. Semantic Knowledge Graph System"]
        P5_Code["Knowledge_Graph_Automation_Code.gs.md"]
        P5_QA["Knowledge_Graph_QA_Procedures.md"]
        P5_Seeds["assets/seeds/<br><i>OpenCypher Seeds for ArcadeDB</i>"]
        P5_QA --> P5_Code --> P5_Seeds
    end

    subgraph P6["7. GTD State Machine Automation"]
        P6_Code["GTD_State_Machine_Automation_Code.gs.md"]
        P6_QA["GTD_Operations_Change_Management_and_QA_Procedures.md"]
        P6_Sheet["GTD_Control_Plane"]
        P6_QA --> P6_Code --> P6_Sheet
    end

    subgraph P7["8. Offline Companion & Pre-Chunking Fleet"]
        P7_Chunker["fleet_prechunker.py<br><i>TOC & Bisection Slicer (<13.5MB)</i>"]
        P7_Scan3["scan_3rd_party_archives.py<br><i>689 Folders / 79 Oversized Books</i>"]
        P7_ScanS["scan_suppliments.py<br><i>24 Folders / 40 Oversized Books</i>"]
        P7_Scan3 & P7_ScanS --> P7_Chunker
        P7_Chunker -. "Extracted_Chapters" .-> P5_Code
    end
```

---

## 3. Complete File Catalog & Directory Inventory

| Category / System | Document Name in `gemini-spark` | Type | Document ID | Purpose / Target Asset |
| :--- | :--- | :--- | :--- | :--- |
| **0. Directory Index** | `00_GEMINI_SPARK_INDEX.md` | Google Doc | *(This Document)* | Single master table of contents and architecture map. |
| **1. Governance** | [`SparkCore`](../core/) | Apps Script Library | `1ivaQzWjBEYWT0bfohNiZR9acwhrIGJSF9TXSsDmM_wvxeqN2f3RgmWVh` | Standalone core library v1.0.0 providing model fleet, metadata, drive, and sheet utilities. |
| **1. Governance** | [`IMPLEMENTATION_PLAN.md`](IMPLEMENTATION_PLAN.md) | Markdown | Repository Standard | System architecture, 5-pipeline wiring, `callDecisionsAPI` seam, and CI/CD plan. |
| **1. Governance** | [`contracts.json`](../contracts.json) | JSON | Repository Standard | Single source of truth for cross-tier constants (`schema_v`, `max_description_chars`, `max_chunk_mb`, `gas_max_pdf_mb`, `extracted_chapters_dir`). |
| **1. Governance** | [`GAS_Continuous_Deployment.md`](GAS_Continuous_Deployment.md) | Markdown | Repository Standard | Setup, secrets, and token rotation for [`.github/workflows/deploy-gas.yml`](../.github/workflows/deploy-gas.yml). |
| **1. Governance** | [`Automation Decision Rubric - Apps Script vs Local Python.md`](https://docs.google.com/document/d/1XtL0AET8xsvXR0KHHGgRoo3-fucssnRabV35qUYp1xY/edit) | Google Doc | `1XtL0AET8xsvXR0KHHGgRoo3-fucssnRabV35qUYp1xY` | Execution rubric for Cloud Apps Script vs. Local Sandbox Python. |
| **1. Governance** | [`Automation_Architecture_Learnings_and_Best_Practices.md`](https://docs.google.com/document/d/1HgCvM8q9A19BfYb4AosPTsU7ZLyJAYYFww3qhTDI-6c/edit) | Google Doc | `1HgCvM8q9A19BfYb4AosPTsU7ZLyJAYYFww3qhTDI-6c` | Canonical engineering baseline: traps, zero-token patterns, and standards. |
| **1. Governance** | [`Clasp_Setup_and_Development_Workflow.md`](https://docs.google.com/document/d/1gjhRmtCTUz6dAUx_O6s8PtCp4hMWlWkSZ2AiAwskutY/edit) | Google Doc | `1gjhRmtCTUz6dAUx_O6s8PtCp4hMWlWkSZ2AiAwskutY` | Standard operating procedure for CLI development via `@google/clasp`. |
| **1. Governance** | [`Folder_Creation_vs_Reuse_Guidelines.md`](https://docs.google.com/document/d/1yACv59zijgBy2naWMZREyBfyJqNRMXNxyzrJYfjmnks/edit) | Google Doc | `1yACv59zijgBy2naWMZREyBfyJqNRMXNxyzrJYfjmnks` | Drive directory taxonomy, sharing rules, and anti-sprawl guidelines. |
| **1. Governance** | [`Automation_Control_Plane`](https://docs.google.com/spreadsheets/d/13XUywbF6EFQRCsFqTXvP9UzuSM-6601XDoM8FbG43G8/edit) | Spreadsheet | `13XUywbF6EFQRCsFqTXvP9UzuSM-6601XDoM8FbG43G8` | Master registry (`Pipeline_Registry`), `Run_Telemetry`, and `Incident_&_Dispatch_Queue`. |
| **1. Governance** | [`Feature_Idea_Automated_Incident_Dispatch_and_Remediation.md`](Feature_Idea_Automated_Incident_Dispatch_and_Remediation.md) | Google Doc / Markdown | `1CgkxZOT3mZYvdoP2w9UmbW3R2UnGv5lFLVXwHzaihGA` | Self-healing closed-loop architecture for `INC-xxx` triage, validation, and auto-close. |
| **2. Receipts Ingestion** | [`Receipts_Ingestion_Automation_Code.gs.md`](https://docs.google.com/document/d/1ezcHQvkzr4sM-uLSWiQToKgvWaozWohLrstsAe6UA7g/edit) | Google Doc | `1ezcHQvkzr4sM-uLSWiQToKgvWaozWohLrstsAe6UA7g` | Zero-token daily 8:30 AM Gmail receipt processor and dual-schema mapper. |
| **2. Receipts Ingestion** | [`Financial_Receipts_Label_Refinement_Procedure`](https://docs.google.com/document/d/1TNP58lmMvvi3BHIPTgfVMlm14gPK34QCxWTE5jmlBmk/edit) | Google Doc | `1TNP58lmMvvi3BHIPTgfVMlm14gPK34QCxWTE5jmlBmk` | 15-merchant filter registry and Section 2 qualification/disqualification rules. |
| **3. Writing Style Index** | [`Writing_Style_Index_Automation_Code.gs.md`](https://docs.google.com/document/d/1vLxrT-IdxoSXEYNRTHK05DobNn6ZStVdrERm8gIFu7Q/edit) | Google Doc | `1vLxrT-IdxoSXEYNRTHK05DobNn6ZStVdrERm8gIFu7Q` | Autonomous delta scanner, dynamic multi-model fleet, and taxonomy clustering. |
| **3. Writing Style Index** | [`Writing_Style_Index_Corpus_Enhancements_Spec.md`](Writing_Style_Index_Corpus_Enhancements_Spec.md) | Markdown / Google Doc | `1g0R12Gs5QQY_rjY0H-BxsKaNZHelZj_O7H35bs58dFc` | Source-of-truth spec for multi-modality expansion (#11) and deterministic stylometry / Voice Card synthesis (#12). |
| **3. Writing Style Index** | [`Writing Style & Tone Reference Index`](https://docs.google.com/spreadsheets/d/1HPY3pKrgzeJr1FMLiK_UNyNJcfPTanJoPRL3ikF_nA8/edit) | Spreadsheet | `1HPY3pKrgzeJr1FMLiK_UNyNJcfPTanJoPRL3ikF_nA8` | Live Master Sheet: 436 Master, 1,165 Rejected, 30 Taxonomy Proposals. |
| **4. Drive Root Tagging** | [`Drive_Tagging_Automation_Code.gs.md`](https://docs.google.com/document/d/1VZj8q42K6X6TEOqvwRdNb-rS2TnHTAMf1jKZazOZeoU/edit) | Google Doc | `1VZj8q42K6X6TEOqvwRdNb-rS2TnHTAMf1jKZazOZeoU` | Root scanner, multimodal PDF inlineData vision, and review queue deduplication. |
| **4. Drive Root Tagging** | [`Drive_Tagging_QA_Procedures.md`](https://docs.google.com/document/d/1sUoDzsLKt1JyLpruwnReAHhAqvuraE_UMOzRKTr1BL4/edit) | Google Doc | `1sUoDzsLKt1JyLpruwnReAHhAqvuraE_UMOzRKTr1BL4` | 4-tier QA checklists for spreadsheets, Apps Script code, and Drive tags. |
| **4. Drive Root Tagging** | [`Drive Tagging Master Index`](https://docs.google.com/spreadsheets/d/1XE78-Gae0a5DfkuC0lJcy62XjreqPIPovy8LuoAT3gA/edit) | Spreadsheet | `1XE78-Gae0a5DfkuC0lJcy62XjreqPIPovy8LuoAT3gA` | Live Review Queue (52 rows), Tag Taxonomy Master, Corrections Log. |
| **5. Entity Extraction** | [`Entity_Extraction_Automation_Code.gs.md`](https://docs.google.com/document/d/1MyP4sjx1BXIwjiKq-3sG0k-ozX7c3vWdhlPQa68mpTw/edit) | Google Doc | `1MyP4sjx1BXIwjiKq-3sG0k-ozX7c3vWdhlPQa68mpTw` | Universal OpenAPI 3.0 schema extraction, executable test synthesis, coverage scoring. |
| **5. Entity Extraction** | [`Entity_Extraction_QA_Procedures.md`](https://docs.google.com/document/d/1xqckd5v2yOPkGnTkXrzZsUYHuUCnFzdAHnsq5dYdhFQ/edit) | Google Doc | `1xqckd5v2yOPkGnTkXrzZsUYHuUCnFzdAHnsq5dYdhFQ` | Contract return verification, assertion testing, and coverage QA rubric. |
| **5. Entity Extraction** | [`Skill Resources - campaign-entity-extraction`](https://drive.google.com/drive/folders/1qrsATL6edhrjs3HsY_R73ekoJdBm3nNP) | Subfolder | `1qrsATL6edhrjs3HsY_R73ekoJdBm3nNP` | Python validator scripts, domain profiles, and meta-schema discovery docs. |
| **6. Knowledge Graph** | [`Knowledge_Graph_Automation_Code.gs.md`](https://drive.google.com/file/d/1GXWpPDTaoj5MyWjZjstAhsMBU8JgmEmt/view) | Markdown | `1GXWpPDTaoj5MyWjZjstAhsMBU8JgmEmt` | BFS folder crawler, 18-model discovery ladder, idempotent OpenCypher generator. |
| **6. Knowledge Graph** | [`Knowledge_Graph_QA_Procedures.md`](https://drive.google.com/file/d/10lj16vFN6ryN0UUDe62H0AgCXgbYCp6G/view) | Markdown | `10lj16vFN6ryN0UUDe62H0AgCXgbYCp6G` | QA checklists for graph entity vertices, relationships, and ArcadeDB seeds. |
| **7. GTD State Machine** | [`GTD_State_Machine_Automation_Code.gs.md`](GTD_State_Machine_Automation_Code.gs.md) | Markdown | Repository Mirror | Mirror of `projects/gtd-state-machine/Code.js`: Tier 1 sender rules, Decisions API triage, Tasks/Calendar sync, weekly log rotation, and subscription audits. |
| **7. GTD State Machine** | [`GTD_Operations_Change_Management_and_QA_Procedures.md`](GTD_Operations_Change_Management_and_QA_Procedures.md) | Markdown | Repository Standard | Operational controls, change management, and QA checklists for `projects/gtd-state-machine/Code.js` and `runWeeklyPaidSubscriptionAudit`. |
| **8. Offline Companion** | [`spark-wheels/`](../spark-wheels/) | Wheel Depot | Repository Directory | Offline Python wheel depot and airgapped distribution runbooks. |
| **8. Pre-Chunking Fleet** | [`scripts/fleet_prechunker.py`](../scripts/fleet_prechunker.py) | Python CLI Engine | Repository Script | TOC bookmark slicing, adaptive page budgeting, 150 DPI raster optimization, and dynamic `Extracted_Chapters` Drive routing. |
| **8. Pre-Chunking Fleet** | [`scripts/scan_3rd_party_archives.py`](../scripts/scan_3rd_party_archives.py) | Python CLI Crawler | Repository Script | Recursive BFS crawler for 3rd Party Archives (`13Ovbl0JQZ3EGXDBY7UDFeSP6gd8_sHTC`). |
| **8. Pre-Chunking Fleet** | [`scripts/scan_suppliments.py`](../scripts/scan_suppliments.py) | Python CLI Crawler | Repository Script | Recursive BFS crawler for Suppliments hierarchy (`1RgAo-hdJ8qIERzyaa1xfvH9DZyhffsO9`). |

---

## 4. Metadata Schema v1 JSONL Compliance

All items in `gemini-spark` must maintain a compact, machine-readable JSONL description on their Drive file resource conforming to [`contracts.json`](../contracts.json) (`schema_v: 1`, `max_description_chars: 1024`; `contracts.json` also defines `max_chunk_mb: 13.5`, `gas_max_pdf_mb: 15.0`, and `extracted_chapters_dir: "Extracted_Chapters"` for PDF pre-chunking and Drive routing):
```json
{"schema_v": 1, "doc_type": "<DocType>", "tags": ["<Tag1>", "<Tag2>"], "confidence": 1.0, "tagged_by": "gemini_auto"}
```
This enables zero-token pre-flight filtering for automated scripts and cross-platform machine readability.
