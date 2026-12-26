import '@fontsource-variable/dm-sans/index.css'
import '@fontsource-variable/newsreader/index.css'
import { createRoot } from 'react-dom/client'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { AudioLines, ChartNoAxesColumn, ChevronRight, CircleAlert, Headphones, ListMusic, LoaderCircle,
  Mic, MicVocal, Music2, PanelLeft, PencilLine, Piano, Plus, Search, Settings2, SkipBack, SkipForward, Sparkles, Square, Timer, Trash2, UserRound, X } from 'lucide-react'
import { demo, noteComparisonStereo, playStudy, playStudyStereo, prompts, warmup } from './demo'
import { playPiano } from './grand'
import { EditLyrics, ImportSong, Modal, Preferences, RenameSong, SheetMusicDialog, message } from './Dialogs'
import { FindLyrics } from './FindLyrics'
import { Performance } from './Performance'
import { LyricsPanel, lineScore } from './LyricsPanel'
import { findActivePhraseIndex } from './Karaoke'
import { lineHistory, lineProgress } from './lineProgress'
import { applyScore, mapLines, markRests, remap, retime, snapToVoice, syncLyrics, timing, voiceRises, withGuide, withVocalCues } from './lyrics'
import { alignScore } from './score'
import { Video } from './Video'
import type { VideoCommand, VideoState } from './Video'
import { clock, media, modes, readLibrary, sampleRate, span, wav } from './lesson'
import type { Entry } from './lesson'
import type { Settings } from './bridge'
import type { Attempt, Clip, Lesson, LineMark, LineResult, Metrics, Mode, ParsedScore, Point, Song, Stereo, VoiceSettings } from './types'
import { cancelBacking, ensureBacking, getSeparationSnapshot, recoverVocalPcm, subscribeSeparation } from './performanceAudio'
import { decodeMusic, listen, monoAt, record, scan } from './audio'
import { musicRate } from './backing'
import { shiftAudio } from './shift'
import { advise, analyze, formatTime } from './analysis'
import { VoiceSetup } from './VoiceSetup'
import { PracticeKey, keyLabel, practiceLesson, useReference } from './PracticeKey'
import { practiceTip, transpose } from './fit'
import Stage from './Stage'
import type { StagePhase } from './Stage'
import './app.css'
import './lyrics.css'

const study = playStudy()
const studyStereo = playStudyStereo()
const pages = { Studio:AudioLines, Progress:ChartNoAxesColumn }
// Narrower windows keep their width for the melody, so the library opens over it instead of beside it.
const wide = window.matchMedia('(min-width:1200px)')
type Page = keyof typeof pages
type Dialog = 'Add song'|'Settings'|'Find lyrics'|'Edit lyrics & tempo'|'Rename song'|'Remove song'|'Voice setup'|'Sheet music'
type Take = { attempt: Attempt; pcm: Float32Array; rate: number; points: Point[] }
const guideLabel = {written:'Piano study',gemini:'Gemini estimate',estimated:'Estimated melody',manual:'Manual guide',score:'Sheet music'}

/** Report live background vocal-separation progress for one song, or undefined when idle. */
function useSeparationProgress(songId:string) {
  const snap = useSyncExternalStore(subscribeSeparation,getSeparationSnapshot)
  return snap.activeId===songId ? snap.progress : snap.queuedIds.includes(songId) ? 0 : undefined
}

/** Compute root-mean-square amplitude of a mono PCM buffer. */
function rms(samples:Float32Array) {
  let sum=0
  for (let i=0;i<samples.length;i++) sum+=samples[i]*samples[i]
  return Math.sqrt(sum/Math.max(1,samples.length))
}

/** Show pitch and onset matches together with the amount of target melody covered. */
function Scores({metrics:m}: {metrics:Metrics}) {
  return <div className="scores">{Object.entries({Pitch:m.pitch,Timing:m.timing,Coverage:m.coverage}).map(([label,n]) =>
    <div key={label}><strong>{n===null?'—':Math.round(n)+'%'}</strong><small>{label}</small></div>
  )}</div>
}

/** Show the same progress as the studio for this library entry and current voice setting. */
function LibraryProgress({entry,voice}:{entry:Entry;voice:VoiceSettings}) {
  const {song,shift,octave,drill}=practiceLesson(entry.song,entry.shift,voice)
  const count=song.phrases.length
  const {practiced}=lineProgress(count,lineHistory(entry,drill??shift))
  return <small className="library-progress" title={(drill||keyLabel(shift,octave))+' · '+entry.history.length+(entry.history.length===1?' take':' takes')+' total'}>
    {practiced} of {count} lines practiced</small>
}

/** Open the song list at the start only when there is room beside the studio and the user has not hidden it. */
function showLibrary() {return wide.matches && localStorage.getItem('libraryPanel')!=='off'}

