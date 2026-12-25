import { _electron as electron } from 'playwright'
import { existsSync } from 'node:fs'
import { mkdtemp,readFile,writeFile } from 'node:fs/promises'
import { join,resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { sampleRate,wav,waveBytes } from '../src/lesson.ts'
import { musicRate } from '../src/backing.ts'

const dir=await mkdtemp(join(tmpdir(),'cantabile-perform-'))
const song=join(dir,'Hillside.wav'),music=join(dir,'Guide.wav'),duet=join(dir,'Duet.wav')
/** Build an eight-second reference tone at the specified frequency for reliable source checks. */
const clip=hz=>wav(Float32Array.from({length:sampleRate*8},(_,i)=>.24*Math.sin(2*Math.PI*hz*i/sampleRate))).bytes
await writeFile(song,clip(220))
await writeFile(music,clip(440))

// Prepare a 6-second stereo vocal + instrumental mix to test local HT-Demucs vocal removal end to end.
const duetSamples=musicRate*6
const instL=new Float32Array(duetSamples),instR=new Float32Array(duetSamples)
for (let i=0;i<duetSamples;i++) {
  const t=i/musicRate
  const bass=.22*Math.sin(2*Math.PI*110*t)+.12*Math.sin(2*Math.PI*164.81*t)
  const pulse=(.5+.5*Math.sin(2*Math.PI*2*t))*.15*Math.sin(2*Math.PI*220*t)
  instL[i]=bass+pulse
  instR[i]=bass*.95+pulse*1.05
}
const vocalFixture=resolve('..','Temp','CantabileQC','f1_long_straight_a.wav')
let vocal,vocalKind='synthetic'
if (existsSync(vocalFixture)) {
  const raw=await readFile(vocalFixture)
  const at=raw.indexOf('data')+8
  const pcm=new Int16Array(raw.buffer,raw.byteOffset+at,duetSamples)
  vocal=Float32Array.from(pcm,s=>(s/32768)*.45)
  vocalKind='VocalSet'
} else {
  vocal=Float32Array.from({length:duetSamples},(_,i)=>{
    const t=i/musicRate, vib=5.5*t, phase=2*Math.PI*440*t+.45*Math.sin(2*Math.PI*vib)
    return .28*(Math.sin(phase)+.45*Math.sin(2*phase)+.22*Math.sin(3*phase))
  })
}
const mixL=Float32Array.from(instL,(v,i)=>v+vocal[i])
const mixR=Float32Array.from(instR,(v,i)=>v+vocal[i])
await writeFile(duet,waveBytes([mixL,mixR],musicRate))

/** Instrument the renderer to block microphone access and inspect generated karaoke audio blobs. */
const installHooks=()=>{
  if (window.__karaokeHooked) return
  window.__karaokeHooked=true
  window.micCalls=0
  window.musicBlobs=new Map()
  const makeUrl=URL.createObjectURL.bind(URL)
  URL.createObjectURL=blob=>{const url=makeUrl(blob);window.musicBlobs.set(url,blob);return url}
  navigator.mediaDevices.getUserMedia=()=>{window.micCalls++;throw new Error('Microphone opened in Karaoke')}
  const play=HTMLMediaElement.prototype.play
  HTMLMediaElement.prototype.play=function(){window.karaokeAudio=this;return play.call(this)}
}

const executablePath=process.env.CANTABILE_EXE
const app=await electron.launch({executablePath,args:[...(executablePath?[]:['.']),'--user-data-dir='+dir,'--mute-audio','--use-fake-device-for-media-stream'],
  env:{...process.env,GOOGLE_API_KEY:'',GEMINI_API_KEY:''}})
const errors=[]
try {
  const page=await app.firstWindow()
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(18000)
  await page.addInitScript(installHooks)
  await page.evaluate(installHooks)
  /** Activate an exact control in the visible studio or immersive karaoke overlay. */
  const click=name=>page.getByRole('button',{name,exact:true}).click()
  /** Report the voice input call count and saved take count across all songs. */
  const counts=()=>page.evaluate(()=>[window.micCalls,JSON.parse(localStorage.getItem('library')).reduce((n,e)=>n+e.history.length,0)])
  /** Estimate dominant tone by positive zero crossings in the actual music supplied to the player. */
  const sourceHz=()=>page.evaluate(async()=>{
    const blob=await window.musicBlobs.get(window.karaokeAudio.src).arrayBuffer()
    const decoded=await new OfflineAudioContext(1,1,16000).decodeAudioData(blob)
    const c=decoded.getChannelData(0)
    let crossings=0
    for (let i=16000;i<48000;i++) if (c[i]<=0 && c[i+1]>0) crossings++
    return crossings/2
  })
  /** Save a quality-control screenshot of the current performance layout. */
  const capture=name=>page.screenshot({path:resolve('reports',name+'.png')})
  await click('Skip for now')
  await click('Karaoke')
  const cursor=page.getByLabel('Karaoke position')
  await click('Play karaoke')
  await page.locator('.performance-lyrics__cue[data-count]').waitFor()
  await page.waitForFunction(()=>Number(document.querySelector('[aria-label="Karaoke position"]').value)>1.1)
  await page.locator('.performance-lyrics .cantabile-stage__token--sweeping').first().waitFor()
  const rhythmBox=await page.locator('.performance-rhythm__canvas').boundingBox()
  assert(rhythmBox && rhythmBox.width>100 && rhythmBox.height>=28,'expected visible rhythm histogram canvas during playback')
  await capture('karaoke')
  const demoPiano=await page.evaluate(async()=>{
    const buf=await window.musicBlobs.get(window.karaokeAudio.src).arrayBuffer()
    const view=new DataView(buf)
    return {channels:view.getUint16(22,true),rate:view.getUint32(24,true)}
  })
  assert.equal(demoPiano.rate,44100,'expected native 44.1 kHz Salamander demo piano WAV, got '+demoPiano.rate)
  assert.equal(demoPiano.channels,2,'expected stereo Salamander demo piano WAV, got '+demoPiano.channels)
  await click('Pause karaoke')
  const initial=Number(await cursor.inputValue())
  await page.waitForTimeout(160)
  assert(Math.abs(Number(await cursor.inputValue())-initial)<.03)
  await click('Next lyric')
  assert.equal(Number(await cursor.inputValue()),6)
  assert.match(await page.locator('.performance-lyrics__meta').innerText(),/Line 2 of 8/)
  await click('Previous lyric')
  assert.equal(Number(await cursor.inputValue()),0)
  await click('Full screen')
  await page.waitForFunction(()=>!!document.fullscreenElement)
  await page.locator('.performance-lyrics__current').waitFor()
  await click('Exit full screen')
  await page.waitForFunction(()=>!document.fullscreenElement)
  await click('Exit karaoke')
  assert.deepEqual(await counts(),[0,0])
  await click('Add song')
  await page.getByLabel('Choose song').setInputFiles(song)
  await page.locator('dialog textarea').fill('[00:00.00] Morning on the hill\n[00:03.00] 星光穿过云海\n[00:06.00] Looking for a silver sky')
  await click('Create lesson')
  await page.locator('dialog').waitFor({state:'detached'})
  await click('Practice key')
  await page.getByLabel('Semitones').fill('-2')
  await click('Apply key')
  await click('Karaoke')
  await click('Count-in')
  await click('Play karaoke')
  await page.waitForFunction(()=>window.karaokeAudio.currentTime>.35)
  await click('Pause karaoke')
  const shiftedTrack=await sourceHz()
  assert(Math.abs(shiftedTrack-196)<6,'expected transposed track at 196 Hz, got '+shiftedTrack)
  await page.getByLabel('Instrumental file').setInputFiles(music)
  await page.getByRole('button',{name:'My instrumental',exact:true}).waitFor()
  await page.getByLabel('Karaoke speed').selectOption('1.25')
  await click('Play karaoke')
  await page.waitForFunction(()=>window.karaokeAudio.playbackRate===1.25 && window.karaokeAudio.currentTime>1)
  const frequency=await sourceHz()
  assert(Math.abs(frequency-392)<5,'expected shifted stereo at 392 Hz, got '+frequency)
  await click('Next lyric')
  await page.waitForFunction(()=>document.querySelector('.performance-lyrics__meta').textContent.includes('Line 2'))
  // The studio's content is narrower than a large window, but Karaoke must fill it.
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1900,1000))
  await page.waitForFunction(()=>innerWidth>1800)
  const wide=await page.locator('dialog.performance').evaluate(d=>({left:d.getBoundingClientRect().left,
    gap:innerWidth-d.getBoundingClientRect().right,overflowX:d.scrollWidth-d.clientWidth}))
  assert.deepEqual(wide,{left:0,gap:0,overflowX:0})
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1030,730))
  await page.waitForTimeout(350)
  const layout=await page.evaluate(()=>{
    const center=document.querySelector('.performance-center')?.getBoundingClientRect()
    const controls=document.querySelector('.performance-controls')?.getBoundingClientRect()
    const dialog=document.querySelector('dialog.performance')
    return {
      overflowX:(dialog?.scrollWidth ?? 0)-(dialog?.clientWidth ?? 0),
      overlap:center && controls ? center.bottom-controls.top : 0,
      hasPiano:!!Array.from(document.querySelectorAll('.performance-options button')).find(b=>b.textContent?.includes('Piano melody')),
      hasAddPiano:!!Array.from(document.querySelectorAll('.performance-options button')).find(b=>b.textContent?.includes('Add piano'))
    }
  })
  assert(layout.overflowX<=1,'expected no horizontal overflow at 1030x730, got '+layout.overflowX)
  assert(layout.overlap<=1,'expected no overlap between lyrics center and controls at 1030x730, got '+layout.overlap)
  assert(!layout.hasPiano && !layout.hasAddPiano,'expected guessed Piano melody and Add piano hidden on uploaded file songs')
  await capture('karaoke-small')
  await click('Pause karaoke')
  await click('Exit karaoke')
  assert(await page.evaluate(()=>window.karaokeAudio.paused))
  assert.deepEqual(await counts(),[0,0])
  await click('Karaoke')
  await page.locator('button[aria-pressed=true]').filter({hasText:'My instrumental'}).waitFor()
  await page.keyboard.press('Escape')
  await page.locator('dialog.performance').waitFor({state:'detached'})
  await page.reload()
  await click('Library')
  await page.locator('.pick').last().click()
  await page.locator('.pick[aria-busy=true]').waitFor({state:'detached'})
  await click('Karaoke')
  await page.locator('.performance button[aria-pressed=true]').filter({hasText:'My instrumental'}).waitFor()
  await click('Exit karaoke')

  // Verify automatic background HT-Demucs vocal separation on upload, sub-beat Jianpu beams, and real-time Vocal volume mixing.
  await click('Add song')
  await page.getByLabel('Choose song').setInputFiles(duet)
  await page.locator('dialog textarea').fill('[00:00.00] 只是心中枷鎖 只是愛妳的心超出了界限 只是心中枷鎖 只是愛妳的心超出了界限 只是心中枷鎖 只是愛妳的心\n[00:03.80] Keep the groove')
  await click('Create lesson')
  await page.locator('dialog').waitFor({state:'detached'})
  const duetId=await page.evaluate(()=>JSON.parse(localStorage.getItem('library')).at(-1).song.id)
  await page.waitForFunction(id=>new Promise(resolve=>{
    const req=indexedDB.open('cantabile',1)
    req.onsuccess=()=>{
      const db=req.result, tx=db.transaction('audio','readonly')
      const get=tx.objectStore('audio').get(id+':backing')
      tx.oncomplete=()=>{db.close();resolve(get.result?.kind==='separated')}
      tx.onerror=()=>{db.close();resolve(false)}
    }
    req.onerror=()=>resolve(false)
  }),duetId,{timeout:45000})
  await page.getByText(/Preparing backing/).waitFor({state:'hidden'})
  await click('Karaoke')
  await page.locator('.performance button[aria-pressed=true]').filter({hasText:'Backing track'}).waitFor()
  const vocalSlider=page.getByLabel('Vocal volume')
  assert.equal(await vocalSlider.inputValue(),'0')
  await click('Count-in')
  await click('Play karaoke')
  await page.waitForFunction(()=>window.karaokeAudio.currentTime>.35)
  assert((await page.locator('.performance-lyrics [data-sub]').count())>=4,'expected 1-beat sub-beat Jianpu brackets on rapid phrase')
  const beamGeometry=await page.evaluate(()=>{
    const tokens=Array.from(document.querySelectorAll('.performance-lyrics__current [data-sub]'))
    const rows=[]
    for (const el of tokens) {
      const r=el.getBoundingClientRect()
      const row=rows.find(g=>Math.abs(g.top-r.top)<12)
      if (row) { row.top=Math.min(row.top,r.top); row.bottom=Math.max(row.bottom,r.bottom) }
      else rows.push({top:r.top,bottom:r.bottom})
    }
    rows.sort((a,b)=>a.top-b.top)
    const rhythmTop=document.querySelector('.performance-rhythm')?.getBoundingClientRect().top ?? Infinity
    return {rows,rhythmTop}
  })
  assert(beamGeometry.rows.length>=2,'expected rapid CJK lyric to wrap onto >=2 lines, got '+beamGeometry.rows.length)
  assert(beamGeometry.rows[0].bottom<=beamGeometry.rows[1].top+1,
    `expected zero overlap between line 1 beam box (${beamGeometry.rows[0].bottom.toFixed(1)}) and line 2 top (${beamGeometry.rows[1].top.toFixed(1)})`)
  assert(beamGeometry.rows.at(-1).bottom<=beamGeometry.rhythmTop+1,
    `expected zero overlap between last line beam box (${beamGeometry.rows.at(-1).bottom.toFixed(1)}) and rhythm area (${beamGeometry.rhythmTop.toFixed(1)})`)
  await capture('karaoke-subbeat')
  await vocalSlider.fill('0.35')
  await page.getByText(/Guide vocals at 35%/).waitFor()
  await vocalSlider.fill('1')
  await page.getByText(/Playing full original vocals/).waitFor()
  await vocalSlider.fill('0')
  await click('Pause karaoke')
  const separatedB64=await page.evaluate(async()=>{
    const buf=new Uint8Array(await window.musicBlobs.get(window.karaokeAudio.src).arrayBuffer())
    let s=''
    for (let i=0;i<buf.length;i+=0x8000) s+=String.fromCharCode(...buf.subarray(i,i+0x8000))
    return btoa(s)
  })
  const sepRaw=Buffer.from(separatedB64,'base64')
  const channels=sepRaw.readUInt16LE(22)
  assert.equal(channels,4,'expected 4-channel backing+original stem WAV, got '+channels)
  const dataAt=sepRaw.indexOf('data')+8
  const sepPcm=new Int16Array(sepRaw.buffer,sepRaw.byteOffset+dataAt,(sepRaw.length-dataAt)>>1)
  const outL=Float32Array.from({length:duetSamples},(_,i)=>(sepPcm[i*channels]??0)/32768)
  const origOutL=Float32Array.from({length:duetSamples},(_,i)=>(sepPcm[i*channels+2]??0)/32768)
  const dot=(a,b)=>{let s=0;for (let i=20000;i<duetSamples-20000;i++) s+=a[i]*b[i];return s}
  const instGain=dot(outL,instL)/dot(instL,instL)
  const origGain=dot(origOutL,mixL)/dot(mixL,mixL)
  const vocalAttenDb=20*Math.log10(Math.abs(dot(outL,vocal))/Math.abs(dot(mixL,vocal)))
  assert(instGain>.75,'expected backing preserved > 0.75, got '+instGain.toFixed(3))
  assert(origGain>.95,'expected original mix preserved > 0.95 in channels 2-3, got '+origGain.toFixed(3))
  assert(vocalAttenDb<-18,'expected vocal attenuation < -18 dB, got '+vocalAttenDb.toFixed(1)+' dB')
  await click('Exit karaoke')
  assert.deepEqual(await counts(),[0,0])
  assert.deepEqual(errors,[])
  console.log('Karaoke checks passed. Demo stereo piano',demoPiano.rate+'Hz/'+demoPiano.channels+'ch, transposed track',shiftedTrack,'Hz, instrumental',frequency,'Hz, 4-ch vocal mixer ('+vocalKind+'):',
    vocalAttenDb.toFixed(1),'dB vocal attenuation with',instGain.toFixed(3),'backing gain and',origGain.toFixed(3),'original gain. No microphone calls or saved takes.')
} finally {await app.close()}
