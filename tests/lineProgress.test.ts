import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { lineProgress } from '../src/lineProgress'
import type { Attempt, LineResult } from '../src/types'

// Build an Attempt fixture with optional field and metric overrides for tests.
function makeAttempt(
  overrides: {
    mode?: Attempt['mode']
    first?: number
    last?: number
    at?: number
    lines?: LineResult[]
    metrics?: Partial<Attempt['metrics']>
  } = {},
): Attempt {
  const attempt: Attempt = {
    mode: overrides.mode ?? 'phrase',
    first: overrides.first ?? 0,
    last: overrides.last ?? overrides.first ?? 0,
    at: overrides.at ?? 1000,
    ai: false,
    metrics: {
      pitch: 85,
      timing: 82,
      coverage: 85,
      cents: 0,
      offsetMs: 0,
      voicedSeconds: 3,
      weakest: null,
      ...overrides.metrics,
    },
    advice: undefined as unknown as Attempt['advice'],
  }
  if (overrides.lines !== undefined) attempt.lines = overrides.lines
  return attempt
}

// Create a LineResult fixture with index and optional score overrides.
function lineResult(index: number, overrides: Partial<Omit<LineResult, 'index'>> = {}): LineResult {
  return {
    index,
    pitch: overrides.pitch === undefined ? 85 : overrides.pitch,
    timing: overrides.timing === undefined ? 82 : overrides.timing,
    coverage: overrides.coverage === undefined ? 85 : overrides.coverage,
  }
}

