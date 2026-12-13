import type { ProfileFields } from "../profile.js";
import type { UpsertModelProfileInput } from "../../storage/contract/index.js";

export function legacyProfileSettings(profile: ProfileFields) {
  // v008 and earlier only supported Copilot. Never infer ownership of an
  // existing secret from today's default, even on a floating profile.
  const options = legacyOptions(profile);
  return profile.authToken || Object.keys(options).length
    ? { harness: "copilot", options }
    : null;
}

export function legacyOptions(
  profile: Pick<ProfileFields, "providerBaseUrl" | "providerType" | "wireApi">,
) {
  return {
    ...(profile.providerBaseUrl != null
      ? { "base-url": profile.providerBaseUrl }
      : {}),
    ...(profile.providerType != null
      ? { "provider-type": profile.providerType }
      : {}),
    ...(profile.wireApi != null ? { "wire-api": profile.wireApi } : {}),
  };
}

// Older API callers can still use the typed v008 columns to patch a profile.
export function legacyProfilePatch(input: UpsertModelProfileInput) {
  return {
    ...(input.providerBaseUrl !== undefined
      ? { "base-url": input.providerBaseUrl }
      : {}),
    ...(input.providerType !== undefined
      ? { "provider-type": input.providerType }
      : {}),
    ...(input.wireApi !== undefined ? { "wire-api": input.wireApi } : {}),
  };
}
