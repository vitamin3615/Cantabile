import { shiftAudio, shiftChannels } from './shift'

// A dedicated worker isolates WASM and releases all its audio buffers when the key changes.
self.onmessage = async ({data}) => {
  try {
    if (data.channels) {
      const channels=await shiftChannels(data.channels,data.rate,data.semitones)
      self.postMessage({channels},{transfer:channels.map(c=>c.buffer)})
      return
    }
    const output = await shiftAudio(data.samples,data.semitones)
    self.postMessage({output}, {transfer:[output.buffer]})
  } catch {
    self.postMessage({error:'Could not shift this recording. Use the piano guide or return to the original key.'})
  }
}
