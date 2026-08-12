import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20260812130000_session_parts_fts",
  // FTS5 virtual tables cannot be expressed in the drizzle schema, so fresh
  // databases must run this migration explicitly (see Migration.requireUpOnFresh).
  requireUpOnFresh: true,
  up(tx) {
    return Effect.gen(function* () {
      // Full-text index over text parts, trigram tokenizer (CJK-aware).
      // UNINDEXED columns carry filtering/join metadata.
      yield* tx.run(`
        CREATE VIRTUAL TABLE IF NOT EXISTS \`session_parts_fts\` USING fts5(
          content,
          session_id UNINDEXED,
          message_id UNINDEXED,
          time_created UNINDEXED,
          tokenize = 'trigram'
        );
      `)
      // One-time backfill of existing text parts.
      yield* tx.run(`
        INSERT INTO \`session_parts_fts\`(content, session_id, message_id, time_created)
        SELECT json_extract(data, '$.text'), session_id, message_id, time_created
        FROM \`part\`
        WHERE json_extract(data, '$.type') = 'text';
      `)
    })
  },
} satisfies DatabaseMigration.Migration
