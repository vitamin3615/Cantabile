import { midiToName } from './analysis'
import type { Metrics, Note, Phrase, Song, VoiceProfile } from './types'

const EPS = 1e-6
const MAX_SHIFT = 12

interface WeightedNote { midi: number; weight: number }
interface PassageNote { phrase: Phrase; phraseNum: number; note: Note; noteIdx: number }

/** Normalizes profile.low/center/high so low <= center <= high. */
function profileBounds(profile: VoiceProfile): { low: number; center: number; high: number } {
  const low = Math.min(profile.low, profile.high)
  const high = Math.max(profile.low, profile.high)
  const raw = Number.isFinite(profile.center) ? profile.center : (low + high) / 2
  return { low, high, center: Math.min(high, Math.max(low, raw)) }
}

/** Collects valid notes across song.phrases with duration weights summing to 1. */
function weightedNotes(song: Song): WeightedNote[] {
  const raw: { midi: number; dur: number }[] = []
  let totalDur = 0
  for (const phrase of song.phrases) {
    for (const note of phrase.notes) {
      if (!Number.isFinite(note.midi)) continue
      const dur = Number.isFinite(note.start) && Number.isFinite(note.end) ? Math.max(0, note.end - note.start) : 0
      raw.push({ midi: note.midi, dur })
      totalDur += dur
    }
  }
  if (raw.length === 0) return []
  const denom = totalDur > 0 ? totalDur : raw.length
  return raw.map((n) => ({ midi: n.midi, weight: (totalDur > 0 ? n.dur : 1) / denom }))
}

/** Formats a lyric or position cue for note item; uses line numbers when multiLine is true. */
function spotLabel(item: PassageNote, multiLine: boolean): string {
  const words = item.phrase.text.trim().split(/\s+/).filter(Boolean)
  const clean = (w: string) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '') || w
  const firstWord = words[0], lastWord = words[words.length - 1]
  if (firstWord && lastWord) {
    if (words.length <= 4) return `on "${words.join(' ').replace(/[,;:]+$/, '')}"`
    if (item.noteIdx === 0) return `at "${clean(firstWord)}"`
    if (item.noteIdx === item.phrase.notes.length - 1) return `at "${clean(lastWord)}"`
    const span = item.phrase.end - item.phrase.start
    const frac = span > 0 ? Math.min(1, Math.max(0, ((item.note.start + item.note.end) / 2 - item.phrase.start) / span)) : item.noteIdx / Math.max(1, item.phrase.notes.length - 1)
    return `around "${clean(words[Math.min(words.length - 1, Math.floor(frac * words.length))] ?? firstWord)}"`
  }
  if (multiLine) return `in line ${item.phraseNum}`
  if (item.phrase.notes.length <= 1) return 'in this line'
  return item.noteIdx === 0 ? 'at the start' : item.noteIdx === item.phrase.notes.length - 1 ? 'near the end' : 'midway through'
}

/** Returns a copy of song with every guide note shifted by shift semitones without mutating inputs. */
export function transpose(song: Song, shift: number): Song {
  const delta = Number.isFinite(shift) ? shift : 0
  return { ...song, phrases: song.phrases.map((p) => ({ ...p, notes: p.notes.map((n) => ({ ...n, midi: n.midi + delta })) })) }
}

/** Maximize the time in the singer's range. For a complete fit, keep the shift as small as possible. */
export function recommendShift(song: Song, profile: VoiceProfile): number {
  const notes = weightedNotes(song)
  if (!notes.length) return 0
  const { low, center, high } = profileBounds(profile)
  let best = 0, bestScore = Infinity, mostInRange = -1
  for (let s = -MAX_SHIFT; s <= MAX_SHIFT; s++) {
    let inRange = 0, outCost = 0, ctrCost = 0
    for (const { midi, weight } of notes) {
      const pitch = midi + s
      const out = pitch < low ? low - pitch : pitch > high ? pitch - high : 0
      if (out <= EPS) inRange += weight
      else outCost += weight * (out <= 12 ? out : 12 + 4 * Math.log1p((out - 12) / 4))
      ctrCost += weight * (Math.hypot(pitch - center, 3) - 3)
    }
    // For equally wide fits, prefer shorter excursions and notes near the easy hum.
    const score = inRange >= 1-EPS ? Math.abs(s) : outCost + 0.15 * ctrCost + 0.03 * Math.abs(s)
    const sameFit = Math.abs(inRange-mostInRange)<=EPS
    const betterTie = score < bestScore-EPS || (Math.abs(score-bestScore)<=EPS && Math.abs(s)<Math.abs(best))
    if (inRange > mostInRange+EPS || (sameFit && betterTie)) {
      mostInRange=inRange; bestScore=score; best=s
    }
  }
  return best || 0
}

