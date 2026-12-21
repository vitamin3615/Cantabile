import { _electron as electron } from 'playwright'
import { join } from 'node:path'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { demo } from '../src/demo.ts'
import { makeEcho } from '../src/calibration.ts'
import { transpose } from '../src/fit.ts'

const dir = await mkdtemp(join(tmpdir(),'cantabile-voice-'))
const executablePath = process.env.CANTABILE_EXE
const cloudTest=process.env.CANTABILE_LIVE_TEST==='1'
const app = await electron.launch({
  executablePath, args:[...(executablePath?[]:['.']),'--user-data-dir='+dir,'--use-fake-device-for-media-stream','--mute-audio'],
  env:cloudTest?process.env:{...process.env,GOOGLE_API_KEY:'',GEMINI_API_KEY:''}
})
const page = await app.firstWindow()
page.setDefaultTimeout(14000)
const button = name=>page.getByRole('button',{name,exact:true})
const click = name=>button(name).click()
const snap = name=>page.screenshot({path:'reports/'+name+'.png',fullPage:true})
const profile = ()=>page.evaluate(()=>JSON.parse(localStorage.getItem('voiceSetup')))
const library = ()=>page.evaluate(()=>JSON.parse(localStorage.getItem('library')))
const errors = []
page.on('pageerror',error=>errors.push(error.message))
page.on('console',msg=>{if(msg.type()==='error') errors.push(msg.text())})

/** Feed a scheduled sequence of notes after the lead-in, through the actual microphone capture worklet. */
async function sing(notes,delay=0) {
  await page.evaluate(({notes,delay})=>{
    window.tracks ??= []
    navigator.mediaDevices.getUserMedia = async()=>{
      const ctx = new AudioContext({sampleRate:16000})
      const target=ctx.createMediaStreamDestination()
      const track=target.stream.getAudioTracks()[0]
      window.tracks.push(track)
      const stop=track.stop.bind(track)
      track.stop=()=>{stop();void ctx.close()}
      await ctx.resume()
      const zero=ctx.currentTime+delay
      for(const n of notes) {
        const osc=ctx.createOscillator(), gain=ctx.createGain()
        const a=zero+n.start, b=zero+n.end
        osc.frequency.value=440*2**((n.midi-69)/12)
        gain.gain.setValueAtTime(0,a)
        gain.gain.linearRampToValueAtTime(.3,a+.02)
        gain.gain.linearRampToValueAtTime(.26,b-.02)
        gain.gain.linearRampToValueAtTime(0,b)
        osc.connect(gain).connect(target)
        osc.start(a)
        osc.stop(b)
      }
      return target.stream
    }
  },{notes,delay})
}

/** Record one simulated steady note in the voice wizard and advance after successful detection. */
async function hold(midi) {
  await sing([{midi,start:0,end:6}])
  await click('Record note')
  await page.getByText('Note captured',{exact:true}).waitFor()
  if (midi===55) {
    await snap('voice-hold')
    await click('Hear captured pitch')
    await click('Stop preview')
  }
  await click('Next')
}

/** Fail the test if closing or cancelling a profile recording leaves any microphone open. */
async function checkReleased() {
  assert(await page.evaluate(()=>window.tracks.every(t=>t.readyState==='ended')))
}

