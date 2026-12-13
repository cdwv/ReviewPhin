import type {
  EntityStore,
  ModelProfileFilters,
  ModelProfileOrderField,
  ModelProfileRecord as PreviousProfile,
  StorageStores as PreviousStores,
  UpsertModelProfileInput as PreviousProfileInput,
} from "./storage-v008.js";

export * from "./storage-v008.js";

export interface ModelProfileRecord extends PreviousProfile {
  /** Serialized harness binding and non-secret settings. Null retains legacy profile semantics. */
  harnessConfigJson: string | null;
}

export type UpsertModelProfileInput = PreviousProfileInput & {
  harnessConfigJson?: string | null;
};

export type ModelProfileStore = EntityStore<
  ModelProfileRecord,
  ModelProfileFilters,
  ModelProfileOrderField
>;

export interface StorageStores extends Omit<PreviousStores, "modelProfiles"> {
  readonly modelProfiles: ModelProfileStore;
}
