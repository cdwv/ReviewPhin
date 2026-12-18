import {
  onTestFinished,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { z } from "zod";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";

const { createSessionMock, listModelsMock, startMock, stopMock } = vi.hoisted(
  () => ({
    createSessionMock: vi.fn(),
    listModelsMock: vi.fn(),
    startMock: vi.fn(),
    stopMock: vi.fn(),
  }),
);

vi.mock("@github/copilot-sdk", () => ({
  CopilotClient: vi.fn(function CopilotClientMock() {
    return {
      createSession: createSessionMock,
      listModels: listModelsMock,
      start: startMock,
      stop: stopMock,
    };
  }),
  defineTool: (name: string, definition: object) => ({
    name,
    ...definition,
  }),
}));

import { CopilotClient } from "@github/copilot-sdk";
import type { SessionEvent } from "@github/copilot-sdk";
import {
  providerUrlRedactor,
  redactProviderError,
} from "../src/harness/provider-url.js";
import type { HarnessRunLogRecord } from "../src/harness/run-log.js";
import { createCodexHarness } from "../src/harness/codex/codex-harness.js";
import { CopilotHarness } from "../src/harness/copilot/copilot-harness.js";
import {
  HarnessSessionRuntime,
  HarnessStructuredOutputError,
} from "../src/harness/session.js";
import type {
  HarnessModelConfig,
  HarnessTenantContext,
} from "../src/harness/types.js";
import { tmpPath } from "./test-paths.js";

describe("HarnessSessionRuntime", () => {
  it.each([0, 25000])(
    "exposes no routing tools and shares the response budget across repairs after %i ms of setup",
    async (startupMs) => {
      let time = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => time);
      try {
        startMock.mockImplementation(async () => {
          time += startupMs;
        });
        const session = createSession({
          responses: [
            { content: "invalid JSON" },
            { content: '{"items":["fixed"]}' },
          ],
        });
        const send = session.sendAndWait.getMockImplementation()!;
        session.sendAndWait.mockImplementation(async () => {
          const result = await send();
          time += 15000;
          return result;
        });
        createSessionMock.mockResolvedValue(session);
        const runtime = new HarnessSessionRuntime({
          adapters: [new CopilotHarness()],
          logger: createLogger(),
          runLogDir: tmpPath(),
          timeoutMs: 60000,
          maxPromptMemoryChars: 5000,
        });
        const result = await runtime.run({
          prompt: "Classify",
          modelConfig: createModelConfig(),
          model: "router",
          tools: [],
          subagents: [],
          overallTimeoutMs: 20000,
          responseFormat: { schema: z.object({ items: z.array(z.string()) }) },
        });
        expect(result.parsed).toEqual({ items: ["fixed"] });
        expect(session.sendAndWait).toHaveBeenNthCalledWith(
          1,
          expect.any(Object),
          20000,
        );
        expect(session.sendAndWait).toHaveBeenNthCalledWith(
          2,
          expect.any(Object),
          5000,
        );
        expect(createSessionMock).toHaveBeenCalledWith(
          expect.objectContaining({
            availableTools: [],
            tools: [],
            customAgents: [],
            enableConfigDiscovery: false,
          }),
        );
        expect(session.disconnect).toHaveBeenCalled();
        expect(stopMock).toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
    },
  );
  it.each([false, true])(
    "adds repository customizations without replacing discovery (custom provider: %s)",
    async (customProvider) => {
      const root = await mkdtemp(
        join(tmpdir(), "reviewphin-session-customizations-"),
      );
      try {
        await mkdir(join(root, ".reviewphin/skills/review"), {
          recursive: true,
        });
        await writeFile(join(root, ".reviewphin/AGENTS.md"), "Flipperly yours");
        await writeFile(
          join(root, ".reviewphin/rules.instructions.md"),
          "Review rules",
        );
        await writeFile(
          join(root, ".reviewphin/skills/review/SKILL.md"),
          "Review skill",
        );
        createSessionMock.mockResolvedValue(createSession());
        const runtime = new HarnessSessionRuntime({
          adapters: [new CopilotHarness()],
          logger: createLogger(),
          runLogDir: join(root, "logs"),
          timeoutMs: 1000,
          maxPromptMemoryChars: 5000,
        });
        await runtime.run({
          prompt: "Review this.",
          modelConfig: {
            ...createModelConfig(),
            ...(customProvider
              ? {
                  providerBaseUrl: "http://llm.internal/v1",
                  providerType: "openai" as const,
                }
              : {}),
          },
          workingDirectory: root,
          tools: ["glob", "rg", "view"],
          subagents: ["context-analyst", "review-author"],
          agent: "review-author",
        });
        const options = createSessionMock.mock.calls[0]![0];
        expect(options.workingDirectory).toBe(root);
        expect(options.systemMessage).toEqual({
          mode: "append",
          content: expect.stringContaining("Flipperly yours"),
        });
        expect(options.instructionDirectories).toEqual([
          join(root, ".reviewphin"),
        ]);
        expect(options.skillDirectories).toEqual([
          join(root, ".reviewphin/skills"),
        ]);
        expect(options.enableSkills).toBe(true);
        expect(options.enableConfigDiscovery).toBe(
          customProvider ? false : undefined,
        );
        expect(options.availableTools).toEqual(["glob", "rg", "view", "skill"]);
        for (const agent of options.customAgents)
          expect(agent.tools).toEqual(["glob", "rg", "view", "skill"]);
        expect(options).not.toHaveProperty("pluginDirectories");
        expect(options).not.toHaveProperty("skipCustomInstructions");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
  beforeEach(() => {
    // Keep exact SDK timeout assertions independent of the wall clock.
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    createSessionMock.mockReset();
    listModelsMock.mockReset();
    startMock.mockReset();
    stopMock.mockReset();
    vi.mocked(CopilotClient).mockClear();
  });
  afterEach(() => vi.restoreAllMocks());

  it("registers typed tools and subagents through the session allowlist", async () => {
    const load = vi.fn(async () => ({
      enabled: true,
      page: null,
      entries: [],
    }));
    const saveEntries = vi.fn(async () => ({
      enabled: true,
      page: null,
      entries: [{ text: "Remember this." }],
    }));
    const session = createSession();
    const send = session.sendAndWait.getMockImplementation()!;
    const entry = {
      memory: "Remember this.",
      rationale: "Durable policy",
      supersedes: [],
    };
    session.sendAndWait.mockImplementation(async () => {
      await createSessionMock.mock.calls[0]![0].tools[0].handler(entry);
      return send();
    });
    createSessionMock.mockResolvedValue(session);
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);

    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger: createLogger(),
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    await runtime.run({
      prompt: "Review this.",
      modelConfig: createModelConfig(),
      model: "gpt-5.4",
      workingDirectory: tmpPath("workspace"),
      tenant: createTenant({
        projectMemoryBackend: {
          getCapability: vi.fn(async () => ({
            implemented: true as const,
            available: true as const,
          })),
          load,
          saveEntries,
        },
      }),
      tools: ["glob", "rg", "view", "add_memory_entry"],
      subagents: ["context-analyst", "review-author"],
      agent: "review-author",
    });

    const sessionOptions = createSessionMock.mock.calls[0]?.[0];
    expect(sessionOptions.workingDirectory).toBe(tmpPath("workspace"));
    expect(sessionOptions.availableTools).toEqual([
      "glob",
      "rg",
      "view",
      "add_memory_entry",
    ]);
    expect(sessionOptions.customAgents[0].tools).toEqual([
      "glob",
      "rg",
      "view",
    ]);
    expect(sessionOptions.customAgents[1].tools).toEqual([
      "glob",
      "rg",
      "view",
    ]);

    await expect(sessionOptions.tools[0].handler(entry)).rejects.toMatchObject({
      name: "AbortError",
    });

    expect(load).toHaveBeenCalledOnce();
    expect(saveEntries).toHaveBeenCalledWith([{ text: "Remember this." }], {
      baseEntries: [],
    });
    expect(listModelsMock).not.toHaveBeenCalled();
  });

  it("registers git_readonly only when a prepared capability is supplied", async () => {
    createSessionMock.mockResolvedValue(createSession());
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);
    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger: createLogger(),
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    await runtime.run({
      prompt: "Review this.",
      modelConfig: createModelConfig(),
      workingDirectory: tmpPath("workspace"),
      gitReadonly: {
        workspacePath: tmpPath("workspace"),
        baseRef: "refs/reviewphin/base",
        headRef: "refs/reviewphin/head",
        emptyGitConfigPath: tmpPath("empty-git-config"),
      },
      tools: ["glob", "rg", "view", "git_readonly"],
      subagents: ["context-analyst", "review-author"],
      agent: "review-author",
    });

    const sessionOptions = createSessionMock.mock.calls[0]?.[0];
    expect(sessionOptions.availableTools).toEqual([
      "glob",
      "rg",
      "view",
      "git_readonly",
    ]);
    expect(sessionOptions.tools).toEqual([
      expect.objectContaining({ name: "git_readonly" }),
    ]);
    expect(sessionOptions.customAgents[0].tools).toEqual([
      "glob",
      "rg",
      "view",
      "git_readonly",
    ]);
    expect(sessionOptions.customAgents[1].tools).toEqual([
      "glob",
      "rg",
      "view",
      "git_readonly",
    ]);
  });

  it("passes explicit provider config into session creation when configured", async () => {
    createSessionMock.mockResolvedValue(createSession());
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);

    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger: createLogger(),
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    await runtime.run({
      prompt: "Review this.",
      modelConfig: {
        ...createModelConfig(),
        providerBaseUrl: "http://llm.internal/v1",
        providerType: "openai",
      },
      model: "custom-review",
      tools: ["glob", "rg", "view"],
      subagents: [],
    });

    const sessionOptions = createSessionMock.mock.calls[0]?.[0];
    expect(sessionOptions.provider).toEqual({
      wireApi: "responses",
      baseUrl: "http://llm.internal/v1",
      type: "openai",
    });
    expect(sessionOptions.enableConfigDiscovery).toBe(false);
    expect(sessionOptions).not.toHaveProperty("workingDirectory");
  });

  it("keeps provider credentials out of native auth and writes the existing Copilot review path", async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), "reviewphin-provider-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const usage = createUsageEvent("event_1");
    const modelMetrics = {
      fixture: { requests: { count: 1, cost: 2 }, totalNanoAiu: 123 },
    };
    const shutdown = {
      type: "session.shutdown",
      data: { modelMetrics, agentMetrics: { main: { modelMetrics } } },
    } as unknown as SessionEvent;
    createSessionMock.mockResolvedValue(
      createSession({ events: [usage, shutdown] }),
    );
    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger: createLogger(),
      runLogDir: root,
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });
    const result = await runtime.run({
      prompt: "Review this.",
      modelConfig: {
        ...createModelConfig(),
        providerBaseUrl: "https://llm.example.com/v1",
        providerType: "openai",
        wireApi: "completions",
        authToken: "provider-key",
      },
      tools: [],
      subagents: [],
      logging: {
        interactionRunId: "run_1",
        interactionJobId: null,
        tenantId: null,
        runDirectory: join(root, "run_1"),
        pathSegments: ["reviewer"],
      },
    });
    expect(CopilotClient).toHaveBeenCalledWith({});
    expect(createSessionMock.mock.calls[0]?.[0].provider).toEqual({
      baseUrl: "https://llm.example.com/v1",
      type: "openai",
      wireApi: "completions",
      apiKey: "provider-key",
    });
    const raw = await readFile(
      join(root, "run_1", "copilot", "reviewer", "session.json"),
      "utf8",
    );
    expect(raw).not.toContain("provider-key");
    expect(raw).not.toContain('"cost":');
    expect(modelMetrics.fixture.requests.cost).toBe(2);
    expect(JSON.parse(raw)).toMatchObject({
      harness: "github.copilot-sdk",
      events: [
        {
          type: "assistant.usage",
          data: { inputTokens: 100, outputTokens: 20 },
        },
        {
          type: "session.shutdown",
          data: {
            modelMetrics: {
              fixture: { requests: { count: 1 }, totalNanoAiu: 123 },
            },
          },
        },
      ],
      response: result.response,
    });
  });

  it("redacts verbatim legacy URLs even when the query contains raw delimiters", () => {
    for (const route of [
      '"private-value"',
      "one private-value",
      "<private-value>",
    ]) {
      const url = "https://llm.example.com/v1?route=" + route;
      const redact = providerUrlRedactor(url);
      expect(redact?.("Endpoint " + url + " failed")).toBe(
        "Endpoint [redacted] failed",
      );
      expect(
        redactProviderError(new Error("Cannot connect to " + url), redact),
      ).toMatchObject({
        message: "Cannot connect to [redacted]",
      });
    }
  });

  it("passes the exact endpoint to Copilot and redacts SDK diagnostics and session events", async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), "reviewphin-url-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const base = "https://llm.example.com/v1";
    const url =
      base + "?api-version=2025-01-01&route=%22private-value%20%3Ctest%3E%22";
    const logger = createLogger();
    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger,
      runLogDir: root,
      timeoutMs: 1000,
      maxPromptMemoryChars: 5000,
    });
    const spec = {
      prompt: "Review this.",
      modelConfig: {
        ...createModelConfig(),
        providerBaseUrl: url,
        harnessOptions: { "base-url": url },
      },
      tools: [],
      subagents: [],
      logging: {
        interactionRunId: "run_1",
        interactionJobId: null,
        tenantId: null,
        runDirectory: root,
        pathSegments: ["reviewer"],
      },
    };
    const event = {
      type: "session.info",
      data: {
        message: "Endpoint " + url,
        other: "https://other.example/?keep=yes",
        request: base + "/responses?route=%22private-value%20%3Ctest%3E%22",
        path: "https://llm.example.com/team's/v1?route=private-value",
        query: base + "?route=team'private-value",
      },
    } as unknown as SessionEvent;
    createSessionMock.mockResolvedValueOnce(createSession({ events: [event] }));
    await runtime.run(spec);
    expect(createSessionMock.mock.calls[0]?.[0].provider.baseUrl).toBe(url);
    const log = () =>
      readFile(join(root, "copilot", "reviewer", "session.json"), "utf8");
    expect(await log()).toContain("Endpoint " + base);
    expect(await log()).toContain("https://llm.example.com/team's/v1");
    expect(await log()).toContain("https://other.example/?keep=yes");
    expect(await log()).not.toContain("private-value");
    createSessionMock.mockRejectedValueOnce(
      new Error("Cannot connect to " + url),
    );
    await expect(runtime.run(spec)).rejects.toThrow(
      new Error("Cannot connect to " + base),
    );
    expect(await log()).not.toContain("private-value");
    createSessionMock.mockRejectedValueOnce(
      new Error(
        "Cannot connect to https://llm.example.com/team's/v1?route=team'private-value",
      ),
    );
    await expect(runtime.run(spec)).rejects.toThrow(
      /^Cannot connect to https:\/\/llm\.example\.com\/team's\/v1$/,
    );
    expect(await log()).not.toContain("private-value");
  });

  it("passes a single Azure api-version through the SDK option without discarding other parameters", async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), "reviewphin-azure-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const base = "https://example.openai.azure.com";
    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger: createLogger(),
      runLogDir: root,
      timeoutMs: 1000,
      maxPromptMemoryChars: 5000,
    });
    for (const extra of ["", "&route=other"]) {
      const url = base + "?api-version=2025-01-01" + extra;
      createSessionMock.mockResolvedValueOnce(createSession());
      await runtime.run({
        prompt: "Review this.",
        modelConfig: {
          ...createModelConfig(),
          providerBaseUrl: url,
          providerType: "azure",
        },
        tools: [],
        subagents: [],
      });
      expect(createSessionMock.mock.calls.at(-1)?.[0].provider).toEqual({
        type: "azure",
        wireApi: "responses",
        baseUrl: extra ? url : base,
        ...(extra ? {} : { azure: { apiVersion: "2025-01-01" } }),
      });
    }
  });

  it("omits reasoningEffort from createSession when no effort is requested", async () => {
    createSessionMock.mockResolvedValue(createSession());
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);

    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger: createLogger(),
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    await runtime.run({
      prompt: "Review this.",
      modelConfig: createModelConfig(),
      model: "gpt-5.6",
      tools: ["glob", "rg", "view"],
      subagents: [],
    });

    const sessionOptions = createSessionMock.mock.calls[0]?.[0];
    expect(
      Object.prototype.hasOwnProperty.call(sessionOptions, "reasoningEffort"),
    ).toBe(false);
  });

  it("passes an explicit reasoningEffort through to createSession unchanged", async () => {
    createSessionMock.mockResolvedValue(createSession());
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);

    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger: createLogger(),
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    await runtime.run({
      prompt: "Review this.",
      modelConfig: createModelConfig(),
      model: "gpt-5.6",
      reasoningEffort: "xhigh",
      tools: ["glob", "rg", "view"],
      subagents: [],
    });

    const sessionOptions = createSessionMock.mock.calls[0]?.[0];
    expect(sessionOptions.reasoningEffort).toBe("xhigh");
  });

  it("does not swallow SDK errors surfaced by createSession", async () => {
    const sdkError = new Error(
      'model "gpt-5.6" does not support reasoning effort "xhigh"',
    );
    createSessionMock.mockRejectedValue(sdkError);
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);

    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger: createLogger(),
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    await expect(
      runtime.run({
        prompt: "Review this.",
        modelConfig: createModelConfig(),
        model: "gpt-5.6",
        reasoningEffort: "xhigh",
        tools: ["glob", "rg", "view"],
        subagents: [],
      }),
    ).rejects.toThrow('does not support reasoning effort "xhigh"');
    expect(stopMock).toHaveBeenCalledOnce();
  });

  it("emits best-effort in-memory metrics on success and session failure", async () => {
    const onSuccess = vi.fn(async () => {});
    createSessionMock.mockResolvedValueOnce(
      createSession({
        events: [
          {
            type: "assistant.usage",
            data: { cost: 1, copilotUsage: { totalNanoAiu: 25 } },
          } as SessionEvent,
        ],
      }),
    );
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);
    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger: createLogger(),
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    await runtime.run({
      prompt: "Review this.",
      modelConfig: createModelConfig(),
      model: "gpt-5.4",
      tools: [],
      subagents: [],
      logging: {
        interactionRunId: "run_1",
        interactionJobId: "job_1",
        tenantId: "tenant_1",
        sessionKind: "review",
        onMetrics: onSuccess,
      },
    });
    expect(onSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        harness: "github.copilot-sdk",
        harnessSessionKey: "session_1",
        sessionType: "review",
        metrics: expect.objectContaining({
          usageUnit: "github.copilot.nano-ai-unit",
          usageByModel: [{ model: "gpt-5.4", amount: 25 }],
        }),
      }),
    );

    const onFailure = vi.fn(async () => {});
    const failedSession = createSession();
    failedSession.sendAndWait.mockRejectedValueOnce(
      new Error("session failed"),
    );
    createSessionMock.mockResolvedValueOnce(failedSession);
    await expect(
      runtime.run({
        prompt: "Review this.",
        modelConfig: createModelConfig(),
        tools: [],
        subagents: [],
        logging: {
          interactionRunId: "run_1",
          interactionJobId: "job_1",
          tenantId: "tenant_1",
          sessionKind: "reply",
          onMetrics: onFailure,
        },
      }),
    ).rejects.toThrow("session failed");
    expect(onFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        harnessSessionKey: "session_1",
        sessionType: "reply",
      }),
    );
  });

  it("treats BYOK zero cost as unavailable usage", async () => {
    const onMetrics = vi.fn(async () => {});
    createSessionMock.mockResolvedValueOnce(
      createSession({
        events: [
          {
            type: "assistant.usage",
            data: { model: "custom-model", cost: 0 },
          } as SessionEvent,
        ],
      }),
    );
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);
    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger: createLogger(),
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    await runtime.run({
      prompt: "Review this.",
      modelConfig: {
        ...createModelConfig(),
        providerBaseUrl: "http://llm.internal/v1",
        providerType: "openai",
      },
      model: "custom-model",
      tools: [],
      subagents: [],
      logging: {
        interactionRunId: "run_byok",
        interactionJobId: "job_byok",
        tenantId: "tenant_1",
        sessionKind: "review",
        onMetrics,
      },
    });

    expect(onMetrics).toHaveBeenCalledWith(
      expect.objectContaining({
        metrics: expect.objectContaining({
          usageUnit: null,
          usageAmount: null,
          usageByModel: [],
        }),
      }),
    );
  });

  it("passes a native auth token only when no custom provider is configured", async () => {
    createSessionMock.mockResolvedValue(createSession());
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);

    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger: createLogger(),
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    await runtime.run({
      prompt: "Review this.",
      modelConfig: {
        ...createModelConfig(),
        authToken: "github-token",
      },
      model: "gpt-5.4",
      tools: ["glob", "rg", "view"],
      subagents: [],
    });

    expect(CopilotClient).toHaveBeenCalledWith({
      gitHubToken: "github-token",
    });
  });

  it("returns the bottom-most matching parsed payload when a response format is provided", async () => {
    const session = createSession({
      responseContent: [
        "Here is the first draft.",
        JSON.stringify({
          items: ["stale"],
        }),
        JSON.stringify({
          items: ["fresh"],
        }),
      ].join("\n\n"),
    });
    createSessionMock.mockResolvedValue(session);
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);

    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger: createLogger(),
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    const result = await runtime.run({
      prompt: "Return a structured list.",
      modelConfig: createModelConfig(),
      tools: ["glob", "rg", "view"],
      subagents: [],
      responseFormat: {
        schema: z.object({
          items: z.array(z.string()),
        }),
      },
    });

    expect(result.parsed).toEqual({
      items: ["fresh"],
    });
    expect(result.parseError).toBeUndefined();
    expect(session.sendAndWait).toHaveBeenCalledOnce();
  });

  it("corrects malformed JSON in the same session and counts correction usage", async () => {
    const session = createSession({
      responses: [
        {
          content: '{"items":["almost"]',
          events: [createUsageEvent("usage_1")],
        },
        {
          content: JSON.stringify({ items: ["fixed"] }),
          events: [createUsageEvent("usage_2")],
        },
      ],
    });
    createSessionMock.mockResolvedValue(session);
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);
    const onMetrics = vi.fn(async () => {});

    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger: createLogger(),
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    const result = await runtime.run({
      prompt: "Return a structured list.",
      modelConfig: createModelConfig(),
      tools: ["glob", "rg", "view"],
      subagents: [],
      responseFormat: {
        schema: z.object({
          items: z.array(z.string()),
        }),
      },
      logging: {
        interactionRunId: null,
        interactionJobId: null,
        tenantId: null,
        sessionKind: "review",
        onMetrics,
      },
    });

    expect(result.parsed).toEqual({ items: ["fixed"] });
    expect(session.sendAndWait).toHaveBeenCalledTimes(2);
    expect(session.sendAndWait).toHaveBeenNthCalledWith(
      2,
      {
        prompt: expect.stringContaining("Structured output correction 1 of 2."),
      },
      1_000,
    );
    expect(
      (
        session.sendAndWait.mock.calls as unknown as Array<
          [{ prompt: string }, number]
        >
      )[1]?.[0].prompt,
    ).toContain("invalid JSON");
    expect(onMetrics).toHaveBeenCalledWith(
      expect.objectContaining({
        metrics: expect.objectContaining({ assistantCalls: 2 }),
      }),
    );
  });

  it("gives concise schema guidance and returns the first valid correction", async () => {
    const invalidContent = JSON.stringify({
      note: "not the expected payload",
    });
    const session = createSession({
      responses: [
        { content: invalidContent },
        { content: JSON.stringify({ items: ["fixed"] }) },
      ],
    });
    createSessionMock.mockResolvedValue(session);
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);

    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger: createLogger(),
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    const result = await runtime.run({
      prompt: "Return a structured list.",
      modelConfig: createModelConfig(),
      tools: ["glob", "rg", "view"],
      subagents: [],
      responseFormat: {
        schema: z.object({
          items: z.array(z.string()),
        }),
      },
    });

    const sendCalls = session.sendAndWait.mock.calls as unknown as Array<
      [{ prompt: string }, number]
    >;
    const correctionPrompt = sendCalls[1]?.[0].prompt;
    expect(result.parsed).toEqual({ items: ["fixed"] });
    expect(correctionPrompt).toContain("items:");
    expect(correctionPrompt).toContain("Return only one corrected JSON object");
    expect(correctionPrompt).not.toContain(invalidContent);
  });

  it("throws one stable error after two invalid corrections", async () => {
    const session = createSession({
      responses: [
        { content: "not json" },
        { content: '{"still":"wrong"}' },
        { content: '{"also":"wrong"}' },
      ],
    });
    createSessionMock.mockResolvedValue(session);
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);

    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger: createLogger(),
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    const run = runtime.run({
      prompt: "Return a structured list.",
      modelConfig: createModelConfig(),
      tools: [],
      subagents: [],
      responseFormat: {
        schema: z.object({ items: z.array(z.string()) }),
      },
    });

    await expect(run).rejects.toBeInstanceOf(HarnessStructuredOutputError);
    await expect(run).rejects.toEqual(
      expect.objectContaining({
        name: "HarnessStructuredOutputError",
        message:
          "Harness structured output remained invalid after 2 correction attempts: Harness response contained JSON objects, but none matched the expected schema",
        lastParseError: expect.objectContaining({
          reason: "schema-mismatch",
          zodIssues: expect.any(Array),
        }),
      }),
    );
    expect(session.sendAndWait).toHaveBeenCalledTimes(3);
    expect(session.disconnect).toHaveBeenCalledOnce();
  });

  it("does not correct unstructured responses", async () => {
    const session = createSession({ responseContent: "not json" });
    createSessionMock.mockResolvedValue(session);
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);

    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger: createLogger(),
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    const result = await runtime.run({
      prompt: "Reply in prose.",
      modelConfig: createModelConfig(),
      tools: [],
      subagents: [],
    });

    expect(result.response?.content).toBe("not json");
    expect(session.sendAndWait).toHaveBeenCalledOnce();
  });

  function contractRuntime(root: string) {
    return new HarnessSessionRuntime({
      adapters: [
        new CopilotHarness(),
        createCodexHarness({
          command: process.execPath,
          args: [resolve("test/fixtures/codex-app-server.mjs")],
          home: root,
        }),
      ],
      logger: createLogger(),
      runLogDir: root,
      timeoutMs: 5000,
      maxPromptMemoryChars: 5000,
    });
  }
  it.each(["copilot", "codex"])(
    "omits unsupported images and explains the omission for %s",
    async (harness) => {
      const root = await mkdtemp(join(tmpdir(), "reviewphin-vision-"));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      const session = createSession();
      createSessionMock.mockResolvedValue(session);
      listModelsMock.mockResolvedValue([
        {
          id: "text-only",
          capabilities: { supports: { vision: false }, limits: {} },
        },
      ]);
      const result = await contractRuntime(root).run({
        modelConfig: { ...createFallbackModelConfig(), harness },
        model: "text-only",
        prompt: "attachments",
        tools: [],
        subagents: [],
        attachments: [
          {
            type: "blob",
            mimeType: "image/png",
            data: "AQID",
            displayName: "diagram.png",
          },
        ],
      });
      const sent =
        harness === "copilot"
          ? JSON.stringify(session.sendAndWait.mock.calls[0])
          : result.response?.content;
      expect(sent).toContain("does not support vision");
      expect(sent).toContain("diagram.png");
      expect(sent).not.toContain("AQID");
    },
  );
  it.each(["copilot", "codex"])(
    "offers exactly the requested workspace tool once for %s",
    async (harness) => {
      const root = await mkdtemp(join(tmpdir(), "reviewphin-tools-"));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      createSessionMock.mockResolvedValue(createSession());
      const result = await contractRuntime(root).run({
        modelConfig: { ...createFallbackModelConfig(), harness },
        workingDirectory: root,
        prompt: "tools",
        tools: ["view", "view"],
        subagents: [],
      });
      if (harness === "copilot")
        expect(createSessionMock).toHaveBeenCalledWith(
          expect.objectContaining({ availableTools: ["view"], tools: [] }),
        );
      else expect(result.response?.content).toBe(JSON.stringify(["view"]));
    },
  );
  it.each(["copilot", "codex"])(
    "applies the same correction and accounting contract for %s",
    async (harness) => {
      const root = await mkdtemp(join(tmpdir(), "reviewphin-contract-"));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      createSessionMock.mockResolvedValue(
        createSession({
          responses: [
            { content: "broken", events: [createUsageEvent("first")] },
            { content: '{"answer":42}', events: [createUsageEvent("second")] },
          ],
        }),
      );
      const runtime = contractRuntime(root);
      const onMetrics = vi.fn().mockResolvedValue(undefined);
      const result = await runtime.run({
        modelConfig: { ...createFallbackModelConfig(), harness },
        model: "fixture",
        prompt: "invalid",
        tools: [],
        subagents: [],
        logging: {
          interactionRunId: "run",
          interactionJobId: null,
          tenantId: null,
          pathSegments: ["review"],
          onMetrics,
        },
        responseFormat: { schema: z.object({ answer: z.number() }) },
      });
      expect(result.parsed).toEqual({ answer: 42 });
      expect(onMetrics).toHaveBeenCalledOnce();
      const record = JSON.parse(
        await readFile(join(root, harness, "review", "session.json"), "utf8"),
      ) as HarnessRunLogRecord;
      expect(record.structuredOutputAttempts).toHaveLength(2);
      const usage = record.structuredOutputAttempts.flatMap(
        (a) => a.modelUsage,
      );
      expect(usage).toHaveLength(2);
      expect(onMetrics).toHaveBeenCalledWith(
        expect.objectContaining({
          harness: record.harness,
          metrics: expect.objectContaining({
            inputTokens: usage.reduce(
              (sum, u) => sum + (u.inputTokens ?? 0),
              0,
            ),
          }),
        }),
      );
    },
  );
  it("passes blob attachments through to the Copilot session", async () => {
    const session = createSession();
    createSessionMock.mockResolvedValue(session);
    listModelsMock.mockResolvedValue([
      {
        id: "gpt-5.4",
        name: "GPT-5.4",
        capabilities: {
          supports: {
            vision: true,
            reasoningEffort: true,
          },
          limits: {
            max_context_window_tokens: 1_000_000,
            vision: {
              supported_media_types: ["image/png"],
              max_prompt_images: 10,
              max_prompt_image_size: 10_000_000,
            },
          },
        },
      },
    ]);
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);

    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger: createLogger(),
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    await runtime.run({
      prompt: "Review this screenshot.",
      attachments: [
        {
          type: "blob",
          data: "AQID",
          mimeType: "image/png",
          displayName: "trigger-comment-55-diagram.png",
        },
      ],
      modelConfig: createModelConfig(),
      model: "gpt-5.4",
      tools: ["glob", "rg", "view"],
      subagents: [],
    });

    expect(session.sendAndWait).toHaveBeenCalledWith(
      {
        prompt: "Review this screenshot.",
        attachments: [
          {
            type: "blob",
            data: "AQID",
            mimeType: "image/png",
            displayName: "trigger-comment-55-diagram.png",
          },
        ],
      },
      1_000,
    );
  });

  it("skips image attachments when the selected model does not support vision", async () => {
    const session = createSession();
    createSessionMock.mockResolvedValue(session);
    listModelsMock.mockResolvedValue([
      {
        id: "gpt-5.4-mini",
        name: "GPT-5.4 mini",
        capabilities: {
          supports: {
            vision: false,
            reasoningEffort: false,
          },
          limits: {
            max_context_window_tokens: 128_000,
          },
        },
      },
    ]);
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);

    const logger = createLogger();
    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger,
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    await runtime.run({
      prompt: "Review this screenshot.",
      attachments: [
        {
          type: "blob",
          data: "AQID",
          mimeType: "image/png",
          displayName: "trigger-comment-55-diagram.png",
        },
      ],
      modelConfig: createModelConfig(),
      model: "gpt-5.4-mini",
      tools: ["glob", "rg", "view"],
      subagents: [],
      logging: {
        interactionRunId: "run_vision",
        interactionJobId: "job_vision",
        tenantId: "tenant_1",
        sessionKind: "reply",
      },
    });

    expect(session.sendAndWait).toHaveBeenCalledWith(
      {
        prompt: [
          "Review this screenshot.",
          "",
          "Runtime note:",
          'The selected model "gpt-5.4-mini" does not support vision in Copilot SDK. These image attachments were not sent to you: trigger-comment-55-diagram.png. Do not claim to have inspected the images. If the user is asking about them, explain that image input is unavailable for this model and answer from the available text context only.',
        ].join("\n"),
      },
      1_000,
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        interactionRunId: "run_vision",
        interactionJobId: "job_vision",
        tenantId: "tenant_1",
        sessionKind: "reply",
        model: "gpt-5.4-mini",
      }),
      "selected model does not support vision in Copilot SDK; continuing without image attachments",
    );
  });

  it("reports image blobs that cannot be processed within model limits", async () => {
    const session = createSession();
    createSessionMock.mockResolvedValue(session);
    listModelsMock.mockResolvedValue([
      {
        id: "gpt-5.4",
        name: "GPT-5.4",
        capabilities: {
          supports: {
            vision: true,
            reasoningEffort: true,
          },
          limits: {
            max_context_window_tokens: 1_000_000,
            vision: {
              supported_media_types: ["image/png"],
              max_prompt_images: 10,
              max_prompt_image_size: 8,
            },
          },
        },
      },
    ]);
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);

    const logger = createLogger();
    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger,
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    await runtime.run({
      prompt: "Review this screenshot.",
      attachments: [
        {
          type: "blob",
          data: Buffer.alloc(32, 1).toString("base64"),
          mimeType: "image/png",
          displayName: "broken.png",
        },
      ],
      modelConfig: createModelConfig(),
      model: "gpt-5.4",
      tools: ["glob", "rg", "view"],
      subagents: [],
      logging: {
        interactionRunId: "run_image_limit",
        interactionJobId: "job_image_limit",
        tenantId: "tenant_1",
        sessionKind: "reply",
      },
    });

    expect(session.sendAndWait).toHaveBeenCalledWith(
      {
        prompt: [
          "Review this screenshot.",
          "",
          "Runtime note:",
          'The selected model "gpt-5.4" could not receive these images within its advertised vision limits. These image attachments were not sent to you: broken.png. Do not claim to have inspected the images. If the user is asking about them, explain that image input is unavailable for this model and answer from the available text context only.',
        ].join("\n"),
      },
      1_000,
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gpt-5.4",
        attachmentCount: 1,
      }),
      "image attachments could not be prepared for Copilot model limits; continuing with partial image context",
    );
  });

  it("skips image attachments for fallback sessions when the resolved model does not support vision", async () => {
    const session = createSession({ currentModelId: "gpt-5.4-mini" });
    createSessionMock.mockResolvedValue(session);
    listModelsMock.mockResolvedValue([
      {
        id: "gpt-5.4-mini",
        name: "GPT-5.4 mini",
        capabilities: {
          supports: {
            vision: false,
            reasoningEffort: false,
          },
          limits: {
            max_context_window_tokens: 128_000,
          },
        },
      },
    ]);
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);

    const logger = createLogger();
    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger,
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    await runtime.run({
      prompt: "Review this screenshot.",
      attachments: [
        {
          type: "blob",
          data: "AQID",
          mimeType: "image/png",
          displayName: "trigger-comment-55-diagram.png",
        },
      ],
      modelConfig: createFallbackModelConfig(),
      tools: ["glob", "rg", "view"],
      subagents: [],
      logging: {
        interactionRunId: "run_fallback_vision",
        interactionJobId: "job_fallback_vision",
        tenantId: "tenant_1",
        sessionKind: "reply",
      },
    });

    expect(session.rpc.model.getCurrent).toHaveBeenCalledOnce();
    expect(session.sendAndWait).toHaveBeenCalledWith(
      {
        prompt: [
          "Review this screenshot.",
          "",
          "Runtime note:",
          'The selected model "gpt-5.4-mini" does not support vision in Copilot SDK. These image attachments were not sent to you: trigger-comment-55-diagram.png. Do not claim to have inspected the images. If the user is asking about them, explain that image input is unavailable for this model and answer from the available text context only.',
        ].join("\n"),
      },
      1_000,
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        interactionRunId: "run_fallback_vision",
        interactionJobId: "job_fallback_vision",
        tenantId: "tenant_1",
        sessionKind: "reply",
        model: "gpt-5.4-mini",
        modelProfileName: null,
      }),
      "selected model does not support vision in Copilot SDK; continuing without image attachments",
    );
  });

  it("keeps image attachments for fallback sessions when the resolved model cannot be verified", async () => {
    const session = createSession();
    createSessionMock.mockResolvedValue(session);
    listModelsMock.mockRejectedValue(new Error("models unavailable"));
    startMock.mockResolvedValue(undefined);
    stopMock.mockResolvedValue(undefined);

    const logger = createLogger();
    const runtime = new HarnessSessionRuntime({
      adapters: [new CopilotHarness()],
      logger,
      runLogDir: tmpPath(),
      timeoutMs: 1_000,
      maxPromptMemoryChars: 5_000,
    });

    await runtime.run({
      prompt: "Review this screenshot.",
      attachments: [
        {
          type: "blob",
          data: "AQID",
          mimeType: "image/png",
          displayName: "trigger-comment-55-diagram.png",
        },
      ],
      modelConfig: createFallbackModelConfig(),
      tools: ["glob", "rg", "view"],
      subagents: [],
      logging: {
        interactionRunId: "run_fallback_unverified",
        interactionJobId: "job_fallback_unverified",
        tenantId: "tenant_1",
        sessionKind: "reply",
      },
    });

    expect(session.rpc.model.getCurrent).toHaveBeenCalledOnce();
    expect(session.sendAndWait).toHaveBeenCalledWith(
      {
        prompt: "Review this screenshot.",
        attachments: [
          {
            type: "blob",
            data: "AQID",
            mimeType: "image/png",
            displayName: "trigger-comment-55-diagram.png",
          },
        ],
      },
      1_000,
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

function createSession(input?: {
  currentModelId?: string;
  responseContent?: string;
  events?: SessionEvent[];
  responses?: Array<{
    content: string;
    events?: SessionEvent[];
  }>;
}) {
  let eventHandler: ((event: SessionEvent) => void) | undefined;
  let responseIndex = 0;
  return {
    sessionId: "session_1",
    rpc: {
      model: {
        getCurrent: vi.fn(async () => ({
          modelId: input?.currentModelId,
        })),
      },
    },
    on: vi.fn((handler: (event: SessionEvent) => void) => {
      eventHandler = handler;
      return () => {};
    }),
    sendAndWait: vi.fn(async () => {
      const configuredResponse = input?.responses?.[responseIndex];
      responseIndex += 1;
      for (const event of configuredResponse?.events ?? input?.events ?? []) {
        eventHandler?.(event);
      }
      return {
        data: {
          content:
            configuredResponse?.content ??
            input?.responseContent ??
            JSON.stringify({
              overview: {
                summary: "Looks good",
                overallSeverity: "low",
              },
              findings: [],
              priorDispositions: [],
            }),
          messageId: `message_${responseIndex}`,
          requestId: `request_${responseIndex}`,
        },
      };
    }),
    disconnect: vi.fn(async () => {}),
  };
}

function createUsageEvent(id: string): SessionEvent {
  return {
    id,
    parentId: null,
    timestamp: new Date().toISOString(),
    type: "assistant.usage",
    ephemeral: true,
    data: {
      model: "gpt-5.4",
      inputTokens: 100,
      outputTokens: 20,
      duration: 100,
      cost: 1,
    },
  };
}

function createLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => createLogger()),
  } as any;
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

function createFallbackModelConfig(): HarnessModelConfig {
  return {
    modelProfileName: null,
    harness: "copilot",
    harnessSource: "default",
    selectionSource: "fallback",
    reviewModel: null,
    textGenerationModel: null,
    reviewReasoningEffort: null,
    textGenerationReasoningEffort: null,
    authToken: null,
    wireApi: null,
    providerBaseUrl: null,
    providerType: null,
  };
}

function createTenant(
  overrides: Partial<HarnessTenantContext> = {},
): HarnessTenantContext {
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
    ...overrides,
  };
}
