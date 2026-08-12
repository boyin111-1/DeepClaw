import { afterEach, describe, expect, it as bunIt } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect, Layer } from "effect"
import { SessionCompaction, postCompactContext } from "@/session/compaction"
import { isMicroOverflow } from "@/session/overflow"
import { provideTmpdirInstance } from "../fixture/fixture"
import { Session as SessionNs } from "@/session/session"
import { MessageID, PartID } from "@/session/schema"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Provider } from "@/provider/provider"
import { ProviderTest } from "../fake/provider"
import * as SessionProcessorModule from "@/session/processor"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2Bridge } from "@/event-v2-bridge"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { testEffect } from "../lib/effect"

const ref = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}

function createModel(opts: { context: number; output: number; input?: number }): Provider.Model {
  return {
    id: "test-model",
    providerID: "test",
    name: "Test",
    limit: { context: opts.context, input: opts.input, output: opts.output },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    capabilities: {
      toolcall: true,
      attachment: false,
      reasoning: false,
      temperature: true,
      input: { text: true, image: false, audio: false, video: false },
      output: { text: true, image: false, audio: false, video: false },
    },
    api: { npm: "@ai-sdk/anthropic" },
    options: {},
  } as Provider.Model
}

function processorLayer(result: "continue" | "compact") {
  return Layer.succeed(
    SessionProcessorModule.SessionProcessor.Service,
    SessionProcessorModule.SessionProcessor.Service.of({
      create: Effect.fn("TestSessionProcessor.create")((input) => Effect.succeed({} as never)),
    }),
  )
}

const microTestNode = LayerNode.group([
  SessionCompaction.node,
  SessionNs.node,
  SessionProjector.node,
  Database.node,
  EventV2Bridge.node,
  CrossSpawnSpawner.node,
])
const env = AppNodeBuilder.build(microTestNode, [
  [Provider.node, ProviderTest.fake({ model: createModel({ context: 100_000, output: 32_000 }) }).layer],
  [SessionProcessorModule.SessionProcessor.node, processorLayer("continue")],
  [RuntimeFlags.node, RuntimeFlags.layer({ experimentalEventSystem: true })],
])

const it = testEffect(env)

const TOKENS: SessionV1.Assistant["tokens"] = {
  total: 90_000,
  input: 80_000,
  output: 10_000,
  reasoning: 0,
  cache: { read: 0, write: 0 },
}

const MODEL = createModel({ context: 120_000, output: 32_000 })

const MODEL_NO_INPUT = createModel({ context: 120_000, output: 32_000 })

const cfg = (overrides: Record<string, unknown> = {}) => ({ compaction: { ...overrides } }) as never

describe("isMicroOverflow (pre-emptive watermark)", () => {
  bunIt("crosses at threshold × usable", () => {
    // usable = input - reserved(20k) = 100k; 90k ≥ 75k → micro overflow
    expect(isMicroOverflow({ cfg: cfg(), tokens: TOKENS, model: MODEL })).toBe(true)
    // below threshold
    const small: SessionV1.Assistant["tokens"] = { ...TOKENS, total: 60_000, input: 50_000 }
    expect(isMicroOverflow({ cfg: cfg(), tokens: small, model: MODEL })).toBe(false)
  })

  bunIt("respects micro_enabled: false", () => {
    expect(isMicroOverflow({ cfg: cfg({ micro_enabled: false }), tokens: TOKENS, model: MODEL })).toBe(false)
  })

  bunIt("respects a custom threshold", () => {
    // 50k input, threshold 0.9 → 90k needed → not yet
    expect(
      isMicroOverflow({
        cfg: cfg({ micro_threshold: 0.9 }),
        tokens: { ...TOKENS, total: 50_000, input: 50_000 },
        model: MODEL,
      }),
    ).toBe(false)
    // threshold 0.3 → 30k needed → yes
    expect(
      isMicroOverflow({
        cfg: cfg({ micro_threshold: 0.3 }),
        tokens: { ...TOKENS, total: 50_000, input: 50_000 },
        model: MODEL,
      }),
    ).toBe(true)
  })

  bunIt("returns false for zero context or out-of-range thresholds", () => {
    expect(isMicroOverflow({ cfg: cfg(), tokens: TOKENS, model: { ...MODEL, limit: { context: 0, output: 32_000 } } })).toBe(false)
    expect(isMicroOverflow({ cfg: cfg({ micro_threshold: 0 }), tokens: TOKENS, model: MODEL })).toBe(false)
    expect(isMicroOverflow({ cfg: cfg({ micro_threshold: 1 }), tokens: TOKENS, model: MODEL })).toBe(false)
  })
})

