import { providerUrlForDisplay } from "../harness/provider-url.js";
import type { Logger } from "pino";

import type { HarnessSessionRuntime } from "../harness/session.js";
import type { HarnessModelConfig } from "../harness/types.js";
import type { ProjectMemoryConsolidator } from "../memory/consolidator.js";
import { getProjectMemoryContentLength } from "../memory/project-memory.js";
import { buildReviewPrompt } from "../prompts/prompt-builders.js";
import type {
  ReviewProvider,
  ReviewProviderConfig,
  ReviewProviderFactory,
  ReviewProviderRuntimeContext,
} from "./provider.js";
import type { ReviewContext, ReviewResult } from "./types.js";
import { reviewResultSchema } from "./types.js";

const MAX_INLINE_FALLBACK_DIFF_CHARS = 160_000;

interface HarnessReviewProviderOptions {
  logger: Logger;
  modelConfig: HarnessModelConfig;
  harnessRuntime: HarnessSessionRuntime;
  memoryConsolidator: ProjectMemoryConsolidator;
  maxPromptMemoryChars: number;
}

export class HarnessReviewProvider implements ReviewProvider {
  public get name(): string {
    return this.harnessRuntime.providerNameFor(this.modelConfig);
  }

  private readonly logger: Logger;
  private readonly modelConfig: HarnessModelConfig;
  private readonly harnessRuntime: HarnessSessionRuntime;
  private readonly memoryConsolidator: ProjectMemoryConsolidator;
  private readonly maxPromptMemoryChars: number;

  public constructor(options: HarnessReviewProviderOptions) {
    this.logger = options.logger;
    this.modelConfig = options.modelConfig;
    this.harnessRuntime = options.harnessRuntime;
    this.memoryConsolidator = options.memoryConsolidator;
    this.maxPromptMemoryChars = options.maxPromptMemoryChars;
  }

  public async review(
    context: ReviewContext,
    runtime: ReviewProviderRuntimeContext,
  ): Promise<ReviewResult> {
    const effectiveContext = await this.preparePromptContext(context, runtime);
    this.assertCompleteFallbackFits(effectiveContext);
    const prompt = buildReviewPrompt(effectiveContext, {
      maxPromptMemoryChars: this.maxPromptMemoryChars,
    });
    const response = await this.harnessRuntime.run({
      prompt,
      ...(runtime.attachments ? { attachments: runtime.attachments } : {}),
      modelConfig: this.modelConfig,
      model: this.modelConfig.reviewModel ?? undefined,
      ...(this.modelConfig.reviewReasoningEffort
        ? { reasoningEffort: this.modelConfig.reviewReasoningEffort }
        : {}),
      workingDirectory: effectiveContext.workspacePath,
      ...(effectiveContext.gitInspection
        ? {
            gitReadonly: {
              workspacePath: effectiveContext.workspacePath,
              ...effectiveContext.gitInspection,
            },
          }
        : {}),
      tenant: runtime.tenant,
      tools: [
        "glob",
        "rg",
        "view",
        ...(effectiveContext.gitInspection ? (["git_readonly"] as const) : []),
      ],
      subagents: ["context-analyst", "review-author"],
      agent: "review-author",
      logging: {
        interactionRunId: effectiveContext.logging?.interactionRunId ?? null,
        interactionJobId: effectiveContext.logging?.interactionJobId ?? null,
        tenantId: effectiveContext.logging?.tenantId ?? runtime.tenant.id,
        runDirectory: effectiveContext.logging?.runDirectory,
        pathSegments: ["reviewer"],
        sessionKind: "review",
        onMetrics: effectiveContext.logging?.onMetrics,
      },
      metadata: {
        codeReviewId: effectiveContext.codeReview.id,
        workspacePath: effectiveContext.workspacePath,
      },
      responseFormat: {
        schema: reviewResultSchema,
        looksLike: isReviewResultLike,
      },
    });
    if (!response.response?.content) {
      throw new Error("Harness review session returned no content");
    }
    if (!response.parsed) {
      throw new Error(
        response.parseError?.message ??
          "Harness review session returned invalid structured output",
      );
    }

    return reviewResultSchema.parse(
      this.normalizeOptionalReplyHandoff(response.parsed, effectiveContext),
    );
  }

  private assertCompleteFallbackFits(context: ReviewContext): void {
    if (context.gitInspection) {
      return;
    }

    const missingDiffPaths = context.changes
      .filter((change) => change.diff === undefined)
      .map((change) => change.newPath || change.oldPath);
    if (missingDiffPaths.length > 0) {
      throw new Error(
        `Read-only Git inspection is unavailable and the platform did not provide a complete diff for ${missingDiffPaths.length} changed file(s): ${missingDiffPaths.slice(0, 10).join(", ")}; retry after Git workspace preparation succeeds`,
      );
    }

    const inlineChars = context.changes.reduce(
      (total, change) =>
        total +
        change.oldPath.length +
        change.newPath.length +
        (change.diff?.length ?? 0),
      0,
    );
    if (inlineChars > MAX_INLINE_FALLBACK_DIFF_CHARS) {
      throw new Error(
        `Read-only Git inspection is unavailable and the complete platform diff (${inlineChars} characters) exceeds the ${MAX_INLINE_FALLBACK_DIFF_CHARS}-character fallback budget; retry after Git workspace preparation succeeds`,
      );
    }
  }

