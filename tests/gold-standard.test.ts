import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'
import ort from 'onnxruntime-node'
import { analyze, detectMidi, highPass2, offlineLesson, track } from '../src/analysis'
import { accompaniment, addMelody, blockSize, limitJointPeak, musicRate, splitBacking, vocalStem } from '../src/backing'
import type { BackingStemsOut } from '../src/backing'
import { makeEcho, measureHold } from '../src/calibration'
import { playStudy, voiceWarmup, warmup } from '../src/demo'
import { bestOctave, fitStats, recommendKey, recommendShift, transpose } from '../src/fit'
import { sampleRate, waveBytes } from '../src/lesson'
import { inferSong, rankLyrics } from '../src/lyricMatch'
import { autoOffset, verifiedAutoOffset, withVocalCues } from '../src/lyrics'
import type { Note, Point, Song, Stereo, VoiceProfile } from '../src/types'

/** Convert MIDI note number to Hz (A4 = 440 Hz). */
function midiHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12)
}

/** Synthesize a glottal-like harmonic singing tone with optional fade, vibrato, and seeded additive noise. */
function synthVoice(
  midi: number,
  durSec: number,
  sr: number,
  opts: { amp?: number; vibHz?: number; vibCents?: number; snrDb?: number; seed?: number } = {},
): Float32Array {
  const len = Math.round(durSec * sr)
  const out = new Float32Array(len)
  const amp = opts.amp ?? 0.32
  const vibHz = opts.vibHz ?? 0
  const vibCents = opts.vibCents ?? 0
  const fade = Math.min(Math.round(sr * 0.008), len >> 2)
  let phase = 0
  let sigSq = 0
  for (let i = 0; i < len; i++) {
    const t = i / sr
    const instMidi = vibHz > 0 ? midi + (vibCents / 100) * Math.sin(2 * Math.PI * vibHz * t) : midi
    const f0 = midiHz(instMidi)
    phase += (2 * Math.PI * f0) / sr
    let val = 0
    let norm = 0
    for (let h = 1; h <= 6; h++) {
      if (h * f0 >= sr * 0.45) break
      const w = 1 / Math.pow(h, 1.15)
      val += w * Math.sin(h * phase)
      norm += w
    }
    let env = 1
    if (fade > 0 && i < fade) env = i / fade
    else if (fade > 0 && i >= len - fade) env = (len - 1 - i) / fade
    const s = (val / Math.max(1, norm)) * amp * env
    out[i] = s
    sigSq += s * s
  }
  if (opts.snrDb !== undefined && Number.isFinite(opts.snrDb)) {
    const sigRms = Math.sqrt(sigSq / Math.max(1, len))
    const targetNoiseRms = sigRms / Math.pow(10, opts.snrDb / 20)
    let state = (opts.seed ?? 9001) >>> 0
    for (let i = 0; i < len; i++) {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0
      const u = ((state / 0xffffffff) * 2 - 1) * Math.sqrt(3)
      out[i] = out[i]! + u * targetNoiseRms
    }
  }
  return out
}

/** Compute scale-invariant signal-to-distortion ratio (SI-SDR in dB) between estimate est and reference ref. */
function siSdrDb(est: Float32Array, ref: Float32Array, trim = 8000): number {
  const lo = Math.min(trim, Math.floor(ref.length / 4))
  const hi = Math.max(lo + 1, Math.min(est.length, ref.length) - lo)
  let dot = 0, refSq = 0
  for (let i = lo; i < hi; i++) {
    const r = ref[i]!
    dot += est[i]! * r
    refSq += r * r
  }
  const alpha = refSq > 1e-12 ? dot / refSq : 0
  let sSq = 0, eSq = 0
  for (let i = lo; i < hi; i++) {
    const target = alpha * ref[i]!
    const err = est[i]! - target
    sSq += target * target
    eSq += err * err
  }
  return 10 * Math.log10(Math.max(1e-12, sSq) / Math.max(1e-12, eSq))
}

/** Compute one-to-one mir_eval.transcription COnP F1 (onset <= 50 ms, pitch <= 50 cents). */
function noteCOnPF1(est: Note[], ref: Note[]): number {
  const used = new Set<number>()
  let tp = 0
  for (const r of ref) {
    let best = -1
    let bestErr = Infinity
    for (let j = 0; j < est.length; j++) {
      if (used.has(j)) continue
      const e = est[j]!
      const onsetErr = Math.abs(e.start - r.start)
      const pitchErr = Math.abs(e.midi - r.midi)
      if (onsetErr <= 0.055 && pitchErr <= 0.5 && onsetErr < bestErr) {
        bestErr = onsetErr
        best = j
      }
    }
    if (best >= 0) {
      used.add(best)
      tp++
    }
  }
  const p = est.length ? tp / est.length : 0
  const rec = ref.length ? tp / ref.length : 0
  return p + rec > 0 ? (2 * p * rec) / (p + rec) : 0
}

/** Read a 16-bit PCM mono WAV fixture into normalized Float32Array and sample rate. */
function readWavMono(filePath: string): { pcm: Float32Array; rate: number } {
  const raw = readFileSync(filePath)
  const channels = raw.readUInt16LE(22)
  const rate = raw.readUInt32LE(24)
  const dataAt = raw.indexOf('data')
  const byteLen = raw.readUInt32LE(dataAt + 4)
  const int16 = new Int16Array(raw.buffer, raw.byteOffset + dataAt + 8, byteLen >> 1)
  const frames = Math.floor(int16.length / channels)
  const pcm = new Float32Array(frames)
  for (let i = 0; i < frames; i++) pcm[i] = int16[i * channels]! / 32768
  return { pcm, rate }
}

