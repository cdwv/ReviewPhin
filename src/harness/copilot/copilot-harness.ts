import {
  CopilotClient,
  defineTool,
  type PermissionHandler,
  type ProviderConfig,
  type SessionEvent,
} from "@github/copilot-sdk";
import type {
  HarnessAdapter,
  HarnessSession,
  HarnessSessionInput,
} from "../adapter.js";
import { copilotDefinition, defaultWireApi } from "./definition.js";
import type { HarnessEvent, HarnessModelConfig } from "../types.js";
import {
  discoverAvailableModels,
  type DiscoverAvailableModelsInput,
  type ModelCatalogClientFactory,
} from "./model-catalog.js";
import {
  summarizeAttemptUsage,
  summarizeHarnessRunLog,
} from "./run-metrics.js";

export class CopilotHarness implements HarnessAdapter {
  readonly id = copilotDefinition.id;
  readonly displayName = copilotDefinition.displayName;
  readonly providerName = copilotDefinition.providerName;
  readonly catalogSource = copilotDefinition.catalogSource;
  readonly metricsName = copilotDefinition.metricsName;
  readonly logDirectoryName = copilotDefinition.logDirectoryName;
  readonly usageUnits = copilotDefinition.usageUnits;
  readonly acceptsUnmarkedLogs = copilotDefinition.acceptsUnmarkedLogs;
  readonly profile = copilotDefinition.profile;
  readonly capabilities = copilotDefinition.capabilities;

  readonly summarizeMetrics = summarizeHarnessRunLog;
  readonly summarizeAttemptUsage = summarizeAttemptUsage;

  constructor(
    private readonly options: Omit<
      DiscoverAvailableModelsInput,
      "authToken" | "signal"
    > = {},
    private readonly catalogClientFactory?: ModelCatalogClientFactory,
  ) {}

  listModels({
    authToken,
    signal,
  }: Parameters<HarnessAdapter["listModels"]>[0]) {
    return discoverAvailableModels(
      { ...this.options, authToken, signal },
      this.catalogClientFactory,
    );
  }

