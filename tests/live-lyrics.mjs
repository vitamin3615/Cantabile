import { _electron as electron } from 'playwright'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Opt-in public metadata and embed checks. No real microphone, API key, downloaded media or lyric text in reports.
const dir=await mkdtemp(join(tmpdir(),'cantabile-catalog-'))
const executablePath=process.env.CANTABILE_EXE
const app=await electron.launch({
  executablePath,args:[...(executablePath?[]:['.']),'--user-data-dir='+dir,'--mute-audio','--use-fake-device-for-media-stream'],
  env:{...process.env,GOOGLE_API_KEY:'',GEMINI_API_KEY:''}
})
try {
  const page=await app.firstWindow()
  page.setDefaultTimeout(18000)
  await page.getByRole('button',{name:'Skip for now'}).click()
  const summary=await page.evaluate(async()=>{
    const tracks=await window.studio.lyrics('Yellow','Coldplay')
    const timed=tracks.find(t=>t.lines?.some(l=>l.words?.length))
    return {tracks:tracks.length,lines:timed?.lines.length,words:timed?.lines.flatMap(l=>l.words??[]).length}
  })
  console.log('LRCLIB',summary)
  assert(summary.tracks>0 && summary.lines>0 && summary.words>0)
  const id='yKNxeF4KMsY'
  const details=await page.evaluate(id=>window.studio.videoDetails(id),id)
  assert.match(details.title,/Yellow/i)
  await page.getByRole('button',{name:'Add song'}).click()
  await page.getByRole('button',{name:'YouTube',exact:true}).click()
  await page.getByLabel('YouTube URL').fill('https://youtu.be/'+id)
  await page.waitForFunction(()=>document.querySelector('dialog input[type=number]')?.value || document.querySelector('dialog .error'),null,{timeout:22000}).catch(()=>{})
  const length=Number(await page.getByLabel('Duration in seconds').inputValue())
  console.log('YouTube video metadata available, embedded duration',length)
  await page.waitForFunction(()=>Array.from(document.querySelectorAll('dialog input')).some(i=>/yellow/i.test(i.value)))
  await page.getByRole('button',{name:'Create lesson'}).click()
  if (!length) {
    await page.getByLabel('Recording version').selectOption({index:1})
    await page.getByRole('button',{name:'Create lesson'}).click()
  }
  await page.waitForFunction(()=>document.querySelector('header+main h1')?.textContent.toLowerCase().includes('yellow'))
  const info=await page.evaluate(()=>{
    const entry=JSON.parse(localStorage.getItem('library')).at(-1)
    return {title:entry.song.title,artist:entry.song.artist,count:entry.song.phrases.length,source:entry.lyrics,choosing:!!document.querySelector('dialog[open]')}
  })
  console.log('Public link import',info)
  assert(info.choosing || info.source?.source==='LRCLIB')
  if (info.choosing) {
    await page.getByRole('button',{name:'Apply lyrics'}).click()
  }
  await page.getByRole('button',{name:'Full song',exact:true}).click()
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1030,730))
  await page.getByLabel('Seek',{exact:true}).focus()
  await page.keyboard.press('End')
  await page.waitForFunction(()=>{
    const list=document.querySelector('.lines'), row=list?.querySelector('.here')
    return list?.scrollTop>0 && row===list.lastElementChild &&
      row.getBoundingClientRect().bottom<=list.getBoundingClientRect().bottom+1
  })
  await page.keyboard.press('Home')
  await page.waitForFunction(()=>document.querySelector('.lines')?.scrollTop===0)
  console.log('Followed the first and last lyric on a 1030 × 730 screen')
  await page.getByRole('button',{name:'Phrase',exact:true}).click()
  if (!length) {
    await page.getByRole('button',{name:'Add song'}).click()
    await page.getByRole('button',{name:'YouTube',exact:true}).click()
    await page.getByLabel('YouTube URL').fill('https://youtu.be/M7lc1UVf-VE')
    await page.getByRole('switch',{name:'Find timed lyrics automatically'}).uncheck()
    await page.waitForFunction(()=>Number(document.querySelector('dialog input[type=number]')?.value)>0)
    await page.getByRole('button',{name:'Create lesson'}).click()
    await page.waitForFunction(()=>!document.querySelector('dialog[open]'))
  }
  {
    await page.getByRole('button',{name:'Listen',exact:true}).click({timeout:12000})
    const start=Number(await page.getByLabel('Seek',{exact:true}).getAttribute('min'))
    await page.waitForFunction(start=>Number(document.querySelector('[aria-label=Seek]').value)>start+.15,start,{timeout:21000})
    console.log('Live YouTube transport advanced')
  }
} finally {
  await app.close()
  await rm(dir,{recursive:true,force:true,maxRetries:4})
}
