import type { Advice, Attempt, Lesson, LineResult, Metrics, Mode, Note, Phrase, Point, Song, VoiceProfile } from './types';

const MIN_FREQ = 62; // Allow C2 with a small margin for a singer's pitch variation.
const MAX_FREQ = 1200;
const MIN_LAG_FREQ = 1360;
const RMS_MIN = 0.01;
const YIN_FIRST_THRESHOLD = 0.12;
const YIN_FALLBACK_THRESHOLD = 0.2;
const HOP_SECONDS = 0.02;
const SECTION_SIZE = 3;
const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'] as const;

interface FftPlan {
  size: number;
  bitRev: Uint32Array;
  cos: Float64Array;
  sin: Float64Array;
}

interface YinScratch {
  size: number;
  re: Float64Array;
  im: Float64Array;
  cRe: Float64Array;
  cIm: Float64Array;
  sqPrefix: Float64Array;
  diff: Float64Array;
  cmnd: Float64Array;
}

interface Cluster {
  points: Point[];
  start: number;
  end: number;
}

interface NoteEval {
  duration: number;
  coveredDur: number;
  pitchScore: number | null;
  signedCents: number | null;
  timingScore: number | null;
  offsetMs: number | null;
}

interface RangeScore {
  pitch: number | null;
  timing: number | null;
  coverage: number;
  cents: number | null;
  offsetMs: number | null;
  pitchSpot?: Metrics['pitchSpot'];
}

const fftPlanCache = new Map<number, FftPlan>();

/** Clamps a numeric value into the inclusive range [min, max]. */
function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** Returns the smallest power of two greater than or equal to n (minimum 2). */
function nextPow2(n: number): number {
  let p = 2;
  while (p < n) p <<= 1;
  return p;
}

/** Returns a cached radix-2 FFT plan containing bit-reversal indices and twiddle tables for size. */
function getFftPlan(size: number): FftPlan {
  const cached = fftPlanCache.get(size);
  if (cached) return cached;

  let bits = 0;
  for (let n = size; n > 1; n >>= 1) bits++;

  const bitRev = new Uint32Array(size);
  for (let i = 0; i < size; i++) {
    let x = i;
    let r = 0;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    bitRev[i] = r;
  }

  const half = size >> 1;
  const cos = new Float64Array(half);
  const sin = new Float64Array(half);
  for (let k = 0; k < half; k++) {
    const angle = (-2 * Math.PI * k) / size;
    cos[k] = Math.cos(angle);
    sin[k] = Math.sin(angle);
  }

  const plan: FftPlan = { size, bitRev, cos, sin };
  fftPlanCache.set(size, plan);
  return plan;
}

/** Runs an in-place forward radix-2 Cooley-Tukey FFT on real and imaginary buffers using plan. */
function fftInPlace(re: Float64Array, im: Float64Array, plan: FftPlan): void {
  const n = plan.size;
  const { bitRev, cos, sin } = plan;

  for (let i = 0; i < n; i++) {
    const j = bitRev[i]!;
    if (j > i) {
      const tr = re[i]!;
      re[i] = re[j]!;
      re[j] = tr;
      const ti = im[i]!;
      im[i] = im[j]!;
      im[j] = ti;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const halfLen = len >> 1;
    const step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let j = 0, tw = 0; j < halfLen; j++, tw += step) {
        const wr = cos[tw]!;
        const wi = sin[tw]!;
        const u = i + j;
        const v = u + halfLen;
        const vr = re[v]! * wr - im[v]! * wi;
        const vi = re[v]! * wi + im[v]! * wr;
        re[v] = re[u]! - vr;
        im[v] = im[u]! - vi;
        re[u] = re[u]! + vr;
        im[u] = im[u]! + vi;
      }
    }
  }
}

/** Allocates reusable typed-array scratch space for FFT-accelerated YIN of transform size. */
function createYinScratch(size: number): YinScratch {
  return {
    size,
    re: new Float64Array(size),
    im: new Float64Array(size),
    cRe: new Float64Array(size),
    cIm: new Float64Array(size),
    sqPrefix: new Float64Array(size + 1),
    diff: new Float64Array(size),
    cmnd: new Float64Array(size),
  };
}

/** Computes the median of a non-empty numeric array without mutating the input. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) * 0.5;
}

/** Computes a symmetric trimmed mean of values, dropping trimFraction from each tail. */
function trimmedMean(values: number[], trimFraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const trim = Math.floor(sorted.length * trimFraction);
  const lo = trim;
  const hi = sorted.length - trim;
  if (hi <= lo) return sorted[sorted.length >> 1]!;
  let sum = 0;
  for (let i = lo; i < hi; i++) sum += sorted[i]!;
  return sum / (hi - lo);
}

/** Computes median absolute deviation of values around center. */
function mad(values: number[], center: number): number {
  const devs = values.map((v) => Math.abs(v - center));
  return median(devs);
}

/** Runs FFT-accelerated YIN pitch detection on samples[start .. start+length) at sampleRate, returning fractional MIDI or null. */
function detectMidiInSlice(
  samples: Float32Array,
  start: number,
  length: number,
  sampleRate: number,
  scratch?: YinScratch,
  minFreq = MIN_FREQ,
): number | null {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0 || length < 32) return null;

  const effMinFreq = clamp(minFreq, MIN_FREQ, 400);
  const minLag = Math.max(2, Math.floor(sampleRate / MIN_LAG_FREQ));
  const maxLag = Math.min(Math.floor(length / 2), Math.ceil(sampleRate / effMinFreq));
  if (maxLag <= minLag + 1) return null;

  const winW = length - maxLag;
  if (winW < minLag) return null;

  let sum = 0;
  for (let i = 0; i < length; i++) {
    sum += samples[start + i] ?? 0;
  }
  const mean = sum / length;

  const fftSize = nextPow2(length);
  const buf = scratch && scratch.size >= fftSize ? scratch : createYinScratch(fftSize);
  const { re, im, cRe, cIm, sqPrefix, diff, cmnd } = buf;

  let sqSum = 0;
  sqPrefix[0] = 0;
  for (let i = 0; i < length; i++) {
    const v = (samples[start + i] ?? 0) - mean;
    sqSum += v * v;
    sqPrefix[i + 1] = sqSum;
    re[i] = i < winW ? v : 0;
    im[i] = v;
  }
  for (let i = length; i < fftSize; i++) {
    re[i] = 0;
    im[i] = 0;
  }

  const rms = Math.sqrt(sqSum / length);
  if (!Number.isFinite(rms) || rms < RMS_MIN) return null;

  const plan = getFftPlan(fftSize);
  fftInPlace(re, im, plan);

  const mask = fftSize - 1;
  for (let k = 0; k < fftSize; k++) {
    const km = (fftSize - k) & mask;
    const zr1 = re[k]!;
    const zi1 = im[k]!;
    const zr2 = re[km]!;
    const zi2 = im[km]!;
    const ar = 0.5 * (zr1 + zr2);
    const ai = 0.5 * (zi1 - zi2);
    const br = 0.5 * (zi1 + zi2);
    const bi = 0.5 * (zr2 - zr1);
    cRe[k] = ar * br + ai * bi;
    cIm[k] = ai * br - ar * bi;
  }
  fftInPlace(cRe, cIm, plan);

  const e0 = sqPrefix[winW]!;
  const invSize = 1 / fftSize;
  diff[0] = 0;
  cmnd[0] = 1;
  let runningSum = 0;
  for (let tau = 1; tau <= maxLag; tau++) {
    const eTau = sqPrefix[tau + winW]! - sqPrefix[tau]!;
    const d = Math.max(0, e0 + eTau - 2 * cRe[tau]! * invSize);
    diff[tau] = d;
    runningSum += d;
    cmnd[tau] = runningSum > 1e-12 ? (d * tau) / runningSum : 1;
  }

  // Reject signals whose true fundamental lies above MAX_FREQ (periodic dip before minLag).
  for (let tau = 2; tau < minLag; tau++) {
    if (cmnd[tau]! < YIN_FIRST_THRESHOLD) return null;
  }

  let bestTau = -1;
  for (let tau = minLag; tau < maxLag; tau++) {
    if (cmnd[tau]! < YIN_FIRST_THRESHOLD) {
      let t = tau;
      while (t + 1 <= maxLag && cmnd[t + 1]! < cmnd[t]!) t++;
      if (t < maxLag) bestTau = t;
      break;
    }
  }

  if (bestTau < 0) {
    let minVal = YIN_FALLBACK_THRESHOLD;
    for (let tau = minLag + 1; tau < maxLag; tau++) {
      const v = cmnd[tau]!;
      if (v < minVal && v <= cmnd[tau - 1]! && v <= cmnd[tau + 1]!) {
        minVal = v;
        bestTau = tau;
      }
    }
  }
  if (bestTau < minLag) return null;

  // Refine the period in the stable center. Attacks and releases bias the full-window minimum sharp.
  const margin = Math.floor(length * 0.18);
  const stop = length - margin - bestTau - 3;
  if (stop - margin >= bestTau) {
    const center = bestTau;
    for (let lag = center - 3; lag <= center + 3; lag++) {
      let sum = 0;
      for (let i = margin; i < stop; i++) {
        const residual = samples[start + i] - samples[start + i + lag];
        sum += residual * residual;
      }
      diff[lag] = sum;
    }
    for (let lag = center - 2; lag <= center + 2; lag++) {
      if (diff[lag] < diff[bestTau]) bestTau = lag;
    }
  }
  let delta = 0;
  const d0 = diff[bestTau - 1]!;
  const d1 = diff[bestTau]!;
  const d2 = diff[bestTau + 1]!;
  if (d1 <= d0 && d1 <= d2) {
    const denom = d0 - 2 * d1 + d2;
    if (denom > 1e-12) delta = clamp((d0 - d2) / (2 * denom), -0.5, 0.5);
  } else {
    const c0 = cmnd[bestTau - 1]!;
    const c1 = cmnd[bestTau]!;
    const c2 = cmnd[bestTau + 1]!;
    const denom = c0 - 2 * c1 + c2;
    if (denom > 1e-12) delta = clamp((c0 - c2) / (2 * denom), -0.5, 0.5);
  }

  const freq = sampleRate / (bestTau + delta);
  if (freq < effMinFreq || freq > MAX_FREQ) return null;
  const midi = 69 + 12 * Math.log2(freq / 440);
  return Number.isFinite(midi) ? midi : null;
}

