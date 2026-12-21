import { inferSong, rankLyrics } from './lyricMatch'
import { timeTag } from './lyrics'
import type { LyricQuery } from './types'

/** Convert synchronized tags with millisecond timestamps into editable line or word LRC. */
export function embeddedText(cues:{timestamp?:number; text:string}[]) {
  const words=cues.some(c=>/[\r\n]/.test(c.text))
  const lines:string[]=[]
  for (const cue of cues) {
    if (cue.timestamp===undefined || cue.timestamp<0 || !Number.isFinite(cue.timestamp)) continue
    const stamp=timeTag(cue.timestamp/1000)
    if (!words || !lines.length || /^[\n\r]/.test(cue.text)) lines.push(stamp)
    const tag=words ? '<'+stamp.slice(1,-1)+'>' : ''
    lines[lines.length-1]+=tag+cue.text.replace(/[\n\r]/g,'')
  }
  return lines.join('\n')
}

/** Read the selected file's title, artist and lyrics locally. Fall back to its filename if tags are missing. */
export async function fileInfo(file:File) {
  const fallback=inferSong(file.name)
  try {
    const {parseBlob,TimestampFormat}=await import('music-metadata')
    const {common,native}=await parseBlob(file,{skipCovers:true,duration:false})
    const tags=common.lyrics??[]
    const synced=tags.find(tag=>tag.timeStampFormat===TimestampFormat.milliseconds && tag.syncText?.length)
    // Some MP3 writers store the USLT value in a user-defined frame.
    const custom=Object.values(native).flat().find(tag=>/^TXXX:(?:USLT|lyrics)$/i.test(tag.id))?.value
    const plain=tags.find(tag=>tag.text?.trim())?.text?.trim() || (typeof custom==='string'?custom.trim():'')
    const lyrics=synced ? embeddedText(synced.syncText) || plain : plain
    const artist=common.artist?.trim() || common.albumArtist?.trim()
    const title=common.title?.trim()
    const info=title && artist ? {title,artist} : title ? inferSong(title,fallback.artist) : {title:fallback.title,artist:artist||fallback.artist}
    return {...info,lyrics,plain}
  } catch { return {...fallback,lyrics:'',plain:''} }
}

/** Rank online results for the requested song locally. Only title and artist are sent. */
export async function lookup(query:LyricQuery) {
  const hits=await window.studio.lyrics(query.title,query.artist)
  return rankLyrics(query,hits)
}
