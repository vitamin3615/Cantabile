import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import type { Note, Phrase, Point, Song } from './types';
import './stage.css';

export type StagePhase = 'idle' | 'listening' | 'countdown' | 'singing' | 'review' | 'replay';

export interface StageProps {
  song: Song;
  first: number;
  last: number;
  time: number;
  points: Point[];
  phase: StagePhase;
  count: number;
  onSeek: (time: number) => void;
}

interface Viewport {
  start: number;
  end: number;
  minMidi: number;
  maxMidi: number;
}

interface ViewState extends Viewport {
  key: string;
}

interface IndexedNote extends Note {
  phraseIndex: number;
}

interface LyricToken {
  text: string;
  isSpace: boolean;
  start: number;
  end: number;
}

interface ContourGeometry {
  paths: string[];
  dots: Array<{ x: number; y: number }>;
  liveTip: { x: number; y: number } | null;
}

interface StatusMeta {
  label: string;
  badgeNumber: number | null;
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
const GRID_PITCH_SETS: readonly (readonly number[])[] = [
  [0, 2, 4, 5, 7, 9, 11],
  [0, 2, 4, 7, 9],
  [0, 4, 7],
  [0, 7],
  [0],
];

const DEFAULT_MIN_MIDI = 57;
const DEFAULT_MAX_MIDI = 72;
const MIN_MIDI_SPAN = 10;
const SINGLE_FIT_MAX_SECONDS = 10.5;
const MAX_PAGE_SECONDS = 11;
const FOLLOW_WINDOW_SECONDS = 8;
const VOICED_GAP_SECONDS = 0.18;
const MAX_JUMP_SEMITONES = 9;
const LIVE_TIP_WINDOW_SECONDS = 0.22;

const LEFT_GUTTER = 48;
const RIGHT_MARGIN = 20;
const TOP_MARGIN = 14;
const BOTTOM_MARGIN = 14;

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const ANY_CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const CJK_PUNCT_RE = /[，。！？、；：」』】）》…]/;
const TRAILING_LATIN_PUNCT_RE = /^[,.;:!?]$/;

/** Constrains `value` to the inclusive range `[min, max]`. */
function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Formats a MIDI pitch number into scientific pitch notation such as `C4`. */
function midiToNoteName(midi: number): string {
  const rounded = Math.round(midi);
  const name = NOTE_NAMES[((rounded % 12) + 12) % 12] ?? 'C';
  const octave = Math.floor(rounded / 12) - 1;
  return `${name}${octave}`;
}

/** Returns the effective `[start, end]` span in seconds covering a phrase and its valid notes. */
function getPhraseBounds(phrase: Phrase): { start: number; end: number } {
  let start = Number.isFinite(phrase.start) ? phrase.start : 0;
  let end = Number.isFinite(phrase.end) ? phrase.end : start;
  for (let i = 0; i < phrase.notes.length; i += 1) {
    const note = phrase.notes[i];
    if (!note || !Number.isFinite(note.start) || !Number.isFinite(note.end) || !Number.isFinite(note.midi)) {
      continue;
    }
    if (note.start < start) start = note.start;
    if (note.end > end) end = note.end;
  }
  return { start, end: Math.max(start, end) };
}

/** Extracts finite notes from `phrases`, tagging each with its local phrase index and sorting by start time. */
function collectIndexedNotes(phrases: readonly Phrase[]): IndexedNote[] {
  const result: IndexedNote[] = [];
  let sorted = true;
  let prevStart = -Infinity;

  for (let pIdx = 0; pIdx < phrases.length; pIdx += 1) {
    const phrase = phrases[pIdx];
    if (!phrase) continue;
    for (let nIdx = 0; nIdx < phrase.notes.length; nIdx += 1) {
      const note = phrase.notes[nIdx];
      if (!note || !Number.isFinite(note.start) || !Number.isFinite(note.end) || !Number.isFinite(note.midi)) {
        continue;
      }
      if (note.start < prevStart) sorted = false;
      prevStart = note.start;
      result.push({
        start: note.start,
        end: Math.max(note.start, note.end),
        midi: note.midi,
        phraseIndex: pIdx,
      });
    }
  }

  if (!sorted) {
    result.sort((a, b) => a.start - b.start || a.end - b.end);
  }
  return result;
}

/** Normalizes user pitch `points` by filtering non-finite entries and ensuring chronological order. */
function normalizePoints(points: readonly Point[]): Point[] {
  const valid: Point[] = [];
  let sorted = true;
  let prevTime = -Infinity;

  for (let i = 0; i < points.length; i += 1) {
    const point = points[i];
    if (!point || !Number.isFinite(point.time) || !Number.isFinite(point.midi) || point.midi <= 0) {
      continue;
    }
    if (point.time < prevTime) sorted = false;
    prevTime = point.time;
    valid.push(point);
  }

  if (!sorted) {
    valid.sort((a, b) => a.time - b.time);
  }
  return valid;
}

/** Finds the active phrase index within `phrases` at `time`, previewing the next phrase during inter-phrase rests. */
function findActivePhraseIndex(phrases: readonly Phrase[], time: number): number {
  if (phrases.length <= 1) return 0;

  for (let i = 0; i < phrases.length; i += 1) {
    const phrase = phrases[i];
    if (!phrase) continue;
    const bounds = getPhraseBounds(phrase);
    if (time < bounds.start) {
      if (i === 0) return 0;
      const prevPhrase = phrases[i - 1];
      if (!prevPhrase) return i;
      const prevBounds = getPhraseBounds(prevPhrase);
      const gap = Math.max(0, bounds.start - prevBounds.end);
      const switchAt = prevBounds.end + Math.min(0.35, gap * 0.35);
      return time >= switchAt ? i : i - 1;
    }
    if (time <= bounds.end) return i;
  }

  return phrases.length - 1;
}

/** Computes the target horizontal time window `[start, end]` for single-phrase fit or multi-phrase paging/following. */
function computeTimeWindow(
  phrases: readonly Phrase[],
  activeIdx: number,
  passageStart: number,
  passageEnd: number,
  songDuration: number,
  time: number,
): { start: number; end: number } {
  const passageSpan = Math.max(1, passageEnd - passageStart);
  const basePad = clamp(passageSpan * 0.08, 0.28, 0.85);

  if (phrases.length <= 1 || passageSpan <= SINGLE_FIT_MAX_SECONDS) {
    return {
      start: passageStart - basePad,
      end: passageEnd + basePad,
    };
  }

  const activePhrase = phrases[activeIdx];
  if (!activePhrase) {
    return { start: passageStart - basePad, end: passageEnd + basePad };
  }

  const bounds = getPhraseBounds(activePhrase);
  const phraseSpan = Math.max(1, bounds.end - bounds.start);
  const outsideActive = time < bounds.start - 1.5 || time > bounds.end + 1.5;

  if (outsideActive || phraseSpan > MAX_PAGE_SECONDS) {
    const minBound = Math.min(0, passageStart) - 0.5;
    const maxBound = Math.max(passageEnd, songDuration) + 0.5;
    const maxStart = Math.max(minBound, maxBound - FOLLOW_WINDOW_SECONDS);
    const start = clamp(time - FOLLOW_WINDOW_SECONDS * 0.3, minBound, maxStart);
    return { start, end: start + FOLLOW_WINDOW_SECONDS };
  }

  const leadPad = 0.55;
  const trailPad = 1.25;
  let winStart = bounds.start - leadPad;
  let winEnd = bounds.end + trailPad;

  const minPageWidth = Math.min(6, passageSpan + 1.2);
  if (winEnd - winStart < minPageWidth) {
    winEnd = winStart + minPageWidth;
  }

  const hardEnd = passageEnd + 0.85;
  if (winEnd > hardEnd) {
    winEnd = hardEnd;
    winStart = Math.max(passageStart - 0.65, Math.min(winStart, winEnd - minPageWidth));
  }

  return { start: winStart, end: Math.max(winStart + 1, winEnd) };
}

/** Computes a padded vertical MIDI range from primary notes, falling back to broader notes, real points, or vocal default. */
function computeMidiRange(
  primaryNotes: readonly Note[],
  fallbackNotes: readonly Note[],
  points: readonly Point[],
): { minMidi: number; maxMidi: number } {
  const source = primaryNotes.length > 0 ? primaryNotes : fallbackNotes;
  if (source.length > 0) {
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < source.length; i += 1) {
      const note = source[i];
      if (!note) continue;
      if (note.midi < lo) lo = note.midi;
      if (note.midi > hi) hi = note.midi;
    }
    if (Number.isFinite(lo) && Number.isFinite(hi)) {
      let minMidi = lo - 2.3;
      let maxMidi = hi + 2.3;
      if (maxMidi - minMidi < MIN_MIDI_SPAN) {
        const mid = (minMidi + maxMidi) / 2;
        minMidi = mid - MIN_MIDI_SPAN / 2;
        maxMidi = mid + MIN_MIDI_SPAN / 2;
      }
      return { minMidi, maxMidi };
    }
  }

