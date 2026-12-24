import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, LoaderCircle, Search, Sparkles } from 'lucide-react'
import { message, Offset, SongFields } from './Dialogs'
import { clock, wav } from './lesson'
import type { Entry } from './lesson'
import { audioOffset, fromHit, isTimed, mapLines, readLrc, remap, timeTag, timing, withGuide } from './lyrics'
import { inferSong } from './lyricMatch'
import { placeLyrics } from './score'
import { lookup } from './songInfo'
import type { LyricHit, LyricInfo, Phrase, Song } from './types'

const format={word:'Word sync',line:'Line sync',plain:'Plain text'}

/** Preview a catalog match or a Gemini alignment before replacing the selected entry's lyrics. */
export function FindLyrics({entry,pcm,vocal,ai,save}:{
  entry:Entry; pcm?:Float32Array; vocal?:Float32Array; ai:boolean; save:(next:Entry)=>void
}) {
  const {song}=entry
  const info=inferSong(song.title==='YouTube study'?'':song.title,song.artist==='YouTube'?'':song.artist)
  const [title,setTitle]=useState(info.title)
  const [artist,setArtist]=useState(info.artist)
  const [matches,setMatches]=useState<LyricHit[]>([])
  const [selected,setSelected]=useState<LyricHit>()
  const [mapped,setMapped]=useState<Song>()
  const [busy,setBusy]=useState('')
  const [description,setDescription]=useState('')
  const [offset,setOffset]=useState(0)
  const [error,setError]=useState('')
  const live=useRef(true)
  useEffect(()=>{
    if (title && localStorage.getItem('findLyrics')!=='off') void search()
    return ()=>{live.current=false}
  },[])
  /** Find possible recordings for the current fields without changing the saved song. */
  async function search() {
    setBusy('Finding lyrics…');setError('');setDescription('');setOffset(0)
    setMatches([]);setSelected(undefined);setMapped(undefined)
    try {
      const {matches,automatic}=await lookup({title,artist,duration:song.kind==='score'?0:song.duration})
      if (!live.current) return
      setMatches(matches)
      setSelected(matches.find(h=>h.id===automatic)??matches[0])
      setDescription(!matches.length ? 'No matches. Try a shorter title or leave the artist blank.' :
        automatic!==undefined ? 'Best match by title, artist and length. Check the preview.' :
          'No exact match. Compare the versions with your recording ('+clock(song.duration)+').')
    } catch(e) {setError(message(e))}
    finally {setBusy('')}
  }
  /** Use the original reference and optional chosen lyrics to estimate timing for a different performance. */
  async function mapWithGemini() {
    setBusy('Gemini is mapping this recording…');setError('');setOffset(0)
    try {
      const lyrics=selected?.lyrics||song.phrases.map(p=>p.text).join('\n').trim()
      const result=await window.studio.prepare({title:title||song.title,duration:song.duration,lyrics,
        ...(song.videoId?{videoId:song.videoId}:{audio:wav(pcm!)})})
      if (!live.current) return
      if (!result.phrases.some(p=>p.text.trim())) throw new Error('Gemini returned no lyrics for this recording.')
      const phrases=song.phrases.some(p=>p.notes.length) ? mapLines(song,result.phrases) : result.phrases
      setMapped({...withGuide(song,phrases),artist:song.artist||result.artist,title:song.title==='YouTube study'?result.title:song.title})
      setDescription('Gemini estimated the timing from your recording. Check the preview.')
    } catch(e) {setError(message(e))}
    finally {setBusy('')}
  }
  const preview=useMemo(()=>{
    if (!selected && !mapped) return
    try {
      let phrases:Phrase[], info:LyricInfo
      if (mapped) {
        phrases=offset ? mapLines(mapped,mapped.phrases,offset) : mapped.phrases
        info={source:'Gemini',timing:'estimated'}
      } else if (song.kind==='score') {
        const rawLines=selected!.lines?.length ? selected!.lines :
          isTimed(selected!.lyrics) ? readLrc(selected!.lyrics,86400) :
          selected!.lyrics.split(/\r\n?|\n/).map(l=>l.trim()).filter(l=>l && !/^\[[a-z]+:/i.test(l)).map(text=>({text}))
        const notes=song.guide??song.phrases.flatMap(p=>p.notes)
        const placed=placeLyrics(notes,rawLines,song.bpm,song.duration)
        if (!placed.lines.length) throw new Error('Could not place these lyrics onto the sheet music.')
        phrases=mapLines(song,placed.lines)
        info={source:'LRCLIB',timing:timing(phrases,true)}
        const next=remap(entry,withGuide(song,phrases),info)
        return {next,phrases,info,note:`${placed.matched} of ${placed.total} lines placed on sheet music`}
      } else {
        phrases=fromHit(song,selected!,offset)
        // Timing the singer has shifted or checked against the vocals must not be moved again later.
        info={source:'LRCLIB',timing:timing(phrases,selected!.timing!=='plain'),synced:!!offset||!!vocal}
      }
      const next=remap(entry,withGuide(mapped??song,phrases),info)
      if (mapped && !song.phrases.some(p=>p.notes.length)) next.method='gemini'
      return {next,phrases,info}
    } catch(e) {return {error:message(e)}}
  },[entry,song,mapped,selected,offset,vocal])
  return <div className="form search-lyrics">
    <form onSubmit={e=>{e.preventDefault();if (title.trim() && !busy) void search()}}>
      <fieldset disabled={!!busy}>
        <SongFields title={title} artist={artist} setTitle={setTitle} setArtist={setArtist}/>
        <div className="row spread">
          <small>LRCLIB receives only the title and artist.</small>
          <button className="text" type="submit" disabled={!title.trim()}><Search/>Search</button>
        </div>
      </fieldset>
    </form>
    {busy && <p role="status" className="row"><LoaderCircle className="spin"/>{busy}</p>}
    {description && <p role="status">{description}</p>}
    {!!matches.length && <div className="match-list" aria-label="Recordings">{matches.map(hit=>
      <button key={hit.id} aria-pressed={!mapped && selected?.id===hit.id} disabled={!!busy}
        onClick={()=>{setSelected(hit);setMapped(undefined);setOffset(0);setError('')}}>
        <span><b>{hit.trackName}</b><small>{[hit.artistName,hit.albumName].filter(Boolean).join(' · ')}</small></span>
        <span>{hit.duration?clock(hit.duration):'—'}<small>{format[hit.timing]}</small></span>
      </button>)}</div>}
    {preview?.phrases && <div className="lyric-preview">
      <b>{preview.note ?? `${preview.phrases.length} lines · ${preview.info.timing==='estimated'?'Estimated timing':format[preview.info.timing]}`}</b>
      {preview.phrases.map((p,i)=><p key={i}><time>{timeTag(p.start).slice(1,-1)}</time>{p.text}</p>)}
    </div>}
    {preview && song.kind!=='score' && <Offset seconds={offset} set={setOffset} onSync={pcm && !mapped && selected && selected.timing!=='plain' ? ()=>{
      try {
        const lines=selected.lines?.length ? selected.lines : readLrc(selected.lyrics,song.duration)
        setOffset(audioOffset(pcm,lines,vocal)); setError('')
      } catch(e) { setError(message(e)) }
    } : undefined}/>}
    {(error||preview?.error) && <p role="alert" className="error">{error||preview?.error}</p>}
    {ai && song.kind!=='score' && (pcm||song.videoId) && <div className="field">
      <button className="text" disabled={!!busy} onClick={mapWithGemini}><Sparkles/>Map this recording with Gemini</button>
      <small>Sends the original audio or YouTube link and {selected?'selected':'current'} lyrics to Google.</small>
    </div>}
    {preview?.next && (preview.next.mapRevision??0)!==(entry.mapRevision??0) && entry.history.length>0 &&
      <small>New timing starts new line scores. Previous takes stay in Progress.</small>}
    <button className="primary" disabled={!!busy||!preview?.next} onClick={()=>preview?.next && save(preview.next)}><Check/>Apply lyrics</button>
  </div>
}
