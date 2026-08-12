import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"

/**
 * Local skill library — the shared bridge between the main agent's distilled
 * skills (P4 skill review) and the per-subagent skill sandboxes.
 *
 * Skills land in `<config>/skills/<name>/SKILL.md`, the same config-dir
 * pattern the built-in Skill discovery scans (config dirs match
 * `{skill,skills}` directory names recursively), so anything saved here is
 * automatically discoverable by the main agent's `skill` tool
 * (`<available_skills>`) AND by subagents via skill_search
 * (local results rank before SkillHub). It is user-level data (like remember's
 * MEMORY.md/USER.md), shared across sessions, and never part of the
 * per-subagent skill sandbox.
 */

const NAME_REGEX = /^[a-z0-9][a-z0-9-]*$/
const MAX_NAME = 64
const MAX_CONTENT = 4000

export function localSkillsDir() {
  return path.join(Global.Path.config, "skills")
}

export function localSkillDir(name: string) {
  return path.join(localSkillsDir(), name)
}

export function localSkillPath(name: string) {
  return path.join(localSkillDir(name), "SKILL.md")
}

export interface LocalSkill {
  name: string
  description: string
  dir: string
}

/** Kebab-case name guard; returns a human-readable reason when invalid. */
export function validateSkillName(name: string): string | undefined {
  if (!name || name.length > MAX_NAME) return "name is required and must be ≤ 64 chars"
  if (!NAME_REGEX.test(name)) {
    return "name must be kebab-case: lowercase letters, digits, hyphens only (no slashes, dots, spaces, underscores)"
  }
  return undefined
}

/** Minimal frontmatter reader (same shape as SkillHub's, kept here for reuse). */
export function parseSkillFrontmatter(skillMd: string): { name?: string; description?: string } {
  const m = skillMd.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!m) return {}
  const out: Record<string, string> = {}
  for (const line of m[1]!.split("\n")) {
    const kv = line.match(/^([a-zA-Z_][\w]*):\s*(.*)$/)
    if (kv) out[kv[1]!] = kv[2]!.trim()
  }
  return { name: out.name, description: out.description }
}

async function existsSafe(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

export interface SaveLocalSkillInput {
  name: string
  description: string
  content: string
}

export interface SaveLocalSkillResult {
  name: string
  dir: string
  saved: boolean
  skipped: boolean
  reason?: string
}

/**
 * Write a skill into the local library. `skipped: true` means it was NOT
 * written (invalid name, empty body, or a same-name skill already exists —
 * collisions are never overwritten, high-confidence review is the gate).
 */
export async function saveLocalSkill(input: SaveLocalSkillInput): Promise<SaveLocalSkillResult> {
  const invalid = validateSkillName(input.name)
  if (invalid) return { name: input.name, dir: "", saved: false, skipped: true, reason: invalid }

  const description = input.description.trim()
  const content = input.content.trim()
  if (!description || !content) {
    return { name: input.name, dir: "", saved: false, skipped: true, reason: "description and content are required" }
  }
  if (content.length > MAX_CONTENT) {
    return { name: input.name, dir: "", saved: false, skipped: true, reason: `content exceeds ${MAX_CONTENT} chars` }
  }
  // Frontmatter injection guard: a body opening with `---` would truncate the
  // SKILL.md at the second fence when ConfigMarkdown re-parses it.
  if (/^---\s*$/.test(content.split("\n")[0] ?? "")) {
    return { name: input.name, dir: "", saved: false, skipped: true, reason: "content must not start with a --- fence" }
  }

  const dir = localSkillDir(input.name)
  const skillPath = localSkillPath(input.name)
  if (await existsSafe(skillPath)) {
    return { name: input.name, dir, saved: false, skipped: true, reason: "a skill with this name already exists (not overwritten)" }
  }

  const md = `---\nname: ${input.name}\ndescription: ${description.replace(/\n/g, " ")}\n---\n\n${content}\n`
  await mkdir(dir, { recursive: true })
  await writeFile(skillPath, md, "utf8")
  return { name: input.name, dir, saved: true, skipped: false }
}

/** List every valid skill currently in the local library, sorted by name. */
export async function listLocalSkills(): Promise<LocalSkill[]> {
  let entries
  try {
    entries = await readdir(localSkillsDir(), { withFileTypes: true })
  } catch {
    return []
  }
  const skills: LocalSkill[] = []
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue
    try {
      const md = await readFile(path.join(localSkillsDir(), e.name, "SKILL.md"), "utf8")
      const meta = parseSkillFrontmatter(md)
      if (!meta.name) continue
      skills.push({
        name: meta.name,
        description: meta.description ?? "",
        dir: path.join(localSkillsDir(), e.name),
      })
    } catch {
      // unreadable skill dirs are skipped silently
    }
  }
  return skills.toSorted((a, b) => a.name.localeCompare(b.name))
}
