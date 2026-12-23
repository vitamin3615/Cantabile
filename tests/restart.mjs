import { _electron as electron } from 'playwright'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

const dir=await mkdtemp(join(tmpdir(),'cantabile-restart-'))
const executablePath=process.env.CANTABILE_EXE
const args=[...(executablePath?[]:['.']),'--user-data-dir='+dir,'--mute-audio']
const env={...process.env,GOOGLE_API_KEY:'',GEMINI_API_KEY:''}
/** Start the app on this test's own profile. */
const launch=()=>electron.launch({executablePath,args,env})

let app=await launch()
try {
  let page=await app.firstWindow()
  page.setDefaultTimeout(13000)
  // The placeholder key is only encrypted and stored. No request is made with it.
  const saved=await page.evaluate(()=>window.studio.configure(true,'placeholder-key'))
  assert.deepEqual([saved.enabled,saved.source],[true,'saved'])

  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].minimize())
  const second=spawn(executablePath??createRequire(import.meta.url)('electron'),args,{env,stdio:'ignore'})
  const timer=setTimeout(()=>second.kill(),15000)
  const [code]=await once(second,'exit')
  clearTimeout(timer)
  assert.equal(code,0,'a second launch should hand over to the open window and exit')
  assert.deepEqual(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().map(w=>w.isMinimized())),[false])
  await app.close()

  app=await launch()
  page=await app.firstWindow()
  const restored=await page.evaluate(()=>window.studio.status())
  assert.deepEqual([restored.enabled,restored.source],[true,'saved'],'the saved Gemini key should survive a restart')
  console.log('Second launch and saved key after restart passed')
} finally {
  await app.close()
}
