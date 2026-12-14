import type { UpsertInteractionRunMetricsInput } from "../storage/contract/index.js";
import type { HarnessDefinition } from "./adapter.js";
import type { HarnessRunLogRecord } from "./run-log.js";
import type { HarnessSessionMetricsEnvelope } from "./types.js";

export type HarnessMetricsInput = Pick<
  HarnessRunLogRecord,
  "prompt" | "events"
> & {
  metadata?: Partial<HarnessRunLogRecord["metadata"]> | undefined;
};

export function summarizeHarnessSession(
  record: HarnessRunLogRecord,
  adapters: readonly HarnessDefinition[],
): HarnessSessionMetricsEnvelope | null {
  if (!record.sessionId) return null;
  const adapter = adapters.find((candidate) =>
    record.harness === undefined
      ? candidate.acceptsUnmarkedLogs
      : candidate.metricsName === record.harness,
  );
  if (!adapter) return null;
  return summarizeSessionMetrics(adapter, record.sessionId, record);
}

export function summarizeSessionMetrics(
  adapter: HarnessDefinition,
  harnessSessionKey: string,
  record: HarnessMetricsInput,
): HarnessSessionMetricsEnvelope {
  const metrics = adapter.summarizeMetrics(record);
  if (
    metrics.usageUnit !== null &&
    !adapter.usageUnits.some(
      (unit) => unit.id === metrics.usageUnit && !unit.deprecated,
    )
  ) {
    throw new Error(
      `Harness ${adapter.id} reported an unsupported usage unit ${metrics.usageUnit}`,
    );
  }
  return {
    harness: adapter.metricsName,
    harnessSessionKey,
    sessionType: record.metadata?.sessionKind?.trim() || "unknown",
    metrics,
  };
}

export type SessionMetricsContext = Pick<
  UpsertInteractionRunMetricsInput,
  | "interactionRunId"
  | "triggerKind"
  | "promptMode"
  | "promptContextChangedFiles"
  | "promptContextPriorDiscussions"
  | "promptContextComments"
>;

export function toStoredSessionMetrics(
  envelope: HarnessSessionMetricsEnvelope,
  context: SessionMetricsContext,
): UpsertInteractionRunMetricsInput {
  const { usageByModel, repeatedViewPaths, ...counters } = envelope.metrics;
  return {
    ...counters,
    ...context,
    harness: envelope.harness,
    harnessSessionKey: envelope.harnessSessionKey,
    sessionType: envelope.sessionType,
    usageByModelJson: JSON.stringify(usageByModel),
    repeatedViewPathsJson: JSON.stringify(repeatedViewPaths),
  };
}
