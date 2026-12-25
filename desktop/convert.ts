import { app } from 'electron'
import { spawn } from 'node:child_process'
import { join } from 'node:path'

/** Decode the first audio track of the file at this path to a 44.1 kHz stereo WAV, mixing surround sound down. */
export function convert(path:string) {
  const base=app.isPackaged ? process.resourcesPath : app.getAppPath()
  // The file: prefix keeps a path from being read as an option or another protocol.
  const child=spawn(join(base,'bin','ffmpeg.exe'),['-v','error','-nostdin','-i','file:'+path,'-map','0:a:0','-ac','2','-ar','44100',
    '-c:a','pcm_s16le','-f','wav','pipe:1'],{stdio:['ignore','pipe','ignore'],windowsHide:true})
  return new Promise<Uint8Array>((resolve,reject)=>{
    const parts:Buffer[]=[]
    child.stdout.on('data',part=>parts.push(part))
    child.once('error',reject)
    child.once('close',code=>code===0 ? resolve(Buffer.concat(parts)) :
      reject(new Error('Cannot read audio from this file. It may be damaged, copy-protected or in an unsupported format.')))
  })
}
