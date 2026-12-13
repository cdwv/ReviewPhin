import { profileOptions } from "../harness/profile.js";
import type { Logger } from "pino";
import {
  defaultHarnessCatalog,
  ModelProfileConfigurationError,
  requireHarness,
  resolveProfileHarness,
  type HarnessCatalog,
} from "../harness/selection.js";
import { listAll } from "../storage/storage-helpers.js";
import type { HarnessModelConfig } from "../harness/types.js";
import type {
  ModelProfileRecord,
  StorageStores,
  TenantRecord,
} from "../storage/contract/index.js";

const REVIEWPHIN_PROFILE_OVERRIDE_PATTERN =
  /(?:^|\r?\n)\s*\/reviewphin-profile\s+([A-Za-z0-9][A-Za-z0-9._-]*)\b/i;

export { ModelProfileConfigurationError };

export function extractCodeReviewModelProfileOverride(
  description: string,
): string | null {
  const match = description.match(REVIEWPHIN_PROFILE_OVERRIDE_PATTERN);
  return match?.[1] ?? null;
}

export async function resolveReviewProviderConfig(input: {
  storage: {
    stores: {
      modelProfiles: Pick<StorageStores["modelProfiles"], "get" | "find">;
    };
  };
  catalog?: HarnessCatalog | undefined;
  tenant: TenantRecord;
  codeReview: {
    description: string;
  };
}): Promise<HarnessModelConfig> {
  const catalog = input.catalog ?? defaultHarnessCatalog;
  const overrideName = extractCodeReviewModelProfileOverride(
    input.codeReview.description,
  );
  if (overrideName) {
    const profile = await input.storage.stores.modelProfiles.get(overrideName);
    if (!profile) {
      throw new ModelProfileConfigurationError(
        `Code review requested unknown model profile "${overrideName}"`,
      );
    }

    return mapResolvedProfile(profile, "code-review-override", catalog);
  }

  if (input.tenant.modelProfileName) {
    const profile = await input.storage.stores.modelProfiles.get(
      input.tenant.modelProfileName,
    );
    if (!profile) {
      throw new ModelProfileConfigurationError(
        `Tenant ${input.tenant.key} references unknown model profile "${input.tenant.modelProfileName}"`,
      );
    }

    return mapResolvedProfile(profile, "tenant", catalog);
  }

  const defaultProfile = await input.storage.stores.modelProfiles.find({
    isDefault: { eq: true },
  });
  if (defaultProfile) {
    return mapResolvedProfile(defaultProfile, "default", catalog);
  }

  const adapter = requireHarness(
    catalog.adapters,
    catalog.defaultHarness,
    null,
  );
  return {
    harness: adapter.id,
    harnessOptions: profileOptions(null, adapter),
    harnessSource: "default",
    modelProfileName: null,
    selectionSource: "fallback",
    reviewModel: null,
    textGenerationModel: null,
    reviewReasoningEffort: null,
    textGenerationReasoningEffort: null,
    routingModel: null,
    routingReasoningEffort: null,
    authToken: null,
    wireApi: null,
    providerBaseUrl: null,
    providerType: null,
  };
}

export function maskSecret(value: string | null): string | null {
  if (!value) {
    return null;
  }

  if (value.length <= 4) {
    return "*".repeat(value.length);
  }

  return `${"*".repeat(Math.max(4, value.length - 4))}${value.slice(-4)}`;
}

function mapResolvedProfile(
  profile: ModelProfileRecord,
  selectionSource: HarnessModelConfig["selectionSource"],
  catalog: HarnessCatalog,
): HarnessModelConfig {
  const adapter = requireHarness(
    catalog.adapters,
    profile.harness ?? catalog.defaultHarness,
    profile.name,
  );

  return {
    harness: adapter.id,
    harnessOptions: profileOptions(profile, adapter),
    harnessSource: profile.harness == null ? "default" : "profile",
    modelProfileName: profile.name,
    selectionSource,
    reviewModel: profile.reviewModel,
    textGenerationModel: profile.textGenerationModel ?? profile.reviewModel,
    reviewReasoningEffort: profile.reviewReasoningEffort,
    textGenerationReasoningEffort: profile.textGenerationReasoningEffort,
    routingModel:
      profile.routingModel?.trim() ||
      profile.textGenerationModel ||
      profile.reviewModel,
    routingReasoningEffort:
      profile.routingReasoningEffort ?? profile.textGenerationReasoningEffort,
    authToken: profile.authToken,
    wireApi: profile.wireApi,
    providerBaseUrl: profile.providerBaseUrl,
    providerType: profile.providerType,
  };
}

export async function warnInvalidModelProfiles(
  store: StorageStores["modelProfiles"],
  catalog: HarnessCatalog,
  logger: Logger,
): Promise<void> {
  try {
    for (const profile of await listAll(store)) {
      try {
        resolveProfileHarness(profile, catalog);
      } catch (error) {
        if (!(error instanceof ModelProfileConfigurationError)) throw error;
        logger.warn(
          {
            modelProfileName: profile.name,
            harness: profile.harness ?? catalog.defaultHarness,
          },
          error.message,
        );
      }
    }
  } catch (error) {
    logger.warn(
      { err: error },
      "Could not check model profile configuration at startup",
    );
  }
}
