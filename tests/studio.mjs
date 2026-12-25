import { _electron as electron } from 'playwright'
import { join, resolve } from 'node:path'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { strict as assert } from 'node:assert'
import { playStudy } from '../src/demo.ts'
import { wav } from '../src/lesson.ts'

const dir = await mkdtemp(join(tmpdir(),'cantabile-test-'))
const input = join(dir,'test.wav')
const tone = playStudy().slice(0,192000)
await writeFile(input,wav(tone).bytes)
const executablePath = process.env.CANTABILE_EXE
const app = await electron.launch({
  executablePath,
  args:[...(executablePath?[]:['.']),'--user-data-dir='+dir,'--use-fake-device-for-media-stream','--mute-audio','--use-file-for-fake-audio-capture='+input],
  env:{...process.env,GOOGLE_API_KEY:'',GEMINI_API_KEY:''}
})
try {
  const page=await app.firstWindow()
  page.setDefaultTimeout(13000)
  page.on('pageerror',error=>console.error('UI error',error))
  page.on('console',msg=>{if(msg.type()==='error') console.error(msg.text())})
  const click = name=>page.getByRole('button',{name,exact:true}).click()
  await click('Skip for now')
  await page.getByRole('heading',{name:'Evening Light'}).waitFor()
  await page.evaluate(()=>document.fonts.ready)
  const output=resolve('reports')
  await page.screenshot({path:join(output,'studio.png'),fullPage:true})
  await click('Listen')
  await page.waitForFunction(()=>Number(document.querySelector('[type=range]').value)>0.3)
  await click('Stop')
  await click('Sing')
  await page.waitForTimeout(5100)
  assert.equal(await page.locator('.cantabile-stage__status-label').textContent(),'Singing')
  await page.screenshot({path:join(output,'take.png'),fullPage:true})
  await page.getByText('Take review',{exact:true}).waitFor()
  await page.screenshot({path:join(output,'review.png'),fullPage:true})
  const history=await page.evaluate(()=>JSON.parse(localStorage.getItem('library'))[0].history)
  console.log('Metrics',history[0].metrics)
  assert(history[0].metrics.voicedSeconds>1)
  await click('Replay my take')
  await page.getByText('Replaying').waitFor()
  await click('Phrase')
  await click('Section')
  await click('Full song')
  assert.equal(await page.locator('[type=range]').getAttribute('max'),'48')
  await click('Progress')
  await page.locator('summary').click()
  await click('Studio')
  for(const f of [input,...process.argv.slice(2)]) {
    await click('Add song')
    await page.getByLabel('Choose song').setInputFiles(f)
    await page.locator('dialog textarea').fill('[00:00.00] First line\n[00:06.00] Second line')
    await click('Create lesson')
    await page.waitForSelector('dialog[open]',{state:'detached',timeout:5000}).catch(async()=>{
      throw new Error(await page.locator('dialog').innerText())
    })
    await page.locator('.line').last().click()
    assert.equal(await page.locator('[type=range]').getAttribute('min'),'6')
    await click('Listen')
    await page.waitForFunction(()=>Number(document.querySelector('[type=range]').value)>6.25)
    await click('Stop')
    console.log('Imported and played',f)
    await click('Practice key')
    await page.getByLabel('Semitones').fill('-3')
    await click('Apply key')
    await click('Listen')
    await page.waitForFunction(()=>Number(document.querySelector('[aria-label=Seek]').value)>6.25)
    await click('Stop')
    assert.equal(await page.getByRole('alert').count(),0)
    assert.match(await page.locator('.key-button').textContent(),/-3 st/)
    await click('Practice key')
    await click('Original key')
    await click('Apply key')
  }
  const songs=page.locator('.library-panel')
  await songs.locator('.pick').nth(1).click()
  await page.locator('.pick[aria-busy=true]').waitFor({state:'detached'})
  await page.waitForFunction(()=>document.querySelector('.track h1').textContent==='Vocal Warm-up')
  assert.equal(await songs.locator('.pick[aria-current]').count(),1)
  await click('Library')
  assert.equal(await songs.count(),0)
  await page.reload()
  assert.equal(await songs.count(),0,'A hidden song list stays hidden')
  await click('Library')
  await songs.waitFor()
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1030,730))
  await songs.waitFor({state:'detached'})
  await page.waitForTimeout(200)
  await page.screenshot({path:join(output,'small.png'),fullPage:true})
  await click('Library')
  const size=await page.locator('.library').count()
  await page.reload()
  await click('Library')
  assert.equal(await page.locator('.library').count(),size)
  await page.locator('.pick').last().click()
  await page.locator('.pick[aria-busy=true]').waitFor({state:'detached'})
  await songs.waitFor({state:'detached'})
  await click('Listen')
  await page.waitForFunction(()=>Number(document.querySelector('[type=range]').value)>0.3)
  console.log('Reopened saved audio')
  await click('Stop')
  await click('Edit lyrics and tempo')
  await page.getByText('Check or correct guide notes').click()
  const corrected = page.getByLabel('Note 1',{exact:true})
  await corrected.selectOption('65')
  await click('Play guide notes')
  await click('Stop preview')
  await page.getByLabel('Timed lyrics').fill('[00:00.00] A\n[00:03.00] B')
  await click('Save changes')
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('library')).at(-1).song.phrases[0].notes[0].midi),65)
  await page.locator('.line').last().click()
  assert.equal(await page.locator('[type=range]').getAttribute('min'),'3')

  // Exercise the real isolated frame and transport against a deterministic stand-in for the YouTube SDK.
  const sdk = 'https://www.youtube.com/iframe_api'
  await page.route(sdk,route=>route.fulfill({contentType:'text/javascript',body:`
    window.YT = { Player: class {
      constructor(el,opts){ this.state=-1; this.time=0; setTimeout(opts.events.onReady,1) }
      getDuration(){return 30}
      getVideoData(){return {title:'Test reference'}}
      getPlayerState(){return this.state}
      getPlaybackRate(){return this.rate??1}
      setPlaybackRate(v){this.rate=v}
      getCurrentTime(){if(this.state===1)this.time+=.08;return this.time}
      loadVideoById(opts){this.time=opts.startSeconds; this.state=1}
      pauseVideo(){this.state=2}
    }}
    onYouTubeIframeAPIReady()
  `}))
  await click('Add song')
  await click('YouTube')
  await page.getByLabel('YouTube URL').fill('https://youtu.be/M7lc1UVf-VE')
  await page.getByRole('switch',{name:'Find timed lyrics automatically'}).uncheck()
  await page.waitForFunction(()=>document.querySelector('dialog input[type=number]')?.value==='30')
  await click('Create lesson')
  await page.locator('.line').nth(1).click()
  await click('Practice key')
  assert(await page.getByLabel('Semitones').isDisabled())
  await click('Close')
  await click('Listen')
  await page.waitForFunction(()=>Number(document.querySelector('[type=range]').value)>7.25)
  await click('Stop')
  console.log('YouTube transport passed with mock SDK')

  // Supply known notes for a video with an unavailable player to test the piano fallback without cloud access.
  await page.unroute(sdk)
  await page.route(sdk,route=>route.fulfill({contentType:'text/javascript',body:"report({error:'offline'})"}))
  await page.evaluate(()=>{
    const songs=JSON.parse(localStorage.getItem('library'))
    songs.at(-1).song.phrases=songs[0].song.phrases.slice(0,5)
    localStorage.setItem('library',JSON.stringify(songs))
  })
  await page.reload()
  await click('Library')
  await page.locator('.pick').last().click()
  await page.locator('.pick[aria-busy=true]').waitFor({state:'detached'})
  await page.getByText('Video unavailable').waitFor()
  await click('Hear piano')
  await page.waitForFunction(()=>Number(document.querySelector('[type=range]').value)>0.25)
  console.log('Piano fallback passed')
  await click('Stop')
  await click('Practice key')
  await page.getByLabel('Semitones').fill('-5')
  await click('Apply key')
  await page.getByText('Transposed piano guide').waitFor()
  assert.equal(await page.locator('iframe').count(),0)
  await click('Hear piano')
  await page.waitForFunction(()=>Number(document.querySelector('[aria-label=Seek]').value)>0.25)
  await click('Stop')
  await click('Practice key')
  await click('Original key')
  await click('Apply key')
  await page.getByText('Video unavailable').waitFor()
  console.log('YouTube key switch and original player restoration passed')
} finally {
  await app.close()
}
