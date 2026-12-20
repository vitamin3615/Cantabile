import type { Song, Mode, Clip, Attempt, Phrase } from './types'

export const sampleRate = 16000
export const modes: Record<Mode, string> = {phrase:'Phrase', section:'Section', full:'Full song'}

/** Get an inclusive phrase range and playback boundaries for a given song, mode and selection. */
export function span(song: Song, mode: Mode, index: number) {
  const first = mode === 'full' ? 0 : Math.min(Math.max(0, index), song.phrases.length - 1)
  const last = mode === 'full' ? song.phrases.length - 1 :
    Math.min(first + (mode === 'section' ? 2 : 0), song.phrases.length - 1)
  return { first, last, start: mode === 'full' ? 0 : song.phrases[first].start,
    end: mode === 'full' ? song.duration : song.phrases[last].end }
}

/** Display an absolute time in seconds on the transport. */
export function clock(seconds: number) {
  return Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0')
}

/** Extract a video ID only from supported YouTube hosts and URL forms. */
export function youtubeId(link: string) {
  try {
    const url = new URL(link.trim())
    const host = url.hostname.replace(/^(www|m|music)\./,'')
    if (!['https:', 'http:'].includes(url.protocol) || !['youtube.com','youtu.be','youtube-nocookie.com'].includes(host)) return ''
    const [, path, id] = url.pathname.split('/')
    const video = host === 'youtu.be' ? path : path === 'watch' ? url.searchParams.get('v') :
      ['embed','shorts','live'].includes(path) ? id : ''
    return video && /^[\w-]{11}$/.test(video) ? video : ''
  } catch { return '' }
}

/** Label a song's phrases using line breaks or LRC timestamps, preserving the guide notes. */
export function align(song: Song, lyrics: string): Phrase[] {
  const lines = lyrics.trim().split(/\r?\n/).map(l => l.trim()).filter(l => l && !/^\[[a-z]+:/i.test(l))
  if (!lines.length) return song.phrases.map(p => ({ ...p, text: '' }))
  const timed = lines.map(line => line.match(/^\[(\d+):(\d{1,2}(?:\.\d+)?)\]\s*(.*)$/))
  if (!timed.some(Boolean) && lines.length === song.phrases.length)
    return song.phrases.map((p,i) => ({ ...p, text: lines[i] }))
  if (timed.some(Boolean) && !timed.every(Boolean))
    throw new Error('Use a timestamp on every line, or remove all timestamps.')
  const starts = timed.map((m,i) => m ? +m[1]*60 + +m[2] : song.duration*i/lines.length)
  if (timed.every(Boolean) && starts.length === song.phrases.length &&
      starts.every((t,i)=>Math.abs(t-song.phrases[i].start)<=.0051))
    return song.phrases.map((p,i)=>({...p,text:timed[i]![3]}))
  const notes = song.phrases.flatMap(p => p.notes)
  return lines.map((line,i) => {
    const start = starts[i], end = starts[i+1] ?? song.duration
    if (end - start < 0.1) throw new Error('Line times must increase and stay within the song.')
    return {start, end, text: timed[i]?.[3] ?? line, notes: notes.filter(n => n.start < end && n.end > start)
      .map(n => ({...n, start: Math.max(n.start, start), end: Math.min(n.end, end)})) }
  })
}

/** Format the phrase starts of a song for editing without rounding whole seconds. */
export function asLrc(song: Song) {
  return song.phrases.map(p => {
    const cs = Math.round(p.start * 100)
    return '[' + String(Math.floor(cs / 6000)).padStart(2,'0') + ':' +
      ((cs % 6000)/100).toFixed(2).padStart(5,'0') + '] ' + p.text
  }).join('\n')
}

/** Encode mono 16 kHz floating-point samples as PCM for replay and optional Gemini analysis. */
export function wav(samples: Float32Array): Clip {
  const bytes = new Uint8Array(44 + samples.length * 2)
  const header = new DataView(bytes.buffer)
  const ascii = new TextEncoder()
  bytes.set(ascii.encode('RIFF    WAVEfmt '))
  bytes.set(ascii.encode('data'), 36)
  header.setUint32(4, bytes.length-8, true)
  header.setUint32(16,16,true)
  header.setUint16(20,1,true)
  header.setUint16(22,1,true)
  header.setUint32(24,sampleRate,true)
  header.setUint32(28,sampleRate*2,true)
  header.setUint16(32,2,true)
  header.setUint16(34,16,true)
  header.setUint32(40,bytes.length-44,true)
  const pcm = new Int16Array(bytes.buffer, 44)
  for (let i=0; i<samples.length; i++) pcm[i] = Math.min(1,Math.max(-1,samples[i]))*32767
  return {bytes, mime: 'audio/wav'}
}

export interface Entry {
  song: Song; history: Attempt[]; method: 'written'|'estimated'|'gemini'|'manual'
  // A number pins a song to that key. No override follows the voice profile.
  shift?: number
}

/** Read previous song metadata and feedback, leaving recordings in memory only. */
export function readLibrary(demo: Song, warmup: Song): Entry[] {
  return JSON.parse(localStorage.getItem('library') || 'null') ??
    [demo,warmup].map(song=>({song,history:[],method:'written'}))
}

/** Store, read or remove the local mono reference for a given song ID. Null removes it. */
export async function media(id: string, samples?: Float32Array | null): Promise<Float32Array | undefined> {
  const db = await new Promise<IDBDatabase>((resolve,reject) => {
    const req = indexedDB.open('cantabile', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('audio')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  return new Promise((resolve,reject) => {
    const tx = db.transaction('audio', samples === undefined ? 'readonly' : 'readwrite')
    const store = tx.objectStore('audio')
    const req = samples === undefined ? store.get(id) : samples ? store.put(samples,id) : store.delete(id)
    tx.oncomplete = () => { db.close(); resolve(samples === undefined ? req.result : undefined) }
    tx.onabort = () => { db.close(); reject(tx.error) }
  })
}
