import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, Check, Headphones, Mic, RotateCcw, Square, Volume2 } from 'lucide-react'
import { analyze, midiToName, track } from './analysis'
import { listen, record } from './audio'
import { musicRate } from './backing'
import { makeEcho, measureHold, MIN_MIDI, MAX_MIDI } from './calibration'
import { pianoCueStereo, playStudyStereo } from './demo'
import { sampleRate } from './lesson'
import type { Metrics, Point, Song, VoiceProfile, VoiceSettings } from './types'
import './voice.css'

const steps = ['Easy note','Lower note','Higher note','Short melody']
const prompts = [
  'Hum one note that feels natural. Keep it steady, like a gentle “mmm” of agreement.',
  'Hum below your easy note. Try the piano cue or choose any lower note you could comfortably repeat.',
  'Hum above your easy note. Use the cue if it helps. Choose a note you can hold without reaching.',
  'Listen first. After two clicks, sing the five notes back on “la”, one per beat. You can skip this step.'
]
type Hold = ReturnType<typeof measureHold>

/** Summarize one measurable priority for the next lesson from the singer’s setup results. */
export function focusFor(profile: VoiceProfile) {
  const {echo,steadiness} = profile
  if (echo && echo.coverage<65) return 'Start with short phrases. Hum through each bar and rest in the gaps.'
  if (echo?.timing!=null && echo.timing<78 && echo.timing<(echo.pitch ?? 100))
    return 'Focus on timing. Speak each line with the metronome, then add the melody.'
  if (echo?.pitch!=null && echo.pitch<80)
    return 'Focus on matching pitch. Listen to the first note, hum it, then add the words.'
  if (steadiness>25) return 'Try a slow, even hum before each line. Watch where your pitch settles.'
  if (echo && echo.timing!==null) return 'Sing a line with a steady pulse. When it feels easy, link it to the next line.'
  return 'Start with one line near your easy note. Hum the melody before singing the words.'
}

/** Draw measured pitches over elapsed seconds, with the five piano targets for the optional echo. */
function VoiceTrace({points,time,echo}: {points:Point[];time:number;echo?:Song}) {
  const notes = echo?.phrases[0].notes ?? []
  const duration = echo?.duration ?? 3.5
  const opening = points.slice(0,15).map(p=>p.midi).sort((a,b)=>a-b)
  const center = notes[0]?.midi ?? opening[Math.floor(opening.length/2)] ?? 60
  const y = (midi:number) => Math.max(6,Math.min(83,45-(midi-center)*7))
  const x = (seconds:number) => 430*seconds/duration
  return <svg className="voice-trace" viewBox="0 0 430 90" aria-hidden="true">
    {[17,45,73].map(v=><path key={v} d={'M0 '+v+'H430'} stroke="#fff4" strokeDasharray="3 6"/>)}
    {notes.map((n,i)=><rect key={i} x={x(n.start)} y={y(n.midi)-4} width={x(n.end-n.start)}
      rx="4" height="8" fill={time>n.start && time<n.end?'#fff':'#b8b8ff'}/>)}
    {points.map((p,i)=><circle key={i} cx={x(p.time)} cy={y(p.midi)} r="3.2" fill="#ff9878"/>)}
    {time>0 && <path d={'M'+x(time)+' 0v90'} stroke="white" opacity=".8" strokeWidth="2"/>}
  </svg>
}

