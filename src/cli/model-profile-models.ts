import { bounded, SETUP_TIMEOUT_MS } from "../harness/deadlines.js";
import { profileOptions } from "../harness/profile.js";
import {
  resolveProfileHarness,
  ModelProfileConfigurationError,
  type HarnessCatalog,
} from "../harness/selection.js";
import type { HarnessAdapter } from "../harness/adapter.js";
import type { AvailableModel } from "../review/model-catalog.js";
import type { ModelProfileRecord } from "../storage/contract/index.js";
import type { ResolvedModelProfileUpsertInput } from "../storage/model-profile-upsert.js";
import { CliError, type CliOutput, formatTable } from "./output.js";

export interface ModelValidationResult {
  readonly status:
    "validated" | "not_required" | "ignored_missing" | "ignored_unavailable";
  readonly checkedModels: readonly string[];
  readonly missingModels: readonly string[];
}

interface ModelCatalogDependencies {
  readonly output: CliOutput;
  readonly adapter: HarnessAdapter;
}

export async function listAvailableModels(
  profile: ModelProfileRecord | null,
  authToken: string | null,
  dependencies: ModelCatalogDependencies,
): Promise<number> {
  const options = profileOptions(profile, dependencies.adapter);
  if (dependencies.adapter.profile.supportsDiscovery?.(options) === false) {
    throw new CliError(
      "model_catalog_unavailable",
      `Model discovery is unavailable for ${profile ? `profile "${profile.name}"` : dependencies.adapter.displayName}.`,
      profile ? { profileName: profile.name } : undefined,
    );
  }

  let models: AvailableModel[];
  try {
    models = await bounded("model discovery", SETUP_TIMEOUT_MS, (signal) =>
      dependencies.adapter.listModels({
        signal,
        options,
        authToken: authToken ?? profile?.authToken ?? null,
      }),
    );
  } catch {
    throw new CliError(
      "model_catalog_unavailable",
      `The ${dependencies.adapter.displayName} model catalog could not be loaded with the selected credentials.`,
      profile ? { profileName: profile.name } : undefined,
    );
  }

  dependencies.output.result(
    { source: dependencies.adapter.catalogSource, models },
    {
      pretty: formatAvailableModelsTable(models, dependencies.output),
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
      const adapter = resolveProfileHarness(profile, catalog);
      const validation = await validateProfileModels(profile, false, {
        adapter,
        output,
      });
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
  dependencies: ModelCatalogDependencies,
): Promise<ModelValidationResult> {
  const checkedModels = [
    profile.reviewModel,
    profile.textGenerationModel,
    profile.routingModel,
  ]
    .filter((model): model is string => model !== null)
    .filter((model, index, models) => models.indexOf(model) === index)
    .toSorted(compareStrings);

  if (checkedModels.length === 0) {
    return {
      status: "not_required",
      checkedModels,
      missingModels: [],
    };
  }

  const options = profileOptions(profile, dependencies.adapter);
  if (dependencies.adapter.profile.supportsDiscovery?.(options) === false) {
    return handleUnavailableModelValidation(
      profile.name,
      checkedModels,
      ignoreMissingModel,
      dependencies.output,
    );
  }

  let availableModels: AvailableModel[];
  try {
    availableModels = await bounded(
      "model discovery",
      SETUP_TIMEOUT_MS,
      (signal) =>
        dependencies.adapter.listModels({
          signal,
          options,
          authToken: profile.authToken ?? null,
        }),
    );
  } catch {
    return handleUnavailableModelValidation(
      profile.name,
      checkedModels,
      ignoreMissingModel,
      dependencies.output,
    );
  }

  const textModel = profile.textGenerationModel ?? profile.reviewModel;
  for (const [model, effort] of [
    [profile.reviewModel, profile.reviewReasoningEffort],
    [textModel, profile.textGenerationReasoningEffort],
    [
      profile.routingModel ?? textModel,
      profile.routingReasoningEffort ?? profile.textGenerationReasoningEffort,
    ],
  ]) {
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
    dependencies.output.diagnostic(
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

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
