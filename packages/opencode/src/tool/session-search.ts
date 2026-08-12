import { Effect, Schema } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import * as Tool from "./tool"
import DESCRIPTION from "./session-search.txt"

/**
 * Cross-session full-text search (P3). Queries the FTS5 index over text parts
 * (`session_parts_fts`, trigram tokenizer — CJK-aware) and returns matching
 * snippets joined with their session title. Lets an agent recall what was said
 * or done in earlier sessions instead of re-discovering it.
 */

export const Parameters = Schema.Struct({
  query: Schema.String.annotate({
    description:
      "Search query. Chinese text works directly (trigram index). For best results use distinctive keywords or a short phrase (>=3 chars).",
  }),
  limit: Schema.optional(Schema.Number).annotate({
    description: "Max matches to return (default 10, max 50)",
  }),
  session_id: Schema.optional(Schema.String).annotate({
    description: "Restrict the search to one session",
  }),
  since: Schema.optional(Schema.Number).annotate({
    description: "Only match messages created at or after this epoch millisecond",
  }),
})

type DatabaseService = Database.Interface["db"]

interface MatchRow {
  content: string
  session_id: string
  message_id: string
  time_created: number
  title: string
  slug: string
}

const searchFts = (db: DatabaseService, params: Schema.Schema.Type<typeof Parameters>) =>
  Effect.gen(function* () {
    const query = params.query.trim()
    const limit = Math.min(Math.max(params.limit ?? 10, 1), 50)
    return yield* db
      .all<MatchRow>(sql`
        SELECT f.content, f.session_id, f.message_id, f.time_created, s.title, s.slug
        FROM session_parts_fts f
        JOIN session s ON s.id = f.session_id
        WHERE session_parts_fts MATCH ${query}
          ${params.session_id ? sql`AND f.session_id = ${params.session_id}` : sql``}
          ${params.since ? sql`AND f.time_created >= ${params.since}` : sql``}
        ORDER BY f.time_created DESC
        LIMIT ${limit}
      `)
  })

/** Fallback for very short queries (<3 chars) that trigram cannot match. */
const searchLike = (db: DatabaseService, params: Schema.Schema.Type<typeof Parameters>) =>
  Effect.gen(function* () {
    const query = params.query.trim()
    const limit = Math.min(Math.max(params.limit ?? 10, 1), 50)
    return yield* db
      .all<MatchRow>(sql`
        SELECT json_extract(p.data, '$.text') AS content,
               p.session_id, p.message_id, p.time_created, s.title, s.slug
        FROM part p
        JOIN session s ON s.id = p.session_id
        WHERE json_extract(p.data, '$.type') = 'text'
          AND p.data LIKE ${`%${query}%`}
          ${params.session_id ? sql`AND p.session_id = ${params.session_id}` : sql``}
          ${params.since ? sql`AND p.time_created >= ${params.since}` : sql``}
        ORDER BY p.time_created DESC
        LIMIT ${limit}
      `)
  })

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString()
}

export function formatMatches(query: string, rows: MatchRow[]): string {
  if (rows.length === 0) return `No session content matched "${query}".`
  const lines = rows.map((r, i) => {
    const snippet = r.content.replace(/\s+/g, " ").trim().slice(0, 160)
    return [
      `[${i + 1}] session "${r.title}" (${r.slug}) — ${formatTime(r.time_created)}`,
      `    ${snippet}${r.content.length > 160 ? "…" : ""}`,
      `    session_id: ${r.session_id}, message_id: ${r.message_id}`,
    ].join("\n")
  })
  return `Found ${rows.length} match${rows.length > 1 ? "es" : ""} for "${query}":\n${lines.join("\n")}`
}

export const SessionSearchTool = Tool.define(
  "session_search",
  Effect.gen(function* () {
    const database = yield* Database.Service
    const { db } = database
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>) =>
        Effect.gen(function* () {
          const query = params.query.trim()
          if (!query) {
            return { title: "Session search", metadata: {}, output: "query must not be empty." }
          }
          const rows = yield* Effect.tryPromise({
            try: () =>
              Effect.runPromise(
                // trigram cannot match fewer than 3 characters; fall back to LIKE.
                query.length >= 3
                  ? searchFts(db, params).pipe(
                      Effect.catch(() => searchLike(db, params)), // FTS MATCH syntax error on special chars
                    )
                  : searchLike(db, params),
              ),
            catch: (err) => new Error(`session_search failed: ${(err as Error).message}`),
          })
          return {
            title: `Session search: ${query}`,
            metadata: {},
            output: formatMatches(query, rows),
          }
        }).pipe(Effect.orDie),
    }
  }),
)
