import type { Logger } from "pino";
import type { AvailableModel } from "../review/model-catalog.js";
import type { VisionLimits } from "./image-input.js";
import type { ResolvedHarnessTools } from "./registry.js";
import type { RepositoryCustomizations } from "./repository-customizations.js";
import type { AttemptModelUsage } from "./run-log.js";
import type {
  HarnessMetricsInput,
  SummarizeHarnessMetricsOptions,
} from "./run-metrics.js";
import type {
  HarnessAssistantMessage,
  HarnessEvent,
  HarnessRunAttachments,
  HarnessRunMetricsSummary,
  HarnessRunSpec,
} from "./types.js";

export interface HarnessAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly catalogSource: string;
  readonly metricsName: string;
  readonly logDirectoryName: string;
  readonly capabilities: {
    nativeSubagents: boolean;
    providerBaseUrl: boolean;
    providerTypes: readonly string[];
    wireApis: readonly string[];
  };
  listModels(input: { authToken: string | null }): Promise<AvailableModel[]>;
  openSession(input: HarnessSessionInput): Promise<HarnessSession>;
  summarizeMetrics(
    record: HarnessMetricsInput,
    options?: SummarizeHarnessMetricsOptions,
  ): HarnessRunMetricsSummary;
  summarizeAttemptUsage?(events: HarnessEvent[]): AttemptModelUsage[];
}

export interface HarnessSessionInput extends ResolvedHarnessTools {
  spec: HarnessRunSpec;
  customizations: RepositoryCustomizations | null;
  onEvent: (event: HarnessEvent) => void;
  logger: Logger;
}

export interface HarnessSession {
  readonly sessionKey: string;
  getVisionSupport(model: string | undefined): Promise<{
    model: string;
    supported: boolean;
    source: string;
    limits?: VisionLimits | undefined;
  } | null>;
  send(input: {
    prompt: string;
    attachments?: HarnessRunAttachments;
    /** Absolute deadline in epoch milliseconds, including any adapter setup for this turn. */
    deadlineAt: number;
  }): Promise<HarnessAssistantMessage | undefined>;
  close(): Promise<void>;
}
