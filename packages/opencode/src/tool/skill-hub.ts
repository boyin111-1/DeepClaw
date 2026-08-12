import { Effect, Schema } from "effect"
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import * as Tool from "./tool"
import { listLocalSkills, localSkillDir, localSkillPath, parseSkillFrontmatter, validateSkillName } from "./local-skills"
import type { LocalSkill } from "./local-skills"
import DESCRIPTION_SEARCH from "./skill-search.txt"
import DESCRIPTION_INSTALL from "./skill-install.txt"

/**
 * Per-subagent skill learning. A subagent can search the SkillHub registry
 * (https://skills.palebluedot.live, npm `skillhub`) and install a skill into
 * its OWN sandbox directory. Skills are isolated per session and discarded
 * when the session's task ends (see task.ts cleanup) — they never enter the
 * global skill discovery, so they cannot pollute other sessions or break the
 * prompt cache prefix.
 *
 * The LOCAL skill library (skills distilled by the P4 skill review or saved
 * with skill_save, <config>/skills/) ranks FIRST in skill_search — a subagent
 * searching for a capability gets the project's own distilled skills before
 * SkillHub results, and installing one is a zero-network local copy.
 *
 * Primary path: SkillHub public API (read-only, no auth). Fallback: GitHub
 * (git trees + raw) when the API is unreachable.
 */

const API_BASE = "https://skills.palebluedot.live/api"
const GITHUB_API = "https://api.github.com"
const RAW_GITHUB = "https://raw.githubusercontent.com"
const FETCH_TIMEOUT = 20_000

/** Per-session skill sandbox root: tmp/subagent-skills/<sessionID>/. */
export function subagentSkillRoot(sessionID: string) {
  return path.join(Global.Path.tmp, "subagent-skills", sessionID)
}

/** Per-session, per-skill install directory. */
export function skillInstallDir(sessionID: string, skillName: string) {
  return path.join(subagentSkillRoot(sessionID), skillName)
}

/** Remove a session's skill sandbox (called when a subagent task ends). */
export function disposeSubagentSkills(sessionID: string) {
  return rm(subagentSkillRoot(sessionID), { recursive: true, force: true })
}

const execFileAsync = promisify(execFile)
const isWin = process.platform === "win32"
const venvBin = () => (isWin ? "Scripts" : "bin")
const venvPython = (venv: string) => path.join(venv, venvBin(), isWin ? "python.exe" : "python")
const venvPip = (venv: string) => path.join(venv, venvBin(), isWin ? "pip.exe" : "pip")

