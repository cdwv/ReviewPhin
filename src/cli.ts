import { providerUrlForDisplay } from "./harness/provider-url.js";
import type { ModelProfileRecord } from "./storage/contract/index.js";
import {
  harnessHelp,
  validateProfileFlags,
  readHarnessFlags,
} from "./cli/harness-options.js";
import type { HarnessDefinition } from "./harness/adapter.js";
import { profileOptions, type HarnessOptions } from "./harness/profile.js";
import type { ProfileUpdate } from "./storage/model-profile-upsert.js";
import { access, readFile, rm } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";

import { z } from "zod";

import {
  loadConfig,
  modelProfileNameSchema,
  tenantConfigSchema,
} from "./config.js";
import { loadLocalEnvFile } from "./env.js";
import { requireHarness, resolveProfileHarness } from "./harness/selection.js";
import { createHarnessCatalog, registeredHarnesses } from "./harness/index.js";
import { maskSecret } from "./review/model-profiles.js";
import {
  reviewPublicationModeSchema,
  getReviewPublicationMode,
  scopeReviewDedupeKeyToPublicationMode,
  setReviewPublicationMode,
  type ReviewPublicationMode,
} from "./review/publication.js";
import type { ReviewResult } from "./review/types.js";
import { parsePersistedReviewResult } from "./review/persisted-review-result.js";
import {
  collectMetrics,
  usagePresentation,
  loadMetricsSessions,
  parseMetricsDateRange,
  type MetricsCollectResult,
  type MetricsSessionsResult,
  type MetricsUnitGroup,
} from "./metrics.js";
import {
  initializeStorageRuntime,
  type InitializedStorageRuntime,
} from "./storage/runtime.js";
import { resolveModelProfileUpsertInput } from "./storage/model-profile-upsert.js";
import { listAll, type StorageHelpers } from "./storage/storage-helpers.js";
import { createInteractionJobDedupeKey } from "./utils/ids.js";
import { createId } from "./utils/ids.js";
import { createLogger } from "./logger.js";
import type {
  DiscussionMappingRecord,
  EntityStore,
  InteractionJobRecord,
  InteractionRunRecord,
  CodeReviewSnapshotRecord,
  PreviousCompletedInteractionRecord,
  PlatformConnectionRecord,
  PriorReviewFindingRecord,
  StorageStores,
  StoreListOrder,
  TenantDeletionSummary,
  TenantRecord,
} from "./storage/contract/index.js";
import {
  getPlatforms,
  getPlatformBySlug,
  initializePlatformRegistry,
} from "./platforms/platform-registry.js";
import type { LocalReviewSelector } from "./platforms/IPlatform.js";
import { syncPlatformTriggerLifecycleForJob } from "./platforms/trigger-lifecycle.js";
import { TenantRegistry } from "./tenants/tenant-registry.js";
import {
  buildReviewWatchSummary,
  ReviewWatchAbortedError,
  watchReviewJob,
  type ReviewWatchSummary,
} from "./cli/review-watch.js";
import {
  formatMarkdownForTerminal,
  formatReviewReportForTerminal,
  writeReviewReport,
} from "./cli/review-report.js";
import {
  formatStoredReviewReportsMarkdown,
  loadStoredReviewReports,
  REVIEW_REPORT_TRIGGER_TYPES,
  toStoredReviewReportOutput,
  writeStoredReviewReports,
} from "./cli/stored-review-reports.js";
import {
  checkModelProfiles,
  listAvailableModels,
  validateProfileModels,
} from "./cli/model-profile-models.js";
import { getGitLabTenantConfig } from "./platforms/gitlab/tenant-config.js";
import {
  CliOutput,
  CliError,
  formatIsoDate,
  formatKeyValues,
  formatPrettyDate,
  formatTable as formatOutputTable,
  resolveOutputMode,
  type CliOutputDependencies,
} from "./cli/output.js";

export interface CliDependencies extends CliOutputDependencies {
  readonly harnessDefinitions?: readonly HarnessDefinition[];
  readonly createHarnessCatalog?: typeof createHarnessCatalog | undefined;
}

interface ParsedCliArgs {
  readonly positionals: string[];
  readonly options: Record<string, string | boolean>;
}

export type { MetricsCollectResult, MetricsSessionsResult } from "./metrics.js";

export interface TenantCliResult {
  readonly id: string;
  readonly key: string;
  readonly platform: string;
  readonly projectId?: number;
  readonly modelProfileName: string | null;
  readonly platformConnectionId: string;
  readonly platformConnectionName?: string | null;
}

export interface PlatformConnectionCliResult {
  readonly id: string;
  readonly name: string;
  readonly platform: string;
  readonly status: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ModelProfileCliResult {
  readonly harness: string | null;
  readonly effectiveHarness: string;
  readonly harnessOptions: HarnessOptions;
  readonly name: string;
  readonly providerBaseUrl: string | null;
  readonly providerType: string | null;
  readonly wireApi: string | null;
  readonly reviewModel: string | null;
  readonly textGenerationModel: string | null;
  readonly reviewReasoningEffort: string | null;
  readonly textGenerationReasoningEffort: string | null;
  readonly routingModel: string | null;
  readonly routingReasoningEffort: string | null;
  readonly isDefault: boolean;
  readonly authToken: string | null;
}

interface TenantArtifactSummary {
  readonly workspacePaths: string[];
  readonly runLogPaths: string[];
  readonly existingWorkspaceCount: number;
  readonly existingRunLogCount: number;
}

const tenantAddSchema = tenantConfigSchema.extend({
  platform: z.string().default("gitlab"),
  connection: z.string().min(1),
  databasePath: z.string().min(1).optional(),
});

const tenantLookupBaseSchema = tenantConfigSchema.extend({
  databasePath: z.string().min(1).optional(),
  tenantId: z.string().min(1).optional(),
  tenantKey: z.string().min(1).optional(),
});

const tenantLookupSchema =
  tenantLookupBaseSchema.superRefine(refineTenantLookup);

const tenantProfileSchema = tenantLookupBaseSchema
  .extend({
    modelProfileName: modelProfileNameSchema,
  })
  .superRefine(refineTenantLookup);

const modelProfileSchema = z.object({
  harness: z.string().trim().min(1).optional(),
  name: modelProfileNameSchema,
  authToken: z.string().min(1).optional(),
  reviewModel: z.string().min(1).optional(),
  textGenerationModel: z.string().min(1).optional(),
  routingModel: z.string().min(1).optional(),
  routingReasoningEffort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
  reviewReasoningEffort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
  textGenerationReasoningEffort: z
    .enum(["low", "medium", "high", "xhigh"])
    .optional(),
  isDefault: z.boolean().optional(),
  databasePath: z.string().min(1).optional(),
});

const modelProfileLookupSchema = z.object({
  name: modelProfileNameSchema,
  databasePath: z.string().min(1).optional(),
});

const availableModelsSchema = z
  .object({
    harness: z.string().trim().min(1).optional(),
    modelProfileName: modelProfileNameSchema.optional(),
    authToken: z.string().min(1).optional(),
    databasePath: z.string().min(1).optional(),
  })
  .refine(
    (value) => !(value.modelProfileName && value.authToken),
    "Cannot use --model-profile and --auth-token together",
  )
  .refine(
    (value) => !(value.modelProfileName && value.harness),
    "Cannot use --model-profile and --harness together",
  );

const storageMigrationSchema = z.object({
  fromProviderModule: z.string().min(1),
  toProviderModule: z.string().min(1),
  fromSqliteDatabasePath: z.string().min(1).optional(),
  toSqliteDatabasePath: z.string().min(1).optional(),
});

const mergeRequestDescribeSchema = z
  .object({
    tenantId: z.string().min(1).optional(),
    tenantKey: z.string().min(1).optional(),
    codeReviewId: z.coerce.number().int().nonnegative(),
    currentInteractionJobId: z.string().min(1).optional(),
    triggerNoteId: z.coerce.number().int().positive().optional(),
    triggerNoteAction: z.enum(["create", "update"]).optional(),
    triggerNoteUpdatedAt: z.string().datetime({ offset: true }).optional(),
    triggerNoteBody: z.string().optional(),
  })
  .superRefine((value, ctx) => {
    const hasTenantId = value.tenantId !== undefined;
    const hasTenantKey = value.tenantKey !== undefined;
    const hasTriggerDetails =
      value.triggerNoteId !== undefined ||
      value.triggerNoteAction !== undefined ||
      value.triggerNoteUpdatedAt !== undefined ||
      value.triggerNoteBody !== undefined;

    if (!hasTenantId && !hasTenantKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide --tenant-id or --key.",
        path: ["tenantId"],
      });
    }

    if (hasTenantId && hasTenantKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide either --tenant-id or --key, not both.",
        path: ["tenantId"],
      });
    }

    if (hasTriggerDetails && value.triggerNoteId === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Provide --trigger-comment-id when supplying trigger dedupe inputs.",
        path: ["triggerNoteId"],
      });
    }

    if (
      value.triggerNoteAction === "update" &&
      value.triggerNoteUpdatedAt === undefined &&
      value.triggerNoteBody === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Provide --trigger-comment-updated-at or --trigger-comment-body for update trigger dedupe checks.",
        path: ["triggerNoteUpdatedAt"],
      });
    }
  });

const mergeRequestReviewSchema = z
  .object({
    tenantId: z.string().min(1).optional(),
    tenantKey: z.string().min(1).optional(),
    triggerCommentUrl: z.string().min(1).optional(),
    triggerCommentId: z.coerce.number().int().positive().optional(),
    triggerText: z.string().trim().min(1).optional(),
    triggerTextFile: z.string().min(1).optional(),
    codeReviewId: z.coerce.number().int().positive().optional(),
    forceNew: z.boolean(),
    watchRequested: z.boolean(),
    noWatchRequested: z.boolean(),
    noPublishRequested: z.boolean(),
    noCommentRequested: z.boolean(),
    reportPath: z.string().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    if (
      Number(value.tenantId !== undefined) +
        Number(value.tenantKey !== undefined) !==
      1
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide exactly one of --tenant-id or --key.",
        path: ["tenantId"],
      });
    }
    const triggerCount = [
      value.triggerCommentUrl,
      value.triggerCommentId,
      value.triggerText,
      value.triggerTextFile,
    ].filter((entry) => entry !== undefined).length;
    if (triggerCount !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Provide exactly one trigger selector: --trigger-comment-url, --trigger-comment-id, --trigger-text, or --trigger-text-file.",
        path: ["triggerCommentUrl"],
      });
    }
    if (value.watchRequested && value.noWatchRequested) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide either --watch or --no-watch, not both.",
        path: ["watchRequested"],
      });
    }
    const noPublish = value.noPublishRequested || value.noCommentRequested;
    if (value.reportPath !== undefined && !noPublish) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "--report/-r requires --no-publish or --no-comment.",
        path: ["reportPath"],
      });
    }
    if (value.reportPath !== undefined && value.noWatchRequested) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Cannot combine --no-watch with --report or -r.",
        path: ["reportPath"],
      });
    }
    if (
      (value.triggerCommentId !== undefined ||
        value.triggerText !== undefined ||
        value.triggerTextFile !== undefined) &&
      value.codeReviewId === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "--trigger-comment-id, --trigger-text, and --trigger-text-file require --code-review-id.",
        path: ["codeReviewId"],
      });
    }
  });

const mergeRequestReportSchema = z
  .object({
    tenantKey: z.string().min(1),
    codeReviewId: z.coerce.number().int().positive().optional(),
    from: z.string().optional(),
    latest: z.boolean(),
    limit: z.coerce.number().int().positive().optional(),
    publicationMode: reviewPublicationModeSchema.optional(),
    triggerType: z.enum(REVIEW_REPORT_TRIGGER_TYPES).optional(),
    reportPath: z.string().min(1).optional(),
  })
  .refine((value) => !(value.latest && value.limit !== undefined), {
    message: "Cannot combine --latest with --limit.",
    path: ["limit"],
  });

interface CodeReviewTriggerDedupeInput {
  readonly commentId: number;
  readonly commentAction: "create" | "update";
  readonly commentUpdatedAt?: string | undefined;
  readonly commentBody?: string | undefined;
}

interface StorageEndpointOptions {
  readonly providerModule: string;
  readonly sqliteDatabasePath?: string | undefined;
}

interface StorageMigrationStep {
  readonly label: keyof StorageStores;
  run(
    source: StorageStores,
    target: StorageStores,
    context: StorageMigrationContext,
  ): Promise<number>;
}

interface StorageMigrationContext {
  readonly tenantIds: Map<string, string>;
  readonly interactionJobIds: Map<string, string>;
  readonly interactionRunIds: Map<string, string>;
}

export type StorageMigrationEvent =
  | {
      readonly type: "migration_step_started";
      readonly store: string;
    }
  | {
      readonly type: "migration_progress";
      readonly store: string;
      readonly page: number;
      readonly totalPages: number;
      readonly migrated: number;
      readonly total: number;
    }
  | {
      readonly type: "migration_completed";
      readonly source: { readonly provider: string; readonly module: string };
      readonly destination: {
        readonly provider: string;
        readonly module: string;
      };
      readonly counts: Readonly<Record<string, number>>;
      readonly total: number;
    };

const STORAGE_MIGRATION_PAGE_SIZE = 20;

const storageMigrationSteps: readonly StorageMigrationStep[] = [
  {
    label: "modelProfiles",
    run: (source, target) =>
      migrateEntityStore(
        source.modelProfiles,
        target.modelProfiles,
        "modelProfiles",
        {
          order: ascendingOrder("name"),
        },
      ),
  },
  {
    label: "platformConnections",
    run: (source, target) =>
      migrateEntityStore(
        source.platformConnections,
        target.platformConnections,
        "platformConnections",
        { order: ascendingOrder("id") },
      ),
  },
  {
    label: "tenants",
    run: (source, target, context) =>
      migrateTenants(source.tenants, target.tenants, context, {
        order: ascendingOrder("id"),
      }),
  },
  {
    label: "projectMemories",
    run: (source, target, context) =>
      migrateEntityStore(
        source.projectMemories,
        target.projectMemories,
        "projectMemories",
        {
          order: ascendingOrder("id"),
          mapEntity: (entity) => ({
            ...entity,
            tenantId: resolveMappedId(
              context.tenantIds,
              entity.tenantId,
              "tenant",
            ),
          }),
        },
      ),
  },
  {
    label: "interactionJobs",
    run: (source, target, context) =>
      migrateInteractionJobs(
        source.interactionJobs,
        target.interactionJobs,
        context,
        {
          order: ascendingOrder("id"),
        },
      ),
  },
  {
    label: "interactionRequests",
    run: (source, target) =>
      migrateEntityStore(
        source.interactionRequests,
        target.interactionRequests,
        "interactionRequests",
        { order: ascendingOrder("id") },
      ),
  },
  {
    label: "codeReviewSnapshots",
    run: (source, target, context) =>
      migrateEntityStore(
        source.codeReviewSnapshots,
        target.codeReviewSnapshots,
        "codeReviewSnapshots",
        {
          order: ascendingOrder("id"),
          mapEntity: (entity) => ({
            ...entity,
            interactionJobId: resolveMappedId(
              context.interactionJobIds,
              entity.interactionJobId,
              "interaction job",
            ),
            tenantId: resolveMappedId(
              context.tenantIds,
              entity.tenantId,
              "tenant",
            ),
          }),
        },
      ),
  },
  {
    label: "interactionRuns",
    run: (source, target, context) =>
      migrateInteractionRuns(
        source.interactionRuns,
        target.interactionRuns,
        context,
        {
          order: ascendingOrder("id"),
        },
      ),
  },
  {
    label: "interactionRunMetrics",
    run: (source, target, context) =>
      migrateEntityStore(
        source.interactionRunMetrics,
        target.interactionRunMetrics,
        "interactionRunMetrics",
        {
          order: ascendingOrder("id"),
          mapEntity: (entity) => ({
            ...entity,
            interactionRunId: resolveMappedId(
              context.interactionRunIds,
              entity.interactionRunId,
              "interaction run",
            ),
          }),
        },
      ),
  },
  {
    label: "reviewFindings",
    run: (source, target, context) =>
      migrateEntityStore(
        source.reviewFindings,
        target.reviewFindings,
        "reviewFindings",
        {
          order: ascendingOrder("id"),
          mapEntity: (entity) => ({
            ...entity,
            interactionRunId: resolveMappedId(
              context.interactionRunIds,
              entity.interactionRunId,
              "interaction run",
            ),
          }),
        },
      ),
  },
  {
    label: "discussionMappings",
    run: (source, target, context) =>
      migrateEntityStore(
        source.discussionMappings,
        target.discussionMappings,
        "discussionMappings",
        {
          order: ascendingOrder("id"),
          mapEntity: (entity) => ({
            ...entity,
            tenantId: resolveMappedId(
              context.tenantIds,
              entity.tenantId,
              "tenant",
            ),
            lastInteractionRunId: entity.lastInteractionRunId
              ? resolveMappedId(
                  context.interactionRunIds,
                  entity.lastInteractionRunId,
                  "interaction run",
                )
              : null,
          }),
        },
      ),
  },
];

