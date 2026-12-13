import { providerUrlRedactor, redactProviderError } from "./provider-url.js";
import { bounded, SETUP_TIMEOUT_MS, CLEANUP_TIMEOUT_MS } from "./deadlines.js";
import { join } from "node:path";

import type { Logger } from "pino";

import { ProjectMemoryConsolidator } from "../memory/consolidator.js";
import { ProjectMemoryService } from "../memory/service.js";
import { createId } from "../utils/ids.js";
import type { HarnessAdapter, HarnessSession } from "./adapter.js";
import {
  attachmentRequiresVision,
  prepareImageAttachmentsForModel,
} from "./image-input.js";
import {
  parseHarnessStructuredResponse,
  summarizeHarnessParseError,
} from "./response-format.js";
import { resolveHarnessSubagents, resolveHarnessTools } from "./registry.js";
import { requireHarness } from "./selection.js";
import { summarizeSessionMetrics } from "./run-metrics.js";
import { HarnessRunLog } from "./run-log.js";
import { loadRepositoryCustomizations } from "./repository-customizations.js";
import type {
  HarnessRunAttachment,
  HarnessRunParseError,
  HarnessRunResult,
  HarnessRunSpec,
} from "./types.js";

const STRUCTURED_OUTPUT_CORRECTION_LIMIT = 2;
export class HarnessStructuredOutputError extends Error {
  public readonly lastParseError: HarnessRunParseError;

  public constructor(lastParseError: HarnessRunParseError) {
    super(
      `Harness structured output remained invalid after ${STRUCTURED_OUTPUT_CORRECTION_LIMIT} correction attempts: ${lastParseError.message}`,
      { cause: lastParseError },
    );
    this.name = "HarnessStructuredOutputError";
    this.lastParseError = lastParseError;
  }
}

interface HarnessSessionRuntimeOptions {
  logger: Logger;
  runLogDir: string;
  timeoutMs: number;
  maxPromptMemoryChars: number;
  adapters: readonly HarnessAdapter[];
}

export class HarnessSessionRuntime {
  private readonly logger: Logger;
  private readonly runLogDir: string;
  private readonly timeoutMs: number;
  private readonly maxPromptMemoryChars: number;
  private readonly adapters: readonly HarnessAdapter[];
  private readonly memoryConsolidator: ProjectMemoryConsolidator;

  public constructor(options: HarnessSessionRuntimeOptions) {
    this.logger = options.logger;
    this.runLogDir = options.runLogDir;
    this.timeoutMs = options.timeoutMs;
    this.maxPromptMemoryChars = options.maxPromptMemoryChars;
    this.adapters = options.adapters;
    this.memoryConsolidator = new ProjectMemoryConsolidator({
      runSession: async (spec) => this.run(spec),
    });
  }

  public providerNameFor(config: HarnessRunSpec["modelConfig"]): string {
    return this.getAdapter(config).providerName;
  }

  private getAdapter(config: HarnessRunSpec["modelConfig"]): HarnessAdapter {
    return requireHarness(
      this.adapters,
      config.harness,
      config.modelProfileName,
    );
  }

