import { decodeMusic, monoAt } from './audio'
import { addMelody, limitJointPeak, musicRate, splitBacking } from './backing'
import type { BackingStemsOut } from './backing'
import { playStudy } from './demo'
import { playPiano } from './grand'
import { transpose } from './fit'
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
  onVocalPcm?: (vocalPcm: Float32Array, coveredSec?: number) => Promise<void> | void
  controller?: AbortController
  waiters: JobWaiter[]
}

const queue: SeparationJob[] = []
const generation = new Map<string, number>()
let activeJob: SeparationJob | undefined
let snapshot: SeparationSnapshot = { progress: 0, queuedIds: [] }
const listeners = new Set<() => void>()
let recordingLeases = 0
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

/** Acquire a microphone-recording lease that pauses background separation between inference blocks until released. */
export function acquireRecording(): () => void {
  recordingLeases++
  let released = false
  return () => {
    if (released) return
    released = true
    recordingLeases = Math.max(0, recordingLeases - 1)
    if (recordingLeases === 0) {
      for (const resume of idleWaiters) resume()
      idleWaiters.clear()
    }
  }
}

/** Pause or resume background vocal separation between inference blocks while a microphone take is active. */
export function setRecordingBusy(busy: boolean) {
  recordingLeases = busy ? Math.max(1, recordingLeases) : 0
  if (recordingLeases === 0) {
    for (const resume of idleWaiters) resume()
    idleWaiters.clear()
  }
}

