import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { FileAudio, Link, LoaderCircle, Piano, Square, Trash2, Upload, X } from 'lucide-react'
import { mediaAccept } from './formats'
import { align, asLrc, clock, media, sampleRate, wav, youtubeId } from './lesson'
import type { Entry } from './lesson'
import type { Lesson, LyricHit, LyricInfo, ParsedScore, Point, Song, Stereo } from './types'
import { inferSong } from './lyricMatch'
import { fileInfo, lookup, readLyricFile } from './songInfo'
import { applyScore, audioOffset, correctedGuide, fromHit, isTimed, mapLines, readLrc, timing, withGuide } from './lyrics'
import type { Settings } from './bridge'
import { Video } from './Video'
import { decode, listen, scan } from './audio'
import { highPass2, midiToName } from './analysis'
import { pianoCueStereo } from './demo'
import { playPiano } from './grand'
import { alignScore, isScoreFileName, placeLyrics, readEop, readMidi, scorePhrases } from './score'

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

/** Change the title and artist shown for a library song. */
export function RenameSong({song,save}: {song:Song; save:(title:string,artist:string)=>void}) {
  const [title,setTitle] = useState(song.title)
  const [artist,setArtist] = useState(song.artist)
  return <form className="form" onSubmit={e=>{e.preventDefault();save(title.trim(),artist.trim())}}>
    <SongFields title={title} artist={artist} setTitle={setTitle} setArtist={setArtist}/>
    <button className="primary" disabled={!title.trim()}>Save name</button>
  </form>
}

/** Read a chosen score file, offline for .eop and .mid or through Gemini for .pdf. */
async function readScoreFile(file:File):Promise<ParsedScore> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const kind = isScoreFileName(file.name)
  if (!kind) throw new Error('Choose an .eop, .mid, .midi, or .pdf sheet music file.')
  return kind === 'pdf' ? window.studio.readScore({ bytes, name: file.name }) :
    kind === 'eop' ? readEop(bytes, file.name) : readMidi(bytes, file.name)
}

/** Pick an .lrc or .txt lyric file and hand its text to the lyric box. */
function LyricFile({use}: {use:(text:string)=>void}) {
  const [note,setNote] = useState('')
  const [error,setError] = useState('')
  /** Read the chosen file and say what was left out of it. */
  async function read(file:File) {
    try {
      const {text,left}=await readLyricFile(file)
      use(text);setError('')
      setNote(file.name+(left ? ` · ${left} extra line${left===1?'':'s'} without ${left===1?'its':'their'} own time left out` : ''))
    } catch(e) {setNote('');setError(message(e))}
  }
  return <>
    <label className="text pick-file"><Upload/>Upload .lrc or .txt
      <input type="file" aria-label="Upload lyrics" accept=".lrc,.txt" onChange={e=>{const next=e.target.files?.[0];if (next) void read(next);e.target.value=''}}/>
    </label>
    {note && <small role="status">{note}</small>}
    {error && <p role="alert" className="error">{error}</p>}
  </>
}

