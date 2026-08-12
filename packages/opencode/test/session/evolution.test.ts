import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdir, readFile, rm } from "node:fs/promises"
import { Effect, Stream } from "effect"
import { LLMEvent } from "@opencode-ai/llm"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import {
  applyChanges,
  createEvolution,
  currentHarnessParams,
  evolutionMetricsDir,
  evolutionVersionsDir,
  getMetricsSummary,
  listVersions,
  PARAM_BOUNDS,
  parseEvolution,
  recordMetrics,
  saveVersion,
  type EvolutionDeps,
} from "@/session/evolution"
import { SessionID } from "@/session/schema"

const SID = SessionID.make("sess-evolution")
const textDelta = (text: string): LLMEvent => ({ type: "text-delta", id: "t", text } as LLMEvent)

function userMsg(text: string): SessionV1.WithParts {
  return {
    info: {
      id: "user-1",
      sessionID: SID,
      role: "user",
      time: { created: 1 },
      model: { providerID: "deepseek", modelID: "deepseek-v4-flash" },
      agent: "build",
    },
    parts: [{ type: "text", text }],
  } as unknown as SessionV1.WithParts
}

const baseCfg = {
  compaction: { tail_turns: 2, micro_threshold: 0.75 },
  subagent_depth: 2,
  memory: { nudge_interval: 10, skill_interval: 30 },
}

function makeDeps(options: { interval?: number; llmText?: string }) {
  const llmCalls: Array<Record<string, unknown>> = []
  const config = {
    get: () => Effect.succeed({ evolution: { interval: options.interval ?? 1 }, ...baseCfg }),
    update: (next: unknown) => {
      configUpdates.push(next)
      return Effect.succeed(undefined)
    },
  }
  const configUpdates: unknown[] = []
  const sessions = {
    get: (id: string) => Effect.succeed({ id, parentID: null, slug: "test" }),
    messages: () => Effect.succeed([userMsg("hi")]),
  }
  const agents = {
    get: (name: string) => Effect.succeed({ name }),
  }
  const provider = {
    getModel: (providerID: string, modelID: string) => Effect.succeed({ id: modelID, providerID }),
  }
  const llm = {
    stream: (input: Record<string, unknown>) => {
      llmCalls.push(input)
      return Stream.make(textDelta(options.llmText ?? '{"analysis":"","changes":[],"description":""}'))
    },
  }
  const evolution = createEvolution({ sessions, agents, provider, config, llm } as unknown as EvolutionDeps)
  return { evolution, llmCalls, configUpdates }
}

const run = <A>(effect: Effect.Effect<A, never, never>) => Effect.runPromise(effect)

describe("evolution parseEvolution", () => {
  it("parses bare JSON and fenced blocks", () => {
    const d = parseEvolution(
      '{"analysis":"context hot","changes":[{"param":"compaction.tail_turns","old":2,"new":3,"reason":"x"}],"description":"bump tail"}',
    )
    expect(d.changes).toEqual([
      { param: "compaction.tail_turns", old: 2, new: 3, reason: "x" },
    ])
    expect(d.description).toBe("bump tail")
    expect(parseEvolution('```json\n{"changes":[]}\n```').changes).toEqual([])
  })

  it("tolerates garbage and filters malformed changes", () => {
    expect(parseEvolution("nothing to adjust").changes).toEqual([])
    expect(
      parseEvolution('{"changes":[{"param":"x","old":"a","new":1},{"param":"y","old":1,"new":"b"},42]}').changes,
    ).toEqual([])
  })
})

describe("evolution applyChanges", () => {
  it("clamps to bounds and ignores unknown params", () => {
    const cfg = {} as never
    const next = applyChanges(cfg, [
      { param: "compaction.tail_turns", old: 2, new: 99, reason: "" }, // clamp hi=5
      { param: "memory.nudge_interval", old: 10, new: 1, reason: "" }, // clamp lo=5
      { param: "not.whitelisted", old: 1, new: 2, reason: "" }, // ignored
    ])
    expect((next as any).compaction.tail_turns).toBe(5)
    expect((next as any).memory.nudge_interval).toBe(5)
    expect((next as any).not).toBeUndefined()
  })

  it("keeps old values untouched (current values win)", () => {
    const cfg = { compaction: { tail_turns: 2 } } as never
    const next = applyChanges(cfg, [{ param: "compaction.tail_turns", old: 99, new: 4, reason: "" }])
    expect((next as any).compaction.tail_turns).toBe(4) // old ignored, new applied
  })

  it("exposes bounds for every whitelisted param", () => {
    for (const [param, b] of Object.entries(PARAM_BOUNDS)) {
      expect(b.lo).toBeLessThan(b.hi)
      expect(currentHarnessParams({} as never)[param]).toBeDefined()
    }
  })
})

