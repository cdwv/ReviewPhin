import type { InlineAttachmentLimits } from "./inline-attachments.js";
import type { Logger } from "pino";
import type { ZodObject } from "zod";

import type { HarnessOptions, HarnessProfile } from "./profile.js";
import type { VisionLimits } from "./image-input.js";
import type { ResolvedHarnessTools, HarnessRole } from "./registry.js";
import type { RepositoryCustomizations } from "./repository-customizations.js";
import type { AttemptModelUsage, HarnessEvidence } from "./run-log.js";
import type { HarnessMetricsInput } from "./run-metrics.js";
import type {
  HarnessAssistantMessage,
  HarnessEvent,
  HarnessRunAttachments,
  HarnessRunMetricsSummary,
  HarnessRunSpec,
  RepositoryToolId,
} from "./types.js";

export interface AvailableModel {
  readonly id: string;
  readonly name: string;
  readonly supportedReasoningEfforts: readonly string[];
  readonly defaultReasoningEffort: string | null;
  readonly supportsVision: boolean;
}

export interface HarnessUsageUnit {
  /** Stable storage key. Amounts are kept in this unit without rounding. */
  readonly id: string;
  readonly displayUnit: string;
  readonly unitsPerDisplayUnit: number;
  /** Existing rows are read-only during log collection. */
  readonly deprecated?: boolean;
}

export interface HarnessDefinition {
  readonly providerName: string;
  readonly usageUnits: readonly HarnessUsageUnit[];
  readonly acceptsUnmarkedLogs: boolean;
  /** Shared by live runs and offline replay. Must work without loading the SDK. */
  summarizeMetrics(record: HarnessMetricsInput): HarnessRunMetricsSummary;
  readonly id: string;
  readonly displayName: string;
  readonly catalogSource: string;
  readonly metricsName: string;
  readonly logDirectoryName: string;
  readonly profile: HarnessProfile;
  readonly capabilities: {
    nativeSubagents: boolean;
    inlineAttachments?: InlineAttachmentLimits;
    repositoryTools: Readonly<
      Record<
        Exclude<RepositoryToolId, "skill">,
        "native" | "host" | "unsupported"
      > & { skill: "native" | "unsupported" }
    >;
    repositoryInstructions: "native" | "inline";
  };
}

export interface HarnessRegistration extends HarnessDefinition {
  /** Read only deployment options, never profile credentials. */
  environment: ZodObject;
  create(settings: Readonly<Record<string, unknown>>): Promise<HarnessAdapter>;
}

export interface HarnessAdapter extends HarnessDefinition {
  listModels(input: {
    signal: AbortSignal;
    options: HarnessOptions;
    authToken: string | null;
  }): Promise<AvailableModel[]>;
  openSession(input: HarnessSessionInput): Promise<HarnessSession>;
  summarizeEvidence?(events: readonly HarnessEvent[]): HarnessEvidence;
  summarizeAttemptUsage?(events: HarnessEvent[]): AttemptModelUsage[];
}

export interface HarnessSessionInput extends ResolvedHarnessTools {
  /** Aborted if opening the session exceeds the setup budget. */
  signal: AbortSignal;
  spec: Pick<
    HarnessRunSpec,
    "modelConfig" | "workingDirectory" | "model" | "reasoningEffort"
  >;
  roles: HarnessRole[];
  agent?: HarnessRunSpec["agent"];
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
  close(signal: AbortSignal): Promise<void>;
}
