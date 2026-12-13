import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";

const {
  ensureV002CtdsExistMock,
  ensureV003CtdsExistMock,
  ensureV004CtdsExistMock,
  ensureV005CtdsExistMock,
  ensureV007CtdsExistMock,
  ensureV008CtdsExistMock,
  ensureV006CtdsExistMock,
  listMigrationsMock,
  createMigrationMock,
  patchModelProfileMock,
  patchMetricsMock,
} = vi.hoisted(() => ({
  ensureV002CtdsExistMock: vi.fn(),
  ensureV003CtdsExistMock: vi.fn(),
  ensureV004CtdsExistMock: vi.fn(),
  ensureV005CtdsExistMock: vi.fn(),
  ensureV007CtdsExistMock: vi.fn(),
  ensureV008CtdsExistMock: vi.fn(),
  ensureV006CtdsExistMock: vi.fn(),
  listMigrationsMock: vi.fn(),
  createMigrationMock: vi.fn(),
  patchModelProfileMock: vi.fn(),
  patchMetricsMock: vi.fn(),
}));

vi.mock("@flotiq/flotiq-api-sdk", () => ({
  Flotiq: vi.fn(function FlotiqMock() {
    return {
      content: {
        migrations: {
          list: listMigrationsMock,
          create: createMigrationMock,
        },
        model_profile: { patch: patchModelProfileMock },
        interaction_run_metrics: {
          patch: patchMetricsMock,
        },
      },
    };
  }),
}));

vi.mock("../src/storage/adapters/flotiq/migrations/v002.js", () => ({
  default: ensureV002CtdsExistMock,
}));

vi.mock("../src/storage/adapters/flotiq/migrations/v003.js", () => ({
  default: ensureV003CtdsExistMock,
}));

vi.mock("../src/storage/adapters/flotiq/migrations/v004.js", () => ({
  default: ensureV004CtdsExistMock,
}));

vi.mock("../src/storage/adapters/flotiq/migrations/v005.js", () => ({
  default: ensureV005CtdsExistMock,
}));

vi.mock("../src/storage/adapters/flotiq/migrations/v006.js", () => ({
  default: ensureV006CtdsExistMock,
}));

vi.mock("../src/storage/adapters/flotiq/migrations/v007.js", () => ({
  default: ensureV007CtdsExistMock,
}));
vi.mock("../src/storage/adapters/flotiq/migrations/v008.js", () => ({
  default: ensureV008CtdsExistMock,
}));

vi.mock("../src/storage/adapters/flotiq/migrations/v009.js", () => ({
  default: vi.fn(),
}));
import { createStorageProvider } from "../src/storage/adapters/flotiq/entrypoint.js";

describe("Flotiq storage provider logging", () => {
  beforeEach(() => {
    ensureV002CtdsExistMock.mockReset();
    ensureV003CtdsExistMock.mockReset();
    ensureV004CtdsExistMock.mockReset();
    ensureV005CtdsExistMock.mockReset();
    ensureV007CtdsExistMock.mockReset();
    ensureV008CtdsExistMock.mockReset();
    ensureV006CtdsExistMock.mockReset();
    listMigrationsMock.mockReset();
    createMigrationMock.mockReset();
    patchModelProfileMock.mockReset();
    patchMetricsMock.mockReset();
  });

  it("uses the injected logger while preparing migrations", async () => {
    listMigrationsMock.mockResolvedValue({ data: [] });
    createMigrationMock.mockResolvedValue(undefined);

    const logger = createLoggerMock();
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const consoleLogSpy = vi
      .spyOn(console, "log")
      .mockImplementation(() => undefined);

    try {
      const provider = createStorageProvider({
        env: { FLOTIQ_API_KEY: "test-api-key" },
        logger,
      });

      await provider.prepare();

      expect(ensureV002CtdsExistMock).toHaveBeenCalledWith(
        "test-api-key",
        logger,
      );
      expect(ensureV003CtdsExistMock).toHaveBeenCalledWith(
        "test-api-key",
        expect.any(Object),
        logger,
      );
      expect(createMigrationMock).toHaveBeenCalledWith({ name: "v002" });
      expect(createMigrationMock).toHaveBeenCalledWith({ name: "v003" });
      expect(createMigrationMock).toHaveBeenCalledWith({ name: "v004" });
      expect(createMigrationMock).toHaveBeenCalledWith({ name: "v005" });
      expect(createMigrationMock).toHaveBeenCalledWith({ name: "v006" });
      expect(createMigrationMock).toHaveBeenCalledWith({ name: "v008" });
      expect(logger.info).toHaveBeenCalledWith(
        { migrationId: "v002" },
        "Applied Flotiq migration.",
      );
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      expect(consoleLogSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
    }
  });

  it("returns applied migration ids after creating missing records", async () => {
    listMigrationsMock.mockResolvedValue({ data: [] });
    createMigrationMock.mockResolvedValue(undefined);

    const provider = createStorageProvider({
      env: { FLOTIQ_API_KEY: "test-api-key" },
    });

    await expect(provider.prepare()).resolves.toMatchObject({
      appliedMigrationIds: [
        "v002",
        "v003",
        "v004",
        "v005",
        "v006",
        "v007",
        "v008",
        "v009",
      ],
    });
  });

  it("records v008 only after a successful backfill and skips it on restart", async () => {
    const previous = ["v002", "v003", "v004", "v005", "v006", "v007"].map(
      (name) => ({ name }),
    );
    listMigrationsMock.mockResolvedValue({ data: previous });
    const provider = createStorageProvider({
      env: { FLOTIQ_API_KEY: "fixture" },
    });
    ensureV008CtdsExistMock.mockRejectedValueOnce(new Error("interrupted"));
    await expect(provider.prepare()).rejects.toThrow("interrupted");
    expect(createMigrationMock).not.toHaveBeenCalled();
    await provider.prepare();
    expect(createMigrationMock).toHaveBeenCalledWith({ name: "v008" });
    listMigrationsMock.mockResolvedValue({
      data: [...previous, { name: "v008" }, { name: "v009" }],
    });
    await provider.prepare();
    expect(ensureV008CtdsExistMock).toHaveBeenCalledTimes(2);
    expect(createMigrationMock).toHaveBeenCalledTimes(2);
    await provider.createStores().modelProfiles.patch({
      id: "profile",
      value: { harness: null, harnessConfigJson: null },
    });
    expect(patchModelProfileMock).toHaveBeenCalledWith("profile", {
      harness: "",
      harnessConfigJson: "",
    });
  });

  it("explicitly clears nullable metric usage amounts", async () => {
    patchMetricsMock.mockResolvedValue(undefined);
    const provider = createStorageProvider({
      env: { FLOTIQ_API_KEY: "test-api-key" },
    });

    await provider.createStores().interactionRunMetrics.patch({
      id: "metrics-1",
      value: { usageUnit: null, usageAmount: null },
    });

    expect(patchMetricsMock).toHaveBeenCalledWith("metrics-1", {
      usageUnit: "",
      usageAmount: null,
    });
  });
});

function createLoggerMock(): Logger {
  const logger = {
    child: vi.fn(() => logger),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as Logger;

  return logger;
}
