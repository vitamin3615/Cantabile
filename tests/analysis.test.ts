import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { advise, analyze, detectMidi, offlineLesson, track } from '../src/analysis';
import type { Advice, Attempt, Metrics, Mode, Note, Phrase, Point, Song } from '../src/types';

const SR = 44100;

/** Converts a MIDI note number to frequency in Hz using A4 = 440 Hz. */
function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** Synthesizes a deterministic mono tone with optional harmonic overtones and smooth fade envelope. */
function synthTone(
  midi: number,
  durationSec: number,
  sampleRate = SR,
  amplitude = 0.35,
  harmonics: number[] = [1],
): Float32Array {
  const len = Math.round(durationSec * sampleRate);
  const out = new Float32Array(len);
  const f0 = midiToFreq(midi);
  const fade = Math.min(Math.round(sampleRate * 0.008), len >> 2);
  let norm = 0;
  for (const h of harmonics) norm += Math.abs(h);
  const scale = amplitude / Math.max(1, norm);

  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    let val = 0;
    for (let k = 0; k < harmonics.length; k++) {
      val += harmonics[k]! * Math.sin(2 * Math.PI * f0 * (k + 1) * t);
    }
    let env = 1;
    if (fade > 0 && i < fade) env = i / fade;
    else if (fade > 0 && i >= len - fade) env = (len - 1 - i) / fade;
    out[i] = val * scale * env;
  }
  return out;
}

/** Synthesizes deterministic white noise in [-amplitude, amplitude] via a seeded linear congruential generator. */
function synthNoise(length: number, amplitude = 0.3, seed = 1337): Float32Array {
  const out = new Float32Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    const u = (state / 0xffffffff) * 2 - 1;
    out[i] = u * amplitude;
  }
  return out;
}

/** Synthesizes a phase-continuous vibrato tone oscillating by depthSemitones at rateHz around centerMidi. */
function synthVibrato(
  centerMidi: number,
  durationSec: number,
  depthSemitones: number,
  rateHz: number,
  sampleRate = SR,
): Float32Array {
  const len = Math.round(durationSec * sampleRate);
  const out = new Float32Array(len);
  let phase = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    const instMidi = centerMidi + depthSemitones * Math.sin(2 * Math.PI * rateHz * t);
    const freq = midiToFreq(instMidi);
    phase += (2 * Math.PI * freq) / sampleRate;
    out[i] = 0.3 * Math.sin(phase) + 0.1 * Math.sin(2 * phase);
  }
  return out;
}

/** Renders a sequence of timed notes into a single mono PCM buffer of totalDurationSec. */
function renderNotes(notes: Note[], totalDurationSec: number, sampleRate = SR): Float32Array {
  const out = new Float32Array(Math.round(totalDurationSec * sampleRate));
  for (const n of notes) {
    const startIdx = Math.max(0, Math.round(n.start * sampleRate));
    const tone = synthTone(n.midi, n.end - n.start, sampleRate, 0.35, [1, 0.45, 0.2]);
    for (let i = 0; i < tone.length && startIdx + i < out.length; i++) {
      out[startIdx + i] = out[startIdx + i]! + tone[i]!;
    }
  }
  return out;
}

/** Generates synthetic aligned pitch points for notes with optional MIDI shift, time offset, and vibrato. */
function makePointsForNotes(
  notes: Note[],
  opts: {
    midiShift?: number;
    timeOffsetSec?: number;
    stepSec?: number;
    vibratoDepth?: number;
    vibratoHz?: number;
  } = {},
): Point[] {
  const midiShift = opts.midiShift ?? 0;
  const timeOffsetSec = opts.timeOffsetSec ?? 0;
  const stepSec = opts.stepSec ?? 0.02;
  const vibDepth = opts.vibratoDepth ?? 0;
  const vibHz = opts.vibratoHz ?? 6;
  const pts: Point[] = [];

  for (const n of notes) {
    const start = n.start + timeOffsetSec;
    const end = n.end + timeOffsetSec;
    for (let t = start; t <= end + 1e-9; t += stepSec) {
      const vib = vibDepth > 0 ? vibDepth * Math.sin(2 * Math.PI * vibHz * (t - start)) : 0;
      pts.push({ time: Math.round(t * 10000) / 10000, midi: n.midi + midiShift + vib });
    }
  }
  return pts.sort((a, b) => a.time - b.time);
}

