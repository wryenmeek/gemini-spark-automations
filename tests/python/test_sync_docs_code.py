import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "scripts")))

import sync_docs_code


def _setup_fixture(tmp_path: Path, in_sync: bool = True) -> Path:
    (tmp_path / "docs").mkdir()
    (tmp_path / "projects" / "drive-tagging").mkdir(parents=True)
    (tmp_path / "projects" / "receipts-ingestion").mkdir(parents=True)
    (tmp_path / "projects" / "knowledge-graph-ingestion").mkdir(parents=True)
    (tmp_path / "projects" / "writing-style-index").mkdir(parents=True)

    code = "function testFn() {\n  return 1;\n}"
    for proj in [
        "drive-tagging",
        "receipts-ingestion",
        "knowledge-graph-ingestion",
        "writing-style-index",
    ]:
        (tmp_path / "projects" / proj / "Code.gs").write_text(code + "\n", encoding="utf-8")

    (tmp_path / "docs" / "Receipts_Ingestion_Automation_Code.gs.md").write_text(
        f"# Header\n\n```javascript\n{code}\n```\n\n---\nFooter\n",
        encoding="utf-8",
    )
    drive_code = code if in_sync else "function staleFn() {}"
    (tmp_path / "docs" / "Drive_Tagging_Automation_Code.gs.md").write_text(
        f"# Header\n\n```javascript\n{drive_code}\n```\n",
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
    return tmp_path


def test_sync_check_passes_when_in_sync(tmp_path: Path) -> None:
    root = _setup_fixture(tmp_path, in_sync=True)
    assert sync_docs_code.sync_targets(root=root, check=True) == 0


def test_sync_check_fails_when_drifted(tmp_path: Path) -> None:
    root = _setup_fixture(tmp_path, in_sync=False)
    assert sync_docs_code.sync_targets(root=root, check=True) == 1


def test_sync_check_scoped_by_files(tmp_path: Path) -> None:
    root = _setup_fixture(tmp_path, in_sync=False)
    assert (
        sync_docs_code.sync_targets(
            root=root,
            check=True,
            files=["projects/receipts-ingestion/Code.gs"],
        )
        == 0
    )
    assert (
        sync_docs_code.sync_targets(
            root=root,
            check=True,
            files=["projects/drive-tagging/Code.gs"],
        )
        == 1
    )


def test_sync_raises_clear_error_on_missing_marker(tmp_path: Path) -> None:
    root = _setup_fixture(tmp_path, in_sync=True)
    (root / "docs" / "Drive_Tagging_Automation_Code.gs.md").write_text(
        "# Broken doc without code fence\n",
        encoding="utf-8",
    )
    try:
        sync_docs_code.sync_targets(
            root=root,
            check=True,
            files=["docs/Drive_Tagging_Automation_Code.gs.md"],
        )
    except ValueError as err:
        assert "Drive_Tagging_Automation_Code.gs.md" in str(err)
    else:
        raise AssertionError("Expected ValueError when code fence marker is missing")
