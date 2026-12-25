import { _electron as electron } from 'playwright'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { detectMidi } from '../src/analysis.ts'
import { waveBytes } from '../src/lesson.ts'

const dir=await mkdtemp(join(tmpdir(),'cantabile-formats-'))
const rate=44100, seconds=6
const voice=Float32Array.from({length:rate*seconds},(_,i)=>.4*Math.sin(2*Math.PI*220*i/rate))
const quiet=new Float32Array(voice.length)
const source=join(dir,'source.wav'), surround=join(dir,'surround.wav')
await writeFile(source,waveBytes([voice,voice],rate))
// Front left, front right, center, bass and two rear channels. Only the center has the singer.
await writeFile(surround,waveBytes([quiet,quiet,voice,quiet,quiet,quiet],rate))
/** Encode a recording with the bundled FFmpeg, whose Vorbis and Opus encoders need -strict -2. Return the new file's path. */
function encode(input,name,...options) {
  const file=join(dir,name)
  execFileSync('bin/ffmpeg.exe',['-v','error','-i',input,'-strict','-2',...options,file])
  return file
}
const files=[
  encode(source,'Flac.flac'), encode(source,'Vorbis.ogg'), encode(source,'Opus.opus','-ar','48000'),
  encode(source,'Alac.m4a','-c:a','alac'), encode(source,'Aiff.aiff'), encode(source,'Wma.wma','-c:a','wmav2'),
  encode(source,'WavPack.wv'), encode(source,'Tta.tta'), encode(source,'Ac3.ac3'), encode(source,'Mp2.mp2'),
  encode(surround,'Surround.flac'),
  ...process.argv.slice(2)
]
const broken=join(dir,'Broken.ape'), sheet=join(dir,'Sheet.lrc'), words=join(dir,'Words.txt'), empty=join(dir,'Empty.lrc')
await writeFile(broken,'not audio')
// "我的心" and "在等你" in GBK, each followed by a translation at the same time.
await writeFile(sheet,Buffer.from('[00:01.00]\xce\xd2\xb5\xc4\xd0\xc4\n[00:01.00]My heart\n[00:04.00]\xd4\xda\xb5\xc8\xc4\xe3\n[00:04.00]Waiting','latin1'))
await writeFile(words,'First line\nSecond line\nThird line')
await writeFile(empty,'[ti:]')

const executablePath=process.env.CANTABILE_EXE
const app=await electron.launch({
  executablePath,args:[...(executablePath?[]:['.']),'--user-data-dir='+dir,'--mute-audio'],
  env:{...process.env,GOOGLE_API_KEY:'',GEMINI_API_KEY:''}
})
try {
  const page=await app.firstWindow()
  page.setDefaultTimeout(13000)
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  const click=name=>page.getByRole('button',{name,exact:true}).click()
  await click('Skip for now')
  await click('Add song')
  await page.getByRole('switch',{name:'Find timed lyrics automatically'}).uncheck()
  await page.getByLabel('Choose song').setInputFiles(broken)
  await click('Create lesson')
  await page.getByText(/^Cannot read audio from this file/).waitFor()
  await click('Close')

  for (const file of files) {
    await click('Add song')
    await page.getByLabel('Choose song').setInputFiles(file)
    await click('Create lesson')
    await page.locator('dialog').waitFor({state:'detached'})
    const {title,duration,frame}=await page.evaluate(async()=>{
      const {song}=JSON.parse(localStorage.getItem('library')).at(-1)
      const db=await new Promise((ok,fail)=>{
        const req=indexedDB.open('cantabile')
        req.onsuccess=()=>ok(req.result)
        req.onerror=()=>fail(req.error)
      })
      const blob=await new Promise((ok,fail)=>{
        const req=db.transaction('audio').objectStore('audio').get(song.id+':stereo')
        req.onsuccess=()=>ok(req.result)
        req.onerror=()=>fail(req.error)
      })
      db.close()
      const pcm=new Int16Array(await blob.arrayBuffer(),44)
      return {title:song.title,duration:song.duration,frame:Array.from({length:2048},(_,i)=>pcm[(88200+i)*2]/32768)}
    })
    console.log('Imported',title,duration)
    if (process.argv.includes(file)) continue
    assert(Math.abs(duration-seconds)<.1,title+' lasts '+duration)
    assert(Math.abs(detectMidi(Float32Array.from(frame),rate)-57)<.2,title+' lost the singer')
  }

  /** Read the lyrics of the last song in the library. */
  const lyrics=()=>page.evaluate(()=>{
    const {song,lyrics}=JSON.parse(localStorage.getItem('library')).at(-1)
    return {source:lyrics.source,timing:lyrics.timing,lines:song.phrases.map(p=>p.text)}
  })
  await click('Add song')
  await page.getByLabel('Choose song').setInputFiles(source)
  await page.getByLabel('Upload lyrics').setInputFiles(empty)
  await page.getByText('No lyrics were found in this file.').waitFor()
  await page.getByLabel('Upload lyrics').setInputFiles(sheet)
  await page.getByText('Sheet.lrc · 2 extra lines without their own time left out').waitFor()
  await page.screenshot({path:'reports/upload-lyrics.png'})
  await click('Create lesson')
  await page.locator('dialog').waitFor({state:'detached'})
  assert.deepEqual(await lyrics(),{source:'File',timing:'line',lines:['我的心','在等你']})
  await click('Edit lyrics and tempo')
  await page.getByLabel('Upload lyrics').setInputFiles(words)
  await page.getByText('Words.txt').waitFor()
  await page.screenshot({path:'reports/edit-lyrics.png'})
  await click('Save changes')
  await page.locator('dialog').waitFor({state:'detached'})
  assert.deepEqual(await lyrics(),{source:'File',timing:'estimated',lines:['First line','Second line','Third line']})

  await click('Karaoke')
  await page.getByLabel('Instrumental file').setInputFiles(files[5])
  await page.getByRole('button',{name:'My instrumental',exact:true}).waitFor()
  assert.deepEqual(errors,[])
  console.log('Audio format, surround, unreadable file, lyric upload and instrumental checks passed')
} finally {await app.close()}
