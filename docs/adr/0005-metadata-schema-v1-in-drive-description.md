# ADR-0005: Direct-to-Storage Metadata Schema v1 in Drive `description`

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Managed Drive assets require fast, zero-token pre-flight screening (e.g., `doc_type`, `tags`, `schema_v`) without provisioning an external database or breaking when files are moved between folders.

## Decision

Store compact JSONL metadata (`Metadata Schema v1`, capped at 1,024 chars via `contracts.json` with progressive tag trimming) directly on each Google Drive file's `description` property via `core/src/DriveMetadata.js`.

## Alternatives Considered

- **External database or dedicated index sheet for every query:** Rejected due to synchronization drift when files are moved or renamed outside the pipeline.
- **Drive custom properties (`appProperties`):** Rejected because they are hidden from human inspection and less convenient for Drive search queries.

## Consequences

- Zero-infrastructure screening via Drive queries (`description contains '"schema_v"'`).
- Payload is strictly bounded to 1,024 characters and shares the field with human-readable descriptions.
