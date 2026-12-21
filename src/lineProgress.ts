import type { Attempt, LineResult } from './types'
import type { Entry } from './lesson'

export type LineState = 'new' | 'practiced' | 'review' | 'steady'
export type LineProgressRow = { tries: number; state: LineState; latest?: LineResult }
export type LineProgress = { rows: LineProgressRow[]; practiced: number; steady: number; review?: number }

const MIN_VOICED_COVERAGE = 10
export const STEADY = { pitch: 80, coverage: 75, timing: 78 } as const

/** Select comparable takes for the entry's current melody and chosen practice key or warm-up pattern. */
export function lineHistory(entry: Entry, key: number | string) {
  return entry.history.filter(
    (a) => (a.drill ?? a.shift ?? 0) === key && (a.mapRevision ?? 0) === (entry.mapRevision ?? 0),
  )
}

// Return authoritative per-line results for take, or a single-line legacy result within count lines.
function takeLines(take: Attempt, count: number): LineResult[] {
  if (Array.isArray(take.lines)) return take.lines
  if (take.first !== take.last || (take.mode === 'full' && count > 1)) return []
  const { pitch, timing, coverage } = take.metrics
  return [{ index: take.first, pitch, timing, coverage }]
}

// Compute total shortfall below steady thresholds for a guided line (0 when steady, higher when weaker).
function reviewGap(pitch: number, coverage: number, timing: number | null): number {
  const timingGap = timing === null ? 0 : Math.max(0, STEADY.timing - timing)
  return Math.max(0, STEADY.pitch - pitch) + Math.max(0, STEADY.coverage - coverage) + timingGap
}

// Compute per-lyric-line progress across count lines from oldest-first history, returning rows and summary stats.
export function lineProgress(count: number, history: Attempt[]): LineProgress {
  const total = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0
  const rows: LineProgressRow[] = Array.from({ length: total }, () => ({ tries: 0, state: 'new' }))
  for (const take of history) {
    const seen = new Set<number>()
    for (const line of takeLines(take, total)) {
      const row = Number.isInteger(line.index) ? rows[line.index] : undefined
      if (!row || !(line.coverage >= MIN_VOICED_COVERAGE) || seen.has(line.index)) continue
      seen.add(line.index)
      row.tries += 1
      row.latest = line
    }
  }

  let practiced = 0
  let steady = 0
  let review: number | undefined
  let worstGap = -1
  for (const [index, row] of rows.entries()) {
    if (!row.latest) continue
    practiced += 1
    if (row.latest.pitch === null) {
      row.state = 'practiced'
      continue
    }
    const gap = reviewGap(row.latest.pitch, row.latest.coverage, row.latest.timing)
    if (gap === 0) {
      row.state = 'steady'
      steady += 1
      continue
    }
    row.state = 'review'
    if (review === undefined || gap > worstGap) {
      review = index
      worstGap = gap
    }
  }
  return review === undefined ? { rows, practiced, steady } : { rows, practiced, steady, review }
}
