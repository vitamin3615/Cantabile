import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { FileAudio, Link, LoaderCircle, Upload, X } from 'lucide-react'
import { align, asLrc, clock, media, sampleRate, wav, youtubeId } from './lesson'
import type { Entry } from './lesson'
import type { Lesson, LyricHit, LyricInfo, Song, Stereo } from './types'
import { inferSong } from './lyricMatch'
import { fileInfo, lookup } from './songInfo'
import { autoOffset, correctedGuide, fromHit, isTimed, mapLines, readLrc, timing, verifiedAutoOffset, withGuide } from './lyrics'
import type { Settings } from './bridge'
import { Video } from './Video'
import { decode, listen, scan } from './audio'
import { midiToName } from './analysis'
import { pianoCue } from './demo'

/** Remove the Electron IPC wrapper from errors shown in a lesson. */
export function message(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method .*?: Error: /,'')
}

/** Show a titled native dialog with its content and dismiss callback. */
export function Modal({title,close,children}: {title:string; close:()=>void; children:ReactNode}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { ref.current?.showModal() }, [])
  return <dialog ref={ref} onCancel={e=>{e.preventDefault();close()}} aria-label={title}>
    <div className="row spread"><h2>{title}</h2><button className="icon" onClick={close} aria-label="Close"><X/></button></div>
    {children}
  </dialog>
}

/** Configure consent and credentials, returning only the display metadata on save. */
export function Preferences({config,save}: {config:Settings; save:(s:Settings)=>void}) {
  const [key,setKey] = useState('')
  const [on,setOn] = useState(config.enabled)
  const [error,setError] = useState('')
  /** Commit these settings or explicitly forget the saved API key. */
  async function update(forget=false) {
    try { save(await window.studio.configure(forget ? false : on, forget ? '' : key || undefined)) }
    catch(e) { setError(message(e)) }
  }
  return <div className="form">
    <label className="row spread">Use Gemini as my singing coach<input type="checkbox" role="switch" checked={on} onChange={e=>setOn(e.target.checked)}/></label>
    <p>When enabled, Gemini receives your takes, reference audio or public YouTube link, lyrics, practice key, recent results and voice profile measurements. Setup recordings stay on this device. Google API charges may apply.</p>
    <div className="field">Gemini API key
      <input aria-label="Gemini API key" type="password" autoComplete="off" value={key} onChange={e=>setKey(e.target.value)}
        placeholder={config.source==='environment'?'Using your environment key':config.source==='saved'?'Saved on this computer':'Paste key from Google AI Studio'}/>
      <small>{config.model} · Windows encrypts saved keys.</small>
    </div>
    <p>Without Gemini, local audio analysis and coaching still work. Imported audio and practice history stay on this device. Microphone takes last until you switch exercises or close the app.</p>
    {error && <p className="error">{error}</p>}
    <div className="row end">{config.source==='saved' && <button onClick={()=>update(true)}>Forget key</button>}<button className="primary" onClick={()=>update()}>Save settings</button></div>
  </div>
}

/** Let the learner correct the suggested title and artist before any online lookup. */
export function SongFields({title,artist,setTitle,setArtist}:{
  title:string; artist:string; setTitle:(title:string)=>void; setArtist:(artist:string)=>void
}) {
  return <div className="song-fields">
    <label className="field">Song title<input maxLength={240} value={title} onChange={e=>setTitle(e.target.value)}/></label>
    <label className="field">Artist<input maxLength={240} value={artist} placeholder="Optional" onChange={e=>setArtist(e.target.value)}/></label>
  </div>
}

