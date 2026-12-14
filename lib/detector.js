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
    for (let end = s.length; end >= s.length - period * minRepeats; end -= period) {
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

export function detectRepetition(text, options = {}) {
  const opts = normalizeDetectorOptions(options)
  if (typeof text !== 'string' || text.length === 0) return null
  const lines = text.split(/\r?\n/).map(normalizeLine).filter(isMeaningful)
  const units = splitSentences(text)
  return (
    repeatedLineHit(lines, opts.minRepeats)
    || repeatedSentenceHit(units, opts.minRepeats)
    || repeatedCycleHit(units, opts.minCycleRepeats, opts.maxCycleLength)
    || periodicTailHit(text, opts.minRepeats, opts.maxPeriodChars)
    || dominantWindowHit(units, opts.minWindowRepeats, opts.minWindowShare)
  )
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

  return {
    push(delta) {
      if (hit) return hit
      if (typeof delta !== 'string' || delta.length === 0) return null
      totalChars += delta.length
      tail = (tail + delta).slice(-keep)
      if (totalChars < opts.minChars) return null
      hit = detectRepetition(tail.slice(-opts.windowChars), opts)
      return hit
    },
    reset() {
      tail = ''
      totalChars = 0
      hit = null
    },
    get result() {
      return hit
    },
  }
}