/** Builds a deterministic test Song with the requested number of phrases and optional lyrics/notes. */
function makeSong(phraseCount = 6, withLyrics = true, withNotes = true): Song {
  const phrases: Phrase[] = [];
  const lyrics = [
    'Morning light across the hill',
    'Carry every quiet note',
    'Hold the breath and let it rise',
    'Echo softly down the hall',
    'Step by step into the sky',
    'Land gently on the final tone',
  ];
  const melodies = [
    [60, 62, 64, 67],
    [67, 65, 64, 62],
    [60, 64, 67, 72],
    [69, 67, 65, 64],
    [62, 65, 69, 67],
    [64, 62, 60, 60],
  ];

  for (let i = 0; i < phraseCount; i++) {
    const base = i * 4.0;
    const pitches = melodies[i % melodies.length]!;
    const notes: Note[] = withNotes
      ? pitches.map((midi, k) => ({
          start: base + 0.2 + k * 0.8,
          end: base + 0.8 + k * 0.8,
          midi,
        }))
      : [];
    phrases.push({
      start: base,
      end: base + 3.8,
      text: withLyrics ? lyrics[i % lyrics.length]! : '',
      notes,
    });
  }

  return {
    id: 'test-song',
    kind: 'demo',
    title: 'Morning Study',
    artist: 'Cantabile',
    bpm: 120,
    duration: phraseCount * 4.0,
    phrases,
  };
}

/** Creates a minimal Attempt record for testing history-aware coaching. */
function makeAttempt(
  mode: Mode,
  first: number,
  last: number,
  metrics: Partial<Metrics>,
  at = 1000,
): Attempt {
  const fullMetrics: Metrics = {
    pitch: 85,
    timing: 84,
    coverage: 90,
    cents: 0,
    offsetMs: 0,
    voicedSeconds: 3.0,
    weakest: first,
    ...metrics,
  };
  const dummyAdvice: Advice = {
    strength: 'Good effort.',
    focus: 'Keep practicing.',
    exercise: 'Sing steadily.',
    nextMode: mode,
    nextPhrase: first,
    reason: 'Continue practice.',
  };
  return { mode, first, last, at, metrics: fullMetrics, advice: dummyAdvice, ai: false };
}

describe('detectMidi', () => {
  it('detects accurate integer and fractional MIDI pitches for singing tones', () => {
    const cases = [
      { midi: 40, tol: 0.08, harmonics: [1, 0.5, 0.25] }, // Bass E2 (82.4 Hz)
      { midi: 48, tol: 0.05, harmonics: [1] }, // C3
      { midi: 62, tol: 0.05, harmonics: [0.4, 1.0, 0.5, 0.2] }, // Bright vocal D4 (strong 2nd harmonic)
      { midi: 69, tol: 0.04, harmonics: [1] }, // A4 = 440 Hz
      { midi: 69.35, tol: 0.05, harmonics: [1, 0.4] }, // Fractional +35 cents sharp
      { midi: 79, tol: 0.05, harmonics: [1, 0.3] }, // Soprano G5
    ];

    for (const c of cases) {
      const frame = synthTone(c.midi, 2048 / SR, SR, 0.3, c.harmonics);
      const detected = detectMidi(frame, SR);
      assert.notEqual(detected, null, `expected pitch for MIDI ${c.midi}`);
      assert.ok(
        Math.abs(detected! - c.midi) <= c.tol,
        `MIDI ${c.midi}: got ${detected}, expected within ${c.tol}`,
      );
    }
  });

  it('rejects silence, very quiet audio, DC offset, white noise, and out-of-range frequencies', () => {
    assert.equal(detectMidi(new Float32Array(2048), SR), null);
    assert.equal(detectMidi(synthTone(69, 2048 / SR, SR, 0.003), SR), null);

    const dc = new Float32Array(2048).fill(0.5);
    assert.equal(detectMidi(dc, SR), null);

    assert.equal(detectMidi(synthNoise(2048, 0.3, 42), SR), null);

    // 2600 Hz is well above vocal singing range.
    const highFreq = new Float32Array(2048);
    for (let i = 0; i < highFreq.length; i++) {
      highFreq[i] = 0.35 * Math.sin((2 * Math.PI * 2600 * i) / SR);
    }
    assert.equal(detectMidi(highFreq, SR), null);
    assert.equal(detectMidi(new Float32Array(16), SR), null);
    assert.equal(detectMidi(synthTone(69, 0.05, SR), 0), null);
  });
});