  async openSession({
    signal,
    spec,
    hostTools,
    enabledToolIds,
    roles,
    agent,
    customizations,
    onEvent,
    logger,
  }: HarnessSessionInput): Promise<HarnessSession> {
    const provider = buildProviderConfig(spec.modelConfig);
    if (provider?.baseUrl.includes("?")) {
      logger.warn(
        "Copilot CLI may append the request path after the provider query string. Check the endpoint or use a query-free gateway URL.",
      );
    }
    const { logLevel, cliPath } = this.options;
    const client = new CopilotClient({
      ...(!provider && spec.modelConfig.authToken
        ? { gitHubToken: spec.modelConfig.authToken }
        : {}),
      ...(logLevel ? { logLevel } : {}),
      ...(cliPath ? { cliPath } : {}),
    });
    const permissionHandler: PermissionHandler = (request) => {
      if (request.kind === "read" || request.kind === "custom-tool") {
        return { kind: "approve-once" };
      }

      return { kind: "user-not-available" };
    };

    const forceStop = () => {
      void client.forceStop().catch(() => {});
    };
    signal.addEventListener("abort", forceStop, { once: true });
    try {
      await client.start();
      signal.throwIfAborted();
      const skillDirectories = customizations?.skillDirectories ?? [];
      const hasSkills =
        skillDirectories.length > 0 && enabledToolIds.includes("skill");
      const session = await client.createSession({
        onPermissionRequest: permissionHandler,
        // The bundled CLI loads modular rules from extra directories, but not
        // their AGENTS.md. Append only that file; preserve native shared rules.
        ...(customizations?.instructions
          ? {
              systemMessage: {
                mode: "append" as const,
                content: `Repository review guidance from .reviewphin/AGENTS.md (alongside shared repository instructions and learned project memory):\n\n${customizations.instructions}`,
              },
            }
          : {}),
        ...(customizations?.instructionDirectories.length
          ? { instructionDirectories: customizations.instructionDirectories }
          : {}),
        ...(hasSkills
          ? {
              skillDirectories,
              enableSkills: true,
            }
          : {}),
        ...(spec.workingDirectory
          ? { workingDirectory: spec.workingDirectory }
          : {}),
        ...(spec.model ? { model: spec.model } : {}),
        ...(spec.reasoningEffort
          ? { reasoningEffort: spec.reasoningEffort }
          : {}),
        ...(provider ? { provider } : {}),
        ...(provider || enabledToolIds.every((id) => id === "skill")
          ? { enableConfigDiscovery: false }
          : {}),
        tools: hostTools.map(({ name, ...tool }) => defineTool(name, tool)),
        availableTools: enabledToolIds,
        customAgents: roles.map((role) => ({ ...role, infer: true })),
        ...(agent ? { agent } : {}),
      });

      signal.throwIfAborted();
      const unsubscribe = session.on((event) => onEvent(toHarnessEvent(event)));
      return {
        sessionKey: session.sessionId,
        async getVisionSupport(model) {
          try {
            const id = model ?? (await session.rpc.model.getCurrent()).modelId;
            if (!id) return null;
            const selected = (await client.listModels()).find(
              (entry) => entry.id === id,
            );
            if (!selected) return null;
            return {
              model: id,
              source: "Copilot SDK",
              supported: selected.capabilities.supports.vision,
              limits: selected.capabilities.limits.vision,
            };
          } catch {
            // Unknown capabilities leave the original attachments intact.
            return null;
          }
        },
        async send({ deadlineAt, ...message }) {
          const remaining = deadlineAt - Date.now();
          if (remaining <= 0)
            throw new Error("Harness session deadline exceeded");
          const response = await session.sendAndWait(message, remaining);
          if (!response) return undefined;
          const { messageId, requestId, content } = response.data;
          return { messageId, requestId: requestId ?? null, content };
        },
        async close(cleanup) {
          cleanup.addEventListener("abort", forceStop, { once: true });
          try {
            unsubscribe();
            await session.disconnect();
          } finally {
            try {
              await client.stop();
            } finally {
              cleanup.removeEventListener("abort", forceStop);
            }
          }
        },
      };
    } catch (error) {
      if (!signal.aborted) await client.stop();
      throw error;
    } finally {
      signal.removeEventListener("abort", forceStop);
    }
  }
}

// Strip only SDK billing multipliers. Tool arguments and other user payloads
// can legitimately contain a field named cost.
function toHarnessEvent(event: SessionEvent): HarnessEvent {
  if (event.type === "assistant.usage") {
    const { cost: _deprecated, ...data } = event.data;
    return { ...event, data };
  }
  if (event.type === "session.shutdown") {
    const data = structuredClone(event.data);
    for (const owner of [data, ...Object.values(data.agentMetrics ?? {})]) {
      for (const metric of Object.values(owner?.modelMetrics ?? {})) {
        if (metric?.requests) delete metric.requests.cost;
      }
    }
    return { ...event, data };
  }
  return { ...event };
}

function buildProviderConfig(
  profile: HarnessModelConfig,
): ProviderConfig | undefined {
  const settings = copilotDefinition.profile.schema.parse(
    profile.harnessOptions ?? {
      "base-url": profile.providerBaseUrl ?? undefined,
      "provider-type": profile.providerType ?? undefined,
      "wire-api": profile.wireApi ?? undefined,
    },
  );
  if (!settings["base-url"]) {
    return undefined;
  }

  // Copilot appends the request path to baseUrl. Its Azure option places
  // api-version after that path. Never silently drop other query parameters.
  let baseUrl = settings["base-url"];
  let apiVersion: string | null = null;
  if (settings["provider-type"] === "azure") {
    const url = new URL(baseUrl);
    if (url.searchParams.size === 1)
      apiVersion = url.searchParams.get("api-version");
    if (apiVersion) baseUrl = baseUrl.slice(0, baseUrl.indexOf("?"));
  }
  return {
    baseUrl,
    ...(apiVersion ? { azure: { apiVersion } } : {}),
    ...(settings["provider-type"] ? { type: settings["provider-type"] } : {}),
    wireApi: settings["wire-api"] ?? defaultWireApi,
    ...(profile.authToken ? { apiKey: profile.authToken } : {}),
  };
}