/**
 * Estimates the singing fundamental pitch in fractional MIDI from an audio frame using FFT-accelerated YIN.
 * @param samples Mono PCM audio samples in [-1, 1].
 * @param sampleRate Audio sample rate in Hz.
 * @param minFreq Minimum allowed fundamental frequency in Hz (defaults to MIN_FREQ = 62 Hz).
 * @returns Fractional MIDI note number when voiced singing is detected, or null for silence/noise.
 */
export function detectMidi(samples: Float32Array, sampleRate: number, minFreq = MIN_FREQ): number | null {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0 || samples.length < 32) return null;
  const maxWin = Math.max(2048, nextPow2(Math.ceil(sampleRate * 0.05)));
  const len = Math.min(samples.length, maxWin);
  const start = samples.length > len ? (samples.length - len) >> 1 : 0;
  return detectMidiInSlice(samples, start, len, sampleRate, undefined, minFreq);
}

/**
 * Extracts a voiced pitch contour relative to 0 seconds from a recorded mono take.
 * @param samples Mono PCM audio samples for the take.
 * @param sampleRate Audio sample rate in Hz.
 * @param minFreq Minimum allowed fundamental frequency in Hz (defaults to MIN_FREQ = 62 Hz).
 * @returns Sorted array of voiced pitch points with time in seconds relative to take start.
 */
export function track(samples: Float32Array, sampleRate: number, minFreq = MIN_FREQ): Point[] {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0 || samples.length < 32) return [];

  const targetWin = nextPow2(Math.ceil(sampleRate * 0.035));
  const winLen = Math.min(samples.length, targetWin);
  const hop = Math.max(1, Math.round(sampleRate * HOP_SECONDS));
  const hopSec = hop / sampleRate;
  const scratch = createYinScratch(nextPow2(winLen));

  const raw: Point[] = [];
  let totalFrames = 0;

  if (samples.length <= winLen) {
    totalFrames = 1;
    const midi = detectMidiInSlice(samples, 0, samples.length, sampleRate, scratch, minFreq);
    if (midi !== null) raw.push({ time: (samples.length * 0.5) / sampleRate, midi });
  } else {
    for (let start = 0; start + winLen <= samples.length; start += hop) {
      totalFrames++;
      const midi = detectMidiInSlice(samples, start, winLen, sampleRate, scratch, minFreq);
      if (midi !== null) {
        raw.push({ time: (start + winLen * 0.5) / sampleRate, midi });
      }
    }
  }

  if (raw.length <= 2) return raw;

  // Drop isolated single-frame clicks when the clip is long enough to contain real singing.
  const neighborGap = hopSec * 2.5;
  const filtered: Point[] = [];
  for (let i = 0; i < raw.length; i++) {
    const pt = raw[i]!;
    if (totalFrames >= 6) {
      const prev = raw[i - 1];
      const next = raw[i + 1];
      const hasPrev = prev !== undefined && pt.time - prev.time <= neighborGap;
      const hasNext = next !== undefined && next.time - pt.time <= neighborGap;
      if (!hasPrev && !hasNext) continue;
    }
    filtered.push({ time: pt.time, midi: pt.midi });
  }

  // Repair single-frame octave or consonant pitch spikes without distorting vibrato or runs.
  const adjGap = hopSec * 1.6;
  for (let i = 1; i < filtered.length - 1; i++) {
    const prev = filtered[i - 1]!;
    const curr = filtered[i]!;
    const next = filtered[i + 1]!;
    if (curr.time - prev.time <= adjGap && next.time - curr.time <= adjGap) {
      const neighborDiff = Math.abs(prev.midi - next.midi);
      const jumpPrev = Math.abs(curr.midi - prev.midi);
      const jumpNext = Math.abs(curr.midi - next.midi);
      if (neighborDiff <= 2.0 && jumpPrev > 3.5 && jumpNext > 3.5) {
        curr.midi = (prev.midi + next.midi) * 0.5;
      }
    }
  }

  return filtered;
}

/** Estimates nominal time step between consecutive voiced pitch points in seconds. */
function estimateFrameStep(points: Point[]): number {
  const gaps: number[] = [];
  for (let i = 1; i < points.length; i++) {
    const g = points[i]!.time - points[i - 1]!.time;
    if (g > 0.001 && g <= 0.15) gaps.push(g);
  }
  return gaps.length > 0 ? clamp(median(gaps), 0.005, 0.12) : HOP_SECONDS;
}

/** Groups sorted pitch points into contiguous voiced clusters, discarding sparse spurious blips. */
function buildVoicedClusters(points: Point[], step: number): Cluster[] {
  if (points.length === 0) return [];
  const maxGap = Math.max(0.08, step * 2.5);
  const clusters: Cluster[] = [];
  let cur: Point[] = [points[0]!];

  for (let i = 1; i < points.length; i++) {
    const pt = points[i]!;
    const prev = cur[cur.length - 1]!;
    if (pt.time - prev.time <= maxGap) {
      cur.push(pt);
    } else {
      clusters.push({ points: cur, start: cur[0]!.time, end: prev.time });
      cur = [pt];
    }
  }
  clusters.push({ points: cur, start: cur[0]!.time, end: cur[cur.length - 1]!.time });

  return clusters.filter((c) => {
    const span = c.end - c.start + step;
    return c.points.length >= 3 || (c.points.length >= 2 && span >= 0.055);
  });
}

/** Computes total voiced duration in seconds across clusters clipped to [rangeStart, rangeEnd]. */
function computeVoicedSeconds(
  clusters: Cluster[],
  step: number,
  rangeStart: number,
  rangeEnd: number,
): number {
  const half = step * 0.5;
  let total = 0;
  for (const c of clusters) {
    const lo = Math.max(rangeStart, c.start - half);
    const hi = Math.min(rangeEnd, c.end + half);
    if (hi > lo) total += hi - lo;
  }
  return Math.round(total * 1000) / 1000;
}

