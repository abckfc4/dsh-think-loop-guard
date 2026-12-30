# Think guard

Watches the model's reasoning stream for degenerate repetition and aborts the attempt before the loop burns the rest of the context.

## What it catches

- Identical lines, sentences or phrases repeated many times in a short window.
- Short 2–4 unit cycles repeated over and over.
- One sentence dominating the recent reasoning window.

Non-prose regions are masked before detection: fenced code blocks, inline code spans, Markdown blockquotes, and Markdown table rows. Literal repetition inside quoted data (for example a JSON sample, test input, or pasted user message) is therefore not treated as a reasoning loop.

## What it does

It ignores fenced code blocks, inline code spans, Markdown blockquotes and table rows when looking for loops, so quoted samples and structured output are not treated as degenerate repetition.

1. Closes the upstream reasoning stream at the first confirmed loop.
2. Ends that attempt with `THINK_LOOP`.
3. Asks the agent loop to retry the same step, up to two times by default.
4. Leaves prompts, conversation history, visible output and tool calls untouched.

No network access, no disk writes. Only a short tail of recent reasoning is held in memory while an attempt is active.

## Notes

This is a heuristic guard, not a correctness checker. A deliberately repetitive enumeration inside reasoning may trigger it; raise `minRepeats` / `minCycleRepeats` or disable the plugin row. It only inspects `reasoning-delta` chunks, and each retry is another billed model call.

Compatibility: DSH 0.4+ hands the retry decision through `agent/request-finish`; DSH 0.2.x–0.3.x use the legacy `agent/request-error` hook. Both feed the same per-agent/turn/step retry budget.

Source: https://github.com/abckfc4/dsh-think-loop-guard
