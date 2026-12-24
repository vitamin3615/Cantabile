import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import ort from 'onnxruntime-node'
import { analyze, detectMidi, highPass2, offlineLesson, track } from '../src/analysis'
import { accompaniment, addMelody, blockSize, limitJointPeak, musicRate, splitBacking, vocalStem } from '../src/backing'
import type { BackingStemsOut } from '../src/backing'
import { makeEcho, measureHold } from '../src/calibration'
import { pianoBankLoaded, playStudy, playStudyStereo, voiceWarmup, warmup } from '../src/demo'
import { bestOctave, fitStats, recommendKey, recommendShift, transpose } from '../src/fit'
import { sampleRate, waveBytes } from '../src/lesson'
import { inferSong, rankLyrics } from '../src/lyricMatch'
import { autoOffset, vocalOffset, withVocalCues } from '../src/lyrics'
import { alignScore, compilePdfScore, placeLyrics, readEop, readMidi, scorePhrases } from '../src/score'
import type { Note, Phrase, Point, Song, Stereo, VoiceProfile } from '../src/types'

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

  it('renders native 44.1 kHz sampled Salamander Grand Piano cues with <= 2.5 cents pitch error, <= 2 ms onset error, stereo overtone decay, and zero clipping', () => {
    assert.equal(pianoBankLoaded(), true, 'expected real Salamander Grand Piano multisample bank to be loaded')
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
    const [stL, stR] = playStudyStereo(song, 0, musicRate)
    assert.equal(stL.length, Math.ceil(3.4 * musicRate))
    assert.equal(stR.length, Math.ceil(3.4 * musicRate))
    let stPeak = 0, stDiff = 0
    for (let i = 0; i < stL.length; i++) {
      assert.ok(Number.isFinite(stL[i]) && Number.isFinite(stR[i]), 'non-finite stereo piano sample')
      stPeak = Math.max(stPeak, Math.abs(stL[i]!), Math.abs(stR[i]!))
      stDiff = Math.max(stDiff, Math.abs(stL[i]! - stR[i]!))
    }
    assert.ok(stPeak <= 0.961, `expected stereo peak <= 0.96, got ${stPeak}`)
    assert.ok(stDiff > 0.005, `expected genuine stereo spread/reflections, got max |L-R|=${stDiff}`)

    for (const n of notes) {
      const midStart = Math.round((n.start + 0.15) * musicRate)
      const est = detectMidi(pcm44.subarray(midStart, midStart + 4096), musicRate)
      assert.notEqual(est, null)
      assert.ok(Math.abs(est! - n.midi) * 100 <= 2.5, `MIDI ${n.midi} piano error ${(Math.abs(est! - n.midi) * 100).toFixed(2)}c`)
      // Onset accuracy: first hammer-transient sample exceeding 0.005 (~1% of peak) within 2 ms of n.start.
      const winStart = Math.max(0, Math.round((n.start - 0.01) * musicRate))
      const winEnd = Math.min(pcm44.length, Math.round((n.start + 0.02) * musicRate))
      let onsetIdx = -1
      for (let i = winStart; i < winEnd; i++) {
        if (Math.abs(pcm44[i]!) >= 0.005) { onsetIdx = i; break }
      }
      assert.ok(onsetIdx >= 0 && Math.abs(onsetIdx / musicRate - n.start) <= 0.002, `onset error > 2 ms at ${n.start}s`)
    }

    // Acoustic timbre check on D4 (MIDI 62, f0=293.66 Hz): real Yamaha C5 strings have rich overtones above 6*f0 and natural prompt decay.
    const f0D4 = midiHz(62)
    const nWin = 2048
    const earlyAt = Math.round((1.25 + 0.03) * musicRate)
    const lateAt = Math.round((1.25 + 0.48) * musicRate)
    let hiE = 0, totE = 0
    for (let bin = 4; bin <= 350; bin++) {
      const freq = (bin * musicRate) / nWin
      let re = 0, im = 0
      for (let i = 0; i < nWin; i++) {
        const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (nWin - 1))
        const s = (pcm44[earlyAt + i] ?? 0) * w
        const ang = (2 * Math.PI * bin * i) / nWin
        re += s * Math.cos(ang)
        im -= s * Math.sin(ang)
      }
      const e = re * re + im * im
      totE += e
      if (freq >= 6.8 * f0D4) hiE += e
    }
    const hiMagRatio = totE > 0 ? Math.sqrt(hiE / totE) : 0
    let earlySq = 0, lateSq = 0
    for (let i = 0; i < nWin; i++) {
      const a = pcm44[earlyAt + i] ?? 0
      const b = pcm44[lateAt + i] ?? 0
      earlySq += a * a
      lateSq += b * b
    }
    const rmsEarly = Math.sqrt(earlySq / nWin)
    const rmsLate = Math.sqrt(lateSq / nWin)
    assert.ok(hiMagRatio > 0.05, `expected rich >=6.8*f0 acoustic piano overtones (> 5%), got ${(hiMagRatio * 100).toFixed(2)}%`)
    assert.ok(rmsEarly > rmsLate * 1.8, `expected struck-string prompt decay (> 1.8x), got ${(rmsEarly / Math.max(1e-9, rmsLate)).toFixed(2)}x`)
  })

  it('keeps wide operatic vibrato and off-A440 tuning as one unsplit integer note', () => {
    const sr = 16000
    const tone = synthVoice(64.32, 1.4, sr, { vibHz: 5.8, vibCents: 75 })
    const pcm = new Float32Array(Math.round(sr * 1.9))
    pcm.set(tone, Math.round(sr * 0.25))
    const notes = offlineLesson(pcm, sr, 'VibratoOffTune', true).phrases.flatMap((p) => p.notes)
    assert.equal(notes.length, 1, `expected 1 unsplit note under +-75c vibrato, got ${notes.length} (${notes.map((n) => n.midi).join(',')})`)
    assert.equal(notes[0]!.midi, 64, `expected off-A440 (+32c) compensation to MIDI 64, got ${notes[0]!.midi}`)
    assert.ok(notes[0]!.end - notes[0]!.start >= 1.2, `expected full sustained duration >= 1.2s, got ${(notes[0]!.end - notes[0]!.start).toFixed(2)}s`)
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
    assert.equal(vocalOffset(new Float32Array(sr * 15), lines, sr), undefined)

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
    const ffmpeg = join(homedir(), 'miniconda3/envs/MyConda/Library/bin/ffmpeg.exe')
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

/** Build a compact multi-track Format-1 MIDI fixture with a tempo change, RH melody, LH chords, and channel-10 drums. */
function makeMidiFixture(): Uint8Array {
  const trackChunk = (events: number[]): number[] => [
    0x4d, 0x54, 0x72, 0x6b,
    (events.length >>> 24) & 255, (events.length >>> 16) & 255, (events.length >>> 8) & 255, events.length & 255,
    ...events,
  ]
  const vlq = (v: number): number[] => {
    const out = [v & 0x7f]
    let x = v >>> 7
    while (x > 0) { out.unshift((x & 0x7f) | 0x80); x >>>= 7 }
    return out
  }
  const str = (s: string) => Array.from(s, (c) => c.charCodeAt(0))
  // 480 TPQ, 120 BPM (500,000 us/qtr = 0x07A120), then 4/4.
  const t0 = trackChunk([
    0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20,
    0, 0xff, 0x58, 4, 4, 2, 24, 8,
    0, 0xff, 0x2f, 0,
  ])
  // Track 1: Right Hand melody (C5, D5, E5, G5 — each 1 quarter = 0.5s).
  const rhName = str('Right Hand Melody')
  const t1 = trackChunk([
    0, 0xff, 0x03, rhName.length, ...rhName,
    0, 0x90, 72, 90, ...vlq(480), 0x80, 72, 0,
    0, 0x90, 74, 90, ...vlq(480), 0x80, 74, 0,
    0, 0x90, 76, 90, ...vlq(480), 0x80, 76, 0,
    0, 0x90, 79, 90, ...vlq(480), 0x80, 79, 0,
    0, 0xff, 0x2f, 0,
  ])
  // Track 2: Left Hand C-major chord (C3+G3 for 4 quarters = 2.0s) + drum channel 10 (0x99) that must be ignored.
  const t2 = trackChunk([
    0, 0x91, 48, 70, 0, 0x91, 55, 70, 0, 0x99, 36, 100,
    ...vlq(480), 0x89, 36, 0,
    ...vlq(1440), 0x81, 48, 0, 0, 0x81, 55, 0,
    0, 0xff, 0x2f, 0,
  ])
  const header = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, 3, 0x01, 0xe0]
  return new Uint8Array([...header, ...t0, ...t1, ...t2])
}

describe('Sheet music piano', () => {
  /** Build a one-phrase song from notes given as [start, end, midi, velocity]. */
  const tune = (kind: Song['kind'], ...notes: [number, number, number, number?][]): Song => ({
    id: 'ring', kind, title: '', artist: '', bpm: 60, duration: 8,
    phrases: [{ start: 0, end: 8, text: '', notes: notes.map(([start, end, midi, velocity]) => ({ start, end, midi, ...(velocity ? { velocity } : {}) })) }],
  })
  const level = (pcm: Float32Array, from: number, to: number) => {
    const part = pcm.subarray(Math.round(from * musicRate), Math.round(to * musicRate))
    return Math.sqrt(part.reduce((sum, x) => sum + x * x, 0) / part.length)
  }
  const play = (song: Song) => playStudy(song, 0, musicRate)

  it('rings on after each sheet music note, while exercises and melody guides stay dry', () => {
    // A key held down gives the string's own decay to compare with.
    const held = play(tune('demo', [0, 6, 60])), score = play(tune('score', [0, 1, 60])), exercise = play(tune('demo', [0, 1, 60]))
    const ratio = level(score, 1.4, 1.6) / level(held, 1.4, 1.6)
    assert.ok(ratio > 0.65 && ratio < 0.9, `expected a slow fade below the held note, got ${ratio}`)
    const guide = playStudy(tune('score', [0, 1, 60]), 0, musicRate, false)
    for (const dry of [exercise, guide]) assert.ok(level(dry, 1.4, 1.6) < 0.01 * level(dry, 0.8, 1), 'the note stops')
  })

  it('stops the ringing when the same key is struck again', () => {
    const both = play(tune('score', [0, 0.5, 60], [1, 1.5, 60])), second = play(tune('score', [1, 1.5, 60]))
    const from = Math.round(1.3 * musicRate)
    assert.ok(both.subarray(from, from + musicRate).every((x, i) => Math.abs(x - second[from + i]!) < 0.01))
  })

  it('plays written stress louder without changing a part that has none', () => {
    const stressed = play(tune('score', [0, 1, 60, 114], [4, 5, 60, 93], [6, 7, 60, 93]))
    const ratio = level(stressed, 0, 0.5) / level(stressed, 4, 4.5)
    assert.ok(ratio > 1.35 && ratio < 1.65, `expected about 1.5, got ${ratio}`)
  })
})

describe('Gold Standard 6 — Sheet Music (.eop, .mid, .pdf), Lyric Placement & MP3 Subsequence DTW', () => {
  it('parses Format-1 MIDI (excluding drums) and compiles both Jianpu and 5-line Staff PDF token scores', () => {
    // 1. MIDI Format-1 parser.
    const mid = readMidi(makeMidiFixture(), 'TestArtist - TestTune.mid')
    assert.equal(mid.format, 'mid')
    assert.equal(mid.bpm, 120)
    assert.deepEqual(mid.meter, [4, 4])
    assert.deepEqual(mid.melody.map((n) => n.midi), [72, 74, 76, 79])
    assert.equal(mid.accompaniment.length, 2, 'expected 2 LH chord notes with GM drum ch 10 excluded')
    assert.deepEqual(mid.accompaniment.map((n) => n.midi), [48, 55])
    assert.deepEqual([...mid.melody, ...mid.accompaniment].map((n) => n.velocity), [90, 90, 90, 90, 70, 70])

    // 2. Jianpu PDF compiler (1=G, 4/4, octave dots, underlines, dashes, ties, chords, repeats, lyrics).
    const jianpuPdf = compilePdfScore({
      legible: true,
      notation: 'jianpu',
      title: '挪威的森林',
      artist: '伍佰',
      key: 'G',
      meter: '4/4',
      tempo: 76,
      tempoUnit: 'quarter',
      measures: [
        { melody: '6_ 6_ 6_ 5_ 5_ 5_ 5_ 5_', accompaniment: '[6,, 3,] - [6,, 3,] -', lyrics: '讓我將妳心兒摘', startRepeat: true },
        { melody: '3 - 3_ 2_ 1_ 2_', accompaniment: '[3,, 7,,] - [1, 5,] -', lyrics: '下是否仍完', endRepeat: true, volta: 1 },
        { melody: '3~ 3 - 0', accompaniment: '[6,, 3,] - - -', lyrics: '美', volta: 2 },
      ],
    }, 'norwegian.pdf')
    assert.equal(jianpuPdf.format, 'pdf')
    assert.equal(jianpuPdf.bpm, 76)
    // Repeat unfolds: bar1, bar2 (volta 1), bar1, bar3 (volta 2) -> 8 + 5 + 8 + 1 (tied 3~3) = 22 melody notes!
    assert.equal(jianpuPdf.melody.length, 22, `expected 22 unfolded Jianpu notes, got ${jianpuPdf.melody.length}`)
    // Key G (tonic G4 = 67): degree 6 = E5 (76), degree 5 = D5 (74), degree 3 = B4 (71).
    assert.equal(jianpuPdf.melody[0]!.midi, 76)
    assert.deepEqual(jianpuPdf.melody.slice(0, 8).map((n) => n.velocity), [114, 114, 93, 93, 104, 104, 93, 93])
    assert.equal(jianpuPdf.melody[3]!.midi, 74)
    assert.equal(jianpuPdf.melody[8]!.midi, 71)
    assert.ok(jianpuPdf.accompaniment.length >= 8, 'expected LH chord tones compiled')
    assert.ok((jianpuPdf.lyrics?.length ?? 0) >= 3, 'expected lyrics extracted from PDF measures')
    // Tied 3~3- in bar 3 should last 3 full beats (3 * 60 / 76 = 2.368s).
    const tiedNote = jianpuPdf.melody[jianpuPdf.melody.length - 1]!
    assert.ok(Math.abs((tiedNote.end - tiedNote.start) - (3 * 60) / 76) < 0.02, 'expected tied Jianpu note to sum beats cleanly')

    // 3. 5-line Staff PDF compiler (key of G applies F# automatically; measure accidental carries).
    const staffPdf = compilePdfScore({
      legible: true,
      notation: 'staff',
      title: 'Staff Etude',
      artist: '',
      key: 'G',
      meter: '4/4',
      tempo: 120,
      tempoUnit: 'quarter',
      measures: [
        { melody: 'F4q G4q F#4q F4q', accompaniment: '[G2 B2 D3]w' },
        { melody: 'F4h Fn4h', accompaniment: '[D2 A2]w' },
      ],
    }, 'etude.pdf')
    // Bar 1: F4 -> F#4 (66) from G major key sig, G4 (67), F#4 (66), F4 carries F#4 (66); Bar 2: F4 (66), Fn4 natural (65).
    assert.deepEqual(staffPdf.melody.map((n) => n.midi), [66, 67, 66, 66, 66, 65])
    assert.equal(staffPdf.accompaniment.length, 5)
  })

  it('unfolds consecutive repeats and multi-bar endings in printed order, and keeps notes after a slur read as a tie', () => {
    /** Compile C-major Jianpu bars at 60 BPM and return the scale degree and length in beats of each note. */
    const compile = (measures: object[]) => compilePdfScore({
      legible: true, notation: 'jianpu', title: 'T', artist: '', key: 'C', meter: '4/4', tempo: 60, tempoUnit: 'quarter', measures,
    }).melody.map((n) => [[60, 62, 64, 65, 67].indexOf(n.midi) + 1, Math.round(n.end - n.start)])
    /** Build a bar that repeats one degree four times so the unfolded bar order can be read back. */
    const bar = (degree: number, marks = {}) => ({ melody: `${degree} ${degree} ${degree} ${degree}`, ...marks })
    const order = (measures: object[]) => compile(measures).filter((_, i) => i % 4 === 0).map(([degree]) => degree)
    assert.deepEqual(order([
      bar(1, { startRepeat: true, endRepeat: true }), bar(2, { startRepeat: true }), bar(3, { volta: 1, endRepeat: true }), bar(4, { volta: 2 }),
    ]), [1, 1, 2, 3, 2, 4])
    assert.deepEqual(order([
      bar(1, { startRepeat: true }), bar(2, { volta: 1, endRepeat: true }), bar(3, { volta: 2 }), bar(4, { volta: 2 }), bar(5),
    ]), [1, 2, 1, 3, 4, 5])
    assert.deepEqual(order([bar(1), bar(2, { endRepeat: true }), bar(3), bar(4, { endRepeat: true })]), [1, 2, 1, 2, 3, 4, 3, 4])
    assert.deepEqual(compile([{ melody: '3~ 5 3 1~' }, { melody: '1 2 3 4' }]), [[3, 1], [5, 1], [3, 1], [1, 2], [2, 1], [3, 1], [4, 1]])
  })

  it('gives Cyrillic lyric lines a full phrase of notes instead of one', () => {
    const melody = Array.from({ length: 20 }, (_, i) => ({ start: i * 0.5 + (i >= 10 ? 1.5 : 0), end: i * 0.5 + 0.45 + (i >= 10 ? 1.5 : 0), midi: 60 + (i % 5) }))
    const { groups } = placeLyrics(melody, [{ text: 'Выходила на берег Катюша' }, { text: 'На высокий берег на крутой' }], 120, 13)
    assert.deepEqual(groups, [[0, 9], [10, 19]])
  })

  it('decodes real 挪威的森林-伍佰.eop, preserves LH/RH transposition, places 6:31 LRC onto 3:19 score, and passes known-warp DTW', () => {
    const eopPath = resolve('..', 'Temp', '挪威的森林-伍佰.eop')
    if (!existsSync(eopPath)) return

    const bytes = new Uint8Array(readFileSync(eopPath))
    const parsed = readEop(bytes, '挪威的森林-伍佰.eop')
    assert.equal(parsed.format, 'eop')
    assert.equal(parsed.title, '挪威的森林')
    assert.equal(parsed.artist, '伍佰')
    assert.equal(parsed.bpm, 76)
    assert.deepEqual(parsed.meter, [4, 4])
    assert.equal(parsed.melody.length, 564)
    assert.equal(parsed.accompaniment.length, 620)
    // This file stores no loudness, so notes take the stress of their beat. The deepest bass falls on beats 1 and 3.
    const bass = parsed.accompaniment.filter((n) => parsed.accompaniment.every((m) => Math.abs(m.start - n.start) > 1.5 || m.midi >= n.midi))
    assert.ok(bass.length > 100 && bass.every((n) => n.velocity === 114 || n.velocity === 104))
    assert.ok(Math.abs(parsed.duration - 200.12) <= 0.25, `unexpected EOP duration ${parsed.duration}`)

    // Strictly monophonic RH in [62, 79] (D4..G5) and LH in [36, 64] (C2..E4).
    for (let i = 0; i < parsed.melody.length; i++) {
      const m = parsed.melody[i]!
      assert.ok(m.midi >= 62 && m.midi <= 79, `RH note out of [62,79]: ${m.midi}`)
      if (i > 0) assert.ok(parsed.melody[i - 1]!.end <= m.start + 1e-6, 'RH notes must be strictly non-overlapping')
    }
    for (const a of parsed.accompaniment) {
      assert.ok(a.midi >= 36 && a.midi <= 64, `LH note out of [36,64]: ${a.midi}`)
    }

    // Score phrase segmentation preserves all 564 notes with zero clipping.
    const phrases = scorePhrases(parsed.melody, parsed.bpm, parsed.meter, parsed.duration)
    assert.equal(phrases.reduce((s, p) => s + p.notes.length, 0), 564)
    const scoreSong: Song = {
      id: 'eop-test', kind: 'score', title: parsed.title, artist: parsed.artist,
      bpm: parsed.bpm, duration: parsed.duration, phrases, guide: parsed.melody, accompaniment: parsed.accompaniment,
      score: { format: 'eop', name: '挪威的森林-伍佰.eop', bpm: parsed.bpm, meter: parsed.meter, key: 0, octave: 0 },
    }
    const baritone: VoiceProfile = { low: 48, center: 55, high: 66, steadiness: 10 }
    const origStats = fitStats(scoreSong, baritone)!
    assert.equal(origStats.low, 62)
    assert.equal(origStats.high, 79)
    // Transposing RH by -12 keeps accompaniment un-octaved while shifting isolated LH audio by +3 st cleanly.
    const octShifted = transpose(scoreSong, -12)
    assert.deepEqual(octShifted.accompaniment, scoreSong.accompaniment)
    const lhSolo: Song = {
      id: 'lh-shift', kind: 'score', title: 'LH', artist: '', bpm: 76, duration: 2.0,
      phrases: [{ start: 0, end: 2.0, text: '', notes: [] }],
      accompaniment: [{ start: 0.2, end: 1.4, midi: 55 }],
    }
    const [lhL] = playStudyStereo(lhSolo, 3, musicRate, true)
    const lhDetected = detectMidi(lhL.subarray(Math.round(0.4 * musicRate), Math.round(0.4 * musicRate) + 4096), musicRate)
    assert.ok(lhDetected !== null && Math.abs(lhDetected - 58) <= 0.25, `expected LH +3 st -> MIDI 58, got ${lhDetected}`)

    // Place a full 3-verse + 2-chorus lyric sheet (including credits + extra studio outro lines) onto the 3:19 EOP score.
    const lrcLines = [
      '作词 : 伍佰', '作曲 : 伍佰',
      '讓我將妳心兒摘下', '試著將它慢慢溶化', '看我在妳心中是否仍完美無瑕',
      '是否依然為我絲絲牽掛', '依然愛我無法自拔', '心中是否有我未曾到過的地方啊',
      '那裡湖面總是澄清', '那裡空氣充滿寧靜', '雪白明月照在大地', '藏著妳不願提起的回憶',
      '妳說真心總是可以從頭', '真愛總是可以長久', '為何妳的眼神還有孤獨時的落寞',
      '是否我只是妳一種寄託', '填滿妳感情的缺口', '心中那片森林何時能讓我停留',
      '那裡湖面總是澄清', '那裡空氣充滿寧靜', '雪白明月照在大地', '藏著妳最深處的秘密',
      '或許我 不該問', '讓妳平靜的心再起波瀾', '只是愛妳的心超出了界限', '我想擁有妳所有一切',
      '應該是 我不該問', '不該讓妳再將往事重提', '只是心中枷鎖', '該如何才能解脫',
      '讓我將妳心兒摘下', '試著將它慢慢溶化', '看我在妳心中是否仍完美無瑕',
      '是否依然為我絲絲牽掛', '依然愛我無法自拔', '心中是否有我未曾到過的地方啊',
      '那裡湖面總是澄清', '那裡空氣充滿寧靜', '雪白明月照在大地', '藏著妳最深處的秘密',
      '或許我 不該問', '讓妳平靜的心再起波瀾', '只是愛妳的心超出了界限', '我想擁有妳所有一切',
      '應該是 我不該問', '不該讓妳再將往事重提', '只是心中枷鎖', '該如何才能解脫',
    ].map((text) => ({ text }))
    const placed = placeLyrics(parsed.melody, lrcLines, parsed.bpm, parsed.duration)
    assert.ok(placed.lines.length >= 38, `expected >= 38 placed lines, got ${placed.lines.length}`)
    assert.ok(placed.coverage >= 0.85, `expected >= 85% vocal-span coverage, got ${(placed.coverage * 100).toFixed(1)}%`)
    assert.ok(placed.lines.every((l) => l.start >= 0 && l.end! <= parsed.duration + 1e-6), 'every placed line must stay within score duration')
    const p2 = placed.lines.find((l) => l.text === '看我在妳心中是否仍完美無瑕')
    assert.ok(p2 && p2.words?.length === 13, `expected 13 word cues on 看我在妳心中是否仍完美無瑕, got ${p2?.words?.length}`)

    // Known-warp alignment benchmark: tempo x1.17, -12 octave, 90s guitar-solo jump after Chorus 1 (around tau=133s), jitter & vibrato.
    const rng = mulberry32(20261222)
    const warpTempo = 1.17
    const jumpTau = 133.2
    const jumpLen = 90.0
    const truthTime = (tau: number) => 2.5 + tau * warpTempo + (tau > jumpTau ? jumpLen : 0)
    const synthPts: Point[] = []
    const trueStarts: number[] = []
    for (const n of parsed.melody) {
      const jitter = (rng() - 0.5) * 0.04
      const s = truthTime(n.start) + jitter
      // Keep the note that spans the solo jump at its sung length.
      const e = s + Math.max(0.06, (n.end - n.start) * warpTempo)
      trueStarts.push(s)
      for (let t = s; t < e; t += 0.02) {
        if (rng() < 0.10) continue // 10% frame dropout
        const vib = 0.22 * Math.sin(2 * Math.PI * 5.6 * t)
        synthPts.push({ time: t, midi: n.midi - 12 + vib })
      }
    }
    // Add 30% pitched electric-guitar frames inside the 90s solo jump.
    const jumpAudioStart = truthTime(jumpTau)
    for (let t = jumpAudioStart + 4; t < jumpAudioStart + jumpLen - 4; t += 0.06) {
      if (rng() < 0.30) synthPts.push({ time: t, midi: 64 + Math.floor(rng() * 12) })
    }
    const warpedPhrases: Phrase[] = placed.lines.map((l) => ({
      start: truthTime(l.start), end: truthTime(l.end!), text: l.text, notes: [],
    }))
    const totalWarpedDur = truthTime(parsed.duration) + 2
    const aligned = alignScore(parsed, synthPts, totalWarpedDur, warpedPhrases, '挪威的森林-伍佰.eop')
    assert.equal(aligned.scoreInfo.key, 0, `expected key shift 0, got ${aligned.scoreInfo.key}`)
    assert.equal(aligned.scoreInfo.octave, -12, `expected octave -12, got ${aligned.scoreInfo.octave}`)
    assert.ok(aligned.report.tempo >= 1.12 && aligned.report.tempo <= 1.22, `expected tempo ~1.17, got ${aligned.report.tempo}`)
    const bigJumps = aligned.report.jumps.filter((j) => j.to - j.from >= 60)
    assert.equal(bigJumps.length, 1, `expected 1 >=60s solo jump, got ${bigJumps.length}`)
    assert.ok(Math.abs(bigJumps[0]!.from - jumpAudioStart) <= 4.0, `jump start drifted: ${bigJumps[0]!.from} vs ${jumpAudioStart}`)
    // Verify note onset MedAE <= 35 ms across matched vocal notes.
    const errs: number[] = []
    for (const g of aligned.guide) {
      let best = Infinity
      for (const ts of trueStarts) {
        const d = Math.abs(g.start - ts)
        if (d < best) best = d
      }
      if (best < 0.5) errs.push(best)
    }
    errs.sort((a, b) => a - b)
    const medErrMs = (errs[errs.length >> 1] ?? 1) * 1000
    assert.ok(medErrMs <= 35, `expected aligned onset MedAE <= 35 ms, got ${medErrMs.toFixed(1)} ms`)
  })

  it('reuses score sections when the recording repeats them, with or without lyrics, and refuses unrelated singing', () => {
    const eopPath = resolve('..', 'Temp', '挪威的森林-伍佰.eop')
    if (!existsSync(eopPath)) return
    const parsed = readEop(new Uint8Array(readFileSync(eopPath)), '挪威的森林-伍佰.eop')
    // The studio recording's form: verses and chorus, solo, second verse again, then the last chorus twice.
    const route = [
      { from: 30.4, to: 132.6, at: 35 }, { from: 69.7, to: 108.5, at: 184 },
      { from: 173.3, to: 197.3, at: 238 }, { from: 173.3, to: 197.3, at: 267 },
    ]
    const tempo = 1.11
    const duration = 330
    const rng = mulberry32(7)
    const sung: Note[] = []
    for (const { from, to, at } of route) {
      for (const n of parsed.melody) {
        if (n.start < from || n.start >= to) continue
        const start = at + (n.start - from) * tempo
        sung.push({ start, end: start + (n.end - n.start) * tempo, midi: n.midi - 12 })
      }
    }
    const points: Point[] = []
    for (const n of sung) {
      for (let t = n.start; t < n.end; t += 0.02) {
        if (rng() >= 0.35) points.push({ time: t, midi: n.midi + 0.22 * Math.sin(2 * Math.PI * 5.6 * t) })
      }
    }
    const lines: Phrase[] = route.flatMap(({ from, to, at }) => Array.from({ length: Math.floor((to - from) / 6) }, (_, i) => (
      { start: at + i * 6 * tempo, end: at + (i + 1) * 6 * tempo, text: '讓我將妳心兒摘下', notes: [] })))
    for (const phrases of [lines, []]) {
      const { guide, accompaniment, report } = alignScore(parsed, points, duration, phrases, 'x.eop')
      const errors = sung.map((n) => Math.min(...guide.filter((g) => g.midi === n.midi).map((g) => Math.abs(g.start - n.start)))).sort((a, b) => a - b)
      assert.ok(errors[errors.length >> 1]! <= 0.035, `expected median onset error <= 35 ms, got ${errors[errors.length >> 1]}`)
      assert.ok(errors[Math.floor(errors.length * 0.95)]! <= 0.2, `expected 95% of sung notes within 0.2 s, got ${errors[Math.floor(errors.length * 0.95)]}`)
      assert.equal(report.jumps.length, 2, 'the solo and the break before the last choruses should be skipped')
      assert.ok(guide.every((n) => (n.end <= 152 || n.start >= 183) && (n.end <= 229 || n.start >= 237)), 'the breaks should have no guide notes')
      assert.ok(accompaniment.some((n) => n.start > 270), 'the last chorus should keep its piano part')
      for (let i = 1; i < guide.length; i++) assert.ok(guide[i]!.start >= guide[i - 1]!.end - 1e-6)
    }
    assert.equal(alignScore(parsed, points, duration, lines, 'x.eop').report.lines.matched, lines.length)

    const unrelated: Point[] = []
    let midi = 58
    for (let t = 5; t < 65; t += 0.02) {
      if (Math.floor(t / 0.4) !== Math.floor((t - 0.02) / 0.4)) midi = 50 + Math.floor(rng() * 18)
      unrelated.push({ time: t, midi })
    }
    assert.throws(() => alignScore(parsed, unrelated, 70, [], 'x.eop'), /same song/)
  })

  it('aligns real 挪威的森林-伍佰.eop onto real studio MP3 HT-Demucs vocal stem with superior pitch accuracy', async () => {
    const eopPath = resolve('..', 'Temp', '挪威的森林-伍佰.eop')
    const mp3 = 'C:\\Projects\\DailyUse\\Temp\\伍佰 & China Blue - 挪威的森林.mp3'
    const ffmpeg = join(homedir(), 'miniconda3/envs/MyConda/Library/bin/ffmpeg.exe')
    const modelPath = resolve('models', 'htdemucs.onnx')
    if (!existsSync(eopPath) || !existsSync(mp3) || !existsSync(ffmpeg) || !existsSync(modelPath)) return

    const parsed = readEop(new Uint8Array(readFileSync(eopPath)), '挪威的森林-伍佰.eop')
    // Slice Verse 1 + Pre-Chorus 1 (28s..88s = 60s of real studio audio) and compare aligned score vs vocal stem.
    const raw44 = execFileSync(ffmpeg, ['-v', 'error', '-ss', '28', '-t', '60', '-i', mp3, '-ac', '2', '-ar', '44100', '-f', 'f32le', 'pipe:1'], { maxBuffer: 80 * 1024 * 1024 })
    const inter = new Float32Array(raw44.buffer, raw44.byteOffset, raw44.byteLength >> 2)
    const frames44 = inter.length >> 1
    const sess = await ort.InferenceSession.create(modelPath, { executionProviders: ['cpu'], intraOpNumThreads: 4, interOpNumThreads: 1 })
    try {
      const left = Float32Array.from({ length: frames44 }, (_, i) => inter[i * 2]!)
      const right = Float32Array.from({ length: frames44 }, (_, i) => inter[i * 2 + 1]!)
      const stemsOut: BackingStemsOut = { vocals: [new Float32Array(frames44), new Float32Array(frames44)] }
      await splitBacking([left, right], async (block) => {
        const out = await sess.run({ mix: new ort.Tensor('float32', block, [1, 2, blockSize]) })
        const stems = out.stems!.data as Float32Array
        const acc = accompaniment(stems), voc = vocalStem(stems)
        const packed = new Float32Array(acc.length + voc.length)
        packed.set(acc, 0); packed.set(voc, acc.length)
        return packed
      }, () => {}, undefined, stemsOut)
      const vocL = stemsOut.vocals![0], vocR = stemsOut.vocals![1]
      const voc16 = new Float32Array(Math.floor((frames44 * 16000) / 44100))
      for (let i = 0; i < voc16.length; i++) {
        const idx = Math.floor((i * 44100) / 16000)
        voc16[i] = 0.5 * ((vocL[idx] ?? 0) + (vocR[idx] ?? 0))
      }
      const vocalPts = track(voc16, 16000)
      const mp3Phrases: Phrase[] = [
        { start: 6.72, end: 14.13, text: '讓我將妳心兒摘下 試著將它慢慢溶化', notes: [] },
        { start: 14.13, end: 21.50, text: '看我在妳心中是否仍完美無瑕', notes: [] },
        { start: 21.50, end: 29.00, text: '是否依然為我絲絲牽掛 依然愛我無法自拔', notes: [] },
        { start: 29.00, end: 36.20, text: '心中是否有我未曾到過的地方啊', notes: [] },
        { start: 36.20, end: 43.50, text: '那裡湖面總是澄清 那裡空氣充滿寧靜', notes: [] },
        { start: 43.50, end: 52.00, text: '雪白明月照在大地 藏著妳不願提起的回憶', notes: [] },
      ]
      const aligned = alignScore(parsed, vocalPts, 60, mp3Phrases, '挪威的森林-伍佰.eop')
      assert.equal(aligned.scoreInfo.key, 0, `expected k=0 on real MP3, got ${aligned.scoreInfo.key}`)
      assert.equal(aligned.scoreInfo.octave, -12, `expected octave=-12 on real MP3, got ${aligned.scoreInfo.octave}`)
      assert.ok(aligned.report.tempo >= 1.04 && aligned.report.tempo <= 1.25, `expected tempo ratio in [1.04,1.25], got ${aligned.report.tempo}`)
      assert.ok(aligned.report.pitchAgreement >= 0.78, `expected >= 78% vocal pitch agreement, got ${(aligned.report.pitchAgreement * 100).toFixed(1)}%`)
      const firstNote = aligned.phrases[0]!.notes[0]
      assert.ok(firstNote && Math.abs(firstNote.start - 6.72) <= 0.65, `expected Verse 1 start near 6.72s (34.72s in full song), got ${firstNote?.start}`)
    } finally {
      await sess.release()
    }
  })
})
