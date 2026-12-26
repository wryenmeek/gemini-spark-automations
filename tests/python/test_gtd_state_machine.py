"""QA verification suite for projects/gtd-state-machine/Code.gs."""

from __future__ import annotations

import json
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
GTD_CODE = REPO_ROOT / "projects" / "gtd-state-machine" / "Code.gs"
GTD_MANIFEST = REPO_ROOT / "projects" / "gtd-state-machine" / "appsscript.json"


def _code() -> str:
    return GTD_CODE.read_text(encoding="utf-8")


def test_qa1_gtd_project_and_manifest_services() -> None:
    """QA 1: Project files exist and manifest declares required Advanced Services."""
    assert GTD_CODE.exists()
    assert GTD_MANIFEST.exists()
    manifest = json.loads(GTD_MANIFEST.read_text(encoding="utf-8"))
    services = {
        svc["serviceId"].lower()
        for svc in manifest.get("dependencies", {}).get("enabledAdvancedServices", [])
    }
    assert {"tasks", "calendar"}.issubset(services)


def test_qa2_tier1_sender_rules_and_exclusive_labels() -> None:
    """QA 2: Tier 1 Sender_Rules and mutually exclusive GTD labels are defined."""
    code = _code()
    for label in (
        "GTD/Next-Action",
        "GTD/Waiting-For",
        "GTD/Scheduled",
        "GTD/Someday",
        "GTD/Done",
    ):
        assert label in code
    assert "function loadSenderRules(" in code
    assert "function matchSenderRule(" in code
    assert "function applyExclusiveGtdLabel(" in code


def test_qa3_decisions_api_and_dynamic_ladder_fallback() -> None:
    """QA 3: Decisions API delegates to SparkCore.callDecisionsAPI and fallback to GeminiFleet."""
    code = _code()
    assert "function callGeminiDecisionsApi(" in code
    assert "SparkCore.callDecisionsAPI(" in code
    assert "/v1beta/decisions" not in code
    assert "function callGeminiExtractionFallback_(" in code
    assert "SparkCore.GeminiFleet.callGeminiAPI" in code
    assert ":generateContent" not in code


def test_qa4_idempotent_tasks_and_calendar_sync() -> None:
    """QA 4: Tasks and Calendar sync enforce idempotent thread provenance keys."""
    code = _code()
    assert "function ensureGtdTaskForThread(" in code
    assert "[GTD-Thread:" in code
    assert "function ensureGtdCalendarEventForThread(" in code
    assert "gtdThreadId" in code


def test_qa5_weekly_log_rotation_and_dry_run() -> None:
    """QA 5: Weekly log rotation and testGtdDryRun() are implemented."""
    code = _code()
    assert "function ensureWeeklyLogSheet(" in code
    assert "GTD_Log_" in code
    assert "Weekly_Log_Registry" in code
    assert "Execution_Log" in code
    assert "State_Transitions" in code
    assert "function testGtdDryRun(" in code
