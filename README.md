# Cantabile

On Windows x64, run [Cantabile Setup](release/Cantabile-Setup-1.2.0-x64.exe) once. The installer opens Cantabile and adds **Cantabile Singing Coach** to your desktop and Start menu. The build is unsigned, so Windows may show an unknown-publisher warning.

To uninstall, find **Cantabile Singing Coach** under **Settings → Apps → Installed apps**. Your saved songs and practice profile stay on the computer.

For the portable version, extract the entire ZIP and open **Cantabile.exe**. Keep its supporting files together.

## Find your practice key

On first launch, select **Start voice check** or **Skip for now**. Open **My voice** to return, retake the check, turn off automatic fitting or remove the profile.

1. Use headphones in a quiet room. After two clicks, hum an easy note for about three seconds.
2. Hum a comfortably lower note and a comfortably higher one. Use the piano cues if helpful. Avoid reaching for your limits.
3. Listen to the short melody and sing it back on “la”, or skip it. Review your notes and focus, then select **Save profile**.

The check estimates a comfortable practice range from your chosen notes. Pitch variation measures typical movement around the middle of your first hum. The optional echo checks pitch and timing. These results are a starting point. New takes guide feedback as you learn.

**Fit songs to my voice** separates octave register from musical key: it places target melody notes in a comfortable octave (`-1 oct`, `+1 oct`, etc.) first and shifts the audio track by at most ±6 semitones (staying in **Original** key whenever an octave difference fits). A melody wider than that range may still have difficult notes. Rest on those notes if needed.

Open **My key** or **Key** beside the practice modes. **Hear track** previews a shifted 44.1 kHz stereo file; **Preview melody** previews the isolated, key-cleaned piano melody in the chosen key. Choose **Original key**, set a manual key, or use **Follow my voice**. Press **Apply key**. Pinned keys survive a new voice check.

Local recordings play in 44.1 kHz stereo and change pitch without changing tempo, lyric timing or the source file. Large manual shifts can still color vocals. YouTube video stays in its original key. A shifted YouTube lesson uses a piano rendering of the mapped melody. A link without mapped notes needs a melody before it can be transposed.

## Your first lesson

1. Try **Vocal Warm-up** in Library or start with **Evening Light**, an original piano study. Automatic fitting starts the warm-up on your easy note and adjusts its intervals. Uploaded songs keep their intervals.
2. Choose a lyric line. Select **Listen**, then **Sing**. Enter after four clicks. The lavender bars show target pitches. The coral line follows your voice.
3. Turn on **Guide** for quiet cue notes while you sing, or **Piano** to hear the key-cleaned melody on piano during **Listen**. Select the **BPM** button for a metronome. Speed changes preserve reference pitch and physical onset timing scores.
4. Review your take. When a missed pitch is clear, **Compare piano and voice** plays the target followed by the matching part of your take. A semitone equals 100 cents.
5. Try the suggested exercise. **Auto mode** chooses the next line, a section of up to three lines, or a full performance. Turn it off to stay on the current passage. **Progress** shows takes in every key. The coach compares attempts in the current key.

## Your songs

Use **Add song** for MP3, MP4 with a supported audio track, M4A, WAV or a public YouTube URL. MP4 imports use the audio track. Uploaded audio files automatically run local HT-Demucs vocal separation in the background (pausing during microphone takes and never interrupting active playback) so their Karaoke backing track and **Vocal volume** slider are ready without extra clicks. Guide notes and rhythmic syllable cues upgrade automatically from the direct HT-Demucs vocal stem (filtering out bass guitar on full mixes while preserving low baritone vocals once isolated, gating separation bleed, absorbing brief vocal scoops, and snapping off-scale blips to the inferred key while keeping deliberate chromatic notes). Choose **Set up Gemini** before importing for automatic lyric transcription and vocal mapping. On a narrow window, use the sliders icon.

Without Gemini, local files use the dominant pitch as a guide. Solo vocals work best. YouTube playback requires a working connection and an embeddable video. Without a mapped melody, YouTube practice supports manual lyrics and vocal coverage. If video playback fails after mapping, **Hear piano** plays the estimated melody.