  public async run<TParsed = unknown>(
    request: HarnessRunSpec<TParsed>,
  ): Promise<HarnessRunResult<TParsed>> {
    const adapter = this.getAdapter(request.modelConfig);
    const { nativeSubagents, repositoryTools } = adapter.capabilities;
    const roles = nativeSubagents
      ? []
      : resolveHarnessSubagents(request.subagents, request.tools);
    const spec = roles.length
      ? {
          ...request,
          prompt: [...roles.map((role) => role.prompt), request.prompt].join(
            "\n\n",
          ),
        }
      : request;
    const redact = providerUrlRedactor(spec.modelConfig.providerBaseUrl);
    const runLog = new HarnessRunLog({
      redact,
      harness: adapter.metricsName,
      logDir: resolveLogDir(this.runLogDir, adapter.logDirectoryName, spec),
      prompt: spec.prompt,
      model: spec.model,
      reasoningEffort: spec.reasoningEffort,
      logging: spec.logging,
      metadata: spec.metadata,
    });

    const memoryService = this.resolveMemoryService(spec);

    let caughtError: unknown = null;
    const { events } = runLog.metricsInput;
    let harnessSessionKey: string | null = null;

    try {
      const customizations = await loadRepositoryCustomizations(
        spec.workingDirectory,
      );
      const skillDirectories = customizations?.skillDirectories ?? [];
      const hasSkills =
        skillDirectories.length > 0 && repositoryTools.includes("skill");
      if (customizations) {
        runLog.setRepositoryCustomizations(customizations);
        this.logger.info(
          {
            instructionDirectories: customizations.instructionDirectories,
            skillDirectories: customizations.skillDirectories,
          },
          "Configured ReviewPhin repository customizations",
        );
      }
      const tools = resolveHarnessTools(
        hasSkills ? [...spec.tools, "skill"] : spec.tools,
        {
          repositoryTools,
          memoryService,
          gitReadonly: spec.gitReadonly,
        },
      );
      const session = await bounded(
        "setup",
        SETUP_TIMEOUT_MS,
        async (signal) => {
          const opened = await adapter.openSession({
            signal,
            spec: {
              modelConfig: spec.modelConfig,
              workingDirectory: spec.workingDirectory,
              model: spec.model,
              reasoningEffort: spec.reasoningEffort,
            },
            roles: nativeSubagents
              ? resolveHarnessSubagents(spec.subagents, tools.enabledToolIds)
              : [],
            agent: nativeSubagents ? spec.agent : undefined,
            ...tools,
            customizations: customizations ?? null,
            logger: this.logger,
            onEvent(event) {
              if (!signal.aborted) runLog.appendEvent(event);
            },
          });
          // Adapters may finish after cancellation, even if they ignore the signal.
          if (signal.aborted) await this.closeSession(opened, redact);
          return opened;
        },
      );
      harnessSessionKey = session.sessionKey;
      runLog.setSessionId(session.sessionKey);
      try {
        const preparedInput = await this.preparePromptInput(
          session,
          spec,
          adapter.displayName,
        );
        const timeoutMs = spec.timeoutMs ?? this.timeoutMs;
        const deadline = spec.overallTimeoutMs
          ? Date.now() + spec.overallTimeoutMs
          : null;
        const maximumAttempts = spec.responseFormat
          ? STRUCTURED_OUTPUT_CORRECTION_LIMIT + 1
          : 1;
        let prompt = preparedInput.prompt;

        for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
          const startedAt = Date.now();
          const deadlineAt = Math.min(
            startedAt + timeoutMs,
            deadline ?? Infinity,
          );
          if (startedAt >= deadlineAt)
            throw new Error("Harness session deadline exceeded");
          const eventStartIndex = events.length;
          const response = await bounded(
            "session",
            deadlineAt - startedAt,
            () =>
              session.send({
                prompt,
                deadlineAt,
                ...(attempt === 1 && preparedInput.attachments?.length
                  ? { attachments: preparedInput.attachments }
                  : {}),
              }),
          );
          runLog.setResponse(response);
          const structuredResponse = parseHarnessStructuredResponse(
            response?.content,
            spec.responseFormat,
          );

          if (!spec.responseFormat) {
            return {
              response,
              events,
            };
          }

          runLog.appendStructuredOutputAttempt({
            attempt,
            correctionAttempt: attempt - 1,
            durationMs: Date.now() - startedAt,
            response,
            parseError: structuredResponse.parseError,
            modelUsage:
              adapter.summarizeAttemptUsage?.(events.slice(eventStartIndex)) ??
              [],
          });

          if (structuredResponse.parsed !== undefined) {
            return {
              response,
              events,
              parsed: structuredResponse.parsed,
            };
          }

          const parseError = structuredResponse.parseError;
          if (!parseError) {
            throw new Error(
              "Harness structured output validation returned no result",
            );
          }
          if (attempt === maximumAttempts) {
            throw new HarnessStructuredOutputError(parseError);
          }

          prompt = buildStructuredOutputCorrectionPrompt(parseError, attempt);
        }

        throw new Error(
          "Harness structured output recovery ended unexpectedly",
        );
      } finally {
        await this.closeSession(session, redact);
      }
    } catch (error) {
      caughtError = redactProviderError(error, redact);
      runLog.setError(caughtError);
      throw caughtError;
    } finally {
      if (harnessSessionKey && spec.logging?.onMetrics) {
        try {
          await spec.logging.onMetrics(
            summarizeSessionMetrics(
              adapter,
              harnessSessionKey,
              runLog.metricsInput,
            ),
          );
        } catch (metricsError) {
          this.logger.warn(
            {
              err: metricsError,
              interactionRunId: spec.logging.interactionRunId,
              harnessSessionKey,
            },
            "failed to persist harness session metrics",
          );
        }
      }
      if (adapter.summarizeEvidence) {
        try {
          runLog.setEvidence(adapter.summarizeEvidence(events));
        } catch (err) {
          this.logger.warn({ err }, "Could not summarize harness evidence");
        }
      }
      const logPath = await flushRunLog(runLog, this.logger);
      if (caughtError) {
        this.logger.error(
          { err: caughtError, harnessLogPath: logPath },
          "harness session failed",
        );
      }
    }
  }

  private async closeSession(
    session: HarnessSession,
    redact: ReturnType<typeof providerUrlRedactor>,
  ) {
    try {
      await bounded("cleanup", CLEANUP_TIMEOUT_MS, (signal) =>
        session.close(signal),
      );
    } catch (err) {
      this.logger.warn(
        { err: redactProviderError(err, redact) },
        "Failed to close harness session",
      );
    }
  }

  public get consolidator(): ProjectMemoryConsolidator {
    return this.memoryConsolidator;
  }

  private async preparePromptInput(
    session: HarnessSession,
    spec: HarnessRunSpec,
    displayName: string,
  ): Promise<{
    prompt: string;
    attachments: HarnessRunSpec["attachments"];
  }> {
    if (!spec.attachments || spec.attachments.length === 0) {
      return {
        prompt: spec.prompt,
        attachments: spec.attachments,
      };
    }

    if (
      !spec.attachments.some((attachment) =>
        attachmentRequiresVision(attachment),
      )
    ) {
      return {
        prompt: spec.prompt,
        attachments: spec.attachments,
      };
    }

    const omittedImageAttachments = spec.attachments.filter((attachment) =>
      attachmentRequiresVision(attachment),
    );

    const vision = await bounded("vision discovery", SETUP_TIMEOUT_MS, () =>
      session.getVisionSupport(spec.model),
    );
    if (!vision) return { prompt: spec.prompt, attachments: spec.attachments };
    const selectedModelId = vision.model;
    if (!vision.supported) {
      return this.omitVisionAttachments(spec, omittedImageAttachments, {
        model: selectedModelId,
        promptReason: `The selected model "${selectedModelId}" does not support vision in ${vision.source}.`,
        logMessage: `selected model does not support vision in ${vision.source}; continuing without image attachments`,
      });
    }

    const visionLimits = vision.limits;
    if (!visionLimits) {
      return {
        prompt: spec.prompt,
        attachments: spec.attachments,
      };
    }

    const prepared = await prepareImageAttachmentsForModel(
      spec.attachments,
      visionLimits,
    );
    if (prepared.processed.length > 0) {
      this.logger.info(
        {
          interactionRunId: spec.logging?.interactionRunId ?? null,
          interactionJobId: spec.logging?.interactionJobId ?? null,
          tenantId: spec.logging?.tenantId ?? null,
          sessionKind: spec.logging?.sessionKind ?? null,
          model: selectedModelId,
          modelProfileName: spec.modelConfig.modelProfileName,
          attachments: prepared.processed,
        },
        `image attachments processed to fit ${displayName} model limits`,
      );
    }

    if (prepared.omitted.length > 0) {
      this.logger.warn(
        {
          interactionRunId: spec.logging?.interactionRunId ?? null,
          interactionJobId: spec.logging?.interactionJobId ?? null,
          tenantId: spec.logging?.tenantId ?? null,
          sessionKind: spec.logging?.sessionKind ?? null,
          model: selectedModelId,
          modelProfileName: spec.modelConfig.modelProfileName,
          attachmentCount: prepared.omitted.length,
        },
        `image attachments could not be prepared for ${displayName} model limits; continuing with partial image context`,
      );
      return {
        prompt: appendVisionUnavailableNote(spec.prompt, {
          model: selectedModelId,
          omittedImageAttachments: prepared.omitted,
          reason: `The selected model "${selectedModelId}" could not receive these images within its advertised vision limits.`,
        }),
        attachments:
          prepared.attachments.length > 0 ? prepared.attachments : undefined,
      };
    }

    return {
      prompt: spec.prompt,
      attachments: prepared.attachments,
    };
  }

  private resolveMemoryService(
    spec: HarnessRunSpec,
  ): ProjectMemoryService | null {
    if (
      !spec.tenant?.memoryEnabled ||
      !spec.tools.includes("add_memory_entry")
    ) {
      return null;
    }

    return new ProjectMemoryService({
      logger: this.logger.child({
        interactionRunId: spec.logging?.interactionRunId ?? null,
        interactionJobId: spec.logging?.interactionJobId ?? null,
        tenantId: spec.logging?.tenantId ?? spec.tenant.id,
        component: "project-memory-service",
      }),
      backend: spec.tenant.projectMemoryBackend,
      consolidator: this.memoryConsolidator,
      modelConfig: spec.modelConfig,
      tenant: spec.tenant,
      logging: spec.logging,
      maxPromptMemoryChars: this.maxPromptMemoryChars,
    });
  }

  private omitVisionAttachments(
    spec: HarnessRunSpec,
    omittedImageAttachments: HarnessRunAttachment[],
    input: {
      model: string | null;
      promptReason: string;
      logMessage: string;
    },
  ): {
    prompt: string;
    attachments: HarnessRunSpec["attachments"];
  } {
    this.logger.warn(
      {
        interactionRunId: spec.logging?.interactionRunId ?? null,
        interactionJobId: spec.logging?.interactionJobId ?? null,
        tenantId: spec.logging?.tenantId ?? null,
        sessionKind: spec.logging?.sessionKind ?? null,
        model: input.model,
        modelProfileName: spec.modelConfig.modelProfileName,
        attachmentCount: spec.attachments?.length ?? 0,
      },
      input.logMessage,
    );

    const textOnlyAttachments = spec.attachments?.filter(
      (attachment) => !attachmentRequiresVision(attachment),
    );
    return {
      prompt: appendVisionUnavailableNote(spec.prompt, {
        model: input.model,
        omittedImageAttachments,
        reason: input.promptReason,
      }),
      attachments:
        textOnlyAttachments && textOnlyAttachments.length > 0
          ? textOnlyAttachments
          : undefined,
    };
  }
}

