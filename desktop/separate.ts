import { availableParallelism } from 'node:os'
import { InferenceSession, Tensor } from 'onnxruntime-node'
import { accompaniment, blockSize } from '../src/backing'

let session:InferenceSession|undefined

/** Run the bundled stereo model on one block supplied by the studio's main process. */
async function processAudio(block:Float32Array,model:string) {
  session ??= await InferenceSession.create(model,{
    executionProviders:['cpu'],intraOpNumThreads:Math.min(4,availableParallelism()),interOpNumThreads:1
  })
  const result=await session.run({mix:new Tensor('float32',block,[1,2,blockSize])})
  const data=result.stems.data
  if (!(data instanceof Float32Array)) throw new Error('The model returned an unknown audio format.')
  return accompaniment(data)
}

process.parentPort.on('message',async ({data})=>{
  try {
    process.parentPort.postMessage({mix:await processAudio(data.block,data.model)})
  } catch (error) {
    process.parentPort.postMessage({error:'Local vocal removal failed. '+(error instanceof Error?error.message:'')})
  }
})
