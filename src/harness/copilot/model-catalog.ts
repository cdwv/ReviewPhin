import {
  CopilotClient,
  RuntimeConnection,
  type CopilotClientOptions,
  type ModelInfo,
} from "@github/copilot-sdk";

import type { AvailableModel } from "../../review/model-catalog.js";

export interface ModelCatalogClient {
  start(): Promise<void>;
  listModels(): Promise<ModelInfo[]>;
  stop(): Promise<Error[]>;
  forceStop?(): Promise<void>;
}

export type ModelCatalogClientFactory = (
  options: CopilotClientOptions,
) => ModelCatalogClient;

export interface DiscoverAvailableModelsInput {
  readonly signal?: AbortSignal;
  readonly authToken?: string | null | undefined;
  readonly cliPath?: string | undefined;
  readonly logLevel?: CopilotClientOptions["logLevel"] | undefined;
}

export async function discoverAvailableModels(
  input: DiscoverAvailableModelsInput,
  createClient: ModelCatalogClientFactory = (options) =>
    new CopilotClient(options),
): Promise<AvailableModel[]> {
  const client = createClient({
    ...(input.authToken ? { gitHubToken: input.authToken } : {}),
    ...(input.cliPath
      ? { connection: RuntimeConnection.forStdio({ path: input.cliPath }) }
      : {}),
    ...(input.logLevel ? { logLevel: input.logLevel } : {}),
  });

  const abort = () => {
    void client.forceStop?.().catch(() => {});
  };
  input.signal?.addEventListener("abort", abort, { once: true });
  let models: ModelInfo[] = [];
  let operationError: Error | undefined;
  try {
    input.signal?.throwIfAborted();
    await client.start();
    input.signal?.throwIfAborted();
    models = await client.listModels();
  } catch (error: unknown) {
    operationError = asError(error);
  }

  let cleanupError: Error | undefined;
  try {
    const stopErrors = await client.stop();
    if (stopErrors.length > 0) {
      cleanupError = new AggregateError(
        stopErrors,
        "Copilot model catalog client did not stop cleanly",
      );
    }
  } catch (error: unknown) {
    cleanupError = asError(error);
  } finally {
    input.signal?.removeEventListener("abort", abort);
  }

  if (operationError !== undefined) {
    throw operationError;
  }
  if (cleanupError !== undefined) {
    throw cleanupError;
  }

  return models.map(summarizeModel).toSorted(compareModelsById);
}

function compareModelsById(
  left: AvailableModel,
  right: AvailableModel,
): number {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function summarizeModel(model: ModelInfo): AvailableModel {
  return {
    id: model.id,
    name: model.name,
    supportedReasoningEfforts: [...(model.supportedReasoningEfforts ?? [])],
    defaultReasoningEffort: model.defaultReasoningEffort ?? null,
    supportsVision: model.capabilities.supports.vision,
  };
}
