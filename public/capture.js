/** Collect mic samples in the audio clock domain. Only blocks after the count-in are sent. */
class Capture extends AudioWorkletProcessor {
  /** Read the absolute start frame and duration supplied with the recording request. */
  constructor(options) {
    super()
    this.start = options.processorOptions.start
    this.length = options.processorOptions.length
    this.pcm = new Float32Array(this.length)
    this.last = 0
  }
  /** Copy microphone input blocks and report short windows for live pitch detection. */
  process(inputs) {
    const input = inputs[0][0]
    if (!input) return true
    const pos = currentFrame - this.start
    const lo = Math.max(0, -pos)
    const hi = Math.min(input.length, this.length-pos)
    if (hi>lo) this.pcm.set(input.subarray(lo,hi),pos+lo)
    const end = pos + input.length
    if (end >= this.length) {
      this.port.postMessage({ pcm: this.pcm }, [this.pcm.buffer])
      return false
    }
    if (end>=1024 && end-this.last>=640) {
      this.last = end
      this.port.postMessage({ window: this.pcm.slice(end-1024,end), frame: end-512 })
    }
    return true
  }
}
registerProcessor('capture', Capture)
