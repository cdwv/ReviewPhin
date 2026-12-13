import { z } from "zod";

import { providerUrlForDisplay } from "../provider-url.js";
import type { HarnessAdapter, HarnessRegistration } from "../adapter.js";
import type { HarnessProfile } from "../profile.js";

const environment = z.object({
  COPILOT_SDK_LOG_LEVEL: z
    .enum(["none", "error", "warning", "info", "debug", "all"])
    .optional(),
  COPILOT_CLI_PATH: z.string().min(1).optional(),
});

export const defaultWireApi = "responses";

const schema = z.strictObject({
  "base-url": z
    .url({ protocol: /^https?$/ })
    .refine((value) => {
      const url = URL.parse(value);
      if (!url) return false;
      return !url.username && !url.password && !url.hash;
    })
    .optional()
    .describe("url"),
  "provider-type": z
    .enum(["openai", "azure", "anthropic"])
    .optional()
    .describe("openai|azure|anthropic"),
  "wire-api": z
    .enum(["completions", "responses"])
    .optional()
    .describe("completions|responses"),
});

export const copilotProfile = {
  schema,
  legacyColumns(options) {
    const value = schema.parse(options);
    return {
      providerBaseUrl: value["base-url"] ?? null,
      providerType: value["provider-type"] ?? null,
      wireApi: value["wire-api"] ?? null,
    };
  },
  clears: { "base-url": ["provider-type", "wire-api"] },
  validate(options, reviewModel) {
    if (options["base-url"] && !reviewModel)
      return "custom providers require --review-model";
    if (!options["base-url"] && options["provider-type"])
      return "provider type requires --base-url";
    if (!options["base-url"] && options["wire-api"])
      return "wire api requires --base-url";
    return undefined;
  },
  supportsDiscovery: (options) => !options["base-url"],
  credentialScope: (options) => String(options["base-url"] ?? "native"),
  describe: (options) =>
    options["base-url"]
      ? {
          "wire-api": defaultWireApi,
          ...options,
          "base-url": providerUrlForDisplay(String(options["base-url"])),
        }
      : {},
} satisfies HarnessProfile;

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
  profile: copilotProfile,
  capabilities: {
    nativeSubagents: true,
    repositoryTools: ["glob", "rg", "view", "skill"],
  },
  environment,
  async create(settings): Promise<HarnessAdapter> {
    const config = environment.parse(settings);
    const { CopilotHarness } = await import("./copilot-harness.js");
    return new CopilotHarness({
      cliPath: config.COPILOT_CLI_PATH,
      logLevel: config.COPILOT_SDK_LOG_LEVEL,
    });
  },
} as const satisfies HarnessRegistration;
