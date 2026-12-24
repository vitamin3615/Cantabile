import { musicRate } from './backing'
import { sampleRate } from './lesson'
import type { Note, Song, Stereo, VoiceProfile } from './types'

interface PianoSample {
  nominalMidi: number
  trueMidi: number
  pcm: Int16Array
}

interface PianoBank {
  rate: number
  samples: PianoSample[]
}

/** Parse a compact SALP binary multisample bank produced by scripts/build-piano-bank.mjs. */
function parseBank(bytes: Uint8Array): PianoBank | undefined {
  if (bytes.byteLength < 12) return undefined
  if (bytes[0] !== 0x53 || bytes[1] !== 0x41 || bytes[2] !== 0x4c || bytes[3] !== 0x50) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const rate = view.getUint32(4, true)
  const count = view.getUint32(8, true)
  const headerBytes = 12 + count * 16
  if (!rate || !count || bytes.byteLength < headerBytes) return undefined
  const samples: PianoSample[] = []
  for (let i = 0; i < count; i++) {
    const off = 12 + i * 16
    const nominalMidi = view.getInt32(off, true)
    const trueMidi = view.getFloat32(off + 4, true)
    const sampleOff = view.getUint32(off + 8, true)
    const sampleLen = view.getUint32(off + 12, true)
    const byteStart = bytes.byteOffset + headerBytes + sampleOff * 2
    if (headerBytes + (sampleOff + sampleLen) * 2 > bytes.byteLength) return undefined
    samples.push({ nominalMidi, trueMidi, pcm: new Int16Array(bytes.buffer, byteStart, sampleLen) })
  }
  return { rate, samples }
}

/** Load the bundled CC-BY 3.0 Salamander Grand Piano V3 sample bank once across Node and Electron renderer environments. */
async function loadBank(): Promise<PianoBank | undefined> {
  try {
    if (typeof window === 'undefined') {
      const fsMod = 'node:' + 'fs'
      const { readFileSync } = await import(/* @vite-ignore */ fsMod)
      const raw: Uint8Array = readFileSync(new URL('../public/salamander.bin', import.meta.url))
      return parseBank(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength))
    }
    const res = await fetch(new URL('./salamander.bin', window.location.href))
    if (!res.ok) return undefined
    return parseBank(new Uint8Array(await res.arrayBuffer()))
  } catch {
    return undefined
  }
}

const bank: PianoBank | undefined = await loadBank()

/** Report whether the real Salamander Grand Piano V3 multisample bank is loaded. */
export function pianoBankLoaded(): boolean {
  return !!bank && bank.samples.length > 0
}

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

/** Select the closest recorded multisample by nominal MIDI pitch. */
function nearestSample(midi: number): PianoSample {
  const list = bank!.samples
  let best = list[0]!
  let bestDist = Math.abs(best.nominalMidi - midi)
  for (let i = 1; i < list.length; i++) {
    const dist = Math.abs(list[i]!.nominalMidi - midi)
    if (dist < bestDist) { best = list[i]!; bestDist = dist }
  }
  return best
}

/** Return the gain of a note relative to its part, so that written loudness stresses beats without making the part louder. */
function writtenStress(part: readonly Note[]) {
  const levels = part.map((n) => n.velocity ?? 0).filter(Boolean).sort((a, b) => a - b)
  const usual = levels[levels.length >> 1]
  // Loudness grows with the square of MIDI velocity, as measured on Everyone Piano's own recordings.
  return (n: Note) => n.velocity && usual ? Math.max(0.5, Math.min(1.7, (n.velocity / usual) ** 2)) : 1
}