/** Selects a consistent global octave shift (in semitones) that best aligns voiced points to target notes. */
export function chooseOctaveShift(voicedPoints: Point[], notes: Note[]): number {
  const diffs: number[] = [];
  for (const note of notes) {
    const dur = note.end - note.start;
    if (dur <= 0) continue;
    const vals: number[] = [];
    for (const p of voicedPoints) {
      if (p.time >= note.start && p.time <= note.end) vals.push(p.midi);
    }
    if (vals.length >= 2) {
      diffs.push(median(vals) - note.midi);
    }
  }
  if (diffs.length === 0) return 0;

  const baseErr = median(diffs.map((d) => Math.abs(d)));
  let bestShift = 0;
  let bestErr = baseErr;

  for (const shift of [-24, -12, 12, 24]) {
    const err = median(diffs.map((d) => Math.abs(d + shift)));
    if (err < bestErr) {
      bestErr = err;
      bestShift = shift;
    }
  }

  // Only adopt a non-zero octave shift when it brings pitch clearly into register (avoids forgiving wrong keys).
  if (bestShift !== 0 && bestErr <= 2.5 && bestErr < baseErr - 2.5) {
    return bestShift;
  }
  return 0;
}

/** Evaluates coverage, pitch center accuracy, and speed-normalized physical onset timing for a single target note. */
function evaluateNote(
  note: Note,
  prevNote: Note | null,
  clusters: Cluster[],
  voicedPoints: Point[],
  octaveShift: number,
  step: number,
  rate = 1,
): NoteEval {
  const dur = Math.max(0, note.end - note.start);
  if (dur <= 0) {
    return {
      duration: 0,
      coveredDur: 0,
      pitchScore: null,
      signedCents: null,
      timingScore: null,
      offsetMs: null,
    };
  }

  // Coverage inside [note.start, note.end].
  const half = step * 0.5;
  let coveredDur = 0;
  for (const c of clusters) {
    const lo = Math.max(note.start, c.start - half);
    const hi = Math.min(note.end, c.end + half);
    if (hi > lo) coveredDur += hi - lo;
  }
  coveredDur = Math.min(dur, coveredDur);

  // Pitch center evaluation over steady core of note (tolerating attack/release scoops and vibrato).
  const inNote: Point[] = [];
  for (const p of voicedPoints) {
    if (p.time >= note.start && p.time <= note.end) inNote.push(p);
  }

  let samplePts = inNote;
  if (dur >= 0.22 && inNote.length >= 4) {
    const coreStart = note.start + Math.min(0.06, dur * 0.15);
    const coreEnd = note.end - Math.min(0.04, dur * 0.1);
    const core = inNote.filter((p) => p.time >= coreStart && p.time <= coreEnd);
    if (core.length >= 2) samplePts = core;
  }

  let pitchScore: number | null = null;
  let signedCents: number | null = null;
  const minPts = dur < step * 2.5 ? 1 : 2;
  if (samplePts.length >= minPts) {
    const shifted = samplePts.map((p) => p.midi + octaveShift);
    const center = shifted.length >= 5 ? trimmedMean(shifted, 0.2) : median(shifted);
    signedCents = (center - note.midi) * 100;
    const spread = shifted.length >= 4 ? mad(shifted, center) : 0;
    const excessSpread = Math.max(0, spread - 0.65);
    const effCents = Math.abs(signedCents) + excessSpread * 80;
    pitchScore = 100 * Math.exp(-Math.pow(effCents / 115, 1.6));
  }

  // Onset evaluation via cluster voicing onset or legato pitch-crossing transition.
  const gapFromPrev = prevNote ? note.start - prevNote.end : Infinity;
  const isLegatoStep =
    prevNote !== null && gapFromPrev < 0.06 && Math.abs(note.midi - prevNote.midi) >= 0.7;
  const winBefore = prevNote
    ? Math.min(
        0.28,
        Math.max(0.06, gapFromPrev > 0.06 ? gapFromPrev * 0.65 : (prevNote.end - prevNote.start) * 0.45),
      )
    : 0.32;
  const winAfter = Math.min(0.35, Math.max(0.1, dur * 0.65));
  const loT = note.start - winBefore;
  const hiT = note.start + winAfter;

  let onsetTime: number | null = null;
  let bestDist = Infinity;
  const minClusterEnd = note.start + Math.min(0.04, dur * 0.2);

  for (const c of clusters) {
    if (c.start >= loT && c.start <= hiT && c.end >= minClusterEnd) {
      const dist = Math.abs(c.start - note.start);
      if (dist < bestDist) {
        bestDist = dist;
        onsetTime = c.start;
      }
    }
  }

  if (onsetTime === null && isLegatoStep && prevNote !== null) {
    const mid = (prevNote.midi + note.midi) * 0.5;
    const dir = note.midi > prevNote.midi ? 1 : -1;
    const maxTargetDist = Math.max(2.5, Math.abs(note.midi - prevNote.midi) * 0.7);

    for (const c of clusters) {
      if (c.end < loT || c.start > hiT) continue;
      for (let i = 1; i < c.points.length; i++) {
        const p0 = c.points[i - 1]!;
        const p1 = c.points[i]!;
        if (p1.time < loT || p0.time > hiT) continue;
        const m0 = p0.midi + octaveShift;
        const m1 = p1.midi + octaveShift;
        if ((m0 - mid) * dir <= 0 && (m1 - mid) * dir > 0 && Math.abs(m1 - note.midi) <= maxTargetDist) {
          const frac = m1 !== m0 ? clamp((mid - m0) / (m1 - m0), 0, 1) : 0.5;
          const crossT = p0.time + frac * (p1.time - p0.time);
          if (crossT >= loT && crossT <= hiT) {
            const dist = Math.abs(crossT - note.start);
            if (dist < bestDist) {
              bestDist = dist;
              onsetTime = crossT;
            }
          }
        }
      }
    }
  }

  let timingScore: number | null = null;
  let offsetMs: number | null = null;
  if (onsetTime !== null) {
    offsetMs = ((onsetTime - note.start) / rate) * 1000;
    timingScore = 100 * Math.exp(-Math.pow(Math.abs(offsetMs) / 170, 1.7));
  }

  return { duration: dur, coveredDur, pitchScore, signedCents, timingScore, offsetMs };
}

/** Aggregates note-level pitch, timing, coverage, and signed bias metrics over a note sequence. */
function scoreNotes(
  notes: Note[],
  clusters: Cluster[],
  voicedPoints: Point[],
  octaveShift: number,
  step: number,
  rate = 1,
): RangeScore {
  let totalDur = 0;
  let totalCovered = 0;
  let matchedNoteDur = 0;
  let pitchWeightedSum = 0;
  let centsWeightedSum = 0;
  let pitchSpot: Metrics['pitchSpot'];
  const timingScores: number[] = [];
  const offsets: number[] = [];

  for (let i = 0; i < notes.length; i++) {
    const note = notes[i]!;
    const prev = i > 0 ? notes[i - 1]! : null;
    const ev = evaluateNote(note, prev, clusters, voicedPoints, octaveShift, step, rate);
    totalDur += ev.duration;
    totalCovered += ev.coveredDur;
    if (ev.pitchScore !== null && ev.signedCents !== null) {
      matchedNoteDur += ev.duration;
      pitchWeightedSum += ev.pitchScore * ev.duration;
      centsWeightedSum += clamp(ev.signedCents, -250, 250) * ev.duration;
      if (ev.duration >= .17 && ev.coveredDur >= .6 * ev.duration &&
          Math.abs(ev.signedCents) > Math.max(34, Math.abs(pitchSpot?.cents ?? 0))) {
        pitchSpot = {start: note.start, target: midiToName(note.midi), cents: Math.round(ev.signedCents)};
      }
    }
    if (ev.timingScore !== null && ev.offsetMs !== null) {
      timingScores.push(ev.timingScore);
      offsets.push(ev.offsetMs);
    }
  }

  const coverage = totalDur > 0 ? clamp(Math.round((totalCovered / totalDur) * 100), 0, 100) : 0;
  const hasEvidence = coverage >= 10 && matchedNoteDur >= 0.08;

  const pitch = hasEvidence ? clamp(Math.round(pitchWeightedSum / matchedNoteDur), 0, 100) : null;
  const cents = hasEvidence ? Math.round(centsWeightedSum / matchedNoteDur) : null;
  const hasTiming = coverage >= 10 && timingScores.length > 0;
  const timing = hasTiming
    ? clamp(Math.round(timingScores.reduce((a, b) => a + b, 0) / timingScores.length), 0, 100)
    : null;
  const offsetMs = hasTiming
    ? Math.round(offsets.length >= 5 ? trimmedMean(offsets, 0.15) : offsets.reduce((a, b) => a + b, 0) / offsets.length)
    : null;

  return { pitch, timing, coverage, cents, offsetMs, pitchSpot };
}