const cliOutputStorage = new AsyncLocalStorage<CliOutput>();

function output(): CliOutput {
  return cliOutputStorage.getStore() ?? new CliOutput("pretty");
}

function prettyHeading(value: string): string {
  return output().style("heading", value);
}

function prettyOutcome(
  value: string,
  semantic: "success" | "warning" | "failure" | "active" = "success",
): string {
  return output().style(semantic, value);
}

function prettyFields(values: readonly (readonly [string, unknown])[]): string {
  return formatKeyValues(values, "~", {
    label: (label) => output().style("muted", label),
    null: (value) => output().style("muted", value),
  });
}

function prettyField(label: string, value: unknown): string {
  return `${output().style("muted", label)}: ${String(value)}`;
}

function prettyTableStyles() {
  return {
    header: (value: string) => output().style("strong", value),
    separator: (value: string) => output().style("muted", value),
  };
}

function prettyStatus(value: string): string {
  const normalized = value.toLowerCase();
  if (["ready", "completed", "success", "active"].includes(normalized)) {
    return output().style("success", value);
  }
  if (
    ["setup_required", "queued", "pending", "in_progress"].includes(normalized)
  ) {
    return output().style(
      normalized === "in_progress" ? "active" : "warning",
      value,
    );
  }
  if (["failed", "cancelled", "expired", "error"].includes(normalized)) {
    return output().style("failure", value);
  }
  return value;
}

function decorateTable(table: string): string {
  const [header, separator, ...rows] = table.split("\n");
  return [
    header ? output().style("strong", header) : "",
    separator ? output().style("muted", separator) : "",
    ...rows,
  ].join("\n");
}

export async function runCli(
  argv: string[] = process.argv.slice(2),
  dependencies: CliDependencies = {},
): Promise<number> {
  const parsed = parseCliArgs(argv);
  const cliOutput = new CliOutput(
    resolveOutputMode(parsed.options),
    dependencies,
  );
  return cliOutputStorage.run(cliOutput, () =>
    runCliCommand(argv, dependencies),
  );
}