describe('track', () => {
  it('extracts voiced pitch points relative to 0s across notes separated by silence', () => {
    const notes: Note[] = [
      { start: 0.3, end: 0.9, midi: 60 },
      { start: 1.2, end: 1.8, midi: 64 },
      { start: 2.1, end: 2.7, midi: 67 },
    ];
    const audio = renderNotes(notes, 3.0, SR);
    const pts = track(audio, SR);

    assert.ok(pts.length >= 40, `expected voiced frames, got ${pts.length}`);
    for (let i = 1; i < pts.length; i++) {
      assert.ok(pts[i]!.time > pts[i - 1]!.time, 'points must be strictly increasing in time');
    }

    // Silence regions must remain unvoiced.
    const silentPts = pts.filter((p) => p.time < 0.22 || (p.time > 0.96 && p.time < 1.14));
    assert.equal(silentPts.length, 0);

    for (const n of notes) {
      const seg = pts.filter((p) => p.time >= n.start + 0.05 && p.time <= n.end - 0.05);
      assert.ok(seg.length >= 10, `expected >=10 tracked points for MIDI ${n.midi}`);
      const avg = seg.reduce((s, p) => s + p.midi, 0) / seg.length;
      assert.ok(Math.abs(avg - n.midi) < 0.15, `expected ~${n.midi}, got ${avg}`);
    }
  });

  it('returns empty array on silence and follows smooth vocal vibrato', () => {
    assert.deepEqual(track(new Float32Array(SR), SR), []);

    const vibAudio = synthVibrato(69, 1.0, 0.45, 5.5, SR);
    const pts = track(vibAudio, SR);
    assert.ok(pts.length >= 35);
    const meanMidi = pts.reduce((s, p) => s + p.midi, 0) / pts.length;
    const minMidi = Math.min(...pts.map((p) => p.midi));
    const maxMidi = Math.max(...pts.map((p) => p.midi));
    assert.ok(Math.abs(meanMidi - 69) < 0.15);
    assert.ok(maxMidi - minMidi > 0.45, 'should capture vibrato pitch excursion');
  });
});

