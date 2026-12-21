import { detectMidi } from './analysis'
import { sampleRate, wav, waveBytes } from './lesson'
import { musicRate } from './backing'
import { acquireRecording } from './performanceAudio'
import type { Note, Point, Lesson, Stereo } from './types'

/** Offload long audio work to a disposable worker so the transport stays responsive. */
export function scan<T extends Point[] | Lesson>(pcm: Float32Array, title?: string, isolated = false): Promise<T> {
  const worker = new Worker(new URL('./pitch.worker.ts', import.meta.url), {type:'module'})
  return new Promise<T>((resolve, reject) => {
    worker.onmessage = ({data}) => data.error ? reject(new Error(data.error)) : resolve(data.output)
    worker.onerror = event => reject(new Error(event.message))
    worker.postMessage({task: title === undefined ? 'take' : 'song', pcm, title, isolated})
  }).finally(() => worker.terminate())
}

/** Decode an audio or video blob for stereo accompaniment. Duplicate mono sources into both channels. */
export async function decodeMusic(file:Blob):Promise<Stereo> {
  const ctx = new OfflineAudioContext(2,1,musicRate)
  const audio=await ctx.decodeAudioData(await file.arrayBuffer())
  if (audio.duration < .4) throw new Error('This track is too short. Choose a song with audio.')
  return [audio.getChannelData(0),audio.getChannelData(audio.numberOfChannels>1?1:0)]
}

/** Resample one or two channels to a mono reference without changing the recording's duration. */
export async function monoAt(channels:Float32Array[],from:number,to:number) {
  const length=channels[0].length
  const ctx=new OfflineAudioContext(1,Math.round(length*to/from),to)
  const input=ctx.createBuffer(channels.length,length,from)
  channels.forEach((c,i)=>input.getChannelData(i).set(c))
  const source=ctx.createBufferSource()
  source.buffer=input
  source.connect(ctx.destination)
  source.start()
  return (await ctx.startRendering()).getChannelData(0)
}

/** Save only the decoded audio of the chosen media. Keep the original stereo information for local separation. */
export async function decode(file:File) {
  const channels=await decodeMusic(file)
  const pcm=await monoAt(channels,musicRate,sampleRate)
  const stereo=new Blob([waveBytes(channels,musicRate)],{type:'audio/wav'})
  return {pcm,stereo,channels}
}

/** Play a segment of mono (16 kHz) or stereo (44.1 kHz) audio at a pitch-preserving speed, reporting seconds and end. */
export function listen(source: Float32Array | Stereo, start: number, end: number, rate: number,
  update: (seconds: number)=>void, finish: (error?: string)=>void) {
  const isStereo = Array.isArray(source)
  const hz = isStereo ? musicRate : sampleRate
  const from = Math.round(start*hz), to = Math.round(end*hz)
  const bytes = waveBytes((isStereo ? source : [source]).map(c=>c.subarray(from,to)), hz)
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], {type:'audio/wav'}))
  const audio = new Audio(url)
  audio.preservesPitch = true
  audio.playbackRate = rate
  let frame = 0, done = false
  /** Release the audio source even when a phrase is interrupted. */
  function stop() {
    if (done) return
    done = true
    audio.pause()
    URL.revokeObjectURL(url)
    cancelAnimationFrame(frame)
  }
  /** Follow the media clock instead of assuming uninterrupted playback. */
  function tick() {
    update(start+audio.currentTime)
    frame = requestAnimationFrame(tick)
  }
  audio.onended = () => { stop(); finish() }
  audio.play().then(() => { if (!done) tick() }).catch(() => {
    if (!done) { stop(); finish('Playback failed. Check the audio output and try again.') }
  })
  return stop
}

interface Recording {
  start: number; end: number; bpm: number; rate: number; click: boolean; guide: Note[]
  countIn?: number
  onTime: (time:number, count:number)=>void; onPitch: (point:Point)=>void
  onEnd: (pcm:Float32Array)=>void; onError: (message:string)=>void
}