async function runCliCommand(
  argv: string[],
  dependencies: CliDependencies,
): Promise<number> {
  loadLocalEnvFile();
  const config = loadConfig();
  const { positionals, options } = parseCliArgs(argv);
  const [resource, action, subAction] = positionals;
  const logger = createLogger(
    output().mode === "json" || (resource === "mr" && action === "review")
      ? "silent"
      : config.logLevel,
    output().stderr,
  );

  if (options.help === true || options.help === "true") {
    printHelp(
      positionals,
      true,
      dependencies.harnessDefinitions,
      resource === "model-profile" ? options.harness : undefined,
    );
    return 0;
  }

  if (resource === "tenant" && action === "add") {
    await initializePlatformRegistry({
      platformModules: config.platformModules,
      env: process.env,
      logger: logger.child({ component: "platform-registry" }),
    });

    const rawData: Record<string, unknown> = {};
    for (const key in options) {
      const camelKey = key.replace(/-([a-z])/g, (match, p1: string) =>
        p1.toUpperCase(),
      );
      rawData[camelKey] = options[key];
    }
    rawData.modelProfileName = options["model-profile"];
    const tenant = tenantAddSchema.parse(rawData);
    const platform = getPlatforms().find(
      (p) => p.getPlatformInfo().slug === tenant.platform,
    );
    if (!platform) {
      throw new Error(
        `Unsupported platform: ${tenant.platform}. Supported platforms are: ${getPlatforms()
          .map((p) => p.getPlatformInfo().slug)
          .join(", ")}`,
      );
    }
    const platformSchema = platform.getTenantRegistrationSchema();
    const parsedPlatformConfig = platformSchema.parse(rawData);

    return withStorage(options, config, async (storage) => {
      const connection = await storage.resolvePlatformConnection(
        tenant.connection,
      );
      if (!connection) {
        throw new Error(`Platform connection ${tenant.connection} not found`);
      }
      if (connection.platform !== platform.getPlatformInfo().slug) {
        throw new Error(
          `Platform connection ${connection.name} uses ${connection.platform}, expected ${platform.getPlatformInfo().slug}`,
        );
      }
      if (connection.status !== "ready") {
        throw new Error(`Platform connection ${connection.name} is not ready`);
      }
      await platform.onBeforeAddTenant?.(parsedPlatformConfig, connection);
      const newTenant = {
        key: platform.getTenantKey(parsedPlatformConfig, connection),
        platform: platform.getPlatformInfo().slug,
        platformConnectionId: connection.id,
        platformConfigJson: JSON.stringify(parsedPlatformConfig),
        ...(tenant.modelProfileName !== undefined
          ? { modelProfileName: tenant.modelProfileName }
          : {}),
      };
      const savedTenant = await storage.upsertTenant(newTenant);
      const result = {
        ...summarizeTenant(savedTenant),
        platformConnectionName: connection.name,
      };
      output().result(result, {
        pretty: `${prettyOutcome("Tenant saved.")}\n${formatTenantDetails(result)}`,
        plain: `tenant saved\n${formatTenantDetails(result, true)}`,
      });
      return 0;
    });
  }

  if (resource === "platform" && action === "connection" && subAction) {
    await initializePlatformRegistry({
      platformModules: config.platformModules,
      env: process.env,
      logger: logger.child({ component: "platform-registry" }),
    });
    const rawData = mapCliOptions(options);

    if (subAction === "add") {
      const name = z.string().min(1).parse(options.name);
      const platformSlug = z
        .string()
        .min(1)
        .default("gitlab")
        .parse(options.platform);
      const platform = getPlatforms().find(
        (candidate) => candidate.getPlatformInfo().slug === platformSlug,
      );
      if (!platform) {
        throw new Error(`Unsupported platform: ${platformSlug}`);
      }
      const connectionConfig = platform
        .getConnectionRegistrationSchema()
        .parse(rawData);
      const recreate = options.recreate === true || options.recreate === "true";

      return withStorage(options, config, async (storage) => {
        const existing = await storage.resolvePlatformConnection(name);
        if (existing && !recreate) {
          throw new Error(`Platform connection name "${name}" already exists`);
        }
        if (existing && existing.platform !== platformSlug) {
          throw new Error(
            `Platform connection ${name} uses ${existing.platform}, expected ${platformSlug}`,
          );
        }
        const lifecycle = existing
          ? ((await platform.onBeforeRecreateConnection?.(
              existing,
              connectionConfig,
            )) ?? {
              status:
                (await platform.onBeforeAddConnection?.(connectionConfig)) ??
                "ready",
            })
          : {
              status:
                (await platform.onBeforeAddConnection?.(connectionConfig)) ??
                "ready",
            };
        writePlatformConnectionNotices(lifecycle.notices);
        const saved = existing
          ? await storage.updatePlatformConnection({
              reference: existing.id,
              status: lifecycle.status,
              platformConnectionConfigJson: JSON.stringify(connectionConfig),
            })
          : await storage.createPlatformConnection({
              name,
              platform: platformSlug,
              status: lifecycle.status,
              platformConnectionConfigJson: JSON.stringify(connectionConfig),
            });
        const setupUrl = platform.getConnectionSetupUrl?.(connectionConfig);
        const result = {
          ...summarizePlatformConnection(saved),
          setupUrl: setupUrl ?? null,
          notices: lifecycle.notices ?? [],
        };
        output().result(result, {
          pretty: formatPlatformConnectionDetails(
            result,
            "Platform connection saved.",
          ),
          plain: formatPlatformConnectionDetails(
            result,
            "platform connection saved",
            true,
          ),
        });
        return 0;
      });
    }

    if (subAction === "list") {
      return withStorage(options, config, async (storage) => {
        const connections = await listAll(storage.stores.platformConnections, {
          order: [{ field: "name", direction: "asc" }],
        });
        const result = connections.map(summarizePlatformConnection);
        output().result(result, {
          pretty:
            result.length === 0
              ? output().style("muted", "No platform connections configured.")
              : formatPlatformConnectionTable(result),
          plain:
            result.length === 0
              ? "No platform connections configured."
              : formatPlatformConnectionList(result),
        });
        return 0;
      });
    }

    const reference = z
      .string()
      .min(1)
      .parse(options.connection ?? options.name);
    return withStorage(options, config, async (storage) => {
      const existing = await storage.resolvePlatformConnection(reference);
      if (!existing) {
        throw new Error(`Platform connection ${reference} not found`);
      }
      if (subAction === "describe") {
        const result = summarizePlatformConnection(existing);
        output().result(result, {
          pretty: formatPlatformConnectionDetails(result),
          plain: formatPlatformConnectionDetails(result, undefined, true),
        });
        return 0;
      }
      if (subAction === "remove") {
        const platform = getPlatforms().find(
          (candidate) => candidate.getPlatformInfo().slug === existing.platform,
        );
        if (!platform) {
          throw new Error(`Unsupported platform: ${existing.platform}`);
        }
        writePlatformConnectionNotices(
          await platform.onBeforeRemoveConnection?.(existing),
        );
        await storage.deletePlatformConnection(reference);
        const result = {
          removed: true,
          ...summarizePlatformConnection(existing),
        };
        output().result(result, {
          pretty: prettyOutcome(
            `Platform connection ${existing.name} removed.`,
          ),
          plain: `platform connection removed\n${formatPlatformConnectionDetails(result, undefined, true)}`,
        });
        return 0;
      }
      if (subAction !== "update") {
        throw new Error(`Unsupported platform connection action: ${subAction}`);
      }
      if (typeof options.name === "string" && options.name !== existing.name) {
        throw new Error("Platform connection name is immutable");
      }
      if (
        typeof options.platform === "string" &&
        options.platform !== existing.platform
      ) {
        throw new Error("Platform connection platform is immutable");
      }
      const platform = getPlatforms().find(
        (candidate) => candidate.getPlatformInfo().slug === existing.platform,
      );
      if (!platform) {
        throw new Error(`Unsupported platform: ${existing.platform}`);
      }
      const currentConfig = JSON.parse(
        existing.platformConnectionConfigJson,
      ) as Record<string, unknown>;
      const patch = Object.fromEntries(
        Object.entries(rawData).filter(
          ([key]) =>
            ![
              "name",
              "platform",
              "connection",
              "sqliteDatabasePath",
              "storageProviderModule",
            ].includes(key),
        ),
      );
      const combined = platform
        .getConnectionRegistrationSchema()
        .parse({ ...currentConfig, ...patch });
      const status =
        (await platform.onBeforeUpdateConnection?.(existing, combined)) ??
        existing.status;
      const updated = await storage.updatePlatformConnection({
        reference,
        status,
        platformConnectionConfigJson: JSON.stringify(combined),
      });
      const result = summarizePlatformConnection(updated);
      output().result(result, {
        pretty: formatPlatformConnectionDetails(
          result,
          "Platform connection updated.",
        ),
        plain: formatPlatformConnectionDetails(
          result,
          "platform connection updated",
          true,
        ),
      });
      return 0;
    });
  }

  if (resource === "tenant" && action === "list") {
    return withStorage(options, config, async (storage) => {
      const tenants = await listAll(storage.stores.tenants, {
        order: [{ field: "key", direction: "asc" }],
      });
      const connections = await listAll(storage.stores.platformConnections);
      const connectionNames = new Map(
        connections.map((connection) => [connection.id, connection.name]),
      );
      const result = tenants.map((tenant) => ({
        ...summarizeTenant(tenant),
        platformConnectionName:
          connectionNames.get(tenant.platformConnectionId) ?? null,
      }));
      output().result(result, {
        pretty:
          result.length === 0
            ? output().style("muted", "No tenants registered.")
            : formatTenantTable(result),
        plain:
          result.length === 0
            ? "No tenants registered."
            : formatTenantList(result),
      });
      return 0;
    });
  }

  if (resource === "tenant" && action === "set-profile") {
    const tenant = tenantProfileSchema.parse({
      tenantId: options["tenant-id"],
      tenantKey: options.key,
      modelProfileName: options["model-profile"],
      databasePath: options["sqlite-database-path"],
    });
    return withStorage(options, config, async (storage) => {
      const persistedTenant = await resolveTenantByLookup(storage, tenant);
      if (!persistedTenant) {
        throw new Error(
          tenant.tenantId
            ? `Tenant ${tenant.tenantId} not found`
            : `Tenant ${tenant.tenantKey} not found`,
        );
      }
      const updatedTenant = await storage.setTenantModelProfile(
        persistedTenant.key,
        tenant.modelProfileName,
      );
      const result = summarizeTenant(updatedTenant);
      output().result(result, {
        pretty: `${prettyOutcome("Tenant profile updated.")}\n${formatTenantDetails(result)}`,
        plain: `tenant profile updated\n${formatTenantDetails(result, true)}`,
      });
      return 0;
    });
  }

  if (resource === "tenant" && action === "clear-profile") {
    const tenant = tenantLookupSchema.parse({
      tenantId: options["tenant-id"],
      tenantKey: options.key,
      databasePath: options["sqlite-database-path"],
    });
    return withStorage(options, config, async (storage) => {
      const persistedTenant = await resolveTenantByLookup(storage, tenant);
      if (!persistedTenant) {
        throw new Error(
          tenant.tenantId
            ? `Tenant ${tenant.tenantId} not found`
            : `Tenant ${tenant.tenantKey} not found`,
        );
      }
      const updatedTenant = await storage.setTenantModelProfile(
        persistedTenant.key,
        null,
      );
      const result = summarizeTenant(updatedTenant);
      output().result(result, {
        pretty: `${prettyOutcome("Tenant profile cleared.")}\n${formatTenantDetails(result)}`,
        plain: `tenant profile cleared\n${formatTenantDetails(result, true)}`,
      });
      return 0;
    });
  }

  if (resource === "tenant" && action === "remove") {
    const tenant = tenantLookupSchema.parse({
      tenantId: options["tenant-id"],
      tenantKey: options.key,
      databasePath: options["sqlite-database-path"],
    });
    const workspaceRoot =
      typeof options["workspace-root"] === "string"
        ? resolve(options["workspace-root"])
        : config.workspaceRoot;
    const runLogDir =
      typeof options["run-log-dir"] === "string"
        ? resolve(options["run-log-dir"])
        : config.runLogDir;
    const assumeYes = options.yes === true || options.yes === "true";
    return withStorage(options, config, async (storage, storageContext) => {
      const persistedTenant = await resolveTenantByLookup(storage, tenant);
      if (!persistedTenant) {
        const result = {
          removed: false,
          reason: "not_found",
          tenantId: tenant.tenantId ?? null,
          tenantKey: tenant.tenantKey ?? null,
        };
        output().result(result, {
          pretty: prettyOutcome(
            tenant.tenantId
              ? `Tenant ${tenant.tenantId} not found.`
              : `Tenant not found for ${tenant.tenantKey}.`,
            "failure",
          ),
        });
        return 1;
      }
      const deletionSummary = await storage.getTenantDeletionSummary(
        persistedTenant.key,
      );
      if (!deletionSummary) {
        output().result(
          {
            removed: false,
            reason: "not_found",
            tenantKey: persistedTenant.key,
          },
          {
            pretty: prettyOutcome(
              `Tenant not found for ${persistedTenant.key}.`,
              "failure",
            ),
          },
        );
        return 1;
      }

      const artifactSummary = await collectTenantArtifactSummary(
        deletionSummary,
        workspaceRoot,
        runLogDir,
      );
      const removalPreview = buildTenantRemovalResult(
        deletionSummary,
        artifactSummary,
        storageContext.sqliteDatabasePath ??
          resolve("./data/review-worker.sqlite"),
        workspaceRoot,
        runLogDir,
      );
      if (output().mode !== "json") {
        output().write(
          formatTenantRemovalSummary(
            deletionSummary,
            artifactSummary,
            removalPreview.databasePath,
            workspaceRoot,
            runLogDir,
          ),
        );
      }

      if (!assumeYes) {
        if (output().mode !== "pretty" || !output().stdinIsTTY) {
          output().result(
            {
              ...removalPreview,
              removed: false,
              reason: "confirmation_required",
            },
            {
              pretty: prettyOutcome(
                "Tenant removal requires confirmation. Re-run with --yes in non-interactive mode.",
                "warning",
              ),
            },
          );
          return 1;
        }

        const confirmed = await promptForConfirmation(
          "Continue and remove all tenant data? [y/N] ",
        );
        if (!confirmed) {
          output().result(
            { ...removalPreview, removed: false, reason: "aborted" },
            {
              pretty: prettyOutcome("Tenant removal aborted.", "warning"),
            },
          );
          return 1;
        }
      }

      const deletedSummary = await storage.deleteTenantWithSummary(
        persistedTenant.key,
      );
      if (!deletedSummary) {
        throw new Error(
          `Tenant ${persistedTenant.key} disappeared during removal`,
        );
      }

      await deleteTenantArtifactsForSummary(
        deletedSummary,
        workspaceRoot,
        runLogDir,
      );

      const result = {
        ...removalPreview,
        removed: true,
        tenant: summarizeTenant(deletedSummary.tenant),
      };
      output().result(result, {
        pretty: `${prettyOutcome("Tenant removed.")}\n${formatTenantDetails(result.tenant)}`,
        plain: `tenant removed\n${formatTenantDetails(result.tenant, true)}`,
      });
      return 0;
    });
  }

  if (resource === "model-profile" && action && action !== "add")
    validateProfileFlags(action, options);
  const loadCatalog = dependencies.createHarnessCatalog ?? createHarnessCatalog;
  if (resource === "model-profile" && action === "check") {
    const catalog = await loadCatalog(config);
    const name = modelProfileNameSchema.optional().parse(options.name);
    return withStorage(options, config, async (storage) => {
      if (name) {
        const profile = await storage.stores.modelProfiles.get(name);
        if (!profile)
          throw new CliError(
            "model_profile_not_found",
            `Model profile "${name}" was not found.`,
          );
        return checkModelProfiles([profile], catalog, output());
      }
      const profiles = await listAll(storage.stores.modelProfiles, {
        order: [{ field: "name", direction: "asc" }],
      });
      return checkModelProfiles(profiles, catalog, output());
    });
  }

  if (resource === "model-profile" && action === "available-models") {
    const catalog = await loadCatalog(config);
    const selection = availableModelsSchema.parse({
      harness: options.harness,
      modelProfileName: options["model-profile"],
      authToken: options["auth-token"],
      databasePath: options["sqlite-database-path"],
    });
    if (!selection.modelProfileName) {
      return listAvailableModels(null, selection.authToken ?? null, {
        output: output(),
        adapter: requireHarness(
          catalog.adapters,
          selection.harness ?? catalog.defaultHarness,
          null,
        ),
      });
    }
    const profileName = selection.modelProfileName;

    return withStorage(options, config, async (storage) => {
      const profile = await storage.stores.modelProfiles.get(profileName);
      if (!profile) {
        throw new CliError(
          "model_catalog_unavailable",
          `Model profile "${profileName}" was not found, so its model catalog cannot be loaded.`,
          { profileName },
        );
      }
      return listAvailableModels(profile, null, {
        output: output(),
        adapter: resolveProfileHarness(profile, catalog),
      });
    });
  }

  if (resource === "model-profile" && action === "add") {
    const catalog = await loadCatalog(config);
    const profile = modelProfileSchema.parse({
      harness: options.harness,
      name: options.name,
      authToken: options["auth-token"],
      reviewModel: options["review-model"],
      textGenerationModel: options["text-generation-model"],
      reviewReasoningEffort: options["review-reasoning-effort"],
      textGenerationReasoningEffort:
        options["text-generation-reasoning-effort"],
      routingModel: options["routing-model"],
      routingReasoningEffort: options["routing-reasoning-effort"],
      isDefault:
        "default" in options
          ? options.default === true || options.default === "true"
          : undefined,
      databasePath: options["sqlite-database-path"],
    });
    return withStorage(options, config, async (storage) => {
      const upsertInput = buildModelProfileUpsertInput(options, profile);
      const existingProfile = await storage.stores.modelProfiles.get(
        profile.name,
      );
      const selected = requireHarness(
        catalog.adapters,
        (upsertInput.harness === undefined
          ? existingProfile?.harness
          : upsertInput.harness) ?? catalog.defaultHarness,
        profile.name,
      );
      upsertInput.harnessOptions = readHarnessFlags(selected, options);
      upsertInput.clearHarnessOptions = isTrueOption(
        options["clear-harness-options"],
      );
      const effectiveProfile = resolveModelProfileUpsertInput(
        existingProfile,
        upsertInput,
        catalog,
      );
      const modelValidation = await validateProfileModels(
        effectiveProfile,
        isTrueOption(options["ignore-missing-model"]),
        {
          output: output(),
          adapter: selected,
        },
      );
      const savedProfile = await storage.upsertModelProfile(
        upsertInput,
        catalog,
      );
      const result = {
        ...summarizeModelProfile(
          savedProfile,
          catalog.defaultHarness,
          catalog.adapters,
        ),
        modelValidation,
      };
      output().result(result, {
        pretty: `${formatModelProfileSummary("Model profile saved.", result)}\n${prettyField("modelValidation", modelValidation.status)}`,
        plain: `${formatModelProfileSummary("model profile saved", result, true)}\nmodelValidation: ${modelValidation.status}`,
      });
      return 0;
    });
  }

  if (resource === "model-profile" && action === "list") {
    return withStorage(options, config, async (storage) => {
      const profiles = await listAll(storage.stores.modelProfiles, {
        order: [
          { field: "isDefault", direction: "desc" },
          { field: "name", direction: "asc" },
        ],
      });
      const result = profiles.map((profile) =>
        summarizeModelProfile(
          profile,
          config.defaultHarness,
          dependencies.harnessDefinitions,
        ),
      );
      output().result(result, {
        pretty:
          result.length === 0
            ? output().style("muted", "No model profiles configured.")
            : formatModelProfileTable(result),
        plain:
          result.length === 0
            ? "No model profiles configured."
            : result
                .map((profile) => formatModelProfileValues(profile, true))
                .join("\n\n"),
      });
      return 0;
    });
  }

  if (resource === "model-profile" && action === "remove") {
    const profile = modelProfileLookupSchema.parse({
      name: options.name,
      databasePath: options["sqlite-database-path"],
    });
    return withStorage(options, config, async (storage) => {
      const removedProfile = await storage.deleteModelProfile(profile.name);
      if (!removedProfile) {
        output().result(
          { removed: false, reason: "not_found", name: profile.name },
          {
            pretty: prettyOutcome(
              `Model profile ${profile.name} not found.`,
              "failure",
            ),
          },
        );
        return 1;
      }

      const result = {
        removed: true,
        ...summarizeModelProfile(
          removedProfile,
          config.defaultHarness,
          dependencies.harnessDefinitions,
        ),
      };
      output().result(result, {
        pretty: formatModelProfileSummary("Model profile removed.", result),
        plain: formatModelProfileSummary("model profile removed", result, true),
      });
      return 0;
    });
  }

  if (resource === "model-profile" && action === "set-default") {
    const profile = modelProfileLookupSchema.parse({
      name: options.name,
      databasePath: options["sqlite-database-path"],
    });
    return withStorage(options, config, async (storage) => {
      const updatedProfile = await storage.setDefaultModelProfile(profile.name);
      if (!updatedProfile) {
        output().result(
          { updated: false, reason: "not_found", name: profile.name },
          {
            pretty: prettyOutcome(
              "No model profile selected as default.",
              "failure",
            ),
          },
        );
        return 1;
      }

      const result = summarizeModelProfile(
        updatedProfile,
        config.defaultHarness,
        dependencies.harnessDefinitions,
      );
      output().result(result, {
        pretty: formatModelProfileSummary(
          "Default model profile updated.",
          result,
        ),
        plain: formatModelProfileSummary(
          "default model profile updated",
          result,
          true,
        ),
      });
      return 0;
    });
  }

  if (resource === "model-profile" && action === "clear-default") {
    return withStorage(options, config, async (storage) => {
      await storage.setDefaultModelProfile(null);
      output().result(
        { cleared: true, defaultModelProfileName: null },
        { pretty: prettyOutcome("Default model profile cleared.") },
      );
      return 0;
    });
  }

  if (resource === "storage" && action === "migrate") {
    const migration = storageMigrationSchema.parse({
      fromProviderModule:
        options["from-storage-provider-module"] ??
        options["source-storage-provider-module"],
      toProviderModule:
        options["to-storage-provider-module"] ??
        options["destination-storage-provider-module"],
      fromSqliteDatabasePath:
        options["from-sqlite-database-path"] ??
        options["source-sqlite-database-path"],
      toSqliteDatabasePath:
        options["to-sqlite-database-path"] ??
        options["destination-sqlite-database-path"],
    });

    return withStoragePair(
      {
        providerModule: migration.fromProviderModule,
        sqliteDatabasePath: migration.fromSqliteDatabasePath,
      },
      {
        providerModule: migration.toProviderModule,
        sqliteDatabasePath: migration.toSqliteDatabasePath,
      },
      async (sourceRuntime, targetRuntime) => {
        const migratedCounts = await migrateStorageStores(
          sourceRuntime.storage.stores,
          targetRuntime.storage.stores,
        );
        const total = Object.values(migratedCounts).reduce(
          (sum, count) => sum + count,
          0,
        );
        const event: StorageMigrationEvent = {
          type: "migration_completed",
          source: {
            provider: sourceRuntime.provider.getProviderId(),
            module: sourceRuntime.moduleSpecifier,
          },
          destination: {
            provider: targetRuntime.provider.getProviderId(),
            module: targetRuntime.moduleSpecifier,
          },
          counts: migratedCounts,
          total,
        };
        output().event(
          event,
          formatStorageMigrationSummary(
            sourceRuntime,
            targetRuntime,
            migratedCounts,
          ),
        );
        return 0;
      },
    );
  }

  if (resource === "mr" && action === "describe") {
    return runCodeReviewDescribeCommand(options, config);
  }

  if (resource === "mr" && action === "review") {
    return runMergeRequestReviewCommand(options, config, logger);
  }

  if (resource === "mr" && action === "report") {
    return runMergeRequestReportCommand(options, config);
  }

  if (resource === "metrics" && action === "sessions") {
    return withStorage(options, config, async (storage) => {
      const range = parseMetricsDateRange({
        from: options.from,
        to: options.to,
      });
      const selected = options.harness;
      if (
        selected !== undefined &&
        (typeof selected !== "string" || !selected.trim())
      )
        throw new Error("--harness requires an ID");
      const harness =
        (dependencies.harnessDefinitions ?? registeredHarnesses).find(
          (entry) => entry.id === selected,
        )?.metricsName ?? selected;
      const result = await loadMetricsSessions(storage, {
        ...(harness ? { harness } : {}),
        connection:
          typeof options.connection === "string" ? options.connection : null,
        ...range,
      });
      const allSessions = options["all-sessions"] === true;
      output().result(result, {
        pretty:
          result.units.length === 0
            ? output().style("muted", "No stored harness metrics found.")
            : formatMetricsSessionsResult(
                result,
                true,
                allSessions,
                dependencies.harnessDefinitions,
              ),
        plain: formatMetricsSessionsResult(
          result,
          false,
          allSessions,
          dependencies.harnessDefinitions,
        ),
      });
      return 0;
    });
  }

  if (resource === "metrics" && action === "collect") {
    const catalog = await loadCatalog(config);
    return withStorage(options, config, async (storage) => {
      const runLogDirectory =
        typeof options["run-log-dir"] === "string"
          ? resolve(options["run-log-dir"])
          : config.runLogDir;
      const result = await collectMetrics(storage, {
        adapters: catalog.adapters,
        runLogDirectory,
        dryRun: options["dry-run"] === true,
      });
      output().result(result, {
        pretty: formatMetricsCollectResult(result),
      });
      return 0;
    });
  }

  if (output().mode === "json") {
    throw new Error(
      `Unsupported command: ${positionals.join(" ") || "(none)"}. Use --help to list commands.`,
    );
  }
  printHelp(positionals);
  return 1;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const options: Record<string, string | boolean> = Object.create(
    null,
  ) as Record<string, string | boolean>;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "-r" || token?.startsWith("-r=")) {
      const inlineValue = token === "-r" ? undefined : token.slice(3);
      if (inlineValue !== undefined) {
        options.report = inlineValue;
        continue;
      }
      const nextToken = argv[index + 1];
      if (
        nextToken &&
        !nextToken.startsWith("--") &&
        !isRecognizedShortOption(nextToken)
      ) {
        options.report = nextToken;
        index += 1;
      } else {
        options.report = true;
      }
      continue;
    }
    if (!token?.startsWith("--")) {
      positionals.push(token ?? "");
      continue;
    }

    const option = token.slice(2);
    const equals = option.indexOf("=");
    const key = equals < 0 ? option : option.slice(0, equals);
    const inlineValue = equals < 0 ? undefined : option.slice(equals + 1);
    if (!key) {
      continue;
    }

    if (inlineValue !== undefined) {
      options[key] = inlineValue;
      continue;
    }

    const nextToken = argv[index + 1];
    if (
      nextToken &&
      !nextToken.startsWith("--") &&
      !isRecognizedShortOption(nextToken)
    ) {
      options[key] = nextToken;
      index += 1;
      continue;
    }

    options[key] = true;
  }

  return { positionals, options };
}

function isRecognizedShortOption(token: string): boolean {
  return token === "-r" || token.startsWith("-r=");
}

async function withStorage<T>(
  options: Record<string, string | boolean>,
  config: ReturnType<typeof loadConfig>,
  run: (
    storage: StorageHelpers,
    context: { sqliteDatabasePath?: string | undefined },
  ) => Promise<T>,
): Promise<T> {
  const env = {
    ...process.env,
  };
  if (typeof options["sqlite-database-path"] === "string") {
    env.SQLITE_DATABASE_PATH = options["sqlite-database-path"];
  }

  const storageRuntime = await initializeStorageRuntime({
    providerModule:
      typeof options["storage-provider-module"] === "string"
        ? options["storage-provider-module"]
        : config.storageProviderModule,
    env,
  });

  try {
    return await run(storageRuntime.storage, {
      sqliteDatabasePath:
        typeof env.SQLITE_DATABASE_PATH === "string"
          ? resolve(env.SQLITE_DATABASE_PATH)
          : undefined,
    });
  } finally {
    await storageRuntime.provider.close();
  }
}

export function detectCliCommand(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
): string {
  if (env.REVIEWPHIN_CLI_COMMAND?.trim()) {
    return env.REVIEWPHIN_CLI_COMMAND.trim();
  }

  if (env.npm_lifecycle_event === "cli" && env.npm_execpath?.includes("pnpm")) {
    return "pnpm cli";
  }

  const scriptPath = argv[1];
  return scriptPath ? `node ${scriptPath}` : "reviewphin";
}

