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
