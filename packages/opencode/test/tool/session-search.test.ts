import { describe, expect, it } from "bun:test"
import { Database } from "bun:sqlite"
import { Schema } from "effect"
import { formatMatches, Parameters } from "@/tool/session-search"

/** Mirrors the FTS5 table from migration 20260812130000_session_parts_fts. */
function setupFts(db: Database) {
  db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS session_parts_fts USING fts5(
    content, session_id UNINDEXED, message_id UNINDEXED, time_created UNINDEXED, tokenize = 'trigram')`)
}

describe("FTS5 trigram session index", () => {
  it("matches Chinese phrases via trigram tokenizer", () => {
    const db = new Database(":memory:")
    setupFts(db)
    const ins = db.prepare(
      `INSERT INTO session_parts_fts(content, session_id, message_id, time_created) VALUES (?, ?, ?, ?)`,
    )
    ins.run("我们优化了DeepSeek缓存命中率到96%", "s1", "m1", 1000)
    ins.run("used playwright for browser automation", "s2", "m2", 2000)

    const zh = db.query(`SELECT count(*) AS c FROM session_parts_fts WHERE session_parts_fts MATCH ?`).get("缓存命中率")
    expect((zh as { c: number }).c).toBe(1)
    const en = db.query(`SELECT count(*) AS c FROM session_parts_fts WHERE session_parts_fts MATCH ?`).get("playwright")
    expect((en as { c: number }).c).toBe(1)
    const miss = db.query(`SELECT count(*) AS c FROM session_parts_fts WHERE session_parts_fts MATCH ?`).get("量子计算")
    expect((miss as { c: number }).c).toBe(0)
  })

  it("keeps UNINDEXED columns filterable", () => {
    const db = new Database(":memory:")
    setupFts(db)
    const ins = db.prepare(
      `INSERT INTO session_parts_fts(content, session_id, message_id, time_created) VALUES (?, ?, ?, ?)`,
    )
    ins.run("缓存命中率讨论", "s1", "m1", 1000)
    ins.run("缓存命中率再讨论", "s2", "m2", 2000)

    const rows = db
      .query(
        `SELECT session_id FROM session_parts_fts WHERE session_parts_fts MATCH ? AND session_id = ?`,
      )
      .all("缓存命中率", "s2")
    expect(rows).toHaveLength(1)
    expect((rows[0] as { session_id: string }).session_id).toBe("s2")
  })
})

describe("session_search tool parameters", () => {
  it("requires a non-empty query", () => {
    expect(Schema.decodeUnknownSync(Parameters)({ query: "缓存" }).query).toBe("缓存")
    expect(() => Schema.decodeUnknownSync(Parameters)({})).toThrow()
  })

  it("accepts limit, session_id, and since", () => {
    const p = Schema.decodeUnknownSync(Parameters)({ query: "pdf", limit: 5, session_id: "s1", since: 1000 })
    expect(p.limit).toBe(5)
    expect(p.session_id).toBe("s1")
    expect(p.since).toBe(1000)
  })
})

describe("session_search output formatting", () => {
  it("renders matched snippets with session title and IDs", () => {
    const out = formatMatches("缓存", [
      {
        content: "我们优化了 DeepSeek 缓存命中率",
        session_id: "ses_abc",
        message_id: "msg_123",
        time_created: new Date("2026-08-12T00:00:00Z").getTime(),
        title: "缓存优化",
        slug: "cache-opt",
      },
    ])
    expect(out).toContain('Found 1 match for "缓存"')
    expect(out).toContain('session "缓存优化"')
    expect(out).toContain("DeepSeek 缓存命中率")
    expect(out).toContain("session_id: ses_abc, message_id: msg_123")
  })

  it("reports no matches cleanly", () => {
    expect(formatMatches("不存在", [])).toContain('No session content matched "不存在"')
  })
})
