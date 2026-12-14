import {
  resolveHarnessSettings,
  type ProfileUpdate,
} from "../harness/profile.js";
import {
  defaultHarnessCatalog,
  requireHarness,
  type HarnessCatalog,
} from "../harness/selection.js";
import type {
  ModelProfileRecord,
  UpsertModelProfileInput,
} from "./contract/index.js";

export type ResolvedModelProfileUpsertInput = Readonly<
  Omit<ModelProfileRecord, "createdAt" | "updatedAt">
>;

export function resolveModelProfileUpsertInput(
  existing: ModelProfileRecord | null,
  input: ProfileUpdate,
  catalog: HarnessCatalog = defaultHarnessCatalog,
): ResolvedModelProfileUpsertInput {
  const resolved = mergeModelProfileInput(existing, input);
  const id = resolved.harness ?? catalog.defaultHarness;
  const adapter = requireHarness(catalog.adapters, id, resolved.name);

  return {
    ...resolved,
    ...resolveHarnessSettings(existing, resolved, input, adapter),
  };
}

// Raw adapter writes also copy profiles during storage migrations. Preserve their
// stored harness IDs independently of the server performing the copy.
export function mergeModelProfileInput(
  existing: ModelProfileRecord | null,
  input: UpsertModelProfileInput,
): ResolvedModelProfileUpsertInput {
  // Omitted fields inherit the saved value. An explicit null clears the field.
  function value<K extends keyof UpsertModelProfileInput>(key: K) {
    return input[key] === undefined ? (existing?.[key] ?? null) : input[key];
  }
  const providerBaseUrl = value("providerBaseUrl");
  return {
    name: input.name,
    harnessConfigJson: value("harnessConfigJson"),
    harness: value("harness"),
    providerBaseUrl,
    providerType:
      providerBaseUrl === null && input.providerType === undefined
        ? null
        : value("providerType"),
    wireApi: value("wireApi"),
    authToken: value("authToken"),
    reviewModel: value("reviewModel"),
    textGenerationModel: value("textGenerationModel"),
    reviewReasoningEffort: value("reviewReasoningEffort"),
    textGenerationReasoningEffort: value("textGenerationReasoningEffort"),
    routingModel: value("routingModel"),
    routingReasoningEffort: value("routingReasoningEffort"),
    isDefault: value("isDefault") ?? false,
  };
}
