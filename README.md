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

**Fit songs to my voice** chooses a key up to 12 semitones (st) higher or lower. It prioritizes time inside your checked range. A melody wider than that range may still have difficult notes. Rest on those notes if needed.

Open **My key** or **Key** beside the practice modes. **Hear track** previews a shifted file. **Preview melody** plays the guide on piano. Choose **Original key**, set a manual key, or use **Follow my voice**. Press **Apply key**. Pinned keys survive a new voice check.

Local recordings change pitch without changing tempo, lyric timing or the source file. Large shifts can change the sound. YouTube video stays in its original key. A shifted YouTube lesson uses a piano rendering of the mapped melody. A link without mapped notes needs a melody before it can be transposed.

## Your first lesson

1. Try **Vocal Warm-up** in Library or start with **Evening Light**, an original piano study. Automatic fitting starts the warm-up on your easy note and adjusts its intervals. Uploaded songs keep their intervals.
2. Choose a lyric line. Select **Listen**, then **Sing**. Enter after four clicks. The lavender bars show target pitches. The coral line follows your voice.
3. Turn on **Guide** for piano notes while you sing. Select the **BPM** button for a metronome. Speed changes preserve reference pitch.
4. Review your take. When a missed pitch is clear, **Compare piano and voice** plays the target followed by the matching part of your take. A semitone equals 100 cents.
5. Try the suggested exercise. **Auto mode** chooses the next line, a section of up to three lines, or a full performance. Turn it off to stay on the current passage. **Progress** shows takes in every key. The coach compares attempts in the current key.

## Your songs

Use **Add song** for MP3, MP4 with a supported audio track, M4A, WAV or a public YouTube URL. MP4 imports use the audio track. Choose **Set up Gemini** before importing for automatic lyric transcription and vocal mapping. On a narrow window, use the sliders icon.

Without Gemini, local files use the dominant pitch as a guide. Solo vocals work best. YouTube playback requires a working connection and an embeddable video. Without a mapped melody, YouTube practice supports manual lyrics and vocal coverage. If video playback fails after mapping, **Hear piano** plays the estimated melody.

Check estimated notes, tempo and lyrics against the performance. A dense mix may cause the guide to follow an instrument. When **Find timed lyrics automatically** is on, Cantabile uses embedded lyrics first and otherwise checks LRCLIB by title and artist; use **Find lyrics** to pick or offset a version at any time. The pencil beside **Lyrics** lets you change BPM, edit line starts, preview a phrase and correct individual pitches. Paste one line per phrase or use timestamps such as `[00:12.50]`. The Lyrics panel tracks per-line practice progress for the current key and sweeps word timing as you sing.

**Pitch** measures closeness to the guide, allowing a consistent octave change. **Timing** compares detected note entries. **Coverage** measures how much of the guide contained a detectable voice. A dash means there was too little evidence to score. Use a wired headset to reduce delay and speaker bleed.

## Karaoke

Select **Karaoke** from the studio header to sing the full song with centered lyrics, word highlights, upcoming lines, optional four-beat **Count-in**, and full-screen view. Karaoke keeps the microphone off and never saves practice takes.

- **Piano melody** plays the mapped melody in your current practice key without the original singer.
- **Remove vocals** (for uploaded recordings) runs the bundled HT-Demucs model offline on this PC to keep the backing band and suppress vocals; light traces of the singer may remain on dense mixes.
- **Add instrumental** imports a matching instrumental file (checked against your lesson duration), transposes it to your practice key, and optionally blends in the **Add piano** guide.
- Speed and key settings match your studio session, and generated or imported backing tracks stay saved locally for each song.

## Data and Gemini

Gemini starts off. Under Settings, enable the coach and save. The app uses an existing `GEMINI_API_KEY` or `GOOGLE_API_KEY` if available. A key entered in Settings takes precedence and is encrypted by Windows. The default model is `gemini-3.5-flash`. Set `CANTABILE_MODEL` before launch to override it.

The voice check runs locally and discards setup audio. Only confirmed measurements are saved. Removing the profile leaves saved practice history and per-song key selections intact.

Gemini lesson creation sends the reference audio or YouTube URL and any supplied lyrics to Google. Gemini coaching sends the practice take, reference, lyrics, practice key, metrics, any saved voice check measurements and recent results. API fees may apply. If coaching fails, local feedback remains available.

Imported audio, generated or uploaded backing tracks, lesson details and practice history stay in the app profile on this PC. Microphone audio stays in memory for immediate replay. Replacing a take or leaving the studio discards it. Removing an imported song clears its saved copies and history, leaving the source file intact.

## Development

Use Node.js 26 on Windows. Run `npm ci`, then `npm start`. Local vocal removal expects `models/htdemucs.onnx` (MIT, bundled into `resources/models` during packaging and excluded from Git). Run `npm test` for deterministic checks and `npm run smoke` for desktop tests with synthetic microphone input. Run `npm run package` to generate `release/win-unpacked` or `npm run installer` to also build the one-click installer. Set `CANTABILE_EXE` to the packaged executable path to test that build.

Desktop tests use isolated profiles and a simulated YouTube player. Setting `CANTABILE_LIVE_TEST=1` also sends one synthetic practice take and its synthetic profile to Gemini and may incur an API charge.
