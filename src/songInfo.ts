import { inferSong, rankLyrics } from './lyricMatch'
import { tidySheet, timeTag } from './lyrics'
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
    /** Drop a tag with control characters: Chinese or Japanese text in WAV and AIFF tags can decode to them. */
    const readable=(tag='')=>/[\x00-\x1f\x7f-\x9f]/.test(tag) ? '' : tag.trim()
    const artist=readable(common.artist) || readable(common.albumArtist)
    const title=readable(common.title)
    const info=title && artist ? {title,artist} : title ? inferSong(title,fallback.artist) : {title:fallback.title,artist:artist||fallback.artist}
    return {...info,lyrics,plain}
  } catch { return {...fallback,lyrics:'',plain:''} }
}

/** Read an .lrc or .txt lyric file in Unicode or an older Chinese or Western encoding. Return its tidied text and the number of lines left out. */
export async function readLyricFile(file:File) {
  const bytes=await file.arrayBuffer()
  const mark=new DataView(bytes).byteLength>1 ? new DataView(bytes).getUint16(0) : 0
  /** Decode the whole file, or return undefined if any byte does not fit the encoding. */
  const decode=(encoding:string)=>{
    try { return new TextDecoder(encoding,{fatal:true}).decode(bytes) } catch { return undefined }
  }
  let text=decode(mark===0xfffe ? 'utf-16le' : mark===0xfeff ? 'utf-16be' : 'utf-8')
  if (text===undefined) {
    // The wrong Chinese encoding often decodes too, but to rare characters.
    let best=0
    for (const encoding of ['gb18030','big5']) {
      const option=decode(encoding)
      const everyday=option?.match(/[的一是不我你在有了人心天]/g)?.length ?? 0
      if (everyday>best) {best=everyday;text=option}
    }
  }
  const sheet=tidySheet(text ?? new TextDecoder('windows-1252').decode(bytes))
  if (!/\p{L}/u.test(sheet.text.replace(/^\[.*?\]/gm,''))) throw new Error('No lyrics were found in this file.')
  return sheet
}

/** Rank online results for the requested song locally. Only title and artist are sent. */
export async function lookup(query:LyricQuery) {
  const hits=await window.studio.lyrics(query.title,query.artist)
  return rankLyrics(query,hits)
}