function printHelp(
  positionals: string[] = [],
  fallbackToAllCommands = true,
  definitions: readonly HarnessDefinition[] = registeredHarnesses,
  selected?: string | boolean,
): boolean {
  const cliCommand = detectCliCommand();
  const platforms = getPlatforms(createLogger("silent", output().stderr));
  const commands: string[] = [];
  for (const platform of platforms) {
    const info = platform.getPlatformInfo();

    const platformParams: {
      paramString: string;
      isOptional: boolean;
      priority?: number | undefined;
    }[] = [
      {
        paramString: `--platform ${info.slug}`,
        /**
         * even though technically optional and has defaults, platform probably should be always provided for clarity
         */
        isOptional: false,
        priority: -1,
      },
      {
        paramString: `--model-profile <name>`,
        isOptional: true,
      },
      {
        paramString: `--connection <name-or-id>`,
        isOptional: false,
        priority: -0.75,
      },
      {
        paramString: `--sqlite-database-path <path>`,
        isOptional: true,
        priority: 1,
      },
      {
        paramString: `--storage-provider-module <module>`,
        isOptional: true,
        priority: 2,
      },
    ];
    platformParams.push(
      ...getSchemaCliParams(platform.getTenantRegistrationSchema()),
    );

    const sortedParams = platformParams.toSorted(
      (a, b) => (a.priority ?? 0) - (b.priority ?? 0),
    );

    const paramStrings = sortedParams.map((p) =>
      p.isOptional ? `[${p.paramString}]` : p.paramString,
    );

    commands.push(`tenant add ${paramStrings.join(" ")}`);

    const connectionParams = getSchemaCliParams(
      platform.getConnectionRegistrationSchema(),
    );
    commands.push(
      `platform connection add --name <name> --platform ${info.slug} ${formatCliParams(connectionParams)} [--recreate]`,
      `platform connection update --connection <name-or-id> ${formatCliParams(
        connectionParams.map((param) => ({ ...param, isOptional: true })),
      )}`,
    );
  }
  commands.push(
    "platform connection remove --connection <name-or-id>",
    "platform connection list",
    "platform connection describe --connection <name-or-id>",
    "tenant list [--sqlite-database-path <path>] [--storage-provider-module <module>]",
    "tenant set-profile (--tenant-id <id> | --key <key>) --model-profile <name> [--sqlite-database-path <path>] [--storage-provider-module <module>]",
    "tenant clear-profile (--tenant-id <id> | --key <key>) [--sqlite-database-path <path>] [--storage-provider-module <module>]",
    "tenant remove (--tenant-id <id> | --key <key>) [--sqlite-database-path <path>] [--storage-provider-module <module>] [--workspace-root <path>] [--run-log-dir <path>] [--yes]",
    "model-profile add --name <name> [--harness <id> | --clear-harness] [--clear-harness-options] [--auth-token <token>] [--clear-auth-token] [--review-model <name>] [--clear-review-model] [--text-generation-model <name>] [--clear-text-generation-model] [--review-reasoning-effort <low|medium|high|xhigh>] [--clear-review-reasoning-effort] [--text-generation-reasoning-effort <low|medium|high|xhigh>] [--clear-text-generation-reasoning-effort] [--routing-model <name>] [--clear-routing-model] [--routing-reasoning-effort <low|medium|high|xhigh>] [--clear-routing-reasoning-effort] [--default] [--ignore-missing-model] [--sqlite-database-path <path>] [--storage-provider-module <module>]",
    ...harnessHelp(definitions, selected),
    "model-profile available-models [--model-profile <name> | [--harness <id>] [--auth-token <token>]] [--sqlite-database-path <path>] [--storage-provider-module <module>]",
    "model-profile check [--name <name>] [--sqlite-database-path <path>] [--storage-provider-module <module>]",
    "model-profile list [--sqlite-database-path <path>] [--storage-provider-module <module>]",
    "model-profile remove --name <name> [--sqlite-database-path <path>] [--storage-provider-module <module>]",
    "model-profile set-default --name <name> [--sqlite-database-path <path>] [--storage-provider-module <module>]",
    "model-profile clear-default [--sqlite-database-path <path>] [--storage-provider-module <module>]",
    "storage migrate --from-storage-provider-module <module> [--from-sqlite-database-path <path>] --to-storage-provider-module <module> [--to-sqlite-database-path <path>]",
    "mr describe (--tenant-id <id> | --key <key>) --code-review-id <id> [--current-interaction-job-id <id>] [--trigger-comment-id <id> --trigger-comment-action <create|update> [--trigger-comment-updated-at <iso>] [--trigger-comment-body <text>]] [--sqlite-database-path <path>] [--storage-provider-module <module>]",
    "mr report --key <tenant-key> [--from <YYYY-MM-DD>] [--latest | --limit <count>] [--code-review-id <id> | --code-review <id>] [--trigger-type <manual-review|direct-mention|follow-up-comment|summary-follow-up> | --type <type>] [--publication-mode <publish|no-publish>] [--report <path> | -r <path>] [--sqlite-database-path <path>] [--storage-provider-module <module>]",
    "mr review (--tenant-id <id> | --key <tenant-key>) (--trigger-comment-url <url> | --trigger-comment-id <id> | --trigger-text <text> | --trigger-text-file <path>) [--code-review-id <id>] [--force-new] [--watch | --no-watch] [--no-publish | --no-comment] [--report <path> | -r <path>] [--sqlite-database-path <path>] [--storage-provider-module <module>] [--run-log-dir <path>]",
    "metrics sessions [--harness <id>] [--connection <name>] [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>] [--all-sessions] [--sqlite-database-path <path>] [--storage-provider-module <module>]",
    "metrics collect [--run-log-dir <path>] [--dry-run] [--sqlite-database-path <path>] [--storage-provider-module <module>]",
  );

  const positionalPrefix = positionals.join(" ");
  const matchingCommands = positionalPrefix
    ? commands.filter(
        (command) =>
          command === positionalPrefix ||
          command.startsWith(`${positionalPrefix} `),
      )
    : commands;
  if (matchingCommands.length === 0 && !fallbackToAllCommands) {
    return false;
  }
  const displayedCommands =
    matchingCommands.length > 0 ? matchingCommands : commands;

  const sortedCommands = displayedCommands.toSorted((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  if (output().mode === "pretty") {
    const groupedCommands = groupHelpCommands(sortedCommands);
    const lines = [
      prettyHeading("Usage"),
      ...groupedCommands.flatMap((group) => [
        "",
        prettyHeading(group.label),
        ...group.commands.map((command) =>
          formatPrettyHelpCommand(cliCommand, command),
        ),
      ]),
      "",
      prettyHeading("Global options"),
      formatPrettyHelpOption(
        "--output <pretty|plain|json>",
        "Select the result format (default: pretty).",
      ),
      formatPrettyHelpOption("--json", "Alias for --output json."),
      formatPrettyHelpOption("--help", "Show command help."),
    ];
    output().write(lines.join("\n"));
    return true;
  }

  const usageLines = sortedCommands.map(
    (command) =>
      `  ${cliCommand} ${command} [--output <pretty|plain|json>] [--json] [--help]`,
  );
  output().write(["Usage:", ...usageLines].join("\n"));
  return true;
}

interface HelpCommandGroup {
  readonly key: string;
  readonly label: string;
  readonly order: number;
  readonly commands: string[];
}

function groupHelpCommands(commands: readonly string[]): HelpCommandGroup[] {
  const groups = new Map<string, HelpCommandGroup>();
  for (const command of commands) {
    const definition = getHelpGroup(command);
    const group = groups.get(definition.key) ?? {
      ...definition,
      commands: [],
    };
    group.commands.push(command);
    groups.set(group.key, group);
  }
  return [...groups.values()].toSorted(
    (left, right) => left.order - right.order,
  );
}

function getHelpGroup(command: string): Omit<HelpCommandGroup, "commands"> {
  if (command.startsWith("platform connection ")) {
    return { key: "connections", label: "Platform connections", order: 0 };
  }
  if (command.startsWith("tenant ")) {
    return { key: "tenants", label: "Tenants", order: 1 };
  }
  if (command.startsWith("model-profile ")) {
    return { key: "profiles", label: "Model profiles", order: 2 };
  }
  if (command.startsWith("storage ")) {
    return { key: "storage", label: "Storage", order: 3 };
  }
  if (command.startsWith("mr ")) {
    return { key: "reviews", label: "Merge requests", order: 4 };
  }
  return { key: "diagnostics", label: "Diagnostics", order: 5 };
}

function formatPrettyHelpCommand(cliCommand: string, command: string): string {
  const syntaxStart = command.search(/\s(?=--|\[|\()/);
  const commandPath =
    syntaxStart === -1 ? command : command.slice(0, syntaxStart);
  const syntax = syntaxStart === -1 ? "" : command.slice(syntaxStart);
  return `  ${output().style("muted", cliCommand)} ${output().style("strong", commandPath)}${colorHelpSyntax(syntax)}`;
}

function formatPrettyHelpOption(syntax: string, description: string): string {
  return `  ${colorHelpSyntax(syntax)}\n    ${output().style("muted", description)}`;
}

function colorHelpSyntax(syntax: string): string {
  return syntax.replace(/--[a-z][a-z0-9-]*|<[^>]+>|[[\]()|]/gi, (token) => {
    if (token.startsWith("--")) {
      return output().style("active", token);
    }
    if (token.startsWith("<")) {
      return output().style("warning", token);
    }
    return output().style("muted", token);
  });
}

interface CliHelpParam {
  readonly paramString: string;
  readonly isOptional: boolean;
  readonly priority?: number | undefined;
}

function getSchemaCliParams(
  schema: z.ZodObject<z.ZodRawShape>,
): CliHelpParam[] {
  return Object.entries(schema.shape).map(([key, propertySchema]) => {
    const optionName = key
      .split(/(?=[A-Z])/)
      .join("-")
      .toLowerCase();
    const isOptional = (propertySchema as z.ZodType).safeParse(
      undefined,
    ).success;

    return {
      paramString: `--${optionName} <value>`,
      isOptional,
      priority: isOptional ? 0 : -0.5,
    };
  });
}

function formatCliParams(params: readonly CliHelpParam[]): string {
  return params
    .toSorted((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
    .map((param) =>
      param.isOptional ? `[${param.paramString}]` : param.paramString,
    )
    .join(" ");
}

async function runCodeReviewDescribeCommand(
  options: Record<string, string | boolean>,
  config: ReturnType<typeof loadConfig>,
): Promise<number> {
  const input = mergeRequestDescribeSchema.parse({
    tenantId: options["tenant-id"],
    tenantKey: options.key,
    codeReviewId: options["code-review-id"] ?? options["merge-request-iid"],
    currentInteractionJobId: options["current-interaction-job-id"],
    triggerNoteId: options["trigger-comment-id"],
    triggerNoteAction: options["trigger-comment-action"],
    triggerNoteUpdatedAt: options["trigger-comment-updated-at"],
    triggerNoteBody: options["trigger-comment-body"],
  });

  return withStorage(options, config, async (storage) => {
    const tenant = await resolveDescribeTenant(storage, input);
    if (!tenant) {
      output().result(
        {
          found: false,
          tenantId: input.tenantId ?? null,
          tenantKey: input.tenantKey ?? null,
          codeReviewId: input.codeReviewId,
        },
        {
          pretty: formatMissingDescribeTenantMessage(
            input.tenantId,
            input.tenantKey,
          ),
        },
      );
      return 1;
    }

    const interactionJobs = await listCodeReviewInteractionJobs(
      storage,
      tenant,
      input.codeReviewId,
    );
    if (
      input.currentInteractionJobId &&
      !interactionJobs.some((job) => job.id === input.currentInteractionJobId)
    ) {
      output().result(
        {
          found: false,
          tenantId: tenant.id,
          codeReviewId: input.codeReviewId,
          interactionJobId: input.currentInteractionJobId,
        },
        {
          pretty: prettyOutcome(
            `Interaction job ${input.currentInteractionJobId} not found for tenant ${tenant.id} merge request ${input.codeReviewId}.`,
            "failure",
          ),
        },
      );
      return 1;
    }

    const currentInteractionJobId =
      input.currentInteractionJobId ?? interactionJobs[0]?.id ?? null;
    const description = await buildCodeReviewDescription(
      storage,
      tenant,
      input.codeReviewId,
      interactionJobs,
      currentInteractionJobId,
      resolveCodeReviewTriggerDedupeInput(input),
    );

    output().result(description, {
      pretty: formatCodeReviewDescription(description),
      plain: formatCodeReviewDescription(description),
    });
    return 0;
  });
}

async function runMergeRequestReportCommand(
  options: Record<string, string | boolean>,
  config: ReturnType<typeof loadConfig>,
): Promise<number> {
  const codeReviewId = resolveEquivalentOptions(
    options,
    "code-review-id",
    "code-review",
  );
  const triggerType = resolveEquivalentOptions(options, "trigger-type", "type");
  const dateRange = parseMetricsDateRange({ from: options.from });
  const input = mergeRequestReportSchema.parse({
    tenantKey: options.key,
    codeReviewId,
    from: dateRange.from ?? undefined,
    latest: Object.hasOwn(options, "latest"),
    limit: options.limit,
    publicationMode: options["publication-mode"],
    triggerType,
    reportPath: options.report,
  });

  return withStorage(options, config, async (storage) => {
    const tenant = await storage.stores.tenants.find({
      key: { eq: input.tenantKey },
    });
    if (!tenant) {
      throw new Error(`Tenant ${input.tenantKey} was not found.`);
    }

    const reports = await loadStoredReviewReports(storage, tenant, input);
    const reportOutput = reports.map(toStoredReviewReportOutput);
    if (input.reportPath && reports.length > 0) {
      const reportPath = resolve(process.cwd(), input.reportPath);
      await writeStoredReviewReports(reportPath, reports);
      output().result(
        {
          count: reports.length,
          reportPath,
          reports: reportOutput,
        },
        {
          pretty: `Wrote ${reports.length} review ${
            reports.length === 1 ? "report" : "reports"
          } to ${reportPath}.`,
        },
      );
      return 0;
    }

    output().result(reportOutput, {
      pretty:
        reports.length === 0
          ? output().style("muted", "No stored review reports found.")
          : () =>
              formatMarkdownForTerminal(
                formatStoredReviewReportsMarkdown(reports),
                output(),
              ),
    });
    return 0;
  });
}

function resolveEquivalentOptions(
  options: Record<string, string | boolean>,
  preferred: string,
  alias: string,
): string | boolean | undefined {
  const preferredValue = options[preferred];
  const aliasValue = options[alias];
  if (
    preferredValue !== undefined &&
    aliasValue !== undefined &&
    preferredValue !== aliasValue
  ) {
    throw new Error(`--${preferred} and --${alias} must have the same value.`);
  }
  return preferredValue ?? aliasValue;
}

async function runMergeRequestReviewCommand(
  options: Record<string, string | boolean>,
  config: ReturnType<typeof loadConfig>,
  logger: ReturnType<typeof createLogger>,
): Promise<number> {
  const input = mergeRequestReviewSchema.parse({
    tenantId: options["tenant-id"],
    tenantKey: options.key,
    triggerCommentUrl: options["trigger-comment-url"],
    triggerCommentId: options["trigger-comment-id"],
    triggerText: options["trigger-text"],
    triggerTextFile: options["trigger-text-file"],
    codeReviewId: options["code-review-id"],
    forceNew: Object.hasOwn(options, "force-new"),
    watchRequested: Object.hasOwn(options, "watch"),
    noWatchRequested: Object.hasOwn(options, "no-watch"),
    noPublishRequested: Object.hasOwn(options, "no-publish"),
    noCommentRequested: Object.hasOwn(options, "no-comment"),
    reportPath: options.report,
  });
  const publicationMode: ReviewPublicationMode =
    input.noPublishRequested || input.noCommentRequested
      ? "no-publish"
      : "publish";
  const selector = await resolveLocalReviewSelector(input);
  await initializePlatformRegistry({
    platformModules: config.platformModules,
    env: process.env,
    logger: logger.child({ component: "platform-registry" }),
  });

  return withStorage(options, config, async (storage) => {
    const tenantRegistry = new TenantRegistry({ storage });
    const resolvedTenant = input.tenantId
      ? await tenantRegistry.getResolvedTenantById(input.tenantId)
      : input.tenantKey
        ? await tenantRegistry.getResolvedTenantByKey(input.tenantKey)
        : null;
    if (!resolvedTenant) {
      throw new Error(
        input.tenantId
          ? `Tenant ${input.tenantId} was not found or its platform connection is not ready.`
          : `Tenant ${input.tenantKey} was not found or its platform connection is not ready.`,
      );
    }
    const platform = getPlatformBySlug(resolvedTenant.tenant.platform);
    if (!platform) {
      throw new Error(
        `Platform ${resolvedTenant.tenant.platform} is not registered.`,
      );
    }
    if (!platform.createLocalInteractionJob) {
      throw new Error(
        `Platform ${resolvedTenant.tenant.platform} does not support local review submission.`,
      );
    }

    const requestId = createId("local-review");
    const platformInteractionJob = await platform.createLocalInteractionJob({
      resolvedTenant,
      storage,
      selector,
      forceNew: input.forceNew,
      requestId,
      createdAt: new Date().toISOString(),
    });
    const interactionJob = {
      ...platformInteractionJob,
      dedupeKey: scopeReviewDedupeKeyToPublicationMode(
        platformInteractionJob.dedupeKey,
        publicationMode,
      ),
      triggerJson:
        publicationMode === "publish"
          ? platformInteractionJob.triggerJson
          : setReviewPublicationMode(
              platformInteractionJob.triggerJson,
              publicationMode,
            ),
    };
    const submitted = await storage.createOrGetInteractionJob({
      ...interactionJob,
      tenantId: resolvedTenant.tenant.id,
    });
    if (
      publicationMode === "publish" &&
      (submitted.created || submitted.job.commentId !== null)
    ) {
      const lifecycle = platform.createTriggerLifecycle({
        resolvedTenant,
        job: submitted.job,
        logger,
      });
      await syncPlatformTriggerLifecycleForJob({
        logger,
        job: submitted.job,
        lifecycle,
      });
    }

    const runLogRoot =
      typeof options["run-log-dir"] === "string"
        ? resolve(options["run-log-dir"])
        : config.runLogDir;
    if (input.noWatchRequested) {
      const summary = await buildReviewWatchSummary({
        storage,
        jobId: submitted.job.id,
        created: submitted.created,
        runLogRoot,
      });
      printReviewSubmissionSummary(summary);
      return 0;
    }

    const controller = new AbortController();
    let signalExitCode: 130 | 143 | null = null;
    const handleSigint = () => {
      signalExitCode ??= 130;
      controller.abort();
    };
    const handleSigterm = () => {
      signalExitCode ??= 143;
      controller.abort();
    };
    process.on("SIGINT", handleSigint);
    process.on("SIGTERM", handleSigterm);
    try {
      const summary = await watchReviewJob({
        storage,
        jobId: submitted.job.id,
        created: submitted.created,
        runLogRoot,
        pollIntervalMs: config.jobPollIntervalMs,
        outputMode: output().mode,
        output: output(),
        tenantKey: resolvedTenant.tenant.key,
        codeReviewId: submitted.job.codeReviewId,
        signal: controller.signal,
      });
      if (
        summary.jobStatus === "completed" &&
        getReviewPublicationMode(submitted.job.triggerJson) === "no-publish"
      ) {
        const reviewResult = await loadCompletedReviewResult(storage, summary);
        if (input.reportPath) {
          await writeReviewReport(
            resolve(process.cwd(), input.reportPath),
            reviewResult,
          );
        } else {
          output().event({ type: "review_result", result: reviewResult }, () =>
            formatReviewReportForTerminal(reviewResult, output()),
          );
        }
      }
      return summary.jobStatus === "completed" ? 0 : 1;
    } catch (error) {
      if (error instanceof ReviewWatchAbortedError && signalExitCode) {
        return signalExitCode;
      }
      throw error;
    } finally {
      process.removeListener("SIGINT", handleSigint);
      process.removeListener("SIGTERM", handleSigterm);
    }
  });
}

async function loadCompletedReviewResult(
  storage: StorageHelpers,
  summary: ReviewWatchSummary,
): Promise<ReviewResult> {
  if (!summary.runId) {
    throw new Error(
      `Completed review job ${summary.jobId} has no interaction run.`,
    );
  }
  const run = await storage.stores.interactionRuns.get(summary.runId);
  if (!run) {
    throw new Error(
      `Completed review job ${summary.jobId} references missing run ${summary.runId}.`,
    );
  }
  if (!run.resultJson) {
    throw new Error(`Completed review run ${run.id} has no review result.`);
  }
  // Normalize only because a watched run may resolve to an older stored record.
  return parsePersistedReviewResult(run.resultJson);
}

async function resolveLocalReviewSelector(
  input: z.infer<typeof mergeRequestReviewSchema>,
): Promise<LocalReviewSelector> {
  if (input.triggerCommentUrl !== undefined) {
    return {
      kind: "comment-url",
      url: input.triggerCommentUrl,
      ...(input.codeReviewId !== undefined
        ? { codeReviewId: input.codeReviewId }
        : {}),
    };
  }
  if (
    input.triggerCommentId !== undefined &&
    input.codeReviewId !== undefined
  ) {
    return {
      kind: "comment-id",
      commentId: input.triggerCommentId,
      codeReviewId: input.codeReviewId,
    };
  }
  let text = input.triggerText;
  if (input.triggerTextFile !== undefined) {
    text = (
      await readFile(resolve(process.cwd(), input.triggerTextFile), "utf8")
    ).trim();
  }
  if (!text || text.trim().length === 0 || input.codeReviewId === undefined) {
    throw new Error("The selected review instruction must not be empty.");
  }
  return {
    kind: "text",
    text: text.trim(),
    codeReviewId: input.codeReviewId,
  };
}

function printReviewSubmissionSummary(summary: ReviewWatchSummary): void {
  output().result(summary, {
    pretty: [
      prettyOutcome(
        summary.created ? "Review submitted." : "Existing review reused.",
        "active",
      ),
      prettyFields([
        ["jobId", summary.jobId],
        ["jobStatus", prettyStatus(summary.jobStatus)],
        ["runId", summary.runId],
        [
          "runStatus",
          summary.runStatus ? prettyStatus(summary.runStatus) : null,
        ],
        ["runLogDirectory", summary.runLogDirectory],
        ["findingCount", summary.findingCount],
        [
          "error",
          summary.error ? output().style("failure", summary.error) : null,
        ],
        ["liveLogsAvailable", summary.liveLogsAvailable],
      ]),
    ].join("\n"),
  });
}

async function resolveDescribeTenant(
  storage: StorageHelpers,
  input: {
    tenantId?: string | undefined;
    tenantKey?: string | undefined;
  },
): Promise<TenantRecord | null> {
  if (input.tenantId) {
    return storage.stores.tenants.get(input.tenantId);
  }

  return storage.stores.tenants.find({
    key: { eq: input.tenantKey! },
  });
}

async function resolveTenantByLookup(
  storage: StorageHelpers,
  input: {
    tenantId?: string | undefined;
    tenantKey?: string | undefined;
  },
): Promise<TenantRecord | null> {
  return resolveDescribeTenant(storage, input);
}

function refineTenantLookup(
  value: {
    tenantId?: string | undefined;
    tenantKey?: string | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  const hasTenantId = value.tenantId !== undefined;
  const hasTenantKey = value.tenantKey !== undefined;

  if (!hasTenantId && !hasTenantKey) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Provide --tenant-id or --key.",
      path: ["tenantId"],
    });
  }

  if (hasTenantId && hasTenantKey) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Provide either --tenant-id or --key, not both.",
      path: ["tenantId"],
    });
  }
}

async function listCodeReviewInteractionJobs(
  storage: StorageHelpers,
  tenant: TenantRecord,
  codeReviewId: number,
): Promise<InteractionJobRecord[]> {
  return listProjectScopedCodeReviewInteractionJobs(
    storage,
    tenant,
    codeReviewId,
  );
}

async function listProjectScopedCodeReviewInteractionJobs(
  storage: StorageHelpers,
  tenant: TenantRecord,
  codeReviewId: number,
): Promise<InteractionJobRecord[]> {
  return listAll(storage.stores.interactionJobs, {
    filters: {
      codeReviewId: { eq: codeReviewId },
      tenantId: { eq: tenant.id },
    },
    order: [
      { field: "enqueuedAt", direction: "desc" },
      { field: "id", direction: "desc" },
    ],
  });
}

async function buildCodeReviewDescription(
  storage: StorageHelpers,
  tenant: TenantRecord,
  codeReviewId: number,
  interactionJobs: readonly InteractionJobRecord[],
  currentInteractionJobId: string | null,
  triggerDedupeInput?: CodeReviewTriggerDedupeInput,
) {
  const interactionJobIds = interactionJobs.map((job) => job.id);
  const hasInteractionJobs = interactionJobIds.length > 0;

  const [
    interactionRuns,
    snapshots,
    discussionMappings,
    interactionJobDiagnostics,
    latestReviewFindingsOverall,
    latestCompletedInteractionOverall,
    previousCompletedInteractionRelativeToCurrent,
    priorReviewFindingsRelativeToCurrent,
  ] = await Promise.all([
    loadInteractionRunsForJobs(storage, interactionJobIds),
    loadSnapshotsForJobs(storage, interactionJobIds),
    listAll(storage.stores.discussionMappings, {
      filters: {
        tenantId: { eq: tenant.id },
        codeReviewId: { eq: codeReviewId },
      },
      order: [
        { field: "updatedAt", direction: "desc" },
        { field: "id", direction: "desc" },
      ],
    }),
    buildInteractionJobDiagnostics(storage, tenant, codeReviewId),
    storage.listLatestReviewFindings(tenant.id, codeReviewId),
    hasInteractionJobs
      ? storage.getLatestCompletedInteractionForCodeReview(
          tenant.id,
          codeReviewId,
          "",
        )
      : Promise.resolve(null),
    currentInteractionJobId
      ? storage.getLatestCompletedInteractionForCodeReview(
          tenant.id,
          codeReviewId,
          currentInteractionJobId,
        )
      : Promise.resolve(null),
    currentInteractionJobId
      ? storage.listPriorReviewFindings(
          tenant.id,
          codeReviewId,
          currentInteractionJobId,
        )
      : Promise.resolve([]),
  ]);

  return {
    tenant: summarizeTenant(tenant),
    codeReviewId,
    currentInteractionJobId,
    dedupeInspection: summarizeTriggerDedupeInspection(
      tenant,
      codeReviewId,
      interactionJobs,
      triggerDedupeInput,
    ),
    interactionJobDiagnostics,
    counts: {
      interactionJobs: interactionJobs.length,
      interactionRuns: interactionRuns.length,
      codeReviewSnapshots: snapshots.length,
      discussionMappings: discussionMappings.length,
      latestReviewFindingsOverall: latestReviewFindingsOverall.length,
      priorReviewFindingsRelativeToCurrent:
        priorReviewFindingsRelativeToCurrent.length,
    },
    latestInteractionJob: interactionJobs[0]
      ? summarizeInteractionJob(interactionJobs[0])
      : null,
    latestCompletedInteractionOverall: summarizePreviousCompletedInteraction(
      latestCompletedInteractionOverall,
    ),
    previousCompletedInteractionRelativeToCurrent:
      summarizePreviousCompletedInteraction(
        previousCompletedInteractionRelativeToCurrent,
      ),
    latestReviewFindingsOverall: latestReviewFindingsOverall.map(
      summarizePriorReviewFinding,
    ),
    priorReviewFindingsRelativeToCurrent:
      priorReviewFindingsRelativeToCurrent.map(summarizePriorReviewFinding),
    interactionJobs: interactionJobs.map(summarizeInteractionJob),
    interactionRuns: interactionRuns.map(summarizeInteractionRun),
    codeReviewSnapshots: snapshots.map(summarizeSnapshot),
    discussionMappings: discussionMappings.map(summarizeDiscussionMapping),
  };
}

async function buildInteractionJobDiagnostics(
  storage: StorageHelpers,
  tenant: TenantRecord,
  codeReviewId: number,
) {
  const [jobsByTenantAndCodeReview, jobsByTenantOnly] = await Promise.all([
    listAll(storage.stores.interactionJobs, {
      filters: {
        tenantId: { eq: tenant.id },
        codeReviewId: { eq: codeReviewId },
      },
      order: [
        { field: "enqueuedAt", direction: "desc" },
        { field: "id", direction: "desc" },
      ],
    }),
    listAll(storage.stores.interactionJobs, {
      filters: {
        tenantId: { eq: tenant.id },
      },
      order: [
        { field: "enqueuedAt", direction: "desc" },
        { field: "id", direction: "desc" },
      ],
    }),
  ]);

  return {
    counts: {
      byTenantAndCodeReview: jobsByTenantAndCodeReview.length,
      byTenantOnly: jobsByTenantOnly.length,
    },
    samples: {
      byTenantAndCodeReview: jobsByTenantAndCodeReview
        .slice(0, 10)
        .map(summarizeInteractionJob),
      byTenantOnly: jobsByTenantOnly.slice(0, 10).map(summarizeInteractionJob),
    },
  };
}

async function loadInteractionRunsForJobs(
  storage: StorageHelpers,
  interactionJobIds: readonly string[],
): Promise<InteractionRunRecord[]> {
  if (interactionJobIds.length === 0) {
    return [];
  }

  return listAll(storage.stores.interactionRuns, {
    filters: {
      interactionJobId: { in: interactionJobIds },
    },
    order: [
      { field: "startedAt", direction: "desc" },
      { field: "id", direction: "desc" },
    ],
  });
}

async function loadSnapshotsForJobs(
  storage: StorageHelpers,
  interactionJobIds: readonly string[],
): Promise<CodeReviewSnapshotRecord[]> {
  if (interactionJobIds.length === 0) {
    return [];
  }

  return listAll(storage.stores.codeReviewSnapshots, {
    filters: {
      interactionJobId: { in: interactionJobIds },
    },
    order: [{ field: "createdAt", direction: "desc" }],
  });
}

function formatMissingDescribeTenantMessage(
  tenantId: string | undefined,
  tenantKey: string | undefined,
): string {
  if (tenantId) {
    return `${prettyOutcome(`Tenant ${tenantId} not found.`, "failure")}\n`;
  }

  return `${prettyOutcome(`Tenant not found for ${tenantKey}.`, "failure")}\n`;
}

function summarizeTenant(tenant: TenantRecord): TenantCliResult {
  const gitLabConfig =
    tenant.platform === "gitlab" ? getGitLabTenantConfig(tenant) : null;

  return {
    id: tenant.id,
    key: tenant.key,
    platform: tenant.platform,
    ...(gitLabConfig
      ? {
          projectId: gitLabConfig.projectId,
        }
      : {}),
    modelProfileName: tenant.modelProfileName,
    platformConnectionId: tenant.platformConnectionId,
  };
}

function summarizePlatformConnection(
  connection: PlatformConnectionRecord,
): PlatformConnectionCliResult {
  return {
    id: connection.id,
    name: connection.name,
    platform: connection.platform,
    status: connection.status,
    createdAt: connection.createdAt,
    updatedAt: connection.updatedAt,
  };
}

type PlatformConnectionSummary = ReturnType<typeof summarizePlatformConnection>;

function formatPlatformConnectionDetails(
  connection: PlatformConnectionSummary & {
    setupUrl?: string | null;
    notices?: readonly string[];
  },
  header?: string,
  plain = false,
): string {
  return [
    ...(header ? [plain ? header : prettyOutcome(header)] : []),
    (plain ? formatKeyValues : prettyFields)([
      ["id", plain ? connection.id : output().style("muted", connection.id)],
      [
        "name",
        plain ? connection.name : output().style("strong", connection.name),
      ],
      ["platform", connection.platform],
      ["status", plain ? connection.status : prettyStatus(connection.status)],
      [
        "createdAt",
        plain
          ? formatIsoDate(connection.createdAt)
          : formatPrettyDate(connection.createdAt),
      ],
      [
        "updatedAt",
        plain
          ? formatIsoDate(connection.updatedAt)
          : formatPrettyDate(connection.updatedAt),
      ],
      ...(connection.setupUrl !== undefined
        ? ([
            [
              "Setup URL",
              plain || !connection.setupUrl
                ? connection.setupUrl
                : output().style("active", connection.setupUrl),
            ],
          ] as const)
        : []),
    ]),
  ].join("\n");
}

function formatPlatformConnectionTable(
  connections: readonly PlatformConnectionSummary[],
): string {
  return formatOutputTable(
    connections,
    [
      {
        header: "NAME",
        value: (connection) => connection.name,
        minWidth: 8,
        style: (value) => output().style("strong", value),
      },
      { header: "PLATFORM", value: (connection) => connection.platform },
      {
        header: "STATUS",
        value: (connection) => connection.status,
        style: (value) => prettyStatus(value),
      },
      {
        header: "UPDATED",
        value: (connection) => formatPrettyDate(connection.updatedAt),
        priority: 1,
        style: (value) => output().style("muted", value),
      },
      {
        header: "ID",
        value: (connection) => connection.id,
        priority: 2,
        minWidth: 8,
        style: (value) => output().style("muted", value),
      },
    ],
    output().columns,
    prettyTableStyles(),
  );
}

function formatPlatformConnectionList(
  connections: readonly PlatformConnectionSummary[],
): string {
  return connections
    .map((connection) =>
      formatPlatformConnectionDetails(connection, undefined, true),
    )
    .join("\n\n");
}

type TenantSummary = ReturnType<typeof summarizeTenant> & {
  platformConnectionName?: string | null;
};

function formatTenantDetails(tenant: TenantSummary, plain = false): string {
  const fields = [
    ["id", plain ? tenant.id : output().style("muted", tenant.id)],
    ["key", plain ? tenant.key : output().style("strong", tenant.key)],
    ["platform", tenant.platform],
    [
      "connection",
      tenant.platformConnectionName ?? tenant.platformConnectionId,
    ],
    ["modelProfile", tenant.modelProfileName],
  ] as const;
  return plain ? formatKeyValues(fields) : prettyFields(fields);
}

function formatTenantTable(tenants: readonly TenantSummary[]): string {
  return formatOutputTable(
    tenants,
    [
      {
        header: "KEY",
        value: (tenant) => tenant.key,
        minWidth: 12,
        style: (value) => output().style("strong", value),
      },
      { header: "PLATFORM", value: (tenant) => tenant.platform },
      {
        header: "CONNECTION",
        value: (tenant) => tenant.platformConnectionName,
        minWidth: 8,
      },
      {
        header: "MODEL PROFILE",
        value: (tenant) => tenant.modelProfileName,
        priority: 1,
      },
      {
        header: "ID",
        value: (tenant) => tenant.id,
        priority: 2,
        minWidth: 8,
        style: (value) => output().style("muted", value),
      },
    ],
    output().columns,
    prettyTableStyles(),
  );
}

function formatTenantList(tenants: readonly TenantSummary[]): string {
  return tenants
    .map((tenant) => formatTenantDetails(tenant, true))
    .join("\n\n");
}

function mapCliOptions(
  options: Record<string, string | boolean>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(options).map(([key, value]) => [
      key.replace(/-([a-z])/g, (_match, letter: string) =>
        letter.toUpperCase(),
      ),
      value,
    ]),
  );
}