/** Import a recording, sheet music score (.eop, .mid, .pdf), or public video into the studio library. */
export function ImportSong({config,add,openSettings}: {
  config:Settings; add:(entry:Entry,pcm?:Float32Array,notice?:string,choose?:boolean,stereo?:Stereo)=>void
  openSettings?:()=>void
}) {
  const [local,setLocal] = useState(true)
  const [file,setFile] = useState<File>()
  const [parsedScore,setParsedScore] = useState<ParsedScore>()
  const [sheet,setSheet] = useState<File>()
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
  const [uploaded,setUploaded] = useState('')
  const [auto,setAuto] = useState(localStorage.getItem('findLyrics')!=='off')
  const [ai,setAI] = useState(config.enabled)
  const [busy,setBusy] = useState('')
  const [error,setError] = useState('')
  const id = youtubeId(link)
  const active = useRef(true)
  const scoreKind = local && file ? isScoreFileName(file.name) : null
  const sheetKind = local && file && !scoreKind && sheet ? isScoreFileName(sheet.name) : null
  const isPdfBlocked = (scoreKind === 'pdf' || sheetKind === 'pdf') && !config.enabled
  const reading = local && file && (scoreKind ? (scoreKind !== 'pdf' && !parsedScore && !error) : !tags)
  const suggested = local
    ? (parsedScore ? { title: parsedScore.title, artist: parsedScore.artist } : tags ?? inferSong(file?.name ?? ''))
    : inferSong(info.title, info.artist)
  const title=titleEdit??suggested.title
  const artist=artistEdit??suggested.artist
  const given:LyricInfo['source']=lyrics && lyrics===uploaded ? 'File' : 'Manual'
  const supplied=lyrics.trim() || (local && !scoreKind && tags?.lyrics) || ''
  useEffect(()=>()=>{active.current=false},[])
  useEffect(()=>{
    if (!file || !local) return
    let ignore=false
    const kind = isScoreFileName(file.name)
    if (kind === 'eop' || kind === 'mid') {
      void readScoreFile(file).then(score => { if (!ignore) setParsedScore(score) }).catch(e => { if (!ignore) setError(message(e)) })
      return () => { ignore = true }
    }
    if (kind === 'pdf') return
    void fileInfo(file).then(data=>{if (!ignore) setTags(data)})
    return ()=>{ignore=true}
  },[file,local])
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
    setTitle(undefined);setArtist(undefined);setError('');setBlocked(false);setVersions([]);setVersion(undefined);setParsedScore(undefined)
  }
  /** Start local tag or score reading for the new file, discarding the previous file's metadata. */
  function select(next?:File) {
    if (next===file || busy) return
    reset();setTags(undefined);setSheet(undefined);setFile(next)
  }
  /** Make one lesson, consulting the catalog only on explicit import with lookup enabled. */
  async function prepare() {
    setBusy(scoreKind === 'pdf' ? 'Reading PDF sheet music with Gemini…' : 'Reading reference…')
    setError('')
    try {
      if (scoreKind && file) {
        if (scoreKind === 'pdf' && !config.enabled) {
          throw new Error('Reading PDF sheet music needs Gemini. Enable Gemini in Settings, or import an .eop / .mid score file offline.')
        }
        const parsed = parsedScore ?? await readScoreFile(file)
        if (!active.current) return
        const name = titleEdit?.trim() || parsed.title || 'Untitled Score'
        const singer = (artistEdit ?? parsed.artist ?? '').trim()
        const basePhrases = scorePhrases(parsed.melody, parsed.bpm, parsed.meter, parsed.duration)
        const song: Song = {
          id: crypto.randomUUID(), kind: 'score', title: name, artist: singer,
          bpm: parsed.bpm, duration: parsed.duration, phrases: basePhrases,
          guide: parsed.melody, accompaniment: parsed.accompaniment,
          score: { format: parsed.format, name: file.name, bpm: parsed.bpm, meter: parsed.meter, key: 0, octave: 0 },
        }
        let source: LyricInfo | undefined
        let notice = parsed.flaggedMeasures ? `${parsed.flaggedMeasures} PDF measure${parsed.flaggedMeasures === 1 ? '' : 's'} had unusual rhythm — check the guide bars.` : ''
        let choose = false
        if (supplied) {
          song.phrases = align(song, supplied)
          source = { source: given, timing: timing(song.phrases, isTimed(supplied) || song.phrases.some(p => p.words?.length)) }
        } else if (parsed.lyrics?.length) {
          const placed = placeLyrics(parsed.melody, parsed.lyrics.map(text => ({ text })), parsed.bpm, parsed.duration)
          if (placed.lines.length) {
            song.phrases = mapLines(song, placed.lines)
            source = { source: 'Manual', timing: timing(song.phrases, true) }
          }
        } else if (auto && name.trim()) {
          setBusy('Finding lyrics for sheet music…')
          try {
            const { matches } = await lookup({ title: name, artist: singer, duration: 0 })
            if (!active.current) return
            let best: { hit: LyricHit; placed: ReturnType<typeof placeLyrics> } | undefined
            for (const hit of matches.slice(0, 5)) {
              const rawLines = hit.lines?.length ? hit.lines :
                isTimed(hit.lyrics) ? readLrc(hit.lyrics, 86400) :
                hit.lyrics.split(/\r\n?|\n/).map(l => l.trim()).filter(Boolean).map(text => ({ text }))
              const placed = placeLyrics(parsed.melody, rawLines, parsed.bpm, parsed.duration)
              if (placed.lines.length && (!best || placed.coverage > best.placed.coverage)) best = { hit, placed }
            }
            if (best && best.placed.coverage >= 0.72) {
              song.phrases = mapLines(song, best.placed.lines)
              source = { source: 'LRCLIB', timing: timing(song.phrases, true) }
            } else if (matches.length) {
              choose = true
              notice = 'Choose a lyric sheet to place onto this score.'
            }
          } catch (e) { notice = message(e) + ' Use Find lyrics to retry.' }
          if (!active.current) return
        }
        const mapped = withGuide({ ...song, phrases: basePhrases }, song.phrases)
        if (active.current) add({ song: mapped, lyrics: source, history: [], method: 'score' }, undefined, notice, choose)
        return
      }
      const audio = local && file ? await decode(file) : undefined
      const pcm = audio?.pcm
      if (!active.current) return
      if (sheetKind === 'pdf') setBusy('Reading PDF sheet music with Gemini…')
      const score = pcm && sheet ? await readScoreFile(sheet) : undefined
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
          source={source:lyrics.trim()?given:'Embedded',timing:timing(song.phrases,isTimed(supplied))}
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
          song.phrases=fromHit(song,match)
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
        if (score) await media(song.id+':score',score)
      }
      const mapped=withGuide({...song,phrases:lesson.phrases},song.phrases)
      if (active.current) add({song:mapped,lyrics:source,history:[],method:mappedByAI?'gemini':pcm?'estimated':'manual',
        ...(score ? {pendingScore:sheet!.name} : {})}, pcm, notice, choose, audio?.channels)
    } catch(e) {
      setError(message(e)+(ai?' You can turn off Gemini below and retry.':''))
      setBusy('')
    }
  }
  return <div className="form import-form">
    <fieldset disabled={!!busy}>
      <div className="segments wide">
        <button aria-pressed={local} onClick={()=>{if (!local) {setLocal(true);reset()}}}><FileAudio/> Audio or video</button>
        <button aria-pressed={!local} onClick={()=>{setLocal(false);reset()}}><Link/> YouTube</button>
      </div>
      {local ? <label className="drop" onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();select(e.dataTransfer.files[0])}}>
        <Upload size={24}/><b>{file?.name || 'Choose a file or drop it here'}</b>
        <small>{reading?'Reading file…':parsedScore
          ? `${parsedScore.melody.length} melody · ${parsedScore.accompaniment.length} accompaniment · ${clock(parsedScore.duration)} · ${parsedScore.bpm} BPM`
          : 'MP3, FLAC, WAV, M4A, OGG, WMA, APE, MP4 and more, or sheet music (.eop, .mid, .pdf)'}</small>
        <input type="file" aria-label="Choose song" accept={mediaAccept+',.eop,.mid,.midi,.pdf'} onChange={e=>select(e.target.files?.[0])}/>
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
      {local && file && !scoreKind && <div className="field">Sheet music · optional
        <div className="row spread">
          <label className="text pick-file"><Piano/>{sheet?.name || 'Add .eop, .mid or .pdf'}
            <input type="file" aria-label="Add sheet music" accept=".eop,.mid,.midi,.pdf" onChange={e=>{const next=e.target.files?.[0];if (next) setSheet(next);e.target.value=''}}/>
          </label>
          {sheet && <button type="button" className="icon" aria-label="Clear sheet music" onClick={()=>setSheet(undefined)}><X/></button>}
        </div>
        <small>Gives exact notes and a piano guide. It is matched to the singer after the vocals are separated.</small>
      </div>}
      <div className="field">
        <label className="row spread">Find timed lyrics automatically<input type="checkbox" role="switch"
          checked={auto} onChange={e=>{setAuto(e.target.checked);localStorage.setItem('findLyrics',e.target.checked?'on':'off')}}/></label>
        <small>{supplied ? lyrics.trim()?'Your lyrics take priority. Online lookup skipped.':'Using lyrics stored in the file. Online lookup skipped.' :
          auto?'Sends only title and artist to LRCLIB when you create this lesson.':'Online lookup is off. Embedded, uploaded and pasted lyrics still work.'}</small>
      </div>
      <div className="field">
        <label className="field">Lyrics · optional
          <textarea rows={2} value={lyrics} onChange={e=>setLyrics(e.target.value)} placeholder="Paste lyrics or [00:00.00] timed lines to use your own"/>
        </label>
        <LyricFile use={text=>{setLyrics(text);setUploaded(text)}}/>
      </div>
      {(scoreKind === 'pdf' || sheetKind === 'pdf') && config.enabled && <small>The PDF is sent to Google Gemini to read the printed notes and lyrics.</small>}
      {isPdfBlocked && <div role="alert" className="error">Reading PDF sheet music needs Gemini. Enable Gemini in Settings, or import an .eop / .mid score file offline.
        {openSettings && <> <button type="button" className="text" onClick={openSettings}>Open Settings</button></>}
      </div>}
      {!scoreKind && <div className="field">
        <label className="row spread">Map vocals and lyrics with Gemini<input type="checkbox" role="switch" disabled={!config.enabled} checked={ai} onChange={e=>setAI(e.target.checked)}/></label>
        <small>{ai?'Sends this reference and lyrics to Google for melody and timing estimates.':
          local?'Local pitch detection works best with a clear solo voice.':'Use the video and timed lyrics. Enable Gemini in Settings to estimate melody and score pitch.'}</small>
      </div>}
    </fieldset>
    {error && <p role="alert" className="error">{error}</p>}
    <button className="primary wide" disabled={!!busy || !!reading || isPdfBlocked || (local ? !file : !id)} onClick={prepare}>{busy && <LoaderCircle className="spin"/>}{busy || 'Create lesson'}</button>
  </div>
}

