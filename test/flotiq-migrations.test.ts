import ensureV009CtdsExist from "../src/storage/adapters/flotiq/migrations/v009.js";
import { Flotiq } from "@flotiq/flotiq-api-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";

import ensureV002CtdsExist, {
  V002_CTDS,
} from "../src/storage/adapters/flotiq/migrations/v002.js";
import ensureV003CtdsExist, {
  V003_CTDS,
} from "../src/storage/adapters/flotiq/migrations/v003.js";
import ensureV008CtdsExist from "../src/storage/adapters/flotiq/migrations/v008.js";
import ensureV006CtdsExist from "../src/storage/adapters/flotiq/migrations/v006.js";

type FieldMeta = {
  helpText: string;
  hidden?: boolean;
  isTitlePart?: boolean;
  options?: string[];
  readonly?: boolean;
};

describe("Flotiq v002 CTD metadata", () => {
  it("protects immutable identities and tight relations", () => {
    expect(fieldMeta("platform_connection", "name")).toMatchObject({
      isTitlePart: true,
      readonly: true,
    });
    expect(fieldMeta("platform_connection", "platform")).toMatchObject({
      readonly: true,
    });
    expect(fieldMeta("tenant", "platformConnectionId")).toMatchObject({
      readonly: true,
    });
    expect(fieldMeta("interaction_job", "dedupeKey")).toMatchObject({
      readonly: true,
    });
  });

  it("keeps JSON and repairable runtime data editable and visible", () => {
    expect(
      fieldMeta("platform_connection", "platformConnectionConfigJson"),
    ).toMatchObject({
      hidden: false,
      readonly: false,
    });
    expect(fieldMeta("code_review_snapshot", "changesJson")).toMatchObject({
      hidden: false,
      readonly: false,
    });
    expect(fieldMeta("interaction_run_metrics", "inputTokens")).toMatchObject({
      readonly: false,
    });

    for (const ctd of V002_CTDS) {
      for (const fieldName of ctd.metaDefinition.order) {
        if (!fieldName.endsWith("Json")) {
          continue;
        }

        expect(fieldMeta(ctd.name, fieldName)).toMatchObject({
          hidden: false,
          readonly: false,
        });
      }
    }
  });

  it("exposes contract status options without using status as a title", () => {
    expect(fieldMeta("interaction_job", "status")).toMatchObject({
      isTitlePart: false,
      readonly: false,
      options: ["queued", "in_progress", "completed", "failed", "cancelled"],
    });
    expect(fieldMeta("review_finding", "status")).toMatchObject({
      isTitlePart: false,
      readonly: false,
      options: ["open", "resolved", "dismissed"],
    });
  });

  it("keeps populated help text concise", () => {
    for (const ctd of V002_CTDS) {
      for (const [fieldName, meta] of Object.entries(
        ctd.metaDefinition.propertiesConfig,
      )) {
        expect(
          meta.helpText.length,
          `${ctd.name}.${fieldName} helpText exceeds 150 characters`,
        ).toBeLessThanOrEqual(150);
      }
    }
  });
});

