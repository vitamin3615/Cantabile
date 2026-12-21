import type { Song } from './types'
import { Karaoke, findActivePhraseIndex, lyricProgress } from './Karaoke'
import './performance.css'

const BEAT_STEPS = [4, 3, 2, 1] as const

/** Clamps `value` to [0, 1] and returns the bounded ratio. */
const clamp01 = (value: number): number => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0)

/** Renders the centered karaoke lyric stage for `song` at playback `time` (absolute seconds). */
export function PerformanceLyrics({ song, time }: { song: Song, time: number }) {
  const { phrases, bpm } = song
  const total = phrases.length
  const first = phrases[0]
  if (!first) {
    return <section className='performance-lyrics' aria-label='Performance lyrics'><p className='performance-lyrics__empty'>No lyrics available</p></section>
  }

  const raw = findActivePhraseIndex(phrases, time)
  const index = raw >= 0 && raw < total ? raw : time < first.start ? 0 : total - 1
  const current = phrases[index] ?? first
  const prev = index > 0 ? phrases[index - 1] : undefined
  const next = phrases[index + 1]
  const afterNext = phrases[index + 2]

  const currentText = current.text.trim()
  const isEmptyGap = !currentText && Boolean(next)
  const beatSec = 60 / (Number.isFinite(bpm) && bpm > 0 ? bpm : 120)
  const gapLeft = time<0 ? -time : Math.max(0, (isEmptyGap && next ? next.start : current.start) - time)
  const gapSpan = isEmptyGap && next ? Math.max(0, next.start - current.start) : prev ? Math.max(0, current.start - prev.end) : current.start
  const showCue = time<0 || (gapLeft > 0 && gapSpan >= Math.max(1.2, beatSec * 2))
  const beatsLeft = showCue ? Math.ceil(gapLeft / beatSec) : 0
  const secsLeft = showCue ? Math.ceil(gapLeft) : 0
  const isCountIn = showCue && beatsLeft <= 4
  const cueText = isCountIn ? `In ${beatsLeft} ${beatsLeft === 1 ? 'beat' : 'beats'}` : `Instrumental · ${secsLeft}s`

  const phraseFill = clamp01(lyricProgress(current, time, bpm))
  const songFill = (index+phraseFill)/total
  const isLong = currentText.length + (currentText.match(/[\u3000-\u9fff\uac00-\ud7af]/g)?.length ?? 0) > 56

  return (
    <section className='performance-lyrics' aria-label='Performance lyrics'>
      <header className='performance-lyrics__meta'>
        <span>Line {index + 1} of {total}</span>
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
          <div key={index} className='performance-lyrics__current' data-waiting={gapLeft > 0 && phraseFill === 0 && currentText ? '' : undefined} data-long={isLong ? '' : undefined} dir='auto'>
            {currentText ? <Karaoke phrase={current} time={time} bpm={bpm} /> : <span className='performance-lyrics__empty'>Instrumental</span>}
          </div>
          <div className='performance-lyrics__bar performance-lyrics__bar--phrase' aria-hidden='true'>
            <div className='performance-lyrics__bar-fill' style={{ transform: `scaleX(${phraseFill})` }} />
          </div>
        </div>
        <div className='performance-lyrics__next' aria-hidden='true'>
          <p className='performance-lyrics__line performance-lyrics__line--next' dir='auto'>{next?.text.trim() || ''}</p>
          <p className='performance-lyrics__line performance-lyrics__line--far' dir='auto'>{afterNext?.text.trim() || ''}</p>
        </div>
      </div>

      <span className='performance-lyrics__sr' aria-live='polite' aria-atomic='true'>Line {index + 1} of {total}: {currentText || 'Instrumental'}</span>
    </section>
  )
}
