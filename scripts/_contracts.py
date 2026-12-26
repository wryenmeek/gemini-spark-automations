"""Shared loader for the repository-root contracts.json manifest."""

import json
import os

_CONTRACTS_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "contracts.json")


def load_contracts():
    with open(_CONTRACTS_PATH, "r", encoding="utf-8") as f:
        return json.load(f)
