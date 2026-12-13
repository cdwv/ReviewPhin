import { profileGlobalFlags, profileAddFlags } from "./profile.js";
import type {
  HarnessDefinition,
  HarnessAdapter,
  HarnessRegistration,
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
  const units = new Map<string, string>();
  const reserved = new Set([
    ...profileGlobalFlags,
    ...profileAddFlags,
    "model-profile",
    "constructor",
    "prototype",
  ]);
  for (const entry of entries) {
    for (const field of Object.keys(entry.profile.schema.shape)) {
      if (
        !/^[a-z][a-z0-9-]*$/.test(field) ||
        field.startsWith("clear-") ||
        reserved.has(field) ||
        reserved.has("clear-" + field)
      )
        throw new Error("Invalid or reserved harness flag --" + field);
    }
    for (const unit of entry.usageUnits) {
      const shape = JSON.stringify([
        unit.displayUnit,
        unit.unitsPerDisplayUnit,
        !!unit.deprecated,
      ]);
      if (
        !unit.id ||
        !unit.displayUnit ||
        !Number.isSafeInteger(unit.unitsPerDisplayUnit) ||
        unit.unitsPerDisplayUnit < 1 ||
        (units.has(unit.id) && units.get(unit.id) !== shape)
      )
        throw new Error("Invalid or conflicting usage unit " + unit.id);
      units.set(unit.id, shape);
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