/** Capture one complete take, synchronized to the requested lead-in (four beats by default) and optional guide. */
export function record(options: Recording) {
  const {start,end,bpm,rate,click,guide,onTime,onPitch,onEnd,onError} = options
  const releaseMic = acquireRecording()
  const ctx = new AudioContext({sampleRate, latencyHint: 'interactive'})
  let stream: MediaStream | undefined, capture: AudioWorkletNode | undefined
  let done = false, frame = 0
  /** Cancel scheduled sounds and release mic permission for this take. */
  function stop() {
    if (done) return
    done = true
    releaseMic()
    cancelAnimationFrame(frame)
    stream?.getTracks().forEach(t => t.stop())
    capture?.disconnect()
    void ctx.close()
  }
  /** Queue a short tone at the given context time, in hertz, seconds and linear amplitude. */
  function tone(at: number, hz: number, length: number, level: number) {
    const osc = ctx.createOscillator(), volume = ctx.createGain()
    osc.frequency.value = hz
    volume.gain.setValueAtTime(0,at)
    volume.gain.linearRampToValueAtTime(level, at+Math.min(.009,length/3))
    volume.gain.linearRampToValueAtTime(level*.55, at+length*.75)
    volume.gain.linearRampToValueAtTime(0, at+length)
    osc.connect(volume).connect(ctx.destination)
    osc.start(at)
    osc.stop(at+length+.01)
  }
  /** Request permission from this gesture, then put cues and sample capture on the same clock. */
  async function begin() {
    await ctx.resume()
    if (done) return
    stream = await navigator.mediaDevices.getUserMedia({ audio: {
      channelCount: 1, echoCancellation: false, autoGainControl: false, noiseSuppression: false
    } })
    if (done) { stream.getTracks().forEach(t => t.stop()); return }
    await ctx.audioWorklet.addModule('./capture.js')
    if (done) return
    const beat = 60 / bpm / rate
    const countIn = options.countIn ?? 4
    const zero = ctx.currentTime + .1 + countIn*beat
    const length = Math.round((end-start)/rate*sampleRate)
    const source = ctx.createMediaStreamSource(stream)
    // Keep the recorder as an input-only worklet. A silent speaker connection can switch
    // Chromium to a slower timer after 30 seconds without a metronome or guide.
    capture = new AudioWorkletNode(ctx,'capture',{
      numberOfOutputs:0,processorOptions: { start: Math.round(zero*sampleRate), length }
    })
    source.connect(capture)
    capture.port.onmessage = ({data}) => {
      if (done) return
      if (data.pcm) { stop(); onEnd(data.pcm); return }
      const midi = detectMidi(data.window, sampleRate)
      if (midi !== null) onPitch({time: start+data.frame/sampleRate*rate, midi})
    }
    stream.getAudioTracks()[0].onended = () => {
      if (!done) { stop(); onError('Microphone disconnected. Reconnect it and try again.') }
    }
    for (let b=-countIn; b<(click ? length/sampleRate/beat : 0); b++)
      tone(zero+b*beat, b%4===0 ? 1280 : 875, .046, b<0 ? .22 : .11)
    for (const n of guide) tone(zero+(n.start-start)/rate,440*2**((n.midi-69)/12),(n.end-n.start)/rate,.09)
    /** Update beat countdown and cursor from the recording clock. */
    function tick() {
      const delta = ctx.currentTime-zero
      onTime(Math.min(end,start+Math.max(0,delta*rate)), Math.max(0,Math.min(countIn,Math.ceil(-delta/beat))))
      if (delta > length/sampleRate+2) {
        stop()
        onError('No microphone samples arrived. Check your input device.')
      } else frame = requestAnimationFrame(tick)
    }
    tick()
  }
  void begin().catch(error => {
    if (!done) {
      stop()
      onError(error.name === 'NotAllowedError' ? 'Allow desktop microphone access in Windows Settings, then try again.' :
        'Could not start the microphone. ' + error.message)
    }
  })
  return stop
}
