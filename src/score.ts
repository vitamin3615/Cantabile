import { inferSong } from './lyricMatch'
import type { AlignReport, LyricLine, LyricWord, Note, ParsedScore, Phrase, Point, ScoreInfo } from './types'

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/
const CJK_GLOBAL_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g
const CREDIT_LINE_RE = /^(?:作[词詞曲]|[编編]曲|演唱|歌手|原唱|[制製]作人?|混音|录[音制]|錄[音製]|监制|監製|词|曲|詞)\s*[:：]/i
const NON_VOCAL_RE = /^(?:[🎵🎶♪♫\s\p{P}]+|\[?\s*(?:instrumental|interlude|intro|outro|solo|music|前奏|间奏|間奏|尾奏|纯音乐|純音樂|伴奏)\s*\]?)$/iu
const GENERIC_NAME_RE = /^(?:eoper|eopn|everyonepiano|unknown|unknown\s+artist|admin|www\.everyonepiano\.com)$/i
// The right score fits far better than its own notes played backwards (0.59-0.84 on real songs, 0.99-1.02 for other songs).
const MAX_REVERSED_RATIO = 0.92
const NO_MATCH = 'This sheet music does not follow the singing in this recording. Check that it is the same song.'
const MAJOR_SCALE = [0, 2, 4, 5, 7, 9, 11] as const
const KEY_PC: Record<string, number> = {
  C: 0, 'B#': 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, Fb: 4,
  F: 5, 'E#': 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11, Cb: 11,
}
const KEY_SIG_ALTERS: Record<string, Record<string, number>> = {
  C: {}, G: { F: 1 }, D: { F: 1, C: 1 }, A: { F: 1, C: 1, G: 1 },
  E: { F: 1, C: 1, G: 1, D: 1 }, B: { F: 1, C: 1, G: 1, D: 1, A: 1 },
  'F#': { F: 1, C: 1, G: 1, D: 1, A: 1, E: 1 }, 'C#': { F: 1, C: 1, G: 1, D: 1, A: 1, E: 1, B: 1 },
  F: { B: -1 }, Bb: { B: -1, E: -1 }, Eb: { B: -1, E: -1, A: -1 },
  Ab: { B: -1, E: -1, A: -1, D: -1 }, Db: { B: -1, E: -1, A: -1, D: -1, G: -1 },
  Gb: { B: -1, E: -1, A: -1, D: -1, G: -1, C: -1 }, Cb: { B: -1, E: -1, A: -1, D: -1, G: -1, C: -1, F: -1 },
}
const STEP_PC: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }
const STAFF_DUR: Record<string, number> = { w: 4, h: 2, q: 1, e: 0.5, s: 0.25, t: 0.125 }

/** Round a numeric timestamp in seconds to 1 ms precision. */
function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000
}

/** Clamp a numeric value inside [lo, hi]. */
function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value))
}

/** Return the median of a non-empty numeric array. */
function median(values: readonly number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[sorted.length >> 1]!
}

/** Detect supported sheet-music file formats from a file name. */
export function isScoreFileName(name: string): 'eop' | 'mid' | 'pdf' | null {
  const ext = name.trim().toLowerCase().match(/\.([a-z0-9]+)$/)?.[1]
  if (ext === 'eop') return 'eop'
  if (ext === 'mid' || ext === 'midi') return 'mid'
  if (ext === 'pdf') return 'pdf'
  return null
}

/** Estimate sung syllable units for a whole lyric line in any script (follows Karaoke.tsx without importing React). */
function countSyllables(text: string): number {
  const trimmed = text.trim()
  if (!trimmed) return 0
  const cjk = trimmed.match(CJK_GLOBAL_RE)?.length ?? 0
  const latinWords = trimmed.replace(CJK_GLOBAL_RE, ' ').trim().split(/\s+/).filter(Boolean)
  let latin = 0
  for (const raw of latinWords) {
    const w = raw.normalize('NFD').toLowerCase().replace(/[^a-z]/g, '')
    if (!w) {
      // Cyrillic, Greek and other alphabets average a little over two letters per syllable.
      const letters = raw.match(/\p{L}/gu)?.length ?? 0
      if (letters) latin += Math.max(1, Math.round(letters / 2.3))
      continue
    }
    if (w.length <= 3) { latin += 1; continue }
    const cleaned = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '')
    latin += Math.max(1, cleaned.match(/[aeiouy]{1,2}/g)?.length ?? 1)
  }
  return Math.max(1, cjk + latin)
}

/** Split one lyric line into display tokens with trailing spaces attached so joining matches line text exactly. */
function lyricUnits(text: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (/\s/.test(ch)) {
      let j = i
      while (j < text.length && /\s/.test(text[j]!)) j++
      const ws = text.slice(i, j)
      if (out.length) out[out.length - 1] += ws
      i = j
      continue
    }
    if (CJK_RE.test(ch)) {
      let j = i + 1
      while (j < text.length && /[\p{P}\p{S}]/u.test(text[j]!) && !CJK_RE.test(text[j]!)) j++
      out.push(text.slice(i, j))
      i = j
      continue
    }
    let j = i
    while (j < text.length && !/\s/.test(text[j]!) && !CJK_RE.test(text[j]!)) j++
    out.push(text.slice(i, j))
    i = j
  }
  return out.filter((t) => t.trim().length > 0)
}

/**
 * Loudness for a note whose score gives none: the first beat of a bar strongest, then the middle one, as Everyone Piano writes it.
 * beat counts from the start of a bar, in the beats of the meter.
 */
function beatStress(beat: number, meter: [number, number]): number {
  const at = Math.floor(beat + 0.02) % meter[0]
  return at === 0 ? 114 : meter[0] > 3 && at === meter[0] / 2 ? 104 : 93
}

/** Resolve strictly monophonic skyline melody from right-hand notes, moving lower chord tones to accompaniment. */
function skylineSplit(rhRaw: Note[], lhRaw: Note[]): { melody: Note[]; accompaniment: Note[] } {
  const rh = rhRaw
    .filter((n) => Number.isFinite(n.start) && Number.isFinite(n.end) && Number.isFinite(n.midi) && n.end - n.start >= 0.02)
    .map((n) => ({ ...n, start: roundMs(Math.max(0, n.start)), end: roundMs(Math.max(0, n.end)), midi: Math.round(n.midi) }))
    .sort((a, b) => a.start - b.start || b.midi - a.midi || b.end - a.end)
  const acc: Note[] = lhRaw
    .filter((n) => Number.isFinite(n.start) && Number.isFinite(n.end) && Number.isFinite(n.midi) && n.end - n.start >= 0.02)
    .map((n) => ({ ...n, start: roundMs(Math.max(0, n.start)), end: roundMs(Math.max(0, n.end)), midi: Math.round(n.midi) }))

  const melody: Note[] = []
  for (const next of rh) {
    const cur = melody[melody.length - 1]
    if (!cur || next.start >= cur.end - 0.005) {
      if (cur && next.start < cur.end) cur.end = next.start
      if (!cur || cur.end - cur.start >= 0.02) melody.push({ ...next })
      else melody[melody.length - 1] = { ...next }
      continue
    }
    if (next.midi > cur.midi) {
      if (next.start - cur.start >= 0.03) {
        cur.end = next.start
        melody.push({ ...next })
      } else {
        acc.push({ ...cur })
        melody[melody.length - 1] = { ...next }
      }
    } else if (next.midi === cur.midi) {
      if (next.start - cur.start >= 0.03) {
        cur.end = next.start
        melody.push({ ...next })
      } else {
        cur.end = Math.max(cur.end, next.end)
      }
    } else {
      acc.push({ ...next })
    }
  }
  for (let i = 0; i < melody.length - 1; i++) {
    if (melody[i]!.end > melody[i + 1]!.start) melody[i]!.end = melody[i + 1]!.start
  }
  const cleanMelody = melody.filter((n) => n.end - n.start >= 0.02)
  acc.sort((a, b) => a.start - b.start || a.midi - b.midi)
  return { melody: cleanMelody, accompaniment: acc }
}

/** Decode a null-terminated GBK or ASCII byte slice cleanly. */
function decodeFixedText(bytes: Uint8Array, encoding: 'gbk' | 'latin1'): string {
  let end = bytes.indexOf(0)
  if (end < 0) end = bytes.length
  if (end === 0) return ''
  const slice = bytes.subarray(0, end)
  try {
    return new TextDecoder(encoding === 'gbk' ? 'gbk' : 'utf-8').decode(slice).replace(/\0+/g, '').trim()
  } catch {
    return Array.from(slice, (c) => String.fromCharCode(c)).join('').replace(/\0+/g, '').trim()
  }
}

/** Resolve title and artist from embedded score metadata with filename fallback (supporting Title-Artist filenames). */
function resolveMetadata(rawTitle: string, rawArtist: string, fileName: string): { title: string; artist: string } {
  let title = GENERIC_NAME_RE.test(rawTitle.trim()) ? '' : rawTitle.trim()
  let artist = GENERIC_NAME_RE.test(rawArtist.trim()) ? '' : rawArtist.trim()
  const base = fileName.replace(/^.*[/\\]/, '').replace(/\.[^.]+$/, '').trim()
  if (title && !artist && base) {
    const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const stripped = base
      .replace(new RegExp(`^${escaped}\\s*[-–—―－_]+\\s*`, 'i'), '')
      .replace(new RegExp(`\\s*[-–—―－_]+\\s*${escaped}$`, 'i'), '')
      .trim()
    if (stripped && stripped !== base && !GENERIC_NAME_RE.test(stripped)) artist = stripped
  }
  if (!title || !artist) {
    const guessed = inferSong(base)
    if (!title) title = guessed.title || base || 'Untitled Score'
    if (!artist && guessed.artist && guessed.artist.toLowerCase() !== title.toLowerCase()) artist = guessed.artist
  }
  return { title, artist }
}

