import type { AssistantMessage } from "@opencode-ai/sdk/v2"
import type { TuiPlugin, TuiPluginApi } from "@opencode-ai/plugin/tui"
import type { BuiltinTuiPlugin } from "../builtins"
import { createMemo, For } from "solid-js"

const id = "internal:sidebar-context"

const money = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
})

export interface UsageTotals {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  calls: number
}

/** Aggregate token/cache usage across assistant messages (per LLM call). */
export function summarizeUsage(msgs: AssistantMessage[]): UsageTotals {
  const totals: UsageTotals = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, calls: 0 }
  for (const m of msgs) {
    totals.input += m.tokens.input
    totals.output += m.tokens.output
    totals.reasoning += m.tokens.reasoning
    totals.cacheRead += m.tokens.cache.read
    totals.cacheWrite += m.tokens.cache.write
    totals.calls++
  }
  return totals
}

/**
 * Cache hit rate = cache.read / input. DeepSeek (OpenAI-compatible) reports
 * cached_tokens, and input already includes cache.read; Anthropic splits them.
 * Returns null when there is no input yet.
 */
export function cacheHitRate(t: UsageTotals): number | null {
  if (t.input <= 0) return null
  return Math.round((t.cacheRead / t.input) * 100)
}

export function formatTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function View(props: { api: TuiPluginApi; session_id: string }) {
  const theme = () => props.api.theme.current
  const msgs = createMemo(() =>
    props.api.state.session
      .messages(props.session_id)
      .filter((m): m is AssistantMessage => m.role === "assistant" && m.tokens.output > 0),
  )
  const session = createMemo(() => props.api.state.session.get(props.session_id))
  const cost = createMemo(() => session()?.cost ?? 0)

  const last = createMemo(() => msgs()[msgs().length - 1])
  const totals = createMemo(() => summarizeUsage(msgs()))
  const hit = createMemo(() => cacheHitRate(totals()))
  const recent = createMemo(() => msgs().slice(-3).reverse())

  const contextState = createMemo(() => {
    const m = last()
    if (!m) return { tokens: 0, percent: null }
    const tokens =
      m.tokens.input + m.tokens.output + m.tokens.reasoning + m.tokens.cache.read + m.tokens.cache.write
    const model = props.api.state.provider.find((item) => item.id === m.providerID)?.models[m.modelID]
    return {
      tokens,
      percent: model?.limit.context ? Math.round((tokens / model.limit.context) * 100) : null,
    }
  })

  return (
    <box>
      <text fg={theme().text}>
        <b>Context</b>
      </text>
      <text fg={theme().textMuted}>{contextState().tokens.toLocaleString()} tokens</text>
      <text fg={theme().textMuted}>{contextState().percent ?? 0}% used</text>
      <text fg={theme().textMuted}>
        {money.format(cost())} spent · {totals().calls} calls
      </text>
      <text fg={theme().textMuted}>
        cache hit {hit() ?? 0}% ({formatTokens(totals().cacheRead)}/{formatTokens(totals().input)})
      </text>
      <For each={recent()}>
        {(m, i) => (
          <text fg={theme().textMuted}>
            {i() + 1}: {formatTokens(m.tokens.input)} in · {formatTokens(m.tokens.output)} out ·{" "}
            {formatTokens(m.tokens.cache.read)} cache · {money.format(m.cost)}
          </text>
        )}
      </For>
    </box>
  )
}

const tui: TuiPlugin = async (api) => {
  api.slots.register({
    order: 100,
    slots: {
      sidebar_content(_ctx, props) {
        return <View api={api} session_id={props.session_id} />
      },
    },
  })
}

const plugin: BuiltinTuiPlugin = {
  id,
  tui,
}

export default plugin