describe("Flotiq v003 provider trigger schema", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("requires provider trigger identity while making commentId optional", () => {
    const interactionJob = V003_CTDS.find(
      (candidate) => candidate.name === "interaction_job",
    )!;
    expect(interactionJob.schemaDefinition.allOf[1]!.properties).toHaveProperty(
      "triggerJson",
    );
    expect(interactionJob.schemaDefinition.required).not.toContain("commentId");
    expect(interactionJob.schemaDefinition.required).toContain("triggerJson");
  });

  it("pages through legacy jobs and backfills only missing trigger JSON in batches", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const jobs = [
      ...Array.from({ length: 101 }, (_, index) =>
        createInteractionJob(`job-${index + 1}`, index + 1),
      ),
      createInteractionJob("job-existing", 999, '{"kind":"check_run"}'),
    ];
    const list = vi.fn(async ({ page = 1, limit = 100 }) => {
      const start = (page - 1) * limit;
      const data = jobs.slice(start, start + limit);
      return {
        data,
        total_count: jobs.length,
        count: data.length,
        total_pages: Math.ceil(jobs.length / limit),
        current_page: page,
      };
    });
    const batchUpdate = vi.fn(async (batch: Record<string, unknown>[]) => ({
      batch_total_count: batch.length,
      batch_success_count: batch.length,
      batch_error_count: 0,
      errors: [],
    }));

    await ensureV003CtdsExist("test-api-key", {
      content: {
        interaction_job: { list, batchUpdate },
      },
    } as never);

    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenNthCalledWith(1, { page: 1, limit: 100 });
    expect(list).toHaveBeenNthCalledWith(2, { page: 2, limit: 100 });
    expect(batchUpdate).toHaveBeenCalledTimes(2);
    expect(batchUpdate.mock.calls[0]?.[0]).toHaveLength(100);
    expect(batchUpdate.mock.calls[1]?.[0]).toHaveLength(1);
    expect(batchUpdate.mock.calls.flatMap(([batch]) => batch)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "job-existing" })]),
    );
    expect(batchUpdate.mock.calls[0]?.[0]?.[0]).toMatchObject({
      id: "job-1",
      dedupeKey: "dedupe-job-1",
      commentId: 1,
      triggerJson: '{"kind":"comment","commentId":1}',
    });
    expect(batchUpdate.mock.calls[0]?.[0]?.[0]).not.toHaveProperty("internal");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).schemaDefinition
        .required,
    ).not.toContain("triggerJson");
    expect(
      JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)).schemaDefinition
        .required,
    ).toContain("triggerJson");
    expect(fetchMock.mock.invocationCallOrder[0]).toBeLessThan(
      batchUpdate.mock.invocationCallOrder[0]!,
    );
    expect(batchUpdate.mock.invocationCallOrder.at(-1)).toBeLessThan(
      fetchMock.mock.invocationCallOrder[1]!,
    );
  });

  it("fails before writing a legacy job without a valid commentId", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 200 }),
    );
    const batchUpdate = vi.fn();
    const list = vi.fn(async () => ({
      data: [createInteractionJob("job-invalid", undefined)],
      total_count: 1,
      count: 1,
      total_pages: 1,
      current_page: 1,
    }));

    await expect(
      ensureV003CtdsExist("test-api-key", {
        content: {
          interaction_job: { list, batchUpdate },
        },
      } as never),
    ).rejects.toThrow(
      "Cannot migrate Flotiq interaction job job-invalid: missing valid commentId",
    );
    expect(batchUpdate).not.toHaveBeenCalled();
  });
});

describe("Flotiq CTD migration logging", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs through the injected logger instead of console", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url = String(input);
        if (init?.method === "GET" && url.includes("/internal/contenttype/")) {
          return new Response(null, { status: 404 });
        }

        if (init?.method === "POST" && url.endsWith("/internal/contenttype")) {
          return new Response(null, { status: 201 });
        }

        throw new Error(`Unexpected fetch ${init?.method ?? "GET"} ${url}`);
      });
    const consoleLogSpy = vi
      .spyOn(console, "log")
      .mockImplementation(() => undefined);
    const consoleWarnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const logger = createLoggerMock();

    await ensureV002CtdsExist("test-api-key", logger);

    expect(fetchMock).toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ ctdName: expect.any(String) }),
      "Ensuring Flotiq CTD exists.",
    );
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ ctdName: expect.any(String) }),
      "Flotiq CTD created.",
    );
    expect(consoleLogSpy).not.toHaveBeenCalled();
    expect(consoleWarnSpy).not.toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });
});