/** Manage the local song library, settings and practice history across studio sessions. */
function App() {
  const [entries,setEntries] = useState(()=>readLibrary(demo,warmup))
  const [current,setCurrent] = useState(entries[0].song.id)
  const [pcm,setPcm] = useState<Float32Array | undefined>(study)
  const [stereo,setStereo] = useState<Stereo | undefined>(studyStereo)
  const [vocalRev,setVocalRev] = useState(0)
  const [config,setConfig] = useState<Settings>({enabled:false,source:'none',model:''})
  const [page,setPage] = useState<Page>('Studio')
  const [voice,setVoice] = useState<VoiceSettings>(()=>JSON.parse(localStorage.getItem('voiceSetup') ?? 'null') ?? {autoFit:false})
  const [dialog,setDialog] = useState<Dialog|undefined>(()=>localStorage.getItem('voiceSetup') ? undefined : 'Voice setup')
  const [target,setTarget] = useState<Entry>()
  const [error,setError] = useState('')
  const [revision,reload] = useState(0)
  const [notice,setNotice] = useState('')
  const [libraryOpen,setLibraryOpen] = useState(showLibrary)
  const [opening,setOpening] = useState<string>()
  const vocalCache = useRef(new Map<string, Float32Array>())
  const openSeq = useRef(0)
  const refineSeq = useRef(new Map<string, number>())
  const matching = useRef(new Set<string>())
  const latest = useRef(entries); latest.current=entries
  const entry = entries.find(e=>e.song.id===current)!
  const attempts = entries.flatMap(e=>e.history.map(a=>({song:e.song,earlier:(a.mapRevision??0)!==(e.mapRevision??0),...a}))).sort((a,b)=>b.at-a.at)
  useEffect(()=>{void window.studio.status().then(setConfig)},[])
  useEffect(()=>{
    const update=()=>setLibraryOpen(showLibrary())
    wide.addEventListener('change',update)
    return ()=>wide.removeEventListener('change',update)
  },[])
  useEffect(()=>{
    try {
      const stored=entries.map(e=>e.song.phrases.some(p=>p.cues)
        ? {...e,song:{...e.song,phrases:e.song.phrases.map(({cues:_c,...p})=>p)}} : e)
      localStorage.setItem('library',JSON.stringify(stored))
    }
    catch { setError('Storage full. The latest changes could not be saved. Remove an unused song to free space.') }
  },[entries])
  /** Match sheet music chosen at import to the separated vocals. The full mix is too unreliable to follow the singer. */
  async function matchScore(id:string, vocalPcm:Float32Array) {
    if (matching.current.has(id) || !latest.current.find(e=>e.song.id===id)?.pendingScore) return
    matching.current.add(id)
    try {
      const parsed=await media<ParsedScore>(id+':score')
      const points=await scan<Point[]>(vocalPcm)
      const item=latest.current.find(e=>e.song.id===id)
      if (!item?.pendingScore) return
      try {
        if (!parsed) throw new Error('The saved copy is missing.')
        const aligned=alignScore(parsed,points,item.song.duration,item.song.phrases,item.pendingScore)
        const next=markRests(applyScore(item,aligned),vocalPcm)
        next.song=withVocalCues(next.song,vocalPcm,true)
        setEntries(old=>old.map(e=>e.song.id===id ? {...next,history:e.history} : e))
      } catch(e) {
        setEntries(old=>old.map(e=>e.song.id===id ? {...e,pendingScore:undefined} : e))
        void media(id+':score',null).catch(()=>{})
        setError('Could not match '+item.pendingScore+' to '+item.song.title+'. '+message(e)+' Choose Use sheet music to try another file.')
      }
    } catch(e) {setError(message(e))}
    finally {matching.current.delete(id)}
  }
  /** Refine a locally estimated melody guide and sub-line vocal cues from isolated vocals with monotonic ordering. */
  async function refineGuide(id:string, title:string, raw:Float32Array, vocalPcm:Float32Array, coveredSec?:number) {
    const targetCover=coveredSec ?? Infinity
    if (coveredSec===undefined) {
      setEntries(old=>old.map(e=>e.song.id===id ? markRests(syncLyrics(e,vocalPcm),vocalPcm) : e))
      void matchScore(id,vocalPcm)
    }
    if ((refineSeq.current.get(id) ?? 0)>=targetCover) return
    const rawSlice=coveredSec!==undefined ? raw.subarray(0,vocalPcm.length) : raw
    const vocalLevel=rms(vocalPcm)
    if (vocalLevel<.02 || vocalLevel<.14*rms(rawSlice)) return
    if (coveredSec===undefined) {
      vocalCache.current.set(id,vocalPcm)
      setVocalRev(n=>n+1)
      try { await media(id+':vocals',vocalPcm) } catch {}
    }
    let refined:Lesson|undefined
    try { refined=await scan<Lesson>(vocalPcm,title,true) } catch {}
    if ((refineSeq.current.get(id) ?? 0)>=targetCover) return
    refineSeq.current.set(id,targetCover)
    setEntries(old=>old.map(e=>{
      if (e.song.id!==id) return e
      let nextSong=e.song
      let bumped=false
      if (refined?.phrases.some(p=>p.notes.length) && e.method==='estimated') {
        if (coveredSec===undefined) {
          const prevSig=JSON.stringify(e.song.phrases.map(p=>p.notes))
          const base={...e.song,guide:refined.phrases.flatMap(p=>p.notes),phrases:[]}
          nextSong=markRests({...e,song:withGuide(base,mapLines(base,e.song.phrases))},vocalPcm).song
          const nextSig=JSON.stringify(nextSong.phrases.map(p=>p.notes))
          bumped=e.history.length>0 && prevSig!==nextSig
        } else if (e.history.length===0) {
          const cutoff=coveredSec-.25
          const partialNotes=refined.phrases.flatMap(p=>p.notes)
            .filter(n=>n.start<cutoff)
            .map(n=>n.end>cutoff ? {...n,end:cutoff} : n)
            .filter(n=>n.end>n.start+.04)
          const oldNotes=(e.song.guide ?? e.song.phrases.flatMap(p=>p.notes))
            .filter(n=>n.end>cutoff)
            .map(n=>n.start<cutoff ? {...n,start:cutoff} : n)
            .filter(n=>n.end>n.start+.04)
          const base={...e.song,guide:[...partialNotes,...oldNotes],phrases:[]}
          nextSong=withGuide(base,mapLines(base,e.song.phrases))
        }
      }
      if (coveredSec===undefined) {
        nextSong=withVocalCues(nextSong,vocalPcm,true)
      } else {
        const cutoff=coveredSec-.25
        const partialSong=withVocalCues({...nextSong,phrases:nextSong.phrases.filter(p=>p.end<=cutoff)},vocalPcm,true)
        let k=0
        nextSong={...nextSong,phrases:nextSong.phrases.map((p,i)=>p.end<=cutoff
          ? partialSong.phrases[k++]!
          : {...p,cues:e.song.phrases[i]?.cues,singEnd:e.song.phrases[i]?.singEnd})}
      }
      return {
        ...e,
        song:nextSong,
        ...(coveredSec===undefined ? {vocalRefined:true} : {}),
        ...(bumped ? {mapRevision:(e.mapRevision??0)+1} : {})
      }
    }))
  }
  /** Start background vocal separation for an uploaded song unless a backing is already saved. */
  function startSeparation(song:Song, audio:Float32Array) {
    if (song.kind!=='file') return
    void ensureBacking(song.id,audio,{onVocalPcm:(vocalPcm,coveredSec)=>refineGuide(song.id,song.title,audio,vocalPcm,coveredSec)})
  }
  /** Load a local reference or switch to a public video, ignoring stale loads after rapid song switches. */
  async function open(item: Entry, samples?: Float32Array, notice='', choose=false, channels?: Stereo) {
    const ticket=++openSeq.current
    try {
      const song = item.song
      const audio = (song.kind==='demo' || song.kind==='score') ? playStudy(song) : song.kind==='file' ? samples ?? await media(song.id) : undefined
      if (ticket!==openSeq.current) return
      if (song.kind==='file' && !audio) throw new Error('This reference is missing. Import the song again.')
      const hiRes = song.kind==='demo' ? playStudyStereo(song) : song.kind==='file' ? (channels ?? await media<Blob>(song.id+':stereo').then(b=>b?decodeMusic(b):undefined).catch(()=>undefined)) : undefined
      if (ticket!==openSeq.current) return
      if (song.kind==='file' && audio) {
        let vocal = vocalCache.current.get(song.id)
        if (!vocal) {
          vocal = await media<Float32Array>(song.id+':vocals').catch(()=>undefined)
          if (ticket!==openSeq.current) return
          if (vocal) { vocalCache.current.set(song.id,vocal); setVocalRev(n=>n+1) }
        }
        if (vocal) void matchScore(song.id,vocal)
        const checked = vocal ? markRests(syncLyrics(item,vocal),vocal) : item
        const synced = withVocalCues(checked.song,vocal ?? audio,!!vocal)
        if (checked!==item || synced!==song) setEntries(old=>old.map(e=>e.song.id===song.id ? {...e,song:synced,lyrics:checked.lyrics,mapRevision:checked.mapRevision} : e))
        if (!vocal) {
          void recoverVocalPcm(song.id,audio).then(recovered=>{
            if (recovered) void refineGuide(song.id,song.title,audio,recovered)
          })
        } else if (item.method==='estimated' && !item.vocalRefined) {
          void refineGuide(song.id,song.title,audio,vocal)
        }
      }
      if (ticket!==openSeq.current) return
      setPcm(audio)
      setStereo(hiRes)
      setCurrent(song.id)
      setPage('Studio')
      setNotice(notice)
      setDialog(choose?'Find lyrics':undefined)
      reload(n=>n+1)
      if (song.kind==='file' && audio) startSeparation(song,audio)
    } catch(e) { if (ticket===openSeq.current) setError(message(e)) }
  }
  /** Show or hide the song list, remembering the choice when it sits beside the studio. */
  function toggleLibrary() {
    if (wide.matches) localStorage.setItem('libraryPanel',libraryOpen?'off':'on')
    setLibraryOpen(!libraryOpen)
  }
  /** Practice a song from the list, marking it while it loads. Choosing the open song again keeps its take and position. */
  async function pick(item:Entry) {
    const id=item.song.id
    if (id===current) setPage('Studio')
    else {
      setOpening(id)
      await open(item)
      setOpening(old=>old===id ? undefined : old)
    }
    if (!wide.matches) setLibraryOpen(false)
  }
  /** Append one completed practice attempt by song ID without overwriting concurrent guide refinements. */
  function appendAttempt(id:string, attempt:Attempt) {
    setEntries(old=>old.map(e=>e.song.id===id ? {...e,history:[...e.history,attempt]} : e))
  }
  /** Replace the active song after a take or lyric edit. */
  function change(item: Entry) {
    setEntries(old=>old.map(e=>e.song.id===item.song.id ? item : e))
  }
  /** Apply a confirmed lyric or melody change to the active song and reset its transport. */
  function saveLyrics(item:Entry) {
    let next=item
    if (item.song.kind==='file' && pcm) {
      const vocal=vocalCache.current.get(item.song.id)
      if (vocal) next=markRests(syncLyrics(item,vocal),vocal)
      next={...next,song:withVocalCues(next.song,vocal ?? pcm,!!vocal)}
    }
    change(next);setNotice('');reload(n=>n+1);setDialog(undefined)
  }
  /** Save only confirmed singing measurements, or remember the choice to skip setup. */
  function saveVoice(next:VoiceSettings) {
    try { localStorage.setItem('voiceSetup',JSON.stringify(next)) }
    catch { setError('Storage full. Voice settings will only apply to this session.') }
    setVoice(next);setDialog(undefined)
  }
  /** Leave an existing profile untouched if the user cancels a retake. */
  function dismiss() {
    if(dialog==='Voice setup' && !localStorage.getItem('voiceSetup')) saveVoice(voice)
    else setDialog(undefined)
  }
  /** Delete the chosen library entry and its stored reference after confirmation. */
  async function remove() {
    if (!target) return
    const id=target.song.id
    cancelBacking(id)
    vocalCache.current.delete(id)
    refineSeq.current.delete(id)
    await Promise.all([media(id,null),media(id+':stereo',null),media(id+':backing',null),media(id+':vocals',null),media(id+':score',null)])
    setEntries(old=>old.filter(e=>e.song.id!==id))
    if (id===current) {setCurrent(demo.id); setPcm(study); setStereo(studyStereo)}
    setDialog(undefined)
  }
  return <>
    <header className="top"><div className="row spread">
      <div className="row">
        <button className="library-toggle" aria-expanded={libraryOpen} title={libraryOpen?'Hide songs':'Show songs'} onClick={toggleLibrary}><PanelLeft/>Library</button>
        <button className="brand" onClick={()=>setPage('Studio')}><img src="./mark.svg" width="35" alt=""/>Cantabile</button>
      </div>
      <nav>{(Object.keys(pages) as Page[]).map(p=>{
        const Icon=pages[p]
        return <button key={p} aria-current={page===p?'page':undefined} onClick={()=>setPage(p)}><Icon/>{p}</button>
      })}<button onClick={()=>setDialog('Voice setup')}><UserRound/>My voice</button></nav>
      <div className="row">
        <button className="settings" onClick={()=>setDialog('Settings')} title="Settings" aria-label="Settings">
          <Settings2/><span>{config.enabled?'Gemini on':'Set up Gemini'}</span>
        </button>
        <button className="ink" onClick={()=>setDialog('Add song')}><Plus/>Add song</button>
      </div>
    </div></header>
    <div className="shell">
    {libraryOpen && <aside className="library-panel" aria-label="Songs">{entries.map(item=>
      <div className="library" key={item.song.id}>
        <button className="pick" aria-current={item.song.id===current?'true':undefined} aria-busy={item.song.id===opening} title={item.song.title} onClick={()=>pick(item)}>
          <span className={'art '+(item.song.id===warmup.id?'warmup':item.song.kind)}>{item.song.id===opening?<LoaderCircle className="spin"/>:<Music2/>}</span>
          <span className="pick-text"><b>{item.song.title}</b><small>{item.song.artist || 'Local recording'} · {clock(item.song.duration)}</small>
            <LibraryProgress entry={item} voice={voice}/></span>
        </button>
        {item.song.kind!=='demo' && <>
          {/* A song that is still opening would restore its old name. */}
          <button className="icon" title="Rename song" aria-label={'Rename '+item.song.title} disabled={!!opening} onClick={()=>{setTarget(item);setDialog('Rename song')}}><PencilLine/></button>
          <button className="icon" title="Remove song" aria-label={'Remove '+item.song.title} onClick={()=>{setTarget(item);setDialog('Remove song')}}><Trash2/></button>
        </>}
      </div>)}</aside>}
    <main className="wrap">
      {error && <div role="alert" className="warning">{error}<button onClick={()=>setError('')}><X/></button></div>}
      {page==='Studio' && <Studio key={current+revision} entry={entry} pcm={pcm} stereo={stereo} vocal={vocalRev>=0 ? vocalCache.current.get(entry.song.id) : undefined} ai={config.enabled}
        update={change} addAttempt={appendAttempt} voice={voice} show={setDialog} blocked={!!dialog} notice={notice}
        onVocalGuide={entry.song.kind==='file' && pcm ? (vocalPcm,coveredSec)=>refineGuide(entry.song.id,entry.song.title,pcm,vocalPcm,coveredSec) : undefined}/>}
      {page==='Progress' && <section className="browse"><h1>Practice history</h1>
        {attempts.length===0 ? <div className="panel empty"><ChartNoAxesColumn size={40}/><h2>Ready for your first take?</h2>
          <p>Sing a phrase to track pitch, timing and feedback here.</p><button className="primary" onClick={()=>setPage('Studio')}>Open studio</button></div> :
        <div className="panel">{attempts.map(a=><details key={a.at}>
          <summary><div><h3>{a.song.title}</h3><small>{new Date(a.at).toLocaleString()} · {modes[a.mode]} {a.mode==='full'?'':a.first+1} · {a.drill ?? keyLabel(a.shift ?? 0)} · {a.ai?'Gemini':'Local coach'}</small></div>
          <Scores metrics={a.metrics}/><ChevronRight/></summary>
          <p>{a.advice.strength} {a.advice.focus}</p><p><b>Practice</b> · {a.advice.exercise}</p>
          {a.earlier && <p className="muted">Earlier melody or lyric timing</p>}
          {!!a.lines?.length && <div className="history-lines">{a.lines.map(line=>
            <div key={line.index}><b>{line.index+1} {a.earlier?'':a.song.phrases[line.index]?.text}</b>
              <small>{line.coverage<10?'Not enough voice':lineScore(line)}</small></div>)}</div>}
        </details>)}</div>}
      </section>}
    </main></div>
    {dialog && <Modal title={dialog} close={dismiss}>
      {dialog==='Voice setup' && <VoiceSetup settings={voice} save={saveVoice} close={dismiss}/>}
      {dialog==='Settings' && <Preferences config={config} save={s=>{setConfig(s);setDialog(undefined)}}/>}
      {dialog==='Add song' && <ImportSong config={config} openSettings={()=>setDialog('Settings')} add={(item,audio,notice,choose,channels)=>{
        setEntries(old=>[...old,item]);void open(item,audio,notice,choose,channels)
      }}/>}
      {dialog==='Sheet music' && <SheetMusicDialog entry={entry} pcm={pcm} vocal={vocalRev>=0 ? vocalCache.current.get(entry.song.id) : undefined}
        config={config} openSettings={()=>setDialog('Settings')}
        apply={(next,parsed)=>{
          void media(entry.song.id+':score',parsed).catch(()=>{})
          saveLyrics(next)
        }}
        removeScore={()=>{
          void media(entry.song.id+':score',null).catch(()=>{})
          if (entry.method!=='score') {change({...entry,pendingScore:undefined});setDialog(undefined);return}
          const vocalPcm = vocalCache.current.get(entry.song.id)
          const { accompaniment:_a, score:_s, ...cleanSong } = entry.song
          const reverted: Entry = { ...remap(entry, cleanSong, entry.lyrics), method: 'estimated', vocalRefined: false }
          saveLyrics(reverted)
          // An earlier refinement in this session would otherwise skip the new scan and keep the score's notes.
          refineSeq.current.delete(entry.song.id)
          if (pcm && vocalPcm) void refineGuide(entry.song.id, entry.song.title, pcm, vocalPcm)
          else if (pcm) {
            void scan<Lesson>(pcm, entry.song.title).then(res => {
              if (!res?.phrases.some(p => p.notes.length)) return
              setEntries(old => old.map(e => {
                if (e.song.id !== entry.song.id || e.method !== 'estimated') return e
                const base = { ...e.song, guide: res.phrases.flatMap(p => p.notes), phrases: [] }
                return remap(e, withVocalCues(withGuide(base, mapLines(base, e.song.phrases)), pcm), e.lyrics)
              }))
            }).catch(() => {})
          }
        }}/>}
      {dialog==='Find lyrics' && <FindLyrics entry={entry} pcm={vocalCache.current.get(entry.song.id) ?? pcm} vocal={vocalCache.current.get(entry.song.id)} ai={config.enabled} save={saveLyrics}/>}
      {dialog==='Edit lyrics & tempo' && <EditLyrics song={entry.song} pcm={vocalCache.current.get(entry.song.id) ?? pcm} vocal={vocalCache.current.get(entry.song.id)} save={(song,edited)=>{
        const notesEdited=song.phrases.length===entry.song.phrases.length &&
          song.phrases.some((p,i)=>p.notes.length===entry.song.phrases[i]?.notes.length &&
            p.notes.some((n,j)=>n.midi!==entry.song.phrases[i]!.notes[j]!.midi))
        const remapped=remap(entry,song,edited??entry.lyrics)
        saveLyrics(notesEdited && entry.method==='estimated' ? {...remapped,method:'manual'} : remapped)
      }}/>}
      {dialog==='Rename song' && target && <RenameSong song={target.song} save={(title,artist)=>{
        setEntries(old=>old.map(e=>e.song.id===target.song.id ? {...e,song:{...e.song,title,artist}} : e));setDialog(undefined)
      }}/>}
      {dialog==='Remove song' && <div className="form"><p>Remove {target?.song.title}, its local copy and practice history? Your original file stays in place.</p>
        <button className="primary" onClick={remove}>Remove from library</button></div>}
    </Modal>}
  </>
}

