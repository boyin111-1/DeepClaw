import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { RecvParameters, SendParameters, StatusParameters } from "@/tool/subagent-msg"

describe("subagent messaging tool parameters", () => {
  it("subagent_send requires to and message", () => {
    const ok = Schema.decodeUnknownSync(SendParameters)({ to: "sess-peer", message: "hi" })
    expect(ok.to).toBe("sess-peer")
    expect(ok.message).toBe("hi")
    expect(() => Schema.decodeUnknownSync(SendParameters)({ to: "sess-peer" })).toThrow()
    expect(() => Schema.decodeUnknownSync(SendParameters)({ message: "hi" })).toThrow()
  })

  it("subagent_recv takes no parameters", () => {
    expect(Schema.decodeUnknownSync(RecvParameters)({})).toEqual({})
  })

  it("subagent_status requires to", () => {
    expect(Schema.decodeUnknownSync(StatusParameters)({ to: "sess-x" }).to).toBe("sess-x")
    expect(() => Schema.decodeUnknownSync(StatusParameters)({})).toThrow()
  })
})
