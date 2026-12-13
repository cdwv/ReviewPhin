import type { HarnessAdapter } from "./adapter.js";
import type { HarnessRunLogRecord } from "./run-log.js";
import type { HarnessSessionMetricsEnvelope } from "./types.js";

export interface SummarizeHarnessMetricsOptions {
  readonly includeLegacyPremiumRequestCost?: boolean;
}

export type HarnessMetricsInput = Pick<
  HarnessRunLogRecord,
  "prompt" | "events"
> & {
  metadata?: Partial<HarnessRunLogRecord["metadata"]> | undefined;
};

export function summarizeHarnessSession(
  record: HarnessRunLogRecord,
  adapters: readonly HarnessAdapter[],
  options?: SummarizeHarnessMetricsOptions,
): HarnessSessionMetricsEnvelope | null {
  if (!record.sessionId) return null;
  // Only legacy logs lack an identity. Never attribute an unknown harness to Copilot.
  const harness =
    record.harness === undefined ? "github.copilot-sdk" : record.harness;
  const adapter = adapters.find(
    (candidate) => candidate.metricsName === harness,
  );
  if (!adapter) return null;
  return {
    harness,
    harnessSessionKey: record.sessionId,
    sessionType: record.metadata.sessionKind?.trim() || "unknown",
    metrics: adapter.summarizeMetrics(record, options),
  };
}
