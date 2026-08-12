import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdir, readFile, rm } from "node:fs/promises"
import path from "node:path"
import { Effect, Stream } from "effect"
import { LLMEvent } from "@opencode-ai/llm"
import { Global } from "@opencode-ai/core/global"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { createMemoryReview, parseReview, renderDialogue, type MemoryReviewDeps } from "@/session/memory-review"
import { memoryPath, userPath } from "@/tool/remember"
import { SessionID } from "@/session/schema"

const SID = SessionID.make("sess-test")

const memoryDir = () => path.join(Global.Path.config, "memory")

const textDelta = (text: string): LLMEvent => ({ type: "text-delta", id: "t", text } as LLMEvent)

function userMsg(text: string, overrides: Partial<SessionV1.User> = {}): SessionV1.WithParts {
  return {
    info: {
      id: "user-1",
      sessionID: SID,
      role: "user",
      time: { created: 1 },
      model: { providerID: "deepseek", modelID: "deepseek-v4-flash" },
      agent: "build",
      ...overrides,
    },
    parts: [{ type: "text", text }],
  } as unknown as SessionV1.WithParts
}

function assistantMsg(text: string, opts: { tool?: boolean } = {}): SessionV1.WithParts {
  return {
    info: {
      id: "assistant-1",
      sessionID: SID,
      role: "assistant",
      time: { created: 2 },
      model: { providerID: "deepseek", modelID: "deepseek-v4-flash" },
      agent: "build",
    },
    parts: opts.tool
      ? [{ type: "tool", tool: "bash", input: {}, state: { status: "completed" } }]
      : [{ type: "text", text }],
  } as unknown as SessionV1.WithParts
}

function makeDeps(options: {
  interval?: number
  parentID?: string | null
  llmText?: string
  messages?: SessionV1.WithParts[]
}) {
  const llmCalls: Array<Record<string, unknown>> = []
  const config = {
    get: () => Effect.succeed({ memory: { nudge_interval: options.interval ?? 2 } }),
  }
  const sessions = {
    get: (id: string) =>
      Effect.succeed({ id, parentID: options.parentID ?? null, slug: "test" }),
    messages: () => Effect.succeed(options.messages ?? []),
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
      return Stream.make(textDelta(options.llmText ?? '{"add":[]}'))
    },
  }
  const review = createMemoryReview({
    config,
    sessions,
    agents,
    provider,
    llm,
  } as unknown as MemoryReviewDeps)
  return { review, llmCalls }
}

const run = <A, E>(effect: Effect.Effect<A, E, never>) => Effect.runPromise(effect)

describe("memory review parseReview", () => {
  it("parses a bare JSON decision", () => {
    const d = parseReview('{"add":[{"content":"likes red theme","category":"user"}]}')
    expect(d.add).toEqual([{ content: "likes red theme", category: "user" }])
  })

  it("parses a fenced JSON block and tolerates surrounding prose", () => {
    const d = parseReview('Here you go:\n```json\n{"add":[{"content":"fact","category":"project"}], "extra": 1}\n```')
    expect(d.add).toEqual([{ content: "fact", category: "project" }])
  })

  it("returns empty on garbage input", () => {
    expect(parseReview("I don't think anything needs remembering")).toEqual({ add: [] })
    expect(parseReview("{not json")).toEqual({ add: [] })
    expect(parseReview("")).toEqual({ add: [] })
  })

  it("drops bad categories, non-object items, and empty content", () => {
    const d = parseReview(
      '{"add":[{"content":"ok","category":"nonsense"},{"content":""},{"content":"  ","category":"user"},42,{"no_content":true},{"content":"valid"}]}',
    )
    expect(d.add).toEqual([{ content: "ok" }, { content: "valid" }])
  })
})

describe("memory review renderDialogue", () => {
  it("renders user and assistant text, skipping synthetic parts", () => {
    const msgs: SessionV1.WithParts[] = [
      {
        info: { id: "u1", role: "user" },
        parts: [
          { type: "text", text: "别用 emoji" },
          { type: "text", text: "说第二遍", synthetic: true },
        ],
      },
      {
        info: { id: "a1", role: "assistant" },
        parts: [{ type: "text", text: "好的,明白了" }],
      },
    ] as unknown as SessionV1.WithParts[]
    const out = renderDialogue(msgs)
    expect(out).toContain("user: 别用 emoji")
    expect(out).toContain("assistant: 好的,明白了")
    expect(out).not.toContain("说第二遍")
  })

  it("truncates long dialogues to the tail", () => {
    const long = "x".repeat(5000)
    const msgs = [userMsg(long)]
    const out = renderDialogue(msgs)
    expect(out.length).toBeLessThanOrEqual(4001) // tail + ellipsis
    expect(out.endsWith("x".repeat(100))).toBe(true)
  })
})

