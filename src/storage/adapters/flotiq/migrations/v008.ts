import type { Flotiq } from "@flotiq/flotiq-api-sdk";
import type { Logger } from "pino";
import { generateCtdFromFieldsDescriptor } from "../flotiq-ctd-builder.js";
import {
  ctdNeedsUpdate,
  fetchExistingCtd,
  updateCtd,
} from "./migration-helpers.js";

export default async function ensureV008CtdsExist(
  apiKey: string,
  client: Flotiq,
  logger?: Logger,
): Promise<void> {
  const name = "model_profile";
  const existing = await fetchExistingCtd(name, apiKey, logger);
  if (!existing)
    throw new Error("Cannot migrate missing model_profile definition");
  const addition = generateCtdFromFieldsDescriptor(name, existing.label, {
    harness: { type: "string", label: "Harness", required: false },
  });
  const next = structuredClone(existing);
  const properties = next.schemaDefinition.allOf.find(
    (part) => part.properties,
  )?.properties;
  if (!properties) throw new Error("Missing properties in model_profile");
  Object.assign(
    properties,
    addition.schemaDefinition.allOf.find((part) => part.properties)!.properties,
  );
  Object.assign(
    next.metaDefinition.propertiesConfig,
    addition.metaDefinition.propertiesConfig,
  );
  if (!next.metaDefinition.order.includes("harness"))
    next.metaDefinition.order.push("harness");
  if (ctdNeedsUpdate(existing, next))
    await updateCtd(name, next, apiKey, logger);

  // Stable ID ordering keeps page membership unchanged as updates advance timestamps.
  const profiles = client.content.model_profile;
  for (let page = 1; ; page++) {
    const result = await profiles.list({
      page,
      limit: 100,
      order_by: "id",
      order_direction: "asc",
    });
    const batch = result.data
      .filter((profile) => !profile.harness)
      .map(({ internal: _internal, ...profile }) => ({
        ...profile,
        harness: "copilot",
      }));
    if (batch.length) {
      const updated = await profiles.batchUpdate(batch);
      if (updated.batch_error_count !== 0) {
        throw new Error(
          `Flotiq model profile harness backfill failed for ${updated.batch_error_count} record(s)`,
        );
      }
    }
    if (page >= result.total_pages || !result.data.length) break;
  }
}
