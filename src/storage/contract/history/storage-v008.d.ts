import type {
  EntityStore,
  ModelProfileFilters,
  ModelProfileOrderField,
  ModelProfileRecord as PreviousProfile,
  StorageStores as PreviousStores,
  UpsertModelProfileInput as PreviousProfileInput,
} from "./storage-v007.js";

export * from "./storage-v007.js";

export interface ModelProfileRecord extends PreviousProfile {
  /** Null follows the server default. Profiles predating v008 are pinned to Copilot. */
  harness: string | null;
}

export type UpsertModelProfileInput = PreviousProfileInput & {
  harness?: string | null;
};

export type ModelProfileStore = EntityStore<
  ModelProfileRecord,
  ModelProfileFilters,
  ModelProfileOrderField
>;

export interface StorageStores extends Omit<PreviousStores, "modelProfiles"> {
  readonly modelProfiles: ModelProfileStore;
}
