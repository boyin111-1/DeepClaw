import { Effect, Schema } from "effect"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import * as Tool from "./tool"
import DESCRIPTION from "./remember.txt"

export const Parameters = Schema.Struct({
  content: Schema.String.annotate({ description: "The fact, rule, or pointer to remember" }),
  category: Schema.optional(Schema.Literals(["user", "feedback", "project", "reference"])).annotate({
    description: "Category of the memory entry. 'user' and 'feedback' go to USER.md (preferences, corrections). 'project' and 'reference' go to MEMORY.md (project decisions, non-obvious approaches, pointers).",
  }),
})

/**
 * Two-file memory design (borrowed from Hermes learning loop, see LEARNING.md):
 * - MEMORY.md: durable project facts, decisions, non-obvious approaches (budget 2200 chars)
 * - USER.md:   user preferences, corrections, feedback (budget 1375 chars)
 *
 * Frozen snapshot: the injected system prompt content is loaded once per process and
 * never mutated mid-session. This keeps the cache prefix byte-stable (DeepSeek prompt
 * cache). Writes only touch disk; the snapshot updates on next process start.
 */

const MEMORY_BUDGET = 2200
const USER_BUDGET = 1375

export function memoryDir() {
  return path.join(Global.Path.config, "memory")
}

export function memoryPath() {
  return path.join(memoryDir(), "MEMORY.md")
}

export function userPath() {
  return path.join(memoryDir(), "USER.md")
}

function fileForCategory(category?: string) {
  return category === "user" || category === "feedback" ? userPath() : memoryPath()
}

export interface MemorySnapshot {
  readonly memory: string
  readonly user: string
}

// Injected content must be stable for the whole process lifetime (cache prefix).
let snapshot: MemorySnapshot | undefined
// Disk state as of our last write (drift baseline). External edits are detected
// by comparing the current file against this, not against the frozen snapshot.
let lastWritten: MemorySnapshot | undefined

export async function loadSnapshot(): Promise<MemorySnapshot> {
  if (!snapshot) {
    const [memory, user] = await Promise.all([
      readFile(memoryPath(), "utf8").catch(() => ""),
      readFile(userPath(), "utf8").catch(() => ""),
    ])
    const s: MemorySnapshot = {
      memory: memory.trim(),
      user: user.trim(),
    }
    snapshot = s
    lastWritten = s
  }
  return snapshot
}

export function getSnapshot(): MemorySnapshot | undefined {
  return snapshot
}

/** Read the current on-disk memory (bypasses the frozen injection snapshot). Used by the background reviewer. */
export async function readCurrentMemory(): Promise<MemorySnapshot> {
  const [memory, user] = await Promise.all([
    readFile(memoryPath(), "utf8").catch(() => ""),
    readFile(userPath(), "utf8").catch(() => ""),
  ])
  return { memory: memory.trim(), user: user.trim() }
}

/** Test-only: clear the frozen snapshot and drift baseline. */
export function resetSnapshotForTest() {
  snapshot = undefined
  lastWritten = undefined
}

// In-process serialization of the read-modify-write cycle. opencode runs one
// server process for all sessions, so a process-level lock is sufficient; the
// tmp+rename below guarantees the file itself is never left half-written.
let lock: Promise<unknown> = Promise.resolve()
function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = lock.then(fn, fn)
  lock = next.catch(() => {})
  return next
}

/** Split file content into entries. An entry is a "## date [category]" header block. */
export function splitEntries(content: string): string[] {
  const lines = content.split("\n")
  const entries: string[] = []
  let current: string[] = []
  for (const line of lines) {
    if (line.startsWith("## ")) {
      if (current.length > 0) entries.push(current.join("\n"))
      current = [line]
    } else {
      current.push(line)
    }
  }
  if (current.length > 0) entries.push(current.join("\n"))
  return entries
}

/**
 * Append an entry, dropping the oldest entries first if the file exceeds its
 * character budget. Returns the new content and how many entries were dropped.
 */
function appendWithinBudget(current: string, newEntry: string, budget: number): { content: string; dropped: number } {
  const base = current.trim()
  const merged = base ? `${base}\n\n${newEntry}` : newEntry
  if (merged.length <= budget) return { content: merged, dropped: 0 }
  const entries = splitEntries(base)
  let dropped = 0
  let rest = entries
  while (rest.length > 1 && rest.join("\n\n").length + newEntry.length > budget) {
    rest = rest.slice(1) // drop oldest first
    dropped++
  }
  const content = (rest.length > 0 ? rest.join("\n\n") + "\n\n" : "") + newEntry
  return { content, dropped }
}

async function appendToFile(file: string, content: string, category?: string): Promise<{ file: string; dropped: number; drifted: boolean }> {
  const dir = path.dirname(file)
  await mkdir(dir, { recursive: true })
  const date = new Date().toISOString().slice(0, 10)
  const header = `## ${date}${category ? ` [${category}]` : ""}`
  const entry = `${header}\n${content}`
  const budget = file === userPath() ? USER_BUDGET : MEMORY_BUDGET

  // Read the disk state fresh on every write: external edits are the base, so
  // they are never overwritten. `drifted` reports whether the file changed
  // since our own last write (i.e. someone edited it behind our back).
  const current = await readFile(file, "utf8").catch(() => "")
  const lastForFile = file === userPath() ? lastWritten?.user : lastWritten?.memory
  const drifted = lastForFile !== undefined && current.trim() !== lastForFile

  const { content: next, dropped } = appendWithinBudget(current, entry, budget)
  const tmp = `${file}.tmp`
  await writeFile(tmp, next + "\n", "utf8")
  await rename(tmp, file)
  if (file === userPath()) {
    lastWritten = { ...(lastWritten ?? { memory: "", user: "" }), user: next }
  } else {
    lastWritten = { ...(lastWritten ?? { memory: "", user: "" }), memory: next }
  }
  return { file, dropped, drifted }
}

export async function appendMemory(content: string, category?: string): Promise<{ file: string; dropped: number; drifted: boolean }> {
  return withLock(() => appendToFile(fileForCategory(category), content, category))
}

export const RememberTool = Tool.define<typeof Parameters, Record<string, never>, never>(
  "remember",
  Effect.gen(function* () {
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params) =>
        Effect.gen(function* () {
          const { file, dropped, drifted } = yield* Effect.promise(() => appendMemory(params.content, params.category))
          const notes = [
            `Saved to ${path.basename(file)}. It will be loaded in future sessions.`,
            dropped > 0 ? ` (dropped ${dropped} oldest entr${dropped > 1 ? "ies" : "y"} to stay within the character budget)` : "",
            drifted ? " (memory file was edited externally; appended to the latest content)" : "",
          ].join("")
          return {
            title: "Memory saved",
            metadata: {},
            output: notes,
          }
        }).pipe(Effect.orDie),
    }
  }),
)
