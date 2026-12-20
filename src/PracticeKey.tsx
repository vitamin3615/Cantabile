import { useEffect, useMemo, useRef, useState } from 'react'
import { Headphones, Minus, Piano, Plus, Square } from 'lucide-react'
import { midiToName } from './analysis'
import { listen } from './audio'
import { playStudy, pianoCue, voiceWarmup, warmup } from './demo'
import { fitStats, recommendShift, transpose } from './fit'
import { sampleRate } from './lesson'
import type { Song, VoiceSettings } from './types'

/** Format a semitone offset relative to the recording. */
export function keyLabel(shift: number) {
  return shift===0 ? 'Original' : (shift>0?'+':'')+shift+' st'
}

/** Prepare the selected song and shift, respecting manual keys and reserving interval changes for the built-in drills. */
export function practiceLesson(song:Song, override:number|undefined, voice:VoiceSettings) {
  if (song.kind==='youtube' && !song.phrases.some(p=>p.notes.length)) return {song,shift:0}
  if (override===undefined && voice.profile && voice.autoFit) {
    const drills=voiceWarmup(song,voice.profile)
    if (drills) {
      // Compare only identical exercises. The first hum, starting pitch and top note identify the pattern.
      const pitches=[drills.phrases[0].notes[0],drills.phrases[1].notes[0],drills.phrases[3].notes[3]]
      return {song:drills,shift:0,drill:pitches.map(n=>midiToName(n.midi)).join(' · ')}
    }
    const shift=recommendShift(song,voice.profile)
    return {song:transpose(song,shift),shift}
  }
  return {song:transpose(song,override ?? 0),shift:override ?? 0}
}

type Rendered = {output:Float32Array;error?:never} | {output?:never;error:string}

/** Render a copy of the original samples at this shift. Return a cancellation handle for the worker. */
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

/** Prepare the reference for the already transposed song, keeping raw PCM available to restore the original. */
export function useReference(song:Song, raw:Float32Array|undefined, shift:number) {
  const [render,setRender] = useState<{shift:number; samples?:Float32Array; error?:string}>()
  const study = useMemo(()=>song.kind==='demo' && (shift || song.id===warmup.id) ? playStudy(song,shift) : undefined,[song,shift])
  const file = song.kind==='file' && shift!==0
  useEffect(()=>{
    setRender(undefined)
    if (!file || !raw) return
    return renderRecording(raw,shift,data=>setRender({shift,samples:data.output,error:data.error}))
  },[file,raw,shift])
  if (!file) return {pcm:study ?? raw,preparing:false}
  if (render?.shift!==shift) return {pcm:undefined,preparing:true}
  return {pcm:render.samples,preparing:false,problem:render.error}
}

/** Preview and set an entire song's key using the current phrase as a listening example. */
export function PracticeKey({song,raw,first,voice,override,apply,setup}: {
  song:Song;raw?:Float32Array;first:number;voice:VoiceSettings;override?:number
  apply:(shift?:number)=>void;setup:()=>void
}) {
  const {profile,autoFit}=voice
  const [choice,setChoice]=useState(override)
  const [playing,setPlaying]=useState(false)
  const [error,setError]=useState('')
  const stop=useRef<(()=>void)|undefined>(undefined)
  useEffect(()=>()=>stop.current?.(),[])
  const suggestion = autoFit ? practiceLesson(song,undefined,voice) :
    {shift:profile ? recommendShift(song,profile) : 0, drill:undefined}
  const {shift,song:shifted,drill} = practiceLesson(song,choice,voice)
  const stats = profile && fitStats(shifted,profile)
  const base = profile && fitStats(song,profile)
  const mapped = song.phrases.some(p=>p.notes.length)
  const preview = shifted.phrases[first].notes.length ? shifted.phrases[first] : shifted.phrases.find(p=>p.notes.length)
  const disabled = !mapped && song.kind==='youtube'

  /** Play a rendered preview at normal speed, reporting audio errors inside this dialog. */
  function play(audio:Float32Array) {
    stop.current=listen(audio,0,audio.length/sampleRate,1,()=>{},problem=>{
      setError(problem ?? '');setPlaying(false)
    })
  }
  /** Audition the proposed key on just the current phrase, keeping the full recording untouched. */
  function hear(recording:boolean) {
    setError('');setPlaying(true)
    const phrase=recording ? shifted.phrases[first] : preview!
    const start=phrase.notes[0]?.start ?? phrase.start
    const duration=Math.min(phrase.end-start,10)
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
    const notes=phrase.notes.filter(n=>n.start<start+duration)
      .map(n=>({...n,start:n.start-start,end:Math.min(duration,n.end-start)}))
    play(pianoCue(notes,duration))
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
        <div><strong>{keyLabel(shift)}</strong>
          <small>{stats ? (stats.low===stats.high ? 'Melody · '+midiToName(stats.low) :
            midiToName(stats.low)+' – '+midiToName(stats.high)) : 'Practice key'}</small></div>
        <button className="icon" disabled={disabled||shift>=12} aria-label="Raise one semitone" onClick={()=>select(shift+1)}><Plus/></button>
      </div>
      <input type="range" aria-label="Semitones" min="-12" max="12" step="1" value={shift} disabled={disabled}
        onChange={e=>select(+e.target.value)}/>
      <div className="row spread scale-labels"><span>−12</span><span>Original</span><span>+12</span></div>
    </div>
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
        <button aria-pressed={autoFit ? choice===undefined : choice===suggestion.shift && choice!==0}
          onClick={()=>select(autoFit?undefined:suggestion.shift)}>{autoFit?'Follow my voice':'Suggested'} · {suggestion.drill?'Warm-up':keyLabel(suggestion.shift)}</button>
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
        {raw && song.kind==='file' && <button className="text" onClick={()=>hear(true)}><Headphones/>Hear track</button>}
        {preview && <button className="text" onClick={()=>hear(false)}><Piano/>Preview melody</button>}
      </>}
      <button className="primary push" disabled={disabled} onClick={()=>apply(choice)}>Apply key</button>
    </div>
  </div>
}
