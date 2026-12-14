import { z } from "zod";

import type { HarnessDefinition } from "../harness/adapter.js";
import { requireHarness, type HarnessCatalog } from "../harness/selection.js";
import type { ProfileUpdate } from "../harness/profile.js";

type Flags = Record<string, string | boolean>;

const model = z.string().min(1).nullable().exactOptional().describe("name");
const efforts = z.enum(["low", "medium", "high", "xhigh"]);
const effort = efforts
  .nullable()
  .exactOptional()
  .describe(efforts.options.join("|"));
const sharedFields = z.object({
  harness: z.string().trim().min(1).nullable().exactOptional().describe("id"),
  authToken: z.string().min(1).nullable().exactOptional().describe("token"),
  reviewModel: model,
  textGenerationModel: model,
  reviewReasoningEffort: effort,
  textGenerationReasoningEffort: effort,
  routingModel: model,
  routingReasoningEffort: effort,
});
const sharedOptions = Object.entries(sharedFields.shape).map(
  ([field, schema]) => ({
    field,
    flag: field.replace(/[A-Z]/g, (letter) => "-" + letter.toLowerCase()),
    description: schema.description,
  }),
);
const sharedFlagNames = sharedOptions.map(({ flag }) => flag);
const profileGlobalFlags = [
  "help",
  "json",
  "output",
  "sqlite-database-path",
  "storage-provider-module",
];
const profileAddFlags = [
  ...sharedFlagNames,
  ...sharedFlagNames.map((key) => "clear-" + key),
  "name",
  "default",
  "ignore-missing-model",
  "clear-harness-options",
];

export function validateProfileOptionNames(
  entries: readonly HarnessDefinition[],
) {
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
  }
}

export function validateProfileFlags(
  action: string,
  options: Flags,
  fields: string[] = [],
) {
  const flags: Record<string, string[]> = {
    add: [...profileAddFlags, ...fields, ...fields.map((k) => "clear-" + k)],
    "available-models": ["model-profile", "harness", "auth-token"],
    check: ["name"],
    list: [],
    remove: ["name"],
    "set-default": ["name"],
    "clear-default": [],
  };
  if (!Object.hasOwn(flags, action)) return;
  const allowed = new Set([...profileGlobalFlags, ...flags[action]!]);
  for (const [key, value] of Object.entries(options)) {
    if (!allowed.has(key))
      throw new Error(`Unknown option --${key} for model-profile ${action}`);
    if (
      key.startsWith("clear-") ||
      key === "default" ||
      key === "ignore-missing-model"
    ) {
      if (value !== true && value !== "true" && value !== "false")
        throw new Error(`Expected true or false for --${key}`);
    }
  }
  for (const key of [...sharedFlagNames, ...fields]) {
    if (Object.hasOwn(options, key) && Object.hasOwn(options, "clear-" + key))
      throw new Error(`Cannot use --${key} and --clear-${key} together`);
  }
}

function isEnabled(value: string | boolean | undefined) {
  return value === true || value === "true";
}

export function parseProfileUpdate(
  name: string,
  existingHarness: string | null,
  options: Flags,
  catalog: HarnessCatalog<HarnessDefinition>,
) {
  const values: Record<string, unknown> = {};
  for (const { field, flag } of sharedOptions) {
    if (options[flag] !== undefined) values[field] = options[flag];
    if (isEnabled(options["clear-" + flag])) values[field] = null;
  }
  const fields = sharedFields.parse(values);
  const pin = fields.harness === undefined ? existingHarness : fields.harness;
  const adapter = requireHarness(
    catalog.adapters,
    pin ?? catalog.defaultHarness,
    name,
  );
  const update: ProfileUpdate = {
    name,
    ...fields,
    harnessOptions: readHarnessFlags(adapter, options),
    clearHarnessOptions: isEnabled(options["clear-harness-options"]),
  };
  if (
    fields.routingModel === null &&
    fields.routingReasoningEffort === undefined
  )
    update.routingReasoningEffort = null;
  if (options.default !== undefined)
    update.isDefault = isEnabled(options.default);
  return {
    update,
    ignoreMissingModel: isEnabled(options["ignore-missing-model"]),
  };
}

function readHarnessFlags(adapter: HarnessDefinition, options: Flags) {
  const fields = Object.keys(adapter.profile.schema.shape);
  validateProfileFlags("add", options, fields);
  const values: Record<string, string | null> = {};
  for (const key of fields) {
    const value = options[key];
    if (value === true || value === false)
      throw new Error(`--${key} requires a value`);
    if (value !== undefined) values[key] = value;
    if (isEnabled(options["clear-" + key])) values[key] = null;
  }
  return values;
}

export function profileAddHelp(
  adapters: readonly HarnessDefinition[],
  selected: string | boolean | undefined,
) {
  const entries =
    selected === undefined
      ? adapters
      : [requireHarness(adapters, String(selected), null)];
  const harnessLines = entries.map((adapter) => {
    const params = Object.entries(adapter.profile.schema.shape).map(
      ([key, schema]) => {
        const flag = `--${key} <${schema.description ?? "value"}>`;
        return schema.safeParse(undefined).success
          ? `[${flag} | --clear-${key}]`
          : flag;
      },
    );
    return `model-profile add --name <name> --harness ${adapter.id} ${params.join(" ")}`.trim();
  });

  const common = sharedOptions.map(({ flag, description }) => {
    const option = "--" + flag + " <" + description + ">";
    return flag === "harness"
      ? "[" + option + " | --clear-harness] [--clear-harness-options]"
      : "[" + option + "] [--clear-" + flag + "]";
  });
  return [
    [
      "model-profile add --name <name>",
      ...common,
      "[--default] [--ignore-missing-model] [--sqlite-database-path <path>] [--storage-provider-module <module>]",
    ].join(" "),
    ...harnessLines,
  ];
}
