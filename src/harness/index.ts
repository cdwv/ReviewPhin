import type { HarnessAdapter, HarnessRegistration } from "./adapter.js";
import type { HarnessCatalog } from "./selection.js";
import type { AppConfig } from "../config.js";
import { copilotDefinition } from "./copilot/definition.js";

// Keep configuration and reporting available without loading an SDK.
export const registeredHarnesses: readonly HarnessRegistration[] = [
  copilotDefinition,
];

export const defaultHarnessCatalog: HarnessCatalog = {
  defaultHarness: copilotDefinition.id,
  adapters: registeredHarnesses,
};

export async function createHarnessCatalog(
  config: AppConfig,
): Promise<HarnessCatalog<HarnessAdapter>> {
  return {
    defaultHarness: config.defaultHarness,
    adapters: await Promise.all(
      registeredHarnesses.map((entry) => entry.create(config)),
    ),
  };
}
