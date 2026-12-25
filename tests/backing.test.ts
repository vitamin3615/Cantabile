import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { accompaniment, addMelody, blockSize, splitBacking } from '../src/backing'
import { findActivePhraseIndex, hasQuickSubdivision, lyricProgress, phraseSubdivisions } from '../src/Karaoke'
import type { Entry } from '../src/lesson'
import { audioOffset, autoOffset, mapLines, markRests, retime, syncLyrics, vocalOffset, withVocalCues } from '../src/lyrics'
import { perform } from '../src/grand'
import type { Phrase, Song } from '../src/types'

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

  it('mixes a guide piano track cleanly into stereo accompaniment without mutating inputs', () => {
    const left = new Float32Array([0.5, -0.5, 0.2])
    const right = new Float32Array([0.4, 0.2, -0.3])
    const melody = new Float32Array([0.5, 0.25])
    const [mixL, mixR] = addMelody([left, right], melody)
    assert.ok(Math.abs(mixL[0]! - (0.5 * 0.74 + 0.5 * 0.36)) < 1e-6)
    assert.ok(Math.abs(mixR[1]! - (0.2 * 0.74 + 0.25 * 0.36)) < 1e-6)
    assert.ok(Math.abs(mixL[2]! - 0.2 * 0.74) < 1e-6)
    assert.equal(left[0], 0.5)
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

  it('rejects pitch-masked late-onset notes and clips trailing guitar-solo notes on long unclosed lines', () => {
    // Pitch tracker missed the first 3.2s of singing in a rock mix: must not stay frozen at 0%.
    const masked: Phrase = {
      start: 62.33,
      end: 68.92,
      text: '那裡湖面總是澄清 那裡空氣充滿寧靜',
      notes: [
        { start: 65.52, end: 65.72, midi: 60 },
        { start: 67.2, end: 67.4, midi: 62 },
        { start: 68.74, end: 68.92, midi: 60 },
      ],
    }
    const midMasked = lyricProgress(masked, 64.5, 136)
    assert.ok(midMasked > 0.25 && midMasked < 0.5, `expected smooth sweep instead of 0% freeze, got ${midMasked}`)

    // Unclosed line followed by a 90s guitar solo full of pitched guitar notes: must finish singing in ~5-8s.
    const soloNotes = [
      { start: 143.9, end: 145.6, midi: 64 },
      { start: 146.0, end: 148.2, midi: 62 },
      ...Array.from({ length: 40 }, (_, i) => ({ start: 152 + i * 2, end: 153 + i * 2, midi: 67 })),
    ]
    const soloPhrase: Phrase = {
      start: 143.65,
      end: 237.84,
      text: '只是心中枷鎖 該如何才能解脫',
      notes: soloNotes,
    }
    assert.equal(lyricProgress(soloPhrase, 149.0, 136), 1)
  })

  it('derives audio-envelope syllable cues with clause breath pauses and skips flat synthetic tones', () => {
    const sr = 16000
    const pcm = new Float32Array(sr * 10)
    // Two vocal clauses [1.4..3.2] and [3.8..5.6] separated by a 0.6s breath pause inside [1.0..7.0].
    for (const [a, b] of [[1.4, 3.2], [3.8, 5.6]]) {
      for (let i = Math.round(a * sr); i < Math.round(b * sr); i++) {
        const t = i / sr
        pcm[i] = 0.25 * (Math.sin(2 * Math.PI * 520 * t) + 0.5 * Math.sin(2 * Math.PI * 1040 * t))
      }
    }
    const baseSong: Song = {
      id: 'cue-test',
      kind: 'file',
      title: 'Test',
      artist: 'Singer',
      bpm: 120,
      duration: 10,
      phrases: [{ start: 1.0, end: 7.0, text: '讓我將妳心兒摘下 試著將它慢慢溶化', notes: [] }],
    }
    const synced = withVocalCues(baseSong, pcm, true, sr)
    const p = synced.phrases[0]!
    assert.ok(p.cues && p.cues.length === 16, `expected 16 CJK syllable cues, got ${p.cues?.length}`)
    assert.ok(p.cues![0]!.start >= 1.3 && p.cues![0]!.start <= 1.5, `expected singStart near 1.4s, got ${p.cues![0]!.start}`)
    assert.ok(p.singEnd !== undefined && p.singEnd >= 5.5 && p.singEnd <= 5.8, `expected singEnd near 5.6s, got ${p.singEnd}`)
    // Verify the clause space keeps trailing whitespace on token 7 and pauses across [3.2..3.8].
    assert.ok(p.cues![7]!.text.endsWith(' '))
    assert.ok(p.cues![8]!.start - p.cues![7]!.end >= 0.25, 'expected silent breath gap between clauses')
    assert.equal(lyricProgress(p, 1.1, 120), 0)
    assert.equal(lyricProgress(p, 3.5, 120), 0.5)
    assert.equal(lyricProgress(p, 5.8, 120), 1)

    // Flat constant-amplitude sine tone must NOT get synthetic cues.
    const flat = Float32Array.from({ length: sr * 8 }, (_, i) => 0.24 * Math.sin(2 * Math.PI * 440 * i / sr))
    const flatSong = withVocalCues({ ...baseSong, duration: 8, phrases: [{ start: 0, end: 8, text: 'Hold steady', notes: [] }] }, flat, false, sr)
    assert.equal(flatSong.phrases[0]!.cues, undefined)
  })

  it('tracks uneven rhythmic syllable speeds (fast pickups followed by a long held phrase-final vowel)', () => {
    const sr = 16000
    const pcm = new Float32Array(sr * 5)
    // Five quick syllables (~0.22s each with 30ms consonant dips) + one sustained 1.65s held final vowel.
    const bursts: Array<[number, number]> = [
      [0.20, 0.40], [0.43, 0.63], [0.66, 0.86], [0.89, 1.09], [1.12, 1.32], [1.35, 3.00],
    ]
    for (const [a, b] of bursts) {
      for (let i = Math.round(a * sr); i < Math.round(b * sr); i++) {
        const t = i / sr
        pcm[i] = 0.28 * (Math.sin(2 * Math.PI * 520 * t) + 0.45 * Math.sin(2 * Math.PI * 1040 * t))
      }
    }
    const song: Song = {
      id: 'dp-rhythm',
      kind: 'file',
      title: 'Rhythm Test',
      artist: 'Singer',
      bpm: 136,
      duration: 5,
      phrases: [{ start: 0.15, end: 3.15, text: '看我在妳心中', notes: [] }],
    }
    const cues = withVocalCues(song, pcm, true, sr).phrases[0]!.cues
    assert.ok(cues && cues.length === 6, `expected 6 syllable cues, got ${cues?.length}`)
    const durs = cues!.map(c => c.end - c.start)
    for (let i = 0; i < 5; i++) {
      assert.ok(durs[i]! <= 0.34, `expected rapid syllable ${i} <= 0.34s, got ${durs[i]!.toFixed(2)}s`)
    }
    assert.ok(durs[5]! >= 1.15, `expected held final vowel >= 1.15s, got ${durs[5]!.toFixed(2)}s`)
  })

  it('skips a vowel held over from the previous line but keeps a first syllable that starts just before its line', () => {
    const sr = 16000
    /** First cue of a four-syllable line at 2.0s whose voice first sounds at `from` seconds and dips at 2.2s. */
    const firstCue = (from: number) => {
      const pcm = new Float32Array(sr * 5)
      for (const [a, b] of [[from, 2.16], [2.28, 2.7], [2.8, 3.2], [3.3, 4.2]] as const) {
        for (let i = Math.round(a * sr); i < Math.round(b * sr); i++) {
          const t = i / sr
          pcm[i] = 0.28 * (Math.sin(2 * Math.PI * 520 * t) + 0.45 * Math.sin(2 * Math.PI * 1040 * t))
        }
      }
      const song: Song = {
        id: 'held', kind: 'file', title: 'Held', artist: 'Singer', bpm: 100, duration: 5,
        phrases: [{ start: 2, end: 4.6, text: '讓我將妳', notes: [] }],
      }
      return withVocalCues(song, pcm, true, sr).phrases[0]!.cues![0]!.start
    }
    assert.ok(Math.abs(firstCue(1.2) - 2.28) <= 0.06, `expected the re-attack near 2.28s, got ${firstCue(1.2)}`)
    assert.ok(firstCue(1.94) <= 2.04, `expected the line's own onset near 2.0s, got ${firstCue(1.94)}`)
  })

  it('groups rapid 2-character-per-beat phrases into 1-beat Jianpu brackets and ignores steady 1-beat phrases', () => {
    // 6 CJK chars in 1.35s at 136 BPM (beat = 0.441s -> 0.225s/char ≈ 2 chars/beat) => 3 pairs: [只是] [心中] [枷鎖].
    const fast: Phrase = {
      start: 0,
      end: 1.35,
      text: '只是心中枷鎖',
      notes: [],
      cues: Array.from('只是心中枷鎖').map((text, i) => ({ text, start: i * 0.225, end: (i + 1) * 0.225 })),
    }
    const fastSub = phraseSubdivisions(fast, 136)
    assert.equal(hasQuickSubdivision(fast, 136), true)
    assert.deepEqual(
      fastSub.map(r => [r.sub, r.groupStart, r.groupEnd]),
      [
        [1, true, false],
        [1, false, true],
        [1, true, false],
        [1, false, true],
        [1, true, false],
        [1, false, true],
      ],
    )
    // Neighboring groups differ in color, and only a syllable carried across two pitches is slurred.
    assert.deepEqual(fastSub.map(r => r.tone), ['a', 'a', 'b', 'b', 'a', 'a'])
    const note = (start: number, end: number, midi: number) => ({ start, end, midi })
    const slurred = { ...fast, notes: [note(0, 0.225, 60), note(0.225, 0.335, 62), note(0.335, 0.45, 64), note(0.45, 0.56, 64), note(0.56, 0.675, 64)] }
    assert.deepEqual(phraseSubdivisions(slurred, 136).map(r => r.slur), [false, true, false, false, false, false])

    // Steady 1-char-per-beat phrase (0.45s/char at 136 BPM) => zero sub-beat beams.
    const steady: Phrase = {
      start: 0,
      end: 3.6,
      text: '那裡湖面總是澄清',
      notes: [],
      cues: Array.from('那裡湖面總是澄清').map((text, i) => ({ text, start: i * 0.45, end: (i + 1) * 0.45 })),
    }
    assert.equal(hasQuickSubdivision(steady, 136), false)
    assert.ok(phraseSubdivisions(steady, 136).every(r => r.sub === 0))
  })

  it('moves late catalog lyrics onto the singing only when one shift clearly fits the separated vocals', () => {
    const sr = 16000
    // First lines of a real recording whose catalog times were shifted by mistake.
    const sung = [12.77, 19.55, 25.49, 32.18, 39.94, 46.46, 52.1, 59.07]
    /** Vocal stem with a long rest before each line and a short breath inside it. */
    const sing = (starts: number[]) => {
      const pcm = new Float32Array(sr * 70)
      for (const start of starts) for (const [a, b] of [[0, 1.6], [1.9, 4]] as const)
        for (let i = Math.round((start + a) * sr); i < (start + b) * sr; i++) pcm[i] = 0.3 * Math.sin(2 * Math.PI * 440 * i / sr)
      return pcm
    }
    const at = (starts: number[], shift: number) => starts.map((start, i) => ({
      start: start + shift, end: (starts[i + 1] ?? start + 6) + shift, text: `Line number ${i + 1}`,
    }))
    const vocal = sing(sung)
    for (const shift of [-2, 0, 2.75]) {
      const found = vocalOffset(vocal, at(sung, shift))
      assert.ok(found !== undefined && Math.abs(found + shift) <= 0.1, `planted ${shift}, got ${found}`)
    }
    assert.equal(vocalOffset(new Float32Array(sr * 70), at(sung, 0)), undefined)
    // Evenly spaced lines fit almost as well one line later, so no shift is certain.
    const even = Array.from({ length: 8 }, (_, i) => 5 + i * 4.5)
    assert.equal(vocalOffset(sing(even), at(even, 2)), undefined)
    assert.equal(audioOffset(sing(even), at(even, 2), sing(even)), autoOffset(sing(even), at(even, 2)), 'Sync to audio still suggests a shift')
    assert.equal(audioOffset(vocal, at(sung, 2.75), vocal), vocalOffset(vocal, at(sung, 2.75)))

    const entry: Entry = {
      song: { id: 'x', kind: 'file', title: 'x', artist: '', bpm: 78, duration: 70,
        guide: sung.map((start) => ({ start, end: start + 1.6, midi: 65 })),
        phrases: at(sung, 2.75).map((l) => ({ ...l, notes: [] })) },
      history: [], method: 'score', lyrics: { source: 'LRCLIB', timing: 'line' },
    }
    const synced = syncLyrics(entry, vocal)
    synced.song.phrases.forEach((p, i) => {
      assert.ok(Math.abs(p.start - sung[i]!) <= 0.1, `line ${i} at ${p.start}, sung at ${sung[i]}`)
      assert.equal(p.notes.length, 1)
    })
    assert.equal(synced.mapRevision, 1)
    assert.equal(syncLyrics(synced, vocal), synced, 'lyrics are checked only once')
    // Credits at the start must not stop the move, also in songs that an older version saved as checked.
    const credits = [{ start: 0.11, end: 0.66, text: '周杰伦 - 枫', notes: [] }, { start: 0.66, end: 0.81, text: '作词：宋健彰', notes: [] },
      { start: 0.81, end: sung[0]! + 2.75, text: '作曲：周杰伦', notes: [] }]
    for (const checked of [undefined, true]) {
      const credited: Entry = { ...entry, song: { ...entry.song, phrases: [...credits, ...entry.song.phrases] },
        lyrics: { source: 'LRCLIB', timing: 'line', synced: checked } }
      const moved = syncLyrics(credited, vocal)
      assert.deepEqual(moved.song.phrases.map((p) => p.text), credited.song.phrases.map((p) => p.text))
      moved.song.phrases.slice(3).forEach((p, i) => assert.ok(Math.abs(p.start - sung[i]!) <= 0.1, `line ${i} at ${p.start}, sung at ${sung[i]}`))
      moved.song.phrases.slice(1).forEach((p, i) => assert.equal(p.start, moved.song.phrases[i]!.end))
      assert.equal(syncLyrics(moved, vocal), moved, 'opening the song again changes nothing')
    }
    // Word times go with a credit that is pushed off the start, and stay with the sung lines.
    const worded = [...credits, { start: 12.77, text: '乌云' }].map((l) => ({ ...l, words: [{ text: l.text, start: l.start, end: l.start + 0.1 }] }))
    const shifted = mapLines({ ...entry.song, phrases: [] }, worded, -1.25)
    assert.deepEqual(shifted.map((p) => !!p.words), [false, false, false, true])
    assert.ok(Math.abs(shifted[3]!.words![0]!.start - 11.52) < 0.001)
    const uploaded = syncLyrics({ ...entry, lyrics: { source: 'File', timing: 'line' } }, vocal)
    assert.deepEqual(uploaded.song, synced.song, 'an uploaded sheet is checked like a catalog sheet')
    const manual: Entry = { ...entry, lyrics: { source: 'Manual', timing: 'line' } }
    assert.equal(syncLyrics(manual, vocal), manual, 'timing the singer entered stays as it is')
  })

  it('hides notes where nobody sings, and still plays them on the sheet music piano', () => {
    const sr = 16000, duration = 40
    /** Add a 440 Hz tone from a to b seconds, with a 0.1 s hiss like a consonant at each time in hiss. */
    const sound = (pcm: Float32Array, a: number, b: number, hiss: number[]) => {
      for (let i = a * sr; i < b * sr; i++) pcm[i] = 0.3 * Math.sin(2 * Math.PI * (hiss.some((t) => i >= t * sr && i < (t + 0.1) * sr) ? 5000 : 440) * i / sr)
      return pcm
    }
    const each = (a: number, b: number) => Array.from({ length: b - a }, (_, i) => a + i)
    // Two sung lines with a 1.5 s breath in the first, then a 22 s solo that the catalog counts as part of that line.
    const voice = () => {
      const pcm = new Float32Array(sr * duration)
      for (const [a, b] of [[2, 5], [7, 9], [31, 38]] as const) sound(pcm, a, b, each(a, b))
      return pcm
    }
    // In the middle of the solo an instrument leaks into the vocals, with a drum hit but no consonants.
    const vocal = sound(voice(), 14, 24, [19])
    const guide = each(1, 39).map((start) => ({ start, end: start + 1, midi: 60 + start % 5 }))
    const lines = [{ start: 2, end: 31, text: 'First line' }, { start: 31, end: 40, text: 'Second line' }]
    const entry: Entry = {
      song: { id: 'x', kind: 'file', title: 'x', artist: '', bpm: 60, duration, guide,
        score: { format: 'mid', name: 'x.mid', bpm: 60, meter: [4, 4], key: 0, octave: 0 },
        phrases: lines.map((l) => ({ ...l, notes: guide.filter((n) => n.start >= l.start && n.start < l.end) })) },
      history: [], method: 'score',
    }
    const marked = markRests(entry, vocal)
    const shown = (e: Entry['song']) => e.phrases.flatMap((p) => p.notes.map((n) => n.start))
    assert.deepEqual(shown(marked.song).filter((t) => t > 9 && t < 30), [], 'the solo shows no guide')
    assert.deepEqual(shown(marked.song).filter((t) => t < 9 || (t > 30 && t < 38)), [...each(2, 9), ...each(31, 38)], 'sung notes stay, also across a short breath')
    assert.equal(marked.mapRevision, 1, 'old takes are not compared with the changed melody')
    assert.equal(markRests(marked, vocal), marked, 'opening the song again changes nothing')
    const strikes = (e: Entry) => perform(e.song, 0).map((s) => [s.start, s.midi])
    assert.deepEqual(strikes(marked), strikes(entry), 'the piano plays the solo as before')
    assert.deepEqual(shown(retime(marked.song, [{ line: 1, time: 31.4 }])).filter((t) => t > 9 && t < 30), [], 'Fix timing does not bring the solo back')

    // The singer holds the last note of the first line for 6 s.
    const held = markRests(entry, sound(sound(voice(), 9, 14, []), 16, 24, []))
    assert.deepEqual(shown(held.song).filter((t) => t > 8 && t < 30), each(9, 15), 'a long last note stays until the voice stops')
    const adlib = markRests(entry, sound(voice(), 14, 24, each(14, 24)))
    assert.deepEqual(shown(adlib.song).filter((t) => t > 9 && t < 30), each(13, 25), 'singing that the lyrics leave out keeps its notes, and those right beside it')
    const { score: _score, ...plain } = entry.song
    assert.deepEqual(shown(markRests({ ...entry, song: plain, method: 'estimated' }, vocal).song), shown(marked.song), 'songs without sheet music follow the same rule')
    const wordless = markRests({ ...entry, song: { ...entry.song, phrases: [[1, 10], [10, 13], [13, 25], [25, 30], [30, 39]].map(([start, end]) => (
      { start: start!, end: end!, text: '', notes: guide.filter((n) => n.start >= start! && n.start < end!) })) } }, vocal)
    assert.deepEqual(wordless.song.phrases.map((p) => p.start), [1, 13, 30], 'without lyrics only silent lines are removed')
  })
})