describe('analyze', () => {
  it('scores accurate singing high and tolerates +/-1 octave shifts without forgiving wrong keys', () => {
    const song = makeSong(3);
    const notes = song.phrases[0]!.notes;

    const exact = analyze(makePointsForNotes(notes), song, 0, 0);
    assert.ok(exact.pitch !== null && exact.pitch >= 98);
    assert.ok(exact.timing !== null && exact.timing >= 98);
    assert.ok(exact.coverage >= 98);
    assert.ok(exact.cents !== null && Math.abs(exact.cents) <= 2);
    assert.ok(exact.offsetMs !== null && Math.abs(exact.offsetMs) <= 5);
    assert.ok(exact.voicedSeconds > 2.0);

    const octaveDown = analyze(makePointsForNotes(notes, { midiShift: -12 }), song, 0, 0);
    assert.ok(octaveDown.pitch !== null && octaveDown.pitch >= 95);
    assert.ok(octaveDown.cents !== null && Math.abs(octaveDown.cents) <= 5);

    const octaveUp = analyze(makePointsForNotes(notes, { midiShift: 12 }), song, 0, 0);
    assert.ok(octaveUp.pitch !== null && octaveUp.pitch >= 95);

    const wrongKey = analyze(makePointsForNotes(notes, { midiShift: 5 }), song, 0, 0);
    assert.ok(wrongKey.pitch !== null && wrongKey.pitch < 20);
  });

  it('reports signed sharp/flat cents and late/early onset offsets including legato transitions', () => {
    const song = makeSong(2);
    const notes = song.phrases[0]!.notes;

    const sharp = analyze(makePointsForNotes(notes, { midiShift: 0.45 }), song, 0, 0);
    assert.ok(sharp.cents !== null && sharp.cents >= 35 && sharp.cents <= 55);

    const flat = analyze(makePointsForNotes(notes, { midiShift: -0.45 }), song, 0, 0);
    assert.ok(flat.cents !== null && flat.cents <= -35 && flat.cents >= -55);

    const late = analyze(makePointsForNotes(notes, { timeOffsetSec: 0.11 }), song, 0, 0);
    assert.ok(late.offsetMs !== null && late.offsetMs >= 85 && late.offsetMs <= 135);
    assert.ok(late.timing !== null && late.timing < 75);

    const early = analyze(makePointsForNotes(notes, { timeOffsetSec: -0.1 }), song, 0, 0);
    assert.ok(early.offsetMs !== null && early.offsetMs <= -75 && early.offsetMs >= -125);
    assert.ok(early.timing !== null && early.timing < 80);

    // Legato connected notes with no silence gap between notes.
    const legatoSong: Song = {
      ...song,
      phrases: [
        {
          start: 0,
          end: 2.5,
          text: 'Legato line',
          notes: [
            { start: 0.2, end: 0.8, midi: 60 },
            { start: 0.8, end: 1.4, midi: 64 },
            { start: 1.4, end: 2.0, midi: 67 },
          ],
        },
      ],
    };
    const legatoLate = analyze(
      makePointsForNotes(legatoSong.phrases[0]!.notes, { timeOffsetSec: 0.12 }),
      legatoSong,
      0,
      0,
    );
    assert.ok(legatoLate.offsetMs !== null && legatoLate.offsetMs >= 95 && legatoLate.offsetMs <= 145);
  });

  it('tolerates vibrato and rests, rejects silence and sparse spurious blips, and locates weakest phrase', () => {
    const song = makeSong(4);
    const p0Notes = song.phrases[0]!.notes;

    // Healthy vibrato plus stray breath points in rests between notes.
    const vibPts = makePointsForNotes(p0Notes, { vibratoDepth: 0.55, vibratoHz: 6 });
    vibPts.push({ time: 0.88, midi: 50 }, { time: 0.9, midi: 50 }, { time: 0.92, midi: 50 });
    const vibRes = analyze(vibPts, song, 0, 0);
    assert.ok(vibRes.pitch !== null && vibRes.pitch >= 90);
    assert.ok(vibRes.cents !== null && Math.abs(vibRes.cents) <= 15);

    // Silence must never yield false success.
    const silent = analyze([], song, 0, 2);
    assert.equal(silent.pitch, null);
    assert.equal(silent.timing, null);
    assert.equal(silent.cents, null);
    assert.equal(silent.offsetMs, null);
    assert.equal(silent.coverage, 0);
    assert.equal(silent.voicedSeconds, 0);
    assert.equal(silent.weakest, null);

    // Sparse spurious single-frame glitches must be ignored.
    const spurious: Point[] = [
      { time: p0Notes[0]!.start + 0.1, midi: p0Notes[0]!.midi },
      { time: p0Notes[2]!.start + 0.1, midi: p0Notes[2]!.midi },
      { time: p0Notes[3]!.start + 0.1, midi: p0Notes[3]!.midi },
    ];
    const spurRes = analyze(spurious, song, 0, 0);
    assert.equal(spurRes.pitch, null);
    assert.equal(spurRes.timing, null);
    assert.equal(spurRes.coverage, 0);
    assert.equal(spurRes.voicedSeconds, 0);

    // Multi-phrase range [1, 3] with phrase 2 out of tune must report absolute weakest index 2.
    const sectionPts = [
      ...makePointsForNotes(song.phrases[1]!.notes),
      ...makePointsForNotes(song.phrases[2]!.notes, { midiShift: 2.5 }),
      ...makePointsForNotes(song.phrases[3]!.notes),
    ];
    const secRes = analyze(sectionPts, song, 1, 3);
    assert.equal(secRes.weakest, 2);
  });

  it('handles missing guide notes without failing or fabricating pitch scores', () => {
    const song = makeSong(2, false, false);
    const pts: Point[] = [];
    for (let t = 0.5; t <= 3.3; t += 0.02) pts.push({ time: t, midi: 62 });

    const voiced = analyze(pts, song, 0, 0);
    assert.equal(voiced.pitch, null);
    assert.equal(voiced.timing, null);
    assert.ok(voiced.coverage >= 65);
    assert.ok(voiced.voicedSeconds > 2.5);

    const quiet = analyze([], song, 0, 0);
    assert.equal(quiet.coverage, 0);
    assert.equal(quiet.voicedSeconds, 0);
  });
});

