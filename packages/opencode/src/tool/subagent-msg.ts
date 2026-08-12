import { Effect, Option, Schema } from "effect"
import * as Tool from "./tool"
import DESCRIPTION_SEND from "./subagent-send.txt"
import DESCRIPTION_RECV from "./subagent-recv.txt"
import DESCRIPTION_STATUS from "./subagent-status.txt"
import { drainInbox, sendMessage } from "@/session/message-bus"
import { BackgroundJob } from "@/background/job"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"

/**
 * Swarm collaboration tools: peer-to-peer messaging between subagents.
 * Addressing uses the target subagent's session ID (task_id), which the
 * orchestrator writes into each subagent's prompt when it spawns them.
 * Messages arrive in the receiving model's context via the subagent_recv
 * tool result (no system-prompt mutation, zero cache impact).
 */

export const SendParameters = Schema.Struct({
  to: Schema.String.annotate({
    description:
      "The target subagent's session ID (task_id). The orchestrator tells you the IDs of your peers.",
  }),
  message: Schema.String.annotate({
    description: "The message text to send (max 2000 chars).",
  }),
})

export const RecvParameters = Schema.Struct({})

export const StatusParameters = Schema.Struct({
  to: Schema.String.annotate({
    description: "The subagent session ID (task_id) whose status to query.",
  }),
})

export const SubagentSendTool = Tool.define(
  "subagent_send",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    return {
      description: DESCRIPTION_SEND,
      parameters: SendParameters,
      execute: (params: Schema.Schema.Type<typeof SendParameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const target = yield* sessions.get(SessionID.make(params.to)).pipe(Effect.option)
          if (Option.isNone(target)) {
            return {
              title: "Message not sent",
              metadata: {},
              output: `subagent_send failed: no session with id "${params.to}" exists. Check the peer task_id (the orchestrator provides it) before sending.`,
            }
          }
          yield* Effect.sync(() => sendMessage(params.to, ctx.sessionID, params.message))
          return {
            title: "Message sent",
            metadata: {},
            output: `Message sent to subagent ${params.to}. Reply (if any) arrives via subagent_recv.`,
          }
        }).pipe(Effect.orDie),
    }
  }),
)

export const SubagentRecvTool = Tool.define(
  "subagent_recv",
  Effect.gen(function* () {
    return {
      description: DESCRIPTION_RECV,
      parameters: RecvParameters,
      execute: (_params: Schema.Schema.Type<typeof RecvParameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const messages = yield* Effect.sync(() => drainInbox(ctx.sessionID))
          if (messages.length === 0) {
            return {
              title: "No messages",
              metadata: {},
              output: "No messages in your inbox. Check again later, or continue your work.",
            }
          }
          const body = messages
            .map((m) => `<message from="${m.from}">\n${m.content}\n</message>`)
            .join("\n")
          return {
            title: `${messages.length} message${messages.length > 1 ? "s" : ""} received`,
            metadata: {},
            output: body,
          }
        }).pipe(Effect.orDie),
    }
  }),
)

export const SubagentStatusTool = Tool.define(
  "subagent_status",
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    return {
      description: DESCRIPTION_STATUS,
      parameters: StatusParameters,
      execute: (params: Schema.Schema.Type<typeof StatusParameters>) =>
        Effect.gen(function* () {
          const result = yield* background.wait({ id: params.to, timeout: 0 })
          if (!result.info) {
            return {
              title: "No such task",
              metadata: {},
              output: `No background task found for "${params.to}". It may not exist or may have already been cleaned up.`,
            }
          }
          const detail =
            result.info.status === "error"
              ? `\nError: ${(result.info.error ?? "").slice(0, 300)}`
              : result.info.output
                ? `\nOutput: ${result.info.output.slice(0, 500)}`
                : ""
          return {
            title: `Task status: ${result.info.status}`,
            metadata: {},
            output: `Task ${params.to}: ${result.info.status}${detail}`,
          }
        }).pipe(Effect.orDie),
    }
  }),
)
