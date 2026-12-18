import { rm } from "node:fs/promises";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import { z } from "zod";
import { runCli, runCliEntry } from "../src/cli.js";
import { createStringWriter } from "../src/cli/output.js";
import { CopilotHarness } from "../src/harness/copilot/copilot-harness.js";
import { validateProfileOptionNames } from "../src/cli/model-profile-options.js";
import { validateHarnesses } from "../src/harness/index.js";
import { resolveProfileHarness } from "../src/harness/selection.js";
import { loadConfig } from "../src/config.js";
import { setupHarness } from "./helpers/harness.js";
import { openSqliteTestStorage } from "./helpers/storage.js";

async function setup() {
  const { root, adapter } = await setupHarness();
  const file = join(root, "profiles.sqlite");
  const listModels = vi.fn(async () => [
    {
      id: "fixture",
      name: "Fixture",
      supportedReasoningEfforts: ["low"],
      defaultReasoningEffort: null,
      supportsVision: false,
    },
  ]);
  const native = new CopilotHarness();
  native.listModels = vi.fn(async () => []);
  const catalog = {
    defaultHarness: "copilot",
    adapters: [native, { ...adapter, listModels }],
  };
  let stdout = "";
  const createHarnessCatalog = vi.fn(async () => catalog);
  async function run(...args: string[]) {
    stdout = "";
    await runCli(
      ["model-profile", ...args, "--sqlite-database-path", file, "--json"],
      {
        harnessDefinitions: catalog.adapters,
        createHarnessCatalog,
        stdout: createStringWriter((text) => (stdout += text)),
      },
    );
    return stdout;
  }
  return {
    run,
    catalog,
    listModels,
    native,
    createHarnessCatalog,
    file,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

it("keeps error help scoped to a known harness and preserves unknown harness errors", async ({
  onTestFinished,
}) => {
  const { catalog, cleanup } = await setup();
  onTestFinished(cleanup);
  for (const harness of ["fake", "missing"]) {
    let stdout = "";
    let stderr = "";
    const result = await runCliEntry(
      [
        "model-profile",
        "add",
        "--harness",
        harness,
        ...(harness === "missing" ? ["--help"] : []),
      ],
      {
        harnessDefinitions: catalog.adapters,
        createHarnessCatalog: async () => catalog,
        stdout: createStringWriter((text) => (stdout += text)),
        stderr: createStringWriter((text) => (stderr += text)),
      },
    );
    expect(result).toBe(1);
    expect(stdout).toContain("--temperature");
    if (harness === "fake") expect(stdout).not.toContain("--base-url");
    else expect(stderr).toContain('unknown harness "missing"');
  }
});

it("uses the selected schema for help, updates, typed storage, discovery and clears", async ({
  onTestFinished,
}) => {
  const { run, listModels, createHarnessCatalog, file, cleanup } =
    await setup();
  onTestFinished(cleanup);
  const help = await run("add", "--help", "--harness", "fake");
  expect(help).toContain("--temperature");
  expect(help).not.toContain("--base-url");
  expect(await run("add", "--help")).toContain("--wire-api");
  expect(createHarnessCatalog).not.toHaveBeenCalled();
  const add = (...args: string[]) => run("add", "--name", "team", ...args);
  const output = await add(
    "--harness",
    "fake",
    "--region=a=b",
    "--temperature",
    "0.25",
    "--auth-token=token=secret",
    "--review-model",
    "fixture",
  );
  expect(output).not.toContain("token=secret");
  expect(JSON.parse(output).harnessOptions).toEqual({
    region: "a=b",
    temperature: 0.25,
  });
  expect(listModels).toHaveBeenCalledWith({
    signal: expect.any(AbortSignal),
    authToken: "token=secret",
    options: { region: "a=b", temperature: 0.25 },
  });
  const storage = await openSqliteTestStorage(file);
  const saved = await storage.stores.modelProfiles.get("team");
  expect(JSON.parse(saved!.harnessConfigJson!)).toEqual({
    harness: "fake",
    options: { region: "a=b", temperature: 0.25 },
  });
  await storage.close();
  await expect(add("--base-url", "https://example.test")).rejects.toThrow(
    "Unknown option --base-url",
  );
  await expect(add("--temperature", "private-invalid")).rejects.toThrow(
    /invalid harness options --temperature$/,
  );
  await expect(add("--clear-region", "--region", "b")).rejects.toThrow(
    "Cannot use --region",
  );
  await expect(run("list", "--made-up")).rejects.toThrow("Unknown option");
  await expect(add("--clear-region")).rejects.toThrow("--clear-auth-token");
  expect(listModels).toHaveBeenCalledOnce();
  const cleared = await add("--clear-region", "--clear-auth-token");
  expect(JSON.parse(cleared).harnessOptions).toEqual({ temperature: 0.25 });
  await expect(
    add("--routing-reasoning-effort", "high", "--ignore-missing-model"),
  ).rejects.toThrow("does not support reasoning effort");
  await expect(add("--harness", "copilot")).rejects.toThrow(
    "--clear-harness-options",
  );
  await add(
    "--clear-harness-options",
    "--harness",
    "copilot",
    "--clear-review-model",
  );
});

it("round-trips custom provider queries while hiding them in profile output", async ({
  onTestFinished,
}) => {
  const { run, file, cleanup } = await setup();
  onTestFinished(cleanup);
  const base = "https://gateway.example/v1";
  const url =
    base + "?api-version=2025-01-01&route=%22private%20%3Cvalue%3E%22";
  const add = (...args: string[]) =>
    run(
      "add",
      "--name",
      "byok",
      "--review-model",
      "fixture",
      "--ignore-missing-model",
      ...args,
    );
  for (const invalid of [
    "ftp://gateway.example/v1",
    "https://user:pass@gateway.example/v1",
    base + "#fragment",
    base + '?route="private-value"',
    base + "?route=one private-value",
    base + "?route=<private-value>",
    base + "/team space?route=private-value",
    base + "?route=one\tprivate-value",
    "https:gateway.example/v1?route=private-value",
  ]) {
    await expect(add("--base-url", invalid)).rejects.toThrow(
      /invalid harness options --base-url$/,
    );
  }
  const created = await add(
    "--base-url=" + url,
    "--auth-token",
    "private-token",
  );
  const updated = await add("--text-generation-model", "fixture");
  for (const output of [created, updated, await run("list")]) {
    expect(output).not.toContain("api-version");
    expect(output).not.toContain("private");
    const result = JSON.parse(output);
    expect(Array.isArray(result) ? result[0] : result).toMatchObject({
      providerBaseUrl: base,
      harnessOptions: { "base-url": base },
    });
  }
  await expect(add("--base-url", base + "?route=other")).rejects.toThrow(
    "--clear-auth-token",
  );
  const storage = await openSqliteTestStorage(file);
  try {
    const saved = await storage.stores.modelProfiles.get("byok");
    expect(saved?.providerBaseUrl).toBe(url);
    expect(JSON.parse(saved!.harnessConfigJson!).options["base-url"]).toBe(url);
  } finally {
    await storage.close();
  }
  await add("--base-url", base + "?route=other", "--clear-auth-token");
});

it("never forwards a stored token across harnesses or endpoints, including after default drift", async ({
  onTestFinished,
}) => {
  const { run, catalog, file, listModels, native, cleanup } = await setup();
  onTestFinished(cleanup);
  const add = (...args: string[]) => run("add", "--name", "team", ...args);
  await add("--auth-token", "private-value");
  await expect(
    add("--harness", "fake", "--review-model", "fixture"),
  ).rejects.toThrow("--clear-auth-token");
  await expect(
    add("--base-url", "https://example.test", "--review-model", "fixture"),
  ).rejects.toThrow("--clear-auth-token");
  catalog.defaultHarness = "fake";
  await expect(
    run("available-models", "--model-profile", "team"),
  ).rejects.toThrow("another harness");
  const storage = await openSqliteTestStorage(file);
  const saved = await storage.stores.modelProfiles.get("team");
  expect(() =>
    resolveProfileHarness({ ...saved!, harnessConfigJson: null }, catalog),
  ).toThrow("another harness");
  await storage.close();
  expect(native.listModels).not.toHaveBeenCalled();
  expect(listModels).not.toHaveBeenCalled();
  await add("--clear-auth-token", "--review-model", "fixture");
  expect(listModels).toHaveBeenCalledWith({
    signal: expect.any(AbortSignal),
    options: {},
    authToken: null,
  });
});

it("rejects ambiguous registrations and keeps deployment settings outside profiles", async ({
  onTestFinished,
}) => {
  const { adapter, root } = await setupHarness();
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const native = new CopilotHarness();
  validateHarnesses([native, adapter]);
  validateHarnesses([native, { ...adapter, metricsName: adapter.id }]);
  expect(() =>
    validateHarnesses([native, { ...adapter, id: native.metricsName }]),
  ).toThrow("Ambiguous harness metrics filter");
  for (const field of [
    "id",
    "providerName",
    "metricsName",
    "logDirectoryName",
    "acceptsUnmarkedLogs",
  ] as const) {
    expect(() =>
      validateHarnesses([native, { ...adapter, [field]: native[field] }]),
    ).toThrow();
  }
  expect(() =>
    validateHarnesses([
      native,
      {
        ...adapter,
        usageUnits: [{ ...native.usageUnits[0], unitsPerDisplayUnit: 2 }],
      },
    ]),
  ).toThrow("conflicting");
  for (const key of [
    "auth-token",
    "name",
    "clear-name",
    "output",
    "constructor",
    "harness-options",
  ]) {
    expect(() =>
      validateProfileOptionNames([
        { ...adapter, profile: { schema: z.object({ [key]: z.string() }) } },
      ]),
    ).toThrow("reserved");
  }
  expect(loadConfig({ REVIEWPHIN_RIPGREP_PATH: "custom-rg" }).ripgrepPath).toBe(
    "custom-rg",
  );
  expect(
    loadConfig({ COPILOT_CLI_PATH: "path", UNRELATED: "private" })
      .harnessSettings,
  ).toEqual({
    copilot: { COPILOT_CLI_PATH: "path" },
    codex: { CODEX_CLI_PATH: "codex" },
  });
});