/** Run one song's listen, record, review and adaptive practice loop. */
function Studio({entry,pcm:raw,stereo,vocal,ai,voice,update,addAttempt,show,blocked,notice,onVocalGuide}: {
  notice:string; onVocalGuide?:(vocalPcm:Float32Array,coveredSec?:number)=>Promise<void>|void
  entry:Entry; pcm?:Float32Array; stereo?:Stereo; vocal?:Float32Array; ai:boolean; voice:VoiceSettings
  update:(item:Entry)=>void; addAttempt:(id:string, attempt:Attempt)=>void; show:(d:Dialog)=>void; blocked:boolean
}) {
  const [keyOpen,setKeyOpen] = useState(false)
  const [performing,setPerforming] = useState(false)
  const lesson = useMemo(()=>practiceLesson(entry.song,entry.shift,voice),[entry.song,entry.shift,voice])
  const {shift,octave,drill} = lesson
  // Line starts marked by ear while fixing the lyric timing. The saved song changes only when the singer saves them.
  const [marks,setMarks] = useState<LineMark[]>()
  const fixing = !!marks
  const moved = useMemo(()=>{
    if (!marks?.length) return
    try {return withVocalCues(retime(entry.song,marks),vocal ?? raw,!!vocal)}
    catch { /* Marks checked against earlier line times can stop fitting when separation updates the saved song. */ }
  },[entry.song,marks,vocal,raw])
  const song = useMemo(()=>moved ? transpose(moved,shift+octave) : lesson.song,[moved,lesson])
  const rises = useMemo(()=>fixing && vocal ? voiceRises(vocal,.4) : [],[fixing,vocal])
  const practiceKey=drill ?? shift
  const {audio,preparing,problem} = useReference(song,raw,stereo,shift)
  const history = useMemo(()=>lineHistory(entry,practiceKey),[entry,practiceKey])
  const progress=useMemo(()=>lineProgress(song.phrases.length,history),[song.phrases,history])
  const latest = history.at(-1)
  const [adaptive,setAdaptive] = useState(localStorage.getItem('adapt')!=='off')
  const [mode,setMode] = useState<Mode>(adaptive && latest ? latest.advice.nextMode : 'phrase')
  const [index,setIndex] = useState(adaptive && latest ? latest.advice.nextPhrase : 0)
  const {first,last,start,end} = span(song,mode,index)
  const [time,setTime] = useState(start)
  const [phase,setPhase] = useState<StagePhase>('idle')
  const [take,setTake] = useState<Take>()
  const [points,setPoints] = useState<Point[]>([])
  const [count,setCount] = useState(0)
  const [rate,setRate] = useState(1)
  const [click,setClick] = useState(false)
  const [guide,setGuide] = useState(false)
  const [tuning,setTuning] = useState(false)
  const [pianoRef,setPianoRef] = useState(false)
  const [vocalRef,setVocalRef] = useState(false)
  const [error,setError] = useState('')
  const [busy,setBusy] = useState('')
  const [command,send] = useState<VideoCommand>()
  const [ready,setReady] = useState(false)
  const [unavailable,setUnavailable] = useState(false)
  const piano = useRef<Stereo | undefined>(undefined)
  const pianoMono = useRef<Float32Array | undefined>(undefined)
  const [review,setReview] = useState(false)
  const [comparing,setComparing] = useState<'guide'|'voice'>()
  const stop = useRef<(()=>void) | undefined>(undefined)
  const onVideo = useRef<((s:VideoState)=>void) | undefined>(undefined)
  const live = useRef(true)
  const currentKey = useRef(practiceKey)
  const video = !!song.videoId && !shift
  const mapped = song.phrases.slice(first,last+1).some(p=>p.notes.length)
  const pianoOnly = !audio && (!video || !ready)
  const recording = phase==='singing' || phase==='countdown'
  const separating = useSeparationProgress(song.id)
  const playing = phase==='listening' || phase==='replay'
  const locked = recording || !!busy || !!comparing
  const current = first+findActivePhraseIndex(song.phrases.slice(first,last+1),time)
  const tip = useMemo(()=>{
    if (!voice.profile) return
    const recent=history.findLast(a=>a.first===first && a.last===last && a.metrics.pitch!==null)
    return practiceTip(song,first,last,voice.profile,recent?.metrics)
  },[song,first,last,voice,history])
  const attempt = take?.attempt
  const plan = attempt?.advice
  const spot = attempt?.metrics.pitchSpot
  const missed = spot && song.phrases[attempt.metrics.weakest ?? attempt.first]?.notes.find(n=>n.start===spot.start)
  const scope = mode==='full' ? 'Full song' : (first===last ? 'Phrase '+(first+1) : 'Phrases '+(first+1)+'–'+(last+1))
  const nextLabel = plan && (plan.nextMode==='full' ? 'Full song' : modes[plan.nextMode]+' '+(plan.nextPhrase+1))
  useEffect(()=>()=>{live.current=false;stop.current?.()},[])
  useEffect(()=>{if(blocked && stop.current) halt()},[blocked])
  useEffect(()=>{piano.current=undefined;pianoMono.current=undefined},[song,shift])
  useEffect(()=>{
    currentKey.current=practiceKey
    piano.current=undefined;pianoMono.current=undefined
    setPianoRef(false);setVocalRef(false)
    setReady(false);setUnavailable(false);send(undefined)
    setTake(undefined);setReview(false);setPoints([]);setPhase('idle');setTime(start);setError('')
  },[practiceKey,octave])

  /** End any current playback or count-in, preserving a paused playback position. */
  function halt() {
    stop.current?.()
    stop.current = undefined
    setComparing(undefined)
    if(recording) {setTime(start);setPoints([])}
    setPhase('idle')
    setCount(0)
  }
  /** Play the shifted sampled piano target and the corresponding recorded vowel, leaving the next drill selected. */
  function compare() {
    if (comparing) {halt();return}
    if (!take || !missed) return
    halt()
    const {mode,first}=take.attempt
    const {channels,voiceAt}=noteComparisonStereo(missed,take.pcm,span(song,mode,first).start,take.rate)
    setComparing('guide')
    stop.current=listen(channels,0,channels[0].length/musicRate,1,t=>setComparing(t<voiceAt?'guide':'voice'),problem=>{
      setComparing(undefined);stop.current=undefined
      if (problem) setError(problem)
    })
  }
  /** Focus the next mode and starting line, optionally carrying the last take into its review. */
  function choose(next:Mode, line:number, keep=false) {
    halt()
    const range = span(song,next,line)
    setMode(next);setIndex(range.first);setTime(range.start)
    setError('');setPoints([])
    if(!keep) {setTake(undefined);setReview(false)}
  }
  /** Seek within the current practice range, stopping any playing source. */
  function seek(t: number) {
    if(locked) return
    halt();setTime(Math.max(start,Math.min(end,t)))
  }
  /** Play the reference from the cursor, from a given time to the end of the song, or replay a take in its original practice range. */
  function play(replay=false, at?:number) {
    if (playing && at===undefined) {halt();return}
    setError('')
    let from = at ?? (time>=end-.05 ? start : time)
    let to = at===undefined ? end : song.duration
    if (replay && take) {
      const a=take.attempt
      const range=span(song,a.mode,a.first)
      choose(a.mode,a.first,true)
      from=range.start;to=range.end
      setPoints(take.points)
    } else setPoints([])
    setReview(false);setTime(from);setPhase(replay?'replay':'listening')
    /** Reset the cursor when playback finishes or explain the failure. */
    function finish(problem?: string) {
      stop.current=undefined
      setTime(from===start || !replay ? start : from)
      setPhase(replay?'review':'idle')
      if (replay) setReview(true)
      if(problem) setError(problem)
    }
    if(replay && take) {
      stop.current=listen(take.pcm,0,take.pcm.length/sampleRate,1,t=>setTime(from+t*take.rate),finish)
    } else if((pianoOnly || pianoRef) && mapped) {
      if (piano.current) stop.current=listen(piano.current,from,to,rate,setTime,finish)
      else {
        let cancelled=false
        stop.current=()=>{cancelled=true;setTuning(false)}
        setTuning(true)
        void playPiano(song,shift).then(channels=>{
          if (cancelled || !live.current) return
          setTuning(false)
          piano.current=channels
          stop.current=listen(channels,from,to,rate,setTime,finish)
        }).catch(e=>{if (!cancelled && live.current) {setTuning(false);finish(message(e))}})
      }
    } else if(vocalRef && vocal && song.kind==='file' && octave===0) {
      if (!shift) {
        stop.current=listen(vocal,from,to,rate,setTime,finish)
      } else {
        let cancelled=false
        const slice=vocal.subarray(Math.round(from*sampleRate),Math.round(to*sampleRate)).slice()
        stop.current=()=>{cancelled=true}
        void shiftAudio(slice,shift).then(shifted=>{
          if (cancelled || !live.current) return
          stop.current=listen(shifted,0,shifted.length/sampleRate,rate,t=>setTime(from+t),finish)
        }).catch(e=>{if (!cancelled && live.current) finish(message(e))})
      }
    } else if(audio) stop.current=listen(audio,from,to,rate,setTime,finish)
    else {
      let started=false
      const limit = setTimeout(()=>{stop.current?.();finish('YouTube did not start. Play the preview or check your connection.')},18000)
      stop.current=()=>{clearTimeout(limit);onVideo.current=undefined;send({action:'pause'})}
      onVideo.current=s=>{
        if(s.state===1) {
          started=true;clearTimeout(limit);setTime(Math.max(from,Math.min(to,s.time)))
        }
        if(started && (s.time>=to-.05 || s.state===0 || s.state===2)) {stop.current?.();finish()}
      }
      send({action:'play',start:from,end:to,rate})
    }
  }
  /** Play the whole song so the singer can mark line starts by ear, continuing from the current position. */
  function startFix() {
    setMarks([]);setTake(undefined)
    if (phase==='listening' && mode==='full') return
    choose('full',0)
    play(false,Math.max(0,time-2))
  }
  /** Mark a line as starting now. While paused, play from just before it instead, so that it can be heard first. */
  function mark(line:number) {
    if (!playing) {play(false,Math.max(0,song.phrases[line].start-5));return}
    // People click about 0.2 s after they hear a line begin.
    addMark({line,time:snapToVoice(Math.max(0,time-.2*rate),rises)})
  }
  /** Keep a new mark only if every line still fits on the recording. */
  function addMark(next:LineMark) {
    const list=[...marks!,next]
    try {retime(entry.song,list);setMarks(list);setError('')}
    catch {setError('Line '+(next.line+1)+' cannot start there. The other lines would not fit.')}
  }
  /** Save the marked timing and keep the singer at the current position. */
  function saveFix() {
    halt()
    if (moved) update(remap(entry,moved,{source:entry.lyrics?.source ?? 'Manual',
      timing:timing(moved.phrases,entry.lyrics?.timing!=='estimated'),synced:true}))
    setMarks(undefined)
  }
  /** Score a finished recording locally, then ask the enabled model to listen before choosing the next exercise. */
  async function assess(samples:Float32Array) {
    stop.current=undefined
    setPhase('review');setTime(start);setBusy('Checking pitch and timing…')
    try {
      const track = (await scan<Point[]>(samples)).map(p=>({...p,time:start+p.time*rate}))
      if (!live.current) return
      const lines:LineResult[]=[]
      const metrics = analyze(track,song,first,last,true,lines,rate)
      metrics.voicedSeconds = Math.round(metrics.voicedSeconds / rate * 100) / 100
      setPoints(track)
      let advice=advise(song,mode,first,last,metrics,history,voice.profile), usedAI=false
      if(ai && metrics.voicedSeconds>=.1) {
        setBusy('Gemini is listening…')
        try {
          if (!audio && !video && mapped) pianoMono.current ??= playStudy(song,shift)
          let reference:Clip|undefined
          if (audio) {
            reference = Array.isArray(audio)
              ? wav(await monoAt(audio.map(c=>c.subarray(Math.round(start*musicRate),Math.round(end*musicRate))),musicRate,sampleRate))
              : wav(audio.subarray(Math.round(start*sampleRate),Math.round(end*sampleRate)))
          } else if (!video && pianoMono.current) {
            reference = wav(pianoMono.current.subarray(Math.round(start*sampleRate),Math.round(end*sampleRate)))
          }
          advice = await window.studio.coach({song,mode,first,last,history:history.slice(-8),metrics,lines,rate,profile:voice.profile,shift,take:wav(samples),reference})
          usedAI=true
        } catch(e) {if (currentKey.current===practiceKey) setError('Using local feedback. '+message(e))}
      }
      if (!live.current) return
      const result:Attempt={at:Date.now(),mode,first,last,metrics,ai:usedAI,advice,shift,drill,lines,mapRevision:entry.mapRevision}
      addAttempt(entry.song.id,result)
      // A retake of the voice check may have changed key while cloud coaching was pending.
      if (currentKey.current!==practiceKey) return
      setTake({pcm:samples,points:track,rate,attempt:result})
      setReview(true)
    } catch(e) {setError(message(e));setPhase('idle')}
    finally {setBusy('')}
  }
  /** Begin a fresh take after four beats. Gives the starting pitch during count-in so the singer enters in key. */
  function sing() {
    if(recording) {halt();return}
    halt()
    if(video) send({action:'pause'})
    setTake(undefined);setReview(false);setTime(start);setError('');setPoints([]);setPhase('countdown')
    const passageNotes=song.phrases.slice(first,last+1).flatMap(p=>p.notes)
    const useVocalGuide=guide && song.kind==='file' && entry.method==='estimated' && octave===0 && shift===0 && rate===1 && !!vocal
    stop.current=record({
      start,end,bpm:song.bpm,rate,click,
      firstNote:passageNotes[0]?.midi,
      guide:guide && !useVocalGuide ? passageNotes : [],
      guideAudio:useVocalGuide ? vocal!.subarray(Math.round(start*sampleRate),Math.round(end*sampleRate)) : undefined,
      onTime:(t,n)=>{setTime(t);setCount(n);setPhase(n?'countdown':'singing')},
      onPitch:p=>setPoints(prev=>[...prev,p]),
      onError:problem=>{setError(problem);setPhase('idle');stop.current=undefined},
      onEnd:assess
    })
  }
  /** Keep the YouTube transport linked to the genuine player clock. */
  function videoUpdate(s:VideoState) {
    if(s.error) {
      if(onVideo.current) halt()
      setReady(false);setUnavailable(true)
    } else {
      if(s.duration>0) setReady(true)
      onVideo.current?.(s)
      if(!onVideo.current && s.state===1 && !recording) setTime(Math.min(end,Math.max(start,s.time)))
    }
  }
  return <>
    <div className="song row spread">
      <div className="row track">
        <div className={'art '+(song.id===warmup.id?'warmup':song.kind)}>{song.id!==demo.id && <Music2/>}</div>
        <div><h1 title={song.title}>{song.title}</h1>
          <div className="meta">{song.artist || 'Local recording'}<i/>{clock(song.duration)}<i/>
            {separating!==undefined ? <span role="status">Preparing backing · {Math.round(separating*100)}%</span> : guideLabel[entry.method]}
            {song.kind==='file' && <button className="text" disabled={locked||fixing} onClick={()=>show('Sheet music')}>{entry.pendingScore?'Sheet music waiting for vocals':entry.method==='score'?'Change sheet music':'Use sheet music'}</button>}
          </div>
        </div>
      </div>
      <div className="row options">
        <button className="key-button" title="Choose the practice key" aria-label="Practice key" disabled={locked||fixing} onClick={()=>{
          halt();if(video) send({action:'pause'});setKeyOpen(true)
        }}><Piano/>{drill?'My warm-up':(entry.shift===undefined && voice.profile && voice.autoFit && mapped?'My key':'Key')+' · '+keyLabel(shift,octave)}</button>
        <div className="segments" aria-label="Practice mode">
        {(Object.keys(modes) as Mode[]).map(m=><button key={m} aria-pressed={m===mode} disabled={locked||fixing}
          onClick={()=>choose(m,m==='full'?0:current)}>{modes[m]}</button>)}
        </div>
        <button className="karaoke-button" disabled={locked||fixing} title="Sing the whole song without recording" onClick={()=>{
          halt();if (video) {send({action:'pause'});setReady(false)}
          setPerforming(true)
        }}><MicVocal/>Karaoke</button>
      </div>
    </div>
    {performing && <Performance song={song} raw={raw} shift={shift} speed={rate} close={()=>setPerforming(false)}
      find={()=>{setPerforming(false);show(song.kind==='demo'?'Edit lyrics & tempo':'Find lyrics')}}
      onVocalGuide={entry.method==='estimated' ? onVocalGuide : undefined}/>}
    {keyOpen && <Modal title="Practice key" close={()=>setKeyOpen(false)}>
      <PracticeKey song={entry.song} raw={raw} stereo={stereo} first={current} voice={voice} override={entry.shift}
        apply={next=>{update({...entry,shift:next});setKeyOpen(false)}}
        setup={()=>{setKeyOpen(false);show('Voice setup')}}/>
    </Modal>}
    {error && <div role="alert" className="warning"><CircleAlert/>{error}<button className="push" onClick={()=>setError('')}><X/></button></div>}
    {problem && <div role="alert" className="warning"><CircleAlert/>{problem}</div>}
    <div className="studio">
      <div className="left">
        <section className="deck panel">
          <Stage key={practiceKey+':'+octave} song={song} first={first} last={last} time={time} points={points} phase={phase} count={count} octaveShift={attempt?.metrics.octaveShift} onSeek={seek}/>
          <div className="player">
            <div className="row timeline">
              <span>{clock(time)}</span>
              <input type="range" aria-label="Seek" min={start} max={end} step=".01" value={time} disabled={locked}
                onChange={e=>seek(+e.target.value)} style={{background:'linear-gradient(to right,var(--coral) '+100*(time-start)/(end-start)+'%,#ebe8e6 0)'}}/>
              <span>{clock(end)}</span>
            </div>
            <div className="transport row">
              <button className="icon" title="Previous phrase" aria-label="Previous phrase" disabled={locked || mode==='full'||first===0} onClick={()=>choose(mode,mode==='section'?first-3:first-1)}><SkipBack/></button>
              <button className="secondary" onClick={()=>play()} disabled={locked || preparing || (pianoOnly&&!mapped)}>
                {preparing && song.kind!=='score'?<><LoaderCircle className="spin"/>Shifting…</>:preparing || tuning?<><LoaderCircle className="spin"/>Preparing piano…</>:playing?<><Square fill="currentColor"/>Stop</>:<><Headphones/>{pianoOnly && mapped?'Hear piano':'Listen'}</>}</button>
              <button className="primary" disabled={!!busy||preparing||!!comparing||fixing} onClick={sing}>
                {recording?<><Square fill="currentColor"/>Cancel</>:<><Mic/>Sing</>}</button>
              <button className="icon" title="Next phrase" aria-label="Next phrase" disabled={locked||mode==='full'||last===song.phrases.length-1} onClick={()=>choose(mode,mode==='section'?last+1:first+1)}><SkipForward/></button>
            </div>
            <div className="tools row spread">
              <div className="row"><label>Speed<select aria-label="Speed" value={rate} disabled={locked || playing} onChange={e=>setRate(+e.target.value)}>
                {[.5,.75,1,1.25].map(v=><option key={v} value={v}>{v}×</option>)}</select></label>
                <button aria-pressed={click} disabled={locked} title="Metronome while singing" onClick={()=>setClick(!click)}><Timer/>{Math.round(song.bpm*rate)} BPM</button>
                <button aria-pressed={guide} disabled={locked || !mapped} title="Play quiet guide while singing. Use headphones." onClick={()=>setGuide(!guide)}><Music2/>Guide</button>
                {song.kind!=='demo' && song.kind!=='score' && mapped && !pianoOnly && (octave!==0 || entry.method==='manual' || entry.method==='written' || entry.method==='score') &&
                  <button aria-pressed={pianoRef} disabled={locked || playing} title="Play the sampled piano melody in your octave when you press Listen" onClick={()=>{setPianoRef(!pianoRef);setVocalRef(false)}}><Piano/>Piano</button>}
                {song.kind==='file' && octave===0 && entry.method==='estimated' && vocal &&
                  <button aria-pressed={vocalRef} disabled={locked || playing} title="Hear the isolated original singer without the backing band" onClick={()=>{setVocalRef(!vocalRef);setPianoRef(false)}}><MicVocal/>Vocals only</button>}
              </div>
              <span>{scope}{mode==='phrase'?' of '+song.phrases.length:''}</span>
            </div>
          </div>
        </section>
        <section className="coach">
          <div className="row spread"><h3 className="row"><Sparkles/>{ai?'Gemini coach':'Practice coach'}</h3>
            <label className="row" title="Let your coach choose the next mode and phrase after each take.">Auto mode
              <input type="checkbox" role="switch" checked={adaptive} disabled={locked} onChange={e=>{setAdaptive(e.target.checked);localStorage.setItem('adapt',e.target.checked?'on':'off')}}/></label>
          </div>
          {busy ? <p role="status" className="row"><LoaderCircle className="spin"/>{busy}</p> :
            plan ? <><p><b>Try next · {nextLabel}</b><span className="drill">{plan.exercise}</span></p>
              {(mode!==plan.nextMode || first!==plan.nextPhrase) && <button className="text" onClick={()=>choose(plan.nextMode,plan.nextPhrase,true)}>Go to {nextLabel}<ChevronRight/></button>}</> :
            <p>{recording ? 'Sing through the last note. Your take will stop automatically.' :
              song.id===warmup.id && prompts[current] ? prompts[current] :
              tip ? tip :
              mode==='full'?'Sing the whole piece without stopping. Keep going after a missed note. We’ll revisit tricky lines afterward.':
              mode==='section'?'Link the phrases in one take. Listen for where the last vowel ends, then plan your next breath.':
              first===0?'Listen once, then hum the melody. When you’re ready, press Sing and come in after four beats.':
              'Listen for the first pitch. Sing the line on “oo” before adding the words. Use headphones for a clear take.'}</p>}
        </section>
      </div>
      <aside className="panel side">
        {song.videoId && !performing && (shift!==0 ? <div className="offline"><b>Transposed piano guide</b>
          <p>The YouTube video plays in its original key. Choose Original key to hear it.</p>
        </div> : unavailable ? <div className="offline"><b>Video unavailable</b>
          <p>{mapped?'Use the piano guide to hear this melody.':'Check your connection or import a local copy.'}</p>
          <button className="text" onClick={()=>setUnavailable(false)}>Retry video</button></div> :
          <Video id={song.videoId} command={command} onState={videoUpdate}/>)}
        <div className="row sideTitle spread">
          <h3 className="row">{review && attempt?<><Mic/>Take review</>:<><ListMusic/>Lyrics</>}</h3>
          {attempt && !fixing && <button className="text push" disabled={!!comparing} onClick={()=>setReview(!review)}>{review?'Lyrics':'Review'}</button>}
          {!review && !fixing && song.kind!=='demo' && <button className="text find-button" aria-label="Find lyrics" title="Find lyrics" disabled={locked}
            onClick={()=>{halt();if(video)send({action:'pause'});show('Find lyrics')}}><Search/>{!attempt && 'Find lyrics'}</button>}
          {!review && !fixing && <button className="icon" aria-label="Edit lyrics and tempo" title="Edit lyrics and tempo" disabled={locked} onClick={()=>show('Edit lyrics & tempo')}><PencilLine/></button>}
        </div>
        {review && attempt && plan ? <div className="feedback">
          <small>{attempt.ai?'Gemini':'Local coach'} · {modes[attempt.mode]} {attempt.mode==='full'?'':attempt.first+1} · {attempt.drill ?? keyLabel(attempt.shift ?? 0)}</small>
          <Scores metrics={attempt.metrics}/>
          <button className="summary-link" disabled={!!comparing} onClick={()=>setReview(false)}>
            <ListMusic/>{progress.practiced} of {song.phrases.length} lines practiced{progress.steady?' · '+progress.steady+' steady':''}<ChevronRight/>
          </button>
          <h4>{attempt.metrics.coverage<15?'Recording check':'What went well'}</h4><p>{plan.strength}</p>
          <h4>Listen for</h4><p>{plan.focus}</p>
          {spot && missed && <div className="note-check">
            <small>{formatTime(spot.start)} · {spot.target} · {Math.abs(spot.cents)} cents {spot.cents<0?'flat':'sharp'}</small>
            <button className="text" disabled={playing} onClick={compare} aria-label={comparing?'Stop comparison':'Compare note'}>
              {comparing?<><Square/>{comparing==='guide'?'Piano target':'Your note'}</>:<><Headphones/>Compare piano and voice</>}
            </button>
          </div>}
          <h4>Next step</h4><p>{plan.reason}</p>
          <button className="ink wide" disabled={locked} onClick={()=>play(true)}>{playing?'Stop':'Replay my take'}</button>
          {(mode!==plan.nextMode || first!==plan.nextPhrase) &&
            <button className="primary wide" disabled={locked} onClick={()=>choose(plan.nextMode,plan.nextPhrase,true)}>Next · {nextLabel}<ChevronRight/></button>}
          <button className="secondary wide" disabled={locked} onClick={()=>choose(attempt.mode,attempt.first,true)}>Practice again</button>
        </div> : <LyricsPanel song={song} info={entry.lyrics} notice={notice} progress={progress}
          current={current} first={first} last={last} time={time} locked={locked} following={playing||recording}
          fix={marks && {marks,original:entry.song.phrases,scored:entry.history.length>0,undo:()=>setMarks(marks.slice(0,-1)),
            nudge:seconds=>{const line=marks.at(-1)?.line ?? 0;addMark({line,time:song.phrases[line].start+seconds})},
            save:saveFix,cancel:()=>{halt();setMarks(undefined)}}}
          startFix={(song.kind==='file'||song.kind==='youtube') && song.phrases.some(p=>p.text) && !locked && !preparing && !pianoOnly ? startFix : undefined}
          select={(i,solo)=>fixing ? mark(i) : choose(solo||mode==='full'?'phrase':mode,i)}/>}
      </aside>
    </div>
  </>
}

createRoot(document.getElementById('root')!).render(<App/>)


