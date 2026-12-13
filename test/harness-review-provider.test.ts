import { rm } from "node:fs/promises";
import { join } from "node:path";
import pino from "pino";
import { setupHarness } from "./helpers/harness.js";
import { openSqliteTestStorage } from "./helpers/storage.js";
import { createGitLabTenantInput } from "./helpers/gitlab-tenant.js";
import { resolveReviewProviderConfig } from "../src/review/model-profiles.js";
import { collectMetrics } from "../src/metrics.js";
import { toStoredSessionMetrics } from "../src/harness/run-metrics.js";
import { copilotDefinition } from "../src/harness/copilot/definition.js";
import { describe, expect, it, vi } from "vitest";

import type {
  HarnessModelConfig,
  HarnessTenantContext,
} from "../src/harness/types.js";
import {
  HarnessReviewProvider,
  HarnessReviewProviderFactory,
} from "../src/review/harness-review-provider.js";
import type { ReviewContext } from "../src/review/types.js";
import { repoPath, tmpPath } from "./test-paths.js";

describe("HarnessReviewProvider", () => {
  it("keeps existing memory entries when prompt-budget coalescing fails", async () => {
    const provider = new HarnessReviewProvider({
      logger: createLogger(),
      modelConfig: createModelConfig(),
      harnessRuntime: {
        run: vi.fn(),
      } as never,
      memoryConsolidator: {
        coalesce: vi.fn(async () => {
          throw new Error("boom");
        }),
      } as never,
      maxPromptMemoryChars: 5_000,
    });

    const mergedEntries = [
      { text: "Team policy is to keep dolphin jokes tasteful and occasional." },
    ];

    const result = await (provider as any).coalesceProjectMemorySafely(
      {
        entries: mergedEntries,
        maxChars: 5_000,
        targetChars: 3_750,
        reason: "prompt-budget",
      },
      {
        logging: {
          interactionRunId: "run_1",
          tenantId: "tenant_1",
        },
        workspacePath: repoPath(),
      },
      {
        tenant: createTenantRuntimeContext(),
      },
    );

    expect(result).toEqual(mergedEntries);
  });

  it("runs a pinned single-agent harness and replays its own stored identity and units", async ({
    onTestFinished,
  }) => {
    const { root, adapter, runtime, send, readLog } = await setupHarness();
    const storage = await openSqliteTestStorage(join(root, "review.sqlite"));
    onTestFinished(async () => {
      await storage.close();
      await rm(root, { recursive: true, force: true });
    });
    const catalog = {
      defaultHarness: "copilot",
      adapters: [copilotDefinition, adapter],
    };
    await storage.upsertModelProfile(
      {
        name: "other",
        harness: adapter.id,
        harnessOptions: { region: "east", temperature: 0.2 },
      },
      catalog,
    );
    const tenant = await storage.upsertTenant(
      createGitLabTenantInput({ modelProfileName: "other" }),
    );
    const context = createReviewContext();
    const config = await resolveReviewProviderConfig({
      storage,
      tenant,
      catalog,
      codeReview: context.codeReview,
    });
    const provider = new HarnessReviewProviderFactory({
      logger: pino({ level: "silent" }),
      harnessRuntime: runtime,
      maxPromptMemoryChars: 5000,
    }).createProvider(config);
    const { job } = await storage.createOrGetInteractionJob({
      tenantId: tenant.id,
      dedupeKey: "fixture",
      codeReviewId: 7,
      commentId: 55,
      triggerJson: "{}",
      headSha: "abc123",
      payloadJson: "{}",
    });
    const run = await storage.createInteractionRun({
      interactionJobId: job.id,
      tenantId: tenant.id,
      provider: provider.name,
      model: config.reviewModel,
      modelProfileName: config.modelProfileName,
      providerBaseUrl: null,
      providerType: null,
      textGenerationModel: null,
    });
    expect(await storage.stores.interactionRuns.get(run.id)).toMatchObject({
      provider: "fixture-provider",
      modelProfileName: "other",
    });
    const open = vi.spyOn(adapter, "openSession");
    send.mockResolvedValueOnce({
      messageId: "answer",
      requestId: null,
      content: JSON.stringify({
        overview: createCompleteOverview(),
        findings: [],
        priorDispositions: [],
      }),
    });
    await provider.review(
      {
        ...context,
        workspacePath: root,
        logging: {
          interactionRunId: run.id,
          interactionJobId: job.id,
          tenantId: tenant.id,
          runDirectory: root,
          onMetrics: async (envelope) => {
            await storage.upsertInteractionRunMetrics(
              toStoredSessionMetrics(envelope, {
                interactionRunId: run.id,
                triggerKind: null,
                promptMode: "review",
                promptContextChangedFiles: 0,
                promptContextPriorDiscussions: 0,
                promptContextComments: 0,
              }),
            );
          },
        },
      },
      { tenant: createTenantRuntimeContext() },
    );
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        spec: expect.objectContaining({
          modelConfig: expect.objectContaining({
            harnessOptions: { region: "east", temperature: 0.2 },
          }),
        }),
        enabledToolIds: ["view"],
        roles: [],
        agent: undefined,
      }),
    );
    const log = await readLog();
    expect(log.prompt).toContain("# Context Analyst");
    expect(log.prompt).toContain("# Review Author");
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: log.prompt }),
    );
    expect(
      await storage.stores.interactionRunMetrics.find({
        interactionRunId: { eq: run.id },
      }),
    ).toMatchObject({
      harness: "test.fixture",
      harnessSessionKey: "fixture-1",
      usageUnit: "fixture.point",
      usageAmount: 7,
    });
    expect(
      await collectMetrics(storage, {
        adapters: [adapter],
        runLogDirectory: root,
        dryRun: false,
      }),
    ).toMatchObject({
      files: 1,
      unchanged: 1,
      updated: 0,
      imported: 0,
    });
  });

  it("routes reviewer runs through the shared harness runtime", async () => {
    const run = vi.fn(async () => ({
      response: {
        content: JSON.stringify({
          overview: createCompleteOverview(),
          findings: [],
          priorDispositions: [],
        }),
      },
      parsed: {
        overview: createCompleteOverview(),
        findings: [],
        priorDispositions: [],
      },
      events: [],
    }));

    const provider = new HarnessReviewProvider({
      logger: createLogger(),
      modelConfig: createModelConfig(),
      harnessRuntime: {
        run,
      } as never,
      memoryConsolidator: {
        coalesce: vi.fn(async (input) => input.coalesceInput.entries),
      } as never,
      maxPromptMemoryChars: 5_000,
    });
    const tenantRuntime = createTenantRuntimeContext();

    const result = await provider.review(createReviewContext(), {
      attachments: [
        {
          type: "blob",
          data: "AQID",
          mimeType: "image/png",
          displayName: "trigger-comment-55-diagram.png",
        },
      ],
      tenant: tenantRuntime,
    });

    expect(result.overview.summary).toBe("Looks good");
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: [
          {
            type: "blob",
            data: "AQID",
            mimeType: "image/png",
            displayName: "trigger-comment-55-diagram.png",
          },
        ],
        model: "gpt-5.4",
        tenant: tenantRuntime,
        tools: ["glob", "rg", "view"],
        subagents: ["context-analyst", "review-author"],
        agent: "review-author",
        responseFormat: expect.objectContaining({
          schema: expect.anything(),
          looksLike: expect.any(Function),
        }),
      }),
    );
  });

  it("rejects incomplete current model responses", async () => {
    const run = vi.fn(async () => ({
      response: { content: "{}" },
      parsed: {
        overview: {
          summary: "Looks good",
          overallSeverity: "low",
        },
        findings: [],
      },
      events: [],
    }));
    const provider = new HarnessReviewProvider({
      logger: createLogger(),
      modelConfig: createModelConfig(),
      harnessRuntime: { run } as never,
      memoryConsolidator: {
        coalesce: vi.fn(async (input) => input.coalesceInput.entries),
      } as never,
      maxPromptMemoryChars: 5_000,
    });

    await expect(
      provider.review(createReviewContext(), {
        tenant: createTenantRuntimeContext(),
      }),
    ).rejects.toThrow(/overallAssessment/);
  });

  it("enables git_readonly only for Git-ready reviewer sessions", async () => {
    const run = vi.fn(async () => ({
      response: {
        content: JSON.stringify({
          overview: createCompleteOverview(),
          findings: [],
          priorDispositions: [],
        }),
      },
      parsed: {
        overview: createCompleteOverview(),
        findings: [],
        priorDispositions: [],
      },
      events: [],
    }));
    const provider = new HarnessReviewProvider({
      logger: createLogger(),
      modelConfig: createModelConfig(),
      harnessRuntime: { run } as never,
      memoryConsolidator: {
        coalesce: vi.fn(async (input) => input.coalesceInput.entries),
      } as never,
      maxPromptMemoryChars: 5_000,
    });
    const context = createReviewContext();
    context.gitInspection = {
      baseRef: "refs/reviewphin/base",
      headRef: "refs/reviewphin/head",
      emptyGitConfigPath: tmpPath("empty-git-config"),
    };

    await provider.review(context, {
      tenant: createTenantRuntimeContext(),
    });

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: ["glob", "rg", "view", "git_readonly"],
        gitReadonly: {
          workspacePath: repoPath(),
          baseRef: "refs/reviewphin/base",
          headRef: "refs/reviewphin/head",
          emptyGitConfigPath: tmpPath("empty-git-config"),
        },
      }),
    );
  });

  it("fails clearly when a complete non-Git fallback exceeds its prompt budget", async () => {
    const run = vi.fn();
    const provider = new HarnessReviewProvider({
      logger: createLogger(),
      modelConfig: createModelConfig(),
      harnessRuntime: { run } as never,
      memoryConsolidator: {
        coalesce: vi.fn(async (input) => input.coalesceInput.entries),
      } as never,
      maxPromptMemoryChars: 5_000,
    });
    const context = createReviewContext();
    context.changes = [
      {
        oldPath: "src/large.ts",
        newPath: "src/large.ts",
        diff: "x".repeat(160_001),
        newFile: false,
        renamedFile: false,
        deletedFile: false,
      },
    ];

    await expect(
      provider.review(context, { tenant: createTenantRuntimeContext() }),
    ).rejects.toThrow("complete platform diff");
    expect(run).not.toHaveBeenCalled();
  });

  it("fails clearly when a non-Git fallback is missing a platform patch", async () => {
    const run = vi.fn();
    const provider = new HarnessReviewProvider({
      logger: createLogger(),
      modelConfig: createModelConfig(),
      harnessRuntime: { run } as never,
      memoryConsolidator: {
        coalesce: vi.fn(async (input) => input.coalesceInput.entries),
      } as never,
      maxPromptMemoryChars: 5_000,
    });
    const context = createReviewContext();
    context.changes = [
      {
        oldPath: "public/image.png",
        newPath: "public/image.png",
        newFile: false,
        renamedFile: false,
        deletedFile: false,
      },
    ];

    await expect(
      provider.review(context, { tenant: createTenantRuntimeContext() }),
    ).rejects.toThrow("did not provide a complete diff");
    expect(run).not.toHaveBeenCalled();
  });

  it("passes the review reasoning effort and never the text-generation effort", async () => {
    const run = vi.fn(async () => ({
      response: {
        content: JSON.stringify({
          overview: createCompleteOverview(),
          findings: [],
          priorDispositions: [],
        }),
      },
      parsed: {
        overview: createCompleteOverview(),
        findings: [],
        priorDispositions: [],
      },
      events: [],
    }));

    const provider = new HarnessReviewProvider({
      logger: createLogger(),
      modelConfig: {
        ...createModelConfig(),
        reviewReasoningEffort: "high",
        textGenerationReasoningEffort: "low",
      },
      harnessRuntime: { run } as never,
      memoryConsolidator: {
        coalesce: vi.fn(async (input) => input.coalesceInput.entries),
      } as never,
      maxPromptMemoryChars: 5_000,
    });

    await provider.review(createReviewContext(), {
      tenant: createTenantRuntimeContext(),
    });

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ reasoningEffort: "high" }),
    );
  });

  it("omits reasoningEffort from the review run spec when the review effort is null", async () => {
    const run = vi.fn(async () => ({
      response: {
        content: JSON.stringify({
          overview: createCompleteOverview(),
          findings: [],
          priorDispositions: [],
        }),
      },
      parsed: {
        overview: createCompleteOverview(),
        findings: [],
        priorDispositions: [],
      },
      events: [],
    }));

    const provider = new HarnessReviewProvider({
      logger: createLogger(),
      modelConfig: {
        ...createModelConfig(),
        reviewReasoningEffort: null,
        textGenerationReasoningEffort: "low",
      },
      harnessRuntime: { run } as never,
      memoryConsolidator: {
        coalesce: vi.fn(async (input) => input.coalesceInput.entries),
      } as never,
      maxPromptMemoryChars: 5_000,
    });

    await provider.review(createReviewContext(), {
      tenant: createTenantRuntimeContext(),
    });

    const spec = (run.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(spec, "reasoningEffort")).toBe(
      false,
    );
  });

  it("synthesizes a reply handoff summary when the model returns it blank", async () => {
    const run = vi.fn(async () => ({
      response: {
        content: JSON.stringify({
          overview: createCompleteOverview(),
          findings: [],
          priorDispositions: [
            {
              discussionId: "thread_1",
              action: "resolve",
              resolution: "dismissed",
            },
          ],
          replyHandoff: {
            summary: "   ",
            targets: [
              {
                kind: "discussion-reply",
                commentId: 55,
                discussionId: "disc_1",
                guidance:
                  "The concern is not applicable because the value is validated before this path runs.",
              },
            ],
          },
        }),
      },
      parsed: {
        overview: createCompleteOverview(),
        findings: [],
        priorDispositions: [
          {
            discussionId: "thread_1",
            action: "resolve",
            resolution: "dismissed",
          },
        ],
        replyHandoff: {
          summary: "   ",
          targets: [
            {
              kind: "discussion-reply",
              commentId: 55,
              discussionId: "disc_1",
              guidance:
                "The concern is not applicable because the value is validated before this path runs.",
            },
          ],
        },
      },
      events: [],
    }));

    const provider = new HarnessReviewProvider({
      logger: createLogger(),
      modelConfig: createModelConfig(),
      harnessRuntime: {
        run,
      } as never,
      memoryConsolidator: {
        coalesce: vi.fn(async (input) => input.coalesceInput.entries),
      } as never,
      maxPromptMemoryChars: 5_000,
    });

    const result = await provider.review(createReviewContext(), {
      attachments: [
        {
          type: "blob",
          data: "AQID",
          mimeType: "image/png",
          displayName: "trigger-comment-55-diagram.png",
        },
      ],
      tenant: createTenantRuntimeContext(),
    });

    expect(result.priorDispositions).toEqual([
      {
        discussionId: "thread_1",
        action: "resolve",
        resolution: "dismissed",
      },
    ]);
    expect(result.replyHandoff).toEqual({
      summary:
        "The concern is not applicable because the value is validated before this path runs.",
      targets: [
        {
          kind: "discussion-reply",
          commentId: 55,
          discussionId: "disc_1",
          guidance:
            "The concern is not applicable because the value is validated before this path runs.",
        },
      ],
    });
  });

  it("falls back to the review overview when a blank handoff has no target guidance", async () => {
    const run = vi.fn(async () => ({
      response: {
        content: JSON.stringify({
          overview: {
            summary: "The rerun found no remaining blocking issues.",
            overallSeverity: "low",
            overallAssessment:
              "Everything needed for merge readiness is now addressed.",
            mergeReadiness: {
              status: "ready",
              confidence: "high",
              summary:
                "Everything needed for merge readiness is now addressed.",
            },
          },
          findings: [],
          priorDispositions: [
            {
              discussionId: "thread_1",
              action: "resolve",
              resolution: "resolved",
            },
          ],
          replyHandoff: {
            summary: "   ",
            targets: [
              {
                kind: "discussion-reply",
                commentId: 55,
                discussionId: "disc_1",
                guidance: "   ",
              },
            ],
          },
        }),
      },
      parsed: {
        overview: {
          summary: "The rerun found no remaining blocking issues.",
          overallSeverity: "low",
          overallAssessment:
            "Everything needed for merge readiness is now addressed.",
          mergeReadiness: {
            status: "ready",
            confidence: "high",
            summary: "Everything needed for merge readiness is now addressed.",
          },
        },
        findings: [],
        priorDispositions: [
          {
            discussionId: "thread_1",
            action: "resolve",
            resolution: "resolved",
          },
        ],
        replyHandoff: {
          summary: "   ",
          targets: [
            {
              kind: "discussion-reply",
              commentId: 55,
              discussionId: "disc_1",
              guidance: "   ",
            },
          ],
        },
      },
      events: [],
    }));

    const provider = new HarnessReviewProvider({
      logger: createLogger(),
      modelConfig: createModelConfig(),
      harnessRuntime: {
        run,
      } as never,
      memoryConsolidator: {
        coalesce: vi.fn(async (input) => input.coalesceInput.entries),
      } as never,
      maxPromptMemoryChars: 5_000,
    });

    const result = await provider.review(createReviewContext(), {
      tenant: createTenantRuntimeContext(),
    });

    expect(result.replyHandoff).toEqual({
      summary: "Everything needed for merge readiness is now addressed.",
      targets: [
        {
          kind: "discussion-reply",
          commentId: 55,
          discussionId: "disc_1",
          guidance: "   ",
        },
      ],
    });
  });
});