  if (points.length > 0) {
    const values = points.map((p) => p.midi).sort((a, b) => a - b);
    const median = values[Math.floor(values.length / 2)] ?? 64;
    let lo = median;
    let hi = median;
    for (let i = 0; i < values.length; i += 1) {
      const v = values[i];
      if (v === undefined || Math.abs(v - median) > 12) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    let minMidi = lo - 2.5;
    let maxMidi = hi + 2.5;
    if (maxMidi - minMidi < MIN_MIDI_SPAN) {
      const mid = (minMidi + maxMidi) / 2;
      minMidi = mid - MIN_MIDI_SPAN / 2;
      maxMidi = mid + MIN_MIDI_SPAN / 2;
    }
    return { minMidi, maxMidi };
  }

  return { minMidi: DEFAULT_MIN_MIDI, maxMidi: DEFAULT_MAX_MIDI };
}

/** Selects uncluttered natural-note MIDI levels spaced comfortably for dashed horizontal gridlines. */
function computeGridLines(minMidi: number, maxMidi: number, plotHeight: number): number[] {
  const span = maxMidi - minMidi;
  if (span <= 0 || plotHeight <= 0) return [];

  const pxPerSemitone = plotHeight / span;
  const loInt = Math.ceil(minMidi + 0.35);
  const hiInt = Math.floor(maxMidi - 0.35);

  for (let s = 0; s < GRID_PITCH_SETS.length; s += 1) {
    const pitchSet = GRID_PITCH_SETS[s];
    if (!pitchSet) continue;
    const candidates: number[] = [];
    for (let m = loInt; m <= hiInt; m += 1) {
      const pc = ((m % 12) + 12) % 12;
      if (pitchSet.includes(pc)) candidates.push(m);
    }
    if (candidates.length < 2 || candidates.length > 7) continue;

    let minGapPx = Infinity;
    for (let i = 1; i < candidates.length; i += 1) {
      const prev = candidates[i - 1];
      const curr = candidates[i];
      if (prev !== undefined && curr !== undefined) {
        minGapPx = Math.min(minGapPx, (curr - prev) * pxPerSemitone);
      }
    }
    if (minGapPx >= 26) return candidates;
  }

  const step = Math.max(1, Math.ceil(32 / pxPerSemitone));
  const firstLine = Math.ceil(loInt / step) * step;
  const fallback: number[] = [];
  for (let m = firstLine; m <= hiInt; m += step) {
    fallback.push(m);
  }
  return fallback;
}

/** Returns whether two viewports are close enough to snap and stop animating. */
function isViewportClose(a: Viewport, b: Viewport): boolean {
  return (
    Math.abs(a.start - b.start) < 0.002 &&
    Math.abs(a.end - b.end) < 0.002 &&
    Math.abs(a.minMidi - b.minMidi) < 0.015 &&
    Math.abs(a.maxMidi - b.maxMidi) < 0.015
  );
}

/** Finds the melodic MIDI pitch for the playhead dot at `time`, easing gently across short note transitions. */
function getPlayheadMidi(notes: readonly Note[], time: number): number | null {
  if (notes.length === 0) return null;

  let activeNote: Note | null = null;
  let prevNote: Note | null = null;
  let nextNote: Note | null = null;

  for (let i = 0; i < notes.length; i += 1) {
    const note = notes[i];
    if (!note) continue;
    if (note.start <= time && time <= note.end) {
      activeNote = note;
    } else if (note.end < time) {
      prevNote = note;
    } else if (note.start > time && !nextNote) {
      nextNote = note;
    }
  }

  if (activeNote) return activeNote.midi;

  if (!prevNote && nextNote) {
    return nextNote.start - time <= 3.5 ? nextNote.midi : null;
  }
  if (prevNote && !nextNote) {
    return time - prevNote.end <= 1.2 ? prevNote.midi : null;
  }
  if (prevNote && nextNote) {
    const gap = nextNote.start - prevNote.end;
    if (gap <= 1.4) {
      const u = clamp((time - prevNote.end) / Math.max(0.001, gap), 0, 1);
      const smooth = u * u * (3 - 2 * u);
      return prevNote.midi + (nextNote.midi - prevNote.midi) * smooth;
    }
    if (nextNote.start - time <= 1.2) return nextNote.midi;
    if (time - prevNote.end <= 0.6) return prevNote.midi;
  }

  return null;
}

/** Finds the first index in sorted `points` whose time is at least `targetTime`. */
function lowerBoundPoints(points: readonly Point[], targetTime: number): number {
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const item = points[mid];
    if (item && item.time < targetTime) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/** Converts a contiguous list of screen coordinates into a smooth, overshoot-free cubic SVG path string. */
function coordsToSmoothPath(coords: readonly { x: number; y: number }[]): string {
  const first = coords[0];
  if (!first) return '';
  if (coords.length === 1) return `M ${first.x.toFixed(1)} ${first.y.toFixed(1)}`;
  if (coords.length === 2) {
    const second = coords[1];
    if (!second) return '';
    return `M ${first.x.toFixed(1)} ${first.y.toFixed(1)} L ${second.x.toFixed(1)} ${second.y.toFixed(1)}`;
  }

  const parts: string[] = [`M ${first.x.toFixed(1)} ${first.y.toFixed(1)}`];

  for (let i = 0; i < coords.length - 1; i += 1) {
    const p0 = coords[Math.max(0, i - 1)];
    const p1 = coords[i];
    const p2 = coords[i + 1];
    const p3 = coords[Math.min(coords.length - 1, i + 2)];
    if (!p0 || !p1 || !p2 || !p3) continue;

    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;

    let m1 = 0;
    if (i > 0 && (p1.y - p0.y) * dy > 0) {
      m1 = (p2.y - p0.y) / Math.max(0.001, p2.x - p0.x);
    } else if (i === 0) {
      m1 = dy / Math.max(0.001, dx);
    }

    let m2 = 0;
    if (i + 1 < coords.length - 1 && dy * (p3.y - p2.y) > 0) {
      m2 = (p3.y - p1.y) / Math.max(0.001, p3.x - p1.x);
    } else if (i + 1 === coords.length - 1) {
      m2 = dy / Math.max(0.001, dx);
    }

    const minY = Math.min(p1.y, p2.y);
    const maxY = Math.max(p1.y, p2.y);
    const c1x = p1.x + dx / 3;
    const c1y = clamp(p1.y + (m1 * dx) / 3, minY, maxY);
    const c2x = p2.x - dx / 3;
    const c2y = clamp(p2.y - (m2 * dx) / 3, minY, maxY);

    parts.push(
      `C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`,
    );
  }

  return parts.join(' ');
}

/** Slices visible real pitch `points`, splits across unvoiced gaps, and builds SVG paths, isolated dots, and live tip. */
function buildContourGeometry(
  points: readonly Point[],
  startTime: number,
  endTime: number,
  currentTime: number,
  timeToX: (t: number) => number,
  midiToY: (m: number) => number,
): ContourGeometry {
  if (points.length === 0) {
    return { paths: [], dots: [], liveTip: null };
  }

  const startIdx = lowerBoundPoints(points, startTime - 0.25);
  const segments: Point[][] = [];
  let currentSeg: Point[] = [];
  let liveCandidate: Point | null = null;
  let bestLiveDelta = LIVE_TIP_WINDOW_SECONDS;

  for (let i = startIdx; i < points.length; i += 1) {
    const point = points[i];
    if (!point) continue;
    if (point.time > endTime + 0.25) break;

    const timeDelta = Math.abs(point.time - currentTime);
    if (point.time <= currentTime + 0.06 && timeDelta <= bestLiveDelta) {
      bestLiveDelta = timeDelta;
      liveCandidate = point;
    }

    const prev = currentSeg[currentSeg.length - 1];
    if (
      prev &&
      (point.time - prev.time > VOICED_GAP_SECONDS ||
        point.time < prev.time ||
        Math.abs(point.midi - prev.midi) > MAX_JUMP_SEMITONES)
    ) {
      segments.push(currentSeg);
      currentSeg = [point];
    } else {
      currentSeg.push(point);
    }
  }
  if (currentSeg.length > 0) {
    segments.push(currentSeg);
  }

  const paths: string[] = [];
  const dots: Array<{ x: number; y: number }> = [];

  for (let s = 0; s < segments.length; s += 1) {
    const seg = segments[s];
    if (!seg || seg.length === 0) continue;

    if (seg.length === 1) {
      const only = seg[0];
      if (only) dots.push({ x: timeToX(only.time), y: midiToY(only.midi) });
      continue;
    }

    const coords: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < seg.length; i += 1) {
      const point = seg[i];
      if (!point) continue;
      const x = timeToX(point.time);
      const y = midiToY(point.midi);
      const last = coords[coords.length - 1];
      const isFinal = i === seg.length - 1;
      if (!last || isFinal || Math.abs(x - last.x) >= 1.2 || Math.abs(y - last.y) >= 0.8) {
        coords.push({ x, y });
      }
    }

    if (coords.length === 1) {
      const only = coords[0];
      if (only) dots.push(only);
    } else if (coords.length >= 2) {
      paths.push(coordsToSmoothPath(coords));
    }
  }

  const liveTip = liveCandidate ? { x: timeToX(liveCandidate.time), y: midiToY(liveCandidate.midi) } : null;
  return { paths, dots, liveTip };
}

/** Computes `[0, 1]` karaoke progress for `phrase` at `time`, synchronized to guide notes when available. */
function computeLyricProgress(phrase: Phrase | undefined, time: number): number {
  if (!phrase) return 0;

  const notes = collectIndexedNotes([phrase]);
  if (notes.length > 0) {
    const firstNote = notes[0];
    const lastNote = notes[notes.length - 1];
    if (firstNote && lastNote) {
      const start = firstNote.start;
      const end = Math.max(lastNote.end, start + 0.01);
      if (time <= start) return 0;
      if (time >= end) return 1;

      const count = notes.length;
      for (let i = 0; i < count; i += 1) {
        const note = notes[i];
        if (!note) continue;
        if (time < note.start) return i / count;
        if (time <= note.end) {
          const frac = clamp((time - note.start) / Math.max(0.01, note.end - note.start), 0, 1);
          return (i + frac) / count;
        }
      }
      return 1;
    }
  }

  const dur = phrase.end - phrase.start;
  if (dur <= 0) return time >= phrase.start ? 1 : 0;
  return clamp((time - phrase.start) / dur, 0, 1);
}

/** Tokenizes a lyric into weighted karaoke units that preserve Latin word kerning and CJK character wrapping. */
function tokenizeLyric(text: string): { tokens: LyricToken[]; totalWeight: number; isCjk: boolean } {
  const trimmed = text.trim();
  if (!trimmed) return { tokens: [], totalWeight: 0, isCjk: false };

  const isCjk = ANY_CJK_RE.test(trimmed);
  const raw: Array<{ text: string; isSpace: boolean; weight: number }> = [];
  let wordBuf = '';

  const flushWord = (): void => {
    if (!wordBuf) return;
    raw.push({ text: wordBuf, isSpace: false, weight: Math.max(1, wordBuf.length) });
    wordBuf = '';
  };

  const chars = Array.from(trimmed);
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (!ch) continue;

    if (/\s/.test(ch)) {
      flushWord();
      const prev = raw[raw.length - 1];
      if (prev && !prev.isSpace) {
        raw.push({ text: ' ', isSpace: true, weight: 0.35 });
      }
    } else if (CJK_CHAR_RE.test(ch)) {
      flushWord();
      raw.push({ text: ch, isSpace: false, weight: 1.55 });
    } else if (CJK_PUNCT_RE.test(ch)) {
      flushWord();
      const prev = raw[raw.length - 1];
      if (prev && !prev.isSpace) {
        prev.text += ch;
        prev.weight += 0.35;
      } else {
        raw.push({ text: ch, isSpace: false, weight: 0.4 });
      }
    } else if (!wordBuf && TRAILING_LATIN_PUNCT_RE.test(ch)) {
      const prev = raw[raw.length - 1];
      if (prev && !prev.isSpace) {
        prev.text += ch;
        prev.weight += 0.35;
      } else {
        wordBuf += ch;
      }
    } else {
      wordBuf += ch;
    }
  }
  flushWord();

