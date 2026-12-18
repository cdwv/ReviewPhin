import { z } from "zod";
import type { HarnessRegistration, HarnessAdapter } from "../adapter.js";
import type { HarnessMetricsInput } from "../run-metrics.js";
import type { HarnessRunMetricsSummary } from "../types.js";

const environment = z.object({
  CODEX_CLI_PATH: z.string().min(1).default("codex"),
  CODEX_HOME: z.string().min(1).optional(),
  REVIEWPHIN_RIPGREP_PATH: z.string().min(1).default("rg"),
});

export const codexDefinition = {
  id: "codex",
  displayName: "Codex",
  providerName: "codex-app-server",
  catalogSource: "openai-codex",
  metricsName: "openai.codex",
  logDirectoryName: "codex",
  acceptsUnmarkedLogs: false,
  usageUnits: [],
  profile: { schema: z.strictObject({}) },
  capabilities: {
    nativeSubagents: false,
    repositoryTools: ["view", "glob", "rg"],
  },
  environment,
  summarizeMetrics,
  async create(settings): Promise<HarnessAdapter> {
    const config = environment.parse(settings);
    const { createCodexHarness } = await import("./codex-harness.js");
    return createCodexHarness({
      command: config.CODEX_CLI_PATH,
      home: config.CODEX_HOME,
      ripgrep: config.REVIEWPHIN_RIPGREP_PATH,
    });
  },
} as const satisfies HarnessRegistration;

const count = z.number().int().nonnegative().catch(0);
const usage = z.object({
  inputTokens: count,
  outputTokens: count,
  cachedInputTokens: count,
  cacheWriteInputTokens: count,
  reasoningOutputTokens: count,
});

function summarizeMetrics({
  prompt,
  events,
}: HarnessMetricsInput): HarnessRunMetricsSummary {
  const calls = events.filter((e) => e.type === "item/tool/call");
  const views = calls.filter((e) => e.tool === "view");
  const counts = new Map<string, number>();
  for (const { path } of views)
    if (typeof path === "string") counts.set(path, (counts.get(path) ?? 0) + 1);
  const repeatedViewPaths = [...counts]
    .filter(([, n]) => n > 1)
    .map(([path, count]) => ({ path, count }))
    .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
  // App-server reports cumulative thread totals, including correction turns.
  const updates = events.filter((e) => e.type === "thread/tokenUsage/updated");
  const total = usage.parse(updates.at(-1)?.total ?? {});
  return {
    promptChars: prompt.length,
    assistantTurns: events.filter((e) => e.type === "turn/start").length,
    assistantCalls: updates.length,
    toolExecutions: calls.length,
    viewToolCalls: views.length,
    globToolCalls: calls.filter((e) => e.tool === "glob").length,
    inputTokens: total.inputTokens,
    outputTokens: total.outputTokens,
    cacheReadTokens: total.cachedInputTokens,
    cacheWriteTokens: total.cacheWriteInputTokens,
    reasoningTokens: total.reasoningOutputTokens,
    apiDurationMs: 0,
    usageUnit: null,
    usageAmount: null,
    usageByModel: [],
    repeatedViewReads: repeatedViewPaths.reduce(
      (sum, v) => sum + v.count - 1,
      0,
    ),
    repeatedViewPaths: repeatedViewPaths.slice(0, 10),
  };
}
