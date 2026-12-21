import { availableParallelism } from 'node:os'
import { InferenceSession, Tensor } from 'onnxruntime-node'
import { accompaniment, blockSize, vocalStem } from '../src/backing'

let session:InferenceSession|undefined

/** Run the bundled stereo model on one block and return packed [accompanimentL, accompanimentR, vocalsL, vocalsR]. */
async function processAudio(block:Float32Array,model:string) {
  session ??= await InferenceSession.create(model,{
    executionProviders:['cpu'],intraOpNumThreads:Math.min(4,availableParallelism()),interOpNumThreads:1
  })
  const result=await session.run({mix:new Tensor('float32',block,[1,2,blockSize])})
  const data=result.stems.data
  if (!(data instanceof Float32Array)) throw new Error('The model returned an unknown audio format.')
  const acc=accompaniment(data)
  const voc=vocalStem(data)
  const packed=new Float32Array(acc.length+voc.length)
  packed.set(acc,0)
  packed.set(voc,acc.length)
  return packed
}

process.parentPort.on('message',async ({data})=>{
  try {
    process.parentPort.postMessage({mix:await processAudio(data.block,data.model)})
  } catch (error) {
    process.parentPort.postMessage({error:'Local vocal removal failed. '+(error instanceof Error?error.message:'')})
  }
})