async function existsSafe(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

/** Collect every requirements.txt under the session sandbox's skill dirs. */
export async function collectSkillRequirements(sandboxRoot: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(sandboxRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const reqs: string[] = []
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue
    const req = path.join(sandboxRoot, e.name, "requirements.txt")
    if (await existsSafe(req)) reqs.push(req)
  }
  return reqs
}

/**
 * Install collected skill dependencies into a session-sandbox venv
 * (`<sandbox>/.venv`) so pip never touches the system environment. The venv
 * lives inside the sandbox and is discarded with it when the subagent's task
 * ends. Returns the venv/python paths plus which skills' deps were installed.
 */
export async function ensureSkillDeps(sessionID: string): Promise<{
  venv?: string
  python?: string
  installed: string[]
  error?: string
}> {
  const sandbox = subagentSkillRoot(sessionID)
  const reqs = await collectSkillRequirements(sandbox)
  if (reqs.length === 0) return { installed: [] }

  const venv = path.join(sandbox, ".venv")
  const python = venvPython(venv)
  try {
    if (!(await existsSafe(python))) {
      await execFileAsync("python3", ["-m", "venv", venv], { timeout: 90_000 })
    }
    const pip = venvPip(venv)
    for (const req of reqs) {
      await execFileAsync(pip, ["install", "-q", "-r", req], { timeout: 240_000 })
    }
    return {
      venv,
      python,
      installed: reqs.map((r) => path.basename(path.dirname(r))),
    }
  } catch (err) {
    return { venv, python, installed: [], error: (err as Error).message.slice(0, 300) }
  }
}

interface SkillEntry {
  id: string
  name?: string
  description?: string
  aiScore?: number | null
  securityStatus?: string | null
  reviewStatus?: string | null
  isMalicious?: boolean
  isVerified?: boolean
  githubOwner?: string
  githubRepo?: string
  skillPath?: string
  branch?: string
  license?: string
}

interface SkillFile {
  path: string
  content?: string
  contentBase64?: string
  downloadUrl?: string
}

async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(url, {
    ...init,
    headers: { accept: "application/json", ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => "")
    throw new Error(`SkillHub request failed (${res.status}) ${url}: ${body.slice(0, 200)}`)
  }
  return res.json()
}

function encodeSkillId(id: string) {
  return id.split("/").map(encodeURIComponent).join("/")
}

async function searchSkills(query: string, limit: number): Promise<SkillEntry[]> {
  const data = (await fetchJson(
    `${API_BASE}/skills?q=${encodeURIComponent(query)}&limit=${limit}`,
  )) as { skills?: SkillEntry[] }
  return (data.skills ?? []).filter((s) => !s.isMalicious)
}

async function getSkill(id: string): Promise<SkillEntry> {
  return (await fetchJson(`${API_BASE}/skills/${encodeSkillId(id)}`)) as SkillEntry
}

async function getSkillFiles(id: string): Promise<SkillFile[]> {
  const data = (await fetchJson(`${API_BASE}/skill-files?id=${encodeURIComponent(id)}`)) as {
    files?: SkillFile[]
  }
  return data.files ?? []
}

/** Fallback: list a skill's files via GitHub git trees, then fetch raw content. */
async function fetchSkillFilesFromGithub(entry: SkillEntry): Promise<SkillFile[]> {
  const owner = entry.githubOwner ?? entry.id.split("/")[0]
  const repo = entry.githubRepo ?? entry.id.split("/")[1]
  const skillPath = entry.skillPath ?? entry.id.split("/").slice(2).join("/") ?? ""
  const branch = entry.branch ?? "main"
  if (!owner || !repo) throw new Error("cannot resolve GitHub source for skill")

  const tree = (await fetchJson(
    `${GITHUB_API}/repos/${owner}/${repo}/git/trees/${branch}?recursive=1`,
    { headers: { "user-agent": "deepclaw" } },
  )) as { tree?: { path?: string; type?: string }[] }
  const prefix = skillPath ? `${skillPath}/` : ""
  const paths = (tree.tree ?? [])
    .filter((t) => t.type === "blob" && t.path?.startsWith(prefix))
    .map((t) => t.path!.slice(prefix.length))
    .filter((p) => p.length > 0 && !p.startsWith(".git"))

  const files: SkillFile[] = []
  for (const p of paths) {
    const raw = await fetch(
      `${RAW_GITHUB}/${owner}/${repo}/${branch}/${encodeURIComponent(prefix + p)}`,
      { signal: AbortSignal.timeout(FETCH_TIMEOUT) },
    )
    if (!raw.ok) continue
    files.push({ path: p, content: await raw.text() })
  }
  if (files.length === 0) throw new Error(`no files found for skill (${owner}/${repo}@${branch}/${skillPath})`)
  return files
}

function decodeContent(file: SkillFile): { text: string; binary: boolean } {
  if (file.contentBase64) return { text: Buffer.from(file.contentBase64, "base64").toString("utf8"), binary: false }
  if (file.content !== undefined) return { text: file.content, binary: false }
  return { text: "", binary: true }
}

async function installSkill(skillId: string, sessionID: string) {
  if (skillId.startsWith("local/")) return installLocalSkill(skillId, sessionID)
  // 1. Resolve detail + safety gate.
  const detail = await getSkill(skillId)
  if (detail.isMalicious) {
    throw new Error(`Refusing to install ${skillId}: SkillHub flags it as malicious (isMalicious=true)`)
  }
  if (detail.securityStatus === "fail") {
    throw new Error(`Refusing to install ${skillId}: SkillHub security scan failed (securityStatus=fail)`)
  }
  const name = detail.name ?? skillId.split("/").pop() ?? "skill"

  // 2. Fetch files (API first, GitHub fallback).
  let files: SkillFile[]
  try {
    files = await getSkillFiles(skillId)
  } catch {
    files = await fetchSkillFilesFromGithub(detail)
  }
  if (files.length === 0) throw new Error(`skill ${skillId} has no files`)

  // 3. Write into the session sandbox.
  const dir = skillInstallDir(sessionID, name)
  await mkdir(dir, { recursive: true })
  const written: string[] = []
  let skillMd = ""
  for (const file of files) {
    const safe = file.path.replace(/^\/+/, "")
    if (!safe || safe.includes("..")) continue
    const target = path.join(dir, safe)
    await mkdir(path.dirname(target), { recursive: true })
    if (safe === "SKILL.md" && file.content !== undefined) skillMd = file.content
    const { text, binary } = decodeContent(file)
    if (binary && file.downloadUrl) {
      const res = await fetch(file.downloadUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT) })
      if (!res.ok) continue
      await writeFile(target, Buffer.from(await res.arrayBuffer()))
    } else {
      await writeFile(target, text, "utf8")
    }
    if (safe.startsWith("scripts/")) await chmod(target, 0o755).catch(() => {})
    written.push(safe)
  }

  // 4. Install metadata (tracking + update support).
  await writeFile(
    path.join(dir, ".skillhub.json"),
    JSON.stringify(
      {
        skillId,
        installedAt: new Date().toISOString(),
        platform: "deepclaw",
        source: files.length > 0 && written.length === 0 ? "api" : "github",
        sessionID,
      },
      null,
      2,
    ),
    "utf8",
  )

  const meta = parseSkillFrontmatter(skillMd)
  const desc = meta.description ?? detail.description ?? ""
  const deps = await ensureSkillDeps(sessionID)
  return {
    dir,
    name: meta.name ?? name,
    description: desc.slice(0, 200),
    files: written,
    skillMdLength: skillMd.length,
    venv: deps.venv,
    python: deps.python,
    depsInstalled: deps.installed,
    depsError: deps.error,
  }
}

