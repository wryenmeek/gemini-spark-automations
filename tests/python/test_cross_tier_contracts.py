"""
Cross-tier architecture contract tests validating the shared contract manifest
(`contracts.json`) and confirming Cloud GAS / Offline Python consumers stay aligned.
"""

import json
import os
import sys

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
CONTRACTS_PATH = os.path.join(REPO_ROOT, "contracts.json")
SCRIPTS_DIR = os.path.join(REPO_ROOT, "scripts")
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import fleet_prechunker  # noqa: E402


def _load_contracts():
    with open(CONTRACTS_PATH, "r", encoding="utf-8") as f:
        return json.load(f)


def test_contracts_manifest_schema_and_values():
    """
    Contract: contracts.json exists at repo root and defines all required
    cross-tier invariant keys with valid types and relationships.
    """
    contracts = _load_contracts()
    required_keys = {
        "schema_v",
        "max_description_chars",
        "max_chunk_mb",
        "gas_max_pdf_mb",
        "extracted_chapters_dir",
    }
    assert required_keys.issubset(contracts.keys()), (
        f"contracts.json missing keys: {sorted(required_keys - set(contracts.keys()))}"
    )

    assert isinstance(contracts["schema_v"], int) and contracts["schema_v"] == 1
    assert (
        isinstance(contracts["max_description_chars"], int)
        and contracts["max_description_chars"] == 1024
    )
    assert isinstance(contracts["max_chunk_mb"], (int, float))
    assert isinstance(contracts["gas_max_pdf_mb"], (int, float))
    assert contracts["max_chunk_mb"] < contracts["gas_max_pdf_mb"], (
        f"max_chunk_mb ({contracts['max_chunk_mb']} MB) must be strictly below "
        f"gas_max_pdf_mb ({contracts['gas_max_pdf_mb']} MB)"
    )
    assert (
        isinstance(contracts["extracted_chapters_dir"], str)
        and contracts["extracted_chapters_dir"] == "Extracted_Chapters"
    )


def test_python_prechunker_uses_contracts_manifest():
    """
    Contract: fleet_prechunker consumes MAX_CHUNK_MB and EXTRACTED_CHAPTERS_DIR
    directly from contracts.json.
    """
    contracts = _load_contracts()
    assert fleet_prechunker.MAX_CHUNK_MB == float(contracts["max_chunk_mb"])
    assert fleet_prechunker.MAX_CHUNK_MB < float(contracts["gas_max_pdf_mb"])
    assert fleet_prechunker.EXTRACTED_CHAPTERS_DIR == contracts["extracted_chapters_dir"]


def test_drive_metadata_matches_contracts_manifest():
    """
    Contract: core/src/DriveMetadata.js references contracts.json and its
    GAS/bare-VM inline fallbacks match schema_v and max_description_chars.
    """
    import re

    drive_meta_path = os.path.join(REPO_ROOT, "core", "src", "DriveMetadata.js")
    with open(drive_meta_path, "r", encoding="utf-8") as f:
        source = f.read()

    assert "contracts.json" in source, (
        "core/src/DriveMetadata.js must reference contracts.json"
    )
    contracts = _load_contracts()
    schema_match = re.search(r"const\s+SCHEMA_VERSION\s*=.*?:\s*(\d+)\s*;", source)
    max_len_match = re.search(r"const\s+MAX_DESCRIPTION_LENGTH\s*=.*?:\s*(\d+)\s*;", source)
    assert schema_match and int(schema_match.group(1)) == contracts["schema_v"], (
        "DriveMetadata.js SCHEMA_VERSION fallback must match contracts.json schema_v"
    )
    assert max_len_match and int(max_len_match.group(1)) == contracts["max_description_chars"], (
        "DriveMetadata.js MAX_DESCRIPTION_LENGTH fallback must match contracts.json max_description_chars"
    )


def test_contracts_gas_max_pdf_mb_matches_knowledge_graph_ingestion():
    """
    Contract: contracts.json gas_max_pdf_mb must match KG_DEFAULTS.MAX_PDF_BYTES
    in projects/knowledge-graph-ingestion/Code.gs so the manifest cannot drift
    from the live Apps Script ceiling.
    """
    import re

    kg_path = os.path.join(REPO_ROOT, "projects", "knowledge-graph-ingestion", "Code.gs")
    with open(kg_path, "r", encoding="utf-8") as f:
        source = f.read()

    match = re.search(r"MAX_PDF_BYTES\s*:\s*(\d+)\s*\*\s*1024\s*\*\s*1024", source)
    assert match, "Could not locate MAX_PDF_BYTES in knowledge-graph-ingestion/Code.gs"
    gas_mb = float(match.group(1))
    contracts = _load_contracts()
    assert float(contracts["gas_max_pdf_mb"]) == gas_mb, (
        f"contracts.json gas_max_pdf_mb ({contracts['gas_max_pdf_mb']}) must equal "
        f"knowledge-graph-ingestion MAX_PDF_BYTES ({gas_mb} MB)"
    )


def test_python_scripts_use_shared_contracts_loader():
    """
    Contract: Python prechunker and scanner scripts load contracts.json via
    scripts/_contracts.py instead of duplicating loader boilerplate or
    hardcoding the Extracted_Chapters folder literal in code.
    """
    expected_folder = _load_contracts()["extracted_chapters_dir"]
    consumer_scripts = [
        "fleet_prechunker.py",
        "prechunk_oversized_books.py",
        "scan_3rd_party_archives.py",
        "scan_suppliments.py",
    ]
    for name in consumer_scripts:
        path = os.path.join(SCRIPTS_DIR, name)
        with open(path, "r", encoding="utf-8") as f:
            source = f.read()
        assert "from _contracts import load_contracts" in source, (
            f"scripts/{name} must import load_contracts from _contracts"
        )
        code_lines = [
            line
            for line in source.splitlines()
            if not line.lstrip().startswith("#") and '"""' not in line
        ]
        # Exclude module docstrings by checking quoted literal outside docstrings only via simple check
        assert not any(
            f'"{expected_folder}"' in line and "CONTRACTS" not in line
            for line in code_lines
        ), f"scripts/{name} hardcodes '{expected_folder}' instead of using EXTRACTED_CHAPTERS_DIR"