const OCTAVES = [-24, -12, 0, 12, 24] as const

/** Pick the octave offset (-24..+24) that best fits song at key shift into profile's comfortable range. */
export function bestOctave(song: Song, profile: VoiceProfile, shift = 0): number {
  const notes = weightedNotes(song)
  if (!notes.length) return 0
  const { low, center, high } = profileBounds(profile)
  let best = 0, bestScore = Infinity, mostInRange = -1
  for (const oct of OCTAVES) {
    let inRange = 0, outCost = 0, ctrCost = 0
    for (const { midi, weight } of notes) {
      const pitch = midi + shift + oct
      const out = pitch < low ? low - pitch : pitch > high ? pitch - high : 0
      if (out <= EPS) inRange += weight
      else outCost += weight * (out <= 12 ? out : 12 + 4 * Math.log1p((out - 12) / 4))
      ctrCost += weight * (Math.hypot(pitch - center, 3) - 3)
    }
    const score = outCost + 0.15 * ctrCost + 0.15 * Math.abs(oct / 12)
    const sameFit = Math.abs(inRange - mostInRange) <= EPS
    const betterTie = score < bestScore - EPS || (Math.abs(score - bestScore) <= EPS && Math.abs(oct) < Math.abs(best))
    if (inRange > mostInRange + EPS || (sameFit && betterTie)) {
      mostInRange = inRange; bestScore = score; best = oct
    }
  }
  return best || 0
}

/** Choose a minimal audio key shift (-6..+6 st) plus vocal octave offset (-24..+24) for profile. */
export function recommendKey(song: Song, profile: VoiceProfile): { shift: number; octave: number } {
  const notes = weightedNotes(song)
  if (!notes.length) return { shift: 0, octave: 0 }
  const { low, center, high } = profileBounds(profile)
  let bestShift = 0, bestOct = 0, bestScore = Infinity, mostInRange = -1
  for (const oct of OCTAVES) {
    for (let s = -6; s <= 6; s++) {
      let inRange = 0, outCost = 0, ctrCost = 0
      for (const { midi, weight } of notes) {
        const pitch = midi + s + oct
        const out = pitch < low ? low - pitch : pitch > high ? pitch - high : 0
        if (out <= EPS) inRange += weight
        else outCost += weight * (out <= 12 ? out : 12 + 4 * Math.log1p((out - 12) / 4))
        ctrCost += weight * (Math.hypot(pitch - center, 3) - 3)
      }
      // Prefer keeping the audio track in or near its original key, using octave shifts before warping pitch.
      const score = inRange >= 1 - EPS
        ? Math.abs(s) + 0.15 * Math.abs(oct / 12) + 0.05 * ctrCost
        : outCost + 0.15 * ctrCost + 0.08 * Math.abs(s) + 0.02 * Math.abs(oct / 12)
      const sameFit = Math.abs(inRange - mostInRange) <= EPS
      const betterTie = score < bestScore - EPS ||
        (Math.abs(score - bestScore) <= EPS && (Math.abs(s) < Math.abs(bestShift) ||
          (Math.abs(s) === Math.abs(bestShift) && Math.abs(oct) < Math.abs(bestOct))))
      if (inRange > mostInRange + EPS || (sameFit && betterTie)) {
        mostInRange = inRange; bestScore = score; bestShift = s; bestOct = oct
      }
    }
  }
  return { shift: bestShift || 0, octave: bestOct || 0 }
}

/** Returns song's MIDI low/high and duration-weighted in-range percent for profile, or null if empty. */
export function fitStats(song: Song, profile: VoiceProfile): { low: number; high: number; percent: number } | null {
  const notes = weightedNotes(song)
  if (notes.length === 0) return null
  const { low: pLow, high: pHigh } = profileBounds(profile)
  let low = Infinity, high = -Infinity, inRange = 0
  for (const { midi, weight } of notes) {
    if (midi < low) low = midi
    if (midi > high) high = midi
    if (midi >= pLow - EPS && midi <= pHigh + EPS) inRange += weight
  }
  // Reserve 100% for a complete fit so even a brief out-of-range note is flagged.
  return { low, high, percent: inRange>=1-EPS ? 100 : Math.min(99,Math.round(inRange*100)) }
}

