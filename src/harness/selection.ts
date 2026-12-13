import {
  ModelProfileConfigurationError,
  profileOptions,
  type ProfileFields,
} from "./profile.js";
import type { HarnessAdapter } from "./adapter.js";
export { ModelProfileConfigurationError };
export { defaultHarnessCatalog } from "./index.js";

type Definition = Pick<HarnessAdapter, "id" | "profile">;
export interface HarnessCatalog<T extends Definition = Definition> {
  readonly defaultHarness: string;
  readonly adapters: readonly T[];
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

export function resolveProfileHarness<T extends Definition>(
  profile: ProfileFields,
  catalog: HarnessCatalog<T>,
): T {
  const id = profile.harness ?? catalog.defaultHarness;
  const adapter = requireHarness(catalog.adapters, id, profile.name);
  profileOptions(profile, adapter);
  return adapter;
}
