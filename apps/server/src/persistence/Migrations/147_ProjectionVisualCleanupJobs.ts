// Durable queue for inline-visual folders left behind by a deleted thread.
//
// The deletion commits with its cursor in one transaction; removing the thread's
// visual folder is a filesystem action that cannot join it. A job row written in
// that transaction lets the cleanup sweeper retry the removal after a crash.
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Effect from "effect/Effect";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS projection_visual_cleanup_jobs (
      thread_id TEXT PRIMARY KEY,
      requested_at TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      next_attempt_at TEXT NOT NULL,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_visual_cleanup_jobs_due
    ON projection_visual_cleanup_jobs(next_attempt_at, thread_id)
  `;
});
