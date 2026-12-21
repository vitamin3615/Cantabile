import { sampleRate } from './lesson'
import type { Note, Song, VoiceProfile } from './types'

const verses = [
  'When the evening settles in', 'And the sky turns lavender',
  'Every window fills with light', 'Like a little universe',
  'Let the quiet carry me', 'Past the rooftops to the sea',
  'When the echoes fade away', 'I will sing another day'
]
const melody = [
  [60,62,64,67,65,64,62], [59,60,62,64,62,60,59],
  [60,62,64,65,67,69,67], [65,64,62,60,59,60,62],
  [64,65,67,69,67,65,64], [62,64,65,67,65,64,62],
  [60,62,64,67,69,67,65], [64,62,60,62,64,62,60]
]
export const demo: Song = {
  id:'evening', kind:'demo', title:'Evening Light', artist:'Cantabile Originals', bpm:80, duration:48,
  phrases: verses.map((text,i) => ({
    text, start: i*6, end: i*6+6, notes: melody[i].map((midi,j) => ({
      midi, start:i*6 + j*.75, end:i*6 + j*.75 + (j === 6 ? 1.32 : .68)
    }))
  }))
}

// A common tempo keeps the pulse consistent when the four drills are combined.
const patterns = [
  {text:'Mmm', steps:[0], beats:[4]},
  {text:'Brr · lip trill', steps:[0,2,4,5,7,5,4,2,0], beats:[.5,.5,.5,.5,.5,.5,.5,.5,2]},
  {text:'Mee meh mah moh moo', steps:[7,5,4,2,0], beats:[1,1,1,1,2]},
  {text:'Yah yah yah yah yah yah yah', steps:[0,4,7,12,7,4,0], beats:[1,1,1,1,1,1,2]}
]
export const prompts = [
  'Hum gently for four beats. Let your lips and jaw stay loose. Choose a comfortable octave.',
  'Follow the notes on a light lip trill. If the trill stops, switch to a hum.',
  'Sing one vowel per note. Keep the sound even as the melody moves.',
  'Sing lightly up and back. Rest on the high note if it feels uncomfortable.'
]
export const warmup: Song = {
  id:'warmup', kind:'demo', title:'Vocal Warm-up', artist:'Four exercises', bpm:80, duration:24,
  phrases:patterns.map(({text,steps,beats},i)=>{
    let t = i*6
    return {start:t, end:t+6, text, notes:steps.map((step,j)=>{
      const start = t
      t += beats[j]*.75
      return {start,end:t-.035,midi:57+step}
    })}
  })
}

/** Set the unedited warm-up around the singer's easy note, shortening intervals to fit the checked span. */
export function voiceWarmup(song:Song, profile:VoiceProfile):Song|undefined {
  if (song.id!==warmup.id || song.phrases.length!==patterns.length) return
  const unchanged=song.phrases.every((phrase,i)=>phrase.notes.length===patterns[i].steps.length &&
    phrase.notes.every((n,j)=>n.midi===warmup.phrases[i].notes[j].midi))
  if (!unchanged) return
  const width=profile.high-profile.low
  const span=width>=12 ? 12 : width>=7 ? 7 : Math.min(5,width)
  const base=Math.max(profile.low,Math.min(profile.high-span,profile.center-Math.floor(span/2)))
  const steps=span>=7 ? [0,2,4,5,7] : span>=5 ? [0,2,4,2,5] :
    span===4 ? [0,2,4,2,0] : span===3 ? [0,2,3,2,0] : [0,1,2,1,0]
  const leap=span===12 ? [0,4,7,12] : span===7 ? [0,2,4,7] : span===5 ? [0,2,4,5] :
    [0,Math.floor(span/2),0,span]
  const drills=[
    [profile.center-base],
    [...steps,...steps.slice(0,4).reverse()],
    [...steps].reverse(),
    [...leap,...leap.slice(0,3).reverse()]
  ]
  return {...song,artist:'Four exercises for your voice',phrases:song.phrases.map((p,i)=>({
    ...p,notes:p.notes.map((note,j)=>({...note,midi:base+drills[i][j]}))
  }))}
}

