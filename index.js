/**
 * dsh-think-loop-guard — abort degenerate repetition in model reasoning streams
 * and let the agent loop retry the step with a clean attempt.
 *
 * Host-only DSH bundle. No dependencies.
 *
 * DSH 0.4+ replaced the `agent/request-error` waterfall with
 * `agent/request-finish` (which fires for every finished request attempt and
 * carries the failure as `reason.failure`). Both hooks are registered so the
 * same build works on 0.2.x–0.3.x and 0.4.x; each host only emits one of them.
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

  /** Shared retry decision: bound retries per agent/turn/step and return `{ kind: 'retry' }`. */
  async function decideRetry(payload, next, failure) {
    if (failure?.code !== THINK_LOOP_CODE) return next()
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
  }

  // DSH 0.4+: one waterfall for every finished attempt; a failed attempt carries
  // `reason = { kind: 'error' | 'aborted', failure }`.
  ctx.on('agent/request-finish', (payload, next) => {
    const reason = payload?.reason
    const failure = reason && (reason.kind === 'error' || reason.kind === 'aborted')
      ? reason.failure
      : undefined
    return decideRetry(payload, next, failure)
  })

  // DSH 0.2.x–0.3.x: the removed error-only waterfall; `failure` is on the payload.
  ctx.on('agent/request-error', (payload, next) => decideRetry(payload, next, payload?.failure))
}
