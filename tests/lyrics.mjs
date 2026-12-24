import { _electron as electron } from 'playwright'
import assert from 'node:assert/strict'
import { writeFile,mkdtemp } from 'node:fs/promises'
import { join,resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { stringify } from 'yaml'
import { sampleRate, wav } from '../src/lesson.ts'

const dir=await mkdtemp(join(tmpdir(),'cantabile-lyrics-'))
const songFile=join(dir,'Ember Hill - Window Light.wav')
const microphone=join(dir,'mic.wav')
const duration=8
/** Synthesize a steady vowel. The guide alone raises line two by two semitones. */
function tone(guide) {
  return wav(Float32Array.from({length:sampleRate*duration},(_,i)=>{
    const t=i/sampleRate, local=t%2
    const hz=guide && t>=2 && t<4?246.94:220
    const amp=Math.max(0,Math.min(1,local*40,(1.88-local)*40))
    return amp*.25*Math.sin(local*2*Math.PI*hz)
  })).bytes
}
await writeFile(songFile,tone(true))
await writeFile(microphone,tone(false))
const lyrics=['Morning light','Open sky','River song','Home again']
const lines=lyrics.map((text,i)=>{
  const [one,two]=text.split(' '),start_ms=i*2000
  return {text,start_ms,end_ms:start_ms+2000,words:[
    {text:one+' ',start_ms,end_ms:start_ms+550},{text:two,start_ms:start_ms+1250}
  ]}
})
const track={id:106,trackName:'Window Light',artistName:'Ember Hill',albumName:'First Light',duration,
  syncedLyrics:lyrics.map((line,i)=>'[00:0'+2*i+'] '+line).join('\n'),hasWordSync:true,lyricsfile:stringify({lines})}
const choices=[
  {...track,id:101,trackName:'Window Light (Live)',albumName:'Tour',duration:17},track,
  {...track,id:107,hasWordSync:false,albumName:'Solo',syncedLyrics:'[00:00.00] Dawn\n[00:04.00] Dusk'},
  {...track,id:108,hasWordSync:false,albumName:'Acoustic',syncedLyrics:null,plainLyrics:'Here we go\nAll the way'}
]
const executablePath=process.env.CANTABILE_EXE
const app=await electron.launch({executablePath,
  args:[...(executablePath?[]:['.']),'--user-data-dir='+dir,'--use-fake-device-for-media-stream','--mute-audio','--use-file-for-fake-audio-capture='+microphone],
  env:{...process.env,GOOGLE_API_KEY:'',GEMINI_API_KEY:''}
})
const failures=[]
try {
  const page=await app.firstWindow()
  page.setDefaultTimeout(14000)
  page.on('pageerror',error=>failures.push(error.message))
  await app.evaluate((_,data)=>{
    globalThis.catalogCalls=[]
    globalThis.fetch=async (url,init)=>{
      const u=new URL(url)
      if (u.origin!=='https://lrclib.net' || init.body!==undefined) throw new Error('Unexpected request')
      globalThis.catalogCalls.push([...u.searchParams.keys()])
      const title=u.searchParams.get('track_name')
      if (title==='Offline') throw new TypeError('offline')
      if (title==='Missing'||u.searchParams.has('q')) return Response.json([])
      return Response.json(data)
    }
  },choices)
  /** Select a single visible button by its exact accessible name. */
  const click=name=>page.getByRole('button',{name,exact:true}).click()
  /** Return the newest saved song without reading an actual user profile. */
  const saved=()=>page.evaluate(()=>JSON.parse(localStorage.getItem('library')).at(-1))
  /** Wait for the main studio to replace the current dialog. */
  const closed=()=>page.waitForFunction(()=>!document.querySelector('dialog[open]'))
  /** Check the displayed progress count in the selected practice key. */
  const count=async n=>assert.equal(await page.locator('.lyric-meter').getAttribute('aria-valuenow'),String(n))
  /** Capture the running studio with synthetic lyrics only. */
  const capture=name=>page.screenshot({path:resolve('reports',name+'.png'),fullPage:true})
  /** Seek by original song seconds, including the silent gap between two word stamps. */
  async function seek(value) {
    await page.getByLabel('Seek',{exact:true}).evaluate((el,t)=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,String(t))
      el.dispatchEvent(new Event('input',{bubbles:true}))
    },value)
    await page.waitForFunction(t=>Math.abs(+document.querySelector('[aria-label=Seek]').value-t)<.02,value)
  }
  await click('Skip for now')
  await click('Add song')
  await page.getByLabel('Choose song').setInputFiles(songFile)
  await page.getByText('Reading song tags…').waitFor({state:'hidden'})
  assert.equal(await page.getByLabel('Song title').inputValue(),'Window Light')
  assert.equal(await page.getByLabel('Artist',{exact:true}).inputValue(),'Ember Hill')
  await capture('import-lyrics')
  await click('Create lesson');await closed()
  const first=await saved()
  assert.equal(first.lyrics.timing,'word')
  assert.equal(first.song.phrases[1].words[1].start,3.25)
  assert.equal(first.song.phrases.length,4)
  await count(0)
  await click('Full song')
  await seek(.82)
  await page.waitForFunction(()=>document.querySelector('.line-fill')?.getAttribute('aria-valuenow')==='50')
  for(const surface of ['.cantabile-stage__lyric-current','.line.here']) {
    assert.equal(await page.locator(surface+' .cantabile-stage__token--sung').textContent(),'Morning')
    assert.equal(await page.locator(surface+' .cantabile-stage__token--sweeping').count(),0)
  }
  // Full song labels its bars like Phrase and Section do.
  await page.waitForFunction(()=>[...document.querySelectorAll('.cantabile-stage__bar-word:not(.cantabile-stage__bar-word--dim)')].map(e=>e.textContent).join(' ')==='Morning light')
  await seek(3.55)
  await page.waitForFunction(()=>document.querySelector('.line.here .cantabile-stage__token-base')?.textContent==='sky')
  assert.equal(await page.locator('.cantabile-stage__lyric-current .cantabile-stage__token-base').textContent(),'sky')
  assert.equal(await page.locator('.line-fill').getAttribute('aria-valuenow'),'70')
  await seek(0)
  await page.getByLabel('Speed').selectOption('0.75')
  await click('Listen')
  await page.waitForFunction(()=>Number(document.querySelector('[aria-label=Seek]').value)>2.15)
  assert.match(await page.locator('.line.here').getAttribute('aria-label'),/Line 2/)
  await click('Stop')
  await page.getByLabel('Speed').selectOption('1')
  await page.getByRole('switch',{name:'Auto mode'}).uncheck()
  await click('Sing')
  await page.waitForFunction(()=>Number(document.querySelector('[aria-label=Seek]').value)>4.12)
  assert.match(await page.locator('.line.here').getAttribute('aria-label'),/Line 3/)
  assert.equal(await page.locator('.line-position').textContent(),'Line 3 of 4')
  assert(Number(await page.locator('.lyric-position').getAttribute('aria-valuenow'))>50)
  await capture('sing-lyrics')
  await page.getByText('Take review',{exact:true}).waitFor()
  const take=(await saved()).history.at(-1)
  console.log('Full song line scores',take.lines)
  assert.equal(take.lines.length,4)
  assert(take.lines.every(line=>line.coverage>=10))
  assert(take.lines[0].pitch>80 && take.lines[1].pitch<30)
  await click('Replay my take')
  await page.waitForFunction(()=>Number(document.querySelector('[aria-label=Seek]').value)>.15)
  await count(4)
  await click('Stop')
  await click('Review line 2')
  assert.equal(await page.locator('.line.here').getAttribute('data-status'),'review')
  assert.match(await page.locator('.line-detail').textContent(),/1 take/)
  await page.waitForTimeout(250)
  await capture('lyric-progress')
  await click('Sing')
  await page.getByText('Take review',{exact:true}).waitFor()
  await click('Lyrics')
  assert.match(await page.locator('.line-detail').textContent(),/2 takes/)
  await count(4)
  await click('Progress')
  await page.locator('summary').last().click()
  assert.equal(await page.locator('details[open] .history-lines>div').count(),4)
  await page.reload()
  assert.match(await page.locator('.library-progress').last().textContent(),/4 of 4 lines practiced/)
  await page.locator('.pick').last().click()
  await page.locator('.pick[aria-busy=true]').waitFor({state:'detached'})
  await count(4)
  await click('Practice key')
  await page.getByLabel('Semitones').fill('-2')
  await click('Apply key')
  await count(0)
  await click('Practice key')
  await click('Original key');await click('Apply key')
  await count(4)
  await click('Edit lyrics and tempo')
  const editor=page.getByLabel('Timed lyrics')
  await editor.fill((await editor.inputValue()).replace('Morning light','Morning tide'))
  await click('Save changes')
  await count(4)
  assert.equal((await saved()).song.phrases[1].words.length,2)
  await click('Find lyrics')
  await page.locator('.match-list button').first().waitFor()
  await page.locator('.match-list button').filter({hasText:'Solo'}).click()
  await click('Later')
  assert.equal(await page.locator('.lyric-preview time').first().textContent(),'00:00.25')
  await capture('find-lyrics')
  await click('Close')
  await count(4)
  assert.equal((await saved()).song.phrases[0].text,'Morning tide')
  await click('Find lyrics')
  await page.locator('.match-list button').filter({hasText:'Solo'}).click()
  await click('Later')
  await click('Apply lyrics')
  await count(0)
  const next=await saved()
  assert.equal(next.song.phrases[0].start,.25)
  assert.equal(next.song.phrases.length,2)
  assert.equal(next.history.length,2)
  assert.equal(next.mapRevision,1)
  await click('Progress')
  await page.locator('summary').last().click()
  await page.getByText('Earlier melody or lyric timing').last().waitFor()
  await click('Studio')
  /** Read the displayed start of a line, by its text, while its timing is being fixed. */
  const shown=async text=>{
    const [m,s]=(await page.locator('.line',{hasText:text}).locator('.stamp').textContent()).split(':')
    return m*60+Number(s)
  }
  /** Wait until the song plays past this time, then click the line with this text. */
  async function markAt(text,time) {
    await page.waitForFunction(t=>Number(document.querySelector('[aria-label=Seek]').value)>=t,time)
    await page.locator('.line',{hasText:text}).click()
  }
  await click('Fix timing')
  assert(await page.getByRole('button',{name:'Sing',exact:true}).isDisabled())
  await markAt('Dawn',1.2)
  await page.getByText(/All lines moved .* later/).waitFor()
  const dawn=await shown('Dawn')
  assert(dawn>=.7 && dawn<=2,'Dawn starts near the click, not at '+dawn)
  assert(Math.abs(await shown('Dusk')-dawn-4)<=.11,'Dusk moves with it')
  await capture('fix-timing')
  await page.waitForFunction(()=>Number(document.querySelector('[aria-label=Seek]').value)>=6)
  await page.keyboard.press('Space')
  await page.getByText(/Last line moved .* later/).waitFor()
  assert(await shown('Dusk')>=5.4 && await shown('Dawn')===dawn,'Space marks the next line only')
  await click('Undo')
  assert(Math.abs(await shown('Dusk')-dawn-4)<=.11)
  await click('Later')
  assert(Math.abs(await shown('Dawn')-dawn-.1)<=.11)
  await click('Cancel')
  assert.equal((await saved()).song.phrases[0].start,.25,'Cancel keeps the saved timing')
  await seek(0)
  await click('Fix timing')
  await markAt('Dawn',1.2)
  await click('Save')
  const fixed=await saved()
  assert(fixed.song.phrases[0].start>=.7 && fixed.song.phrases[0].start<=2,'Saved start '+fixed.song.phrases[0].start)
  assert.equal(fixed.mapRevision,2)
  assert.equal(fixed.history.length,2)
  assert.deepEqual([fixed.lyrics.source,fixed.lyrics.synced],['LRCLIB',true])
  await page.reload()
  await page.locator('.pick').last().click()
  await page.locator('.pick[aria-busy=true]').waitFor({state:'detached'})
  assert.equal((await saved()).song.phrases[0].start,fixed.song.phrases[0].start,'The fix survives a restart')
  await click('Find lyrics')
  await page.getByLabel('Song title').fill('Missing')
  await click('Search')
  await page.getByText(/No matches/).waitFor()
  await page.getByLabel('Song title').fill('Offline')
  await click('Search')
  await page.getByRole('alert').filter({hasText:'LRCLIB'}).waitFor()
  await click('Close')
  await click('Add song')
  await page.getByLabel('Choose song').setInputFiles(songFile)
  await page.getByRole('switch',{name:'Find timed lyrics automatically'}).uncheck()
  await click('Create lesson');await closed()
  assert.equal((await saved()).lyrics,undefined)
  const requests=await app.evaluate(()=>globalThis.catalogCalls)
  assert.equal(requests.length,4)
  assert(requests.every(keys=>keys.every(k=>['track_name','artist_name','q'].includes(k))))
  for (const file of process.argv.slice(2)) {
    await click('Add song')
    await page.getByLabel('Choose song').setInputFiles(file)
    await page.getByText(/Using lyrics stored in the file/).waitFor()
    assert.equal(await page.getByLabel('Song title').inputValue(),'Window Light')
    assert.equal(await page.getByLabel('Artist',{exact:true}).inputValue(),'Ember Hill')
    await click('Create lesson');await closed()
    const imported=await saved()
    assert.equal(imported.lyrics.source,'Embedded')
    assert.equal(imported.song.phrases[1].start,6)
  }
  assert.equal(await app.evaluate(()=>globalThis.catalogCalls.length),requests.length)
  assert.deepEqual(failures,[])
  console.log('Word sync, karaoke, replay, recorded progress, persistence, practice key, mapping, metadata and offline checks passed')
} finally {await app.close()}
