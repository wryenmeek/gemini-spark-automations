"""
Cross-tier architecture contract tests enforcing shared invariants between
the Cloud GAS tier (core/src/, projects/) and the Offline Companion Python tier (scripts/).
"""

import ast
import os
import re
import sys

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SCRIPTS_DIR = os.path.join(REPO_ROOT, "scripts")
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import fleet_prechunker  # noqa: E402


def _read_repo_file(*rel_parts):
    path = os.path.join(REPO_ROOT, *rel_parts)
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


def _parse_drive_metadata_constants():
    source = _read_repo_file("core", "src", "DriveMetadata.js")
    schema_match = re.search(r"(?:const|let|var)\s+SCHEMA_VERSION\s*=\s*(\d+)\s*;?", source)
    max_len_match = re.search(
        r"(?:const|let|var)\s+MAX_DESCRIPTION_LENGTH\s*=\s*(\d+)\s*;?", source
    )
    assert schema_match, "SCHEMA_VERSION constant not found in core/src/DriveMetadata.js"
    assert max_len_match, "MAX_DESCRIPTION_LENGTH constant not found in core/src/DriveMetadata.js"
    return int(schema_match.group(1)), int(max_len_match.group(1))


def _parse_gas_max_pdf_mb(*rel_parts):
    source = _read_repo_file(*rel_parts)
    match = re.search(
        r"MAX_PDF_BYTES\s*[:=]\s*\(?\s*(\d+(?:\.\d+)?)\s*\*\s*1024\s*\*\s*1024\s*\)?",
        source,
    )
    assert match, f"MAX_PDF_BYTES constant not found in {'/'.join(rel_parts)}"
    return float(match.group(1))


def test_drive_metadata_schema_v1_constants():
    """
    Contract: core/src/DriveMetadata.js defines Schema v1 (schema_v: 1) and the
    1,024-character Google Drive description ceiling. Any Python metadata
    producers/parsers in scripts/ referencing schema_v must match.
    """
    schema_version, max_desc_len = _parse_drive_metadata_constants()
    assert schema_version == 1
    assert max_desc_len == 1024

    for fname in sorted(os.listdir(SCRIPTS_DIR)):
        if not fname.endswith(".py"):
            continue
        content = _read_repo_file("scripts", fname)
        for match in re.finditer(r'["\']schema_v["\']\s*:\s*(\d+)', content):
            assert int(match.group(1)) == schema_version, (
                f"scripts/{fname} uses schema_v={match.group(1)}, "
                f"expected {schema_version} to match core/src/DriveMetadata.js"
            )


def _parse_python_max_chunk_mb(*rel_parts):
    source = _read_repo_file(*rel_parts)
    tree = ast.parse(source, filename="/".join(rel_parts))
    for node in tree.body:
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == "MAX_CHUNK_MB":
                    if isinstance(node.value, ast.Constant) and isinstance(
                        node.value.value, (int, float)
                    ):
                        return float(node.value.value)
        elif (
            isinstance(node, ast.AnnAssign)
            and isinstance(node.target, ast.Name)
            and node.target.id == "MAX_CHUNK_MB"
            and node.value is not None
        ):
            if isinstance(node.value, ast.Constant) and isinstance(
                node.value.value, (int, float)
            ):
                return float(node.value.value)
    raise AssertionError(f"MAX_CHUNK_MB constant not found in {'/'.join(rel_parts)}")


def test_prechunker_max_chunk_mb_below_gas_pdf_ceiling():
    """
    Contract: Offline Python pre-chunker max chunk sizes must stay strictly below
    the Google Apps Script knowledge-graph ingestion MAX_PDF_BYTES ceiling.
    """
    gas_max_pdf_mb = _parse_gas_max_pdf_mb("projects", "knowledge-graph-ingestion", "Code.gs")

    assert fleet_prechunker.MAX_CHUNK_MB < gas_max_pdf_mb, (
        f"fleet_prechunker.MAX_CHUNK_MB ({fleet_prechunker.MAX_CHUNK_MB} MB) "
        f"must be strictly below GAS MAX_PDF_BYTES ({gas_max_pdf_mb} MB)"
    )
    prechunk_max_mb = _parse_python_max_chunk_mb("scripts", "prechunk_oversized_books.py")
    assert prechunk_max_mb < gas_max_pdf_mb, (
        f"prechunk_oversized_books.MAX_CHUNK_MB ({prechunk_max_mb} MB) "
        f"must be strictly below GAS MAX_PDF_BYTES ({gas_max_pdf_mb} MB)"
    )


def _has_string_literal(tree, expected):
    for node in ast.walk(tree):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            if expected in node.value:
                return True
    return False


def _has_mkdir_folder_call(tree, folder_name):
    for node in ast.walk(tree):
        if isinstance(node, (ast.List, ast.Tuple)):
            str_elems = [
                elt.value
                for elt in node.elts
                if isinstance(elt, ast.Constant) and isinstance(elt.value, str)
            ]
            for i in range(len(str_elems) - 1):
                if str_elems[i] == "mkdir" and str_elems[i + 1] == folder_name:
                    return True
    return False


def test_extracted_chapters_folder_convention_matches_across_tiers():
    """
    Contract: Both the pre-chunker and scanner scripts agree on the
    'Extracted_Chapters' subfolder naming convention.
    """
    expected_folder = "Extracted_Chapters"

    prechunker_scripts = [
        "fleet_prechunker.py",
        "prechunk_oversized_books.py",
        "scan_3rd_party_archives.py",
        "scan_suppliments.py",
    ]
    for script_name in prechunker_scripts:
        source = _read_repo_file("scripts", script_name)
        tree = ast.parse(source, filename=f"scripts/{script_name}")
        assert _has_string_literal(tree, expected_folder), (
            f"scripts/{script_name} is missing '{expected_folder}' folder convention"
        )

    fleet_source = _read_repo_file("scripts", "fleet_prechunker.py")
    fleet_tree = ast.parse(fleet_source, filename="scripts/fleet_prechunker.py")
    assert _has_mkdir_folder_call(fleet_tree, expected_folder), (
        f"fleet_prechunker.py must create folders named '{expected_folder}'"
    )
