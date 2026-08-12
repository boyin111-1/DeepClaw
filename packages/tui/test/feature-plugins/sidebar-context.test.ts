import { describe, expect, test } from "bun:test"
import type { AssistantMessage } from "@opencode-ai/sdk/v2"
import { cacheHitRate, formatTokens, summarizeUsage } from "../../src/feature-plugins/sidebar/context"

function msg(partial: Partial<AssistantMessage["tokens"]> & { cost?: number }): AssistantMessage {
  return {
    id: "m",
    sessionID: "s",
    role: "assistant",
    time: { created: 1 },
    parentID: "p",
    modelID: "deepseek-v4-flash",
    providerID: "deepseek",
    mode: "build",
    agent: "build",
    path: { cwd: "/tmp", root: "/tmp" },
    cost: partial.cost ?? 0,
    tokens: {
      input: 0,
      output: 1,
      reasoning: 0,
      cache: { read: 0, write: 0 },
      ...partial,
    },
  }
}

describe("summarizeUsage", () => {
  test("aggregates tokens and call count across assistant messages", () => {
    const totals = summarizeUsage([
      msg({ input: 1000, output: 100, cache: { read: 800, write: 0 } }),
      msg({ input: 500, output: 50, cache: { read: 500, write: 200 } }),
    ])
    expect(totals).toEqual({ input: 1500, output: 150, reasoning: 0, cacheRead: 1300, cacheWrite: 200, calls: 2 })
  })

  test("returns zeros for an empty list", () => {
    expect(summarizeUsage([])).toEqual({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, calls: 0 })
  })
})

describe("cacheHitRate", () => {
  test("computes cache.read / input as a percentage", () => {
    expect(cacheHitRate({ input: 1000, cacheRead: 880, output: 0, reasoning: 0, cacheWrite: 0, calls: 1 })).toBe(88)
  })

  test("returns null when there is no input", () => {
    expect(cacheHitRate({ input: 0, cacheRead: 0, output: 0, reasoning: 0, cacheWrite: 0, calls: 0 })).toBeNull()
  })
})

describe("formatTokens", () => {
  test("formats thousands with k suffix", () => {
    expect(formatTokens(1500)).toBe("1.5k")
    expect(formatTokens(880)).toBe("880")
    expect(formatTokens(12000)).toBe("12.0k")
  })
})
