import { test } from 'node:test'
import assert from 'node:assert/strict'
import { align, asLrc, span, wav, youtubeId } from '../src/lesson'
import { demo, playStudy, warmup } from '../src/demo'
import { analyze, track } from '../src/analysis'

test('selection and full performance include the right boundaries',()=>{
  assert.deepEqual(span(demo,'section',1),{first:1,last:3,start:6,end:24})
  assert.deepEqual(span(demo,'full',5),{first:0,last:7,start:0,end:48})
  assert.equal(span(demo,'section',7).last,7)
  assert.equal(span(demo,'phrase',10).first,7)
})

test('lyric edits preserve rests and split overlapping notes at new boundaries',()=>{
  const phrases=demo.phrases.map(p=>({...p,end:p.end-.1}))
  const song={...demo,phrases}
  assert.deepEqual(align(song,asLrc(song)),phrases)
  const lines = align(demo,'[00:00] Alpha\n[00:00.50] Beta')
  assert.equal(lines[0].notes[0].end,.5)
  assert.equal(lines[1].notes[0].start,.5)
  assert.equal(lines[1].text,'Beta')
  assert.throws(()=>align(demo,'[00:10] A\n[00:03] B'))
  assert.throws(()=>align(demo,'[00:00] A\nB'))
  assert.throws(()=>align(demo,'[00:50] A'))
})

test('audio sent to Gemini is a standard mono PCM WAV with complete sample data',()=>{
  const samples = playStudy(warmup)
  const {bytes} = wav(samples)
  const header = Buffer.from(bytes)
  assert.equal(header.toString('ascii',0,4),'RIFF')
  assert.equal(header.toString('ascii',8,16),'WAVEfmt ')
  assert.equal(header.readUInt32LE(24),16000)
  assert.equal(header.toString('ascii',36,40),'data')
  assert.equal(header.readUInt32LE(40),warmup.duration*32000)
  const metrics = analyze(track(samples,16000),warmup,0,3)
  assert.ok(metrics.pitch!>94 && metrics.coverage>90)
})

test('singing assessment pinpoints a wrong note in the correct phrase',()=>{
  const points=demo.phrases.flatMap((p,i)=>p.notes.flatMap((n,j)=>
    Array.from({length:32},(_,k)=>({time:n.start+.02*k,midi:n.midi+(i===1 && j===1 ? -2:0)}))))
  const result=analyze(points,demo,0,2)
  assert.equal(result.weakest,1)
  assert.deepEqual(result.pitchSpot,{start:6.75,cents:-200,target:'C4'})
})

test('only valid YouTube video URLs are accepted',()=>{
  const id='M7lc1UVf-VE'
  for(const url of ['https://www.youtube.com/watch?v='+id,'https://youtu.be/'+id+'?t=10','https://music.youtube.com/watch?v='+id,'https://youtube.com/shorts/'+id])
    assert.equal(youtubeId(url),id)
  for(const url of ['https://youtube.com.example.org/watch?v='+id,'https://youtube.com/playlist?list='+id,'invalid','https://youtu.be/abc'])
    assert.equal(youtubeId(url),'')
})
