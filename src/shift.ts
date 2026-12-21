import { createSignalsmithStretch } from 'signalsmith-stretch-js'
import { sampleRate } from './lesson'

/** Shift a decoded mono recording by semitones while leaving sample count and the original buffer intact. */
export async function shiftAudio(samples: Float32Array, semitones: number) {
  return (await shiftChannels([samples],sampleRate,semitones))[0]
}

/** Shift all channels together at their native sample rate to preserve stereo phase and timing. */
export async function shiftChannels(channels:Float32Array[],rate:number,semitones:number) {
  if (!semitones) return channels
  const engine = await createSignalsmithStretch()
  try {
    const result = await engine.process({
      channels, sampleRate:rate, pitchSemitones:semitones, timeRatio:1,
      advanced: {formantCompensation:channels.length===1}
    })
    let peak = 1
    for (const channel of result.channels) for(const sample of channel) peak=Math.max(peak,Math.abs(sample))
    if (peak>1) for(const channel of result.channels) for(let i=0;i<channel.length;i++) channel[i]/=peak
    return result.channels
  } finally {
    engine.dispose()
  }
}
