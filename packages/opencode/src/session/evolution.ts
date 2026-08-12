import { Effect, Option } from "effect"
import * as Stream from "effect/Stream"
import type { ModelMessage } from "ai"
import { LLMEvent } from "@opencode-ai/llm"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { Global } from "@opencode-ai/core/global"
import { appendFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import type { Agent } from "@/agent/agent"
import type { Config } from "@/config/config"
import type { Provider } from "@/provider/provider"
import type { LLM } from "./llm"
import type { Session } from "./session"
import { MessageID, SessionID } from "./schema"
import PROMPT_EVOLUTION from "./prompt/evolution.txt"

/**
 * Parameter evolution (ported from DeepClaw py's evolution/engine.py, the
 * parameter-level half — code-level self-modification was judged
 * experimental-only). Every `evolution.interval` sessions (0 = off), a
 * background task analyzes recent session metrics and proposes small, bounded
 * adjustments to harness parameters; applied via Config.update with a versioned
 * snapshot for rollback.
 *
 * Same guardrails as the memory/skill reviews: standalone LLM call, no tools,
 * `system: []` keeps the provider PROMPT as the cache prefix. `old` values are
 * always overwritten with the actual current values; only whitelisted
 * parameters inside PARAM_BOUNDS are ever touched.
 */

export interface EvolutionDeps {
  readonly sessions: Session.Interface
  readonly agents: Agent.Interface
  readonly provider: Provider.Interface
  readonly config: Config.Interface
  readonly llm: LLM.Interface
}

/** Whitelisted, bounded harness parameters the engine may adjust. */
export const PARAM_BOUNDS: Record<string, { lo: number; hi: number }> = {
  "compaction.tail_turns": { lo: 1, hi: 5 },
  "compaction.preserve_recent_tokens": { lo: 2_000, hi: 12_000 },
  "compaction.micro_threshold": { lo: 0.5, hi: 0.95 },
  "compaction.reserved": { lo: 5_000, hi: 30_000 },
  subagent_depth: { lo: 1, hi: 3 },
  "memory.nudge_interval": { lo: 5, hi: 50 },
  "memory.skill_interval": { lo: 10, hi: 200 },
}

export function currentHarnessParams(cfg: ConfigV1.Info): Record<string, number> {
  return {
    "compaction.tail_turns": cfg.compaction?.tail_turns ?? 2,
    "compaction.preserve_recent_tokens": cfg.compaction?.preserve_recent_tokens ?? 5_000,
    "compaction.micro_threshold": cfg.compaction?.micro_threshold ?? 0.75,
    "compaction.reserved": cfg.compaction?.reserved ?? 20_000,
    subagent_depth: cfg.subagent_depth ?? 2,
    "memory.nudge_interval": cfg.memory?.nudge_interval ?? 10,
    "memory.skill_interval": cfg.memory?.skill_interval ?? 30,
  }
}

export interface EvolutionChange {
  param: string
  old: number
  new: number
  reason: string
}

export interface EvolutionDecision {
  analysis: string
  changes: EvolutionChange[]
  description: string
}

export function parseEvolution(text: string): EvolutionDecision {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  const candidate = fenced ? fenced[1]! : text
  const start = candidate.indexOf("{")
  const end = candidate.lastIndexOf("}")
  if (start === -1 || end === -1 || end <= start) return { analysis: "", changes: [], description: "" }
  let parsed: unknown
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1))
  } catch {
    return { analysis: "", changes: [], description: "" }
  }
  if (typeof parsed !== "object" || parsed === null) return { analysis: "", changes: [], description: "" }
  const obj = parsed as { analysis?: unknown; changes?: unknown; description?: unknown }
  const changes = Array.isArray(obj.changes)
    ? obj.changes
        .filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null)
        .map((c) => ({
          param: typeof c.param === "string" ? c.param : "",
          old: typeof c.old === "number" ? c.old : NaN,
          new: typeof c.new === "number" ? c.new : NaN,
          reason: typeof c.reason === "string" ? c.reason : "",
        }))
        .filter((c) => c.param && Number.isFinite(c.old) && Number.isFinite(c.new))
    : []
  return {
    analysis: typeof obj.analysis === "string" ? obj.analysis : "",
    changes,
    description: typeof obj.description === "string" ? obj.description : "",
  }
}

/**
 * Apply whitelisted, bounded changes onto a config copy. `old` values from the
 * model are ignored (current values always win); unknown params are skipped.
 */
export function applyChanges(cfg: ConfigV1.Info, changes: EvolutionChange[]): ConfigV1.Info {
  const next = structuredClone(cfg)
  for (const c of changes) {
    const bounds = PARAM_BOUNDS[c.param]
    if (!bounds) continue
    if (!Number.isFinite(c.new)) continue
    const clamped = Math.min(bounds.hi, Math.max(bounds.lo, c.new))
    if (c.param === "subagent_depth") {
      next.subagent_depth = Math.round(clamped)
      continue
    }
    const [section, key] = c.param.split(".")
    if (section === "compaction") {
      next.compaction = {
        ...(next.compaction ?? {}),
        [key]: key === "micro_threshold" ? clamped : Math.round(clamped),
      }
    } else if (section === "memory") {
      next.memory = { ...(next.memory ?? {}), [key]: Math.round(clamped) }
    }
  }
  return next
}

