import type { Song, Mode, Clip, Attempt, LyricInfo } from './types'
export { align, asLrc } from './lyrics'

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

/** Encode mono 16 kHz floating-point samples as PCM for replay and optional Gemini analysis. */
export function wav(samples: Float32Array): Clip {
  return {bytes:waveBytes([samples],sampleRate),mime:'audio/wav'}
}

/** Encode equal-length PCM channels as an interleaved 16-bit WAV at the given sample rate. */
export function waveBytes(channels:Float32Array[], rate:number) {
  const count=channels.length
  const bytes = new Uint8Array(44 + channels[0].length * count * 2)
  const header = new DataView(bytes.buffer)
  const ascii = new TextEncoder()
  bytes.set(ascii.encode('RIFF    WAVEfmt '))
  bytes.set(ascii.encode('data'), 36)
  header.setUint32(4, bytes.length-8, true)
  header.setUint32(16,16,true)
  header.setUint16(20,1,true)
  header.setUint16(22,count,true)
  header.setUint32(24,rate,true)
  header.setUint32(28,rate*count*2,true)
  header.setUint16(32,count*2,true)
  header.setUint16(34,16,true)
  header.setUint32(40,bytes.length-44,true)
  const pcm = new Int16Array(bytes.buffer, 44)
  for(let side=0;side<count;side++) {
    const samples=channels[side]
    for (let i=0; i<samples.length; i++) pcm[i*count+side] = Math.round(Math.min(1,Math.max(-1,samples[i]!))*32767)
  }
  return bytes
}

export interface Entry {
  song: Song; history: Attempt[]; method: 'written'|'estimated'|'gemini'|'manual'|'score'
  lyrics?: LyricInfo; mapRevision?: number
  // A number pins a song to that key. No override follows the voice profile.
  shift?: number
  // True once locally estimated guide notes have been refined from an isolated vocal stem.
  vocalRefined?: boolean
  // File name of sheet music chosen at import, waiting for separated vocals before it can be matched.
  pendingScore?: string
}

/** Read previous song metadata and feedback, leaving recordings in memory only. */
export function readLibrary(demo: Song, warmup: Song): Entry[] {
  return JSON.parse(localStorage.getItem('library') || 'null') ??
    [demo,warmup].map(song=>({song,history:[],method:'written'}))
}

/** Store, read or remove a local audio item by its song ID and optional media suffix. Null removes it. */
export async function media<T=Float32Array>(id: string, samples?: T | null): Promise<T | undefined> {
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
