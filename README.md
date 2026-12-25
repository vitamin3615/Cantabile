# Cantabile

A mini desktop singing coach and karaoke studio built out of personal interest in learning how to sing—started after discovering how joyful and stress-releasing singing can be.

> **Note:** This project is still actively being developed and may contain bugs or rough edges. Feedback and issue reports are welcome!

## How It Was Built

Cantabile was developed iteratively through real singing practice in collaboration with **Gemini** and **Codex (GPT-6.3-Astra)**:

- **Human-in-the-loop singing tests**: Every feature and fix started from actually singing real songs in the app—catching issues like unnatural vocal pitch-shifting, bass guitar leaking into the melody guide, lyric highlight speed drifting from musical rhythm, or needing a blended guide singer in Karaoke.
- **Codex (Astra 6.3)** helped architect the desktop Electron/React foundation, debug real-time audio/playback pipelines, and run deep DSP and concurrency audits.
- **Gemini** (via Antigravity) drove iterative UX and DSP upgrades—direct HT-Demucs vocal separation, key-cleaned 44.1 kHz piano guides, rhythmic DP lyric alignment, visual rhythm cues, real multi-genre benchmarking, and a Gold-Standard test suite—and also powers the app's optional AI coach.

## Major Functionalities

- **Voice Check & Octave-Aware Key Fitting**: Locally measures your comfortable range (`low`, `center`, `high`) and fits songs by placing the melody in your octave first (`±12/24 st`) while capping track pitch-shifting to `±6 st` in `44.1 kHz` stereo so original vocals stay natural.
- **Interactive Singing Studio**: Pitch-vs-time guide canvas (`Guide melody` vs. `Your voice — keep your line on the bars`) with octave-aligned live trace, soft mint-gold in-tune bar glow, word labels beneath timed bars in every mode, no bars where nobody sings (solos and intros), retained post-take trace in Take review, starting-pitch piano cue with pitch-neutral woodblock count-in, phrase/section/full-song modes, `0.5×–1.25×` speed control with speed-invariant timing scores, **Vocals only** isolation for uploaded songs, **Compare piano and voice** for missed notes, per-line progress tracking, and adaptive **Auto mode** coaching.
- **Automatic Background Vocal Separation & Live Vocal Mixer**: Uploaded audio (`MP3`, `FLAC`, `WAV`, `M4A`/`ALAC`, `OGG`, `Opus`, `WMA`, `AIFF`, `APE`, `WavPack`, `DSF`, or the sound of `MP4`, `MKV` and other videos; not copy-protected files) automatically runs bundled offline **HT-Demucs** (`models/htdemucs.onnx`) in the background (pausing during mic takes and never interrupting playback). Drag **Vocal volume (`0%–100%`)** in real time from pure karaoke backing (`0%`) through soft guide singer (`25%–50%`) to full original (`100%`).
- **Real Sampled Grand Piano & Sheet Music Support (`.eop`, `.mid`, `.pdf`)**: Bundled `44.1 kHz` stereo **Salamander Grand Piano V3** multisamples (CC-BY 3.0) power built-in studies (**Vocal Warm-up**, **Evening Light**), voice-check cues, **Compare piano and voice**, Practice Key **Hear top note**, and imported sheet music. Import Everyone Piano (`.eop`) or MIDI (`.mid`) files offline—or printed Jianpu/staff `.pdf` scores via Gemini—either directly in **Add song** as two-hand piano lessons (right-hand melody + left-hand chords with automatic lyric placement onto abridged arrangements) or attached to an uploaded song, as an optional file in **Add song** or later via **Use / Change sheet music**, to align exact sheet-music guide bars to the singer's vocal stem and unlock Studio **Piano** and Karaoke **Piano melody / Add piano**. Two-hand playback uses a second set of recordings from the same piano: five loudness layers in stereo, with pedal changes that follow the bass, the beat stress written in the score, and a small room echo. Verses and choruses the recording repeats reuse the same written notes, and a score for a different song is refused.
- **Smart Lyric Sync & Rhythm Visualizations**: Uses your own `.lrc` or `.txt` file (optional), reads embedded tags or auto-matches **LRCLIB** (with Simplified/Traditional Chinese folding, word-sync support, and `Sync to audio` offset alignment), and checks catalog and file times against the separated vocals. **Fix timing** corrects the rest by ear: click a line when you hear it start, and the lines after it follow. Aligns line-timed lyrics to actual vocal rhythm across CJK and Latin languages, paired with a live beating rhythm histogram, beat-ticked phrase rail, and non-overlapping 1-beat Jianpu under-beams (`2× beat`) for rapid phrases. Syllables sharing a beat share a color and underline, and an arc marks one syllable carried across several notes.
- **Immersive Karaoke Mode**: Distraction-free full-screen view with 4-beat count-in, instant switching across Original / Backing / Instrumental tracks (plus two-hand **Piano melody** and melody-only **Add piano** on built-in studies and sheet-music-backed songs), and YouTube URL support. Keeps the microphone off and never saves practice takes.

## Install & Quick Start (Windows x64)

1. Download and run [Cantabile Setup (Windows x64 Pre-release)](https://github.com/vitamin3615/Cantabile/releases/tag/v1.2.0) (`Cantabile-Setup-1.2.0-x64.exe`) once (adds **Cantabile Singing Coach** to Desktop and Start menu; unsigned build, so Windows SmartScreen may prompt).
2. Complete **Start voice check** (recommended with wired headphones) or skip it and start with the built-in **Vocal Warm-up** or **Evening Light** study.
3. Click **Add song** to import a local audio/video file or public YouTube URL. Choose **Set up Gemini** in Settings if you want optional cloud lyric transcription and AI coaching.

Uninstall via **Settings → Apps → Installed apps** (saved songs and voice profile remain on disk).

## Privacy & Optional Gemini Coach

- **Offline by default**: Voice check, pitch tracking, key shifting, HT-Demucs vocal separation, and local coaching all run on your PC. Imported media and practice history stay local; mic takes remain in memory only.
- **Opt-in Gemini**: Disabled until enabled in Settings. Uses `GEMINI_API_KEY` / `GOOGLE_API_KEY` or a Windows-encrypted key entered in Settings (default model `gemini-3.5-flash`; override with `CANTABILE_MODEL`).

## Development

Requires **Node.js 26** on Windows, `models/htdemucs.onnx` (MIT) and `bin/ffmpeg.exe` (LGPL). Both are bundled during packaging and excluded from Git.

```powershell
npm ci
node scripts/get-ffmpeg.mjs   # Download bin/ffmpeg.exe once
npm start            # Launch desktop app
npm test             # Run 126 unit & Gold-Standard DSP/sync/score tests
npm run smoke        # Run 8 Electron desktop E2E suites
npm run installer    # Build release/win-unpacked and Windows NSIS installer
```

Set `CANTABILE_EXE` to test a packaged executable, or `CANTABILE_LIVE_TEST=1` to include a live Gemini API smoke check.
