import type { Logger } from "pino";
import { generateCtdFromFieldsDescriptor } from "../flotiq-ctd-builder.js";
import {
  ctdNeedsUpdate,
  fetchExistingCtd,
  updateCtd,
} from "./migration-helpers.js";

export default async function ensureV009CtdsExist(
  apiKey: string,
  logger?: Logger,
): Promise<void> {
  const name = "model_profile";
  const existing = await fetchExistingCtd(name, apiKey, logger);
  if (!existing)
    throw new Error("Cannot migrate missing model_profile definition");
  const addition = generateCtdFromFieldsDescriptor(name, existing.label, {
    harnessConfigJson: {
      type: "string",
      label: "Harness settings",
      inputType: "textarea",
      required: false,
    },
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
  if (!next.metaDefinition.order.includes("harnessConfigJson"))
    next.metaDefinition.order.push("harnessConfigJson");
  if (ctdNeedsUpdate(existing, next))
    await updateCtd(name, next, apiKey, logger);
}
