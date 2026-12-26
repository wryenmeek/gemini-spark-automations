# ADR-0008: Google Drive Folder Taxonomy and Density Rules

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Unbounded Drive folder creation causes sprawl, deep single-child nesting chains, and broken links for external apps that expect fixed root locations.

## Decision

1. Treat app-managed root folders (`Google AI Studio`, `Colab Notebooks`, `Homebrewery`) as immutable at `My Drive` root.
2. Cap primary domain folders at 5–7 and create subfolders only when a topic exceeds `15` files, a project has `>3` related files, or a new temporal boundary begins.
3. For sparse content (`<3` files), reuse the parent folder and rely on `Metadata Schema v1` JSONL tags; use **Drive Shortcuts** for cross-domain files.

## Alternatives Considered

- **Deep per-topic folder trees:** Rejected due to sprawl and poor discoverability for single files.
- **Consolidating app-managed folders under a general folder:** Rejected because external apps write to fixed root paths.

## Consequences

- Drive layout remains flat, predictable, and compatible with both automated crawlers and external apps.
