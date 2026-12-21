import test from 'node:test'
import assert from 'node:assert/strict'
import { analyze } from '../src/analysis'
import { demo } from '../src/demo'
import { findActivePhraseIndex, lyricProgress } from '../src/Karaoke'
import { lineProgress } from '../src/lineProgress'
import { align, asLrc, autoOffset, correctedGuide, fromHit, mapLines, readLrc, remap, timeTag, timing, withGuide } from '../src/lyrics'
import { embeddedText } from '../src/songInfo'
import { sampleRate } from '../src/lesson'
import type { Entry } from '../src/lesson'
import type { LineResult, LyricHit, Point, Song } from '../src/types'

const enhanced='[ar:Ember Hill]\n[offset:+250]\n[00:01.25][00:08.25]<00:01.25>Soft <00:03.25>light<00:04.25>\n[00:05.25]\n[00:06.25]風の音\n[00:11.25]♪'
const guide:Song={...demo,duration:12,phrases:demo.phrases.slice(0,2)}

test('chorus stamps expand by time and retain the relative word cues across a rest',()=>{
  const lines=align(guide,enhanced)
  assert.deepEqual(lines.map(l=>[l.start,l.end,l.text]),[[1,5,'Soft light'],[6,8,'風の音'],[8,11,'Soft light']])
  assert.deepEqual(lines[0].words,[{text:'Soft ',start:1,end:3},{text:'light',start:3,end:4}])
  assert.equal(lines[2].words?.[1].start,10)
  assert.equal(timing(lines,true),'word')
  assert.equal(lyricProgress(lines[0],3.5),.75)
  assert.equal(lyricProgress(lines[2],7),0)
  assert.equal(lyricProgress(lines[2],11),1)
  assert.equal(findActivePhraseIndex(lines,5.5),1)
  assert.equal(findActivePhraseIndex(lines,8),2)
  assert.equal(findActivePhraseIndex(lines,0),0)
})

test('timed words pause in gaps, take precedence over melody and survive text-only edits elsewhere',()=>{
  const lines=mapLines(guide,[{text:'Day break',start:0,words:[{text:'Day ',start:.5,end:1},{text:'break',start:3,end:4}]},{text:'Rain',start:6}])
  const song={...guide,phrases:lines}
  assert.equal(lyricProgress(lines[0],.75),.25)
  assert.equal(lyricProgress(lines[0],1.12),.5)
  assert.equal(lyricProgress(lines[0],2.8),.5)
  assert.equal(lyricProgress(lines[0],4),1)
  assert.deepEqual(align(song,asLrc(song)),lines)
  assert.deepEqual(align(song,'Day break\nMist')[0].words,lines[0].words)
  assert.equal(align(song,'New words\nMist')[0].words,undefined)
  const shifted=mapLines(song,lines,.25)
  assert.equal(shifted[0].start,.25)
  assert.equal(shifted[0].words?.[1].start,3.25)
  assert.equal(shifted[1].end,12)
  assert.equal(timeTag(59.999),'[01:00.00]')
})

test('time errors and duplicate boundaries cannot create impossible practice ranges',()=>{
  for (const text of ['[00:00] A\n[00:00] B','[00:01] A\n[00:60] B','[00:00] A\n[00:12] B',
    '[00:01] <00:03>Hold <00:02>on','[00:07] A\n[00:04] B','[00:01]\n[00:03]♪']) {
    assert.throws(()=>align(guide,text),text)
  }
  assert.deepEqual(readLrc('[00:01.000] Light\r[00:02:50] Breeze',12),[{start:1,text:'Light'},{start:2.5,text:'Breeze'}])
  const blank={...guide,phrases:align(guide,'')}
  assert.deepEqual(align(blank,asLrc(blank)),blank.phrases)
  const partlyNamed=align(blank,asLrc(blank)+'Final line')
  assert.deepEqual(partlyNamed.map(p=>p.text),['','Final line'])
})

test('untimed text uses vocal onsets, preserves guide notes, and still works without notes',()=>{
  const song={...guide,phrases:[{start:0,end:12,text:'',notes:[1,2,7,8].map(start=>({start,end:start+.7,midi:60}))}]}
  const lines=align(song,'Sing now\nLook up')
  assert.deepEqual(lines.map(l=>l.start),[1,7])
  assert.deepEqual(lines.flatMap(l=>l.notes),song.phrases[0].notes)
  const noGuide=align({...guide,phrases:[]},'One\nTwo')
  assert.deepEqual(noGuide.map(l=>l.start),[0,6])
  assert.equal(timing(noGuide,false),'estimated')
  assert.equal(lyricProgress(noGuide[0],3),.5)
  assert.equal(lyricProgress(lines[0],2.9),1)
})

test('catalog fallback uses line sync when a word falls beyond the recording',()=>{
  const hit:LyricHit={id:8,trackName:'Day',artistName:'Ember',albumName:'Sun',duration:12,timing:'word',lyrics:'[00:00] Day',
    lines:[{start:0,text:'Day',words:[{text:'Day',start:13,end:14}]}]}
  const result=fromHit(guide,hit)
  assert.equal(result[0].text,'Day')
  assert.equal(timing(result,true),'line')
})

