import type { LineMark, LyricHit, LyricInfo, LyricLine, LyricWord, Note, Phrase, Song } from './types'
import type { Entry } from './lesson'
import { expectedPhraseSpan, syllableCount, tokenizeLyric } from './Karaoke'
import { placeLyrics, type alignScore } from './score'

const stamp = /^\[(\d+):(\d{1,2}(?:[.:]\d+)?)\]\s*/
const badTime = 'Line times must increase and stay within the song.'

/** Check for a line timestamp anywhere in a pasted lyric sheet, skipping any metadata. */
export function isTimed(text:string) {
  return /^\s*\[\d+:\d/m.test(text)
}

/** Format absolute song seconds as a centisecond LRC timestamp. */
export function timeTag(seconds:number) {
  const cs = Math.round(seconds * 100)
  return '[' + String(Math.floor(cs / 6000)).padStart(2,'0') + ':' +
    ((cs % 6000)/100).toFixed(2).padStart(5,'0') + ']'
}

/** Format song line starts for editing. An unchanged line keeps its exact word timings when saved. */
export function asLrc(song:Song) {
  return song.phrases.map(p=>timeTag(p.start)+' '+p.text).join('\n')
}

/** Convert minute and second captures into seconds, accepting a colon before the fraction. */
function seconds(minutes:string, rest:string) {
  const s=Number(rest.replace(':','.'))
  if (s>=60) throw new Error('Use seconds below 60 in each timestamp.')
  return Number(minutes)*60+s
}

/** Read enhanced LRC word markers from one line, applying the same time shift to repeated choruses. */
function readWords(text:string, shift:number, end:number) {
  const parts=text.split(/<(\d+):(\d{1,2}(?:[.:]\d+)?)>/g)
  if (parts.length<4) return {text}
  const words:LyricWord[]=[]
  if (parts[0].trim()) throw new Error('Put a word timestamp before the first word.')
  for(let i=1;i<parts.length;i+=3) {
    const start=seconds(parts[i],parts[i+1])+shift
    const stop=i+3<parts.length ? seconds(parts[i+3],parts[i+4])+shift : end
    if (parts[i+2]) words.push({text:parts[i+2], start, end:Math.min(stop,end)})
  }
  return {text:words.map(w=>w.text).join('').trim(),words}
}

/** Read timed lines, repeated timestamps and instrumental breaks from LRC text for a recording of given duration. */
export function readLrc(text:string,duration:number):LyricLine[] {
  const offset=Number(text.match(/^\s*\[offset:\s*([+-]?\d+)\]/im)?.[1]??0)/1000
  const rows:{start:number; text:string; shift:number}[]=[]
  let repeats=false
  for (let line of text.split(/\r\n?|\n/).map(s=>s.trim())) {
    if (!line || /^\[[a-z]+:/i.test(line)) continue
    const starts:number[]=[]
    let tag
    while((tag=stamp.exec(line))) {
      starts.push(seconds(tag[1],tag[2]))
      line=line.slice(tag[0].length)
    }
    if (!starts.length) throw new Error('Use a timestamp on every line, or remove all timestamps.')
    if (starts.length>1) repeats=true
    for(const at of starts) {
      if(rows.length>=4000) throw new Error('This lyric sheet has too many lines.')
      rows.push({start:Math.max(0,at-offset),text:line,shift:at-starts[0]-offset})
    }
  }
  if (repeats) rows.sort((a,b)=>a.start-b.start)
  const lines:LyricLine[]=[]
  for(let i=0;i<rows.length;i++) {
    const {start,text,shift}=rows[i]
    const next=rows[i+1]
    if (next && next.start<start) throw new Error(badTime)
    if (!text || /^(?:[🎵🎶♪♫\s]+|\[?instrumental\]?)$/i.test(text)) continue
    const gap=next && (!next.text || /^[🎵🎶♪♫\s]+$|^\[?instrumental\]?$/i.test(next.text))
    const line=readWords(text,shift,Math.min(next?.start??duration,duration))
    if (line.text) lines.push({start,...line,...(gap?{end:next.start}:{})})
  }
  return lines
}

/**
 * Put a downloaded lyric sheet in time order for editing. Lines without a time of their own are left out and counted:
 * headings, translations and credits that share a time with the line before them.
 */
export function tidySheet(text:string) {
  const rows=text.split(/\r\n?|\n/).map(row=>row.trim()).filter(Boolean)
  if (!isTimed(text)) return {text:rows.join('\n'),left:0}
  const tags=rows.filter(row=>/^\[[a-z]+:/i.test(row))
  const timed:{at:number; tag:string; words:string}[]=[]
  let left=0
  for (const row of rows) {
    if (tags.includes(row)) continue
    const [,first,repeats,words]=/^(\[\d+:[\d.:]+\])\s*((?:\[\d+:[\d.:]+\]\s*)*)(.*)$/.exec(row) ?? []
    if (!first) {left++;continue}
    // Word times belong to the first time of a repeated line, so that line stays whole.
    const whole=/<\d+:/.test(words)
    for (const tag of whole ? [first+repeats] : [first,...repeats.match(/\[[^\]]+\]/g) ?? []]) {
      const [,minutes,rest]=stamp.exec(tag) ?? []
      if (!minutes) throw new Error('Cannot read the time '+tag+' in this file.')
      timed.push({at:seconds(minutes,rest),tag,words})
    }
  }
  timed.sort((a,b)=>a.at-b.at)
  const lines:typeof timed=[]
  for (const line of timed) {
    const last=lines.at(-1)
    if (!last || line.at-last.at>=.05) lines.push(line)
    else if (!last.words) lines[lines.length-1]=line
    else if (line.words) left++
  }
  return {text:[...tags,...lines.map(line=>line.tag+line.words)].join('\n'),left}
}

/** Repartition the song guide around timed lyrics. Positive offsets move the lyrics later than the audio. */
export function mapLines(song:Song, lines:LyricLine[], offset=0):Phrase[] {
  if (!lines.length) throw new Error('No sung lines were found.')
  const starts=lines.map(line=>Math.max(0,line.start+offset))
  // Credits often start a sheet. Those that a shift pushes off the recording share the time before the first line left on it.
  const early=lines.filter(line=>line.start+offset<0).length
  for (let i=1;i<early;i++) starts[i]=starts[early]*i/early
  const unchanged=lines.length===song.phrases.length && starts.every((s,i)=>Math.abs(s-song.phrases[i].start)<=.0051)
  const notes=(song.guide??song.phrases.flatMap(p=>p.notes)).filter(n=>!n.unsung)
  let cursor=0
  return lines.map((line,i)=>{
    const original=unchanged ? song.phrases[i] : undefined
    const start=original?.start ?? starts[i]
    const next=starts[i+1] ?? song.duration
    const pushed=i<early && (early>1 || line.end!==undefined && line.end+offset<.05)
    const stop=line.end===undefined || pushed ? original?.end ?? next : line.end+offset
    const end=Math.min(stop,song.duration,original && line.end===undefined ? original.end : next)
    if (!Number.isFinite(start+end) || end-start<.05 || starts[i]>=song.duration) throw new Error(badTime)
    const text=line.text.trim()
    const words=line.words?.length && !pushed ? line.words.map(w=>({...w,start:Math.max(start,w.start+offset),end:Math.min(end,w.end+offset)})) :
      original?.text===text && original.end===end ? original.words : undefined
    if (words && (words.map(w=>w.text).join('').trim()!==text ||
      words.some((w,j)=>!Number.isFinite(w.start+w.end) || w.end<=w.start || (j>0 && words[j-1].end>w.start+.001))))
      throw new Error('Word timestamps must increase within each line.')
    if (original && end===original.end && text===original.text && words===original.words) return original
    const phrase:Phrase={start,end,text,notes:[],...(words ? {words} : {})}
    while(cursor<notes.length && notes[cursor].end<=start) cursor++
    for(let j=cursor;j<notes.length && notes[j].start<end;j++) {
      const n=notes[j]
      phrase.notes.push({...n,start:Math.max(start,n.start),end:Math.min(end,n.end)})
    }
    return phrase
  })
}

/** Estimate line boundaries by text length and voiced time. Prefer note onsets after a breath. */
function estimate(song:Song, lines:string[]):LyricLine[] {
  if (lines.length===song.phrases.length) return lines.map((text,i)=>({text,start:song.phrases[i].start}))
  const notes=(song.guide??song.phrases.flatMap(p=>p.notes)).filter(n=>!n.unsung)
  const weights=lines.map(line=>Math.sqrt(Math.max(1,Array.from(line.replace(/\s/g,'')).length)))
  const total=weights.reduce((a,b)=>a+b,0)
  const duration=notes.reduce((s,n)=>s+n.end-n.start,0)
  const useMelody=duration>0 && notes.length>=lines.length
  let weight=0, elapsed=0, cursor=0
  return lines.map((text,i)=>{
    const fraction=weight/total
    weight+=weights[i]
    if (!useMelody) return {text,start:fraction*song.duration}
    const target=duration*fraction
    if (i) {
      const limit=notes.length-(lines.length-i)
      const min=cursor+1
      let best=Infinity, at=elapsed
      for(let j=cursor;j<=limit;j++) {
        const n=notes[j]
        if (j>=min) {
          const pause=Math.max(0,n.start-notes[j-1].end)
          const score=Math.abs(at-target)-Math.min(.6,pause)
          if (score<best) {best=score;cursor=j;elapsed=at}
          if (at>target+.6) break
        }
        at+=n.end-n.start
      }
    }
    return {text,start:notes[cursor].start}
  })
}

/** Align pasted lyrics to song time or preserve the current boundaries for a text-only edit. */
export function align(song:Song, lyrics:string):Phrase[] {
  if (lyrics===asLrc(song)) return song.phrases
  // Filling in one previously blank exercise must not remove every other unlabeled exercise.
  const rows=lyrics.split(/\r\n?|\n/)
  if (rows.length===song.phrases.length && rows.every((row,i)=>row.startsWith(timeTag(song.phrases[i].start))
    && !/[\[<]\d+:\d/.test(row.slice(1)))) {
    return song.phrases.map((p,i)=>{
      const text=rows[i].replace(stamp,'').trim()
      return p.text===text?p:{start:p.start,end:p.end,text,notes:p.notes}
    })
  }
  if (isTimed(lyrics)) {
    const parsed=readLrc(lyrics,song.duration)
    if (song.kind==='score' && parsed.some(l=>l.start>=song.duration-.05)) {
      const notes=song.guide??song.phrases.flatMap(p=>p.notes)
      const placed=placeLyrics(notes,parsed,song.bpm,song.duration)
      if (!placed.lines.length) throw new Error('Could not match those lyrics to this sheet music.')
      return mapLines(song,placed.lines)
    }
    return mapLines(song,parsed)
  }
  const lines=lyrics.split(/\r\n?|\n/).map(l=>l.trim()).filter(l=>l && !/^\[[a-z]+:/i.test(l))
  if (!lines.length) return song.phrases.map(({words:_w,cues:_c,singEnd:_s,...p})=>({...p,text:''}))
  if (song.kind==='score') {
    const notes=song.guide??song.phrases.flatMap(p=>p.notes)
    const placed=placeLyrics(notes,lines.map(text=>({text})),song.bpm,song.duration)
    if (placed.lines.length) return mapLines(song,placed.lines)
  }
  return mapLines(song,estimate(song,lines))
}

/** Map one catalog result to the recording, falling back to ordinary LRC when detailed word cues are invalid. */
export function fromHit(song:Song, hit:LyricHit, offset=0) {
  if (hit.lines?.length) {
    try { return mapLines(song,hit.lines,offset) }
    catch (e) { if (!isTimed(hit.lyrics)) throw e }
  }
  if (isTimed(hit.lyrics)) return mapLines(song,readLrc(hit.lyrics,song.duration),offset)
  const phrases=align(song,hit.lyrics)
  return offset ? mapLines(song,phrases,offset) : phrases
}

/** Describe the actual timing available after validation, including estimated mapping of untimed text. */
export function timing(phrases:Phrase[], timed:boolean):LyricInfo['timing'] {
  return phrases.some(p=>p.words?.length) ? 'word' : timed ? 'line' : 'estimated'
}

/** Retain the complete guide when new line boundaries clip or split the recording's notes. */
export function withGuide(song:Song,phrases:Phrase[]):Song {
  const source=song.guide??song.phrases.flatMap(p=>p.notes)
  const visible=phrases.flatMap(p=>p.notes)
  const needsCopy=source.length && (source.length!==visible.length ||
    source.some((n,i)=>n.start!==visible[i].start || n.end!==visible[i].end))
  return {...song,phrases,guide:needsCopy ? source : undefined}
}

/** Apply note corrections to the underlying guide before reassigning the edited phrases. */
export function correctedGuide(song:Song, phrases:Phrase[]):Song {
  if (!song.guide || phrases===song.phrases) return {...song,phrases}
  const edits=phrases.flatMap((p,i)=>p.notes.filter((n,j)=>n.midi!==song.phrases[i].notes[j].midi))
  const guide=song.guide.map(n=>{
    const edit=edits.find(e=>n.start<e.end && n.end>e.start)
    return edit ? {...n,midi:edit.midi} : n
  })
  const next={...song,guide}
  return {...next,phrases:mapLines({...next,phrases:[]},phrases)}
}

/** Keep old takes for review while avoiding reuse of scores for a different time range or melody. */
export function remap(entry:Entry,song:Song,lyrics?:LyricInfo):Entry {
  const prior=entry.song.phrases
  const changed=prior.length!==song.phrases.length || song.phrases.some((p,i)=>
    p.start!==prior[i].start || p.end!==prior[i].end || JSON.stringify(p.notes)!==JSON.stringify(prior[i].notes))
  return {...entry,song,lyrics,mapRevision:(entry.mapRevision??0)+(changed?1:0)}
}

/** Replace an entry's guide and piano part with sheet music aligned to its recording. */
export function applyScore(entry:Entry, aligned:ReturnType<typeof alignScore>):Entry {
  const song=withGuide({...entry.song,bpm:aligned.bpm,guide:aligned.guide,accompaniment:aligned.accompaniment,
    score:aligned.scoreInfo,phrases:[]},aligned.phrases)
  return {...remap(entry,song,entry.lyrics),method:'score',pendingScore:undefined}
}

/**
 * Take notes that fall where nobody sings out of the lines, so solos show no guide. A sheet music piano still plays them.
 * vocal must be separated from the music.
 */
export function markRests(entry:Entry, vocal:Float32Array):Entry {
  const {song}=entry
  const rests=voiceRests(vocal,song.phrases.filter(p=>p.text.trim()).map(p=>p.start))
  // Notes can sit up to 0.25 s off the voice, so a note that close to the singing may be sung.
  const resting=(n:Note)=>rests.some(r=>n.start>=r.start+.25 && n.end<=r.end-.25)
  const source=song.guide??song.phrases.flatMap(p=>p.notes)
  if (!source.some(n=>!n.unsung && resting(n))) return entry
  const guide=source.map(n=>resting(n) ? {...n,unsung:true} : n)
  // Without lyrics the lines come from the notes, so a line with neither has nothing to practice.
  const phrases=song.phrases.map(p=>({...p,notes:p.notes.filter(n=>!resting(n))})).filter(p=>p.notes.length || p.text.trim())
  return remap(entry,withGuide({...song,guide},phrases),entry.lyrics)
}

/** Estimate the global lyric offset (in seconds) that best aligns timed lines to energy and onsets in a full mix. */
export function autoOffset(pcm:Float32Array, lines:readonly {start:number; end?:number; text:string}[], sampleHz=16000):number {
  const active=lines.filter(l=>l.text.trim())
  if (active.length<2 || pcm.length<sampleHz) return 0
  const duration=pcm.length/sampleHz
  const hop=Math.max(1,Math.round(sampleHz*.05))
  const frames=Math.floor(pcm.length/hop)
  if (frames<20) return 0
  const env=new Float64Array(frames)
  const onset=new Float64Array(frames)
  let prevSample=0, prevHp=0, meanEnv=0
  for (let f=0;f<frames;f++) {
    let sq=0
    const base=f*hop
    for (let k=0;k<hop;k++) {
      const s=pcm[base+k]!
      const hp=s-.94*prevSample
      const mid=.5*hp+.5*prevHp
      prevSample=s; prevHp=hp
      sq+=mid*mid
    }
    const v=Math.log1p(18*Math.sqrt(sq/hop))
    env[f]=v
    meanEnv+=v
    if (f>0 && v>env[f-1]!) onset[f]=v-env[f-1]!
  }
  meanEnv/=frames
  let absEnv=0
  for (let f=0;f<frames;f++) {
    env[f]-=meanEnv
    absEnv+=Math.abs(env[f]!)
  }
  // Reject silent or flat-envelope recordings so Sync to audio returns 0 instead of an arbitrary boundary lag.
  if (absEnv/frames<.012) return 0
  const prefix=new Float64Array(frames+1)
  for (let f=0;f<frames;f++) prefix[f+1]=prefix[f]!+env[f]!

  const spans=active.map((l,i)=>{
    const next=active[i+1]?.start ?? duration
    const chars=Math.max(1,Array.from(l.text.trim()).length)
    const win=Math.min(Math.max(.6,next-l.start),Math.min(5,Math.max(1,chars*.2)))
    const prevGap=i===0 ? 2 : l.start-active[i-1]!.start
    return {start:l.start,win,hasBreak:prevGap>=1.5}
  })
  const firstStart=spans[0]!.start
  const lastStart=spans[spans.length-1]!.start
  let bestStep=0, bestScore=-Infinity
  for (let step=-500;step<=500;step++) {
    const lag=step*.05
    if (firstStart+lag<-.5 || lastStart+lag>=duration-.3) continue
    let score=0
    for (const {start,win,hasBreak} of spans) {
      const a=Math.max(0,Math.min(frames-1,Math.round((start+lag)*20)))
      const b=Math.max(a+1,Math.min(frames,Math.round((start+lag+win)*20)))
      score+=(prefix[b]!-prefix[a]!)/(b-a)
      const peak=(onset[a]??0)+.5*((onset[a-1]??0)+(onset[a+1]??0))+.25*((onset[a-2]??0)+(onset[a+2]??0))
      score+=2.0*Math.min(.45,peak)
      if (hasBreak && a>=8 && a+8<=frames) {
        const pre=(prefix[a]!-prefix[a-8]!)/8
        const post=(prefix[a+8]!-prefix[a]!)/8
        if (post>pre) score+=.30*(post-pre)
      }
    }
    if (score>0) score*=1-.003*Math.abs(lag)
    if (score>bestScore) { bestScore=score; bestStep=step }
  }
  return Math.round(bestStep*5)/100 || 0
}

/** Measure the level of separated vocals every 20 ms, with the level of loud singing. */
function voiceLevels(vocal:Float32Array, sampleHz:number) {
  const hop=Math.round(sampleHz*.02)
  const levels=Array.from({length:Math.floor(vocal.length/hop)},(_,f)=>
    Math.sqrt(vocal.subarray(f*hop,(f+1)*hop).reduce((sum,x)=>sum+x*x,0)/hop))
  return {levels,loud:levels.toSorted((a,b)=>a-b)[Math.floor(levels.length*.9)] ?? 0}
}

/**
 * Find where nobody sings, as times in seconds. vocal must be separated from the music, and lineStarts are lyric line times.
 * The voice rests when it is 25 dB below loud singing for 2 s. An instrument that leaked into the vocals is as loud as a
 * voice but has few consonants: mostly under 0.4 a second in 23 annotated songs, against 0.6-2.4 while singing. So a stretch without
 * a line start also counts when it is 11 s longer than 2.5 s for each consonant in it.
 */
export function voiceRests(vocal:Float32Array, lineStarts:readonly number[], sampleHz=16000):{start:number;end:number}[] {
  const {levels,loud}=voiceLevels(vocal,sampleHz)
  if (loud<.01) return []
  const hop=Math.round(sampleHz*.02), frames=levels.length
  const rest=new Uint8Array(frames)
  const quiet=(f:number)=>levels[f]<loud*10**(-25/20)
  for (let f=0,from=0;f<=frames;f++) {
    if (f<frames && quiet(f)) continue
    if (f-from>=100) rest.fill(1,from,f)
    from=f+1
  }
  /** Check a 20 ms frame for a consonant such as s or sh, whose energy is mostly above 2.7 kHz. */
  const hisses=(f:number)=>{
    let change=0
    for (let k=Math.max(1,f*hop);k<(f+1)*hop;k++) change+=(vocal[k]-vocal[k-1])**2
    return levels[f]>loud*.01 && change>hop*levels[f]**2
  }
  // Without lyrics, a singer holding vowels could pass for an instrument.
  const stops=lineStarts.length ? [0,...lineStarts.map(t=>Math.round((t-.3)/.02)).filter(f=>f>0 && f<frames).sort((a,b)=>a-b),frames] : []
  for (let k=1,hiss=-9;k<stops.length;k++) {
    let from=stops[k-1], score=0, best=11, found:[number,number]|undefined
    for (let f=stops[k-1];f<stops[k];f++) {
      score+=.02
      if (hisses(f)) {
        if (f-hiss>4) score-=2.5
        hiss=f
      }
      if (score<=0) {score=0;from=f+1}
      else if (score>best) {best=score;found=[from,f+1]}
    }
    if (!found) continue
    // The last sung vowel can be held for seconds, so start where the sound first pauses for 0.2 s, or after 8 s.
    // The next vowel can come before its consonant, so stop 2 s early.
    let [start,end]=found
    if (start) for (start+=100;start<found[0]+400 && !levels.slice(start,start+10).every((_,i)=>quiet(start+i));) start++
    if (end<frames) end-=100
    rest.fill(1,start,Math.max(start,end))
  }
  const rests:{start:number;end:number}[]=[]
  for (let f=0;f<frames;f++) {
    if (!rest[f]) continue
    if (rest[f-1]) rests.at(-1)!.end=(f+1)*.02
    else rests.push({start:f*.02,end:(f+1)*.02})
  }
  return rests
}

/**
 * Measure how clearly a voice comes in at each 20 ms, from 0 to 1: louder in the next seconds than in the same time before.
 * vocal must be separated from the music. Returns nothing when it is close to silent.
 */
export function voiceRises(vocal:Float32Array, seconds:number, sampleHz=16000):number[] {
  const span=Math.round(seconds/.02)
  const {levels,loud}=voiceLevels(vocal,sampleHz)
  if (loud<.01) return []
  // Loudness from 0 (at least 20 dB below loud) to 1, summed so that any stretch can be averaged at once.
  const sums=[0]
  for (const level of levels) sums.push(sums.at(-1)!+Math.max(0,Math.min(1,1+Math.log10(level/loud+1e-9))))
  return levels.map((_,f)=>f<span || f+span>levels.length ? 0 : Math.max(0,sums[f+span]!-2*sums[f]!+sums[f-span]!)/span)
}

/**
 * Return the shift in seconds that best puts line starts where the singer comes in, or undefined unless one shift clearly wins.
 * vocal must be separated from the music. A singer comes in where the voice gets louder and stays louder for 0.6 s.
 */
export function vocalOffset(vocal:Float32Array, lines:readonly {start:number; text:string}[], sampleHz=16000):number|undefined {
  const starts=lines.filter(l=>l.text.trim()).map(l=>l.start)
  if (starts.length<6) return undefined
  const rises=voiceRises(vocal,.6,sampleHz)
  // Catalog lines are rarely exact, so a rise also counts, less and less, up to 0.45 s away.
  const near=Array.from({length:45},(_,i)=>Math.exp(-(((i-22)*.02/.15)**2)/2))
  const entrances=rises.map((_,f)=>Math.max(...near.map((weight,i)=>weight*(rises[f+i-22] ?? 0))))
  const mean=entrances.reduce((sum,x)=>sum+x,0)/entrances.length
  const spread=Math.sqrt(entrances.reduce((sum,x)=>sum+(x-mean)**2,0)/entrances.length)
  if (!spread) return undefined
  /** Score how far the line starts sit above randomly placed ones after this shift, in standard errors. */
  const score=(shift:number)=>starts.reduce((sum,start)=>
    sum+(entrances[Math.round((start+shift)/.02)] ?? 0)-mean,0)/(spread*Math.sqrt(starts.length))
  const tries=Array.from({length:201},(_,i)=>{const shift=(i-100)/20;return {shift,score:score(shift)}})
  const best=tries.reduce((a,b)=>b.score>a.score ? b : a)
  const rival=Math.max(...tries.filter(t=>Math.abs(t.shift-best.shift)>.75).map(t=>t.score))
  return best.score>=5 && best.score>=rival+2.5 ? best.shift : undefined
}

/** Pull a line's start from time toward the clearest voice entrance within about 0.3 s. rises comes from voiceRises. */
export function snapToVoice(time:number, rises:readonly number[]):number {
  let best=.2, at=time
  for (let f=Math.ceil((time-.45)/.02);f<=(time+.45)/.02;f++) {
    const clear=(rises[f] ?? 0)*Math.exp(-(((f*.02-time)/.15)**2)/2)
    if (clear>best) {best=clear;at=f*.02}
  }
  return at
}

/**
 * Move lyric lines to the times a singer marked. A mark moves its line and the lines after it, up to the next mark.
 * The first marked line also moves the lines before it, so a single mark shifts the whole sheet.
 * A newer mark replaces older ones that it contradicts.
 */
export function retime(song:Song, marks:readonly LineMark[]):Song {
  const {phrases,duration}=song
  const kept=marks.reduce<LineMark[]>((old,mark)=>[...old.filter(m=>m.line<mark.line && m.time<mark.time),mark,
    ...old.filter(m=>m.line>mark.line && m.time>mark.time)],[])
  const stops=[{line:-1,time:0,from:0},...kept.map(m=>({...m,from:phrases[m.line].start})),
    {line:phrases.length,time:duration,from:duration}]
  const starts=phrases.map(p=>p.start)
  stops.slice(1).forEach((b,k)=>{
    const a=stops[k], lead=k ? a : b, shift=lead.time-lead.from
    const between=phrases.slice(a.line+1,b.line)
    // Lines that would run past the next mark or the song's edges are spread over the time that is left.
    const crowded=between.length>0 && (between[0].start+shift<a.time ||
      (b.time-b.from<shift && between.at(-1)!.start+shift>b.time-.3))
    between.forEach((p,i)=>{
      starts[a.line+1+i]=crowded ? a.time+(p.start-a.from)*(b.time-a.time)/(b.from-a.from) : p.start+shift
    })
    if (b.line<phrases.length) starts[b.line]=b.time
  })
  /** Round to 1 ms, so a line that ended where the next one starts still does. */
  const ms=(time:number)=>Math.round(time*1000)/1000
  return withGuide(song,mapLines(song,phrases.map((p,i)=>{
    const start=ms(starts[i]), moved=start-p.start
    const end=ms(Math.min(p.end+moved,starts[i+1] ?? duration))
    const words=end-start<p.end-p.start-.002 ? undefined : p.words?.map(w=>({...w,start:w.start+moved,end:w.end+moved}))
    return {start,end,text:p.text,words}
  })))
}

/** Suggest a shift for Sync to audio: the singer's entrances when they clearly fit, otherwise the energy estimate from pcm. */
export function audioOffset(pcm:Float32Array, lines:LyricLine[], vocal?:Float32Array):number {
  return (vocal && vocalOffset(vocal,lines)) ?? autoOffset(pcm,lines)
}

/** Check line times from the catalog or a file against the separated vocals once, moving every line when they are clearly early or late. */
export function syncLyrics(entry:Entry, vocal:Float32Array):Entry {
  const {song,lyrics}=entry
  if (!lyrics || !['LRCLIB','File'].includes(lyrics.source) || lyrics.timing!=='line') return entry
  // Songs saved before 2026-12-25 can be marked as checked although credits at the start, within reach of a shift, blocked it.
  const second=song.phrases[1]?.start ?? Infinity
  if (lyrics.synced && second>=5) return entry
  const shift=vocalOffset(vocal,song.phrases) ?? 0
  if (lyrics.synced && second+shift>=.05) return entry
  const checked={...lyrics,synced:true}
  // Catalog times are usually good to a few tenths of a second, so smaller differences are left alone.
  if (Math.abs(shift)>=.45) {
    /** Move a time and round it to 1 ms, so a line and a note that start together still do. */
    const move=(time:number)=>Math.round((time+shift)*1000)/1000
    try { return remap(entry,withGuide(song,mapLines(song,song.phrases.map(p=>({start:move(p.start),end:move(p.end),text:p.text})))),checked) }
    catch { /* A shift that pushes lines off the recording cannot be right. */ }
  }
  return {...entry,lyrics:checked}
}

/** Derive sub-line syllable cues and vocal end bounds from a 16 kHz audio or isolated-vocal envelope without altering word-sync metadata. */
export function withVocalCues(song:Song, pcm?:Float32Array, isIsolatedVocal=false, sampleHz=16000):Song {
  if (!pcm || pcm.length<sampleHz*.5 || !song.phrases.length) return song
  const hop=Math.max(1,Math.round(sampleHz*.02))
  const frameSec=hop/sampleHz
  const frames=Math.floor(pcm.length/hop)
  if (frames<10) return song

  // Band-pass to vocal formants (140-3800 Hz isolated, 300-3400 Hz mix) to ignore kick/bass and cymbals.
  const aHp=Math.exp(-2*Math.PI*(isIsolatedVocal?140:300)/sampleHz)
  const aLp=Math.exp(-2*Math.PI*(isIsolatedVocal?3800:3400)/sampleHz)
  const rawRms=new Float32Array(frames)
  let prevIn=0, hp=0, lp=0
  for (let f=0;f<frames;f++) {
    let sq=0
    const base=f*hop
    for (let k=0;k<hop;k++) {
      const x=pcm[base+k]!
      hp=aHp*(hp+x-prevIn)
      prevIn=x
      lp=(1-aLp)*hp+aLp*lp
      sq+=lp*lp
    }
    rawRms[f]=Math.sqrt(sq/hop)
  }
  const env=new Float32Array(frames)
  const salience=new Float32Array(frames)
  for (let f=0;f<frames;f++) {
    const sm=(f>0?.25*rawRms[f-1]!:.25*rawRms[f]!)+.5*rawRms[f]!+(f+1<frames?.25*rawRms[f+1]!:.25*rawRms[f]!)
    env[f]=Math.log1p(22*sm)
  }
  for (let f=1;f<frames-1;f++) {
    const pre=Math.min(env[f-1]!,env[Math.max(0,f-2)]!)
    const hi=Math.max(env[f]!,env[Math.min(frames-1,f+1)]!)
    const post=(env[Math.min(frames-1,f+1)]!+env[Math.min(frames-1,f+2)]!+env[Math.min(frames-1,f+3)]!)/3
    // Attenuate brief snare/percussion spikes on full mixes while preserving sustained vowel attacks.
    const sustain=isIsolatedVocal ? 1 : (post>=pre+.45*(hi-pre) ? 1 : .25)
    salience[f]=Math.max(0,hi-pre)*sustain
  }

  /** Compute average envelope energy over `[t0, t1]` seconds. */
  const meanEnv=(t0:number, t1:number)=>{
    const a=Math.max(0,Math.min(frames-1,Math.floor(t0/frameSec)))
    const b=Math.max(a+1,Math.min(frames,Math.ceil(t1/frameSec)))
    let s=0
    for (let i=a;i<b;i++) s+=env[i]!
    return s/(b-a)
  }
  const tempo=song.bpm && Number.isFinite(song.bpm) && song.bpm>0 ? Math.min(200,Math.max(50,song.bpm)) : 108
  const beatSec=60/tempo

  const phrases=song.phrases.map(p=>{
    if (!p.text.trim()) return p
    if (p.words?.length) {
      const end=p.words[p.words.length-1]!.end
      return p.cues===undefined && p.singEnd===end ? p : {...p,cues:undefined,singEnd:end}
    }
    const {units,expected,max}=expectedPhraseSpan(p.text,song.bpm)
    const winEnd=Math.min(p.end,p.start+max)
    const f0=Math.max(0,Math.min(frames-1,Math.floor(p.start/frameSec)))
    const f1=Math.max(f0,Math.min(frames,Math.ceil(winEnd/frameSec)))
    if (f1-f0<6) return p

    const slice=Array.from(env.subarray(f0,f1)).sort((a,b)=>a-b)
    const floor=slice[Math.floor(slice.length*.15)]!
    const peak=slice[Math.floor(slice.length*.85)]!
    const inner=f1-f0>4 ? Array.from(env.subarray(f0+1,f1-1)).sort((a,b)=>a-b) : slice
    const innerSpread=inner[Math.floor(inner.length*.85)]!-inner[Math.floor(inner.length*.15)]!
    if (peak-floor<.045 || innerSpread<.045) return p

    const startThresh=floor+(isIsolatedVocal?.22:.30)*(peak-floor)
    const maxLeadFrames=Math.min(f1-3,f0+Math.round(Math.min(1.1,(winEnd-p.start)*.28)/frameSec))
    let singStart=p.start
    for (let f=f0;f<=maxLeadFrames;f++) {
      if (env[f]!>=startThresh && env[f+1]!>=startThresh && env[f+2]!>=startThresh) {
        singStart=Math.max(p.start,(f-1)*frameSec)
        break
      }
    }
    // Guard against a previous line's held vowel spilling across p.start before a breath valley and real re-attack.
    // A voice that only just began before p.start is this line's own first syllable.
    const heldFrames=Math.round(.25/frameSec)
    const heldIn=f0>=heldFrames && env.subarray(f0-heldFrames,f0+1).every(e=>e>=startThresh)
    if (heldIn && winEnd-p.start>=2.0 && maxLeadFrames-f0>=8) {
      for (let v=f0+4;v<=maxLeadFrames-2;v++) {
        if (env[v]!>=floor+.48*(peak-floor)) continue
        for (let r=v+1;r<=Math.min(maxLeadFrames,v+6);r++) {
          if (env[r]!>=startThresh && env[r+1]!>=startThresh && salience[r]!>=.035) {
            const cand=Math.max(p.start,(r-1)*frameSec)
            if (winEnd-cand>=Math.max(.8,units*.22)) singStart=cand
            v=maxLeadFrames
            break
          }
        }
      }
    }

    const minEndSec=Math.min(winEnd-.08,Math.max(singStart+Math.max(.32,units*.14),p.start+Math.min(winEnd-p.start,expected)*.38))
    const minEndFrame=Math.max(f0+2,Math.min(f1-1,Math.round(minEndSec/frameSec)))
    let singEnd=winEnd
    if (isIsolatedVocal) {
      const endThresh=Math.max(.05,floor+.18*(peak-floor))
      // Detect a deep inter-line silence gap (>= 1.05s) followed only by a short (<= 1.25s) trailing ad-lib/pickup.
      const minGapFrames=Math.round(1.05/frameSec)
      const minPhraseEndF=Math.max(minEndFrame,Math.round((singStart+Math.max(.55,expected*.55))/frameSec))
      let gapCut=-1
      let silentRun=0
      let gapMin=Infinity
      for (let f=minPhraseEndF;f<f1;f++) {
        const ef=env[f]!
        if (ef<endThresh) {
          silentRun++
          if (ef<gapMin) gapMin=ef
        } else {
          if (silentRun>=minGapFrames && gapMin<floor+.14*(peak-floor)) {
            const gapStart=f-silentRun
            const postSpan=(f1-f)*frameSec
            let preSum=0, preN=0
            for (let k=f0;k<gapStart;k++) if (env[k]!>=endThresh) { preSum+=env[k]!; preN++ }
            let postSum=0, postN=0
            for (let k=f;k<f1;k++) if (env[k]!>=endThresh) { postSum+=env[k]!; postN++ }
            const preMean=preN ? preSum/preN : 0
            const postMean=postN ? postSum/postN : 0
            if (preN>=20 && postSpan<=1.35 && (postN<=preN*.75 || postMean<preMean*.85)) {
              gapCut=gapStart
              break
            }
          }
          silentRun=0
          gapMin=Infinity
        }
      }
      if (gapCut>=minEndFrame) {
        singEnd=Math.min(winEnd,(gapCut+1)*frameSec)
      } else {
        // Ignore a brief <= 160ms pre-next-line breath/pickup hugging winEnd when preceded by >= 240ms of silence.
        let scanFrom=f1-1
        let tailActive=0
        while (scanFrom>=minEndFrame && env[scanFrom]!>=endThresh && tailActive<=8) {
          tailActive++
          scanFrom--
        }
        let preQuiet=0
        for (let k=scanFrom;k>=minEndFrame && env[k]!<endThresh && preQuiet<12;k--) preQuiet++
        const startBack=tailActive>0 && tailActive<=8 && preQuiet>=12 ? scanFrom : f1-1
        for (let f=startBack;f>=minEndFrame;f--) {
          if (env[f]!>=endThresh && env[f-1]!>=endThresh) {
            singEnd=Math.min(winEnd,(f+2)*frameSec)
            break
          }
        }
      }
    } else if (p.end-p.start>max) {
      const searchStart=Math.max(minEndFrame,Math.round((p.start+expected*.72)/frameSec))
      let bestValley=Infinity, bestAt=-1
      for (let f=searchStart;f<=f1-8;f++) {
        let s=0
        for (let k=0;k<8;k++) s+=env[f+k]!
        const m=s/8
        if (m<bestValley) { bestValley=m; bestAt=f }
      }
      singEnd=bestAt>=0 && bestValley<floor+.45*(peak-floor)
        ? Math.max(minEndSec,bestAt*frameSec)
        : Math.min(winEnd,singStart+expected*1.15)
    } else {
      const endThresh=floor+.22*(peak-floor)
      // If the trailing 240ms is quiet, allow trimming longer instrumental fills back to minEndFrame.
      let quietTail=f1-minEndFrame>12
      if (quietTail) {
        for (let f=f1-12;f<f1;f++) if (env[f]!>=endThresh) { quietTail=false; break }
      }
      const backLimit=quietTail ? minEndFrame : Math.max(minEndFrame,f1-Math.round(Math.min(.85,(winEnd-singStart)*.25)/frameSec))
      for (let f=f1-1;f>=backLimit;f--) {
        if (env[f]!>=endThresh && env[f-1]!>=endThresh) {
          singEnd=Math.min(winEnd,(f+2)*frameSec)
          break
        }
      }
    }
    singEnd=Math.min(winEnd,Math.max(singStart+Math.min(.25,(winEnd-singStart)*.8),singEnd))

    const {tokens:rawTokens,isCjk}=tokenizeLyric(p.text)
    type Unit={text:string;weight:number;syl:number}
    const clauses:Unit[][]=[]
    let curClause:Unit[]=[]
    for (let i=0;i<rawTokens.length;i++) {
      const tok=rawTokens[i]!
      if (tok.isSpace) {
        if (curClause.length) {
          const lastUnit=curClause[curClause.length-1]!
          lastUnit.text+=' '
          // Split clauses on spaces for CJK (clause breaks) or after explicit clause punctuation in Latin scripts;
          // keep ordinary Latin word spaces inside one clause so the Monotonic DP aligns every word to vocal onsets.
          if (isCjk || /[,;:!?—–]\s$/.test(lastUnit.text)) {
            clauses.push(curClause)
            curClause=[]
          }
        }
      } else {
        curClause.push({text:tok.text,weight:Math.max(.001,tok.end-tok.start),syl:Math.max(1,syllableCount(tok.text))})
      }
    }
    if (curClause.length) clauses.push(curClause)
    if (!clauses.length) return p

    const clauseWeights=clauses.map(c=>c.reduce((s,u)=>s+u.weight,0))
    const totalWeight=clauseWeights.reduce((a,b)=>a+b,0)
    const span=singEnd-singStart
    const bounds:{start:number;end:number}[]=clauses.map(()=>({start:singStart,end:singEnd}))
    let weightAcc=0
    for (let c=0;c<clauses.length;c++) {
      const wStart=weightAcc/totalWeight
      weightAcc+=clauseWeights[c]!
      const wEnd=weightAcc/totalWeight
      bounds[c]={start:singStart+wStart*span,end:singStart+wEnd*span}
    }
    if (clauses.length>1 && span>=1.6) {
      const lineMean=meanEnv(singStart,singEnd)
      for (let c=0;c<clauses.length-1;c++) {
        const nom=bounds[c]!.end
        const rad=span*.22
        const s0=Math.max(Math.ceil((bounds[c]!.start+.28)/frameSec),Math.floor((nom-rad)/frameSec))
        const s1=Math.min(Math.floor((bounds[c+1]!.end-.28)/frameSec),Math.ceil((nom+rad)/frameSec))
        if (s1-s0<6) continue
        let bestMean=Infinity, bestF=-1
        for (let f=s0;f<=s1-6;f++) {
          let s=0
          for (let k=0;k<6;k++) s+=env[f+k]!
          const m=s/6
          if (m<bestMean) { bestMean=m; bestF=f }
        }
        if (bestF>=0 && bestMean<lineMean*.76) {
          const cap=Math.min(lineMean*.82,bestMean+.08)
          let left=bestF, right=bestF+6
          while (left>s0 && env[left-1]!<=cap && (right-left)*frameSec<.65) left--
          while (right<s1 && env[right]!<=cap && (right-left)*frameSec<.65) right++
          const gapStart=Math.max(bounds[c]!.start+.25,left*frameSec)
          const gapEnd=Math.min(bounds[c+1]!.end-.25,Math.max(gapStart+.14,right*frameSec))
          if (gapEnd>gapStart+.08) {
            bounds[c]!.end=gapStart
            bounds[c+1]!.start=gapEnd
          }
        }
      }
    }

    const cues:LyricWord[]=[]
    for (let c=0;c<clauses.length;c++) {
      const clauseUnits=clauses[c]!
      const {start:cStart,end:cEnd}=bounds[c]!
      const cSpan=Math.max(.08,cEnd-cStart)
      const n=clauseUnits.length
      if (n===1) {
        cues.push({text:clauseUnits[0]!.text,start:cStart,end:cEnd})
        continue
      }
      const cf0=Math.max(0,Math.min(frames-2,Math.round(cStart/frameSec)))
      const cf1=Math.max(cf0+2,Math.min(frames,Math.round(cEnd/frameSec)))
      const M=cf1-cf0
      const minF=Math.max(2,Math.min(6,Math.floor(M/(n*2.4))))
      if (M<n*2 || M<n*minF) {
        const wSum=clauseUnits.reduce((s,u)=>s+u.weight,0)
        let acc=0
        for (let i=0;i<n;i++) {
          const a=cStart+(acc/wSum)*cSpan
          acc+=clauseUnits[i]!.weight
          const b=i===n-1 ? cEnd : cStart+(acc/wSum)*cSpan
          cues.push({text:clauseUnits[i]!.text,start:a,end:b})
        }
        continue
      }

      const locSal=new Float64Array(M)
      let maxSal=.025
      for (let i=0;i<M;i++) {
        const v=salience[cf0+i]!
        locSal[i]=v
        if (v>maxSal) maxSal=v
      }
      for (let i=0;i<M;i++) locSal[i]! /= maxSal
      for (let ni=0;ni<p.notes.length;ni++) {
        const note=p.notes[ni]!
        if (note.midi<36 || note.start<cStart || note.start>=cEnd) continue
        const prevNote=p.notes[ni-1]
        const bonus=!prevNote || Math.abs(note.midi-prevNote.midi)>=.7 ? .55 : .22
        const idx=Math.round((note.start-cStart)/frameSec)
        for (let d=-1;d<=1;d++) {
          const k=idx+d
          if (k>=0 && k<M) locSal[k]=Math.min(1.3,locSal[k]!+bonus*(d===0?1:.5))
        }
      }

      const envPref=new Float64Array(M+1)
      const locEnv=new Float64Array(M)
      for (let i=0;i<M;i++) {
        const e=env[Math.min(frames-1,cf0+i)]!
        locEnv[i]=e
        envPref[i+1]=envPref[i]!+e
      }
      const silentCut=floor+.16*(peak-floor)
      const voicedCut=floor+.35*(peak-floor)
      const tailVoicedCut=floor+.30*(peak-floor)

      const sylSum=clauseUnits.reduce((s,u)=>s+u.syl,0)
      const pulse=Math.min(cSpan/Math.max(1,sylSum),beatSec*.92)
      const dp=Array.from({length:n+1},()=>new Float64Array(M+1).fill(-1e9))
      const back=Array.from({length:n+1},()=>new Int32Array(M+1))
      dp[0]![0]=0
      for (let k=0;k<n;k++) {
        const isLast=k===n-1
        const target=Math.max(minF*frameSec,pulse*clauseUnits[k]!.syl)
        const maxStep=Math.max(minF+2,Math.round(Math.min(cSpan,Math.max(2.6,target*6.0))/frameSec))
        const iMax=M-(n-k)*minF
        const prevRow=dp[k]!
        const nextRow=dp[k+1]!
        const nextBack=back[k+1]!
        for (let i=k*minF;i<=iMax;i++) {
          const baseScore=prevRow[i]!
          if (baseScore<-1e8) continue
          const silentOnset=k>0 && locEnv[i]!<silentCut ? .85 : 0
          const onBonus=k===0 ? 0 : 1.05*locSal[i]!-silentOnset
          const jMin=isLast ? M : i+minF
          const jMax=isLast ? M : Math.min(M-(n-1-k)*minF,i+maxStep)
          let interiorMaxSal=0
          for (let j=jMin;j<=jMax;j++) {
            if (!isLast && j-2>=i+4) {
              const sVal=locSal[j-2]!
              if (sVal>interiorMaxSal) interiorMaxSal=sVal
            }
            const dur=(j-i)*frameSec
            let pen=0
            if (!isLast) {
              const d1=Math.log(dur/target)**2
              const dHalf=Math.log(dur/(target*.52))**2+.16
              pen=.95*Math.min(d1,dHalf)
              if (dur>target*1.25 && j-i>3) {
                const meanIn=(envPref[j]!-envPref[i+1]!)/(j-i-1)
                // Allow sustained non-final vowels when voicing stays active with no internal syllable attack.
                if (meanIn>=voicedCut && interiorMaxSal<.32) pen*=.10
              }
            } else {
              if (dur<target*.4) pen=(target*.4-dur)*4
              else if (dur>target*1.45) {
                const tMid=Math.min(j-1,i+Math.floor((j-i)*.55))
                const tailEnv=(envPref[j]!-envPref[tMid]!)/Math.max(1,j-tMid)
                if (tailEnv<tailVoicedCut) pen=(dur-target*1.45)*.9
              }
            }
            const score=baseScore+onBonus-pen
            if (score>nextRow[j]!) {
              nextRow[j]=score
              nextBack[j]=i
            }
          }
        }
      }

      const cuts=new Int32Array(n+1)
      cuts[n]=M
      for (let k=n;k>=1;k--) cuts[k-1]=back[k]![cuts[k]!]!
      const times=new Float64Array(n+1)
      times[0]=cStart
      times[n]=cEnd
      for (let i=1;i<n;i++) {
        const rawT=(cf0+cuts[i]!)*frameSec
        times[i]=Math.min(cEnd-(n-i)*.002,Math.max(times[i-1]!+.002,rawT))
      }
      for (let i=0;i<n;i++) cues.push({text:clauseUnits[i]!.text,start:times[i]!,end:times[i+1]!})
    }
    return {...p,cues,singEnd}
  })
  return {...song,phrases}
}
