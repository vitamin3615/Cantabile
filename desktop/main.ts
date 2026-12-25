import { app, BrowserWindow, ipcMain, safeStorage, session } from 'electron'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { coach, createLesson, readPdfScore } from './gemini'
import { findLyrics, videoDetails } from './lyrics'
import { endSeparation, separate } from './instrumental'
import { convert } from './convert'

app.setName('Cantabile')
const page = join(__dirname, '../dist/index.html')
const trusted = pathToFileURL(page).href
const configPath = join(app.getPath('userData'), 'coach.json')
const model = process.env.CANTABILE_MODEL || 'gemini-3.5-flash'
const supplied = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || ''
let saved = ''
let enabled = false

/** Load the opt-in separately from the credential. A different Windows account cannot decrypt a copied key. */
function loadConfig() {
  if (!existsSync(configPath)) return
  try {
    const data = JSON.parse(readFileSync(configPath, 'utf8'))
    if (data.secret) saved = safeStorage.decryptString(Buffer.from(data.secret, 'base64'))
    enabled = data.enabled === true && !!(saved || supplied)
  } catch { enabled = false }
}

/** Return connection metadata for display without exposing the API key to the renderer. */
function status() {
  return { enabled, source: saved ? 'saved' : supplied ? 'environment' : 'none', model }
}

/** Get the selected key for an explicitly enabled coach request. */
function key() {
  if (!enabled || !(saved || supplied)) throw new Error('Enable Gemini in Settings first.')
  return saved || supplied
}

// The YouTube SDK executes in an unprivileged cross-origin frame with no access to IPC or lesson data.
const player = createServer((req, res) => {
  if (req.url !== '/player' || req.headers.host !== new URL(playerOrigin).host) {
    res.writeHead(404).end()
    return
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline' https://www.youtube.com https://s.ytimg.com; frame-src https://www.youtube.com; style-src 'unsafe-inline'"
  })
  res.end(readFileSync(join(__dirname, '../dist/player.html')))
})
let playerOrigin = ''

/** Bind only the local player document to a loopback port on first YouTube use. */
async function playerUrl() {
  if (!playerOrigin) {
    await new Promise<void>((resolve, reject) => {
      player.once('error', reject).listen(0, '127.0.0.1', resolve)
    })
    const address = player.address()
    if (!address || typeof address === 'string') throw new Error('Player could not start.')
    playerOrigin = 'http://127.0.0.1:' + address.port
  }
  return playerOrigin
}

/** Open the studio window and register its operations. Electron must be ready before safeStorage can decrypt. */
function start() {
  loadConfig()
  const win = new BrowserWindow({
    width: 1392, height: 936, minWidth: 1010, minHeight: 700, show: false, autoHideMenuBar: true,
    backgroundColor: '#f9f8f5', icon: join(__dirname, '../dist/icon.png'),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false,
      backgroundThrottling: false
    }
  })
  win.removeMenu()
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', event => event.preventDefault())
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    contents === win.webContents && details.isMainFrame &&
    (permission === 'fullscreen' || (permission === 'media' && details.mediaType === 'audio')))
  session.defaultSession.setPermissionRequestHandler((contents, permission, grant, details) =>
    grant(contents === win.webContents && details.isMainFrame && details.requestingUrl === trusted &&
      (permission === 'fullscreen' || (permission === 'media' && 'mediaTypes' in details && !!details.mediaTypes?.every(t => t === 'audio')))))

  /** Register an IPC operation by name for requests from our bundled main document only. */
  function handle(name: string, action: (...args: any[]) => unknown) {
    ipcMain.handle(name, (event, ...args) => {
      if (event.senderFrame !== win.webContents.mainFrame || event.senderFrame.url !== trusted) throw new Error('Invalid sender.')
      return action(...args)
    })
  }
  handle('status', status)
  handle('player', playerUrl)
  handle('lyrics', (title, artist) => findLyrics(title, artist, app.getVersion()))
  handle('videoDetails', videoDetails)
  handle('convert', convert)
  handle('separate', separate)
  handle('endSeparation', endSeparation)
  win.webContents.on('did-start-loading',()=>endSeparation())
  win.on('closed',()=>endSeparation())
  handle('configure', (on: boolean, newKey?: string) => {
    const next = newKey === undefined ? saved : newKey.trim()
    if (on && !(next || supplied)) throw new Error('Enter a Gemini API key.')
    const secret = next ? safeStorage.encryptString(next).toString('base64') : ''
    writeFileSync(configPath, JSON.stringify({ enabled: on, secret }))
    saved = next
    enabled = on
    return status()
  })
  handle('prepare', request => createLesson(key(), model, request))
  handle('coach', request => coach(key(), model, request))
  handle('readScore', request => readPdfScore(key(), model, request))
  win.once('ready-to-show', () => win.show())
  void win.loadFile(page)
  app.on('second-instance', () => {
    if (win.isMinimized()) win.restore()
    win.focus()
  })
}

// Chromium locks the saved library to one process, so a second launch would open empty and lose its changes.
if (app.requestSingleInstanceLock()) void app.whenReady().then(start)
else app.quit()
app.on('window-all-closed', () => { player.close(); app.quit() })