/** Render a song's piano accompaniment and melody into left/right channels using real Salamander Grand Piano samples. */
function renderPianoChannels(song: Song, shift: number, rate: number, stereo: boolean, accompany = true): Stereo {
  const totalFrames = Math.max(0, Math.ceil(song.duration * rate))
  const left = new Float32Array(totalFrames)
  const right = stereo ? new Float32Array(totalFrames) : left
  if (totalFrames === 0) return [left, right]

  const releaseSec = 0.18
  const nyq = rate * 0.45
  // Two-hand sheet music rings on as with the pedal down. Melody guides and exercises stay dry, so every pitch is heard alone.
  const ringSec = accompany && (song.kind === 'score' || song.score) ? 2 : 0
  const fade = Math.exp(-1 / (2 * rate))
  const damper = Math.exp(-1 / (0.055 * rate))
  const strikes: { start: number; midi: number; length: number; gain: number }[] = []

  /** Queue one piano note at start (seconds), MIDI pitch, sustain length (seconds), and peak velocity gain. */
  function piano(start: number, midi: number, length: number, gain: number) {
    strikes.push({ start, midi, length, gain })
  }

  /** Mix one queued note. ring is how long (seconds) it fades naturally before the damper stops it. */
  function mix(start: number, midi: number, length: number, gain: number, ring: number) {
    if (length <= 0 || !Number.isFinite(midi)) return
    const pan = stereo ? Math.max(-0.22, Math.min(0.22, ((midi - 60) / 24) * 0.22)) : 0
    const gL = stereo ? gain * (1 - pan) : gain
    const gR = stereo ? gain * (1 + pan) : gain
    const base = Math.round(start * rate)
    const holdDur = Math.max(0.04, length)
    const dampAt = holdDur + ring
    const totalDur = dampAt + releaseSec
    let level = 1
    /** Level at t seconds, called once per sample in order: full while held, then a slow fade, then the damper. */
    const envelope = (t: number) => {
      if (t <= holdDur) return 1
      if (t <= dampAt) return level *= fade
      level *= damper
      return level * Math.max(0, 1 - (t - dampAt) / releaseSec)
    }
    const maxCount = Math.min(Math.ceil(totalDur * rate), totalFrames - base)
    if (maxCount <= 0) return

    if (bank) {
      const sample = nearestSample(midi)
      const pcm = sample.pcm
      const pcmLen = pcm.length
      const step = (bank.rate / rate) * Math.pow(2, (midi - sample.trueMidi) / 12)
      const inv = 1 / 32768
      const warm = gain < 0.28
      const lpAlpha = warm ? Math.exp((-2 * Math.PI * 2400) / rate) : 0
      let lp = 0
      const startIdx = Math.max(0, -base)
      for (let i = startIdx; i < maxCount; i++) {
        const pos = i * step
        const idx = pos | 0
        if (idx >= pcmLen - 1) break
        const u = pos - idx
        // 4-point Catmull-Rom / Hermite cubic interpolation preserves piano overtones cleanly under <= +-1.5 st shift.
        const s0 = pcm[idx > 0 ? idx - 1 : 0]! * inv
        const s1 = pcm[idx]! * inv
        const s2 = pcm[idx + 1]! * inv
        const s3 = pcm[idx + 2 < pcmLen ? idx + 2 : pcmLen - 1]! * inv
        const c1 = 0.5 * (s2 - s0)
        const c2 = s0 - 2.5 * s1 + 2 * s2 - 0.5 * s3
        const c3 = 0.5 * (s3 - s0) + 1.5 * (s1 - s2)
        let val = s1 + u * (c1 + u * (c2 + u * c3))
        if (warm) {
          lp = (1 - lpAlpha) * val + lpAlpha * lp
          val = lp
        }
        const outVal = val * envelope(i / rate)
        const outIdx = base + i
        left[outIdx]! += outVal * gL
        if (stereo) right[outIdx]! += outVal * gR
      }
      return
    }

    // Fallback procedural piano if bank is unavailable.
    const f0 = 440 * 2 ** ((midi - 69) / 12)
    const omega = (f0 * 2 * Math.PI) / rate
    const decayRate = 1.15 * Math.pow(2, (midi - 60) / 26)
    const h2 = f0 * 2 < nyq ? 0.30 : 0
    const h3 = f0 * 3 < nyq ? 0.12 : 0
    const h4 = f0 * 4 < nyq ? 0.05 : 0
    const startIdx = Math.max(0, -base)
    for (let i = startIdx; i < maxCount; i++) {
      const p = i * omega
      const t = i / rate
      const env = envelope(t) * Math.min(1, t * 95) * (0.68 * Math.exp(-decayRate * t) + 0.32 * Math.exp(-0.38 * decayRate * t))
      let wave = Math.sin(p)
      if (h2) wave += h2 * Math.sin(p * 2.0005) * Math.exp(-decayRate * 1.8 * t)
      if (h3) wave += h3 * Math.sin(p * 3.0016) * Math.exp(-decayRate * 2.8 * t)
      if (h4) wave += h4 * Math.sin(p * 4.0038) * Math.exp(-decayRate * 3.8 * t)
      const outIdx = base + i
      left[outIdx]! += wave * env * gL
      if (stereo) right[outIdx]! += wave * env * gR
    }
  }

  // Warm open piano accompaniment for Evening Light in F2..E4 (fixing the previous F1..E2 sub-bass mud).
  const roots = [48,43,45,41,48,43,41,43,45,48,41,43,48,41,43,48]
  if (accompany && song.id === demo.id) roots.forEach((base,i) => {
    const root = 41 + (((base + shift - 41) % 12) + 12) % 12
    piano(i*3, root, 2.7, .17)
    piano(i*3+.75, root+7, 1.8, .12)
    piano(i*3+1.5, root+12, 1.35, .13)
    piano(i*3+2.25, root+7, .75, .09)
  })

  // Render written left-hand / harmony accompaniment at +shift (track key only, never vocal octave-shifted).
  if (accompany && song.accompaniment?.length) {
    const acc = song.accompaniment
    const stress = writtenStress(acc)
    for (let i = 0; i < acc.length; i++) {
      const note = acc[i]!
      const dur = Math.min(song.duration - note.start, Math.max(0.05, note.end - note.start))
      let chordCount = 1
      for (let j = i - 1; j >= 0 && note.start - acc[j]!.start <= 0.03; j--) chordCount++
      for (let j = i + 1; j < acc.length && acc[j]!.start - note.start <= 0.03; j++) chordCount++
      piano(note.start, note.midi + shift, dur, stress(note) * 0.16 / Math.sqrt(chordCount))
    }
  }

  const stressMelody = writtenStress(song.guide ?? song.phrases.flatMap((p) => p.notes))
  // Render unphrased score guide notes (e.g. piano intro/interlude before lyrics begin) when playing full accompaniment.
  if (accompany && song.guide?.length && (song.kind === 'score' || song.score)) {
    for (const note of song.guide) {
      const insidePhrase = song.phrases.some((p) => note.end > p.start + 0.01 && note.start < p.end - 0.01)
      if (insidePhrase) continue
      const dur = Math.min(song.duration - note.start, Math.max(0.05, note.end - note.start))
      piano(note.start, note.midi + shift, dur, 0.44 * stressMelody(note))
    }
  }

  for (const p of song.phrases) {
    const notes = p.notes
    let lo = Infinity, hi = -Infinity
    for (const n of notes) {
      if (n.midi < lo) lo = n.midi
      if (n.midi > hi) hi = n.midi
    }
    const span = Math.max(1, hi - lo)
    for (let i = 0; i < notes.length; i++) {
      const note = notes[i]!
      const dur = Math.min(song.duration - note.start, Math.max(0.05, note.end - note.start))
      // Musical phrase arch: gently swell toward higher melody notes and ease off on the phrase-final release.
      let dyn = 1
      if (notes.length >= 3) {
        const contour = (note.midi - lo) / span
        dyn = 0.91 + 0.15 * contour
        if (i === notes.length - 1) dyn *= 0.93
      }
      if (dur < 0.22) dyn *= 0.84 + 0.16 * (dur / 0.22)
      piano(note.start, note.midi, dur, 0.56 * dyn * stressMelody(note))
    }
  }

  // Go backward, so each note knows when its key is struck again. That strike stops the earlier ringing.
  const struck = new Map<number, number>()
  for (const { start, midi, length, gain } of strikes.sort((a, b) => b.start - a.start)) {
    const again = struck.get(midi) ?? Infinity
    mix(start, midi, length, gain, Math.max(0, Math.min(ringSec, again - start - length)))
    struck.set(midi, start)
  }

  // Subtle prime-spaced room reflections scaled to sample rate for studio warmth without metallic ringing.
  const dryL = left.slice()
  const dryR = stereo ? right.slice() : dryL
  const tap1 = Math.round((1031 * rate) / musicRate)
  const tap2 = Math.round((1657 * rate) / musicRate)
  const tap3 = Math.round((2593 * rate) / musicRate)
  let peak = 0
  for (let i = 0; i < totalFrames; i++) {
    let sL = dryL[i]!
    if (i >= tap1) sL += dryR[i - tap1]! * 0.032
    if (i >= tap2) sL += dryL[i - tap2]! * 0.022
    if (i >= tap3) sL += dryR[i - tap3]! * 0.014
    left[i] = sL
    const aL = Math.abs(sL)
    if (aL > peak) peak = aL
    if (stereo) {
      let sR = dryR[i]!
      if (i >= tap1) sR += dryL[i - tap1]! * 0.032
      if (i >= tap2) sR += dryR[i - tap2]! * 0.022
      if (i >= tap3) sR += dryL[i - tap3]! * 0.014
      right[i] = sR
      const aR = Math.abs(sR)
      if (aR > peak) peak = aR
    }
  }
  if (peak > 0.96) {
    const scale = 0.96 / peak
    for (let i = 0; i < totalFrames; i++) {
      left[i]! *= scale
      if (stereo) right[i]! *= scale
    }
  }
  return [left, right]
}

