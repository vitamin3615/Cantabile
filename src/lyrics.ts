import type { LyricHit, LyricInfo, LyricLine, LyricWord, Phrase, Song } from './types'
import type { Entry } from './lesson'
import { expectedPhraseSpan, tokenizeLyric } from './Karaoke'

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

/** Repartition the song guide around timed lyrics. Positive offsets move the lyrics later than the audio. */
export function mapLines(song:Song, lines:LyricLine[], offset=0):Phrase[] {
  if (!lines.length) throw new Error('No sung lines were found.')
  const starts=lines.map(line=>Math.max(0,line.start+offset))
  const unchanged=lines.length===song.phrases.length && starts.every((s,i)=>Math.abs(s-song.phrases[i].start)<=.0051)
  const notes=song.guide??song.phrases.flatMap(p=>p.notes)
  let cursor=0
  return lines.map((line,i)=>{
    const original=unchanged ? song.phrases[i] : undefined
    const start=original?.start ?? starts[i]
    const next=starts[i+1] ?? song.duration
    const stop=line.end===undefined ? original?.end ?? next : line.end+offset
    const end=Math.min(stop,song.duration,original && line.end===undefined ? original.end : next)
    if (!Number.isFinite(start+end) || end-start<.05 || starts[i]>=song.duration) throw new Error(badTime)
    const text=line.text.trim()
    const words=line.words?.length ? line.words.map(w=>({...w,start:Math.max(start,w.start+offset),end:Math.min(end,w.end+offset)})) :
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
  const notes=song.guide??song.phrases.flatMap(p=>p.notes)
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
  if (isTimed(lyrics)) return mapLines(song,readLrc(lyrics,song.duration))
  const lines=lyrics.split(/\r\n?|\n/).map(l=>l.trim()).filter(l=>l && !/^\[[a-z]+:/i.test(l))
  if (!lines.length) return song.phrases.map(({words:_w,cues:_c,singEnd:_s,...p})=>({...p,text:''}))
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

/** Score candidate global lyric offsets against vocal energy and onsets in pcm, returning best lag and confidence metrics. */
function scoreOffset(pcm:Float32Array, lines:readonly {start:number; end?:number; text:string}[], sampleHz=16000) {
  const active=lines.filter(l=>l.text.trim())
  if (active.length<2 || pcm.length<sampleHz) return {lag:0,bestPerLine:0,zeroPerLine:0,count:active.length}
  const duration=pcm.length/sampleHz
  const hop=Math.max(1,Math.round(sampleHz*.05))
  const frames=Math.floor(pcm.length/hop)
  if (frames<20) return {lag:0,bestPerLine:0,zeroPerLine:0,count:active.length}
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
  for (let f=0;f<frames;f++) env[f]-=meanEnv
  const prefix=new Float64Array(frames+1)
  for (let f=0;f<frames;f++) prefix[f+1]=prefix[f]!+env[f]!

  const spans=active.map((l,i)=>{
    const next=active[i+1]?.start ?? duration
    const chars=Math.max(1,Array.from(l.text.trim()).length)
    const win=Math.min(Math.max(.6,next-l.start),Math.min(5,Math.max(1,chars*.2)))
    return {start:l.start,win}
  })
  const firstStart=spans[0]!.start
  const lastStart=spans[spans.length-1]!.start
  let bestStep=0, bestScore=-Infinity, zeroScore=0
  for (let step=-500;step<=500;step++) {
    const lag=step*.05
    if (firstStart+lag<-.5 || lastStart+lag>=duration-.3) continue
    let score=0
    for (const {start,win} of spans) {
      const a=Math.max(0,Math.min(frames-1,Math.round((start+lag)*20)))
      const b=Math.max(a+1,Math.min(frames,Math.round((start+lag+win)*20)))
      score+=(prefix[b]!-prefix[a]!)/(b-a)
      const peak=(onset[a]??0)+.5*((onset[a-1]??0)+(onset[a+1]??0))+.25*((onset[a-2]??0)+(onset[a+2]??0))
      score+=2.2*peak
    }
    if (score>0) score*=1-.003*Math.abs(lag)
    if (step===0) zeroScore=score
    if (score>bestScore) { bestScore=score; bestStep=step }
  }
  const lag=Math.round(bestStep*5)/100 || 0
  return {lag,bestPerLine:bestScore/spans.length,zeroPerLine:zeroScore/spans.length,count:spans.length}
}

/** Estimate the global lyric offset (in seconds) that best aligns timed lines to vocal energy and onsets in pcm. */
export function autoOffset(pcm:Float32Array, lines:readonly {start:number; end?:number; text:string}[], sampleHz=16000):number {
  return scoreOffset(pcm,lines,sampleHz).lag
}

/** Return a global lyric offset for automatic import only when a clear shift beats zero offset with high confidence. */
export function verifiedAutoOffset(pcm:Float32Array, lines:readonly {start:number; end?:number; text:string}[], sampleHz=16000):number {
  const {lag,bestPerLine,zeroPerLine,count}=scoreOffset(pcm,lines,sampleHz)
  if (count<6 || Math.abs(lag)<.45 || Math.abs(lag)>4.5) return 0
  if (bestPerLine<=.15 || bestPerLine<Math.max(zeroPerLine+.10,zeroPerLine*1.35)) return 0
  return lag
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
  const onset=new Float32Array(frames)
  for (let f=0;f<frames;f++) {
    const sm=(f>0?.25*rawRms[f-1]!:.25*rawRms[f]!)+.5*rawRms[f]!+(f+1<frames?.25*rawRms[f+1]!:.25*rawRms[f]!)
    env[f]=Math.log1p(22*sm)
    if (f>0 && env[f]!>env[f-1]!) onset[f]=env[f]!-env[f-1]!
  }

  /** Compute average envelope energy over `[t0, t1]` seconds. */
  const meanEnv=(t0:number, t1:number)=>{
    const a=Math.max(0,Math.min(frames-1,Math.floor(t0/frameSec)))
    const b=Math.max(a+1,Math.min(frames,Math.ceil(t1/frameSec)))
    let s=0
    for (let i=a;i<b;i++) s+=env[i]!
    return s/(b-a)
  }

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

    const minEndSec=Math.min(winEnd-.08,Math.max(singStart+Math.max(.32,units*.14),p.start+Math.min(winEnd-p.start,expected)*.38))
    const minEndFrame=Math.max(f0+2,Math.min(f1-1,Math.round(minEndSec/frameSec)))
    let singEnd=winEnd
    if (isIsolatedVocal) {
      const endThresh=Math.max(.05,floor+.18*(peak-floor))
      for (let f=f1-1;f>=minEndFrame;f--) {
        if (env[f]!>=endThresh && env[f-1]!>=endThresh) {
          singEnd=Math.min(winEnd,(f+2)*frameSec)
          break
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
    singEnd=Math.max(singStart+.25,Math.min(winEnd,singEnd))

    const rawTokens=tokenizeLyric(p.text).tokens
    type Unit={text:string;weight:number}
    const clauses:Unit[][]=[]
    let curClause:Unit[]=[]
    for (let i=0;i<rawTokens.length;i++) {
      const tok=rawTokens[i]!
      if (tok.isSpace) {
        if (curClause.length) {
          curClause[curClause.length-1]!.text+=' '
          clauses.push(curClause)
          curClause=[]
        }
      } else {
        curClause.push({text:tok.text,weight:Math.max(.001,tok.end-tok.start)})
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
      const units=clauses[c]!
      const {start:cStart,end:cEnd}=bounds[c]!
      const cSpan=Math.max(.08,cEnd-cStart)
      const n=units.length
      if (n===1) {
        cues.push({text:units[0]!.text,start:cStart,end:cEnd})
        continue
      }
      const wSum=units.reduce((s,u)=>s+u.weight,0)
      const seedEnd:number[]=[]
      let acc=0
      for (const u of units) { acc+=u.weight; seedEnd.push(cStart+(acc/wSum)*cSpan) }
      const envWeights=units.map((u,idx)=>{
        const a=idx===0?cStart:seedEnd[idx-1]!
        const b=seedEnd[idx]!
        return Math.max(.05,meanEnv(a,b)-floor*.8)
      })
      const eSum=envWeights.reduce((a,b)=>a+b,0)
      const blended=units.map((u,idx)=>.55*(u.weight/wSum)+.45*(envWeights[idx]!/eSum))
      const bSum=blended.reduce((a,b)=>a+b,0)
      const cuts=[cStart]
      let bAcc=0
      for (let i=0;i<n-1;i++) {
        bAcc+=blended[i]!/bSum
        cuts.push(cStart+bAcc*cSpan)
      }
      cuts.push(cEnd)
      const minTok=Math.min(.07,cSpan/(n*2))
      for (let i=1;i<n;i++) {
        const nom=cuts[i]!
        const lo=Math.max(cuts[i-1]!+minTok,nom-.08)
        const hi=Math.min(cuts[i+1]!-minTok,nom+.08)
        if (hi<=lo) continue
        const a=Math.max(0,Math.floor(lo/frameSec))
        const b=Math.min(frames-1,Math.ceil(hi/frameSec))
        let bestOn=0, bestAt=nom
        for (let f=a;f<=b;f++) {
          if (onset[f]!>bestOn) { bestOn=onset[f]!; bestAt=f*frameSec }
        }
        if (bestOn>.015) cuts[i]=Math.max(lo,Math.min(hi,bestAt))
      }
      for (let i=0;i<n;i++) cues.push({text:units[i]!.text,start:cuts[i]!,end:cuts[i+1]!})
    }
    return {...p,cues,singEnd}
  })
  return {...song,phrases}
}
