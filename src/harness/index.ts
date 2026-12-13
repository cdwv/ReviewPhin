import type {
  HarnessDefinition,
  HarnessAdapter,
  HarnessRegistration,
  HarnessUsageUnit,
} from "./adapter.js";
import type { HarnessCatalog } from "./selection.js";
import type { AppConfig } from "../config.js";
import { copilotDefinition } from "./copilot/definition.js";

// Keep configuration and reporting available without loading an SDK.
export const registeredHarnesses: readonly HarnessRegistration[] = [
  copilotDefinition,
];

export function validateHarnesses(entries: readonly HarnessDefinition[]) {
  for (const field of [
    "id",
    "providerName",
    "metricsName",
    "logDirectoryName",
  ] as const) {
    const seen = new Set<string>();
    for (const entry of entries) {
      const value = entry[field];
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(value) || seen.has(value))
        throw new Error("Invalid or duplicate harness " + field + ": " + value);
      seen.add(value);
    }
  }
  if (entries.filter((h) => h.acceptsUnmarkedLogs).length > 1)
    throw new Error("Ambiguous unmarked harness logs");
  const units = new Map<string, HarnessUsageUnit>();
  for (const entry of entries) {
    for (const unit of entry.usageUnits) {
      const previous = units.get(unit.id);
      if (
        !unit.id ||
        !unit.displayUnit ||
        !Number.isSafeInteger(unit.unitsPerDisplayUnit) ||
        unit.unitsPerDisplayUnit < 1 ||
        (previous &&
          (previous.displayUnit !== unit.displayUnit ||
            previous.unitsPerDisplayUnit !== unit.unitsPerDisplayUnit ||
            !!previous.deprecated !== !!unit.deprecated))
      )
        throw new Error("Invalid or conflicting usage unit " + unit.id);
      units.set(unit.id, unit);
    }
  }
}
validateHarnesses(registeredHarnesses);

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
      registeredHarnesses.map(async (entry) => {
        const adapter = await entry.create(
          config.harnessSettings?.[entry.id] ?? {},
        );
        for (const field of [
          "id",
          "providerName",
          "metricsName",
          "logDirectoryName",
          "profile",
          "usageUnits",
          "capabilities",
          "acceptsUnmarkedLogs",
          "catalogSource",
          "displayName",
        ] as const) {
          if (adapter[field] !== entry[field])
            throw new Error(
              "Harness factory mismatch for " + entry.id + "." + field,
            );
        }
        return adapter;
      }),
    ),
  };
}
