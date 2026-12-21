import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bestOctave, fitStats, practiceTip, recommendKey, recommendShift, transpose } from '../src/fit'
import type { Metrics, Song, VoiceProfile } from '../src/types'

/** Wrap a set of timed phrases as a lesson fixture. */
const mkSong = (phrases: Song['phrases']): Song => ({
  id: 's1', kind: 'demo', title: 'Test', artist: 'A', bpm: 100, duration: 20, videoId: 'v1', phrases,
})
/** Build a voice check result from the pitch and timing percentages. */
const mkEcho = (pitch: number | null, timing: number | null): Metrics => ({
  pitch, timing, coverage: 90, cents: 10, offsetMs: 15, voicedSeconds: 4, weakest: 0,
})
const baritone: VoiceProfile = { low: 48, center: 57, high: 65, steadiness: 14 }

test('transpose is pure, preserves metadata/timings, and round-trips fractional notes', () => {
  const song = mkSong([{ start: 1, end: 5, text: 'Hello', notes: [{ start: 1, end: 2.5, midi: 60.5 }, { start: 3, end: 4.5, midi: 64 }] }])
  const down = transpose(song, -4)
  assert.strictEqual(song.phrases[0]?.notes[0]?.midi, 60.5)
  assert.notStrictEqual(down.phrases[0]?.notes[0], song.phrases[0]?.notes[0])
  assert.strictEqual(down.phrases[0]?.notes[0]?.midi, 56.5)
  assert.strictEqual(down.videoId, 'v1')
  assert.strictEqual(down.phrases[0]?.notes[0]?.end, 2.5)
  assert.deepStrictEqual(transpose(down, 4), song)
})

test('recommendShift handles empty songs, comfortable fit, minimal shift, clamping, and idempotence', () => {
  assert.strictEqual(recommendShift(mkSong([]), baritone), 0)
  const comfy = mkSong([{ start: 0, end: 2, text: 'Ok', notes: [{ start: 0, end: 1, midi: 50 }, { start: 1, end: 2, midi: 62 }] }])
  assert.strictEqual(Object.is(recommendShift(comfy, baritone), 0), true)
  const high = mkSong([{ start: 0, end: 2, text: 'Hi', notes: [{ start: 0, end: 1, midi: 55 }, { start: 1, end: 2, midi: 68 }] }])
  assert.strictEqual(recommendShift(high, baritone), -3)
  assert.strictEqual(recommendShift(transpose(high, -3), baritone), 0)
  assert.strictEqual(fitStats(transpose(high, -3), baritone)?.percent, 100)
  const low = mkSong([{ start: 0, end: 2, text: 'Lo', notes: [{ start: 0, end: 1, midi: 44 }, { start: 1, end: 2, midi: 58 }] }])
  assert.strictEqual(recommendShift(low, baritone), 4)
  const extremeHi = mkSong([{ start: 0, end: 2, text: '', notes: [{ start: 0, end: 1, midi: 82 }, { start: 1, end: 2, midi: 86 }] }])
  const extremeLo = mkSong([{ start: 0, end: 2, text: '', notes: [{ start: 0, end: 1, midi: 26 }, { start: 1, end: 2, midi: 30 }] }])
  assert.strictEqual(recommendShift(extremeHi, baritone), -12)
  assert.strictEqual(recommendShift(extremeLo, baritone), 12)
})

test('recommendShift uses duration-weighted robust fit, center preference, and outlier protection', () => {
  const weighted = mkSong([{ start: 0, end: 9, text: 'Body', notes: [{ start: 0, end: 8, midi: 69 }, { start: 8, end: 9, midi: 48 }] }])
  assert.strictEqual(recommendShift(weighted, baritone), -4)
  const sym = mkSong([{ start: 0, end: 5, text: 'Wide', notes: [46, 52, 56, 60, 66].map((midi, i) => ({ start: i, end: i + 1, midi })) }])
  const lowCtr = recommendShift(sym, { low: 50, center: 52, high: 62, steadiness: 12 })
  const hiCtr = recommendShift(sym, { low: 50, center: 60, high: 62, steadiness: 12 })
  assert.ok(lowCtr < hiCtr && Number.isInteger(lowCtr) && Number.isInteger(hiCtr))
  const tinyOutlier = mkSong([{ start: 0, end: 10.1, text: 'Main', notes: [{ start: 0, end: 5, midi: 54 }, { start: 5, end: 10, midi: 60 }, { start: 10, end: 10.1, midi: 92 }] }])
  assert.strictEqual(recommendShift(tinyOutlier, baritone), 0)
  const fallbackOutlier = mkSong([{ start: 0, end: 10.4, text: 'Main', notes: [{ start: 0, end: 5, midi: 54 }, { start: 5, end: 10, midi: 60 }, { start: 10, end: 10.4, midi: 92 }] }])
  assert.strictEqual(recommendShift(fallbackOutlier, { low: 52, center: 57, high: 62, steadiness: 14 }), 0)
})

test('fitStats returns null without notes and duration-weighted stats on songs and subsets', () => {
  assert.strictEqual(fitStats(mkSong([]), baritone), null)
  const mixed = mkSong([{ start: 0, end: 4, text: 'Mix', notes: [{ start: 0, end: 3, midi: 60 }, { start: 3, end: 4, midi: 72 }] }])
  assert.deepStrictEqual(fitStats(mixed, baritone), { low: 60, high: 72, percent: 75 })
  const zeroDur = mkSong([{ start: 0, end: 0, text: '', notes: [{ start: 0, end: 0, midi: 48.5 }, { start: 0, end: 0, midi: 70.5 }] }])
  assert.deepStrictEqual(fitStats(zeroDur, baritone), { low: 48.5, high: 70.5, percent: 50 })
})

