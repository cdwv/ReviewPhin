import { z } from "zod";

import type {
  ModelProfileRecord,
  UpsertModelProfileInput,
} from "../storage/contract/index.js";
import {
  legacyProfileSettings,
  legacyProfilePatch,
} from "./copilot/legacy-profile.js";

export type HarnessOptions = Readonly<
  Record<string, string | number | boolean>
>;

export interface HarnessProfile {
  /** Keys double as CLI flags. Only public, JSON-safe scalar settings belong here. */
  schema: z.ZodObject<Record<string, z.ZodType>>;
  clears?: Readonly<Record<string, readonly string[]>>;
  validate?(
    options: HarnessOptions,
    reviewModel: string | null,
  ): string | undefined;
  supportsDiscovery?(options: HarnessOptions): boolean;
  /** By default any settings change requires an explicit credential decision. */
  credentialScope?(this: void, options: HarnessOptions): string;
  legacyColumns?(
    options: HarnessOptions,
  ): Pick<ProfileFields, "providerBaseUrl" | "providerType" | "wireApi">;
  describe?(options: HarnessOptions): HarnessOptions;
}

export class ModelProfileConfigurationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ModelProfileConfigurationError";
  }
}

export type ProfileFields = Pick<
  ModelProfileRecord,
  | "name"
  | "harness"
  | "authToken"
  | "harnessConfigJson"
  | "providerBaseUrl"
  | "providerType"
  | "wireApi"
  | "reviewModel"
>;

const envelopeSchema = z.strictObject({
  harness: z.string().min(1),
  options: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
});

function readStoredSettings(profile: ProfileFields) {
  if (profile.harnessConfigJson != null) {
    try {
      return envelopeSchema.parse(JSON.parse(profile.harnessConfigJson));
    } catch {
      throw new ModelProfileConfigurationError(
        `Invalid harness settings for model profile "${profile.name}"`,
      );
    }
  }
  return legacyProfileSettings(profile);
}

export type ProfileAdapter = { id: string; profile: HarnessProfile };

export function profileOptions(
  profile: ProfileFields | null,
  adapter: ProfileAdapter,
): HarnessOptions {
  return validateHarnessOptions(
    profile,
    adapter,
    profile && readStoredSettings(profile),
  );
}

function validateHarnessOptions(
  profile: ProfileFields | null,
  adapter: ProfileAdapter,
  settings: { harness: string; options: HarnessOptions } | null,
): HarnessOptions {
  const error = (reason: string) =>
    new ModelProfileConfigurationError(
      `${profile ? `Model profile "${profile.name}"` : "Default configuration"} cannot use harness "${adapter.id}": ${reason}`,
    );
  if (settings && settings.harness !== adapter.id) {
    throw error(
      `settings or credentials belong to another harness. Clear them explicitly with --clear-harness-options and --clear-auth-token`,
    );
  }
  const options = settings?.options ?? {};
  const result = adapter.profile.schema.strict().safeParse(options);
  if (!result.success) {
    const fields = result.error.issues
      .map((i) => i.path[0])
      .filter(
        (key) =>
          typeof key === "string" &&
          Object.hasOwn(adapter.profile.schema.shape, key),
      );
    throw error(
      "invalid harness options" +
        fields.map((key) => " --" + String(key)).join(""),
    );
  }
  const values = envelopeSchema.shape.options.safeParse(result.data);
  if (!values.success) throw error("invalid harness option type");
  const problem = adapter.profile.validate?.(
    values.data,
    profile?.reviewModel ?? null,
  );
  if (problem) throw error(problem);
  return values.data;
}

export type ProfileUpdate = Omit<
  UpsertModelProfileInput,
  "harnessConfigJson"
> & {
  harnessOptions?: Record<string, string | boolean | number | null>;
  clearHarnessOptions?: boolean;
};

// The validated options are authoritative when a storage adapter also supplies
// older provider columns. Redaction must use the endpoint the harness will call.
export function providerFields(
  adapter: ProfileAdapter,
  options: HarnessOptions,
) {
  return (
    adapter.profile.legacyColumns?.(options) ?? {
      providerBaseUrl: null,
      providerType: null,
      wireApi: null,
    }
  );
}

export function resolveHarnessSettings(
  existing: ProfileFields | null,
  resolved: ProfileFields,
  input: ProfileUpdate,
  adapter: ProfileAdapter,
) {
  const id = adapter.id;
  const reset =
    input.clearHarnessOptions &&
    (!existing?.authToken || input.authToken !== undefined);
  const old = !reset && existing ? readStoredSettings(existing) : null;
  const patch: Record<string, string | number | boolean | null> = {
    ...input.harnessOptions,
    ...legacyProfilePatch(input),
  };
  const options: Record<string, string | number | boolean> =
    input.clearHarnessOptions ? {} : { ...old?.options };
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(adapter.profile.schema.shape, key))
      throw new ModelProfileConfigurationError(
        "Unsupported harness option --" + key,
      );
    if (value !== null) options[key] = value;
    else {
      delete options[key];
      for (const field of adapter.profile.clears?.[key] ?? []) {
        if (patch[field] != null)
          throw new ModelProfileConfigurationError(
            `Cannot combine --clear-${key} with --${field}`,
          );
        delete options[field];
      }
    }
  }
  if (
    old &&
    old.harness !== id &&
    !input.clearHarnessOptions &&
    Object.keys(old.options).length
  ) {
    throw new ModelProfileConfigurationError(
      `Model profile "${input.name}" cannot use harness "${id}": settings belong to another harness. Use --clear-harness-options.`,
    );
  }
  const parsed = validateHarnessOptions(resolved, adapter, {
    harness: id,
    options,
  });
  const scope =
    adapter.profile.credentialScope ??
    ((values: HarnessOptions) =>
      JSON.stringify(
        Object.entries(values).sort(([a], [b]) => a.localeCompare(b)),
      ));
  if (
    existing?.authToken &&
    input.authToken === undefined &&
    (old?.harness !== id || scope(old.options) !== scope(parsed))
  ) {
    throw new ModelProfileConfigurationError(
      "Changing the harness or credential destination requires --auth-token or --clear-auth-token",
    );
  }
  return {
    ...providerFields(adapter, parsed),
    harnessConfigJson:
      resolved.authToken || Object.keys(parsed).length
        ? JSON.stringify({ harness: id, options: parsed })
        : null,
  };
}
