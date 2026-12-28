"""Unit tests for scripts/sync_docs_code.py."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = str(REPO_ROOT / "scripts")
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import sync_docs_code  # noqa: E402


def _setup_fixture(tmp_path: Path, in_sync: bool = True) -> Path:
    (tmp_path / "docs").mkdir()
    code = "function testFn() {\n  return 1;\n}"
    for proj in [
        "drive-tagging",
        "receipts-ingestion",
        "knowledge-graph-ingestion",
        "writing-style-index",
        "gtd-state-machine",
    ]:
        proj_dir = tmp_path / "projects" / proj
        proj_dir.mkdir(parents=True)
        (proj_dir / "Code.js").write_text(code + "\n", encoding="utf-8")

    (tmp_path / "docs" / "Receipts_Ingestion_Automation_Code.gs.md").write_text(
        f"# Header\n\n```javascript\n{code}\n```\n\n---\nFooter\n",
        encoding="utf-8",
    )
    (tmp_path / "docs" / "Drive_Tagging_Automation_Code.gs.md").write_text(
        f"# Header\n\n```javascript\n{code}\n```\n",
        encoding="utf-8",
    )
    (tmp_path / "docs" / "Knowledge_Graph_Automation_Code.gs.md").write_text(
        f"# Header\n\n```javascript\n{code}\n```\n",
        encoding="utf-8",
    )
    (tmp_path / "docs" / "Writing_Style_Index_Automation_Code.gs.md").write_text(
        f"# Header\n\n4. Complete Production Source Code (Code.gs)\n\n```javascript\n{code}\n```\n",
        encoding="utf-8",
    )
    gtd_code = code if in_sync else "// stale gtd content"
    (tmp_path / "docs" / "GTD_State_Machine_Automation_Code.gs.md").write_text(
        f"# GTD State Machine Automation — Code.gs\n\n```javascript\n{gtd_code}\n```\n",
        encoding="utf-8",
    )
    return tmp_path


def test_sync_gtd_state_machine_updates_mirror_without_bom(tmp_path: Path) -> None:
    """sync_targets updates the GTD mirror, preserves header, writes UTF-8 without BOM, and is idempotent."""
    root = _setup_fixture(tmp_path, in_sync=False)
    doc_path = root / "docs" / "GTD_State_Machine_Automation_Code.gs.md"

    assert (
        sync_docs_code.sync_targets(
            root=root,
            check=False,
            files=["projects/gtd-state-machine/Code.js"],
        )
        == 0
    )

    raw = doc_path.read_bytes()
    assert not raw.startswith(b"\xef\xbb\xbf")
    expected = (
        "# GTD State Machine Automation — Code.gs\n\n"
        "```javascript\n"
        "function testFn() {\n"
        "  return 1;\n"
        "}\n"
        "```\n"
    )
    assert raw.decode("utf-8") == expected

    # Idempotent on repeated execution
    assert (
        sync_docs_code.sync_targets(
            root=root,
            check=False,
            files=["projects/gtd-state-machine/Code.js"],
        )
        == 0
    )
    assert doc_path.read_text(encoding="utf-8") == expected


def test_sync_check_passes_when_all_five_pipelines_in_sync(tmp_path: Path) -> None:
    root = _setup_fixture(tmp_path, in_sync=True)
    assert sync_docs_code.sync_targets(root=root, check=True) == 0


def test_sync_check_fails_when_drifted_and_respects_files_filter(tmp_path: Path) -> None:
    root = _setup_fixture(tmp_path, in_sync=False)
    assert sync_docs_code.sync_targets(root=root, check=True) == 1
    assert sync_docs_code.sync_targets(root=root, check=True, files=[]) == 0
    assert (
        sync_docs_code.sync_targets(
            root=root,
            check=True,
            files=["projects/receipts-ingestion/Code.js"],
        )
        == 0
    )
    assert (
        sync_docs_code.sync_targets(
            root=root,
            check=True,
            files=["projects/gtd-state-machine/Code.js"],
        )
        == 1
    )


def test_sync_raises_clear_error_on_missing_marker(tmp_path: Path) -> None:
    root = _setup_fixture(tmp_path, in_sync=True)
    (root / "docs" / "GTD_State_Machine_Automation_Code.gs.md").write_text(
        "# Broken doc without code fence\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="GTD_State_Machine_Automation_Code.gs.md"):
        sync_docs_code.sync_targets(
            root=root,
            check=True,
            files=["docs/GTD_State_Machine_Automation_Code.gs.md"],
        )
