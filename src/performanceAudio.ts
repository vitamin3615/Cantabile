import { decodeMusic, monoAt } from './audio'
import { addMelody, musicRate, splitBacking } from './backing'
import { playStudy } from './demo'
import { clock, media, sampleRate, waveBytes } from './lesson'
import type { BackingTrack, Song, Stereo } from './types'

export type KaraokeSource = 'piano' | 'original' | 'separated' | 'instrumental'

export interface SeparationSnapshot {
  activeId?: string
  progress: number
  queuedIds: readonly string[]
}

interface JobWaiter {
  force: boolean
  resolve: (track: BackingTrack | undefined) => void
  reject: (err: unknown) => void
}

interface SeparationJob {
  id: string
  raw: Float32Array
  force: boolean
  progress: number
  onVocalPcm?: (vocalPcm: Float32Array) => Promise<void> | void
  controller?: AbortController
  waiters: JobWaiter[]
}

const queue: SeparationJob[] = []
const generation = new Map<string, number>()
let activeJob: SeparationJob | undefined
let snapshot: SeparationSnapshot = { progress: 0, queuedIds: [] }
const listeners = new Set<() => void>()
let recordingBusy = false
const idleWaiters = new Set<() => void>()

/** Publish an immutable snapshot of background vocal-separation state for React subscribers. */
function emit() {
  snapshot = {
    activeId: activeJob?.id,
    progress: activeJob ? activeJob.progress : 0,
    queuedIds: queue.map(j => j.id)
  }
  for (const fn of listeners) fn()
}

/** Subscribe to changes in active or queued background vocal-separation jobs. */
export function subscribeSeparation(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Read the latest cached snapshot of background vocal-separation progress. */
export function getSeparationSnapshot(): SeparationSnapshot {
  return snapshot
}

/** Pause background vocal separation between inference blocks while the microphone is recording. */
export function setRecordingBusy(busy: boolean) {
  recordingBusy = busy
  if (!busy) {
    for (const resume of idleWaiters) resume()
    idleWaiters.clear()
  }
}

/** Wait until Studio microphone recording finishes, rejecting promptly if the job is cancelled. */
function waitRecordingIdle(signal: AbortSignal): Promise<void> {
  if (!recordingBusy) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return }
    const onAbort = () => { idleWaiters.delete(resume); reject(signal.reason) }
    const resume = () => { signal.removeEventListener('abort', onAbort); resolve() }
    signal.addEventListener('abort', onAbort, { once: true })
    idleWaiters.add(resume)
  })
}

/** Encode stereo music for local storage or playback, retaining both channels. */
function musicFile(channels:Stereo) {
  return new Blob([waveBytes(channels,musicRate)],{type:'audio/wav'})
}

/** Load the original 44.1 kHz stereo track for an uploaded song, upsampling legacy mono copies when needed. */
async function loadOriginal(id:string, raw?:Float32Array):Promise<Stereo> {
  const original=await media<Blob>(id+':stereo')
  if (original) return decodeMusic(original)
  if (!raw) throw new Error('Original audio is unavailable for this lesson.')
  const mono=await monoAt([raw],sampleRate,musicRate)
  return [mono,mono]
}

/** Prepare a backing from an uploaded song and return a 16 kHz mono isolated vocal copy for guide refinement. */
export async function makeBacking(id:string,raw:Float32Array,signal:AbortSignal,progress:(ratio:number)=>void):Promise<{track:BackingTrack;vocalPcm:Float32Array}> {
  const input=await loadOriginal(id,raw)
  signal.throwIfAborted()
  const job=crypto.randomUUID()
  /** Cancel only this conversion, including an outstanding inference step. */
  const stop=()=>{void window.studio.endSeparation(job)}
  signal.addEventListener('abort',stop,{once:true})
  try {
    const mix=await splitBacking(input,async block=>{
      signal.throwIfAborted()
      if (recordingBusy) await waitRecordingIdle(signal)
      signal.throwIfAborted()
      const result=await window.studio.separate(job,block)
      signal.throwIfAborted()
      return result
    },progress)
    const vocalStereo:Stereo=[
      Float32Array.from(input[0],(v,i)=>v-(mix[0][i]??0)),
      Float32Array.from(input[1],(v,i)=>v-(mix[1][i]??0))
    ]
    const vocalPcm=await monoAt(vocalStereo,musicRate,sampleRate)
    return {track:{kind:'separated',audio:musicFile(mix)},vocalPcm}
  } finally {
    signal.removeEventListener('abort',stop)
    stop()
  }
}