function summarizeInteractionJob(interactionJob: InteractionJobRecord) {
  return {
    id: interactionJob.id,
    dedupeKey: interactionJob.dedupeKey,
    tenantId: interactionJob.tenantId,
    codeReviewId: interactionJob.codeReviewId,
    commentId: interactionJob.commentId,
    headSha: interactionJob.headSha,
    status: interactionJob.status,
    retryCount: interactionJob.retryCount,
    lastError: interactionJob.lastError,
    enqueuedAt: interactionJob.enqueuedAt,
    startedAt: interactionJob.startedAt,
    finishedAt: interactionJob.finishedAt,
  };
}

function summarizeInteractionRun(interactionRun: InteractionRunRecord) {
  return {
    id: interactionRun.id,
    interactionJobId: interactionRun.interactionJobId,
    tenantId: interactionRun.tenantId,
    provider: interactionRun.provider,
    model: interactionRun.model,
    modelProfileName: interactionRun.modelProfileName,
    providerBaseUrl: providerUrlForDisplay(interactionRun.providerBaseUrl),
    providerType: interactionRun.providerType,
    textGenerationModel: interactionRun.textGenerationModel,
    status: interactionRun.status,
    error: interactionRun.error,
    startedAt: interactionRun.startedAt,
    finishedAt: interactionRun.finishedAt,
    hasResultJson: interactionRun.resultJson !== null,
    resultJsonBytes: interactionRun.resultJson?.length ?? 0,
  };
}