  const totalWeight = raw.reduce((sum, item) => sum + item.weight, 0);
  if (totalWeight <= 0) return { tokens: [], totalWeight: 0, isCjk };

  let cursor = 0;
  const tokens: LyricToken[] = raw.map((item) => {
    const start = cursor / totalWeight;
    cursor += item.weight;
    const end = cursor / totalWeight;
    return { text: item.text, isSpace: item.isSpace, start, end };
  });

  return { tokens, totalWeight, isCjk };
}

/** Maps stage `phase` and `count` to concise status copy and optional countdown badge value. */
function getStatusMeta(phase: StagePhase, count: number): StatusMeta {
  switch (phase) {
    case 'listening':
      return { label: 'Listening', badgeNumber: null };
    case 'countdown': {
      const rounded = Number.isFinite(count) ? Math.ceil(count) : 0;
      return {
        label: rounded > 0 ? 'Starting in' : 'Get ready',
        badgeNumber: rounded > 0 ? rounded : null,
      };
    }
    case 'singing':
      return { label: 'Singing', badgeNumber: null };
    case 'review':
      return { label: 'Review', badgeNumber: null };
    case 'replay':
      return { label: 'Replaying', badgeNumber: null };
    case 'idle':
    default:
      return { label: 'Ready', badgeNumber: null };
  }
}

