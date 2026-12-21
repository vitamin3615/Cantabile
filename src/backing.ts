import type { Stereo } from './types'

export const musicRate=44100
export const blockSize=343980
const overlap=blockSize/4
const stride=blockSize-overlap

/** Sum only the drums, bass and other stereo outputs from the four-stem Demucs model. */
export function accompaniment(stems:Float32Array) {
  const length=blockSize*2
  if (stems.length!==length*4) throw new Error('Unexpected separation model output.')
  const mix=new Float32Array(length)
  for (let i=0;i<length;i++) mix[i]=stems[i]+stems[length+i]+stems[length*2+i]
  return mix
}

/** Process a recording one stereo block at a time. Crossfade overlaps, preserve its duration and report completion. */
export async function splitBacking(channels:Stereo,run:(block:Float32Array)=>Promise<Float32Array>,progress:(ratio:number)=>void) {
  const length=channels[0].length
  const output:Stereo=[new Float32Array(length),new Float32Array(length)]
  if (!length || channels[1].length!==length) throw new Error('This recording has no usable stereo audio.')
  let peak=0
  for (let start=0;start<length;start+=stride) {
    const end=Math.min(start+blockSize,length)
    const block=new Float32Array(blockSize*2)
    block.set(channels[0].subarray(start,end))
    block.set(channels[1].subarray(start,end),blockSize)
    const result=await run(block)
    if (result.length!==block.length) throw new Error('Incomplete instrumental audio.')
    for (let side=0;side<2;side++) {
      for (let i=0;i<end-start;i++) {
        const weight=start && i<overlap ? i/overlap : 1
        const sample=output[side][start+i]*(1-weight)+result[side*blockSize+i]*weight
        output[side][start+i]=sample
        peak=Math.max(peak,Math.abs(sample))
      }
    }
    progress(end/length)
    if (end===length) break
  }
  if (!(peak>.0005) || !Number.isFinite(peak)) throw new Error('No clear backing was found. Use piano or add an instrumental.')
  if (peak>.98) for(const channel of output) for(let i=0;i<length;i++) channel[i]*=.98/peak
  return output
}

/** Mix the optional piano guide with an instrumental at the same sample rate, limiting peaks without clipping. */
export function addMelody(channels:Stereo,melody:Float32Array) {
  return channels.map(channel=>{
    const mix=new Float32Array(channel.length)
    for(let i=0;i<mix.length;i++) mix[i]=channel[i]*.74+(melody[i]??0)*.36
    return mix
  }) as Stereo
}
