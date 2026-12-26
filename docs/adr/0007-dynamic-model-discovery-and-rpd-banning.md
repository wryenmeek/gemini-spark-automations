# ADR-0007: Dynamic Full-Fleet Model Discovery and Pacific-Midnight RPD Banning

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Hardcoding a single Gemini model name across pipelines breaks when models are deprecated or hit daily requests-per-day (RPD) quotas before reset.

## Decision

Forbid direct `:generateContent` calls and hardcoded generative model literals in `projects/` (enforced by `test/consumer_architecture.test.ts`). Route all generation through `SparkCore`'s `GeminiFleet`, which discovers available models via `GET /v1beta/models` (excluding non-generative/specialized models), prioritizes Flash-first failover, and bans RPD-exhausted models until Pacific midnight (`America/Los_Angeles`).

## Alternatives Considered

- **Pinning a single model per pipeline:** Rejected due to fragility under RPD exhaustion and model deprecations.
- **Uniform backoff for all 429 errors:** Rejected because daily RPD exhaustion wastes execution budget on futile retries.

## Consequences

- Pipelines survive transient RPM throttling, daily RPD exhaustion, and model retirements automatically.
- Trades deterministic single-model provenance for high availability across the model fleet.
