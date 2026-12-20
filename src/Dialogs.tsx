import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { FileAudio, Link, LoaderCircle, Upload, X } from 'lucide-react'
import { align, asLrc, media, sampleRate, wav, youtubeId } from './lesson'
import type { Entry } from './lesson'
import type { Lesson, Song } from './types'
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

/** Import a local recording or public video and publish the lesson after preparation. */
export function ImportSong({config,add}: {config:Settings; add:(entry:Entry,pcm?:Float32Array)=>void}) {
  const [local,setLocal] = useState(true)
  const [file,setFile] = useState<File>()
  const [link,setLink] = useState('')
  const [info,setInfo] = useState({duration:0,title:''})
  const [lyrics,setLyrics] = useState('')
  const [ai,setAI] = useState(config.enabled)
  const [busy,setBusy] = useState('')
  const [error,setError] = useState('')
  const id = youtubeId(link)
  const active = useRef(true)
  useEffect(()=>()=>{active.current=false},[])
  /** Prepare the selected reference and identify phrases. Keep manual timestamps if provided. */
  async function prepare() {
    setBusy('Reading audio…')
    setError('')
    try {
      const pcm = local && file ? await decode(file) : undefined
      if (!active.current) return
      let duration = pcm ? pcm.length / sampleRate : info.duration
      const title = pcm ? file!.name.replace(/\.[^.]+$/,'') : info.title || 'YouTube study'
      if (!duration && !ai) throw new Error('Play the preview to detect the length, or enter the duration in seconds.')
      if (duration<0 || duration>86400) throw new Error('Enter the length in seconds, up to 24 hours.')
      setBusy(ai ? 'Gemini is mapping the vocal line…' : 'Finding phrases and guide notes…')
      let lesson: Lesson
      if (ai) {
        lesson = await window.studio.prepare({title, duration, lyrics, ...(pcm ? {audio:wav(pcm)} : {videoId:id})})
        duration = duration || lesson.duration!
      } else if (pcm) lesson = await scan<Lesson>(pcm,title)
      else {
        lesson = {title,artist:'YouTube',bpm:90,phrases:Array.from({length:Math.ceil(duration/7)},(_,i)=>({
          start:i*7,end:Math.min(duration,(i+1)*7),text:'',notes:[]
        }))}
      }
      if (!active.current) return
      const song: Song = {...lesson,id:crypto.randomUUID(),duration,kind:pcm?'file':'youtube',videoId:pcm?undefined:id}
      if (!song.phrases.length) throw new Error('No phrases detected. Try a clearer vocal recording.')
      if (lyrics.trim() && (!ai || /^\s*\[\d+:/.test(lyrics))) song.phrases = align(song,lyrics)
      if (pcm) await media(song.id,pcm)
      if (active.current) add({song,history:[],method:ai?'gemini':pcm?'estimated':'manual'}, pcm)
    } catch(e) {
      setError(message(e)+(ai?' You can turn off Gemini below and retry.':''))
      setBusy('')
    }
  }
  return <div className="form">
    <fieldset disabled={!!busy}>
    <div className="segments wide">
      <button aria-pressed={local} onClick={()=>{setLocal(true);setError('')}}><FileAudio/> Audio or video</button>
      <button aria-pressed={!local} onClick={()=>{setLocal(false);setError('')}}><Link/> YouTube</button>
    </div>
    {local ? <label className="drop" onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();setFile(e.dataTransfer.files[0])}}>
      <Upload size={24}/><b>{file?.name || 'Choose a file or drop it here'}</b>
      <small>MP3, MP4, M4A or WAV</small>
      <input type="file" aria-label="Choose song" accept=".mp3,.mp4,.wav,.m4a" onChange={e=>setFile(e.target.files?.[0])}/>
    </label> : <>
      <input type="url" aria-label="YouTube URL" placeholder="Paste a public YouTube link" value={link}
        onChange={e=>{setLink(e.target.value);setInfo({duration:0,title:''});setError('')}}/>
      {link && !id && <p className="error">Enter a valid YouTube video link.</p>}
      {id && <>
        <Video key={id} id={id} onState={s=>{
          if(s.error) setError('Video preview unavailable. With Gemini, you can still try creating a lesson from the link.')
          else if(s.duration && s.duration!==info.duration) setInfo({duration:s.duration,title:s.title})
        }}/>
        <label className="row spread">Duration in seconds<input type="number" min="1" max="86400" value={info.duration||''}
          placeholder={ai?'Automatic':'Play preview'} onChange={e=>setInfo({...info,duration:Number(e.target.value)})}/></label>
      </>}
    </>}
    <label className="field">Lyrics <span className="muted">Optional</span>
      <textarea rows={3} value={lyrics} onChange={e=>setLyrics(e.target.value)} placeholder="Paste one line per phrase, or timed [00:00.00] lyrics"/>
    </label>
    <label className="row spread">Map vocals and lyrics with Gemini<input type="checkbox" role="switch" disabled={!config.enabled} checked={ai} onChange={e=>setAI(e.target.checked)}/></label>
    <small>{ai?'Sends this reference and lyrics to Google. Check the estimated melody and timing before practice.':
      (local?'Local pitch detection works best with a clear solo voice. Add lyrics here or later.':'Without Gemini, practice with the video and manually timed lyrics. No reference pitch score.') + (!config.enabled?' Enable Gemini in Settings for automatic lyrics.':'')}</small>
    </fieldset>
    {error && <p role="alert" className="error">{error}</p>}
    <button className="primary wide" disabled={!!busy || (local ? !file : !id)} onClick={prepare}>{busy && <LoaderCircle className="spin"/>}{busy || 'Create lesson'}</button>
  </div>
}

/** Edit the song tempo and time-coded lyric lines, preserving the original recorded reference. */
export function EditLyrics({song,save}: {song:Song; save:(s:Song)=>void}) {
  const [text,setText] = useState(asLrc(song))
  const [error,setError] = useState('')
  const [bpm,setBpm] = useState(song.bpm)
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
      save({...song, bpm, phrases:align({...song,phrases},text)})
    } catch(e) {setError(message(e))}
  }
  return <div className="form">
    <label className="row spread">Tempo in BPM<input type="number" min="30" max="240" value={bpm||''} onChange={e=>setBpm(+e.target.value)}/></label>
    <label className="field">One phrase per line<textarea aria-label="Timed lyrics" rows={10} value={text} onChange={e=>setText(e.target.value)}/></label>
    <small>Use [mm:ss.xx] to set each start. Plain lines keep the current timing if the line count matches. Other counts divide the song evenly.</small>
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
