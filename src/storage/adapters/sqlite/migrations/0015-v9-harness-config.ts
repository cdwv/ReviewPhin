import { getTableColumnNames } from "./helpers.js";
import type { SqliteMigration } from "./types.js";

const migration: SqliteMigration = {
  id: "sqlite:0015_v9_harness_config",
  apply(database) {
    const columns = getTableColumnNames(database, "model_profiles");
    if (!columns.size) return;
    if (!columns.has("harness_config_json")) {
      database.exec(
        "ALTER TABLE model_profiles ADD COLUMN harness_config_json TEXT",
      );
    }
  },
};

export default migration;