Check estimated notes, tempo and lyrics against the performance. A dense mix may cause the guide to follow an instrument. When **Find timed lyrics automatically** is on, Cantabile uses embedded lyrics first and otherwise checks LRCLIB by title and artist (matching Simplified and Traditional Chinese titles/artists, preferring complete, cleanly segmented timed lyric sheets, and automatically aligning clearly shifted line-timed rips on import); use **Find lyrics** to pick a version or click **Sync to audio** to align timed lyrics to your recording's singing entrances automatically. For line-timed lyrics on local files, Cantabile also derives sub-line syllable cues and breath pauses from the recording's vocal energy (and upgrades them from the isolated vocal stem after background separation). The pencil beside **Lyrics** lets you change BPM, edit line starts, sync or shift timing, preview a phrase and correct individual pitches. Paste one line per phrase or use timestamps such as `[00:12.50]`. The Lyrics panel tracks per-line practice progress for the current key and sweeps words by word timestamps or vocal-envelope cues.

**Pitch** measures closeness to the guide, allowing a consistent octave change. **Timing** compares detected note entries. **Coverage** measures how much of the guide contained a detectable voice. A dash means there was too little evidence to score. Use a wired headset to reduce delay and speaker bleed.

## Karaoke

Select **Karaoke** from the studio header to sing the full song with centered lyrics, syllable-paced word highlights, 1-beat Jianpu-style under-beams and a `2× beat` preview badge for rapid multi-syllable phrases (e.g., two or more characters per beat), a beat-ticked phrase rail, a live dusk-ember beating rhythm histogram (expanding automatically during intros and instrumental solos with a four-beat re-entry cue), upcoming lines, optional four-beat **Count-in**, and full-screen view. Karaoke keeps the microphone off and never saves practice takes.

- **Original track** plays your uploaded 44.1 kHz stereo recording right away in your practice key while background separation finishes.
- **Backing track** & **Vocal volume (`0%–100%`)** (for uploaded recordings) run the bundled HT-Demucs model offline on this PC automatically after upload (showing **Preparing backing** progress while running, with **Remove vocals** available if replaced or stopped) to separate the backing band and extract the direct vocal stem while preserving gain-matched, non-clipping access to the original audio. Drag **Vocal volume** smoothly in real time from `0%` (pure karaoke backing) through `25%–50%` (soft guide singer) up to `100%` (full original song).
- **Piano melody** & **Add piano** synthesize the key-cleaned lead vocal melody at native 44.1 kHz (either standalone or mixed without clipping into your backing or instrumental track).
- **Add instrumental** imports a matching instrumental file (checked against your lesson duration) and transposes it to your practice key.
- Built-in studies (**Evening Light** and **Vocal Warm-up**) play their written **Piano melody** accompaniment in your practice key.
- Speed and key settings match your studio session, and generated or imported backing tracks stay saved locally for each song.

## Data and Gemini

Gemini starts off. Under Settings, enable the coach and save. The app uses an existing `GEMINI_API_KEY` or `GOOGLE_API_KEY` if available. A key entered in Settings takes precedence and is encrypted by Windows. The default model is `gemini-3.5-flash`. Set `CANTABILE_MODEL` before launch to override it.

The voice check runs locally and discards setup audio. Only confirmed measurements are saved. Removing the profile leaves saved practice history and per-song key selections intact.

Gemini lesson creation sends the reference audio or YouTube URL and any supplied lyrics to Google. Gemini coaching sends the practice take, reference, lyrics, practice key, metrics, any saved voice check measurements and recent results. API fees may apply. If coaching fails, local feedback remains available.

Imported audio, generated or uploaded backing tracks, lesson details and practice history stay in the app profile on this PC. Microphone audio stays in memory for immediate replay. Replacing a take or leaving the studio discards it. Removing an imported song clears its saved copies and history, leaving the source file intact.

## Development

Use Node.js 26 on Windows. Run `npm ci`, then `npm start`. Local vocal removal expects `models/htdemucs.onnx` (MIT, bundled into `resources/models` during packaging and excluded from Git). Run `npm test` for deterministic checks and `npm run smoke` for desktop tests with synthetic microphone input. Run `npm run package` to generate `release/win-unpacked` or `npm run installer` to also build the one-click installer. Set `CANTABILE_EXE` to the packaged executable path to test that build.

Desktop tests use isolated profiles and a simulated YouTube player. Setting `CANTABILE_LIVE_TEST=1` also sends one synthetic practice take and its synthetic profile to Gemini and may incur an API charge.
