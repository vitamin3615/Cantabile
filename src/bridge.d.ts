import type { Advice, CoachRequest, Lesson, LessonRequest, LyricHit } from './types'
export interface Settings { enabled: boolean; source: 'saved'|'environment'|'none'; model: string }
declare global {
  interface Window {
    studio: {
      status(): Promise<Settings>
      configure(enabled: boolean, key?: string): Promise<Settings>
      prepare(request: LessonRequest): Promise<Lesson>
      coach(request: CoachRequest): Promise<Advice>
      player(): Promise<string>
      lyrics(title:string, artist:string): Promise<LyricHit[]>
      videoDetails(id:string): Promise<{title:string; artist:string}>
      separate(job:string, block:Float32Array): Promise<Float32Array>
      endSeparation(job:string): Promise<void>
    }
  }
}
