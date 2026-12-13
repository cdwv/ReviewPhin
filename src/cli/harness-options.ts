import type { HarnessDefinition } from "../harness/adapter.js";
import {
  sharedProfileFields,
  profileAddFlags,
  profileGlobalFlags,
} from "../harness/profile.js";
import { requireHarness } from "../harness/selection.js";

type Flags = Record<string, string | boolean>;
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
  for (const key of [...sharedProfileFields, ...fields]) {
    if (Object.hasOwn(options, key) && Object.hasOwn(options, "clear-" + key))
      throw new Error(`Cannot use --${key} and --clear-${key} together`);
  }
}

export function readHarnessFlags(adapter: HarnessDefinition, options: Flags) {
  const fields = Object.keys(adapter.profile.schema.shape);
  validateProfileFlags("add", options, fields);
  const values: Record<string, string | null> = {};
  for (const key of fields) {
    const value = options[key];
    if (value === true || value === false)
      throw new Error(`--${key} requires a value`);
    if (value !== undefined) values[key] = value;
    if (String(options["clear-" + key]) === "true") values[key] = null;
  }
  return values;
}

export function harnessHelp(
  adapters: readonly HarnessDefinition[],
  selected: string | boolean | undefined,
) {
  const entries =
    selected === undefined
      ? adapters
      : [requireHarness(adapters, String(selected), null)];
  return entries.map((adapter) => {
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
}
