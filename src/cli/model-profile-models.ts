import { withHarnessTimeout, SETUP_TIMEOUT_MS } from "../harness/deadlines.js";
import { resolveProfileModels } from "../review/model-profiles.js";
import {
  resolveProfileHarness,
  ModelProfileConfigurationError,
  type HarnessCatalog,
} from "../harness/selection.js";
import type { AvailableModel, HarnessAdapter } from "../harness/adapter.js";
import type { ModelProfileRecord } from "../storage/contract/index.js";
import type { ResolvedModelProfileUpsertInput } from "../storage/model-profile-upsert.js";
import { CliError, type CliOutput, formatTable } from "./output.js";

export interface ModelValidationResult {
  readonly status:
    "validated" | "not_required" | "ignored_missing" | "ignored_unavailable";
  readonly checkedModels: readonly string[];
  readonly missingModels: readonly string[];
}

async function discoverModels(
  profile: ResolvedModelProfileUpsertInput | null,
  catalog: HarnessCatalog<HarnessAdapter>,
  authToken: string | null = profile?.authToken ?? null,
) {
  const { adapter, options } = resolveProfileHarness(profile, catalog);
  if (adapter.profile.supportsDiscovery?.(options) === false)
    return { adapter, status: "unsupported" as const };
  try {
    const models = await withHarnessTimeout(
      "model discovery",
      SETUP_TIMEOUT_MS,
      (signal) => adapter.listModels({ signal, options, authToken }),
    );
    return { adapter, status: "available" as const, models };
  } catch {
    // Provider errors can contain credentials. Only expose the failure category.
    return { adapter, status: "unavailable" as const };
  }
}

export async function listAvailableModels(
  profile: ModelProfileRecord | null,
  catalog: HarnessCatalog<HarnessAdapter>,
  output: CliOutput,
  authToken?: string | null,
): Promise<number> {
  const { status, adapter, models } = await discoverModels(
    profile,
    catalog,
    authToken,
  );
  if (status !== "available") {
    throw new CliError(
      "model_catalog_unavailable",
      status === "unsupported"
        ? `Model discovery is unavailable for ${profile ? `profile "${profile.name}"` : adapter.displayName}.`
        : `The ${adapter.displayName} model catalog could not be loaded with the selected credentials.`,
      profile ? { profileName: profile.name } : undefined,
    );
  }
  output.result(
    { source: adapter.catalogSource, models },
    {
      pretty: formatAvailableModelsTable(models, output),
      plain: models.map(formatAvailableModelPlain).join("\n"),
    },
  );
  return 0;
}

export async function checkModelProfiles(
  profiles: readonly ModelProfileRecord[],
  catalog: HarnessCatalog<HarnessAdapter>,
  output: CliOutput,
): Promise<number> {
  const results = [];
  for (const profile of profiles) {
    const name = profile.name;
    const effectiveHarness = profile.harness ?? catalog.defaultHarness;
    try {
      const validation = await validateProfileModels(
        profile,
        false,
        catalog,
        output,
      );
      results.push({ name, effectiveHarness, ok: true, validation });
    } catch (error) {
      if (
        !(error instanceof CliError) &&
        !(error instanceof ModelProfileConfigurationError)
      ) {
        throw error;
      }
      results.push({ name, effectiveHarness, ok: false, error: error.message });
    }
  }
  const lines =
    results
      .map(
        (row) => `${row.name} (${row.effectiveHarness}): ${row.error ?? "OK"}`,
      )
      .join("\n") || "No model profiles configured.";
  output.result(results, { pretty: lines, plain: lines });
  return results.every((row) => row.ok) ? 0 : 1;
}

export async function validateProfileModels(
  profile: ResolvedModelProfileUpsertInput,
  ignoreMissingModel: boolean,
  catalog: HarnessCatalog<HarnessAdapter>,
  output: CliOutput,
): Promise<ModelValidationResult> {
  const resolved = resolveProfileModels(profile);
  const selections = [
    [resolved.reviewModel, resolved.reviewReasoningEffort],
    [resolved.textGenerationModel, resolved.textGenerationReasoningEffort],
    [resolved.routingModel, resolved.routingReasoningEffort],
  ] as const;
  const checkedModels = [
    ...new Set(
      selections.map(([model]) => model).filter((model) => model !== null),
    ),
  ].sort();
  if (checkedModels.length === 0) {
    resolveProfileHarness(profile, catalog);
    return { status: "not_required", checkedModels, missingModels: [] };
  }
  const { models: availableModels } = await discoverModels(profile, catalog);
  if (!availableModels) {
    return handleUnavailableModelValidation(
      profile.name,
      checkedModels,
      ignoreMissingModel,
      output,
    );
  }
  for (const [model, effort] of selections) {
    const supported = availableModels.find(
      (entry) => entry.id === model,
    )?.supportedReasoningEfforts;
    if (effort && supported?.length && !supported.includes(effort))
      throw new CliError(
        "unsupported_reasoning_effort",
        `Model "${model}" does not support reasoning effort "${effort}".`,
      );
  }
  const availableIds = new Set(availableModels.map((model) => model.id));
  const missingModels = checkedModels.filter(
    (model) => !availableIds.has(model),
  );
  if (missingModels.length === 0) {
    return { status: "validated", checkedModels, missingModels };
  }

  if (!ignoreMissingModel) {
    throw new CliError(
      "model_not_found",
      `Model profile "${profile.name}" uses models that were not found: ${missingModels.join(", ")}. Run "model-profile available-models" with the same credentials (using --model-profile or --auth-token when needed) to inspect available model IDs. Use --ignore-missing-model to ignore this error if you are sure the models are valid and available.`,
      { profileName: profile.name, missingModels },
    );
  }

  for (const model of missingModels) {
    output.diagnostic(
      "warning",
      `Model "${model}" was not found, but --ignore-missing-model was provided, so this result was ignored.`,
    );
  }
  return { status: "ignored_missing", checkedModels, missingModels };
}

function handleUnavailableModelValidation(
  profileName: string,
  checkedModels: readonly string[],
  ignoreMissingModel: boolean,
  output: CliOutput,
): ModelValidationResult {
  if (!ignoreMissingModel) {
    throw new CliError(
      "model_validation_unavailable",
      `Model availability could not be verified for profile "${profileName}".`,
      { profileName },
    );
  }

  for (const model of checkedModels) {
    output.diagnostic(
      "warning",
      `Model "${model}" availability could not be verified, but --ignore-missing-model was provided, so this result was ignored.`,
    );
  }
  return {
    status: "ignored_unavailable",
    checkedModels,
    missingModels: [],
  };
}

function formatAvailableModelsTable(
  models: readonly AvailableModel[],
  output: CliOutput,
): string {
  return formatTable(
    models,
    [
      { header: "Model", value: (model) => model.id },
      { header: "Name", value: (model) => model.name },
      {
        header: "Reasoning",
        value: (model) => model.supportedReasoningEfforts.join(", ") || null,
      },
      {
        header: "Default effort",
        value: (model) => model.defaultReasoningEffort,
      },
      { header: "Vision", value: (model) => model.supportsVision },
    ],
    output.columns,
    {
      header: (value) => output.style("strong", value),
      separator: (value) => output.style("muted", value),
    },
  );
}

function formatAvailableModelPlain(model: AvailableModel): string {
  return [
    model.id,
    model.name,
    model.supportedReasoningEfforts.join(","),
    model.defaultReasoningEffort ?? "",
    String(model.supportsVision),
  ].join("\t");
}
