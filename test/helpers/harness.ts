import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { vi } from "vitest";
import { z } from "zod";

import type {
  HarnessAdapter,
  HarnessSession,
} from "../../src/harness/adapter.js";
import type { HarnessRunLogRecord } from "../../src/harness/run-log.js";
import { HarnessSessionRuntime } from "../../src/harness/session.js";
import type { HarnessRunSpec } from "../../src/harness/types.js";

export async function setupHarness() {
  const root = await mkdtemp(join(tmpdir(), "reviewphin-adapter-"));
  const send = vi.fn<HarnessSession["send"]>();
  const close = vi.fn(async () => {});
  const onMetrics = vi.fn(async () => {});
  const adapter: HarnessAdapter = {
    id: "fake",
    displayName: "Fake",
    providerName: "fixture-provider",
    usageUnits: [
      {
        id: "fixture.point",
        displayUnit: "fixture.point",
        unitsPerDisplayUnit: 1,
      },
    ],
    catalogSource: "test",
    logDirectoryName: "fixture",
    metricsName: "test.fixture",
    acceptsUnmarkedLogs: false,
    profile: {
      schema: z.strictObject({
        region: z.string().optional(),
        temperature: z.coerce.number().min(0).max(1).optional(),
      }),
    },
    capabilities: {
      nativeSubagents: false,
      repositoryTools: {
        view: "native",
        glob: "unsupported",
        rg: "unsupported",
        skill: "unsupported",
      },
      repositoryInstructions: "native",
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
    summarizeEvidence: (events) => ({
      calls: [],
      results: [{ toolCallId: null, content: events[0]!.type }],
    }),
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
      usageUnit: "fixture.point",
      usageAmount: 7,
      usageByModel: [{ model: "fixture", amount: 7 }],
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
