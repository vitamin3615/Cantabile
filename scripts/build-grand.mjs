// Build public/piano from the Salamander Grand Piano V3 FLAC samples: https://github.com/sfzinstruments/SalamanderGrandPiano
// Usage: node scripts/build-grand.mjs <folder with A0v5.flac, Ds1v5.flac ...> <ffmpeg>
import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const [source, ffmpeg = 'ffmpeg'] = process.argv.slice(2)
const out = fileURLToPath(new URL('../public/piano/', import.meta.url))
const rate = 48000
// Recorded layer and the middle of the MIDI velocities it covers. Keep in step with layers in src/grand.ts.
const layers = { 5: 45, 9: 68, 11: 84, 13: 100, 15: 116 }
const names = ['C', 'Ds', 'Fs', 'A']
// Share of its own and of the other microphone in each channel.
const own = 0.96, other = 0.26
// Cents that bring each recorded key, from A0 up in minor thirds, to equal temperament.
// They start from Markus Fiedler's retuning. C2 to D#6 are then corrected by the pitch this app detects in the samples.
const cents = [10, 13, 11, -3, -9, -5, -5, -2, -4, 2, 0, 0, -6, -4, -6, 0, -6, -7, -5, -5, -8, -13, -12, -13, -12, -17, -17, -27, -38, -38]

/** Decode a sample to interleaved 48 kHz stereo. */
function decode(file) {
  const raw = execFileSync(ffmpeg, ['-v', 'error', '-i', file, '-ac', '2', '-ar', String(rate), '-f', 'f32le', 'pipe:1'], { maxBuffer: 2 ** 28 })
  return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength >> 2)
}

const samples = Object.entries(layers).flatMap(([layer, velocity]) => cents.map((tune, i) => {
  const midi = 21 + 3 * i
  const file = join(source, `${names[(midi % 12) / 3]}${Math.floor(midi / 12) - 1}v${layer}.flac`)
  const pcm = decode(file)
  const peak = pcm.reduce((m, x) => Math.max(m, Math.abs(x)), 0)
  // Start just before the hammer, so that a note sounds when it is written.
  const onset = Math.max(0, pcm.findIndex((x) => Math.abs(x) > peak * 0.02) / 2 / rate - 0.002)
  const second = pcm.subarray(Math.round(onset * rate) * 2, Math.round((onset + 1) * rate) * 2)
  // The two microphones hear almost nothing in common. Blend them to the width of concert recordings.
  let left = 0, right = 0
  for (let k = 0; k < second.length; k += 2) {
    left += (own * second[k] + other * second[k + 1]) ** 2
    right += (own * second[k + 1] + other * second[k]) ** 2
  }
  return { file, midi, velocity, tune, onset, loudness: 10 * Math.log10((left + right) / second.length), lean: 10 * Math.log10(right / left) }
}))
// Give every layer the same loudness, so that the app alone decides how velocity becomes loudness.
const middle = (velocity) => samples.filter((s) => s.velocity === velocity).map((s) => s.loudness).sort((a, b) => a - b)[15]
// Some keys lean far to one side, which would pull a melody off centre. Keep at most 1.5 dB of it.
const pull = (midi) => {
  const lean = samples.filter((s) => s.midi === midi).map((s) => s.lean).sort((a, b) => a - b)[2]
  return (lean - Math.max(-1.5, Math.min(1.5, lean))) / 2
}
rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
for (const { file, midi, velocity, tune, onset } of samples) {
  const length = midi < 72 ? 8 : 5
  const l = 10 ** (pull(midi) / 20), r = 1 / l
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-i', file, '-af',
    `atrim=start=${onset.toFixed(5)}:duration=${length},asetpts=PTS-STARTPTS,pan=stereo|c0=${own * l}*c0+${other * l}*c1|c1=${own * r}*c1+${other * r}*c0,afade=t=in:d=0.001,afade=t=out:st=${length - 1.5}:d=1.5,volume=${(middle(84) - middle(velocity)).toFixed(2)}dB,asetrate=${Math.round(rate * 2 ** (tune / 1200))},aresample=${rate}:filter_size=64`,
    '-c:a', 'libopus', '-b:a', '160k', '-map_metadata', '-1', join(out, `${midi}-${velocity}.ogg`)])
}
const sizes = readdirSync(out).map((f) => statSync(join(out, f)).size)
console.log(`${sizes.length} samples, ${(sizes.reduce((a, b) => a + b, 0) / 2 ** 20).toFixed(1)} MB`)
