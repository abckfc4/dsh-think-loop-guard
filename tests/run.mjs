import assert from 'node:assert/strict'
import { createLoopDetector, detectRepetition, maskNonProse } from '../lib/detector.js'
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

// --- false-positive guards -------------------------------------------------

await test('fenced code block with repeated lines is not flagged', () => {
  const text = '用户给了一段代码，我需要检查它：\n```js\n'
    + 'console.log(value)\n'.repeat(10)
    + '```\n代码里同样的日志语句出现了十次，这是示例，不是模型陷入循环。'
  assert.equal(detectRepetition(text), null)
})

await test('fenced JSON sample with repeated entries is not flagged', () => {
  const text = '我要构造一个测试数组：\n```json\n'
    + '  "same",\n'.repeat(10)
    + '```\n这样能演示数组元素并不要求互不相同。'
  assert.equal(detectRepetition(text), null)
})

await test('blockquoted user text with repeated sentence is not flagged', () => {
  const text = '用户原始消息里说：\n> ' + '这句话真的重要。'.repeat(10)
    + '\n\n我理解他是在强调，而不是让我重复。'
  assert.equal(detectRepetition(text), null)
})

await test('inline code containing repeated literals is not flagged', () => {
  const text = '最直接的验证方式是把字符串用 `' + '好。'.repeat(10)
    + '` 表示，然后统计它的长度。'
  assert.equal(detectRepetition(text), null)
})

await test('markdown table with repeated rows is not flagged', () => {
  const text = '比较几次结果：\n| 测试 | 结果 |\n|---|---|\n'
    + '| 同一句 | 通过 |\n'.repeat(8)
    + '\n这些是表格行，不是重复循环。'
  assert.equal(detectRepetition(text), null)
})

await test('real loop after a quoted code block is still detected', () => {
  const text = '先看一眼日志，确认原因。\n```js\n'
    + 'console.log(value)\n'.repeat(10)
    + '```\n' + '好。'.repeat(10)
  const hit = detectRepetition(text)
  assert.equal(hit?.type, 'repeated-sentence')
  assert.equal(hit?.count, 8)
})

await test('rolling detector ignores code fences across arbitrary chunk splits', () => {
  const text = '先检查这段示例代码：\n```js\n'
    + 'next()\n'.repeat(180)
    + '```\n这里没有任何推理循环，继续分析下一行。'
  const detector = createLoopDetector({ minChars: 16, minRepeats: 6 })
  for (let i = 0; i < text.length; i += 7) {
    assert.equal(detector.push(text.slice(i, i + 7)), null)
  }
})

await test('rolling detector still catches a loop after a fenced block closes', () => {
  const code = '```js\n' + 'next()\n'.repeat(20) + '```\n'
  const detector = createLoopDetector({ minChars: 16, minRepeats: 4 })
  for (let i = 0; i < code.length; i += 5) assert.equal(detector.push(code.slice(i, i + 5)), null)
  const hit = detector.push('好。'.repeat(10))
  assert.equal(hit?.type, 'repeated-sentence')
})

await test('periodic tail detects exact minRepeats copies and rejects one fewer', () => {
  const hit = detectRepetition('好'.repeat(8))
  assert.equal(hit?.type, 'repeated-phrase')
  assert.equal(hit?.period, 1)
  assert.equal(hit?.count, 8)
  assert.equal(detectRepetition('好'.repeat(7)), null)

  const opts = { minRepeats: 4, maxPeriodChars: 8 }
  const exact = detectRepetition('abc'.repeat(4), opts)
  assert.equal(exact?.type, 'repeated-phrase')
  assert.equal(exact?.period, 3)
  assert.equal(exact?.count, 4)
  assert.equal(detectRepetition('abc'.repeat(3), opts), null)
})

await test('rolling detector keeps fence state when a code block exceeds the kept tail', () => {
  const detector = createLoopDetector({ minChars: 16, minRepeats: 4 })
  const fence = '```js\n' + 'const value = next()\n'.repeat(200) + '```\n'
  assert.ok(fence.length > 3500)
  for (let i = 0; i < fence.length; i += 37) {
    assert.equal(detector.push(fence.slice(i, i + 37)), null)
  }
  let hit = null
  const prose = '好。'.repeat(10)
  for (let i = 0; i < prose.length && !hit; i += 3) {
    hit = detector.push(prose.slice(i, i + 3))
  }
  assert.equal(hit?.type, 'repeated-sentence')
})

await test('inline code closes only on an exact-length backtick run', () => {
  assert.equal(maskNonProse('`a``').trim(), '`a``')
  assert.equal(maskNonProse('`a ``b`').trim(), '')
  assert.equal(maskNonProse('``a`b``').trim(), '')
  const text = '用 `a ``b` 演示内联代码，然后再写正常正文。'
  assert.equal(maskNonProse(text).includes('`'), false)
  assert.equal(detectRepetition(text), null)
})

await test('rolling detector bounds partial-line state on a >3,500-char line without newlines', () => {
  const detector = createLoopDetector()
  // A long, varied single line (no "\n") that exceeds keep (windowChars * 2 = 3200).
  const longLine = Array.from({ length: 4000 }, (_, i) => String.fromCharCode(0x4e00 + (i % 400))).join('')
  assert.ok(longLine.length > 3500)
  assert.equal(longLine.includes('\n'), false)
  let hit = null
  for (let i = 0; i < longLine.length && !hit; i += 97) {
    hit = detector.push(longLine.slice(i, i + 97))
  }
  assert.equal(hit, null)
  // The dropped prefix of the unfinished line stays bounded instead of growing with the stream.
  assert.ok(detector.buffered.droppedLineChars <= 256)
  assert.equal(detector.buffered.droppedLineOver, true)
  assert.ok(detector.buffered.tailChars <= 3200)

  const prose = '好。'.repeat(10)
  for (let i = 0; i < prose.length && !hit; i += 3) {
    hit = detector.push(prose.slice(i, i + 3))
  }
  assert.equal(hit?.type, 'repeated-sentence')
  assert.ok(detector.buffered.droppedLineChars <= 256)
})

await test('mid-line ``` at the keep boundary does not open a fence or mask following prose', () => {
  // Public default keeps the old behavior: a line that really starts with ``` opens a fence.
  assert.equal(maskNonProse('```js\n好。\n好。\n').trim(), '')
  assert.equal(maskNonProse('~~~\n好。\n').trim(), '')
  assert.equal(maskNonProse('> 好。').trim(), '')
  // As a mid-line continuation it must not open a fence or trigger blockquote masking.
  assert.ok(maskNonProse('```js\n好。\n好。\n', null, true).includes('好。'))
  assert.ok(maskNonProse('~~~\n好。\n', null, true).includes('好。'))
  assert.equal(maskNonProse('> 好。', null, true), '> 好。')

  // Push a short first line, then exactly `keep` chars starting with "```js".
  // The trim boundary lands right before the backticks, mid-line.
  const prefix = '先确认一下：'
  const filler = Array.from({ length: 3163 }, (_, i) => String.fromCharCode(0x4e00 + (i % 400))).join('')
  const delta = '```js\n' + filler + '\n' + '好。\n'.repeat(10)
  assert.equal(delta.length, 3200)
  const detector = createLoopDetector()
  assert.equal(detector.push(prefix), null)
  const hit = detector.push(delta)
  assert.equal(hit?.type, 'repeated-line')
  assert.equal(hit?.count, 8)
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
