import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { detectMidi } from '../src/analysis.ts'

const FFMPEG = join(homedir(), 'miniconda3/envs/MyConda/Library/bin/ffmpeg.exe')
const SAMPLE_RATE = 44100
const SRC_DIR = process.argv[2] || resolve('..', 'Temp', 'salamander')
const OUT_FILE = fileURLToPath(new URL('../public/salamander.bin', import.meta.url))

const NOTES = [
  ['A1', 33], ['C2', 36], ['Ds2', 39], ['Fs2', 42],
  ['A2', 45], ['C3', 48], ['Ds3', 51], ['Fs3', 54],
  ['A3', 57], ['C4', 60], ['Ds4', 63], ['Fs4', 66],
  ['A4', 69], ['C5', 72], ['Ds5', 75], ['Fs5', 78],
  ['A5', 81], ['C6', 84], ['Ds6', 87],
]

/** Decode one Salamander MP3 to mono 44.1 kHz Float32Array, trim pre-attack silence, normalize, and measure exact MIDI pitch. */
function processNote(name, nominalMidi) {
  const mp3Path = join(SRC_DIR, `${name}.mp3`)
  if (!existsSync(mp3Path)) throw new Error(`Missing downloaded sample: ${mp3Path}`)
  const raw = execFileSync(
    FFMPEG,
    ['-v', 'error', '-i', mp3Path, '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'f32le', 'pipe:1'],
    { maxBuffer: 32 * 1024 * 1024 },
  )
  const samples = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength >> 2)
  let peak = 0
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]))
  if (peak < 1e-4) throw new Error(`Silent sample: ${name}`)

  // Locate hammer transient onset and leave a 10-sample cushion with a 6-sample micro-fade (< 0.4 ms latency).
  const thresh = Math.max(0.004, peak * 0.012)
  let onset = 0
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]) >= thresh) { onset = Math.max(0, i - 10); break }
  }

  const targetSec = nominalMidi <= 60 ? 2.6 : 1.8
  const maxLen = Math.min(samples.length - onset, Math.round(targetSec * SAMPLE_RATE))
  const out = new Float32Array(maxLen)
  const scale = 0.85 / peak
  const fadeOut = Math.min(Math.round(0.08 * SAMPLE_RATE), maxLen >> 2)
  for (let i = 0; i < maxLen; i++) {
    let s = samples[onset + i] * scale
    if (i < 6) s *= i / 6
    if (i >= maxLen - fadeOut) {
      const u = (maxLen - 1 - i) / fadeOut
      s *= 0.5 - 0.5 * Math.cos(Math.PI * u)
    }
    out[i] = s
  }

  // Measure actual sustained fundamental pitch so stretched acoustic tuning maps dead-on 12-TET.
  const winStart = Math.round(0.10 * SAMPLE_RATE)
  const winEnd = Math.min(out.length, Math.round(0.45 * SAMPLE_RATE))
  let trueMidi = nominalMidi
  if (nominalMidi >= 36 && winEnd - winStart >= 4096) {
    const ests = []
    for (let p = winStart; p + 4096 <= winEnd; p += 2048) {
      const m = detectMidi(out.subarray(p, p + 4096), SAMPLE_RATE, 50)
      if (m !== null && Math.abs(m - nominalMidi) < 0.45) ests.push(m)
    }
    if (ests.length) {
      ests.sort((a, b) => a - b)
      trueMidi = ests[ests.length >> 1]
    }
  }
  return { name, nominalMidi, trueMidi, samples: out }
}

const entries = NOTES.map(([name, midi]) => processNote(name, midi))
const headerBytes = 12 + entries.length * 16
const totalSamples = entries.reduce((sum, e) => sum + e.samples.length, 0)
const buf = Buffer.alloc(headerBytes + totalSamples * 2)
buf.write('SALP', 0, 'ascii')
buf.writeUInt32LE(SAMPLE_RATE, 4)
buf.writeUInt32LE(entries.length, 8)

let sampleCursor = 0
for (let i = 0; i < entries.length; i++) {
  const e = entries[i]
  const off = 12 + i * 16
  buf.writeInt32LE(e.nominalMidi, off)
  buf.writeFloatLE(e.trueMidi, off + 4)
  buf.writeUInt32LE(sampleCursor, off + 8)
  buf.writeUInt32LE(e.samples.length, off + 12)
  const pcm = new Int16Array(buf.buffer, buf.byteOffset + headerBytes + sampleCursor * 2, e.samples.length)
  for (let k = 0; k < e.samples.length; k++) {
    pcm[k] = Math.round(Math.max(-1, Math.min(1, e.samples[k])) * 32767)
  }
  sampleCursor += e.samples.length
  console.log(`${e.name.padEnd(3)} midi=${e.nominalMidi} true=${e.trueMidi.toFixed(3)} len=${(e.samples.length / SAMPLE_RATE).toFixed(2)}s`)
}

mkdirSync(resolve('public'), { recursive: true })
writeFileSync(OUT_FILE, buf)
console.log(`Wrote ${OUT_FILE} (${(buf.length / (1024 * 1024)).toFixed(2)} MB, ${entries.length} samples)`)