describe('lineProgress', () => {
  it('returns empty new rows for empty history and guards non-positive counts', () => {
    const empty = lineProgress(3, [])
    assert.deepEqual(empty, {
      rows: [
        { tries: 0, state: 'new' },
        { tries: 0, state: 'new' },
        { tries: 0, state: 'new' },
      ],
      practiced: 0,
      steady: 0,
    })
    assert.equal('review' in empty, false)
    assert.deepEqual(lineProgress(0, [makeAttempt({ lines: [lineResult(0)] })]), {
      rows: [],
      practiced: 0,
      steady: 0,
    })
    assert.deepEqual(lineProgress(-2, [makeAttempt({ lines: [lineResult(0)] })]), {
      rows: [],
      practiced: 0,
      steady: 0,
    })
  })

  it('requires voiced coverage >= 10 and never erases latest progress after silence', () => {
    const first = lineResult(0, { pitch: 84, timing: 80, coverage: 82 })
    const silentZero = lineResult(0, { pitch: null, timing: null, coverage: 0 })
    const belowThreshold = lineResult(0, { pitch: 20, timing: 20, coverage: 9.9 })
    const edgeVoiced = lineResult(1, { pitch: 82, timing: 80, coverage: 10 })

    const res = lineProgress(3, [
      makeAttempt({ lines: [first, lineResult(2, { coverage: 9.9 })] }),
      makeAttempt({ lines: [silentZero, edgeVoiced] }),
      makeAttempt({ lines: [belowThreshold] }),
    ])

    assert.deepEqual(res.rows[0], { tries: 1, state: 'steady', latest: first })
    assert.deepEqual(res.rows[1], { tries: 1, state: 'review', latest: edgeVoiced })
    assert.deepEqual(res.rows[2], { tries: 0, state: 'new' })
    assert.equal(res.practiced, 2)
    assert.equal(res.steady, 1)
    assert.equal(res.review, 1)
  })

  it('applies exact steady thresholds and treats null timing as passing', () => {
    const res = lineProgress(5, [
      makeAttempt({
        mode: 'full',
        first: 0,
        last: 4,
        lines: [
          lineResult(0, { pitch: 80, coverage: 75, timing: 78 }),
          lineResult(1, { pitch: 80, coverage: 75, timing: null }),
          lineResult(2, { pitch: 79.9, coverage: 75, timing: 78 }),
          lineResult(3, { pitch: 80, coverage: 74.9, timing: 78 }),
          lineResult(4, { pitch: 80, coverage: 75, timing: 77.9 }),
        ],
      }),
    ])

    assert.equal(res.rows[0]?.state, 'steady')
    assert.equal(res.rows[1]?.state, 'steady')
    assert.equal(res.rows[2]?.state, 'review')
    assert.equal(res.rows[3]?.state, 'review')
    assert.equal(res.rows[4]?.state, 'review')
    assert.equal(res.practiced, 5)
    assert.equal(res.steady, 2)
  })

  it('marks unguided lines (pitch null) as practiced and never infers steady or review', () => {
    const res = lineProgress(2, [
      makeAttempt({
        lines: [
          lineResult(0, { pitch: null, timing: 95, coverage: 100 }),
          lineResult(1, { pitch: null, timing: null, coverage: 25 }),
        ],
      }),
    ])

    assert.equal(res.rows[0]?.state, 'practiced')
    assert.equal(res.rows[1]?.state, 'practiced')
    assert.equal(res.practiced, 2)
    assert.equal(res.steady, 0)
    assert.equal(res.review, undefined)
  })

  it('scores each line independently using the latest voiced take in oldest-first order', () => {
    const line0Latest = lineResult(0, { pitch: 88, timing: 84, coverage: 90 })
    const line1Latest = lineResult(1, { pitch: 65, timing: 74, coverage: 80 })
    const line2Latest = lineResult(2, { pitch: null, timing: null, coverage: 70 })

    const res = lineProgress(3, [
      makeAttempt({
        lines: [
          lineResult(0, { pitch: 60, timing: 70, coverage: 80 }),
          lineResult(1, { pitch: 90, timing: 88, coverage: 92 }),
          lineResult(2, { pitch: 62, timing: 70, coverage: 75 }),
        ],
      }),
      makeAttempt({ lines: [line0Latest, line1Latest, line2Latest] }),
    ])

    assert.deepEqual(res.rows[0], { tries: 2, state: 'steady', latest: line0Latest })
    assert.deepEqual(res.rows[1], { tries: 2, state: 'review', latest: line1Latest })
    assert.deepEqual(res.rows[2], { tries: 2, state: 'practiced', latest: line2Latest })
    assert.equal(res.practiced, 3)
    assert.equal(res.steady, 1)
    assert.equal(res.review, 1)
  })

  it('selects the weakest review line across pitch, coverage, and timing with deterministic tie-breaking', () => {
    const pitchWeakest = lineProgress(3, [
      makeAttempt({
        lines: [
          lineResult(0, { pitch: 75, coverage: 85, timing: 85 }),
          lineResult(1, { pitch: 58, coverage: 85, timing: 85 }),
          lineResult(2, { pitch: 92, coverage: 92, timing: 92 }),
        ],
      }),
    ])
    assert.equal(pitchWeakest.review, 1)

    const coverageWeakest = lineProgress(2, [
      makeAttempt({
        lines: [
          lineResult(0, { pitch: 78, coverage: 85, timing: 85 }),
          lineResult(1, { pitch: 88, coverage: 40, timing: 85 }),
        ],
      }),
    ])
    assert.equal(coverageWeakest.review, 1)

    const timingAndNull = lineProgress(3, [
      makeAttempt({
        lines: [
          lineResult(0, { pitch: 70, coverage: 85, timing: null }),
          lineResult(1, { pitch: 70, coverage: 85, timing: 85 }),
          lineResult(2, { pitch: 88, coverage: 85, timing: 50 }),
        ],
      }),
    ])
    assert.equal(timingAndNull.review, 2)

    const tied = lineProgress(2, [
      makeAttempt({
        lines: [
          lineResult(0, { pitch: 70, coverage: 85, timing: 85 }),
          lineResult(1, { pitch: 70, coverage: 85, timing: 85 }),
        ],
      }),
    ])
    assert.equal(tied.review, 0)
  })

  it('treats take.lines as authoritative including empty arrays and restricts v1 legacy fallback to single-line takes', () => {
    const res = lineProgress(4, [
      makeAttempt({
        mode: 'phrase',
        first: 0,
        last: 0,
        lines: [],
        metrics: { pitch: 95, timing: 95, coverage: 95 },
      }),
      makeAttempt({ mode: 'full', first: 0, last: 3, metrics: { pitch: 92, timing: 90, coverage: 95 } }),
      makeAttempt({ mode: 'section', first: 0, last: 2, metrics: { pitch: 90, timing: 88, coverage: 90 } }),
      makeAttempt({ mode: 'phrase', first: 2, last: 3, metrics: { pitch: 88, timing: 85, coverage: 90 } }),
      makeAttempt({ mode: 'full', first: 0, last: 0, metrics: { pitch: 90, timing: 90, coverage: 90 } }),
      makeAttempt({ mode: 'phrase', first: 1, last: 1, metrics: { pitch: 84, timing: 80, coverage: 82 } }),
      makeAttempt({ mode: 'section', first: 2, last: 2, metrics: { pitch: 72, timing: 80, coverage: 80 } }),
      makeAttempt({ mode: 'phrase', first: 3, last: 3, metrics: { pitch: 90, timing: 90, coverage: 5 } }),
    ])

    assert.equal(res.rows[0]?.state, 'new')
    assert.deepEqual(res.rows[1], {
      tries: 1,
      state: 'steady',
      latest: { index: 1, pitch: 84, timing: 80, coverage: 82 },
    })
    assert.deepEqual(res.rows[2], {
      tries: 1,
      state: 'review',
      latest: { index: 2, pitch: 72, timing: 80, coverage: 80 },
    })
    assert.equal(res.rows[3]?.state, 'new')
    assert.equal(res.practiced, 2)
    assert.equal(res.steady, 1)
    assert.equal(res.review, 2)

    const singleLineSong = lineProgress(1, [
      makeAttempt({ mode: 'full', first: 0, last: 0, metrics: { pitch: 88, timing: 84, coverage: 90 } }),
    ])
    assert.equal(singleLineSong.rows[0]?.state, 'steady')
    assert.equal(singleLineSong.steady, 1)
  })

  it('guards invalid indices and duplicate entries within the same take', () => {
    const firstValid = lineResult(0, { pitch: 86, timing: 82, coverage: 85 })
    const secondVoiced = lineResult(1, { pitch: 84, timing: 80, coverage: 80 })

    const res = lineProgress(2, [
      makeAttempt({
        lines: [
          lineResult(-1),
          lineResult(2),
          lineResult(0.5),
          lineResult(Number.NaN),
          firstValid,
          lineResult(0, { pitch: 40, timing: 40, coverage: 85 }),
          lineResult(1, { pitch: null, timing: null, coverage: 0 }),
          secondVoiced,
        ],
      }),
      makeAttempt({ mode: 'phrase', first: 5, last: 5 }),
      makeAttempt({ mode: 'phrase', first: -1, last: -1 }),
    ])

    assert.deepEqual(res.rows[0], { tries: 1, state: 'steady', latest: firstValid })
    assert.deepEqual(res.rows[1], { tries: 1, state: 'steady', latest: secondVoiced })
    assert.equal(res.practiced, 2)
    assert.equal(res.steady, 2)
    assert.equal(res.review, undefined)
  })
})
