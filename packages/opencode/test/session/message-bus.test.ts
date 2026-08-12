import { beforeEach, describe, expect, it } from "bun:test"
import { clearInbox, drainInbox, resetMessageBusForTest, sendMessage } from "@/session/message-bus"

describe("subagent message bus", () => {
  beforeEach(() => resetMessageBusForTest())

  it("delivers a message and drains the inbox", () => {
    sendMessage("sess-B", "sess-A", "hello")
    const msgs = drainInbox("sess-B")
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.from).toBe("sess-A")
    expect(msgs[0]!.to).toBe("sess-B")
    expect(msgs[0]!.content).toBe("hello")
    // drained: second pull is empty
    expect(drainInbox("sess-B")).toHaveLength(0)
  })

  it("supports bidirectional replies with the same primitives", () => {
    sendMessage("sess-B", "sess-A", "send me the data")
    expect(drainInbox("sess-B")[0]!.content).toBe("send me the data")
    // B replies to A
    sendMessage("sess-A", "sess-B", "here: 42")
    expect(drainInbox("sess-A")[0]!.content).toBe("here: 42")
    // no reply is fine: A has nothing new
    expect(drainInbox("sess-A")).toHaveLength(0)
  })

  it("caps message length and inbox size", () => {
    sendMessage("sess-B", "sess-A", "x".repeat(5000))
    expect(drainInbox("sess-B")[0]!.content.length).toBeLessThanOrEqual(2001) // 2000 + ellipsis

    for (let i = 0; i < 60; i++) sendMessage("sess-B", "sess-A", `m${i}`)
    const msgs = drainInbox("sess-B")
    expect(msgs).toHaveLength(50) // oldest dropped
    expect(msgs[0]!.content).toBe("m10")
  })

  it("clearInbox removes pending messages (subagent teardown)", () => {
    sendMessage("sess-B", "sess-A", "hi")
    clearInbox("sess-B")
    expect(drainInbox("sess-B")).toHaveLength(0)
    // clearing an unknown inbox is a no-op
    clearInbox("sess-unknown")
  })
})
