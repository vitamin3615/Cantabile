import type { CSSProperties } from 'react'
import type { Song } from './types'
import { Karaoke, expectedPhraseSpan, findActivePhraseIndex, hasQuickSubdivision, lyricProgress } from './Karaoke'
import { PerformanceRhythm } from './PerformanceRhythm'
import './performance.css'

const BEAT_STEPS = [4, 3, 2, 1] as const

/** Clamps `value` to [0, 1] and returns the bounded ratio. */
const clamp01 = (value: number): number => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0)

/** Renders the centered karaoke lyric stage and live dusk-ember rhythm visualizer for `song` at playback `time` (absolute seconds). */
export function PerformanceLyrics({ song, time, analyser, playing = false, volume = 0.8 }: {
  song: Song; time: number; analyser?: AnalyserNode; playing?: boolean; volume?: number
}) {
  const { phrases, bpm } = song
  const total = phrases.length
  const first = phrases[0]
  if (!first) {
    return <section className='performance-lyrics' aria-label='Performance lyrics'><p className='performance-lyrics__empty'>No lyrics available</p></section>
  }

  const raw = findActivePhraseIndex(phrases, time)
  const index = raw >= 0 && raw < total ? raw : time < first.start ? 0 : total - 1
  const activePhrase = phrases[index] ?? first
  const activeText = activePhrase.text.trim()
  const nextRaw = phrases[index + 1]

  const rawSingEnd = activePhrase.singEnd ?? activePhrase.words?.at(-1)?.end ?? activePhrase.cues?.at(-1)?.end ??
    (activePhrase.end - activePhrase.start >= 10 && activeText ? activePhrase.start + expectedPhraseSpan(activeText, bpm).expected : undefined)
  const inSoloTail = Boolean(nextRaw && rawSingEnd !== undefined && activePhrase.end - rawSingEnd >= 6 && time >= rawSingEnd + 0.45)
  const inOutroTail = Boolean(!nextRaw && rawSingEnd !== undefined && song.duration - rawSingEnd >= 6 && time >= rawSingEnd + 0.6)

  const stageIndex = inSoloTail ? index + 1 : index
  const current = phrases[stageIndex] ?? activePhrase
  const prev = stageIndex > 0 ? phrases[stageIndex - 1] : undefined
  const next = phrases[stageIndex + 1]
  const afterNext = phrases[stageIndex + 2]

  const currentText = current.text.trim()
  const isEmptyGap = !currentText && Boolean(next)
  const beatSec = 60 / (Number.isFinite(bpm) && bpm > 0 ? bpm : 120)
  const gapLeft = time < 0
    ? -time
    : inOutroTail
      ? Math.max(0, song.duration - time)
      : Math.max(0, (isEmptyGap && next ? next.start : current.start) - time)
  const gapSpan = inSoloTail
    ? Math.max(0, current.start - rawSingEnd!)
    : inOutroTail
      ? Math.max(0, song.duration - rawSingEnd!)
      : isEmptyGap && next
        ? Math.max(0, next.start - current.start)
        : prev
          ? Math.max(0, current.start - prev.end)
          : current.start
  const showCue = time < 0 || inOutroTail || (gapLeft > 0 && gapSpan >= Math.max(1.2, beatSec * 2))
  const beatsLeft = showCue && !inOutroTail ? Math.ceil(gapLeft / beatSec) : 0
  const secsLeft = showCue ? Math.ceil(gapLeft) : 0
  const isCountIn = showCue && !inOutroTail && beatsLeft <= 4
  const cueText = inOutroTail
    ? `Outro · ${secsLeft}s`
    : isCountIn
      ? `In ${beatsLeft} ${beatsLeft === 1 ? 'beat' : 'beats'}`
      : `Instrumental · ${secsLeft}s`

  const phraseFill = inSoloTail ? 0 : clamp01(lyricProgress(current, time, bpm))
  const songFill = clamp01((stageIndex + phraseFill) / total)
  const isLong = currentText.length + (currentText.match(/[\u3000-\u9fff\uac00-\ud7af]/g)?.length ?? 0) > 56
  const inGroove = playing && (showCue || !currentText || inSoloTail || inOutroTail)
  const currentQuick = hasQuickSubdivision(current, bpm)
  const nextQuick = hasQuickSubdivision(next, bpm)
  const currentSingEnd = current.singEnd ?? current.words?.at(-1)?.end ?? current.cues?.at(-1)?.end ?? current.end
  const phraseSpan = Math.max(0.2, currentSingEnd - current.start)
  const phraseBeats = phraseSpan / beatSec
  const showBeats = phraseBeats >= 1.8 && phraseBeats <= 16.5
  const beatPct = `${((beatSec / phraseSpan) * 100).toFixed(4)}%`
  const beatRailFill = inSoloTail || time <= current.start
    ? 0
    : showBeats
      ? clamp01((time - current.start) / phraseSpan)
      : phraseFill

  return (
    <section className='performance-lyrics' aria-label='Performance lyrics'>
      <header className='performance-lyrics__meta'>
        <span>Line {stageIndex + 1} of {total}{currentQuick ? ' · 2× beat' : ''}</span>
        <div className='performance-lyrics__bar' role='progressbar' aria-label='Song progress' aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(songFill * 100)}>
          <div className='performance-lyrics__bar-fill' style={{ transform: `scaleX(${songFill})` }} />
        </div>
      </header>

      <div className='performance-lyrics__stage'>
        <p className='performance-lyrics__line performance-lyrics__line--prev' dir='auto' aria-hidden='true'>{prev?.text.trim() || ''}</p>
        <div className='performance-lyrics__center'>
          <div className='performance-lyrics__cue' data-active={showCue ? '' : undefined} data-count={isCountIn ? '' : undefined} aria-hidden={!showCue}>
            <span className='performance-lyrics__pips' aria-hidden='true'>
              {BEAT_STEPS.map((step) => <span key={step} className='performance-lyrics__pip' data-state={isCountIn ? (step === beatsLeft ? 'lead' : step < beatsLeft ? 'lit' : undefined) : undefined} />)}
            </span>
            <span>{showCue ? cueText : ''}</span>
          </div>
          <div key={stageIndex} className='performance-lyrics__current' data-waiting={gapLeft > 0 && phraseFill === 0 && currentText ? '' : undefined} data-long={isLong ? '' : undefined} dir='auto'>
            {currentText ? <Karaoke phrase={current} time={time} bpm={bpm} /> : <span className='performance-lyrics__empty'>Instrumental</span>}
          </div>
          <PerformanceRhythm analyser={analyser} playing={playing} volume={volume} time={time} bpm={bpm} groove={inGroove} />
          <div className='performance-lyrics__bar performance-lyrics__bar--phrase' data-beats={showBeats ? '' : undefined}
            style={showBeats ? ({ '--beat-pct': beatPct } as CSSProperties) : undefined} aria-hidden='true'>
            <div className='performance-lyrics__bar-fill' style={{ transform: `scaleX(${beatRailFill})` }} />
          </div>
        </div>
        <div className='performance-lyrics__next' aria-hidden='true'>
          <p className='performance-lyrics__line performance-lyrics__line--next' dir='auto'>
            {next?.text.trim() ? <><Karaoke phrase={next} time={-1} bpm={bpm} preview />{nextQuick && <span className='performance-lyrics__pace'>2× beat</span>}</> : ''}
          </p>
          <p className='performance-lyrics__line performance-lyrics__line--far' dir='auto'>{afterNext?.text.trim() || ''}</p>
        </div>
      </div>

      <span className='performance-lyrics__sr' aria-live='polite' aria-atomic='true'>Line {stageIndex + 1} of {total}: {currentText || 'Instrumental'}</span>
    </section>
  )
}
