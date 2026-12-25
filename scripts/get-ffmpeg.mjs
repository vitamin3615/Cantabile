// Put the audio-only FFmpeg program (LGPL) in bin/. It reads the formats Chromium cannot: https://github.com/acoustid/ffmpeg-build
// Usage: node scripts/get-ffmpeg.mjs
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const name = 'ffmpeg-8.1.2-audio-encode-x86_64-w64-mingw32'
const sha256 = '937593a314dd529ce4db4b1e32fa259fd1ccaf288e0e6759d8faf4578cd03e9b'
const bin = fileURLToPath(new URL('../bin/', import.meta.url))

const response = await fetch(`https://github.com/acoustid/ffmpeg-build/releases/download/v8.1.2-1/${name}.tar.gz`)
if (!response.ok) throw new Error(`Download failed: ${response.status}`)
const archive = Buffer.from(await response.arrayBuffer())
if (createHash('sha256').update(archive).digest('hex') !== sha256) throw new Error('The download does not match its checksum.')
mkdirSync(bin, { recursive: true })
writeFileSync(bin + 'ffmpeg.tar.gz', archive)
// The full path avoids a Unix tar on PATH, which reads "C:" as a host name.
execFileSync(process.env.SystemRoot + '\\System32\\tar.exe', ['-xzf', 'ffmpeg.tar.gz', '--strip-components=2', `${name}/bin/ffmpeg.exe`], { cwd: bin })
rmSync(bin + 'ffmpeg.tar.gz')
console.log('Saved ' + bin + 'ffmpeg.exe')