/** Play a prepared melody as mono PCM at the requested sample rate using real Salamander Grand Piano samples. */
export function playStudy(song: Song = demo, shift = 0, rate = sampleRate, accompany = true): Float32Array {
  return renderPianoChannels(song, shift, rate, false, accompany)[0]
}

/** Play a prepared melody in 44.1 kHz stereo using real Salamander Grand Piano samples. */
export function playStudyStereo(song: Song = demo, shift = 0, rate = musicRate, accompany = true): Stereo {
  return renderPianoChannels(song, shift, rate, true, accompany)
}

/** Render a short mono piano cue from notes timed relative to the start of the preview, in seconds. */
export function pianoCue(notes: Note[], duration: number, rate = sampleRate): Float32Array {
  return playStudy({id:'cue',kind:'demo',title:'',artist:'',bpm:80,duration,
    phrases:[{start:0,end:duration,text:'',notes}]}, 0, rate)
}

/** Render a short 44.1 kHz stereo piano cue from notes timed relative to the start of the preview, in seconds. */
export function pianoCueStereo(notes: Note[], duration: number, rate = musicRate): Stereo {
  return playStudyStereo({id:'cue',kind:'demo',title:'',artist:'',bpm:80,duration,
    phrases:[{start:0,end:duration,text:'',notes}]}, 0, rate)
}

