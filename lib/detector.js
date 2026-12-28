/**
 * Pure streaming detector for degenerate repetition in reasoning text.
 *
 * The detector watches a rolling tail of text and reports when a short unit
 * (noise like "好。好。好。…") or a short cycle dominates the recent window.
 * It never modifies the text; callers decide whether to abort and retry.
 */

export const DEFAULT_DETECTOR_OPTIONS = Object.freeze({
  windowChars: 1600,
  minChars: 48,
  minRepeats: 8,
  minCycleRepeats: 6,
  maxCycleLength: 4,
  maxPeriodChars: 48,
  minWindowRepeats: 12,
  minWindowShare: 0.45,
})

const SENTENCE_TERMINATORS = new Set(['。', '！', '？', '!', '?', '；', ';', '\n'])
const MEANINGFUL = /[\p{L}\p{N}]/u

// A partial line evicted from the front of the rolling tail is only kept
// while it can still be a fenced-code marker (or a prefix of one). Once it
// provably cannot be one, or grows past this small cap, its content is
// discarded and only the fact that the tail starts mid-line is remembered
// until the next newline arrives. This keeps memory bounded on a very long
// single-line stream without "\n".
const MAX_DROPPED_LINE_CHARS = 256
const FENCE_LINE_PREFIX = /^\s{0,3}(?:(?:`{3,}|~{3,})[\s\S]*|`{0,2}|~{0,2})$/

function finiteInt(value, fallback, min = 1) {
  return Number.isFinite(value) ? Math.max(min, Math.floor(value)) : fallback
}

function finiteNumber(value, fallback, min = 0) {
  return Number.isFinite(value) ? Math.max(min, value) : fallback
}

export function normalizeDetectorOptions(options = {}) {
  const base = DEFAULT_DETECTOR_OPTIONS
  return {
    windowChars: finiteInt(options.windowChars, base.windowChars, 64),
    minChars: finiteInt(options.minChars, base.minChars, 1),
    minRepeats: finiteInt(options.minRepeats, base.minRepeats, 2),
    minCycleRepeats: finiteInt(options.minCycleRepeats, base.minCycleRepeats, 2),
    maxCycleLength: finiteInt(options.maxCycleLength, base.maxCycleLength, 1),
    maxPeriodChars: finiteInt(options.maxPeriodChars, base.maxPeriodChars, 1),
    minWindowRepeats: finiteInt(options.minWindowRepeats, base.minWindowRepeats, 2),
    minWindowShare: finiteNumber(options.minWindowShare, base.minWindowShare, 0),
  }
}

function normalizeLine(line) {
  return line.replace(/\s+/g, ' ').trim()
}

function isMeaningful(text) {
  return MEANINGFUL.test(text)
}

function normalizeUnit(unit) {
  return unit.replace(/\s+/g, ' ').trim()
}

function splitSentences(text) {
  const units = []
  let buffer = ''
  for (const ch of text) {
    buffer += ch
    if (SENTENCE_TERMINATORS.has(ch)) {
      const unit = normalizeUnit(buffer)
      if (unit && isMeaningful(unit)) units.push(unit)
      buffer = ''
    }
  }
  const tail = normalizeUnit(buffer)
  if (tail && isMeaningful(tail)) units.push(tail)
  return units
}

function repeatedLineHit(lines, minRepeats) {
  let last = null
  let run = 0
  for (const line of lines) {
    if (line && line === last) run += 1
    else {
      last = line || null
      run = line ? 1 : 0
    }
    if (run >= minRepeats) {
      return {
        type: 'repeated-line',
        unit: last,
        count: run,
        message: `line repeated ${run} times`,
      }
    }
  }
  return null
}

function repeatedSentenceHit(units, minRepeats) {
  let last = null
  let run = 0
  for (const unit of units) {
    if (unit === last) run += 1
    else {
      last = unit
      run = 1
    }
    if (run >= minRepeats) {
      return {
        type: 'repeated-sentence',
        unit,
        count: run,
        message: `sentence repeated ${run} times`,
      }
    }
  }
  return null
}

function repeatedCycleHit(units, minCycleRepeats, maxCycleLength) {
  const n = units.length
  const maxLen = Math.min(maxCycleLength, Math.floor(n / minCycleRepeats))
  for (let len = 2; len <= maxLen; len += 1) {
    const pattern = units.slice(n - len).join('\u0000')
    let cycles = 1
    for (let end = n - len; end >= len; end -= len) {
      if (units.slice(end - len, end).join('\u0000') === pattern) cycles += 1
      else break
    }
    if (cycles >= minCycleRepeats) {
      return {
        type: 'repeated-cycle',
        unit: units.slice(n - len).join(' '),
        count: cycles,
        cycleLength: len,
        message: `${len}-unit cycle repeated ${cycles} times`,
      }
    }
  }
  return null
}

function periodicTailHit(text, minRepeats, maxPeriodChars) {
  const s = text.replace(/\s+$/u, '')
  if (s.length < minRepeats) return null
  const maxPeriod = Math.min(maxPeriodChars, Math.floor(s.length / minRepeats))
  for (let period = 1; period <= maxPeriod; period += 1) {
    const unit = s.slice(-period)
    if (!isMeaningful(unit)) continue
    let repeated = true
    // Check exactly the trailing `minRepeats` copies. The strict lower bound
    // (and the non-negative guard) keeps an exact-fit tail working instead of
    // slicing a negative index at the last iteration.
    for (
      let end = s.length;
      end > s.length - period * minRepeats && end - period >= 0;
      end -= period
    ) {
      if (s.slice(end - period, end) !== unit) {
        repeated = false
        break
      }
    }
    if (repeated) {
      return {
        type: 'repeated-phrase',
        unit: unit.slice(0, 120),
        count: minRepeats,
        period,
        message: `phrase repeated at least ${minRepeats} times`,
      }
    }
  }
  return null
}

function parseFenceMarker(line) {
  const match = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/)
  if (!match) return null
  return { char: match[1][0], length: match[1].length, rest: match[2] }
}

