# GTD Operations, Change Management, and QA Procedures

This document covers operational controls, change management, and QA verification for [`projects/gtd-state-machine/Code.gs`](../projects/gtd-state-machine/Code.gs).

## 1. Operational Architecture
- **Tier 1 (Deterministic):** `loadSenderRules()` and `matchSenderRule()` evaluate `Sender_Rules` and enforce mutually exclusive `GTD/*` labels (`applyExclusiveGtdLabel()`).
- **Tier 2 (Decisions API):** `callGeminiDecisionsApi()` classifies unmatched threads via `gemini-decision-1`.
- **Tier 2 Fallback (Dynamic Model Ladder):** When confidence is below `CONFIDENCE_THRESHOLD` or a Task/Calendar event is required, `callGeminiExtractionFallback_()` delegates structured JSON extraction to `SparkCore.GeminiFleet.callGeminiAPI()`.
- **Idempotent Sync:**
  - Google Tasks: `ensureGtdTaskForThread()` deduplicates via `[GTD-Thread: <threadId>]`.
  - Google Calendar: `ensureGtdCalendarEventForThread()` deduplicates via `extendedProperties.private.gtdThreadId`.
- **Weekly Log Rotation:** `ensureWeeklyLogSheet()` creates `GTD_Log_YYYY-Www` (`Execution_Log`, `State_Transitions`), moves it into `GTD_CONFIG.LOGS_FOLDER_ID`, and registers it in `Weekly_Log_Registry`.

## 2. Change Management
1. Edit code in `projects/gtd-state-machine/Code.gs` on a feature branch.
2. Run `bun test` and `python3 -m pytest -v tests/python`.
3. Confirm `test/architecture.test.ts` passes (no direct `:generateContent` calls, manifest parity, no new empty `catch` blocks, no new raw `appendRow()` calls).
4. Remember that `appsscript.json` scope or Advanced Service changes pause time-driven triggers until re-authorized in the Apps Script editor.
5. After merge, deploy with `clasp push` from `projects/gtd-state-machine/` (or `./deploy.sh`).

## 3. QA Checklist
1. **Manifest & Services:** `appsscript.json` declares `tasks` and `calendar` Advanced Services (Gmail uses built-in `GmailApp`).
2. **Tier 1 Rules & Labels:** `Sender_Rules` matching and mutually exclusive `GTD/*` labels pass unit tests.
3. **Decisions API & Dynamic Fallback:** `processInboxThread_()` routes low-confidence threads through `SparkCore.GeminiFleet.callGeminiAPI()` with zero direct `:generateContent` URLs.
4. **Idempotent Sync:** Tasks and Calendar helpers deduplicate on `[GTD-Thread: <id>]` and `extendedProperties.private.gtdThreadId`.
5. **Weekly Log Rotation & Dry Run:** `ensureWeeklyLogSheet()` creates `GTD_Log_YYYY-Www` and registers it in `Weekly_Log_Registry`; `testGtdDryRun()` validates Control Plane tabs, labels, and API key.