/**
 * Scores singing accuracy against song melody notes over the inclusive zero-based phrase range [first, last].
 * @param points Voiced pitch points already aligned to absolute song seconds at original speed.
 * @param song Target song containing phrases and guide notes.
 * @param first Zero-based starting phrase index (inclusive).
 * @param last Zero-based ending phrase index (inclusive).
 * @param allowOctave Accept a consistent octave shift in practice. Voice setup checks the actual register.
 * @param lines Optional output for the independent phrase scores from this same take.
 * @param rate Playback speed multiplier used during recording so timing score reflects physical reaction error.
 * @returns Singing accuracy metrics including 0..100 pitch/timing/coverage, signed cents/offsetMs, voicedSeconds, and weakest phrase index.
 */
export function analyze(points: Point[], song: Song, first: number, last: number, allowOctave = true, lines?: LineResult[], rate = 1): Metrics {
  const speed = Number.isFinite(rate) && rate > 0 ? clamp(rate, 0.25, 4) : 1;
  const phraseCount = song.phrases.length;
  if (phraseCount === 0) {
    return {
      pitch: null,
      timing: null,
      coverage: 0,
      cents: null,
      offsetMs: null,
      voicedSeconds: 0,
      weakest: null,
    };
  }

  const lo = clamp(Math.floor(Math.min(first, last)), 0, phraseCount - 1);
  const hi = clamp(Math.floor(Math.max(first, last)), 0, phraseCount - 1);
  const rangeStart = song.phrases[lo]!.start;
  const rangeEnd = song.phrases[hi]!.end;

  const cleanPoints = points
    .filter(
      (p) =>
        Number.isFinite(p.time) &&
        Number.isFinite(p.midi) &&
        p.midi >= 24 &&
        p.midi <= 108 &&
        p.time >= rangeStart - 0.35 &&
        p.time <= rangeEnd + 0.35,
    )
    .sort((a, b) => a.time - b.time);

  const step = estimateFrameStep(cleanPoints);
  const clusters = buildVoicedClusters(cleanPoints, step);
  const voicedPoints = clusters.flatMap((c) => c.points);
  const voicedSeconds = computeVoicedSeconds(clusters, step, rangeStart, rangeEnd);

  const selectedNotes: Note[] = [];
  let totalPhraseDur = 0;
  let voicedInPhrases = 0;
  for (let i = lo; i <= hi; i++) {
    const phrase = song.phrases[i]!;
    totalPhraseDur += Math.max(0, phrase.end - phrase.start);
    const phraseVoiced = computeVoicedSeconds(clusters, step, phrase.start, phrase.end);
    voicedInPhrases += phraseVoiced;
    if (lines && !phrase.notes.length) {
      const coverage = phraseVoiced >= 0.08 ? clamp(Math.round(100 * phraseVoiced / (phrase.end - phrase.start)), 0, 100) : 0;
      lines.push({ index: i, pitch: null, timing: null, coverage });
    }
    for (const n of phrase.notes) {
      if (Number.isFinite(n.start) && Number.isFinite(n.end) && Number.isFinite(n.midi) && n.end > n.start) {
        selectedNotes.push(n);
      }
    }
  }
  selectedNotes.sort((a, b) => a.start - b.start);

  // When no guide notes exist in the selected range, measure coverage strictly inside evaluated phrase bounds (not inter-phrase rests).
  if (selectedNotes.length === 0) {
    const coverage =
      totalPhraseDur > 0 && voicedInPhrases >= 0.08
        ? clamp(Math.round((voicedInPhrases / totalPhraseDur) * 100), 0, 100)
        : 0;
    return {
      pitch: null,
      timing: null,
      coverage,
      cents: null,
      offsetMs: null,
      voicedSeconds,
      weakest: null,
    };
  }

  const octaveShift = allowOctave ? chooseOctaveShift(voicedPoints, selectedNotes) : 0;
  const overall = scoreNotes(selectedNotes, clusters, voicedPoints, octaveShift, step, speed);

  let weakest: number | null = null;
  let pitchSpot: Metrics['pitchSpot'];
  const measured = overall.pitch !== null || overall.timing !== null || overall.coverage >= 10;
  if (lines || measured) {
    let worstScore = Infinity;
    for (let i = lo; i <= hi; i++) {
      const pNotes = song.phrases[i]!.notes
        .filter((n) => Number.isFinite(n.start) && Number.isFinite(n.end) && Number.isFinite(n.midi) && n.end > n.start)
        .sort((a, b) => a.start - b.start);
      if (pNotes.length === 0) continue;

      const ps = scoreNotes(pNotes, clusters, voicedPoints, octaveShift, step, speed);
      lines?.push({ index: i, pitch: ps.pitch, timing: ps.timing, coverage: ps.coverage });
      if (!measured) continue;
      let phraseScore: number;
      if (ps.coverage < 10 || ps.pitch === null) {
        phraseScore = ps.coverage * 0.5;
      } else if (ps.timing !== null) {
        phraseScore = 0.55 * ps.pitch + 0.25 * ps.timing + 0.2 * ps.coverage;
      } else {
        phraseScore = 0.7 * ps.pitch + 0.3 * ps.coverage;
      }

      if (phraseScore < worstScore) {
        worstScore = phraseScore;
        weakest = i;
        pitchSpot = ps.pitchSpot;
      }
    }
  }

  lines?.sort((a, b) => a.index - b.index);
  return {
    pitch: overall.pitch,
    timing: overall.timing,
    coverage: overall.coverage,
    cents: overall.cents,
    offsetMs: overall.offsetMs,
    voicedSeconds,
    weakest,
    ...(octaveShift !== 0 ? { octaveShift } : {}),
    ...(pitchSpot ? {pitchSpot} : {}),
  };
}

const SCALE_TEMPLATES: readonly (readonly number[])[] = [
  [0, 2, 4, 5, 7, 9, 11], // Major / natural minor
  [0, 2, 3, 5, 7, 8, 11], // Harmonic minor
];