/** Suggest a cue for song phrases first..last, using a recent attempt in this key before the initial profile. */
export function practiceTip(song: Song, first: number, last: number, profile: VoiceProfile, recent?: Metrics): string {
  const startIdx = Math.max(0, Math.trunc(Math.min(first, last)))
  const endIdx = Math.min(song.phrases.length - 1, Math.trunc(Math.max(first, last)))
  let entry: PassageNote | null = null, highest: PassageNote | null = null, lowest: PassageNote | null = null
  let longest: PassageNote | null = null, biggestLeap: PassageNote | null = null
  let longestDur = -1, maxLeap = 0
  for (let p = startIdx; p <= endIdx; p++) {
    const phrase = song.phrases[p]
    if (!phrase) continue
    let prevMidi: number | null = null
    for (let noteIdx = 0; noteIdx < phrase.notes.length; noteIdx++) {
      const note = phrase.notes[noteIdx]
      if (!note || !Number.isFinite(note.midi)) continue
      const cur: PassageNote = { phrase, phraseNum: p + 1, note, noteIdx }
      const dur = Number.isFinite(note.start) && Number.isFinite(note.end) ? Math.max(0, note.end - note.start) : 0
      if (!entry) { entry = cur; highest = cur; lowest = cur; longest = cur; biggestLeap = cur; longestDur = dur }
      if (highest && note.midi > highest.note.midi) highest = cur
      if (lowest && note.midi < lowest.note.midi) lowest = cur
      if (dur > longestDur) { longestDur = dur; longest = cur }
      if (prevMidi !== null && Math.abs(note.midi - prevMidi) > maxLeap) { maxLeap = Math.abs(note.midi - prevMidi); biggestLeap = cur }
      prevMidi = note.midi
    }
  }
  if (!entry || !highest || !lowest || !longest || !biggestLeap) return 'Take an easy breath and follow the guide closely when the melody enters.'

  const { low, high } = profileBounds(profile)
  const multiLine = endIdx > startIdx
  const noteSpot = (x: PassageNote) => `${midiToName(x.note.midi)} ${spotLabel(x, multiLine)}`
  const above = highest.note.midi - high, below = low - lowest.note.midi
  if (above > EPS && below > EPS) return `${noteSpot(highest)} and ${noteSpot(lowest)} fall outside your checked range. Rest on those notes if they feel awkward.`
  if (above > EPS) return `${noteSpot(highest)} is above your comfortable ${midiToName(high)}. Try a lower key or listen through that note.`
  if (below > EPS) return `${noteSpot(lowest)} is below your comfortable ${midiToName(low)}. Try a higher key or listen through that note.`

  const anchorSpot = noteSpot(maxLeap >= 4 ? biggestLeap : highest), entrySpot = spotLabel(entry, multiLine)
  const baseline = recent ?? profile.echo
  const pitch = baseline?.pitch ?? null, timing = baseline?.timing ?? null
  if (baseline && baseline.coverage < 65) return `Listen for ${noteSpot(entry)}. Hum along with the first bar, then add the rest.`
  if (timing !== null && timing < 78 && timing < (pitch ?? 100))
    return `Keep the notes simple. Tap the rhythm with the metronome, then speak the words starting ${entrySpot}.`
  if (recent?.pitchSpot && Math.abs(recent.pitchSpot.cents)>=65)
    return `Last time, ${recent.pitchSpot.target} was ${recent.pitchSpot.cents<0?'flat':'sharp'}. Turn on Guide and hum that note before adding the words.`
  if (pitch !== null && pitch < 80)
    return `Keep a steady rhythm. Practice matching ${anchorSpot} on “oo” before adding the words.`
  if (!recent && profile.steadiness > 25) return `Try a steady breath on ${noteSpot(longest)}. Watch the coral line as you hold the vowel.`
  if (high - highest.note.midi <= 2) return `Try a light hum up to ${noteSpot(highest)}. That note is near the top of your checked range.`
  if (lowest.note.midi - low <= 2) return `Keep ${noteSpot(lowest)} gentle. That note is near the bottom of your checked range.`
  return `This melody fits your easy range. Listen for ${anchorSpot} and hum it back before adding words.`
}
