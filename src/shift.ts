import { createSignalsmithStretch } from 'signalsmith-stretch-js'
import { sampleRate } from './lesson'

/** Shift a decoded mono recording by semitones while leaving sample count and the original buffer intact. */
export async function shiftAudio(samples: Float32Array, semitones: number) {
  if (!semitones) return samples
  const engine = await createSignalsmithStretch()
  try {
    const result = await engine.process({
      channels: [samples], sampleRate, pitchSemitones: semitones, timeRatio: 1,
      advanced: {formantCompensation:true}
    })
    const output = result.channels[0]
    let peak = 1
    for (const sample of output) peak = Math.max(peak,Math.abs(sample))
    if (peak>1) for(let i=0;i<output.length;i++) output[i] /= peak
    return output
  } finally {
    engine.dispose()
  }
}
