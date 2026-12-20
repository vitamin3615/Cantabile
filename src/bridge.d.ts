import type { Advice, CoachRequest, Lesson, LessonRequest } from './types'
export interface Settings { enabled: boolean; source: 'saved'|'environment'|'none'; model: string }
declare global {
  interface Window {
    studio: {
      status(): Promise<Settings>
      configure(enabled: boolean, key?: string): Promise<Settings>
      prepare(request: LessonRequest): Promise<Lesson>
      coach(request: CoachRequest): Promise<Advice>
      player(): Promise<string>
    }
  }
}
