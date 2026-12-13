import {
  legacyProfileSettings,
  legacyProfilePatch,
} from "./copilot/legacy-profile.js";
export { legacyProfilePatch };
import { z } from "zod";
import type { ModelProfileRecord } from "../storage/contract/index.js";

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

export function storedSettings(profile: ProfileFields) {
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

export function profileOptions(
  profile: ProfileFields | null,
  adapter: { id: string; profile: HarnessProfile },
): HarnessOptions {
  const settings = profile && storedSettings(profile);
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

export const sharedProfileFields = [
  "harness",
  "auth-token",
  "review-model",
  "text-generation-model",
  "routing-model",
  "routing-reasoning-effort",
  "review-reasoning-effort",
  "text-generation-reasoning-effort",
];
export const profileGlobalFlags = [
  "help",
  "json",
  "output",
  "sqlite-database-path",
  "storage-provider-module",
];
export const profileAddFlags = [
  ...sharedProfileFields,
  ...sharedProfileFields.map((key) => "clear-" + key),
  "name",
  "default",
  "ignore-missing-model",
  "clear-harness-options",
];
