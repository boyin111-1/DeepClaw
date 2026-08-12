import { describe, expect, it } from "bun:test"
import {
  buildManifest,
  entryPreview,
  memoryAgeDays,
  memoryAgeText,
  memoryFreshnessText,
  parseEntries,
  parseEntryHeader,
  renderEntries,
} from "@/tool/memory-entries"

const daysAgo = (days: number) => {
  const d = new Date(Date.now() - days * 86_400_000)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`
}

describe("memory age helpers", () => {
  it("computes floor-rounded age in days", () => {
    expect(memoryAgeDays(Date.now())).toBe(0)
    expect(memoryAgeDays(Date.now() - 86_400_000)).toBe(1)
    expect(memoryAgeDays(Date.now() - 3 * 86_400_000)).toBe(3)
    expect(memoryAgeDays(Date.now() + 86_400_000)).toBe(0) // future clamps
  })

  it("renders human-readable age (models are bad at date arithmetic)", () => {
    expect(memoryAgeText(Date.now())).toBe("today")
    expect(memoryAgeText(Date.now() - 86_400_000)).toBe("yesterday")
    expect(memoryAgeText(Date.now() - 47 * 86_400_000)).toBe("47 days ago")
  })

  it("emits staleness caveats only for entries older than a day", () => {
    expect(memoryFreshnessText(0)).toBe("")
    expect(memoryFreshnessText(1)).toBe("")
    expect(memoryFreshnessText(2)).toContain("point-in-time observations")
    expect(memoryFreshnessText(30)).toContain("30 days old")
  })
})

describe("memory entry parsing", () => {
  it("parses the ## date [category] header", () => {
    expect(parseEntryHeader("## 2026-08-10 [user]\nlikes red")).toEqual({ date: "2026-08-10", category: "user" })
    expect(parseEntryHeader("## 2026-08-10\nno category")).toEqual({ date: "2026-08-10", category: undefined })
    expect(parseEntryHeader("no header here")).toEqual({})
  })

  it("splits content into entries with ages", () => {
    const content = [
      `## ${daysAgo(9)} [project]`,
      "DeepClaw ts is an opencode fork",
      "",
      `## ${daysAgo(0)} [user]`,
      "likes red theme",
    ].join("\n")
    const entries = parseEntries(content)
    expect(entries.length).toBe(2)
    expect(entries[0]!.category).toBe("project")
    expect(entries[0]!.ageDays).toBe(9)
    expect(entries[1]!.ageDays).toBe(0)
  })

  it("treats entries without a date as ageless", () => {
    const [entry] = parseEntries("legacy note without header")
    expect(entry!.ageDays).toBeUndefined()
    expect(entryPreview(entry!)).toBe("legacy note without header")
  })
})

describe("buildManifest", () => {
  it("formats one line per entry with category, date, age, and preview", () => {
    const entries = parseEntries(`## ${daysAgo(2)} [user]\nlikes red theme\n## 2026-08-01 [project]\nDeepClaw ts is an opencode fork`)
    const manifest = buildManifest(entries)
    expect(manifest[0]).toContain("[user]")
    expect(manifest[0]).toContain("2 days ago")
    expect(manifest[0]).toContain("likes red theme")
    expect(manifest[1]).toContain("[project]")
  })

  it("truncates long previews with an ellipsis", () => {
    const entries = parseEntries(`## ${daysAgo(0)} [project]\n${"x".repeat(200)}`)
    const [line] = buildManifest(entries)
    expect(line!.length).toBeLessThan(140)
    expect(line).toContain("…")
  })
})

describe("renderEntries", () => {
  it("annotates only entries older than a day", () => {
    const entries = parseEntries(
      [`## ${daysAgo(5)} [user]`, "old fact", "", `## ${daysAgo(0)} [user]`, "fresh fact"].join("\n"),
    )
    const out = renderEntries(entries)
    expect(out).toContain("> age: 5 days ago")
    expect(out).toContain("point-in-time")
    expect(out).toContain("fresh fact")
    expect(out).not.toContain("> age: today")
  })

  it("keeps entries without dates unchanged", () => {
    const entries = parseEntries("legacy line")
    expect(renderEntries(entries)).toBe("legacy line")
  })
})