/** Parse an Everyone Piano (.eop) binary score into monophonic RH melody and LH chord accompaniment. */
export function readEop(bytes: Uint8Array, fileName = ''): ParsedScore {
  if (bytes.length < 472) throw new Error('This file is too short to be a valid .eop score.')
  const buf = new Uint8Array(bytes.length)
  for (let i = 0; i < bytes.length; i++) {
    const m = i & 31
    buf[i] = bytes[i]! ^ (0x71 + (m >> 2) + (m & 3))
  }
  const magic = String.fromCharCode(...buf.subarray(0, 13))
  if (magic !== 'EveryonePiano') throw new Error('Unrecognized .eop header. Expected an Everyone Piano score file.')

  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const timeNum = clamp(view.getUint32(20, true) || 4, 1, 16)
  const timeDen = clamp(view.getUint32(24, true) || 4, 1, 16)
  const bpm = clamp(view.getUint32(28, true) || 80, 30, 240)
  const keymapBytes = view.getUint32(40, true)
  const eventBytes = view.getUint32(44, true)
  // One 388-byte title block per language follows the fixed header, so the key map starts at a different place in each file.
  const languages = view.getUint32(32, true)
  const keymapAt = 52 + languages * 388
  if (keymapBytes < 32 || (keymapBytes - 32) % 42 !== 0 || eventBytes < 16 || eventBytes % 16 !== 0 || keymapAt + keymapBytes + eventBytes > buf.length) {
    throw new Error('This .eop file has an unsupported layout or is truncated.')
  }

  const names = Array.from({ length: languages }, (_, i) => {
    const o = 52 + i * 388
    const chinese = view.getUint32(o + 384, true) === 0x0804
    const encoding = chinese ? 'gbk' : 'latin1'
    return { chinese, title: decodeFixedText(buf.subarray(o + 256, o + 320), encoding), author: decodeFixedText(buf.subarray(o + 320, o + 384), encoding) }
  }).sort((a, b) => Number(b.chinese) - Number(a.chinese))
  const { title, artist } = resolveMetadata(names.find((n) => n.title)?.title ?? '', names.find((n) => n.author)?.author ?? '', fileName)

  const keyMap = new Map<number, { hand: number; cmd: number; midi: number }>()
  const keyCount = (keymapBytes - 32) / 42
  for (let i = 0; i < keyCount; i++) {
    const o = keymapAt + 32 + i * 42
    keyMap.set(view.getUint32(o + 4, true), {
      hand: view.getUint32(o + 8, true) === 0 ? 0 : 1,
      cmd: buf[o + 33]!,
      midi: buf[o + 34]!,
    })
  }

  const evStart = keymapAt + keymapBytes
  const evCount = eventBytes / 16
  const rawEvents: { time: number; status: number; code: number; velocity: number; idx: number }[] = []
  let endSec = 0
  for (let i = 0; i < evCount; i++) {
    const o = evStart + i * 16
    const tMs = view.getFloat64(o, true)
    const status = buf[o + 8]!
    const code = buf[o + 9]!
    if (!Number.isFinite(tMs) || tMs < 0) continue
    const t = tMs / 1000
    if (status === 0) {
      endSec = Math.max(endSec, t)
      break
    }
    if (status === 0x90 || status === 0x80) {
      rawEvents.push({ time: t, status, code, velocity: buf[o + 10]!, idx: i })
      if (t > endSec) endSec = t
    }
  }
  rawEvents.sort((a, b) => a.time - b.time || a.idx - b.idx)

  let transposeShift = 0
  const oct: [number, number] = [0, 0]
  const held = new Map<number, { start: number; midi: number; hand: number; velocity: number }>()
  const rhRaw: Note[] = []
  const lhRaw: Note[] = []
  for (const ev of rawEvents) {
    const entry = keyMap.get(ev.code)
    if (!entry) continue
    if (entry.cmd !== 0) {
      if (ev.status === 0x90) {
        if (entry.cmd === 1) transposeShift = clamp(transposeShift + 1, -12, 12)
        else if (entry.cmd === 2) transposeShift = clamp(transposeShift - 1, -12, 12)
        else if (entry.cmd === 3) oct[1] = clamp(oct[1] + 1, -3, 3)
        else if (entry.cmd === 4) oct[1] = clamp(oct[1] - 1, -3, 3)
        else if (entry.cmd === 5) oct[0] = clamp(oct[0] + 1, -3, 3)
        else if (entry.cmd === 6) oct[0] = clamp(oct[0] - 1, -3, 3)
      }
      continue
    }
    if (entry.midi <= 0) continue
    if (ev.status === 0x90) {
      const prev = held.get(ev.code)
      if (prev && ev.time - prev.start >= 0.02) {
        ;(prev.hand === 0 ? rhRaw : lhRaw).push({ start: prev.start, end: ev.time, midi: prev.midi, velocity: prev.velocity })
      }
      const midi = clamp(entry.midi + transposeShift + 12 * oct[entry.hand === 0 ? 0 : 1], 21, 108)
      held.set(ev.code, { start: ev.time, midi, hand: entry.hand, velocity: ev.velocity })
    } else {
      const prev = held.get(ev.code)
      if (prev) {
        if (ev.time - prev.start >= 0.02) {
          ;(prev.hand === 0 ? rhRaw : lhRaw).push({ start: prev.start, end: ev.time, midi: prev.midi, velocity: prev.velocity })
        }
        held.delete(ev.code)
      }
    }
  }
  for (const prev of held.values()) {
    if (endSec - prev.start >= 0.02) {
      ;(prev.hand === 0 ? rhRaw : lhRaw).push({ start: prev.start, end: endSec, midi: prev.midi, velocity: prev.velocity })
    }
  }
  // Older files store no loudness. Their first bar starts 2 s into the file.
  for (const n of [...rhRaw, ...lhRaw]) n.velocity ||= beatStress((n.start - 2) * (bpm / 60) * (timeDen / 4), [timeNum, timeDen])
  const { melody, accompaniment } = skylineSplit(rhRaw, lhRaw)
  if (!melody.length) throw new Error('No playable melody notes were found in this .eop file.')
  const lastEnd = Math.max(
    endSec,
    melody[melody.length - 1]?.end ?? 0,
    accompaniment.reduce((m, n) => Math.max(m, n.end), 0),
  )
  return {
    format: 'eop', title, artist, bpm, meter: [timeNum, timeDen],
    melody, accompaniment, duration: roundMs(lastEnd + 0.8),
  }
}

