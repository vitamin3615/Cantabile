import assert from 'node:assert/strict'
import test from 'node:test'
import { makeEcho, measureHold } from '../src/calibration'

const SR = 16000
const HOLD_SEC = 3.5

/** Synthesize mono 16kHz PCM from `midiAt(t)` (null for silence) at amplitude `amp` over `sec` seconds. */
function synth(midiAt: (t: number) => number | null, amp = 0.4, sec = HOLD_SEC): Float32Array {
  const pcm = new Float32Array(Math.round(sec * SR))
  let phase = 0
  for (let i = 0; i < pcm.length; i++) {
    const m = midiAt(i / SR)
    if (m === null) continue
    phase += (2 * Math.PI * 440 * 2 ** ((m - 69) / 12)) / SR
    pcm[i] = Math.max(-1, Math.min(1, amp * Math.sin(phase)))
  }
  return pcm
}

/** Generate deterministic white noise of `sec` seconds at amplitude `amp`. */
function noise(amp = 0.3, sec = HOLD_SEC): Float32Array {
  const pcm = new Float32Array(Math.round(sec * SR))
  let state = 123456789
  for (let i = 0; i < pcm.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    pcm[i] = ((state / 0xffffffff) * 2 - 1) * amp
  }
  return pcm
}

test('measureHold detects steady notes, late starts, and brief octave glitches', () => {
  const steady = measureHold(synth(() => 57))
  assert.equal(steady.midi, 57)
  assert.ok(steady.spread < 15)
  const late = measureHold(synth((t) =>
    t < 1.3 || t > 3.3 ? null : (t > 2.0 && t < 2.06) || (t > 2.7 && t < 2.76) ? 67 : 55
  ))
  assert.equal(late.midi, 55)
  assert.ok(late.spread < 20)
})

test('measureHold tolerates vocal vibrato around the target pitch', () => {
  const res = measureHold(synth((t) => 60 + 0.5 * Math.sin(2 * Math.PI * 5 * t)))
  assert.equal(res.midi, 60)
  assert.ok(res.spread > 5 && res.spread < 80)
})

test('measureHold accepts low sustained notes and reports low input volume specifically', () => {
  assert.equal(measureHold(synth(() => 36)).midi,36)
  assert.equal(measureHold(synth(() => 86)).midi,86)
  assert.throws(() => measureHold(synth(() => 56,.005)),/closer to the mic/i)
})

test('measureHold rejects silence, noise, and clipping', () => {
  assert.throws(() => measureHold(new Float32Array(SR * HOLD_SEC)))
  assert.throws(() => measureHold(noise()))
  assert.throws(() => measureHold(synth(() => 60, 3)))
})

test('measureHold rejects fragmentary and drifting inputs', () => {
  assert.throws(() => measureHold(synth((t) => (t % 0.75 < 0.25 ? 60 : null))))
  assert.throws(() => measureHold(synth((t) => 58 + (5 * t) / HOLD_SEC)))
})

test('makeEcho builds a timed 5-note exercise within normal and narrow bounds', () => {
  const song = makeEcho(55, 60, 65)
  assert.equal(song.id, 'echo')
  assert.equal(song.kind, 'demo')
  assert.ok(song.duration >= 4 && song.duration <= 5)
  assert.equal(song.phrases.length, 1)
  const phrase = song.phrases[0]
  assert.ok(phrase)
  assert.equal(phrase.start, 0)
  assert.equal(phrase.end, song.duration)
  assert.equal(phrase.text.trim().split(/\s+/).length, 5)
  assert.equal(phrase.notes.length, 5)
  assert.equal(phrase.notes[0]?.start, 0)
  const beat = 60 / song.bpm
  phrase.notes.forEach((n, i) => {
    assert.ok(n.end > n.start && n.midi >= 55 && n.midi <= 65)
    const prev = i > 0 ? phrase.notes[i - 1] : undefined
    if (prev) {
      assert.ok(Math.abs(n.start - prev.start - beat) < 1e-6)
      assert.ok(n.start > prev.end && Math.abs(n.midi - prev.midi) <= 2)
    }
  })
  for (const [lo, mid, hi] of [[59, 60, 61], [60, 60, 61], [60, 60, 60]] as const) {
    const notes = makeEcho(lo, mid, hi).phrases[0]?.notes ?? []
    assert.ok(notes.length === 5 && notes.every((n) => n.midi >= lo && n.midi <= hi))
  }
})
