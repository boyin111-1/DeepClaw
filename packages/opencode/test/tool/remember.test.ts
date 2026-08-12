import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { appendMemory, loadSnapshot, memoryPath, resetSnapshotForTest, userPath } from "@/tool/remember"

const memoryDir = () => path.join(Global.Path.config, "memory")

describe("remember (P1 memory)", () => {
  beforeEach(async () => {
    await rm(memoryDir(), { recursive: true, force: true })
    await mkdir(memoryDir(), { recursive: true })
    resetSnapshotForTest()
  })

  afterEach(async () => {
    resetSnapshotForTest()
  })

  it("loads an empty snapshot when no memory files exist", async () => {
    const snap = await loadSnapshot()
    expect(snap.memory).toBe("")
    expect(snap.user).toBe("")
  })

  it("routes user/feedback to USER.md and other categories to MEMORY.md", async () => {
    const u = await appendMemory("Prefer concise answers", "user")
    const f = await appendMemory("Liked the quick fix", "feedback")
    const p = await appendMemory("DeepClaw ts is an opencode fork", "project")
    const r = await appendMemory("Pointer to CACHING.md")

    expect(path.basename(u.file)).toBe("USER.md")
    expect(path.basename(f.file)).toBe("USER.md")
    expect(path.basename(p.file)).toBe("MEMORY.md")
    expect(path.basename(r.file)).toBe("MEMORY.md")

    const user = await readFile(userPath(), "utf8")
    const mem = await readFile(memoryPath(), "utf8")
    expect(user).toContain("Prefer concise answers")
    expect(user).toContain("[user]")
    expect(user).toContain("[feedback]")
    expect(mem).toContain("opencode fork")
    expect(mem).toContain("[project]")
    expect(mem).toContain("Pointer to CACHING.md")
    expect(user).not.toContain("opencode fork")
    expect(mem).not.toContain("Prefer concise answers")
  })

  it("drops the oldest entries when the character budget is exceeded", async () => {
    // MEMORY budget is 2200 chars. Each entry is ~930 chars: two fit, a third
    // must evict the oldest (Entry 1).
    const results = []
    for (let i = 1; i <= 3; i++) {
      results.push(await appendMemory(`Entry ${i}: ${"x".repeat(900)}`, "project"))
    }
    expect(results[0].dropped).toBe(0)
    expect(results[1].dropped).toBe(0)
    expect(results[2].dropped).toBeGreaterThan(0)

    const mem = await readFile(memoryPath(), "utf8")
    expect(mem).not.toContain("Entry 1")
    expect(mem).toContain("Entry 2")
    expect(mem).toContain("Entry 3")
    // no temp files left behind (atomic write)
    expect((await readFile(memoryPath(), "utf8")).length).toBeLessThanOrEqual(2200)
  })

  it("keeps the injected snapshot frozen while writes land on disk", async () => {
    expect((await loadSnapshot()).memory).toBe("")
    const res = await appendMemory("first fact", "project")
    expect(res.drifted).toBe(false)
    // frozen: injection still returns the process-start snapshot
    expect((await loadSnapshot()).memory).toBe("")
    // ...but the disk has the new entry
    expect(await readFile(memoryPath(), "utf8")).toContain("first fact")
  })

  it("detects external drift and preserves external edits", async () => {
    await appendMemory("first fact", "project")
    // external edit after our write
    await writeFile(memoryPath(), "## external\nnote added by hand\n", "utf8")

    const res = await appendMemory("second fact", "project")
    expect(res.drifted).toBe(true)

    const mem = await readFile(memoryPath(), "utf8")
    expect(mem).toContain("note added by hand") // external edit preserved
    expect(mem).toContain("second fact")
  })
})