describe("Flotiq v006 session metrics migration", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("adds optional identity, backfills rows, then requires the final shape", async () => {
    const writtenCtds: Array<{
      schemaDefinition: {
        required: string[];
        allOf: Array<{ properties: Record<string, unknown> }>;
      };
      metaDefinition: {
        propertiesConfig: Record<string, { helpText?: string }>;
      };
    }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (init?.method === "GET") {
        return new Response(null, { status: 404 });
      }
      if (init?.method === "POST") {
        writtenCtds.push(
          JSON.parse(String(init.body)) as (typeof writtenCtds)[number],
        );
        return new Response(null, { status: 201 });
      }
      throw new Error(
        `Unexpected fetch ${init?.method ?? "GET"} ${String(input)}`,
      );
    });
    const batchUpdate = vi.fn(async (batch: Record<string, unknown>[]) => ({
      batch_total_count: batch.length,
      batch_success_count: batch.length,
      batch_error_count: 0,
      errors: [],
    }));
    const list = vi.fn(async () => ({
      data: [
        {
          id: "metrics-1",
          internal: { contentType: "interaction_run_metrics" },
          premiumRequests: 2,
        },
      ],
      total_count: 1,
      count: 1,
      total_pages: 1,
      current_page: 1,
    }));

    await ensureV006CtdsExist("test-api-key", {
      content: { interaction_run_metrics: { list, batchUpdate } },
    } as never);

    expect(writtenCtds).toHaveLength(2);
    expect(writtenCtds[0]?.schemaDefinition.required).not.toContain(
      "harnessSessionKey",
    );
    expect(
      writtenCtds[0]?.schemaDefinition.allOf[1]?.properties,
    ).toHaveProperty("premiumRequests");
    expect(batchUpdate).toHaveBeenCalledWith([
      expect.objectContaining({
        id: "metrics-1",
        harness: "github.copilot-sdk",
        harnessSessionKey: "legacy:metrics-1",
        sessionType: "unknown",
        usageUnit: "github.copilot.premium-request",
        usageAmount: 2,
        usageByModelJson: '[{"model":"unknown","amount":2}]',
      }),
    ]);
    expect(writtenCtds[1]?.schemaDefinition.required).toContain(
      "harnessSessionKey",
    );
    expect(
      writtenCtds[1]?.schemaDefinition.allOf[1]?.properties,
    ).not.toHaveProperty("premiumRequests");
    expect(writtenCtds[1]?.metaDefinition.propertiesConfig).toMatchObject({
      interactionRunId: {
        helpText: "Interaction run measured by this record.",
      },
      harness: {
        helpText: "Harness implementation that produced this session.",
      },
      promptChars: { helpText: "Prompt size in characters." },
      usageAmount: { helpText: "Amount expressed in usageUnit." },
      repeatedViewPathsJson: {
        helpText:
          "Repeatedly viewed file paths encoded as JSON for diagnostics.",
      },
    });
    const legacyMetricsCtd = V002_CTDS.find(
      (candidate) => candidate.name === "interaction_run_metrics",
    );
    const finalFieldMeta = writtenCtds[1]?.metaDefinition.propertiesConfig;
    for (const [field, meta] of Object.entries(
      legacyMetricsCtd?.metaDefinition.propertiesConfig ?? {},
    )) {
      if (field === "premiumRequests") continue;
      expect(finalFieldMeta?.[field]?.helpText, field).toBe(meta.helpText);
    }
  });
});