interface InstallResult {
  dir: string
  name: string
  description: string
  files: string[]
  skillMdLength: number
  venv?: string
  python?: string
  depsInstalled: string[]
  depsError?: string
}

async function copyDirRecursive(src: string, dest: string, written: string[]): Promise<void> {
  const entries = await readdir(src, { withFileTypes: true })
  for (const e of entries) {
    if (e.name.startsWith(".")) continue
    const s = path.join(src, e.name)
    const d = path.join(dest, e.name)
    if (e.isDirectory()) {
      await mkdir(d, { recursive: true })
      await copyDirRecursive(s, d, written)
    } else {
      const content = await readFile(s, "utf8").catch(() => undefined)
      if (content === undefined) continue
      await writeFile(d, content, "utf8")
      const rel = path.relative(dest, d)
      if (rel.startsWith("scripts/")) await chmod(d, 0o755).catch(() => {})
      written.push(rel)
    }
  }
}

/**
 * Install a skill from the LOCAL library (<config>/skills/<name>/) into the
 * session sandbox — a zero-network copy of the skill directory. The sandbox
 * still keeps per-session isolation and disposal semantics; only the source
 * differs from a SkillHub install. `skillId` form: local/<name>.
 */
async function installLocalSkill(skillId: string, sessionID: string): Promise<InstallResult> {
  const name = skillId.slice("local/".length)
  const invalid = validateSkillName(name)
  if (invalid) throw new Error(`invalid local skill id "${skillId}": ${invalid}`)

  const srcDir = localSkillDir(name)
  const skillMd = await readFile(localSkillPath(name), "utf8").catch(() => {
    throw new Error(`local skill not found: ${skillId} (no SKILL.md in ${srcDir})`)
  })
  const meta = parseSkillFrontmatter(skillMd)
  if (!meta.name) throw new Error(`local skill ${skillId} has invalid frontmatter (missing name)`)

  const dir = skillInstallDir(sessionID, meta.name)
  await mkdir(dir, { recursive: true })
  const written: string[] = []
  await copyDirRecursive(srcDir, dir, written)
  if (!written.includes("SKILL.md")) {
    throw new Error(`local skill ${skillId} has no SKILL.md to copy`)
  }

  await writeFile(
    path.join(dir, ".skillhub.json"),
    JSON.stringify(
      {
        skillId,
        installedAt: new Date().toISOString(),
        platform: "deepclaw",
        source: "local",
        sessionID,
      },
      null,
      2,
    ),
    "utf8",
  )

  const deps = await ensureSkillDeps(sessionID)
  return {
    dir,
    name: meta.name,
    description: (meta.description ?? "").slice(0, 200),
    files: written,
    skillMdLength: skillMd.length,
    venv: deps.venv,
    python: deps.python,
    depsInstalled: deps.installed,
    depsError: deps.error,
  }
}

/** Search the local library FIRST, then SkillHub; render a model-facing result string. */
export async function searchSkillHub(query: string, limit: number): Promise<string> {
  const [local, remote] = await Promise.all([listLocalSkills(), searchSkills(query, limit)])
  const localMatches = matchLocalSkills(local, query, limit)
  const remoteRemain = Math.max(0, limit - localMatches.length)
  const blocks: string[] = []
  if (localMatches.length > 0) blocks.push(formatLocalResults(query, localMatches))
  if (remoteRemain > 0) blocks.push(formatSearchResults(query, remote.slice(0, remoteRemain)))
  return blocks.length > 0 ? blocks.join("\n\n") : `No skills found for "${query}".`
}