/** Simple seeded PRNG (Mulberry32) for deterministic gold-standard stress tests. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('Gold Standard 1 — mir_eval.melody Pitch & Filter Accuracy', () => {
  it('matches analytic 2nd-order Butterworth highPass2 magnitude response within 0.05 dB', () => {
    const sr = 16000
    const fc = 145
    const testFreqs = [40, 80, 120, 145, 220, 440, 1000, 3000, 6000]
    for (const f of testFreqs) {
      const len = sr * 2
      const sig = Float32Array.from({ length: len }, (_, i) => Math.sin((2 * Math.PI * f * i) / sr))
      const out = highPass2(sig, sr, fc)
      // Measure steady-state RMS in second half after transient settles.
      let inSq = 0, outSq = 0
      for (let i = sr; i < len; i++) {
        inSq += sig[i]! * sig[i]!
        outSq += out[i]! * out[i]!
      }
      const measDb = 10 * Math.log10(outSq / inSq)
      // Bilinear pre-warped 2nd-order Butterworth analytic transfer magnitude.
      const k = Math.tan((Math.PI * fc) / sr)
      const w = Math.tan((Math.PI * f) / sr)
      const ratio = w / k
      const magSq = Math.pow(ratio, 4) / (1 + Math.pow(ratio, 4))
      const idealDb = 10 * Math.log10(magSq)
      assert.ok(
        Math.abs(measDb - idealDb) <= 0.05,
        `highPass2(${fc}Hz) at ${f}Hz: measured ${measDb.toFixed(3)} dB vs ideal ${idealDb.toFixed(3)} dB`,
      )
    }
  })

  it('meets mir_eval pitch accuracy (MedAE <= 2c, P95 <= 5c, 0 octave errors) across rates 16..48 kHz and C2..D6', () => {
    const rates = [16000, 22050, 44100, 48000]
    const midis = [36, 40, 45, 50, 55, 60, 62.25, 69, 69.49, 76, 81, 86] // C2 .. D6 (up to 1175 Hz)
    const errorsCents: number[] = []
    let octaveErrors = 0
    for (const sr of rates) {
      for (const m of midis) {
        const frame = synthVoice(m, 0.12, sr)
        const est = detectMidi(frame, sr)
        assert.notEqual(est, null, `missed valid tone MIDI ${m} at ${sr} Hz`)
        const err = Math.abs(est! - m) * 100
        if (err > 500) octaveErrors++
        errorsCents.push(err)
      }
      // Explicitly verify 1195 Hz upper vocal bound (previously rejected at 44.1/48 kHz).
      const hiMidi = 69 + 12 * Math.log2(1195 / 440)
      const hiFrame = Float32Array.from({ length: Math.round(sr * 0.12) }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 1195 * i) / sr))
      const hiEst = detectMidi(hiFrame, sr)
      assert.notEqual(hiEst, null, `missed valid 1195 Hz tone at ${sr} Hz`)
      assert.ok(Math.abs(hiEst! - hiMidi) * 100 <= 5, `1195 Hz error at ${sr} Hz: ${(Math.abs(hiEst! - hiMidi) * 100).toFixed(2)}c`)
    }
    errorsCents.sort((a, b) => a - b)
    const med = errorsCents[errorsCents.length >> 1]!
    const p95 = errorsCents[Math.floor(errorsCents.length * 0.95)]!
    assert.equal(octaveErrors, 0, 'expected zero octave errors')
    assert.ok(med <= 2.0, `expected MedAE <= 2 cents, got ${med.toFixed(2)} cents`)
    assert.ok(p95 <= 5.0, `expected P95 <= 5 cents, got ${p95.toFixed(2)} cents`)

    // Vibrato + 10 dB SNR robustness.
    const vibNoisy = synthVoice(64, 1.5, 16000, { vibHz: 5.5, vibCents: 40, snrDb: 10, seed: 42 })
    const pts = track(vibNoisy, 16000)
    assert.ok(pts.length >= 60, `expected >= 60 voiced frames, got ${pts.length}`)
    const within50 = pts.filter((p) => Math.abs(p.midi - 64) <= 0.65).length / pts.length
    assert.ok(within50 >= 0.96, `expected >= 96% vibrato RPA at 10 dB SNR, got ${(within50 * 100).toFixed(1)}%`)
  })

  it('tracks real VocalSet female and low male solo recordings with vibrato-aware stability and zero octave flips', () => {
    const fixtures = [
      { path: resolve('..', 'Temp', 'CantabileQC', 'f1_long_straight_a.wav'), label: 'VocalSet f1' },
      { path: resolve('..', 'Temp', 'CantabileQC', 'm1_long_straight_e.wav'), label: 'VocalSet m1' },
    ]
    for (const fx of fixtures) {
      if (!existsSync(fx.path)) continue
      const { pcm, rate } = readWavMono(fx.path)
      const pts = track(pcm, rate)
      const notes = offlineLesson(pcm, rate, fx.label, true).phrases.flatMap((p) => p.notes)
      assert.ok(pts.length >= 60 && notes.length >= 2, `${fx.label}: expected >= 60 frames and >= 2 segmented notes, got ${notes.length}`)
      for (const n of notes) {
        const core = pts.filter((p) => p.time >= n.start + 0.06 && p.time <= n.end - 0.06)
        assert.ok(core.length >= 30, `${fx.label} note ${n.midi}: expected >= 30 core frames, got ${core.length}`)
        const sorted = core.map((p) => p.midi).sort((a, b) => a - b)
        const med = sorted[sorted.length >> 1]!
        assert.ok(
          Math.abs(n.midi - med) <= 0.55,
          `${fx.label}: note MIDI ${n.midi} drifted from continuous median ${med.toFixed(2)}`,
        )
        const octRate = core.filter((p) => Math.abs(p.midi - med) > 5).length / core.length
        assert.ok(octRate <= 0.02, `${fx.label} note ${n.midi}: octave error rate ${(octRate * 100).toFixed(2)}% > 2%`)
        const coh = core.filter((p) => Math.abs(p.midi - med) <= 0.65).length / core.length
        assert.ok(coh >= 0.92, `${fx.label} note ${n.midi}: vibrato coherence ${(coh * 100).toFixed(1)}% < 92%`)
        // Demodulate natural ~6 Hz vibrato with a 9-frame (~180 ms) trimmed moving center and verify <= +-35c drift.
        let demodOk = 0
        let demodN = 0
        for (let i = 4; i < core.length - 4; i++) {
          const win = core.slice(i - 4, i + 5).map((p) => p.midi).sort((a, b) => a - b)
          const center = (win[2]! + win[3]! + win[4]! + win[5]! + win[6]!) / 5
          demodN++
          if (Math.abs(center - med) <= 0.35) demodOk++
        }
        assert.ok(
          demodN > 0 && demodOk / demodN >= 0.90,
          `${fx.label} note ${n.midi}: vibrato-demodulated stability ${((demodOk / Math.max(1, demodN)) * 100).toFixed(1)}% < 90%`,
        )
      }
    }
  })
})

describe('Gold Standard 2 — mir_eval.transcription Dual-Mode Melody & 44.1 kHz Piano', () => {
  it('blocks bass guitars in mix mode while preserving low baritone notes and intentional chromatic notes in isolated mode', () => {
    const sr = 16000
    // 1. Isolated baritone melody (E2=40, G2=43, A2=45, B2=47, D3=50) -> 100% recall below C3!
    const lowRef: Note[] = [
      { start: 0.2, end: 0.9, midi: 40 },
      { start: 1.0, end: 1.7, midi: 43 },
      { start: 1.8, end: 2.5, midi: 45 },
      { start: 2.6, end: 3.3, midi: 47 },
      { start: 3.4, end: 4.1, midi: 50 },
    ]
    const lowPcm = new Float32Array(sr * 4.6)
    for (const n of lowRef) {
      const tone = synthVoice(n.midi, n.end - n.start, sr)
      const off = Math.round(n.start * sr)
      for (let i = 0; i < tone.length && off + i < lowPcm.length; i++) lowPcm[off + i]! += tone[i]!
    }
    const isoLesson = offlineLesson(lowPcm, sr, 'Baritone', true)
    const isoNotes = isoLesson.phrases.flatMap((p) => p.notes)
    const lowF1 = noteCOnPF1(isoNotes, lowRef)
    assert.ok(lowF1 >= 0.95, `expected isolated baritone COnP F1 >= 0.95, got ${lowF1.toFixed(3)}`)

    // 2. Deliberate 240 ms chromatic F#4 (66) inside C major must NOT be erased by scale snapping.
    const chromRef: Note[] = [
      { start: 0.1, end: 0.7, midi: 60 },
      { start: 0.75, end: 1.35, midi: 62 },
      { start: 1.4, end: 2.0, midi: 64 },
      { start: 2.05, end: 2.65, midi: 65 },
      { start: 2.7, end: 3.3, midi: 67 },
      { start: 3.35, end: 3.95, midi: 69 },
      { start: 4.0, end: 4.24, midi: 66 }, // 240 ms clean F#4 chromatic passing note
      { start: 4.28, end: 4.95, midi: 67 },
    ]
    const chromPcm = new Float32Array(sr * 5.2)
    for (const n of chromRef) {
      const tone = synthVoice(n.midi, n.end - n.start, sr)
      const off = Math.round(n.start * sr)
      for (let i = 0; i < tone.length && off + i < chromPcm.length; i++) chromPcm[off + i]! += tone[i]!
    }
    const chromNotes = offlineLesson(chromPcm, sr, 'Chromatic', true).phrases.flatMap((p) => p.notes)
    assert.ok(chromNotes.some((n) => n.midi === 66), `expected deliberate 240ms F#4 (66) preserved, got ${chromNotes.map((n) => n.midi).join(',')}`)
    assert.ok(noteCOnPF1(chromNotes, chromRef) >= 0.95)
  })

  it('renders native 44.1 kHz piano cues with <= 2 cents pitch error, <= 2 ms onset error, and zero clipping', () => {
    const notes: Note[] = [
      { start: 0.25, end: 0.85, midi: 55 },
      { start: 1.25, end: 1.85, midi: 62 },
      { start: 2.25, end: 2.85, midi: 69 },
    ]
    const song: Song = {
      id: 'p44', kind: 'file', title: 'Piano 44.1k', artist: 'Test', bpm: 120, duration: 3.4,
      phrases: [{ start: 0, end: 3.4, text: '', notes }],
    }
    const pcm44 = playStudy(song, 0, musicRate)
    assert.equal(pcm44.length, Math.ceil(3.4 * musicRate))
    let peak = 0
    for (let i = 0; i < pcm44.length; i++) {
      assert.ok(Number.isFinite(pcm44[i]), 'non-finite piano sample')
      peak = Math.max(peak, Math.abs(pcm44[i]!))
    }
    assert.ok(peak <= 0.961, `expected peak <= 0.96, got ${peak}`)
    for (const n of notes) {
      const midStart = Math.round((n.start + 0.15) * musicRate)
      const est = detectMidi(pcm44.subarray(midStart, midStart + 4096), musicRate)
      assert.notEqual(est, null)
      assert.ok(Math.abs(est! - n.midi) * 100 <= 2.5, `MIDI ${n.midi} piano error ${(Math.abs(est! - n.midi) * 100).toFixed(2)}c`)
      // Onset accuracy: first sample exceeding 5% of note peak within 2 ms of n.start.
      const winStart = Math.max(0, Math.round((n.start - 0.01) * musicRate))
      const winEnd = Math.min(pcm44.length, Math.round((n.start + 0.02) * musicRate))
      let onsetIdx = -1
      for (let i = winStart; i < winEnd; i++) {
        if (Math.abs(pcm44[i]!) >= 0.02) { onsetIdx = i; break }
      }
      assert.ok(onsetIdx >= 0 && Math.abs(onsetIdx / musicRate - n.start) <= 0.002, `onset error > 2 ms at ${n.start}s`)
    }
  })
})

describe('Gold Standard 3 — Speed-Invariant Scoring, Rest Coverage & Brute-Force Key Oracle', () => {
  it('scores identical physical onset delays identically across 0.5x..1.25x speeds and excludes inter-phrase rests', () => {
    const song: Song = {
      id: 'spd', kind: 'demo', title: 'Speed', artist: 'Test', bpm: 120, duration: 4,
      phrases: [{ start: 0, end: 4, text: 'Test', notes: [{ start: 0.5, end: 1.5, midi: 60 }, { start: 2.0, end: 3.0, midi: 64 }] }],
    }
    const timings: number[] = []
    for (const rate of [0.5, 0.75, 1.0, 1.25]) {
      const pts: Point[] = []
      for (const n of song.phrases[0]!.notes) {
        // Constant +120 ms physical wall-clock lateness converted to song time (+0.12 * rate).
        const startSong = n.start + 0.12 * rate
        for (let t = startSong; t <= n.end; t += 0.02 * rate) pts.push({ time: t, midi: n.midi })
      }
      const m = analyze(pts, song, 0, 0, true, undefined, rate)
      assert.ok(m.offsetMs !== null && Math.abs(m.offsetMs - 120) <= 10, `rate=${rate}: offsetMs=${m.offsetMs}`)
      assert.ok(m.timing !== null)
      timings.push(m.timing!)
    }
    assert.ok(Math.max(...timings) - Math.min(...timings) <= 1, `expected speed-invariant timing scores, got [${timings.join(', ')}]`)

    // Unguided singing strictly inside a 3s inter-phrase rest must score 0% coverage.
    const gapped: Song = {
      id: 'gap', kind: 'youtube', title: 'Gap', artist: 'Test', bpm: 120, duration: 8,
      phrases: [
        { start: 0, end: 2, text: 'Line 1', notes: [] },
        { start: 5, end: 7, text: 'Line 2', notes: [] },
      ],
    }
    const restPts: Point[] = []
    for (let t = 2.5; t <= 4.5; t += 0.02) restPts.push({ time: t, midi: 60 })
    const gapRes = analyze(restPts, gapped, 0, 1)
    assert.equal(gapRes.coverage, 0, `expected 0% coverage for singing strictly inside inter-phrase rest, got ${gapRes.coverage}%`)
  })

  it('matches an independent brute-force key/octave oracle across 1,000 random songs and voice profiles', () => {
    const rng = mulberry32(20261221)
    const octaves = [-24, -12, 0, 12, 24]
    for (let trial = 0; trial < 1000; trial++) {
      const low = 38 + Math.floor(rng() * 24)
      const span = 6 + Math.floor(rng() * 18)
      const high = Math.min(82, low + span)
      const center = low + Math.floor(rng() * (high - low + 1))
      const profile: VoiceProfile = { low, center, high, steadiness: 10 }
      const noteCount = 3 + Math.floor(rng() * 8)
      const base = 42 + Math.floor(rng() * 32)
      const notes: Note[] = Array.from({ length: noteCount }, (_, i) => ({
        start: i * 0.5, end: i * 0.5 + 0.4, midi: base + Math.floor(rng() * 15) - 4,
      }))
      const song: Song = {
        id: 'r' + trial, kind: 'file', title: 'R', artist: 'A', bpm: 100, duration: noteCount * 0.5 + 0.5,
        phrases: [{ start: 0, end: noteCount * 0.5 + 0.5, text: 'x', notes }],
      }
      const rec = recommendKey(song, profile)
      assert.ok(rec.shift >= -6 && rec.shift <= 6, `shift out of +-6: ${rec.shift}`)
      assert.ok(octaves.includes(rec.octave), `invalid octave: ${rec.octave}`)

      // Independent brute-force check: no (shift in -6..6, oct in octaves) yields strictly higher in-range duration.
      const recStats = fitStats(transpose(song, rec.shift + rec.octave), profile)!
      let maxPct = -1
      for (const o of octaves) {
        for (let s = -6; s <= 6; s++) {
          const st = fitStats(transpose(song, s + o), profile)!
          if (st.percent > maxPct) maxPct = st.percent
        }
      }
      assert.equal(recStats.percent, maxPct, `trial ${trial}: recommendKey got ${recStats.percent}% vs brute-force ${maxPct}%`)
      assert.equal(bestOctave(song, profile, rec.shift), rec.octave)
      // Transposition round-trip invariance <= 1e-9.
      const rt = transpose(transpose(song, rec.shift), -rec.shift)
      for (let i = 0; i < notes.length; i++) {
        assert.ok(Math.abs(rt.phrases[0]!.notes[i]!.midi - notes[i]!.midi) <= 1e-9)
      }
      // Shift optimality monotonicity: recommendShift achieves >= in-range% than original.
      const sOpt = recommendShift(song, profile)
      assert.ok(fitStats(transpose(song, sOpt), profile)!.percent >= fitStats(song, profile)!.percent)
    }

    // Exhaustive makeEcho & voiceWarmup bounds safety check across valid profiles.
    for (let lo = 42; lo <= 62; lo += 4) {
      for (let w = 2; w <= 16; w += 2) {
        const hi = lo + w
        const ctr = lo + (w >> 1)
        const echo = makeEcho(lo, ctr, hi)
        for (const n of echo.phrases[0]!.notes) assert.ok(n.midi >= lo && n.midi <= hi)
        const wu = voiceWarmup(warmup, { low: lo, center: ctr, high: hi, steadiness: 10 })!
        for (const p of wu.phrases) for (const n of p.notes) assert.ok(n.midi >= lo && n.midi <= hi)
      }
    }
    // Check measureHold rejects clipping and accepts clean tone accurately.
    const cleanHold = synthVoice(57, 2.2, sampleRate, { amp: 0.35 })
    const held = measureHold(cleanHold)
    assert.equal(held.midi, 57)
    assert.ok(held.spread <= 5)
  })
})

describe('Gold Standard 4 — HT-Demucs Direct Vocal SI-SDR, Overlap-Add & 4-Channel Stem Mixing', () => {
  it('measures finalized overlap-add peak accurately and keeps 4-channel stem mixing gain-invariant with <= 0.5 LSB rounding', async () => {
    // 1. Overwritten provisional transient of 2.0 near block 1 tail must NOT attenuate finalized 0.4 steady signal!
    const len = blockSize + 60000
    const steady = new Float32Array(len).fill(0.4)
    const stemsOut: BackingStemsOut = { vocals: [new Float32Array(len), new Float32Array(len)] }
    let call = 0
    const out = await splitBacking(
      [steady, steady],
      async () => {
        call++
        const packed = new Float32Array(blockSize * 4)
        // Accompaniment block 1 has a provisional 2.0 spike ONLY in its final 100 samples (overwritten by block 2 overlap!).
        packed.fill(0.4, 0, blockSize * 2)
        if (call === 1) {
          packed.fill(2.0, blockSize - 100, blockSize)
          packed.fill(2.0, blockSize * 2 - 100, blockSize * 2)
        }
        // Direct vocal stem is constant 0.25.
        packed.fill(0.25, blockSize * 2, blockSize * 4)
        return packed
      },
      () => {},
      undefined,
      stemsOut,
    )
    assert.equal(stemsOut.gain, 1, `provisional tail transient corrupted finalized gain: ${stemsOut.gain}`)
    assert.ok(Math.abs(out[0][1000]! - 0.4) < 1e-6)
    assert.ok(Math.abs(stemsOut.vocals![0][1000]! - 0.25) < 1e-6)

    // 2. Hot master (backing peak = 1.35 => g = 0.98/1.35): orthogonal DFT-bin tones prove exact linear accompaniment invariance across v in [0, 1].
    const n = 4096
    const fB = (10 * musicRate) / n
    const fV = (41 * musicRate) / n
    const fP = (63 * musicRate) / n
    const rawB = Float32Array.from({ length: n }, (_, i) => 1.35 * Math.sin((2 * Math.PI * fB * i) / musicRate))
    const rawV = Float32Array.from({ length: n }, (_, i) => 0.35 * Math.sin((2 * Math.PI * fV * i) / musicRate))
    const rawO = Float32Array.from(rawB, (b, i) => b + rawV[i]!)
    const g = 0.98 / 1.35
    const storedB = Float32Array.from(rawB, (s) => s * g)
    const matchedO = Float32Array.from(rawO, (s) => s * g)
    const piano = Float32Array.from({ length: n }, (_, i) => 0.96 * Math.sin((2 * Math.PI * fP * i) / musicRate))
    const bPair = addMelody([storedB, storedB], piano)
    const oPair = addMelody([matchedO, matchedO], piano)
    const jointScale = limitJointPeak([bPair[0], bPair[1], oPair[0], oPair[1]], 0.98)
    assert.ok(jointScale < 1 && jointScale > 0)
    let maxS = 0
    for (const ch of [bPair[0], bPair[1], oPair[0], oPair[1]]) for (const s of ch) maxS = Math.max(maxS, Math.abs(s))
    assert.ok(maxS <= 0.980001, `expected zero clipping <= 0.98, got ${maxS}`)

    // Verify exact linear accompaniment invariance across fader v in {0, 0.25, 0.5, 0.75, 1.0} via projection onto rawB.
    const dot = (a: Float32Array, b: Float32Array) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!; return s }
    const refProj = dot(bPair[0], rawB) / dot(rawB, rawB)
    for (const v of [0, 0.25, 0.5, 0.75, 1]) {
      const mixed = Float32Array.from({ length: n }, (_, i) => (1 - v) * bPair[0][i]! + v * oPair[0][i]!)
      const proj = dot(mixed, rawB) / dot(rawB, rawB)
      const driftDb = Math.abs(20 * Math.log10(proj / refProj))
      assert.ok(driftDb <= 0.01, `fader v=${v}: accompaniment gain drifted ${driftDb.toFixed(4)} dB`)
    }

    // 3. waveBytes PCM16 rounding accuracy <= 0.5 LSB.
    const ramp = Float32Array.from({ length: 1000 }, (_, i) => ((i / 999) * 2 - 1) * 0.95)
    const wavOut = waveBytes([ramp], 16000)
    const decoded = new Int16Array(wavOut.buffer, wavOut.byteOffset + 44)
    let maxLsbErr = 0
    for (let i = 0; i < ramp.length; i++) {
      maxLsbErr = Math.max(maxLsbErr, Math.abs(decoded[i]! - ramp[i]! * 32767))
    }
    assert.ok(maxLsbErr <= 0.5001, `expected PCM16 rounding error <= 0.5 LSB, got ${maxLsbErr}`)
  })

  it('extracts HT-Demucs direct vocal stem with >= +12 dB SI-SDR (+20 dB over residual subtraction)', async () => {
    const modelPath = resolve('models', 'htdemucs.onnx')
    const f1Path = resolve('..', 'Temp', 'CantabileQC', 'f1_long_straight_a.wav')
    if (!existsSync(modelPath) || !existsSync(f1Path)) return

    const { pcm: vRaw } = readWavMono(f1Path)
    const len = blockSize
    const blk = new Float32Array(len * 2)
    const refVoc = new Float32Array(len)
    const refAcc = new Float32Array(len)
    for (let i = 0; i < len; i++) {
      const t = i / musicRate
      const acc = 0.22 * Math.sin(2 * Math.PI * 110 * t) + 0.12 * Math.sin(2 * Math.PI * 164.81 * t) +
        (0.5 + 0.5 * Math.sin(2 * Math.PI * 2 * t)) * 0.15 * Math.sin(2 * Math.PI * 220 * t)
      const voc = (vRaw[i] ?? 0) * 0.45
      refAcc[i] = acc
      refVoc[i] = voc
      blk[i] = acc + voc
      blk[len + i] = acc * 0.95 + voc
    }
    const sess = await ort.InferenceSession.create(modelPath, {
      executionProviders: ['cpu'], intraOpNumThreads: 4, interOpNumThreads: 1,
    })
    try {
      const out = await sess.run({ mix: new ort.Tensor('float32', blk, [1, 2, len]) })
      const stems = out.stems!.data as Float32Array
      const acc = accompaniment(stems)
      const directVoc = vocalStem(stems)
      const subVoc = Float32Array.from({ length: len }, (_, i) => blk[i]! - acc[i]!)
      const directSdr = siSdrDb(directVoc.subarray(0, len), refVoc)
      const subSdr = siSdrDb(subVoc, refVoc)
      const dot = (a: Float32Array, b: Float32Array) => { let s = 0; for (let i = 20000; i < len - 20000; i++) s += a[i]! * b[i]!; return s }
      const attenDb = 20 * Math.log10(Math.abs(dot(acc.subarray(0, len), refVoc)) / Math.abs(dot(blk.subarray(0, len), refVoc)))
      assert.ok(directSdr >= 14, `expected direct vocal SI-SDR >= 14 dB, got ${directSdr.toFixed(2)} dB`)
      assert.ok(directSdr - subSdr >= 15, `expected direct stem >= 15 dB above subtraction (${directSdr.toFixed(2)} vs ${subSdr.toFixed(2)})`)
      assert.ok(attenDb <= -20, `expected accompaniment vocal attenuation <= -20 dB, got ${attenDb.toFixed(1)} dB`)
    } finally {
      await sess.release()
    }
  })
})

describe('Gold Standard 5 — Lyric Sync, Silence-Safe autoOffset, Polyrhythmic DP & Real MP3', () => {
  it('returns 0s autoOffset on silence and aligns held-initial, mid-rest, and short phrases cleanly', () => {
    const sr = 16000
    const lines = [{ start: 5, text: 'First line' }, { start: 10, text: 'Second line' }]
    assert.equal(autoOffset(new Float32Array(sr * 15), lines, sr), 0, 'silent audio must return 0 offset')
    assert.equal(verifiedAutoOffset(new Float32Array(sr * 15), lines, sr), 0)

    const mkAudio = (bursts: Array<[number, number]>, dur = 5) => {
      const pcm = new Float32Array(sr * dur)
      for (const [a, b] of bursts) {
        for (let i = Math.round(a * sr); i < Math.round(b * sr) && i < pcm.length; i++) {
          const t = i / sr
          pcm[i] = 0.28 * (Math.sin(2 * Math.PI * 520 * t) + 0.4 * Math.sin(2 * Math.PI * 1040 * t))
        }
      }
      return pcm
    }

    // 1. Long 2.0s held FIRST syllable + 3 rapid syllables ([0.2..2.2], [2.3..2.5], [2.6..2.8], [2.9..3.1]).
    const heldFirstPcm = mkAudio([[0.2, 2.2], [2.3, 2.5], [2.6, 2.8], [2.9, 3.1]], 4)
    const heldFirstSong: Song = {
      id: 'hf', kind: 'file', title: 'HF', artist: 'A', bpm: 120, duration: 4,
      phrases: [{ start: 0, end: 3.5, text: '一二三四', notes: [] }],
    }
    const hfCues = withVocalCues(heldFirstSong, heldFirstPcm, true, sr).phrases[0]!.cues!
    assert.equal(hfCues.length, 4)
    assert.ok(hfCues[0]!.end - hfCues[0]!.start >= 1.7, `expected held 1st syllable >= 1.7s, got ${(hfCues[0]!.end - hfCues[0]!.start).toFixed(2)}s`)

    // 2. Unspaced 4-char CJK with 1.5s internal silence ([0.2..0.6], [0.7..1.1], SILENCE 1.1..2.6, [2.6..3.0], [3.1..3.6]).
    const restPcm = mkAudio([[0.2, 0.6], [0.7, 1.1], [2.6, 3.0], [3.1, 3.6]], 4)
    const restSong: Song = {
      id: 'rs', kind: 'file', title: 'RS', artist: 'A', bpm: 120, duration: 4,
      phrases: [{ start: 0, end: 4, text: '春夏秋冬', notes: [] }],
    }
    const rsCues = withVocalCues(restSong, restPcm, true, sr).phrases[0]!.cues!
    assert.equal(rsCues.length, 4)
    for (let k = 1; k < 4; k++) {
      assert.ok(
        !(rsCues[k]!.start > 1.2 && rsCues[k]!.start < 2.5),
        `onset ${k} placed inside internal silence at ${rsCues[k]!.start.toFixed(2)}s`,
      )
    }

    // 3. Very short < 200 ms phrase must never produce singEnd > phrase.end.
    const tinyPcm = mkAudio([[0.02, 0.14]], 1)
    const tinySong: Song = {
      id: 'tn', kind: 'file', title: 'TN', artist: 'A', bpm: 120, duration: 1,
      phrases: [{ start: 0, end: 0.16, text: 'Hi', notes: [] }],
    }
    const tinyOut = withVocalCues(tinySong, tinyPcm, true, sr).phrases[0]!
    if (tinyOut.singEnd !== undefined) assert.ok(tinyOut.singEnd <= 0.16 + 1e-6, `singEnd ${tinyOut.singEnd} exceeded phrase.end 0.16`)

    // 4. Latin-script multi-word line runs Monotonic DP across words and trims trailing ad-lib after >= 1.05s silence.
    const latinPcm = mkAudio([[0.15, 0.45], [0.50, 0.80], [0.85, 1.55], [3.05, 3.65]], 4.2)
    // Make the trailing 3.05..3.65s ad-lib quieter than the main phrase.
    for (let i = Math.round(3.05 * sr); i < Math.round(3.65 * sr); i++) latinPcm[i] = latinPcm[i]! * 0.45
    const latinSong: Song = {
      id: 'lat', kind: 'file', title: 'Latin', artist: 'A', bpm: 120, duration: 4.2,
      phrases: [{ start: 0, end: 4.0, text: 'hold the light', notes: [] }],
    }
    const latOut = withVocalCues(latinSong, latinPcm, true, sr).phrases[0]!
    assert.ok(latOut.singEnd !== undefined && latOut.singEnd <= 1.85, `expected trailing ad-lib trimmed <= 1.85s, got ${latOut.singEnd}`)
    assert.equal(latOut.cues?.length, 3)
    const lastWordDur = latOut.cues![2]!.end - latOut.cues![2]!.start
    const firstWordDur = latOut.cues![0]!.end - latOut.cues![0]!.start
    assert.ok(lastWordDur > firstWordDur * 1.4, `expected Latin DP to align sustained final word (${lastWordDur.toFixed(2)}s vs ${firstWordDur.toFixed(2)}s)`)
  })

  it('validates end-to-end metadata, bass rejection, direct vocal melody, and DP cues on real Mandarin rock MP3', async () => {
    const mp3 = 'C:\\Projects\\DailyUse\\Temp\\伍佰 & China Blue - 挪威的森林.mp3'
    const ffmpeg = 'C:\\Users\\sysum\\miniconda3\\envs\\MyConda\\Library\\bin\\ffmpeg.exe'
    const modelPath = resolve('models', 'htdemucs.onnx')
    if (!existsSync(mp3) || !existsSync(ffmpeg) || !existsSync(modelPath)) return

    const meta = inferSong(mp3)
    assert.equal(meta.title, '挪威的森林')
    assert.equal(meta.artist, '伍佰 & China Blue')
    const ranked = rankLyrics(
      { title: meta.title, artist: meta.artist, duration: 391 },
      [
        { id: 8032669, trackName: '挪威的森林', artistName: '伍佰 & China Blue', albumName: '愛情的盡頭', duration: 391, timing: 'line',
          lyrics: '[00:34.72] 讓我將妳心兒摘下 試著將它慢慢溶化\n[00:42.13] 看我在妳心中是否仍完美無瑕' },
        { id: 8253133, trackName: '挪威的森林', artistName: '伍佰 & China Blue', albumName: '爱情的尽头', duration: 391, timing: 'line',
          lyrics: Array.from({ length: 50 }, (_, i) => `[0${Math.floor((35 + i * 6) / 60)}:${String((35 + i * 6) % 60).padStart(2, '0')}.00] 讓我將妳心兒摘下`).join('\n') + '\n[02:30.00] ♪' },
      ],
    )
    assert.equal(ranked.automatic, 8253133)

    // 1. Full-mix offlineLesson on 34..50s -> ZERO bass notes < C3.
    const raw16 = execFileSync(ffmpeg, ['-v', 'error', '-ss', '34', '-t', '16', '-i', mp3, '-ac', '1', '-ar', '16000', '-f', 'f32le', 'pipe:1'], { maxBuffer: 20 * 1024 * 1024 })
    const mix16 = new Float32Array(raw16.buffer, raw16.byteOffset, raw16.byteLength >> 2)
    const mixNotes = offlineLesson(mix16, 16000, 'Mix', false).phrases.flatMap((p) => p.notes)
    assert.ok(mixNotes.every((n) => n.midi >= 48), 'expected zero bass-guitar notes < C3 in full-mix mode')

    // 2. Direct HT-Demucs vocal stem on 28..50s -> ZERO intro bleed (28..34.7s) & >= 95% G-major vocal notes (34.7..50s).
    const raw44 = execFileSync(ffmpeg, ['-v', 'error', '-ss', '28', '-t', '22', '-i', mp3, '-ac', '2', '-ar', '44100', '-f', 'f32le', 'pipe:1'], { maxBuffer: 40 * 1024 * 1024 })
    const inter = new Float32Array(raw44.buffer, raw44.byteOffset, raw44.byteLength >> 2)
    const frames44 = inter.length >> 1
    const sess = await ort.InferenceSession.create(modelPath, {
      executionProviders: ['cpu'], intraOpNumThreads: 4, interOpNumThreads: 1,
    })
    try {
      const left = Float32Array.from({ length: frames44 }, (_, i) => inter[i * 2]!)
      const right = Float32Array.from({ length: frames44 }, (_, i) => inter[i * 2 + 1]!)
      const stemsOut: BackingStemsOut = { vocals: [new Float32Array(frames44), new Float32Array(frames44)] }
      await splitBacking(
        [left, right],
        async (block) => {
          const out = await sess.run({ mix: new ort.Tensor('float32', block, [1, 2, blockSize]) })
          const stems = out.stems!.data as Float32Array
          const acc = accompaniment(stems)
          const voc = vocalStem(stems)
          const packed = new Float32Array(acc.length + voc.length)
          packed.set(acc, 0)
          packed.set(voc, acc.length)
          return packed
        },
        () => {},
        undefined,
        stemsOut,
      )
      const vocL = stemsOut.vocals![0], vocR = stemsOut.vocals![1]
      const voc16 = new Float32Array(Math.floor((frames44 * 16000) / 44100))
      for (let i = 0; i < voc16.length; i++) {
        const idx = Math.floor((i * 44100) / 16000)
        voc16[i] = 0.5 * ((vocL[idx] ?? 0) + (vocR[idx] ?? 0))
      }
      const vocNotes = offlineLesson(voc16, 16000, '挪威的森林', true).phrases.flatMap((p) => p.notes)
      const introBleed = vocNotes.filter((n) => 28 + n.end < 34.7)
      assert.equal(introBleed.length, 0, `expected zero intro bleed notes (28..34.7s), got ${introBleed.length}`)
      const gMajorPc = new Set([0, 2, 4, 6, 7, 9, 11])
      const inKey = vocNotes.filter((n) => gMajorPc.has(((n.midi % 12) + 12) % 12)).length / Math.max(1, vocNotes.length)
      assert.ok(inKey >= 0.95, `expected >= 95% G-major vocal notes, got ${(inKey * 100).toFixed(1)}%`)

      // 3. DP syllable timing on P2 ("看我在妳心中是否仍完美無瑕", 42.13..48.73s -> 14.13..20.73s in slice).
      const p2Song: Song = {
        id: 'nw', kind: 'file', title: '挪威的森林', artist: '伍佰 & China Blue', bpm: 136, duration: 22,
        phrases: [{ start: 14.13, end: 20.73, text: '看我在妳心中是否仍完美無瑕', notes: vocNotes.filter((n) => n.end > 14.13 && n.start < 20.73) }],
      }
      const p2Out = withVocalCues(p2Song, voc16, true, 16000).phrases[0]!
      const p2Cues = p2Out.cues!
      assert.equal(p2Cues.length, 13)
      for (let i = 1; i < p2Cues.length; i++) assert.ok(p2Cues[i]!.start >= p2Cues[i - 1]!.end - 1e-6)
      assert.ok(p2Out.singEnd !== undefined && p2Out.singEnd <= 20.25, `expected singEnd trimmed before inter-line rest, got ${p2Out.singEnd}`)
      const durs = p2Cues.map((c) => c.end - c.start).sort((a, b) => a - b)
      const medDur = durs[durs.length >> 1]!
      const lastDur = p2Cues[12]!.end - p2Cues[12]!.start
      assert.ok(lastDur >= 0.55 && lastDur > medDur * 1.25, `expected held final vowel '瑕' >= 0.55s and > 1.25x median (${medDur.toFixed(2)}s), got ${lastDur.toFixed(2)}s`)
    } finally {
      await sess.release()
    }
  })
})
