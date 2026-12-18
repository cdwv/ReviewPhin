import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ModelReasoningEffort } from "../storage/contract/index.js";
import type { RepositoryCustomizations } from "./repository-customizations.js";
import { summarizeHarnessParseError } from "./response-format.js";
import type {
  HarnessAssistantMessage,
  HarnessEvent,
  HarnessRunLoggingContext,
  HarnessRunMetadata,
  HarnessRunParseError,
} from "./types.js";

interface HarnessRunLogOptions {
  redact?: ((text: string) => string) | undefined;
  harness: string;
  logDir: string;
  prompt: string;
  model?: string | undefined;
  reasoningEffort?: ModelReasoningEffort | undefined;
  logging?: HarnessRunLoggingContext | undefined;
  metadata?: HarnessRunMetadata | undefined;
}

interface SerializedError {
  message: string;
  name?: string | undefined;
  stack?: string | undefined;
}

export interface AttemptModelUsage {
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  durationMs: number | null;
  usageUnit: string | null;
  usageAmount: number | null;
}

interface HarnessStructuredOutputAttemptRecord {
  attempt: number;
  correctionAttempt: number;
  durationMs: number;
  response: HarnessAssistantMessage | null;
  failure: ReturnType<typeof summarizeHarnessParseError> | null;
  modelUsage: AttemptModelUsage[];
}

export const evidenceLimits = {
  calls: 250,
  detail: 1800,
  result: 14_000,
  total: 120_000,
  instructions: 64_000,
} as const;

/** Optional portable inspection evidence for adapters with opaque event formats. */
export interface HarnessEvidence {
  instructions?: string;
  calls: { type: string; toolCallId: string | null; detail: string }[];
  results: { toolCallId: string | null; content: string }[];
}

export interface HarnessRunLogRecord {
  evidence?: HarnessEvidence;
  /** Absent in legacy logs. */
  harness?: string;
  repositoryCustomizations?: Omit<RepositoryCustomizations, "instructions">;
  startedAt: string;
  finishedAt: string | null;
  sessionId: string | null;
  metadata: {
    interactionRunId: string | null;
    interactionJobId: string | null;
    parentInteractionRunId: string | null;
    tenantId: string | null;
    codeReviewId: number | null;
    workspacePath: string | null;
    requestedModel: string | null;
    requestedReasoningEffort: string | null;
    sessionKind: string | null;
  };
  prompt: string;
  response: HarnessAssistantMessage | null;
  structuredOutputAttempts: HarnessStructuredOutputAttemptRecord[];
  error: SerializedError | null;
  events: HarnessEvent[];
}

export class HarnessRunLog {
  public setRepositoryCustomizations(
    customizations: RepositoryCustomizations,
  ): void {
    this.record.repositoryCustomizations = {
      instructionDirectories: customizations.instructionDirectories,
      skillDirectories: customizations.skillDirectories,
    };
  }
  private readonly redact: HarnessRunLogOptions["redact"];
  private readonly logDir: string;
  private readonly record: HarnessRunLogRecord;

  public constructor(options: HarnessRunLogOptions) {
    this.logDir = options.logDir;
    this.redact = options.redact;
    this.record = {
      harness: options.harness,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      sessionId: null,
      metadata: {
        interactionRunId: options.logging?.interactionRunId ?? null,
        interactionJobId: options.logging?.interactionJobId ?? null,
        parentInteractionRunId: options.logging?.parentInteractionRunId ?? null,
        tenantId: options.logging?.tenantId ?? null,
        codeReviewId: options.metadata?.codeReviewId ?? null,
        workspacePath: options.metadata?.workspacePath ?? null,
        requestedModel: options.model ?? null,
        requestedReasoningEffort: options.reasoningEffort ?? null,
        sessionKind: options.logging?.sessionKind ?? null,
      },
      prompt: options.prompt,
      response: null,
      structuredOutputAttempts: [],
      error: null,
      events: [],
    };
  }

  public get path(): string {
    return join(this.logDir, "session.json");
  }

  public get metricsInput() {
    return {
      prompt: this.record.prompt,
      events: this.record.events,
      metadata: this.record.metadata,
    };
  }

  public setEvidence(evidence: HarnessEvidence): void {
    // Bound the extra data even for sessions with very large tool responses.
    let remaining: number = evidenceLimits.total;
    const results: HarnessEvidence["results"] = [];
    for (const result of evidence.results.slice(0, evidenceLimits.calls)) {
      if (!remaining) break;
      const content = result.content.slice(
        0,
        Math.min(evidenceLimits.result, remaining),
      );
      remaining -= content.length;
      results.push({ toolCallId: result.toolCallId, content });
    }
    this.record.evidence = {
      ...(evidence.instructions
        ? {
            instructions: evidence.instructions.slice(
              0,
              evidenceLimits.instructions,
            ),
          }
        : {}),
      calls: evidence.calls
        .slice(0, evidenceLimits.calls)
        .map(({ type, toolCallId, detail }) => ({
          type,
          toolCallId,
          detail: detail.slice(0, evidenceLimits.detail),
        })),
      results,
    };
  }

  public setSessionId(sessionId: string): void {
    this.record.sessionId = sessionId;
  }

  public appendEvent(event: HarnessEvent): void {
    this.record.events.push(event);
  }

  public setResponse(response: HarnessAssistantMessage | undefined): void {
    this.record.response = response ?? null;
  }

  public appendStructuredOutputAttempt(input: {
    attempt: number;
    correctionAttempt: number;
    durationMs: number;
    response: HarnessAssistantMessage | undefined;
    parseError: HarnessRunParseError | undefined;
    modelUsage: AttemptModelUsage[];
  }): void {
    this.record.structuredOutputAttempts.push({
      attempt: input.attempt,
      correctionAttempt: input.correctionAttempt,
      durationMs: input.durationMs,
      response: input.response ?? null,
      failure: input.parseError
        ? summarizeHarnessParseError(input.parseError)
        : null,
      modelUsage: input.modelUsage,
    });
  }

  public setError(error: unknown): void {
    this.record.error = serializeError(error);
  }

  public async flush(): Promise<string> {
    this.record.finishedAt = new Date().toISOString();
    await mkdir(this.logDir, { recursive: true });
    const redact = this.redact;
    const replacer = redact
      ? (_key: string, value: unknown) =>
          typeof value === "string" ? redact(value) : value
      : undefined;
    await writeFile(
      this.path,
      JSON.stringify(this.record, replacer, 2),
      "utf8",
    );
    return this.path;
  }
}

function serializeError(error: unknown): SerializedError {
  if (error instanceof Error) {
    return {
      message: error.message,
      name: error.name,
      stack: error.stack,
    };
  }

  return {
    message: String(error),
  };
}
