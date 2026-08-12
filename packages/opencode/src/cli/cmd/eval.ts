import { Effect } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { Global } from "@opencode-ai/core/global"
import { createOpencodeClient, type OpencodeClient } from "@opencode-ai/sdk/v2"
import { effectCmd } from "../effect-cmd"

/**
 * `deepclaw eval` — built-in benchmark runner (DGM-style yaml). For each case,
 * prompt the model for a Python function, exec the returned code against the
 * public examples, and score with value comparison (repr-normalized). Results
 * are printed and appended to Global.Path.data/eval/ for history.
 */

const DEFAULT_BENCHMARK = path.join(
  os.homedir(),
  "文档/darwin-godel-machine/config/benchmarks/humaneval_calibrated.yaml",
)

type ModelInput = Parameters<OpencodeClient["session"]["prompt"]>[0]["model"]

function pick(value: string | undefined): ModelInput | undefined {
  if (!value) return undefined
  const [providerID, ...rest] = value.split("/")
  return { providerID, modelID: rest.join("/") } as ModelInput
}

export interface EvalCase {
  function_name: string
  task_description?: string
  inputs: string[]
  expected_outputs: string[]
}

export function buildPrompt(taskPrompt: string, c: EvalCase): string {
  const lines = [
    taskPrompt.trim(),
    "",
    `Function: ${c.function_name}`,
    `Task: ${c.task_description ?? ""}`,
    "Examples:",
    ...c.inputs.map((inp, i) => `  ${c.function_name}(${inp}) -> ${c.expected_outputs[i]}`),
    "",
    "Return ONLY the Python code defining this function. No markdown fences, no explanation.",
  ]
  return lines.join("\n")
}

export function extractCode(output: string): string {
  const fenced = output.match(/```(?:python)?\s*\n([\s\S]*?)```/)
  if (fenced) return fenced[1]!.trim()
  const def = output.match(/(def [\s\S]+)/)
  if (def) return def[1]!.trim()
  return output.trim()
}

export function normValue(v: unknown): string {
  return typeof v === "string" ? v : JSON.stringify(v)
}

/**
 * Score an implementation by executing it in a python3 subprocess (the model
 * returns Python; Bun/JS cannot exec it). Python semantics match DGM's
 * PartialCreditScorer: `eval` each input (tuples unpack), compare with repr
 * normalization (strings kept verbatim).
 */
export function scoreCase(
  code: string,
  func: string,
  inputs: string[],
  expected: string[],
): number {
  const cases = inputs.map((inp, i) => [inp, expected[i]])
  const script = `
import json
import sys
code = sys.stdin.read()
ns = {}
try:
    exec(code, ns)
    fn = ns.get(${JSON.stringify(func)})
    if not callable(fn):
        print(json.dumps({"passed": 0, "total": ${cases.length}}))
        raise SystemExit
except SystemExit:
    raise
except Exception:
    print(json.dumps({"passed": 0, "total": ${cases.length}}))
    raise SystemExit
passed = 0
for inp, exp in ${JSON.stringify(cases)}:
    try:
        args = eval(inp)
        got = fn(*args) if isinstance(args, tuple) else fn(args)
        expv = eval(exp)
        norm = lambda v: v if isinstance(v, str) else repr(v)
        if norm(got) == norm(expv):
            passed += 1
    except Exception:
        pass
print(json.dumps({"passed": passed, "total": ${cases.length}}))
`
  const res = spawnSync("python3", ["-c", script], {
    input: code,
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
  })
  if (res.status !== 0) return 0
  try {
    const out = JSON.parse(res.stdout.trim()) as { passed: number; total: number }
    return out.total > 0 ? out.passed / out.total : 0
  } catch {
    return 0
  }
}

interface RunOptions {
  benchmark: string
  only?: string[]
  limit?: number
  model?: string
  agent?: string
  dir?: string
}

interface CaseResult {
  function: string
  score: number
  time: number
}

interface EvalResult {
  benchmark: string
  total: number
  results: CaseResult[]
}