/** Pair the target note with the matching slice of a take (16 kHz mono) that began at song time from and speed rate. */
export function noteComparison(note:Note, take:Float32Array, from:number, rate:number) {
  const start=Math.max(0,Math.round((note.start-from)*sampleRate/rate))
  const end=Math.min(take.length,Math.round((note.end-from)*sampleRate/rate))
  const voice=take.subarray(start,end)
  const length=Math.max(.65,Math.min(1.6,voice.length/sampleRate))
  const cue=pianoCue([{start:0,end:length,midi:note.midi}],length+.28)
  const pcm=new Float32Array(cue.length+voice.length)
  pcm.set(cue)
  // A short fade avoids a click if the boundary cuts through a vowel.
  for(let i=0;i<voice.length;i++) pcm[cue.length+i]=voice[i]!*Math.min(1,i/80,(voice.length-i-1)/80)
  return {pcm,voiceAt:cue.length/sampleRate}
}

/** Pair a 44.1 kHz stereo Salamander piano target note with the upsampled matching slice of the singer's recorded take. */
export function noteComparisonStereo(note:Note, take:Float32Array, from:number, rate:number): {channels:Stereo; voiceAt:number} {
  const start=Math.max(0,Math.round((note.start-from)*sampleRate/rate))
  const end=Math.min(take.length,Math.round((note.end-from)*sampleRate/rate))
  const voice=take.subarray(start,end)
  const length=Math.max(.65,Math.min(1.6,voice.length/sampleRate))
  const cue=pianoCueStereo([{start:0,end:length,midi:note.midi}],length+.28,musicRate)
  const vLen=Math.round(voice.length*musicRate/sampleRate)
  const outL=new Float32Array(cue[0].length+vLen)
  const outR=new Float32Array(cue[1].length+vLen)
  outL.set(cue[0])
  outR.set(cue[1])
  const ratio=sampleRate/musicRate
  const fade=Math.min(220,vLen>>2)
  for (let i=0;i<vLen;i++) {
    const pos=i*ratio
    const idx=Math.min(voice.length-1,pos|0)
    const next=Math.min(voice.length-1,idx+1)
    const frac=pos-idx
    let s=(voice[idx]??0)*(1-frac)+(voice[next]??0)*frac
    if (fade>0) s*=Math.min(1,i/fade,(vLen-i-1)/fade)
    outL[cue[0].length+i]=s
    outR[cue[1].length+i]=s
  }
  return {channels:[outL,outR],voiceAt:cue[0].length/musicRate}
}