describe("memory review trigger", () => {
  beforeEach(async () => {
    await rm(memoryDir(), { recursive: true, force: true })
    await mkdir(memoryDir(), { recursive: true })
  })

  afterEach(async () => {
    await rm(memoryDir(), { recursive: true, force: true })
  })

  it("does not trigger when nudge_interval is 0", async () => {
    const { review, llmCalls } = makeDeps({ interval: 0 })
    await run(review.maybeTrigger({ sessionID: SID }))
    expect(llmCalls.length).toBe(0)
  })

  it("does not trigger for sub-sessions (parentID set)", async () => {
    const { review, llmCalls } = makeDeps({ interval: 1, parentID: "sess-parent" })
    await run(review.maybeTrigger({ sessionID: SID }))
    expect(llmCalls.length).toBe(0)
  })

  it("triggers exactly every nudge_interval turns", async () => {
    const { review, llmCalls } = makeDeps({ interval: 2, messages: [userMsg("hello")] })
    await run(review.maybeTrigger({ sessionID: SID })) // 1st turn: not yet
    expect(llmCalls.length).toBe(0)
    await run(review.maybeTrigger({ sessionID: SID })) // 2nd turn: triggers
    expect(llmCalls.length).toBe(1)
    await run(review.maybeTrigger({ sessionID: SID })) // 3rd: not yet
    expect(llmCalls.length).toBe(1)
    await run(review.maybeTrigger({ sessionID: SID })) // 4th: triggers
    expect(llmCalls.length).toBe(2)
  })

  it("writes LLM-proposed facts to USER.md and MEMORY.md", async () => {
    const { review } = makeDeps({
      interval: 1,
      messages: [userMsg("我喜欢红色主题")],
      llmText:
        '{"add":[{"content":"喜欢红色主题","category":"user"},{"content":"DeepClaw ts 是 opencode fork","category":"project"}]}',
    })
    await run(review.maybeTrigger({ sessionID: SID }))
    const user = await readFile(userPath(), "utf8")
    const mem = await readFile(memoryPath(), "utf8")
    expect(user).toContain("喜欢红色主题")
    expect(mem).toContain("DeepClaw ts 是 opencode fork")
  })

  it("uses the session's last user message for model and agent", async () => {
    const { review, llmCalls } = makeDeps({
      interval: 1,
      messages: [userMsg("hi")],
    })
    await run(review.maybeTrigger({ sessionID: SID }))
    const call = llmCalls[0]
    expect(call.system).toEqual([]) // cache-prefix inheritance
    expect(call.tools).toEqual({}) // no tools: whitelist satisfied by construction
    expect((call.agent as { name: string }).name).toBe("build")
    expect((call.model as { id: string }).id).toBe("deepseek-v4-flash")
  })

  it("pauses while the last turn ended in tool calls (natural pause)", async () => {
    const { review, llmCalls } = makeDeps({
      interval: 1,
      messages: [userMsg("keep going"), assistantMsg("running bash", { tool: true })],
    })
    await run(review.maybeTrigger({ sessionID: SID }))
    expect(llmCalls.length).toBe(0) // mid-work: paused
  })

  it("triggers when the last turn ended without tool calls", async () => {
    const { review, llmCalls } = makeDeps({
      interval: 1,
      messages: [userMsg("hi"), assistantMsg("done, here is the summary")],
    })
    await run(review.maybeTrigger({ sessionID: SID }))
    expect(llmCalls.length).toBe(1) // natural pause
  })

  it("force-triggers after interval*3 turns even if still mid-work", async () => {
    const { review, llmCalls } = makeDeps({
      interval: 2,
      messages: [userMsg("hi"), assistantMsg("working", { tool: true })],
    })
    for (let i = 0; i < 6; i++) await run(review.maybeTrigger({ sessionID: SID }))
    // checkpoints at turns 2 and 4 pause (mid-work); turn 6 exceeds the
    // interval*3 fallback and force-triggers despite the tool call
    expect(llmCalls.length).toBe(1)
  })
})
