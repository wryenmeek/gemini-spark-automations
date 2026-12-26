# ADR-0004: Core-First Clasp Continuous Deployment

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

All five production pipelines depend on `SparkCore`. Pushing a consumer pipeline before `SparkCore` is updated can cause runtime mismatches, and manual `clasp push` runs are easy to forget or reorder.

## Decision

Automate deployment in `.github/workflows/deploy-gas.yml` (backing `deploy.sh`) so `core/` (`SparkCore`) is pushed **first**, followed by changed `projects/*` directories, only after CI passes on `main`.

## Alternatives Considered

- **Parallel deployment of `core/` and `projects/*`:** Rejected due to ordering hazards when consumers depend on newly added `SparkCore` exports.
- **Manual-only `clasp push`:** Rejected as error-prone and inconsistent across pipelines.

## Consequences

- Library-first ordering is enforced automatically on merge to `main`.
- `clasp` token rotation and secrets management are documented in `docs/GAS_Continuous_Deployment.md`.
