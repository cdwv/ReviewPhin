import {
  batchReadyAt,
  canAppendRequest,
  createBatchJob,
  createInteractionRequest,
} from "../../interaction-batches.js";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createId } from "../../../utils/ids.js";
import type {
  AdmitInteractionInput,
  AdmitInteractionResult,
  InteractionRequestRecord,
  InteractionRequestStore,
  InteractionRequestQueryField,
  CreateInteractionRunInput,
  CreateReviewFindingInput,
  CreateCodeReviewSnapshotInput,
  DiscussionMappingRecord,
  DiscussionMappingFilters,
  DiscussionMappingOrderField,
  InteractionJobFilters,
  InteractionJobOrderField,
  InteractionJobStore,
  InteractionRunFilters,
  InteractionRunMetricsFilters,
  InteractionRunMetricsOrderField,
  InteractionRunMetricsRecord,
  InteractionRunOrderField,
  CodeReviewSnapshotRecord,
  CodeReviewSnapshotFilters,
  CodeReviewSnapshotOrderField,
  ModelProfileRecord,
  ModelProfileFilters,
  ModelProfileOrderField,
  ModelReasoningEffort,
  PlatformConnectionFilters,
  PlatformConnectionOrderField,
  PlatformConnectionRecord,
  ProjectMemoryFilters,
  ProjectMemoryOrderField,
  ProjectMemoryRecord,
  ReviewFindingRecord,
  ReviewFindingFilters,
  ReviewFindingOrderField,
  ReviewFindingStatus,
  InteractionJobRecord,
  InteractionRunRecord,
  StorageStores,
  StoreListInput,
  StoreValueFilter,
  TenantFilters,
  TenantOrderField,
  TenantRecord,
  StorageTenantInput,
  UpsertDiscussionMappingInput,
  UpsertInteractionRunMetricsInput,
  UpsertModelProfileInput,
} from "../../contract/index.js";
import { applySqliteMigrations } from "./migrations.js";
import { mergeModelProfileInput } from "../../model-profile-upsert.js";
import type { Logger } from "pino";
import type { SqlValue } from "./types.js";
import { buildSqlPlaceholders, WHERE_OPERATORS } from "./where-operators.js";

interface SqliteStoreDatabaseOptions {
  databasePath: string;
  logger?: Logger;
  now?: () => string;
}

type Row = Record<string, unknown>;

export class SqliteStoreDatabase {
  private readonly databasePath: string;
  private db: DatabaseSync | null = null;

  private readonly logger: Logger | undefined;
  private readonly now: () => string;

