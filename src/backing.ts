import type { Stereo } from './types'

export const musicRate=44100
export const blockSize=343980
const overlap=blockSize/4
const stride=blockSize-overlap

export interface BackingStemsOut {
  vocals?: Stereo
  gain?: number
}

/** Sum only the drums, bass and other stereo outputs from the four-stem Demucs model. */
export function accompaniment(stems:Float32Array) {
  const length=blockSize*2
  if (stems.length!==length*4) throw new Error('Unexpected separation model output.')
  const mix=new Float32Array(length)
  for (let i=0;i<length;i++) mix[i]=stems[i]!+stems[length+i]!+stems[length*2+i]!
  return mix
}

/** Extract the direct stereo vocals stem (index 3) from the four-stem Demucs model output. */
export function vocalStem(stems:Float32Array) {
  const length=blockSize*2
  if (stems.length!==length*4) throw new Error('Unexpected separation model output.')
  return stems.slice(length*3,length*4)
}

/** Mix a subtle guide piano into a stereo track at 44.1 kHz without mutating the source channels. */
export function addMelody(channels:Stereo,melody:Float32Array):Stereo {
  return channels.map(channel=>{
    const mix=new Float32Array(channel.length)
    for (let i=0;i<channel.length;i++) mix[i]=channel[i]*.74+(melody[i]??0)*.36
    return mix
  }) as Stereo
}

/** Scale all paired channels by one common factor if their joint peak exceeds ceiling, preserving exact inter-channel ratios. */
export function limitJointPeak(channels:Float32Array[], ceiling=.98):number {
  let peak=0
  for (const ch of channels) {
    for (let i=0;i<ch.length;i++) {
      const a=Math.abs(ch[i]!)
      if (a>peak) peak=a
    }
  }
  if (!(peak>ceiling) || !Number.isFinite(peak)) return 1
  const scale=ceiling/peak
  for (const ch of channels) for (let i=0;i<ch.length;i++) ch[i]! *= scale
  return scale
}

/** Process a recording one stereo block at a time. Crossfade overlaps, optionally capture direct vocals, and normalize finalized peaks. */
export async function splitBacking(
  channels:Stereo,
  run:(block:Float32Array)=>Promise<Float32Array>,
  progress:(ratio:number)=>void,
  onBlock?:(output:Stereo,completedFrames:number,blockIndex:number,totalBlocks:number)=>Promise<void>|void,
  stemsOut?:BackingStemsOut
) {
  const length=channels[0].length
  const output:Stereo=[new Float32Array(length),new Float32Array(length)]
  if (!length || channels[1].length!==length) throw new Error('This recording has no usable stereo audio.')
  const vocals=stemsOut?.vocals
  const totalBlocks=length<=blockSize ? 1 : Math.ceil((length-blockSize)/stride)+1
  let blockIndex=0
  for (let start=0;start<length;start+=stride) {
    blockIndex++
    const end=Math.min(start+blockSize,length)
    const block=new Float32Array(blockSize*2)
    block.set(channels[0].subarray(start,end))
    block.set(channels[1].subarray(start,end),blockSize)
    const result=await run(block)
    const hasVocals=result.length===block.length*2
    if (result.length!==block.length && !hasVocals) throw new Error('Incomplete instrumental audio.')
    for (let side=0;side<2;side++) {
      const outCh=output[side]!
      const vocCh=hasVocals && vocals ? vocals[side] : undefined
      const accOff=side*blockSize
      const vocOff=block.length+side*blockSize
      for (let i=0;i<end-start;i++) {
        const weight=start && i<overlap ? i/overlap : 1
        outCh[start+i]=outCh[start+i]!*(1-weight)+result[accOff+i]!*weight
        if (vocCh) vocCh[start+i]=vocCh[start+i]!*(1-weight)+result[vocOff+i]!*weight
      }
    }
    progress(end/length)
    if (onBlock && end<length) await onBlock(output,Math.min(length,start+stride),blockIndex,totalBlocks)
    if (end===length) break
  }
  // Measure peak strictly on finalized overlap-added samples so overwritten block tails cannot bias gain.
  let peak=0
  for (const channel of output) {
    for (let i=0;i<length;i++) {
      const a=Math.abs(channel[i]!)
      if (a>peak) peak=a
    }
  }
  if (!(peak>.0005) || !Number.isFinite(peak)) throw new Error('No clear backing was found. Use Original track or add an instrumental.')
  const gain=peak>.98 ? .98/peak : 1
  if (stemsOut) stemsOut.gain=gain
  if (gain<1) for (const channel of output) for (let i=0;i<length;i++) channel[i]! *= gain
  return output
}
