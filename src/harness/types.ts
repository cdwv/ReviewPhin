import type { HarnessOptions } from "./profile.js";
import type { ZodIssue, ZodType } from "zod";
import type { ProjectMemoryBackend } from "../memory/backend.js";
import type { ModelReasoningEffort } from "../storage/contract/index.js";
import type { GitReadonlyExecutionContext } from "./git-readonly.js";

export type HarnessSelectionSource =
  "code-review-override" | "tenant" | "default" | "fallback";
export type HarnessProviderType = "openai" | "azure" | "anthropic" | null;
export type RepositoryToolId = "glob" | "rg" | "view" | "skill";
export type HarnessToolId =
  RepositoryToolId | "git_readonly" | "add_memory_entry";
export type HarnessSubagentId = "context-analyst" | "review-author";
export type HarnessRunAttachment =
  | {
      type: "file";
      path: string;
      displayName?: string;
    }
  | {
      type: "directory";
      path: string;
      displayName?: string;
    }
  | {
      type: "selection";
      filePath: string;
      displayName: string;
      selection?: {
        start: {
          line: number;
          character: number;
        };
        end: {
          line: number;
          character: number;
        };
      };
      text?: string;
    }
  | {
      type: "blob";
      data: string;
      mimeType: string;
      displayName?: string;
    };
export type HarnessRunAttachments = HarnessRunAttachment[];

export interface HarnessAssistantMessage {
  messageId: string;
  requestId: string | null;
  content: string;
}

// Only the originating adapter interprets the event payload.
export type HarnessEvent = { type: string; [key: string]: unknown };

export interface HarnessModelConfig {
  harness: string;
  harnessOptions?: HarnessOptions;
  harnessSource: "profile" | "default";
  modelProfileName: string | null;
  selectionSource: HarnessSelectionSource;
  reviewModel: string | null;
  textGenerationModel: string | null;
  reviewReasoningEffort: ModelReasoningEffort | null;
  textGenerationReasoningEffort: ModelReasoningEffort | null;
  routingModel?: string | null;
  routingReasoningEffort?: ModelReasoningEffort | null;
  authToken: string | null;
  wireApi: "completions" | "responses" | null;
  providerBaseUrl: string | null;
  providerType: HarnessProviderType;
}

export interface HarnessTenantContext {
  id: string;
  memoryEnabled: boolean;
  projectMemoryBackend: ProjectMemoryBackend;
}

export interface HarnessRunLoggingContext {
  interactionRunId: string | null;
  interactionJobId: string | null;
  tenantId: string | null;
  parentInteractionRunId?: string | null | undefined;
  runDirectory?: string | undefined;
  pathSegments?: string[] | undefined;
  sessionKind?: string | null | undefined;
  onMetrics?:
    ((metrics: HarnessSessionMetricsEnvelope) => Promise<void>) | undefined;
}

export interface RepeatedViewPathMetric {
  path: string;
  count: number;
}

export interface HarnessUsageByModelMetric {
  model: string;
  amount: number;
}

export interface HarnessRunMetricsSummary {
  promptChars: number;
  assistantTurns: number;
  assistantCalls: number;
  toolExecutions: number;
  viewToolCalls: number;
  globToolCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  apiDurationMs: number;
  usageUnit: string | null;
  usageAmount: number | null;
  usageByModel: HarnessUsageByModelMetric[];
  repeatedViewReads: number;
  repeatedViewPaths: RepeatedViewPathMetric[];
}

export interface HarnessSessionMetricsEnvelope {
  harness: string;
  harnessSessionKey: string;
  sessionType: string;
  metrics: HarnessRunMetricsSummary;
}

export interface HarnessRunMetadata {
  codeReviewId?: number | null | undefined;
  workspacePath?: string | null | undefined;
}

export interface HarnessResponseFormat<TParsed = unknown> {
  schema: ZodType<TParsed>;
  looksLike?: ((value: Record<string, unknown>) => boolean) | undefined;
}

export interface HarnessRunParseError {
  reason: "no-json" | "schema-mismatch";
  message: string;
  zodIssues?: ZodIssue[] | undefined;
}

export interface HarnessRunSpec<TParsed = unknown> {
  prompt: string;
  attachments?: HarnessRunAttachments | undefined;
  modelConfig: HarnessModelConfig;
  model?: string | undefined;
  reasoningEffort?: ModelReasoningEffort | undefined;
  workingDirectory?: string | undefined;
  gitReadonly?: GitReadonlyExecutionContext | undefined;
  tenant?: HarnessTenantContext | undefined;
  tools: HarnessToolId[];
  subagents: HarnessSubagentId[];
  agent?: HarnessSubagentId | undefined;
  logging?: HarnessRunLoggingContext | undefined;
  metadata?: HarnessRunMetadata | undefined;
  timeoutMs?: number | undefined;
  /** Shared response budget across correction attempts, excluding session setup. */
  overallTimeoutMs?: number | undefined;
  responseFormat?: HarnessResponseFormat<TParsed> | undefined;
}

export interface HarnessRunResult<TParsed = unknown> {
  response: HarnessAssistantMessage | undefined;
  events: HarnessEvent[];
  parsed?: TParsed | undefined;
  parseError?: HarnessRunParseError | undefined;
}
