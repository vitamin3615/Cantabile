import { musicRate } from './backing'
import { playStudyStereo } from './demo'
import type { Note, Song, Stereo } from './types'

/** Lowest recorded key, distance between recorded keys, and the MIDI velocities each key was recorded at. */
const lowestKey = 21, keyStep = 3
const layers = [45, 68, 84, 100, 116]

/** One key strike: when the hammer hits, when the damper stops the string (both in seconds), and how hard it was played. */
export interface Strike { start: number; end: number; midi: number; velocity: number }

/** Return a repeatable number from -1 to 1 for note i, so every rendering of a song is the same. */
const vary = (i: number) => (Math.sin(i * 12.9898) * 43758.5453 % 1 + 1) % 1 * 2 - 1

/**
 * Find when a pianist would change the pedal, in seconds: whenever the left hand strikes a new bass note.
 * A chord note soon after and above the last bass is a broken chord, which stays under one pedal.
 */
export function pedalChanges(accompaniment: readonly Note[], bpm: number): number[] {
  const beat = 60 / bpm
  const bass = accompaniment.filter((n) => accompaniment.every((m) => Math.abs(m.start - n.start) > 0.9 * beat || m.midi >= n.midi))
  const changes: Note[] = []
  for (const n of bass) {
    const last = changes.at(-1)
    if (last) {
      const gap = (n.start - last.start) / beat, up = n.midi - last.midi
      if (gap < 0.9 || (up === 0 && gap < 3.5) || (up > 0 && gap < 1.9 && [0, 3, 4, 7, 10].includes(up % 12))) continue
    }
    changes.push(n)
  }
  return changes.map((n) => n.start)
}

/**
 * Turn sheet music into two hands on a piano with a pedal.
 * Written loudness keeps its proportions around a mezzo-forte melody and a softer accompaniment.
 * shift moves the song's key in semitones. Phrase notes already carry it, as in the other piano guides.
 */
export function perform(song: Song, shift: number): Strike[] {
  const accompaniment = song.accompaniment ?? []
  const sung = song.phrases.flatMap((p) => p.notes)
  const between = (song.guide ?? []).filter((n) => n.unsung || !song.phrases.some((p) => n.end > p.start + 0.01 && n.start < p.end - 0.01))
  const usual = (part: readonly Note[]) => {
    const levels = part.map((n) => n.velocity ?? 0).filter(Boolean).sort((a, b) => a - b)
    return levels[levels.length >> 1] ?? 0
  }
  /** Scale a written velocity so that the usual one of its part becomes level. */
  const touch = (n: Note, typical: number, level: number) => level * (n.velocity && typical ? n.velocity / typical : 1)
  const lead = usual(song.guide ?? sung), under = usual(accompaniment)
  const strikes: Strike[] = [
    ...sung.map((n) => ({ ...n, velocity: touch(n, lead, 86) })),
    ...between.map((n) => ({ ...n, midi: n.midi + shift, velocity: touch(n, lead, 82) })),
    // People never strike a chord perfectly together, so its lower notes vary by a few milliseconds.
    ...accompaniment.map((n, i) => ({ start: Math.max(0, n.start + 0.006 * vary(i)), end: n.end, midi: n.midi + shift, velocity: Math.min(76, touch(n, under, 60)) + 3 * vary(i + 0.5) })),
  ].sort((a, b) => a.start - b.start)

  // The pedal holds each note until the next change. A key struck again stops its own earlier sound.
  const changes = pedalChanges(accompaniment, song.bpm)
  const next = new Map<number, Strike>()
  const played: Strike[] = []
  for (const s of strikes.reverse()) {
    const again = next.get(s.midi)
    // Both hands can share a key, mostly when the melody moves an octave to suit the singer. It sounds once.
    if (again && again.start - s.start < 0.03) {
      again.velocity = Math.max(again.velocity, s.velocity)
      continue
    }
    const lift = changes.find((t) => t > s.end - 0.05)
    s.end = Math.min(Math.max(s.end, lift === undefined ? s.end + 1.5 : lift + 0.06), s.end + 4, again?.start ?? Infinity)
    next.set(s.midi, s)
    played.push(s)
  }
  return played.reverse()
}