/** Wait until all microphone recordings finish, rejecting promptly if the job is cancelled. */
function waitRecordingIdle(signal: AbortSignal): Promise<void> {
  if (recordingLeases === 0) return Promise.resolve()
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

/** Recover a 16 kHz mono isolated vocal copy from a previously saved separated backing without re-running separation. */
export async function recoverVocalPcm(id:string, raw:Float32Array):Promise<Float32Array|undefined> {
  const existing=await media<BackingTrack>(id+':backing').catch(()=>undefined)
  if (existing?.kind!=='separated') return undefined
  try {
    const [orig,back]=await Promise.all([loadOriginal(id,raw),decodeMusic(existing.audio)])
    const len=Math.min(orig[0].length,back[0].length)
    if (len<musicRate*.5) return undefined
    const invGain=existing.gain && existing.gain>0 ? 1/existing.gain : 1
    const vL=new Float32Array(len), vR=new Float32Array(len)
    const oL=orig[0], oR=orig[1], bL=back[0], bR=back[1]
    for (let i=0;i<len;i++) {
      vL[i]=oL[i]!-bL[i]!*invGain
      vR[i]=oR[i]!-bR[i]!*invGain
    }
    const vocalPcm=await monoAt([vL,vR],musicRate,sampleRate)
    try { await media(id+':vocals',vocalPcm) } catch {}
    return vocalPcm
  } catch { return undefined }
}

/** Return true when stereo channels contain non-zero separated audio. */
function hasSignal(channels:Stereo):boolean {
  for (let i=0;i<channels[0].length;i+=32) {
    if (Math.abs(channels[0][i]!)>1e-5 || Math.abs(channels[1][i]!)>1e-5) return true
  }
  return false
}

/** Prepare a backing from an uploaded song and return a 16 kHz mono isolated vocal copy from HT-Demucs's direct vocal stem. */
export async function makeBacking(
  id:string,
  raw:Float32Array,
  signal:AbortSignal,
  progress:(ratio:number)=>void,
  onPartialVocal?:(vocalPcm:Float32Array,coveredSec:number)=>Promise<void>|void
):Promise<{track:BackingTrack;vocalPcm:Float32Array}> {
  const input=await loadOriginal(id,raw)
  signal.throwIfAborted()
  const len=input[0].length
  const stemsOut:BackingStemsOut={vocals:[new Float32Array(len),new Float32Array(len)],gain:1}
  const job=crypto.randomUUID()
  /** Cancel only this conversion, including an outstanding inference step. */
  const stop=()=>{void window.studio.endSeparation(job)}
  signal.addEventListener('abort',stop,{once:true})
  let partialChain=Promise.resolve()
  try {
    const mix=await splitBacking(input,async block=>{
      signal.throwIfAborted()
      if (recordingLeases>0) await waitRecordingIdle(signal)
      signal.throwIfAborted()
      const result=await window.studio.separate(job,block)
      signal.throwIfAborted()
      return result
    },progress,(partialMix,completedFrames,blockIndex,totalBlocks)=>{
      if (!onPartialVocal || signal.aborted || totalBlocks<10) return
      if (blockIndex!==6 && !(blockIndex>6 && (blockIndex-6)%12===0)) return
      const direct=stemsOut.vocals!
      const vL=new Float32Array(completedFrames), vR=new Float32Array(completedFrames)
      if (hasSignal([direct[0].subarray(0,completedFrames),direct[1].subarray(0,completedFrames)])) {
        vL.set(direct[0].subarray(0,completedFrames))
        vR.set(direct[1].subarray(0,completedFrames))
      } else {
        for (let i=0;i<completedFrames;i++) {
          vL[i]=input[0][i]!-(partialMix[0][i]??0)
          vR[i]=input[1][i]!-(partialMix[1][i]??0)
        }
      }
      const covered=completedFrames/musicRate
      partialChain=partialChain.then(async()=>{
        if (signal.aborted) return
        const partial=await monoAt([vL,vR],musicRate,sampleRate)
        if (!signal.aborted) await onPartialVocal(partial,covered)
      }).catch(()=>{})
    },stemsOut)
    const direct=stemsOut.vocals!
    let vocalStereo:Stereo
    if (hasSignal(direct)) {
      vocalStereo=direct
    } else {
      const invGain=stemsOut.gain && stemsOut.gain>0 ? 1/stemsOut.gain : 1
      const vL=new Float32Array(len), vR=new Float32Array(len)
      for (let i=0;i<len;i++) {
        vL[i]=input[0][i]!-(mix[0][i]??0)*invGain
        vR[i]=input[1][i]!-(mix[1][i]??0)*invGain
      }
      vocalStereo=[vL,vR]
    }
    const vocalPcm=await monoAt(vocalStereo,musicRate,sampleRate)
    return {track:{kind:'separated',audio:musicFile(mix),gain:stemsOut.gain ?? 1},vocalPcm}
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
      if (existing && !job.force) {
        for (const w of job.waiters) w.resolve(existing)
        return
      }
    }
    const { track, vocalPcm } = await makeBacking(job.id, job.raw, controller.signal, p => {
      if (activeJob === job && !controller.signal.aborted) {
        job.progress = p
        emit()
      }
    }, (partial, coveredSec) => {
      if (!controller.signal.aborted) return job.onVocalPcm?.(partial, coveredSec)
    })
    controller.signal.throwIfAborted()
    try { await media(job.id + ':backing', track) }
    catch { /* Keep in-memory track usable if storage is full. */ }
    const result = controller.signal.aborted ? undefined : track
    for (const w of job.waiters) w.resolve(result)
    if (!controller.signal.aborted && job.onVocalPcm) {
      void Promise.resolve(job.onVocalPcm(vocalPcm)).catch(() => {})
    }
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
  options?: { force?: boolean; prioritize?: boolean; onVocalPcm?: (vocalPcm: Float32Array, coveredSec?: number) => Promise<void> | void }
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

/** Keep Karaoke piano guides in a clear lead register above left-hand chords and bass instruments. */
function karaokePianoSong(song:Song):Song {
  if (song.kind==='demo') return song
  const midis=song.phrases.flatMap(p=>p.notes.map(n=>n.midi)).filter(Number.isFinite).sort((a,b)=>a-b)
  if (!midis.length) return song
  let floor=52
  if (song.accompaniment?.length) {
    const acc=song.accompaniment.map(n=>n.midi).filter(Number.isFinite).sort((a,b)=>a-b)
    if (acc.length) floor=Math.max(floor,(acc[Math.floor(acc.length*.75)]??52)+4)
  }
  let lift=0
  const med=midis[midis.length>>1]!, maxMidi=midis[midis.length-1]!
  while (med+lift<floor && maxMidi+lift+12<=88) lift+=12
  return lift ? transpose(song,lift) : song
}

/** Render a karaoke audio blob at 44.1 kHz; separated tracks emit a gain-matched 4-channel WAV [backingL, backingR, originalL, originalR]. */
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
    const channels=await playPiano(karaokePianoSong(song),shift)
    signal.throwIfAborted()
    return {blob:new Blob([waveBytes(channels,musicRate)],{type:'audio/wav'}),stemMix:false}
  }
  if (source==='original') {
    const orig=await loadOriginal(song.id,raw)
    signal.throwIfAborted()
    const shifted=(shift ? await shiftMusic(orig,shift,signal) : orig) as Stereo
    if (!piano) return {blob:musicFile(shifted),stemMix:false}
    const cue=playStudy(karaokePianoSong(song),shift,musicRate,false)
    const mixed=addMelody(shifted,cue)
    limitJointPeak([mixed[0],mixed[1]])
    return {blob:musicFile(mixed),stemMix:false}
  }
  if (!backing) throw new Error('Backing track is unavailable.')
  if (source==='instrumental') {
    if (!shift && !piano) return {blob:backing.audio,stemMix:false}
    const music=await decodeMusic(backing.audio)
    signal.throwIfAborted()
    const shifted=(shift ? await shiftMusic(music,shift,signal) : music) as Stereo
    if (!piano) return {blob:musicFile(shifted),stemMix:false}
    const cue=playStudy(karaokePianoSong(song),shift,musicRate,false)
    const mixed=addMelody(shifted,cue)
    limitJointPeak([mixed[0],mixed[1]])
    return {blob:musicFile(mixed),stemMix:false}
  }
  // Separated backing: gain-match original to backing.gain so (1-v)*B + v*O keeps accompaniment level invariant across v in [0,1].
  const back=await decodeMusic(backing.audio)
  signal.throwIfAborted()
  const origRaw=matchLength(await loadOriginal(song.id,raw),back[0].length)
  signal.throwIfAborted()
  const g=backing.gain && backing.gain>0 && backing.gain<1 ? backing.gain : 1
  const orig:Stereo=g<1 ? [
    Float32Array.from(origRaw[0],s=>s*g),
    Float32Array.from(origRaw[1],s=>s*g)
  ] : origRaw
  const four=shift ? await shiftMusic([back[0],back[1],orig[0],orig[1]],shift,signal) : [back[0],back[1],orig[0],orig[1]]
  let bPair:Stereo=[four[0]!,four[1]!], oPair:Stereo=[four[2]!,four[3]!]
  if (piano) {
    const cue=playStudy(karaokePianoSong(song),shift,musicRate,false)
    bPair=addMelody(bPair,cue)
    oPair=addMelody(oPair,cue)
  }
  limitJointPeak([bPair[0],bPair[1],oPair[0],oPair[1]])
  return {blob:new Blob([waveBytes([bPair[0],bPair[1],oPair[0],oPair[1]],musicRate)],{type:'audio/wav'}),stemMix:true}
}