// ---- metrics ----

export interface SessionMetrics {
  timestamp: string
  sessionID: string
  agent: string
  model: string
  inputTokens: number
  outputTokens: number
  cacheRead: number
  toolCalls: number
  errors: number
  compacted: boolean
}

export function evolutionMetricsDir() {
  return path.join(Global.Path.data, "evolution", "metrics")
}

export function evolutionVersionsDir() {
  return path.join(Global.Path.data, "evolution", "versions")
}

export async function recordMetrics(metrics: SessionMetrics): Promise<void> {
  const dir = evolutionMetricsDir()
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, `${new Date().toISOString().slice(0, 10)}.jsonl`)
  await appendFile(file, JSON.stringify(metrics) + "\n", "utf8")
}

/** Plain-text summary of the most recent `limit` metric entries (LLM input). */
export async function getMetricsSummary(limit = 20): Promise<string> {
  let files: string[] = []
  try {
    files = (await readdir(evolutionMetricsDir()))
      .filter((f) => f.endsWith(".jsonl"))
      .sort()
      .reverse()
  } catch {
    return "(no metrics yet)"
  }
  const rows: Record<string, unknown>[] = []
  for (const f of files) {
    const content = await readFile(path.join(evolutionMetricsDir(), f), "utf8").catch(() => "")
    for (const line of content.split("\n").filter(Boolean)) {
      try {
        rows.push(JSON.parse(line) as Record<string, unknown>)
      } catch {
        // skip malformed lines
      }
    }
    if (rows.length >= limit) break
  }
  const recent = rows.slice(-limit)
  if (recent.length === 0) return "(no metrics yet)"
  const avg = (k: string) =>
    Math.round(recent.reduce((s, m) => s + (Number(m[k]) || 0), 0) / recent.length)
  const totalErrors = recent.reduce((s, m) => s + (Number(m.errors) || 0), 0)
  const compactions = recent.filter((m) => m.compacted).length
  const lines = recent.map(
    (m) =>
      `- ${String(m.timestamp)} [${String(m.agent)}/${String(m.model)}] in=${m.inputTokens} out=${m.outputTokens} cache=${m.cacheRead} tools=${m.toolCalls} errors=${m.errors} compacted=${m.compacted}`,
  )
  return `${lines.join("\n")}\n\nSummary (last ${recent.length} sessions): avg input ${avg("inputTokens")}, avg output ${avg("outputTokens")}, avg cache read ${avg("cacheRead")}, avg tools ${avg("toolCalls")}, total errors ${totalErrors}, compactions ${compactions}`
}

// ---- versions ----

export interface EvolutionVersion {
  versionId: string
  created: string
  description: string
  before: Record<string, number>
  after: Record<string, number>
  changes: EvolutionChange[]
}

let versionSeq = 0

export async function saveVersion(input: {
  description: string
  before: Record<string, number>
  after: Record<string, number>
  changes: EvolutionChange[]
}): Promise<string> {
  const dir = evolutionVersionsDir()
  await mkdir(dir, { recursive: true })
  // ISO timestamp is ms-precision; two saves in the same ms would collide, so
  // append a monotonic sequence (never overwrite a prior snapshot).
  versionSeq++
  const versionId = `v_${new Date().toISOString().replace(/[:.]/g, "-")}_${versionSeq}`
  const version: EvolutionVersion = {
    versionId,
    created: new Date().toISOString(),
    ...input,
  }
  await writeFile(path.join(dir, `${versionId}.json`), JSON.stringify(version, null, 2) + "\n", "utf8")
  return versionId
}

export async function listVersions(): Promise<EvolutionVersion[]> {
  let files: string[] = []
  try {
    files = (await readdir(evolutionVersionsDir()))
      .filter((f) => f.startsWith("v_") && f.endsWith(".json"))
      .sort()
      .reverse()
  } catch {
    return []
  }
  const versions: EvolutionVersion[] = []
  for (const f of files) {
    try {
      versions.push(JSON.parse(await readFile(path.join(evolutionVersionsDir(), f), "utf8")) as EvolutionVersion)
    } catch {
      // skip malformed versions
    }
  }
  return versions
}

