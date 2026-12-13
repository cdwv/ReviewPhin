import type { HarnessAdapter, HarnessRegistration } from "../adapter.js";

export const copilotCredits = {
  id: "github.copilot.nano-ai-unit",
  displayUnit: "github.copilot.ai-credit",
  unitsPerDisplayUnit: 1_000_000_000,
} as const;

export const copilotDefinition = {
  id: "copilot",
  displayName: "Copilot",
  providerName: "copilot-sdk",
  catalogSource: "github-copilot",
  metricsName: "github.copilot-sdk",
  logDirectoryName: "copilot",
  acceptsUnmarkedLogs: true,
  usageUnits: [
    copilotCredits,
    {
      id: "github.copilot.premium-request",
      displayUnit: "github.copilot.premium-request",
      unitsPerDisplayUnit: 1,
      deprecated: true,
    },
  ],
  capabilities: {
    nativeSubagents: true,
    repositoryTools: ["glob", "rg", "view", "skill"],
    providerBaseUrl: true,
    providerTypes: ["openai", "azure", "anthropic"],
    wireApis: ["completions", "responses"],
  },
  async create(config): Promise<HarnessAdapter> {
    const { CopilotHarness } = await import("./copilot-harness.js");
    return new CopilotHarness({
      cliPath: config.copilotCliPath,
      logLevel: config.copilotSdkLogLevel,
    });
  },
} as const satisfies HarnessRegistration;