function isFenceClose(marker, fence) {
  return Boolean(marker)
    && marker.char === fence.char
    && marker.length >= fence.length
    && marker.rest.trim() === ''
}

// Advance a fence state across one complete line (used for text evicted from
// the front of the rolling tail, so the fence state survives trimming).
function advanceFenceLine(rawLine, fence) {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
  const marker = parseFenceMarker(line)
  if (fence) {
    if (isFenceClose(marker, fence)) return null
  } else if (marker) {
    return { char: marker.char, length: marker.length }
  }
  return fence
}

/**
 * Replace non-prose regions with spaces while preserving line breaks.
 *
 * Reasoning often quotes a fenced code block, a JSON sample, inline code, a
 * table, or the user's blockquoted message. Literal repetition inside those
 * regions is data under inspection, not a degenerate reasoning loop.
 *
 * `initialFence` allows callers that trim the front of the text to tell the
 * masker that it starts inside an already-open fence. `startsMidLine` says the
 * first line of `text` is the continuation of a line whose beginning was cut
 * off, so line-start rules (fences, blockquotes, tables) must not apply to it.
 */
export function maskNonProse(text, initialFence = null, startsMidLine = false) {
  if (typeof text !== 'string' || !text) return ''
  const out = []
  let fence = null
  if (initialFence && (initialFence.char === '`' || initialFence.char === '~')) {
    const length = Number.isFinite(initialFence.length)
      ? Math.max(3, Math.floor(initialFence.length))
      : 3
    fence = { char: initialFence.char, length }
  }
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (startsMidLine && i === 0) {
      // Continuation of a line trimmed off the front of the tail: it cannot
      // open/close a fence or start a blockquote/table row, even if the cut
      // landed right before a "```", "~~~" or ">".
      out.push(fence ? '' : maskInlineCode(line))
      continue
    }
    const marker = parseFenceMarker(line)
    if (fence) {
      if (isFenceClose(marker, fence)) fence = null
      out.push('')
      continue
    }
    if (marker) {
      fence = { char: marker.char, length: marker.length }
      out.push('')
      continue
    }
    if (/^\s{0,3}>/.test(line) || /^\s*\|.*\|\s*$/.test(line)) {
      out.push('')
      continue
    }
    out.push(maskInlineCode(line))
  }
  return out.join('\n')
}

function findClosingTickRun(line, from, length) {
  let i = from
  while (i < line.length) {
    const idx = line.indexOf('`', i)
    if (idx === -1) return -1
    let end = idx
    while (end < line.length && line[end] === '`') end += 1
    if (end - idx === length) return idx
    i = end
  }
  return -1
}

function maskInlineCode(line) {
  let result = ''
  for (let i = 0; i < line.length;) {
    if (line[i] !== '`') {
      result += line[i++]
      continue
    }
    let openEnd = i
    while (openEnd < line.length && line[openEnd] === '`') openEnd += 1
    const ticks = line.slice(i, openEnd)
    // CommonMark: a backtick opener of length k is closed only by a run of
    // exactly k backticks (a longer or shorter run inside is literal content).
    const close = findClosingTickRun(line, openEnd, ticks.length)
    if (close === -1) {
      result += ticks
      i = openEnd
      continue
    }
    const end = close + ticks.length
    result += ' '.repeat(end - i)
    i = end
  }
  return result
}

