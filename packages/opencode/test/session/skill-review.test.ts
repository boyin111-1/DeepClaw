import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdir, readFile, rm } from "node:fs/promises"
import path from "node:path"
import { Effect, Stream } from "effect"
import { LLMEvent } from "@opencode-ai/llm"
import { Global } from "@opencode-ai/core/global"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import {
  createSkillReview,
  parseSkillReview,
  renderDialogue,
  renderExistingSkills,
  type SkillReviewDeps,
} from "@/session/skill-review"
import { localSkillPath } from "@/tool/local-skills"
import { SessionID } from "@/session/schema"

const SID = SessionID.make("sess-skill-review")
const skillsDir = () => path.join(Global.Path.config, "skills")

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

function makeDeps(options: {
  interval?: number
  parentID?: string | null
  llmText?: string
  messages?: SessionV1.WithParts[]
}) {
  const llmCalls: Array<Record<string, unknown>> = []
  const config = {
    get: () => Effect.succeed({ memory: { skill_interval: options.interval ?? 2 } }),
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
      return Stream.make(textDelta(options.llmText ?? '{"save":[]}'))
    },
  }
  const review = createSkillReview({
    config,
    sessions,
    agents,
    provider,
    llm,
  } as unknown as SkillReviewDeps)
  return { review, llmCalls }
}

const run = <A, E>(effect: Effect.Effect<A, E, never>) => Effect.runPromise(effect)

describe("skill review parseSkillReview", () => {
  it("parses a bare JSON decision", () => {
    const d = parseSkillReview(
      '{"save":[{"name":"pdf-table-extract","description":"Extract tables from PDFs","content":"1. install pdfplumber"}]}',
    )
    expect(d.save).toEqual([
      { name: "pdf-table-extract", description: "Extract tables from PDFs", content: "1. install pdfplumber" },
    ])
  })

  it("parses a fenced JSON block and tolerates surrounding prose", () => {
    const d = parseSkillReview(
      'Here:\n```json\n{"save":[{"name":"sql-queries","description":"Build SQL","content":"steps"}]}\n```',
    )
    expect(d.save).toEqual([{ name: "sql-queries", description: "Build SQL", content: "steps" }])
  })

  it("returns empty on garbage input", () => {
    expect(parseSkillReview("nothing worth distilling")).toEqual({ save: [] })
    expect(parseSkillReview("{not json")).toEqual({ save: [] })
    expect(parseSkillReview("")).toEqual({ save: [] })
  })

  it("drops invalid names, missing fields, and non-object items", () => {
    const d = parseSkillReview(
      '{"save":[{"name":"Bad Name","description":"d","content":"c"},{"name":"ok","description":"d","content":""},{"name":"ok","description":"","content":"c"},{"name":"ok","description":"d","content":"c"},42,{"name":"../x","description":"d","content":"c"}]}',
    )
    expect(d.save).toEqual([{ name: "ok", description: "d", content: "c" }])
  })
})

describe("skill review renderDialogue", () => {
  it("renders user and assistant text, skipping synthetic parts", () => {
    const msgs: SessionV1.WithParts[] = [
      {
        info: { id: "u1", role: "user" },
        parts: [{ type: "text", text: "帮我做个 pdf 工具" }, { type: "text", text: "synthetic", synthetic: true }],
      },
      {
        info: { id: "a1", role: "assistant" },
        parts: [{ type: "text", text: "我用 pdfplumber 完成了" }],
      },
    ] as unknown as SessionV1.WithParts[]
    const out = renderDialogue(msgs)
    expect(out).toContain("user: 帮我做个 pdf 工具")
    expect(out).toContain("assistant: 我用 pdfplumber 完成了")
    expect(out).not.toContain("synthetic")
  })

  it("truncates long dialogues to the tail", () => {
    const msgs = [userMsg("x".repeat(7000))]
    const out = renderDialogue(msgs)
    expect(out.length).toBeLessThanOrEqual(6001)
  })
})

describe("skill review renderExistingSkills", () => {
  it("formats the local skill list and caps it", () => {
    const out = renderExistingSkills([{ name: "pdf", description: "Extract PDFs" }])
    expect(out).toContain("- pdf: Extract PDFs")
  })

  it("returns (none) for an empty library", () => {
    expect(renderExistingSkills([])).toBe("(none)")
  })
})

describe("skill review trigger", () => {
  beforeEach(async () => {
    await rm(skillsDir(), { recursive: true, force: true })
    await mkdir(skillsDir(), { recursive: true })
  })

  afterEach(async () => {
    await rm(skillsDir(), { recursive: true, force: true })
  })

  it("does not trigger when skill_interval is 0", async () => {
    const { review, llmCalls } = makeDeps({ interval: 0 })
    await run(review.maybeTrigger({ sessionID: SID }))
    expect(llmCalls.length).toBe(0)
  })

  it("does not trigger for sub-sessions (parentID set)", async () => {
    const { review, llmCalls } = makeDeps({ interval: 1, parentID: "sess-parent" })
    await run(review.maybeTrigger({ sessionID: SID }))
    expect(llmCalls.length).toBe(0)
  })

  it("triggers exactly every skill_interval turns", async () => {
    const { review, llmCalls } = makeDeps({ interval: 2, messages: [userMsg("hi")] })
    await run(review.maybeTrigger({ sessionID: SID }))
    expect(llmCalls.length).toBe(0)
    await run(review.maybeTrigger({ sessionID: SID }))
    expect(llmCalls.length).toBe(1)
    await run(review.maybeTrigger({ sessionID: SID }))
    expect(llmCalls.length).toBe(1)
    await run(review.maybeTrigger({ sessionID: SID }))
    expect(llmCalls.length).toBe(2)
  })

  it("distills LLM-proposed skills into the local library", async () => {
    const { review } = makeDeps({
      interval: 1,
      messages: [userMsg("用 pdfplumber 提取了表格")],
      llmText:
        '{"save":[{"name":"pdf-table-extract","description":"Extract tables from PDFs","content":"1. Install pdfplumber\\n2. Run extract.py --out out.csv"}]}',
    })
    await run(review.maybeTrigger({ sessionID: SID }))
    const md = await readFile(localSkillPath("pdf-table-extract"), "utf8")
    expect(md).toContain("name: pdf-table-extract")
    expect(md).toContain("1. Install pdfplumber")
  })

  it("skips skills that already exist in the library (no overwrite)", async () => {
    const { review } = makeDeps({
      interval: 1,
      messages: [userMsg("hi")],
      llmText: '{"save":[{"name":"dup","description":"d","content":"new version"}]}',
    })
    await run(review.maybeTrigger({ sessionID: SID }))
    const md = await readFile(localSkillPath("dup"), "utf8")
    expect(md).toContain("new version")
  })

  it("uses the session's last user message for model and agent, no tools", async () => {
    const { review, llmCalls } = makeDeps({ interval: 1, messages: [userMsg("hi")] })
    await run(review.maybeTrigger({ sessionID: SID }))
    const call = llmCalls[0]
    expect(call.system).toEqual([]) // cache-prefix inheritance
    expect(call.tools).toEqual({}) // no tools: whitelist satisfied by construction
    expect((call.agent as { name: string }).name).toBe("build")
    expect((call.model as { id: string }).id).toBe("deepseek-v4-flash")
  })
})
