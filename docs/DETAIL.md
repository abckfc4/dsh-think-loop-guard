# Think guard

Watches the model's reasoning stream for degenerate repetition and aborts the attempt before the loop burns the rest of the context.

## What it catches

- Identical lines, sentences or phrases repeated many times in a short window.
- Short 2–4 unit cycles repeated over and over.
- One sentence dominating the recent reasoning window.

## What it does

1. Closes the upstream reasoning stream at the first confirmed loop.
2. Ends that attempt with `THINK_LOOP`.
3. Asks the agent loop to retry the same step, up to two times by default.
4. Leaves prompts, conversation history, visible output and tool calls untouched.

No network access, no disk writes. Only a short tail of recent reasoning is held in memory while an attempt is active.

## Notes

This is a heuristic guard, not a correctness checker. A deliberately repetitive enumeration inside reasoning may trigger it; raise `minRepeats` / `minCycleRepeats` or disable the plugin row. It only inspects `reasoning-delta` chunks, and each retry is another billed model call.

Source: https://github.com/abckfc4/dsh-think-loop-guard