/** Abort an active or queued background separation for this song without raising an error. */
export function cancelBacking(id: string) {
  generation.set(id, (generation.get(id) ?? 0) + 1)
  const idx = queue.findIndex(j => j.id === id)
  if (idx >= 0) {
    const [removed] = queue.splice(idx, 1)
    for (const w of removed.waiters) w.resolve(undefined)
    emit()
  }
  if (activeJob?.id === id) activeJob.controller?.abort()
}

/** Run queued vocal-separation jobs sequentially so main-process ONNX inference never collides. */
async function pump() {
  if (activeJob || !queue.length) return
  const job = queue.shift()!
  const controller = new AbortController()
  job.controller = controller
  activeJob = job
  emit()
  try {
    if (!job.force) {
      const existing = await media<BackingTrack>(job.id + ':backing').catch(() => undefined)
      controller.signal.throwIfAborted()
      if (existing) {
        for (const w of job.waiters) w.resolve(existing)
        return
      }
    }
    const { track, vocalPcm } = await makeBacking(job.id, job.raw, controller.signal, p => {
      if (activeJob === job && !controller.signal.aborted) {
        job.progress = p
        emit()
      }
    })
    controller.signal.throwIfAborted()
    try { await media(job.id + ':backing', track) }
    catch { /* Keep in-memory track usable if storage is full. */ }
    if (!controller.signal.aborted) {
      try { await job.onVocalPcm?.(vocalPcm) } catch {}
    }
    const result = controller.signal.aborted ? undefined : track
    for (const w of job.waiters) w.resolve(result)
  } catch (err) {
    const aborted = controller.signal.aborted
    for (const w of job.waiters) {
      if (w.force && !aborted) w.reject(err)
      else w.resolve(undefined)
    }
  } finally {
    if (activeJob === job) {
      activeJob = undefined
      emit()
    }
    if (queue.length) void pump()
  }
}

/** Queue or join local HT-Demucs vocal separation for a song, skipping when a backing already exists unless forced. */
export async function ensureBacking(
  id: string,
  raw: Float32Array,
  options?: { force?: boolean; prioritize?: boolean; onVocalPcm?: (vocalPcm: Float32Array) => Promise<void> | void }
): Promise<BackingTrack | undefined> {
  const force = !!options?.force
  const startGen = generation.get(id) ?? 0
  if (!force && activeJob?.id !== id && !queue.some(j => j.id === id)) {
    const existing = await media<BackingTrack>(id + ':backing').catch(() => undefined)
    if ((generation.get(id) ?? 0) !== startGen) return undefined
    if (existing) return existing
  }
  return new Promise<BackingTrack | undefined>((resolve, reject) => {
    const waiter: JobWaiter = { force, resolve, reject }
    if (activeJob?.id === id && !activeJob.controller?.signal.aborted) {
      activeJob.force = activeJob.force || force
      if (!activeJob.onVocalPcm && options?.onVocalPcm) activeJob.onVocalPcm = options.onVocalPcm
      activeJob.waiters.push(waiter)
      return
    }
    const existingIdx = queue.findIndex(j => j.id === id)
    if (existingIdx >= 0) {
      const job = queue[existingIdx]!
      job.force = job.force || force
      if (!job.onVocalPcm && options?.onVocalPcm) job.onVocalPcm = options.onVocalPcm
      job.waiters.push(waiter)
      if (options?.prioritize && existingIdx > 0) {
        queue.splice(existingIdx, 1)
        queue.unshift(job)
        emit()
      }
      return
    }
    const job: SeparationJob = { id, raw, force, progress: 0, onVocalPcm: options?.onVocalPcm, waiters: [waiter] }
    if (options?.prioritize) queue.unshift(job)
    else queue.push(job)
    emit()
    void pump()
  })
}

