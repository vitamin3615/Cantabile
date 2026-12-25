import test from 'node:test'
import assert from 'node:assert/strict'
import { analyze } from '../src/analysis'
import { demo } from '../src/demo'
import { findActivePhraseIndex, lyricProgress } from '../src/Karaoke'
import { lineProgress } from '../src/lineProgress'
import { align, asLrc, autoOffset, correctedGuide, fromHit, mapLines, readLrc, remap, retime, snapToVoice, tidySheet, timeTag, timing, voiceRises, withGuide } from '../src/lyrics'
import { embeddedText, fileInfo, readLyricFile } from '../src/songInfo'
import { sampleRate, wav } from '../src/lesson'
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

test('a WAV tag that is not readable text gives way to the filename',async()=>{
  /** Build a RIFF chunk, padded to an even length. */
  const chunk=(id:string,data:Uint8Array)=>{
    const head=Buffer.alloc(8)
    head.write(id,'ascii');head.writeUInt32LE(data.length,4)
    return Buffer.concat([head,data,Buffer.alloc(data.length%2)])
  }
  /** Read the tags of a silent WAV file with this title in its INFO list. */
  const read=(title:string)=>{
    const list=chunk('LIST',Buffer.concat([Buffer.from('INFO'),chunk('INAM',Buffer.from(title+'\0'))]))
    const sound=wav(new Float32Array(1600)).bytes
    const body=Buffer.concat([sound.subarray(8),list])
    return fileInfo(new File([chunk('RIFF',body)],'周杰倫 - 楓.wav',{type:'audio/wav'}))
  }
  const garbled=await read('楓')
  assert.deepEqual([garbled.title,garbled.artist],['楓','周杰倫'])
  assert.equal((await read('Maple')).title,'Maple')
})

test('an uploaded sheet keeps one line per time, in order, and counts what it leaves out',()=>{
  const translated=tidySheet('A heading\n[ti:Song]\n[00:07.00]World\n[00:01.00]Hello\n[00:01.00]你好\n[00:07.02]世界\nno time')
  assert.deepEqual(translated,{text:'[ti:Song]\n[00:01.00]Hello\n[00:07.00]World',left:4})
  assert.deepEqual(align(guide,translated.text).map(p=>p.text),['Hello','World'])
  assert.equal(tidySheet('[00:08.00][00:02.00]Chorus\n[00:05.00]\n[00:05.00]Verse').text,'[00:02.00]Chorus\n[00:05.00]Verse\n[00:08.00]Chorus')
  const worded='[00:01.00]<00:01.00>One <00:02.00>two\n[00:06.00]Three'
  assert.deepEqual(tidySheet(worded),{text:worded,left:0})
  assert.deepEqual(tidySheet(' Plain\r\n\r\nwords '),{text:'Plain\nwords',left:0})
})

test('lyric files open in UTF-8, UTF-16, GBK, Big5 and Western encodings',async()=>{
  const read=async(bytes:Uint8Array<ArrayBuffer>)=>(await readLyricFile(new File([bytes],'x.lrc'))).text
  const sheet='[00:01.00]我的心\n[00:06.00]在等你'
  assert.equal(await read(Buffer.from('\ufeff'+sheet)),sheet)
  assert.equal(await read(Buffer.from('\ufeff'+sheet,'utf16le')),sheet)
  assert.equal(await read(Buffer.from('5b30303a30312e30305dced2b5c4d0c40a5b30303a30362e30305dd4dab5c8c4e3','hex')),sheet)
  assert.equal(await read(Buffer.from('5b30303a30312e30305da7daaabaa4df0a5b30303a30362e30305da662b5a5a741','hex')),sheet)
  assert.equal(await read(Buffer.from('Déjà vu','latin1')),'Déjà vu')
  await assert.rejects(read(Buffer.from('[ti:]\n[00:01.00]\n')),/No lyrics were found/)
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

test('marking line starts by ear moves the sheet, then only the lines after a later mark',()=>{
  const starts=[10,14,20,26,30]
  const guide=starts.map(start=>({start:start-2,end:start-1,midi:60}))
  const words=[{text:'Two ',start:14,end:15},{text:'words',start:15,end:17}]
  const song:Song={...demo,kind:'file',duration:60,guide,phrases:starts.map((start,i)=>(
    {start,end:starts[i+1]??34,text:i===1?'Two words':'Line '+(i+1),notes:[],...(i===1?{words}:{})}))}
  const at=(...marks:[number,number][])=>retime(song,marks.map(([line,time])=>({line,time}))).phrases
  const all=at([2,18])
  assert.deepEqual(all.map(p=>p.start),[8,12,18,24,28],'one mark moves every line')
  assert.deepEqual(all.map(p=>p.end),[12,18,24,28,32])
  assert.deepEqual(all.map(p=>p.notes.length),[1,1,1,1,1],'each line meets its own note again')
  assert.deepEqual(all[1].words?.map(w=>w.start),[12,13])
  const split=at([0,8],[3,34])
  assert.deepEqual(split.map(p=>p.start),[8,12,18,34,38],'a longer break moves only what follows it')
  assert.equal(split[2].end,24,'the line before the break keeps its length')
  assert.deepEqual(at([3,40],[1,12],[1,12.1]).map(p=>p.start),[8.1,12.1,18.1,40,44],'marks can come in any order')
  assert.deepEqual(at([1,50],[2,18]).map(p=>p.start),[8,12,18,24,28],'a newer mark replaces one it contradicts')
  const tight=at([0,10],[4,15]).map(p=>p.start)
  assert(tight.every((t,i)=>!i || t>tight[i-1]) && tight[4]===15,'lines stay in order when a mark leaves less room')
  assert(at([3,4])[0].start>0,'lines never start before the song')
  assert.throws(()=>at([4,.1]))
  assert.deepEqual(song.phrases.map(p=>p.start),starts)
})

test('a click near a voice entrance is pulled toward it, and a click far from one stays put',()=>{
  const voice=Float32Array.from({length:sampleRate*12},(_,i)=>{
    const t=i/sampleRate
    return (t>=3 && t<5) || t>=8 ? .3*Math.sin(2*Math.PI*220*t) : 0
  })
  const rises=voiceRises(voice,.4)
  for (const click of [2.85,3,3.1,3.2]) assert(Math.abs(snapToVoice(click,rises)-3)<=.65*Math.abs(click-3))
  assert.equal(snapToVoice(6.5,rises),6.5)
  assert.equal(snapToVoice(3.2,voiceRises(new Float32Array(sampleRate*12),.4)),3.2)
})