/** Applies a 2nd-order Butterworth high-pass biquad filter at cutoffHz to attenuate sub-vocal bass rumble. */
export function highPass2(samples: Float32Array, sampleRate: number, cutoffHz: number): Float32Array {
  const out = new Float32Array(samples.length);
  if (samples.length === 0 || !Number.isFinite(sampleRate) || sampleRate <= cutoffHz * 2) {
    out.set(samples);
    return out;
  }
  const w0 = (2 * Math.PI * cutoffHz) / sampleRate;
  const cosw = Math.cos(w0);
  const alpha = Math.sin(w0) * Math.SQRT1_2;
  const a0 = 1 + alpha;
  const b0 = ((1 + cosw) * 0.5) / a0;
  const b1 = -(1 + cosw) / a0;
  const b2 = b0;
  const a1 = (-2 * cosw) / a0;
  const a2 = (1 - alpha) / a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const x0 = samples[i]!;
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    out[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
  return out;
}

/** Computes RMS amplitude of samples within [startSec, endSec]. */
function sliceRms(samples: Float32Array, sampleRate: number, startSec: number, endSec: number): number {
  const a = Math.max(0, Math.floor(startSec * sampleRate));
  const b = Math.min(samples.length, Math.ceil(endSec * sampleRate));
  if (b <= a) return 0;
  let sq = 0;
  for (let i = a; i < b; i++) {
    const v = samples[i]!;
    sq += v * v;
  }
  return Math.sqrt(sq / (b - a));
}

/** Segments a tracked pitch contour into clean, key-aware, non-overlapping guide melody notes. */
function segmentNotes(points: Point[], duration: number, samples?: Float32Array, sampleRate?: number, minMidi = 35): Note[] {
  if (points.length === 0 || duration <= 0) return [];

  const step = estimateFrameStep(points);
  const maxSmoothGap = Math.max(0.05, step * 2.2);
  const smoothed: Point[] = points.map((p, i) => {
    const prev = points[i - 1];
    const next = points[i + 1];
    if (
      prev !== undefined &&
      next !== undefined &&
      p.time - prev.time <= maxSmoothGap &&
      next.time - p.time <= maxSmoothGap
    ) {
      return { time: p.time, midi: median([prev.midi, p.midi, next.midi]) };
    }
    return { time: p.time, midi: p.midi };
  });

  interface RawSegment {
    start: number;
    end: number;
    center: number;
    midi: number;
    rms: number;
  }

  const gapSplit = Math.max(0.075, step * 3.0);
  const rawNotes: RawSegment[] = [];
  let segStart = smoothed[0]!.time;
  let segEnd = smoothed[0]!.time;
  let segMidis: number[] = [smoothed[0]!.midi];
  let refMidi = smoothed[0]!.midi;

  const flush = (): void => {
    const start = Math.max(0, segStart - step * 0.5);
    const end = Math.min(duration, segEnd + step * 0.5);
    if (end - start >= 0.07 && segMidis.length >= 2) {
      const center = segMidis.length >= 5 ? trimmedMean(segMidis, 0.2) : median(segMidis);
      const rms = samples && sampleRate ? sliceRms(samples, sampleRate, start, end) : 1;
      rawNotes.push({ start, end, center, midi: Math.round(center), rms });
    }
  };

  for (let i = 1; i < smoothed.length; i++) {
    const pt = smoothed[i]!;
    const gap = pt.time - segEnd;
    let shouldSplit = gap > gapSplit;
    if (!shouldSplit && Math.abs(pt.midi - refMidi) >= 0.85) {
      // Guard against wide operatic vibrato (+-55..90c): require the pitch shift to persist across ~140 ms (7 frames).
      const look: number[] = [pt.midi];
      let prevT = pt.time;
      let hitGap = false;
      for (let k = i + 1; k < smoothed.length && look.length < 7; k++) {
        const nxt = smoothed[k]!;
        if (nxt.time - prevT > gapSplit) { hitGap = true; break; }
        look.push(nxt.midi);
        prevT = nxt.time;
      }
      const sustained = look.length >= 4 || (hitGap && look.length >= 3) || (i + look.length >= smoothed.length && look.length >= 3);
      if (sustained && Math.abs(median(look) - refMidi) >= 0.78) {
        shouldSplit = true;
      }
    }
    if (shouldSplit) {
      flush();
      segStart = pt.time;
      segEnd = pt.time;
      segMidis = [pt.midi];
      refMidi = pt.midi;
    } else {
      segEnd = pt.time;
      segMidis.push(pt.midi);
      refMidi = median(segMidis.slice(-9));
    }
  }
  flush();

  if (rawNotes.length === 0) return [];

  // 0. Global tuning-offset compensation (circular mean across steady notes >= 220 ms) before integer rounding.
  let steadyDur = 0;
  let sinSum = 0;
  let cosSum = 0;
  for (const n of rawNotes) {
    const d = n.end - n.start;
    if (d < 0.22) continue;
    const ang = 2 * Math.PI * n.center;
    sinSum += d * Math.sin(ang);
    cosSum += d * Math.cos(ang);
    steadyDur += d;
  }
  if (steadyDur >= 1.2) {
    const tuningOffset = Math.atan2(sinSum, cosSum) / (2 * Math.PI); // in [-0.5, 0.5] semitones
    let devSum = 0;
    for (const n of rawNotes) {
      const d = n.end - n.start;
      if (d < 0.22) continue;
      let diff = ((n.center - tuningOffset - Math.round(n.center - tuningOffset)) + 1.5) % 1 - 0.5;
      devSum += d * Math.abs(diff);
    }
    if (Math.abs(tuningOffset) <= 0.45 && devSum / steadyDur <= 0.18) {
      for (const n of rawNotes) {
        n.center -= tuningOffset;
        n.midi = Math.max(minMidi, Math.round(n.center));
      }
    }
  }

  // 1. Dynamic vocal activity gate: reject faint separation bleed during instrumental intros or solos.
  let active = rawNotes;
  if (samples && sampleRate && rawNotes.length >= 4) {
    const sortedRms = rawNotes.map((n) => n.rms).sort((a, b) => a - b);
    const p90Rms = sortedRms[Math.min(sortedRms.length - 1, Math.floor(sortedRms.length * 0.9))]!;
    if (p90Rms > RMS_MIN * 2.5) {
      const gate = Math.max(RMS_MIN, p90Rms * 0.10);
      const gated = rawNotes.filter((n) => n.rms >= gate);
      if (gated.length > 0) active = gated;
    }
  }

  // 2. Absorb brief vocal attack scoops and release fall-offs (< 140 ms) into their adjacent steady note.
  const kept: RawSegment[] = [];
  for (let i = 0; i < active.length; i++) {
    const cur = { ...active[i]! };
    const dur = cur.end - cur.start;
    const prev = kept[kept.length - 1];
    const next = active[i + 1];
    if (dur < 0.14) {
      const nextDur = next ? next.end - next.start : 0;
      const prevDur = prev ? prev.end - prev.start : 0;
      if (next && next.start - cur.end <= 0.08 && nextDur >= 0.2 && Math.abs(next.center - cur.center) <= 2.2) {
        next.start = cur.start;
        continue;
      }
      if (prev && cur.start - prev.end <= 0.08 && prevDur >= 0.2 && Math.abs(prev.center - cur.center) <= 2.2) {
        prev.end = cur.end;
        continue;
      }
      if (dur < 0.095 && active.length >= 4) continue;
    }
    kept.push(cur);
  }

  // 3. Infer dominant major/harmonic-minor key and snap only short (< 180 ms) or off-center out-of-scale blips.
  const pcDur = new Float64Array(12);
  let totalDur = 0;
  for (const n of kept) {
    const d = Math.max(0, n.end - n.start);
    pcDur[((n.midi % 12) + 12) % 12]! += d;
    totalDur += d;
  }
  let distinctPc = 0;
  for (let p = 0; p < 12; p++) if (pcDur[p]! > 0.05) distinctPc++;
  if (totalDur >= 3.5 && distinctPc >= 4) {
    let bestRoot = -1;
    let bestTemplate: readonly number[] | null = null;
    let bestCov = 0;
    for (const template of SCALE_TEMPLATES) {
      for (let root = 0; root < 12; root++) {
        let cov = 0;
        for (const s of template) cov += pcDur[(root + s) % 12]!;
        if (cov > bestCov) {
          bestCov = cov;
          bestRoot = root;
          bestTemplate = template;
        }
      }
    }
    if (bestRoot >= 0 && bestTemplate && bestCov / totalDur >= 0.82) {
      const inScale = new Uint8Array(12);
      for (const s of bestTemplate) inScale[(bestRoot + s) % 12] = 1;
      for (const n of kept) {
        const pc = ((n.midi % 12) + 12) % 12;
        const dur = n.end - n.start;
        if (!inScale[pc] && (dur < 0.18 || Math.abs(n.center - n.midi) >= 0.22)) {
          const lo = n.midi - 1;
          const hi = n.midi + 1;
          const loOk = lo >= minMidi && inScale[((lo % 12) + 12) % 12] === 1;
          const hiOk = inScale[((hi % 12) + 12) % 12] === 1;
          if (loOk && hiOk) n.midi = Math.abs(n.center - lo) <= Math.abs(n.center - hi) ? lo : hi;
          else if (loOk) n.midi = lo;
          else if (hiOk) n.midi = hi;
        }
      }
    }
  }

  // 4. Merge adjacent identical-pitch fragments across brief unvoiced consonant gaps and ensure non-overlap.
  const merged: Note[] = [];
  for (const n of kept) {
    const prev = merged[merged.length - 1];
    if (prev && prev.midi === n.midi && n.start - prev.end <= 0.11) {
      prev.end = Math.max(prev.end, n.end);
    } else {
      const start = prev ? Math.max(prev.end, n.start) : n.start;
      if (n.end > start + 0.04) {
        merged.push({ start, end: n.end, midi: n.midi });
      }
    }
  }
  return merged;
}

/** Computes a frame-level RMS energy envelope at hopSamples intervals. */
function computeRmsEnvelope(samples: Float32Array, hopSamples: number): Float32Array {
  const count = Math.max(1, Math.floor(samples.length / hopSamples));
  const env = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const start = i * hopSamples;
    const end = Math.min(samples.length, start + hopSamples);
    let sq = 0;
    for (let j = start; j < end; j++) {
      const v = samples[j]!;
      sq += v * v;
    }
    env[i] = Math.sqrt(sq / Math.max(1, end - start));
  }
  return env;
}

