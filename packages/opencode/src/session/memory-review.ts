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
import { appendMemory, readCurrentMemory } from "@/tool/remember"
import PROMPT_REVIEW from "./prompt/memory-review.txt"

/**
 * Memory review (P2 learning engine, inspired by Hermes' nudge + background
 * review). Every `nudge_interval` user turns, a background task replays the
 * recent dialogue and asks the model what is worth recording into MEMORY.md /
 * USER.md. Implemented as a single standalone LLM call (like title generation):
 * no sub-session, no tools, no persistence side effects — the Hermes guardrails
 * (persist isolation, tool whitelist, iteration cap) are satisfied by
 * construction. `system: []` keeps the provider PROMPT as the cache prefix, so
 * the review inherits the parent session's prompt-cache prefix.
 *
 * Dependencies are injected (matches the opencode idiom of resolving services
 * at the layer top and closing over them) so `maybeTrigger` has R = never and
 * can be forked from the session loop without leaking service requirements.
 */

const DEFAULT_INTERVAL = 10
const MAX_DIALOGUE_CHARS = 4000
const MAX_MEMORY_CHARS = 2000

const CATEGORIES = ["user", "feedback", "project", "reference"] as const
type Category = (typeof CATEGORIES)[number]

export interface MemoryReviewDeps {
  readonly sessions: Session.Interface
  readonly agents: Agent.Interface
  readonly provider: Provider.Interface
  readonly config: Config.Interface
  readonly llm: LLM.Interface
}

export interface ReviewDecision {
  add: { content: string; category?: Category }[]
}

export function parseReview(text: string): ReviewDecision {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  const candidate = fenced ? fenced[1]! : text
  const start = candidate.indexOf("{")
  const end = candidate.lastIndexOf("}")
  if (start === -1 || end === -1 || end <= start) return { add: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1))
  } catch {
    return { add: [] }
  }
  if (typeof parsed !== "object" || parsed === null) return { add: [] }
  const add = (parsed as { add?: unknown }).add
  if (!Array.isArray(add)) return { add: [] }
  const items = add
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .map((item) => {
      const content = typeof item.content === "string" ? item.content.trim() : ""
      const category =
        typeof item.category === "string" && (CATEGORIES as readonly string[]).includes(item.category)
          ? (item.category as Category)
          : undefined
      return { content, category }
    })
    .filter((item) => item.content.length > 0)
  return { add: items }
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

function renderMemory(mem: { memory: string; user: string }): string {
  const sections: string[] = []
  if (mem.user) sections.push(`<user_profile>\n${mem.user.slice(-MAX_MEMORY_CHARS)}\n</user_profile>`)
  if (mem.memory) sections.push(`<project_memory>\n${mem.memory.slice(-MAX_MEMORY_CHARS)}\n</project_memory>`)
  return sections.length > 0 ? sections.join("\n") : "(empty)"
}

export function createMemoryReview(deps: MemoryReviewDeps) {
  const { sessions, agents, provider, config, llm } = deps
  // Session-scoped turn counter (module-level: shared across tests in a process).
  const turnCounts = new Map<string, number>()
  // Last turn a review actually ran (natural-pause bookkeeping).
  const lastTriggers = new Map<string, number>()

  const review = Effect.fn("MemoryReview.review")(function* (sessionID: SessionID, session: Session.Info) {
    const msgs = yield* sessions.messages({ sessionID, limit: 40 }).pipe(Effect.orDie)
    const lastUser = msgs.findLast((m) => m.info.role === "user")
    if (!lastUser || lastUser.info.role !== "user") return

    const agent = yield* agents.get(lastUser.info.agent ?? "build").pipe(Effect.option)
    if (Option.isNone(agent)) return
    const model = yield* provider.getModel(lastUser.info.model.providerID, lastUser.info.model.modelID).pipe(
      Effect.option,
    )
    if (Option.isNone(model)) return

    const mem = yield* Effect.promise(readCurrentMemory)
    const dialogue = renderDialogue(msgs)
    const messages: ModelMessage[] = [
      { role: "user", content: PROMPT_REVIEW },
      { role: "user", content: `<memory>\n${renderMemory(mem)}\n</memory>` },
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

    const decision = parseReview(text)
    yield* Effect.forEach(
      decision.add,
      (item) => Effect.promise(() => appendMemory(item.content, item.category)),
      { discard: true },
    )
    if (decision.add.length > 0) {
      yield* Effect.logInfo("memory review saved", {
        "session.id": sessionID,
        count: decision.add.length,
        "session.slug": session.slug,
      })
    }
  })

  const maybeTrigger = Effect.fn("MemoryReview.maybeTrigger")(function* (input: { sessionID: SessionID }) {
    const cfg = yield* config.get()
    const interval = cfg.memory?.nudge_interval ?? DEFAULT_INTERVAL
    if (interval <= 0) return

    const session = yield* sessions.get(input.sessionID).pipe(Effect.option)
    if (Option.isNone(session)) return
    if (session.value.parentID) return // only top-level sessions review

    const count = (turnCounts.get(input.sessionID) ?? 0) + 1
    turnCounts.set(input.sessionID, count)
    if (count % interval !== 0) return

    // Natural-pause trigger (borrowed from Claude's SessionMemory): while the
    // last assistant turn ended in tool calls the dialogue is mid-work and
    // extracts poorly — skip the review and retry on the next interval.
    // Forced fallback: trigger anyway after interval*3 turns regardless.
    const lastTriggered = lastTriggers.get(input.sessionID) ?? 0
    if (count - lastTriggered < interval * 3) {
      const msgs = yield* sessions.messages({ sessionID: input.sessionID, limit: 5 }).pipe(Effect.option)
      if (Option.isSome(msgs)) {
        const lastAssistant = msgs.value.findLast((m) => m.info.role === "assistant")
        if (lastAssistant && lastAssistant.parts.some((p) => p.type === "tool")) return // mid-work: pause
      }
    }
    lastTriggers.set(input.sessionID, count)

    yield* review(input.sessionID, session.value)
  })

  return {
    maybeTrigger,
    resetCountersForTest: () => {
      turnCounts.clear()
      lastTriggers.clear()
    },
    setCountForTest: (id: string, n: number) => turnCounts.set(id, n),
  }
}

export type MemoryReview = ReturnType<typeof createMemoryReview>
