import { contextBridge, ipcRenderer } from 'electron'
import type { CoachRequest, LessonRequest, PdfScoreRequest } from '../src/types'

if (process.isMainFrame) contextBridge.exposeInMainWorld('studio', {
  status: () => ipcRenderer.invoke('status'),
  configure: (enabled: boolean, key?: string) => ipcRenderer.invoke('configure', enabled, key),
  prepare: (request: LessonRequest) => ipcRenderer.invoke('prepare', request),
  coach: (request: CoachRequest) => ipcRenderer.invoke('coach', request),
  readScore: (request: PdfScoreRequest) => ipcRenderer.invoke('readScore', request),
  lyrics: (title:string, artist:string) => ipcRenderer.invoke('lyrics', title, artist),
  videoDetails: (id:string) => ipcRenderer.invoke('videoDetails', id),
  separate: (job:string, block:Float32Array) => ipcRenderer.invoke('separate', job, block),
  endSeparation: (job:string) => ipcRenderer.invoke('endSeparation', job),
  player: () => ipcRenderer.invoke('player')
})
