import type {
  HarnessDefinition,
  HarnessAdapter,
  HarnessRegistration,
  HarnessUsageUnit,
} from "./adapter.js";
import type { HarnessCatalog } from "./selection.js";
import type { AppConfig } from "../config.js";
import { codexDefinition } from "./codex/definition.js";
import { copilotDefinition } from "./copilot/definition.js";

// Keep configuration and reporting available without loading an SDK.
export const registeredHarnesses: readonly HarnessRegistration[] = [
  copilotDefinition,
  codexDefinition,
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
  // The metrics CLI accepts both public IDs and historical storage names.
  const metricsNames = new Set(entries.map((entry) => entry.metricsName));
  const units = new Map<string, HarnessUsageUnit>();
  for (const entry of entries) {
    if (entry.id !== entry.metricsName && metricsNames.has(entry.id))
      throw new Error("Ambiguous harness metrics filter: " + entry.id);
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
        // Every public definition field must agree for offline and live use.
        for (const field of Object.keys(
          entry,
        ) as (keyof HarnessRegistration)[]) {
          if (field === "create" || field === "environment") continue;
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