async function runEval(input: RunOptions): Promise<EvalResult> {
  const bench = Bun.YAML.parse(await Bun.file(input.benchmark).text()) as {
    name?: string
    task_prompt?: string
    prompt_test_cases?: EvalCase[]
  }
  const taskPrompt = bench.task_prompt ?? ""
  let cases = bench.prompt_test_cases ?? []
  if (input.only && input.only.length > 0) {
    cases = cases.filter((c) => input.only!.includes(c.function_name))
  }
  if (input.limit && input.limit > 0) cases = cases.slice(0, input.limit)
  if (cases.length === 0) throw new Error("no test cases matched (check --only/--limit)")

  const directory = input.dir ? path.resolve(process.cwd(), input.dir) : process.cwd()
  const fetchFn = (async (req: RequestInfo | URL, init?: RequestInit) => {
    const { Server } = await import("@/server/server")
    const { ServerAuth } = await import("@/server/auth")
    const request = new Request(req, init)
    const headers = new Headers(request.headers)
    const auth = ServerAuth.header()
    if (auth) headers.set("Authorization", auth)
    return Server.Default().app.fetch(new Request(request, { headers }))
  }) as typeof fetch
  const sdk = createOpencodeClient({ baseUrl: "http://opencode.internal", fetch: fetchFn, directory })
  const model = pick(input.model)

  const results: CaseResult[] = []
  for (const c of cases) {
    const prompt = buildPrompt(taskPrompt, c)
    const t0 = Date.now()
    const session = await sdk.session.create({ title: `eval:${c.function_name}`, permission: [] })
    const resp = await sdk.session.prompt({
      sessionID: session.data!.id!,
      agent: input.agent ?? "build",
      model,
      parts: [{ type: "text", text: prompt }],
    })
    const text = (resp.data?.parts ?? [])
      .filter((p) => p.type === "text")
      .map((p) => (p as { text?: string }).text ?? "")
      .join("\n")
    const code = extractCode(text)
    const score = scoreCase(code, c.function_name, c.inputs, c.expected_outputs)
    const time = Date.now() - t0
    results.push({ function: c.function_name, score: Math.round(score * 100) / 100, time })
    console.log(`[${results.length}/${cases.length}] ${c.function_name}: ${(score * 100).toFixed(0)}% (${(time / 1000).toFixed(0)}s)`)
  }

  const total = Math.round((results.reduce((a, r) => a + r.score, 0) / results.length) * 100) / 100
  return { benchmark: bench.name ?? path.basename(input.benchmark), total, results }
}

function persistResult(result: EvalResult, input: RunOptions) {
  const dir = path.join(Global.Path.data, "eval")
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${Date.now()}-${result.benchmark.replace(/[^\w.-]+/g, "_")}.json`)
  fs.writeFileSync(file, JSON.stringify({ ...result, options: input, time: new Date().toISOString() }, null, 2))
  return file
}

export const EvalCommand = effectCmd({
  command: "eval",
  describe: "Run a DGM-style benchmark against DeepClaw and report scores",
  instance: true,
  builder: (yargs) =>
    yargs
      .option("benchmark", {
        type: "string",
        alias: "b",
        describe: "Path to a DGM-style benchmark yaml",
        default: DEFAULT_BENCHMARK,
      })
      .option("only", {
        type: "string",
        describe: "Comma-separated function names to run",
      })
      .option("limit", { type: "number", describe: "Run only the first N cases" })
      .option("model", { type: "string", describe: "Model in provider/model format" })
      .option("agent", { type: "string", describe: "Agent to run (default build)" })
      .option("dir", { type: "string", describe: "Working directory for the run" })
      .option("json", { type: "boolean", describe: "Print structured JSON result" }),
  handler: Effect.fn("Cli.eval")(function* (args) {
    const only = args.only ? (args.only as string).split(",").map((s: string) => s.trim()).filter(Boolean) : undefined
    const input: RunOptions = {
      benchmark: args.benchmark as string,
      only,
      limit: args.limit as number | undefined,
      model: args.model as string | undefined,
      agent: args.agent as string | undefined,
      dir: args.dir as string | undefined,
    }
    const result = yield* Effect.promise(() => runEval(input))
    const file = yield* Effect.sync(() => persistResult(result, input))
    if (args.json) {
      console.log(JSON.stringify(result, null, 2))
    } else {
      console.log(`\n=== ${result.benchmark}: ${result.total.toFixed(2)} ===`)
      for (const r of result.results) {
        console.log(`  ${r.function}: ${r.score.toFixed(2)} (${(r.time / 1000).toFixed(0)}s)`)
      }
    }
    console.log(`结果已写入 ${file}`)
  }),
})
