import type { Advice, CoachRequest, Lesson, LessonRequest, LyricHit, ParsedScore, PdfScoreRequest } from './types'
export interface Settings { enabled: boolean; source: 'saved'|'environment'|'none'; model: string }
declare global {
  interface Window {
    studio: {
      status(): Promise<Settings>
      configure(enabled: boolean, key?: string): Promise<Settings>
      prepare(request: LessonRequest): Promise<Lesson>
      coach(request: CoachRequest): Promise<Advice>
      readScore(request: PdfScoreRequest): Promise<ParsedScore>
      player(): Promise<string>
      lyrics(title:string, artist:string): Promise<LyricHit[]>
      videoDetails(id:string): Promise<{title:string; artist:string}>
      convert(file:File): Promise<Uint8Array<ArrayBuffer>>
      separate(job:string, block:Float32Array): Promise<Float32Array>
      endSeparation(job:string): Promise<void>
    }
  }
}
