# Feature Idea: Automated Incident Dispatch, Triage, Remediation & Review (INC-xxx)

- **Location:** Google Drive / [gemini-spark](https://drive.google.com/drive/folders/1XQyRsEx8gQl8idUv_UhfRMYxS9dIx0tk) (`1XQyRsEx8gQl8idUv_UhfRMYxS9dIx0tk`)
- **Target Control Plane:** [Automation_Control_Plane](https://docs.google.com/spreadsheets/d/13XUywbF6EFQRCsFqTXvP9UzuSM-6601XDoM8FbG43G8/edit) (`13XUywbF6EFQRCsFqTXvP9UzuSM-6601XDoM8FbG43G8`)
- **Governing Standards:** [Automation_Architecture_Learnings_and_Best_Practices.md](https://docs.google.com/document/d/1HgCvM8q9A19BfYb4AosPTsU7ZLyJAYYFww3qhTDI-6c/edit) | [GTD_Operations_Change_Management_and_QA_Procedures.md](https://docs.google.com/document/d/1i1YDR1tLmZ_-vOpMuGMifG3Ux9kaau3SxXz8ZKgJKAs/edit)
- **Status:** Feature Idea / Future Exploration (Proposed December 13, 2026)

---

## 1. Objective & Problem Statement

Currently, the `Incident_&_Dispatch_Queue` tab inside [Automation_Control_Plane](https://docs.google.com/spreadsheets/d/13XUywbF6EFQRCsFqTXvP9UzuSM-6601XDoM8FbG43G8/edit) operates as a passive record: errors are logged manually or via isolated script alerts, requiring explicit manual inspection to prioritize, debug, and reconcile.

This proposal transforms `Incident_&_Dispatch_Queue` into an active, self-healing closed loop across all Google Apps Script pipelines and Gemini Scheduled Actions. By standardizing ingestion with deterministic keys, separating zero-risk configuration fixes from code patches, enforcing automated regression fixtures, and automatically resolving tracking records upon verified clean execution, the control plane shifts from post-mortem triage to an automated reliability coordinator.

---

## 2. Stage 1 — Capture & Zero-Token Triage

To eliminate unstructured logging and alert fatigue, runtime failures must be systematically emitted, deduplicated, and typed at the source without requiring immediate LLM invocations.

### Standardized Incident Emission

A centralized library function, `SparkCore.reportIncident()`, is integrated across all Apps Script catch blocks and soft-failure branches (such as `Unknown Merchant`, `EXCEEDS_INLINE_PDF_LIMIT`, rate limits like HTTP 429, or unexpected queue staleness):

```javascript
SparkCore.reportIncident({
  pipeline: 'receipt-processor',
  severity: 'Medium',
  dedupKey: 'receipts|unknown_merchant|playstation.com',
  summary: 'PlayStation Store receipt archived as Unknown_Merchant',
  evidenceUrl: 'https://mail.google.com/mail/u/0/#inbox/FMfcgzGx...'
});
```

### Deduplication Key (`Dedup_Key`)

A new column, `Dedup_Key`, is introduced to `Incident_&_Dispatch_Queue`. When `reportIncident()` executes:
- It checks for existing rows matching `Dedup_Key` where `Status != 'Closed'`.
- If a non-closed incident matches, the existing record is updated with an incremented recurrence count and a refreshed `Last_Seen_Timestamp`, preventing duplicate row spam across daily batches.

### Change Classification (`Change_Class`)

Every emitted incident is assigned an operational scope to establish the required level of isolation:

| Change Class | Scope & Characteristics | Target Systems | Remediation Path |
| :--- | :--- | :--- | :--- |
| **Class A** | Config, Filters, Data Hygiene (Zero code impact) | Gmail Filters, `Sender_Rules`, queue labels | Fully autonomous deterministic remediation or 1-click confirmation |
| **Class B** | Apps Script logic, schemas, parser regular expressions | Repo code, `.gs.md` specifications, `clasp` workspace | Staged code patch, unit test fixture, mandatory validation gate |

---

## 3. Stage 2 — Automated Dispatch & Remediation

Automated triage executes on a scheduled cadence (e.g., daily at 9:30 AM EST, immediately following the 8:30–9:00 AM production extraction cycles). The dispatcher scans `Incident_&_Dispatch_Queue` for records where `Status = 'Pending'`, transitions claimed items to `Researching`, and branches execution based on `Change_Class`.

### Class A: Config, Filter & Queue Hygiene

For configuration defects and non-receipt clutter:
- **Deterministic Execution:** Directly creates or updates Gmail routing filters, appends missing vendor patterns into `Sender_Rules`, or purges non-actionable items from staging labels (e.g., archiving promotional noise out of `receipts/review_needed`).
- **State Transition:** Upon successful deterministic mutation, the record transitions directly from `Researching` to `Validated`.

### Class B: Apps Script & Repository Code Changes

For structural parser failures and runtime exceptions:
- **Context Assembly:** Gathers the linked `*.gs.md` technical specification, the failing raw payload (e.g., email MIME or Drive file snippet), and historical test fixtures.
- **Patch Generation:** Synthesizes an updated extraction regular expression or parser handler in the local `clasp` workspace, paired with a companion test assertion.
- **Staging:** Records the code diff and architectural analysis directly into the incident's `Resolution_Notes` field.

---

## 4. Stage 3 — Validation Gate Before Deployment

No Class B remediation may progress from `Researching` to `Fix Ready` without clearing a deterministic local validation suite:

- **Regression Fixture Verification:** The failing payload (e.g., the PlayStation `$5.99` receipt) is formalized into a unit test fixture. The test harness runs under `bun test` to ensure successful extraction of all target fields (`merchant`, `amount`, `order_id`) without degrading existing suite assertions.
- **Production Dry-Run (`dryRun()`):** The candidate script executes in `dryRun` mode to guarantee schema compatibility and verify that no unauthorized cell modifications or data mutations occur against target Google Sheets.
- **Documentation Triad Synchronization:** The companion `*.gs.md` specification and corresponding QA procedures are updated alongside `Code.gs` in accordance with [GTD_Operations_Change_Management_and_QA_Procedures.md](https://docs.google.com/document/d/1i1YDR1tLmZ_-vOpMuGMifG3Ux9kaau3SxXz8ZKgJKAs/edit).
- **Deployment Handoff:** Once all pre-flight validations pass, the incident is tagged `Fix Ready`. Actual production deployment requires only human review followed by `clasp push && clasp deploy`.

---

## 5. Stage 4 — Human Review & Auto-Close Loop

Human intervention is reserved exclusively for high-impact edge cases and verified final releases:

- **Batched Notification & Escalation:**
  - **High Severity:** Immediately generates a single, deduplicated Google Task tagged `[Spark-Incident]`.
  - **Medium / Low Severity:** Suppressed from direct push notifications and compiled into the Sunday 6:00 PM GTD audit digest for batch review.
- **Auto-Close on Clean Run:**
  - During subsequent scheduled pipeline runs, the system checks all incidents in `Validated` status.
  - If the specific `Dedup_Key` is not re-triggered on the next execution cycle, and a newly processed item matching the entity type succeeds cleanly, the dispatcher marks `Status = 'Closed'`.
  - Telemetry is finalized and appended to `Run_Telemetry` with total lifecycle duration, closing the loop with zero manual ticket clean-up.

---

## 6. Next Concrete Implementation Steps

- [ ] **Control Plane Schema Update:** Add `Dedup_Key` and `Change_Class` columns to `Incident_&_Dispatch_Queue` in [Automation_Control_Plane](https://docs.google.com/spreadsheets/d/13XUywbF6EFQRCsFqTXvP9UzuSM-6601XDoM8FbG43G8/edit), and backfill existing entries (`INC-001` through `INC-003`).
- [ ] **Core Telemetry Library:** Prototype `SparkCore.reportIncident()` and `SparkCore.logRun()` within a shared `clasp` library module.
- [ ] **Phased Dispatcher Pilot:** Deploy a daily 9:30 AM Gemini Scheduled Action scoped strictly to Class A issues (filter updates and queue hygiene) prior to introducing Class B code generation loops.