/** Edit the song tempo and time-coded lyric lines, preserving the original recorded reference. */
export function EditLyrics({song,pcm,vocal,save}: {song:Song; pcm?:Float32Array; vocal?:Float32Array; save:(s:Song,edited?:LyricInfo)=>void}) {
  const [text,setText] = useState(asLrc(song))
  const [uploaded,setUploaded] = useState('')
  const [error,setError] = useState('')
  const [bpm,setBpm] = useState(song.bpm)
  const [offset,setOffset] = useState(0)
  const [line,setLine] = useState(0)
  const [phrases,setPhrases] = useState(song.phrases)
  const [playing,setPlaying] = useState(false)
  const stop = useRef<(()=>void) | undefined>(undefined)
  useEffect(()=>()=>stop.current?.(),[])
  const phrase = phrases[line]
  /** Audition the edited notes in isolation on sampled 44.1 kHz grand piano before saving any changes. */
  function preview() {
    if (playing) {stop.current?.();setPlaying(false);return}
    const duration=phrase.end-phrase.start
    const notes=phrase.notes.map(n=>({...n,start:n.start-phrase.start,end:n.end-phrase.start}))
    const pcm=pianoCueStereo(notes,duration)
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
      save(withGuide({...corrected,bpm},next), edited ? text===uploaded ?
        // Timing the singer has shifted must not be moved again later.
        {source:'File',timing:timing(next,isTimed(text)),synced:!!offset} : {source:'Manual',timing:timing(next,isTimed(text))} : undefined)
    } catch(e) {setError(message(e))}
  }
  return <div className="form">
    <label className="row spread">Tempo in BPM<input type="number" min="30" max="240" value={bpm||''} onChange={e=>setBpm(+e.target.value)}/></label>
    <label className="field">One phrase per line<textarea aria-label="Timed lyrics" rows={10} value={text} onChange={e=>setText(e.target.value)}/></label>
    <LyricFile use={next=>{setText(next);setUploaded(next);setOffset(0);setError('')}}/>
    <small>Use [mm:ss.xx] to set each start. Plain text keeps existing timings for the same line count. Other counts use an estimate.</small>
    <Offset seconds={offset} set={setOffset} onSync={pcm && isTimed(text) ? ()=>{
      try { setOffset(audioOffset(pcm,readLrc(text,song.duration),vocal)); setError('') }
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

/** Attach a sheet-music score (.eop, .mid, .pdf) to an uploaded audio song and align it to the recording. */
export function SheetMusicDialog({entry,pcm,vocal,config,apply,removeScore,openSettings}:{
  entry:Entry; pcm?:Float32Array; vocal?:Float32Array; config:Settings
  apply:(next:Entry, parsed:ParsedScore)=>void; removeScore:()=>void; openSettings:()=>void
}) {
  const [file,setFile] = useState<File>()
  const [parsed,setParsed] = useState<ParsedScore>()
  const [aligned,setAligned] = useState<ReturnType<typeof alignScore>>()
  const [busy,setBusy] = useState('')
  const [error,setError] = useState('')
  const [playing,setPlaying] = useState(false)
  const stop = useRef<(()=>void)|undefined>(undefined)
  const live = useRef(true)
  useEffect(()=>()=>{live.current=false;stop.current?.()},[])

  const scoreKind = file ? isScoreFileName(file.name) : null
  const pdfBlocked = scoreKind === 'pdf' && !config.enabled

  /** Parse the chosen sheet-music file and align its melody onto the song's vocal pitch contour. */
  async function loadScore(next?:File) {
    if (!next || busy) return
    stop.current?.(); setPlaying(false)
    setFile(next); setParsed(undefined); setAligned(undefined); setError('')
    const kind = isScoreFileName(next.name)
    if (!kind) { setError('Choose an .eop, .mid, .midi, or .pdf sheet music file.'); return }
    if (kind === 'pdf' && !config.enabled) return
    const audioSource = vocal ?? pcm
    if (!audioSource) { setError('Audio reference is not loaded yet.'); return }
    setBusy(kind === 'pdf' ? 'Reading PDF sheet music with Gemini…' : 'Aligning sheet music to your recording…')
    try {
      const score = await readScoreFile(next)
      if (!live.current) return
      setBusy('Aligning sheet music to your recording…')
      const cleanAudio = vocal ? audioSource : highPass2(audioSource, sampleRate, 145)
      const points = await scan<Point[]>(cleanAudio)
      if (!live.current) return
      try {
        setAligned(alignScore(score, points, entry.song.duration, entry.song.phrases, next.name))
        setParsed(score)
      } catch(e) {
        setError(message(e) + (vocal ? '' : ' The vocals are not separated yet, so try again when the backing is ready.'))
      }
    } catch(e) {
      if (live.current) setError(message(e))
    } finally {
      if (live.current) setBusy('')
    }
  }

  /** Audition the first aligned phrase on the real sampled grand piano before applying. */
  function preview() {
    if (playing) { stop.current?.(); setPlaying(false); return }
    if (!aligned) return
    const p = aligned.phrases.find(x => x.notes.length)
    if (!p) return
    const dur = Math.min(10, Math.max(1, p.end - p.start))
    const previewSong: Song = {
      ...entry.song, bpm: aligned.bpm, duration: dur,
      phrases: [{ ...p, start: 0, end: dur, notes: p.notes.filter(n => n.start < p.start + dur).map(n => ({ ...n, start: Math.max(0, n.start - p.start), end: Math.min(dur, n.end - p.start) })) }],
      accompaniment: aligned.accompaniment.filter(n => n.end > p.start && n.start < p.start + dur).map(n => ({ ...n, start: Math.max(0, n.start - p.start), end: Math.min(dur, n.end - p.start) })),
      guide: undefined, score: aligned.scoreInfo,
    }
    setPlaying(true)
    let cancelled = false
    stop.current = () => { cancelled = true }
    playPiano(previewSong).then(piano => {
      if (!cancelled && live.current) stop.current = listen(piano, 0, dur, 1, () => {}, () => setPlaying(false))
    }).catch(e => { if (!cancelled && live.current) { setPlaying(false); setError(message(e)) } })
  }

  /** Commit the aligned sheet-music melody and accompaniment onto this library song. */
  function commit() {
    if (!aligned || !parsed) return
    stop.current?.(); setPlaying(false)
    apply(applyScore(entry, aligned), parsed)
  }

  return <div className="form">
    {entry.pendingScore && <p role="status">{entry.pendingScore} will be matched when the vocals are ready.</p>}
    <p>Attach an Everyone Piano (<code>.eop</code>), MIDI (<code>.mid</code>), or sheet music PDF (<code>.pdf</code>) to replace audio pitch guesses with exact sheet-music guide notes and unlock the sampled grand piano for this song.</p>
    <label className="drop" onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();void loadScore(e.dataTransfer.files[0])}}>
      <Upload size={24}/><b>{file?.name || entry.song.score?.name || 'Choose a sheet music file or drop it here'}</b>
      <small>{busy || 'Everyone Piano (.eop), MIDI (.mid), or PDF (.pdf)'}</small>
      <input type="file" aria-label="Choose sheet music" accept=".eop,.mid,.midi,.pdf" disabled={!!busy} onChange={e=>{void loadScore(e.target.files?.[0]);e.target.value=''}}/>
    </label>
    {pdfBlocked && <div role="alert" className="error">Reading PDF sheet music needs Gemini. Enable Gemini in Settings, or import an .eop / .mid score file offline.{' '}
      <button type="button" className="text" onClick={openSettings}>Open Settings</button>
    </div>}
    {busy && <p role="status" className="row"><LoaderCircle className="spin"/>{busy}</p>}
    {aligned && parsed && <div className="lyric-preview">
      <b>Aligned {aligned.guide.length} melody notes · ~{aligned.bpm} BPM · {Math.round(aligned.report.pitchAgreement * 100)}% pitch match</b>
      <small>{aligned.report.mode === 'lyrics' ? `Matched ${aligned.report.lines.matched} of ${aligned.report.lines.total} lyric lines` : 'Aligned directly to vocal contour'}
        {aligned.report.jumps.length ? ` · ${aligned.report.jumps.length} instrumental section${aligned.report.jumps.length === 1 ? '' : 's'} skipped` : ''}
        {!vocal ? ' · The vocals are not separated yet, so timing may be off. Try again when the backing is ready.' : ''}
        {aligned.scoreInfo.octave ? ` · Melody shifted ${aligned.scoreInfo.octave > 0 ? '+' : ''}${aligned.scoreInfo.octave / 12} oct to match singer` : ''}
      </small>
      <div className="row" style={{marginTop:8}}>
        <button type="button" className="text" onClick={preview}>{playing ? <><Square fill="currentColor"/>Stop preview</> : <><Piano/>Preview aligned piano</>}</button>
      </div>
    </div>}
    {error && <p role="alert" className="error">{error}</p>}
    <div className="row spread">
      {(entry.method === 'score' || entry.pendingScore) && <button type="button" className="text" disabled={!!busy} onClick={removeScore}><Trash2/>Remove sheet music</button>}
      <button className="primary push" disabled={!!busy || !aligned} onClick={commit}>Apply sheet music</button>
    </div>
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