/** Parse a Standard MIDI File (.mid/.midi, Format 0 or 1) into monophonic lead melody and accompaniment notes. */
export function readMidi(bytes: Uint8Array, fileName = ''): ParsedScore {
  if (bytes.length < 14) throw new Error('This file is too short to be a valid MIDI file.')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== 'MThd') throw new Error('Unrecognized MIDI header.')
  const headerLen = view.getUint32(4, false)
  const format = view.getUint16(8, false)
  const nTracks = view.getUint16(10, false)
  const division = view.getInt16(12, false)
  if (format > 1 || division <= 0 || nTracks < 1) throw new Error('Unsupported MIDI format or SMPTE time division.')

  let pos = 8 + headerLen
  const tempos: { tick: number; usPerQuarter: number }[] = [{ tick: 0, usPerQuarter: 500000 }]
  let meter: [number, number] = [4, 4]
  let metaTitle = ''
  const tracks: { name: string; notes: { startTick: number; endTick: number; midi: number; velocity: number }[] }[] = []

  const readVlq = (limit: number): number => {
    let val = 0
    for (let k = 0; k < 4 && pos < limit; k++) {
      const b = bytes[pos++]!
      val = (val << 7) | (b & 0x7f)
      if ((b & 0x80) === 0) break
    }
    return val
  }

  for (let tr = 0; tr < nTracks && pos + 8 <= bytes.length; tr++) {
    const id = String.fromCharCode(...bytes.subarray(pos, pos + 4))
    const len = view.getUint32(pos + 4, false)
    pos += 8
    const end = Math.min(bytes.length, pos + len)
    if (id !== 'MTrk') { pos = end; continue }
    let tick = 0
    let running = 0
    let name = ''
    const active = new Map<number, { startTick: number; velocity: number }[]>()
    const notes: { startTick: number; endTick: number; midi: number; velocity: number }[] = []
    while (pos < end) {
      tick += readVlq(end)
      if (pos >= end) break
      let status = bytes[pos]!
      if (status < 0x80) {
        if (!running) break
        status = running
      } else {
        pos++
        if (status < 0xf0) running = status
      }
      if (status === 0xff) {
        if (pos >= end) break
        const metaType = bytes[pos++]!
        const metaLen = readVlq(end)
        const dataEnd = Math.min(end, pos + metaLen)
        if (metaType === 0x03 && metaLen > 0) {
          const text = decodeFixedText(bytes.subarray(pos, dataEnd), 'latin1')
          if (!name) name = text
          if (!metaTitle && tr === 0) metaTitle = text
        } else if (metaType === 0x51 && dataEnd - pos === 3) {
          const us = (bytes[pos]! << 16) | (bytes[pos + 1]! << 8) | bytes[pos + 2]!
          if (us > 0) tempos.push({ tick, usPerQuarter: us })
        } else if (metaType === 0x58 && dataEnd - pos >= 2) {
          meter = [clamp(bytes[pos]!, 1, 16), clamp(1 << bytes[pos + 1]!, 1, 16)]
        }
        pos = dataEnd
      } else if (status === 0xf0 || status === 0xf7) {
        const syxLen = readVlq(end)
        pos = Math.min(end, pos + syxLen)
      } else {
        const hi = status & 0xf0
        const ch = status & 0x0f
        const dataLen = hi === 0xc0 || hi === 0xd0 ? 1 : 2
        if (pos + dataLen > end) { pos = end; break }
        const d1 = bytes[pos++]!
        const d2 = dataLen === 2 ? bytes[pos++]! : 0
        if (ch !== 9 && (hi === 0x90 || hi === 0x80)) {
          const key = (ch << 7) | d1
          if (hi === 0x90 && d2 > 0) {
            const stack = active.get(key)
            const strike = { startTick: tick, velocity: d2 }
            if (stack) stack.push(strike)
            else active.set(key, [strike])
          } else {
            const stack = active.get(key)
            const strike = stack?.shift()
            if (strike && tick > strike.startTick) notes.push({ ...strike, endTick: tick, midi: d1 })
          }
        }
      }
    }
    if (notes.length) tracks.push({ name, notes })
    pos = end
  }

  tempos.sort((a, b) => a.tick - b.tick)
  const tempoPts: { tick: number; sec: number; usPerQuarter: number }[] = []
  let accSec = 0, lastTick = 0, lastUs = 500000
  for (const t of tempos) {
    if (t.tick > lastTick) accSec += ((t.tick - lastTick) / division) * (lastUs / 1e6)
    if (tempoPts.length && tempoPts[tempoPts.length - 1]!.tick === t.tick) {
      tempoPts[tempoPts.length - 1] = { tick: t.tick, sec: accSec, usPerQuarter: t.usPerQuarter }
    } else {
      tempoPts.push({ tick: t.tick, sec: accSec, usPerQuarter: t.usPerQuarter })
    }
    lastTick = t.tick
    lastUs = t.usPerQuarter
  }
  const tickToSec = (tk: number): number => {
    let seg = tempoPts[0]!
    for (let i = 1; i < tempoPts.length; i++) {
      if (tempoPts[i]!.tick <= tk) seg = tempoPts[i]!
      else break
    }
    return seg.sec + ((tk - seg.tick) / division) * (seg.usPerQuarter / 1e6)
  }

  const converted = tracks.map((t) => ({
    name: t.name,
    notes: t.notes.map((n) => ({ start: tickToSec(n.startTick), end: tickToSec(n.endTick), midi: n.midi, velocity: n.velocity })),
  }))
  if (!converted.length) throw new Error('No pitched notes were found in this MIDI file.')

  let leadIdx = converted.findIndex((t) => /vocal|melody|lead|voice|right|\brh\b/i.test(t.name))
  if (leadIdx < 0) {
    const maxCount = Math.max(...converted.map((t) => t.notes.length))
    let bestMed = -Infinity
    for (let i = 0; i < converted.length; i++) {
      const tr = converted[i]!
      if (tr.notes.length < maxCount * 0.15) continue
      const med = median(tr.notes.map((n) => n.midi))
      if (med >= 48 && med <= 88 && med > bestMed) { bestMed = med; leadIdx = i }
    }
    if (leadIdx < 0) leadIdx = 0
  }
  const rhRaw = converted[leadIdx]!.notes
  const lhRaw = converted.filter((_, i) => i !== leadIdx).flatMap((t) => t.notes)
  const { melody, accompaniment } = skylineSplit(rhRaw, lhRaw)
  if (!melody.length) throw new Error('No playable melody notes were found in this MIDI file.')

  const bpm = clamp(Math.round(60_000_000 / tempoPts[0]!.usPerQuarter), 30, 240)
  const lastEnd = Math.max(
    melody[melody.length - 1]?.end ?? 0,
    accompaniment.reduce((m, n) => Math.max(m, n.end), 0),
  )
  const { title, artist } = resolveMetadata(metaTitle, '', fileName)
  return { format: 'mid', title, artist, bpm, meter, melody, accompaniment, duration: roundMs(lastEnd + 0.8) }
}

/** Split a measure token string into top-level tokens while preserving [chords] and (3 triplets). */
function splitMeasureTokens(src: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < src.length) {
    while (i < src.length && /[\s,|]/.test(src[i]!)) i++
    if (i >= src.length) break
    const ch = src[i]!
    if (ch === '[' || ch === '(') {
      const close = ch === '[' ? ']' : ')'
      const end = src.indexOf(close, i + 1)
      if (end < 0) { out.push(src.slice(i)); break }
      let tail = end + 1
      while (tail < src.length && !/[\s,|]/.test(src[tail]!)) tail++
      out.push(src.slice(i, tail))
      i = tail
    } else {
      let j = i
      while (j < src.length && !/[\s,|]/.test(src[j]!)) j++
      out.push(src.slice(i, j))
      i = j
    }
  }
  return out
}

interface BeatNote { beat: number; beats: number; midi: number; tied?: boolean; velocity?: number }

