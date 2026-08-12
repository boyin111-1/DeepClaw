import { splitEntries } from "./remember"

/**
 * Memory entry helpers — pure functions for age decay, manifest building, and
 * injection rendering. Ported from Claude Code's memdir (memoryAge.ts) with
 * DeepClaw's flat two-file format (`## date [category]` entries in
 * MEMORY.md/USER.md) instead of per-file frontmatter.
 *
 * Age is per-entry, derived from the `## YYYY-MM-DD` header — the same date
 * the remember tool writes. Models are poor at date arithmetic, so ages are
 * rendered as "2 days ago" rather than ISO timestamps (Claude's own comment).
 */

/** Days elapsed since mtimeMs (floor; negative/future clamps to 0). */
export function memoryAgeDays(mtimeMs: number): number {
  return Math.max(0, Math.floor((Date.now() - mtimeMs) / 86_400_000))
}

/** Human-readable age: "today" / "yesterday" / "N days ago". */
export function memoryAgeText(mtimeMs: number): string {
  const d = memoryAgeDays(mtimeMs)
  if (d === 0) return "today"
  if (d === 1) return "yesterday"
  return `${d} days ago`
}

/**
 * Staleness caveat for entries older than 1 day; "" for fresh ones (a warning
 * there is noise). Motivated by stale code-state memories (file:line citations
 * to changed code) being asserted as fact — the citation makes the stale claim
 * sound MORE authoritative, not less.
 */
export function memoryFreshnessText(ageDays: number): string {
  if (ageDays <= 1) return ""
  return (
    `This memory is ${ageDays} days old. ` +
    `Memories are point-in-time observations, not live state — ` +
    `claims about code behavior or file:line citations may be outdated. ` +
    `Verify against current code before asserting as fact.`
  )
}

export interface MemoryEntry {
  /** The full entry text (header + body), unchanged. */
  text: string
  /** ISO date from the "## YYYY-MM-DD" header, if present. */
  date?: string
  /** Category from "[category]" in the header, if present. */
  category?: string
  /** Age in days derived from the header date (undefined without a date). */
  ageDays?: number
}

const ENTRY_HEADER = /^## (\d{4}-\d{2}-\d{2})(?: \[([a-z-]+)\])?/

export function parseEntryHeader(entry: string): { date?: string; category?: string } {
  const m = entry.match(ENTRY_HEADER)
  if (!m) return {}
  return { date: m[1], category: m[2] }
}

export function parseEntries(content: string): MemoryEntry[] {
  return splitEntries(content)
    .map((text) => {
      const { date, category } = parseEntryHeader(text)
      let ageDays: number | undefined
      if (date) {
        const ms = new Date(`${date}T00:00:00Z`).getTime()
        if (!Number.isNaN(ms)) ageDays = memoryAgeDays(ms)
      }
      return { text, date, category, ageDays }
    })
    .filter((e) => e.text.trim().length > 0)
}

/** First non-empty body line, truncated, as a manifest preview. */
export function entryPreview(entry: MemoryEntry, max = 100): string {
  const isHeader = /^## /.test(entry.text)
  const body = entry.text
    .split("\n")
    .slice(isHeader ? 1 : 0)
    .map((l) => l.trim())
    .find((l) => l.length > 0)
  const preview = (body ?? "").slice(0, max)
  return preview.length < (body ?? "").length ? `${preview}…` : preview
}

/**
 * One manifest line per entry, e.g.
 * `[user] 2026-08-10 (2 days ago): likes red theme`.
 * The selector LLM picks entries from this list by index.
 */
export function buildManifest(entries: MemoryEntry[]): string[] {
  return entries.map((e, i) => {
    const age = e.ageDays !== undefined ? ` (${memoryAgeText(new Date(`${e.date}T00:00:00Z`).getTime())})` : ""
    const cat = e.category ? `[${e.category}] ` : ""
    const preview = entryPreview(e)
    return `${i}. ${cat}${e.date ?? "no-date"}${age}: ${preview}`
  })
}

/**
 * Render entries for injection: original text, with a one-line age note
 * appended to entries older than a day (`> age: 2 days ago (point-in-time,
 * verify before asserting)`). Fresh entries render unchanged — a warning
 * there is noise.
 */
export function renderEntries(entries: MemoryEntry[]): string {
  return entries
    .map((e) => {
      if (e.ageDays === undefined || e.ageDays <= 1) return e.text
      const age = memoryAgeText(new Date(`${e.date}T00:00:00Z`).getTime())
      return `${e.text}\n> age: ${age} (point-in-time, verify before asserting)`
    })
    .join("\n\n")
}