export function createEvolution(deps: EvolutionDeps) {
  const { sessions, agents, provider, config, llm } = deps
  // Session-scoped counter (module-level: shared across tests in a process).
  const counters = new Map<string, number>()

  const review = Effect.fn("Evolution.review")(function* (sessionID: SessionID, session: Session.Info) {
    const msgs = yield* sessions.messages({ sessionID, limit: 60 }).pipe(Effect.orDie)
    const lastUser = msgs.findLast((m) => m.info.role === "user")
    if (!lastUser || lastUser.info.role !== "user") return

    const agent = yield* agents.get(lastUser.info.agent ?? "build").pipe(Effect.option)
    if (Option.isNone(agent)) return
    const model = yield* provider.getModel(lastUser.info.model.providerID, lastUser.info.model.modelID).pipe(
      Effect.option,
    )
    if (Option.isNone(model)) return

    const cfg = yield* config.get()
    const metrics = yield* Effect.promise(() => getMetricsSummary(20))
    const params = currentHarnessParams(cfg)

    const syntheticUser: SessionV1.User = {
      id: MessageID.make("msg_evolution"),
      sessionID: SessionID.make("sess_evolution"),
      role: "user",
      time: { created: Date.now() },
      model: { providerID: lastUser.info.model.providerID, modelID: lastUser.info.model.modelID },
      agent: agent.value.name,
    }
    const messages: ModelMessage[] = [
      { role: "user", content: PROMPT_EVOLUTION },
      { role: "user", content: `<metrics>\n${metrics}\n</metrics>` },
      { role: "user", content: `<params>\n${JSON.stringify(params, null, 2)}\n</params>` },
    ]

    const text = yield* llm
      .stream({
        agent: agent.value,
        user: syntheticUser,
        system: [],
        small: false,
        tools: {},
        model: model.value,
        sessionID: "sess_evolution",
        retries: 1,
        messages,
      })
      .pipe(
        Stream.filter(LLMEvent.is.textDelta),
        Stream.map((e) => e.text),
        Stream.mkString,
        Effect.catch(() => Effect.succeed("")),
        Effect.catchDefect(() => Effect.succeed("")),
      )

    const decision = parseEvolution(text)
    if (decision.changes.length === 0) {
      yield* Effect.logInfo("evolution: no changes proposed", { "session.id": sessionID })
      return
    }
    const next = applyChanges(cfg, decision.changes)
    const after = currentHarnessParams(next)
    yield* config.update(next)
    const versionId = yield* Effect.promise(() =>
      saveVersion({
        description: decision.description || "parameter evolution",
        before: params,
        after,
        changes: decision.changes,
      }),
    )
    yield* Effect.logInfo("evolution applied", {
      "session.id": sessionID,
      "session.slug": session.slug,
      versionId,
      changes: decision.changes.map((c) => `${c.param}: ${c.old} → ${after[c.param] ?? c.new}`).join(", "),
    })
  })

  const maybeTrigger = Effect.fn("Evolution.maybeTrigger")(function* (input: { sessionID: SessionID }) {
    const cfg = yield* config.get()
    const interval = cfg.evolution?.interval ?? 0
    if (interval <= 0) return

    const session = yield* sessions.get(input.sessionID).pipe(Effect.option)
    if (Option.isNone(session)) return
    if (session.value.parentID) return // only top-level sessions

    const count = (counters.get(input.sessionID) ?? 0) + 1
    counters.set(input.sessionID, count)
    if (count % interval !== 0) return

    yield* review(input.sessionID, session.value)
  })

  const recordSessionMetrics = Effect.fn("Evolution.recordSessionMetrics")(function* (input: {
    sessionID: SessionID
  }) {
    const msgsOpt = yield* sessions
      .messages({ sessionID: input.sessionID, limit: 40 })
      .pipe(Effect.option)
    if (Option.isNone(msgsOpt)) return
    const msgs = msgsOpt.value
    if (msgs.length === 0) return
    const lastUser = msgs.findLast((m) => m.info.role === "user")
    // Real reply, not the compaction summary (mode="compaction"): the summary
    // carries negligible tokens and would skew the metrics.
    const lastAssistant = msgs.findLast(
      (m) => m.info.role === "assistant" && m.info.mode !== "compaction",
    )
    if (!lastUser || !lastAssistant) return
    // findLast predicate guarantees the roles; cast for the union discriminator.
    const userInfo = lastUser.info as SessionV1.User
    const assistantInfo = lastAssistant.info as SessionV1.Assistant
    let toolCalls = 0
    let errors = 0
    let compacted = false
    for (const m of msgs) {
      if (m.info.role === "assistant" && m.info.mode === "compaction") compacted = true
      for (const p of m.parts) {
        if (p.type === "tool") {
          toolCalls++
          if (p.state.status === "error") errors++
        }
        if (p.type === "compaction") compacted = true
      }
    }
    const t = assistantInfo.tokens
    yield* Effect.promise(() =>
      recordMetrics({
        timestamp: new Date().toISOString(),
        sessionID: input.sessionID,
        agent: userInfo.agent,
        model: `${userInfo.model.providerID}/${userInfo.model.modelID}`,
        inputTokens: t.input,
        outputTokens: t.output,
        cacheRead: t.cache.read,
        toolCalls,
        errors,
        compacted,
      }),
    )
  })

  return { maybeTrigger, recordMetrics: recordSessionMetrics, resetCountersForTest: () => counters.clear() }
}

export type Evolution = ReturnType<typeof createEvolution>