function createLogger() {
  return {
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => createLogger()),
  } as never;
}

function createModelConfig(): HarnessModelConfig {
  return {
    modelProfileName: "default",
    harness: "copilot",
    harnessSource: "default",
    selectionSource: "default",
    reviewModel: "gpt-5.4",
    textGenerationModel: "gpt-5.4-mini",
    reviewReasoningEffort: null,
    textGenerationReasoningEffort: null,
    authToken: null,
    wireApi: null,
    providerBaseUrl: null,
    providerType: null,
  };
}

function createTenantRuntimeContext(): HarnessTenantContext {
  return {
    id: "tenant_1",
    memoryEnabled: true,
    projectMemoryBackend: {
      getCapability: vi.fn(async () => ({
        implemented: true as const,
        available: true as const,
      })),
      load: vi.fn(async () => ({
        enabled: true,
        page: null,
        entries: [],
      })),
      saveEntries: vi.fn(async (entries) => ({
        enabled: true,
        page: null,
        entries,
      })),
    },
  };
}

function createReviewContext(): ReviewContext {
  return {
    attachments: [
      {
        sourceKind: "trigger-comment",
        commentId: 55,
        displayName: "trigger-comment-55-diagram.png",
        contentType: "image/png",
      },
    ],
    attachmentIssues: [],
    workspacePath: repoPath(),
    codeReview: {
      id: 7,
      title: "Add prompt memory context",
      description: "Description",
      webUrl: "https://gitlab.example.com/group/project/-/merge_requests/7",
      sourceBranch: "feature",
      targetBranch: "main",
      authorUsername: "developer",
    },
    changes: [],
    comments: [],
    discussions: [],
    projectMemory: {
      enabled: true,
      page: {
        title: "Reviewphin memory",
        slug: "Reviewphin-memory",
        format: "markdown",
        content: "",
      },
      entries: [],
    },
    trigger: {
      kind: "summary-follow-up",
      commentId: 55,
      authorUsername: "developer",
      body: "Please commit this to memory.",
      instruction: "Please commit this to memory.",
      targetDiscussionId: null,
      targetPlatformDiscussionId: null,
      targetDiscussionTitle: null,
      responseTarget: {
        kind: "summary-discussion-reply",
        locationType: "summary-discussion",
        triggerKind: "summary-follow-up",
        commentId: 55,
        discussionId: "disc_summary",
        authorUsername: "developer",
        body: "Please commit this to memory.",
        instruction: "Please commit this to memory.",
      },
    },
    priorDiscussions: [],
    scope: {
      mode: "incremental-rereview",
      scopeSummary: "Summary comment requested another review pass.",
      widenScopeHints: [],
      allChangedFiles: [],
      omittedChangedFiles: [],
      targetDiscussion: null,
      previousReview: null,
      priorFindings: [],
      deltaSincePreviousReview: null,
    },
    logging: {
      interactionRunId: "run_1",
      interactionJobId: "job_1",
      tenantId: "tenant_1",
      runDirectory: tmpPath(),
    },
  };
}

function createCompleteOverview() {
  return {
    summary: "Looks good",
    overallSeverity: "low" as const,
    overallAssessment: "No issues were found.",
    mergeReadiness: {
      status: "ready" as const,
      confidence: "high" as const,
      summary: "The change is ready to merge.",
    },
  };
}