/** Renders the real-time musical pitch stage, live vocal contour overlay, and karaoke lyric lines. */
export default function Stage({ song, first, last, time, points, phase, count, onSeek }: StageProps) {
  const uid = useId().replace(/:/g, '');
  const plotRef = useRef<HTMLDivElement | null>(null);
  const [plotSize, setPlotSize] = useState<{ width: number; height: number }>({ width: 840, height: 200 });
  const [hoverX, setHoverX] = useState<number | null>(null);

  const dragRef = useRef<{ active: boolean; pointerId: number; startX: number; moved: boolean }>({
    active: false,
    pointerId: -1,
    startX: 0,
    moved: false,
  });
  const suppressClickRef = useRef(false);

  const safeTime = Number.isFinite(time) ? time : 0;
  const safeDuration = Number.isFinite(song.duration) ? Math.max(0, song.duration) : 0;

  useEffect(() => {
    const node = plotRef.current;
    if (!node) return;

    const update = (): void => {
      const rect = node.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setPlotSize((prev) =>
          Math.abs(prev.width - rect.width) < 0.5 && Math.abs(prev.height - rect.height) < 0.5
            ? prev
            : { width: rect.width, height: rect.height },
        );
      }
    };

    update();
    if (typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const phraseSlice = useMemo(() => {
    const total = song.phrases.length;
    if (total === 0) {
      return {
        startIdx: 0,
        endIdx: -1,
        phrases: [] as Phrase[],
        passageStart: 0,
        passageEnd: Math.max(safeDuration, 6),
      };
    }

    const startIdx = clamp(Math.floor(first), 0, total - 1);
    const endIdx = clamp(Math.floor(last), startIdx, total - 1);
    const phrases = song.phrases.slice(startIdx, endIdx + 1);

    let passageStart = Infinity;
    let passageEnd = -Infinity;
    for (let i = 0; i < phrases.length; i += 1) {
      const phrase = phrases[i];
      if (!phrase) continue;
      const bounds = getPhraseBounds(phrase);
      if (bounds.start < passageStart) passageStart = bounds.start;
      if (bounds.end > passageEnd) passageEnd = bounds.end;
    }

    if (!Number.isFinite(passageStart)) passageStart = 0;
    if (!Number.isFinite(passageEnd) || passageEnd <= passageStart) {
      passageEnd = passageStart + Math.max(4, safeDuration - passageStart);
    }

    return { startIdx, endIdx, phrases, passageStart, passageEnd };
  }, [song.phrases, first, last, safeDuration]);

  const { startIdx, endIdx, phrases: activePhrases, passageStart, passageEnd } = phraseSlice;
  const scopeKey = `${song.id}:${startIdx}:${endIdx}`;

  const passageNotes = useMemo(() => collectIndexedNotes(activePhrases), [activePhrases]);
  const allSongNotes = useMemo(() => collectIndexedNotes(song.phrases), [song.phrases]);
  const sortedPoints = useMemo(() => normalizePoints(points), [points]);

  const activeIdx = useMemo(() => findActivePhraseIndex(activePhrases, safeTime), [activePhrases, safeTime]);
  const currentPhrase = activePhrases[activeIdx];
  const globalActiveIdx = startIdx + activeIdx;
  const nextInPassage = activeIdx + 1 < activePhrases.length ? activePhrases[activeIdx + 1] : undefined;
  const nextInSong =
    !nextInPassage && globalActiveIdx + 1 < song.phrases.length ? song.phrases[globalActiveIdx + 1] : undefined;
  const comingPhrase = nextInPassage ?? nextInSong;

  const targetView = useMemo<Viewport>(() => {
    const timeWin = computeTimeWindow(activePhrases, activeIdx, passageStart, passageEnd, safeDuration, safeTime);
    const windowNotes = passageNotes.filter((n) => n.end >= timeWin.start && n.start <= timeWin.end);
    const midiRange = computeMidiRange(
      windowNotes.length > 0 ? windowNotes : passageNotes,
      allSongNotes,
      sortedPoints,
    );
    return {
      start: timeWin.start,
      end: timeWin.end,
      minMidi: midiRange.minMidi,
      maxMidi: midiRange.maxMidi,
    };
  }, [activePhrases, activeIdx, passageStart, passageEnd, safeDuration, safeTime, passageNotes, allSongNotes, sortedPoints]);

  const [viewState, setViewState] = useState<ViewState>(() => ({ key: scopeKey, ...targetView }));
  const liveViewRef = useRef<Viewport>(targetView);
  const liveKeyRef = useRef<string>(scopeKey);
  const targetRef = useRef<Viewport>(targetView);
  const rafIdRef = useRef<number | null>(null);
  const lastTsRef = useRef<number>(0);

  useEffect(() => {
    targetRef.current = targetView;

    const scopeChanged = liveKeyRef.current !== scopeKey;
    const hugeJump = Math.abs(targetView.start - liveViewRef.current.start) > 20;

    if (scopeChanged || hugeJump) {
      if (rafIdRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      liveKeyRef.current = scopeKey;
      liveViewRef.current = targetView;
      setViewState({ key: scopeKey, ...targetView });
      return;
    }

    if (isViewportClose(liveViewRef.current, targetView)) {
      return;
    }

    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      liveViewRef.current = targetView;
      setViewState({ key: scopeKey, ...targetView });
      return;
    }

    if (rafIdRef.current !== null) return;

    lastTsRef.current = typeof performance !== 'undefined' ? performance.now() : Date.now();

    const step = (now: number): void => {
      const dt = clamp((now - lastTsRef.current) / 1000, 0.004, 0.05);
      lastTsRef.current = now;
      const goal = targetRef.current;
      const cur = liveViewRef.current;

      if (isViewportClose(cur, goal)) {
        liveViewRef.current = goal;
        setViewState({ key: liveKeyRef.current, ...goal });
        rafIdRef.current = null;
        return;
      }

      const alpha = 1 - Math.exp(-dt * 11);
      const next: Viewport = {
        start: cur.start + (goal.start - cur.start) * alpha,
        end: cur.end + (goal.end - cur.end) * alpha,
        minMidi: cur.minMidi + (goal.minMidi - cur.minMidi) * alpha,
        maxMidi: cur.maxMidi + (goal.maxMidi - cur.maxMidi) * alpha,
      };
      liveViewRef.current = next;
      setViewState({ key: liveKeyRef.current, ...next });
      rafIdRef.current = window.requestAnimationFrame(step);
    };

    rafIdRef.current = window.requestAnimationFrame(step);
  }, [scopeKey, targetView]);

  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, []);

  const displayView: Viewport = viewState.key === scopeKey ? viewState : targetView;

  const isFullSongScope = song.phrases.length > 0 && startIdx === 0 && endIdx === song.phrases.length - 1;
  const seekBounds = useMemo(() => {
    if (activePhrases.length === 0) {
      return { min: 0, max: Math.max(0, safeDuration) };
    }
    if (isFullSongScope) {
      return { min: 0, max: Math.max(passageEnd, safeDuration) };
    }
    return { min: Math.max(0, passageStart), max: Math.max(passageStart, passageEnd) };
  }, [activePhrases.length, isFullSongScope, passageStart, passageEnd, safeDuration]);

  const width = Math.max(120, plotSize.width);
  const height = Math.max(90, plotSize.height);
  const plotWidth = Math.max(1, width - LEFT_GUTTER - RIGHT_MARGIN);
  const plotHeight = Math.max(1, height - TOP_MARGIN - BOTTOM_MARGIN);
  const timeSpan = Math.max(0.001, displayView.end - displayView.start);
  const midiSpan = Math.max(1, displayView.maxMidi - displayView.minMidi);

  const timeToX = useCallback(
    (t: number): number => LEFT_GUTTER + ((t - displayView.start) / timeSpan) * plotWidth,
    [displayView.start, timeSpan, plotWidth],
  );

  const midiToY = useCallback(
    (m: number): number => TOP_MARGIN + ((displayView.maxMidi - m) / midiSpan) * plotHeight,
    [displayView.maxMidi, midiSpan, plotHeight],
  );

  const seekFromClientX = useCallback(
    (clientX: number): void => {
      const node = plotRef.current;
      if (!node) return;
      const rect = node.getBoundingClientRect();
      const relX = clientX - rect.left;
      const frac = clamp((relX - LEFT_GUTTER) / plotWidth, 0, 1);
      const raw = displayView.start + frac * timeSpan;
      const nextTime = clamp(raw, seekBounds.min, seekBounds.max);
      onSeek(Number(nextTime.toFixed(3)));
    },
    [displayView.start, timeSpan, plotWidth, seekBounds.min, seekBounds.max, onSeek],
  );

  const handlePointerDown = useCallback((e: PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    dragRef.current = { active: true, pointerId: e.pointerId, startX: e.clientX, moved: false };
  }, []);

  const handlePointerMove = useCallback(
    (e: PointerEvent<HTMLDivElement>): void => {
      const node = plotRef.current;
      if (node && e.pointerType !== 'touch') {
        const rect = node.getBoundingClientRect();
        const x = e.clientX - rect.left;
        if (x >= LEFT_GUTTER && x <= width - RIGHT_MARGIN) {
          setHoverX(x);
        } else {
          setHoverX(null);
        }
      }

      const drag = dragRef.current;
      if (!drag.active || drag.pointerId !== e.pointerId) return;

      if (!drag.moved && Math.abs(e.clientX - drag.startX) > 4) {
        drag.moved = true;
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Ignore environments where pointer capture is unavailable.
        }
      }
      if (drag.moved) {
        seekFromClientX(e.clientX);
      }
    },
    [width, seekFromClientX],
  );

  const handlePointerUp = useCallback((e: PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (!drag.active || drag.pointerId !== e.pointerId) return;
    if (drag.moved) {
      suppressClickRef.current = true;
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore environments where pointer capture is unavailable.
      }
    }
    drag.active = false;
  }, []);

  const handlePointerLeave = useCallback((): void => {
    setHoverX(null);
  }, []);

  const handlePlotClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>): void => {
      if (suppressClickRef.current) {
        suppressClickRef.current = false;
        return;
      }
      seekFromClientX(e.clientX);
    },
    [seekFromClientX],
  );

  const handlePlotKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>): void => {
      let target: number | null = null;
      if (e.key === 'ArrowLeft') target = safeTime - 0.5;
      else if (e.key === 'ArrowRight') target = safeTime + 0.5;
      else if (e.key === 'Home') target = seekBounds.min;
      else if (e.key === 'End') target = seekBounds.max;

      if (target !== null) {
        e.preventDefault();
        onSeek(Number(clamp(target, seekBounds.min, seekBounds.max).toFixed(3)));
      }
    },
    [safeTime, seekBounds.min, seekBounds.max, onSeek],
  );

  const gridLines = useMemo(
    () => computeGridLines(displayView.minMidi, displayView.maxMidi, plotHeight),
    [displayView.minMidi, displayView.maxMidi, plotHeight],
  );

  const visibleNotes = useMemo(
    () => passageNotes.filter((n) => n.end >= displayView.start - 0.2 && n.start <= displayView.end + 0.2),
    [passageNotes, displayView.start, displayView.end],
  );

  const connectors = useMemo(() => {
    const links: Array<{ d: string; dimmed: boolean }> = [];
    for (let i = 1; i < visibleNotes.length; i += 1) {
      const prev = visibleNotes[i - 1];
      const curr = visibleNotes[i];
      if (!prev || !curr) continue;
      if (prev.phraseIndex !== curr.phraseIndex) continue;
      const gap = curr.start - prev.end;
      if (gap < -0.05 || gap > 0.55) continue;

      const x1 = timeToX(prev.end);
      const y1 = midiToY(prev.midi);
      const x2 = timeToX(curr.start);
      const y2 = midiToY(curr.midi);
      const mx = (x1 + x2) / 2;
      const dimmed = activePhrases.length > 1 && prev.phraseIndex !== activeIdx;
      links.push({
        d: `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${mx.toFixed(1)} ${y1.toFixed(1)}, ${mx.toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`,
        dimmed,
      });
    }
    return links;
  }, [visibleNotes, timeToX, midiToY, activePhrases.length, activeIdx]);

  const contour = useMemo(
    () => buildContourGeometry(sortedPoints, displayView.start, displayView.end, safeTime, timeToX, midiToY),
    [sortedPoints, displayView.start, displayView.end, safeTime, timeToX, midiToY],
  );

  const rawPlayheadX = timeToX(safeTime);
  const playheadVisible = rawPlayheadX >= LEFT_GUTTER - 6 && rawPlayheadX <= width - RIGHT_MARGIN + 6;
  const playheadX = clamp(rawPlayheadX, LEFT_GUTTER, width - RIGHT_MARGIN);
  const playheadMidi = useMemo(() => getPlayheadMidi(visibleNotes, safeTime), [visibleNotes, safeTime]);
  const playheadY = playheadMidi !== null ? clamp(midiToY(playheadMidi), TOP_MARGIN + 4, height - BOTTOM_MARGIN - 4) : null;

  const pxPerSemitone = plotHeight / midiSpan;
  const pillHeight = clamp(pxPerSemitone * 0.7, 10, 16.5);
  const pillRadius = pillHeight / 2;

  const currentText = currentPhrase?.text ?? '';
  const comingText = comingPhrase?.text ?? '';
  const lyricProgress = useMemo(() => computeLyricProgress(currentPhrase, safeTime), [currentPhrase, safeTime]);
  const tokenized = useMemo(() => tokenizeLyric(currentText), [currentText]);
  const statusMeta = getStatusMeta(phase, count);
  const entry = currentPhrase?.notes[0]?.start ?? currentPhrase?.start;
  if (entry > safeTime && (phase === 'singing' || phase === 'listening')) {
    const beats = Math.ceil((entry - safeTime) * song.bpm / 60);
    statusMeta.label = `Entry in ${beats} ${beats === 1 ? 'beat' : 'beats'}`;
  }

  const isLongLyric = tokenized.totalWeight > 44;
  const showEmptyHint = passageNotes.length === 0 && sortedPoints.length === 0;
  const showLiveTip = (phase === 'singing' || phase === 'replay') && contour.liveTip !== null;

  const plotClipId = `${uid}-plot-clip`;
  const replayClipId = `${uid}-replay-clip`;
  const pillGradId = `${uid}-pill`;
  const pillActiveGradId = `${uid}-pill-active`;
  const pillDimGradId = `${uid}-pill-dim`;
  const voiceGradId = `${uid}-voice`;
  const playheadGradId = `${uid}-playhead`;
  const playheadHaloId = `${uid}-playhead-halo`;
  const voiceHaloId = `${uid}-voice-halo`;
  const pillGlowId = `${uid}-pill-glow`;
  const pillGlowActiveId = `${uid}-pill-glow-active`;

  return (
    <section
      className={`cantabile-stage cantabile-stage--${phase}`}
      aria-label={`${song.title} singing stage`}
    >
      <div className="cantabile-stage__scrim" aria-hidden="true" />

      <div className="cantabile-stage__inner">
        <header className="cantabile-stage__top">
          <div className="cantabile-stage__legend" aria-label="Pitch guide legend">
            <span className="cantabile-stage__legend-item">
              <span className="cantabile-stage__swatch-pill" aria-hidden="true" />
              <span>Guide melody</span>
            </span>
            <span className="cantabile-stage__legend-item">
              <svg className="cantabile-stage__swatch-line" viewBox="0 0 22 10" aria-hidden="true">
                <path d="M 1.5 6.5 C 5.5 2, 9.5 8.5, 14 4.5 C 16.5 2.4, 18.8 3.2, 20.5 5" />
              </svg>
              <span>Your voice</span>
            </span>
          </div>

          <div className={`cantabile-stage__status cantabile-stage__status--${phase}`} role="status" aria-live="polite">
            <span className="cantabile-stage__status-dot" aria-hidden="true" />
            <span className="cantabile-stage__status-label">{statusMeta.label}</span>
            {statusMeta.badgeNumber !== null && (
              <span key={statusMeta.badgeNumber} className="cantabile-stage__countdown-num">
                {statusMeta.badgeNumber}
              </span>
            )}
          </div>
        </header>

        <div
          ref={plotRef}
          className="cantabile-stage__plot"
          role="slider"
          tabIndex={0}
          aria-label="Pitch guide timeline. Click or use arrow keys to seek."
          aria-valuemin={Number(seekBounds.min.toFixed(2))}
          aria-valuemax={Number(seekBounds.max.toFixed(2))}
          aria-valuenow={Number(clamp(safeTime, seekBounds.min, seekBounds.max).toFixed(2))}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onPointerLeave={handlePointerLeave}
          onClick={handlePlotClick}
          onKeyDown={handlePlotKeyDown}
        >
          <svg
            className="cantabile-stage__svg"
            viewBox={`0 0 ${width} ${height}`}
            width={width}
            height={height}
            aria-hidden="true"
          >
            <defs>
              <clipPath id={plotClipId}>
                <rect x={LEFT_GUTTER} y={0} width={plotWidth} height={height} />
              </clipPath>

              <clipPath id={replayClipId}>
                <rect
                  x={LEFT_GUTTER}
                  y={0}
                  width={Math.max(0, playheadX - LEFT_GUTTER)}
                  height={height}
                />
              </clipPath>

              <linearGradient id={pillGradId} x1="0%" y1="0%" x2="0%" y2="100%">
                <stop offset="0%" stopColor="#d9ceff" />
                <stop offset="48%" stopColor="#b2b3ff" />
                <stop offset="100%" stopColor="#9299f8" />
              </linearGradient>

              <linearGradient id={pillActiveGradId} x1="0%" y1="0%" x2="0%" y2="100%">
                <stop offset="0%" stopColor="#f5efff" />
                <stop offset="45%" stopColor="#d4ccff" />
                <stop offset="100%" stopColor="#b0b4ff" />
              </linearGradient>

              <linearGradient id={pillDimGradId} x1="0%" y1="0%" x2="0%" y2="100%">
                <stop offset="0%" stopColor="#b8afe8" />
                <stop offset="100%" stopColor="#8388d6" />
              </linearGradient>

              <linearGradient id={voiceGradId} x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="#ff7362" />
                <stop offset="55%" stopColor="#ff8870" />
                <stop offset="100%" stopColor="#ff9b82" />
              </linearGradient>

              <linearGradient id={playheadGradId} x1="0%" y1="0%" x2="0%" y2="100%">
                <stop offset="0%" stopColor="#ffffff" stopOpacity="0.16" />
                <stop offset="14%" stopColor="#ffffff" stopOpacity="0.96" />
                <stop offset="86%" stopColor="#ffffff" stopOpacity="0.92" />
                <stop offset="100%" stopColor="#ffffff" stopOpacity="0.18" />
              </linearGradient>

              <radialGradient id={playheadHaloId}>
                <stop offset="0%" stopColor="#ffffff" stopOpacity="0.72" />
                <stop offset="45%" stopColor="#d5ccff" stopOpacity="0.34" />
                <stop offset="100%" stopColor="#c5bcff" stopOpacity="0" />
              </radialGradient>

              <radialGradient id={voiceHaloId}>
                <stop offset="0%" stopColor="#ff9d85" stopOpacity="0.82" />
                <stop offset="50%" stopColor="#ff7462" stopOpacity="0.32" />
                <stop offset="100%" stopColor="#ff7462" stopOpacity="0" />
              </radialGradient>

              <filter id={pillGlowId} x="-20%" y="-60%" width="140%" height="220%">
                <feDropShadow dx="0" dy="2" stdDeviation="3.5" floodColor="#989eff" floodOpacity="0.34" />
              </filter>

              <filter id={pillGlowActiveId} x="-30%" y="-90%" width="160%" height="280%">
                <feDropShadow dx="0" dy="0" stdDeviation="5.5" floodColor="#d6ceff" floodOpacity="0.68" />
              </filter>
            </defs>

            <g className="cantabile-stage__grid">
              {gridLines.map((midi) => {
                const y = midiToY(midi);
                const isOctaveC = ((midi % 12) + 12) % 12 === 0;
                return (
                  <g key={midi}>
                    <line
                      x1={LEFT_GUTTER}
                      y1={y}
                      x2={width - RIGHT_MARGIN}
                      y2={y}
                      className={isOctaveC ? 'cantabile-stage__grid-line cantabile-stage__grid-line--c' : 'cantabile-stage__grid-line'}
                    />
                    <text
                      x={LEFT_GUTTER - 10}
                      y={y}
                      textAnchor="end"
                      dominantBaseline="central"
                      className={isOctaveC ? 'cantabile-stage__note-label cantabile-stage__note-label--c' : 'cantabile-stage__note-label'}
                    >
                      {midiToNoteName(midi)}
                    </text>
                  </g>
                );
              })}
            </g>

            <g clipPath={`url(#${plotClipId})`}>
              {connectors.map((link, idx) => (
                <path
                  key={idx}
                  d={link.d}
                  className={link.dimmed ? 'cantabile-stage__connector cantabile-stage__connector--dim' : 'cantabile-stage__connector'}
                />
              ))}

              {visibleNotes.map((note, idx) => {
                const rawX1 = timeToX(note.start);
                const rawX2 = timeToX(note.end);
                const prev = visibleNotes[idx - 1];
                const next = visibleNotes[idx + 1];
                const touchesPrev = prev !== undefined && Math.abs(note.start - prev.end) < 0.03;
                const touchesNext = next !== undefined && Math.abs(next.start - note.end) < 0.03;
                const rawW = rawX2 - rawX1;
                const trimLeft = touchesPrev && rawW > 12 ? 1.25 : 0;
                const trimRight = touchesNext && rawW > 12 ? 1.25 : 0;
                const x = rawX1 + trimLeft;
                const w = Math.max(8, rawW - trimLeft - trimRight);
                const y = midiToY(note.midi) - pillHeight / 2;

                const isInActivePhrase = activePhrases.length <= 1 || note.phraseIndex === activeIdx;
                const isPlayingNote =
                  phase !== 'idle' && phase !== 'countdown' && safeTime >= note.start && safeTime <= note.end;
                const isCountdownLead =
                  phase === 'countdown' &&
                  isInActivePhrase &&
                  (prev === undefined || prev.phraseIndex !== note.phraseIndex);
                const isBright = isPlayingNote || isCountdownLead;

                const fillUrl = isBright
                  ? `url(#${pillActiveGradId})`
                  : isInActivePhrase
                    ? `url(#${pillGradId})`
                    : `url(#${pillDimGradId})`;

                return (
                  <g
                    key={`${note.phraseIndex}-${note.start}-${note.midi}-${idx}`}
                    opacity={isInActivePhrase ? 1 : 0.48}
                  >
                    <rect
                      x={x}
                      y={y}
                      width={w}
                      height={pillHeight}
                      rx={pillRadius}
                      ry={pillRadius}
                      fill={fillUrl}
                      filter={isBright ? `url(#${pillGlowActiveId})` : isInActivePhrase ? `url(#${pillGlowId})` : undefined}
                    />
                    <rect
                      x={x + 0.75}
                      y={y + 0.75}
                      width={Math.max(1, w - 1.5)}
                      height={Math.max(1, pillHeight - 1.5)}
                      rx={Math.max(1, pillRadius - 0.75)}
                      ry={Math.max(1, pillRadius - 0.75)}
                      fill="none"
                      stroke={isBright ? 'rgba(255, 255, 255, 0.56)' : 'rgba(255, 255, 255, 0.28)'}
                      strokeWidth={1}
                    />
                  </g>
                );
              })}

              {hoverX !== null && (
                <line
                  x1={hoverX}
                  y1={TOP_MARGIN}
                  x2={hoverX}
                  y2={height - BOTTOM_MARGIN}
                  className="cantabile-stage__hover-line"
                />
              )}

              {phase === 'replay' ? (
                <>
                  <g opacity={0.34}>
                    {contour.paths.map((d, idx) => (
                      <path key={`future-${idx}`} d={d} stroke={`url(#${voiceGradId})`} className="cantabile-stage__voice-core" />
                    ))}
                    {contour.dots.map((dot, idx) => (
                      <circle key={`future-dot-${idx}`} cx={dot.x} cy={dot.y} r={2.3} className="cantabile-stage__voice-dot" />
                    ))}
                  </g>
                  <g clipPath={`url(#${replayClipId})`}>
                    {contour.paths.map((d, idx) => (
                      <g key={`past-${idx}`}>
                        <path d={d} className="cantabile-stage__voice-glow" />
                        <path d={d} stroke={`url(#${voiceGradId})`} className="cantabile-stage__voice-core" />
                      </g>
                    ))}
                    {contour.dots.map((dot, idx) => (
                      <circle key={`past-dot-${idx}`} cx={dot.x} cy={dot.y} r={2.4} className="cantabile-stage__voice-dot" />
                    ))}
                  </g>
                </>
              ) : (
                <g>
                  {contour.paths.map((d, idx) => (
                    <g key={`seg-${idx}`}>
                      <path d={d} className="cantabile-stage__voice-glow" />
                      <path d={d} stroke={`url(#${voiceGradId})`} className="cantabile-stage__voice-core" />
                    </g>
                  ))}
                  {contour.dots.map((dot, idx) => (
                    <circle key={`dot-${idx}`} cx={dot.x} cy={dot.y} r={2.4} className="cantabile-stage__voice-dot" />
                  ))}
                </g>
              )}

              {showLiveTip && contour.liveTip && (
                <g className="cantabile-stage__live-tip">
                  <circle cx={contour.liveTip.x} cy={contour.liveTip.y} r={10} fill={`url(#${voiceHaloId})`} />
                  <circle cx={contour.liveTip.x} cy={contour.liveTip.y} r={3.9} fill="#ff8470" stroke="#ffffff" strokeWidth={1.3} />
                </g>
              )}
            </g>

            {playheadVisible && (
              <g className="cantabile-stage__playhead">
                <line
                  x1={playheadX}
                  y1={TOP_MARGIN}
                  x2={playheadX}
                  y2={height - BOTTOM_MARGIN}
                  className="cantabile-stage__playhead-glow"
                />
                <line
                  x1={playheadX}
                  y1={TOP_MARGIN}
                  x2={playheadX}
                  y2={height - BOTTOM_MARGIN}
                  stroke={`url(#${playheadGradId})`}
                  strokeWidth={1.75}
                  strokeLinecap="round"
                />
                <circle cx={playheadX} cy={TOP_MARGIN} r={2.3} fill="rgba(255, 255, 255, 0.85)" />
                {playheadY !== null && (
                  <g>
                    <circle
                      cx={playheadX}
                      cy={playheadY}
                      r={13}
                      fill={`url(#${playheadHaloId})`}
                      className={phase === 'countdown' || phase === 'singing' ? 'cantabile-stage__playhead-halo--pulse' : undefined}
                    />
                    <circle
                      cx={playheadX}
                      cy={playheadY}
                      r={4.75}
                      fill="#ffffff"
                      stroke="rgba(182, 174, 255, 0.9)"
                      strokeWidth={1.5}
                    />
                  </g>
                )}
              </g>
            )}
          </svg>

          {showEmptyHint && (
            <div className="cantabile-stage__empty-hint" aria-hidden="true">
              {activePhrases.length === 0 ? 'No melody loaded' : 'No pitch guide notes'}
            </div>
          )}
        </div>

        <footer className="cantabile-stage__lyrics" aria-live="off">
          <p
            className={[
              'cantabile-stage__lyric-current',
              tokenized.isCjk ? 'cantabile-stage__lyric-current--cjk' : '',
              isLongLyric ? 'cantabile-stage__lyric-current--compact' : '',
            ]
              .filter(Boolean)
              .join(' ')}
          >
            {tokenized.tokens.length > 0 ? (
              tokenized.tokens.map((token, idx) => {
                if (token.isSpace) {
                  return ' ';
                }
                if (lyricProgress >= token.end) {
                  return (
                    <span key={idx} className="cantabile-stage__token cantabile-stage__token--sung">
                      {token.text}
                    </span>
                  );
                }
                if (lyricProgress <= token.start) {
                  return (
                    <span key={idx} className="cantabile-stage__token">
                      {token.text}
                    </span>
                  );
                }
                const span = Math.max(0.0001, token.end - token.start);
                const localPct = clamp(((lyricProgress - token.start) / span) * 100, 0, 100);
                const center = localPct * 1.12 - 6;
                const mask = `linear-gradient(90deg, #000 ${center - 6}%, transparent ${center + 6}%)`;
                return (
                  <span key={idx} className="cantabile-stage__token cantabile-stage__token--sweeping">
                    <span className="cantabile-stage__token-base">{token.text}</span>
                    <span
                      className="cantabile-stage__token-fill"
                      aria-hidden="true"
                      style={{ WebkitMaskImage: mask, maskImage: mask }}
                    >
                      {token.text}
                    </span>
                  </span>
                );
              })
            ) : (
              <span className="cantabile-stage__lyric-rest" aria-hidden="true">
                {activePhrases.length > 0 ? '♪' : ''}
              </span>
            )}
          </p>

          <p
            className={[
              'cantabile-stage__lyric-next',
              comingText && ANY_CJK_RE.test(comingText) ? 'cantabile-stage__lyric-next--cjk' : '',
              nextInPassage ? 'cantabile-stage__lyric-next--clickable' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            onClick={
              nextInPassage
                ? () => {
                    const target = clamp(getPhraseBounds(nextInPassage).start, seekBounds.min, seekBounds.max);
                    onSeek(Number(target.toFixed(3)));
                  }
                : undefined
            }
          >
            {comingText}
          </p>
        </footer>
      </div>
    </section>
  );
}