/** Import a recording or public video, keeping manually supplied and embedded lyrics ahead of lookup. */
export function ImportSong({config,add}: {
  config:Settings; add:(entry:Entry,pcm?:Float32Array,notice?:string,choose?:boolean,stereo?:Stereo)=>void
}) {
  const [local,setLocal] = useState(true)
  const [file,setFile] = useState<File>()
  const [link,setLink] = useState('')
  const [info,setInfo] = useState({duration:0,title:'',artist:''})
  const [tags,setTags] = useState<Awaited<ReturnType<typeof fileInfo>>>()
  const [manualDuration,setDuration] = useState<number>()
  const [versions,setVersions] = useState<LyricHit[]>([])
  const [version,setVersion] = useState<LyricHit>()
  const [blocked,setBlocked] = useState(false)
  const [titleEdit,setTitle] = useState<string>()
  const [artistEdit,setArtist] = useState<string>()
  const [lyrics,setLyrics] = useState('')
  const [auto,setAuto] = useState(localStorage.getItem('findLyrics')!=='off')
  const [ai,setAI] = useState(config.enabled)
  const [busy,setBusy] = useState('')
  const [error,setError] = useState('')
  const id = youtubeId(link)
  const active = useRef(true)
  const reading=local && file && !tags
  const suggested=local ? tags ?? inferSong(file?.name??'') : inferSong(info.title,info.artist)
  const title=titleEdit??suggested.title
  const artist=artistEdit??suggested.artist
  const supplied=lyrics.trim() || (local && tags?.lyrics) || ''
  useEffect(()=>()=>{active.current=false},[])
  useEffect(()=>{
    if (!file) return
    let ignore=false
    void fileInfo(file).then(data=>{if (!ignore) setTags(data)})
    return ()=>{ignore=true}
  },[file])
  useEffect(()=>{
    if(!id || local || info.title) return
    let ignore=false
    // The iframe may be unavailable or require interaction before returning its video data.
    const timer=setTimeout(()=>void window.studio.videoDetails(id).then(data=>{
      if (!ignore) setInfo(prev=>prev.title?prev:{...prev,...data})
    }).catch(()=>{}),1200)
    return ()=>{ignore=true;clearTimeout(timer)}
  },[local,id,!!info.title])
  /** Reset metadata overrides when switching media. */
  function reset() {
    setTitle(undefined);setArtist(undefined);setError('');setBlocked(false);setVersions([]);setVersion(undefined)
  }
  /** Start local tag reading for the new file, discarding the previous file's metadata. */
  function select(next?:File) {
    if (next===file || busy) return
    reset();setTags(undefined);setFile(next)
  }
  /** Make one lesson, consulting the catalog only on explicit import with lookup enabled. */
  async function prepare() {
    setBusy('Reading reference…')
    setError('')
    try {
      const audio = local && file ? await decode(file) : undefined
      const pcm = audio?.pcm
      if (!active.current) return
      let match=(!local && auto && !supplied && !ai) ? version : undefined
      let duration = pcm ? pcm.length / sampleRate : match?.duration??manualDuration??info.duration
      if (!Number.isFinite(duration) || duration<0 || duration>86400) throw new Error('Enter the length in seconds, up to 24 hours.')
      const name=title.trim() || (local ? 'Untitled' : 'YouTube study')
      let notice='', choose=false
      if (auto && !match && !supplied && title.trim() && (duration || !ai)) {
        setBusy('Finding timed lyrics…')
        try {
          const {matches,automatic}=await lookup({title:title.trim(),artist:artist.trim(),duration})
          if (!active.current) return
          if (!duration && matches.some(hit=>hit.duration>0)) {
            setVersions(matches.filter(hit=>hit.duration>0))
            setBusy('')
            return
          }
          match=matches.find(h=>h.id===automatic)
          choose=matches.length>0 && !match
          if (!match) notice=choose?'Choose a recording to match the lyrics.':'No match found. Check the title and artist or paste lyrics.'
        } catch (e) { notice=message(e)+' Use Find lyrics to retry.' }
        if (!active.current) return
      }
      if (!duration && !ai) throw new Error((notice?notice+' ':'')+'Play the preview or enter the duration in seconds.')
      setBusy(ai ? 'Gemini is mapping the vocal line…' : 'Finding phrases and guide notes…')
      let lesson:Lesson|undefined, mappedByAI=false
      if (ai) {
        try {
          lesson = await window.studio.prepare({title:name, duration, lyrics:supplied||match?.lyrics,
            ...(pcm ? {audio:wav(pcm)} : {videoId:id})})
          duration = duration || lesson.duration!
          mappedByAI=true
        } catch(e) {
          if (!duration) throw e
          notice='Using local practice. '+message(e).slice(0,180)
          setBusy('Preparing local practice…')
        }
        if (!active.current) return
      }
      if (!lesson && pcm) lesson = await scan<Lesson>(pcm,name)
      if (!lesson) {
        lesson = {title:name,artist:'',bpm:90,phrases:Array.from({length:Math.ceil(duration/7)},(_,i)=>({
          start:i*7,end:Math.min(duration,(i+1)*7),text:'',notes:[]
        }))}
      }
      if (!active.current) return
      const song: Song = {...lesson,title:titleEdit?.trim() || (mappedByAI && !artist && !match ? lesson.title : name),
        artist:artist.trim()||lesson.artist||'',id:crypto.randomUUID(),duration,kind:pcm?'file':'youtube',videoId:pcm?undefined:id}
      let source:LyricInfo|undefined
      if (supplied) {
        try {
          song.phrases=align(song,supplied)
          source={source:lyrics.trim()?'Manual':'Embedded',timing:timing(song.phrases,isTimed(supplied))}
        } catch(e) {
          if (lyrics.trim()) throw e
          if (!mappedByAI && tags?.plain) {
            song.phrases=align(song,tags.plain)
            source={source:'Embedded',timing:'estimated'}
          }
          notice='Embedded timestamps could not be used. Check the estimated timing.'
        }
      } else if (match) {
        try {
          let shift=0
          if (pcm && match.timing==='line' && isTimed(match.lyrics)) {
            try { shift=verifiedAutoOffset(pcm,readLrc(match.lyrics,song.duration)) } catch {}
          }
          try { song.phrases=fromHit(song,match,shift) }
          catch { song.phrases=fromHit(song,match,0) }
          source={source:'LRCLIB',timing:timing(song.phrases,match.timing!=='plain')}
        } catch { notice='The matched timing does not fit this recording. Try another version.';choose=true }
      }
      if (!source && mappedByAI && song.phrases.some(p=>p.text)) {
        source={source:'Gemini',timing:'estimated'}
        notice='';choose=false
      }
      if (!song.phrases.length) throw new Error('No phrases detected. Try a clearer vocal recording.')
      if (audio) {
        await media(song.id,audio.pcm)
        try { await media(song.id+':stereo',audio.stereo) }
        catch { notice='Only mono audio could be saved. Karaoke can still use this copy.' }
      }
      const mapped=withGuide({...song,phrases:lesson.phrases},song.phrases)
      if (active.current) add({song:mapped,lyrics:source,history:[],method:mappedByAI?'gemini':pcm?'estimated':'manual'}, pcm, notice, choose, audio?.channels)
    } catch(e) {
      setError(message(e)+(ai?' You can turn off Gemini below and retry.':''))
      setBusy('')
    }
  }
  return <div className="form import-form">
    <fieldset disabled={!!busy}>
      <div className="segments wide">
        <button aria-pressed={local} onClick={()=>{setLocal(true);reset()}}><FileAudio/> Audio or video</button>
        <button aria-pressed={!local} onClick={()=>{setLocal(false);reset()}}><Link/> YouTube</button>
      </div>
      {local ? <label className="drop" onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();select(e.dataTransfer.files[0])}}>
        <Upload size={24}/><b>{file?.name || 'Choose a file or drop it here'}</b>
        <small>{reading?'Reading song tags…':'MP3, MP4, M4A or WAV'}</small>
        <input type="file" aria-label="Choose song" accept=".mp3,.mp4,.wav,.m4a" onChange={e=>select(e.target.files?.[0])}/>
      </label> : <>
        <input type="url" aria-label="YouTube URL" placeholder="Paste a public YouTube link" value={link}
          onChange={e=>{setLink(e.target.value);setInfo({duration:0,title:'',artist:''});setDuration(undefined);reset()}}/>
        {link && !id && <p className="error">Enter a valid YouTube video link.</p>}
        {id && <>
          {!blocked && <Video key={id} id={id} onState={s=>{
            if(s.error) setBlocked(true)
            else if(s.duration && (s.duration!==info.duration || (s.title && s.title!==info.title) || (s.author && s.author!==info.artist)))
              setInfo({duration:s.duration,title:s.title||info.title,artist:s.author||info.artist})
          }}/>}
          {blocked && <p className="error">Preview unavailable. {ai?'Gemini can try mapping the link.':auto && !supplied?
            'Create the lesson to look for a matching recording. You can still practice using timed lyrics.':'Enter the length or import a local recording.'}</p>}
          <label className="row spread">Duration in seconds<input type="number" min="1" max="86400" value={(version?.duration??manualDuration??info.duration)||''}
            placeholder={ai||auto?'Automatic':'Play preview'} onChange={e=>{setDuration(Number(e.target.value));setVersion(undefined)}}/></label>
        </>}
      </>}
      {(local?file:id) && <SongFields title={title} artist={artist}
        setTitle={s=>{setTitle(s);setVersion(undefined);setVersions([])}} setArtist={s=>{setArtist(s);setVersion(undefined);setVersions([])}}/>}
      {!!versions.length && !local && !ai && auto && !supplied && <label className="field">Choose a recording
        <select aria-label="Recording version" value={version?.id??''} onChange={e=>setVersion(versions.find(v=>String(v.id)===e.target.value))}>
          <option value="">Choose the version you want to sing</option>
          {versions.map(hit=><option value={hit.id} key={hit.id}>{clock(hit.duration)} · {hit.trackName} · {hit.artistName} · {hit.albumName} · {hit.timing==='plain'?'Plain text':hit.timing==='word'?'Word sync':'Line sync'}</option>)}
        </select>
        <small>YouTube did not report a duration. This lesson will use the selected recording’s length.</small>
      </label>}
      <div className="field">
        <label className="row spread">Find timed lyrics automatically<input type="checkbox" role="switch"
          checked={auto} onChange={e=>{setAuto(e.target.checked);localStorage.setItem('findLyrics',e.target.checked?'on':'off')}}/></label>
        <small>{supplied ? lyrics.trim()?'Pasted lyrics take priority. Online lookup skipped.':'Using lyrics stored in the file. Online lookup skipped.' :
          auto?'Sends only title and artist to LRCLIB when you create this lesson.':'Online lookup is off. Embedded and pasted lyrics still work.'}</small>
      </div>
      <label className="field">Lyrics · optional
        <textarea rows={2} value={lyrics} onChange={e=>setLyrics(e.target.value)} placeholder="Paste lyrics or [00:00.00] timed lines to use your own"/>
      </label>
      <div className="field">
        <label className="row spread">Map vocals and lyrics with Gemini<input type="checkbox" role="switch" disabled={!config.enabled} checked={ai} onChange={e=>setAI(e.target.checked)}/></label>
        <small>{ai?'Sends this reference and lyrics to Google for melody and timing estimates.':
          local?'Local pitch detection works best with a clear solo voice.':'Use the video and timed lyrics. Enable Gemini in Settings to estimate melody and score pitch.'}</small>
      </div>
    </fieldset>
    {error && <p role="alert" className="error">{error}</p>}
    <button className="primary wide" disabled={!!busy || !!reading || (local ? !file : !id)} onClick={prepare}>{busy && <LoaderCircle className="spin"/>}{busy || 'Create lesson'}</button>
  </div>
}