function dominantWindowHit(units, minWindowRepeats, minWindowShare) {
  if (units.length === 0) return null
  const counts = new Map()
  let totalWeight = 0
  for (const unit of units) {
    const weight = unit.replace(/\s+/g, '').length
    if (!weight) continue
    totalWeight += weight
    const entry = counts.get(unit)
    if (entry) entry.count += 1
    else counts.set(unit, { count: 1, weight })
  }
  if (totalWeight === 0) return null
  for (const [unit, entry] of counts) {
    const share = (entry.weight * entry.count) / totalWeight
    if (entry.count >= minWindowRepeats && entry.weight >= 2 && share >= minWindowShare) {
      return {
        type: 'dominant-repetition',
        unit: unit.slice(0, 120),
        count: entry.count,
        share: Number(share.toFixed(3)),
        message: `one unit accounts for ${Math.round(share * 100)}% of the recent window`,
      }
    }
  }
  return null
}

function detectInProse(prose, opts) {
  if (typeof prose !== 'string' || !prose || !isMeaningful(prose)) return null
  const lines = prose.split(/\r?\n/).map(normalizeLine).filter(isMeaningful)
  const units = splitSentences(prose)
  return (
    repeatedLineHit(lines, opts.minRepeats)
    || repeatedSentenceHit(units, opts.minRepeats)
    || repeatedCycleHit(units, opts.minCycleRepeats, opts.maxCycleLength)
    || periodicTailHit(prose, opts.minRepeats, opts.maxPeriodChars)
    || dominantWindowHit(units, opts.minWindowRepeats, opts.minWindowShare)
  )
}

export function detectRepetition(text, options = {}) {
  const opts = normalizeDetectorOptions(options)
  if (typeof text !== 'string' || text.length === 0) return null
  return detectInProse(maskNonProse(text), opts)
}

/**
 * Incremental detector. Call push(delta) for every reasoning delta.
 * Returns null while clean; returns a hit object once, then repeats it.
 */
export function createLoopDetector(options = {}) {
  const opts = normalizeDetectorOptions(options)
  const keep = Math.max(opts.windowChars * 2, opts.windowChars + 256)
  let tail = ''
  let totalChars = 0
  let hit = null
  let fence = null
  let droppedLine = ''
  let droppedLineOver = false

  // Complete the dropped partial line (prefix in droppedLine + the rest up to
  // its newline) and advance fence state. Lines that proved not to be fences,
  // or that exceed the cap, are ignored for fence tracking.
  function finishDroppedLine(rest) {
    if (!droppedLineOver && droppedLine.length + rest.length <= MAX_DROPPED_LINE_CHARS) {
      fence = advanceFenceLine(droppedLine + rest, fence)
    }
    droppedLine = ''
    droppedLineOver = false
  }

  // Accumulate the prefix of the unfinished line currently being dropped,
  // only while it can still turn into a fence marker and stays under the cap.
  function appendDroppedPartial(segment) {
    if (droppedLineOver || segment.length === 0) return
    if (droppedLine.length + segment.length > MAX_DROPPED_LINE_CHARS) {
      droppedLineOver = true
      droppedLine = ''
      return
    }
    const candidate = droppedLine + segment
    if (FENCE_LINE_PREFIX.test(candidate)) {
      droppedLine = candidate
    } else {
      droppedLineOver = true
      droppedLine = ''
    }
  }

  // Consume text evicted from the front of the tail. Complete lines advance
  // the fence state; a trailing partial line stays bounded in droppedLine (or
  // just flips droppedLineOver) until its newline arrives.
  function consumeDropped(text) {
    let start = 0
    while (start < text.length) {
      const newline = text.indexOf('\n', start)
      if (newline === -1) {
        appendDroppedPartial(text.slice(start))
        return
      }
      finishDroppedLine(text.slice(start, newline))
      start = newline + 1
    }
  }

  return {
    push(delta) {
      if (hit) return hit
      if (typeof delta !== 'string' || delta.length === 0) return null
      totalChars += delta.length
      const combined = tail + delta
      if (combined.length > keep) {
        const drop = combined.length - keep
        consumeDropped(combined.slice(0, drop))
        tail = combined.slice(drop)
      } else {
        tail = combined
      }
      if (totalChars < opts.minChars) return null
      const startsMidLine = droppedLine.length > 0 || droppedLineOver
      // Mask the retained tail once, carrying the fence state from text that
      // was trimmed off the front so a closing fence is not read as an opener.
      // A cut that lands mid-line makes the first tail line a continuation, so
      // it cannot falsely open/close a fence or start blockquote masking.
      const prose = maskNonProse(tail, fence, startsMidLine).slice(-opts.windowChars)
      hit = detectInProse(prose, opts)
      return hit
    },
    reset() {
      tail = ''
      totalChars = 0
      hit = null
      fence = null
      droppedLine = ''
      droppedLineOver = false
    },
    get result() {
      return hit
    },
    // Read-only view of the bounded internal buffers, for diagnostics/tests.
    get buffered() {
      return {
        tailChars: tail.length,
        droppedLineChars: droppedLine.length,
        droppedLineOver,
      }
    },
  }
}
