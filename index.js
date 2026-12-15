/**
 * dsh-think-loop-guard — abort degenerate repetition in model reasoning streams
 * and let the agent loop retry the step with a clean attempt.
 *
 * Host-only DSH bundle. No dependencies.
 */

import {
  createGuardedStream,
  resolveGuardConfig,
  THINK_LOOP_CODE,
  waitWithAbort,
} from './lib/stream-guard.js'

export const name = 'think-guard'

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} config
 */
export function apply(ctx, config = {}) {
  const cfg = resolveGuardConfig(config)
  if (!cfg.enabled) return

  // Per-agent retry budget, keyed by open turn/step. WeakMap avoids retaining
  // disposed agents; the inner Map is bounded by the number of open steps.
  const retriesByAgent = new WeakMap()
  const fallbackRetries = new Map()
  function budgetFor(agent) {
    if (agent && (typeof agent === 'object' || typeof agent === 'function')) {
      let budget = retriesByAgent.get(agent)
      if (!budget) {
        budget = new Map()
        retriesByAgent.set(agent, budget)
      }
      return budget
    }
    return fallbackRetries
  }

  ctx.on('llm/stream', (options, next) => {
    if (cfg.onlyConversation && options?.purpose !== undefined) return next()
    const upstream = next()
    return createGuardedStream(upstream, cfg, {
      onDetect(hit, blockIndex) {
        try {
          ctx.logger?.warn?.(
            'think-guard: %s in reasoning block %d (%d repeats); aborting attempt for retry',
            hit.type,
            blockIndex,
            hit.count,
          )
        } catch {
          // Logging must never break the stream or the recovery path.
        }
      },
    })
  })

  ctx.on('agent/request-error', async (payload, next) => {
    if (payload?.failure?.code !== THINK_LOOP_CODE) return next()
    if (payload?.signal?.aborted) return next()
    const budget = budgetFor(payload?.agent)
    const key = `${payload?.turn ?? 'turn'}:${payload?.step ?? 'step'}`
    const used = budget.get(key) ?? 0
    if (used >= cfg.maxRetriesPerStep) return next()

    if (cfg.retryDelayMs > 0) {
      const ok = await waitWithAbort(cfg.retryDelayMs, payload.signal)
      if (!ok) return next()
    }
    if (payload?.signal?.aborted) return next()

    budget.set(key, used + 1)
    try {
      ctx.logger?.warn?.(
        'think-guard: retrying turn %s step %s after THINK_LOOP (%d/%d)',
        payload?.turn,
        payload?.step,
        used + 1,
        cfg.maxRetriesPerStep,
      )
    } catch {
      // Ignore logger failures.
    }
    return { kind: 'retry' }
  })
}
