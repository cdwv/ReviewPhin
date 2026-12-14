import type { SessionEvent } from "@github/copilot-sdk";
import type { AttemptModelUsage } from "../run-log.js";
import type { HarnessMetricsInput } from "../run-metrics.js";
import type {
  HarnessEvent,
  HarnessRunMetricsSummary,
  HarnessUsageByModelMetric,
} from "../types.js";

type UsageEvent = Extract<SessionEvent, { type: "assistant.usage" }>;

export const copilotCredits = {
  id: "github.copilot.nano-ai-unit",
  displayUnit: "github.copilot.ai-credit",
  unitsPerDisplayUnit: 1_000_000_000,
} as const;

function creditUsage(data: UsageEvent["data"] | undefined) {
  const amount = data?.copilotUsage?.totalNanoAiu;
  return typeof amount === "number" && Number.isFinite(amount)
    ? { usageUnit: copilotCredits.id, usageAmount: amount }
    : { usageUnit: null, usageAmount: null };
}

export function summarizeAttemptUsage(
  events: HarnessEvent[],
): AttemptModelUsage[] {
  return (events as SessionEvent[])
    .filter((event) => event.type === "assistant.usage")
    .map((event) => ({
      model: event.data.model,
      inputTokens: event.data.inputTokens ?? null,
      outputTokens: event.data.outputTokens ?? null,
      reasoningTokens: event.data.reasoningTokens ?? null,
      durationMs: event.data.duration ?? null,
      ...creditUsage(event.data),
    }));
}

export function summarizeHarnessRunLog(
  record: HarnessMetricsInput,
): HarnessRunMetricsSummary {
  const events = record.events as SessionEvent[];
  const assistantUsages = events.filter(
    (event) => event.type === "assistant.usage",
  );
  const assistantTurns = events.filter(
    (event) => event.type === "assistant.turn_start",
  ).length;
  const toolExecutions = events.filter(
    (event) => event.type === "tool.execution_start",
  );
  const viewCalls = toolExecutions.filter(
    (event) => event.data?.toolName === "view",
  );
  const globCalls = toolExecutions.filter(
    (event) => event.data?.toolName === "glob",
  );
  const viewCounts = new Map<string, number>();

  for (const event of viewCalls) {
    const args = event.data?.arguments;
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      continue;
    }
    const path = args.path;
    if (typeof path !== "string" || path.length === 0) {
      continue;
    }
    viewCounts.set(path, (viewCounts.get(path) ?? 0) + 1);
  }

  const repeatedViewPaths = [...viewCounts.entries()]
    .filter(([, count]) => count > 1)
    .sort(
      (left, right) => right[1] - left[1] || left[0].localeCompare(right[0]),
    )
    .slice(0, 10)
    .map(([path, count]) => ({ path, count }));

  const usage = summarizeUsage(
    assistantUsages,
    record.metadata?.requestedModel,
  );
  return {
    promptChars: record.prompt.length,
    assistantTurns:
      assistantTurns > 0 ? assistantTurns : assistantUsages.length,
    assistantCalls: assistantUsages.length,
    toolExecutions: toolExecutions.length,
    viewToolCalls: viewCalls.length,
    globToolCalls: globCalls.length,
    inputTokens: sumUsageMetric(assistantUsages, "inputTokens"),
    outputTokens: sumUsageMetric(assistantUsages, "outputTokens"),
    cacheReadTokens: sumUsageMetric(assistantUsages, "cacheReadTokens"),
    cacheWriteTokens: sumUsageMetric(assistantUsages, "cacheWriteTokens"),
    reasoningTokens: sumUsageMetric(assistantUsages, "reasoningTokens"),
    apiDurationMs: sumUsageMetric(assistantUsages, "duration"),
    ...usage,
    repeatedViewReads: repeatedViewPaths.reduce(
      (total, entry) => total + (entry.count - 1),
      0,
    ),
    repeatedViewPaths,
  };
}

function summarizeUsage(
  usages: readonly UsageEvent[],
  fallbackModel: string | null | undefined,
): Pick<
  HarnessRunMetricsSummary,
  "usageUnit" | "usageAmount" | "usageByModel"
> {
  const totals = new Map<string, number>();
  let usageAmount = 0;

  for (const usage of usages) {
    const { usageAmount: amount } = creditUsage(usage.data);
    if (typeof amount !== "number") {
      continue;
    }
    usageAmount += amount;
    const model =
      normalizeModel(usage.data?.model) ??
      normalizeModel(fallbackModel) ??
      "unknown";
    totals.set(model, (totals.get(model) ?? 0) + amount);
  }

  if (!totals.size)
    return { usageUnit: null, usageAmount: null, usageByModel: [] };
  const usageByModel: HarnessUsageByModelMetric[] = [...totals.entries()]
    .sort(
      (left, right) => right[1] - left[1] || left[0].localeCompare(right[0]),
    )
    .map(([model, amount]) => ({ model, amount }));
  return { usageUnit: copilotCredits.id, usageAmount, usageByModel };
}

function normalizeModel(model: string | null | undefined): string | null {
  if (typeof model !== "string") {
    return null;
  }

  const normalizedModel = model.trim();
  return normalizedModel.length > 0 ? normalizedModel : null;
}

function sumUsageMetric(usages: readonly UsageEvent[], key: MetricKey): number {
  return usages.reduce((total, usage) => {
    const value = usage.data?.[key];
    return total + (typeof value === "number" ? value : 0);
  }, 0);
}

type MetricKey =
  | "inputTokens"
  | "outputTokens"
  | "cacheReadTokens"
  | "cacheWriteTokens"
  | "reasoningTokens"
  | "duration";
