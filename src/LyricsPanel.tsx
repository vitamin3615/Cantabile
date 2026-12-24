import { useEffect, useRef } from 'react'
import { AudioLines, Check, MapPin, RotateCcw, Timer } from 'lucide-react'
import { clock } from './lesson'
import { Karaoke, lyricProgress } from './Karaoke'
import { STEADY } from './lineProgress'
import { timeTag } from './lyrics'
import type { LineProgress, LineProgressRow } from './lineProgress'
import type { LineMark, LineResult, LyricInfo, Phrase, Song } from './types'

const syncLabel={word:'Word sync',line:'Line sync',estimated:'Estimated timing'}
const stateLabel={new:'Untried',practiced:'Practiced',steady:'Steady',review:'Review'}

/** Describe the latest independent score for a line. Unguided lines show only measured coverage. */
export function lineScore(result:LineResult) {
  return [result.pitch===null?'':Math.round(result.pitch)+'% pitch',
    result.timing===null?'':Math.round(result.timing)+'% timing',
    Math.round(result.coverage)+'% coverage'].filter(Boolean).join(' · ')
}

/** Summarize the attempts and latest score for one row in the learner's current key. */
function resultLabel(row:LineProgressRow) {
  const takes=row.tries===1?'1 take':row.tries+' takes'
  return row.latest ? stateLabel[row.state]+' · '+takes+' · '+lineScore(row.latest) : 'Not practiced'
}

/** Identify which measurement needs attention, including when pitch is accurate but timing is late. */
function badge(row:LineProgressRow) {
  const scores=row.latest!
  if (scores.pitch===null) return 'Sung'
  if (row.state==='review') {
    const candidates=[{name:'Pitch',value:scores.pitch,target:STEADY.pitch},
      {name:'Timing',value:scores.timing??100,target:STEADY.timing},{name:'Coverage',value:scores.coverage,target:STEADY.coverage}]
    const lowest=candidates.sort((a,b)=>(b.target-b.value)-(a.target-a.value))[0]
    return lowest.name+' '+Math.round(lowest.value)+'%'
  }
  return Math.round(scores.pitch)+'%'
}

/** Lyric timing in progress. original holds the saved lines, and marks hold the starts the singer has clicked. */
export interface TimingFix {
  marks:LineMark[]; original:Phrase[]; scored:boolean
  undo:()=>void; nudge:(seconds:number)=>void; save:()=>void; cancel:()=>void
}

/** Say what the latest mark did, or what to do next when nothing is marked yet. */
function fixStatus({marks,original}:TimingFix, phrases:Phrase[], playing:boolean) {
  const next=playing ? 'click it the moment it starts.' : 'click it to hear it.'
  if (!marks.length) return playing ? 'Click a line the moment you hear it start. All lines move with it.' :
    'Press Listen, or click a line to hear it.'
  const {line}=marks.at(-1)!
  const shifts=phrases.map((p,i)=>p.start-original[i].start), shift=shifts[line]
  const which=shifts.every(s=>Math.abs(s-shift)<.02) ? 'All lines' : line===phrases.length-1 ? 'Last line' : 'Line '+(line+1)+' and after'
  return (Math.abs(shift)<.05 ? which+' left in place.' :
    which+' moved '+Math.abs(shift).toFixed(1)+' s '+(shift<0?'earlier':'later')+'.')+' If a later line is off, '+next
}

