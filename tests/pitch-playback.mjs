import { _electron as electron } from 'playwright'
import { join } from 'node:path'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { detectMidi } from '../src/analysis.ts'
import { sampleRate, wav } from '../src/lesson.ts'

const dir = await mkdtemp(join(tmpdir(),'cantabile-pitch-'))
const input = join(dir,'A4.wav')
const samples = Float32Array.from({length:sampleRate*5},(_,i)=>.4*Math.sin(2*Math.PI*440*i/sampleRate))
await writeFile(input,wav(samples).bytes)
const executablePath = process.env.CANTABILE_EXE
const launch = {
  executablePath, args:[...(executablePath?[]:['.']),'--user-data-dir='+dir,'--use-fake-device-for-media-stream','--mute-audio'],
  env:{...process.env,GOOGLE_API_KEY:'',GEMINI_API_KEY:''}
}
const app = await electron.launch(launch)
const page = await app.firstWindow()
page.setDefaultTimeout(8000)
const click = name => page.getByRole('button',{name,exact:true}).click()
const errors=[]
page.on('pageerror',error=>errors.push(error.message))
page.on('console',msg=>{if(msg.type()==='error') errors.push(msg.text())})

/** Keep access to the PCM blob used by the real audio element, including after reload. */
function capturePlayback() {
  const original = URL.createObjectURL.bind(URL)
  URL.createObjectURL=object=>{
    if(object.type==='audio/wav') window.playback=object
    return original(object)
  }
}

/** Capture the app's next Listen clip, checking its WAV format, MIDI pitch and sample duration. */
async function checkAudio(midi, expectedRate = 44100, expectedChannels = 2) {
  await page.getByText('Shifting…',{exact:true}).waitFor({state:'hidden'})
  assert.equal(await page.locator('[role=alert]').count(),0,await page.locator('[role=alert]').allTextContents().then(a=>a.join(' ')))
  await click('Full song')
  await page.evaluate(()=>{window.playback=undefined})
  await click('Listen')
  await page.waitForFunction(()=>window.playback)
  const {frame,frames,rate,channels}=await page.evaluate(async()=>{
    const buf = await window.playback.arrayBuffer()
    const view = new DataView(buf)
    const channels = view.getUint16(22, true)
    const rate = view.getUint32(24, true)
    const pcm = new Int16Array(buf, 44)
    const frames = Math.floor(pcm.length / channels)
    const start = Math.round(rate * 1.2)
    const win = rate > 20000 ? 2048 : 1024
    const frame = Array.from({length:win},(_,i)=>pcm[(start+i)*channels]/32768)
    return {frame,frames,rate,channels}
  })
  assert.equal(rate,expectedRate,'Expected WAV rate '+expectedRate+', got '+rate)
  assert.equal(channels,expectedChannels,'Expected WAV channels '+expectedChannels+', got '+channels)
  const detected = detectMidi(Float32Array.from(frame),rate)
  assert(Math.abs(detected-midi)<.2,'Expected MIDI '+midi+', heard '+detected)
  assert.equal(frames,expectedRate*5)
  await click('Stop')
  console.log('Heard MIDI',detected.toFixed(2),'at',rate,'Hz x',channels,'ch ('+frames+' frames)')
}

