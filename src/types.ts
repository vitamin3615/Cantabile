export interface Note { start: number; end: number; midi: number }
export interface Phrase { start: number; end: number; text: string; notes: Note[]; words?: LyricWord[]; cues?: LyricWord[]; singEnd?: number }
export interface LyricQuery { title:string; artist:string; duration:number }
export interface LyricCandidate {
  id:number; trackName:string; artistName:string; albumName:string; duration:number
  timing:'word'|'line'|'plain'; lyrics?:string; lines?:LyricLine[]
}
export interface LyricWord { start:number; end:number; text:string }
export interface LyricLine { start:number; end?:number; text:string; words?:LyricWord[] }
export interface LyricHit extends LyricCandidate { lyrics:string; lines?:LyricLine[] }
export interface LyricInfo { source:'LRCLIB'|'Embedded'|'Gemini'|'Manual'; timing:'word'|'line'|'estimated' }
export interface LineResult { index:number; pitch:number|null; timing:number|null; coverage:number }
export interface Lesson { title: string; artist: string; bpm: number; phrases: Phrase[]; duration?: number }
export interface Song extends Lesson {
  id: string; kind: 'demo'|'file'|'youtube'; duration: number; videoId?: string
  // Preserve notes outside lyric windows so later timing corrections are reversible.
  guide?: Note[]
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
  lines?: LineResult[]; mapRevision?: number
}
export interface Clip { bytes: Uint8Array; mime: 'audio/wav'|'audio/mpeg' }
export type Stereo = [Float32Array,Float32Array]
export interface BackingTrack { audio:Blob; kind:'separated'|'instrumental'; gain?:number }
export interface CoachRequest {
  song: Song; mode: Mode; first: number; last: number; metrics: Metrics; history: Attempt[]
  lines?: LineResult[]
  take: Clip; reference?: Clip; rate: number
  profile?: VoiceProfile; shift?: number
}
export interface LessonRequest {
  title: string; duration: number; audio?: Clip; videoId?: string; lyrics?: string
}
