import assert from 'node:assert/strict'
import { createLoopDetector, detectRepetition } from '../lib/detector.js'
import {
  createGuardedStream,
  resolveGuardConfig,
  THINK_LOOP_CODE,
} from '../lib/stream-guard.js'
import { apply } from '../index.js'

let passed = 0
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1
      console.log(`ok ${passed} - ${name}`)
    })
    .catch((error) => {
      console.error(`FAIL - ${name}`)
      throw error
    })
}

function makeStream(chunks, options = {}) {
  let i = 0
  let returned = false
  return {
    get returned() {
      return returned
    },
    get consumed() {
      return i
    },
    [Symbol.asyncIterator]() {
      return this
    },
    async next() {
      if (i >= chunks.length) return { value: undefined, done: true }
      return { value: chunks[i++], done: false }
    },
    async return() {
      returned = true
      return { value: undefined, done: true }
    },
  }
}

async function collect(iterable) {
  const out = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}

const reasoning = (text, index = 0) => ({
  type: 'reasoning-delta',
  index,
  text,
})

// --- detector -------------------------------------------------------------

await test('normal varied reasoning is not flagged', () => {
  const text = '我先确认项目里有哪些文件，再读配置和入口代码；接着跑一遍测试，最后把改动与结果对照清单核验。'
  assert.equal(detectRepetition(text.repeat(1)), null)
  const detector = createLoopDetector()
  for (const ch of text.repeat(3)) {
    assert.equal(detector.push(ch), null)
  }
})

await test('single-sentence loop ("好。") is detected', () => {
  const hit = detectRepetition('好。'.repeat(12))
  assert.equal(hit?.type, 'repeated-sentence')
  assert.equal(hit?.count, 8)
})

await test('repeated-line loop is detected', () => {
  const hit = detectRepetition('（等）。好。\n'.repeat(9))
  assert.equal(hit?.type, 'repeated-line')
  assert.equal(hit?.count, 8)
})

await test('two-sentence cycle is detected', () => {
  const hit = detectRepetition('先检查一下。\n再确认一遍。\n'.repeat(8))
  assert.equal(hit?.type, 'repeated-cycle')
  assert.equal(hit?.cycleLength, 2)
})

await test('punctuation-free phrase loop is detected', () => {
  const hit = detectRepetition('好'.repeat(30))
  assert.equal(hit?.type, 'repeated-phrase')
})

await test('rolling detector triggers once and stays triggered', () => {
  const detector = createLoopDetector({ minChars: 16, minRepeats: 4 })
  const first = detector.push('好。'.repeat(10))
  assert.equal(first?.type, 'repeated-sentence')
  assert.equal(detector.push('。'), first)
})

await test('ordinary long reasoning remains clean across chunks', () => {
  const detector = createLoopDetector()
  const parts = [
    '用户要的是一个可在 DSH 中运行的守卫插件。',
    '先核对扩展点：llm/stream 是 waterfall，必须调用 next() 才不会截断下游。',
    '检测器只观察 reasoning-delta，不能误伤普通正文和工具调用。',
    '命中后终止上游迭代器，产出 THINK_LOOP 错误，再由 agent/request-error 决定重试。',
    '测试覆盖跨 chunk 的句子、循环周期、纯短语重复以及正常中文段落。',
    '最后写清安装、配置、限制和回滚方式，并跑通全部测试。',
  ]
  for (const part of parts) assert.equal(detector.push(part), null)
})

// --- stream guard ---------------------------------------------------------

await test('clean stream passes through with equivalent reasoning text', async () => {
  const upstream = makeStream([
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    reasoning('先看配置，'),
    reasoning('再看入口。'),
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: '先看配置，再看入口。' } },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: '正文没有变。' },
    { type: 'block-end', index: 1, block: { type: 'text', text: '正文没有变。' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const out = await collect(createGuardedStream(upstream, { holdBackChars: 8, retryDelayMs: 0 }))
  const reasoningText = out
    .filter((c) => c.type === 'reasoning-delta')
    .map((c) => c.text)
    .join('')
  assert.equal(reasoningText, '先看配置，再看入口。')
  assert.equal(out.at(-1).type, 'finish')
  assert.equal(out.at(-1).reason.kind, 'stop')
  assert.equal(upstream.returned, false)
})

await test('loop stream aborts upstream and ends with THINK_LOOP error', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    reasoning('好。'.repeat(12)),
    { type: 'text-delta', index: 1, text: 'should never be emitted' },
  ]
  const upstream = makeStream(chunks)
  const seen = []
  const out = await collect(createGuardedStream(upstream, {
    holdBackChars: 32,
    retryDelayMs: 0,
    minChars: 16,
  }, { onDetect: (hit, index) => seen.push([hit.type, index]) }))
  assert.deepEqual(seen, [['repeated-sentence', 0]])
  assert.equal(out.at(-1).type, 'finish')
  assert.equal(out.at(-1).reason.kind, 'error')
  assert.equal(out.at(-1).reason.failure.code, THINK_LOOP_CODE)
  assert.equal(upstream.returned, true)
  assert.equal(upstream.consumed, 2)
  assert.ok(!out.some((c) => c.type === 'text-delta'))
})

