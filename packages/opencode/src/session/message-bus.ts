/**
 * Subagent message bus — in-process peer-to-peer messaging between subagents.
 *
 * Each subagent has an inbox keyed by its session ID. A subagent sends a
 * message with `subagent_send(to, message)`; the receiver pulls it with
 * `subagent_recv()`. Messages arrive in the receiving model's context via the
 * tool result, so no system-prompt mutation is needed (zero cache impact) and
 * delivery is immediate. Inboxes are discarded with the subagent when its task
 * ends (see task.ts cleanup) — same lifecycle as the per-subagent skill sandbox.
 *
 * Process-local only (like BackgroundJob); restart clears all inboxes.
 */

export interface SubagentMessage {
  readonly from: string
  readonly to: string
  readonly content: string
  readonly time: number
}

const MAX_MESSAGE_CHARS = 2000
const MAX_INBOX = 50

const inboxes = new Map<string, SubagentMessage[]>()

/** Test-only: clear all inboxes. */
export function resetMessageBusForTest() {
  inboxes.clear()
}

/** Enqueue a message for `to`. Returns the enqueued message. */
export function sendMessage(to: string, from: string, content: string): SubagentMessage {
  const trimmed = content.trim()
  const message: SubagentMessage = {
    from,
    to,
    content: trimmed.length > MAX_MESSAGE_CHARS ? trimmed.slice(0, MAX_MESSAGE_CHARS) + "…" : trimmed,
    time: Date.now(),
  }
  const inbox = inboxes.get(to) ?? []
  inbox.push(message)
  if (inbox.length > MAX_INBOX) inbox.splice(0, inbox.length - MAX_INBOX)
  inboxes.set(to, inbox)
  return message
}

/** Drain a session's inbox (returns messages oldest-first and clears it). */
export function drainInbox(sessionID: string): SubagentMessage[] {
  const inbox = inboxes.get(sessionID) ?? []
  inboxes.delete(sessionID)
  return inbox
}

/** Remove a session's inbox (called when a subagent task ends). */
export function clearInbox(sessionID: string) {
  inboxes.delete(sessionID)
}

export * as SubagentMessageBus from "./message-bus"
