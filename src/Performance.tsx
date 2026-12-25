import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { AudioLines, Check, Headphones, LoaderCircle, Maximize2, Minimize2, MicOff, MicVocal, Pause, Piano, Play, RotateCcw,
  SkipBack, SkipForward, Upload, Volume2, VolumeX, X } from 'lucide-react'
import type { BackingTrack, Song } from './types'
import { mediaAccept } from './formats'
import { clock, media } from './lesson'
import { keyLabel } from './PracticeKey'
import { message } from './Dialogs'
import { expectedPhraseSpan } from './Karaoke'
import { PerformanceLyrics } from './PerformanceLyrics'
import { PerformanceRhythm } from './PerformanceRhythm'
import { cancelBacking, ensureBacking, getSeparationSnapshot, performanceAudio, readInstrumental, subscribeSeparation } from './performanceAudio'
import type { KaraokeSource } from './performanceAudio'
import './performancePlayer.css'

interface StemMixer {
  ctx: AudioContext
  bL: GainNode; bR: GainNode; oL: GainNode; oR: GainNode
}

/** Run a full-song performance with original audio, separated backing with vocal volume mixing, custom instrumentals, or piano melody. */
export function Performance({song,shift,raw,speed,close,find,onVocalGuide}:{
  song:Song;shift:number;raw?:Float32Array;speed:number;close:()=>void;find:()=>void;onVocalGuide?:(vocalPcm:Float32Array,coveredSec?:number)=>Promise<void>|void
}) {
  const [audio]=useState(()=>new Audio())
  const modal=useRef<HTMLDialogElement>(null)
  const file=useRef<HTMLInputElement>(null)
  const task=useRef<AbortController|undefined>(undefined)
  const lead=useRef<{ctx:AudioContext;frame:number}|undefined>(undefined)
  const mixer=useRef<StemMixer|undefined>(undefined)
  const lastVocal=useRef(.35)
  const [full,setFull]=useState(false)
  const [time,setTime]=useState(0)
  const [playing,setPlaying]=useState(false)
  const [leadIn,setLeadIn]=useState(true)
  const [volume,setVolume]=useState(.8)
  const [vocalVolume,setVocalVolume]=useState(()=>song.kind==='file'?1:0)
  const [stemMix,setStemMix]=useState(false)
  const [rate,setRate]=useState(speed)
  const [loading,setLoading]=useState(true)
  const [backing,setBacking]=useState<BackingTrack>()
  const [source,setSource]=useState<KaraokeSource>(()=>(song.kind==='demo' || song.kind==='score')?'piano':song.kind==='file'?'original':'instrumental')
  const [guide,setGuide]=useState(false)
  const [status,setStatus]=useState('')
  const [error,setError]=useState('')
  const [ready,setReady]=useState(false)
  const [analyser,setAnalyser]=useState<AnalyserNode>()
  const [renderSong,setRenderSong]=useState(song)
  const sep=useSyncExternalStore(subscribeSeparation,getSeparationSnapshot)
  const bgProgress=sep.activeId===song.id ? sep.progress : sep.queuedIds.includes(song.id) ? 0 : undefined
  const playingRef=useRef(playing); playingRef.current=playing
  const sourceRef=useRef(source); sourceRef.current=source
  const pickedSource=useRef(false)
  const songRef=useRef(song); songRef.current=song
  const renderSongRef=useRef(renderSong); renderSongRef.current=renderSong
  const rawRef=useRef(raw); rawRef.current=raw
  const onVocalGuideRef=useRef(onVocalGuide); onVocalGuideRef.current=onVocalGuide
  useEffect(()=>{if (!playing || song.id!==renderSong.id) setRenderSong(song)},[song,playing,renderSong.id])
  const allowPiano=song.kind!=='file' || Boolean(song.score)
  const mapped=song.phrases.some(p=>p.notes.length)
  const sung=song.phrases.some(p=>p.text.trim())
  const canSeparate=song.kind==='file' && !!raw
  const duration=song.duration
  const displayed=Math.max(0,time)
  const rawActive=song.phrases.findLastIndex(p=>p.start<=time+.015)
  const activePhrase=rawActive>=0 ? song.phrases[rawActive] : undefined
  const activeSingEnd=activePhrase ? (activePhrase.singEnd ?? activePhrase.words?.at(-1)?.end ?? activePhrase.cues?.at(-1)?.end ??
    (activePhrase.end-activePhrase.start>=10 && activePhrase.text.trim() ? activePhrase.start+expectedPhraseSpan(activePhrase.text,song.bpm).expected : undefined)) : undefined
  const inSoloJump=Boolean(activePhrase && song.phrases[rawActive+1] && activeSingEnd!==undefined && activePhrase.end-activeSingEnd>=6 && time>=activeSingEnd+.45)
  const active=inSoloJump ? rawActive+1 : rawActive
  const hasPlayable=source==='piano' ? mapped : source==='original' ? canSeparate : !!backing
  const shownVocal=source==='separated' ? vocalVolume : source==='original' ? 1 : 0

  /** Stop the optional count-in or current performance at the displayed position. */
  function pause() {
    if (lead.current) {
      cancelAnimationFrame(lead.current.frame)
      void lead.current.ctx.close()
      lead.current=undefined
      setTime(0)
    }
    audio.pause()
    setPlaying(false)
  }
  /** Move the audio and the word highlight to the same absolute second. */
  function seek(t:number) {
    if (lead.current) pause()
    const position=Math.max(0,Math.min(duration,t))
    setTime(position)
    if (ready) audio.currentTime=position
  }
  /** Jump to a neighboring lyric. Rewind the current one if already well into it. */
  function jump(direction:number) {
    const restart=direction<0 && active>=0 && time-song.phrases[active].start>1.2
    const line=restart?active:active+direction
    seek(song.phrases[line]?.start??(direction<0?0:duration))
  }
  /** Begin playback from the cursor or pause. Count four beats before an immediate vocal entrance. */
  function toggle() {
    if (playing) {pause();return}
    if (!ready || status) return
    const start=time>=duration-.02 ? 0 : displayed
    setError('');setPlaying(true)
    audio.currentTime=start
    audio.playbackRate=rate
    audio.volume=volume
    /** Resume the Web Audio stem mixer and start the prepared audio when any count-in finishes. */
    function begin() {
      void mixer.current?.ctx.resume()
      void audio.play().catch(e=>{
        if (e.name!=='AbortError') {setPlaying(false);setError('Playback could not start. Check the audio output.')}
      })
    }
    const beat=60/song.bpm
    if (!leadIn || start>.01 || song.phrases[0].start>=beat*4) {begin();return}
    const ctx=new AudioContext()
    const zero=ctx.currentTime+.02
    for(let i=0;i<4;i++) {
      const at=zero+i*beat/rate
      const tone=ctx.createOscillator(), gain=ctx.createGain()
      tone.frequency.value=i?660:880
      gain.gain.setValueAtTime(.09*volume,at)
      gain.gain.exponentialRampToValueAtTime(.0001,at+.07)
      tone.connect(gain).connect(ctx.destination)
      tone.start(at);tone.stop(at+.08)
    }
    /** Use the audio clock so the visual beats and the musical entry agree even at slower speeds. */
    function count() {
      if (!lead.current) return
      const remaining=(ctx.currentTime-zero)*rate-4*beat
      if (remaining<0) {
        setTime(Math.max(-4*beat,remaining))
        lead.current.frame=requestAnimationFrame(count)
      } else {
        lead.current=undefined;void ctx.close();setTime(0);begin()
      }
    }
    lead.current={ctx,frame:requestAnimationFrame(count)}
  }
  useEffect(()=>{
    modal.current?.showModal()
    const ctx=new AudioContext()
    const src=ctx.createMediaElementSource(audio)
    src.channelCount=4
    src.channelCountMode='explicit'
    src.channelInterpretation='discrete'
    const split=ctx.createChannelSplitter(4), merge=ctx.createChannelMerger(2)
    const meter=ctx.createAnalyser()
    meter.fftSize=1024
    meter.smoothingTimeConstant=0
    const bL=ctx.createGain(), bR=ctx.createGain(), oL=ctx.createGain(), oR=ctx.createGain()
    src.connect(split)
    split.connect(bL,0); bL.connect(merge,0,0)
    split.connect(bR,1); bR.connect(merge,0,1)
    split.connect(oL,2); oL.connect(merge,0,0)
    split.connect(oR,3); oR.connect(merge,0,1)
    merge.connect(meter)
    merge.connect(ctx.destination)
    oL.gain.value=0; oR.gain.value=0
    mixer.current={ctx,bL,bR,oL,oR}
    setAnalyser(meter)
    /** Keep the fullscreen control aligned with Escape and native window changes. */
    const resize=()=>setFull(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange',resize)
    audio.preservesPitch=true
    return ()=>{
      task.current?.abort();pause()
      mixer.current=undefined
      setAnalyser(undefined)
      void ctx.close()
      document.removeEventListener('fullscreenchange',resize)
      if (document.fullscreenElement) void document.exitFullscreen()
    }
  },[audio])
  useEffect(()=>{
    audio.onended=()=>{setPlaying(false);setTime(duration)}
    return ()=>{audio.onended=null}
  },[audio,duration])
  useEffect(()=>{
    let live=true
    void media<BackingTrack>(song.id+':backing').then(stored=>{
      if (!live) return
      if (stored) {setBacking(stored);setSource(stored.kind);setVocalVolume(0)}
      else if (songRef.current.kind==='file' && rawRef.current) {
        void ensureBacking(song.id,rawRef.current,{prioritize:true,onVocalPcm:onVocalGuideRef.current}).then(result=>{
          if (!live || !result) return
          setBacking(prev=>prev ?? result)
          if (!playingRef.current && !pickedSource.current && sourceRef.current==='original') {
            setSource(result.kind);setVocalVolume(0)
          }
        })
      }
    }).catch(()=>setError('Could not open the saved backing.')).finally(()=>{if (live) setLoading(false)})
    return ()=>{live=false}
  },[song.id])
  useEffect(()=>{
    const m=mixer.current
    if (!m) return
    const b=stemMix ? 1-vocalVolume : 1
    const o=stemMix ? vocalVolume : 0
    if (m.ctx.state==='running') {
      const now=m.ctx.currentTime
      m.bL.gain.setTargetAtTime(b,now,.012); m.bR.gain.setTargetAtTime(b,now,.012)
      m.oL.gain.setTargetAtTime(o,now,.012); m.oR.gain.setTargetAtTime(o,now,.012)
    } else {
      m.bL.gain.value=b; m.bR.gain.value=b
      m.oL.gain.value=o; m.oR.gain.value=o
    }
  },[stemMix,vocalVolume])
  const activeBacking=source==='original' || source==='piano' ? undefined : backing
  const audioSong=source==='piano' || guide ? renderSong : song.id
  useEffect(()=>{
    pause();setReady(false);setStemMix(false)
    if (loading || !hasPlayable) return
    const controller=new AbortController()
    let url=''
    void performanceAudio(renderSongRef.current,shift,source,activeBacking,raw,guide,controller.signal).then(({blob,stemMix:isFour})=>{
      if (controller.signal.aborted) return
      setStemMix(isFour)
      url=URL.createObjectURL(blob)
      audio.onloadedmetadata=()=>{
        if (controller.signal.aborted) return
        audio.currentTime=Math.max(0,time)
        setReady(true)
      }
      audio.onerror=()=>setError('Cannot open this instrumental. Try another file.')
      audio.src=url
    }).catch(e=>{if (!controller.signal.aborted) setError(message(e))})
    return ()=>{
      controller.abort()
      audio.pause();audio.onerror=null;audio.onloadedmetadata=null
      audio.removeAttribute('src');audio.load()
      if (url) URL.revokeObjectURL(url)
    }
  },[audio,audioSong,shift,source,activeBacking,raw,guide,loading,hasPlayable])
  useEffect(()=>{
    if (!playing) return
    let frame=0
    /** Follow the real playback clock, including stalls, pauses and tempo changes. */
    function tick() {
      if (!lead.current && !audio.paused) setTime(Math.min(duration,audio.currentTime))
      frame=requestAnimationFrame(tick)
    }
    frame=requestAnimationFrame(tick)
    return ()=>cancelAnimationFrame(frame)
  },[playing,audio,duration])

  /** Prepare an uploaded instrumental or separate vocals locally. Save only completed results for this song. */
  async function prepare(instrumental?:File, targetVocal=0) {
    pause();setError('')
    const controller=new AbortController()
    task.current=controller
    setStatus(instrumental?'Reading instrumental…':'separating')
    try {
      if (instrumental) {
        cancelBacking(song.id)
        const result=await readInstrumental(instrumental,duration)
        controller.signal.throwIfAborted()
        try { await media(song.id+':backing',result) }
        catch {setError('Could not save this backing. It is available until you close Karaoke.')}
        if (!controller.signal.aborted) {setBacking(result);setSource('instrumental')}
      } else {
        const result=await ensureBacking(song.id,raw!,{
          force:true,
          prioritize:true,
          onVocalPcm:onVocalGuideRef.current
        })
        controller.signal.throwIfAborted()
        if (result) {
          if (targetVocal>0) lastVocal.current=targetVocal
          setBacking(result);setSource('separated');setVocalVolume(targetVocal)
        }
      }
    } catch(e) {
      if (!controller.signal.aborted) setError(message(e))
    } finally {
      if (task.current===controller) {task.current=undefined;setStatus('')}
    }
  }
  /** Adjust vocal volume in real time on separated stems, or trigger separation if not yet separated. */
  function changeVocal(next:number) {
    const clamped=Math.max(0,Math.min(1,next))
    if (clamped>0) lastVocal.current=clamped
    if (backing?.kind==='separated') {
      if (source!=='separated') setSource('separated')
      setVocalVolume(clamped)
      setError('')
    } else if (clamped>=.99) {
      setSource('original');setVocalVolume(1);setError('')
    } else if (idle && canSeparate) {
      void prepare(undefined,clamped)
    }
  }
  /** Toggle immersive display for this performance and restore the normal window on exit. */
  async function fullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else await document.documentElement.requestFullscreen()
    } catch {setError('Full screen is unavailable. You can still maximize the window.')}
  }
  const idle=!status&&!loading
  const statusText=status==='separating'
    ? (bgProgress!==undefined && bgProgress>0 ? 'Separating vocals · '+Math.round(bgProgress*100)+'%' : 'Separating vocals on this PC…')
    : status
  return <dialog className="performance" ref={modal} aria-label="Karaoke" onCancel={e=>{e.preventDefault();close()}}
    onKeyDown={e=>{
      if (e.target instanceof HTMLSelectElement || e.target instanceof HTMLInputElement) return
      if (e.code==='Space' && !e.repeat) {e.preventDefault();toggle()}
      if (e.code==='ArrowLeft') {e.preventDefault();seek(displayed-5)}
      if (e.code==='ArrowRight') {e.preventDefault();seek(displayed+5)}
    }}>
    <div className="performance-shell">
      <header className="performance-top row spread">
        <div className="row performance-name"><img src="./mark.svg" width="37" alt=""/>
          <div><h2>{song.title}</h2><span>{song.artist||'Local recording'} · {keyLabel(shift)} · {rate}×</span></div>
        </div>
        <div className="row">
          <span className="performance-tag"><AudioLines/>Karaoke</span>
          <button className="icon" aria-label={full?'Exit full screen':'Full screen'} title="Full screen" onClick={fullscreen}>
            {full?<Minimize2/>:<Maximize2/>}</button>
          <button className="icon" aria-label="Exit karaoke" title="Back to practice" onClick={close}><X/></button>
        </div>
      </header>
      <div className="performance-center">
        {sung ? <PerformanceLyrics song={song} time={time} analyser={analyser} playing={playing} volume={volume}/> :
          <section className="performance-missing">
            <PerformanceRhythm analyser={analyser} playing={playing} volume={volume} time={time} bpm={song.bpm} groove={playing}/>
            <h2>Sing at your own pace</h2>
            <p>This lesson has no lyrics yet. Add them to follow each line.</p>
            <button className="secondary" onClick={find}>Find lyrics</button></section>}
      </div>
      <footer className="performance-controls">
        <div className="performance-options">
          {status ? <div className="row" role="status"><LoaderCircle className="spin"/>{statusText}
            <button onClick={()=>{if (status==='separating') cancelBacking(song.id); task.current?.abort()}}>Cancel</button></div> : <>
            {allowPiano && mapped && <button aria-pressed={source==='piano'} onClick={()=>{pickedSource.current=true;setSource('piano');setError('')}}><Piano/>Piano melody</button>}
            {canSeparate && backing?.kind!=='separated' && <button aria-pressed={source==='original'} onClick={()=>{pickedSource.current=true;setSource('original');setVocalVolume(1);setError('')}}><Headphones/>Original track</button>}
            {backing && <button aria-pressed={source===backing.kind} onClick={()=>{pickedSource.current=true;setSource(backing.kind);setError('')}}><Headphones/>
              {backing.kind==='separated'?'Backing track':'My instrumental'}</button>}
            {allowPiano && source!=='piano' && mapped && hasPlayable && <button aria-pressed={guide} onClick={()=>setGuide(!guide)}><Piano/>Add piano</button>}
            {canSeparate && backing?.kind!=='separated' && (bgProgress!==undefined
              ? <span className="performance-prep" role="status"><LoaderCircle className="spin"/>Preparing backing · {Math.round(bgProgress*100)}%</span>
              : <button disabled={!idle} onClick={()=>void prepare(undefined,0)}><AudioLines/>Remove vocals</button>)}
            {song.kind!=='demo' && song.kind!=='score' && <button disabled={!idle} onClick={()=>file.current?.click()}><Upload/>{backing?.kind==='instrumental'?'Change instrumental':'Add instrumental'}</button>}
            <input type="file" hidden ref={file} aria-label="Instrumental file" accept={mediaAccept} onChange={e=>{
              const upload=e.target.files?.[0];e.target.value=''
              if (upload) void prepare(upload)
            }}/>
          </>}
        </div>
        <div className="performance-note">
          {error?<span role="alert">{error}</span>:status?'Local processing. You can stop at any time.':
            !hasPlayable?<span>Add a matching instrumental{canSeparate?' or remove the vocals.':' to sing Karaoke in your practice key.'}</span> :
            !ready?'Preparing music…':
            source==='separated' ? ((vocalVolume===0 ? 'Vocals muted locally. Raise Vocal volume anytime to blend in the singer.' :
              vocalVolume>=.99 ? 'Playing full original vocals with the backing band.' :
              'Guide vocals at '+Math.round(vocalVolume*100)+'% with full backing band.')+(guide?' Piano melody added.':'')) :
            source==='original' ? ((bgProgress!==undefined
              ? 'Playing the original recording in your practice key. Preparing your backing track in the background.'
              : 'Playing the original recording in your practice key. Lower Vocal volume or click Remove vocals to dial back the singer.')+(guide?' Piano melody added.':'')) :
            source==='instrumental' ? ('Your instrumental plays in the practice key.'+(guide?' Piano melody added.':'')) :
            'Follow the piano and sing freely. Your microphone is off.'}
        </div>
        <div className="row performance-seek"><span>{clock(displayed)}</span>
          <input aria-label="Karaoke position" type="range" value={displayed} min={0} max={duration} step=".01" disabled={!ready||!!status}
            style={{background:'linear-gradient(to right,#ffbe99 '+(100*displayed/duration)+'%,#ffffff38 0)'}}
            onChange={e=>seek(Number(e.target.value))}/>
          <span>{clock(duration)}</span>
        </div>
        <div className="performance-bar">
          <div className="row performance-volumes">
            <div className="row">
              <button className="icon" aria-label={volume?'Mute music':'Unmute music'} title="Music volume" onClick={()=>{audio.volume=volume?0:.8;setVolume(audio.volume)}}>
                {volume?<Volume2/>:<VolumeX/>}</button>
              <input type="range" aria-label="Music volume" value={volume} min={0} max={1} step=".01"
                onChange={e=>{audio.volume=Number(e.target.value);setVolume(audio.volume)}}/>
            </div>
            {canSeparate && <div className="row performance-vocal" title="Adjust original singer volume (0% = karaoke backing, 100% = original song)">
              <button className="icon" disabled={!idle} aria-label={shownVocal>0?'Mute vocals':'Blend vocals'}
                onClick={()=>changeVocal(shownVocal>0?0:lastVocal.current||.35)}>
                {shownVocal>0?<MicVocal/>:<MicOff/>}</button>
              <input type="range" aria-label="Vocal volume" disabled={!idle} value={shownVocal} min={0} max={1} step=".01"
                onChange={e=>changeVocal(Number(e.target.value))}/>
              <span className="performance-vocal-pct">{Math.round(shownVocal*100)}%</span>
            </div>}
          </div>
          <div className="row performance-transport">
            <button className="icon" disabled={!ready||!!status} title="Previous line" aria-label="Previous lyric" onClick={()=>jump(-1)}><SkipBack/></button>
            <button className="performance-play" aria-label={playing?'Pause karaoke':displayed>=duration-.02?'Sing again':'Play karaoke'}
              disabled={!ready||!!status} title={playing?'Pause':'Play'} onClick={toggle}>
              {playing?<Pause fill="currentColor"/>:displayed>=duration-.02?<RotateCcw/>:<Play fill="currentColor"/>}</button>
            <button className="icon" disabled={!ready||!!status||active>=song.phrases.length-1} title="Next line" aria-label="Next lyric" onClick={()=>jump(1)}><SkipForward/></button>
          </div>
          <div className="row performance-speed">
            <button aria-pressed={leadIn} disabled={playing} title="Four beats before a song that starts immediately" onClick={()=>setLeadIn(!leadIn)}>
              {leadIn && <Check/>}Count-in</button>
            <select value={rate} aria-label="Karaoke speed" disabled={time<0} onChange={e=>{audio.playbackRate=Number(e.target.value);setRate(audio.playbackRate)}}>
              {[.5,.75,1,1.25].map(v=><option value={v} key={v}>{v}×</option>)}
            </select>
          </div>
        </div>
      </footer>
    </div>
  </dialog>
}
