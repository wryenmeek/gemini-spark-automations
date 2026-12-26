"""Unit tests for scripts/sync_docs_code.py."""

from __future__ import annotations

import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = str(REPO_ROOT / "scripts")
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import sync_docs_code  # noqa: E402


def test_sync_gtd_state_machine_updates_mirror_without_bom(tmp_path: Path, monkeypatch) -> None:
    """sync_gtd_state_machine replaces the fenced JS block, preserves header, and writes UTF-8 without BOM."""
    code_dir = tmp_path / "projects" / "gtd-state-machine"
    docs_dir = tmp_path / "docs"
    code_dir.mkdir(parents=True)
    docs_dir.mkdir(parents=True)

    code_path = code_dir / "Code.gs"
    doc_path = docs_dir / "GTD_State_Machine_Automation_Code.gs.md"

    code_path.write_text("function runGtd() {\n  return 42;\n}\n", encoding="utf-8")
    doc_path.write_text(
        "# GTD State Machine Automation — Code.gs\n\n"
        "Mirror of `projects/gtd-state-machine/Code.gs`.\n\n"
        "```javascript\n"
        "// stale content\n"
        "```\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(sync_docs_code, "ROOT", tmp_path)
    sync_docs_code.sync_gtd_state_machine()

    raw = doc_path.read_bytes()
    assert not raw.startswith(b"\xef\xbb\xbf")
    expected = (
        "# GTD State Machine Automation — Code.gs\n\n"
        "Mirror of `projects/gtd-state-machine/Code.gs`.\n\n"
        "```javascript\n"
        "function runGtd() {\n"
        "  return 42;\n"
        "}\n"
        "```\n"
    )
    assert raw.decode("utf-8") == expected

    # Idempotent on repeated execution
    sync_docs_code.sync_gtd_state_machine()
    assert doc_path.read_text(encoding="utf-8") == expected