try {
  await button('Start voice check').waitFor()
  await page.evaluate(()=>document.fonts.ready)
  await snap('voice-setup')
  await click('Start voice check')
  await page.evaluate(()=>{
    navigator.mediaDevices.getUserMedia=async()=>{throw new DOMException('Test denial','NotAllowedError')}
  })
  await click('Record note')
  await page.getByRole('alert').waitFor()
  assert.match(await page.getByRole('alert').textContent(),/Allow desktop microphone access/)
  await hold(55)
  await click('Lower cue · Eb3')
  await click('Stop preview')
  await snap('voice-cue')
  await sing([{midi:58,start:0,end:6}])
  await click('Record note')
  await page.getByRole('alert').waitFor()
  assert.match(await page.getByRole('alert').textContent(),/below G3/)
  await hold(50)
  await click('Higher cue · B3')
  await click('Stop preview')
  await hold(60)
  const echo=makeEcho(50,55,60)
  await click('Hear melody')
  await click('Stop preview')
  await sing(echo.phrases[0].notes,2.1)
  await click('Sing it back')
  await button('See results').waitFor()
  await snap('voice-echo')
  await click('See results')
  await snap('voice-results')
  await checkReleased()
  assert.equal(await profile(),null)
  await click('Save profile')
  const saved=await profile()
  const {low,center,high,echo:score}=saved.profile
  assert.deepEqual([low,center,high],[50,55,60])
  assert(saved.autoFit && score.pitch>=90 && score.timing>=70 && score.coverage>=85)
  assert.deepEqual(Object.keys(saved.profile).sort(),['center','echo','high','low','steadiness'])
  assert.match(await button('Practice key').textContent(),/My key · \+3 st \(-1 oct\)/)
  console.log('Profile',saved)
  await snap('personal-studio')
  await click('Practice key')
  await snap('key')
  assert.match(await page.locator('.match').textContent(),/100% of melody time/)
  await click('Preview melody')
  await click('Stop preview')
  await click('Original key')
  await click('Apply key')
  assert.match(await button('Practice key').textContent(),/Key · Original/)
  await page.reload()
  await click('Practice key')
  assert.equal(await page.getByLabel('Semitones').inputValue(),'0')
  await click('Follow my voice · +3 st (-1 oct)')
  await click('Apply key')
  await sing(transpose(demo,-9).phrases[0].notes,3.1)
  await click('Sing')
  await page.getByText('Take review',{exact:true}).waitFor()
  const [entry]=await library()
  const result=entry.history.at(-1)
  assert.equal(result.shift,3)
  assert(result.metrics.pitch>=90 && result.metrics.timing>=65)
  assert.deepEqual(entry.song.phrases,demo.phrases)
  console.log('Shifted phrase',result.metrics)
  await checkReleased()
  if(cloudTest) {
    // Only this explicit integration run sends a synthesized exercise to Gemini.
    await click('Settings')
    await page.getByRole('switch',{name:'Use Gemini as my singing coach'}).check()
    await click('Save settings')
  }
  await click('Phrase')
  await page.locator('.line').first().click()
  const phrase=transpose(demo,-9).phrases[0].notes
  phrase[3].midi-=1
  await sing(phrase,3.1)
  await click('Sing')
  await page.getByText('Take review',{exact:true}).waitFor({timeout:cloudTest?150000:15000})
  const latest=(await library())[0].history.at(-1)
  assert.equal(latest.ai,cloudTest,await page.locator('.warning').allInnerTexts().then(a=>a.join(' ')))
  assert.equal(latest.shift,3)
  assert.equal(latest.metrics.pitchSpot.target,'Bb3')
  assert(Math.abs(latest.metrics.pitchSpot.cents+100)<5)
  assert(latest.advice.exercise.length>10)
  console.log('Feedback for a synthesized flat note',latest.metrics.pitchSpot,latest.advice)
  await snap(cloudTest?'gemini-voice':'voice-review')
  await click('Compare note')
  await page.getByText('Piano target',{exact:true}).waitFor()
  await page.getByText('Your note',{exact:true}).waitFor()
  await button('Compare note').waitFor()
  await checkReleased()
  if(!cloudTest){
    await click('Full song')
    const faster=1.25
    await page.getByLabel('Speed',{exact:true}).selectOption(String(faster))
    const shifted=transpose(demo,-9)
    shifted.phrases[2].notes[5].midi-=2
    const notes=shifted.phrases.flatMap(p=>p.notes.map(n=>({
      midi:n.midi,start:n.start/faster,end:n.end/faster
    })))
    await sing(notes,.1+4*60/demo.bpm/faster)
    await click('Sing')
    await page.getByText('Singing',{exact:true}).waitFor()
    await snap('voice-full')
    await page.getByText('Take review',{exact:true}).waitFor({timeout:65000})
    const full=(await library())[0].history.at(-1)
    assert.equal(full.shift,3)
    assert.equal(full.mode,'full')
    assert.equal(full.last,7)
    assert(full.metrics.pitch>=90 && full.metrics.timing>=70 && full.metrics.coverage>=90)
    assert.equal(full.metrics.weakest,2)
    assert.equal(full.metrics.pitchSpot.target,'C4')
    assert.equal(full.metrics.pitchSpot.start,15.75)
    assert.equal(full.advice.nextMode,'phrase')
    assert.equal(full.advice.nextPhrase,2)
    assert.match(await page.locator('.note-check').textContent(),/0:15\.75/)
    console.log('Full song at 1.25×',full.metrics)
    await snap('voice-full-review')
    await checkReleased()
  }
  await click('Practice key')
  await click('Raise one semitone')
  await click('Apply key')
  assert.equal(await page.locator('.feedback').count(),0)
  await click('Progress')
  assert.match(await page.locator('summary').first().innerText(),/\+3 st/)
  await click('Studio')
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1030,730))
  await click('My voice')
  await snap('voice-small')
  await click('Retake')
  await sing([{midi:60,start:0,end:6}])
  await click('Record note')
  await page.getByText('Hold your note',{exact:true}).waitFor()
  await click('Close')
  await checkReleased()
  assert.deepEqual(await profile(),saved)
  await click('My voice')
  await page.getByRole('switch',{name:'Fit songs to my voice'}).uncheck()
  await click('Save profile')
  assert.equal((await profile()).autoFit,false)
  assert.match(await button('Practice key').textContent(),/Key · \+4 st \(-1 oct\)/)
  await click('Practice key')
  await snap('key-small')
  await click('Suggested · +3 st (-1 oct)')
  await click('Apply key')
  await click('My voice')
  await click('Remove profile')
  await click('Confirm removal')
  assert.deepEqual(await profile(),{autoFit:false})
  await page.reload()
  await button('Practice key').waitFor()
  assert.match(await button('Practice key').textContent(),/Key · \+3 st/)
  assert.equal((await library())[0].history.length,cloudTest?2:3)
  await click('My voice')
  await click('Start voice check')
  await hold(57)
  await hold(53)
  await hold(61)
  await click('Skip melody')
  await click('Save profile')
  assert.equal((await profile()).profile.echo,undefined)
  assert.equal((await profile()).profile.center,57)
  assert.match(await button('Practice key').textContent(),/Key · \+3 st/)
  await checkReleased()
  assert.deepEqual(errors,[])
  console.log('Mic denial, retake, key override, history, removal, relaunch and optional melody passed')
} catch(error) {
  console.error(errors,await page.locator('dialog').allInnerTexts())
  await snap('voice-failure')
  throw error
} finally {
  await app.close()
}
