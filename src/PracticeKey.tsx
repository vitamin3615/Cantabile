import { useEffect, useMemo, useRef, useState } from 'react'
import { Headphones, Minus, Piano, Plus, Square } from 'lucide-react'
import { midiToName } from './analysis'
import { listen } from './audio'
import { musicRate } from './backing'
import { playStudyStereo, pianoCueStereo, voiceWarmup, warmup } from './demo'
import { bestOctave, fitStats, recommendKey, transpose } from './fit'
import { playPiano } from './grand'
import { sampleRate } from './lesson'
import type { Song, Stereo, VoiceSettings } from './types'

/** Format a musical key shift and optional vocal octave offset relative to the recording. */
export function keyLabel(shift: number, octave = 0) {
  const base = shift===0 ? 'Original' : (shift>0?'+':'')+shift+' st'
  if (!octave) return base
  const oct = octave / 12
  return base + ' (' + (oct>0?'+':'') + oct + ' oct)'
}

/** Prepare the selected song, track key shift, and vocal octave offset, keeping manual keys and built-in drills intact. */
export function practiceLesson(song:Song, override:number|undefined, voice:VoiceSettings) {
  if (song.kind==='youtube' && !song.phrases.some(p=>p.notes.length)) return {song,shift:0,octave:0}
  if (override===undefined) {
    if (voice.profile && voice.autoFit) {
      const drills=voiceWarmup(song,voice.profile)
      if (drills) {
        // Compare only identical exercises. The first hum, starting pitch and top note identify the pattern.
        const pitches=[drills.phrases[0].notes[0],drills.phrases[1].notes[0],drills.phrases[3].notes[3]]
        return {song:drills,shift:0,octave:0,drill:pitches.map(n=>midiToName(n.midi)).join(' · ')}
      }
      const {shift,octave}=recommendKey(song,voice.profile)
      return {song:transpose(song,shift+octave),shift,octave}
    }
    return {song,shift:0,octave:0}
  }
  if (override===0 || !voice.profile) return {song:transpose(song,override),shift:override,octave:0}
  const octave=bestOctave(song,voice.profile,override)
  return {song:transpose(song,override+octave),shift:override,octave}
}

type Rendered = {output:Float32Array;error?:never} | {output?:never;error:string}
type RenderedStereo = {channels:Stereo;error?:never} | {channels?:never;error:string}

/** Render a copy of the original mono samples at this shift. Return a cancellation handle for the worker. */
function renderRecording(samples:Float32Array, semitones:number, done:(result:Rendered)=>void) {
  const worker = new Worker(new URL('./shift.worker.ts',import.meta.url),{type:'module'})
  worker.onmessage=({data})=>{worker.terminate();done(data)}
  worker.onerror=()=>{
    worker.terminate()
    done({error:'Pitch shifting failed. Use the piano guide or return to the original key.'})
  }
  worker.postMessage({samples,semitones})
  return ()=>worker.terminate()
}

/** Render a shifted copy of 44.1 kHz stereo channels without detaching the caller's buffers. */
function renderStereo(channels:Stereo, semitones:number, done:(result:RenderedStereo)=>void) {
  const worker = new Worker(new URL('./shift.worker.ts',import.meta.url),{type:'module'})
  worker.onmessage=({data})=>{worker.terminate();done(data)}
  worker.onerror=()=>{
    worker.terminate()
    done({error:'Pitch shifting failed. Use the piano guide or return to the original key.'})
  }
  const copy:Stereo=[channels[0].slice(),channels[1].slice()]
  worker.postMessage({channels:copy,rate:musicRate,semitones},[copy[0].buffer,copy[1].buffer])
  return ()=>worker.terminate()
}

