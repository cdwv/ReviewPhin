export const copilotDefinition = {
  id: "copilot",
  capabilities: {
    nativeSubagents: true,
    providerBaseUrl: true,
    providerTypes: ["openai", "azure", "anthropic"],
    wireApis: ["completions", "responses"],
  },
} as const;