function summarizeSnapshot(snapshot: CodeReviewSnapshotRecord) {
  return {
    id: snapshot.id,
    interactionJobId: snapshot.interactionJobId,
    tenantId: snapshot.tenantId,
    codeReviewId: snapshot.codeReviewId,
    headSha: snapshot.headSha,
    workspaceStrategy: snapshot.workspaceStrategy,
    createdAt: snapshot.createdAt,
    codeReviewJsonBytes: snapshot.codeReviewJson.length,
    versionsJsonBytes: snapshot.versionsJson.length,
    changesJsonBytes: snapshot.changesJson.length,
    commentsJsonBytes: snapshot.commentsJson.length,
    discussionsJsonBytes: snapshot.discussionsJson.length,
    instructionsJsonBytes: snapshot.instructionsJson.length,
    hasProjectMemoryJson: snapshot.projectMemoryJson !== null,
  };
}

function summarizePreviousCompletedInteraction(
  interaction: PreviousCompletedInteractionRecord | null,
) {
  if (!interaction) {
    return null;
  }

  return {
    interactionRunId: interaction.interactionRunId,
    interactionJobId: interaction.interactionJobId,
    finishedAt: interaction.finishedAt,
    headSha: interaction.headSha,
    resultJsonBytes: interaction.resultJson.length,
    snapshot: summarizeSnapshot(interaction.snapshot),
  };
}

function summarizePriorReviewFinding(finding: PriorReviewFindingRecord) {
  return {
    findingId: finding.findingId,
    identityKey: finding.identityKey,
    status: finding.status,
    title: finding.title,
    body: finding.body,
    severity: finding.severity,
    category: finding.category,
    anchor: finding.anchor,
    suggestion: finding.suggestion,
    interactionRunId: finding.interactionRunId,
    reviewedAt: finding.reviewedAt,
    headSha: finding.headSha,
  };
}

function summarizeDiscussionMapping(
  discussionMapping: DiscussionMappingRecord,
) {
  return {
    id: discussionMapping.id,
    tenantId: discussionMapping.tenantId,
    codeReviewId: discussionMapping.codeReviewId,
    identityKey: discussionMapping.identityKey,
    status: discussionMapping.status,
    platformDiscussionId: discussionMapping.platformDiscussionId,
    platformCommentId: discussionMapping.platformCommentId,
    botDiscussion: discussionMapping.botDiscussion,
    botComment: discussionMapping.botComment,
    commentAuthorId: discussionMapping.commentAuthorId,
    commentAuthorUsername: discussionMapping.commentAuthorUsername,
    lastInteractionRunId: discussionMapping.lastInteractionRunId,
    createdAt: discussionMapping.createdAt,
    updatedAt: discussionMapping.updatedAt,
  };
}

function resolveCodeReviewTriggerDedupeInput(
  input: z.infer<typeof mergeRequestDescribeSchema>,
): CodeReviewTriggerDedupeInput | undefined {
  if (input.triggerNoteId === undefined) {
    return undefined;
  }

  return {
    commentId: input.triggerNoteId,
    commentAction: input.triggerNoteAction ?? "create",
    commentUpdatedAt: input.triggerNoteUpdatedAt,
    commentBody: input.triggerNoteBody,
  };
}

function summarizeTriggerDedupeInspection(
  tenant: TenantRecord,
  codeReviewId: number,
  interactionJobs: readonly InteractionJobRecord[],
  triggerInput?: CodeReviewTriggerDedupeInput,
) {
  const existingJobs = interactionJobs.map((job) => ({
    jobId: job.id,
    commentId: job.commentId,
    dedupeKey: job.dedupeKey,
    status: job.status,
    enqueuedAt: job.enqueuedAt,
  }));

  if (tenant.platform !== "gitlab") {
    return {
      triggerProvided: triggerInput !== undefined,
      supported: false,
      reason:
        "Trigger-comment dedupe inspection is currently available for GitLab tenants only.",
      existingJobs,
    };
  }

  if (!triggerInput) {
    return {
      triggerProvided: false,
      supported: true,
      existingJobs,
    };
  }

  const tenantConfig = getGitLabTenantConfig(tenant);
  const candidateDedupeKey = createInteractionJobDedupeKey({
    baseUrl: tenant.key.split("::")[0] ?? "",
    projectId: tenantConfig.projectId,
    codeReviewId,
    commentId: triggerInput.commentId,
    commentAction: triggerInput.commentAction,
    commentUpdatedAt: triggerInput.commentUpdatedAt,
    commentBody: triggerInput.commentBody,
  });
  const matchingJob = interactionJobs.find(
    (job) => job.dedupeKey === candidateDedupeKey,
  );

  return {
    triggerProvided: true,
    supported: true,
    existingJobs,
    candidate: {
      commentId: triggerInput.commentId,
      commentAction: triggerInput.commentAction,
      commentUpdatedAt: triggerInput.commentUpdatedAt ?? null,
      triggerCommentBodyProvided: triggerInput.commentBody !== undefined,
      candidateDedupeKey,
      matchingExistingJobId: matchingJob?.id ?? null,
      wouldCreateNewJob: matchingJob === undefined,
    },
  };
}

type CodeReviewDescribeOutput = Awaited<
  ReturnType<typeof buildCodeReviewDescription>
>;

function formatCodeReviewDescription(
  description: CodeReviewDescribeOutput,
): string {
  const latestReviewLines = description.latestInteractionJob
    ? [
        "",
        prettyHeading("Latest review"),
        prettyField(
          "job",
          `${description.latestInteractionJob.id} (${prettyStatus(description.latestInteractionJob.status)})`,
        ),
        prettyField("commentId", description.latestInteractionJob.commentId),
        prettyField(
          "headSha",
          shortenValue(description.latestInteractionJob.headSha),
        ),
        prettyField("enqueuedAt", description.latestInteractionJob.enqueuedAt),
        prettyField(
          "finishedAt",
          description.latestInteractionJob.finishedAt ?? "(none)",
        ),
      ]
    : [];
  const latestFindingLines =
    description.latestReviewFindingsOverall.length > 0
      ? [
          "",
          prettyHeading("Latest findings"),
          ...formatFindingsSummary(description.latestReviewFindingsOverall),
        ]
      : [];

  const lines = [
    prettyHeading("Merge request"),
    prettyField(
      "tenant",
      `${description.tenant.key} (${description.tenant.platform})`,
    ),
    prettyField("tenant ID", description.tenant.id),
    prettyField("codeReviewId", description.codeReviewId),
    "",
    prettyHeading("Current state"),
    prettyField(
      "currentInteractionJobId",
      description.currentInteractionJobId ?? "(none)",
    ),
    prettyField("interactionJobs", description.counts.interactionJobs),
    prettyField("interactionRuns", description.counts.interactionRuns),
    prettyField("codeReviewSnapshots", description.counts.codeReviewSnapshots),
    prettyField("discussionMappings", description.counts.discussionMappings),
    prettyField(
      "latestReviewFindingsOverall",
      description.counts.latestReviewFindingsOverall,
    ),
    prettyField(
      "priorReviewFindingsRelativeToCurrent",
      description.counts.priorReviewFindingsRelativeToCurrent,
    ),
    ...latestReviewLines,
    "",
    prettyHeading("History signal"),
    prettyField(
      "tenant+mr jobs",
      description.interactionJobDiagnostics.counts.byTenantAndCodeReview,
    ),
    prettyField(
      "tenant jobs total",
      description.interactionJobDiagnostics.counts.byTenantOnly,
    ),
    prettyField("assessment", buildCodeReviewAssessment(description)),
    "",
    prettyHeading("Previous review"),
    prettyField(
      "latestCompletedInteractionOverall",
      formatPreviousInteractionSummary(
        description.latestCompletedInteractionOverall,
      ),
    ),
    prettyField(
      "previousCompletedInteractionRelativeToCurrent",
      formatPreviousInteractionSummary(
        description.previousCompletedInteractionRelativeToCurrent,
      ),
    ),
    "",
    prettyHeading("Dedupe"),
    ...formatDedupeInspection(description.dedupeInspection),
    ...latestFindingLines,
  ];

  return `${lines.join("\n")}\n`;
}

function buildCodeReviewAssessment(
  description: CodeReviewDescribeOutput,
): string {
  const diagnostics = description.interactionJobDiagnostics.counts;
  if (diagnostics.byTenantOnly > diagnostics.byTenantAndCodeReview) {
    return "Tenant-wide history exceeds merge-request-scoped history; this tenant has additional review activity outside the current merge request.";
  }

  if (diagnostics.byTenantAndCodeReview > 1) {
    return "Multiple MR jobs are visible in storage.";
  }

  return "Only one MR job is visible with the current filters.";
}

function formatPreviousInteractionSummary(
  interaction: CodeReviewDescribeOutput["latestCompletedInteractionOverall"],
): string {
  if (!interaction) {
    return "none";
  }

  return `${interaction.interactionJobId} @ ${interaction.finishedAt}`;
}

function formatDedupeInspection(
  dedupeInspection: CodeReviewDescribeOutput["dedupeInspection"],
): string[] {
  if (!dedupeInspection.supported) {
    return [
      `trigger inspection: ${dedupeInspection.triggerProvided ? "provided" : "not provided"}`,
      `candidate: unsupported for this platform`,
      `reason: ${dedupeInspection.reason}`,
      `visible MR jobs for dedupe: ${dedupeInspection.existingJobs.length}`,
    ];
  }

  if (!dedupeInspection.triggerProvided) {
    return [
      `trigger inspection: not provided`,
      `visible MR jobs for dedupe: ${dedupeInspection.existingJobs.length}`,
    ];
  }

  const candidate = dedupeInspection.candidate;
  if (!candidate) {
    return [`trigger inspection: provided`, `candidate: unavailable`];
  }

  return [
    `trigger inspection: provided`,
    `wouldCreateNewJob: ${candidate.wouldCreateNewJob ? "yes" : "no"}`,
    `matchingExistingJobId: ${candidate.matchingExistingJobId ?? "(none)"}`,
    `triggerCommentId: ${candidate.commentId}`,
    `triggerCommentAction: ${candidate.commentAction}`,
  ];
}

function formatFindingsSummary(
  findings: CodeReviewDescribeOutput["latestReviewFindingsOverall"],
): string[] {
  const visibleFindings = findings
    .slice(0, 5)
    .map(
      (finding) =>
        `- ${finding.status} ${finding.severity} ${finding.category}: ${finding.title}`,
    );
  const hiddenCount = findings.length - visibleFindings.length;

  return hiddenCount > 0
    ? [...visibleFindings, `- ... ${hiddenCount} more`]
    : visibleFindings;
}

function shortenValue(value: string, length = 12): string {
  if (value.length <= length) {
    return value;
  }

  return value.slice(0, length);
}

