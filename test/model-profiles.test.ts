import { z } from "zod";
import { describe, expect, it, vi } from "vitest";

import {
  extractCodeReviewModelProfileOverride,
  warnInvalidModelProfiles,
  resolveReviewProviderConfig,
} from "../src/review/model-profiles.js";
import { defaultHarnessCatalog } from "../src/harness/selection.js";
import { resolveModelProfileUpsertInput } from "../src/storage/model-profile-upsert.js";
import type { ModelProfileRecord } from "../src/storage/contract/index.js";

const tenant = {
  id: "tenant_1",
  key: "https://gitlab.example.com::123",
  platform: "gitlab",
  platformConnectionId: "connection-1",
  platformConfigJson: JSON.stringify({
    baseUrl: "https://gitlab.example.com",
    projectId: 123,
    apiToken: "token",
    webhookSecret: "secret",
    botUserId: 999,
    botUsername: "review-bot",
  }),
  baseUrl: "https://gitlab.example.com",
  projectId: 123,
  apiToken: "token",
  webhookSecret: "secret",
  botUserId: 999,
  botUsername: "review-bot",
  modelProfileName: "tenant-profile",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

function createProfile(
  name: string,
  overrides: Partial<ModelProfileRecord> = {},
): ModelProfileRecord {
  return {
    name,
    harness: null,
    harnessConfigJson: null,
    providerBaseUrl: null,
    providerType: null,
    wireApi: null,
    authToken: null,
    reviewModel: "gpt-5.4",
    textGenerationModel: null,
    reviewReasoningEffort: null,
    textGenerationReasoningEffort: null,
    routingModel: null,
    routingReasoningEffort: null,
    isDefault: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("model profile resolution", () => {
  it.each([
    [{}, "chatter", "medium"],
    [{ routingModel: "gpt-5.6-luna" }, "gpt-5.6-luna", "medium"],
    [{ routingReasoningEffort: "low" }, "chatter", "low"],
    [
      { routingModel: "gpt-5.6-luna", routingReasoningEffort: "low" },
      "gpt-5.6-luna",
      "low",
    ],
  ] as const)(
    "resolves routing defaults independently of review settings: %j",
    async (overrides, model, effort) => {
      const resolved = await resolveReviewProviderConfig({
        storage: {
          stores: {
            modelProfiles: {
              get: async () =>
                createProfile("inherited", {
                  textGenerationModel: "chatter",
                  textGenerationReasoningEffort: "medium",
                  reviewReasoningEffort: "high",
                  ...overrides,
                }),
              find: async () => null,
            },
          },
        },
        tenant,
        codeReview: { description: "" },
      });
      expect(resolved.routingModel).toBe(model);
      expect(resolved.routingReasoningEffort).toBe(effort);
    },
  );

  it("extracts code review overrides from descriptions", () => {
    expect(
      extractCodeReviewModelProfileOverride(
        [
          "This MR updates the queue worker.",
          "",
          "/reviewphin-profile byok-prod",
        ].join("\n"),
      ),
    ).toBe("byok-prod");
  });

  it("prefers merge request overrides over tenant and default profiles", async () => {
    const modelProfiles = {
      get: vi.fn(async (name: string) =>
        createProfile(name, {
          providerBaseUrl:
            name === "byok-prod"
              ? "https://llm.example.com/v1?api-version=2025-01-01"
              : null,
          providerType: name === "byok-prod" ? "openai" : null,
          wireApi: name === "byok-prod" ? "completions" : null,
          authToken: name === "byok-prod" ? "secret-token" : null,
          reviewModel: name === "byok-prod" ? "custom-review" : "gpt-5.4",
          textGenerationModel: name === "byok-prod" ? "custom-text" : null,
        }),
      ),
      find: vi.fn(async () =>
        createProfile("default-profile", {
          isDefault: true,
        }),
      ),
    };

    const resolved = await resolveReviewProviderConfig({
      storage: { stores: { modelProfiles } },
      tenant,
      codeReview: {
        description: "Queue changes\n/reviewphin-profile byok-prod",
      },
    });

    expect(resolved).toMatchObject({
      modelProfileName: "byok-prod",
      selectionSource: "code-review-override",
      authToken: "secret-token",
      reviewModel: "custom-review",
      textGenerationModel: "custom-text",
      providerBaseUrl: "https://llm.example.com/v1?api-version=2025-01-01",
      harnessOptions: {
        "base-url": "https://llm.example.com/v1?api-version=2025-01-01",
      },
      providerType: "openai",
    });
    expect(resolved.wireApi).toBe("completions");
    expect(modelProfiles.find).not.toHaveBeenCalled();
  });

  it("uses the active endpoint for diagnostics when legacy provider columns are stale", async () => {
    const endpoint = "https://llm.example.com/v1?route=private-value";
    const profile = createProfile("team", {
      providerBaseUrl: "https://old.example.com",
      providerType: "openai",
      harnessConfigJson: JSON.stringify({
        harness: "copilot",
        options: { "base-url": endpoint, "provider-type": "azure" },
      }),
    });
    const modelProfiles = { get: async () => profile, find: async () => null };
    const resolved = await resolveReviewProviderConfig({
      storage: { stores: { modelProfiles } },
      tenant,
      codeReview: { description: "" },
    });
    expect(resolved.providerBaseUrl).toBe(endpoint);
    expect(resolved.providerType).toBe("azure");
    expect(resolved.harnessOptions?.["base-url"]).toBe(endpoint);
  });

  it("leaves an omitted wire API for the harness to default", async () => {
    const resolved = await resolveReviewProviderConfig({
      storage: {
        stores: {
          modelProfiles: {
            get: vi.fn(async () =>
              createProfile("byok-default-wire-api", {
                providerBaseUrl: "https://llm.example.com/v1",
                providerType: "openai",
                reviewModel: "custom-review",
              }),
            ),
            find: vi.fn(async () => null),
          },
        },
      },
      tenant,
      codeReview: {
        description: "No override here",
      },
    });

    expect(resolved.wireApi).toBeNull();
  });

  it("falls back to default profiles, keeps native auth tokens, and errors on unknown overrides", async () => {
    const storage = {
      stores: {
        modelProfiles: {
          get: vi.fn(async (name: string) => {
            if (name === "tenant-profile") {
              return null;
            }

            return null;
          }),
          find: vi.fn(async () => ({
            ...createProfile("default-profile", {
              isDefault: true,
              textGenerationModel: "gpt-5.4-mini",
            }),
          })),
        },
      },
    };

    await expect(
      resolveReviewProviderConfig({
        storage,
        tenant: {
          ...tenant,
          modelProfileName: null,
        },
        codeReview: {
          description: "/reviewphin-profile missing-profile",
        },
      }),
    ).rejects.toThrow('unknown model profile "missing-profile"');

    const resolved = await resolveReviewProviderConfig({
      storage,
      tenant: {
        ...tenant,
        modelProfileName: null,
      },
      codeReview: {
        description: "No override here",
      },
    });

    expect(resolved).toMatchObject({
      modelProfileName: "default-profile",
      selectionSource: "default",
      authToken: null,
      reviewModel: "gpt-5.4",
      textGenerationModel: "gpt-5.4-mini",
      providerBaseUrl: null,
      providerType: null,
    });

    const nativeResolved = await resolveReviewProviderConfig({
      storage: {
        stores: {
          modelProfiles: {
            get: vi.fn(async () =>
              createProfile("native-token", {
                authToken: "github-token",
              }),
            ),
            find: vi.fn(async () => null),
          },
        },
      },
      tenant,
      codeReview: {
        description: "No override here",
      },
    });

    expect(nativeResolved).toMatchObject({
      modelProfileName: "native-token",
      selectionSource: "tenant",
      authToken: "github-token",
      wireApi: null,
      providerBaseUrl: null,
    });
  });

  it("preserves both reasoning-effort values independently without cross-role fallback", async () => {
    const resolved = await resolveReviewProviderConfig({
      storage: {
        stores: {
          modelProfiles: {
            get: vi.fn(async () =>
              createProfile("effort-profile", {
                reviewModel: "gpt-5.6",
                textGenerationModel: null,
                reviewReasoningEffort: "high",
                textGenerationReasoningEffort: null,
              }),
            ),
            find: vi.fn(async () => null),
          },
        },
      },
      tenant,
      codeReview: {
        description: "No override here",
      },
    });

    expect(resolved.reviewReasoningEffort).toBe("high");
    expect(resolved.textGenerationReasoningEffort).toBeNull();
    // text generation falls back to the review model but never to the review effort
    expect(resolved.textGenerationModel).toBe("gpt-5.6");
  });

  it("keeps distinct reasoning-effort values for each role", async () => {
    const resolved = await resolveReviewProviderConfig({
      storage: {
        stores: {
          modelProfiles: {
            get: vi.fn(async () =>
              createProfile("dual-effort", {
                reviewReasoningEffort: "xhigh",
                textGenerationReasoningEffort: "low",
              }),
            ),
            find: vi.fn(async () => null),
          },
        },
      },
      tenant,
      codeReview: {
        description: "No override here",
      },
    });

    expect(resolved.reviewReasoningEffort).toBe("xhigh");
    expect(resolved.textGenerationReasoningEffort).toBe("low");
  });

  it("sets both reasoning-effort values to null for the fallback configuration", async () => {
    const resolved = await resolveReviewProviderConfig({
      storage: {
        stores: {
          modelProfiles: {
            get: vi.fn(async () => null),
            find: vi.fn(async () => null),
          },
        },
      },
      tenant: {
        ...tenant,
        modelProfileName: null,
      },
      codeReview: {
        description: "No override here",
      },
    });

    expect(resolved.selectionSource).toBe("fallback");
    expect(resolved.reviewReasoningEffort).toBeNull();
    expect(resolved.textGenerationReasoningEffort).toBeNull();
  });
});

describe("effective harness", () => {
  const limited = {
    id: "limited",
    profile: { schema: z.strictObject({}) },
    capabilities: {
      nativeSubagents: false,
      repositoryTools: {
        view: "unsupported",
        glob: "unsupported",
        rg: "unsupported",
        skill: "unsupported",
      },
      repositoryInstructions: "native",
      providerBaseUrl: false,
      providerTypes: [],
      wireApis: [],
    },
    listModels: vi.fn(),
  };
  const catalog = {
    defaultHarness: "limited",
    adapters: [...defaultHarnessCatalog.adapters, limited],
  };
  const resolve = (profile: ModelProfileRecord | null) =>
    resolveReviewProviderConfig({
      catalog,
      tenant: { ...tenant, modelProfileName: null },
      codeReview: { description: "" },
      storage: {
        stores: {
          modelProfiles: { get: async () => null, find: async () => profile },
        },
      },
    });

  it("uses the default for unpinned and missing profiles and honors pins", async () => {
    for (const profile of [null, createProfile("floating")]) {
      await expect(resolve(profile)).resolves.toMatchObject({
        harness: "limited",
        harnessSource: "default",
      });
    }
    await expect(
      resolve(createProfile("fixed", { harness: "copilot" })),
    ).resolves.toMatchObject({ harness: "copilot", harnessSource: "profile" });
  });

  it("rejects unsafe saved endpoints without including query data in diagnostics", async () => {
    const url = 'https://gateway.example/v1?route="private-value"';
    for (const fields of [
      { providerBaseUrl: url },
      {
        harnessConfigJson: JSON.stringify({
          harness: "copilot",
          options: { "base-url": url },
        }),
      },
    ]) {
      const profile = createProfile("saved", { harness: "copilot", ...fields });
      await expect(resolve(profile)).rejects.toThrow(
        /^Model profile "saved" cannot use harness "copilot": invalid harness options --base-url$/,
      );
    }
  });

  it("rejects incompatible settings on save and resolution and warns without catalog calls", async () => {
    const profile = createProfile("custom", {
      providerBaseUrl: "https://example.test",
      providerType: "azure",
      wireApi: "completions",
    });
    const problem = /custom.*limited.*another harness/;
    expect(() =>
      resolveModelProfileUpsertInput(profile, { name: profile.name }, catalog),
    ).toThrow(problem);
    await expect(resolve(profile)).rejects.toThrow(problem);
    const warn = vi.fn();
    const profiles = [
      profile,
      createProfile("other", { harness: "unknown" }),
      createProfile("valid"),
    ];
    await warnInvalidModelProfiles(
      { list: async () => profiles } as never,
      catalog,
      { warn } as never,
    );
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      { modelProfileName: "custom", harness: "limited" },
      expect.stringMatching(problem),
    );
    expect(warn).toHaveBeenCalledWith(
      { modelProfileName: "other", harness: "unknown" },
      expect.stringContaining("unknown harness"),
    );
    expect(limited.listModels).not.toHaveBeenCalled();
  });
});