/** Prepare the playback reference: a piano for exercises and sheet music, or a file in 44.1 kHz stereo, falling back to 16 kHz mono. */
export function useReference(song:Song, raw:Float32Array|undefined, stereo:Stereo|undefined, shift:number) {
  const [render,setRender] = useState<{shift:number; audio?:Float32Array|Stereo; error?:string}>()
  const study = useMemo(()=>song.kind==='demo' ? playStudyStereo(song,shift) : undefined,[song,shift])
  const score = song.kind==='score', file = song.kind==='file' && shift!==0
  useEffect(()=>{
    setRender(undefined)
    if (score) {
      let live=true
      playPiano(song,shift).then(audio=>{if (live) setRender({shift,audio})},()=>{if (live) setRender({shift,error:'The piano could not be played. Open the song again.'})})
      return ()=>{live=false}
    }
    if (!file) return
    if (stereo) return renderStereo(stereo,shift,data=>setRender({shift,audio:data.channels,error:data.error}))
    if (raw) return renderRecording(raw,shift,data=>setRender({shift,audio:data.output,error:data.error}))
  },[score && song,file,raw,stereo,shift])
  if (!score && !file) return {audio:study ?? stereo ?? raw,preparing:false}
  if (render?.shift!==shift) return {audio:undefined,preparing:true}
  return {audio:render.audio,preparing:false,problem:render.error}
}

