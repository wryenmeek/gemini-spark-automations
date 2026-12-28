#!/usr/bin/env python3
"""One-way projection of Git governance docs and pipeline_manifest.json into
Google Drive and the Automation_Control_Plane (Pipeline_Registry) spreadsheet.

Respects ADR-0002 (loads schema_v / max_description_chars from contracts.json
via scripts/_contracts.py) and ADR-0005 (Metadata Schema v1 JSONL stamped into
each Drive file's description field).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Protocol

SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

from _contracts import load_contracts  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_MANIFEST_PATH = REPO_ROOT / "pipeline_manifest.json"


class WorkspaceGateway(Protocol):
    """Single external gateway boundary for Drive and Sheets mutations."""

    def get_drive_file(self, file_id: str) -> dict[str, str]: ...

    def update_drive_content(self, file_id: str, content: str) -> None: ...

    def update_drive_description(self, file_id: str, description: str) -> None: ...

    def read_sheet_range(self, spreadsheet_id: str, range_a1: str) -> list[list[str]]: ...

    def write_sheet_range(
        self, spreadsheet_id: str, range_a1: str, values: list[list[str]]
    ) -> None: ...


@dataclass
class TargetResult:
    target: str
    kind: Literal["drive_doc", "pipeline_registry"]
    status: Literal["updated", "unchanged", "skipped", "failed"]
    detail: str = ""


@dataclass
class ProjectionOptions:
    """Bundled configuration for a Drive & Control Plane projection run."""

    root: Path = REPO_ROOT
    manifest: dict[str, Any] | None = None
    contracts: dict[str, Any] | None = None
    target: str = "all"
    spreadsheet_id: str | None = None
    dry_run: bool = False


@dataclass
class ProjectionReport:
    dry_run: bool = False
    results: list[TargetResult] = field(default_factory=list)

    @property
    def failed_count(self) -> int:
        return sum(1 for r in self.results if r.status == "failed")

    @property
    def exit_code(self) -> int:
        return 1 if self.failed_count > 0 else 0

    def to_markdown(self) -> str:
        mode = "DRY RUN" if self.dry_run else "LIVE"
        lines = [
            f"### Drive & Control Plane Projection ({mode})",
            "",
            "| Kind | Target | Status | Detail |",
            "| :--- | :--- | :--- | :--- |",
        ]
        for r in self.results:
            lines.append(f"| `{r.kind}` | `{r.target}` | `{r.status}` | {r.detail} |")
        return "\n".join(lines) + "\n"


def load_manifest(manifest_path: Path = DEFAULT_MANIFEST_PATH) -> dict[str, Any]:
    with open(manifest_path, "r", encoding="utf-8") as f:
        return json.load(f)


def build_schema_v1_description(
    metadata: dict[str, Any],
    contracts: dict[str, Any] | None = None,
) -> str:
    """Serialize Metadata Schema v1 JSONL within contracts.json max_description_chars.

    Progressively trims tags down to an empty list if the serialized JSONL exceeds
    the character ceiling. Raises ValueError if even 0 tags exceed the cap.
    """
    cfg = contracts if contracts is not None else load_contracts()
    schema_v = int(cfg["schema_v"])
    max_chars = int(cfg["max_description_chars"])

    payload: dict[str, Any] = {"schema_v": schema_v}
    for key, value in metadata.items():
        if key == "schema_v":
            continue
        payload[key] = list(value) if key == "tags" and isinstance(value, list) else value

    tags = list(payload.get("tags", [])) if isinstance(payload.get("tags"), list) else []
    while True:
        if "tags" in payload:
            payload["tags"] = tags
        encoded = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
        if len(encoded) <= max_chars:
            return encoded
        if not tags:
            raise ValueError(
                f"Metadata Schema v1 description exceeds {max_chars} chars "
                f"even with 0 tags ({len(encoded)} chars)."
            )
        tags.pop()


def render_summary_pointer(
    pipeline: dict[str, Any],
    manifest: dict[str, Any],
) -> str:
    """Deterministically render a compact summary & GitHub permalink for a pipeline."""
    repo = manifest.get("repository", "wryenmeek/gemini-spark-automations")
    branch = manifest.get("default_branch", "main")
    code_path = pipeline.get("code_path", "")
    permalink = f"https://github.com/{repo}/blob/{branch}/{code_path}"
    target = pipeline.get("target_resource") or {}
    modalities = ", ".join(pipeline.get("modalities") or []) or "none"

    lines = [
        f"# {pipeline['display_name']} — Summary Pointer",
        "",
        "> Auto-projected from `pipeline_manifest.json` in Git. "
        "Git is the single authoritative source of truth for code.",
        "",
        f"- **Pipeline ID:** `{pipeline['id']}`",
        f"- **Apps Script ID:** `{pipeline['script_id']}`",
        f"- **Apps Script Editor:** {pipeline.get('script_url', '')}",
        f"- **Canonical Source:** {permalink}",
        f"- **Trigger Setup:** `{pipeline.get('trigger_setup_fn', '')}()`",
        f"- **Schedule:** {pipeline.get('schedule', '')}",
        f"- **Modalities:** {modalities}",
        f"- **Target Resource:** {target.get('name', 'N/A')}"
        + (f" ({target['url']})" if target.get("url") else ""),
        f"- **Purpose / Scope:** {pipeline.get('purpose_scope', '')}",
        "",
    ]
    return "\n".join(lines)


def _col_index_to_a1(index: int) -> str:
    """Convert 0-based column index to A1 column letters."""
    result = ""
    n = index + 1
    while n > 0:
        n, rem = divmod(n - 1, 26)
        result = chr(ord("A") + rem) + result
    return result


def _project_drive_docs(
    gateway: WorkspaceGateway,
    opts: ProjectionOptions,
    report: ProjectionReport,
) -> None:
    manifest = opts.manifest or {}
    contracts = opts.contracts
    root = opts.root
    dry_run = opts.dry_run
    pipelines_by_id = {p["id"]: p for p in manifest.get("pipelines", [])}
    for doc_entry in manifest.get("drive_docs", []):
        doc_id = doc_entry.get("id", "<unknown>")
        file_id = doc_entry.get("drive_file_id")
        if not file_id:
            report.results.append(
                TargetResult(
                    target=doc_id,
                    kind="drive_doc",
                    status="skipped",
                    detail="drive_file_id is unset",
                )
            )
            continue

        try:
            mode = doc_entry.get("mode", "full")
            if mode == "full":
                source_path = root / doc_entry["source_doc"]
                content = source_path.read_text(encoding="utf-8")
            elif mode == "summary_pointer":
                pipeline = pipelines_by_id[doc_entry["pipeline_id"]]
                content = render_summary_pointer(pipeline, manifest)
            else:
                raise ValueError(f"Unknown projection mode: {mode!r}")

            description = build_schema_v1_description(
                doc_entry.get("metadata", {}), contracts=contracts
            )

            remote = gateway.get_drive_file(file_id)
            content_changed = remote.get("content", "") != content
            desc_changed = remote.get("description", "") != description

            if not content_changed and not desc_changed:
                report.results.append(
                    TargetResult(
                        target=doc_id,
                        kind="drive_doc",
                        status="unchanged",
                        detail=f"file_id={file_id}",
                    )
                )
                continue

            changes = []
            if content_changed:
                changes.append("content")
            if desc_changed:
                changes.append("description")

            if not dry_run:
                if content_changed:
                    gateway.update_drive_content(file_id, content)
                if desc_changed:
                    gateway.update_drive_description(file_id, description)

            report.results.append(
                TargetResult(
                    target=doc_id,
                    kind="drive_doc",
                    status="updated",
                    detail=f"file_id={file_id} ({', '.join(changes)})",
                )
            )
        except Exception as exc:  # noqa: BLE001 — isolate per-target failures
            report.results.append(
                TargetResult(
                    target=doc_id,
                    kind="drive_doc",
                    status="failed",
                    detail=str(exc),
                )
            )


def _sync_pipeline_registry(
    manifest: dict[str, Any],
    gateway: WorkspaceGateway,
    spreadsheet_id: str,
    dry_run: bool,
    report: ProjectionReport,
) -> None:
    cp = manifest.get("control_plane", {})
    tab = cp.get("registry_tab", "Pipeline_Registry")
    human_owned = {c.strip().lower() for c in cp.get("human_owned_columns", ["Status"])}

    try:
        rows = gateway.read_sheet_range(spreadsheet_id, f"{tab}!A1:Z200")
    except Exception as exc:  # noqa: BLE001
        report.results.append(
            TargetResult(
                target=tab,
                kind="pipeline_registry",
                status="failed",
                detail=f"Failed reading {tab}: {exc}",
            )
        )
        return

    if not rows:
        report.results.append(
            TargetResult(
                target=tab,
                kind="pipeline_registry",
                status="skipped",
                detail=f"{tab} is empty",
            )
        )
        return

    headers = [str(h).strip() for h in rows[0]]
    col_map = {h.lower(): idx for idx, h in enumerate(headers)}
    name_col = col_map.get("pipeline name", col_map.get("pipeline", 0))

    pipelines_by_key: dict[str, dict[str, Any]] = {}
    for p in manifest.get("pipelines", []):
        pipelines_by_key[p["display_name"].strip().lower()] = p
        pipelines_by_key[p["id"].strip().lower()] = p

    field_by_header: dict[str, str] = {
        "script link": "script_url",
        "schedule": "schedule",
        "sop link": "sop_doc",
        "purpose / scope": "purpose_scope",
        "purpose/scope": "purpose_scope",
    }

    for row_idx in range(1, len(rows)):
        row = list(rows[row_idx])
        if len(row) < len(headers):
            row.extend([""] * (len(headers) - len(row)))
        key = str(row[name_col]).strip().lower() if name_col < len(row) else ""
        pipeline = pipelines_by_key.get(key)
        if not pipeline:
            continue

        updated_row = list(row)
        changed_cols: list[str] = []
        for h_lower, col_idx in col_map.items():
            if h_lower in human_owned:
                continue
            field_name = field_by_header.get(h_lower)
            if not field_name:
                continue
            desired = str(pipeline.get(field_name, ""))
            if str(updated_row[col_idx]) != desired:
                updated_row[col_idx] = desired
                changed_cols.append(headers[col_idx])

        target_label = f"{tab}:{pipeline['id']}"
        if not changed_cols:
            report.results.append(
                TargetResult(
                    target=target_label,
                    kind="pipeline_registry",
                    status="unchanged",
                    detail=f"row={row_idx + 1}",
                )
            )
            continue

        try:
            if not dry_run:
                last_col = _col_index_to_a1(len(headers) - 1)
                a1 = f"{tab}!A{row_idx + 1}:{last_col}{row_idx + 1}"
                gateway.write_sheet_range(spreadsheet_id, a1, [updated_row])
            report.results.append(
                TargetResult(
                    target=target_label,
                    kind="pipeline_registry",
                    status="updated",
                    detail=f"row={row_idx + 1} ({', '.join(changed_cols)})",
                )
            )
        except Exception as exc:  # noqa: BLE001
            report.results.append(
                TargetResult(
                    target=target_label,
                    kind="pipeline_registry",
                    status="failed",
                    detail=str(exc),
                )
            )


def run_projection(
    gateway: WorkspaceGateway,
    options: ProjectionOptions | None = None,
) -> ProjectionReport:
    """Execute Drive doc projection and/or Control Plane Pipeline_Registry sync."""
    opts = options if options is not None else ProjectionOptions()
    loaded_manifest = (
        opts.manifest
        if opts.manifest is not None
        else load_manifest(opts.root / "pipeline_manifest.json")
    )
    loaded_contracts = opts.contracts if opts.contracts is not None else load_contracts()
    resolved_opts = ProjectionOptions(
        root=opts.root,
        manifest=loaded_manifest,
        contracts=loaded_contracts,
        target=opts.target,
        spreadsheet_id=opts.spreadsheet_id,
        dry_run=opts.dry_run,
    )
    report = ProjectionReport(dry_run=resolved_opts.dry_run)

    if resolved_opts.target in ("all", "docs"):
        _project_drive_docs(gateway, resolved_opts, report)

    if resolved_opts.target in ("all", "registry"):
        env_key = loaded_manifest.get("control_plane", {}).get(
            "spreadsheet_id_env", "CONTROL_PLANE_SHEET_ID"
        )
        sid = (
            resolved_opts.spreadsheet_id
            if resolved_opts.spreadsheet_id is not None
            else os.environ.get(env_key, "").strip()
        )
        if sid:
            _sync_pipeline_registry(
                manifest=loaded_manifest,
                gateway=gateway,
                spreadsheet_id=sid,
                dry_run=resolved_opts.dry_run,
                report=report,
            )
        else:
            report.results.append(
                TargetResult(
                    target=loaded_manifest.get("control_plane", {}).get(
                        "registry_tab", "Pipeline_Registry"
                    ),
                    kind="pipeline_registry",
                    status="skipped",
                    detail=f"{env_key} is unset",
                )
            )

    return report


class GoogleApiGateway:
    """Minimal stdlib-only Google Drive v3 / Sheets v4 gateway using an OAuth refresh token."""

    def __init__(self, credentials: dict[str, Any], timeout_s: float = 30.0) -> None:
        self._creds = credentials
        self._timeout_s = timeout_s
        self._access_token: str | None = None

    def _get_token(self) -> str:
        if self._access_token:
            return self._access_token

        token_uri = self._creds.get("token_uri", "https://oauth2.googleapis.com/token")
        data = urllib.parse.urlencode(
            {
                "client_id": self._creds["client_id"],
                "client_secret": self._creds["client_secret"],
                "refresh_token": self._creds["refresh_token"],
                "grant_type": "refresh_token",
            }
        ).encode("utf-8")
        req = urllib.request.Request(token_uri, data=data, method="POST")
        with urllib.request.urlopen(req, timeout=self._timeout_s) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        self._access_token = str(payload["access_token"])
        return self._access_token

    def _request(
        self,
        url: str,
        method: str = "GET",
        body: bytes | None = None,
        content_type: str = "application/json",
    ) -> bytes:
        headers = {"Authorization": f"Bearer {self._get_token()}"}
        if body is not None:
            headers["Content-Type"] = content_type
        req = urllib.request.Request(url, data=body, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=self._timeout_s) as resp:
            return resp.read()

    def get_drive_file(self, file_id: str) -> dict[str, str]:
        meta_raw = self._request(
            f"https://www.googleapis.com/drive/v3/files/{file_id}?fields=description"
        )
        meta = json.loads(meta_raw.decode("utf-8"))
        content_raw = self._request(
            f"https://www.googleapis.com/drive/v3/files/{file_id}?alt=media"
        )
        return {
            "description": str(meta.get("description", "")),
            "content": content_raw.decode("utf-8"),
        }

    def update_drive_content(self, file_id: str, content: str) -> None:
        self._request(
            f"https://www.googleapis.com/upload/drive/v3/files/{file_id}?uploadType=media",
            method="PATCH",
            body=content.encode("utf-8"),
            content_type="text/markdown; charset=utf-8",
        )

    def update_drive_description(self, file_id: str, description: str) -> None:
        self._request(
            f"https://www.googleapis.com/drive/v3/files/{file_id}",
            method="PATCH",
            body=json.dumps({"description": description}).encode("utf-8"),
        )

    def read_sheet_range(self, spreadsheet_id: str, range_a1: str) -> list[list[str]]:
        encoded = urllib.parse.quote(range_a1, safe="")
        raw = self._request(
            f"https://sheets.googleapis.com/v4/spreadsheets/{spreadsheet_id}/values/{encoded}"
        )
        return json.loads(raw.decode("utf-8")).get("values", [])

    def write_sheet_range(
        self, spreadsheet_id: str, range_a1: str, values: list[list[str]]
    ) -> None:
        encoded = urllib.parse.quote(range_a1, safe="")
        self._request(
            f"https://sheets.googleapis.com/v4/spreadsheets/{spreadsheet_id}/values/{encoded}?valueInputOption=RAW",
            method="PUT",
            body=json.dumps({"values": values}).encode("utf-8"),
        )


def _load_credentials(credentials_file: str | None) -> dict[str, Any]:
    if credentials_file:
        return json.loads(Path(credentials_file).read_text(encoding="utf-8"))
    raw = os.environ.get("DRIVE_SYNC_CREDENTIALS_JSON", "").strip()
    if raw:
        return json.loads(raw)
    raise RuntimeError(
        "Missing DRIVE_SYNC_CREDENTIALS_JSON environment variable (or --credentials-file)."
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--target",
        choices=["all", "docs", "registry"],
        default="all",
        help="Projection scope: all, docs only, or Pipeline_Registry only.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Compute and log planned changes without mutating Workspace.",
    )
    parser.add_argument(
        "--manifest",
        type=Path,
        default=DEFAULT_MANIFEST_PATH,
        help="Path to pipeline_manifest.json.",
    )
    parser.add_argument(
        "--credentials-file",
        default=None,
        help="Path to JSON OAuth credentials file (overrides DRIVE_SYNC_CREDENTIALS_JSON).",
    )
    args = parser.parse_args(argv)

    try:
        creds = _load_credentials(args.credentials_file)
    except Exception as exc:  # noqa: BLE001
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    manifest = load_manifest(args.manifest)
    gateway = GoogleApiGateway(creds)
    report = run_projection(
        gateway,
        ProjectionOptions(
            root=args.manifest.resolve().parent,
            manifest=manifest,
            target=args.target,
            dry_run=args.dry_run,
        ),
    )
    summary_md = report.to_markdown()
    print(summary_md)
    step_summary = os.environ.get("GITHUB_STEP_SUMMARY", "").strip()
    if step_summary:
        with open(step_summary, "a", encoding="utf-8") as fh:
            fh.write(summary_md)
    return report.exit_code


if __name__ == "__main__":
    raise SystemExit(main())
