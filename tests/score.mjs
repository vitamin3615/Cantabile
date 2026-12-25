import { _electron as electron } from 'playwright'
import { existsSync } from 'node:fs'
import { copyFile, mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { sampleRate, wav } from '../src/lesson.ts'
import { readEop } from '../src/score.ts'

/** Build a valid minimal .eop binary score with a title in one language. */
function makeSyntheticEop() {
  const keymapAt = 52 + 388
  const keymapBytes = 32 + 4 * 42
  const notes = [
    { start: 0.4, end: 1.0, code: 71 }, // RH B4 (71)
    { start: 1.05, end: 1.65, code: 73 }, // RH D5 (74)
    { start: 1.7, end: 2.3, code: 78 }, // RH E5 (76)
    { start: 2.35, end: 3.1, code: 71 }, // RH B4 (71)
    { start: 0.4, end: 3.1, code: 46 }, // LH E3 (52)
  ]
  const events = []
  for (const n of notes) {
    events.push({ t: n.start * 1000, st: 0x90, code: n.code })
    events.push({ t: n.end * 1000, st: 0x80, code: n.code })
  }
  events.sort((a, b) => a.t - b.t)
  events.push({ t: 3600, st: 0, code: 0 })
  const eventBytes = events.length * 16
  const plain = new Uint8Array(keymapAt + keymapBytes + eventBytes)
  const view = new DataView(plain.buffer)
  for (let i = 0; i < 13; i++) plain[i] = 'EveryonePiano'.charCodeAt(i)
  view.setUint32(16, 201, true)
  view.setUint32(20, 4, true)
  view.setUint32(24, 4, true)
  view.setUint32(28, 76, true)
  view.setUint32(32, 1, true)
  view.setUint32(40, keymapBytes, true)
  view.setUint32(44, eventBytes, true)
  const title = 'Test Score'
  for (let i = 0; i < title.length; i++) plain[308 + i] = title.charCodeAt(i)
  const keys = [
    { code: 71, hand: 0, midi: 71 },
    { code: 73, hand: 0, midi: 74 },
    { code: 78, hand: 0, midi: 76 },
    { code: 46, hand: 1, midi: 52 },
  ]
  keys.forEach((k, idx) => {
    const o = keymapAt + 32 + idx * 42
    view.setUint32(o, 10, true)
    view.setUint32(o + 4, k.code, true)
    view.setUint32(o + 8, k.hand, true)
    plain[o + 32] = 0x90
    plain[o + 33] = 0
    plain[o + 34] = k.midi
  })
  const evStart = keymapAt + keymapBytes
  events.forEach((e, idx) => {
    const o = evStart + idx * 16
    view.setFloat64(o, e.t, true)
    plain[o + 8] = e.st
    plain[o + 9] = e.code
  })
  const masked = new Uint8Array(plain.length)
  for (let i = 0; i < plain.length; i++) {
    const m = i & 31
    masked[i] = plain[i] ^ (0x71 + (m >> 2) + (m & 3))
  }
  return masked
}

/** Synthesize a clean vocal-like tone sequence matching a list of MIDI notes. */
function synthMelodyWav(notes, totalSec) {
  const pcm = new Float32Array(Math.ceil(totalSec * sampleRate))
  for (const n of notes) {
    const f0 = 440 * Math.pow(2, (n.midi - 69) / 12)
    const a = Math.max(0, Math.round(n.start * sampleRate))
    const b = Math.min(pcm.length, Math.round(n.end * sampleRate))
    for (let i = a; i < b; i++) {
      const t = (i - a) / sampleRate
      const env = Math.min(1, (i - a) / 160, (b - 1 - i) / 160)
      pcm[i] = 0.3 * env * (Math.sin(2 * Math.PI * f0 * t) + 0.35 * Math.sin(4 * Math.PI * f0 * t))
    }
  }
  return wav(pcm).bytes
}

const dir = await mkdtemp(join(tmpdir(), 'cantabile-score-'))
const realEop = resolve('..', 'Temp', '挪威的森林-伍佰.eop')
const eopFile = join(dir, '挪威的森林-伍佰.eop')
const synthEopBytes = makeSyntheticEop()
const synthEopFile = join(dir, 'MiniScore.eop')
await writeFile(synthEopFile, synthEopBytes)
const otherEopFile = join(dir, 'OtherArrangement.eop')
await writeFile(otherEopFile, synthEopBytes)
if (existsSync(realEop)) await copyFile(realEop, eopFile)
else await writeFile(eopFile, synthEopBytes)

const dummyPdf = join(dir, 'Sheet.pdf')
await writeFile(dummyPdf, Buffer.from('%PDF-1.4\n%%EOF\n'))

// Synthesize a 4.4s vocal WAV matching MiniScore shifted -12 st and x1.12 tempo so Workflow B alignment is deterministic.
const parsedMini = readEop(synthEopBytes, 'MiniScore.eop')
// The singer holds one note two semitones below the score so the audio and sheet-music guides stay distinguishable.
const vocalNotes = parsedMini.melody.map((n, i) => ({ start: 0.3 + n.start * 1.12, end: 0.3 + n.end * 1.12, midi: n.midi - (i === 1 ? 14 : 12) }))
const audioFile = join(dir, 'SungClip.wav')
const sungWav = synthMelodyWav(vocalNotes, 4.8)
await writeFile(audioFile, sungWav)

const executablePath = process.env.CANTABILE_EXE
const app = await electron.launch({
  executablePath,
  args: [...(executablePath ? [] : ['.']), '--user-data-dir=' + dir, '--use-fake-device-for-media-stream', '--mute-audio'],
  env: { ...process.env, GOOGLE_API_KEY: '', GEMINI_API_KEY: '' },
})
const errors = []
try {
  const page = await app.firstWindow()
  page.setDefaultTimeout(15000)
  page.on('pageerror', (e) => errors.push(e.message))
  const recordings = new Set()
  page.on('request', (r) => { if (r.url().includes('/piano/')) recordings.add(r.url()) })
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()) })
  const click = (name) => page.getByRole('button', { name, exact: true }).click()

  await page.evaluate(() => {
    const orig = URL.createObjectURL.bind(URL)
    window.scoreBlobs = []
    URL.createObjectURL = (blob) => {
      if (blob?.type === 'audio/wav') window.scoreBlobs.push(blob)
      return orig(blob)
    }
  })

  await click('Skip for now')

  // 1. PDF guardrail when Gemini is disabled in Settings.
  await click('Add song')
  await page.getByLabel('Choose song').setInputFiles(dummyPdf)
  await page.getByText(/Reading PDF sheet music needs Gemini/).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Create lesson', exact: true }).isDisabled(), true)
  await page.getByRole('button', { name: 'Close', exact: true }).click()

  // 2. Workflow A: Direct .eop import with 6:31 LRC timestamps placed cleanly onto a 3:19 two-hand piano score.
  await click('Add song')
  await page.getByLabel('Choose song').setInputFiles(eopFile)
  await page.getByText(/melody · .* accompaniment/).waitFor()
  // Pressing the current source, or visiting YouTube and returning, must leave the chosen score ready to import.
  await click('Audio or video')
  await click('YouTube')
  await click('Audio or video')
  await page.getByText(/melody · .* accompaniment/).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Create lesson', exact: true }).isDisabled(), false)
  await page.getByRole('switch', { name: 'Find timed lyrics automatically' }).uncheck()
  // Include an out-of-range [05:45.00] timestamp that would previously fail mapLines on a 3:19 score.
  await page.locator('dialog textarea').fill('[00:34.72] 讓我將妳心兒摘下\n[00:42.13] 看我在妳心中是否仍完美無瑕\n[05:45.00] 該如何才能解脫')
  await click('Create lesson')
  await page.locator('dialog').waitFor({ state: 'detached' })
  await page.locator('.meta').filter({ hasText: 'Sheet music' }).waitFor()
  await page.evaluate(() => { window.scoreBlobs = [] })
  await click('Listen')
  await page.waitForFunction(() => window.scoreBlobs.length > 0)
  const wavMeta = await page.evaluate(async () => {
    const buf = await window.scoreBlobs.at(-1).arrayBuffer()
    const v = new DataView(buf)
    const pcm = new Int16Array(buf.slice(44))
    let left = 0, right = 0, apart = 0
    for (let i = 0; i < pcm.length; i += 2) { left += pcm[i] ** 2; right += pcm[i + 1] ** 2; apart += (pcm[i] - pcm[i + 1]) ** 2 }
    return { channels: v.getUint16(22, true), rate: v.getUint32(24, true), level: Math.sqrt((left + right) / pcm.length) / 32768, width: apart / (left + right) }
  })
  assert.equal(wavMeta.rate, 44100)
  assert.equal(wavMeta.channels, 2)
  assert.ok(recordings.size > 2, 'the score should play on the recorded grand piano')
  assert.ok(wavMeta.level > 0.02 && wavMeta.width > 0.05, `expected an audible stereo piano, got ${JSON.stringify(wavMeta)}`)
  await click('Stop')

  // Verify Karaoke on standalone score song defaults to two-hand Piano melody and hides Add instrumental.
  await click('Karaoke')
  await page.locator('.performance button[aria-pressed=true]').filter({ hasText: 'Piano melody' }).waitFor()
  assert.equal(await page.locator('.performance button').filter({ hasText: 'Add instrumental' }).count(), 0)
  await click('Exit karaoke')

  // Verify score songs can be deleted from Library (unlike built-in demo).
  const scoreTitle = await page.locator('.track h1').textContent()
  await page.getByRole('button', { name: 'Remove ' + scoreTitle, exact: true }).click()
  await click('Remove from library')
  await page.locator('dialog').waitFor({ state: 'detached' })

  // 3. Workflow B: Attach .eop sheet music to an uploaded audio song -> unlocks Studio Piano & Karaoke Piano melody / Add piano.
  await click('Add song')
  await page.getByLabel('Choose song').setInputFiles(audioFile)
  await page.getByRole('switch', { name: 'Find timed lyrics automatically' }).uncheck()
  await page.locator('dialog textarea').fill('[00:00.50] Sing along with the score')
  await click('Create lesson')
  await page.locator('dialog').waitFor({ state: 'detached' })
  /** Store 16-bit samples as the last library song's vocal stem, as if its vocals were already separated. */
  const seedVocals = (samples) => page.evaluate(async (pcm) => {
    const { id } = JSON.parse(localStorage.getItem('library')).at(-1).song
    const db = await new Promise((ok, fail) => {
      const req = indexedDB.open('cantabile')
      req.onsuccess = () => ok(req.result)
      req.onerror = () => fail(req.error)
    })
    await new Promise((ok, fail) => {
      const tx = db.transaction('audio', 'readwrite')
      tx.objectStore('audio').put(Float32Array.from(pcm, (v) => v / 32768), id + ':vocals')
      tx.oncomplete = ok
      tx.onabort = () => fail(tx.error)
    })
    db.close()
  }, samples)
  await seedVocals(Array.from(new Int16Array(sungWav.slice(44).buffer)))
  await page.reload()
  await page.locator('.pick').last().click()
  await page.locator('.pick[aria-busy=true]').waitFor({state:'detached'})
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('library')).at(-1).vocalRefined)
  /** Read the saved guide pitches of the last library song. */
  const guidePitches = () => page.evaluate(() => {
    const { song } = JSON.parse(localStorage.getItem('library')).at(-1)
    return (song.guide ?? song.phrases.flatMap((p) => p.notes)).map((n) => Math.round(n.midi)).join(' ')
  })
  const sungGuide = await guidePitches()
  assert.equal(await page.getByRole('button', { name: 'Piano', exact: true }).count(), 0, 'Studio Piano should stay hidden before attaching sheet music')
  await click('Use sheet music')
  await page.getByLabel('Choose sheet music').setInputFiles(synthEopFile)
  await page.getByText(/Aligned \d+ melody notes/).waitFor()
  await click('Apply sheet music')
  await page.locator('dialog').waitFor({ state: 'detached' })
  assert.equal(await page.getByRole('button', { name: 'Piano', exact: true }).count(), 1, 'Studio Piano should unlock after attaching sheet music')
  assert.notEqual(await guidePitches(), sungGuide)

  await click('Karaoke')
  assert.equal(await page.locator('.performance-options button').filter({ hasText: 'Piano melody' }).count(), 1)
  assert.equal(await page.locator('.performance-options button').filter({ hasText: 'Add piano' }).count(), 1)
  await click('Exit karaoke')

  // Remove sheet music and confirm clean revert to audio-estimated guide.
  await click('Change sheet music')
  await click('Remove sheet music')
  await page.locator('dialog').waitFor({ state: 'detached' })
  assert.equal(await page.getByRole('button', { name: 'Use sheet music', exact: true }).count(), 1)
  await page.waitForFunction((sung) => {
    const { song } = JSON.parse(localStorage.getItem('library')).at(-1)
    return (song.guide ?? song.phrases.flatMap((p) => p.notes)).map((n) => Math.round(n.midi)).join(' ') === sung
  }, sungGuide)

  // 4. Add song with optional sheet music: the score waits for separated vocals, then replaces the estimate or reports why not.
  /** Import the sung clip with MiniScore attached, then reopen it with the given 16-bit samples as its vocal stem. */
  const importWithSheet = async (stem) => {
    await click('Add song')
    assert.equal(await page.getByLabel('Add sheet music').count(), 0, 'Sheet music should be offered only after choosing audio')
    await page.getByLabel('Choose song').setInputFiles(audioFile)
    await page.getByLabel('Add sheet music').setInputFiles(dummyPdf)
    await page.getByText(/Reading PDF sheet music needs Gemini/).waitFor()
    await click('Clear sheet music')
    await page.getByLabel('Add sheet music').setInputFiles(synthEopFile)
    await page.getByText('MiniScore.eop', { exact: true }).waitFor()
    await page.getByRole('switch', { name: 'Find timed lyrics automatically' }).uncheck()
    await page.locator('dialog textarea').fill('[00:00.50] Sing along with the score')
    await click('Create lesson')
    await page.locator('dialog').waitFor({ state: 'detached' })
    await page.getByRole('button', { name: 'Sheet music waiting for vocals', exact: true }).waitFor()
    await seedVocals(stem)
    await page.reload()
    await page.locator('.pick').last().click()
    await page.locator('.pick[aria-busy=true]').waitFor({state:'detached'})
  }
  const sungStem = Array.from(new Int16Array(sungWav.slice(44).buffer))
  await importWithSheet(sungStem)
  await page.getByRole('button', { name: 'Change sheet music', exact: true }).waitFor()
  const matched = await page.evaluate(() => JSON.parse(localStorage.getItem('library')).at(-1))
  assert.equal(matched.method, 'score')
  assert.equal(matched.pendingScore, undefined)
  assert.equal(matched.song.score.name, 'MiniScore.eop')
  const matchedNotes = matched.song.guide ?? matched.song.phrases.flatMap((p) => p.notes)
  assert.equal(matchedNotes.length, parsedMini.melody.length)
  matchedNotes.forEach((n, i) => assert(Math.abs(n.start - vocalNotes[i].start) < 0.15, `note ${i} at ${n.start}, sung at ${vocalNotes[i].start}`))
  assert.equal(await page.getByRole('button', { name: 'Piano', exact: true }).count(), 1)

  // A matched song can still take another file, and a score that does not fit leaves the current one in place.
  await click('Change sheet music')
  await page.getByLabel('Choose sheet music').setInputFiles(otherEopFile)
  await page.getByText(/Aligned \d+ melody notes/).waitFor()
  await click('Apply sheet music')
  await page.locator('dialog').waitFor({ state: 'detached' })
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('library')).at(-1).song.score.name === 'OtherArrangement.eop')
  await click('Change sheet music')
  await page.getByLabel('Choose sheet music').setInputFiles({ name: 'Broken.eop', mimeType: 'application/octet-stream', buffer: Buffer.from('not a score') })
  await page.locator('dialog [role=alert]').waitFor()
  assert.equal(await page.getByRole('button', { name: 'Apply sheet music', exact: true }).isDisabled(), true)
  await click('Close')
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('library')).at(-1).song.score.name), 'OtherArrangement.eop')

  await importWithSheet(sungStem.map(() => 0))
  await page.getByRole('alert').filter({ hasText: 'Could not match MiniScore.eop' }).waitFor()
  await page.getByRole('button', { name: 'Use sheet music', exact: true }).waitFor()
  const unmatched = await page.evaluate(() => JSON.parse(localStorage.getItem('library')).at(-1))
  assert.equal(unmatched.method, 'estimated')
  assert.equal(unmatched.song.score, undefined)

  // 5. During a long solo the empty stage says when the melody continues.
  await page.evaluate(() => {
    const library = JSON.parse(localStorage.getItem('library')), song = library.at(-1).song
    delete song.guide
    song.duration = 60
    song.phrases = [0, 40].map((start) => ({ start, end: start + 2, text: '讓我', notes: [{ start, end: start + 2, midi: 62 }],
      words: [{ text: '讓', start, end: start + 0.12 }, { text: '我', start: start + 0.12, end: start + 2 }] }))
    localStorage.setItem('library', JSON.stringify(library))
  })
  await page.reload()
  const skip = page.getByRole('button', { name: 'Skip for now', exact: true })
  if (await skip.count()) await skip.click()
  await page.locator('.pick').last().click()
  await page.locator('.pick[aria-busy=true]').waitFor({state:'detached'})
  await click('Full song')
  await page.locator('input[aria-label=Seek]').fill('20')
  await page.getByText('Instrumental · melody continues at 0:40', { exact: true }).waitFor()
  await page.locator('input[aria-label=Seek]').fill('41')
  await page.getByText(/^Instrumental · /).waitFor({ state: 'detached' })
  // Two quick syllables both keep their label under the bar.
  await page.waitForFunction(() => [...document.querySelectorAll('.cantabile-stage__bar-word')].map((e) => e.textContent).join('') === '讓我')

  // 6. Once the vocals are separated, catalog lyrics that are 2.75 s late move back onto the singing, and a written solo leaves the guide.
  // Credits at the start stopped the move in older versions, which still saved the lyrics as checked.
  const sungLines = [1.2, 5.9, 11.8, 15.1, 21.6, 27.4, 31]
  await page.evaluate((starts) => {
    const library = JSON.parse(localStorage.getItem('library')), entry = library.at(-1)
    entry.song.duration = 40
    entry.song.guide = [...starts, 36].map((start) => ({ start, end: start + 2, midi: 62 }))
    entry.song.phrases = [{ start: 0.1, end: 0.6, text: '作词：甲', notes: [] }, { start: 0.6, end: 3.95, text: '作曲：乙', notes: [] },
      ...starts.map((start, i) => ({ start: start + 2.75, end: (starts[i + 1] ?? 40) + (i < 6 ? 2.75 : 0), text: '讓我', notes: [] }))]
    entry.lyrics = { source: 'LRCLIB', timing: 'line', synced: true }
    entry.method = 'score'
    localStorage.setItem('library', JSON.stringify(library))
  }, sungLines)
  const lateStem = new Int16Array(40 * sampleRate)
  for (const start of sungLines) for (let i = 0; i < 2 * sampleRate; i++) lateStem[Math.round(start * sampleRate) + i] = 9000 * Math.sin(2 * Math.PI * 294 * i / sampleRate)
  await seedVocals(Array.from(lateStem))
  await page.reload()
  if (await skip.count()) await skip.click()
  await page.locator('.pick').last().click()
  await page.locator('.pick[aria-busy=true]').waitFor({state:'detached'})
  /** Check that every sung line of the newest song starts with the voice and holds its own note. */
  const checkLines = async () => {
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('library')).at(-1).song.phrases[2].start < 2)
    const phrases = await page.evaluate(() => JSON.parse(localStorage.getItem('library')).at(-1).song.phrases)
    assert.equal(phrases.length, 9)
    phrases.slice(2).forEach((p, i) => {
      assert(Math.abs(p.start - sungLines[i]) <= 0.1, `line ${i} at ${p.start}, sung at ${sungLines[i]}`)
      assert.equal(p.notes.length, 1)
    })
  }
  await checkLines()
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('library')).at(-1).song.guide.filter((n) => n.unsung).map((n) => n.start)), [36])

  // 7. A sheet chosen after the vocals are ready is checked against them too.
  await app.evaluate((_, syncedLyrics) => {
    globalThis.fetch = async () => Response.json([{ id: 1, trackName: 'Late', artistName: '', albumName: '', duration: 40, syncedLyrics }])
  }, ['[00:00.10]作词：甲', '[00:00.60]作曲：乙', ...sungLines.map((t) => `[00:${(t + 2.75).toFixed(2).padStart(5, '0')}]讓我`)].join('\n'))
  await click('Find lyrics')
  await page.getByLabel('Song title').fill('Late')
  await click('Search')
  await page.locator('.lyric-preview').getByText('00:03.95').waitFor()
  await click('Apply lyrics')
  await page.waitForFunction(() => !document.querySelector('dialog[open]'))
  await checkLines()
  assert.deepEqual(errors, [])
  console.log('Sheet music E2E checks passed (PDF guardrail, standalone .eop two-hand piano, MP3 alignment & piano unlock, removal, import with a recording, solo notice, late lyrics, hidden solo, chosen sheet).')
} finally {
  await app.close()
}
