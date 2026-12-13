import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { HarnessAdapter, HarnessSession } from "../src/harness/adapter.js";
import type { HarnessRunLogRecord } from "../src/harness/run-log.js";
import { summarizeHarnessSession } from "../src/harness/run-metrics.js";
import { HarnessSessionRuntime } from "../src/harness/session.js";
import type { HarnessRunSpec } from "../src/harness/types.js";

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "reviewphin-adapter-"));
  const send = vi.fn<HarnessSession["send"]>();
  const close = vi.fn(async () => {});
  const onMetrics = vi.fn(async () => {});
  const adapter: HarnessAdapter = {
    id: "fake",
    displayName: "Fake",
    catalogSource: "test",
    logDirectoryName: "fixture",
    metricsName: "test.fixture",
    capabilities: {
      nativeSubagents: false,
      providerBaseUrl: false,
      providerTypes: [],
      wireApis: [],
    },
    listModels: async () => [],
    async openSession({ onEvent }) {
      onEvent({ type: "fixture.started", payload: { count: 7 } });
      return {
        sessionKey: "fixture-1",
        getVisionSupport: async () => null,
        send,
        close,
      };
    },
    summarizeMetrics: ({ prompt, events }) => ({
      promptChars: prompt.length,
      assistantCalls: events.length,
      assistantTurns: 0,
      toolExecutions: 0,
      viewToolCalls: 0,
      globToolCalls: 0,
      inputTokens: 7,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      apiDurationMs: 0,
      usageUnit: null,
      usageAmount: null,
      usageByModel: [],
      repeatedViewReads: 0,
      repeatedViewPaths: [],
    }),
  };
  const runtime = new HarnessSessionRuntime({
    adapters: [adapter],
    logger: pino({ level: "silent" }),
    runLogDir: root,
    timeoutMs: 1000,
    maxPromptMemoryChars: 5000,
  });
  const spec: HarnessRunSpec = {
    prompt: "Review",
    attachments: [{ type: "file", path: "README.md" }],
    modelConfig: {
      modelProfileName: null,
      harness: "fake",
      harnessSource: "default",
      selectionSource: "fallback",
      reviewModel: null,
      textGenerationModel: null,
      reviewReasoningEffort: null,
      textGenerationReasoningEffort: null,
      authToken: null,
      providerBaseUrl: null,
      providerType: null,
      wireApi: null,
    },
    tools: [],
    subagents: [],
    logging: {
      interactionRunId: "run-1",
      interactionJobId: null,
      tenantId: null,
      pathSegments: ["reviewer"],
      sessionKind: "review",
      onMetrics,
    },
    overallTimeoutMs: 1500,
    responseFormat: { schema: z.object({ valid: z.boolean() }) },
  };
  const readLog = async () =>
    JSON.parse(
      await readFile(join(root, "fixture", "reviewer", "session.json"), "utf8"),
    ) as HarnessRunLogRecord;
  return { root, adapter, runtime, spec, send, close, onMetrics, readLog };
}

describe("shared harness sessions", () => {
  afterEach(() => vi.restoreAllMocks());

  it("retries within the overall budget and replays raw events with the same adapter", async ({
    onTestFinished,
  }) => {
    const { root, runtime, spec, adapter, send, close, onMetrics, readLog } =
      await setup();
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const clock = vi.spyOn(Date, "now").mockReturnValue(10000);
    send
      .mockImplementationOnce(async () => {
        clock.mockReturnValue(10800);
        return { messageId: "1", requestId: null, content: "invalid" };
      })
      .mockResolvedValueOnce({
        messageId: "2",
        requestId: null,
        content: '{"valid":true}',
      });

    const result = await runtime.run(spec);
    expect(result.parsed).toEqual({ valid: true });
    expect(send).toHaveBeenNthCalledWith(1, {
      prompt: "Review",
      attachments: spec.attachments,
      deadlineAt: 11000,
    });
    expect(send).toHaveBeenNthCalledWith(2, {
      prompt: expect.stringContaining("Structured output correction"),
      deadlineAt: 11500,
    });
    expect(close).toHaveBeenCalledOnce();
    const log = await readLog();
    expect(log.harness).toBe("test.fixture");
    expect(log.events).toEqual([
      { type: "fixture.started", payload: { count: 7 } },
    ]);
    expect(log.structuredOutputAttempts).toHaveLength(2);
    expect(onMetrics).toHaveBeenCalledOnce();
    expect(onMetrics).toHaveBeenCalledWith(
      summarizeHarnessSession(log, [adapter]),
    );
    expect(
      summarizeHarnessSession({ ...log, harness: "unknown" }, [adapter]),
    ).toBeNull();
  });

  it("never sends a request to a fallback adapter for an unknown harness", async ({
    onTestFinished,
  }) => {
    const { root, runtime, spec, send } = await setup();
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await expect(
      runtime.run({
        ...spec,
        modelConfig: {
          ...spec.modelConfig,
          modelProfileName: "team",
          harness: "absent",
        },
      }),
    ).rejects.toMatchObject({
      name: "ModelProfileConfigurationError",
      message: expect.stringMatching(/team.*absent/),
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("closes, logs and records usage even if sending fails", async ({
    onTestFinished,
  }) => {
    const { root, runtime, spec, send, close, onMetrics, readLog } =
      await setup();
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    send.mockRejectedValue(new Error("fixture failed"));
    await expect(runtime.run(spec)).rejects.toThrow("fixture failed");
    expect(send).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect((await readLog()).error?.message).toBe("fixture failed");
    expect(onMetrics).toHaveBeenCalledWith({
      harness: "test.fixture",
      harnessSessionKey: "fixture-1",
      sessionType: "review",
      metrics: expect.objectContaining({ inputTokens: 7, assistantCalls: 1 }),
    });
  });
});
