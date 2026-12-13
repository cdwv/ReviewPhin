import { getTableColumnNames } from "./helpers.js";
import type { SqliteMigration } from "./types.js";

const migration: SqliteMigration = {
  id: "sqlite:0014_v8_model_profile_harness",
  apply(database) {
    const columns = getTableColumnNames(database, "model_profiles");
    if (!columns.size) return;
    if (!columns.has("harness")) {
      database.exec("ALTER TABLE model_profiles ADD COLUMN harness TEXT");
    }
    database.exec(
      "UPDATE model_profiles SET harness = 'copilot' WHERE harness IS NULL",
    );
  },
};

export default migration;