describe("evolution metrics + versions (real fs)", () => {
  beforeEach(async () => {
    await rm(evolutionMetricsDir(), { recursive: true, force: true })
    await rm(evolutionVersionsDir(), { recursive: true, force: true })
    await mkdir(evolutionMetricsDir(), { recursive: true })
    await mkdir(evolutionVersionsDir(), { recursive: true })
  })

  afterEach(async () => {
    await rm(evolutionMetricsDir(), { recursive: true, force: true })
    await rm(evolutionVersionsDir(), { recursive: true, force: true })
  })

  it("records metrics and builds a summary", async () => {
    await recordMetrics({
      timestamp: "2026-08-12T00:00:00.000Z",
      sessionID: SID,
      agent: "build",
      model: "deepseek/deepseek-v4-flash",
      inputTokens: 10_000,
      outputTokens: 500,
      cacheRead: 9_000,
      toolCalls: 3,
      errors: 1,
      compacted: true,
    })
    await recordMetrics({
      timestamp: "2026-08-12T01:00:00.000Z",
      sessionID: SID,
      agent: "build",
      model: "deepseek/deepseek-v4-flash",
      inputTokens: 20_000,
      outputTokens: 1_000,
      cacheRead: 19_000,
      toolCalls: 5,
      errors: 0,
      compacted: false,
    })
    const summary = await getMetricsSummary(20)
    expect(summary).toContain("in=10000")
    expect(summary).toContain("avg input 15000")
    expect(summary).toContain("total errors 1")
    expect(summary).toContain("compactions 1")
  })

  it("saves versions and lists them newest first", async () => {
    await saveVersion({
      description: "first",
      before: { "compaction.tail_turns": 2 },
      after: { "compaction.tail_turns": 3 },
      changes: [{ param: "compaction.tail_turns", old: 2, new: 3, reason: "x" }],
    })
    await saveVersion({
      description: "second",
      before: { "compaction.tail_turns": 3 },
      after: { "compaction.tail_turns": 4 },
      changes: [],
    })
    const versions = await listVersions()
    expect(versions.length).toBe(2)
    expect(versions[0]!.description).toBe("second")
    const file = await readFile(`${evolutionVersionsDir()}/${versions[0]!.versionId}.json`, "utf8")
    expect(file).toContain("compaction.tail_turns")
  })
})

describe("evolution trigger", () => {
  it("does not trigger when interval is 0", async () => {
    const { evolution, llmCalls } = makeDeps({ interval: 0 })
    await run(evolution.maybeTrigger({ sessionID: SID }))
    expect(llmCalls.length).toBe(0)
  })

  it("triggers every interval sessions", async () => {
    const { evolution, llmCalls } = makeDeps({ interval: 2 })
    await run(evolution.maybeTrigger({ sessionID: SID }))
    expect(llmCalls.length).toBe(0)
    await run(evolution.maybeTrigger({ sessionID: SID }))
    expect(llmCalls.length).toBe(1)
  })

  it("applies proposed changes via config.update and saves a version", async () => {
    const { evolution, configUpdates } = makeDeps({
      interval: 1,
      llmText:
        '{"analysis":"context hot","changes":[{"param":"compaction.tail_turns","old":2,"new":3,"reason":"long tasks"}],"description":"bump tail turns"}',
    })
    await run(evolution.maybeTrigger({ sessionID: SID }))
    expect(configUpdates.length).toBe(1)
    expect((configUpdates[0] as any).compaction.tail_turns).toBe(3)
    const versions = await listVersions()
    expect(versions.length).toBe(1)
    expect(versions[0]!.description).toBe("bump tail turns")
  })

  it("does nothing when the model proposes no changes", async () => {
    const { evolution, configUpdates } = makeDeps({ interval: 1, llmText: '{"changes":[]}' })
    await run(evolution.maybeTrigger({ sessionID: SID }))
    expect(configUpdates.length).toBe(0)
  })
})