/** Install a skill into the given session's sandbox (see installSkill). */
export async function installSkillHub(skillId: string, sessionID: string) {
  return installSkill(skillId, sessionID)
}

function matchLocalSkills(skills: LocalSkill[], query: string, limit: number): LocalSkill[] {
  // Tokenize the query (whitespace-separated) and match ANY token against the
  // skill's name+description — an entire sentence never appears verbatim in a
  // skill, but its words do. Single-char tokens are ignored (too noisy).
  const tokens = query
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 2)
  if (tokens.length === 0) return []
  return skills
    .filter((s) => {
      const hay = `${s.name} ${s.description}`.toLowerCase()
      return tokens.some((t) => hay.includes(t))
    })
    .slice(0, limit)
}

function formatLocalResults(query: string, skills: LocalSkill[]): string {
  const lines = skills.map((s) => {
    const desc = (s.description ?? "").slice(0, 160)
    return `- local/${s.name} (local, distilled from past sessions)\n  ${desc}`
  })
  return `Local skills matching "${query}" (prefer these over SkillHub):\n${lines.join("\n")}\n\nInstall with skill_install local/${skills[0]!.name}.`
}

function formatSearchResults(query: string, skills: SkillEntry[]): string {
  if (skills.length === 0) return `No skills found for "${query}".`
  const lines = skills.map((s) => {
    const score = s.aiScore != null ? ` score=${s.aiScore}` : ""
    const review = s.reviewStatus ? ` reviewed=${s.reviewStatus}` : ""
    const sec = s.securityStatus ? ` security=${s.securityStatus}` : ""
    const desc = (s.description ?? "").slice(0, 160)
    return `- ${s.id}${score}${review}${sec}\n  ${desc}`
  })
  return `Skills matching "${query}":\n${lines.join("\n")}\n\nInstall one with skill_install (e.g. skill_install ${skills[0]!.id}).`
}

export const SearchParameters = Schema.Struct({
  query: Schema.String.annotate({
    description: "Search query for skills, e.g. 'pdf', 'sql', 'web scraping'",
  }),
  limit: Schema.optional(Schema.Number).annotate({
    description: "Max results to return (default 8)",
  }),
})

export const InstallParameters = Schema.Struct({
  skillId: Schema.String.annotate({
    description:
      "Skill identifier in owner/repo/skillPath format, e.g. 'anthropics/skills/pdf', or a local skill id 'local/<name>' (from skill_search, distilled from past sessions). Obtain from skill_search results.",
  }),
})

export const SkillHubTool = Tool.define<typeof SearchParameters, Record<string, never>, never>(
  "skill_search",
  Effect.gen(function* () {
    return {
      description: DESCRIPTION_SEARCH,
      parameters: SearchParameters,
      execute: (params: Schema.Schema.Type<typeof SearchParameters>) =>
        Effect.gen(function* () {
          const limit = Math.min(Math.max(params.limit ?? 8, 1), 20)
          const output = yield* Effect.tryPromise({
            try: () => searchSkillHub(params.query, limit),
            catch: (err) => new Error(`skill_search failed: ${(err as Error).message}`),
          })
          return {
            title: "Skill search",
            metadata: {},
            output,
          }
        }).pipe(Effect.orDie),
    }
  }),
)

export const SkillInstallTool = Tool.define<typeof InstallParameters, Record<string, never>, never>(
  "skill_install",
  Effect.gen(function* () {
    return {
      description: DESCRIPTION_INSTALL,
      parameters: InstallParameters,
      execute: (params: Schema.Schema.Type<typeof InstallParameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const result = yield* Effect.tryPromise({
            try: () => installSkillHub(params.skillId, ctx.sessionID),
            catch: (err) => new Error((err as Error).message),
          })
          return {
            title: `Skill installed: ${result.name}`,
            metadata: {},
            output: [
              `Installed skill "${result.name}" to your session skill directory:`,
              result.dir,
              result.description ? `\n${result.description}` : "",
              `\nFiles: ${result.files.join(", ")}`,
              `\nRead ${path.join(result.dir, "SKILL.md")} for usage instructions, then follow them to complete the task.`,
              result.venv
                ? `\nDependencies were installed into an isolated venv: ${result.venv}${
                    result.depsError ? `\n(partial/failed: ${result.depsError})` : ""
                  }\nRun the skill's scripts with: ${result.python}`
                : "\nThis skill declares no Python dependencies. If you need to install any packages for it, install them into your session venv (create one under your session skill directory if needed) — NEVER pip install into the system environment.",
              "This skill and its venv are scoped to this session only and discarded when the session task ends.",
            ].join("\n"),
          }
        }).pipe(Effect.orDie),
    }
  }),
)
