import {
  storedSettings,
  legacyProfilePatch,
  profileOptions,
  ModelProfileConfigurationError,
  type HarnessOptions,
} from "../harness/profile.js";
import {
  defaultHarnessCatalog,
  requireHarness,
  type HarnessCatalog,
} from "../harness/selection.js";
import type {
  ModelProfileRecord,
  ModelReasoningEffort,
  UpsertModelProfileInput,
} from "./contract/index.js";

export type ProfileUpdate = Omit<
  UpsertModelProfileInput,
  "harnessConfigJson"
> & {
  harnessOptions?: Record<string, string | boolean | number | null>;
  clearHarnessOptions?: boolean;
};

export interface ResolvedModelProfileUpsertInput {
  readonly name: string;
  readonly harnessConfigJson: string | null;
  readonly harness: string | null;
  readonly providerBaseUrl: string | null;
  readonly providerType: "openai" | "azure" | "anthropic" | null;
  readonly wireApi: "completions" | "responses" | null;
  readonly authToken: string | null;
  readonly reviewModel: string | null;
  readonly textGenerationModel: string | null;
  readonly reviewReasoningEffort: ModelReasoningEffort | null;
  readonly textGenerationReasoningEffort: ModelReasoningEffort | null;
  readonly routingModel: string | null;
  readonly routingReasoningEffort: ModelReasoningEffort | null;
  readonly isDefault: boolean;
}

export function resolveModelProfileUpsertInput(
  existing: ModelProfileRecord | null,
  input: ProfileUpdate,
  catalog: HarnessCatalog = defaultHarnessCatalog,
): ResolvedModelProfileUpsertInput {
  const resolved = mergeModelProfileInput(existing, input);
  const id = resolved.harness ?? catalog.defaultHarness;
  const adapter = requireHarness(catalog.adapters, id, resolved.name);
  const reset =
    input.clearHarnessOptions &&
    (!existing?.authToken || input.authToken !== undefined);
  const old = !reset && existing ? storedSettings(existing) : null;
  const patch: Record<string, string | number | boolean | null> = {
    ...input.harnessOptions,
    ...legacyProfilePatch(input),
  };
  const options: Record<string, string | number | boolean> =
    input.clearHarnessOptions ? {} : { ...old?.options };
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(adapter.profile.schema.shape, key))
      throw new ModelProfileConfigurationError(
        "Unsupported harness option --" + key,
      );
    if (value !== null) options[key] = value;
    else {
      delete options[key];
      for (const field of adapter.profile.clears?.[key] ?? []) {
        if (patch[field] != null)
          throw new ModelProfileConfigurationError(
            `Cannot combine --clear-${key} with --${field}`,
          );
        delete options[field];
      }
    }
  }
  if (
    old &&
    old.harness !== id &&
    !input.clearHarnessOptions &&
    Object.keys(old.options).length
  ) {
    throw new ModelProfileConfigurationError(
      `Model profile "${input.name}" cannot use harness "${id}": settings belong to another harness. Use --clear-harness-options.`,
    );
  }
  const serialize = (values: HarnessOptions) =>
    JSON.stringify({ harness: id, options: values });
  const parsed = profileOptions(
    { ...resolved, harnessConfigJson: serialize(options) },
    adapter,
  );
  const scope =
    adapter.profile.credentialScope ??
    ((values: HarnessOptions) =>
      JSON.stringify(
        Object.entries(values).sort(([a], [b]) => a.localeCompare(b)),
      ));
  if (
    existing?.authToken &&
    input.authToken === undefined &&
    (old?.harness !== id || scope(old.options) !== scope(parsed))
  ) {
    throw new ModelProfileConfigurationError(
      "Changing the harness or credential destination requires --auth-token or --clear-auth-token",
    );
  }
  return {
    ...resolved,
    providerBaseUrl: null,
    providerType: null,
    wireApi: null,
    ...adapter.profile.legacyColumns?.(parsed),
    harnessConfigJson:
      resolved.authToken || Object.keys(parsed).length
        ? serialize(parsed)
        : null,
  };
}

// Raw adapter writes also copy profiles during storage migrations. Preserve their
// stored harness IDs independently of the server performing the copy.
export function mergeModelProfileInput(
  existing: ModelProfileRecord | null,
  input: UpsertModelProfileInput,
): ResolvedModelProfileUpsertInput {
  const providerBaseUrl = resolveDefined(
    input.providerBaseUrl,
    existing?.providerBaseUrl ?? null,
  );
  let providerType = resolveDefined(
    input.providerType,
    existing?.providerType ?? null,
  );

  if (providerBaseUrl === null && input.providerType === undefined) {
    providerType = null;
  }

  return {
    name: input.name,
    harnessConfigJson: resolveDefined(
      input.harnessConfigJson,
      existing?.harnessConfigJson ?? null,
    ),
    harness: resolveDefined(input.harness, existing?.harness ?? null),
    providerBaseUrl,
    providerType,
    wireApi: resolveDefined(input.wireApi, existing?.wireApi ?? null),
    authToken: resolveDefined(input.authToken, existing?.authToken ?? null),
    reviewModel: resolveDefined(
      input.reviewModel,
      existing?.reviewModel ?? null,
    ),
    textGenerationModel: resolveDefined(
      input.textGenerationModel,
      existing?.textGenerationModel ?? null,
    ),
    reviewReasoningEffort: resolveDefined(
      input.reviewReasoningEffort,
      existing?.reviewReasoningEffort ?? null,
    ),
    textGenerationReasoningEffort: resolveDefined(
      input.textGenerationReasoningEffort,
      existing?.textGenerationReasoningEffort ?? null,
    ),
    routingModel: resolveDefined(
      input.routingModel,
      existing?.routingModel ?? null,
    ),
    routingReasoningEffort: resolveDefined(
      input.routingReasoningEffort,
      existing?.routingReasoningEffort ?? null,
    ),
    isDefault: resolveDefined(input.isDefault, existing?.isDefault ?? false),
  };
}

function resolveDefined<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value;
}