/** Estimates song tempo in BPM from combined energy-flux and melody-onset autocorrelation. */
function estimateBpm(rmsEnv: Float32Array, hopSec: number, notes: Note[]): number {
  const n = rmsEnv.length;
  if (n < 40 || hopSec <= 0) return 120;

  const flux = new Float64Array(n);
  let maxFlux = 0;
  let prevLog = Math.log1p(20 * rmsEnv[0]!);
  for (let i = 1; i < n; i++) {
    const curLog = Math.log1p(20 * rmsEnv[i]!);
    const diff = curLog > prevLog ? curLog - prevLog : 0;
    flux[i] = diff;
    if (diff > maxFlux) maxFlux = diff;
    prevLog = curLog;
  }

  const noteOnsets = new Float64Array(n);
  let maxNote = 0;
  for (const note of notes) {
    const idx = Math.round(note.start / hopSec);
    for (let d = -1; d <= 1; d++) {
      const k = idx + d;
      if (k >= 0 && k < n) {
        const w = d === 0 ? 1.0 : 0.45;
        noteOnsets[k] = noteOnsets[k]! + w;
        if (noteOnsets[k]! > maxNote) maxNote = noteOnsets[k]!;
      }
    }
  }

  if (maxFlux < 1e-4 && maxNote < 1e-4) return 120;

  const env = new Float64Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const fNorm = maxFlux >= 1e-4 ? flux[i]! / maxFlux : 0;
    const nNorm = maxNote >= 1e-4 ? noteOnsets[i]! / maxNote : 0;
    const val = 0.55 * fNorm + 0.65 * nNorm;
    env[i] = val;
    sum += val;
  }
  const mean = sum / n;
  for (let i = 0; i < n; i++) env[i] = Math.max(0, env[i]! - mean * 0.5);

  const minLag = Math.max(4, Math.floor(60 / (190 * hopSec)));
  const maxLag = Math.min(n - 2, Math.ceil(60 / (55 * hopSec)));
  if (maxLag <= minLag + 1) return 120;

  const ac = new Float64Array(maxLag + 2);
  let bestLag = -1;
  let bestScore = 0;

  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    if (lag <= 0 || lag >= n) continue;
    let corr = 0;
    const limit = n - lag;
    for (let i = 0; i < limit; i++) {
      corr += env[i]! * env[i + lag]!;
    }
    ac[lag] = corr / limit;
  }

  for (let lag = minLag; lag <= maxLag; lag++) {
    const bpm = 60 / (lag * hopSec);
    // Gentle log-normal perceptual prior centered near 115 BPM to resolve half/double tempo ambiguity.
    const octDist = Math.log2(bpm / 115);
    const prior = Math.exp(-0.5 * (octDist / 0.55) * (octDist / 0.55));
    const score = ac[lag]! * prior;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  if (bestLag < minLag || bestScore <= 1e-6) return 120;

  // Parabolic refinement around the winning autocorrelation peak.
  const y0 = ac[bestLag - 1]!;
  const y1 = ac[bestLag]!;
  const y2 = ac[bestLag + 1]!;
  const denom = y0 - 2 * y1 + y2;
  const delta = denom < -1e-12 ? clamp((y0 - y2) / (2 * denom), -0.5, 0.5) : 0;
  const refinedBpm = 60 / ((bestLag + delta) * hopSec);
  return Math.round(clamp(refinedBpm, 60, 180));
}

/** Splits the full audio timeline [0, duration] into short musical phrases while preserving full duration. */
function splitPhrases(
  notes: Note[],
  duration: number,
  bpm: number,
  rmsEnv: Float32Array,
  hopSec: number,
): Phrase[] {
  if (duration <= 0) return [];

  const targetDur = clamp((60 / bpm) * 8, 3.0, 5.5);
  const minDur = 1.5;
  const maxDur = 7.5;

  interface Boundary {
    time: number;
    bonus: number;
  }

  const rawBounds: Boundary[] = [
    { time: 0, bonus: 0 },
    { time: duration, bonus: 0 },
  ];

  for (let i = 0; i < notes.length - 1; i++) {
    const cur = notes[i]!;
    const next = notes[i + 1]!;
    const gap = Math.max(0, next.start - cur.end);
    const t = gap > 0 ? cur.end + gap * 0.5 : next.start;
    if (t > 0.2 && t < duration - 0.2) {
      const bonus = gap >= 0.45 ? Math.min(4.0, 1.5 + gap * 2.0) : gap >= 0.2 ? 0.8 : 0.25;
      rawBounds.push({ time: t, bonus });
    }
  }

  if (notes.length > 0) {
    const firstStart = notes[0]!.start;
    const lastEnd = notes[notes.length - 1]!.end;
    if (firstStart >= 2.0 && firstStart < duration - 0.5) {
      rawBounds.push({ time: Math.max(0.5, firstStart - 0.1), bonus: 2.0 });
    }
    if (duration - lastEnd >= 2.0 && lastEnd > 0.5) {
      rawBounds.push({ time: Math.min(duration - 0.5, lastEnd + 0.1), bonus: 2.0 });
    }
  }

  rawBounds.sort((a, b) => a.time - b.time);

  // Deduplicate nearby candidate split points while keeping endpoints and highest pause bonus.
  const bounds: Boundary[] = [rawBounds[0]!];
  for (let i = 1; i < rawBounds.length; i++) {
    const b = rawBounds[i]!;
    const prev = bounds[bounds.length - 1]!;
    const isEnd = i === rawBounds.length - 1;
    if (b.time - prev.time < 0.15) {
      if (isEnd) {
        prev.time = duration;
        prev.bonus = 0;
      } else if (b.bonus > prev.bonus) {
        prev.time = b.time;
        prev.bonus = b.bonus;
      }
    } else {
      bounds.push(b);
    }
  }
  bounds[bounds.length - 1]!.time = duration;

  // Insert synthetic low-energy boundaries inside long spans without note gaps (e.g. silence or long drones).
  const enriched: Boundary[] = [bounds[0]!];
  for (let i = 1; i < bounds.length; i++) {
    const prev = bounds[i - 1]!;
    const cur = bounds[i]!;
    const span = cur.time - prev.time;
    if (span > maxDur - 1.0) {
      const chunks = Math.max(2, Math.round(span / targetDur));
      const stepDur = span / chunks;
      for (let c = 1; c < chunks; c++) {
        let splitT = prev.time + stepDur * c;
        if (rmsEnv.length > 4 && hopSec > 0) {
          const searchLo = Math.max(0, Math.floor((splitT - 0.45) / hopSec));
          const searchHi = Math.min(rmsEnv.length - 1, Math.ceil((splitT + 0.45) / hopSec));
          let minRms = Infinity;
          let minIdx = -1;
          for (let k = searchLo; k <= searchHi; k++) {
            const v = rmsEnv[k]!;
            if (v < minRms) {
              minRms = v;
              minIdx = k;
            }
          }
          if (minIdx >= 0) {
            const cand = (minIdx + 0.5) * hopSec;
            if (cand > prev.time + 0.5 && cand < cur.time - 0.5) splitT = cand;
          }
        }
        enriched.push({ time: splitT, bonus: 0.1 });
      }
    }
    enriched.push(cur);
  }
  enriched.sort((a, b) => a.time - b.time);

  const count = enriched.length;
  const dp = new Float64Array(count).fill(Infinity);
  const back = new Int32Array(count).fill(-1);
  dp[0] = 0;

  for (let j = 1; j < count; j++) {
    const endT = enriched[j]!.time;
    const boundaryBonus = j < count - 1 ? enriched[j]!.bonus : 0;
    for (let i = j - 1; i >= 0; i--) {
      const segDur = endT - enriched[i]!.time;
      if (segDur > maxDur * 1.6 && dp[j]! < Infinity) break;

      const dev = (segDur - targetDur) / targetDur;
      let cost = dev * dev * 2.5 + 0.4 - boundaryBonus;
      if (segDur < minDur && !(i === 0 && j === count - 1)) {
        cost += ((minDur - segDur) / minDur) * 12 + 4;
      }
      if (segDur > maxDur) {
        cost += ((segDur - maxDur) / 2.0) * 10 + 5;
      }

      const cand = dp[i]! + cost;
      if (cand < dp[j]!) {
        dp[j] = cand;
        back[j] = i;
      }
    }
  }

  const splitTimes: number[] = [];
  for (let idx = count - 1; idx >= 0; idx = back[idx]!) {
    splitTimes.push(enriched[idx]!.time);
    if (idx === 0) break;
  }
  splitTimes.reverse();
  splitTimes[0] = 0;
  splitTimes[splitTimes.length - 1] = duration;

  const phrases: Phrase[] = [];
  for (let i = 0; i < splitTimes.length - 1; i++) {
    const start = splitTimes[i]!;
    const end = splitTimes[i + 1]!;
    const pNotes: Note[] = [];
    for (const n of notes) {
      if (n.end > start && n.start < end) {
        const ns = Math.max(start, n.start);
        const ne = Math.min(end, n.end);
        if (ne > ns + 0.02) pNotes.push({ start: ns, end: ne, midi: n.midi });
      }
    }
    phrases.push({ start, end, text: '', notes: pNotes });
  }

  return phrases;
}