async function withStoragePair<T>(
  sourceOptions: StorageEndpointOptions,
  targetOptions: StorageEndpointOptions,
  run: (
    sourceRuntime: InitializedStorageRuntime,
    targetRuntime: InitializedStorageRuntime,
  ) => Promise<T>,
): Promise<T> {
  const sourceRuntime = await initializeStorageRuntime({
    providerModule: sourceOptions.providerModule,
    env: buildStorageEnv(sourceOptions.sqliteDatabasePath),
  });

  try {
    const targetRuntime = await initializeStorageRuntime({
      providerModule: targetOptions.providerModule,
      env: buildStorageEnv(targetOptions.sqliteDatabasePath),
    });

    try {
      return await run(sourceRuntime, targetRuntime);
    } finally {
      await targetRuntime.provider.close();
    }
  } finally {
    await sourceRuntime.provider.close();
  }
}

function buildStorageEnv(sqliteDatabasePath?: string): NodeJS.ProcessEnv {
  const env = { ...process.env };

  if (sqliteDatabasePath) {
    env.SQLITE_DATABASE_PATH = sqliteDatabasePath;
  }

  return env;
}

async function migrateStorageStores(
  source: StorageStores,
  target: StorageStores,
): Promise<Record<string, number>> {
  const migratedCounts: Record<string, number> = {};
  const context: StorageMigrationContext = {
    tenantIds: new Map(),
    interactionJobIds: new Map(),
    interactionRunIds: new Map(),
  };

  for (const step of storageMigrationSteps) {
    const event: StorageMigrationEvent = {
      type: "migration_step_started",
      store: step.label,
    };
    output().event(
      event,
      output().style("active", `Migrating ${step.label}...`),
    );
    migratedCounts[step.label] = await step.run(source, target, context);
  }

  return migratedCounts;
}

async function migrateEntityStore<TEntity, TFilters, TOrder extends string>(
  source: EntityStore<TEntity, TFilters, TOrder>,
  target: EntityStore<TEntity, TFilters, TOrder>,
  label: string,
  options?: {
    order?: readonly StoreListOrder<TOrder>[];
    mapEntity?: (entity: TEntity) => TEntity;
  },
): Promise<number> {
  return migrateStorePages(
    source,
    label,
    async (entities) => {
      await target.upsertMany(
        options?.mapEntity
          ? entities.map((entity) => options.mapEntity?.(entity) ?? entity)
          : entities,
      );
    },
    options?.order,
  );
}

async function migrateTenants<TEntity extends { id: string }>(
  source: EntityStore<TEntity, unknown, string>,
  target: EntityStore<TEntity, unknown, string>,
  context: StorageMigrationContext,
  options?: {
    order?: readonly StoreListOrder<string>[];
  },
): Promise<number> {
  return migrateStorePages(
    source,
    "tenants",
    async (entities) => {
      await target.upsertMany(entities);

      for (const entity of entities) {
        context.tenantIds.set(entity.id, entity.id);
      }
    },
    options?.order,
  );
}

async function migrateInteractionJobs<
  TEntity extends { id: string; tenantId: string },
>(
  source: EntityStore<TEntity, unknown, string>,
  target: EntityStore<TEntity, unknown, string>,
  context: StorageMigrationContext,
  options?: {
    order?: readonly StoreListOrder<string>[];
  },
): Promise<number> {
  return migrateStorePages(
    source,
    "interactionJobs",
    async (entities) => {
      const migrated = entities.map((entity) => ({
        ...entity,
        tenantId: resolveMappedId(context.tenantIds, entity.tenantId, "tenant"),
      }));

      await target.upsertMany(migrated);

      for (const entity of migrated) {
        context.interactionJobIds.set(entity.id, entity.id);
      }
    },
    options?.order,
  );
}

async function migrateInteractionRuns<
  TEntity extends { id: string; interactionJobId: string; tenantId: string },
>(
  source: EntityStore<TEntity, unknown, string>,
  target: EntityStore<TEntity, unknown, string>,
  context: StorageMigrationContext,
  options?: {
    order?: readonly StoreListOrder<string>[];
  },
): Promise<number> {
  return migrateStorePages(
    source,
    "interactionRuns",
    async (entities) => {
      const migrated = entities.map((entity) => ({
        ...entity,
        interactionJobId: resolveMappedId(
          context.interactionJobIds,
          entity.interactionJobId,
          "interaction job",
        ),
        tenantId: resolveMappedId(context.tenantIds, entity.tenantId, "tenant"),
      }));

      await target.upsertMany(migrated);

      for (const entity of migrated) {
        context.interactionRunIds.set(entity.id, entity.id);
      }
    },
    options?.order,
  );
}

async function migrateStorePages<TEntity, TFilters, TOrder extends string>(
  source: EntityStore<TEntity, TFilters, TOrder>,
  label: string,
  processBatch: (entities: TEntity[]) => Promise<void>,
  order?: readonly StoreListOrder<TOrder>[],
): Promise<number> {
  const totalItems = await countStoreEntities(source, order);
  const totalPages = Math.ceil(totalItems / STORAGE_MIGRATION_PAGE_SIZE);
  let migratedCount = 0;

  if (totalPages === 0) {
    const event: StorageMigrationEvent = {
      type: "migration_progress",
      store: label,
      page: 0,
      totalPages: 0,
      migrated: 0,
      total: 0,
    };
    output().event(event, output().style("muted", `${label} (0/0)`));
    return 0;
  }

  for (let page = 1; page <= totalPages; page += 1) {
    const batch = await source.list({
      ...(order ? { order } : {}),
      page,
      pageSize: STORAGE_MIGRATION_PAGE_SIZE,
    });

    await processBatch(batch);
    migratedCount += batch.length;
    const event: StorageMigrationEvent = {
      type: "migration_progress",
      store: label,
      page,
      totalPages,
      migrated: migratedCount,
      total: totalItems,
    };
    output().event(
      event,
      `${output().style("muted", label)} ${output().style("active", `(${page}/${totalPages})`)}`,
    );
  }

  return migratedCount;
}

async function countStoreEntities<TEntity, TFilters, TOrder extends string>(
  source: EntityStore<TEntity, TFilters, TOrder>,
  order?: readonly StoreListOrder<TOrder>[],
): Promise<number> {
  let totalCount = 0;

  for (let page = 1; ; page += 1) {
    const batch = await source.list({
      ...(order ? { order } : {}),
      page,
      pageSize: STORAGE_MIGRATION_PAGE_SIZE,
    });
    totalCount += batch.length;

    if (batch.length < STORAGE_MIGRATION_PAGE_SIZE) {
      return totalCount;
    }
  }
}

function ascendingOrder<TOrder extends string>(
  field: TOrder,
): readonly StoreListOrder<TOrder>[] {
  return [{ field, direction: "asc" }];
}

function resolveMappedId(
  idMap: ReadonlyMap<string, string>,
  sourceId: string,
  entityType: string,
): string {
  const mappedId = idMap.get(sourceId);
  if (!mappedId) {
    throw new Error(`Missing migrated ${entityType} for source id ${sourceId}`);
  }

  return mappedId;
}

function formatStorageMigrationSummary(
  sourceRuntime: InitializedStorageRuntime,
  targetRuntime: InitializedStorageRuntime,
  migratedCounts: Record<string, number>,
): string {
  const totalMigrated = Object.values(migratedCounts).reduce(
    (sum, count) => sum + count,
    0,
  );

  return (
    [
      prettyOutcome("Storage migration completed."),
      prettyField(
        "source",
        `${sourceRuntime.provider.getProviderId()} (${sourceRuntime.moduleSpecifier})`,
      ),
      prettyField(
        "destination",
        `${targetRuntime.provider.getProviderId()} (${targetRuntime.moduleSpecifier})`,
      ),
      ...storageMigrationSteps.map(
        (step) =>
          `- ${output().style("muted", step.label)}: ${migratedCounts[step.label] ?? 0}`,
      ),
      `${output().style("strong", "total")}: ${output().style("strong", String(totalMigrated))}`,
    ].join("\n") + "\n"
  );
}

function buildModelProfileUpsertInput(
  options: Record<string, string | boolean>,
  profile: z.infer<typeof modelProfileSchema>,
): ProfileUpdate {
  return {
    name: profile.name,
    ...(isTrueOption(options["clear-harness"])
      ? { harness: null }
      : profile.harness
        ? { harness: profile.harness }
        : {}),
    ...(isTrueOption(options["clear-auth-token"]) ? { authToken: null } : {}),
    ...("auth-token" in options && !isTrueOption(options["clear-auth-token"])
      ? { authToken: profile.authToken ?? null }
      : {}),
    ...(isTrueOption(options["clear-review-model"])
      ? { reviewModel: null }
      : {}),
    ...("review-model" in options &&
    !isTrueOption(options["clear-review-model"])
      ? { reviewModel: profile.reviewModel ?? null }
      : {}),
    ...(isTrueOption(options["clear-text-generation-model"])
      ? { textGenerationModel: null }
      : {}),
    ...("text-generation-model" in options &&
    !isTrueOption(options["clear-text-generation-model"])
      ? { textGenerationModel: profile.textGenerationModel ?? null }
      : {}),
    ...(isTrueOption(options["clear-review-reasoning-effort"])
      ? { reviewReasoningEffort: null }
      : {}),
    ...("review-reasoning-effort" in options &&
    !isTrueOption(options["clear-review-reasoning-effort"])
      ? { reviewReasoningEffort: profile.reviewReasoningEffort ?? null }
      : {}),
    ...(isTrueOption(options["clear-text-generation-reasoning-effort"])
      ? { textGenerationReasoningEffort: null }
      : {}),
    ...("text-generation-reasoning-effort" in options &&
    !isTrueOption(options["clear-text-generation-reasoning-effort"])
      ? {
          textGenerationReasoningEffort:
            profile.textGenerationReasoningEffort ?? null,
        }
      : {}),
    ...(isTrueOption(options["clear-routing-model"])
      ? { routingModel: null, routingReasoningEffort: null }
      : {}),
    ...("routing-model" in options
      ? { routingModel: profile.routingModel ?? null }
      : {}),
    ...(isTrueOption(options["clear-routing-reasoning-effort"])
      ? { routingReasoningEffort: null }
      : {}),
    ...("routing-reasoning-effort" in options
      ? { routingReasoningEffort: profile.routingReasoningEffort ?? null }
      : {}),
    ...("default" in options ? { isDefault: profile.isDefault ?? false } : {}),
  };
}

function isTrueOption(value: string | boolean | undefined): boolean {
  return value === true || value === "true";
}

type SafeModelProfileOutput = ModelProfileCliResult;

function summarizeModelProfile(
  profile: ModelProfileRecord,
  defaultHarness: string,
  definitions: readonly HarnessDefinition[] = registeredHarnesses,
): SafeModelProfileOutput {
  const definition = definitions.find(
    (d) => d.id === (profile.harness ?? defaultHarness),
  );
  let harnessOptions: HarnessOptions = {};
  if (definition) {
    try {
      const options = profileOptions(profile, definition);
      harnessOptions = definition.profile.describe?.(options) ?? options;
    } catch {
      // Invalid or retired profiles remain listable and removable. Never show raw JSON.
    }
  }
  return {
    harness: profile.harness,
    effectiveHarness: profile.harness ?? defaultHarness,
    harnessOptions,
    name: profile.name,
    providerBaseUrl: providerUrlForDisplay(profile.providerBaseUrl),
    providerType: profile.providerType,
    wireApi: profile.wireApi,
    reviewModel: profile.reviewModel,
    textGenerationModel: profile.textGenerationModel,
    reviewReasoningEffort: profile.reviewReasoningEffort,
    textGenerationReasoningEffort: profile.textGenerationReasoningEffort,
    routingModel: profile.routingModel,
    routingReasoningEffort: profile.routingReasoningEffort,
    isDefault: profile.isDefault,
    authToken: maskSecret(profile.authToken),
  };
}

function formatModelProfileSummary(
  header: string,
  profile: SafeModelProfileOutput,
  plain = false,
): string {
  return `${plain ? header : prettyOutcome(header)}\n${formatModelProfileValues(profile, plain)}`;
}

function formatModelProfileValues(
  profile: SafeModelProfileOutput,
  _plain = false,
): string {
  const fields = [
    ["name", _plain ? profile.name : output().style("strong", profile.name)],
    ["harness", profile.harness ?? "default"],
    ["effectiveHarness", profile.effectiveHarness],
    ...Object.entries(profile.harnessOptions).map(
      ([field, value]) => [field, value] as const,
    ),
    ["routingModel", profile.routingModel ?? "inherit chatter model"],
    [
      "routingReasoningEffort",
      profile.routingReasoningEffort ?? "inherit chatter reasoning",
    ],
    ["reviewModel", profile.reviewModel ?? "default"],
    ["textGenerationModel", profile.textGenerationModel ?? "default"],
    ["reviewReasoningEffort", profile.reviewReasoningEffort ?? "default"],
    [
      "textGenerationReasoningEffort",
      profile.textGenerationReasoningEffort ?? "default",
    ],
    [
      "default",
      _plain
        ? profile.isDefault
        : profile.isDefault
          ? output().style("success", "yes")
          : "no",
    ],
    [
      "authToken",
      _plain || !profile.authToken
        ? profile.authToken
        : output().style("muted", profile.authToken),
    ],
  ] as const;
  return _plain ? formatKeyValues(fields) : prettyFields(fields);
}

function formatModelProfileTable(
  profiles: readonly SafeModelProfileOutput[],
): string {
  return formatOutputTable(
    profiles,
    [
      {
        header: "DEFAULT",
        value: (profile) =>
          profile.isDefault ? (output().unicode ? "✓" : "*") : "",
        style: (value) => (value ? output().style("success", value) : value),
      },
      {
        header: "NAME",
        value: (profile) => profile.name,
        minWidth: 8,
        style: (value, profile) =>
          profile.isDefault ? output().style("strong", value) : value,
      },
      { header: "HARNESS", value: (profile) => profile.harness ?? "default" },
      { header: "EFFECTIVE", value: (profile) => profile.effectiveHarness },
      { header: "REVIEW MODEL", value: (profile) => profile.reviewModel },
      {
        header: "TEXT MODEL",
        value: (profile) => profile.textGenerationModel,
        priority: 1,
      },
      {
        header: "PROVIDER",
        value: (profile) =>
          profile.providerType ?? (profile.providerBaseUrl ? "custom" : null),
        priority: 2,
      },
    ],
    output().columns,
    prettyTableStyles(),
  );
}

async function collectTenantArtifactSummary(
  summary: TenantDeletionSummary,
  workspaceRoot: string,
  runLogDir: string,
): Promise<TenantArtifactSummary> {
  const workspacePaths = summary.interactionJobIds.map((interactionJobId) =>
    join(workspaceRoot, interactionJobId),
  );
  const runLogPaths = summary.interactionRunIds.map((interactionRunId) =>
    join(runLogDir, interactionRunId),
  );
  const [existingWorkspaceCount, existingRunLogCount] = await Promise.all([
    countExistingPaths(workspacePaths),
    countExistingPaths(runLogPaths),
  ]);

  return {
    workspacePaths,
    runLogPaths,
    existingWorkspaceCount,
    existingRunLogCount,
  };
}

