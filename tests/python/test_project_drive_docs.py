"""End-to-end tests for scripts/project_drive_docs.py using a fake WorkspaceGateway."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = str(REPO_ROOT / "scripts")
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import project_drive_docs  # noqa: E402


class FakeWorkspaceGateway:
    """In-memory fake implementing WorkspaceGateway without network calls."""

    def __init__(
        self,
        drive_files: dict[str, dict[str, str]] | None = None,
        sheets: dict[tuple[str, str], list[list[str]]] | None = None,
        fail_drive_ids: set[str] | None = None,
    ) -> None:
        self.drive_files = {k: dict(v) for k, v in (drive_files or {}).items()}
        self.sheets = {k: [list(r) for r in v] for k, v in (sheets or {}).items()}
        self.fail_drive_ids = set(fail_drive_ids or set())
        self.drive_content_writes: list[tuple[str, str]] = []
        self.drive_desc_writes: list[tuple[str, str]] = []
        self.sheet_writes: list[tuple[str, str, list[list[str]]]] = []

    def get_drive_file(self, file_id: str) -> dict[str, str]:
        if file_id in self.fail_drive_ids:
            raise RuntimeError(f"Drive API 500 for {file_id}")
        return dict(self.drive_files.get(file_id, {"content": "", "description": ""}))

    def update_drive_content(self, file_id: str, content: str) -> None:
        self.drive_content_writes.append((file_id, content))
        self.drive_files.setdefault(file_id, {})["content"] = content

    def update_drive_description(self, file_id: str, description: str) -> None:
        self.drive_desc_writes.append((file_id, description))
        self.drive_files.setdefault(file_id, {})["description"] = description

    def read_sheet_range(self, spreadsheet_id: str, range_a1: str) -> list[list[str]]:
        tab = range_a1.split("!", 1)[0]
        return [list(r) for r in self.sheets.get((spreadsheet_id, tab), [])]

    def write_sheet_range(
        self, spreadsheet_id: str, range_a1: str, values: list[list[str]]
    ) -> None:
        self.sheet_writes.append((spreadsheet_id, range_a1, [list(r) for r in values]))


def _fixture_manifest(tmp_path: Path) -> dict:
    (tmp_path / "README.md").write_text("# Master Index\n", encoding="utf-8")
    return {
        "manifest_version": 1,
        "repository": "wryenmeek/gemini-spark-automations",
        "default_branch": "main",
        "control_plane": {
            "spreadsheet_id_env": "CONTROL_PLANE_SHEET_ID",
            "registry_tab": "Pipeline_Registry",
            "human_owned_columns": ["Status"],
        },
        "pipelines": [
            {
                "id": "receipts-ingestion",
                "display_name": "Financial Receipts Ingestion",
                "code_path": "projects/receipts-ingestion/Code.js",
                "script_id": "script-123",
                "script_url": "https://script.google.com/d/script-123/edit",
                "target_resource": {
                    "name": "2026 Receipts Inventory",
                    "url": "https://docs.google.com/spreadsheets/d/sheet-1/edit",
                },
                "trigger_setup_fn": "setupDailyTrigger",
                "schedule": "Daily 6 AM",
                "modalities": ["gmail", "drive"],
                "sop_doc": "docs/Receipts_Ingestion_Automation_Code.gs.md",
                "purpose_scope": "Zero-token receipts pipeline.",
            }
        ],
        "drive_docs": [
            {
                "id": "readme",
                "source_doc": "README.md",
                "drive_file_id": "drive-readme",
                "mode": "full",
                "metadata": {
                    "doc_type": "Governance_Index",
                    "tags": ["gemini-spark", "master"],
                    "confidence": 1.0,
                    "tagged_by": "ci_projection",
                },
            },
            {
                "id": "receipts-summary",
                "source_doc": "docs/Receipts_Ingestion_Automation_Code.gs.md",
                "drive_file_id": "drive-receipts",
                "mode": "summary_pointer",
                "pipeline_id": "receipts-ingestion",
                "metadata": {
                    "doc_type": "Pipeline_Summary",
                    "tags": ["receipts", "summary"],
                    "confidence": 1.0,
                    "tagged_by": "ci_projection",
                },
            },
        ],
    }


def test_build_schema_v1_description_trims_tags_to_fit_contract_cap() -> None:
    contracts = {"schema_v": 1, "max_description_chars": 120}
    desc = project_drive_docs.build_schema_v1_description(
        {
            "doc_type": "Operational_SOP",
            "tags": ["alpha-tag", "beta-tag", "gamma-tag", "delta-tag", "epsilon-tag"],
            "confidence": 1.0,
        },
        contracts=contracts,
    )
    assert len(desc) <= 120
    parsed = json.loads(desc)
    assert parsed["schema_v"] == 1
    assert parsed["doc_type"] == "Operational_SOP"
    assert len(parsed["tags"]) < 5


def test_build_schema_v1_description_raises_when_zero_tags_exceed_cap() -> None:
    contracts = {"schema_v": 1, "max_description_chars": 20}
    with pytest.raises(ValueError, match="exceeds 20 chars"):
        project_drive_docs.build_schema_v1_description(
            {"doc_type": "WayTooLongDocType", "tags": ["a"]},
            contracts=contracts,
        )


def test_projection_renders_modes_is_idempotent_and_preserves_human_status(
    tmp_path: Path,
) -> None:
    manifest = _fixture_manifest(tmp_path)
    contracts = {"schema_v": 1, "max_description_chars": 1024}
    gateway = FakeWorkspaceGateway(
        sheets={
            ("cp-1", "Pipeline_Registry"): [
                [
                    "Pipeline Name",
                    "Status",
                    "Script Link",
                    "Schedule",
                    "SOP Link",
                    "Purpose / Scope",
                ],
                [
                    "Financial Receipts Ingestion",
                    "Paused",
                    "old-url",
                    "old-sched",
                    "old-sop",
                    "old-purpose",
                ],
            ]
        }
    )

    report1 = project_drive_docs.run_projection(
        gateway,
        project_drive_docs.ProjectionOptions(
            root=tmp_path,
            manifest=manifest,
            contracts=contracts,
            spreadsheet_id="cp-1",
        ),
    )
    assert report1.exit_code == 0
    assert {r.target: r.status for r in report1.results} == {
        "readme": "updated",
        "receipts-summary": "updated",
        "Pipeline_Registry:receipts-ingestion": "updated",
    }

    # Full doc projected verbatim
    assert gateway.drive_files["drive-readme"]["content"] == "# Master Index\n"
    # Summary pointer includes GitHub permalink and script ID
    summary = gateway.drive_files["drive-receipts"]["content"]
    assert (
        "https://github.com/wryenmeek/gemini-spark-automations/blob/main/projects/receipts-ingestion/Code.js"
        in summary
    )
    assert "script-123" in summary

    # Metadata Schema v1 stamped on both Drive docs
    for fid in ("drive-readme", "drive-receipts"):
        meta = json.loads(gateway.drive_files[fid]["description"])
        assert meta["schema_v"] == 1

    # Pipeline_Registry preserves human-owned Status ("Paused")
    assert len(gateway.sheet_writes) == 1
    _, a1, values = gateway.sheet_writes[0]
    assert a1 == "Pipeline_Registry!A2:F2"
    assert values[0][1] == "Paused"
    assert values[0][2] == "https://script.google.com/d/script-123/edit"
    assert values[0][3] == "Daily 6 AM"

    # Second run with updated sheet state is a pure no-op
    gateway.sheets[("cp-1", "Pipeline_Registry")][1] = list(values[0])
    gateway.drive_content_writes.clear()
    gateway.drive_desc_writes.clear()
    gateway.sheet_writes.clear()

    report2 = project_drive_docs.run_projection(
        gateway,
        project_drive_docs.ProjectionOptions(
            root=tmp_path,
            manifest=manifest,
            contracts=contracts,
            spreadsheet_id="cp-1",
        ),
    )
    assert report2.exit_code == 0
    assert all(r.status == "unchanged" for r in report2.results)
    assert gateway.drive_content_writes == []
    assert gateway.drive_desc_writes == []
    assert gateway.sheet_writes == []


def test_dry_run_performs_no_mutations_and_partial_failure_returns_nonzero(
    tmp_path: Path,
) -> None:
    manifest = _fixture_manifest(tmp_path)
    contracts = {"schema_v": 1, "max_description_chars": 1024}
    gateway = FakeWorkspaceGateway(fail_drive_ids={"drive-receipts"})

    report = project_drive_docs.run_projection(
        gateway,
        project_drive_docs.ProjectionOptions(
            root=tmp_path,
            manifest=manifest,
            contracts=contracts,
            target="docs",
            dry_run=True,
        ),
    )
    assert report.exit_code == 1
    assert report.failed_count == 1
    assert {r.target: r.status for r in report.results} == {
        "readme": "updated",
        "receipts-summary": "failed",
    }
    assert gateway.drive_content_writes == []
    assert gateway.drive_desc_writes == []
    assert "DRY RUN" in report.to_markdown()


def test_main_fails_nonzero_when_credentials_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("DRIVE_SYNC_CREDENTIALS_JSON", raising=False)
    assert project_drive_docs.main(["--dry-run"]) == 1


def test_main_resolves_root_from_manifest_parent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manifest_path = tmp_path / "pipeline_manifest.json"
    manifest_path.write_text('{"drive_docs": [], "pipelines": []}', encoding="utf-8")
    creds_path = tmp_path / "creds.json"
    creds_path.write_text(
        '{"client_id":"c","client_secret":"s","refresh_token":"r"}', encoding="utf-8"
    )
    captured: dict[str, Path] = {}

    def fake_run_projection(_gateway, options):
        captured["root"] = options.root
        return project_drive_docs.ProjectionReport(dry_run=True)

    monkeypatch.setattr(project_drive_docs, "run_projection", fake_run_projection)
    rc = project_drive_docs.main(
        ["--dry-run", "--manifest", str(manifest_path), "--credentials-file", str(creds_path)]
    )
    assert rc == 0
    assert captured["root"] == tmp_path.resolve()
