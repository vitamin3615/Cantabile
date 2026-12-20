import { contextBridge, ipcRenderer } from 'electron'
import type { CoachRequest, LessonRequest } from '../src/types'

if (process.isMainFrame) contextBridge.exposeInMainWorld('studio', {
  status: () => ipcRenderer.invoke('status'),
  configure: (enabled: boolean, key?: string) => ipcRenderer.invoke('configure', enabled, key),
  prepare: (request: LessonRequest) => ipcRenderer.invoke('prepare', request),
  coach: (request: CoachRequest) => ipcRenderer.invoke('coach', request),
  player: () => ipcRenderer.invoke('player')
})