/** Parse one Jianpu or Staff measure token stream into beat-relative notes. */
function parseMeasureVoice(
  src: string,
  notation: 'jianpu' | 'staff',
  keyName: string,
  baseBeat: number,
  carryTie: Map<number, BeatNote>,
): { notes: BeatNote[]; beats: number; badTokens: number } {
  const tokens = splitMeasureTokens(src)
  const notes: BeatNote[] = []
  const keyPc = KEY_PC[keyName] ?? 0
  const sigAlters = KEY_SIG_ALTERS[keyName] ?? {}
  const barAcc = new Map<string, number>()
  let cursor = 0
  let badTokens = 0
  let lastGroup: BeatNote[] = []

  const parseAtom = (tok: string, scale: number, chordSuffix?: string): boolean => {
    if (notation === 'jianpu') {
      if (tok === '-') {
        const add = 1 * scale
        for (const n of lastGroup) n.beats += add
        cursor += add
        return true
      }
      if (tok.startsWith('[')) {
        const close = tok.indexOf(']')
        if (close < 0) return false
        const inner = tok.slice(1, close).trim().split(/\s+/).filter(Boolean)
        const suf = tok.slice(close + 1)
        const group: BeatNote[] = []
        let dur = 0
        for (const part of inner) {
          const m = part.match(/^([#bn]?)([1-7])(['’]*)(,*)([_]*)(\.?)(~?)$/)
          if (!m) { badTokens++; continue }
          const accSym = m[1]!, deg = Number(m[2]!), up = m[3]!.length, dn = m[4]!.length
          const und = (m[5]! + suf.replace(/[^_]/g, '')).length
          const dot = Boolean(m[6] || suf.includes('.'))
          const tie = Boolean(m[7] || suf.includes('~'))
          const k = `${deg}:${up - dn}`
          if (accSym) barAcc.set(k, accSym === '#' ? 1 : accSym === 'b' ? -1 : 0)
          const alter = barAcc.get(k) ?? 0
          const midi = clamp(60 + keyPc + MAJOR_SCALE[deg - 1]! + alter + 12 * (up - dn), 21, 108)
          const b = Math.pow(0.5, und) * (dot ? 1.5 : 1) * scale
          dur = Math.max(dur, b)
          const tied = carryTie.get(midi)
          if (tied) {
            tied.beats += b
            if (!tie) carryTie.delete(midi)
            group.push(tied)
          } else {
            const bn: BeatNote = { beat: baseBeat + cursor, beats: b, midi, tied: tie }
            notes.push(bn)
            group.push(bn)
            if (tie) carryTie.set(midi, bn)
          }
        }
        if (dur > 0) { cursor += dur; lastGroup = group; return true }
        return false
      }
      const m = tok.match(/^([#bn]?)(0|[1-7])(['’]*)(,*)([_]*)(\.?)(~?)$/)
      if (!m) return false
      const accSym = m[1]!, deg = Number(m[2]!), up = m[3]!.length, dn = m[4]!.length
      const und = m[5]!.length, dot = Boolean(m[6]), tie = Boolean(m[7])
      const b = Math.pow(0.5, und) * (dot ? 1.5 : 1) * scale
      if (deg === 0) {
        cursor += b
        lastGroup = []
        return true
      }
      const k = `${deg}:${up - dn}`
      if (accSym) barAcc.set(k, accSym === '#' ? 1 : accSym === 'b' ? -1 : 0)
      const alter = barAcc.get(k) ?? 0
      const midi = clamp(60 + keyPc + MAJOR_SCALE[deg - 1]! + alter + 12 * (up - dn), 21, 108)
      const tied = carryTie.get(midi)
      if (tied) {
        tied.beats += b
        if (!tie) carryTie.delete(midi)
        lastGroup = [tied]
      } else {
        const bn: BeatNote = { beat: baseBeat + cursor, beats: b, midi, tied: tie }
        notes.push(bn)
        lastGroup = [bn]
        if (tie) carryTie.set(midi, bn)
      }
      cursor += b
      return true
    }

    // Staff notation.
    if (tok.startsWith('[')) {
      const close = tok.indexOf(']')
      if (close < 0) return false
      const inner = tok.slice(1, close).trim().split(/\s+/).filter(Boolean)
      const suf = tok.slice(close + 1)
      const sm = suf.match(/^(w|h|q|e|s|t)(\.*)(~?)$/i)
      if (!sm) return false
      const baseDur = STAFF_DUR[sm[1]!.toLowerCase()] ?? 1
      const dots = sm[2]!.length
      const tie = Boolean(sm[3])
      const b = baseDur * (2 - Math.pow(0.5, dots)) * scale
      const group: BeatNote[] = []
      for (const part of inner) {
        const pm = part.match(/^([A-Ga-g])([#bn]?)(-?\d)$/)
        if (!pm) { badTokens++; continue }
        const step = pm[1]!.toUpperCase(), accSym = pm[2]!, oct = Number(pm[3]!)
        const k = `${step}:${oct}`
        if (accSym) barAcc.set(k, accSym === '#' ? 1 : accSym === 'b' ? -1 : 0)
        const alter = barAcc.has(k) ? barAcc.get(k)! : (sigAlters[step] ?? 0)
        const midi = clamp(12 * (oct + 1) + (STEP_PC[step] ?? 0) + alter, 21, 108)
        const tied = carryTie.get(midi)
        if (tied) {
          tied.beats += b
          if (!tie) carryTie.delete(midi)
          group.push(tied)
        } else {
          const bn: BeatNote = { beat: baseBeat + cursor, beats: b, midi, tied: tie }
          notes.push(bn)
          group.push(bn)
          if (tie) carryTie.set(midi, bn)
        }
      }
      cursor += b
      lastGroup = group
      return group.length > 0
    }
    const effective = chordSuffix ? tok + chordSuffix : tok
    const m = effective.match(/^(?:([A-Ga-g])([#bn]?)(-?\d)|([rR]))(w|h|q|e|s|t)(\.*)(~?)$/)
    if (!m) return false
    const baseDur = STAFF_DUR[m[5]!.toLowerCase()] ?? 1
    const dots = m[6]!.length
    const tie = Boolean(m[7])
    const b = baseDur * (2 - Math.pow(0.5, dots)) * scale
    if (m[4]) {
      cursor += b
      lastGroup = []
      return true
    }
    const step = m[1]!.toUpperCase(), accSym = m[2]!, oct = Number(m[3]!)
    const k = `${step}:${oct}`
    if (accSym) barAcc.set(k, accSym === '#' ? 1 : accSym === 'b' ? -1 : 0)
    const alter = barAcc.has(k) ? barAcc.get(k)! : (sigAlters[step] ?? 0)
    const midi = clamp(12 * (oct + 1) + (STEP_PC[step] ?? 0) + alter, 21, 108)
    const tied = carryTie.get(midi)
    if (tied) {
      tied.beats += b
      if (!tie) carryTie.delete(midi)
      lastGroup = [tied]
    } else {
      const bn: BeatNote = { beat: baseBeat + cursor, beats: b, midi, tied: tie }
      notes.push(bn)
      lastGroup = [bn]
      if (tie) carryTie.set(midi, bn)
    }
    cursor += b
    return true
  }

  /** Parse one token, then drop ties the next note did not continue, such as slurs read as ties. */
  const parseToken = (tok: string, scale: number): void => {
    if (!parseAtom(tok, scale)) badTokens++
    else for (const [midi, note] of carryTie) if (!lastGroup.includes(note)) carryTie.delete(midi)
  }

  for (const tok of tokens) {
    if (tok.startsWith('(') && tok.endsWith(')')) {
      const inner = tok.slice(1, -1).trim().split(/\s+/).filter(Boolean)
      const n = Number(inner[0])
      const scale = n === 3 ? 2 / 3 : n === 5 ? 4 / 5 : 1
      const items = Number.isFinite(n) && n >= 2 ? inner.slice(1) : inner
      for (const sub of items) parseToken(sub, scale)
    } else {
      parseToken(tok, 1)
    }
  }
  return { notes, beats: cursor, badTokens }
}

interface RawPdfMeasure {
  melody?: unknown; accompaniment?: unknown; lyrics?: unknown
  key?: unknown; meter?: unknown; startRepeat?: unknown; endRepeat?: unknown; volta?: unknown
}

/** Deterministically compile Gemini's compact measure-token JSON from a PDF score into a validated ParsedScore. */
export function compilePdfScore(raw: unknown, fileName = ''): ParsedScore {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid PDF score response.')
  const obj = raw as Record<string, unknown>
  if (obj.legible === false) throw new Error('This PDF could not be read as sheet music.')
  const notation = obj.notation === 'staff' ? 'staff' : 'jianpu'
  const rawMeasures = Array.isArray(obj.measures) ? (obj.measures as RawPdfMeasure[]) : []
  if (!rawMeasures.length || rawMeasures.length > 400) throw new Error('No readable sheet-music measures were found in this PDF.')

  const parseMeter = (m: unknown, fallback: [number, number]): [number, number] => {
    if (typeof m !== 'string') return fallback
    const hit = m.trim().match(/^(\d{1,2})\s*\/\s*(\d{1,2})$/)
    if (!hit) return fallback
    return [clamp(Number(hit[1]), 1, 16), clamp(Number(hit[2]), 1, 16)]
  }
  const openKey = typeof obj.key === 'string' && obj.key.trim() in KEY_PC ? obj.key.trim() : 'C'
  const openMeter = parseMeter(obj.meter, [4, 4])
  const rawTempo = typeof obj.tempo === 'number' && Number.isFinite(obj.tempo) ? obj.tempo : 0
  const unitMult = obj.tempoUnit === 'dottedQuarter' ? 1.5 : obj.tempoUnit === 'half' ? 2 : obj.tempoUnit === 'eighth' ? 0.5 : 1
  const bpm = rawTempo > 0 ? clamp(Math.round(rawTempo * unitMult), 30, 240) : 80

  // Unfold simple :|| repeats with optional volta 1/2 endings, capped at 2.5x written length.
  // A new start-repeat, a finished repeat, or the bar after a second ending begins a fresh section at pass 1.
  const unfolded: RawPdfMeasure[] = []
  const maxOut = Math.min(600, Math.ceil(rawMeasures.length * 2.5))
  let repeatStart = 0
  let pass = 1
  let secondEnding = false
  const doneRepeats = new Set<number>()
  for (let i = 0; i < rawMeasures.length && unfolded.length < maxOut; i++) {
    const m = rawMeasures[i]!
    const volta = typeof m.volta === 'number' ? Math.round(m.volta) : 0
    if ((m.startRepeat === true && i > repeatStart) || (secondEnding && volta !== 2)) {
      repeatStart = i
      pass = 1
    }
    secondEnding = false
    if (volta > 0 && volta !== pass) continue
    unfolded.push(m)
    if (m.endRepeat === true && !doneRepeats.has(i)) {
      doneRepeats.add(i)
      pass = 2
      i = repeatStart - 1
    } else if (m.endRepeat === true) {
      repeatStart = i + 1
      pass = 1
    } else {
      secondEnding = volta === 2
    }
  }

  let curKey = openKey
  let curMeter = openMeter
  let beatCursor = 0
  let flaggedMeasures = 0
  const rhBeatNotes: BeatNote[] = []
  const lhBeatNotes: BeatNote[] = []
  const rhTie = new Map<number, BeatNote>()
  const lhTie = new Map<number, BeatNote>()
  const lyricBuf: string[] = []

  for (let i = 0; i < unfolded.length; i++) {
    const m = unfolded[i]!
    if (typeof m.key === 'string' && m.key.trim() in KEY_PC) curKey = m.key.trim()
    curMeter = parseMeter(m.meter, curMeter)
    const barBeats = curMeter[0] * (4 / curMeter[1])
    const melStr = typeof m.melody === 'string' ? m.melody : ''
    const mel = parseMeasureVoice(melStr, notation, curKey, beatCursor, rhTie)
    const stepBeats = mel.beats > 0 ? mel.beats : barBeats
    // A short first bar is a pickup: it holds the last beats of a bar.
    const pickup = i === 0 ? Math.max(0, barBeats - stepBeats) : 0
    const stress = (notes: BeatNote[]) => notes.map((n) => Object.assign(n, { velocity: beatStress((n.beat - beatCursor + pickup) * (curMeter[1] / 4), curMeter) }))
    rhBeatNotes.push(...stress(mel.notes))
    if (typeof m.accompaniment === 'string' && m.accompaniment.trim()) {
      const acc = parseMeasureVoice(m.accompaniment, notation, curKey, beatCursor, lhTie)
      lhBeatNotes.push(...stress(acc.notes))
    }
    if (typeof m.lyrics === 'string' && m.lyrics.trim()) {
      for (const seg of m.lyrics.split(/\r?\n|\//)) {
        const cleaned = seg.trim()
        if (cleaned) lyricBuf.push(cleaned)
      }
    }
    const isInterior = i > 0 && i < unfolded.length - 1
    if (mel.badTokens > 0 || (isInterior && Math.abs(mel.beats - barBeats) > 0.35)) flaggedMeasures++
    beatCursor += stepBeats
  }

  if (unfolded.length >= 4 && flaggedMeasures / unfolded.length > 0.35) {
    throw new Error('This PDF could not be read reliably. Try a clearer score PDF or an .eop / .mid file.')
  }
  const secPerBeat = 60 / bpm
  const toSec = (list: BeatNote[]): Note[] =>
    list.map((n) => ({ start: roundMs(n.beat * secPerBeat), end: roundMs((n.beat + Math.max(0.05, n.beats)) * secPerBeat), midi: n.midi, velocity: n.velocity }))
  const { melody, accompaniment } = skylineSplit(toSec(rhBeatNotes), toSec(lhBeatNotes))
  if (melody.length < 4) throw new Error('Too few readable melody notes were found in this PDF.')

  const lastEnd = Math.max(
    beatCursor * secPerBeat,
    melody[melody.length - 1]?.end ?? 0,
    accompaniment.reduce((m, n) => Math.max(m, n.end), 0),
  )
  const rawTitle = typeof obj.title === 'string' ? obj.title : ''
  const rawArtist = typeof obj.artist === 'string' ? obj.artist : ''
  const { title, artist } = resolveMetadata(rawTitle, rawArtist, fileName)
  return {
    format: 'pdf', title, artist, bpm, meter: openMeter,
    melody, accompaniment, duration: roundMs(lastEnd + 0.8),
    ...(lyricBuf.length ? { lyrics: lyricBuf } : {}),
    ...(flaggedMeasures ? { flaggedMeasures } : {}),
  }
}

/** Segment a monophonic score melody into breath-sized 1–4 bar practice phrases without clipping any note. */
export function scorePhrases(melody: Note[], bpm: number, meter: [number, number], duration: number): Phrase[] {
  if (!melody.length) return []
  const beatSec = 60 / clamp(bpm || 80, 30, 240)
  const barSec = beatSec * meter[0] * (4 / meter[1])
  const maxSpan = barSec * 4

  // 1. Initial cuts at clear musical rests (>= 0.45 beat).
  const chunks: Note[][] = [[melody[0]!]]
  for (let i = 1; i < melody.length; i++) {
    const prev = melody[i - 1]!, cur = melody[i]!
    if (cur.start - prev.end >= 0.45 * beatSec) chunks.push([cur])
    else chunks[chunks.length - 1]!.push(cur)
  }

  // 2. Recursively split any chunk longer than 4 bars at its strongest interior held note or rest.
  const splitLong = (seg: Note[]): Note[][] => {
    const span = seg[seg.length - 1]!.end - seg[0]!.start
    if (span <= maxSpan + 0.05 || seg.length < 4) return [seg]
    let bestIdx = -1, bestScore = -1
    const lo = Math.max(1, Math.floor(seg.length * 0.2))
    const hi = Math.min(seg.length - 2, Math.ceil(seg.length * 0.8))
    for (let i = lo; i <= hi; i++) {
      const n = seg[i]!, next = seg[i + 1]!
      const dur = n.end - n.start
      const gap = Math.max(0, next.start - n.end)
      const ioi = next.start - n.start
      const score = (dur / beatSec) * (1 + gap / beatSec) + (ioi >= 1.45 * beatSec ? 1.5 : 0)
      if (score > bestScore) { bestScore = score; bestIdx = i }
    }
    if (bestIdx < 0) return [seg]
    return [...splitLong(seg.slice(0, bestIdx + 1)), ...splitLong(seg.slice(bestIdx + 1))]
  }
  let segs = chunks.flatMap(splitLong)

  // 3. Merge tiny fragments (< 3 notes and < 0.9 bar) into the closer neighbor across a modest gap.
  const merged: Note[][] = []
  for (let i = 0; i < segs.length; i++) {
    const cur = segs[i]!
    const curSpan = cur[cur.length - 1]!.end - cur[0]!.start
    if (cur.length < 3 && curSpan < 0.9 * barSec && merged.length) {
      const prev = merged[merged.length - 1]!
      const gapPrev = cur[0]!.start - prev[prev.length - 1]!.end
      const next = segs[i + 1]
      const gapNext = next ? next[0]!.start - cur[cur.length - 1]!.end : Infinity
      if (gapPrev <= gapNext && gapPrev < 1.5 * beatSec && cur[cur.length - 1]!.end - prev[0]!.start <= maxSpan * 1.15) {
        prev.push(...cur)
        continue
      }
      if (next && gapNext < 1.5 * beatSec && next[next.length - 1]!.end - cur[0]!.start <= maxSpan * 1.15) {
        segs[i + 1] = [...cur, ...next]
        continue
      }
    }
    merged.push([...cur])
  }

  return merged.map((notes, i) => {
    const nextStart = merged[i + 1]?.[0]?.start
    const start = roundMs(i === 0 && notes[0]!.start < 1.5 ? 0 : notes[0]!.start)
    const end = roundMs(Math.min(nextStart ?? duration, Math.max(notes[notes.length - 1]!.end + beatSec, start + 0.2), duration))
    return { start, end, text: '', notes: notes.map((n) => ({ ...n })) }
  })
}

/** Assign c contiguous melody notes monotonically across K lyric units, grouping stepwise melismas. */
function buildWordCues(text: string, notes: readonly Note[], lineStart: number, lineEnd: number, beatSec: number): LyricWord[] {
  const units = lyricUnits(text)
  if (!units.length || !notes.length) return []
  const K = units.length
  const C = notes.length
  const words: LyricWord[] = []

  if (C === K) {
    for (let k = 0; k < K; k++) {
      const s = roundMs(Math.max(lineStart, notes[k]!.start))
      const e = roundMs(Math.min(lineEnd, k + 1 < K ? Math.min(notes[k + 1]!.start, Math.max(notes[k]!.end, s + 0.03)) : Math.max(notes[k]!.end, s + 0.03)))
      words.push({ text: units[k]!, start: s, end: Math.max(s + 0.01, e) })
    }
  } else if (C > K) {
    // DP partitioning C notes into K non-empty contiguous groups, favoring stepwise legato melismas.
    const INF = 1e9
    const dp = Array.from({ length: K + 1 }, () => new Float64Array(C + 1).fill(INF))
    const back = Array.from({ length: K + 1 }, () => new Int32Array(C + 1).fill(-1))
    dp[0]![0] = 0
    for (let k = 0; k < K; k++) {
      const sylWeight = Math.max(1, countSyllables(units[k]!))
      for (let i = k; i <= C - (K - k); i++) {
        const base = dp[k]![i]!
        if (base >= INF * 0.5) continue
        const maxLen = Math.min(C - i - (K - k - 1), Math.max(4, sylWeight * 3))
        let innerCost = 0
        for (let len = 1; len <= maxLen; len++) {
          if (len > 1) {
            const a = notes[i + len - 2]!, b = notes[i + len - 1]!
            const gap = Math.max(0, b.start - a.end)
            const step = Math.abs(b.midi - a.midi)
            innerCost += (gap > 0.15 * beatSec ? 4.0 : 0.25) + (step <= 3 ? 0.15 * step : 1.2 + 0.4 * step)
          }
          const lenPen = Math.abs(len - sylWeight) * 0.55
          const cand = base + innerCost + lenPen
          if (cand < dp[k + 1]![i + len]!) {
            dp[k + 1]![i + len] = cand
            back[k + 1]![i + len] = i
          }
        }
      }
    }
    const cuts: number[] = new Array(K + 1).fill(0)
    cuts[K] = C
    for (let k = K; k >= 1; k--) cuts[k - 1] = back[k]![cuts[k]!]! >= 0 ? back[k]![cuts[k]!]! : Math.floor(((k - 1) * C) / K)
    for (let k = 0; k < K; k++) {
      const a = notes[cuts[k]!]!, b = notes[Math.max(cuts[k]!, cuts[k + 1]! - 1)]!
      const s = roundMs(Math.max(lineStart, a.start))
      const nextNoteStart = cuts[k + 1]! < C ? notes[cuts[k + 1]!]!.start : lineEnd
      const e = roundMs(Math.min(lineEnd, nextNoteStart, Math.max(b.end, s + 0.03)))
      words.push({ text: units[k]!, start: s, end: Math.max(s + 0.01, e) })
    }
  } else {
    // Fewer notes than units: distribute units proportionally across total note span.
    const total = Math.max(0.05, notes[C - 1]!.end - notes[0]!.start)
    for (let k = 0; k < K; k++) {
      const s = roundMs(Math.max(lineStart, notes[0]!.start + (k / K) * total))
      const e = roundMs(Math.min(lineEnd, notes[0]!.start + ((k + 1) / K) * total))
      words.push({ text: units[k]!, start: s, end: Math.max(s + 0.01, e) })
    }
  }

  // Enforce strict monotonicity required by mapLines validation.
  for (let i = 1; i < words.length; i++) {
    if (words[i]!.start < words[i - 1]!.end) words[i]!.start = words[i - 1]!.end
    if (words[i]!.end <= words[i]!.start) words[i]!.end = roundMs(Math.min(lineEnd, words[i]!.start + 0.01))
  }
  return words.every((w, i) => w.end > w.start && (i === 0 || words[i - 1]!.end <= w.start + 0.001)) ? words : []
}

export interface PlacedLyrics {
  lines: LyricLine[]
  groups: ([number, number] | null)[]
  coverage: number
  matched: number
  total: number
  inputIndices: number[]
}

/** Place ordered lyric lines onto a score's melody notes via 2-pass monotonic DP, ignoring absolute LRC timestamps. */
export function placeLyrics(
  melody: readonly Note[],
  rawLines: readonly { text: string }[],
  bpm: number,
  duration: number,
): PlacedLyrics {
  const clean: { text: string; u: number; rawIdx: number }[] = []
  for (let i = 0; i < rawLines.length; i++) {
    const text = rawLines[i]!.text.trim()
    if (!text || CREDIT_LINE_RE.test(text) || NON_VOCAL_RE.test(text)) continue
    clean.push({ text, u: Math.max(1, countSyllables(text)), rawIdx: i })
  }
  const M = clean.length
  const N = melody.length
  if (!M || !N) return { lines: [], groups: [], coverage: 0, matched: 0, total: M, inputIndices: [] }

  const beatSec = 60 / clamp(bpm || 80, 30, 240)
  const cutCost = new Float64Array(N + 1)
  for (let k = 1; k < N; k++) {
    const prev = melody[k - 1]!, cur = melody[k]!
    const gap = Math.max(0, cur.start - prev.end)
    const dur = prev.end - prev.start
    const ioi = cur.start - prev.start
    if (gap >= 0.42 * beatSec) cutCost[k] = 0
    else if (ioi >= 1.45 * beatSec || dur >= 1.45 * beatSec) cutCost[k] = 0.15
    else if (ioi >= 0.92 * beatSec) cutCost[k] = 0.45
    else cutCost[k] = 0.95
  }

  // Prefix sum of large internal gaps (> 1.8 beats) so one line never spans an instrumental interlude.
  const gapPrefix = new Float64Array(N + 1)
  for (let i = 1; i < N; i++) {
    const gapBeats = Math.max(0, melody[i]!.start - melody[i - 1]!.end) / beatSec
    const ioiBeats = Math.max(0, melody[i]!.start - melody[i - 1]!.start) / beatSec
    const pen = gapBeats > 1.8 ? 2.8 * (gapBeats - 1.8) : ioiBeats > 2.8 ? 2.2 * (ioiBeats - 2.8) : 0
    gapPrefix[i + 1] = gapPrefix[i]! + pen
  }

  const runDp = (ratio: number): ([number, number] | null)[] => {
    const INF = 1e9
    const stride = N + 1
    const dp = new Float64Array((M + 1) * stride).fill(INF)
    const action = new Int32Array((M + 1) * stride).fill(0) // -1=skipNote, -2=skipLine, >0=matched note count c
    dp[0] = 0
    for (let j = 0; j <= M; j++) {
      const row = j * stride
      const nextRow = (j + 1) * stride
      for (let i = 0; i <= N; i++) {
        const cur = dp[row + i]!
        if (cur >= INF * 0.5) continue
        // Skip an instrumental melody note (cheaper in intro/outro).
        if (i < N) {
          const skipCost = j === 0 || j === M ? 0.14 : 0.30
          if (cur + skipCost < dp[row + i + 1]!) {
            dp[row + i + 1] = cur + skipCost
            action[row + i + 1] = -1
          }
        }
        // Skip an omitted lyric line (e.g. extra studio repeat absent from abridged score).
        if (j < M) {
          if (cur + 3.4 < dp[nextRow + i]!) {
            dp[nextRow + i] = cur + 3.4
            action[nextRow + i] = -2
          }
          // Match line j onto notes [i .. i+c-1].
          const u = clean[j]!.u
          const minC = Math.max(1, Math.floor(0.60 * u))
          const maxC = Math.min(N - i, Math.ceil(1.95 * u) + 3)
          const startCut = cutCost[i]!
          for (let c = minC; c <= maxC; c++) {
            const innerGap = gapPrefix[i + c]! - gapPrefix[i + 1]!
            if (innerGap > 8) break
            const countErr = Math.log((c + 0.5) / (ratio * u + 0.5))
            const cost = 8.5 * countErr * countErr + startCut + cutCost[i + c]! + innerGap
            const cand = cur + cost
            if (cand < dp[nextRow + i + c]!) {
              dp[nextRow + i + c] = cand
              action[nextRow + i + c] = c
            }
          }
        }
      }
    }
    const groups: ([number, number] | null)[] = new Array(M).fill(null)
    let j = M, i = N
    while (j > 0 || i > 0) {
      const act = action[j * stride + i]!
      if (act === -1) { i-- }
      else if (act === -2) { j-- }
      else if (act > 0) {
        groups[j - 1] = [i - act, i - 1]
        i -= act
        j--
      } else {
        if (i > 0) i--
        else j--
      }
    }
    return groups
  }

  let groups = runDp(1.12)
  const ratios: number[] = []
  for (let j = 0; j < M; j++) {
    const g = groups[j]
    if (g) ratios.push((g[1] - g[0] + 1) / clean[j]!.u)
  }
  if (ratios.length >= 3) {
    const refined = clamp(median(ratios), 0.95, 1.55)
    groups = runDp(refined)
  }

  const lines: LyricLine[] = []
  const inputIndices: number[] = []
  let coveredNotes = 0
  const matchedEntries: { idx: number; startIdx: number; endIdx: number }[] = []
  for (let j = 0; j < M; j++) {
    const g = groups[j]
    if (!g) continue
    matchedEntries.push({ idx: j, startIdx: g[0], endIdx: g[1] })
    coveredNotes += g[1] - g[0] + 1
  }

  for (let m = 0; m < matchedEntries.length; m++) {
    const { idx, startIdx, endIdx } = matchedEntries[m]!
    const nextStart = m + 1 < matchedEntries.length ? melody[matchedEntries[m + 1]!.startIdx]!.start : duration
    const slice = melody.slice(startIdx, endIdx + 1)
    const start = roundMs(Math.max(0, slice[0]!.start))
    const rawEnd = Math.min(nextStart, slice[slice.length - 1]!.end + beatSec, duration)
    const end = roundMs(Math.max(start + 0.06, Math.min(duration, rawEnd)))
    if (start >= duration - 0.05) continue
    const words = buildWordCues(clean[idx]!.text, slice, start, end, beatSec)
    lines.push({ start, end, text: clean[idx]!.text, ...(words.length ? { words } : {}) })
    inputIndices.push(clean[idx]!.rawIdx)
  }

  // Ensure strictly non-overlapping starts/ends for mapLines.
  for (let i = 1; i < lines.length; i++) {
    if (lines[i - 1]!.end! > lines[i]!.start) lines[i - 1]!.end = lines[i]!.start
  }

  const vocalSpanNotes = matchedEntries.length
    ? matchedEntries[matchedEntries.length - 1]!.endIdx - matchedEntries[0]!.startIdx + 1
    : N
  const coverage = vocalSpanNotes > 0 ? Math.min(1, coveredNotes / vocalSpanNotes) : 0
  return { lines, groups, coverage, matched: lines.length, total: M, inputIndices }
}

/** Run open-boundary subsequence DTW mapping query grid onto target grid (returns target frame index per query frame). */
function runPitchDtw(queryGrid: Float32Array, targetGrid: Float32Array, preferEarliestTol = 0): { mapIdx: Int32Array; meanCost: number } {
  const S = queryGrid.length
  const A = targetGrid.length
  const mapIdx = new Int32Array(S)
  if (!S || !A) return { mapIdx, meanCost: 1 }

  const pitchCost = (s: number, a: number): number => {
    const sV = s > 0, aV = a > 0
    if (!sV && !aV) return 0.06
    if (!sV || !aV) return 0.68
    const raw = Math.abs(a - s)
    const oct = Math.min(Math.abs(a - (s + 12)), Math.abs(a - (s - 12))) + 0.9
    return Math.min(1, Math.min(raw, oct) / 2.6)
  }

  const INF = 1e9
  const back = new Uint8Array(S * A) // 1=diag(1,1), 2=up(1,0), 3=left(0,1)
  let prev = new Float32Array(A)
  let curr = new Float32Array(A)
  for (let a = 0; a < A; a++) prev[a] = pitchCost(queryGrid[0]!, targetGrid[a]!)

  for (let s = 1; s < S; s++) {
    const sv = queryGrid[s]!
    const rowOff = s * A
    for (let a = 0; a < A; a++) {
      const c = pitchCost(sv, targetGrid[a]!)
      let best = prev[a]! + c + 0.28 // vertical (1,0)
      let dir = 2
      if (a > 0) {
        const diag = prev[a - 1]! + c
        if (diag <= best) { best = diag; dir = 1 }
        const left = curr[a - 1]! + c + 0.28 // horizontal (0,1)
        if (left < best) { best = left; dir = 3 }
      }
      curr[a] = best
      back[rowOff + a] = dir
    }
    const tmp = prev; prev = curr; curr = tmp
  }

  let bestA = 0, bestVal = INF
  for (let a = 0; a < A; a++) {
    if (prev[a]! < bestVal) { bestVal = prev[a]!; bestA = a }
  }
  if (preferEarliestTol > 0) {
    const cap = bestVal + preferEarliestTol * S
    for (let a = 0; a < bestA; a++) {
      if (prev[a]! <= cap) { bestA = a; bestVal = prev[a]!; break }
    }
  }

  let s = S - 1, a = bestA
  let steps = 0
  mapIdx.fill(-1)
  while (s >= 0 && a >= 0) {
    if (mapIdx[s]! < 0) mapIdx[s] = a
    steps++
    if (s === 0) break
    const dir = back[s * A + a]!
    if (dir === 1) { s--; a-- }
    else if (dir === 2) { s-- }
    else if (dir === 3 && a > 0) { a-- }
    else { s-- }
  }
  for (let i = 0; i < S; i++) {
    if (mapIdx[i]! < 0) mapIdx[i] = i > 0 ? mapIdx[i - 1]! : 0
  }
  return { mapIdx, meanCost: bestVal / Math.max(1, steps) }
}

/** Build a fixed-hop pitch grid (0 = unvoiced/rest) from notes over [start, end]. */
function notesToGrid(notes: readonly Note[], start: number, end: number, hop: number, legatoFill = 0.12): Float32Array {
  const len = Math.max(1, Math.ceil((end - start) / hop))
  const grid = new Float32Array(len)
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i]!
    const next = notes[i + 1]
    const nEnd = next && next.start - n.end <= legatoFill ? next.start : n.end
    const a = Math.max(0, Math.floor((n.start - start) / hop))
    const b = Math.min(len, Math.ceil((nEnd - start) / hop))
    for (let k = a; k < b; k++) grid[k] = n.midi
  }
  return grid
}

/** Build a fixed-hop median pitch grid (0 = unvoiced) from vocal f0 points over [start, end]. */
function pointsToGrid(points: readonly Point[], start: number, end: number, hop: number): Float32Array {
  const len = Math.max(1, Math.ceil((end - start) / hop))
  const bins: number[][] = Array.from({ length: len }, () => [])
  for (const p of points) {
    if (p.time < start || p.time >= end || !Number.isFinite(p.midi)) continue
    const idx = Math.floor((p.time - start) / hop)
    if (idx >= 0 && idx < len) bins[idx]!.push(p.midi)
  }
  const grid = new Float32Array(len)
  for (let i = 0; i < len; i++) {
    if (bins[i]!.length) grid[i] = median(bins[i]!)
  }
  return grid
}

/** A stretch of the recording that follows the score. Indices are grid frames, and scoreAt maps audio frames to score frames. */
interface Passage { from: number; to: number; scoreAt: Int32Array }

/**
 * Follow the singer through the score with a Viterbi search that can leave the score and re-enter at any note,
 * so repeated verses and choruses reuse their notes and instrumental breaks are skipped.
 * audio and score are pitch grids with 0 for rests, and entry marks score frames where a note begins.
 * Returns the passages with the total cost of the whole path.
 */
function followScore(audio: Float32Array, score: Float32Array, entry: Uint8Array): { passages: Passage[]; cost: number } {
  const STRETCH = 0.28 // slower or faster than written, per frame
  const DROPOUT = 0.3 // breath or missed pitch during a written note
  const AWAY = 0.9 // singing while away from the score
  const ENTER = 14 // keeps passages long enough to be recognizable
  const A = audio.length, S = score.length
  const back = new Uint8Array(A * S) // 1=diag, 2=audio only, 3=score only, 4=entered from away
  const leftFrom = new Int32Array(A).fill(-1) // score frame left behind when away starts at this audio frame
  let prev = new Float32Array(S).fill(1e9)
  let curr = new Float32Array(S)
  let away = 0
  for (let a = 0; a < A; a++) {
    const pitch = audio[a]!, row = a * S
    let best = Infinity, bestAt = -1
    for (let s = 0; s < S; s++) if (prev[s]! < best) { best = prev[s]!; bestAt = s }
    for (let s = 0; s < S; s++) {
      const written = score[s]!
      const off = Math.abs(pitch - written)
      const cost = !pitch ? (written ? DROPOUT : 0.06) : !written ? 0.68 : Math.min(1, Math.min(off, Math.abs(off - 12) + 0.9) / 2.6)
      let value = prev[s]! + STRETCH, dir = 2
      if (s > 0 && prev[s - 1]! <= value) { value = prev[s - 1]!; dir = 1 }
      if (entry[s] && away + ENTER < value) { value = away + ENTER; dir = 4 }
      if (s > 0 && curr[s - 1]! + STRETCH < value) { value = curr[s - 1]! + STRETCH; dir = 3 }
      curr[s] = value + cost
      back[row + s] = dir
    }
    if (best < away) { away = best; leftFrom[a] = bestAt }
    away += pitch ? AWAY : 0.06
    const swap = prev; prev = curr; curr = swap
  }

  let s = -1, best = away
  for (let i = 0; i < S; i++) if (prev[i]! < best) { best = prev[i]!; s = i }
  const passages: Passage[] = []
  const scoreAt = new Int32Array(A)
  let to = A
  for (let a = A - 1; a >= 0;) {
    if (s < 0) { s = leftFrom[a]!; to = a; a--; continue }
    scoreAt[a] = s
    const dir = back[a * S + s]!
    if (dir === 1) { s--; a-- }
    else if (dir === 2) a--
    else if (dir === 3) s--
    else { passages.unshift({ from: a, to, scoreAt: scoreAt.slice(a, to) }); s = -1; a-- }
  }
  return { passages, cost: best }
}

/** Align a parsed sheet-music score onto an existing audio recording's isolated vocal pitch contour and phrases. */
export function alignScore(
  score: ParsedScore,
  vocal: readonly Point[],
  duration: number,
  phrases: readonly Phrase[],
  fileName = score.title,
): { guide: Note[]; accompaniment: Note[]; bpm: number; phrases: Phrase[]; scoreInfo: ScoreInfo; report: AlignReport } {
  const validVocal = vocal.filter((p) => Number.isFinite(p.time) && Number.isFinite(p.midi) && p.time >= 0 && p.time <= duration)
    .sort((a, b) => a.time - b.time)
  if (validVocal.length < 15) {
    throw new Error('Not enough vocal pitch frames were found to align this sheet music.')
  }

  // Step 0: Estimate key shift k in [-5..6] and octave offset via duration-weighted 12-bin pitch-class correlation.
  const scoreHist = new Float64Array(12)
  const vocalHist = new Float64Array(12)
  for (const n of score.melody) scoreHist[((Math.round(n.midi) % 12) + 12) % 12]! += Math.max(0.05, n.end - n.start)
  for (const p of validVocal) vocalHist[((Math.round(p.midi) % 12) + 12) % 12]! += 1
  const norm = (h: Float64Array) => {
    let s = 0
    for (let i = 0; i < 12; i++) s += h[i]! * h[i]!
    const inv = s > 0 ? 1 / Math.sqrt(s) : 0
    for (let i = 0; i < 12; i++) h[i]! *= inv
  }
  norm(scoreHist); norm(vocalHist)

  const kCands: { k: number; corr: number }[] = []
  for (let k = -5; k <= 6; k++) {
    let dot = 0
    for (let pc = 0; pc < 12; pc++) dot += scoreHist[pc]! * vocalHist[((pc + k) % 12 + 12) % 12]!
    // Slight tie-breaker favoring k=0 when correlation is nearly identical (guards against V/IV ambiguity).
    kCands.push({ k, corr: dot + (k === 0 ? 0.015 : 0) })
  }
  kCands.sort((a, b) => b.corr - a.corr)
  const bestKey = kCands[0]!.k
  const scoreMed = median(score.melody.map((n) => n.midi))
  const vocalMed = median(validVocal.map((p) => p.midi))
  const octave = clamp(12 * Math.round((vocalMed - (scoreMed + bestKey)) / 12), -24, 24)

  const shiftedMelody: Note[] = score.melody.map((n) => ({ ...n, midi: clamp(n.midi + bestKey + octave, 24, 108) }))
  const shiftedAcc: Note[] = score.accompaniment.map((n) => ({ ...n, midi: clamp(n.midi + bestKey, 21, 108) }))

  const textPhrases = phrases.map((p, idx) => ({ phrase: p, idx })).filter((x) => x.phrase.text.trim().length > 0 && !CREDIT_LINE_RE.test(x.phrase.text.trim()) && !NON_VOCAL_RE.test(x.phrase.text.trim()))

  // Find which parts of the score are sung, and when. Pitches far outside the melody are instrument bleed.
  const hop = 0.08
  const melodyLow = Math.min(...shiftedMelody.map((n) => n.midi)) - 3
  const melodyHigh = Math.max(...shiftedMelody.map((n) => n.midi)) + 3
  const melodyVocal = validVocal.filter((p) => p.midi >= melodyLow && p.midi <= melodyHigh)
  const vocalGrid = pointsToGrid(melodyVocal, 0, duration, hop)
  /** Follow the voice through these notes, starting only where a note begins. */
  const follow = (notes: Note[]) => {
    const grid = notesToGrid(notes, 0, score.duration, hop, 0.16)
    const entry = new Uint8Array(grid.length)
    for (const n of notes) entry[clamp(Math.floor(n.start / hop), 0, entry.length - 1)] = 1
    return followScore(vocalGrid, grid, entry)
  }
  const { passages, cost } = follow(shiftedMelody)
  const reversed = shiftedMelody.map((n) => ({ start: score.duration - n.end, end: score.duration - n.start, midi: n.midi })).reverse()
  if (!passages.length || cost > MAX_REVERSED_RATIO * follow(reversed).cost) throw new Error(NO_MATCH)
  let sungFrames = 0, writtenFrames = 0
  for (const p of passages) {
    sungFrames += p.to - p.from
    writtenFrames += p.scoreAt[p.scoreAt.length - 1]! - p.scoreAt[0]!
  }
  const rho = clamp(sungFrames / Math.max(1, writtenFrames), 0.6, 1.8)

  // Place each passage's notes, refining every few seconds against the voice at 20 ms.
  const fineHop = 0.02
  const FINE_LIMIT = 0.25
  interface Section { onsets: Map<number, { start: number; end: number }>; knots: { tau: number; t: number }[] }
  const sections: Section[] = []
  for (const p of passages) {
    const firstFrame = p.scoreAt[0]!, lastFrame = p.scoreAt[p.scoreAt.length - 1]!
    /** Return the coarse audio time at which this passage reaches a score time. */
    const reach = (tau: number): number => {
      const target = Math.floor(tau / hop)
      const at = p.scoreAt.findIndex((f) => f >= target)
      return (p.from + (at < 0 ? p.scoreAt.length : at)) * hop
    }
    const played = shiftedMelody.map((n, i) => ({ n, i }))
      .filter(({ n }) => Math.floor(n.start / hop) >= firstFrame && Math.floor(n.start / hop) <= lastFrame)
    if (!played.length) continue
    const section: Section = { onsets: new Map(), knots: [] }
    let previousOnset = Math.max(0, p.from * hop - 0.4)
    for (let a = 0; a < played.length;) {
      let b = a + 1
      while (b < played.length && played[b]!.n.start - played[a]!.n.start < 6 &&
        !(played[b]!.n.start - played[a]!.n.start > 3 && played[b]!.n.start - played[b - 1]!.n.end > 0.3)) b++
      const slice = played.slice(a, b).map(({ n }) => n)
      const sStart = slice[0]!.start, sEnd = slice[slice.length - 1]!.end
      const winStart = Math.max(previousOnset, reach(sStart) - 0.4)
      const winEnd = Math.min(duration, reach(sEnd) + 0.5)
      const window = melodyVocal.filter((v) => v.time >= winStart && v.time <= winEnd)
      const fine = window.length >= 6
        ? runPitchDtw(notesToGrid(slice, sStart, sEnd, fineHop), pointsToGrid(window, winStart, winEnd, fineHop)) : undefined
      for (let k = a; k < b; k++) {
        const { n, i } = played[k]!
        let start = reach(n.start), end = reach(n.end)
        if (fine && fine.meanCost <= 0.58) {
          const sIdx = clamp(Math.floor((n.start - sStart) / fineHop), 0, fine.mapIdx.length - 1)
          const eIdx = clamp(Math.floor((n.end - sStart) / fineHop), sIdx, fine.mapIdx.length - 1)
          const fineStart = winStart + fine.mapIdx[sIdx]! * fineHop
          const fineEnd = winStart + Math.max(fine.mapIdx[sIdx]! + 1, fine.mapIdx[eIdx]!) * fineHop
          // The fine search has open ends and can crowd notes together, so it may only adjust the coarse times.
          if (Math.abs(fineStart - start) <= FINE_LIMIT) start = fineStart
          if (Math.abs(fineEnd - end) <= FINE_LIMIT) end = fineEnd
          // Snap to the first vocal frame within 90 ms that matches the written pitch within a semitone.
          const snap = window.find((v) => v.time >= start - 0.09 && v.time <= start + 0.09 && Math.abs(v.midi - n.midi) <= 1)
          if (snap) start = snap.time
        }
        start = Math.max(previousOnset, start)
        end = Math.max(start + 0.05, end)
        previousOnset = start + 0.05
        section.onsets.set(i, { start, end })
        section.knots.push({ tau: n.start, t: start })
      }
      a = b
    }
    const lastNote = played[played.length - 1]!
    section.knots.push({ tau: Math.max(lastNote.n.end, lastNote.n.start + 0.02), t: section.onsets.get(lastNote.i)!.end })

    // Keep playing through a written interlude when the recording takes about as long as the score does.
    const before = sections[sections.length - 1]
    const gapTau = before ? section.knots[0]!.tau - before.knots[before.knots.length - 1]!.tau : -1
    const gapT = before ? section.knots[0]!.t - before.knots[before.knots.length - 1]!.t : 0
    if (before && gapTau >= -0.05 && gapT <= Math.max(2, 2.4 * rho * gapTau) && gapT >= rho * gapTau / 2.4) {
      for (const [i, onset] of section.onsets) before.onsets.set(i, onset)
      before.knots.push(...section.knots)
    } else sections.push(section)
  }
  if (!sections.length) throw new Error(NO_MATCH)

  // Build the guide and piano part. Only the written intro and outro may sound outside a sung section.
  const jumps: { from: number; to: number }[] = []
  const guideRaw: Note[] = []
  const accompaniment: Note[] = []
  const earliest = Math.min(...sections.map((x) => x.knots[0]!.tau))
  const latest = Math.max(...sections.map((x) => x.knots[x.knots.length - 1]!.tau))
  sections.forEach(({ onsets, knots }, index) => {
    const first = knots[0]!, last = knots[knots.length - 1]!
    const next = sections[index + 1]?.knots[0]
    const previous = index > 0 ? sections[index - 1]!.knots.at(-1)! : undefined
    const from = previous ? Math.max((previous.t + first.t) / 2, first.t - 0.45) : first.tau === earliest ? 0 : Math.max(0, first.t - 0.45)
    const to = next ? Math.min((last.t + next.t) / 2, last.t + 0.45) : last.tau === latest ? duration : Math.min(duration, last.t + 0.45)
    if (next && next.t - last.t >= 8) jumps.push({ from: roundMs(to), to: roundMs(Math.max(to, next.t - 0.45)) })
    /** Map a score time into this section, continuing at the average tempo beyond its sung notes. */
    const warp = (tau: number): number => {
      if (tau <= first.tau) return first.t + (tau - first.tau) * rho
      if (tau >= last.tau) return last.t + (tau - last.tau) * rho
      const k = knots.findIndex((x) => x.tau > tau)
      const k0 = knots[k - 1]!, k1 = knots[k]!
      return k0.t + (k1.t - k0.t) * (tau - k0.tau) / Math.max(1e-6, k1.tau - k0.tau)
    }
    shiftedMelody.forEach((n, i) => {
      const start = onsets.get(i)?.start ?? warp(n.start)
      const end = Math.min(to, Math.max(start + 0.05, onsets.get(i)?.end ?? warp(n.end)))
      if (start >= from && end - start >= 0.04) guideRaw.push({ ...n, start: roundMs(start), end: roundMs(end) })
    })
    for (const n of shiftedAcc) {
      const start = warp(n.start)
      const end = Math.min(to, start + Math.min(Math.max(0.05, warp(n.end) - start), (n.end - n.start) * rho * 2.2))
      if (start >= from && end - start >= 0.03) accompaniment.push({ ...n, start: roundMs(start), end: roundMs(end) })
    }
  })
  guideRaw.sort((a, b) => a.start - b.start)
  accompaniment.sort((a, b) => a.start - b.start)
  for (let i = 0; i < guideRaw.length - 1; i++) {
    if (guideRaw[i]!.end > guideRaw[i + 1]!.start) guideRaw[i]!.end = guideRaw[i + 1]!.start
  }
  const guide = guideRaw.filter((n) => n.end - n.start >= 0.03)

  // Measure vocal pitch agreement against aligned guide (+-1.0 st).
  let compared = 0, agreed = 0, gi = 0
  for (const vp of validVocal) {
    while (gi < guide.length && guide[gi]!.end < vp.time) gi++
    const g = guide[gi]
    if (!g || vp.time < g.start) continue
    compared++
    const err = Math.abs(vp.midi - g.midi)
    if (Math.min(err, Math.abs(err - 12)) <= 1.0) agreed++
  }
  const pitchAgreement = compared > 0 ? agreed / compared : 0

  // Re-slice existing phrases with the exact sheet-music guide, gently accommodating pickup notes.
  const outPhrases: Phrase[] = phrases.length
    ? phrases.map((p, idx) => {
        const prevEnd = idx > 0 ? phrases[idx - 1]!.end : 0
        const notes = guide.filter((n) => n.end > p.start - 0.12 && n.start < p.end)
          .map((n) => ({ ...n, start: Math.max(Math.max(prevEnd, p.start - 0.12), n.start), end: Math.min(p.end, n.end) }))
          .filter((n) => n.end - n.start >= 0.03)
        const start = notes.length && notes[0]!.start < p.start ? roundMs(Math.max(prevEnd, notes[0]!.start)) : p.start
        return { ...p, start, notes }
      })
    : scorePhrases(guide, Math.round(clamp(score.bpm / rho, 30, 240)), score.meter, duration)

  const alignedBpm = Math.round(clamp(score.bpm / rho, 30, 240))
  const matchedLines = textPhrases.filter(({ idx }) => outPhrases[idx]!.notes.length).length
  const report: AlignReport = {
    mode: textPhrases.length ? 'lyrics' : 'global',
    tempo: roundMs(rho),
    jumps,
    lines: { matched: matchedLines, total: textPhrases.length },
    pitchAgreement: Math.round(pitchAgreement * 1000) / 1000,
  }
  const scoreInfo: ScoreInfo = {
    format: score.format,
    name: fileName,
    bpm: score.bpm,
    meter: score.meter,
    key: bestKey,
    octave,
    aligned: report,
  }
  return { guide, accompaniment, bpm: alignedBpm, phrases: outPhrases, scoreInfo, report }
}
