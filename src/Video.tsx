import { useEffect, useRef, useState } from 'react'

export interface VideoState {
  duration: number; time: number; title: string; author?: string; state: number; rate: number; error?: string
}
export interface VideoCommand {action: 'pause'|'play'; start?: number; end?: number; rate?: number}

/** Host the isolated YouTube player for a video id, forwarding transport commands and reporting its state. */
export function Video({id,command,onState}: {
  id: string; command?: VideoCommand; onState:(state:VideoState)=>void
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [origin,setOrigin] = useState('')
  const callback = useRef(onState)
  callback.current = onState
  useEffect(() => { void window.studio.player().then(setOrigin) },[])
  useEffect(() => {
    if (!origin) return
    /** Receive updates only from this specific frame and current public video. */
    function update(event: MessageEvent) {
      if (event.origin !== origin || event.source !== frame.current?.contentWindow || event.data.id !== id) return
      callback.current(event.data)
    }
    window.addEventListener('message',update)
    return () => window.removeEventListener('message',update)
  },[id,origin])
  useEffect(() => {
    if (command && origin) frame.current?.contentWindow?.postMessage(command, origin)
  },[command,origin])
  return origin ? <iframe title="YouTube reference" className="video" ref={frame}
    allow="autoplay; encrypted-media" sandbox="allow-scripts allow-same-origin allow-presentation"
    src={origin + '/player#' + id}/> : null
}
