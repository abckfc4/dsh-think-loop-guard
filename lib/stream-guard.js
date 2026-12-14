import { createLoopDetector } from './detector.js'

export const THINK_LOOP_CODE = 'THINK_LOOP'

/** Resolve the guard options from a plugin config row. */
export function resolveGuardConfig(config = {}) {
  const c = config && typeof config === 'object' ? config : {}
  const d = c.detector && typeof c.detector === 'object' ? c.detector : c
  const num = (value, fallback, min, max = Number.POSITIVE_INFINITY) => (
    Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
  )
  const int = (value, fallback, min, max = Number.MAX_SAFE_INTEGER) => (
    Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback
  )
  return {
    enabled: c.enabled !== false,
    onlyConversation: c.onlyConversation !== false,
    holdBackChars: int(c.holdBackChars, 96, 0, 4096),
    maxRetriesPerStep: int(c.maxRetriesPerStep, 2, 0, 10),
    retryDelayMs: int(c.retryDelayMs, 200, 0, 60000),
    detector: {
      windowChars: int(d.windowChars, 1600, 64, 16000),
      minChars: int(d.minChars, 48, 1, 16000),
      minRepeats: int(d.minRepeats, 8, 2, 200),
      minCycleRepeats: int(d.minCycleRepeats, 6, 2, 200),
      maxCycleLength: int(d.maxCycleLength, 4, 1, 16),
      maxPeriodChars: int(d.maxPeriodChars, 48, 1, 512),
      minWindowRepeats: int(d.minWindowRepeats, 12, 2, 500),
      minWindowShare: num(d.minWindowShare, 0.45, 0, 1),
    },
  }
}

/**
 * Wrap an AsyncIterable<StreamChunk> and guard reasoning streams.
 * Reasoning text is held back up to holdBackChars so a loop can be cut before
 * its repeated tail is shown. Any loop aborts the upstream iterator and ends
 * with a terminal THINK_LOOP error finish; the agent loop can then retry.
 */
export function createGuardedStream(upstream, config, hooks = {}) {
  const cfg = resolveGuardConfig(config)
  const onDetect = hooks.onDetect
  const iterator = upstream[Symbol.asyncIterator]()

  return (async function* guarded() {
    const states = new Map()
    let closed = false
    let finished = false

    function* flushAll() {
      for (const [index, state] of states) {
        if (!state.pending) continue
        const text = state.pending
        state.pending = ''
        yield { type: 'reasoning-delta', index, text }
      }
    }

    try {
      while (true) {
        const step = await iterator.next()
        if (step.done) {
          finished = true
          break
        }
        const chunk = step.value
        if (chunk === null || typeof chunk !== 'object') {
          yield* flushAll()
          yield chunk
          continue
        }

        if (chunk.type === 'reasoning-delta') {
          let state = states.get(chunk.index)
          if (!state) {
            state = { detector: createLoopDetector(cfg.detector), pending: '' }
            states.set(chunk.index, state)
          }
          const hit = state.detector.push(chunk.text)
          if (hit) {
            const failure = {
              code: THINK_LOOP_CODE,
              message: `think-guard aborted a repetitive reasoning stream (${hit.type}, ${hit.count} repeats)`,
            }
            onDetect?.(hit, chunk.index)
            closed = true
            try {
              await iterator.return?.()
            } catch {
              // A provider iterator may already be closed; the terminal error
              // still ends this attempt cleanly.
            }
            yield { type: 'finish', reason: { kind: 'error', failure } }
            return
          }
          state.pending += chunk.text
          if (state.pending.length > cfg.holdBackChars) {
            const cut = state.pending.length - cfg.holdBackChars
            const text = state.pending.slice(0, cut)
            state.pending = state.pending.slice(cut)
            if (text) yield { type: 'reasoning-delta', index: chunk.index, text }
          }
          continue
        }

        // Keep stream order: release buffered reasoning before block-end/other
        // block events, then handle block boundaries.
        yield* flushAll()
        if (chunk.type === 'block-start' && chunk.blockType === 'reasoning') {
          states.set(chunk.index, { detector: createLoopDetector(cfg.detector), pending: '' })
        } else if (chunk.type === 'block-end' && chunk.block?.type === 'reasoning') {
          states.delete(chunk.index)
        }
        yield chunk
      }
      yield* flushAll()
    } finally {
      if (!closed && !finished) {
        try {
          await iterator.return?.()
        } catch {
          // Ignore cleanup failure; the consumer already saw the error.
        }
      }
    }
  })()
}

export function waitWithAbort(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve(!signal?.aborted)
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve(true)
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      resolve(false)
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}