/**
 * Generates an offline practice lesson from local mono audio with tempo estimation,
 * guide melody note segmentation, and automatic short musical phrase splitting preserving full duration.
 * @param samples Mono PCM audio samples of the song or isolated vocal stem.
 * @param sampleRate Audio sample rate in Hz.
 * @param title Display title for the lesson.
 * @param isIsolatedVocal When true, preserves full bass/baritone vocal range down to 62 Hz; when false, filters out bass instruments below 130 Hz.
 * @returns Structured Lesson with estimated bpm, empty lyric text per phrase, and full-duration phrase coverage.
 */
export function offlineLesson(samples: Float32Array, sampleRate: number, title: string, isIsolatedVocal = false): Lesson {
  const cleanTitle = title.trim() || 'Untitled';
  if (!Number.isFinite(sampleRate) || sampleRate <= 0 || samples.length === 0) {
    return { title: cleanTitle, artist: '', bpm: 120, phrases: [] };
  }

  const duration = samples.length / sampleRate;
  const filtered = highPass2(samples, sampleRate, isIsolatedVocal ? 55 : 145);
  const points = track(filtered, sampleRate, isIsolatedVocal ? MIN_FREQ : 130);
  const notes = segmentNotes(points, duration, samples, sampleRate, isIsolatedVocal ? 35 : 48);
  const hopSamples = Math.max(1, Math.round(sampleRate * HOP_SECONDS));
  const hopSec = hopSamples / sampleRate;
  const rmsEnv = computeRmsEnvelope(samples, hopSamples);
  const bpm = estimateBpm(rmsEnv, hopSec, notes);
  const phrases = splitPhrases(notes, duration, bpm, rmsEnv, hopSec);

  return { title: cleanTitle, artist: '', bpm, phrases };
}

/** Converts a numeric MIDI note to a human-readable pitch name such as "A4" or "Eb5". */
export function midiToName(midi: number): string {
  const rounded = Math.round(midi);
  const pc = ((rounded % 12) + 12) % 12;
  const octave = Math.floor(rounded / 12) - 1;
  return `${NOTE_NAMES[pc]!}${octave}`;
}

/** Format song seconds for a cue, retaining hundredths when a note begins between whole seconds. */
export function formatTime(seconds: number): string {
  const ticks = Math.max(0, Math.round(seconds * 100));
  const minutes = Math.floor(ticks / 6000);
  const whole = String(Math.floor(ticks / 100) % 60).padStart(2, '0');
  const fraction = ticks % 100 ? '.' + String(ticks % 100).padStart(2, '0') : '';
  return `${minutes}:${whole}${fraction}`;
}

/** Formats a 1-based phrase label with lyric snippet when available or time span when lyrics are missing. */
function describePhrase(song: Song, index: number): string {
  const phrase = song.phrases[index];
  if (!phrase) return `Phrase ${index + 1}`;
  const trimmed = phrase.text.trim();
  if (trimmed.length > 0) {
    const snippet = trimmed.length > 36 ? `${trimmed.slice(0, 33).trimEnd()}...` : trimmed;
    return `Phrase ${index + 1} ("${snippet}")`;
  }
  return `Phrase ${index + 1} (${formatTime(Math.round(phrase.start))}-${formatTime(Math.round(phrase.end))})`;
}


/** Computes the starting phrase index of a section (up to 3 adjacent phrases) containing index. */
function sectionStartFor(index: number, count: number): number {
  if (count <= SECTION_SIZE) return 0;
  let start = Math.floor(index / SECTION_SIZE) * SECTION_SIZE;
  if (count - start < 2) {
    start = Math.max(0, count - SECTION_SIZE);
  }
  return clamp(start, 0, count - 1);
}

/** Computes a single 0..100 composite quality score from Metrics, or null if no melody metrics exist. */
function compositeScore(metrics: Metrics): number | null {
  if (metrics.pitch === null) return null;
  if (metrics.timing !== null) {
    return 0.55 * metrics.pitch + 0.25 * metrics.timing + 0.2 * metrics.coverage;
  }
  return 0.75 * metrics.pitch + 0.25 * metrics.coverage;
}

/**
 * Produces adaptive, specific offline vocal coaching and next-step practice routing.
 * @param song Active song metadata, phrases, and guide notes.
 * @param mode Practice mode of the completed take ('phrase', 'section', or 'full').
 * @param first Zero-based starting phrase index of the take (inclusive).
 * @param last Zero-based ending phrase index of the take (inclusive).
 * @param metrics Measured accuracy metrics for the take.
 * @param history Prior practice attempts used to track progress, persistence, and weak spots.
 * @param profile Locally measured comfortable notes and optional baseline melody scores.
 * @returns Actionable Coaching Advice with strength, focus, exercise, nextMode, nextPhrase, and reason.
 */