describe("postCompactContext", () => {
  const toolPart = (tool: string, input: Record<string, unknown>): SessionV1.ToolPart =>
    ({
      type: "tool",
      tool,
      state: { status: "completed", input, output: "" },
    }) as unknown as SessionV1.ToolPart

  const msg = (parts: SessionV1.Part[]): SessionV1.WithParts =>
    ({ info: { role: "assistant" }, parts }) as unknown as SessionV1.WithParts

  bunIt("collects recent read/write/edit files and skills, deduped", () => {
    const out = postCompactContext([
      msg([toolPart("read", { filePath: "src/a.ts" })]),
      msg([toolPart("edit", { filePath: "src/a.ts" }), toolPart("skill", { skill: "pdf" })]),
      msg([toolPart("write", { filePath: "src/b.ts" })]),
      msg([toolPart("bash", { command: "ls" })]), // not tracked
    ])
    expect(out).toContain("Recently accessed files:")
    expect(out).toContain("- src/a.ts")
    expect(out).toContain("- src/b.ts")
    expect(out).toContain("Active skills:")
    expect(out).toContain("- pdf")
    // dedup: src/a.ts appears once
    expect(out!.match(/- src\/a\.ts/g)!.length).toBe(1)
  })

  bunIt("caps files at 5 and skills at 3, oldest dropped", () => {
    const parts = [
      ...Array.from({ length: 7 }, (_, i) => toolPart("read", { filePath: `src/f${i}.ts` })),
      ...Array.from({ length: 5 }, (_, i) => toolPart("skill", { skill: `s${i}` })),
    ]
    const out = postCompactContext([msg(parts)])
    expect(out!.match(/- src\//g)!.length).toBe(5)
    expect(out!.match(/- s\d/g)!.length).toBe(3)
  })

  bunIt("returns undefined when nothing is tracked", () => {
    expect(postCompactContext([msg([toolPart("bash", { command: "ls" })])])).toBeUndefined()
  })
})

describe("session.compaction.micro", () => {
  afterEach(() => {
    // Global cleanup of tmp instances is handled by the fixture layer.
  })

  it.live(
    "prunes old tool output when the watermark is crossed (zero LLM)",
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const compact = yield* SessionCompaction.Service
          const ssn = yield* SessionNs.Service
          const info = yield* ssn.create({})
          const a = yield* ssn.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: info.id,
            agent: "build",
            model: ref,
            time: { created: Date.now() },
          })
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: a.id,
            sessionID: info.id,
            type: "text",
            text: "first",
          })
          const b: SessionV1.Assistant = {
            id: MessageID.ascending(),
            role: "assistant",
            sessionID: info.id,
            mode: "build",
            agent: "build",
            path: { cwd: dir, root: dir },
            cost: 0,
            tokens: { output: 0, input: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: ref.modelID,
            providerID: ref.providerID,
            parentID: a.id,
            time: { created: Date.now() },
          }
          yield* ssn.updateMessage(b)
          // Two user turns: second turn keeps tool output, first turn's is prunable.
          const c = yield* ssn.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: info.id,
            agent: "build",
            model: ref,
            time: { created: Date.now() },
          })
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: c.id,
            sessionID: info.id,
            type: "text",
            text: "second",
          })
          const d: SessionV1.Assistant = {
            id: MessageID.ascending(),
            role: "assistant",
            sessionID: info.id,
            mode: "build",
            agent: "build",
            path: { cwd: dir, root: dir },
            cost: 0,
            tokens: { output: 0, input: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: ref.modelID,
            providerID: ref.providerID,
            parentID: c.id,
            time: { created: Date.now() },
          }
          yield* ssn.updateMessage(d)
          // Third user turn: makes the first turn's tool output prunable
          // (pruning protects the most recent 2 turns).
          const e = yield* ssn.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: info.id,
            agent: "build",
            model: ref,
            time: { created: Date.now() },
          })
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: e.id,
            sessionID: info.id,
            type: "text",
            text: "third",
          })
          // Giant old tool output (> 40K estimated tokens = 160K chars).
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: b.id,
            sessionID: info.id,
            type: "tool",
            callID: crypto.randomUUID(),
            tool: "read",
            state: {
              status: "completed",
              input: { filePath: "src/a.ts" },
              output: "x".repeat(200_000),
              title: "done",
              metadata: {},
              time: { start: Date.now(), end: Date.now() },
            },
          })

          const acted = yield* compact.micro({
            sessionID: info.id,
            tokens: { total: 90_000, input: 80_000, output: 10_000, reasoning: 0, cache: { read: 0, write: 0 } },
            model: MODEL,
          })
          expect(acted).toBe(true)

          const msgs = yield* ssn.messages({ sessionID: info.id })
          const part = msgs.flatMap((m) => m.parts).find((p) => p.type === "tool")
          expect(part?.type).toBe("tool")
          if (part?.type === "tool" && part.state.status === "completed") {
            expect(part.state.time.compacted).toBeNumber()
          }
        }),

      {
        config: {
          compaction: { micro_enabled: true, micro_threshold: 0.5 },
        },
      },
    ),
  )

  it.live(
    "does nothing below the watermark",
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const compact = yield* SessionCompaction.Service
          const ssn = yield* SessionNs.Service
          const info = yield* ssn.create({})
          const acted = yield* compact.micro({
            sessionID: info.id,
            tokens: { total: 10_000, input: 10_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            model: MODEL,
          })
          expect(acted).toBe(false)
        }),
      {
        config: {
          compaction: { micro_enabled: true, micro_threshold: 0.5 },
        },
      },
    ),
  )
})
