import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import {
  codexExecutable,
  codexEnvironment,
} from "../src/harness/codex/process.js";
import { createCodexHarness } from "../src/harness/codex/codex-harness.js";

it.runIf(process.env.REVIEWPHIN_CODEX_TESTS === "1")(
  "checks the Docker-pinned app server schema and handshake without a model request",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "reviewphin-offline-"));
    try {
      const command = process.env.CODEX_CLI_PATH ?? "codex";
      const cli = codexExecutable(command);
      const options = {
        cwd: home,
        env: codexEnvironment(home),
        windowsHide: true,
        timeout: 15000,
      };
      const version = (await readFile("Dockerfile", "utf8")).match(
        /ARG CODEX_CLI_VERSION=([\d.]+)/,
      )?.[1];
      expect(execFileSync(cli, ["--version"], options).toString().trim()).toBe(
        "codex-cli " + version,
      );
      execFileSync(
        cli,
        ["app-server", "generate-json-schema", "--experimental", "--out", home],
        options,
      );
      const schema = await readFile(
        join(home, "codex_app_server_protocol.schemas.json"),
        "utf8",
      );
      for (const name of [
        "initialize",
        "thread/start",
        "dynamicTools",
        "turn/start",
        "turn/interrupt",
        "item/tool/call",
        "item/completed",
        "turn/completed",
        "thread/tokenUsage/updated",
        "model/list",
        "account/login/start",
        "config/read",
      ])
        expect(schema).toContain('"' + name + '"');
      await writeFile(
        join(home, "config.toml"),
        'model_provider="fixture"\n[model_providers.fixture]\nname="Offline"\nbase_url="http://127.0.0.1:1/v1"\nwire_api="responses"\n',
      );
      const harness = createCodexHarness({ command, home, ripgrep: "rg" });
      const models = await harness.listModels({
        signal: AbortSignal.timeout(15000),
        authToken: null,
        options: {},
      });
      expect(models.length).toBeGreaterThan(0);
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 5 });
    }
  },
  45000,
);
