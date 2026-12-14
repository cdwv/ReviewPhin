---
title: Custom storage adapters
description: Implement a storage provider for another persistence backend.
---

Custom storage adapters let ReviewPhin persist to PostgreSQL, MySQL, a cloud key-value store, or internal storage. They are loaded with `STORAGE_PROVIDER_MODULE`.

:::note[Operating vs. implementing]
This page is about **implementing** an adapter. To configure, back up, or migrate an existing provider, see [storage & migration](../../deployment/storage/).
:::

```ini
STORAGE_PROVIDER_MODULE=@my-org/reviewphin-postgres
```

## Required contract

Adapters must report the current storage contract revision:

```ts
getSupportedStorageContract(): string {
  return "storage-v009";
}
```

They must implement all stores required by the current contract and return a valid preparation result from `prepare()`:

```ts
return {
  providerId: "my-adapter",
  storageContractRevision: "storage-v009",
  appliedMigrationIds: [],
};
```

Each entity store implements `get`, `getMany`, `find`, `list`, `upsert`, `upsertMany`, `replace`, `replaceMany`, `update`, `updateMany`, `patch`, `patchMany`, `delete`, and `deleteMany`.

Use `src/storage/adapters/README.md` and the SQLite adapter as implementation references.

## Claim-aware interaction jobs

`storage-v005` makes the interaction-job store claim-aware. Beyond the standard store operations, it must expose a `claimMode` and claim-scoped operations that fence work by claim token:

- `claimMode` is `"atomic"` or `"single-worker"`.
- `claimNext` recovers expired leases, preserves single active execution, selects an eligible job (`status = queued`, `enqueuedAt >= queuedAfter`, `availableAt <= now`) ordered by `availableAt`, then `enqueuedAt`, then id, and claims it with a fresh token.
- `renewClaim`, `transitionClaim`, and the `*ForClaim` run/finding/metric/snapshot/mapping operations return `false` or `null` when the token no longer owns the job. Callers treat that as lease loss and stop writing for that attempt.
- `expireQueued` and `reconcileOrphanedInteractionRuns` provide bounded maintenance.
- Ordinary `EntityStore` mutations of an existing `in_progress` job must be rejected so they cannot bypass fencing.

Pick a claim mode by what your backend can guarantee:

- **`atomic`** — the backend can select-and-claim in one atomic step (like SQLite's `BEGIN IMMEDIATE`). Global single-review execution holds even with many runner processes.
- **`single-worker`** — the backend has no cross-request compare-and-set. The built-in helper puts batch updates and job claims in a queue inside the adapter and completes one before starting the next. Run only one copy of ReviewPhin receiving comment webhooks and executing jobs when using this helper. Disabling job execution in a second copy does not make its batch writes safe. A custom adapter needs shared coordination to support multiple copies.

The claim token fences an abandoned attempt after its lease expires. Because a third-party provider request cannot be made transactional with the storage lease, an in-flight external call may still finish after lease loss; exactly-once external side effects remain outside the fencing guarantee. Project-memory writes are also outside claim fencing by design.

## Contract revision notes

- `storage-v007` (breaking) adds `interactionRequests`, nullable `batchKind` on jobs, nullable `repliesJson` on runs, and nullable routing model and effort on profiles. Implement `admitInteractionTrigger`, `setInteractionJobHeadForClaim`, and `saveInteractionRunRepliesForClaim`. Admission must deduplicate by tenant and provider event, append only to unclaimed collecting jobs, and serialize membership/deadline changes with claims. SQLite uses a transaction. The reusable single-worker helper stages requests and recovers interrupted remote writes before admission or claim; its queue protects only one running copy of ReviewPhin, as described above. `repliesJson` is a versioned batch checkpoint containing routing decisions, saved review/reply output, phase completion, and reply publication markers. `resultJson` remains a review result. Backfill one request for every legacy job without rewriting its payload or opening it for collection.
- `storage-v009` (breaking) adds nullable text `ModelProfileRecord.harnessConfigJson`. Store the serialized harness ID and public options verbatim, separate from the optional pin and `authToken`. Preserve the field when omitted, support explicit nulls, and copy it during migration. Leave existing rows null so ReviewPhin can read legacy Copilot settings from the original columns.
- `storage-v008` (breaking) adds `ModelProfileRecord.harness: string | null`. Pin existing profiles to `copilot` once during migration. For later writes, store the harness ID as text, preserve it on omitted updates, and treat explicit `null` as following the server default. Never backfill cleared pins on restart.
- `storage-v006` (breaking) changes interaction-run metrics from one record per run to one record per harness session. Adapters identify a session by interaction run, harness, and harness-native session key. `sessionType` and `usageUnit` are open strings, not enumerations. `usageUnit` and `usageAmount` must either both be present or both be absent. Per-model usage JSON uses the same unit. Existing premium-request rows must keep their counters, receive deterministic legacy session identity, and allocate their usage to the `unknown` model. Preserve provider-managed timestamps where the backend permits it; Flotiq retains `createdAt` but advances `updatedAt` when the row is backfilled, and cross-adapter migration may assign both timestamps again. Filters add inclusive `gte` and exclusive `lt` range operators; adapters must return the same boundary behavior and should translate supported ranges to backend filters before pagination.

- `storage-v003` added provider-owned interaction trigger identity through `InteractionJobRecord.triggerJson` and made `commentId` nullable. Built-in migrations preserve existing GitLab jobs and synthesize trigger JSON from the existing comment id.
- `storage-v004` added `ProjectMemoryRecord` and the `projectMemories` store. There is at most one project memory record per tenant, with the record id equal to the tenant id. Built-in adapters delete that row during tenant deletion and include it in tenant deletion summaries.
- `storage-v005` (breaking) added claim-aware interaction-job operations, the terminal `"expired"` status, and job fields `availableAt`, `claimToken`, `claimedBy`, `claimExpiresAt`, and `latestInteractionRunId`. It also added nullable `reviewReasoningEffort` and `textGenerationReasoningEffort` to model profiles and interaction runs, an `interactionJobClaimToken` snapshot on runs, and nullable `interactionRunId` on code-review snapshots. Migrations preserve existing rows, backfill `availableAt` from `enqueuedAt`, and leave new nullable fields empty. Migrate with `availableAt` optional first, backfill legacy rows, then require it. **Stop all v004 processes before migrating** so a recovered job row cannot keep running under an old worker.

## Verify a new adapter

Point `STORAGE_PROVIDER_MODULE` at the adapter and use the CLI against it: `tenant add`, `tenant list`, then a real review. `storage migrate` can seed it from an existing SQLite database — see [migrating between adapters](../../deployment/storage/#migrating-between-adapters).