try {
  await click('Skip for now')
  await page.evaluate(capturePlayback)
  await click('Add song')
  await page.getByLabel('Choose song').setInputFiles(input)
  await page.locator('dialog textarea').fill('[00:00.00] Sing along\n[00:02.50] Again')
  await click('Create lesson')
  await page.locator('dialog').waitFor({state:'detached'})
  await checkAudio(69)
  await click('Practice key')
  await page.getByLabel('Semitones').fill('-5')
  await page.screenshot({path:'reports/track-preview.png'})
  await page.evaluate(()=>{window.playback=undefined})
  await click('Hear track')
  await page.waitForFunction(()=>window.playback)
  const preview=await page.evaluate(async()=>{
    const buf = await window.playback.arrayBuffer()
    const view = new DataView(buf)
    const channels = view.getUint16(22, true)
    const rate = view.getUint32(24, true)
    const pcm = new Int16Array(buf, 44)
    const start = Math.round(rate * .55)
    return {rate,channels,frame:Array.from({length:2048},(_,i)=>pcm[(start+i)*channels]/32768)}
  })
  assert.equal(preview.rate,44100)
  assert.equal(preview.channels,2)
  assert(Math.abs(detectMidi(Float32Array.from(preview.frame),preview.rate)-64)<.2)
  assert.match(await page.locator('.key-button').textContent(),/Original/)
  await click('Stop preview')
  await click('Apply key')
  await checkAudio(64)
  await click('Practice key')
  await page.getByLabel('Semitones').fill('7')
  await click('Apply key')
  await checkAudio(76)
  await click('Practice key')
  await click('Original key')
  await click('Apply key')
  await checkAudio(69)
  const song=await page.evaluate(()=>JSON.parse(localStorage.getItem('library')).at(-1).song)
  assert.equal(song.phrases[1].start,2.5)
  assert.equal(Math.round(song.phrases[0].notes[0].midi),69)
  await page.evaluate(()=>localStorage.setItem('voiceSetup',JSON.stringify({
    autoFit:true,profile:{low:50,center:55,high:60,steadiness:12}
  })))
  await page.reload()
  await page.evaluate(capturePlayback)
  await page.locator('.pick').last().click()
  await page.locator('.pick[aria-busy=true]').waitFor({state:'detached'})
  assert.match(await page.locator('.key-button').textContent(),/My key · Original \(-1 oct\)/)
  await checkAudio(69,44100,2)
  await click('Piano')
  await checkAudio(57,44100,2)
  await click('Piano')
  await checkAudio(69,44100,2)
  await click('Practice key')
  assert.equal(await page.getByRole('button',{name:'Preview melody',exact:true}).count(),0)
  assert.equal(await page.getByRole('button',{name:'Hear top note',exact:true}).count(),1)
  await page.evaluate(()=>{window.playback=undefined})
  await click('Hear top note')
  await page.waitForFunction(()=>window.playback)
  const topCue=await page.evaluate(async()=>{
    const buf = await window.playback.arrayBuffer()
    const view = new DataView(buf)
    const channels = view.getUint16(22, true)
    const rate = view.getUint32(24, true)
    const pcm = new Int16Array(buf, 44)
    const start = Math.round(rate * .18)
    return {rate,channels,frame:Array.from({length:2048},(_,i)=>pcm[(start+i)*channels]/32768)}
  })
  assert.equal(topCue.rate,44100)
  assert.equal(topCue.channels,2)
  assert(Math.abs(detectMidi(Float32Array.from(topCue.frame),topCue.rate)-57)<.25)
  await click('Stop preview')
  await page.screenshot({path:'reports/track-fitted.png'})
  await click('Close')
  // With automatic fitting off, a suggestion that keeps the track key has nothing to apply.
  const fitted=await page.evaluate(()=>localStorage.getItem('voiceSetup'))
  await page.evaluate(()=>localStorage.setItem('voiceSetup',JSON.stringify({...JSON.parse(localStorage.getItem('voiceSetup')),autoFit:false})))
  await page.reload()
  await page.locator('.pick').last().click()
  await page.locator('.pick[aria-busy=true]').waitFor({state:'detached'})
  await click('Practice key')
  assert.equal(await page.getByRole('button',{name:'Original key',exact:true}).getAttribute('aria-pressed'),'true')
  assert.equal(await page.getByRole('button',{name:/^Suggested/}).count(),0)
  await page.evaluate(value=>localStorage.setItem('voiceSetup',value),fitted)
  await page.reload()
  await page.evaluate(capturePlayback)
  await page.locator('.pick').nth(1).click()
  await page.locator('.pick[aria-busy=true]').waitFor({state:'detached'})
  assert.match(await page.locator('.key-button').textContent(),/My warm-up/)
  await page.evaluate(()=>{window.playback=undefined})
  await click('Listen')
  await page.waitForFunction(()=>window.playback)
  const hold=await page.evaluate(async()=>{
    const buf = await window.playback.arrayBuffer()
    const view = new DataView(buf)
    const channels = view.getUint16(22, true)
    const rate = view.getUint32(24, true)
    const pcm = new Int16Array(buf, 44)
    const start = Math.round(rate * .18)
    return {rate,channels,frame:Array.from({length:2048},(_,i)=>pcm[(start+i)*channels]/32768)}
  })
  assert.equal(hold.rate,44100)
  assert.equal(hold.channels,2)
  assert(Math.abs(detectMidi(Float32Array.from(hold.frame),hold.rate)-55)<.25)
  await click('Stop')
  await click('Practice key')
  await page.screenshot({path:'reports/warmup-key.png'})
  assert.match(await page.locator('.match').textContent(),/100% of melody time/)
  await click('Original key')
  assert.equal(await page.getByLabel('Semitones').inputValue(),'0')
  await click('Follow my voice · Warm-up')
  await click('Apply key')
  console.log('Automatic file key and personal warm-up passed')
  assert.deepEqual(errors,[])
} catch(error) {
  console.error(errors)
  await page.screenshot({path:'reports/playback-failure.png',fullPage:true})
  throw error
} finally {
  await app.close()
}

// Reopen the same profile in a new process so persistence is tested beyond a page reload.
const reopened=await electron.launch(launch)
try {
  const studio=await reopened.firstWindow()
  await studio.locator('.key-button').waitFor()
  assert.equal(await studio.locator('dialog').count(),0)
  assert.match(await studio.locator('.key-button').textContent(),/My key · \+3 st \(-1 oct\)/)
  await studio.locator('.pick').last().click()
  await studio.locator('.pick[aria-busy=true]').waitFor({state:'detached'})
  await studio.getByRole('button',{name:'Listen',exact:true}).click()
  assert.match(await studio.locator('.key-button').textContent(),/My key · Original \(-1 oct\)/)
  assert.equal(await studio.getByRole('alert').count(),0)
  console.log('Profile, fitted playback and saved media survived process restart')
} finally {
  await reopened.close()
}