// --- plugin wiring --------------------------------------------------------

function makeContext() {
  const handlers = new Map()
  const warnings = []
  const ctx = {
    on(event, handler) {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
    logger: { warn: (...args) => warnings.push(args) },
  }
  return { ctx, handlers, warnings }
}

await test('plugin skips auxiliary requests by default', async () => {
  const { ctx, handlers } = makeContext()
  apply(ctx, { retryDelayMs: 0 })
  const guard = handlers.get('llm/stream')
  const original = makeStream([reasoning('好。'.repeat(12))])
  let called = false
  const out = guard({ purpose: 'session-title' }, () => {
    called = true
    return original
  })
  assert.equal(called, true)
  assert.equal(out, original)
})

await test('plugin guards conversation stream and logs without leaking text', async () => {
  const { ctx, handlers, warnings } = makeContext()
  apply(ctx, { retryDelayMs: 0, minChars: 16 })
  const guard = handlers.get('llm/stream')
  const out = await collect(guard({ sessionId: 's1' }, () => makeStream([reasoning('好。'.repeat(12))])))
  assert.equal(out.at(-1).reason.failure.code, THINK_LOOP_CODE)
  assert.equal(warnings.length, 1)
  assert.ok(!String(warnings[0].join(' ')).includes('好。'))
})

await test('THINK_LOOP retries are bounded per step and other errors delegate', async () => {
  const { ctx, handlers } = makeContext()
  apply(ctx, { retryDelayMs: 0, maxRetriesPerStep: 2 })
  const recover = handlers.get('agent/request-error')
  const agent = {}
  const payload = (code = THINK_LOOP_CODE) => ({
    agent,
    turn: 1,
    step: 2,
    provider: 'p',
    failure: { code, message: 'x' },
    signal: AbortSignal.abort,
  })
  let delegated = 0
  const next = async () => { delegated += 1; return undefined }
  const okSignal = new AbortController().signal
  const p = (code = THINK_LOOP_CODE) => ({
    agent,
    turn: 1,
    step: 2,
    provider: 'p',
    failure: { code, message: 'x' },
    signal: okSignal,
  })
  assert.deepEqual(await recover(p(), next), { kind: 'retry' })
  assert.deepEqual(await recover(p(), next), { kind: 'retry' })
  assert.equal(await recover(p(), next), undefined)
  assert.equal(delegated, 1)
  assert.equal(await recover(p('SERVER'), next), undefined)
  assert.equal(delegated, 2)
  assert.equal(await recover(p(), next), undefined)
  assert.equal(delegated, 3)
  void payload
})

await test('aborted signal is not retried', async () => {
  const { ctx, handlers } = makeContext()
  apply(ctx, { retryDelayMs: 0 })
  const recover = handlers.get('agent/request-error')
  let delegated = 0
  const result = await recover({
    agent: {},
    turn: 1,
    step: 1,
    failure: { code: THINK_LOOP_CODE, message: 'x' },
    signal: AbortSignal.abort(),
  }, async () => { delegated += 1; return undefined })
  assert.equal(result, undefined)
  assert.equal(delegated, 1)
})

await test('resolveGuardConfig applies defaults and clamps', () => {
  const cfg = resolveGuardConfig({ minRepeats: 0, maxRetriesPerStep: 999 })
  assert.equal(cfg.onlyConversation, true)
  assert.equal(cfg.detector.minRepeats, 2)
  assert.equal(cfg.maxRetriesPerStep, 10)
})

console.log(`ALL ${passed} TESTS PASSED`)
