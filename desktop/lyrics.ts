import { parse } from 'yaml'
import type { LyricHit, LyricLine, LyricWord } from '../src/types'

let retryAt=0
const cache=new Map<string,{at:number; results:LyricHit[]}>()

/** Return bounded plain text from public metadata, leaving non-text data out of the renderer. */
function text(value:unknown, limit=240) {
  return typeof value==='string' ? value.trim().slice(0,limit) : ''
}

/** Extract milliseconds from a numeric Lyricsfile field, rejecting absent or non-numeric times. */
function seconds(value:unknown) {
  return typeof value==='string' && /^\d+$/.test(value) ? Number(value)/1000 : NaN
}

/** Read optional rich timing from a catalog record. A corrupt supplement never blocks ordinary LRC. */
function wordLines(file:unknown) {
  if (typeof file!=='string' || file.length>500000) return
  try {
    const data=parse(file,{schema:'failsafe',maxAliasCount:0,logLevel:'silent'})
    if (!Array.isArray(data?.lines) || data.lines.length>2000) return
    const lines:LyricLine[]=[]
    for(const item of data.lines) {
      const value=text(item?.text,4096)
      if (!value || /^[♪♫🎵🎶\s]+$/.test(value)) continue
      const start=seconds(item.start_ms), end=seconds(item.end_ms)
      if (!Number.isFinite(start) || start<0 || (lines.length && start<=lines.at(-1)!.start)) return
      const line:LyricLine={text:value,start}
      if (end>start) line.end=end
      if (Array.isArray(item.words) && item.words.length && item.words.length<500) {
        const words:LyricWord[]=item.words.map((w:Record<string,unknown>,i:number)=>{
          const next=seconds(item.words[i+1]?.start_ms)
          const stop=seconds(w.end_ms)
          return {text:typeof w.text==='string'?w.text:'',start:seconds(w.start_ms),
            end:Number.isFinite(stop)?stop:Number.isFinite(next)?next:end}
        })
        if (words.map(w=>w.text).join('').trim()===value &&
          words.every((w,i)=>w.end>w.start && (i===0 || w.start>=words[i-1].end))) line.words=words
      }
      lines.push(line)
    }
    if (lines.some(l=>l.words)) return lines
  } catch { return }
}

/** Normalize a catalog record. Ignore instrumentals, blank entries and invalid identifiers. */
function candidate(raw:Record<string,unknown>):LyricHit|undefined {
  if (!raw || raw.instrumental===true || typeof raw.id!=='number' || !Number.isSafeInteger(raw.id)) return
  const trackName=text(raw.trackName)||text(raw.name)
  const synced=text(raw.syncedLyrics,150000)
  const lyrics=synced||text(raw.plainLyrics,150000)
  const lines=raw.hasWordSync===true ? wordLines(raw.lyricsfile) : undefined
  if (!trackName || (!lines && !lyrics)) return
  const duration=typeof raw.duration==='number' && raw.duration>0 && raw.duration<=86400 ? raw.duration : 0
  return {id:raw.id,trackName,artistName:text(raw.artistName),albumName:text(raw.albumName),
    duration,lyrics,lines,timing:lines?'word':/^\s*\[\d+:\d/m.test(synced)?'line':'plain'}
}

/** Request public catalog data by song metadata only. Honor service backoff across subsequent searches. */
async function search(params:URLSearchParams, version:string, signal:AbortSignal) {
  if (Date.now()<retryAt) throw new Error('LRCLIB is busy. Try again in '+Math.ceil((retryAt-Date.now())/1000)+' seconds.')
  const response=await fetch('https://lrclib.net/api/search?'+params,{
    headers:{'User-Agent':'Cantabile/'+version+' (app://studio.cantabile.desktop)',Accept:'application/json'},
    signal,redirect:'error'
  })
  if (response.status===429 || response.status===503) {
    const retry=response.headers.get('retry-after') || '30'
    const delay=/^\d+$/.test(retry) ? Number(retry)*1000 : Date.parse(retry)-Date.now()
    retryAt=Date.now()+Math.max(1000,delay||30000)
    throw new Error('LRCLIB is busy. Try again in '+Math.ceil((retryAt-Date.now())/1000)+' seconds.')
  }
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json') || !response.body)
    throw new Error('LRCLIB could not complete the search.')
  const chunks:Uint8Array[]=[]
  let total=0
  for await(const chunk of response.body) {
    total+=chunk.length
    if (total>6000000) throw new Error('Search results are too large. Add the artist and try again.')
    chunks.push(chunk)
  }
  const records=JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!Array.isArray(records)) throw new Error('LRCLIB returned an unreadable response.')
  const hits:LyricHit[]=[]
  for(const raw of records.slice(0,20)) {
    const result=candidate(raw)
    if (result) hits.push(result)
    if (raw?.hasWordSync) await new Promise(resolve=>setImmediate(resolve))
  }
  return hits
}

/** Look up a title and optional artist for this app version. Cache a few recent searches in memory. */
export async function findLyrics(title:string,artist:string,version:string) {
  title=text(title)
  artist=text(artist)
  if (!title) throw new Error('Enter the song title.')
  const params=new URLSearchParams({track_name:title})
  if (artist) params.set('artist_name',artist)
  const key=params.toString(), recent=cache.get(key)
  if (recent && Date.now()-recent.at<10*60*1000) return recent.results
  const signal=AbortSignal.timeout(8500)
  try {
    let results=await search(params,version,signal)
    if (!results.length && artist) results=await search(new URLSearchParams({q:artist+' '+title}),version,signal)
    if (results.length) {
      if (cache.size>=6) cache.delete(cache.keys().next().value!)
      cache.set(key,{at:Date.now(),results})
    }
    return results
  } catch(e) {
    if (signal.aborted) throw new Error('Lyric search timed out. Try again later.')
    if (e instanceof TypeError || e instanceof SyntaxError) throw new Error('Could not reach LRCLIB. Check your connection.')
    throw e
  }
}

/** Request only public title and channel metadata for the supplied YouTube video ID. */
export async function videoDetails(id:string) {
  if (typeof id!=='string' || !/^[\w-]{11}$/.test(id)) throw new Error('Invalid video ID.')
  const query=new URLSearchParams({format:'json',url:'https://www.youtube.com/watch?v='+id})
  const res=await fetch('https://www.youtube.com/oembed?'+query,{signal:AbortSignal.timeout(5000),redirect:'error'})
  if (!res.ok) throw new Error('YouTube could not identify the video.')
  const data=await res.json() as Record<string,unknown>
  return {title:text(data.title),artist:text(data.author_name)}
}
