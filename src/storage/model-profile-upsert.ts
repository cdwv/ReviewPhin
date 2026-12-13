import {
  defaultHarnessCatalog,
  resolveProfileHarness,
  type HarnessCatalog,
} from "../harness/selection.js";
import type {
  ModelProfileRecord,
  ModelReasoningEffort,
  UpsertModelProfileInput,
} from "./contract/index.js";

export interface ResolvedModelProfileUpsertInput {
  readonly name: string;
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
  input: UpsertModelProfileInput,
  catalog: HarnessCatalog = defaultHarnessCatalog,
): ResolvedModelProfileUpsertInput {
  const resolved = mergeModelProfileInput(existing, input);
  resolveProfileHarness(resolved, catalog);
  return resolved;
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