/** Accept a user-chosen instrumental of the same length. Trim or pad small differences in the outro. */
export async function readInstrumental(file:File,duration:number):Promise<BackingTrack> {
  const input=await decodeMusic(file)
  const length=input[0].length/musicRate
  if (Math.abs(length-duration)>Math.max(3,Math.min(8,duration*.03)))
    throw new Error('This track lasts '+clock(length)+'. Choose the same arrangement as your '+clock(duration)+' lesson.')
  const fitted=input.map(channel=>{
    const copy=new Float32Array(Math.round(duration*musicRate))
    copy.set(channel.subarray(0,copy.length))
    return copy
  }) as Stereo
  return {kind:'instrumental',audio:musicFile(fitted)}
}

/** Transpose 2 or 4 channels together in a disposable worker so paired stems stay phase-locked. */
function shiftMusic(channels:Float32Array[],semitones:number,signal:AbortSignal):Promise<Float32Array[]> {
  const worker=new Worker(new URL('./shift.worker.ts',import.meta.url),{type:'module'})
  /** Release the worker's samples after cancellation, success or failure. */
  const stop=()=>worker.terminate()
  const copies=channels.map(c=>c.slice())
  return new Promise<Float32Array[]>((resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
    worker.onmessage=({data})=>data.error ? reject(new Error(data.error)) : resolve(data.channels)
    worker.onerror=e=>reject(new Error(e.message))
    worker.postMessage({channels:copies,rate:musicRate,semitones},copies.map(c=>c.buffer))
  }).finally(stop)
}

/** Fit a stereo channel pair to target frame length, trimming or zero-padding only trailing edge differences. */
function matchLength(channels:Stereo, length:number):Stereo {
  return channels.map(ch=>{
    if (ch.length===length) return ch
    const copy=new Float32Array(length)
    copy.set(ch.subarray(0,length))
    return copy
  }) as Stereo
}

/** Render a karaoke audio blob; separated tracks emit a sample-locked 4-channel WAV [backingL, backingR, originalL, originalR]. */
export async function performanceAudio(
  song:Song,
  shift:number,
  source:KaraokeSource,
  backing:BackingTrack|undefined,
  raw:Float32Array|undefined,
  piano:boolean,
  signal:AbortSignal
):Promise<{blob:Blob;stemMix:boolean}> {
  if (source==='piano') {
    const cue=playStudy(song,shift)
    return {blob:new Blob([waveBytes([cue,cue],sampleRate)],{type:'audio/wav'}),stemMix:false}
  }
  if (source==='original') {
    const orig=await loadOriginal(song.id,raw)
    signal.throwIfAborted()
    const shifted=(shift ? await shiftMusic(orig,shift,signal) : orig) as Stereo
    if (!piano) return {blob:musicFile(shifted),stemMix:false}
    const cue=await monoAt([playStudy(song,shift)],sampleRate,musicRate)
    return {blob:musicFile(addMelody(shifted,cue)),stemMix:false}
  }
  if (!backing) throw new Error('Backing track is unavailable.')
  if (source==='instrumental') {
    if (!shift && !piano) return {blob:backing.audio,stemMix:false}
    const music=await decodeMusic(backing.audio)
    signal.throwIfAborted()
    const shifted=(shift ? await shiftMusic(music,shift,signal) : music) as Stereo
    if (!piano) return {blob:musicFile(shifted),stemMix:false}
    const cue=await monoAt([playStudy(song,shift)],sampleRate,musicRate)
    return {blob:musicFile(addMelody(shifted,cue)),stemMix:false}
  }
  // Separated backing: pair backing and original into one 4-channel WAV for sample-accurate real-time vocal mixing.
  const back=await decodeMusic(backing.audio)
  signal.throwIfAborted()
  const orig=matchLength(await loadOriginal(song.id,raw),back[0].length)
  signal.throwIfAborted()
  const four=shift ? await shiftMusic([back[0],back[1],orig[0],orig[1]],shift,signal) : [back[0],back[1],orig[0],orig[1]]
  let bPair:Stereo=[four[0]!,four[1]!], oPair:Stereo=[four[2]!,four[3]!]
  if (piano) {
    const cue=await monoAt([playStudy(song,shift)],sampleRate,musicRate)
    bPair=addMelody(bPair,cue)
    oPair=addMelody(oPair,cue)
  }
  return {blob:new Blob([waveBytes([bPair[0],bPair[1],oPair[0],oPair[1]],musicRate)],{type:'audio/wav'}),stemMix:true}
}