export function advise(
  song: Song,
  mode: Mode,
  first: number,
  last: number,
  metrics: Metrics,
  history: Attempt[],
  profile?: VoiceProfile,
): Advice {
  const count = song.phrases.length;
  if (count === 0) {
    return {
      strength: 'Session initialized and ready for audio.',
      focus: 'No phrases are loaded in this song yet.',
      exercise: 'Load a track with audio or guide phrases before recording a take.',
      nextMode: 'full',
      nextPhrase: 0,
      reason: 'Cannot route to a phrase until the song contains phrases.',
    };
  }

  const lo = clamp(Math.floor(Math.min(first, last)), 0, count - 1);
  const hi = clamp(Math.floor(Math.max(first, last)), 0, count - 1);
  const weakIdx =
    metrics.weakest !== null ? clamp(Math.floor(metrics.weakest), lo, hi) : lo;
  const focusIdx = hi > lo && metrics.weakest !== null ? weakIdx : lo;
  const focusPhrase = song.phrases[focusIdx];
  const focusLabel = describePhrase(song, focusIdx);
  const rangeLabel = lo === hi ? describePhrase(song, lo) : `Phrases ${lo + 1}-${hi + 1}`;
  const previous = history.filter(a => a.first === lo && a.last === hi);
  const lastTake = previous.at(-1)?.metrics;
  const slower = previous.slice(-2).filter(a => (compositeScore(a.metrics) ?? 0) < 80).length === 2;
  const slowTip = slower ? ' Slow down to 0.75× and try just two notes first.' : '';
  const { pitch, timing, coverage, voicedSeconds, offsetMs, cents, pitchSpot } = metrics;
  const retry = { nextMode: 'phrase' as const, nextPhrase: focusIdx };

  if (voicedSeconds < .1 || coverage < 15) {
    return {
      ...retry,
      strength: 'There was too little voice to judge this take.',
      focus: 'I heard almost no clear singing during the guide notes.',
      exercise: 'Check your mic. Hum a comfortable note and look for the coral line.',
      reason: 'Try one short line before singing a longer passage.',
    };
  }

  const overall = compositeScore(metrics) ?? 0;
  const measured = song.phrases.slice(lo,hi+1).some(p => p.notes.length);
  if (!measured) {
    const next = coverage >= 70 ? chooseProgression(mode,lo,hi,count,focusIdx,84,history) :
      {...retry, reason:'Listen for the entry and try this line again.'};
    return {
      ...next,
      strength: `I heard ${voicedSeconds.toFixed(1)} seconds of steady sound.`,
      focus: `There are no target notes for ${focusLabel}. Compare the shape of your melody with the recording by ear.`,
      exercise: 'Listen to the line. Hum it back, then replay your take and compare where the melody rises and falls.',
    };
  }

  let strength = `Your voice covered ${coverage}% of the guide.`;
  if (pitch !== null && lastTake?.pitch != null && pitch >= lastTake.pitch + 5)
    strength = `Your pitch score improved by +${pitch-lastTake.pitch} points since your last try at this passage.`;
  else if (timing !== null && lastTake?.timing != null && timing >= lastTake.timing + 6)
    strength = `Your timing score improved by +${timing-lastTake.timing} points on this passage.`;
  else if (pitch !== null && pitch >= 82)
    strength = 'You stayed close to the guide pitches.';
  else if (timing !== null && timing >= 80)
    strength = 'Your measured note entries lined up well with the beat.';

  if (profile && (coverage < 65 || pitch === null || pitch < 80)) {
    const high = focusPhrase.notes.find(n => n.midi > profile.high + .5);
    const low = focusPhrase.notes.find(n => n.midi < profile.low - .5);
    const edge = high ?? low;
    if (edge) {
      const move = high ? 'lower' : 'raise';
      return {
        ...retry, strength,
        focus: `The guide reaches ${midiToName(edge.midi)} at ${formatTime(edge.start)}. Your comfortable notes were ${midiToName(profile.low)}–${midiToName(profile.high)}.`,
        exercise: high && low
          ? 'This line spans both ends of your range. Hum the easy notes and listen through the rest.'
          : `If that note feels awkward, ${move} the practice key by one step. Preview the melody before singing again.`,
        reason: `Practice ${focusLabel} in a comfortable key before linking it to another line.`,
      };
    }
  }

  if (coverage < 65 || pitch === null) {
    return {
      ...retry, strength,
      focus: 'Parts of the melody were missing from the take.',
      exercise: `Hum ${focusLabel} on “mm”. Follow each bar to its end and rest in the gaps.${slowTip}`,
      reason: 'A short line makes it easier to hear where the sound drops out.',
    };
  }

  let focus: string;
  let exercise: string;
  const missedNote = pitchSpot && Math.abs(pitchSpot.cents) >= 65 && (timing === null || timing >= 78);
  if (missedNote || (pitch < 80 && (timing === null || pitch <= timing + 4 || timing >= 78))) {
    const error = pitchSpot?.cents ?? cents ?? 0;
    const direction = error < 0 ? 'flat' : 'sharp';
    const target = pitchSpot?.target ?? midiToName(Math.max(...focusPhrase.notes.map(n => n.midi)));
    const spot = pitchSpot ? `At ${formatTime(pitchSpot.start)}, the note was` : 'This take averaged';
    const distance = Math.abs(error) < 95 ? Math.abs(error) + ' cents' :
      Math.abs(error) <= 105 ? 'one semitone' : (Math.abs(error)/100).toFixed(1) + ' semitones';
    focus = Math.abs(error) >= 18
      ? `${spot} about ${distance} ${direction}. Listen for ${target} in ${focusLabel}.`
      : `Some pitches in ${focusLabel} fell above or below the guide.`;
    exercise = `Turn on Guide. Hum along softly, then sing on “oo” and check where your line meets ${target}.${slowTip}`;
    if (missedNote && !slower)
      exercise = `Compare the piano and your voice. Hum ${target} once, then sing the line again with Guide.`;
    if (profile && profile.steadiness>25 && !slower)
      exercise = `Hum your easy note, ${midiToName(profile.center)}, then listen for ${target}. Sing it gently on “oo” before adding words.`;
  } else if (timing !== null && timing < 78) {
    focus = Math.abs(offsetMs ?? 0) >= 45
      ? `Note entries averaged ${Math.abs(offsetMs!)} ms ${offsetMs!>0?'late':'early'} against the guide.`
      : 'The spacing between note entries varied from the guide.';
    exercise = `Turn on the metronome. Tap the pulse and speak ${focusPhrase.text ? 'the words' : '“ta”'} in rhythm before adding pitch.`;
    if (profile?.echo?.timing!=null && profile.echo.timing<78)
      exercise = 'Use 0.75× speed. Tap the four clicks, then sing the rhythm on “la” as in the voice check.';
  } else {
    focus = `Listen for a smooth connection between notes in ${rangeLabel}.`;
    exercise = 'Try a softer opening, let the melody grow toward its high point, then ease off on the final vowel.';
  }

  if (missedNote && (mode === 'phrase' || Math.abs(pitchSpot.cents)>=100) &&
      !previous.some(a=>a.metrics.pitchSpot?.start===pitchSpot.start)) {
    return {strength,focus,exercise,...retry,reason:mode==='phrase' ?
      'Repeat this line once to check that note in context.' :
      `Isolate phrase ${focusIdx+1} once to check this note before reconnecting the lines.`};
  }
  if (pitch >= 80 && (timing === null || timing >= 78) && coverage >= 75) {
    return {strength,focus,exercise,...chooseProgression(mode,lo,hi,count,focusIdx,overall,history)};
  }
  const drilled = history.slice(-4).some(a => a.mode==='phrase' && a.first===focusIdx);
  if (mode==='full' && count>SECTION_SIZE && overall>=72 && drilled) {
    return {strength,focus,exercise,nextMode:'section',nextPhrase:sectionStartFor(focusIdx,count),
      reason: `Try connecting ${focusLabel} to the surrounding lines before your next full run.`};
  }
  return {strength,focus,exercise,...retry,reason: mode==='phrase'
    ? 'Repeat this line until the pitch and rhythm feel steady together.'
    : `Start with ${focusLabel}. It had the lowest combined score in this take.`};
}

/** Routes a mastered take smoothly across phrase -> up-to-3-phrase section -> full song using history. */
function chooseProgression(
  mode: Mode,
  lo: number,
  hi: number,
  count: number,
  weakIdx: number,
  overall: number,
  history: Attempt[],
): { nextMode: Mode; nextPhrase: number; reason: string } {
  if (count <= 1) {
    return {
      nextMode: 'full',
      nextPhrase: 0,
      reason: `Try the whole piece and focus on expression.`,
    };
  }

  if (mode === 'phrase') {
    const secStart = sectionStartFor(lo, count);
    const secEnd = Math.min(count - 1, secStart + SECTION_SIZE - 1);
    if (lo < secEnd) {
      return {
        nextMode: 'phrase',
        nextPhrase: lo + 1,
        reason: `This line is steady. Move to phrase ${lo + 2}.`,
      };
    }
    if (count > SECTION_SIZE) {
      return {
        nextMode: 'section',
        nextPhrase: secStart,
        reason: `Connect phrases ${secStart + 1}–${secEnd + 1} without losing the pulse.`,
      };
    }
    return {
      nextMode: 'full',
      nextPhrase: 0,
      reason: `Try the whole song in one take.`,
    };
  }

  if (mode === 'section') {
    if (hi < count - 1) {
      const nextStart = hi + 1;
      const nextEnd = Math.min(count - 1, nextStart + SECTION_SIZE - 1);
      // If every phrase in the upcoming section already has a solid attempt in history, jump directly to section mode.
      const nextMastered = Array.from({ length: nextEnd - nextStart + 1 }, (_, k) => nextStart + k).every((idx) =>
        history.some((a) => {
          if (a.first > idx || a.last < idx) return false;
          const sc = compositeScore(a.metrics);
          return (sc !== null && sc >= 80) || (a.metrics.pitch === null && a.metrics.coverage >= 75);
        }),
      );
      if (nextMastered && nextEnd > nextStart) {
        return {
          nextMode: 'section',
          nextPhrase: nextStart,
          reason: `You have practiced the next lines individually. Try phrases ${nextStart + 1}–${nextEnd + 1} together.`,
        };
      }
      return {
        nextMode: 'phrase',
        nextPhrase: nextStart,
        reason: `This section is steady. Start the next passage at phrase ${nextStart + 1}.`,
      };
    }

    // Completed the final section: check for any earlier unmastered weak phrase in history before full run.
    const latestPhraseScore = new Map<number, number>();
    for (const a of history) {
      if (a.mode === 'phrase') {
        const sc = compositeScore(a.metrics);
        if (sc !== null) latestPhraseScore.set(a.first, sc);
      }
    }
    for (let idx = 0; idx < lo; idx++) {
      const sc = latestPhraseScore.get(idx);
      if (sc !== undefined && sc < 75) {
        return {
          nextMode: 'phrase',
          nextPhrase: idx,
          reason: `Revisit phrase ${idx + 1} before the full run.`,
        };
      }
    }

    return {
      nextMode: 'full',
      nextPhrase: 0,
      reason: `You have reached the last section. Try singing the whole song.`,
    };
  }

  // Full song mastered: either polish the weakest 3-phrase section (when moderate) or perform a full run.
  if (overall < 88 && count > SECTION_SIZE) {
    const secStart = sectionStartFor(weakIdx, count);
    const secEnd = Math.min(count - 1, secStart + SECTION_SIZE - 1);
    return {
      nextMode: 'section',
      nextPhrase: secStart,
      reason: `Work on the transition around phrase ${weakIdx + 1}.`,
    };
  }

  return {
    nextMode: 'full',
    nextPhrase: 0,
    reason: `Try a second full take with more contrast between quiet and full passages.`,
  };
}