test('a wide melody always gets a key with maximum in-range singing time',()=>{
  const profile={low:50,center:55,high:60,steadiness:14}
  let seed=17357
  /** Generate a repeatable spread of melody notes around both edges of the checked range. */
  function randomNote() {
    seed=(Math.imul(seed,1664525)+1013904223)>>>0
    return Math.round(41+(seed/2**32)*31)
  }
  for(let i=0;i<6000;i++){
    const pitches=Array.from({length:10},randomNote)
    const notes=pitches.map((midi,j)=>({midi,start:j,end:j+1}))
    const song=mkSong([{start:0,end:10,text:'',notes}])
    const chosen=recommendShift(song,profile)
    const fit=fitStats(transpose(song,chosen),profile)!.percent
    for(let s=-12;s<=12;s++) {
      const covered=pitches.filter(n=>n+s>=profile.low && n+s<=profile.high).length*10
      assert(fit>=covered)
    }
  }
})

test('practiceTip highlights out-of-range passages, echo pitch vs rhythm, steadiness, and edge cases', () => {
  const song = mkSong([
    { start: 0, end: 2, text: 'Low down deep', notes: [{ start: 0, end: 1, midi: 48 }, { start: 1, end: 2, midi: 43 }] },
    { start: 2, end: 4, text: 'Way up high', notes: [{ start: 2, end: 3, midi: 60 }, { start: 3, end: 4, midi: 69 }] },
    { start: 4, end: 9, text: 'Shine bright tonight', notes: [{ start: 4, end: 5, midi: 55 }, { start: 5, end: 8, midi: 60 }, { start: 8, end: 9, midi: 57 }] },
  ])
  const hiTip = practiceTip(song, 1, 1, baritone)
  assert.match(hiTip, /A4/)
  assert.match(hiTip, /Way up high/)
  assert.doesNotMatch(hiTip, /G2|widen|medical|cord/i)
  assert.match(practiceTip(song, 0, 0, baritone), /G2.*Low down deep/)
  assert.match(practiceTip(song, 0, 1, baritone), /A4.*G2/)
  assert.match(practiceTip(song, 1, 0, baritone), /A4.*G2/)
  assert.match(practiceTip(song, 2, 2, { ...baritone, echo: mkEcho(55, 90) }), /rhythm.*matching.*C4/i)
  assert.match(practiceTip(song, 2, 2, { ...baritone, echo: mkEcho(92, 54) }), /notes.*rhythm.*Shine bright tonight/i)
  assert.match(practiceTip(song, 2, 2, { ...baritone, steadiness: 38, echo: mkEcho(null, null) }), /steady breath.*C4/i)
  assert.match(practiceTip(song, 2, 2, { ...baritone, steadiness: 10, echo: mkEcho(92, 91) }), /easy range.*C4/i)
  const longLine = mkSong([{ start: 0, end: 5, text: 'Somewhere over the rainbow way up high', notes: [{ start: 0, end: 2, midi: 56 }, { start: 2, end: 5, midi: 71 }] }])
  assert.match(practiceTip(longLine, 0, 0, baritone), /B4 at "high"/)
  const noLyrics = mkSong([{ start: 0, end: 2, text: '', notes: [{ start: 0, end: 1, midi: 55 }, { start: 1, end: 2, midi: 60 }] }])
  assert.match(practiceTip(noLyrics, 0, 0, baritone), /C4 near the end/)
  assert.ok(practiceTip(song, 9, 12, baritone).length > 10)
})

test('recommendKey and bestOctave prefer octave register shifts before warping the track key', () => {
  const soprano = mkSong([{ start: 0, end: 4, text: 'Hi', notes: [{ start: 0, end: 2, midi: 60 }, { start: 2, end: 4, midi: 72 }] }])
  assert.deepStrictEqual(recommendKey(soprano, baritone), { shift: 0, octave: -12 })
  assert.strictEqual(bestOctave(soprano, baritone, 0), -12)

  const eveningLike = mkSong([{ start: 0, end: 4, text: 'Ev', notes: [{ start: 0, end: 2, midi: 59 }, { start: 2, end: 4, midi: 69 }] }])
  const profile = { low: 50, center: 55, high: 60, steadiness: 12 }
  assert.deepStrictEqual(recommendKey(eveningLike, profile), { shift: 3, octave: -12 })
  assert.strictEqual(fitStats(transpose(eveningLike, 3 - 12), profile)?.percent, 100)

  const comfy = mkSong([{ start: 0, end: 2, text: 'Ok', notes: [{ start: 0, end: 1, midi: 50 }, { start: 1, end: 2, midi: 62 }] }])
  assert.deepStrictEqual(recommendKey(comfy, baritone), { shift: 0, octave: 0 })

  let seed = 4242
  for (let i = 0; i < 500; i++) {
    const notes = Array.from({ length: 8 }, (_, j) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return { start: j, end: j + 1, midi: Math.round(38 + (seed / 2 ** 32) * 44) }
    })
    const { shift, octave } = recommendKey(mkSong([{ start: 0, end: 8, text: '', notes }]), profile)
    assert.ok(Math.abs(shift) <= 6, `expected |shift| <= 6, got ${shift}`)
    assert.strictEqual(Math.abs(octave) % 12, 0)
  }
})