function buildStructuredOutputCorrectionPrompt(
  parseError: HarnessRunParseError,
  correctionAttempt: number,
): string {
  const summary = summarizeHarnessParseError(parseError);
  const failureDetails =
    summary.issues.length > 0
      ? [summary.message, ...summary.issues.map((issue) => `- ${issue}`)]
      : [summary.message];

  return [
    `Structured output correction ${correctionAttempt} of ${STRUCTURED_OUTPUT_CORRECTION_LIMIT}.`,
    "Your previous response did not satisfy the requested JSON object shape.",
    ...failureDetails,
    "Return only one corrected JSON object. Do not include Markdown fences, commentary, or the invalid response.",
  ].join("\n");
}

function resolveLogDir(
  baseLogDir: string,
  directory: string,
  spec: HarnessRunSpec,
): string {
  const pathSegments =
    spec.logging?.pathSegments && spec.logging.pathSegments.length > 0
      ? spec.logging.pathSegments
      : [createId("session")];
  return join(
    spec.logging?.runDirectory ?? baseLogDir,
    directory,
    ...pathSegments,
  );
}

async function flushRunLog(
  runLog: HarnessRunLog,
  logger: Logger,
): Promise<string | null> {
  try {
    return await runLog.flush();
  } catch (error) {
    logger.warn(
      { err: error, harnessLogPath: runLog.path },
      "failed to write harness run log",
    );
    return null;
  }
}

function appendVisionUnavailableNote(
  prompt: string,
  input: {
    model: string | null;
    omittedImageAttachments: HarnessRunAttachment[];
    reason: string;
  },
): string {
  const imageLabels = input.omittedImageAttachments
    .map((attachment) => describeAttachmentForPrompt(attachment))
    .filter(
      (value, index, values) =>
        value.length > 0 && values.indexOf(value) === index,
    );

  const describedImages =
    imageLabels.length > 0 ? imageLabels.join(", ") : "image attachments";

  return [
    prompt,
    "",
    "Runtime note:",
    `${input.reason} These image attachments were not sent to you: ${describedImages}. Do not claim to have inspected the images. If the user is asking about them, explain that image input is unavailable for this model and answer from the available text context only.`,
  ].join("\n");
}

function describeAttachmentForPrompt(attachment: HarnessRunAttachment): string {
  if (attachment.type === "blob") {
    return attachment.displayName ?? attachment.mimeType;
  }

  if (attachment.type === "file") {
    return attachment.displayName ?? attachment.path;
  }

  return attachment.type;
}
