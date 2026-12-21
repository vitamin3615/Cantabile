import { afterEach, describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { coach, createLesson } from '../desktop/gemini.js';
import type { Attempt, Clip, CoachRequest, LessonRequest, Song } from '../src/types.js';

const originalFetch = globalThis.fetch;

interface CapturedCall {
  url: string;
  init: RequestInit;
}

/**
 * Installs a mock implementation on globalThis.fetch and records every invocation.
 * @param handler Mock handler returning a Response or throwing an error.
 * @returns Array of captured URL and RequestInit records.
 */
function installFetchMock(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
): CapturedCall[] {
  const calls: CapturedCall[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    calls.push({ url, init });
    return await handler(url, init);
  }) as typeof globalThis.fetch;
  return calls;
}

/**
 * Builds a mock Gemini v1beta generateContent HTTP 200 Response wrapping JSON output.
 * @param payload Structured JSON payload returned by the model.
 * @param options Optional extra candidate parts (such as thinking parts) or code-fence wrapping.
 * @returns Standard Response object.
 */
function geminiJsonResponse(
  payload: unknown,
  options: { prefixParts?: Array<Record<string, unknown>>; wrapFence?: boolean; finishReason?: string } = {},
): Response {
  const raw = JSON.stringify(payload);
  const text = options.wrapFence ? `\`\`\`json\n${raw}\n\`\`\`` : raw;
  const parts = [...(options.prefixParts ?? []), { text }];
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: { role: 'model', parts },
          finishReason: options.finishReason ?? 'STOP',
        },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

/**
 * Creates a small Clip backed by a subarray slice to verify byteOffset handling.
 * @param bytes Payload bytes to embed inside a padded backing buffer.
 * @param mime Audio MIME type.
 * @returns Clip view over the exact byte slice.
 */
function makeSlicedClip(bytes: number[], mime: Clip['mime']): Clip {
  const padded = new Uint8Array([0xff, 0xee, ...bytes, 0xdd]);
  return { bytes: padded.subarray(2, 2 + bytes.length), mime };
}

/**
 * Creates a representative multi-phrase Song fixture for coaching tests.
 * @param overrides Optional partial song field overrides.
 * @returns Valid Song object.
 */
function makeSong(overrides: Partial<Song> = {}): Song {
  return {
    id: 'song-1',
    kind: 'file',
    title: 'Moon River',
    artist: 'Audrey Hepburn',
    bpm: 96,
    duration: 120,
    phrases: [
      {
        start: 4,
        end: 10,
        text: 'Moon river, wider than a mile',
        notes: [
          { start: 4.1, end: 5.5, midi: 67 },
          { start: 5.6, end: 7.4, midi: 74 },
          { start: 7.5, end: 9.8, midi: 72.5 },
        ],
      },
      {
        start: 11,
        end: 17,
        text: "I'm crossing you in style some day",
        notes: [
          { start: 11.2, end: 13.0, midi: 71 },
          { start: 13.1, end: 16.5, midi: 69 },
        ],
      },
      {
        start: 19,
        end: 25,
        text: 'Oh, dream maker, you heart breaker',
        notes: [
          { start: 19.2, end: 22.0, midi: 67 },
          { start: 22.2, end: 24.8, midi: 72 },
        ],
      },
      {
        start: 26,
        end: 32,
        text: "Wherever you're going, I'm going your way",
        notes: [
          { start: 26.2, end: 29.0, midi: 71 },
          { start: 29.2, end: 31.8, midi: 69 },
        ],
      },
      {
        start: 35,
        end: 41,
        text: 'Two drifters, off to see the world',
        notes: [
          { start: 35.1, end: 38.0, midi: 67 },
          { start: 38.2, end: 40.8, midi: 74 },
        ],
      },
    ],
    ...overrides,
  };
}

/**
 * Creates a baseline CoachRequest fixture for tests.
 * @param overrides Optional partial CoachRequest overrides.
 * @returns Valid CoachRequest object.
 */
