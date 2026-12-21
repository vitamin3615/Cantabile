import { app, utilityProcess } from 'electron'
import { join } from 'node:path'
import { blockSize } from '../src/backing'

type Result = { mix?:Float32Array; error?:string }
type Request = { finish:(mix:Float32Array)=>void; fail:(error:Error)=>void }
let current:{id:string; child:Electron.UtilityProcess; request?:Request}|undefined

/** Close the specified job, or any active job when the owning document closes. */
export function endSeparation(id?:string) {
  if (!current || (id!==undefined && id!==current.id)) return
  const job=current
  current=undefined
  job.request?.fail(new Error('Backing preparation stopped.'))
  job.child.kill()
}

/** Run one fixed-size audio block in the isolated CPU process, reusing the model for this song. */
export function separate(id:string, block:Float32Array) {
  if (typeof id!=='string' || !/^[a-z0-9-]{1,64}$/i.test(id) || !(block instanceof Float32Array) || block.length!==blockSize*2)
    throw new Error('Incorrect audio block.')
  if (!current) {
    const child=utilityProcess.fork(join(__dirname,'separate.cjs'),[],{serviceName:'Cantabile instrumental'})
    current={id,child}
    child.on('message',({mix,error}:Result)=>{
      if (current?.child!==child || !current.request) return
      const pending=current.request
      current.request=undefined
      if (mix?.length===blockSize*2 || mix?.length===blockSize*4) pending.finish(mix)
      else pending.fail(new Error(error||'The instrumental could not be created.'))
    })
    child.once('exit',()=>{
      if (current?.child!==child) return
      current.request?.fail(new Error('The separation process stopped. Try closing other apps or use piano.'))
      current=undefined
    })
  }
  if (current.id!==id || current.request) throw new Error('Another instrumental is being prepared.')
  const job=current
  return new Promise<Float32Array>((finish,fail)=>{
    job.request={finish,fail}
    const base=app.isPackaged ? process.resourcesPath : app.getAppPath()
    job.child.postMessage({block,model:join(base,'models','htdemucs.onnx')})
  })
}