test('the same notes and times keep saved progress after correction, while re-timing separates it',()=>{
  const entry:Entry={song:guide,method:'written',history:[]}
  const next=remap(entry,{...guide,bpm:95,phrases:align(guide,'Day\nNight')})
  assert.equal(next.mapRevision,0)
  const moved=remap(next,{...guide,phrases:align(guide,'[00:00] Day\n[00:04] Night')})
  assert.equal(moved.mapRevision,1)
  assert.equal(moved.history,entry.history)
  const corrected=structuredClone(guide)
  corrected.phrases[0].notes[0].midi+=1
  assert.equal(remap(entry,corrected).mapRevision,1)
})

test('shifting and restoring lyrics recovers clipped notes and keeps corrected pitches',()=>{
  const next=withGuide(guide,align(guide,'[00:00.50] Sun\n[00:06.50] Moon'))
  assert.equal(next.guide![0].start,0)
  assert.equal(next.phrases[0].notes[0].start,.5)
  const edits=structuredClone(next.phrases)
  edits[0].notes[0].midi=67
  const corrected=correctedGuide(next,edits)
  assert.equal(corrected.phrases[0].notes[0].midi,67)
  const restored=withGuide(corrected,align(corrected,asLrc(guide)))
  assert.equal(restored.guide,undefined)
  assert.deepEqual(restored.phrases[0].notes[0],{...guide.phrases[0].notes[0],midi:67})
  assert.deepEqual(restored.phrases[1],guide.phrases[1])
})

test('synchronized MP3 tags keep both line-only and word boundaries',()=>{
  const flat=embeddedText([{text:'Clear',timestamp:0},{text:'Sky',timestamp:6000}])
  assert.equal(flat,'[00:00.00]Clear\n[00:06.00]Sky')
  const split=embeddedText([{text:'Clear ',timestamp:0},{text:'sky',timestamp:2000},{text:'\nMoon',timestamp:6000}])
  assert.equal(align(guide,split)[0].words?.[1].start,2)
})

/** Generate synthetic voiced frames from an exact melody, with an optional pitch error on the second line. */
function contour(song:Song, error:number):Point[] {
  return song.phrases.flatMap((p,i)=>p.notes.flatMap(n=>Array.from({length:Math.floor((n.end-n.start)*50)},
    (_,j)=>({time:n.start+j*.02,midi:n.midi+(i===1?error:0)}))))
}

test('one take produces different line scores, ignores a skipped line and retains the original overall assessment',()=>{
  const song={...demo,phrases:demo.phrases.slice(0,3)}
  const track=contour(guide,2)
  const lines:LineResult[]=[]
  const metrics=analyze(track,song,0,2,true,lines)
  assert.deepEqual(metrics,analyze(track,song,0,2))
  assert.deepEqual(lines.map(l=>l.index),[0,1,2])
  assert(lines[0].pitch!>90)
  assert(lines[1].pitch!<30)
  assert(lines[2].coverage<10)
  const stats=lineProgress(3,[{mode:'full',at:1,metrics,first:0,last:2,lines,ai:false,
    advice:{strength:'',focus:'',exercise:'',nextMode:'phrase',nextPhrase:1,reason:''}}])
  assert.equal(stats.practiced,2)
  assert.equal(stats.steady,1)
  assert.equal(stats.review,1)
  assert.equal(stats.rows[2].state,'new')
})

test('video without a guide measures each line by its own voiced seconds only',()=>{
  const song={...guide,phrases:guide.phrases.map(p=>({...p,notes:[]}))}
  const lines:LineResult[]=[]
  analyze(contour(guide,0).slice(0,140),song,0,1,true,lines)
  assert.equal(lines[0].pitch,null)
  assert.equal(lines[0].timing,null)
  assert(lines[0].coverage>40 && lines[0].coverage<55)
  assert.equal(lines[1].coverage,0)
})

test('autoOffset aligns shifted lyric timestamps to vocal entrances and leaves aligned tracks at zero',()=>{
  const makeVocals=(shift:number)=>{
    const pcm=new Float32Array(sampleRate*14)
    const bursts=[[0.5,2.2],[3.0,4.6],[5.5,7.2]]
    for (const [a,b] of bursts) {
      const s0=Math.round((a+shift)*sampleRate), s1=Math.round((b+shift)*sampleRate)
      for (let i=s0;i<s1 && i<pcm.length;i++) {
        const t=i/sampleRate
        pcm[i]=.32*(Math.sin(2*Math.PI*440*t)+.4*Math.sin(2*Math.PI*880*t))
      }
    }
    return pcm
  }
  const lrc=[{start:.5,text:'Morning on the hill'},{start:3,text:'Walking through the light'},{start:5.5,text:'Singing by the sea'}]
  const shiftedOffset=autoOffset(makeVocals(2.75),lrc,sampleRate)
  assert(Math.abs(shiftedOffset-2.75)<=.15,'expected offset near +2.75s, got '+shiftedOffset)
  assert.equal(autoOffset(makeVocals(0),lrc,sampleRate),0)
})