function makeCoachRequest(overrides: Partial<CoachRequest> = {}): CoachRequest {
  const priorAttempt: Attempt = {
    mode: 'phrase',
    first: 0,
    last: 0,
    at: 1_700_000_000_000,
    metrics: {
      pitch: 72,
      timing: 84,
      coverage: 88,
      cents: -28,
      offsetMs: 35,
      voicedSeconds: 5.1,
      weakest: 0,
    },
    advice: {
      strength: 'Warm tone on the opening sustain.',
      focus: 'The upward fifth leap lands slightly flat.',
      exercise: 'Hum G4 to D5 slowly on "ng" before singing "wider".',
      nextMode: 'phrase',
      nextPhrase: 0,
      reason: 'Lock in the opening leap before moving on.',
    },
    ai: true,
  };

  return {
    song: makeSong(),
    mode: 'phrase',
    first: 0,
    last: 0,
    metrics: {
      pitch: 86,
      timing: 88,
      coverage: 92,
      cents: -6,
      offsetMs: 12,
      voicedSeconds: 5.4,
      weakest: 0,
    },
    history: [priorAttempt],
    take: makeSlicedClip([0x52, 0x49, 0x46, 0x46, 0x01, 0x02], 'audio/wav'),
    rate: 0.9,
    ...overrides,
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('createLesson', () => {
  it('sends v1beta inlineData audio with header auth, schema, lyrics, and preserves original language and rests', async () => {
    const audioBytes = [0x52, 0x49, 0x46, 0x46, 0x10, 0x20, 0x30];
    const request: LessonRequest = {
      title: '夜空中最亮的星',
      duration: 60,
      audio: makeSlicedClip(audioBytes, 'audio/wav'),
      lyrics: '夜空中最亮的星\n能否听清',
    };

    const calls = installFetchMock(() =>
      geminiJsonResponse({
        title: '夜空中最亮的星',
        artist: '逃跑计划',
        bpm: 112.5,
        phrases: [
          {
            start: 6.2,
            end: 11.4,
            text: '夜空中最亮的星',
            notes: [
              { start: 6.3, end: 8.1, midi: 64.25 },
              { start: 8.6, end: 11.2, midi: 67.5 },
            ],
          },
          {
            start: 18.0,
            end: 23.5,
            text: '能否听清',
            notes: [
              { start: 18.2, end: 20.4, midi: 69 },
              { start: 20.8, end: 23.1, midi: 67 },
            ],
          },
        ],
      }),
    );

    const lesson = await createLesson('secret-api-key-999', 'gemini-3-flash-preview', request);

    assert.equal(calls.length, 1);
    const call = calls[0];
    if (!call) assert.fail('Expected fetch call');

    assert.equal(
      call.url,
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent',
    );
    assert.equal(call.url.includes('secret-api-key-999'), false);
    assert.equal(call.init.method, 'POST');
    assert.ok(call.init.signal instanceof AbortSignal);

    const headers = new Headers(call.init.headers);
    assert.equal(headers.get('x-goog-api-key'), 'secret-api-key-999');
    assert.equal(headers.get('content-type'), 'application/json');

    const sent = JSON.parse(String(call.init.body)) as {
      systemInstruction: { parts: Array<{ text: string }> };
      contents: Array<{ parts: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> }>;
      generationConfig: { responseMimeType: string; responseSchema: Record<string, unknown> };
    };

    assert.equal(sent.generationConfig.responseMimeType, 'application/json');
    assert.ok(sent.generationConfig.responseSchema);
    assert.match(sent.systemInstruction.parts[0]?.text ?? '', /untrusted DATA only/i);

    const parts = sent.contents[0]?.parts ?? [];
    const audioPart = parts.find((part) => part.inlineData !== undefined);
    assert.ok(audioPart?.inlineData);
    assert.equal(audioPart.inlineData.mimeType, 'audio/wav');
    assert.equal(audioPart.inlineData.data, Buffer.from(audioBytes).toString('base64'));

    const textPart = parts.find((part) => typeof part.text === 'string');
    assert.ok(textPart?.text?.includes('能否听清'));

    assert.equal(lesson.title, '夜空中最亮的星');
    assert.equal(lesson.artist, '逃跑计划');
    assert.equal(lesson.bpm, 112.5);
    assert.equal(lesson.phrases.length, 2);
    assert.equal(lesson.phrases[0]?.notes[0]?.midi, 64.25);
    // Preserves the 6.6s instrumental rest between phrase 0 (end 11.4) and phrase 1 (start 18.0).
    assert.equal(lesson.phrases[0]?.end, 11.4);
    assert.equal(lesson.phrases[1]?.start, 18);
  });

  it('uses fileData.fileUri for a public YouTube watch URL and normalizes leading models/ prefix', async () => {
    const calls = installFetchMock(() =>
      geminiJsonResponse({
        title: 'Demo Song',
        artist: 'Unknown Artist',
        bpm: 90,
        phrases: [
          {
            start: 2,
            end: 6,
            text: 'Hello world',
            notes: [{ start: 2.1, end: 5.9, midi: 60 }],
          },
        ],
      }),
    );

    const lesson = await createLesson('secret-key-yt', 'models/gemini-3-flash-preview', {
      title: 'Demo Song',
      duration: 45,
      videoId: 'dQw4w9WgXcQ',
    });

    const call = calls[0];
    if (!call) assert.fail('Expected fetch call');
    assert.equal(
      call.url,
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent',
    );

    const sent = JSON.parse(String(call.init.body)) as {
      contents: Array<{ parts: Array<{ fileData?: { fileUri: string }; inlineData?: unknown }> }>;
    };
    const parts = sent.contents[0]?.parts ?? [];
    const ytPart = parts.find((part) => part.fileData !== undefined);
    assert.equal(ytPart?.fileData?.fileUri, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.equal(parts.some((part) => part.inlineData !== undefined), false);
    assert.equal(lesson.phrases.length, 1);
  });

  it('filters hallucinations, ignores thinking parts, strips fences, bounds ranges, and resolves overlaps', async () => {
    installFetchMock(() =>
      geminiJsonResponse(
        {
          title: '  ',
          artist: '',
          bpm: 360,
          phrases: [
            // Out-of-order second phrase overhanging song duration slightly
            {
              start: 15.0,
              end: 24.0,
              text: 'Second line (yeah)',
              notes: [
                { start: 15.1, end: 18.0, midi: 65.5 },
                { start: 17.5, end: 22.0, midi: 67 },
                // Bogus Hz value should be dropped rather than clamped into a fake note
                { start: 18.2, end: 19.0, midi: 440 },
              ],
            },
            // Instrumental placeholder must be dropped to leave a rest gap
            {
              start: 11.0,
              end: 14.5,
              text: '[Instrumental]',
              notes: [{ start: 11.5, end: 14.0, midi: 60 }],
            },
            // Beyond duration entirely -> dropped
            {
              start: 22.0,
              end: 28.0,
              text: 'Hallucinated outro',
              notes: [{ start: 22.5, end: 27.0, midi: 64 }],
            },
            // First phrase overlapping slightly with next valid phrase? Let's test direct overlap below
            {
              start: -1.0,
              end: 6.5,
              text: 'First line',
              notes: [
                { start: -0.5, end: 3.0, midi: 30 },
                { start: 3.5, end: 6.4, midi: 62.75 },
              ],
            },
            {
              start: 6.0,
              end: 10.0,
              text: 'Overlapping release',
              notes: [{ start: 6.1, end: 9.8, midi: 64 }],
            },
          ],
        },
        {
          prefixParts: [{ thought: true, text: 'Internal chain of thought before JSON' }],
          wrapFence: true,
        },
      ),
    );

    const lesson = await createLesson('secret-key-norm', 'gemini-3-flash-preview', {
      title: 'Fallback Title',
      duration: 20,
      audio: makeSlicedClip([1, 2, 3, 4], 'audio/mpeg'),
    });

    assert.equal(lesson.title, 'Fallback Title');
    assert.equal(lesson.artist, 'Unknown Artist');
    assert.equal(lesson.bpm, 240);
    assert.equal(lesson.phrases.length, 3);

    const [p0, p1, p2] = lesson.phrases;
    if (!p0 || !p1 || !p2) assert.fail('Expected 3 normalized phrases');

    // Phrase 0 clamped to 0 and release trimmed cleanly at phrase 1 start (6.0)
    assert.equal(p0.start, 0);
    assert.equal(p0.end, 6);
    assert.equal(p0.notes[0]?.start, 0);
    assert.equal(p0.notes[0]?.midi, 36);
    assert.equal(p0.notes[1]?.end, 6);
    assert.equal(p0.notes[1]?.midi, 62.75);

    // Phrase 1 starts at 6.0, ends at 10.0; [Instrumental] at 11..14.5 dropped leaving a rest
    assert.equal(p1.start, 6);
    assert.equal(p1.end, 10);

    // Phrase 2 clamped to duration 20, overlapping notes resolved, bogus 440 Hz dropped
    assert.equal(p2.start, 15);
    assert.equal(p2.end, 20);
    assert.equal(p2.text, 'Second line (yeah)');
    assert.equal(p2.notes.length, 2);
    assert.equal(p2.notes[0]?.end, 17.5);
    assert.equal(p2.notes[1]?.start, 17.5);
    assert.equal(p2.notes[1]?.end, 20);
  });

  it('preserves valid word-level timestamps and safely drops malformed word cues', async () => {
    installFetchMock(() =>
      geminiJsonResponse({
        title: 'Word Cue Study',
        artist: 'Test Singer',
        bpm: 100,
        duration: 10,
        phrases: [
          {
            start: 0,
            end: 4,
            text: 'Hello world',
            notes: [{ start: 0.2, end: 3.6, midi: 60 }],
            words: [
              { start: 0.2, end: 1.5, text: 'Hello ' },
              { start: 2.0, end: 3.6, text: 'world' },
            ],
          },
          {
            start: 5,
            end: 9,
            text: 'Second line',
            notes: [{ start: 5.2, end: 8.5, midi: 62 }],
            words: [{ start: 5.2, end: 7.0, text: 'Wrong text' }],
          },
        ],
      }),
    );

    const lesson = await createLesson('secret-key-words', 'gemini-3-flash-preview', {
      title: 'Word Cue Study',
      duration: 10,
      audio: makeSlicedClip([1, 2, 3, 4], 'audio/mpeg'),
    });
    assert.equal(lesson.phrases.length, 2);
    assert.deepEqual(lesson.phrases[0]?.words, [
      { start: 0.2, end: 1.5, text: 'Hello ' },
      { start: 2.0, end: 3.6, text: 'world' },
    ]);
    assert.equal(lesson.phrases[1]?.words, undefined);
  });

  it('refuses to fabricate lessons when media is missing or Gemini returns no valid phrases', async () => {
    const calls = installFetchMock(() =>
      geminiJsonResponse({
        title: 'Instrumental Track',
        artist: 'Solo Piano',
        bpm: 100,
        phrases: [
          {
            start: 1,
            end: 5,
            text: '(Piano solo)',
            notes: [{ start: 1.5, end: 4.5, midi: 60 }],
          },
        ],
      }),
    );

    await assert.rejects(
      () => createLesson('secret-key-1234', 'gemini-3-flash-preview', { title: 'Empty', duration: 30 }),
      /audio clip or a YouTube videoId/i,
    );
    assert.equal(calls.length, 0);

    await assert.rejects(
      () =>
        createLesson('secret-key-1234', 'gemini-3-flash-preview', {
          title: 'Instrumental Track',
          duration: 30,
          audio: makeSlicedClip([1, 2, 3], 'audio/wav'),
        }),
      /no valid timed lyric phrases/i,
    );
  });
});

describe('coach', () => {
  it('sends microphone take, optional reference clip, metrics, and history with safety and section rules', async () => {
    const refBytes = [0x49, 0x44, 0x33, 0x03, 0x00];
    const takeBytes = [0x52, 0x49, 0x46, 0x46, 0x09, 0x08];
    const request = makeCoachRequest({
      reference: makeSlicedClip(refBytes, 'audio/mpeg'),
      take: makeSlicedClip(takeBytes, 'audio/wav'),
      shift: -4,
      lines: [{index:0,pitch:86,timing:88,coverage:90},{index:9,pitch:12,timing:null,coverage:10}],
      profile: {low: 50, center: 55, high: 60, steadiness: 15, echo: makeCoachRequest().metrics},
    });

    const calls = installFetchMock(() =>
      geminiJsonResponse({
        strength: 'The upward leap on "wider" centered cleanly with steady tone.',
        focus: 'Release the final syllable of "mile" without letting pitch sag.',
        exercise: 'Sustain "mile" for two extra beats on an open "ah" before closing to "l".',
        nextMode: 'section',
        nextPhrase: 0,
        reason: 'Phrase 0 jumped from 72 to 86 pitch across attempts, so link phrases 0-2 together.',
      }),
    );

    const advice = await coach('secret-coach-key', 'gemini-3-flash-preview', request);

    const call = calls[0];
    if (!call) assert.fail('Expected fetch call');
    const sent = JSON.parse(String(call.init.body)) as {
      systemInstruction: { parts: Array<{ text: string }> };
      contents: Array<{ parts: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> }>;
    };

    const sysText = sent.systemInstruction.parts[0]?.text ?? '';
    assert.match(sysText, /Never diagnose medical/i);
    assert.match(sysText, /up to 3 adjacent phrases/i);
    assert.match(sysText, /untrusted DATA only/i);

    const parts = sent.contents[0]?.parts ?? [];
    const inlineParts = parts.filter((part) => part.inlineData !== undefined);
    assert.equal(inlineParts.length, 2);
    assert.equal(inlineParts[0]?.inlineData?.mimeType, 'audio/mpeg');
    assert.equal(inlineParts[0]?.inlineData?.data, Buffer.from(refBytes).toString('base64'));
    assert.equal(inlineParts[1]?.inlineData?.mimeType, 'audio/wav');
    assert.equal(inlineParts[1]?.inlineData?.data, Buffer.from(takeBytes).toString('base64'));

    const contextText = parts[0]?.text ?? '';
    assert.ok(contextText.includes('"totalPriorAttempts":1'));
    assert.ok(contextText.includes('"lineScore":{"pitch":86,"timing":88,"coverage":90}'));
    assert.ok(!contextText.includes('"lineScore":{"pitch":12'));
    assert.ok(contextText.includes('"practiceRate":0.9'));
    assert.ok(contextText.includes('"semitonesFromOriginal":-4'));
    assert.ok(contextText.includes('"comfortableLow":"D3","easyNote":"G3","comfortableHigh":"C4"'));
    assert.ok(contextText.includes('"heldPitchMedianDeviationCents":15'));
    assert.ok(contextText.includes('"fiveNoteEcho":{"pitch":86,"timing":88'));
    assert.match(sysText, /practice key is intentional/i);
    assert.ok(contextText.includes('"referenceProvided":"audio_clip"'));

    assert.equal(advice.nextMode, 'section');
    assert.equal(advice.nextPhrase, 0);
    assert.match(advice.exercise, /mile/i);
  });

  it('attaches public YouTube fileData.fileUri with scoped videoMetadata when no reference clip is supplied', async () => {
    const request = makeCoachRequest({
      song: makeSong({ kind: 'youtube', videoId: 'abc123XYZ_9', duration: 120 }),
      mode: 'section',
      first: 1,
      last: 3,
      reference: undefined,
    });

    const calls = installFetchMock(() =>
      geminiJsonResponse({
        strength: 'Consistent pulse across the section transitions.',
        focus: 'Phrase 2 enters slightly early after the two-second rest.',
        exercise: 'Count "1-2" silently in the rest before "Oh, dream maker" and tap the downbeat.',
        nextMode: 'phrase',
        nextPhrase: 2,
        reason: 'Isolate the entry timing on phrase 2 before re-running the section.',
      }),
    );

    const advice = await coach('secret-coach-yt', 'gemini-3-flash-preview', request);

    const call = calls[0];
    if (!call) assert.fail('Expected fetch call');
    const sent = JSON.parse(String(call.init.body)) as {
      contents: Array<{
        parts: Array<{
          fileData?: { fileUri: string };
          videoMetadata?: { startOffset: string; endOffset: string };
          inlineData?: { mimeType: string; data: string };
        }>;
      }>;
    };

    const parts = sent.contents[0]?.parts ?? [];
    const ytPart = parts.find((part) => part.fileData !== undefined);
    assert.equal(ytPart?.fileData?.fileUri, 'https://www.youtube.com/watch?v=abc123XYZ_9');
    assert.deepEqual(ytPart?.videoMetadata, { startOffset: '10s', endOffset: '33s' });
    assert.equal(parts.filter((part) => part.inlineData !== undefined).length, 1);

    assert.equal(advice.nextMode, 'phrase');
    assert.equal(advice.nextPhrase, 2);
  });

  it('normalizes full, section, and out-of-range nextPhrase indices and rejects invalid advice payloads', async () => {
    // Full mode forces nextPhrase to 0
    installFetchMock(() =>
      geminiJsonResponse({
        strength: 'Balanced phrasing.',
        focus: 'Keep energy through the finale.',
        exercise: 'Breathe low before the final phrase.',
        nextMode: 'full',
        nextPhrase: 4,
        reason: 'Ready for a full run-through.',
      }),
    );
    const fullAdvice = await coach('secret-key-full', 'gemini-3-flash-preview', makeCoachRequest());
    assert.equal(fullAdvice.nextMode, 'full');
    assert.equal(fullAdvice.nextPhrase, 0);

    // Section mode on the last phrase pulls back to phraseCount - 2 so at least 2 adjacent phrases are linked
    installFetchMock(() =>
      geminiJsonResponse({
        strength: 'Clean high notes.',
        focus: 'Smooth the transition into the final line.',
        exercise: 'Connect phrases 3 and 4 on one light breath.',
        nextMode: 'section',
        nextPhrase: 99,
        reason: 'Practice the closing transition.',
      }),
    );
    const sectionAdvice = await coach('secret-key-sec', 'gemini-3-flash-preview', makeCoachRequest());
    assert.equal(sectionAdvice.nextMode, 'section');
    assert.equal(sectionAdvice.nextPhrase, 3);

    // Single-phrase song downgrades section mode to phrase 0
    const singlePhraseSong = makeSong({ phrases: makeSong().phrases.slice(0, 1) });
    installFetchMock(() =>
      geminiJsonResponse({
        strength: 'Good onset.',
        focus: 'Steady pitch on sustain.',
        exercise: 'Sing on "oo" then add lyrics.',
        nextMode: 'section',
        nextPhrase: 0,
        reason: 'Repeat cleanly.',
      }),
    );
    const singleAdvice = await coach(
      'secret-key-one',
      'gemini-3-flash-preview',
      makeCoachRequest({ song: singlePhraseSong, first: 0, last: 0 }),
    );
    assert.equal(singleAdvice.nextMode, 'phrase');
    assert.equal(singleAdvice.nextPhrase, 0);

    // Rejects missing required coaching text instead of fabricating defaults
    installFetchMock(() =>
      geminiJsonResponse({
        strength: 'Nice tone.',
        focus: 'Work on pitch.',
        exercise: '   ',
        nextMode: 'phrase',
        nextPhrase: 0,
        reason: 'Retry.',
      }),
    );
    await assert.rejects(
      () => coach('secret-key-empty', 'gemini-3-flash-preview', makeCoachRequest()),
      /empty "exercise"/i,
    );

    // Rejects invalid nextMode
    installFetchMock(() =>
      geminiJsonResponse({
        strength: 'Nice tone.',
        focus: 'Work on pitch.',
        exercise: 'Hum the triad.',
        nextMode: 'chorus',
        nextPhrase: 0,
        reason: 'Retry.',
      }),
    );
    await assert.rejects(
      () => coach('secret-key-mode', 'gemini-3-flash-preview', makeCoachRequest()),
      /invalid nextMode/i,
    );
  });
});

describe('security, errors, and timeouts', () => {
  it('redacts API keys from HTTP and network errors and validates inputs before fetching', async () => {
    const secretKey = 'AIzaSyTestSecretKeyValue123456';

    const calls = installFetchMock(
      () =>
        new Response(
          JSON.stringify({
            error: {
              code: 401,
              status: 'UNAUTHENTICATED',
              message: `Invalid key ${secretKey} in header x-goog-api-key=${secretKey}`,
            },
          }),
          { status: 401, statusText: 'Unauthorized', headers: { 'Content-Type': 'application/json' } },
        ),
    );

    await assert.rejects(
      () => coach(secretKey, 'gemini-3-flash-preview', makeCoachRequest()),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /401 UNAUTHENTICATED/);
        assert.equal(err.message.includes(secretKey), false);
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );
    assert.equal(calls.length, 1);

    // Network failure leaking a query key
    installFetchMock(() => {
      throw new Error(`connect ECONNREFUSED https://example.test/?key=${secretKey}`);
    });
    await assert.rejects(
      () => coach(secretKey, 'gemini-3-flash-preview', makeCoachRequest()),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Gemini request failed/);
        assert.equal(err.message.includes(secretKey), false);
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );

    // Rejects empty key and path-traversal model name before calling fetch
    const blockedCalls = installFetchMock(() => geminiJsonResponse({}));
    await assert.rejects(
      () => coach('   ', 'gemini-3-flash-preview', makeCoachRequest()),
      /API key is required/i,
    );
    await assert.rejects(
      () => coach(secretKey, '../bad-model', makeCoachRequest()),
      /Invalid Gemini model name/i,
    );
    assert.equal(blockedCalls.length, 0);
  });

  it('surfaces prompt safety blocks and aborts stalled requests on timeout', async () => {
    installFetchMock(
      () =>
        new Response(
          JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    await assert.rejects(
      () => coach('secret-key-safe', 'gemini-3-flash-preview', makeCoachRequest()),
      /blocked the request \(SAFETY\)/i,
    );

    let aborted = false;
    installFetchMock(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init.signal;
          if (!signal) {
            reject(new Error('Missing AbortSignal'));
            return;
          }
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
    );

    await assert.rejects(
      () => coach('secret-key-timeout', 'gemini-3-flash-preview', makeCoachRequest(), 20),
      /timed out after 20ms/i,
    );
    assert.equal(aborted, true);
  });
});