/** Build the echo of a small hall: two channels of decaying noise that grows darker, in context ctx. */
function room(ctx: BaseAudioContext): AudioBuffer {
  const length = Math.round(ctx.sampleRate), buffer = ctx.createBuffer(2, length, ctx.sampleRate)
  let seed = 1
  for (let c = 0; c < 2; c++) {
    const out = buffer.getChannelData(c)
    let dark = 0
    for (let i = Math.round(0.012 * ctx.sampleRate); i < length; i++) {
      seed = (seed * 48271) % 2147483647
      const t = i / ctx.sampleRate
      dark += (0.55 - 0.4 * Math.min(1, t / 0.8)) * (seed / 1073741823.5 - 1 - dark)
      out[i] = dark * Math.exp(-t / 0.23)
    }
  }
  return buffer
}

/** Play a song's sheet music with both hands on the recorded grand piano, in 44.1 kHz stereo. shift is in semitones. */
async function playGrand(song: Song, shift = 0): Promise<Stereo> {
  const frames = Math.max(1, Math.ceil(song.duration * musicRate))
  const out: Stereo = [new Float32Array(frames), new Float32Array(frames)]
  const strikes = perform(song, shift).filter((s) => s.start < song.duration)
  const decoder = new OfflineAudioContext(2, 1, musicRate), hall = room(decoder)
  const samples = new Map<string, Promise<AudioBuffer>>()
  /** Load one recorded key at one loudness, once. */
  const load = (name: string) => {
    if (!samples.has(name)) samples.set(name, fetch(new URL(`./piano/${name}.ogg`, window.location.href)).then((r) => r.arrayBuffer()).then((b) => decoder.decodeAudioData(b)))
    return samples.get(name)!
  }
  /** Render the strikes of one stretch of the song and add them, with their ringing and echo, to the output. */
  async function render(part: Strike[]) {
    const from = Math.floor(part[0]!.start * musicRate)
    const until = Math.max(...part.map((s) => s.end)) + 1.9
    const ctx = new OfflineAudioContext(2, Math.min(frames, Math.ceil(until * musicRate)) - from, musicRate)
    const dry = ctx.createGain(), wet = ctx.createGain(), echo = ctx.createConvolver()
    echo.buffer = hall
    dry.gain.value = 0.9
    wet.gain.value = 0.25
    dry.connect(ctx.destination)
    dry.connect(echo).connect(wet).connect(ctx.destination)
    for (const { start, end, midi, velocity } of part) {
      const key = lowestKey + keyStep * Math.round((Math.min(108, Math.max(lowestKey, midi)) - lowestKey) / keyStep)
      const layer = layers.reduce((a, b) => (Math.abs(b - velocity) < Math.abs(a - velocity) ? b : a))
      const source = ctx.createBufferSource(), level = ctx.createGain(), at = start - from / musicRate, damp = end - from / musicRate
      source.buffer = await load(`${key}-${layer}`)
      source.playbackRate.value = 2 ** ((midi - key) / 12)
      // The layers are equally loud, and loudness grows with the square of velocity. Dampers stop low strings more slowly, and the top strings have none.
      level.gain.value = (velocity / 84) ** 2
      if (midi < 89) level.gain.setTargetAtTime(0, damp, midi < 48 ? 0.13 : 0.08)
      source.connect(level).connect(dry)
      source.start(at)
      source.stop(damp + 0.9)
    }
    const audio = await ctx.startRendering()
    out.forEach((sum, c) => audio.getChannelData(c).forEach((x, i) => { sum[from + i]! += x }))
  }
  // The browser's renderer slows down with every waiting note, so render short stretches and overlap them.
  const parts: Strike[][] = []
  for (const s of strikes) (parts[Math.floor(s.start / 8)] ??= []).push(s)
  await Promise.all(parts.map(render))
  // Round off the rare loudest hammer strikes instead of turning the whole song down for them.
  for (const c of out) for (let i = 0; i < c.length; i++) {
    const over = Math.abs(c[i]!) - 0.7
    if (over > 0) c[i] = Math.sign(c[i]!) * (0.7 + 0.26 * Math.tanh(over / 0.26))
  }
  return out
}

/** Play a song's piano: sheet music with both hands on the grand, and other guides as a plain melody. shift is in semitones. */
export async function playPiano(song: Song, shift = 0): Promise<Stereo> {
  return song.kind === 'score' || song.score ? playGrand(song, shift) : playStudyStereo(song, shift)
}