describe('offlineLesson', () => {
  it('splits musical phrases, estimates BPM, segments melody notes, keeps text empty, and preserves full duration', () => {
    // 120 BPM (0.5s beat grid) with 3 phrases separated by 1.08s pauses and trailing silence.
    const melodyNotes: Note[] = [
      { start: 0.2, end: 0.62, midi: 60 },
      { start: 0.7, end: 1.12, midi: 62 },
      { start: 1.2, end: 1.62, midi: 64 },
      { start: 1.7, end: 2.12, midi: 65 },
      { start: 2.2, end: 2.62, midi: 67 },
      { start: 3.7, end: 4.12, midi: 67 },
      { start: 4.2, end: 4.62, midi: 65 },
      { start: 4.7, end: 5.12, midi: 64 },
      { start: 5.2, end: 5.62, midi: 62 },
      { start: 5.7, end: 6.12, midi: 60 },
      { start: 7.2, end: 7.62, midi: 64 },
      { start: 7.7, end: 8.12, midi: 67 },
      { start: 8.2, end: 8.62, midi: 69 },
      { start: 8.7, end: 9.12, midi: 67 },
      { start: 9.2, end: 9.62, midi: 64 },
    ];
    const totalDur = 10.2;
    const audio = renderNotes(melodyNotes, totalDur, SR);
    const lesson = offlineLesson(audio, SR, 'Local Melody');

    assert.equal(lesson.title, 'Local Melody');
    assert.ok(lesson.bpm >= 105 && lesson.bpm <= 135, `expected BPM near 120, got ${lesson.bpm}`);
    assert.equal(lesson.phrases.length, 3);
    assert.equal(lesson.phrases[0]!.start, 0);
    assert.ok(Math.abs(lesson.phrases[lesson.phrases.length - 1]!.end - totalDur) < 1e-6);

    const extractedNotes: Note[] = [];
    for (let i = 0; i < lesson.phrases.length; i++) {
      const p = lesson.phrases[i]!;
      assert.equal(p.text, '');
      assert.ok(p.end > p.start);
      if (i > 0) assert.equal(p.start, lesson.phrases[i - 1]!.end);
      for (const n of p.notes) {
        assert.ok(n.start >= p.start - 1e-6 && n.end <= p.end + 1e-6);
        extractedNotes.push(n);
      }
    }

    assert.ok(extractedNotes.length >= 12, `expected segmented guide notes, got ${extractedNotes.length}`);
    const uniqueMidis = new Set(extractedNotes.map((n) => n.midi));
    for (const expectedMidi of [60, 62, 64, 65, 67, 69]) {
      assert.ok(uniqueMidis.has(expectedMidi), `missing expected MIDI ${expectedMidi}`);
    }
  });

  it('automatically chunks long continuous audio and silent audio while preserving full duration', () => {
    const continuousNotes: Note[] = [];
    const scale = [60, 62, 64, 65, 67, 69, 67, 65];
    for (let i = 0; i < 28; i++) {
      continuousNotes.push({ start: i * 0.5, end: (i + 1) * 0.5, midi: scale[i % scale.length]! });
    }
    const longAudio = renderNotes(continuousNotes, 14.0, SR);
    const longLesson = offlineLesson(longAudio, SR, 'Continuous');

    assert.ok(longLesson.phrases.length >= 2);
    assert.equal(longLesson.phrases[0]!.start, 0);
    assert.ok(Math.abs(longLesson.phrases[longLesson.phrases.length - 1]!.end - 14.0) < 1e-6);
    for (const p of longLesson.phrases) {
      assert.equal(p.text, '');
      assert.ok(p.end - p.start <= 8.0, `phrase too long: ${p.end - p.start}s`);
    }

    const silentLesson = offlineLesson(new Float32Array(SR * 5), SR, 'Silence');
    assert.ok(silentLesson.phrases.length >= 1);
    assert.equal(silentLesson.phrases[0]!.start, 0);
    assert.ok(Math.abs(silentLesson.phrases[silentLesson.phrases.length - 1]!.end - 5.0) < 1e-6);
    for (const p of silentLesson.phrases) {
      assert.equal(p.text, '');
      assert.equal(p.notes.length, 0);
    }

    const sustained = offlineLesson(synthTone(57, 8.0, SR), SR, 'Sustained');
    assert.ok(sustained.phrases.length >= 2);
    let covered = 0;
    for (const p of sustained.phrases) {
      assert.ok(p.notes.length >= 1, `expected guide note in phrase [${p.start}, ${p.end}]`);
      assert.equal(p.notes[0]!.midi, 57);
      for (const n of p.notes) covered += n.end - n.start;
    }
    assert.ok(covered >= 7.8, `expected sustained note coverage >= 7.8s, got ${covered}`);
  });

  it('ignores loud electric bass fundamentals and absorbs brief out-of-key vocal scoops', () => {
    const vocalNotes: Note[] = [
      { start: 0.2, end: 0.8, midi: 62 },  // D4
      { start: 0.85, end: 1.45, midi: 64 }, // E4
      { start: 1.5, end: 2.1, midi: 62 },  // D4
      { start: 2.15, end: 2.25, midi: 58 }, // 100 ms Bb3 attack scoop into B3
      { start: 2.25, end: 2.95, midi: 59 }, // B3
      { start: 3.05, end: 3.75, midi: 55 }, // G3
      { start: 3.8, end: 4.45, midi: 57 }, // A3
      { start: 4.5, end: 5.2, midi: 62 },  // D4
    ];
    const totalDur = 5.6;
    const vocal = renderNotes(vocalNotes, totalDur, SR);
    const bass = synthTone(40, totalDur, SR, 0.22, [1, 0.75, 0.5, 0.3]); // E2 (82.4 Hz) with rich harmonics
    const mix = Float32Array.from(vocal, (v, i) => v + (bass[i] ?? 0));
    const lesson = offlineLesson(mix, SR, 'Vocal over Bass');
    const extracted = lesson.phrases.flatMap((p) => p.notes);
    assert.ok(extracted.length >= 5, `expected vocal guide notes, got ${extracted.length}`);
    assert.ok(
      extracted.every((n) => n.midi >= 48),
      `expected zero bass notes below C3 (48), got ${extracted.map((n) => n.midi).join(',')}`,
    );
    assert.ok(
      extracted.every((n) => n.midi !== 58),
      `expected 100ms Bb3 scoop absorbed/snapped, got ${extracted.map((n) => n.midi).join(',')}`,
    );
    const unique = new Set(extracted.map((n) => n.midi));
    for (const expectedMidi of [55, 57, 59, 62, 64]) {
      assert.ok(unique.has(expectedMidi), `missing expected vocal MIDI ${expectedMidi} in [${[...unique].join(',')}]`);
    }
  });
});

