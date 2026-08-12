import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { Effect, Stream } from "effect"
import { LLMEvent } from "@opencode-ai/llm"
import { Global } from "@opencode-ai/core/global"
import { createMemorySelector, parseSelectDecision, type MemorySelectDeps } from "@/session/memory-select"
import { memoryPath, resetSnapshotForTest, userPath } from "@/tool/remember"
import type { Agent } from "@/agent/agent"

const memoryDir = () => path.join(Global.Path.config, "memory")

const textDelta = (text: string): LLMEvent => ({ type: "text-delta", id: "t", text } as LLMEvent)

const AGENT = { name: "build", mode: "primary" } as unknown as Agent.Info
const MODEL = { id: "deepseek-v4-flash", providerID: "deepseek", api: { id: "deepseek-v4-flash" } } as never

const daysAgo = (days: number) => {
  const d = new Date(Date.now() - days * 86_400_000)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`
}

function makeDeps(options: { llmText?: string; llmThrows?: boolean }) {
  const llmCalls: Array<Record<string, any>> = []
  const llm = {
    stream: (input: Record<string, any>) => {
      llmCalls.push(input)
      if (options.llmThrows) throw new Error("boom")
      return Stream.make(textDelta(options.llmText ?? '{"selected":[]}'))
    },
  }
  const selector = createMemorySelector({ llm } as unknown as MemorySelectDeps)
  return { selector, llmCalls }
}

const run = <A>(effect: Effect.Effect<A, never, never>) => Effect.runPromise(effect)

describe("memory selector parseSelectDecision", () => {
  it("parses bare JSON and fenced blocks", () => {
    expect(parseSelectDecision('{"selected":[0,2,4]}')).toEqual({ selected: [0, 2, 4] })
    expect(parseSelectDecision('```json\n{"selected":[1]}\n```')).toEqual({ selected: [1] })
  })

  it("returns empty on garbage and filters invalid indices", () => {
    expect(parseSelectDecision("no memories worth keeping")).toEqual({ selected: [] })
    expect(parseSelectDecision('{"selected":["a",-1,1.5,2]}')).toEqual({ selected: [2] })
  })
})

describe("memory selector select", () => {
  beforeEach(async () => {
    resetSnapshotForTest()
    await rm(memoryDir(), { recursive: true, force: true })
    await mkdir(memoryDir(), { recursive: true })
  })

  afterEach(async () => {
    resetSnapshotForTest()
    await rm(memoryDir(), { recursive: true, force: true })
  })

  it("skips the LLM call entirely for a small library (≤5 entries)", async () => {
    await writeFile(
      memoryPath(),
      `## ${daysAgo(1)} [project]\nDeepClaw ts is an opencode fork\n## ${daysAgo(2)} [project]\nFTS5 trigram search works`,
      "utf8",
    )
    const { selector, llmCalls } = makeDeps({})
    const result = await run(selector.select(AGENT, MODEL))
    expect(llmCalls.length).toBe(0)
    expect(result!.memory).toContain("DeepClaw ts is an opencode fork")
  })

  it("returns undefined when the library is empty", async () => {
    const { selector, llmCalls } = makeDeps({})
    const result = await run(selector.select(AGENT, MODEL))
    expect(llmCalls.length).toBe(0)
    expect(result).toBeUndefined()
  })

  it("selects top entries via LLM and renders only those, with age notes", async () => {
    const entries = Array.from({ length: 8 }, (_, i) => `## ${daysAgo(i)} [project]\nfact number ${i}`).join("\n\n")
    await writeFile(memoryPath(), entries, "utf8")
    const { selector, llmCalls } = makeDeps({ llmText: '{"selected":[0,3]}' })
    const result = await run(selector.select(AGENT, MODEL))
    expect(llmCalls.length).toBe(1)
    // manifest fed to the model
    expect(String(llmCalls[0]!.messages?.[1]?.content)).toContain("fact number 7")
    expect(result!.memory).toContain("fact number 0")
    expect(result!.memory).toContain("fact number 3")
    expect(result!.memory).not.toContain("fact number 1")
  })

  it("injects everything when the model selects nothing", async () => {
    const entries = Array.from({ length: 7 }, (_, i) => `## ${daysAgo(i)} [project]\nfact ${i}`).join("\n\n")
    await writeFile(memoryPath(), entries, "utf8")
    const { selector } = makeDeps({ llmText: '{"selected":[]}' })
    const result = await run(selector.select(AGENT, MODEL))
    expect(result!.memory).toContain("fact 0")
    expect(result!.memory).toContain("fact 6")
  })

  it("degrades to full inject on LLM failures", async () => {
    const entries = Array.from({ length: 7 }, (_, i) => `## ${daysAgo(i)} [project]\nfact ${i}`).join("\n\n")
    await writeFile(memoryPath(), entries, "utf8")

    const { selector: throwing } = makeDeps({ llmThrows: true })
    const result = await run(throwing.select(AGENT, MODEL))
    expect(result!.memory).toContain("fact 6") // everything survived
  })
})