  private async preparePromptContext(
    context: ReviewContext,
    runtime: ReviewProviderRuntimeContext,
  ): Promise<ReviewContext> {
    if (
      !context.projectMemory.enabled ||
      getProjectMemoryContentLength(context.projectMemory.entries) <=
        this.maxPromptMemoryChars
    ) {
      return context;
    }

    const entries = await this.coalesceProjectMemorySafely(
      {
        entries: context.projectMemory.entries,
        maxChars: this.maxPromptMemoryChars,
        targetChars: Math.floor(this.maxPromptMemoryChars * 0.75),
        reason: "prompt-budget",
      },
      context,
      runtime,
    );

    return {
      ...context,
      projectMemory: {
        ...context.projectMemory,
        entries,
      },
    };
  }

  private async coalesceProjectMemorySafely(
    input: {
      entries: ReviewContext["projectMemory"]["entries"];
      maxChars: number;
      targetChars: number;
      reason: "prompt-budget" | "save-threshold";
    },
    context: ReviewContext,
    runtime: ReviewProviderRuntimeContext,
  ): Promise<ReviewContext["projectMemory"]["entries"]> {
    try {
      return await this.memoryConsolidator.coalesce({
        modelConfig: this.modelConfig,
        tenant: runtime.tenant,
        logging: {
          interactionRunId: context.logging?.interactionRunId ?? null,
          interactionJobId: context.logging?.interactionJobId ?? null,
          tenantId: context.logging?.tenantId ?? runtime.tenant.id,
          runDirectory: context.logging?.runDirectory,
          sessionKind: "review",
          onMetrics: context.logging?.onMetrics,
        },
        coalesceInput: input,
      });
    } catch (error) {
      this.logger.warn(
        {
          err: error,
          interactionRunId: context.logging?.interactionRunId ?? null,
          tenantId: context.logging?.tenantId ?? null,
          reason: input.reason,
        },
        "project memory coalescing failed; keeping existing memory entries",
      );
      return input.entries;
    }
  }

  private normalizeOptionalReplyHandoff(
    payload: unknown,
    context: ReviewContext,
  ): unknown {
    if (!isRecord(payload) || !isRecord(payload.replyHandoff)) {
      return payload;
    }

    const replyHandoff = { ...payload.replyHandoff };
    const summary =
      typeof replyHandoff.summary === "string"
        ? replyHandoff.summary.trim()
        : replyHandoff.summary;
    if (typeof summary === "string" && summary.length > 0) {
      replyHandoff.summary = summary;
      return {
        ...payload,
        replyHandoff,
      };
    }

    const synthesizedSummary = this.synthesizeReplyHandoffSummary(
      payload,
      replyHandoff.targets,
    );

    this.logger.warn(
      {
        interactionRunId: context.logging?.interactionRunId ?? null,
        tenantId: context.logging?.tenantId ?? null,
      },
      "reviewer emitted an empty reply handoff summary; synthesizing fallback summary",
    );
    return {
      ...payload,
      replyHandoff: {
        ...replyHandoff,
        summary: synthesizedSummary,
      },
    };
  }

  private synthesizeReplyHandoffSummary(
    payload: Record<string, unknown>,
    targets: unknown,
  ): string {
    if (!Array.isArray(targets)) {
      return this.synthesizeReplyHandoffSummaryFromOverview(payload);
    }

    for (const target of targets) {
      if (!isRecord(target) || typeof target.guidance !== "string") {
        continue;
      }

      const guidance = target.guidance.trim();
      if (guidance.length === 0) {
        continue;
      }

      return guidance.length <= 240 ? guidance : `${guidance.slice(0, 237)}...`;
    }

    return this.synthesizeReplyHandoffSummaryFromOverview(payload);
  }

  private synthesizeReplyHandoffSummaryFromOverview(
    payload: Record<string, unknown>,
  ): string {
    if (isRecord(payload.overview)) {
      const overallAssessment = normalizeNonEmptyString(
        payload.overview.overallAssessment,
      );
      if (overallAssessment) {
        return overallAssessment;
      }

      if (isRecord(payload.overview.mergeReadiness)) {
        const mergeReadinessSummary = normalizeNonEmptyString(
          payload.overview.mergeReadiness.summary,
        );
        if (mergeReadinessSummary) {
          return mergeReadinessSummary;
        }
      }

      const overviewSummary = normalizeNonEmptyString(payload.overview.summary);
      if (overviewSummary) {
        return overviewSummary;
      }
    }

    return "Review follow-up available.";
  }
}

interface HarnessReviewProviderFactoryOptions {
  logger: Logger;
  harnessRuntime: HarnessSessionRuntime;
  maxPromptMemoryChars: number;
}

export class HarnessReviewProviderFactory implements ReviewProviderFactory {
  private readonly logger: Logger;
  private readonly harnessRuntime: HarnessSessionRuntime;
  private readonly maxPromptMemoryChars: number;

  public constructor(options: HarnessReviewProviderFactoryOptions) {
    this.logger = options.logger;
    this.harnessRuntime = options.harnessRuntime;
    this.maxPromptMemoryChars = options.maxPromptMemoryChars;
  }

  public createProvider(config: ReviewProviderConfig): ReviewProvider {
    return new HarnessReviewProvider({
      logger: this.logger.child({
        modelProfileName: config.modelProfileName,
        selectionSource: config.selectionSource,
        reviewModel: config.reviewModel,
        textGenerationModel: config.textGenerationModel,
        hasAuthToken: Boolean(config.authToken),
        providerBaseUrl: providerUrlForDisplay(config.providerBaseUrl),
        providerType: config.providerType,
      }),
      modelConfig: config,
      harnessRuntime: this.harnessRuntime,
      memoryConsolidator: this.harnessRuntime.consolidator,
      maxPromptMemoryChars: this.maxPromptMemoryChars,
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isReviewResultLike(value: Record<string, unknown>): boolean {
  return "overview" in value || "findings" in value;
}

function normalizeNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}
