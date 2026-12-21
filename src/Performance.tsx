import { useEffect, useRef, useState } from 'react'
import { AudioLines, Check, Headphones, LoaderCircle, Maximize2, Minimize2, Pause, Piano, Play, RotateCcw,
  SkipBack, SkipForward, Upload, Volume2, VolumeX, X } from 'lucide-react'
import type { BackingTrack, Song } from './types'
import { clock, media } from './lesson'
import { keyLabel } from './PracticeKey'
import { message } from './Dialogs'
import { PerformanceLyrics } from './PerformanceLyrics'
import { makeBacking, performanceAudio, readInstrumental } from './performanceAudio'
import './performancePlayer.css'

/** Run a full-song performance. Only the rendered melody or an instrumental reaches this player. */
export function Performance({song,shift,raw,speed,close,find}:{
  song:Song;shift:number;raw?:Float32Array;speed:number;close:()=>void;find:()=>void
}) {
  const [audio]=useState(()=>new Audio())
  const modal=useRef<HTMLDialogElement>(null)
  const file=useRef<HTMLInputElement>(null)
  const task=useRef<AbortController|undefined>(undefined)
  const lead=useRef<{ctx:AudioContext;frame:number}|undefined>(undefined)
  const [full,setFull]=useState(false)
  const [time,setTime]=useState(0)
  const [playing,setPlaying]=useState(false)
  const [leadIn,setLeadIn]=useState(true)
  const [volume,setVolume]=useState(.8)
  const [rate,setRate]=useState(speed)
  const [loading,setLoading]=useState(true)
  const [backing,setBacking]=useState<BackingTrack>()
  const [band,setBand]=useState(false)
  const [guide,setGuide]=useState(false)
  const [status,setStatus]=useState('')
  const [error,setError]=useState('')
  const [ready,setReady]=useState(false)
  const mapped=song.phrases.some(p=>p.notes.length)
  const sung=song.phrases.some(p=>p.text.trim())
  const track=band ? backing : undefined
  const canSeparate=song.kind==='file' && !!raw
  const duration=song.duration
  const displayed=Math.max(0,time)
  const active=song.phrases.findLastIndex(p=>p.start<=time+.015)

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
  /** Move the instrumental and the word highlight to the same absolute second. */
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
    /** Begin the prepared instrumental when any count-in has finished. */
    function begin() {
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
    let live=true
    /** Keep the fullscreen control aligned with Escape and native window changes. */
    const resize=()=>setFull(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange',resize)
    audio.preservesPitch=true
    audio.onended=()=>{setPlaying(false);setTime(duration)}
    void media<BackingTrack>(song.id+':backing').then(stored=>{
      if (live && stored) {setBacking(stored);setBand(true)}
    }).catch(()=>setError('Could not open the saved backing.')).finally(()=>{if (live) setLoading(false)})
    return ()=>{
      live=false;task.current?.abort();pause()
      audio.onended=null
      document.removeEventListener('fullscreenchange',resize)
      if (document.fullscreenElement) void document.exitFullscreen()
    }
  },[audio,duration,song.id])
  useEffect(()=>{
    pause();setReady(false)
    if (loading || (!track && !mapped)) return
    const controller=new AbortController()
    let url=''
    void performanceAudio(song,shift,track,guide,controller.signal).then(blob=>{
      if (controller.signal.aborted) return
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
  },[audio,song,shift,track,guide,loading,mapped])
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

  /** Prepare an uploaded instrumental or remove vocals locally. Save only completed results for this song. */
  async function prepare(instrumental?:File) {
    pause();setError('')
    const controller=new AbortController()
    task.current=controller
    setStatus(instrumental?'Reading instrumental…':'Removing vocals on this PC…')
    try {
      const result=instrumental ? await readInstrumental(instrumental,duration) :
        await makeBacking(song.id,raw!,controller.signal,p=>setStatus('Removing vocals · '+Math.round(p*100)+'%'))
      controller.signal.throwIfAborted()
      try { await media(song.id+':backing',result) }
      catch {setError('Could not save this backing. It is available until you close Karaoke.')}
      if (!controller.signal.aborted) {setBacking(result);setBand(true);setGuide(false)}
    } catch(e) {
      if (!controller.signal.aborted) setError(message(e))
    } finally {
      if (task.current===controller) {task.current=undefined;setStatus('')}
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
        {sung ? <PerformanceLyrics song={song} time={time}/> :
          <section className="performance-missing"><h2>Sing at your own pace</h2>
            <p>This lesson has no lyrics yet. Add them to follow each line.</p>
            <button className="secondary" onClick={find}>Find lyrics</button></section>}
      </div>
      <footer className="performance-controls">
        <div className="performance-options">
          {status ? <div className="row" role="status"><LoaderCircle className="spin"/>{status}
            <button onClick={()=>task.current?.abort()}>Cancel</button></div> : <>
            {mapped && <button aria-pressed={!track} onClick={()=>{setBand(false);setError('')}}><Piano/>Piano melody</button>}
            {backing && <button aria-pressed={!!track} onClick={()=>{setBand(true);setError('')}}><Headphones/>
              {backing.kind==='separated'?'Backing track':'My instrumental'}</button>}
            {canSeparate && backing?.kind!=='separated' && <button disabled={!idle} onClick={()=>prepare()}><AudioLines/>Remove vocals</button>}
            {track && mapped && <button aria-pressed={guide} onClick={()=>setGuide(!guide)}>{guide?<Check/>:<Piano/>}Add piano</button>}
            {song.kind!=='demo' && <button disabled={!idle} onClick={()=>file.current?.click()}><Upload/>{backing?.kind==='instrumental'?'Change instrumental':'Add instrumental'}</button>}
            <input type="file" hidden ref={file} aria-label="Instrumental file" accept=".mp3,.mp4,.m4a,.wav" onChange={e=>{
              const upload=e.target.files?.[0];e.target.value=''
              if (upload) void prepare(upload)
            }}/>
          </>}
        </div>
        <div className="performance-note">
          {error?<span role="alert">{error}</span>:status?'Local processing. You can stop at any time.':
            !track && !mapped?<span>Add a matching instrumental{canSeparate?' or remove the vocals.':' or map a melody with Gemini.'}
              {!canSeparate && <button onClick={find}>Find lyrics & melody</button>}</span> :
            !ready?'Preparing music…':track?.kind==='separated'?'Vocals reduced locally. You may still hear traces of the singer.':
              track?'Your instrumental plays in the practice key.':
              canSeparate?'Piano plays the melody. Choose Remove vocals to keep the original band.':
              song.kind==='youtube'?'Piano plays the mapped melody without the video.':'Follow the piano and sing freely. Your microphone is off.'}
        </div>
        <div className="row performance-seek"><span>{clock(displayed)}</span>
          <input aria-label="Karaoke position" type="range" value={displayed} min={0} max={duration} step=".01" disabled={!ready||!!status}
            style={{background:'linear-gradient(to right,#ffbe99 '+(100*displayed/duration)+'%,#ffffff38 0)'}}
            onChange={e=>seek(Number(e.target.value))}/>
          <span>{clock(duration)}</span>
        </div>
        <div className="performance-bar">
          <div className="row">
            <button className="icon" aria-label={volume?'Mute music':'Unmute music'} onClick={()=>{audio.volume=volume?0:.8;setVolume(audio.volume)}}>
              {volume?<Volume2/>:<VolumeX/>}</button>
            <input type="range" aria-label="Music volume" value={volume} min={0} max={1} step=".01"
              onChange={e=>{audio.volume=Number(e.target.value);setVolume(audio.volume)}}/>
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
