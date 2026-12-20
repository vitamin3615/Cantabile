import test from 'node:test'
import assert from 'node:assert/strict'
import { detectMidi, track, analyze, advise } from '../src/analysis'
import { makeEcho } from '../src/calibration'
import { sampleRate } from '../src/lesson'
import { practiceTip, transpose } from '../src/fit'
import { noteComparison, pianoCue, voiceWarmup, warmup, demo } from '../src/demo'
import { practiceLesson } from '../src/PracticeKey'
import type { Metrics, VoiceProfile } from '../src/types'

const profile:VoiceProfile={low:50,center:55,high:60,steadiness:12}
const echo=makeEcho(profile.low,profile.center,profile.high)
const melody=echo.phrases[0].notes
const score:Metrics={pitch:54,timing:92,coverage:85,cents:-47,offsetMs:25,voicedSeconds:3.4,weakest:0}

test('note comparison pairs the piano with the exact missed vowel at reduced tempo',()=>{
  const note={start:32,end:32.75,midi:60}
  const recorded=pianoCue([{start:2/.75,end:2.75/.75,midi:59}],5)
  const original=recorded.slice()
  const {pcm,voiceAt}=noteComparison(note,recorded,30,.75)
  const boundary=Math.round(voiceAt*sampleRate)
  assert.equal(pcm.length-boundary,sampleRate)
  const guide=detectMidi(pcm.subarray(1200,2224),sampleRate)
  const voice=detectMidi(pcm.subarray(boundary+1200,boundary+2224),sampleRate)
  assert(guide && Math.abs(guide-60)<.1)
  assert(voice && Math.abs(voice-59)<.1)
  assert.deepEqual(recorded,original)
})

test('offline transposition keeps guide timing, waveform length and original samples',async()=>{
  const {shiftAudio}=await import('../src/shift')
  const pcm=pianoCue(melody,echo.duration)
  const original=pcm.slice()
  assert.equal(await shiftAudio(pcm,0),pcm)
  for(const offset of [-12,-3,4,12]){
    const shifted=await shiftAudio(pcm,offset)
    assert.equal(shifted.length,pcm.length)
    assert(shifted.every(n=>Number.isFinite(n) && Math.abs(n)<=1))
    for(const note of melody){
      const frame=Math.round((note.start+.1)*sampleRate)
      const detected=detectMidi(shifted.subarray(frame,frame+1024),sampleRate)
      assert(detected!==null && Math.abs(detected-note.midi-offset)<.35,
        'Pitch at '+note.start+'s after '+offset+' semitones was '+detected)
    }
    assert.deepEqual(pcm,original)
  }
})

test('the voice check measures the actual octave, while song practice allows a consistent octave change',()=>{
  const octave=transpose(echo,12)
  const trackPoints=track(pianoCue(octave.phrases[0].notes,octave.duration),sampleRate)
  assert((analyze(trackPoints,echo,0,0,false).pitch ?? 100)<10)
  assert((analyze(trackPoints,echo,0,0).pitch ?? 0)>90)
})

test('same mistake in different keys gives a relevant range or pitch cue',()=>{
  const high=advise(transpose(echo,5),'phrase',0,0,score,[],profile)
  const low=advise(transpose(echo,-7),'phrase',0,0,score,[],profile)
  const inRange=advise(echo,'phrase',0,0,score,[],profile)
  assert.match(high.exercise,/lower the practice key/)
  assert.match(low.exercise,/raise the practice key/)
  assert.match(inRange.exercise,/Guide/)
  assert.doesNotMatch(inRange.focus,/comfortable notes/)
  const unsteady=advise(echo,'phrase',0,0,score,[],{...profile,steadiness:31})
  assert.match(unsteady.exercise,/easy note, G3/)
  const rhythm=advise(echo,'phrase',0,0,{...score,pitch:90,timing:53},[],{...profile,echo:{...score,timing:48}})
  assert.match(rhythm.exercise,/0.75×/)
})

test('current passage results take priority over a stale echo assessment',()=>{
  const learned={...profile,echo:{...score,pitch:96,timing:42}}
  const recent={...score,pitch:93,pitchSpot:{start:2,target:'B3',cents:-100}}
  assert.match(practiceTip(echo,0,0,learned),/metronome/)
  assert.match(practiceTip(echo,0,0,learned,recent),/B3 was flat/)
  assert.doesNotMatch(practiceTip(echo,0,0,learned,{...score,pitch:96}),/metronome|was flat/)
  const tip=advise(echo,'phrase',0,0,recent,[],learned)
  assert.match(tip.focus,/one semitone flat/)
  assert.match(tip.exercise,/Compare.*B3/)
  assert.equal(tip.nextMode,'phrase')
})

test('a strong full take with one large miss routes to that line with a precise cue',()=>{
  const song=transpose(demo,-9)
  const metrics={...score,pitch:99,timing:94,coverage:100,weakest:2,pitchSpot:{start:15.75,target:'C4',cents:-200}}
  const advice=advise(song,'full',0,7,metrics,[],profile)
  assert.equal(advice.nextMode,'phrase')
  assert.equal(advice.nextPhrase,2)
  assert.match(advice.focus,/0:15\.75.*C4/)
})

test('the warm-up begins on the easy note and stays in range even for a two-semitone span',()=>{
  for(let width=2;width<=25;width++) {
    for(let offset=1;offset<width;offset++) {
      const range={...profile,low:42,high:42+width,center:42+offset}
      const adapted=practiceLesson(warmup,undefined,{profile:range,autoFit:true})
      assert(adapted.drill)
      assert.equal(adapted.song.phrases[0].notes[0].midi,range.center)
      adapted.song.phrases.forEach((p,i)=>{
        assert.equal(p.notes.length,warmup.phrases[i].notes.length)
        p.notes.forEach((n,j)=>{
          assert.equal(n.start,warmup.phrases[i].notes[j].start)
          assert.equal(n.end,warmup.phrases[i].notes[j].end)
          assert(n.midi>=range.low && n.midi<=range.high)
        })
      })
    }
  }
  assert.equal(voiceWarmup(demo,profile),undefined)
  const correction=transpose(warmup,0)
  correction.phrases[0].notes[0].midi++
  assert.equal(voiceWarmup(correction,profile),undefined)
  assert.deepEqual(practiceLesson(warmup,0,{profile,autoFit:true}).song,warmup)
  assert.deepEqual(practiceLesson(warmup,-3,{profile,autoFit:true}).song,transpose(warmup,-3))
  assert.deepEqual(practiceLesson(warmup,undefined,{profile,autoFit:false}).song,warmup)
})
