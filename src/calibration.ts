import { track } from './analysis'
import type { Note, Point, Song } from './types'

const SAMPLE_RATE = 16000
const MIN_HOLD_SEC = 0.8
const MAX_GAP_SEC = 0.09
const MIN_DENSITY = 20
const MAX_SPREAD_CENTS = 80
const MAX_DRIFT_CENTS = 65
export const MIN_MIDI = 36
export const MAX_MIDI = 86
const ECHO_BPM = 60
const ECHO_BEAT = 60 / ECHO_BPM
const ECHO_NOTE_DUR = 0.75
const ECHO_SYLLABLES = 'la la la la la'
const ECHO_PATTERNS: readonly (readonly number[])[] = [
  [0, 2, 4, 2, 0], [0, -2, -4, -2, 0], [0, 2, 0, -1, 0], [0, -2, 0, 1, 0],
  [0, 2, 3, 2, 0], [0, -1, -3, -1, 0], [0, 2, 0, 2, 0], [0, -2, 0, -2, 0],
  [0, 1, 0, -1, 0], [0, 1, 0, 1, 0], [0, -1, 0, -1, 0], [0, 0, 0, 0, 0],
]

/** Return the median of non-empty numeric `values` without mutating the input. */
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const hi = sorted[mid] ?? 0
  return sorted.length % 2 === 1 ? hi : ((sorted[mid - 1] ?? hi) + hi) / 2
}

/** Reject empty, silent, non-finite, or clipped mono `pcm` before pitch tracking. */
function checkSignal(pcm: Float32Array): void {
  if (pcm.length === 0) throw new Error('No audio detected. Check your microphone and try again.')
  let sumSq = 0, peak = 0, active = 0, over = 0
  let flatRun = 0, flatClip = 0, prev = 0
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i] ?? 0
    if (!Number.isFinite(v)) throw new Error('Audio contains invalid samples. Try recording again.')
    const a = Math.abs(v)
    sumSq += v * v
    if (a > peak) peak = a
    if (a >= 0.02) active++
    if (a >= 0.995) over++
    if (a >= 0.98 && i > 0 && Math.abs(v - prev) <= 1e-4) {
      flatRun = flatRun === 0 ? 2 : flatRun + 1
      flatClip += flatRun === 3 ? 3 : flatRun > 3 ? 1 : 0
    } else {
      flatRun = 0
    }
    prev = v
  }
  if (peak < 0.012 || Math.sqrt(sumSq / pcm.length) < 0.004) {
    throw new Error('No voice detected. Move closer to the mic and hum steadily.')
  }
  if (active > 0 && (over / active > 0.08 || flatClip / active > 0.02)) {
    throw new Error('Audio is clipping. Step back or lower your mic level.')
  }
}

/** Return the longest contiguous voiced run in sorted `points` (splitting gaps > MAX_GAP_SEC). */
function longestSegment(points: readonly Point[]): Point[] {
  let best: Point[] = []
  let bestSpan = -1
  let run: Point[] = []
  const commit = (): void => {
    const first = run[0], last = run[run.length - 1]
    if (!first || !last) return
    const span = last.time - first.time
    if (span > bestSpan || (span === bestSpan && run.length > best.length)) {
      best = run
      bestSpan = span
    }
  }
  for (const p of points) {
    const prev = run[run.length - 1]
    if (prev && p.time - prev.time > MAX_GAP_SEC) {
      commit()
      run = [p]
    } else {
      run.push(p)
    }
  }
  commit()
  return best
}

/** Measure slow pitch drift in cents across overlapping time windows of sustained `points`. */
function measureDriftCents(points: readonly Point[]): number {
  const start = points[0]?.time ?? 0
  const end = points[points.length - 1]?.time ?? start
  const win = Math.min(0.45, (end - start) / 2.2)
  const step = Math.max(0.05, win / 2)
  const meds: number[] = []
  for (let t = start; t <= end - win + 1e-6; t += step) {
    const slice = points.filter((p) => p.time >= t && p.time <= t + win).map((p) => p.midi)
    if (slice.length >= 5) meds.push(median(slice))
  }
  const tail = points.filter((p) => p.time >= end - win).map((p) => p.midi)
  if (tail.length >= 5) meds.push(median(tail))
  return meds.length < 2 ? 0 : (Math.max(...meds) - Math.min(...meds)) * 100
}

