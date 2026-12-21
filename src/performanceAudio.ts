import { decodeMusic, monoAt } from './audio'
import { addMelody, musicRate, splitBacking } from './backing'
import { playStudy } from './demo'
import { clock, media, sampleRate, waveBytes } from './lesson'
import type { BackingTrack, Song, Stereo } from './types'

export type KaraokeSource = 'piano' | 'original' | 'separated' | 'instrumental'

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