/** Display the current key's cumulative scores and follow the studio playhead through the lesson. */
export function LyricsPanel({song,info,notice,progress,current,first,last,time,locked,following,fix,startFix,select}:{
  song:Song; info?:LyricInfo; notice?:string; progress:LineProgress; current:number; first:number; last:number
  time:number; locked:boolean; following:boolean; fix?:TimingFix; startFix?:()=>void; select:(index:number,solo?:boolean)=>void
}) {
  const active=useRef<HTMLButtonElement>(null)
  const {rows,practiced,steady,review}=progress
  const count=rows.length
  const elapsed=lyricProgress(song.phrases[current],time,song.bpm)
  const position=100*(current+elapsed)/count
  const suggested=review??rows.findIndex(r=>!r.tries)
  const guided=song.phrases.some(p=>p.notes.length)
  useEffect(()=>{
    const row=active.current, list=row?.parentElement
    if (!row || !list) return
    const top=row.offsetTop-list.scrollTop
    if (top<0 || top+row.offsetHeight>list.clientHeight)
      list.scrollTop=row.offsetTop-(list.clientHeight-row.offsetHeight)/2
  },[current,song,progress])
  return <>
    {fix ? <div className="lyric-summary fix-timing" role="group" aria-label="Fix timing">
      <b>Fix timing</b>
      <p role="status">{fixStatus(fix,song.phrases,following)}</p>
      <div className="row spread">
        <div className="row">
          <button className="text" title="Move 0.1 s earlier" onClick={()=>fix.nudge(-.1)}>Earlier</button>
          <button className="text" title="Move 0.1 s later" onClick={()=>fix.nudge(.1)}>Later</button>
          <button className="text" disabled={!fix.marks.length} onClick={fix.undo}>Undo</button>
        </div>
        <div className="row">
          <button className="text" onClick={fix.cancel}>Cancel</button>
          <button className="primary" disabled={!fix.marks.length} onClick={fix.save}>Save</button>
        </div>
      </div>
      {fix.scored && fix.marks.length>0 && <small>Saving starts new line scores. Older takes stay in Progress.</small>}
    </div> : <div className="lyric-summary">
      <div className="row spread">
        <b>{practiced} of {count} practiced</b>
        {guided && <span title="At least 80% pitch, 75% coverage and 78% timing when available">{steady} steady</span>}
      </div>
      <div className="lyric-meter" role="progressbar" aria-label="Lines practiced in this key"
        aria-valuemin={0} aria-valuemax={count} aria-valuenow={practiced}>
        <span style={{width:100*practiced/count+'%'}}/><span style={{width:100*steady/count+'%'}}/>
      </div>
      <div className="row spread">
        <span title={info?.timing==='word'?'Uses supplied word cues where available. Other words are estimated.':'Word movement is estimated from notes or line duration.'}>
          {info?info.source+' · '+syncLabel[info.timing]:song.kind==='demo'?'Piano guide':song.kind==='score'?'Sheet music':'Phrase timing'}
        </span>
        {startFix && <button className="text fix-button" title="Words early or late? Click a line when you hear it start." onClick={startFix}><Timer/>Fix timing</button>}
        {following ? <b className="line-position">Line {current+1} of {count}</b> :
          suggested>=0 && practiced>0 && <button className="text" disabled={locked} onClick={()=>select(suggested,true)}>
            {review!==undefined?'Review':'Try'} line {suggested+1}</button>}
      </div>
      {following && <div className="lyric-position" aria-label="Position in lyrics" role="progressbar" aria-valuenow={Math.round(position)}>
        <span style={{transform:'scaleX('+position/100+')'}}/>
      </div>}
      {notice && <p role="status">{notice}</p>}
    </div>}
    <div className={fix?'lines fixing':'lines'} aria-label="Lyrics and practice progress">
      {song.phrases.map((p,i)=>{
        const here=i===current, row=rows[i], result=row.latest
        const label=p.text||'Phrase '+(i+1)
        const description=resultLabel(row)
        return <button key={i} disabled={locked} ref={here?active:null} aria-current={here?'step':undefined}
          aria-label={'Line '+(i+1)+' · '+label+' · '+description} title={description}
          className={here?'line here':i>=first && i<=last?'line included':'line'}
          data-status={row.state} onClick={e=>{
            select(i)
            // The next line takes focus, so Space marks each following line without aiming at it.
            if (fix && following) (e.currentTarget.nextElementSibling as HTMLElement|null)?.focus()
          }}>
          <span className="num">{here?<AudioLines/>:String(i+1).padStart(2,'0')}</span>
          <span className="line-text" dir="auto">{here && p.text?<Karaoke phrase={p} time={time} bpm={song.bpm}/>:label}</span>
          <span className="line-data">
            <span className="stamp">{fix ? <>{fix.marks.some(m=>m.line===i) && <MapPin aria-label="Marked"/>}{timeTag(p.start).slice(1,-2)}</> : clock(p.start)}</span>
            {!fix && result && <span className="line-result">
              {row.state==='steady'?<Check/>:row.state==='review'?<RotateCcw/>:null}
              {badge(row)}
            </span>}
          </span>
          {!fix && here && result && <span className="line-detail">{row.tries} {row.tries===1?'take':'takes'} · {lineScore(result)}</span>}
          {here && <span className="line-fill" role="progressbar" aria-label="Current lyric"
            aria-valuenow={Math.round(elapsed*100)}><span style={{transform:'scaleX('+elapsed+')'}}/></span>}
        </button>
      })}
    </div>
  </>
}