/** Run a local, repeatable voice check. The parent only receives accepted measurements on save. */
export function VoiceSetup({settings,save,close}: {
  settings:VoiceSettings;save:(s:VoiceSettings)=>void;close:()=>void
}) {
  const [step,setStep] = useState(settings.profile ? 4 : -1)
  const [profile,setProfile] = useState(settings.profile)
  const [fit,setFit] = useState(settings.profile ? settings.autoFit : true)
  const [holds,setHolds] = useState<Hold[]>([])
  const [echoScore,setEchoScore] = useState<Metrics>()
  const [phase,setPhase] = useState<'ready'|'play'|'record'>('ready')
  const [time,setTime] = useState(0)
  const [count,setCount] = useState(0)
  const [points,setPoints] = useState<Point[]>([])
  const [problem,setProblem] = useState('')
  const [forget,setForget] = useState(false)
  const stop = useRef<(()=>void) | undefined>(undefined)
  const echo = useMemo(()=>holds.length===3 ? makeEcho(holds[1].midi,holds[0].midi,holds[2].midi) : undefined,[holds])
  const melody = step===3 ? echo : undefined
  const active = phase!=='ready'
  const accepted = step===3 ? !!echoScore : !!holds[step]
  const latest = points.at(-1)
  const cue = (step===1 || step===2) && holds[0] ?
    Math.max(MIN_MIDI, Math.min(MAX_MIDI,holds[0].midi + (step===1 ? -4 : 4))) : undefined
  useEffect(()=>()=>stop.current?.(),[])

  /** Dispose of the active mic or preview and clear the transient graph. */
  function reset() {
    stop.current?.();stop.current=undefined
    setPhase('ready');setTime(0);setCount(0);setPoints([]);setProblem('')
  }
  /** Move to a step, discarding later results if a new recording will replace their reference. */
  function startAt(i:number) {
    reset();setStep(i)
    setHolds(holds.slice(0,i));setEchoScore(undefined)
    setForget(false)
  }
  /** Play a single reference pitch or the personalized five-note exercise on sampled 44.1 kHz grand piano. */
  function hear(midi?:number) {
    stop.current?.();setProblem('');setTime(0)
    const audio = midi===undefined ? playStudyStereo(melody!) : pianoCueStereo([{start:0,end:1,midi}],1.2)
    setPhase('play')
    stop.current=listen(audio,0,audio[0].length/musicRate,1,setTime,error=>{
      stop.current=undefined;setPhase('ready');setTime(0)
      if (error) setProblem(error)
    })
  }
  /** Measure one accepted recording locally and release all PCM when this callback returns. */
  function evaluate(samples:Float32Array) {
    stop.current=undefined
    setPhase('ready');setTime(0)
    try {
      if (melody) {
        const score = analyze(track(samples,sampleRate),melody,0,0,false)
        if (score.voicedSeconds<1 || score.pitch===null) throw new Error('Too little singing came through. Check your mic and try again, or skip the melody.')
        setEchoScore(score)
      } else {
        const result=measureHold(samples)
        if (step===0 && (result.midi===MIN_MIDI || result.midi===MAX_MIDI))
          throw new Error('That pitch is at the edge of the detector. Try an easy middle note, or skip setup.')
        if ((step===1 && result.midi>=holds[0].midi) || (step===2 && result.midi<=holds[0].midi)) {
          throw new Error('I heard '+midiToName(result.midi)+'. Try a note '+(step===1?'below ':'above ')+midiToName(holds[0].midi)+', only if it feels comfortable.')
        }
        setHolds([...holds.slice(0,step),result])
      }
    } catch(e) {setProblem((e as Error).message)}
  }
  /** Ask for microphone access only on an explicit recording action. */
  function capture() {
    reset()
    setHolds(holds.slice(0,step));setEchoScore(undefined)
    setPhase('record');setCount(2)
    stop.current=record({
      start:0,end:melody?.duration ?? 3.5,bpm:melody?.bpm ?? 100,rate:1,countIn:2,click:false,guide:[],
      onTime:(t,n)=>{setTime(t);setCount(n)},onPitch:p=>setPoints(old=>[...old,p]),
      onEnd:evaluate,onError:message=>{reset();setProblem(message)}
    })
  }
  /** Prepare a summary without persisting it until the user confirms the result. */
  function finish() {
    reset()
    const [center,low,high]=holds
    setProfile({center:center.midi,low:low.midi,high:high.midi,steadiness:center.spread,echo:echoScore})
    setStep(4)
  }

  if (step===-1) return <div className="voice-setup intro">
    <div className="voice-scene">
      <svg viewBox="0 0 380 90" aria-hidden="true">
        <path d="M3 68C62 68 50 46 104 46S155 17 203 17S249 51 290 51S332 30 377 30"
          fill="none" stroke="#eee1ff" strokeWidth="2" strokeDasharray="3 5"/>
        {[[6,68],[90,46],[172,17],[258,51],[335,30]].map(([x,y],i)=>
          <rect key={x} x={x} y={y-5} width={i===2?56:39} rx="5" height="10" fill={i===2?'#ff977b':'#d8d3ff'}/>)}
      </svg>
    </div>
    <h3>Find a comfortable key</h3>
    <p>Hum three easy notes and try a short melody. Cantabile will suggest a key for each song and a focus for your first lesson.</p>
    <small>About a minute. Recordings stay on this device and are discarded after each check. Stop if anything feels uncomfortable.</small>
    <div className="row spread"><button className="text" onClick={close}>Skip for now</button>
      <button className="primary" onClick={()=>startAt(0)}>Start voice check <ArrowRight/></button></div>
  </div>

  if (step===4 && profile) return <div className="voice-setup">
    <div className="voice-scene summary">
      <span>Comfortable notes</span>
      <div className="voice-results">{[profile.low,profile.center,profile.high].map((note,i)=>
        <button key={i} onClick={()=>hear(note)} aria-label={'Hear '+midiToName(note)}>
          <b>{midiToName(note)}</b><span><Volume2/>{['Lower','Easy','Higher'][i]}</span>
        </button>)}</div>
    </div>
    <div className="voice-findings">
      <h3>Your practice focus</h3>
      <p>{focusFor(profile)}</p>
      <small>Pitch variation {profile.steadiness<1?'under 1 cent':profile.steadiness+' cents'}{profile.echo && <> · Echo pitch {profile.echo.pitch}% · Timing {profile.echo.timing==null?'unscored':profile.echo.timing+'%'}</>}</small>
    </div>
    <div>
      <label className="row spread">Fit songs to my voice<input type="checkbox" role="switch" checked={fit} onChange={e=>setFit(e.target.checked)}/></label>
      <small>Keep each song’s timing. You can choose another key in the studio. Songs with a saved key keep it.</small>
    </div>
    <small>Only measurements are saved. Gemini receives them with practice takes if you enable cloud coaching.</small>
    {problem && <p className="error">{problem}</p>}
    <div className="row spread">
      <button className="text" onClick={()=>startAt(0)}><RotateCcw/>Retake</button>
      {settings.profile && <button className="text" onClick={()=>setForget(!forget)}>Remove profile</button>}
      <button className="primary" onClick={()=>save({profile,autoFit:fit})}>Save profile</button>
    </div>
    {forget && <div className="row spread"><small>Remove measurements and stop fitting songs?</small>
      <button className="text" onClick={()=>save({autoFit:false})}>Confirm removal</button></div>}
  </div>

  const label = phase==='play' ? 'Listen' : phase==='record' ?
    count>0 ? 'Start in '+count : melody ? 'Sing it back' : 'Hold your note' :
    accepted ? melody ? 'Melody captured' : 'Note captured' : 'Ready'
  return <div className="voice-setup">
    <div className="voice-steps">{steps.map((title,i)=><span key={title} className={i===step?'now':i<step?'done':''}>
      {i<step?<Check/>:i+1} {title}
    </span>)}</div>
    <p>{prompts[step]}</p>
    <div className="voice-scene live">
      <div className="row spread"><span role="status">{label}</span>
        <b>{accepted && !melody ? midiToName(holds[step].midi) :
          phase==='record' && latest && time-latest.time<.22 ? midiToName(latest.midi) : ''}</b>
      </div>
      <VoiceTrace points={points} time={time} echo={melody}/>
      <span>{melody ? melody.phrases[0].notes.map(n=>midiToName(n.midi)).join('    ·    ') :
        accepted ? 'Keep this note only if it felt easy.' : 'After two clicks, hum for three seconds.'}</span>
    </div>
    {problem && <p role="alert" className="error">{problem}</p>}
    {!active && melody && <button className="secondary" onClick={()=>hear()}><Headphones/>Hear melody</button>}
    {!active && !melody && accepted &&
      <button className="text" onClick={()=>hear(holds[step].midi)}><Volume2/>Hear captured pitch</button>}
    {!active && !accepted && cue!==undefined && <div className="row spread">
      <button className="text" onClick={()=>hear(holds[0].midi)}><Volume2/>Easy note · {midiToName(holds[0].midi)}</button>
      <button className="text" onClick={()=>hear(cue)}><Volume2/>{step===1?'Lower':'Higher'} cue · {midiToName(cue)}</button>
    </div>}
    {active ? <button className="secondary" onClick={reset}><Square/>{phase==='record'?'Cancel recording':'Stop preview'}</button> :
      <div className="row spread">
        {accepted ? <button className="text" onClick={capture}><RotateCcw/>Record again</button> :
          <button className="text" onClick={step===3?finish:step===0?close:()=>startAt(step-1)}>
            {step===3?'Skip melody':step===0?'Skip for now':'Back'}
          </button>}
        {accepted ? <button className="primary" onClick={melody?finish:()=>startAt(step+1)}>{melody?'See results':'Next'}<ArrowRight/></button> :
          <button className="primary" onClick={capture}><Mic/>{melody?'Sing it back':'Record note'}</button>}
      </div>}
  </div>
}
