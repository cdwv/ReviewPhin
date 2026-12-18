---
title: Providers
description: How platform and storage providers extend ReviewPhin.
---

Providers keep platform-specific and storage-specific details out of the review worker. The worker speaks in semantic operations; providers translate those to and from native APIs.

## Platform providers

A platform provider receives webhooks, loads review context, builds publication adapters, and exposes optional setup routes.

Built-ins:

- `gitlab`
- `github`

Custom providers are loaded from `PLATFORM_MODULES`. To add one, see [custom platform providers](../custom-platforms/).

## Storage providers

A storage provider implements the shared entity store contract and reports the storage contract revision it supports.

Built-ins:

- SQLite
- Flotiq

Custom providers are loaded from `STORAGE_PROVIDER_MODULE`. To add one, see [custom storage adapters](../custom-storage/).

## Model harnesses

ReviewPhin ships two built-in harnesses, Copilot and Codex. Copilot is the default. To add a harness, implement `HarnessAdapter` under `src/harness/` and register a definition in `src/harness/index.ts`. Keep the definition free of SDK imports so CLI help and stored reports work offline.

- Choose stable, unique IDs for profile selection, stored run providers, metrics and log directories. The metrics CLI accepts both harness IDs and stored metrics names, so keep them distinct across harnesses. Set `acceptsUnmarkedLogs` to `false` for new harnesses. Copilot owns unmarked historical logs.
- Declare deployment environment fields separately from the profile schema. Profile keys become CLI flags. Use public scalar values that round-trip through JSON, and keep credentials in `authToken`. Define which settings determine the credential destination. By default changing any setting requires a new token decision.
- Declare which repository tools the harness provides natively, which ReviewPhin supplies, and which are unavailable. The shared runtime resolves the allowed tools, prepares repository instructions for native or inline delivery, and applies model and attachment limits.
- Declare native subagent support, catalog availability and usage units. Keep SDK event parsing, model discovery, tool translation and process shutdown inside the adapter. Honor cancellation during startup and cleanup. The runtime budgets 60 seconds each for startup, model discovery and vision discovery and 10 seconds for cleanup. Response deadlines start after setup.
- Define `summarizeMetrics` on the SDK-free registration and reuse that function on the live adapter. This lets `metrics collect` replay logs without starting an SDK client. Use `summarizeAttemptUsage` to report the tokens consumed by each structured response attempt, including corrections. Supply `summarizeEvidence` for portable benchmark instructions, tool calls and results when native event formats differ. Exclude credentials from this evidence.
- Exercise the adapter with the fake harness examples in `test/harness-profiles.test.ts`, `test/harness-adapter.test.ts` and `test/harness-review-provider.test.ts`. Cover profile changes, interrupted sessions, live accounting and log replay.

## The shared rule

Providers can hide native platform details, but they must preserve ReviewPhin's semantic contracts:

- stable tenant identity,
- deduplicated jobs,
- review publication identity,
- storage contract compatibility.

The central reconciler owns finding identity, reconciliation policy, persistence, and operation ordering. Draft notes, pending reviews, submission calls, and marker recovery are provider implementation details.

## Future built-ins

Bitbucket is not currently built in. It can be added as a built-in adapter or supplied as an external platform module.
