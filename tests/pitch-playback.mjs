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

/** Capture the app's next Listen clip, checking its MIDI pitch and sample count against the selected key. */
async function checkAudio(midi) {
  await page.getByText('Shifting…',{exact:true}).waitFor({state:'hidden'})
  assert.equal(await page.locator('[role=alert]').count(),0,await page.locator('[role=alert]').allTextContents().then(a=>a.join(' ')))
  await click('Full song')
  await click('Listen')
  const {frame,size}=await page.evaluate(async()=>{
    const pcm = new Int16Array(await window.playback.arrayBuffer(),44)
    return {frame:Array.from(pcm.slice(20000,21024),n=>n/32768),size:pcm.length}
  })
  const detected = detectMidi(Float32Array.from(frame),sampleRate)
  assert(Math.abs(detected-midi)<.2,'Expected MIDI '+midi+', heard '+detected)
  assert.equal(size,samples.length)
  await click('Stop')
  console.log('Heard MIDI',detected.toFixed(2),'with',size,'samples')
}

try {
  await click('Skip for now')
  await page.evaluate(capturePlayback)
  await click('Add song')
  await page.locator('[type=file]').setInputFiles(input)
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
    const pcm = new Int16Array(await window.playback.arrayBuffer(),44)
    return Array.from(pcm.slice(9000,10024),n=>n/32768)
  })
  assert(Math.abs(detectMidi(Float32Array.from(preview),sampleRate)-64)<.2)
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
  await click('Library')
  await page.locator('.pick').last().click()
  await checkAudio(60)
  await click('Practice key')
  await page.screenshot({path:'reports/track-fitted.png'})
  await click('Close')
  await click('Library')
  await page.locator('.pick').nth(1).click()
  assert.match(await page.locator('.key-button').textContent(),/My warm-up/)
  await click('Listen')
  const hold=await page.evaluate(async()=>{
    const pcm=new Int16Array(await window.playback.arrayBuffer(),44)
    return Array.from(pcm.slice(2400,3424),n=>n/32768)
  })
  assert(Math.abs(detectMidi(Float32Array.from(hold),sampleRate)-55)<.2)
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
  assert.match(await studio.locator('.key-button').textContent(),/My key · -9 st/)
  await studio.getByRole('button',{name:'Library',exact:true}).click()
  await studio.locator('.pick').last().click()
  await studio.getByRole('button',{name:'Listen',exact:true}).click()
  assert.match(await studio.locator('.key-button').textContent(),/My key · -9 st/)
  assert.equal(await studio.getByRole('alert').count(),0)
  console.log('Profile, fitted playback and saved media survived process restart')
} finally {
  await reopened.close()
}
