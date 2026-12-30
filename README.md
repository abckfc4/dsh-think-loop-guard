# dsh-think-loop-guard · 思考去重守卫

> 模型开始复读机了？直接掐断，换个采样重试。

DeepSeek Harness 的小型宿主端插件，监控模型推理流。一旦出现短句、短语或周期性重复循环（经典的「好。好。好。好。…」），它会中止这次尝试、以 `THINK_LOOP` 错误结束，并让智能体以新的采样重试同一步骤，重试次数有上限。

不改写提示词，不改对话历史，可见文本与工具调用不受影响。无运行时依赖、无构建步骤，要求 Node >= 22。安装：在 DSH 里打开 **Plugins → Add plugin**，填这个目录的本地路径即可。

姊妹项目：[dsh-memory-tracks](https://github.com/abckfc4/dsh-memory-tracks) —— 本地优先的多轨记忆，压缩之后原话也能原样捞回来。

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-think-loop-guard"><img alt="npm" src="https://img.shields.io/npm/v/dsh-think-loop-guard"></a>
  <a href="https://github.com/abckfc4/dsh-think-loop-guard/releases/tag/v0.1.4"><img alt="GitHub release" src="https://img.shields.io/github/v/release/abckfc4/dsh-think-loop-guard"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <img alt="Node >= 22" src="https://img.shields.io/badge/node-%3E%3D22-3c873a">
  <img alt="DSH plugin" src="https://img.shields.io/badge/DSH-plugin-8b5cf6">
</p>

<p align="center">
  <img src="docs/demo.gif" alt="dsh-think-loop-guard: detect a reasoning loop, abort it, retry the step" width="100%">
</p>

---


A small host-only plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) that watches the model's **reasoning stream** for degenerate repetition and cuts it off before the loop wastes the rest of the context.

If the model starts repeating a short line, sentence, phrase, or cycle (the classic `好。好。好。好。…`), the plugin:

1. aborts that model attempt instead of letting it keep looping;
2. ends the attempt with a structured `THINK_LOOP` error;
3. asks the agent loop to retry the same step with a fresh sample;
4. gives up after a bounded number of retries per step and lets the original error surface.

Prompts and conversation history are never rewritten. Visible text and tool calls pass through unchanged.

## Install

Clone first:

```bash
git clone https://github.com/abckfc4/dsh-think-loop-guard.git
```

The package is a self-contained DSH bundle (`dsh.bundle.patch` points at `cordis.patch.yml`). No runtime dependencies and no build step.

### From npm

Published as [`dsh-think-loop-guard`](https://www.npmjs.com/package/dsh-think-loop-guard) on npm (latest 0.1.4):

```sh
dsh plugin --profile desktop add dsh-think-loop-guard
```

### From GitHub or the plugin market

```sh
dsh plugin --profile desktop add github:abckfc4/dsh-think-loop-guard
```

In a plugin market that indexes GitHub `dsh-plugin` repositories, search **Think guard** / `dsh-think-loop-guard` and install it after confirming the source is `github:abckfc4/dsh-think-loop-guard`.

### From a release tarball (no Git required)

If the DSH host cannot find `git`, use the packaged tarball from the GitHub Release instead:

```sh
dsh plugin --profile desktop add https://github.com/abckfc4/dsh-think-loop-guard/releases/download/v0.1.4/dsh-think-loop-guard-0.1.4.tgz
```

### From a local checkout

Open **Plugins → Add plugin** and enter the local path to this directory, or install it through `plugin_manager` / the usual bundle flow.

After installation the **思考去重守卫 / Think guard** row appears in Plugins. Disable the row to turn the guard off. Tested against the DSH `0.2.2-rc.2`, `0.4.0-rc.2` and `0.4.1-alpha.1` surfaces (`llm/stream` waterfall; `agent/request-finish` waterfall on DSH 0.4+, legacy `agent/request-error` waterfall on 0.2.x–0.3.x). Requires Node >= 22.

## How it works

The plugin registers these listeners:

- **`llm/stream`** wraps the upstream chunk stream. It only inspects `reasoning-delta` chunks. A small tail is held back (`holdBackChars`, default 96) so a repeated tail can be dropped before it is displayed. The detector checks the recent window (`windowChars`, default 1600) for:
  - consecutive identical lines or sentences (`minRepeats`, default 8);
  - a short cycle of 2–4 units repeated `minCycleRepeats` times (default 6);
  - a punctuation-free phrase repeating in the tail;
  - one sentence unit dominating the window (`minWindowRepeats` 12, share >= 45%).
- On a hit it closes the upstream async iterator, keeps the buffered tail hidden, and yields a terminal `finish` chunk with `kind: "error"` and `code: "THINK_LOOP"`.
- **`agent/request-finish`** (DSH 0.4+) and the legacy **`agent/request-error`** (DSH 0.2.x–0.3.x) handle `THINK_LOOP`. On 0.4+ the failure arrives as `reason.failure` on the finished attempt; the legacy hook carries `failure` directly. Both count retries per agent, turn, and step, wait a short delay, and return `{ kind: "retry" }` while under `maxRetriesPerStep` (default 2). Other failures, clean finishes, and exhausted budgets are delegated as-is.

There is no network request and no disk write. The detector keeps only the recent reasoning tail in memory for the lifetime of the attempt; logs contain only the hit type, block index, and repeat count, never the model's text.

## Configuration

All fields are optional. Put them under the plugin row's `config:` in the profile patch. Both flat and nested `detector` forms are accepted.

```yaml
config:
  enabled: true
  onlyConversation: true      # skip auxiliary requests that set options.purpose
  holdBackChars: 96           # reasoning tail held back from live output
  maxRetriesPerStep: 2        # 0 = abort only, never retry
  retryDelayMs: 200
  windowChars: 1600
  minChars: 48                # minimum reasoning chars before checking
  minRepeats: 8               # repeated line / sentence / phrase threshold
  minCycleRepeats: 6
  maxCycleLength: 4
  maxPeriodChars: 48
  minWindowRepeats: 12
  minWindowShare: 0.45
```

If `onlyConversation` is `true` (default), requests with `options.purpose` set are passed straight through.

## Limitations

- It is a **heuristic guard**, not a semantic correctness checker. A genuinely repetitive enumeration or code block inside reasoning can trip it; raise `minRepeats`/`minCycleRepeats` or set `enabled: false` if that gets in the way.
- It only watches `reasoning-delta`. Repeated visible text and repeated tool-call arguments are not inspected.
- A retry re-runs the same step and is another billed model call. If the model is deterministic it may loop again until `maxRetriesPerStep` is exhausted; the final error is then passed downstream.
- It does not change prompts, sampling, or model choice. Direct `ctx.llm.stream()` callers outside the agent loop are aborted with the error but have no agent step to retry.
- No client UI: it is a background stream guard only.

## Test

```sh
node tests/run.mjs
```

The suite covers clean reasoning pass-through, repeated sentence/line/cycle/phrase detection, upstream abort, `THINK_LOOP` retry budgeting, auxiliary-request skip, abort handling, config clamping, and false-positive guards for fenced code, inline code, blockquotes and tables (22 tests). No dependencies.

## License

MIT

---

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