/** Play a prepared melody at the requested sample rate, moving the built-in study's accompaniment by the same semitone shift. */
export function playStudy(song: Song = demo, shift = 0, rate = sampleRate) {
  const out = new Float32Array(Math.ceil(song.duration * rate))
  const nyq = rate * 0.45
  /** Add a piano tone at a time in seconds, with MIDI pitch, length in seconds and peak gain. */
  function piano(start: number, midi: number, length: number, gain: number) {
    if (length <= 0) return
    const f0 = 440 * 2**((midi - 69) / 12)
    const omega = f0 * 2 * Math.PI / rate
    const bright = Math.min(1, Math.max(0.35, (midi - 36) / 28))
    const touch = length < 0.22 ? gain * (0.76 + 0.24 * (length / 0.22)) : gain
    const decayRate = 1.15 * Math.pow(2, (midi - 60) / 26)
    const h2 = f0 * 2 < nyq ? 0.30 * bright : 0
    const h3 = f0 * 3 < nyq ? 0.12 * bright : 0
    const h4 = f0 * 4 < nyq ? 0.05 * bright : 0
    const h5 = f0 * 5 < nyq ? 0.025 * bright : 0
    const h6 = f0 * 6 < nyq ? 0.012 * bright : 0
    const base = Math.round(start * rate)
    const count = Math.min(Math.ceil(length * rate), out.length - base)
    for (let i = Math.max(0, -base); i < count; i++) {
      const p = i * omega, t = i / rate
      const env = touch * Math.min(1, t * 95, Math.max(0, (length - t) * 14)) *
        (0.68 * Math.exp(-decayRate * t) + 0.32 * Math.exp(-0.38 * decayRate * t))
      let wave = Math.sin(p)
      if (h2) wave += h2 * Math.sin(p * 2.0005)
      if (h3) wave += h3 * Math.sin(p * 3.0016)
      if (h4) wave += h4 * Math.sin(p * 4.0038)
      if (h5) wave += h5 * Math.sin(p * 5.0075)
      if (h6) wave += h6 * Math.sin(p * 6.013)
      out[base + i] += env * wave
    }
  }
  const roots = [48,43,45,41,48,43,41,43,45,48,41,43,48,41,43,48]
  if (song.id === demo.id) roots.forEach((base,i) => {
    // Keep left-hand roots folded into F2..E3 (MIDI 41..52) so transposed bass stays warm rather than sub-bass mud.
    const root = 41 + (((base + shift - 41) % 12) + 12) % 12
    piano(i*3,root-12,2.8,.09)
    piano(i*3+.75,root+7,1.8,.055)
    piano(i*3+1.5,root+12,1.3,.06)
    piano(i*3+2.25,root+7,.7,.04)
  })
  for(const p of song.phrases) for(const note of p.notes)
    piano(note.start,note.midi,Math.min(song.duration-note.start,note.end-note.start+.06),.43)
  // Subtle prime-spaced room reflections scaled to sample rate avoid metallic comb ringing while keeping vocal cues warm.
  const dry = out.slice()
  const tap1 = Math.round(1129 * rate / sampleRate)
  const tap2 = Math.round(1787 * rate / sampleRate)
  const tap3 = Math.round(2683 * rate / sampleRate)
  let peak = 0
  for (let i = 0; i < out.length; i++) {
    let s = dry[i]!
    if (i >= tap1) s += dry[i - tap1]! * 0.04
    if (i >= tap2) s += dry[i - tap2]! * 0.028
    if (i >= tap3) s += dry[i - tap3]! * 0.018
    out[i] = s
    const a = Math.abs(s)
    if (a > peak) peak = a
  }
  if (peak > 0.96) {
    const scale = 0.96 / peak
    for (let i = 0; i < out.length; i++) out[i] *= scale
  }
  return out
}

/** Render a short piano cue from notes timed relative to the start of the preview, in seconds. */
export function pianoCue(notes: Note[], duration: number, rate = sampleRate) {
  return playStudy({id:'cue',kind:'demo',title:'',artist:'',bpm:80,duration,
    phrases:[{start:0,end:duration,text:'',notes}]}, 0, rate)
}

/** Pair the target note with the matching slice of a take that began at song time from and speed rate. */
export function noteComparison(note:Note, take:Float32Array, from:number, rate:number) {
  const start=Math.max(0,Math.round((note.start-from)*sampleRate/rate))
  const end=Math.min(take.length,Math.round((note.end-from)*sampleRate/rate))
  const voice=take.subarray(start,end)
  const length=Math.max(.65,Math.min(1.6,voice.length/sampleRate))
  const cue=pianoCue([{start:0,end:length,midi:note.midi}],length+.28)
  const pcm=new Float32Array(cue.length+voice.length)
  pcm.set(cue)
  // A short fade avoids a click if the boundary cuts through a vowel.
  for(let i=0;i<voice.length;i++) pcm[cue.length+i]=voice[i]*Math.min(1,i/80,(voice.length-i-1)/80)
  return {pcm,voiceAt:cue.length/sampleRate}
}