/** Edit the song tempo and time-coded lyric lines, preserving the original recorded reference. */
export function EditLyrics({song,pcm,save}: {song:Song; pcm?:Float32Array; save:(s:Song,edited?:LyricInfo)=>void}) {
  const [text,setText] = useState(asLrc(song))
  const [error,setError] = useState('')
  const [bpm,setBpm] = useState(song.bpm)
  const [offset,setOffset] = useState(0)
  const [line,setLine] = useState(0)
  const [phrases,setPhrases] = useState(song.phrases)
  const [playing,setPlaying] = useState(false)
  const stop = useRef<(()=>void) | undefined>(undefined)
  useEffect(()=>()=>stop.current?.(),[])
  const phrase = phrases[line]
  /** Audition the edited notes in isolation before saving any changes. */
  function preview() {
    if (playing) {stop.current?.();setPlaying(false);return}
    const duration=phrase.end-phrase.start
    const notes=phrase.notes.map(n=>({...n,start:n.start-phrase.start,end:n.end-phrase.start}))
    const pcm=pianoCue(notes,duration)
    setPlaying(true)
    stop.current=listen(pcm,0,duration,1,()=>{},()=>setPlaying(false))
  }
  /** Apply edits after validating tempo and timing. */
  function submit() {
    try {
      if (bpm<30 || bpm>240) throw new Error('Choose a tempo between 30 and 240 BPM.')
      setError('')
      const corrected=correctedGuide(song,phrases)
      const aligned=align(corrected,text)
      const next=offset ? mapLines(corrected,aligned,offset) : aligned
      const edited=text!==asLrc(song) || !!offset
      save(withGuide({...corrected,bpm},next), edited ? {source:'Manual',timing:timing(next,isTimed(text))} : undefined)
    } catch(e) {setError(message(e))}
  }
  return <div className="form">
    <label className="row spread">Tempo in BPM<input type="number" min="30" max="240" value={bpm||''} onChange={e=>setBpm(+e.target.value)}/></label>
    <label className="field">One phrase per line<textarea aria-label="Timed lyrics" rows={10} value={text} onChange={e=>setText(e.target.value)}/></label>
    <small>Use [mm:ss.xx] to set each start. Plain text keeps existing timings for the same line count. Other counts use an estimate.</small>
    <Offset seconds={offset} set={setOffset} onSync={pcm && isTimed(text) ? ()=>{
      try { setOffset(autoOffset(pcm,readLrc(text,song.duration))); setError('') }
      catch(e) { setError(message(e)) }
    } : undefined}/>
    <small>Changing the guide notes or line times starts new line scores. Older takes stay in Progress.</small>
    {song.kind!=='demo' && phrases.some(p=>p.notes.length) && <details className="notes">
      <summary>Check or correct guide notes</summary>
      <small>Edit notes in the original key. The studio applies your practice key after you save.</small>
      <select aria-label="Phrase to correct" disabled={playing} value={line} onChange={e=>setLine(+e.target.value)}>
        {phrases.map((p,i)=><option key={i} value={i}>{i+1} · {p.text||p.start.toFixed(1)+' s'}</option>)}
      </select>
      <div className="noteList">{phrase.notes.map((note,i)=><label key={i}>{note.start.toFixed(1)}s
        <select aria-label={'Note '+(i+1)} disabled={playing} value={Math.round(note.midi)} onChange={e=>{
          const notes=phrase.notes.with(i,{...note,midi:+e.target.value})
          setPhrases(phrases.with(line,{...phrase,notes}))
        }}>
          {Array.from({length:73},(_,j)=><option key={j} value={j+30}>{midiToName(j+30)}</option>)}
        </select>
      </label>)}</div>
      <button className="text" onClick={preview} disabled={!phrase.notes.length}>{playing?'Stop preview':'Play guide notes'}</button>
    </details>}
    {error && <p className="error">{error}</p>}
    <button className="primary" onClick={submit}>Save changes</button>
  </div>
}

/** Shift the complete lyric sheet by seconds. The setter receives a signed time adjustment. */
export function Offset({seconds,set,onSync}:{seconds:number;set:(n:number)=>void;onSync?:()=>void}) {
  return <div className="row spread offset">
    <label htmlFor="lyric-offset">Shift all lines</label>
    <div className="row">
      {onSync && <button className="text" type="button" title="Align lyric timestamps to detected singing" onClick={onSync}>Sync to audio</button>}
      <button className="text" type="button" title="Move lyrics 0.25 s earlier" onClick={()=>set(seconds-.25)}>Earlier</button>
      <input id="lyric-offset" type="number" aria-label="Lyric offset in seconds" step=".05" value={seconds} onChange={e=>set(+e.target.value)}/>s
      <button className="text" type="button" title="Move lyrics 0.25 s later" onClick={()=>set(seconds+.25)}>Later</button>
    </div>
  </div>
}