/** Measure a 16kHz mono vocal hold `pcm` and return its nearest integer `midi` and MAD `spread` in cents. */
export function measureHold(pcm: Float32Array): { midi: number; spread: number } {
  checkSignal(pcm)
  const points = track(pcm, SAMPLE_RATE)
    .filter((p) => Number.isFinite(p.time) && Number.isFinite(p.midi))
    .sort((a, b) => a.time - b.time)
  const seg = longestSegment(points)
  const segStart = seg[0]?.time ?? 0
  const segEnd = seg[seg.length - 1]?.time ?? 0
  const span = segEnd - segStart
  if (span < MIN_HOLD_SEC || seg.length < Math.max(20, Math.floor(span * MIN_DENSITY))) {
    throw new Error('Hold was too short or unclear. Hum one steady note for at least a second.')
  }
  if (seg.length / points.length < 0.55) {
    throw new Error('Voice was broken up. Hold one continuous note without pausing.')
  }
  const trim = Math.min(0.15, span * 0.12)
  const trimmed = seg.filter((p) => p.time >= segStart + trim && p.time <= segEnd - trim)
  const core = trimmed.length >= 15 ? trimmed : seg
  const rough = median(core.map((p) => p.midi))
  const inliers = core.filter((p) => Math.abs(p.midi - rough) <= 2)
  const inlierSpan = (inliers[inliers.length - 1]?.time ?? 0) - (inliers[0]?.time ?? 0)
  if (inliers.length < 15 || inliers.length / core.length < 0.65 || inlierSpan < 0.55) {
    throw new Error('Pitch was not steady enough. Hold one single note smoothly.')
  }
  const center = median(inliers.map((p) => p.midi))
  if (Math.round(center) < MIN_MIDI || Math.round(center) > MAX_MIDI) {
    throw new Error('Pitch is outside the detector’s range. Try an easy middle note.')
  }
  const spread = median(inliers.map((p) => Math.abs(p.midi - center) * 100))
  if (spread > MAX_SPREAD_CENTS || measureDriftCents(inliers) > MAX_DRIFT_CENTS) {
    throw new Error('Pitch drifted or wavered too much. Hold one steady note.')
  }
  return { midi: Math.round(center), spread: Math.round(spread * 10) / 10 }
}

/** Build a gentle 5-note echo `Song` from `low`, `center`, and `high` MIDI bounds, staying strictly inside them. */
export function makeEcho(low: number, center: number, high: number): Song {
  if (!Number.isFinite(low) || !Number.isFinite(center) || !Number.isFinite(high)) {
    throw new Error('Invalid pitch range for echo exercise.')
  }
  const lo = Math.round(Math.min(low, center, high))
  const hi = Math.round(Math.max(low, center, high))
  const mid = Math.round(Math.min(hi, Math.max(lo, center)))
  const pattern =
    ECHO_PATTERNS.find((pat) => pat.every((d) => mid + d >= lo && mid + d <= hi)) ?? [0, 0, 0, 0, 0]
  const notes: Note[] = pattern.map((d, i) => ({
    start: i * ECHO_BEAT, end: i * ECHO_BEAT + ECHO_NOTE_DUR, midi: mid + d,
  }))
  const duration = notes[notes.length - 1]?.end ?? 0
  return {
    id: 'echo', kind: 'demo', title: 'Voice Check Echo', artist: 'Cantabile',
    bpm: ECHO_BPM, duration,
    phrases: [{ start: 0, end: duration, text: ECHO_SYLLABLES, notes }],
  }
}
