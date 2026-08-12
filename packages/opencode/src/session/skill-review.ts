import { Effect, Option } from "effect"
import * as Stream from "effect/Stream"
import type { ModelMessage } from "ai"
import { LLMEvent } from "@opencode-ai/llm"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import type { Agent } from "@/agent/agent"
import type { Config } from "@/config/config"
import type { Provider } from "@/provider/provider"
import type { LLM } from "./llm"
import type { Session } from "./session"
import { SessionID } from "./schema"
import { listLocalSkills, saveLocalSkill, validateSkillName } from "@/tool/local-skills"
import PROMPT_REVIEW from "./prompt/skill-review.txt"

/**
 * Skill review (P4 learning engine, the Hermes P4 counterpart to the P2 memory
 * review). Every `skill_interval` user turns, a background task replays the
 * recent dialogue and asks the model to distill HIGH-CONFIDENCE, cross-task
 * reusable patterns into the local skill library (<config>/skills/). Skills
 * land in the exact config-dir pattern the built-in Skill discovery scans, so
 * they become available to the main agent (skill tool) and to subagents
 * (skill_search ranks local first) in future sessions.
 *
 * Same guardrails as the memory review: a single standalone LLM call — no
 * sub-session, no tools, no dialogue persistence — `system: []` keeps the
 * provider PROMPT as the cache prefix, so the review inherits the parent
 * session's prompt-cache prefix. Same-name collisions are skipped, never
 * overwritten (high-confidence review is the gate).
 */

const DEFAULT_INTERVAL = 30
const MAX_DIALOGUE_CHARS = 6000
const MAX_LOCAL_LIST = 30

export interface SkillReviewDeps {
  readonly sessions: Session.Interface
  readonly agents: Agent.Interface
  readonly provider: Provider.Interface
  readonly config: Config.Interface
  readonly llm: LLM.Interface
}

export interface SkillReviewDecision {
  save: { name: string; description: string; content: string }[]
}

export function parseSkillReview(text: string): SkillReviewDecision {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  const candidate = fenced ? fenced[1]! : text
  const start = candidate.indexOf("{")
  const end = candidate.lastIndexOf("}")
  if (start === -1 || end === -1 || end <= start) return { save: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1))
  } catch {
    return { save: [] }
  }
  if (typeof parsed !== "object" || parsed === null) return { save: [] }
  const save = (parsed as { save?: unknown }).save
  if (!Array.isArray(save)) return { save: [] }
  const items = save
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .map((item) => {
      const name = typeof item.name === "string" ? item.name.trim() : ""
      const description = typeof item.description === "string" ? item.description.trim() : ""
      const content = typeof item.content === "string" ? item.content.trim() : ""
      return { name, description, content }
    })
    .filter((item) => item.name && item.description && item.content && !validateSkillName(item.name))
  return { save: items }
}

export function renderDialogue(msgs: SessionV1.WithParts[]): string {
  const lines: string[] = []
  for (const msg of msgs) {
    const texts = msg.parts
      .filter((p): p is SessionV1.TextPart => p.type === "text" && !("synthetic" in p && p.synthetic))
      .map((p) => p.text)
    if (texts.length === 0) continue
    const role = msg.info.role === "assistant" ? "assistant" : "user"
    lines.push(`${role}: ${texts.join(" ")}`)
  }
  const joined = lines.join("\n")
  if (joined.length <= MAX_DIALOGUE_CHARS) return joined
  return "…" + joined.slice(-MAX_DIALOGUE_CHARS)
}

export function renderExistingSkills(list: { name: string; description: string }[]): string {
  if (list.length === 0) return "(none)"
  const shown = list.slice(0, MAX_LOCAL_LIST)
  const lines = shown.map((s) => `- ${s.name}: ${s.description || "(no description)"}`)
  if (list.length > shown.length) lines.push(`… and ${list.length - shown.length} more`)
  return lines.join("\n")
}

export function createSkillReview(deps: SkillReviewDeps) {
  const { sessions, agents, provider, config, llm } = deps
  // Session-scoped turn counter (module-level: shared across tests in a process).
  const turnCounts = new Map<string, number>()

  const review = Effect.fn("SkillReview.review")(function* (sessionID: SessionID, session: Session.Info) {
    yield* Effect.logInfo("skill review started", { "session.id": sessionID })
    const msgs = yield* sessions.messages({ sessionID, limit: 60 }).pipe(Effect.orDie)
    const lastUser = msgs.findLast((m) => m.info.role === "user")
    if (!lastUser || lastUser.info.role !== "user") return

    const agent = yield* agents.get(lastUser.info.agent ?? "build").pipe(Effect.option)
    if (Option.isNone(agent)) return
    const model = yield* provider.getModel(lastUser.info.model.providerID, lastUser.info.model.modelID).pipe(
      Effect.option,
    )
    if (Option.isNone(model)) return

    const existing = yield* Effect.promise(listLocalSkills)
    const dialogue = renderDialogue(msgs)
    const messages: ModelMessage[] = [
      { role: "user", content: PROMPT_REVIEW },
      { role: "user", content: `<existing_skills>\n${renderExistingSkills(existing)}\n</existing_skills>` },
      { role: "user", content: `<dialogue>\n${dialogue}\n</dialogue>` },
    ]

    const text = yield* llm
      .stream({
        agent: agent.value,
        user: lastUser.info,
        system: [],
        small: false,
        tools: {},
        model: model.value,
        sessionID,
        retries: 1,
        messages,
      })
      .pipe(
        Stream.filter(LLMEvent.is.textDelta),
        Stream.map((e) => e.text),
        Stream.mkString,
        Effect.orDie,
      )

    const decision = parseSkillReview(text)
    const results = yield* Effect.forEach(
      decision.save,
      (item) => Effect.promise(() => saveLocalSkill(item)),
      { discard: false },
    )
    const saved = results.filter((r) => r.saved).length
    const skipped = results.filter((r) => r.skipped).length
    if (saved > 0) {
      yield* Effect.logInfo("skill review saved", {
        "session.id": sessionID,
        saved,
        skipped,
        "session.slug": session.slug,
      })
    }
  })

  const maybeTrigger = Effect.fn("SkillReview.maybeTrigger")(function* (input: { sessionID: SessionID }) {
    const cfg = yield* config.get()
    const interval = cfg.memory?.skill_interval ?? DEFAULT_INTERVAL
    if (interval <= 0) return

    const session = yield* sessions.get(input.sessionID).pipe(Effect.option)
    if (Option.isNone(session)) return
    if (session.value.parentID) return // only top-level sessions review

    const count = (turnCounts.get(input.sessionID) ?? 0) + 1
    turnCounts.set(input.sessionID, count)
    if (count % interval !== 0) return

    yield* review(input.sessionID, session.value)
  })

  return { maybeTrigger, resetCountersForTest: () => turnCounts.clear(), setCountForTest: (id: string, n: number) => turnCounts.set(id, n) }
}

export type SkillReview = ReturnType<typeof createSkillReview>