/** Preview and set an entire song's key using the current phrase as a listening example. */
export function PracticeKey({song,raw,stereo,first,voice,override,apply,setup}: {
  song:Song;raw?:Float32Array;stereo?:Stereo;first:number;voice:VoiceSettings;override?:number
  apply:(shift?:number)=>void;setup:()=>void
}) {
  const {profile,autoFit}=voice
  const [choice,setChoice]=useState(override)
  const [playing,setPlaying]=useState(false)
  const [error,setError]=useState('')
  const stop=useRef<(()=>void)|undefined>(undefined)
  useEffect(()=>()=>stop.current?.(),[])
  const suggestion = autoFit ? practiceLesson(song,undefined,voice) :
    practiceLesson(song,undefined,{...voice,autoFit:true})
  const {shift,octave,song:shifted,drill} = practiceLesson(song,choice,voice)
  const stats = profile && fitStats(shifted,profile)
  const base = profile && fitStats(song,profile)
  const mapped = song.phrases.some(p=>p.notes.length)
  const preview = shifted.phrases[first].notes.length ? shifted.phrases[first] : shifted.phrases.find(p=>p.notes.length)
  const topMidi = useMemo(()=>{
    const ms=shifted.phrases.flatMap(p=>p.notes.map(n=>n.midi)).filter(Number.isFinite)
    return ms.length ? Math.max(...ms) : undefined
  },[shifted])
  const disabled = !mapped && song.kind==='youtube'

  /** Play a rendered preview at normal speed, reporting audio errors inside this dialog. */
  function play(audio:Float32Array|Stereo) {
    const length = Array.isArray(audio) ? audio[0].length/musicRate : audio.length/sampleRate
    stop.current=listen(audio,0,length,1,()=>{},problem=>{
      setError(problem ?? '');setPlaying(false)
    })
  }
  /** Audition the proposed key on just the current phrase, keeping the full recording untouched. */
  function hear(recording:boolean) {
    setError('');setPlaying(true)
    const phrase=recording ? shifted.phrases[first] : preview!
    const start=phrase.notes[0]?.start ?? phrase.start
    const duration=Math.min(phrase.end-start,10)
    if (recording && stereo) {
      const from=Math.round(start*musicRate), to=Math.round((start+duration)*musicRate)
      const excerpt:Stereo=[stereo[0].subarray(from,to),stereo[1].subarray(from,to)]
      if (!shift) {play(excerpt);return}
      stop.current=renderStereo(excerpt,shift,result=>{
        if (result.channels) play(result.channels)
        else {setError(result.error);setPlaying(false)}
      })
      return
    }
    if (recording && raw) {
      const excerpt=raw.subarray(Math.round(start*sampleRate),Math.round((start+duration)*sampleRate))
      if (!shift) {play(excerpt);return}
      // A subarray would clone its entire song buffer across the worker boundary.
      stop.current=renderRecording(excerpt.slice(),shift,result=>{
        if (result.output) play(result.output)
        else {setError(result.error);setPlaying(false)}
      })
      return
    }
    if (song.kind==='file' && !song.score && topMidi!==undefined) {
      play(pianoCueStereo([{start:0,end:1.05,midi:topMidi}],1.35))
      return
    }
    const notes=phrase.notes.filter(n=>n.start<start+duration)
      .map(n=>({...n,start:n.start-start,end:Math.min(duration,n.end-start)}))
    play(pianoCueStereo(notes,duration))
  }

  /** Stop any old preview before selecting a new semitone offset or automatic key. */
  function select(value?:number) {
    stop.current?.();setPlaying(false);setError('')
    setChoice(value)
  }
  return <div className="form pitch-settings">
    {drill && stats ? <div className="key-scale">
      <strong>{midiToName(stats.low)} – {midiToName(stats.high)}</strong>
      <p>Start on {midiToName(shifted.phrases[0].notes[0].midi)}. These exercises use intervals that fit your checked range.</p>
      <small>Choose Original key for the standard exercises and manual key controls.</small>
    </div> : <>
    <p>Move the whole melody up or down in semitones. The original track and lyric timing stay intact.</p>
    <div className="key-scale">
      <div className="row spread">
        <button className="icon" disabled={disabled||shift<=-12} aria-label="Lower one semitone" onClick={()=>select(shift-1)}><Minus/></button>
        <div><strong>{keyLabel(shift,octave)}</strong>
          <small>{stats ? (stats.low===stats.high ? 'Melody · '+midiToName(stats.low) :
            midiToName(stats.low)+' – '+midiToName(stats.high)) : 'Practice key'}</small></div>
        <button className="icon" disabled={disabled||shift>=12} aria-label="Raise one semitone" onClick={()=>select(shift+1)}><Plus/></button>
      </div>
      <input type="range" aria-label="Semitones" min="-12" max="12" step="1" value={shift} disabled={disabled}
        onChange={e=>select(+e.target.value)}/>
      <div className="row spread scale-labels"><span>−12</span><span>Original</span><span>+12</span></div>
    </div>
    {octave!==0 && <small>Track plays in {keyLabel(shift)}; melody notes are {Math.abs(octave/12)} {Math.abs(octave)===12?'octave':'octaves'} {octave<0?'lower':'higher'} to fit your voice.</small>}
    </>}
    {profile && stats && base ? <>
      <div className="match">
        <div className="row spread"><b>Within your range</b><span>{midiToName(profile.low)} – {midiToName(profile.high)}</span></div>
        <div className="match-bar"><span style={{width:stats.percent+'%'}}/></div>
        <small>{stats.percent}% of melody time · {base.percent}% {drill?'in the standard exercises':'in the original key'}</small>
        {stats.percent<100 && <p>Some notes fall outside your easy range. Leave those out if they feel uncomfortable.</p>}
      </div>
      <div className="segments wide">
        <button aria-pressed={choice===0 || (!autoFit && choice===undefined)} onClick={()=>select(0)}>Original key</button>
        {(autoFit || suggestion.shift!==0) && <button aria-pressed={autoFit ? choice===undefined : choice===suggestion.shift}
          onClick={()=>select(autoFit?undefined:suggestion.shift)}>{autoFit?'Follow my voice':'Suggested'} · {suggestion.drill?'Warm-up':keyLabel(suggestion.shift,suggestion.octave)}</button>}
      </div>
    </> : <div className="row spread">
      <button className="text" disabled={disabled} onClick={()=>select()}>Original key</button>
      {mapped && <button className="text" onClick={setup}>Set up my voice</button>}
    </div>}
    {!mapped ? <small>No melody was mapped. {disabled?'Use Gemini when importing the link to create a guide, or import an audio file.':'You can still change the recording’s key by ear.'}</small> :
      song.kind==='youtube' && <small>YouTube plays in its original key. Choosing a different key switches Listen to the piano guide.</small>}
    {error && <p role="alert" className="error">{error}</p>}
    <div className="row spread">
      {playing ? <button className="text" onClick={()=>select(choice)}><Square/>Stop preview</button> : <>
        {(stereo || raw) && song.kind==='file' && <button className="text" onClick={()=>hear(true)}><Headphones/>Hear track</button>}
        {song.kind==='file' && !song.score
          ? (topMidi!==undefined && <button className="text" onClick={()=>hear(false)}><Piano/>Hear top note</button>)
          : (preview && <button className="text" onClick={()=>hear(false)}><Piano/>Preview melody</button>)}
      </>}
      <button className="primary push" disabled={disabled} onClick={()=>apply(choice)}>Apply key</button>
    </div>
  </div>
}