  public constructor(options: SqliteStoreDatabaseOptions) {
    this.databasePath = options.databasePath;
    this.logger = options.logger;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  public async open(): Promise<void> {
    if (this.db) {
      return;
    }

    await mkdir(dirname(this.databasePath), { recursive: true });
    this.db = new DatabaseSync(this.databasePath);
    this.db.function("reviewphin_now", () => this.now());
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
  }

  public async prepare(): Promise<readonly string[]> {
    return applySqliteMigrations(this.getDb(), "sqlite", this.logger);
  }

  public async close(): Promise<void> {
    this.db?.close();
    this.db = null;
  }

  public createStores(): StorageStores {
    return {
      interactionRequests: this.createInteractionRequestStore(),
      modelProfiles: {
        get: (id) => this.getModelProfileByName(id),
        getMany: (ids) => this.getModelProfilesByNames(ids),
        find: (filters) => this.findModelProfileRecord(filters),
        list: (input) => this.listModelProfileRecords(input),
        upsert: async (entity) => {
          await this.upsertModelProfileRecord(entity);
        },
        upsertMany: (entities) =>
          this.applyMany(entities, (entity) =>
            this.upsertModelProfileRecord(entity),
          ),
        replace: async (entity) => {
          await this.replaceModelProfileRecord(entity);
        },
        replaceMany: (entities) =>
          this.applyMany(entities, (entity) =>
            this.replaceModelProfileRecord(entity),
          ),
        update: async ({ value }) => {
          await this.replaceModelProfileRecord(value);
        },
        updateMany: (inputs) =>
          this.applyMany(inputs, ({ value }) =>
            this.replaceModelProfileRecord(value),
          ),
        patch: async (input) => {
          await this.patchModelProfileRecord(input.id, input.value);
        },
        patchMany: (inputs) =>
          this.applyMany(inputs, (input) =>
            this.patchModelProfileRecord(input.id, input.value),
          ),
        delete: (id) => this.deleteModelProfileRecord(id),
        deleteMany: (ids) => this.deleteModelProfileRecords(ids),
      },
      platformConnections: {
        get: (id) => this.getPlatformConnectionById(id),
        getMany: async (ids) =>
          selectRowsByIds(
            this.getDb(),
            "platform_connections",
            "id",
            ids,
            mapPlatformConnectionRow,
          ),
        find: async (filters) =>
          findRow(
            this.getDb(),
            "platform_connections",
            filters,
            platformConnectionFilterColumns,
            mapPlatformConnectionRow,
          ),
        list: async (input) =>
          listRows(
            this.getDb(),
            "platform_connections",
            input,
            platformConnectionFilterColumns,
            platformConnectionOrderColumns,
            mapPlatformConnectionRow,
          ),
        upsert: (entity) => this.upsertPlatformConnectionRecord(entity),
        upsertMany: (entities) =>
          this.applyMany(entities, (entity) =>
            this.upsertPlatformConnectionRecord(entity),
          ),
        replace: (entity) => this.replacePlatformConnectionRecord(entity),
        replaceMany: (entities) =>
          this.applyMany(entities, (entity) =>
            this.replacePlatformConnectionRecord(entity),
          ),
        update: ({ value }) => this.replacePlatformConnectionRecord(value),
        updateMany: (inputs) =>
          this.applyMany(inputs, ({ value }) =>
            this.replacePlatformConnectionRecord(value),
          ),
        patch: ({ id, value }) => this.patchPlatformConnectionRecord(id, value),
        patchMany: (inputs) =>
          this.applyMany(inputs, ({ id, value }) =>
            this.patchPlatformConnectionRecord(id, value),
          ),
        delete: async (id) => {
          this.getDb()
            .prepare("DELETE FROM platform_connections WHERE id = ?")
            .run(id);
        },
        deleteMany: async (ids) => {
          deleteRowsByIds(this.getDb(), "platform_connections", "id", ids);
        },
      },
      tenants: {
        get: (id) => this.getTenantById(id),
        getMany: (ids) => this.getTenantRecordsByIds(ids),
        find: (filters) => this.findTenantRecord(filters),
        list: (input) => this.listTenantRecords(input),
        upsert: async (entity) => {
          await this.upsertTenantRecord(entity);
        },
        upsertMany: (entities) =>
          this.applyMany(entities, (entity) => this.upsertTenantRecord(entity)),
        replace: async (entity) => {
          await this.replaceTenantRecord(entity);
        },
        replaceMany: (entities) =>
          this.applyMany(entities, (entity) =>
            this.replaceTenantRecord(entity),
          ),
        update: async ({ value }) => {
          await this.replaceTenantRecord(value);
        },
        updateMany: (inputs) =>
          this.applyMany(inputs, ({ value }) =>
            this.replaceTenantRecord(value),
          ),
        patch: async (input) => {
          await this.patchTenantRecord(input.id, input.value);
        },
        patchMany: (inputs) =>
          this.applyMany(inputs, (input) =>
            this.patchTenantRecord(input.id, input.value),
          ),
        delete: (id) => this.deleteTenantRecord(id),
        deleteMany: (ids) => this.deleteTenantRecords(ids),
      },
      projectMemories: {
        get: (id) => this.getProjectMemoryRecord(id),
        getMany: async (ids) =>
          selectRowsByIds(
            this.getDb(),
            "project_memories",
            "id",
            ids,
            mapProjectMemoryRow,
          ),
        find: async (filters) =>
          findRow(
            this.getDb(),
            "project_memories",
            filters,
            projectMemoryFilterColumns,
            mapProjectMemoryRow,
          ),
        list: async (input) =>
          listRows(
            this.getDb(),
            "project_memories",
            input,
            projectMemoryFilterColumns,
            projectMemoryOrderColumns,
            mapProjectMemoryRow,
          ),
        upsert: async (entity) => {
          await this.upsertProjectMemoryRecord(entity);
        },
        upsertMany: (entities) =>
          this.applyMany(entities, (entity) =>
            this.upsertProjectMemoryRecord(entity),
          ),
        replace: async (entity) => {
          await this.replaceProjectMemoryRecord(entity);
        },
        replaceMany: (entities) =>
          this.applyMany(entities, (entity) =>
            this.replaceProjectMemoryRecord(entity),
          ),
        update: async ({ value }) => {
          await this.replaceProjectMemoryRecord(value);
        },
        updateMany: (inputs) =>
          this.applyMany(inputs, ({ value }) =>
            this.replaceProjectMemoryRecord(value),
          ),
        patch: async ({ id, value }) => {
          await this.patchProjectMemoryRecord(id, value);
        },
        patchMany: (inputs) =>
          this.applyMany(inputs, ({ id, value }) =>
            this.patchProjectMemoryRecord(id, value),
          ),
        delete: async (id) => {
          this.getDb()
            .prepare("DELETE FROM project_memories WHERE id = ?")
            .run(id);
        },
        deleteMany: async (ids) => {
          deleteRowsByIds(this.getDb(), "project_memories", "id", ids);
        },
      },
      interactionJobs: this.createInteractionJobStore(),
      codeReviewSnapshots: {
        get: (id) => this.getCodeReviewSnapshotRecord(id),
        getMany: (ids) => this.getCodeReviewSnapshotRecordsByIds(ids),
        find: (filters) => this.findCodeReviewSnapshotRecord(filters),
        list: (input) => this.listCodeReviewSnapshotRecords(input),
        upsert: async (entity) => {
          await this.upsertCodeReviewSnapshotRecord(entity);
        },
        upsertMany: (entities) =>
          this.applyMany(entities, (entity) =>
            this.upsertCodeReviewSnapshotRecord(entity),
          ),
        replace: async (entity) => {
          await this.replaceCodeReviewSnapshotRecord(entity);
        },
        replaceMany: (entities) =>
          this.applyMany(entities, (entity) =>
            this.replaceCodeReviewSnapshotRecord(entity),
          ),
        update: async ({ value }) => {
          await this.replaceCodeReviewSnapshotRecord(value);
        },
        updateMany: (inputs) =>
          this.applyMany(inputs, ({ value }) =>
            this.replaceCodeReviewSnapshotRecord(value),
          ),
        patch: async (input) => {
          await this.patchCodeReviewSnapshotRecord(input.id, input.value);
        },
        patchMany: (inputs) =>
          this.applyMany(inputs, (input) =>
            this.patchCodeReviewSnapshotRecord(input.id, input.value),
          ),
        delete: (id) => this.deleteCodeReviewSnapshotRecord(id),
        deleteMany: (ids) => this.deleteCodeReviewSnapshotRecords(ids),
      },
      interactionRuns: {
        get: (id) => this.getInteractionRunRecord(id),
        getMany: (ids) => this.getInteractionRunRecordsByIds(ids),
        find: (filters) => this.findInteractionRunRecord(filters),
        list: (input) => this.listInteractionRunRecords(input),
        upsert: async (entity) => {
          await this.upsertInteractionRunRecord(entity);
        },
        upsertMany: (entities) =>
          this.applyMany(entities, (entity) =>
            this.upsertInteractionRunRecord(entity),
          ),
        replace: async (entity) => {
          await this.replaceInteractionRunRecord(entity);
        },
        replaceMany: (entities) =>
          this.applyMany(entities, (entity) =>
            this.replaceInteractionRunRecord(entity),
          ),
        update: async ({ value }) => {
          await this.replaceInteractionRunRecord(value);
        },
        updateMany: (inputs) =>
          this.applyMany(inputs, ({ value }) =>
            this.replaceInteractionRunRecord(value),
          ),
        patch: async (input) => {
          await this.patchInteractionRunRecord(input.id, input.value);
        },
        patchMany: (inputs) =>
          this.applyMany(inputs, (input) =>
            this.patchInteractionRunRecord(input.id, input.value),
          ),
        delete: (id) => this.deleteInteractionRunRecord(id),
        deleteMany: (ids) => this.deleteInteractionRunRecords(ids),
      },
      interactionRunMetrics: {
        get: (id) => this.getInteractionRunMetricsRecord(id),
        getMany: (ids) => this.getInteractionRunMetricsRecordsByIds(ids),
        find: (filters) => this.findInteractionRunMetricsRecord(filters),
        list: (input) => this.listInteractionRunMetricsRecords(input),
        upsert: async (entity) => {
          await this.upsertInteractionRunMetricsRecord(entity);
        },
        upsertMany: (entities) =>
          this.applyMany(entities, (entity) =>
            this.upsertInteractionRunMetricsRecord(entity),
          ),
        replace: async (entity) => {
          await this.replaceInteractionRunMetricsRecord(entity);
        },
        replaceMany: (entities) =>
          this.applyMany(entities, (entity) =>
            this.replaceInteractionRunMetricsRecord(entity),
          ),
        update: async ({ value }) => {
          await this.replaceInteractionRunMetricsRecord(value);
        },
        updateMany: (inputs) =>
          this.applyMany(inputs, ({ value }) =>
            this.replaceInteractionRunMetricsRecord(value),
          ),
        patch: async (input) => {
          await this.patchInteractionRunMetricsRecord(input.id, input.value);
        },
        patchMany: (inputs) =>
          this.applyMany(inputs, (input) =>
            this.patchInteractionRunMetricsRecord(input.id, input.value),
          ),
        delete: (id) => this.deleteInteractionRunMetricsRecord(id),
        deleteMany: (ids) => this.deleteInteractionRunMetricsRecords(ids),
      },
      reviewFindings: {
        get: (id) => this.getReviewFindingRecord(id),
        getMany: (ids) => this.getReviewFindingRecordsByIds(ids),
        find: (filters) => this.findReviewFindingRecord(filters),
        list: (input) => this.listReviewFindingRecords(input),
        upsert: async (entity) => {
          await this.upsertReviewFindingRecord(entity);
        },
        upsertMany: (entities) =>
          this.applyMany(entities, (entity) =>
            this.upsertReviewFindingRecord(entity),
          ),
        replace: async (entity) => {
          await this.replaceReviewFindingRecord(entity);
        },
        replaceMany: (entities) =>
          this.applyMany(entities, (entity) =>
            this.replaceReviewFindingRecord(entity),
          ),
        update: async ({ value }) => {
          await this.replaceReviewFindingRecord(value);
        },
        updateMany: (inputs) =>
          this.applyMany(inputs, ({ value }) =>
            this.replaceReviewFindingRecord(value),
          ),
        patch: async (input) => {
          await this.patchReviewFindingRecord(input.id, input.value);
        },
        patchMany: (inputs) =>
          this.applyMany(inputs, (input) =>
            this.patchReviewFindingRecord(input.id, input.value),
          ),
        delete: (id) => this.deleteReviewFindingRecord(id),
        deleteMany: (ids) => this.deleteReviewFindingRecords(ids),
      },
      discussionMappings: {
        get: (id) => this.getDiscussionMappingRecord(id),
        getMany: (ids) => this.getDiscussionMappingRecordsByIds(ids),
        find: (filters) => this.findDiscussionMappingRecord(filters),
        list: (input) => this.listDiscussionMappingRecords(input),
        upsert: async (entity) => {
          await this.upsertDiscussionMappingRecord(entity);
        },
        upsertMany: (entities) =>
          this.applyMany(entities, (entity) =>
            this.upsertDiscussionMappingRecord(entity),
          ),
        replace: async (entity) => {
          await this.replaceDiscussionMappingRecord(entity);
        },
        replaceMany: (entities) =>
          this.applyMany(entities, (entity) =>
            this.replaceDiscussionMappingRecord(entity),
          ),
        update: async ({ value }) => {
          await this.replaceDiscussionMappingRecord(value);
        },
        updateMany: (inputs) =>
          this.applyMany(inputs, ({ value }) =>
            this.replaceDiscussionMappingRecord(value),
          ),
        patch: async (input) => {
          await this.patchDiscussionMappingRecord(input.id, input.value);
        },
        patchMany: (inputs) =>
          this.applyMany(inputs, (input) =>
            this.patchDiscussionMappingRecord(input.id, input.value),
          ),
        delete: (id) => this.deleteDiscussionMappingRecord(id),
        deleteMany: (ids) => this.deleteDiscussionMappingRecords(ids),
      },
    };
  }

  private async applyMany<TInput>(
    inputs: readonly TInput[],
    apply: (input: TInput) => Promise<unknown>,
  ): Promise<void> {
    for (const input of inputs) {
      await apply(input);
    }
  }

  private async upsertModelProfile(
    input: UpsertModelProfileInput,
  ): Promise<ModelProfileRecord> {
    const database = this.getDb();
    const now = new Date().toISOString();

    database.exec("BEGIN IMMEDIATE");
    try {
      const existingRow = database
        .prepare("SELECT * FROM model_profiles WHERE name = ?")
        .get(input.name) as Row | undefined;
      const existing = existingRow ? mapModelProfileRow(existingRow) : null;
      const resolvedInput = mergeModelProfileInput(existing, input);

      if (resolvedInput.isDefault) {
        database
          .prepare(
            "UPDATE model_profiles SET is_default = 0, updated_at = ? WHERE is_default = 1 AND name != ?",
          )
          .run(now, input.name);
      }

      database
        .prepare(
          `
          INSERT INTO model_profiles (
            name,
            harness,
            harness_config_json,
            provider_base_url,
            provider_type,
            wire_api,
            auth_token,
            review_model,
            text_generation_model,
            review_reasoning_effort,
            text_generation_reasoning_effort,
            routing_model, routing_reasoning_effort,
            is_default,
            created_at,
            updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(name) DO UPDATE SET
            harness = excluded.harness,
            harness_config_json = excluded.harness_config_json,
            provider_base_url = excluded.provider_base_url,
            provider_type = excluded.provider_type,
            wire_api = excluded.wire_api,
            auth_token = excluded.auth_token,
            review_model = excluded.review_model,
            text_generation_model = excluded.text_generation_model,
            review_reasoning_effort = excluded.review_reasoning_effort,
            text_generation_reasoning_effort = excluded.text_generation_reasoning_effort,
            routing_model = excluded.routing_model, routing_reasoning_effort = excluded.routing_reasoning_effort,
            is_default = excluded.is_default,
            updated_at = excluded.updated_at
        `,
        )
        .run(
          input.name,
          resolvedInput.harness,
          resolvedInput.harnessConfigJson,
          resolvedInput.providerBaseUrl,
          resolvedInput.providerType,
          resolvedInput.wireApi,
          resolvedInput.authToken,
          resolvedInput.reviewModel,
          resolvedInput.textGenerationModel,
          resolvedInput.reviewReasoningEffort,
          resolvedInput.textGenerationReasoningEffort,
          resolvedInput.routingModel,
          resolvedInput.routingReasoningEffort,
          resolvedInput.isDefault ? 1 : 0,
          now,
          now,
        );

      const row = database
        .prepare("SELECT * FROM model_profiles WHERE name = ?")
        .get(input.name) as Row | undefined;
      if (!row) {
        throw new Error(`Failed to upsert model profile ${input.name}`);
      }

      database.exec("COMMIT");
      return mapModelProfileRow(row);
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  private async getModelProfileByName(
    name: string,
  ): Promise<ModelProfileRecord | null> {
    const row = this.getDb()
      .prepare("SELECT * FROM model_profiles WHERE name = ?")
      .get(name) as Row | undefined;
    return row ? mapModelProfileRow(row) : null;
  }

  private async deleteModelProfile(
    name: string,
  ): Promise<ModelProfileRecord | null> {
    const database = this.getDb();
    const existing = database
      .prepare("SELECT * FROM model_profiles WHERE name = ?")
      .get(name) as Row | undefined;
    if (!existing) {
      return null;
    }

    const tenantReferenceCount = asNumber(
      (
        database
          .prepare(
            "SELECT COUNT(*) AS count FROM tenants WHERE model_profile_name = ?",
          )
          .get(name) as Row
      ).count,
    );
    if (tenantReferenceCount > 0) {
      throw new Error(
        `Cannot delete model profile "${name}" because ${tenantReferenceCount} tenant(s) still reference it`,
      );
    }

    database.prepare("DELETE FROM model_profiles WHERE name = ?").run(name);
    return mapModelProfileRow(existing);
  }

  private async upsertTenant(
    tenant: StorageTenantInput,
  ): Promise<TenantRecord> {
    const database = this.getDb();
    const existingRow = database
      .prepare("SELECT * FROM tenants WHERE tenant_key = ?")
      .get(tenant.key) as Row | undefined;
    const existing = existingRow ? mapTenantRow(existingRow) : null;
    const resolvedModelProfileName =
      tenant.modelProfileName === undefined
        ? (existing?.modelProfileName ?? null)
        : tenant.modelProfileName;
    if (resolvedModelProfileName) {
      assertModelProfileExists(database, resolvedModelProfileName);
    }

    const statement = database.prepare(buildTenantUpsertSql("tenant_key"));

    const now = new Date().toISOString();
    statement.run(
      buildTenantUpsertParams({
        id: existing?.id ?? createId("tenant"),
        key: tenant.key,
        platform: tenant.platform,
        platformConnectionId:
          existing?.platformConnectionId ?? tenant.platformConnectionId,
        platformConfigJson: tenant.platformConfigJson,
        modelProfileName: resolvedModelProfileName,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      }),
    );

    const row = database
      .prepare("SELECT * FROM tenants WHERE tenant_key = ?")
      .get(tenant.key) as Row | undefined;
    if (!row) {
      throw new Error(`Failed to upsert tenant ${tenant.key}`);
    }

    return mapTenantRow(row);
  }

  private async getTenantById(tenantId: string): Promise<TenantRecord | null> {
    const row = this.getDb()
      .prepare("SELECT * FROM tenants WHERE id = ?")
      .get(tenantId) as Row | undefined;
    return row ? mapTenantRow(row) : null;
  }

  private async getInteractionJobById(
    jobId: string,
  ): Promise<InteractionJobRecord | null> {
    const row = this.getDb()
      .prepare("SELECT * FROM interaction_jobs WHERE id = ?")
      .get(jobId) as Row | undefined;
    return row ? mapInteractionJobRow(row) : null;
  }

  private createInteractionJobStore(): InteractionJobStore {
    return {
      get: (id) => this.getInteractionJobById(id),
      getMany: (ids) => this.getInteractionJobRecordsByIds(ids),
      find: (filters) => this.findInteractionJobRecord(filters),
      list: (input) => this.listInteractionJobRecords(input),
      upsert: async (entity) => {
        this.withImmediateTransaction(() => {
          this.assertInteractionJobMutable(entity.id);
          this.upsertInteractionJobRecord(entity);
        });
      },
      upsertMany: async (entities) => {
        this.withImmediateTransaction(() => {
          for (const entity of entities) {
            this.assertInteractionJobMutable(entity.id);
          }
          for (const entity of entities) {
            this.upsertInteractionJobRecord(entity);
          }
        });
      },
      replace: async (entity) => {
        this.withImmediateTransaction(() => {
          this.assertInteractionJobMutable(entity.id);
          this.replaceInteractionJobRecord(entity);
        });
      },
      replaceMany: async (entities) => {
        this.withImmediateTransaction(() => {
          for (const entity of entities) {
            this.assertInteractionJobMutable(entity.id);
          }
          for (const entity of entities) {
            this.replaceInteractionJobRecord(entity);
          }
        });
      },
      update: async ({ value }) => {
        this.withImmediateTransaction(() => {
          this.assertInteractionJobMutable(value.id);
          this.replaceInteractionJobRecord(value);
        });
      },
      updateMany: async (inputs) => {
        this.withImmediateTransaction(() => {
          for (const input of inputs) {
            this.assertInteractionJobMutable(input.value.id);
          }
          for (const { value } of inputs) {
            this.replaceInteractionJobRecord(value);
          }
        });
      },
      patch: async (input) => {
        this.withImmediateTransaction(() => {
          this.assertInteractionJobMutable(input.id);
          this.patchInteractionJobRecord(input.id, input.value);
        });
      },
      patchMany: async (inputs) => {
        this.withImmediateTransaction(() => {
          for (const input of inputs) {
            this.assertInteractionJobMutable(input.id);
          }
          for (const input of inputs) {
            this.patchInteractionJobRecord(input.id, input.value);
          }
        });
      },
      delete: async (id) => {
        this.withImmediateTransaction(() => {
          this.assertInteractionJobMutable(id);
          this.deleteInteractionJobRecord(id);
        });
      },
      deleteMany: async (ids) => {
        this.withImmediateTransaction(() => {
          for (const id of ids) {
            this.assertInteractionJobMutable(id);
          }
          this.deleteInteractionJobRecords(ids);
        });
      },
      claimMode: "atomic",
      admitInteractionTrigger: (input) => this.admitInteractionTrigger(input),
      setInteractionJobHeadForClaim: async (input) =>
        this.withImmediateTransaction((db) => {
          const result = db
            .prepare(
              "UPDATE interaction_jobs SET head_sha = ? WHERE id = ? AND claim_token = ? AND status = 'in_progress' AND claim_expires_at > ?",
            )
            .run(input.headSha, input.jobId, input.claimToken, this.now());
          return Number(result.changes) === 1;
        }),
      saveInteractionRunRepliesForClaim: async (input) =>
        this.withImmediateTransaction((db) => {
          const result = db
            .prepare(
              "UPDATE interaction_runs SET replies_json = ? WHERE id = ? AND interaction_job_id = ? AND status = 'in_progress' AND interaction_job_claim_token = ? AND EXISTS (SELECT 1 FROM interaction_jobs WHERE id = ? AND claim_token = ? AND status = 'in_progress' AND claim_expires_at > ?)",
            )
            .run(
              input.repliesJson,
              input.interactionRunId,
              input.jobId,
              input.claimToken,
              input.jobId,
              input.claimToken,
              this.now(),
            );
          return Number(result.changes) === 1;
        }),
      claimNext: (input) => this.claimNextInteractionJob(input),
      expireQueued: (input) => this.expireQueuedInteractionJobs(input),
      renewClaim: (input) => this.renewInteractionJobClaim(input),
      transitionClaim: (input) => this.transitionInteractionJobClaim(input),
      createInteractionRunForClaim: (input) =>
        this.createInteractionRunForClaim(input),
      transitionInteractionRunForClaim: (input) =>
        this.transitionInteractionRunForClaim(input),
      replaceReviewFindingsForClaim: (input) =>
        this.replaceReviewFindingsForClaim(input),
      upsertInteractionRunMetricsForClaim: (input) =>
        this.upsertInteractionRunMetricsForClaim(input),
      createCodeReviewSnapshotForClaim: (input) =>
        this.createCodeReviewSnapshotForClaim(input),
      updateReviewFindingStatusForClaim: (input) =>
        this.updateReviewFindingStatusForClaim(input),
      upsertDiscussionMappingForClaim: (input) =>
        this.upsertDiscussionMappingForClaim(input),
      reconcileOrphanedInteractionRuns: (input) =>
        this.reconcileOrphanedInteractionRuns(input),
    };
  }

  private readRequests(jobId: string): InteractionRequestRecord[] {
    return (
      this.getDb()
        .prepare(
          "SELECT * FROM interaction_requests WHERE interaction_job_id = ? ORDER BY received_at, id",
        )
        .all(jobId) as Row[]
    ).map(mapInteractionRequestRow);
  }

  private writeRequest(request: InteractionRequestRecord): void {
    const columns = Object.values(interactionRequestColumns);
    const values = Object.keys(interactionRequestColumns).map(
      (key) => request[key as InteractionRequestQueryField],
    );
    this.getDb()
      .prepare(
        `INSERT INTO interaction_requests (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")}) ON CONFLICT(id) DO UPDATE SET ${columns
          .filter((c) => c !== "id")
          .map((c) => `${c}=excluded.${c}`)
          .join(",")}`,
      )
      .run(...values);
  }

  private createInteractionRequestStore(): InteractionRequestStore {
    const get = (id: string): InteractionRequestRecord | null => {
      const row = this.getDb()
        .prepare("SELECT * FROM interaction_requests WHERE id = ?")
        .get(id) as Row | undefined;
      return row ? mapInteractionRequestRow(row) : null;
    };
    const put = async (record: InteractionRequestRecord): Promise<void> => {
      this.writeRequest(record);
    };
    const patch: InteractionRequestStore["patch"] = async ({ id, value }) => {
      const record = get(id);
      if (!record) throw new Error(`Unknown interaction request ${id}`);
      this.writeRequest({ ...record, ...value, id });
    };
    return {
      get: async (id) => get(id),
      getMany: async (ids) =>
        selectRowsByIds(
          this.getDb(),
          "interaction_requests",
          "id",
          ids,
          mapInteractionRequestRow,
        ),
      find: async (filters) =>
        findRow(
          this.getDb(),
          "interaction_requests",
          filters,
          interactionRequestColumns,
          mapInteractionRequestRow,
        ),
      list: async (input) =>
        listRows(
          this.getDb(),
          "interaction_requests",
          input,
          interactionRequestColumns,
          interactionRequestColumns,
          mapInteractionRequestRow,
        ),
      upsert: put,
      upsertMany: async (records) => {
        for (const record of records) this.writeRequest(record);
      },
      replace: put,
      replaceMany: async (records) => {
        for (const record of records) this.writeRequest(record);
      },
      update: async ({ value }) => put(value),
      updateMany: async (inputs) => {
        for (const { value } of inputs) this.writeRequest(value);
      },
      patch,
      patchMany: async (inputs) => {
        for (const input of inputs) await patch(input);
      },
      delete: async (id) => {
        this.getDb()
          .prepare("DELETE FROM interaction_requests WHERE id = ?")
          .run(id);
      },
      deleteMany: async (ids) => {
        deleteRowsByIds(this.getDb(), "interaction_requests", "id", ids);
      },
    };
  }

  private async admitInteractionTrigger(
    input: AdmitInteractionInput,
  ): Promise<AdmitInteractionResult> {
    const request = createInteractionRequest(input);
    return this.withImmediateTransaction((db) => {
      const duplicate = db
        .prepare(
          "SELECT * FROM interaction_requests WHERE tenant_id = ? AND dedupe_key = ?",
        )
        .get(request.tenantId, request.dedupeKey) as Row | undefined;
      if (duplicate) {
        const existing = mapInteractionRequestRow(duplicate);
        const job = db
          .prepare("SELECT * FROM interaction_jobs WHERE id = ?")
          .get(existing.interactionJobId) as Row | undefined;
        if (!job) throw new Error("Request has no owning job");
        return {
          job: mapInteractionJobRow(job),
          request: existing,
          outcome: "duplicate",
        };
      }
      // Single-request/manual jobs created since the migration retain their original dedupe identity.
      const legacy = db
        .prepare(
          "SELECT * FROM interaction_jobs WHERE tenant_id = ? AND dedupe_key = ?",
        )
        .get(request.tenantId, request.dedupeKey) as Row | undefined;
      if (legacy) {
        const job = mapInteractionJobRow(legacy);
        const linked = {
          ...request,
          interactionJobId: job.id,
          admittedAt: input.now,
        };
        this.writeRequest(linked);
        return { job, request: linked, outcome: "duplicate" };
      }
      const candidates = (
        db
          .prepare(
            "SELECT * FROM interaction_jobs WHERE tenant_id = ? AND code_review_id = ? AND batch_kind = 'comment' AND status = 'queued' AND started_at IS NULL AND retry_count = 0 AND available_at > ? ORDER BY enqueued_at DESC, id DESC",
          )
          .all(request.tenantId, request.codeReviewId, input.now) as Row[]
      ).map(mapInteractionJobRow);
      let job: InteractionJobRecord | undefined;
      let members: InteractionRequestRecord[] = [];
      for (const candidate of candidates) {
        const items = this.readRequests(candidate.id);
        if (canAppendRequest(candidate, items, request, input.now)) {
          job = candidate;
          members = items;
          break;
        }
        if (request.debounceMs > 0)
          this.patchInteractionJobRecord(candidate.id, {
            availableAt: input.now,
          });
      }
      const outcome = job ? "appended" : "created";
      job ??= this.upsertInteractionJobRecord(createBatchJob(request));
      const linked = {
        ...request,
        interactionJobId: job.id,
        admittedAt: input.now,
      };
      this.writeRequest(linked);
      job = this.patchInteractionJobRecord(job.id, {
        availableAt: batchReadyAt([...members, linked]),
      });
      return { job, request: linked, outcome };
    });
  }

  private assertInteractionJobMutable(id: string): void {
    const row = this.getDb()
      .prepare("SELECT status FROM interaction_jobs WHERE id = ?")
      .get(id) as Row | undefined;
    if (row && asString(row.status) === "in_progress") {
      throw new Error(
        `Cannot mutate in-progress interaction job ${id} without an owning claim`,
      );
    }
  }

  private withImmediateTransaction<T>(fn: (database: DatabaseSync) => T): T {
    const database = this.getDb();
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = fn(database);
      database.exec("COMMIT");
      return result;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  private async claimNextInteractionJob(input: {
    workerId: string;
    claimToken: string;
    now: string;
    claimExpiresAt: string;
    queuedAfter: string;
    maxJobRetries: number;
  }): Promise<InteractionJobRecord | null> {
    return this.withImmediateTransaction((database) => {
      const expiredRows = database
        .prepare(
          `SELECT * FROM interaction_jobs
           WHERE status = 'in_progress'
             AND (claim_token IS NULL OR claim_expires_at IS NULL OR claim_expires_at <= ?)`,
        )
        .all(input.now) as Row[];
      for (const row of expiredRows) {
        const job = mapInteractionJobRow(row);
        const nextRetryCount = job.retryCount + 1;
        if (nextRetryCount <= input.maxJobRetries) {
          database
            .prepare(
              `UPDATE interaction_jobs
               SET status = 'queued', retry_count = ?, available_at = ?,
                   claim_token = NULL, claimed_by = NULL, claim_expires_at = NULL, finished_at = NULL
               WHERE id = ?`,
            )
            .run(nextRetryCount, input.now, job.id);
        } else {
          database
            .prepare(
              `UPDATE interaction_jobs
               SET status = 'failed', retry_count = ?, finished_at = ?, last_error = ?,
                   claim_token = NULL, claimed_by = NULL, claim_expires_at = NULL
               WHERE id = ?`,
            )
            .run(
              nextRetryCount,
              input.now,
              "Interaction job lease expired and exceeded the maximum retry budget.",
              job.id,
            );
        }
      }

      const activeLease = database
        .prepare(
          `SELECT id FROM interaction_jobs
           WHERE status = 'in_progress' AND claim_expires_at > ? LIMIT 1`,
        )
        .get(input.now) as Row | undefined;
      if (activeLease) {
        return null;
      }

      const candidate = database
        .prepare(
          `SELECT * FROM interaction_jobs
           WHERE status = 'queued' AND enqueued_at >= ? AND available_at <= ?
           ORDER BY available_at ASC, enqueued_at ASC, id ASC
           LIMIT 1`,
        )
        .get(input.queuedAfter, input.now) as Row | undefined;
      if (!candidate) {
        return null;
      }
      const jobId = asString(candidate.id);

      const result = database
        .prepare(
          `UPDATE interaction_jobs
           SET status = 'in_progress', started_at = ?, claim_token = ?, claimed_by = ?,
               claim_expires_at = ?, finished_at = NULL, last_error = NULL
           WHERE id = ? AND status = 'queued'`,
        )
        .run(
          input.now,
          input.claimToken,
          input.workerId,
          input.claimExpiresAt,
          jobId,
        );
      if (Number(result.changes) !== 1) {
        return null;
      }

      const claimedRow = database
        .prepare("SELECT * FROM interaction_jobs WHERE id = ?")
        .get(jobId) as Row;
      return mapInteractionJobRow(claimedRow);
    });
  }

  private async expireQueuedInteractionJobs(input: {
    now: string;
    queuedBefore: string;
    reason: string;
    limit: number;
  }): Promise<number> {
    return this.withImmediateTransaction((database) => {
      const rows = database
        .prepare(
          `SELECT id FROM interaction_jobs
           WHERE status = 'queued' AND enqueued_at < ?
           ORDER BY enqueued_at ASC, id ASC
           LIMIT ?`,
        )
        .all(input.queuedBefore, input.limit) as Row[];
      const statement = database.prepare(
        `UPDATE interaction_jobs
         SET status = 'expired', finished_at = ?, last_error = ?,
             claim_token = NULL, claimed_by = NULL, claim_expires_at = NULL
         WHERE id = ? AND status = 'queued'`,
      );
      let expiredCount = 0;
      for (const row of rows) {
        const result = statement.run(input.now, input.reason, asString(row.id));
        expiredCount += Number(result.changes);
      }
      return expiredCount;
    });
  }

  private async renewInteractionJobClaim(input: {
    jobId: string;
    claimToken: string;
    now: string;
    claimExpiresAt: string;
  }): Promise<boolean> {
    return this.withImmediateTransaction((database) => {
      const result = database
        .prepare(
          `UPDATE interaction_jobs SET claim_expires_at = ?
           WHERE id = ? AND claim_token = ? AND status = 'in_progress'
             AND claim_expires_at IS NOT NULL
             AND claim_expires_at > ?
             AND claim_expires_at > reviewphin_now()`,
        )
        .run(input.claimExpiresAt, input.jobId, input.claimToken, input.now);
      return Number(result.changes) === 1;
    });
  }

  private async transitionInteractionJobClaim(input: {
    jobId: string;
    claimToken: string;
    status: "queued" | "completed" | "failed" | "cancelled";
    retryCount: number;
    lastError: string | null;
    availableAt: string;
    finishedAt: string | null;
  }): Promise<boolean> {
    return this.withImmediateTransaction((database) => {
      const result = database
        .prepare(
          `UPDATE interaction_jobs
           SET status = ?, retry_count = ?, last_error = ?, available_at = ?, finished_at = ?,
               claim_token = NULL, claimed_by = NULL, claim_expires_at = NULL
           WHERE id = ? AND claim_token = ? AND status = 'in_progress'
             AND claim_expires_at IS NOT NULL
             AND claim_expires_at > reviewphin_now()`,
        )
        .run(
          input.status,
          input.retryCount,
          input.lastError,
          input.availableAt,
          input.finishedAt,
          input.jobId,
          input.claimToken,
        );
      return Number(result.changes) === 1;
    });
  }

  private async createInteractionRunForClaim(input: {
    jobId: string;
    claimToken: string;
    run: CreateInteractionRunInput;
  }): Promise<InteractionRunRecord | null> {
    return this.withImmediateTransaction((database) => {
      if (
        input.run.interactionJobId !== input.jobId ||
        !isInteractionJobOwned(database, input.jobId, input.claimToken)
      ) {
        return null;
      }

      const now = new Date().toISOString();
      const runId = createId("run");
      database
        .prepare(
          `INSERT INTO interaction_runs (
            id, interaction_job_id, tenant_id, provider, model, model_profile_name,
            provider_base_url, provider_type, text_generation_model, status,
            result_json, error, started_at, finished_at,
            interaction_job_claim_token, review_reasoning_effort, text_generation_reasoning_effort
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_progress', NULL, NULL, ?, NULL, ?, ?, ?)`,
        )
        .run(
          runId,
          input.run.interactionJobId,
          input.run.tenantId,
          input.run.provider,
          input.run.model,
          input.run.modelProfileName,
          input.run.providerBaseUrl,
          input.run.providerType,
          input.run.textGenerationModel,
          now,
          input.claimToken,
          input.run.reviewReasoningEffort ?? null,
          input.run.textGenerationReasoningEffort ?? null,
        );

      database
        .prepare(
          "UPDATE interaction_jobs SET latest_interaction_run_id = ? WHERE id = ?",
        )
        .run(runId, input.jobId);

      const row = database
        .prepare("SELECT * FROM interaction_runs WHERE id = ?")
        .get(runId) as Row;
      return mapInteractionRunRow(row);
    });
  }

  private async transitionInteractionRunForClaim(input: {
    jobId: string;
    claimToken: string;
    interactionRunId: string;
    status: "completed" | "failed" | "cancelled";
    resultJson: string | null;
    error: string | null;
    finishedAt: string;
  }): Promise<boolean> {
    return this.withImmediateTransaction((database) => {
      if (!isInteractionJobOwned(database, input.jobId, input.claimToken)) {
        return false;
      }

      const result = database
        .prepare(
          `UPDATE interaction_runs
           SET status = ?, result_json = ?, error = ?, finished_at = ?
           WHERE id = ? AND interaction_job_id = ? AND interaction_job_claim_token = ?
             AND status = 'in_progress'`,
        )
        .run(
          input.status,
          input.resultJson,
          input.error,
          input.finishedAt,
          input.interactionRunId,
          input.jobId,
          input.claimToken,
        );
      return Number(result.changes) === 1;
    });
  }

  private async replaceReviewFindingsForClaim(input: {
    jobId: string;
    claimToken: string;
    interactionRunId: string;
    findings: CreateReviewFindingInput[];
  }): Promise<boolean> {
    return this.withImmediateTransaction((database) => {
      if (!isInteractionJobOwned(database, input.jobId, input.claimToken)) {
        return false;
      }
      if (
        !isInteractionRunOwnedInProgress(
          database,
          input.interactionRunId,
          input.claimToken,
        ) ||
        !doesInteractionRunBelongToJob(
          database,
          input.interactionRunId,
          input.jobId,
        )
      ) {
        return false;
      }

      database
        .prepare("DELETE FROM review_findings WHERE interaction_run_id = ?")
        .run(input.interactionRunId);

      const latestByIdentity = new Map<string, CreateReviewFindingInput>();
      for (const finding of input.findings) {
        latestByIdentity.set(finding.identityKey, finding);
      }

      const now = new Date().toISOString();
      const statement = database.prepare(
        `INSERT INTO review_findings (
          id, interaction_run_id, identity_key, severity, category, title, body,
          anchor_json, suggestion_json, status, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const finding of latestByIdentity.values()) {
        statement.run(
          createId("finding"),
          input.interactionRunId,
          finding.identityKey,
          finding.severity,
          finding.category,
          finding.title,
          finding.body,
          finding.anchorJson,
          finding.suggestionJson,
          finding.status,
          now,
        );
      }
      return true;
    });
  }

  private async upsertInteractionRunMetricsForClaim(input: {
    jobId: string;
    claimToken: string;
    interactionRunId: string;
    metrics: UpsertInteractionRunMetricsInput;
  }): Promise<boolean> {
    return this.withImmediateTransaction((database) => {
      if (!isInteractionJobOwned(database, input.jobId, input.claimToken)) {
        return false;
      }
      if (
        input.metrics.interactionRunId !== input.interactionRunId ||
        !isInteractionRunOwnedInProgress(
          database,
          input.interactionRunId,
          input.claimToken,
        ) ||
        !doesInteractionRunBelongToJob(
          database,
          input.interactionRunId,
          input.jobId,
        )
      ) {
        return false;
      }

      upsertInteractionRunMetricsRow(database, input.metrics);
      return true;
    });
  }

  private async createCodeReviewSnapshotForClaim(input: {
    jobId: string;
    claimToken: string;
    interactionRunId: string;
    snapshot: CreateCodeReviewSnapshotInput;
  }): Promise<CodeReviewSnapshotRecord | null> {
    return this.withImmediateTransaction((database) => {
      if (
        input.snapshot.interactionJobId !== input.jobId ||
        !isInteractionJobOwned(database, input.jobId, input.claimToken) ||
        !isInteractionRunOwnedInProgress(
          database,
          input.interactionRunId,
          input.claimToken,
        ) ||
        !doesInteractionRunBelongToJob(
          database,
          input.interactionRunId,
          input.jobId,
        )
      ) {
        return null;
      }

      const now = new Date().toISOString();
      const snapshotId = createId("snapshot");
      database
        .prepare(
          `INSERT INTO code_review_snapshots (
            id, interaction_job_id, tenant_id, code_review_id, head_sha,
            code_review_json, versions_json, changes_json, comments_json,
            discussions_json, instructions_json, project_memory_json,
            workspace_strategy, created_at, interaction_run_id
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          snapshotId,
          input.snapshot.interactionJobId,
          input.snapshot.tenantId,
          input.snapshot.codeReviewId,
          input.snapshot.headSha,
          input.snapshot.codeReviewJson,
          input.snapshot.versionsJson,
          input.snapshot.changesJson,
          input.snapshot.commentsJson,
          input.snapshot.discussionsJson,
          input.snapshot.instructionsJson,
          input.snapshot.projectMemoryJson,
          input.snapshot.workspaceStrategy,
          now,
          input.interactionRunId,
        );

      const row = database
        .prepare("SELECT * FROM code_review_snapshots WHERE id = ?")
        .get(snapshotId) as Row;
      return mapCodeReviewSnapshotRow(row);
    });
  }

  private async updateReviewFindingStatusForClaim(input: {
    jobId: string;
    claimToken: string;
    interactionRunId: string;
    tenantId: string;
    codeReviewId: number;
    identityKey: string;
    status: ReviewFindingStatus;
    currentStatuses?: readonly ReviewFindingStatus[];
  }): Promise<boolean> {
    return this.withImmediateTransaction((database) => {
      // Ownership predicate: the job must still be owned by this claim and the
      // active run must still be owned and in progress under the same claim.
      // Only an ownership failure returns false; a no-op (no historical finding
      // matched) returns true so callers can distinguish lease loss from a
      // legitimate no-match.
      if (
        !isInteractionJobOwned(database, input.jobId, input.claimToken) ||
        !isInteractionRunOwnedInProgress(
          database,
          input.interactionRunId,
          input.claimToken,
        ) ||
        !doesInteractionRunBelongToJob(
          database,
          input.interactionRunId,
          input.jobId,
        )
      ) {
        return false;
      }

      const jobRows = database
        .prepare(
          "SELECT id FROM interaction_jobs WHERE tenant_id = ? AND code_review_id = ?",
        )
        .all(input.tenantId, input.codeReviewId) as Row[];
      if (jobRows.length === 0) {
        return true;
      }
      const jobIds = jobRows.map((row) => asString(row.id));

      const runRows = database
        .prepare(
          `SELECT id FROM interaction_runs
           WHERE status = 'completed'
             AND interaction_job_id IN (${jobIds.map(() => "?").join(", ")})`,
        )
        .all(...jobIds) as Row[];
      if (runRows.length === 0) {
        return true;
      }
      const runIds = runRows.map((row) => asString(row.id));

      const statusFilter =
        input.currentStatuses && input.currentStatuses.length > 0
          ? ` AND status IN (${input.currentStatuses.map(() => "?").join(", ")})`
          : "";
      const findingRows = database
        .prepare(
          `SELECT id FROM review_findings
           WHERE identity_key = ?
             AND interaction_run_id IN (${runIds.map(() => "?").join(", ")})${statusFilter}`,
        )
        .all(
          input.identityKey,
          ...runIds,
          ...(input.currentStatuses ?? []),
        ) as Row[];
      if (findingRows.length === 0) {
        return true;
      }

      const statement = database.prepare(
        "UPDATE review_findings SET status = ? WHERE id = ?",
      );
      for (const row of findingRows) {
        statement.run(input.status, asString(row.id));
      }
      return true;
    });
  }

  private async upsertDiscussionMappingForClaim(input: {
    jobId: string;
    claimToken: string;
    mapping: UpsertDiscussionMappingInput;
  }): Promise<DiscussionMappingRecord | null> {
    return this.withImmediateTransaction((database) => {
      if (!isInteractionJobOwned(database, input.jobId, input.claimToken)) {
        return null;
      }

      return upsertDiscussionMappingRow(database, input.mapping);
    });
  }

  private async reconcileOrphanedInteractionRuns(input: {
    now: string;
    limit: number;
  }): Promise<InteractionRunRecord[]> {
    return this.withImmediateTransaction((database) => {
      const reconciled: InteractionRunRecord[] = [];

      const captureFailed = (id: string): void => {
        const updated = database
          .prepare("SELECT * FROM interaction_runs WHERE id = ?")
          .get(id) as Row;
        reconciled.push(mapInteractionRunRow(updated));
      };

      // 1. In-progress runs whose owning claim was lost.
      const orphanRows = database
        .prepare(
          `SELECT run.* FROM interaction_runs run
           JOIN interaction_jobs job ON job.id = run.interaction_job_id
           WHERE run.status = 'in_progress'
             AND (
               run.interaction_job_claim_token IS NULL
               OR job.status != 'in_progress'
               OR job.claim_token IS NULL
               OR job.claim_token != run.interaction_job_claim_token
             )
           ORDER BY run.started_at ASC, run.id ASC
           LIMIT ?`,
        )
        .all(input.limit) as Row[];

      const failInProgress = database.prepare(
        `UPDATE interaction_runs
         SET status = 'failed', error = ?, finished_at = ?
         WHERE id = ? AND status = 'in_progress'`,
      );
      for (const row of orphanRows) {
        const result = failInProgress.run(
          "Interaction run abandoned after its owning claim was lost.",
          input.now,
          asString(row.id),
        );
        if (Number(result.changes) === 1) {
          captureFailed(asString(row.id));
        }
      }

      // 2. Completed latest runs whose owning job never completed under that
      // attempt (for example the job was requeued, reclaimed under a new token,
      // failed, or cancelled after the run was marked completed). Marking the
      // run failed prevents a false completion from lingering. The update is
      // conditional on the run still being 'completed' so it is idempotent and
      // cannot overwrite a run that has already been failed.
      const staleCompletedRows = database
        .prepare(
          `SELECT run.* FROM interaction_runs run
           JOIN interaction_jobs job ON job.id = run.interaction_job_id
           WHERE run.status = 'completed'
             AND job.latest_interaction_run_id = run.id
             AND job.status != 'completed'
             AND (
               job.status != 'in_progress'
               OR job.claim_token IS NULL
               OR job.claim_token != run.interaction_job_claim_token
               OR job.claim_expires_at IS NULL
               OR job.claim_expires_at <= ?
             )
           ORDER BY run.finished_at ASC, run.id ASC
           LIMIT ?`,
        )
        .all(input.now, input.limit) as Row[];

      const failCompleted = database.prepare(
        `UPDATE interaction_runs
         SET status = 'failed', error = ?, finished_at = ?
         WHERE id = ? AND status = 'completed'`,
      );
      for (const row of staleCompletedRows) {
        const result = failCompleted.run(
          "Interaction run completion could not be confirmed because its owning job did not complete under the same claim.",
          input.now,
          asString(row.id),
        );
        if (Number(result.changes) === 1) {
          captureFailed(asString(row.id));
        }
      }

      return reconciled;
    });
  }

  private async upsertInteractionRunMetrics(
    input: UpsertInteractionRunMetricsInput,
  ): Promise<InteractionRunMetricsRecord> {
    return upsertInteractionRunMetricsRow(this.getDb(), input);
  }

  private async upsertDiscussionMapping(
    input: UpsertDiscussionMappingInput,
  ): Promise<DiscussionMappingRecord> {
    return upsertDiscussionMappingRow(this.getDb(), input);
  }

  private async getModelProfilesByNames(
    names: string[],
  ): Promise<ModelProfileRecord[]> {
    return selectRowsByIds(
      this.getDb(),
      "model_profiles",
      "name",
      names,
      mapModelProfileRow,
    );
  }

  private async findModelProfileRecord(
    filters: ModelProfileFilters,
  ): Promise<ModelProfileRecord | null> {
    return findRow(
      this.getDb(),
      "model_profiles",
      filters,
      modelProfileFilterColumns,
      mapModelProfileRow,
    );
  }

  private async listModelProfileRecords(
    input: StoreListInput<ModelProfileFilters, ModelProfileOrderField>,
  ): Promise<ModelProfileRecord[]> {
    return listRows(
      this.getDb(),
      "model_profiles",
      input,
      modelProfileFilterColumns,
      modelProfileOrderColumns,
      mapModelProfileRow,
    );
  }

  private async upsertModelProfileRecord(
    entity: ModelProfileRecord,
  ): Promise<ModelProfileRecord> {
    return this.upsertModelProfile({
      name: entity.name,
      harness: entity.harness,
      harnessConfigJson: entity.harnessConfigJson,
      providerBaseUrl: entity.providerBaseUrl,
      providerType: entity.providerType,
      wireApi: entity.wireApi,
      authToken: entity.authToken,
      reviewModel: entity.reviewModel,
      textGenerationModel: entity.textGenerationModel,
      reviewReasoningEffort: entity.reviewReasoningEffort,
      textGenerationReasoningEffort: entity.textGenerationReasoningEffort,
      routingModel: entity.routingModel,
      routingReasoningEffort: entity.routingReasoningEffort,
      isDefault: entity.isDefault,
    });
  }

  private async replaceModelProfileRecord(
    entity: ModelProfileRecord,
  ): Promise<ModelProfileRecord> {
    if (!(await this.getModelProfileByName(entity.name))) {
      throw new Error(`Unknown model profile ${entity.name}`);
    }

    return this.upsertModelProfileRecord(entity);
  }

  private async patchModelProfileRecord(
    name: string,
    value: Partial<ModelProfileRecord>,
  ): Promise<ModelProfileRecord> {
    const existing = await this.getModelProfileByName(name);
    if (!existing) {
      throw new Error(`Unknown model profile ${name}`);
    }

    return this.upsertModelProfileRecord({
      ...existing,
      ...value,
      name: existing.name,
    });
  }

  private async deleteModelProfileRecord(name: string): Promise<void> {
    await this.deleteModelProfile(name);
  }

  private async deleteModelProfileRecords(names: string[]): Promise<void> {
    for (const name of names) {
      await this.deleteModelProfileRecord(name);
    }
  }

  private async getTenantRecordsByIds(ids: string[]): Promise<TenantRecord[]> {
    return selectRowsByIds(this.getDb(), "tenants", "id", ids, mapTenantRow);
  }

  private async getPlatformConnectionById(
    id: string,
  ): Promise<PlatformConnectionRecord | null> {
    const row = this.getDb()
      .prepare("SELECT * FROM platform_connections WHERE id = ?")
      .get(id) as Row | undefined;
    return row ? mapPlatformConnectionRow(row) : null;
  }

  private async upsertPlatformConnectionRecord(
    entity: PlatformConnectionRecord,
  ): Promise<void> {
    this.getDb()
      .prepare(
        `INSERT INTO platform_connections (
          id, name, platform, status, platform_connection_config_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          platform = excluded.platform,
          status = excluded.status,
          platform_connection_config_json = excluded.platform_connection_config_json,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        entity.id,
        entity.name,
        entity.platform,
        entity.status,
        entity.platformConnectionConfigJson,
        entity.createdAt,
        entity.updatedAt,
      );
  }

  private async replacePlatformConnectionRecord(
    entity: PlatformConnectionRecord,
  ): Promise<void> {
    if (!(await this.getPlatformConnectionById(entity.id))) {
      throw new Error(`Unknown platform connection ${entity.id}`);
    }
    await this.upsertPlatformConnectionRecord(entity);
  }

  private async patchPlatformConnectionRecord(
    id: string,
    value: Partial<PlatformConnectionRecord>,
  ): Promise<void> {
    const existing = await this.getPlatformConnectionById(id);
    if (!existing) {
      throw new Error(`Unknown platform connection ${id}`);
    }
    await this.upsertPlatformConnectionRecord({
      ...existing,
      ...value,
      id: existing.id,
      name: existing.name,
      platform: existing.platform,
    });
  }

  private async findTenantRecord(
    filters: TenantFilters,
  ): Promise<TenantRecord | null> {
    return findRow(
      this.getDb(),
      "tenants",
      filters,
      tenantFilterColumns,
      mapTenantRow,
    );
  }

  private async listTenantRecords(
    input: StoreListInput<TenantFilters, TenantOrderField>,
  ): Promise<TenantRecord[]> {
    return listRows(
      this.getDb(),
      "tenants",
      input,
      tenantFilterColumns,
      tenantOrderColumns,
      mapTenantRow,
    );
  }

  private async upsertTenantRecord(
    entity: TenantRecord,
  ): Promise<TenantRecord> {
    const database = this.getDb();

    if (entity.modelProfileName) {
      assertModelProfileExists(database, entity.modelProfileName);
    }

    database.prepare(buildTenantUpsertSql("id")).run(
      buildTenantUpsertParams({
        id: entity.id,
        key: entity.key,
        platform: entity.platform,
        platformConnectionId: entity.platformConnectionId,
        platformConfigJson: entity.platformConfigJson,
        modelProfileName: entity.modelProfileName,
        createdAt: entity.createdAt,
        updatedAt: entity.updatedAt,
      }),
    );

    return (await this.getTenantById(entity.id))!;
  }

  private async replaceTenantRecord(
    entity: TenantRecord,
  ): Promise<TenantRecord> {
    if (!(await this.getTenantById(entity.id))) {
      throw new Error(`Unknown tenant ${entity.id}`);
    }

    return this.upsertTenantRecord(entity);
  }

  private async patchTenantRecord(
    id: string,
    value: Partial<TenantRecord>,
  ): Promise<TenantRecord> {
    const existing = await this.getTenantById(id);
    if (!existing) {
      throw new Error(`Unknown tenant ${id}`);
    }

    return this.upsertTenantRecord({
      ...existing,
      ...value,
      id: existing.id,
      key: existing.key,
      platformConnectionId: existing.platformConnectionId,
    });
  }

  private async deleteTenantRecord(id: string): Promise<void> {
    this.getDb().prepare("DELETE FROM tenants WHERE id = ?").run(id);
  }

  private async deleteTenantRecords(ids: string[]): Promise<void> {
    deleteRowsByIds(this.getDb(), "tenants", "id", ids);
  }

  private async getInteractionJobRecordsByIds(
    ids: string[],
  ): Promise<InteractionJobRecord[]> {
    return selectRowsByIds(
      this.getDb(),
      "interaction_jobs",
      "id",
      ids,
      mapInteractionJobRow,
    );
  }

  private async findInteractionJobRecord(
    filters: InteractionJobFilters,
  ): Promise<InteractionJobRecord | null> {
    return findRow(
      this.getDb(),
      "interaction_jobs",
      filters,
      interactionJobFilterColumns,
      mapInteractionJobRow,
    );
  }

  private async listInteractionJobRecords(
    input: StoreListInput<InteractionJobFilters, InteractionJobOrderField>,
  ): Promise<InteractionJobRecord[]> {
    return listRows(
      this.getDb(),
      "interaction_jobs",
      input,
      interactionJobFilterColumns,
      interactionJobOrderColumns,
      mapInteractionJobRow,
    );
  }

  private upsertInteractionJobRecord(
    entity: InteractionJobRecord,
  ): InteractionJobRecord {
    const database = this.getDb();
    database
      .prepare(
        `
        INSERT INTO interaction_jobs (
          id,
          tenant_id,
          dedupe_key,
          code_review_id,
          comment_id,
          trigger_json,
          head_sha,
          status,
          payload_json,
          retry_count,
          last_error,
          enqueued_at,
          available_at,
          started_at,
          finished_at,
          claim_token,
          claimed_by,
          claim_expires_at,
          latest_interaction_run_id, batch_kind
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(dedupe_key) DO UPDATE SET
          dedupe_key = interaction_jobs.dedupe_key
      `,
      )
      .run(
        entity.id,
        entity.tenantId,
        entity.dedupeKey,
        entity.codeReviewId,
        entity.commentId,
        entity.triggerJson,
        entity.headSha,
        entity.status,
        entity.payloadJson,
        entity.retryCount,
        entity.lastError,
        entity.enqueuedAt,
        entity.availableAt,
        entity.startedAt,
        entity.finishedAt,
        entity.claimToken,
        entity.claimedBy,
        entity.claimExpiresAt,
        entity.latestInteractionRunId,
        entity.batchKind ?? null,
      );

    const row = database
      .prepare("SELECT * FROM interaction_jobs WHERE dedupe_key = ?")
      .get(entity.dedupeKey) as Row | undefined;
    if (!row) {
      throw new Error(`Failed to upsert interaction job ${entity.dedupeKey}`);
    }

    return mapInteractionJobRow(row);
  }

  private replaceInteractionJobRecord(
    entity: InteractionJobRecord,
  ): InteractionJobRecord {
    const database = this.getDb();
    const result = database
      .prepare(
        `
        UPDATE interaction_jobs
        SET tenant_id = ?, dedupe_key = ?, code_review_id = ?, comment_id = ?, trigger_json = ?, head_sha = ?,
            status = ?, payload_json = ?, retry_count = ?, last_error = ?, enqueued_at = ?, available_at = ?,
            started_at = ?, finished_at = ?, claim_token = ?, claimed_by = ?, claim_expires_at = ?,
            latest_interaction_run_id = ?, batch_kind = ?
        WHERE id = ?
      `,
      )
      .run(
        entity.tenantId,
        entity.dedupeKey,
        entity.codeReviewId,
        entity.commentId,
        entity.triggerJson,
        entity.headSha,
        entity.status,
        entity.payloadJson,
        entity.retryCount,
        entity.lastError,
        entity.enqueuedAt,
        entity.availableAt,
        entity.startedAt,
        entity.finishedAt,
        entity.claimToken,
        entity.claimedBy,
        entity.claimExpiresAt,
        entity.latestInteractionRunId,
        entity.batchKind ?? null,
        entity.id,
      );
    if (result.changes === 0) {
      throw new Error(`Unknown interaction job ${entity.id}`);
    }

    const row = database
      .prepare("SELECT * FROM interaction_jobs WHERE id = ?")
      .get(entity.id) as Row;
    return mapInteractionJobRow(row);
  }

  private patchInteractionJobRecord(
    id: string,
    value: Partial<InteractionJobRecord>,
  ): InteractionJobRecord {
    const row = this.getDb()
      .prepare("SELECT * FROM interaction_jobs WHERE id = ?")
      .get(id) as Row | undefined;
    if (!row) {
      throw new Error(`Unknown interaction job ${id}`);
    }
    const existing = mapInteractionJobRow(row);

    return this.replaceInteractionJobRecord({
      ...existing,
      ...value,
      id: existing.id,
    });
  }

  private deleteInteractionJobRecord(id: string): void {
    this.getDb().prepare("DELETE FROM interaction_jobs WHERE id = ?").run(id);
  }

  private deleteInteractionJobRecords(ids: string[]): void {
    deleteRowsByIds(this.getDb(), "interaction_jobs", "id", ids);
  }

  private async getCodeReviewSnapshotRecord(
    id: string,
  ): Promise<CodeReviewSnapshotRecord | null> {
    const row = this.getDb()
      .prepare("SELECT * FROM code_review_snapshots WHERE id = ?")
      .get(id) as Row | undefined;
    return row ? mapCodeReviewSnapshotRow(row) : null;
  }

  private async getCodeReviewSnapshotRecordsByIds(
    ids: string[],
  ): Promise<CodeReviewSnapshotRecord[]> {
    return selectRowsByIds(
      this.getDb(),
      "code_review_snapshots",
      "id",
      ids,
      mapCodeReviewSnapshotRow,
    );
  }

  private async findCodeReviewSnapshotRecord(
    filters: CodeReviewSnapshotFilters,
  ): Promise<CodeReviewSnapshotRecord | null> {
    return findRow(
      this.getDb(),
      "code_review_snapshots",
      filters,
      codeReviewSnapshotFilterColumns,
      mapCodeReviewSnapshotRow,
    );
  }

  private async listCodeReviewSnapshotRecords(
    input: StoreListInput<
      CodeReviewSnapshotFilters,
      CodeReviewSnapshotOrderField
    >,
  ): Promise<CodeReviewSnapshotRecord[]> {
    return listRows(
      this.getDb(),
      "code_review_snapshots",
      input,
      codeReviewSnapshotFilterColumns,
      codeReviewSnapshotOrderColumns,
      mapCodeReviewSnapshotRow,
    );
  }

  private async upsertCodeReviewSnapshotRecord(
    entity: CodeReviewSnapshotRecord,
  ): Promise<CodeReviewSnapshotRecord> {
    this.getDb()
      .prepare(
        `
        INSERT INTO code_review_snapshots (
          id,
          interaction_job_id,
          tenant_id,
          code_review_id,
          head_sha,
          code_review_json,
          versions_json,
          changes_json,
          comments_json,
          discussions_json,
          instructions_json,
          project_memory_json,
          workspace_strategy,
          created_at,
          interaction_run_id
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          interaction_job_id = excluded.interaction_job_id,
          tenant_id = excluded.tenant_id,
          code_review_id = excluded.code_review_id,
          head_sha = excluded.head_sha,
          code_review_json = excluded.code_review_json,
          versions_json = excluded.versions_json,
          changes_json = excluded.changes_json,
          comments_json = excluded.comments_json,
          discussions_json = excluded.discussions_json,
          instructions_json = excluded.instructions_json,
          project_memory_json = excluded.project_memory_json,
          workspace_strategy = excluded.workspace_strategy,
          created_at = excluded.created_at,
          interaction_run_id = excluded.interaction_run_id
      `,
      )
      .run(
        entity.id,
        entity.interactionJobId,
        entity.tenantId,
        entity.codeReviewId,
        entity.headSha,
        entity.codeReviewJson,
        entity.versionsJson,
        entity.changesJson,
        entity.commentsJson,
        entity.discussionsJson,
        entity.instructionsJson,
        entity.projectMemoryJson,
        entity.workspaceStrategy,
        entity.createdAt,
        entity.interactionRunId,
      );

    return (await this.getCodeReviewSnapshotRecord(entity.id))!;
  }

  private async replaceCodeReviewSnapshotRecord(
    entity: CodeReviewSnapshotRecord,
  ): Promise<CodeReviewSnapshotRecord> {
    if (!(await this.getCodeReviewSnapshotRecord(entity.id))) {
      throw new Error(`Unknown code review snapshot ${entity.id}`);
    }

    return this.upsertCodeReviewSnapshotRecord(entity);
  }

  private async patchCodeReviewSnapshotRecord(
    id: string,
    value: Partial<CodeReviewSnapshotRecord>,
  ): Promise<CodeReviewSnapshotRecord> {
    const existing = await this.getCodeReviewSnapshotRecord(id);
    if (!existing) {
      throw new Error(`Unknown code review snapshot ${id}`);
    }

    return this.replaceCodeReviewSnapshotRecord({
      ...existing,
      ...value,
      id: existing.id,
    });
  }

  private async deleteCodeReviewSnapshotRecord(id: string): Promise<void> {
    this.getDb()
      .prepare("DELETE FROM code_review_snapshots WHERE id = ?")
      .run(id);
  }

  private async deleteCodeReviewSnapshotRecords(ids: string[]): Promise<void> {
    deleteRowsByIds(this.getDb(), "code_review_snapshots", "id", ids);
  }

  private async getInteractionRunRecord(
    id: string,
  ): Promise<InteractionRunRecord | null> {
    const row = this.getDb()
      .prepare("SELECT * FROM interaction_runs WHERE id = ?")
      .get(id) as Row | undefined;
    return row ? mapInteractionRunRow(row) : null;
  }

  private async getInteractionRunRecordsByIds(
    ids: string[],
  ): Promise<InteractionRunRecord[]> {
    return selectRowsByIds(
      this.getDb(),
      "interaction_runs",
      "id",
      ids,
      mapInteractionRunRow,
    );
  }

  private async findInteractionRunRecord(
    filters: InteractionRunFilters,
  ): Promise<InteractionRunRecord | null> {
    return findRow(
      this.getDb(),
      "interaction_runs",
      filters,
      interactionRunFilterColumns,
      mapInteractionRunRow,
    );
  }

  private async listInteractionRunRecords(
    input: StoreListInput<InteractionRunFilters, InteractionRunOrderField>,
  ): Promise<InteractionRunRecord[]> {
    return listRows(
      this.getDb(),
      "interaction_runs",
      input,
      interactionRunFilterColumns,
      interactionRunOrderColumns,
      mapInteractionRunRow,
    );
  }

  private async upsertInteractionRunRecord(
    entity: InteractionRunRecord,
  ): Promise<InteractionRunRecord> {
    this.getDb()
      .prepare(
        `
        INSERT INTO interaction_runs (
          id,
          interaction_job_id,
          tenant_id,
          provider,
          model,
          model_profile_name,
          provider_base_url,
          provider_type,
          text_generation_model,
          status,
          result_json,
          error,
          started_at,
          finished_at,
          interaction_job_claim_token,
          review_reasoning_effort,
          text_generation_reasoning_effort, replies_json
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          interaction_job_id = excluded.interaction_job_id,
          tenant_id = excluded.tenant_id,
          provider = excluded.provider,
          model = excluded.model,
          model_profile_name = excluded.model_profile_name,
          provider_base_url = excluded.provider_base_url,
          provider_type = excluded.provider_type,
          text_generation_model = excluded.text_generation_model,
          status = excluded.status,
          result_json = excluded.result_json,
          error = excluded.error,
          started_at = excluded.started_at,
          finished_at = excluded.finished_at,
          interaction_job_claim_token = excluded.interaction_job_claim_token,
          review_reasoning_effort = excluded.review_reasoning_effort,
          text_generation_reasoning_effort = excluded.text_generation_reasoning_effort, replies_json = excluded.replies_json
      `,
      )
      .run(
        entity.id,
        entity.interactionJobId,
        entity.tenantId,
        entity.provider,
        entity.model,
        entity.modelProfileName,
        entity.providerBaseUrl,
        entity.providerType,
        entity.textGenerationModel,
        entity.status,
        entity.resultJson,
        entity.error,
        entity.startedAt,
        entity.finishedAt,
        entity.interactionJobClaimToken,
        entity.reviewReasoningEffort,
        entity.textGenerationReasoningEffort,
        entity.repliesJson ?? null,
      );

    return (await this.getInteractionRunRecord(entity.id))!;
  }

  private async replaceInteractionRunRecord(
    entity: InteractionRunRecord,
  ): Promise<InteractionRunRecord> {
    if (!(await this.getInteractionRunRecord(entity.id))) {
      throw new Error(`Unknown interaction run ${entity.id}`);
    }

    return this.upsertInteractionRunRecord(entity);
  }

  private async patchInteractionRunRecord(
    id: string,
    value: Partial<InteractionRunRecord>,
  ): Promise<InteractionRunRecord> {
    const existing = await this.getInteractionRunRecord(id);
    if (!existing) {
      throw new Error(`Unknown interaction run ${id}`);
    }

    return this.replaceInteractionRunRecord({
      ...existing,
      ...value,
      id: existing.id,
    });
  }

  private async deleteInteractionRunRecord(id: string): Promise<void> {
    this.getDb().prepare("DELETE FROM interaction_runs WHERE id = ?").run(id);
  }

  private async deleteInteractionRunRecords(ids: string[]): Promise<void> {
    deleteRowsByIds(this.getDb(), "interaction_runs", "id", ids);
  }

  private async getInteractionRunMetricsRecord(
    id: string,
  ): Promise<InteractionRunMetricsRecord | null> {
    const row = this.getDb()
      .prepare("SELECT * FROM interaction_run_metrics WHERE id = ?")
      .get(id) as Row | undefined;
    return row ? mapInteractionRunMetricsRow(row) : null;
  }

  private async getInteractionRunMetricsRecordsByIds(
    ids: string[],
  ): Promise<InteractionRunMetricsRecord[]> {
    return selectRowsByIds(
      this.getDb(),
      "interaction_run_metrics",
      "id",
      ids,
      mapInteractionRunMetricsRow,
    );
  }

  private async findInteractionRunMetricsRecord(
    filters: InteractionRunMetricsFilters,
  ): Promise<InteractionRunMetricsRecord | null> {
    return findRow(
      this.getDb(),
      "interaction_run_metrics",
      filters,
      interactionRunMetricsFilterColumns,
      mapInteractionRunMetricsRow,
    );
  }

  private async listInteractionRunMetricsRecords(
    input: StoreListInput<
      InteractionRunMetricsFilters,
      InteractionRunMetricsOrderField
    >,
  ): Promise<InteractionRunMetricsRecord[]> {
    return listRows(
      this.getDb(),
      "interaction_run_metrics",
      input,
      interactionRunMetricsFilterColumns,
      interactionRunMetricsOrderColumns,
      mapInteractionRunMetricsRow,
    );
  }

  private async upsertInteractionRunMetricsRecord(
    entity: InteractionRunMetricsRecord,
  ): Promise<InteractionRunMetricsRecord> {
    return this.upsertInteractionRunMetrics({
      interactionRunId: entity.interactionRunId,
      harness: entity.harness,
      harnessSessionKey: entity.harnessSessionKey,
      sessionType: entity.sessionType,
      triggerKind: entity.triggerKind,
      promptMode: entity.promptMode,
      promptChars: entity.promptChars,
      promptContextChangedFiles: entity.promptContextChangedFiles,
      promptContextPriorDiscussions: entity.promptContextPriorDiscussions,
      promptContextComments: entity.promptContextComments,
      assistantTurns: entity.assistantTurns,
      assistantCalls: entity.assistantCalls,
      toolExecutions: entity.toolExecutions,
      viewToolCalls: entity.viewToolCalls,
      globToolCalls: entity.globToolCalls,
      inputTokens: entity.inputTokens,
      outputTokens: entity.outputTokens,
      cacheReadTokens: entity.cacheReadTokens,
      cacheWriteTokens: entity.cacheWriteTokens,
      reasoningTokens: entity.reasoningTokens,
      apiDurationMs: entity.apiDurationMs,
      usageUnit: entity.usageUnit,
      usageAmount: entity.usageAmount,
      usageByModelJson: entity.usageByModelJson,
      repeatedViewReads: entity.repeatedViewReads,
      repeatedViewPathsJson: entity.repeatedViewPathsJson,
    });
  }

  private async replaceInteractionRunMetricsRecord(
    entity: InteractionRunMetricsRecord,
  ): Promise<InteractionRunMetricsRecord> {
    if (!(await this.getInteractionRunMetricsRecord(entity.id))) {
      throw new Error(`Unknown interaction run metrics ${entity.id}`);
    }

    return this.upsertInteractionRunMetricsRecord(entity);
  }

  private async patchInteractionRunMetricsRecord(
    id: string,
    value: Partial<InteractionRunMetricsRecord>,
  ): Promise<InteractionRunMetricsRecord> {
    const existing = await this.getInteractionRunMetricsRecord(id);
    if (!existing) {
      throw new Error(`Unknown interaction run metrics ${id}`);
    }

    return this.upsertInteractionRunMetricsRecord({
      ...existing,
      ...value,
      id: existing.id,
    });
  }

  private async deleteInteractionRunMetricsRecord(id: string): Promise<void> {
    this.getDb()
      .prepare("DELETE FROM interaction_run_metrics WHERE id = ?")
      .run(id);
  }

  private async deleteInteractionRunMetricsRecords(
    ids: string[],
  ): Promise<void> {
    deleteRowsByIds(this.getDb(), "interaction_run_metrics", "id", ids);
  }

  private async getReviewFindingRecord(
    id: string,
  ): Promise<ReviewFindingRecord | null> {
    const row = this.getDb()
      .prepare("SELECT * FROM review_findings WHERE id = ?")
      .get(id) as Row | undefined;
    return row ? mapReviewFindingRow(row) : null;
  }

  private async getReviewFindingRecordsByIds(
    ids: string[],
  ): Promise<ReviewFindingRecord[]> {
    return selectRowsByIds(
      this.getDb(),
      "review_findings",
      "id",
      ids,
      mapReviewFindingRow,
    );
  }

  private async findReviewFindingRecord(
    filters: ReviewFindingFilters,
  ): Promise<ReviewFindingRecord | null> {
    return findRow(
      this.getDb(),
      "review_findings",
      filters,
      reviewFindingFilterColumns,
      mapReviewFindingRow,
    );
  }

  private async listReviewFindingRecords(
    input: StoreListInput<ReviewFindingFilters, ReviewFindingOrderField>,
  ): Promise<ReviewFindingRecord[]> {
    return listRows(
      this.getDb(),
      "review_findings",
      input,
      reviewFindingFilterColumns,
      reviewFindingOrderColumns,
      mapReviewFindingRow,
    );
  }

  private async upsertReviewFindingRecord(
    entity: ReviewFindingRecord,
  ): Promise<ReviewFindingRecord> {
    this.getDb()
      .prepare(
        `
        INSERT INTO review_findings (
          id,
          interaction_run_id,
          identity_key,
          severity,
          category,
          title,
          body,
          anchor_json,
          suggestion_json,
          status,
          created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          interaction_run_id = excluded.interaction_run_id,
          identity_key = excluded.identity_key,
          severity = excluded.severity,
          category = excluded.category,
          title = excluded.title,
          body = excluded.body,
          anchor_json = excluded.anchor_json,
          suggestion_json = excluded.suggestion_json,
          status = excluded.status,
          created_at = excluded.created_at
      `,
      )
      .run(
        entity.id,
        entity.interactionRunId,
        entity.identityKey,
        entity.severity,
        entity.category,
        entity.title,
        entity.body,
        entity.anchorJson,
        entity.suggestionJson,
        entity.status,
        entity.createdAt,
      );

    return (await this.getReviewFindingRecord(entity.id))!;
  }

  private async replaceReviewFindingRecord(
    entity: ReviewFindingRecord,
  ): Promise<ReviewFindingRecord> {
    if (!(await this.getReviewFindingRecord(entity.id))) {
      throw new Error(`Unknown review finding ${entity.id}`);
    }

    return this.upsertReviewFindingRecord(entity);
  }

  private async patchReviewFindingRecord(
    id: string,
    value: Partial<ReviewFindingRecord>,
  ): Promise<ReviewFindingRecord> {
    const existing = await this.getReviewFindingRecord(id);
    if (!existing) {
      throw new Error(`Unknown review finding ${id}`);
    }

    return this.replaceReviewFindingRecord({
      ...existing,
      ...value,
      id: existing.id,
    });
  }

  private async deleteReviewFindingRecord(id: string): Promise<void> {
    this.getDb().prepare("DELETE FROM review_findings WHERE id = ?").run(id);
  }

  private async deleteReviewFindingRecords(ids: string[]): Promise<void> {
    deleteRowsByIds(this.getDb(), "review_findings", "id", ids);
  }

  private async getProjectMemoryRecord(
    id: string,
  ): Promise<ProjectMemoryRecord | null> {
    const row = this.getDb()
      .prepare("SELECT * FROM project_memories WHERE id = ?")
      .get(id) as Row | undefined;
    return row ? mapProjectMemoryRow(row) : null;
  }

  private async upsertProjectMemoryRecord(
    entity: ProjectMemoryRecord,
  ): Promise<ProjectMemoryRecord> {
    this.getDb()
      .prepare(
        `
        INSERT INTO project_memories (
          id,
          tenant_id,
          entries_json,
          created_at,
          updated_at
        )
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          tenant_id = excluded.tenant_id,
          entries_json = excluded.entries_json,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `,
      )
      .run(
        entity.id,
        entity.tenantId,
        entity.entriesJson,
        entity.createdAt,
        entity.updatedAt,
      );

    return (await this.getProjectMemoryRecord(entity.id))!;
  }

  private async replaceProjectMemoryRecord(
    entity: ProjectMemoryRecord,
  ): Promise<ProjectMemoryRecord> {
    if (!(await this.getProjectMemoryRecord(entity.id))) {
      throw new Error(`Unknown project memory ${entity.id}`);
    }

    return this.upsertProjectMemoryRecord(entity);
  }

  private async patchProjectMemoryRecord(
    id: string,
    value: Partial<ProjectMemoryRecord>,
  ): Promise<ProjectMemoryRecord> {
    const existing = await this.getProjectMemoryRecord(id);
    if (!existing) {
      throw new Error(`Unknown project memory ${id}`);
    }

    return this.replaceProjectMemoryRecord({
      ...existing,
      ...value,
      id: existing.id,
    });
  }

  private async getDiscussionMappingRecord(
    id: string,
  ): Promise<DiscussionMappingRecord | null> {
    const row = this.getDb()
      .prepare("SELECT * FROM discussion_mappings WHERE id = ?")
      .get(id) as Row | undefined;
    return row ? mapDiscussionMappingRow(row) : null;
  }

  private async getDiscussionMappingRecordsByIds(
    ids: string[],
  ): Promise<DiscussionMappingRecord[]> {
    return selectRowsByIds(
      this.getDb(),
      "discussion_mappings",
      "id",
      ids,
      mapDiscussionMappingRow,
    );
  }

  private async findDiscussionMappingRecord(
    filters: DiscussionMappingFilters,
  ): Promise<DiscussionMappingRecord | null> {
    return findRow(
      this.getDb(),
      "discussion_mappings",
      filters,
      discussionMappingFilterColumns,
      mapDiscussionMappingRow,
    );
  }

  private async listDiscussionMappingRecords(
    input: StoreListInput<
      DiscussionMappingFilters,
      DiscussionMappingOrderField
    >,
  ): Promise<DiscussionMappingRecord[]> {
    return listRows(
      this.getDb(),
      "discussion_mappings",
      input,
      discussionMappingFilterColumns,
      discussionMappingOrderColumns,
      mapDiscussionMappingRow,
    );
  }

  private async upsertDiscussionMappingRecord(
    entity: DiscussionMappingRecord,
  ): Promise<DiscussionMappingRecord> {
    return this.upsertDiscussionMapping({
      id: entity.id,
      tenantId: entity.tenantId,
      codeReviewId: entity.codeReviewId,
      identityKey: entity.identityKey,
      findingFingerprint: entity.findingFingerprint,
      title: entity.title,
      severity: entity.severity,
      category: entity.category,
      body: entity.body,
      platformDiscussionId: entity.platformDiscussionId,
      platformCommentId: entity.platformCommentId,
      anchorJson: entity.anchorJson,
      positionJson: entity.positionJson,
      botDiscussion: entity.botDiscussion,
      botComment: entity.botComment,
      commentAuthorId: entity.commentAuthorId,
      commentAuthorUsername: entity.commentAuthorUsername,
      status: entity.status,
      lastInteractionRunId: entity.lastInteractionRunId,
    });
  }

  private async replaceDiscussionMappingRecord(
    entity: DiscussionMappingRecord,
  ): Promise<DiscussionMappingRecord> {
    if (!(await this.getDiscussionMappingRecord(entity.id))) {
      throw new Error(`Unknown discussion mapping ${entity.id}`);
    }

    return this.upsertDiscussionMappingRecord(entity);
  }

  private async patchDiscussionMappingRecord(
    id: string,
    value: Partial<DiscussionMappingRecord>,
  ): Promise<DiscussionMappingRecord> {
    const existing = await this.getDiscussionMappingRecord(id);
    if (!existing) {
      throw new Error(`Unknown discussion mapping ${id}`);
    }

    return this.upsertDiscussionMappingRecord({
      ...existing,
      ...value,
      id: existing.id,
    });
  }

  private async deleteDiscussionMappingRecord(id: string): Promise<void> {
    this.getDb()
      .prepare("DELETE FROM discussion_mappings WHERE id = ?")
      .run(id);
  }

  private async deleteDiscussionMappingRecords(ids: string[]): Promise<void> {
    deleteRowsByIds(this.getDb(), "discussion_mappings", "id", ids);
  }

  private getDb(): DatabaseSync {
    if (!this.db) {
      throw new Error("SQLite storage is not initialized");
    }

    return this.db;
  }
}

const modelProfileFilterColumns: Record<keyof ModelProfileFilters, string> = {
  name: "name",
  isDefault: "is_default",
  createdAt: "created_at",
  updatedAt: "updated_at",
};

const modelProfileOrderColumns: Record<ModelProfileOrderField, string> = {
  name: "name",
  isDefault: "is_default",
  createdAt: "created_at",
  updatedAt: "updated_at",
};

const tenantFilterColumns: Record<keyof TenantFilters, string> = {
  id: "id",
  key: "tenant_key",
  platform: "platform",
  platformConnectionId: "platform_connection_id",
  modelProfileName: "model_profile_name",
  createdAt: "created_at",
  updatedAt: "updated_at",
};

const platformConnectionFilterColumns: Record<
  keyof PlatformConnectionFilters,
  string
> = {
  id: "id",
  name: "name",
  platform: "platform",
  status: "status",
  createdAt: "created_at",
  updatedAt: "updated_at",
};

const platformConnectionOrderColumns: Record<
  PlatformConnectionOrderField,
  string
> = platformConnectionFilterColumns;

const tenantOrderColumns: Record<TenantOrderField, string> = {
  id: "id",
  key: "tenant_key",
  platform: "platform",
  platformConnectionId: "platform_connection_id",
  modelProfileName: "model_profile_name",
  createdAt: "created_at",
  updatedAt: "updated_at",
};

const projectMemoryFilterColumns: Record<keyof ProjectMemoryFilters, string> = {
  id: "id",
  tenantId: "tenant_id",
  createdAt: "created_at",
  updatedAt: "updated_at",
};

const projectMemoryOrderColumns: Record<ProjectMemoryOrderField, string> =
  projectMemoryFilterColumns;

const interactionJobFilterColumns: Record<keyof InteractionJobFilters, string> =
  {
    id: "id",
    tenantId: "tenant_id",
    dedupeKey: "dedupe_key",
    codeReviewId: "code_review_id",
    status: "status",
    enqueuedAt: "enqueued_at",
    startedAt: "started_at",
    finishedAt: "finished_at",
  };

const interactionJobOrderColumns: Record<InteractionJobOrderField, string> = {
  tenantId: "tenant_id",
  dedupeKey: "dedupe_key",
  codeReviewId: "code_review_id",
  status: "status",
  enqueuedAt: "enqueued_at",
  startedAt: "started_at",
  finishedAt: "finished_at",
  id: "id",
};

const codeReviewSnapshotFilterColumns: Record<
  keyof CodeReviewSnapshotFilters,
  string
> = {
  id: "id",
  interactionJobId: "interaction_job_id",
  tenantId: "tenant_id",
  codeReviewId: "code_review_id",
  createdAt: "created_at",
};

const codeReviewSnapshotOrderColumns: Record<
  CodeReviewSnapshotOrderField,
  string
> = {
  interactionJobId: "interaction_job_id",
  tenantId: "tenant_id",
  codeReviewId: "code_review_id",
  createdAt: "created_at",
  id: "id",
};

const interactionRunFilterColumns: Record<keyof InteractionRunFilters, string> =
  {
    id: "id",
    interactionJobId: "interaction_job_id",
    tenantId: "tenant_id",
    status: "status",
    resultJson: "result_json",
    startedAt: "started_at",
    finishedAt: "finished_at",
  };

const interactionRunOrderColumns: Record<InteractionRunOrderField, string> = {
  interactionJobId: "interaction_job_id",
  tenantId: "tenant_id",
  status: "status",
  resultJson: "result_json",
  startedAt: "started_at",
  finishedAt: "finished_at",
  id: "id",
};

const interactionRunMetricsFilterColumns: Record<
  keyof InteractionRunMetricsFilters,
  string
> = {
  id: "id",
  interactionRunId: "interaction_run_id",
  harness: "harness",
  harnessSessionKey: "harness_session_key",
  sessionType: "session_type",
  usageUnit: "usage_unit",
  createdAt: "created_at",
  updatedAt: "updated_at",
};

const interactionRunMetricsOrderColumns: Record<
  InteractionRunMetricsOrderField,
  string
> = {
  interactionRunId: "interaction_run_id",
  harness: "harness",
  harnessSessionKey: "harness_session_key",
  sessionType: "session_type",
  usageUnit: "usage_unit",
  createdAt: "created_at",
  updatedAt: "updated_at",
  id: "id",
};

const reviewFindingFilterColumns: Record<keyof ReviewFindingFilters, string> = {
  id: "id",
  interactionRunId: "interaction_run_id",
  identityKey: "identity_key",
  status: "status",
  createdAt: "created_at",
};

const reviewFindingOrderColumns: Record<ReviewFindingOrderField, string> = {
  interactionRunId: "interaction_run_id",
  identityKey: "identity_key",
  status: "status",
  createdAt: "created_at",
  id: "id",
};

const discussionMappingFilterColumns: Record<
  keyof DiscussionMappingFilters,
  string
> = {
  id: "id",
  tenantId: "tenant_id",
  codeReviewId: "code_review_id",
  platformDiscussionId: "platform_discussion_id",
  identityKey: "identity_key",
  status: "status",
  updatedAt: "updated_at",
  createdAt: "created_at",
};

const discussionMappingOrderColumns: Record<
  DiscussionMappingOrderField,
  string
> = {
  tenantId: "tenant_id",
  codeReviewId: "code_review_id",
  platformDiscussionId: "platform_discussion_id",
  identityKey: "identity_key",
  status: "status",
  updatedAt: "updated_at",
  createdAt: "created_at",
  id: "id",
};

function selectRowsByIds<TEntity>(
  database: DatabaseSync,
  tableName: string,
  idColumn: string,
  ids: string[],
  mapRow: (row: Row) => TEntity,
): TEntity[] {
  if (ids.length === 0) {
    return [];
  }

  const rows = database
    .prepare(
      `SELECT * FROM ${tableName} WHERE ${idColumn} IN (${buildSqlPlaceholders(ids.length)})`,
    )
    .all(...ids) as Row[];
  const byId = new Map(
    rows.map((row) => [asString(row[idColumn]), mapRow(row)]),
  );
  return ids.flatMap((id) => {
    const entity = byId.get(id);
    return entity ? [entity] : [];
  });
}

function deleteRowsByIds(
  database: DatabaseSync,
  tableName: string,
  idColumn: string,
  ids: string[],
): void {
  if (ids.length === 0) {
    return;
  }

  database
    .prepare(
      `DELETE FROM ${tableName} WHERE ${idColumn} IN (${buildSqlPlaceholders(ids.length)})`,
    )
    .run(...ids);
}

function findRow<TEntity, TFilters extends object>(
  database: DatabaseSync,
  tableName: string,
  filters: TFilters,
  filterColumns: Record<keyof TFilters, string>,
  mapRow: (row: Row) => TEntity,
): TEntity | null {
  const rows = listRows(
    database,
    tableName,
    { filters, page: 1, pageSize: 1 },
    filterColumns,
    {} as Record<never, string>,
    mapRow,
  );
  return rows[0] ?? null;
}

function listRows<TEntity, TFilters extends object, TOrder extends string>(
  database: DatabaseSync,
  tableName: string,
  input: StoreListInput<TFilters, TOrder>,
  filterColumns: Record<keyof TFilters, string>,
  orderColumns: Record<TOrder, string>,
  mapRow: (row: Row) => TEntity,
): TEntity[] {
  const { clause, params } = buildWhereClause(input.filters, filterColumns);
  const orderClause = buildOrderClause<TFilters, TOrder>(input, orderColumns);
  const limit = Math.max(1, input.pageSize);
  const offset = Math.max(0, (input.page - 1) * input.pageSize);
  const rows = database
    .prepare(
      `SELECT * FROM ${tableName}${clause}${orderClause} LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as Row[];
  return rows.map(mapRow);
}

function buildOrderClause<TFilters extends object, TOrder extends string>(
  input: StoreListInput<TFilters, TOrder>,
  orderColumns: Record<TOrder, string>,
) {
  if (!input.order?.length) {
    return "";
  }

  const orderFields = input.order
    .map(
      (entry) =>
        `${orderColumns[entry.field]} ${entry.direction.toUpperCase()}`,
    )
    .join(", ");

  return ` ORDER BY ${orderFields}`;
}

function buildWhereClause<TFilters extends object>(
  filters: TFilters | undefined,
  filterColumns: Record<keyof TFilters, string>,
): { clause: string; params: SqlValue[] } {
  if (!filters) {
    return { clause: "", params: [] };
  }

  const clauses: string[] = [];
  const params: SqlValue[] = [];

  for (const [field, filter] of Object.entries(filters) as Array<
    [keyof TFilters, StoreValueFilter<unknown> | undefined]
  >) {
    if (!filter) {
      continue;
    }

    const column = filterColumns[field];

    for (const [operator, handler] of Object.entries(WHERE_OPERATORS)) {
      if (
        operator in filter &&
        filter[operator as keyof StoreValueFilter<unknown>] !== undefined
      ) {
        const { clause, params: operatorParams } = handler(filter, column);
        if (clause) {
          clauses.push(clause);
        }
        if (operatorParams) {
          params.push(...operatorParams);
        }
      }
    }
  }

  return {
    clause: clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}

function buildTenantUpsertSql(conflictTarget: "id" | "tenant_key"): string {
  const columns = [
    "id",
    "tenant_key",
    "platform",
    "platform_connection_id",
    "platform_config_json",
    "model_profile_name",
    "created_at",
    "updated_at",
  ];
  const updates = [
    "tenant_key = excluded.tenant_key",
    "platform = excluded.platform",
    "platform_connection_id = excluded.platform_connection_id",
    "platform_config_json = excluded.platform_config_json",
    "model_profile_name = excluded.model_profile_name",
    "created_at = excluded.created_at",
    "updated_at = excluded.updated_at",
  ];

  return `
    INSERT INTO tenants (
      ${columns.join(",\n      ")}
    )
    VALUES (
      ${columns.map((column) => `:${toNamedParameter(column)}`).join(",\n      ")}
    )
    ON CONFLICT(${conflictTarget}) DO UPDATE SET
      ${updates.join(",\n      ")}
  `;
}

function buildTenantUpsertParams(
  entity: Pick<
    TenantRecord,
    | "id"
    | "key"
    | "platform"
    | "platformConnectionId"
    | "platformConfigJson"
    | "modelProfileName"
    | "createdAt"
    | "updatedAt"
  >,
): Record<string, SqlValue> {
  return {
    id: entity.id,
    tenantKey: entity.key,
    platform: entity.platform,
    platformConnectionId: entity.platformConnectionId,
    platformConfigJson: entity.platformConfigJson,
    modelProfileName: entity.modelProfileName,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}

function toNamedParameter(column: string): string {
  return column.replace(/_([a-z])/g, (_, character: string) =>
    character.toUpperCase(),
  );
}

function mapModelProfileRow(row: Row): ModelProfileRecord {
  return {
    name: asString(row.name),
    harness: asNullableString(row.harness),
    harnessConfigJson: asNullableString(row.harness_config_json),
    providerBaseUrl: asNullableString(row.provider_base_url),
    providerType: asNullableProviderType(row.provider_type),
    wireApi: asNullableWireApi(row.wire_api),
    authToken: asNullableString(row.auth_token),
    reviewModel: asNullableString(row.review_model),
    textGenerationModel: asNullableString(row.text_generation_model),
    reviewReasoningEffort: asNullableReasoningEffort(
      row.review_reasoning_effort,
    ),
    textGenerationReasoningEffort: asNullableReasoningEffort(
      row.text_generation_reasoning_effort,
    ),
    routingModel: asNullableString(row.routing_model),
    routingReasoningEffort: asNullableReasoningEffort(
      row.routing_reasoning_effort,
    ),
    isDefault: asBoolean(row.is_default),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapTenantRow(row: Row): TenantRecord {
  return {
    id: asString(row.id),
    key: asString(row.tenant_key),
    platform: asString(row.platform),
    platformConnectionId: asString(row.platform_connection_id),
    platformConfigJson: asString(row.platform_config_json),
    modelProfileName: asNullableString(row.model_profile_name),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapPlatformConnectionRow(row: Row): PlatformConnectionRecord {
  return {
    id: asString(row.id),
    name: asString(row.name),
    platform: asString(row.platform),
    status: asString(row.status) as PlatformConnectionRecord["status"],
    platformConnectionConfigJson: asString(row.platform_connection_config_json),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapProjectMemoryRow(row: Row): ProjectMemoryRecord {
  return {
    id: asString(row.id),
    tenantId: asString(row.tenant_id),
    entriesJson: asString(row.entries_json),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapInteractionJobRow(row: Row): InteractionJobRecord {
  return {
    id: asString(row.id),
    tenantId: asString(row.tenant_id),
    dedupeKey: asString(row.dedupe_key),
    codeReviewId: asNumber(row.code_review_id),
    commentId: asNullableNumber(row.comment_id),
    triggerJson: asString(row.trigger_json),
    headSha: asString(row.head_sha),
    status: asString(row.status) as InteractionJobRecord["status"],
    payloadJson: asString(row.payload_json),
    retryCount: asNumber(row.retry_count),
    lastError: asNullableString(row.last_error),
    enqueuedAt: asString(row.enqueued_at),
    availableAt: asString(row.available_at),
    startedAt: asNullableString(row.started_at),
    finishedAt: asNullableString(row.finished_at),
    claimToken: asNullableString(row.claim_token),
    claimedBy: asNullableString(row.claimed_by),
    claimExpiresAt: asNullableString(row.claim_expires_at),
    latestInteractionRunId: asNullableString(row.latest_interaction_run_id),
    batchKind: asNullableString(
      row.batch_kind,
    ) as InteractionJobRecord["batchKind"],
  };
}

function mapDiscussionMappingRow(row: Row): DiscussionMappingRecord {
  return {
    id: asString(row.id),
    tenantId: asString(row.tenant_id),
    codeReviewId: asNumber(row.code_review_id),
    identityKey: asString(row.identity_key),
    findingFingerprint: asString(row.finding_fingerprint),
    title: asString(row.title),
    severity: asString(row.severity),
    category: asString(row.category),
    body: asString(row.body),
    platformDiscussionId: asString(row.platform_discussion_id),
    platformCommentId: asNumber(row.platform_comment_id),
    anchorJson: asNullableString(row.anchor_json),
    positionJson: asNullableString(row.position_json),
    botDiscussion: asBoolean(row.bot_discussion),
    botComment: asBoolean(row.bot_comment),
    commentAuthorId: asNullableNumber(row.comment_author_id),
    commentAuthorUsername: asNullableString(row.comment_author_username),
    status: asString(row.status) as DiscussionMappingRecord["status"],
    lastInteractionRunId: asNullableString(row.last_interaction_run_id),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapCodeReviewSnapshotRow(row: Row): CodeReviewSnapshotRecord {
  return {
    id: asString(row.id),
    interactionJobId: asString(row.interaction_job_id),
    tenantId: asString(row.tenant_id),
    codeReviewId: asNumber(row.code_review_id),
    headSha: asString(row.head_sha),
    codeReviewJson: asString(row.code_review_json),
    versionsJson: asString(row.versions_json),
    changesJson: asString(row.changes_json),
    commentsJson: asString(row.comments_json),
    discussionsJson: asString(row.discussions_json),
    instructionsJson: asString(row.instructions_json),
    projectMemoryJson: asNullableString(row.project_memory_json),
    workspaceStrategy: asString(row.workspace_strategy),
    createdAt: asString(row.created_at),
    interactionRunId: asNullableString(row.interaction_run_id),
  };
}

function mapInteractionRunMetricsRow(row: Row): InteractionRunMetricsRecord {
  return {
    id: asString(row.id),
    interactionRunId: asString(row.interaction_run_id),
    harness: asString(row.harness),
    harnessSessionKey: asString(row.harness_session_key),
    sessionType: asString(row.session_type),
    triggerKind: asNullableString(row.trigger_kind),
    promptMode: asNullableString(row.prompt_mode),
    promptChars: asNumber(row.prompt_chars),
    promptContextChangedFiles: asNumber(row.prompt_context_changed_files),
    promptContextPriorDiscussions: asNumber(
      row.prompt_context_prior_discussions,
    ),
    promptContextComments: asNumber(row.prompt_context_comments),
    assistantTurns: asNumber(row.assistant_turns),
    assistantCalls: asNumber(row.assistant_calls),
    toolExecutions: asNumber(row.tool_executions),
    viewToolCalls: asNumber(row.view_tool_calls),
    globToolCalls: asNumber(row.glob_tool_calls),
    inputTokens: asNumber(row.input_tokens),
    outputTokens: asNumber(row.output_tokens),
    cacheReadTokens: asNumber(row.cache_read_tokens),
    cacheWriteTokens: asNumber(row.cache_write_tokens),
    reasoningTokens: asNumber(row.reasoning_tokens),
    apiDurationMs: asNumber(row.api_duration_ms),
    usageUnit: asNullableString(row.usage_unit),
    usageAmount:
      row.usage_amount === null || row.usage_amount === undefined
        ? null
        : asNumber(row.usage_amount),
    usageByModelJson: asString(row.usage_by_model_json),
    repeatedViewReads: asNumber(row.repeated_view_reads),
    repeatedViewPathsJson: asString(row.repeated_view_paths_json),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function isInteractionJobOwned(
  database: DatabaseSync,
  jobId: string,
  claimToken: string,
): boolean {
  const row = database
    .prepare(
      `SELECT id FROM interaction_jobs
       WHERE id = ? AND claim_token = ? AND status = 'in_progress'
         AND claim_expires_at IS NOT NULL
         AND claim_expires_at > reviewphin_now()`,
    )
    .get(jobId, claimToken) as Row | undefined;
  return row !== undefined;
}

function isInteractionRunOwnedInProgress(
  database: DatabaseSync,
  interactionRunId: string,
  claimToken: string,
): boolean {
  const row = database
    .prepare(
      `SELECT run.id
       FROM interaction_runs run
       JOIN interaction_jobs job ON job.id = run.interaction_job_id
       WHERE run.id = ?
         AND run.interaction_job_claim_token = ?
         AND run.status = 'in_progress'
         AND job.status = 'in_progress'
         AND job.claim_token = ?
         AND job.claim_expires_at IS NOT NULL
         AND job.claim_expires_at > reviewphin_now()`,
    )
    .get(interactionRunId, claimToken, claimToken) as Row | undefined;
  return row !== undefined;
}

function doesInteractionRunBelongToJob(
  database: DatabaseSync,
  interactionRunId: string,
  interactionJobId: string,
): boolean {
  const row = database
    .prepare(
      "SELECT id FROM interaction_runs WHERE id = ? AND interaction_job_id = ?",
    )
    .get(interactionRunId, interactionJobId) as Row | undefined;
  return row !== undefined;
}

function upsertInteractionRunMetricsRow(
  database: DatabaseSync,
  input: UpsertInteractionRunMetricsInput,
): InteractionRunMetricsRecord {
  if ((input.usageUnit === null) !== (input.usageAmount === null)) {
    throw new Error(
      "Metrics usageUnit and usageAmount must be present together",
    );
  }
  const existing = database
    .prepare(
      `SELECT * FROM interaction_run_metrics
       WHERE interaction_run_id = ? AND harness = ? AND harness_session_key = ?`,
    )
    .get(input.interactionRunId, input.harness, input.harnessSessionKey) as
    Row | undefined;
  const id = existing ? asString(existing.id) : createId("metrics");
  const now = new Date().toISOString();

  database
    .prepare(
      `
      INSERT INTO interaction_run_metrics (
        id,
        interaction_run_id,
        harness,
        harness_session_key,
        session_type,
        trigger_kind,
        prompt_mode,
        prompt_chars,
        prompt_context_changed_files,
        prompt_context_prior_discussions,
        prompt_context_comments,
        assistant_turns,
        assistant_calls,
        tool_executions,
        view_tool_calls,
        glob_tool_calls,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        reasoning_tokens,
        api_duration_ms,
        usage_unit,
        usage_amount,
        usage_by_model_json,
        repeated_view_reads,
        repeated_view_paths_json,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(interaction_run_id, harness, harness_session_key) DO UPDATE SET
        session_type = excluded.session_type,
        trigger_kind = excluded.trigger_kind,
        prompt_mode = excluded.prompt_mode,
        prompt_chars = excluded.prompt_chars,
        prompt_context_changed_files = excluded.prompt_context_changed_files,
        prompt_context_prior_discussions = excluded.prompt_context_prior_discussions,
        prompt_context_comments = excluded.prompt_context_comments,
        assistant_turns = excluded.assistant_turns,
        assistant_calls = excluded.assistant_calls,
        tool_executions = excluded.tool_executions,
        view_tool_calls = excluded.view_tool_calls,
        glob_tool_calls = excluded.glob_tool_calls,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        cache_write_tokens = excluded.cache_write_tokens,
        reasoning_tokens = excluded.reasoning_tokens,
        api_duration_ms = excluded.api_duration_ms,
        usage_unit = excluded.usage_unit,
        usage_amount = excluded.usage_amount,
        usage_by_model_json = excluded.usage_by_model_json,
        repeated_view_reads = excluded.repeated_view_reads,
        repeated_view_paths_json = excluded.repeated_view_paths_json,
        updated_at = excluded.updated_at
    `,
    )
    .run(
      id,
      input.interactionRunId,
      input.harness,
      input.harnessSessionKey,
      input.sessionType,
      input.triggerKind,
      input.promptMode,
      input.promptChars,
      input.promptContextChangedFiles,
      input.promptContextPriorDiscussions,
      input.promptContextComments,
      input.assistantTurns,
      input.assistantCalls,
      input.toolExecutions,
      input.viewToolCalls,
      input.globToolCalls,
      input.inputTokens,
      input.outputTokens,
      input.cacheReadTokens,
      input.cacheWriteTokens,
      input.reasoningTokens,
      input.apiDurationMs,
      input.usageUnit,
      input.usageAmount,
      input.usageByModelJson,
      input.repeatedViewReads,
      input.repeatedViewPathsJson,
      existing ? asString(existing.created_at) : now,
      now,
    );

  const row = database
    .prepare(
      `SELECT * FROM interaction_run_metrics
       WHERE interaction_run_id = ? AND harness = ? AND harness_session_key = ?`,
    )
    .get(input.interactionRunId, input.harness, input.harnessSessionKey) as
    Row | undefined;
  if (!row) {
    throw new Error(
      `Failed to persist metrics for interaction run ${input.interactionRunId}`,
    );
  }

  return mapInteractionRunMetricsRow(row);
}

function upsertDiscussionMappingRow(
  database: DatabaseSync,
  input: UpsertDiscussionMappingInput,
): DiscussionMappingRecord {
  const existing = database
    .prepare(
      "SELECT * FROM discussion_mappings WHERE tenant_id = ? AND code_review_id = ? AND platform_discussion_id = ?",
    )
    .get(input.tenantId, input.codeReviewId, input.platformDiscussionId) as
    Row | undefined;

  const id = existing ? String(existing.id) : (input.id ?? createId("mapping"));
  const now = new Date().toISOString();

  database
    .prepare(
      `
      INSERT INTO discussion_mappings (
        id,
        tenant_id,
        code_review_id,
        identity_key,
        finding_fingerprint,
        title,
        severity,
        category,
        body,
        platform_discussion_id,
        platform_comment_id,
        anchor_json,
        position_json,
        bot_discussion,
        bot_comment,
        comment_author_id,
        comment_author_username,
        status,
        last_interaction_run_id,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, code_review_id, platform_discussion_id) DO UPDATE SET
        identity_key = excluded.identity_key,
        finding_fingerprint = excluded.finding_fingerprint,
        title = excluded.title,
        severity = excluded.severity,
        category = excluded.category,
        body = excluded.body,
        platform_comment_id = excluded.platform_comment_id,
        anchor_json = excluded.anchor_json,
        position_json = excluded.position_json,
        bot_discussion = excluded.bot_discussion,
        bot_comment = excluded.bot_comment,
        comment_author_id = excluded.comment_author_id,
        comment_author_username = excluded.comment_author_username,
        status = excluded.status,
        last_interaction_run_id = excluded.last_interaction_run_id,
        updated_at = excluded.updated_at
    `,
    )
    .run(
      id,
      input.tenantId,
      input.codeReviewId,
      input.identityKey,
      input.findingFingerprint,
      input.title,
      input.severity,
      input.category,
      input.body,
      input.platformDiscussionId,
      input.platformCommentId,
      input.anchorJson,
      input.positionJson,
      input.botDiscussion ? 1 : 0,
      input.botComment ? 1 : 0,
      input.commentAuthorId,
      input.commentAuthorUsername,
      input.status,
      input.lastInteractionRunId,
      existing ? String(existing.created_at) : now,
      now,
    );

  const row = database
    .prepare(
      "SELECT * FROM discussion_mappings WHERE tenant_id = ? AND code_review_id = ? AND platform_discussion_id = ?",
    )
    .get(input.tenantId, input.codeReviewId, input.platformDiscussionId) as
    Row | undefined;

  if (!row) {
    throw new Error(
      `Failed to upsert discussion mapping for discussion ${input.platformDiscussionId}`,
    );
  }

  return mapDiscussionMappingRow(row);
}

function asString(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError(`Expected string row value, received ${typeof value}`);
  }

  return value;
}

function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  return asString(value);
}

function asNumber(value: unknown): number {
  if (typeof value === "number") {
    return value;
  }

  if (typeof value === "bigint") {
    return Number(value);
  }

  throw new Error(`Expected numeric row value, received ${typeof value}`);
}

function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }

  return asNumber(value);
}

function asNullableProviderType(
  value: unknown,
): "openai" | "azure" | "anthropic" | null {
  const parsed = asNullableString(value);
  if (parsed === null) {
    return null;
  }

  if (parsed === "openai" || parsed === "azure" || parsed === "anthropic") {
    return parsed;
  }

  throw new Error(`Expected provider type row value, received ${parsed}`);
}

function asNullableWireApi(value: unknown): "completions" | "responses" | null {
  const parsed = asNullableString(value);
  if (parsed === null) {
    return null;
  }

  if (parsed === "completions" || parsed === "responses") {
    return parsed;
  }

  throw new Error(`Expected wire api row value, received ${parsed}`);
}

function asNullableReasoningEffort(
  value: unknown,
): ModelReasoningEffort | null {
  const parsed = asNullableString(value);
  if (parsed === null) {
    return null;
  }

  if (
    parsed === "low" ||
    parsed === "medium" ||
    parsed === "high" ||
    parsed === "xhigh"
  ) {
    return parsed;
  }

  throw new Error(`Expected reasoning effort row value, received ${parsed}`);
}

function asBoolean(value: unknown): boolean {
  return asNumber(value) === 1;
}

function assertModelProfileExists(database: DatabaseSync, name: string): void {
  const row = database
    .prepare("SELECT name FROM model_profiles WHERE name = ?")
    .get(name) as Row | undefined;
  if (!row) {
    throw new Error(`Unknown model profile ${name}`);
  }
}

function mapInteractionRunRow(row: Row): InteractionRunRecord {
  return {
    id: asString(row.id),
    interactionJobId: asString(row.interaction_job_id),
    tenantId: asString(row.tenant_id),
    provider: asString(row.provider),
    model: asNullableString(row.model),
    modelProfileName: asNullableString(row.model_profile_name),
    providerBaseUrl: asNullableString(row.provider_base_url),
    providerType: asNullableProviderType(row.provider_type),
    textGenerationModel: asNullableString(row.text_generation_model),
    status: asString(row.status) as InteractionRunRecord["status"],
    resultJson: asNullableString(row.result_json),
    repliesJson: asNullableString(row.replies_json),
    error: asNullableString(row.error),
    startedAt: asString(row.started_at),
    finishedAt: asNullableString(row.finished_at),
    interactionJobClaimToken: asNullableString(row.interaction_job_claim_token),
    reviewReasoningEffort: asNullableReasoningEffort(
      row.review_reasoning_effort,
    ),
    textGenerationReasoningEffort: asNullableReasoningEffort(
      row.text_generation_reasoning_effort,
    ),
  };
}

function mapReviewFindingRow(row: Row): ReviewFindingRecord {
  return {
    id: asString(row.id),
    interactionRunId: asString(row.interaction_run_id),
    identityKey: asString(row.identity_key),
    severity: asString(row.severity),
    category: asString(row.category),
    title: asString(row.title),
    body: asString(row.body),
    anchorJson: asNullableString(row.anchor_json),
    suggestionJson: asNullableString(row.suggestion_json),
    status: asString(row.status) as ReviewFindingStatus,
    createdAt: asString(row.created_at),
  };
}

const interactionRequestColumns: Record<InteractionRequestQueryField, string> =
  {
    id: "id",
    tenantId: "tenant_id",
    codeReviewId: "code_review_id",
    dedupeKey: "dedupe_key",
    interactionJobId: "interaction_job_id",
    commentId: "comment_id",
    triggerJson: "trigger_json",
    payloadJson: "payload_json",
    headSha: "head_sha",
    receivedAt: "received_at",
    admittedAt: "admitted_at",
    debounceMs: "debounce_ms",
  };
function mapInteractionRequestRow(row: Row): InteractionRequestRecord {
  return {
    id: asString(row.id),
    tenantId: asString(row.tenant_id),
    codeReviewId: asNumber(row.code_review_id),
    dedupeKey: asString(row.dedupe_key),
    interactionJobId: asNullableString(row.interaction_job_id),
    commentId: asNullableNumber(row.comment_id),
    triggerJson: asString(row.trigger_json),
    payloadJson: asString(row.payload_json),
    headSha: asString(row.head_sha),
    receivedAt: asString(row.received_at),
    admittedAt: asNullableString(row.admitted_at),
    debounceMs: asNumber(row.debounce_ms),
  };
}
