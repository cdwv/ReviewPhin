import type { ModelProfileRecord } from "../storage/contract/index.js";
import type { HarnessAdapter } from "./adapter.js";
import { copilotDefinition } from "./copilot/definition.js";

type Definition = Pick<HarnessAdapter, "id" | "capabilities">;
export interface HarnessCatalog<T extends Definition = Definition> {
  readonly defaultHarness: string;
  readonly adapters: readonly T[];
}

export const defaultHarnessCatalog: HarnessCatalog = {
  defaultHarness: copilotDefinition.id,
  adapters: [copilotDefinition],
};

export class ModelProfileConfigurationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ModelProfileConfigurationError";
  }
}

export function requireHarness<T extends Definition>(
  adapters: readonly T[],
  id: string,
  profileName: string | null,
): T {
  const adapter = adapters.find((candidate) => candidate.id === id);
  if (!adapter) {
    const source = profileName
      ? `Model profile "${profileName}"`
      : "Model configuration";
    throw new ModelProfileConfigurationError(
      `${source} requests unknown harness "${id}"`,
    );
  }
  return adapter;
}

type ProfileFields = Pick<
  ModelProfileRecord,
  | "name"
  | "harness"
  | "providerBaseUrl"
  | "providerType"
  | "wireApi"
  | "reviewModel"
>;

export function resolveProfileHarness<T extends Definition>(
  profile: ProfileFields,
  catalog: HarnessCatalog<T>,
): T {
  const id = profile.harness ?? catalog.defaultHarness;
  const adapter = requireHarness(catalog.adapters, id, profile.name);
  const { capabilities } = adapter;
  const problems: string[] = [];
  if (profile.providerBaseUrl) {
    if (!capabilities.providerBaseUrl) problems.push("unsupported --base-url");
    if (!profile.reviewModel)
      problems.push("custom providers require --review-model");
  } else {
    if (profile.providerType)
      problems.push("provider type requires --base-url");
    if (profile.wireApi) problems.push("wire api requires --base-url");
  }
  if (
    profile.providerType &&
    !capabilities.providerTypes.includes(profile.providerType)
  )
    problems.push(`unsupported --provider-type "${profile.providerType}"`);
  if (profile.wireApi && !capabilities.wireApis.includes(profile.wireApi))
    problems.push(`unsupported --wire-api "${profile.wireApi}"`);
  if (problems.length) {
    throw new ModelProfileConfigurationError(
      `Model profile "${profile.name}" cannot use harness "${id}": ${problems.join("; ")}`,
    );
  }
  return adapter;
}
