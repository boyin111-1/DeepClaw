import { Effect } from "effect"
import * as Stream from "effect/Stream"
import type { ModelMessage } from "ai"
import { LLMEvent } from "@opencode-ai/llm"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import type { Agent } from "@/agent/agent"
import type { Provider } from "@/provider/provider"
import type { LLM } from "./llm"
import { loadSnapshot, type MemorySnapshot } from "@/tool/remember"
import { MessageID, SessionID } from "./schema"
import { buildManifest, parseEntries, renderEntries } from "@/tool/memory-entries"
import PROMPT_SELECT from "./prompt/memory-select.txt"

/**
 * Memory selector — Claude Code's "LLM selector retrieval" (memdir
 * findRelevantMemories) adapted to DeepClaw's flat two-file memory format and
 * cache-prefix constraints.
 *
 * The selector runs ONCE per process (results are frozen by the caller,
 * mirroring loadSnapshot's byte-stable injection) and picks the ≤5 highest
 * cross-session-value entries from the manifest, so the injected <memory>
 * block stays small and prioritizes what matters. It is a value-rank, not a
 * per-query retrieval: a per-turn query would break the frozen prefix.
 *
 * Guardrails (same as the memory/skill reviews): standalone LLM call, no
 * tools, no side effects; failure degrades to injecting everything (the
 * pre-selector behavior). No selection needed when the library is small.
 */

export interface MemorySelectDeps {
  readonly llm: LLM.Interface
}

export const MAX_SELECTED = 5

export interface SelectDecision {
  selected: number[]
}

export function parseSelectDecision(text: string): SelectDecision {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  const candidate = fenced ? fenced[1]! : text
  const start = candidate.indexOf("{")
  const end = candidate.lastIndexOf("}")
  if (start === -1 || end === -1 || end <= start) return { selected: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1))
  } catch {
    return { selected: [] }
  }
  if (typeof parsed !== "object" || parsed === null) return { selected: [] }
  const selected = (parsed as { selected?: unknown }).selected
  if (!Array.isArray(selected)) return { selected: [] }
  return {
    selected: selected.filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0),
  }
}

export function createMemorySelector(deps: MemorySelectDeps) {
  const { llm } = deps

  const select = Effect.fn("MemorySelector.select")(function* (agent: Agent.Info, model: Provider.Model) {
    const snap = yield* Effect.promise(loadSnapshot)
    const userEntries = parseEntries(snap.user)
    const memoryEntries = parseEntries(snap.memory)
    const all = [...userEntries, ...memoryEntries]
    // Small library: injection is cheap, no selector call needed.
    if (all.length === 0) return undefined
    if (all.length <= MAX_SELECTED) return snap

    // Everything below is fallible; any failure (network, malformed stream,
    // defects) degrades to the pre-selector behavior: inject all.
    const picked = yield* Effect.gen(function* () {
      // Synthetic user: the selector is not tied to a real turn; it runs once
      // per process for the frozen prefix, so cache inheritance is irrelevant.
      // (MessageID/SessionID make() validate their prefixes.)
      const syntheticUser: SessionV1.User = {
        id: MessageID.make("msg_memory-selector"),
        sessionID: SessionID.make("sess_memory-selector"),
        role: "user",
        time: { created: Date.now() },
        model: { providerID: model.providerID, modelID: model.id },
        agent: agent.name,
      }

      const manifest = buildManifest(all)
      const messages: ModelMessage[] = [
        { role: "user", content: PROMPT_SELECT },
        { role: "user", content: `<memory_manifest>\n${manifest.join("\n")}\n</memory_manifest>` },
      ]

      const text = yield* llm
        .stream({
          agent,
          user: syntheticUser,
          system: [],
          small: false,
          tools: {},
          model,
          sessionID: "sess_memory-selector",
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

      const { selected } = parseSelectDecision(text)
      if (selected.length === 0) return undefined // model found nothing worth keeping

      const pickedIndices = new Set(selected.slice(0, MAX_SELECTED))
      const pickedUser = userEntries.filter((_, i) => pickedIndices.has(i))
      const offset = userEntries.length
      const pickedMemory = memoryEntries.filter((_, i) => pickedIndices.has(offset + i))
      if (pickedUser.length + pickedMemory.length === 0) return undefined
      return {
        memory: renderEntries(pickedMemory),
        user: renderEntries(pickedUser),
      }
    }).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
      Effect.catchDefect(() => Effect.succeed(undefined)),
    )

    return picked ?? snap
  })

  // Externally-facing select: error/defect channels fully normalized so the
  // caller (SystemPrompt.memory, R=never) can freeze the result.
  const safeSelect = (agent: Agent.Info, model: Provider.Model): Effect.Effect<MemorySnapshot | undefined, never, never> =>
    select(agent, model).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
      Effect.catchDefect(() => Effect.succeed(undefined)),
    )

  return { select: safeSelect }
}

export type MemorySelector = ReturnType<typeof createMemorySelector>