describe('advise', () => {
  it('routes silent takes back to the current phrase and diagnoses flat/sharp pitch and late/early timing', () => {
    const song = makeSong(6);

    const silentAdv = advise(
      song,
      'phrase',
      1,
      1,
      { pitch: null, timing: null, coverage: 0, cents: null, offsetMs: null, voicedSeconds: 0, weakest: null },
      [],
    );
    assert.equal(silentAdv.nextMode, 'phrase');
    assert.equal(silentAdv.nextPhrase, 1);
    assert.match(silentAdv.focus.toLowerCase(), /no clear singing|coverage/);

    const flatAdv = advise(
      song,
      'phrase',
      2,
      2,
      { pitch: 66, timing: 88, coverage: 92, cents: -34, offsetMs: 10, voicedSeconds: 2.5, weakest: 2 },
      [],
    );
    assert.equal(flatAdv.nextMode, 'phrase');
    assert.equal(flatAdv.nextPhrase, 2);
    assert.match(flatAdv.focus.toLowerCase(), /flat/);
    assert.match(flatAdv.focus, /C5|leap/);

    const sharpAdv = advise(
      song,
      'phrase',
      0,
      0,
      { pitch: 68, timing: 90, coverage: 90, cents: 36, offsetMs: 0, voicedSeconds: 2.4, weakest: 0 },
      [],
    );
    assert.equal(sharpAdv.nextMode, 'phrase');
    assert.match(sharpAdv.focus.toLowerCase(), /sharp/);

    const lateAdv = advise(
      song,
      'phrase',
      0,
      0,
      { pitch: 88, timing: 58, coverage: 92, cents: 4, offsetMs: 115, voicedSeconds: 2.4, weakest: 0 },
      [],
    );
    assert.equal(lateAdv.nextMode, 'phrase');
    assert.match(lateAdv.focus.toLowerCase(), /late|lag/);

    const earlyAdv = advise(
      song,
      'phrase',
      0,
      0,
      { pitch: 88, timing: 60, coverage: 92, cents: -3, offsetMs: -105, voicedSeconds: 2.4, weakest: 0 },
      [],
    );
    assert.match(earlyAdv.focus.toLowerCase(), /early|rush/);
  });

  it('progresses phrase -> 3-phrase section -> full song and isolates weak spots adaptively', () => {
    const song = makeSong(6);
    const strong: Metrics = {
      pitch: 89,
      timing: 86,
      coverage: 94,
      cents: 3,
      offsetMs: 8,
      voicedSeconds: 3.0,
      weakest: 0,
    };

    // Phrase 0 -> Phrase 1
    const step1 = advise(song, 'phrase', 0, 0, strong, []);
    assert.equal(step1.nextMode, 'phrase');
    assert.equal(step1.nextPhrase, 1);

    // End of first 3-phrase section (Phrase 2) -> Section starting at 0 (Phrases 0..2)
    const step2 = advise(song, 'phrase', 2, 2, { ...strong, weakest: 2 }, []);
    assert.equal(step2.nextMode, 'section');
    assert.equal(step2.nextPhrase, 0);

    // Section [0..2] mastered -> Phrase 3
    const step3 = advise(song, 'section', 0, 2, strong, []);
    assert.equal(step3.nextMode, 'phrase');
    assert.equal(step3.nextPhrase, 3);

    // Final section [3..5] mastered -> Full song at 0
    const step4 = advise(song, 'section', 3, 5, { ...strong, weakest: 3 }, []);
    assert.equal(step4.nextMode, 'full');
    assert.equal(step4.nextPhrase, 0);

    // Weak section [0..2] with weakest = 1 -> zoom into Phrase 1
    const weakSec = advise(
      song,
      'section',
      0,
      2,
      { pitch: 64, timing: 80, coverage: 85, cents: -30, offsetMs: 12, voicedSeconds: 7.0, weakest: 1 },
      [],
    );
    assert.equal(weakSec.nextMode, 'phrase');
    assert.equal(weakSec.nextPhrase, 1);

    // Full run with moderate dip at Phrase 4 after Phrase 4 was drilled individually -> 3-phrase section [3..5]
    const fullHistory = [makeAttempt('phrase', 4, 4, { pitch: 76, timing: 80, coverage: 88 })];
    const fullMod = advise(
      song,
      'full',
      0,
      5,
      { pitch: 76, timing: 82, coverage: 88, cents: -22, offsetMs: 15, voicedSeconds: 16.0, weakest: 4 },
      fullHistory,
    );
    assert.equal(fullMod.nextMode, 'section');
    assert.equal(fullMod.nextPhrase, 3);
  });

  it('uses attempt history and supports songs with missing lyrics and missing notes', () => {
    const song = makeSong(4);
    const prior = [
      makeAttempt('phrase', 1, 1, { pitch: 60, timing: 70, coverage: 85, cents: -35 }, 1000),
      makeAttempt('phrase', 1, 1, { pitch: 64, timing: 72, coverage: 85, cents: -30 }, 2000),
    ];

    const improved = advise(
      song,
      'phrase',
      1,
      1,
      { pitch: 75, timing: 82, coverage: 90, cents: -25, offsetMs: 10, voicedSeconds: 2.5, weakest: 1 },
      prior,
    );
    assert.match(improved.strength, /\+11/);
    assert.match(improved.exercise.toLowerCase(), /slow/);

    // Missing lyrics and missing notes must still produce specific, clean coaching.
    const bareSong = makeSong(3, false, false);
    const bareAdv = advise(
      bareSong,
      'phrase',
      0,
      0,
      { pitch: null, timing: null, coverage: 82, cents: null, offsetMs: null, voicedSeconds: 3.1, weakest: null },
      [],
    );
    assert.equal(bareAdv.nextMode, 'phrase');
    assert.equal(bareAdv.nextPhrase, 1);
    assert.ok(bareAdv.focus.includes('0:00-0:04'));
    assert.ok(!bareAdv.focus.includes('""'));
    assert.ok(bareAdv.strength.length > 0 && bareAdv.exercise.length > 0 && bareAdv.reason.length > 0);
  });
});
