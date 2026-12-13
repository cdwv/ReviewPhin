import type { HarnessAdapter } from "./adapter.js";
import type { HarnessCatalog } from "./selection.js";
import type { AppConfig } from "../config.js";
import { CopilotHarness } from "./copilot/copilot-harness.js";
import type { ModelCatalogClientFactory } from "./copilot/model-catalog.js";

export function createHarnessCatalog(
  config: AppConfig,
  catalogClientFactory?: ModelCatalogClientFactory,
): HarnessCatalog<HarnessAdapter> {
  return {
    defaultHarness: config.defaultHarness,
    adapters: [
      new CopilotHarness(
        {
          cliPath: config.copilotCliPath,
          logLevel: config.copilotSdkLogLevel,
        },
        catalogClientFactory,
      ),
    ],
  };
}
