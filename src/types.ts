export interface Note { start: number; end: number; midi: number }
export interface Phrase { start: number; end: number; text: string; notes: Note[] }
export interface Lesson { title: string; artist: string; bpm: number; phrases: Phrase[]; duration?: number }
export interface Song extends Lesson {
  id: string; kind: 'demo'|'file'|'youtube'; duration: number; videoId?: string
}
export type Mode = 'phrase'|'section'|'full'
export interface Point { time: number; midi: number }
export interface VoiceProfile {
  low: number; center: number; high: number
  steadiness: number
  echo?: Metrics
}
export interface VoiceSettings { profile?: VoiceProfile; autoFit: boolean }
export interface Metrics {
  pitch: number | null; timing: number | null; coverage: number; cents: number | null
  offsetMs: number | null; voicedSeconds: number; weakest: number | null
  pitchSpot?: { start: number; target: string; cents: number }
}
export interface Advice {
  strength: string; focus: string; exercise: string; nextMode: Mode; nextPhrase: number; reason: string
}
export interface Attempt {
  mode: Mode; first: number; last: number; at: number; metrics: Metrics; advice: Advice; ai: boolean
  shift?: number; drill?: string
}
export interface Clip { bytes: Uint8Array; mime: 'audio/wav'|'audio/mpeg' }
export interface CoachRequest {
  song: Song; mode: Mode; first: number; last: number; metrics: Metrics; history: Attempt[]
  take: Clip; reference?: Clip; rate: number
  profile?: VoiceProfile; shift?: number
}
export interface LessonRequest {
  title: string; duration: number; audio?: Clip; videoId?: string; lyrics?: string
}
