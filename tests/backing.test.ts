import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { accompaniment, addMelody, blockSize, splitBacking } from '../src/backing'
import { findActivePhraseIndex, lyricProgress } from '../src/Karaoke'
import type { Phrase } from '../src/types'

describe('backing audio helpers', () => {
  it('sums drums, bass, and other stems while excluding the vocal stem', () => {
    const length = blockSize * 2
    const stems = new Float32Array(length * 4)
    stems.fill(0.1, 0, length)
    stems.fill(0.2, length, length * 2)
    stems.fill(0.3, length * 2, length * 3)
    stems.fill(0.9, length * 3, length * 4)

    const mix = accompaniment(stems)
    assert.equal(mix.length, length)
    assert.ok(Math.abs(mix[0]! - 0.6) < 1e-6)
    assert.ok(Math.abs(mix[length - 1]! - 0.6) < 1e-6)
    assert.throws(() => accompaniment(new Float32Array(16)), /Unexpected separation model output/)
  })

  it('crossfades overlapping stereo blocks, normalizes peaks, reports progress, and rejects silence', async () => {
    const length = blockSize + 60000
    const left = Float32Array.from({ length }, (_, i) => (i < blockSize ? 0.4 : 0.4))
    const right = Float32Array.from({ length }, () => -0.3)
    const progress: number[] = []
    let calls = 0

    const [outL, outR] = await splitBacking(
      [left, right],
      async block => {
        calls++
        assert.equal(block.length, blockSize * 2)
        // Return loud audio in block 1 and softer audio in block 2 to verify overlap crossfade and peak limiting.
        const out = new Float32Array(block.length)
        out.fill(calls === 1 ? 1.5 : 0.5, 0, blockSize)
        out.fill(calls === 1 ? -1.0 : -0.4, blockSize)
        return out
      },
      ratio => progress.push(ratio),
    )

    assert.equal(calls, 2)
    assert.equal(outL.length, length)
    assert.equal(outR.length, length)
    assert.ok(progress.length === 2 && progress[0]! > 0 && progress[0]! < 1 && progress[1] === 1)

    let peak = 0
    for (let i = 0; i < length; i++) peak = Math.max(peak, Math.abs(outL[i]!), Math.abs(outR[i]!))
    assert.ok(Math.abs(peak - 0.98) < 1e-5, `expected peak normalized to 0.98, got ${peak}`)

    const overlapStart = blockSize - blockSize / 4
    const overlapMid = overlapStart + Math.floor(blockSize / 8)
    assert.ok(outL[overlapStart + 100]! > outL[overlapMid]!)
    assert.ok(outL[overlapMid]! > outL[blockSize + 100]!)

    await assert.rejects(
      () => splitBacking([new Float32Array(1000), new Float32Array(1000)], async () => new Float32Array(blockSize * 2), () => {}),
      /No clear backing was found/,
    )
    await assert.rejects(
      () => splitBacking([new Float32Array(100), new Float32Array(90)], async b => b, () => {}),
      /no usable stereo audio/,
    )
  })

  it('mixes the optional piano melody into both stereo channels', () => {
    const [l, r] = addMelody([new Float32Array([0.5, -0.5]), new Float32Array([0.2, 0.4])], new Float32Array([0.5, -1.0]))
    assert.ok(Math.abs(l[0]! - (0.5 * 0.74 + 0.5 * 0.36)) < 1e-6)
    assert.ok(Math.abs(r[1]! - (0.4 * 0.74 - 1.0 * 0.36)) < 1e-6)
  })
})

describe('karaoke lyric timing', () => {
  const phrases: Phrase[] = [
    {
      start: 0,
      end: 2,
      text: 'Hello world',
      notes: [
        { start: 0, end: 1, midi: 60 },
        { start: 1, end: 2, midi: 62 },
      ],
      words: [
        { start: 0, end: 0.6, text: 'Hello ' },
        { start: 1.2, end: 2.0, text: 'world' },
      ],
    },
    {
      start: 4,
      end: 6,
      text: 'Second line',
      notes: [],
    },
  ]

  it('cues the next phrase partway through an inter-line rest', () => {
    assert.equal(findActivePhraseIndex(phrases, -1), 0)
    assert.equal(findActivePhraseIndex(phrases, 1.5), 0)
    assert.equal(findActivePhraseIndex(phrases, 2.1), 0)
    assert.equal(findActivePhraseIndex(phrases, 2.4), 1)
    assert.equal(findActivePhraseIndex(phrases, 4.5), 1)
  })

  it('tracks lyric progress using word cues when present and phrase bounds otherwise', () => {
    assert.equal(lyricProgress(phrases[0]!, -0.5), 0)
    assert.ok(Math.abs(lyricProgress(phrases[0]!, 0.3) - 0.25) < 1e-6)
    // Between words [0.6, 1.2], progress pauses at 0.5.
    assert.ok(Math.abs(lyricProgress(phrases[0]!, 0.9) - 0.5) < 1e-6)
    assert.ok(Math.abs(lyricProgress(phrases[0]!, 1.6) - 0.75) < 1e-6)
    assert.equal(lyricProgress(phrases[0]!, 2.2), 1)
    assert.ok(Math.abs(lyricProgress(phrases[1]!, 5.0) - 0.5) < 1e-6)
  })

  it('weights unworded phrases by voiced note duration and caps sweeps across long instrumental breaks', () => {
    const held: Phrase = {
      start: 0,
      end: 10,
      text: 'Hold on tight',
      notes: [
        { start: 0.5, end: 1.0, midi: 60 },
        { start: 2.0, end: 4.5, midi: 64 },
      ],
    }
    // Total voiced duration = 0.5 + 2.5 = 3.0s; before first note is 0, mid-rest pauses at 0.5/3.
    assert.equal(lyricProgress(held, 0.2), 0)
    assert.ok(Math.abs(lyricProgress(held, 1.5) - 0.5 / 3) < 1e-6)
    // Halfway through the 2.5s held note (t = 3.25): (0.5 + 1.25) / 3.0 = 1.75 / 3.0.
    assert.ok(Math.abs(lyricProgress(held, 3.25) - 1.75 / 3) < 1e-6)
    // Finishes at 100% when the last sung note ends (4.5s), not at phrase.end (10s).
    assert.equal(lyricProgress(held, 4.5), 1)

    // Without notes, a 14s phrase with 10 chars at 120 BPM caps active sweep instead of dragging across the break.
    const longGap: Phrase = { start: 0, end: 14, text: 'Hello sky!', notes: [] }
    assert.equal(lyricProgress(longGap, 4.0, 120), 1)
  })
})
