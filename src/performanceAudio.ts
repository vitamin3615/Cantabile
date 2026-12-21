import { decodeMusic, monoAt } from './audio'
import { addMelody, musicRate, splitBacking } from './backing'
import { playStudy } from './demo'
import { clock, media, sampleRate, waveBytes } from './lesson'
import type { BackingTrack, Song, Stereo } from './types'

/** Encode music for local storage or playback, retaining both channels. */
function musicFile(channels:Stereo) {
  return new Blob([waveBytes(channels,musicRate)],{type:'audio/wav'})
}

/** Prepare a backing from an uploaded song. Older songs have only a mono practice copy. */
export async function makeBacking(id:string,raw:Float32Array,signal:AbortSignal,progress:(ratio:number)=>void):Promise<BackingTrack> {
  const original=await media<Blob>(id+':stereo')
  const mono=original?undefined:await monoAt([raw],sampleRate,musicRate)
  const input:Stereo=original?await decodeMusic(original):[mono!,mono!]
  signal.throwIfAborted()
  const job=crypto.randomUUID()
  /** Cancel only this conversion, including an outstanding inference step. */
  const stop=()=>{void window.studio.endSeparation(job)}
  signal.addEventListener('abort',stop,{once:true})
  try {
    const mix=await splitBacking(input,async block=>{
      signal.throwIfAborted()
      const result=await window.studio.separate(job,block)
      signal.throwIfAborted()
      return result
    },progress)
    return {kind:'separated',audio:musicFile(mix)}
  } finally {
    signal.removeEventListener('abort',stop)
    stop()
  }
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

/** Transpose a stereo instrumental by semitones in a disposable worker, stopping when the user switches sources. */
function shiftMusic(channels:Stereo,semitones:number,signal:AbortSignal):Promise<Stereo> {
  const worker=new Worker(new URL('./shift.worker.ts',import.meta.url),{type:'module'})
  /** Release the worker's samples after cancellation, success or failure. */
  const stop=()=>worker.terminate()
  return new Promise<Stereo>((resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
    worker.onmessage=({data})=>data.error ? reject(new Error(data.error)) : resolve(data.channels)
    worker.onerror=e=>reject(new Error(e.message))
    worker.postMessage({channels,rate:musicRate,semitones},Array.from(new Set(channels.map(c=>c.buffer))))
  }).finally(stop)
}

/** Render a full performance from the shifted score and optional instrumental. Never play the practice recording. */
export async function performanceAudio(song:Song,shift:number,backing:BackingTrack|undefined,piano:boolean,signal:AbortSignal) {
  if (!backing) {
    const cue=playStudy(song,shift)
    return new Blob([waveBytes([cue],sampleRate)],{type:'audio/wav'})
  }
  if (!shift && !piano) return backing.audio
  const music=await decodeMusic(backing.audio)
  signal.throwIfAborted()
  const shifted=shift ? await shiftMusic(music,shift,signal) : music
  if (!piano) return musicFile(shifted)
  const cue=await monoAt([playStudy(song,shift)],sampleRate,musicRate)
  return musicFile(addMelody(shifted,cue))
}
