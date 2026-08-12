<p align="center">
  <picture>
    <source srcset="packages/console/app/src/asset/logo-ornate-dark.svg" media="(prefers-color-scheme: dark)">
    <source srcset="packages/console/app/src/asset/logo-ornate-light.svg" media="(prefers-color-scheme: light)">
    <img src="packages/console/app/src/asset/logo-ornate-light.svg" alt="DeepClaw logo">
  </picture>
</p>
<p align="center"><b>DeepClaw TS</b> — a cost-efficient AI coding agent, built on top of <a href="https://github.com/anomalyco/opencode">opencode</a>.</p>

> **Derivative work notice**: DeepClaw TS is a second-development (fork) of
> [opencode](https://github.com/anomalyco/opencode), an open source AI coding
> agent. It is distributed under the same MIT license; see [LICENSE](LICENSE).
> The upstream project is not affiliated with DeepClaw.

---

## Why DeepClaw

DeepClaw keeps opencode's battle-tested harness (terminal/Web UI, toolchain,
LSP, MCP, permissions, plugins) and adds a **learning loop** optimized for the
DeepSeek model family and long-running agent workflows:

- **Prompt-cache engineering** — byte-stable system prefixes, per-process
  frozen memory/skill snapshots; measured ~96% cache hit rate on DeepSeek
  (about $0.07/M vs $0.27/M when cold).
- **Memory system (P0–P4)** — dual-file durable memory with atomic writes and
  budget eviction; background memory review that extracts facts on natural
  pauses; an LLM memory selector that injects only the highest-value entries
  (with per-entry age decay); FTS5 Chinese full-text session search.
- **Skill learning** — subagents learn skills on demand from the SkillHub
  registry inside per-session sandboxes (discarded when the task ends,
  dependencies in sandbox venvs — never touches the system environment); the
  main agent distills reusable patterns into a local skill library that
  subagents search first (two-way fusion).
- **Swarm orchestration** — parallel Orchestrator–Worker delegation with a
  peer message bus (`subagent_send/recv/status`), expert subagents
  (research/writer/reviewer), recursive depth control.
- **Parameter evolution** — session metrics are recorded locally; an optional
  background review proposes bounded adjustments to harness parameters,
  applied with versioned snapshots for rollback.
- **Micro compaction** — before a full LLM summary, old tool outputs are
  pruned at zero API cost when the context watermark crosses the threshold,
  with post-compact re-injection of recent files/skills.
- **Built-in evaluation** — `deepclaw eval` runs DGM-style tasks end-to-end
  with Python-subprocess scoring; results land under the data directory.
- **Observability** — the TUI sidebar shows session cost, cache hit rate, and
  per-call usage details.

## Quick start

Requires [Bun](https://bun.sh) ≥ 1.x.

```bash
# TUI
bun run dev

# Backend + Web UI (two terminals)
bun run --cwd packages/opencode --conditions=browser src/index.ts serve
bun run --cwd packages/app dev            # http://localhost:3000

# Run a single prompt
bun run --cwd packages/opencode --conditions=browser src/index.ts run "message" -m deepseek/deepseek-v4-flash

# Built-in evaluation
bun run --cwd packages/opencode --conditions=browser src/index.ts eval --only <case> -m deepseek/deepseek-v4-flash

# Usage/cache stats
bun run --cwd packages/opencode --conditions=browser src/index.ts stats
```

Configure model providers in `~/.config/deepclaw/deepclaw.jsonc` (the same
schema as opencode, under the `deepclaw` config directory).

## Enhancements vs upstream opencode

| Area | DeepClaw TS |
|---|---|
| Model | DeepSeek-optimized system prompt, cache-prefix engineering |
| Memory | P0–P2 review + selector + age decay + FTS5 session search |
| Skills | SkillHub on-demand learning, sandboxed, two-way local fusion |
| Orchestration | Swarm message bus, expert subagents, depth control |
| Evaluation | `deepclaw eval` built-in scorer |
| Context | Micro compaction + post-compact re-injection |
| Evolution | Metrics-driven parameter evolution with versioned rollback |
| Observability | TUI sidebar cache-hit/cost panel |

## Development notes

- Working tree: `packages/*` monorepo (opencode layout preserved).
- Tests: `bun run --cwd packages/opencode test` (known pre-existing env-related
  failures are documented in `LEARNING.md`).
- Project state and roadmap: `LEARNING.md`, `CACHING.md`.

## License

MIT — see [LICENSE](LICENSE). DeepClaw TS is a derivative work of opencode
(MIT, Copyright (c) 2025 opencode); the original notice is retained.