async function countExistingPaths(paths: string[]): Promise<number> {
  const results = await Promise.all(paths.map((path) => pathExists(path)));
  return results.filter(Boolean).length;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function formatTenantRemovalSummary(
  summary: TenantDeletionSummary,
  artifactSummary: TenantArtifactSummary,
  databasePath: string,
  workspaceRoot: string,
  runLogDir: string,
): string {
  return [
    prettyOutcome(
      `Preparing to remove tenant ${summary.tenant.key} (${summary.tenant.platform})`,
      "warning",
    ),
    prettyField("database", databasePath),
    prettyHeading("This will delete:"),
    `- 1 tenant record`,
    `- ${summary.interactionJobCount} ${pluralize("interaction job", summary.interactionJobCount)}`,
    `- ${summary.codeReviewSnapshotCount} ${pluralize("code review snapshot", summary.codeReviewSnapshotCount)}`,
    `- ${summary.interactionRunCount} ${pluralize("interaction run", summary.interactionRunCount)}`,
    `- ${summary.reviewFindingCount} ${pluralize("review finding", summary.reviewFindingCount)}`,
    `- ${summary.interactionRunMetricCount} ${pluralize("interaction run metric", summary.interactionRunMetricCount)}`,
    `- ${summary.discussionMappingCount} ${pluralize("discussion mapping", summary.discussionMappingCount)}`,
    `- ${summary.projectMemoryCount} ${pluralize("project memory record", summary.projectMemoryCount)}`,
    output().style(
      "muted",
      `- ${artifactSummary.existingWorkspaceCount}/${artifactSummary.workspacePaths.length} workspace ${pluralize("directory", artifactSummary.workspacePaths.length)} under ${workspaceRoot}`,
    ),
    output().style(
      "muted",
      `- ${artifactSummary.existingRunLogCount}/${artifactSummary.runLogPaths.length} run log ${pluralize("directory", artifactSummary.runLogPaths.length)} under ${runLogDir}`,
    ),
    "",
  ].join("\n");
}

function buildTenantRemovalResult(
  summary: TenantDeletionSummary,
  artifactSummary: TenantArtifactSummary,
  databasePath: string,
  workspaceRoot: string,
  runLogDirectory: string,
) {
  return {
    tenant: summarizeTenant(summary.tenant),
    databasePath,
    workspaceRoot,
    runLogDirectory,
    records: {
      tenants: 1,
      interactionJobs: summary.interactionJobCount,
      codeReviewSnapshots: summary.codeReviewSnapshotCount,
      interactionRuns: summary.interactionRunCount,
      reviewFindings: summary.reviewFindingCount,
      interactionRunMetrics: summary.interactionRunMetricCount,
      discussionMappings: summary.discussionMappingCount,
      projectMemories: summary.projectMemoryCount,
    },
    artifacts: {
      workspaceDirectories: {
        existing: artifactSummary.existingWorkspaceCount,
        total: artifactSummary.workspacePaths.length,
      },
      runLogDirectories: {
        existing: artifactSummary.existingRunLogCount,
        total: artifactSummary.runLogPaths.length,
      },
    },
  };
}

function pluralize(noun: string, count: number): string {
  return count === 1 ? noun : `${noun}s`;
}

function writePlatformConnectionNotices(
  notices: readonly string[] | undefined,
): void {
  if (!notices || notices.length === 0) {
    return;
  }
  output().diagnostic(
    "notice",
    [
      "Provider cleanup required:",
      ...notices.map((notice) => `- ${notice}`),
    ].join("\n"),
    { notices },
  );
}

async function promptForConfirmation(prompt: string): Promise<boolean> {
  const readline = createInterface({
    input: process.stdin,
    output: output().stdout,
  });

  try {
    const answer = (await readline.question(prompt)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    readline.close();
  }
}

async function deleteTenantArtifacts(paths: string[]): Promise<void> {
  const uniquePaths = [...new Set(paths)];
  const results = await Promise.allSettled(
    uniquePaths.map((path) =>
      rm(path, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 200,
      }),
    ),
  );
  const failures = results
    .map((result, index) => ({ result, path: uniquePaths[index] }))
    .filter(
      (entry): entry is { result: PromiseRejectedResult; path: string } =>
        entry.result.status === "rejected",
    );

  if (failures.length > 0) {
    throw new Error(
      [
        "Failed to remove local tenant artifacts:",
        ...failures.map(
          (failure) => `- ${failure.path}: ${String(failure.result.reason)}`,
        ),
      ].join("\n"),
    );
  }
}

async function deleteTenantArtifactsForSummary(
  summary: TenantDeletionSummary,
  workspaceRoot: string,
  runLogDir: string,
): Promise<void> {
  await deleteTenantArtifacts([
    ...summary.interactionJobIds.map((interactionJobId) =>
      join(workspaceRoot, interactionJobId),
    ),
    ...summary.interactionRunIds.map((interactionRunId) =>
      join(runLogDir, interactionRunId),
    ),
  ]);
}

function formatMetricsSessionsResult(
  result: MetricsSessionsResult,
  includeCharts: boolean,
  allSessions: boolean,
  definitions: readonly HarnessDefinition[] = registeredHarnesses,
): string {
  return result.units
    .map((group) =>
      formatMetricsUnitGroup(
        group,
        usagePresentation(
          group.unit,
          definitions.filter((entry) => entry.metricsName === group.harness),
        ),
        includeCharts,
        allSessions,
      ),
    )
    .join("\n\n");
}

function formatMetricsUnitGroup(
  group: MetricsUnitGroup,
  usage: ReturnType<typeof usagePresentation>,
  includeCharts: boolean,
  allSessions: boolean,
): string {
  const unit = usage.label;
  const sections = [
    prettyHeading(group.harness),
    ...(allSessions
      ? [
          `${prettyHeading(`${unit} sessions`)}\n${decorateTable(
            formatTable(
              [
                "run",
                "startedAt",
                "sessions",
                "usage",
                "inputTokens",
                "outputTokens",
                "toolCalls",
                "durationMs",
              ],
              group.runs.map((row) => [
                row.interactionRunId,
                row.startedAt,
                row.sessions,
                usage.format(row.usageAmount),
                row.inputTokens,
                row.outputTokens,
                row.toolCalls,
                row.durationMs,
              ]),
            ),
          )}`,
        ]
      : []),
    ...(includeCharts && canRenderMetricsChart(group)
      ? [formatMetricsChart(group, usage)]
      : []),
    `${prettyHeading(`${unit} summary`)}\n${decorateTable(
      formatTable(
        [
          "stat",
          "usage",
          "inputTokens",
          "outputTokens",
          "toolCalls",
          "durationMs",
        ],
        group.summary.map((row) => [
          row.stat,
          usage.format(row.usageAmount),
          row.inputTokens,
          row.outputTokens,
          row.toolCalls,
          row.durationMs,
        ]),
      ),
    )}`,
    ...(group.models.length > 0
      ? [
          `${prettyHeading(`${unit} by model`)}\n${decorateTable(
            formatTable(
              ["model", "reviews", "usage", "averagePerReview"],
              group.models.map((row) => [
                row.model,
                row.reviews,
                usage.format(row.usageAmount),
                usage.format(row.averageCostPerReview),
              ]),
            ),
          )}`,
        ]
      : []),
    `${prettyHeading(`${unit} by session type`)}\n${decorateTable(
      formatTable(
        [
          "sessionType",
          "sessions",
          "usage",
          "inputTokens",
          "outputTokens",
          "durationMs",
        ],
        group.sessionTypes.map((row) => [
          row.sessionType,
          row.sessions,
          usage.format(row.usageAmount),
          row.inputTokens,
          row.outputTokens,
          row.durationMs,
        ]),
      ),
    )}`,
    ...(canRenderMetricsBreakdownChart(group.tenants)
      ? [
          formatMetricsBreakdownChart(
            group,
            usage,
            "tenant",
            group.tenants.map((row) => ({
              label: row.tenantKey,
              sessions: row.sessions,
              usageAmount: row.usageAmount,
            })),
          ),
        ]
      : []),
    `${prettyHeading(`${unit} by tenant`)}\n${decorateTable(
      formatTable(
        ["tenant", "reviews", "sessions", "usage"],
        group.tenants.map((row) => [
          row.tenantKey,
          row.reviews,
          row.sessions,
          usage.format(row.usageAmount),
        ]),
      ),
    )}`,
    ...(canRenderMetricsBreakdownChart(group.connections)
      ? [
          formatMetricsBreakdownChart(
            group,
            usage,
            "connection",
            group.connections.map((row) => ({
              label: row.connectionName,
              sessions: row.sessions,
              usageAmount: row.usageAmount,
            })),
          ),
        ]
      : []),
    `${prettyHeading(`${unit} by connection`)}\n${decorateTable(
      formatTable(
        ["connection", "reviews", "sessions", "usage"],
        group.connections.map((row) => [
          row.connectionName,
          row.reviews,
          row.sessions,
          usage.format(row.usageAmount),
        ]),
      ),
    )}`,
  ];
  return sections.join("\n\n");
}

function canRenderMetricsBreakdownChart(rows: readonly unknown[]): boolean {
  return (
    rows.length > 0 &&
    output().mode === "pretty" &&
    output().stdoutIsTTY &&
    output().unicode &&
    output().columns >= 72
  );
}

function formatMetricsBreakdownChart(
  group: MetricsUnitGroup,
  usage: ReturnType<typeof usagePresentation>,
  dimension: "tenant" | "connection",
  rows: Array<{
    label: string;
    sessions: number;
    usageAmount: number | null;
  }>,
): string {
  const displayUnit = usage.label;
  const values = rows.map((row) =>
    group.unit === null ? row.sessions : (row.usageAmount ?? 0),
  );
  const formattedValues = rows.map((row) =>
    group.unit === null ? String(row.sessions) : usage.format(row.usageAmount),
  );
  const maximumValue = Math.max(...values, 1);
  const labelWidth = Math.min(
    32,
    Math.max(...rows.map((row) => row.label.length), dimension.length),
  );
  const valueWidth = Math.max(...formattedValues.map((value) => value.length));
  const barWidth = Math.max(
    10,
    Math.min(40, output().columns - labelWidth - valueWidth - 3),
  );
  const lines = rows.map((row, index) => {
    const value = values[index] ?? 0;
    const length = Math.round((value / maximumValue) * barWidth);
    const bar = "█".repeat(length);
    const styledBar = output().color ? `\u001B[36m${bar}\u001B[0m` : bar;
    const label = truncateMetricsChartLabel(row.label, labelWidth);
    return `${label.padEnd(labelWidth)} ${styledBar}${" ".repeat(barWidth - length)} ${(formattedValues[index] ?? "").padStart(valueWidth)}`;
  });
  const measure = group.unit === null ? "sessions" : "usage";
  return `${prettyHeading(`${displayUnit} ${measure} by ${dimension}`)}\n${lines.join("\n")}`;
}

function truncateMetricsChartLabel(value: string, width: number): string {
  if (value.length <= width) return value;
  return `${value.slice(0, Math.max(0, width - 1))}…`;
}

function canRenderMetricsChart(group: MetricsUnitGroup): boolean {
  return (
    group.unit !== null &&
    group.monthly.length > 0 &&
    output().mode === "pretty" &&
    output().stdoutIsTTY &&
    output().unicode &&
    output().columns >= 72
  );
}

function formatMetricsChart(
  group: MetricsUnitGroup,
  usage: ReturnType<typeof usagePresentation>,
): string {
  const modelTotals = new Map<string, number>();
  for (const month of group.monthly) {
    for (const model of month.models) {
      modelTotals.set(
        model.model,
        (modelTotals.get(model.model) ?? 0) + model.amount,
      );
    }
  }
  const topModels = [...modelTotals.entries()]
    .sort(
      (left, right) => right[1] - left[1] || left[0].localeCompare(right[0]),
    )
    .slice(0, 8)
    .map(([model]) => model);
  const shades = ["█", "▓", "▒", "░", "▰", "▱", "■", "□"];
  const colors = [31, 32, 33, 34, 35, 36, 91, 95];
  const styleSegment = (value: string, index: number) =>
    output().color
      ? `\u001B[${colors[index % colors.length]}m${value}\u001B[0m`
      : value;
  const max = Math.max(...group.monthly.map((month) => month.total), 1);
  const width = Math.min(40, output().columns - 30);
  const rows = group.monthly.map((month) => {
    const amounts = new Map(
      month.models.map((model) => [model.model, model.amount]),
    );
    let visualLength = 0;
    const segments = topModels.map((model, index) => {
      const length = Math.round(((amounts.get(model) ?? 0) / max) * width);
      visualLength += length;
      const character = output().color
        ? "█"
        : (shades[index % shades.length] ?? "█");
      return styleSegment(character.repeat(length), index);
    });
    const other = month.models
      .filter((model) => !topModels.includes(model.model))
      .reduce((total, model) => total + model.amount, 0);
    if (other > 0) {
      const length = Math.round((other / max) * width);
      visualLength += length;
      segments.push("·".repeat(length));
    }
    return `${month.month} ${segments.join("")}${" ".repeat(Math.max(0, width - visualLength))} ${usage.format(month.total)}`;
  });
  const legend = topModels.map((model, index) => {
    const marker = output().color
      ? "■"
      : (shades[index % shades.length] ?? "■");
    return `${styleSegment(marker, index)} ${model}`;
  });
  if (
    group.monthly.some((month) =>
      month.models.some((model) => !topModels.includes(model.model)),
    )
  ) {
    legend.push("· other");
  }
  return `${prettyHeading(`${usage.label} monthly by model`)}\n${rows.join("\n")}\n${legend.join("  ")}`;
}

function formatMetricsCollectResult(result: MetricsCollectResult): string {
  return formatKeyValues([
    ["Run log directory", result.runLogDirectory],
    ["Dry run", result.dryRun],
    ["Files", result.files],
    ["Imported", result.imported],
    ["Updated", result.updated],
    ["Unchanged", result.unchanged],
    ["Skipped", result.skipped],
    ["Invalid", result.invalid],
  ]);
}

function formatTable(
  headers: string[],
  rows: Array<Array<string | number>>,
): string {
  const widths = headers.map((header, columnIndex) => {
    const values = rows.map((row) => formatCellValue(row[columnIndex] ?? ""));
    return Math.max(header.length, ...values.map((value) => value.length));
  });
  const header = headers
    .map((label, index) => label.padEnd(widths[index] ?? 0))
    .join("  ");
  const separator = widths.map((width) => "-".repeat(width)).join("  ");
  const body = rows.map((row) =>
    row
      .map((rawValue, index) => {
        const value = formatCellValue(rawValue);
        return typeof rawValue === "number"
          ? value.padStart(widths[index] ?? 0)
          : value.padEnd(widths[index] ?? 0);
      })
      .join("  "),
  );

  return [header, separator, ...body].join("\n");
}

function formatCellValue(value: string | number): string {
  if (typeof value === "string") {
    return value;
  }

  if (Number.isInteger(value)) {
    return String(value);
  }

  return value
    .toFixed(2)
    .replace(/\.00$/, "")
    .replace(/(\.\d*[1-9])0+$/, "$1");
}

export async function runCliEntry(
  argv: string[] = process.argv.slice(2),
  dependencies: CliDependencies = {},
): Promise<number> {
  try {
    const exitCode = await runCli(argv, dependencies);
    if (
      exitCode !== 0 &&
      resolveOutputMode(parseCliArgs(argv).options) !== "json" &&
      !isMergeRequestReviewInvocation(argv)
    ) {
      const { positionals } = parseCliArgs(argv);
      cliOutputStorage.run(
        new CliOutput(
          resolveOutputMode(parseCliArgs(argv).options),
          dependencies,
        ),
        () => printHelp(positionals, false),
      );
    }
    return exitCode;
  } catch (error: unknown) {
    const parsed = parseCliArgs(argv);
    const mode = resolveErrorOutputMode(parsed.options);
    const errorOutput = new CliOutput(mode, dependencies);
    if (mode !== "json" && !isMergeRequestReviewInvocation(argv)) {
      cliOutputStorage.run(errorOutput, () => {
        printHelp(parsed.positionals, false);
      });
    }
    errorOutput.error(error);
    return 1;
  }

  function isMergeRequestReviewInvocation(argv: string[]): boolean {
    const { positionals } = parseCliArgs(argv);
    return positionals[0] === "mr" && positionals[1] === "review";
  }
}

function resolveErrorOutputMode(
  options: Record<string, string | boolean>,
): "pretty" | "plain" | "json" {
  try {
    return resolveOutputMode(options);
  } catch {
    return options.output === "json" ||
      options.json === true ||
      options.json === "true"
      ? "json"
      : "pretty";
  }
}

async function main(): Promise<void> {
  const exitCode = await runCliEntry();
  process.exitCode = exitCode;
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  main().catch(() => {
    process.exitCode = 1;
  });
}
