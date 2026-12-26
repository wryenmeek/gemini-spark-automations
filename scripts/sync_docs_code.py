#!/usr/bin/env python3
"""Syncs live Apps Script Code.gs files into docs/*.gs.md documentation files."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def _render_receipts(doc: str, code: str, doc_rel: str) -> str:
    if "```javascript" not in doc:
        raise ValueError(f"{doc_rel}: missing ```javascript code fence marker")
    prefix, rest = doc.split("```javascript", maxsplit=1)
    if "```\n\n---" not in rest:
        raise ValueError(f"{doc_rel}: missing closing code fence separator ('```\\n\\n---')")
    suffix = rest.split("```\n\n---", maxsplit=1)[1]
    return f"{prefix}```javascript\n{code}\n```\n\n---{suffix}"


def _render_tail_code_block(doc: str, code: str, doc_rel: str) -> str:
    if "```javascript" not in doc:
        raise ValueError(f"{doc_rel}: missing ```javascript code fence marker")
    prefix = doc.split("```javascript", maxsplit=1)[0]
    return f"{prefix}```javascript\n{code}\n```\n"


def _render_writing_style(doc: str, code: str, doc_rel: str) -> str:
    header_marker = "4. Complete Production Source Code (Code.gs)"
    if header_marker not in doc:
        raise ValueError(f"{doc_rel}: missing section header '{header_marker}'")
    parts = doc.split(header_marker, maxsplit=1)
    prefix = parts[0] + header_marker + "\n\n```javascript\n"

    tail_marker = "\uec02"
    if tail_marker in parts[1]:
        note = parts[1].split(tail_marker, maxsplit=1)[1].strip()
        return f"{prefix}{code}\n```\n\n{note}\n"
    return f"{prefix}{code}\n```\n"


TARGETS = [
    (
        "docs/Receipts_Ingestion_Automation_Code.gs.md",
        "projects/receipts-ingestion/Code.gs",
        _render_receipts,
    ),
    (
        "docs/Drive_Tagging_Automation_Code.gs.md",
        "projects/drive-tagging/Code.gs",
        _render_tail_code_block,
    ),
    (
        "docs/Knowledge_Graph_Automation_Code.gs.md",
        "projects/knowledge-graph-ingestion/Code.gs",
        _render_tail_code_block,
    ),
    (
        "docs/Writing_Style_Index_Automation_Code.gs.md",
        "projects/writing-style-index/Code.gs",
        _render_writing_style,
    ),
    (
        "docs/GTD_State_Machine_Automation_Code.gs.md",
        "projects/gtd-state-machine/Code.gs",
        _render_tail_code_block,
    ),
]


def sync_targets(
    root: Path = ROOT,
    check: bool = False,
    files: list[str] | None = None,
) -> int:
    selected_paths = {Path(f).as_posix().lstrip("./") for f in files} if files else None
    drifted: list[str] = []

    for doc_rel, code_rel, renderer in TARGETS:
        if (
            selected_paths is not None
            and doc_rel not in selected_paths
            and code_rel not in selected_paths
        ):
            continue

        doc_path = root / doc_rel
        code_path = root / code_rel
        code = code_path.read_text(encoding="utf-8").strip()
        doc = doc_path.read_text(encoding="utf-8")
        expected = renderer(doc, code, doc_rel)

        if doc != expected:
            if check:
                drifted.append(f"{doc_rel} <-> {code_rel}")
            else:
                doc_path.write_text(expected, encoding="utf-8")
                print(f"Synced {doc_path.name}")
        elif not check:
            print(f"Up to date: {doc_path.name}")

    if drifted:
        print("Doc-to-code sync drift detected:", file=sys.stderr)
        for item in drifted:
            print(f"  - {item}", file=sys.stderr)
        print("Run: python3 scripts/sync_docs_code.py", file=sys.stderr)
        return 1

    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify docs/*.gs.md match projects/*/Code.gs without modifying files.",
    )
    parser.add_argument(
        "--files",
        nargs="*",
        default=None,
        help="Optional list of changed repo-relative paths to scope the sync/check.",
    )
    args = parser.parse_args(argv)
    return sync_targets(root=ROOT, check=args.check, files=args.files)


if __name__ == "__main__":
    raise SystemExit(main())
