<p align="center">
  <picture>
    <source srcset="packages/console/app/src/asset/logo-ornate-dark.svg" media="(prefers-color-scheme: dark)">
    <source srcset="packages/console/app/src/asset/logo-ornate-light.svg" media="(prefers-color-scheme: light)">
    <img src="packages/console/app/src/asset/logo-ornate-light.svg" alt="DeepClaw logo">
  </picture>
</p>
<p align="center"><b>DeepClaw TS</b> — 基于 <a href="https://github.com/anomalyco/opencode">opencode</a> 二次开发的高性价比 AI 编码智能体。</p>

> **二次开发声明**:DeepClaw TS 是开源项目
> [opencode](https://github.com/anomalyco/opencode)(AI 编码智能体)的分支衍生作品,
> 沿用其 MIT 许可证发布,详见 [LICENSE](LICENSE)。上游项目与 DeepClaw 无隶属关系。

---

## 为什么是 DeepClaw

DeepClaw 保留 opencode 久经考验的底座(终端/Web UI、工具链、LSP、MCP、权限、插件),
并针对 **DeepSeek 模型家族**与长任务 Agent 工作流增加了一整套**学习闭环**:

- **提示词缓存工程** — 字节级稳定的 system 前缀、进程级冻结的记忆/技能快照;
  DeepSeek 实测缓存命中率约 **96%**(命中约 $0.07/M,未命中 $0.27/M)。
- **记忆系统(P0–P4)** — 双文件持久记忆(原子写 + 预算淘汰);后台记忆审查在
  "对话自然停顿"时提取事实;LLM 记忆选择器只注入最高价值的条目(带逐条年龄衰减);
  FTS5 中文全文会话搜索。
- **技能自学** — 子代理按需从 SkillHub 学习技能,装入 per-session 沙箱
  (任务结束即弃,依赖装在沙箱 venv,绝不污染系统环境);主代理把可复用模式沉淀到
  本地技能库,子代理搜索时本地优先(双向融合)。
- **Swarm 协作** — Orchestrator–Worker 并行委派 + 对等消息总线
  (`subagent_send/recv/status`)、专家子代理(research/writer/reviewer)、
  递归深度控制。
- **参数进化** — 本地记录会话指标;可选后台审查提出有边界的参数调整建议,
  带版本快照可回退地应用。
- **微压缩(Micro)** — 触发完整 LLM 摘要前,当上下文水位越过阈值时先零成本
  裁剪旧工具输出;压缩后自动重注入最近的文件/技能上下文。
- **内置评测** — `deepclaw eval` 端到端跑 DGM 风格任务,Python 子进程判分,
  结果落盘数据目录。
- **可观测性** — TUI 侧边栏展示会话成本、缓存命中率、逐次调用用量明细。

## 快速开始

需要 [Bun](https://bun.sh) ≥ 1.x。

```bash
# TUI
bun run dev

# 后端 + Web UI(两个终端)
bun run --cwd packages/opencode --conditions=browser src/index.ts serve
bun run --cwd packages/app dev            # http://localhost:3000

# 单次运行
bun run --cwd packages/opencode --conditions=browser src/index.ts run "消息" -m deepseek/deepseek-v4-flash

# 内置评测
bun run --cwd packages/opencode --conditions=browser src/index.ts eval --only <用例> -m deepseek/deepseek-v4-flash

# 用量/缓存统计
bun run --cwd packages/opencode --conditions=browser src/index.ts stats
```

模型提供商配置在 `~/.config/deepclaw/deepclaw.jsonc`(schema 与 opencode 一致,
配置目录为 `deepclaw`)。

## 相对上游 opencode 的增强

| 领域 | DeepClaw TS |
|---|---|
| 模型 | DeepSeek 优化提示词、缓存前缀工程 |
| 记忆 | P0–P2 审查 + 选择器 + 年龄衰减 + FTS5 会话搜索 |
| 技能 | SkillHub 按需学习、沙箱隔离、本地双向融合 |
| 编排 | Swarm 消息总线、专家子代理、深度控制 |
| 评测 | 内置 `deepclaw eval` 判分器 |
| 上下文 | 微压缩 + 压缩后重注入 |
| 进化 | 指标驱动的参数进化,版本快照可回退 |
| 可观测性 | TUI 侧边栏缓存命中/成本面板 |

## 开发说明

- 工作树:`packages/*` monorepo(保留 opencode 布局)。
- 测试:`bun run --cwd packages/opencode test`(已知的环境相关预存在失败见
  `LEARNING.md`)。
- 项目状态与路线图:`LEARNING.md`、`CACHING.md`。

## 许可证

MIT — 详见 [LICENSE](LICENSE)。DeepClaw TS 是 opencode(MIT,Copyright (c) 2025
opencode)的衍生作品,已保留原始版权声明。