describe("Flotiq v008 model profile migration", () => {
  afterEach(() => vi.restoreAllMocks());

  it("resumes a failed page, keeps existing pins, and leaves completed batches alone", async () => {
    let ctd = {
      ...structuredClone(
        V002_CTDS.find((item) => item.name === "model_profile")!,
      ),
      id: "profile-ctd",
    };
    const originalOrder = [...ctd.metaDefinition.order];
    const data = Array.from({ length: 103 }, (_, i) => ({
      id: String(i).padStart(3, "0"),
      name: "profile-" + i,
      authToken: "fixture",
      internal: { createdAt: "original" },
      harness: i === 102 ? "already-set" : i === 101 ? "" : undefined,
    }));
    let fail = true;
    const batchUpdate = vi.fn(async (batch: typeof data) => {
      if (batch.length < 100 && fail) {
        fail = false;
        return { batch_error_count: 1 };
      }
      for (const profile of batch) {
        expect(profile).not.toHaveProperty("internal");
        expect(profile.authToken).toBe("fixture");
        Object.assign(data[Number(profile.id)]!, profile);
      }
      return { batch_error_count: 0 };
    });
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url, init) => {
        const { pathname, searchParams } = new URL(String(url));
        if (pathname === "/api/v1/content/model_profile") {
          // Check the actual SDK request on every page, including retries.
          expect(searchParams.get("order_by")).toBe("id");
          expect(searchParams.get("order_direction")).toBe("asc");
          const page = Number(searchParams.get("page"));
          const limit = Number(searchParams.get("limit"));
          return Response.json({
            data: data.slice((page - 1) * limit, page * limit),
            total_pages: Math.ceil(data.length / limit),
          });
        }
        if (pathname === "/api/v1/content/model_profile/batch") {
          return Response.json(
            await batchUpdate(JSON.parse(String(init?.body))),
          );
        }
        expect(pathname).toBe("/api/v1/internal/contenttype/model_profile");
        if (init?.method === "PUT") ctd = JSON.parse(String(init.body));
        return Response.json(ctd);
      });
    const client = new Flotiq({ apiKey: "fixture" });
    await expect(ensureV008CtdsExist("fixture", client)).rejects.toThrow(
      "backfill failed",
    );
    await ensureV008CtdsExist("fixture", client);
    await ensureV008CtdsExist("fixture", client);
    expect(batchUpdate.mock.calls.map(([batch]) => batch.length)).toEqual([
      100, 2, 2,
    ]);
    expect(data.slice(0, 102).every((p) => p.harness === "copilot")).toBe(true);
    expect(data[102]?.harness).toBe("already-set");
    expect(ctd.metaDefinition.order).toEqual([...originalOrder, "harness"]);
    expect(
      ctd.schemaDefinition.allOf.find((part) => part.properties)?.properties,
    ).toHaveProperty("harness.type", "string");
    expect(
      fetch.mock.calls.filter(([, init]) => init?.method === "PUT"),
    ).toHaveLength(1);
    await ensureV009CtdsExist("fixture");
    await ensureV009CtdsExist("fixture");
    expect(ctd.metaDefinition.order).toEqual([
      ...originalOrder,
      "harness",
      "harnessConfigJson",
    ]);
    expect(
      ctd.schemaDefinition.allOf.find((part) => part.properties)?.properties,
    ).toHaveProperty("harnessConfigJson.type", "string");
    expect(
      fetch.mock.calls.filter(([, init]) => init?.method === "PUT"),
    ).toHaveLength(2);
    expect(batchUpdate).toHaveBeenCalledTimes(3);
  });
});

function fieldMeta(ctdName: string, fieldName: string): FieldMeta {
  const ctd = V002_CTDS.find((candidate) => candidate.name === ctdName);
  if (!ctd) {
    throw new Error(`Unknown CTD: ${ctdName}`);
  }

  const meta = ctd.metaDefinition.propertiesConfig[fieldName];
  if (!meta) {
    throw new Error(`Unknown field: ${ctdName}.${fieldName}`);
  }

  return meta;
}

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

function createInteractionJob(
  id: string,
  commentId: number | undefined,
  triggerJson?: string,
): Record<string, unknown> {
  return {
    id,
    internal: {
      contentType: "interaction_job",
    },
    tenantId: [{ dataUrl: "/api/v1/content/tenant/tenant-1", type: "tenant" }],
    dedupeKey: `dedupe-${id}`,
    codeReviewId: 7,
    ...(commentId !== undefined ? { commentId } : {}),
    ...(triggerJson !== undefined ? { triggerJson } : {}),
    headSha: "abc123",
    status: "completed",
    payloadJson: "{}",
    retryCount: 0,
    enqueuedAt: "2026-06-11T00:00:00.000Z",
  };
}
