import {
  ModelProfileConfigurationError,
  profileOptions,
  type ProfileFields,
  type ProfileAdapter,
} from "./profile.js";

export { ModelProfileConfigurationError };
export { defaultHarnessCatalog } from "./index.js";

export interface HarnessCatalog<T extends ProfileAdapter = ProfileAdapter> {
  readonly defaultHarness: string;
  readonly adapters: readonly T[];
}

export function requireHarness<T extends ProfileAdapter>(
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

export function resolveProfileHarness<T extends ProfileAdapter>(
  profile: ProfileFields | null,
  catalog: HarnessCatalog<T>,
) {
  const id = profile?.harness ?? catalog.defaultHarness;
  const adapter = requireHarness(catalog.adapters, id, profile?.name ?? null);
  return { adapter, options: profileOptions(profile, adapter) };
}
