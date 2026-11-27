// Records when a visual-cleanup job used up its retry budget. An exhausted job stays as a
// diagnostic but is never selected again, so a permanent filesystem error stops retrying.
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Effect from "effect/Effect";
import { columnExists } from "./schemaHelpers.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* columnExists(sql, "projection_visual_cleanup_jobs", "exhausted_at"))) {
    yield* sql`
      ALTER TABLE projection_visual_cleanup_jobs
      ADD COLUMN exhausted_at TEXT
    `;
  }
});
