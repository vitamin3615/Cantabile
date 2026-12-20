import { offlineLesson, track } from './analysis'
import { sampleRate } from './lesson'

self.onmessage = ({data}) => {
  try {
    const output = data.task === 'song' ? offlineLesson(data.pcm, sampleRate, data.title) : track(data.pcm, sampleRate)
    self.postMessage({output})
  } catch (error) {
    self.postMessage({error:String(error)})
  }
}
