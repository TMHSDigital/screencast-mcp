# Changelog

All notable changes to Screencast MCP will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/), and this
project adheres to [Semantic Versioning](https://semver.org/).

## Unreleased

### Fixed

- `trim`, `speed`, `cut_idle` and `cut_by_transcript` carry the recording's event log, app log, perf samples and markers onto the output's clock, as the same edit in `pipeline` does, so `read_events`, `zoom { follow }`, `step_guide` and `bug_report` keep working on the result (#577, in part).

### Changed

- On-screen secret redaction runs one scan everywhere: `pipeline { redact { secrets } }`, `bug_report` and `record --redact-secrets` read 60 frames by default (was 30, 30 and 120), cover each matching line (the pipeline covered only the matched words), and the CLI now redacts through the pipeline step, so it also reads scene changes. The pipeline result reports `secretsFound` (#576).
- Generated file names mark their UTC time with a `Z` (`20261212-013000Z-042`, was `20261212-013000-042`), so they no longer read as local time. Scripts that parse the old pattern need the `Z` (#607, #643).

## [0.72.0] - 2026-12-13

### Upgrade notes

- Saved `.edit.json` specs, `.timeline.json` specs and saved recipes are refused when they hold a field this version does not know, naming it, instead of rendering without it. Recipes may carry `version: 1`.
- `extract_audio`, `export_gif` and `convert` refuse an `output` whose extension does not fit the format (for example `format: "wav"` into `a.mp3`); `export_gif` without `format` writes WebP for a `.webp` name.
- `duration` on `assemble_highlights` and `xfade_transition`, and `transition` (seconds) on pipeline overlay layers, are deprecated in favour of `transitionSec`; the old names still work and return a warning.
- Edits of odd-sized videos drop the last pixel column or row to reach the even size H.264 needs.
- On Windows builds older than 19041 (Windows 10 2004), `window:` targets use gdigrab instead of Windows Graphics Capture.
- The npm package ships `npm-shrinkwrap.json`, so it installs the dependency tree CI tested.

### Fixed

- `doctor`'s declared output schema now lists every field it returns (`whisper`, `tts`, `stabilizer`, `gpu`, `exportEncoders`), so MCP clients see them, and setup's checklist is typed from that schema instead of a hand-written copy that could drift from it silently (#600).
- `setup` now states explicitly in its interactive confirmation prompt and `--yes` help text that installing FFmpeg 8 via winget accepts winget's source and package agreements (#592).
- `trim` with only `end`, `duration` or `endMarker` now cuts from the start of the video, as `export_gif` does, instead of failing with "trim needs start or startMarker" (#641).
- `extract_audio`, `export_gif` and `convert` refuse an `output` whose extension does not fit the chosen format (for example `format: "wav"` into `a.mp3`, or a stream copy of Opus audio into `.m4a`) with a clear message, instead of failing inside ffmpeg or writing a broken file. `export_gif` without `format` now writes WebP when the output ends in `.webp` (#640).
- `sample_frames` and `contact_sheet` in `mode: "scenes"` return the frame where the screen changed, not the one after it; a change on the last frame is no longer reported as past the end (#608).
- `contact_sheet` tiles and sparse `sample_frames` stay inside the video when the audio runs longer, the last tile lands on the last frame, and a frame that could not be read is named in a warning or `skippedTimestamps` instead of leaving a blank tile or vanishing (#609).
- `index_recording` reads the last screen when the final scene change is on the last frame, and notes keyframes it could not read (#610).
- `backdrop` (and the pipeline backdrop step) works on videos with a rotation flag, such as phone clips, instead of failing with an odd-height encoder error (#613).
- `concat` re-encodes clips that differ in rotation or sample aspect ratio instead of stream-copying them into a file that plays sideways or squeezed (#614).
- Edits of odd-sized videos (an imported 321x241 clip, say) no longer fail with "Could not open encoder": `compress`, `speed`, `trim`, `redact_region`, `callout`, `overlay` and the other tools that write H.264 drop the last pixel column or row to reach the even size the encoder needs (#615).
- A `pipeline` reverse after a freeze or after another reverse keeps the audio as long as the video, instead of ending about 1.9 s early (#618).
- A whole-clip `speed` change (the tool and the pipeline step) no longer leaves two extra frames that ran the video past its audio and the reported duration (#626).
- `screencast-mcp record` and the Action clear `evidence.json`, `evidence.gif`, `contact-sheet.png` and `bug-report/` left in the output folder by an earlier run, so a run that fails before the command starts is reported as missing evidence instead of with the old run's (#617).
- A `timeline` clip with `steps` no longer gains a marker from before its in-point; it keeps the same markers as the clip without steps (#623).
- Pipeline word-by-word captions from a subtitles file keep whisper's punctuation (`demo.`, `Next,`), as the `burn_subtitles` tool does (#624).
- A `fade` dip closer to the start than half its duration darkens the picture and lowers the sound at the same moment, `at` (#625).
- `save_replay` and `stop_recording` called together no longer lose the clip or leave the buffer on disk: the stop waits for a save already running, then discards the buffer, and a save asked for after the stop began is refused with a pointer to `stop_recording { saveReplay: true }` (#632).
- A resumed recording that ends on its own (its cap, a closed window) is no longer left "still being joined" forever when the client closes during the join: shutdown waits up to 60 s for the join, and the next start marks a join that never finished as abandoned, naming the parts (#636).
- A marker added "now" (with `add_marker` or the M hotkey) while a stop or pause is still finishing lands where the capture was told to stop, instead of past the end of the recording where chapters dropped it (#634).
- `find_text`, text waits and redaction by query find Chinese and Japanese text: OCR words in those scripts are joined without a space, so `保存` matches a label the engine read as `保` `存` (#567).
- The default secret pattern masks password labels in other common languages (`Passwort:`, `mot de passe :`, `Contraseña:`, `Пароль:`, `パスワード：`, `密码:` and more), and the default error pattern finds error lines such as `Fehler`, `Erreur`, `エラー` and `错误` (#566).
- `doctor` reports `SCREENCAST_OCR_LANGUAGE` as the OCR language when it is set, and names it as a problem when it is not a language tag or not an installed OCR language, instead of passing while every OCR call would fail (#587).
- Retention (`SCREENCAST_RETENTION_DAYS`, `SCREENCAST_EDITS_RETENTION_DAYS`) logs the old files it could not delete, and `delete_recording` by age names an output folder it could not read, instead of leaving them silently (#593).
- On Windows on ARM, `setup` points at BtbN's native FFmpeg 8 build instead of installing winget's x64 one, and the Action's `install-ffmpeg` downloads the same SHA-256-pinned BtbN arm64 build CI uses; the Action is now also run on `windows-11-arm` (#596).
- A hung `tasklist`, `taskkill` or `ffmpeg -version` can no longer freeze the server: those synchronous checks now time out after 10 s (a timed-out check never leads to a kill), and boot reaping decides which orphaned pids are its own recorders off the event loop, in parallel (#603).
- Text matching (`find_text`, text waits, `search_recording`) folds accents and the Turkish dotted capital I, so `iptal` finds `İptal`; shortened marker labels, chapter titles, step-guide labels, log lines and index snippets no longer cut an emoji in half (#607, in part).
- `screencast-mcp record` and the Action print the server's warnings and errors on stderr (a capture that crashed, dropped frames; every message with the new `SCREENCAST_CLI_VERBOSE=1`), `stop_recording` on a session that already ended in a failure returns its `error`, and the early-end warning in `evidence.json` names that cause instead of only "crashed" (#570).
- A trigger whose check keeps failing (no OCR language, a target that no longer resolves) is no longer mistaken for "never happened": an armed start gives up as `failed` with the error after three failing checks in a row, and `stopWhen`/`saveWhen` keep trying but record `watchError` on the session and log a warning (#571).
- Settings are read and checked consistently: `SCREENCAST_DEBUG_JOBS` accepts `1/true/yes/on` like the other switches, every setting the server cannot use is reported on stderr at startup (not only by `doctor` or on first use), the Windows font folder is found the same way as Windows programs, and the Claude Desktop bundle accepts 0 days of retention as "keep everything" (#588).
- The Action falls back to the `@latest` CLI only when its own version is not on npm; a network or registry error is retried and then fails with a clear message, instead of silently running a different CLI (#606, in part).
- Shortcuts with punctuation keys are named by the keyboard layout in use, so on a German layout `Ctrl+Ü` is no longer logged as `Ctrl+;` (`keys: "shortcuts"`, read_events, keystroke_overlay, bug reports) (#607, in part).

### Changed

- `read_events` keeps the parsed event log of a finished recording while the file is unchanged, so paging through a long log no longer re-reads and re-parses all of it on every call; converting a running log skips a second pass when it has no element lines (#594).
- The stated minimum is now Windows 11 or Windows 10 version 2004 (build 19041). On an older build, `window:` targets use gdigrab instead of Windows Graphics Capture (rather than failing in ffmpeg), and `doctor` reports `server.windowsBuild` and names the older build as a problem. CI now also tests Windows on ARM with Node 24 (#597).
- The npm package now ships `npm-shrinkwrap.json`, made from the lockfile when it is packed, so `npx @tmhs/screencast-mcp` installs the same runtime dependency tree CI tested and audited instead of resolving a fresh one (#606).
- Transition lengths are named `transitionSec` everywhere: on `assemble_highlights`, `xfade_transition` and pipeline overlay layers (where `transition` stays the effect name, as on `timeline` clips) (#583).
- Saved `.edit.json` specs, `.timeline.json` specs and saved recipes refuse fields this server does not know (from a newer screencast-mcp, or misspelled), naming each one, instead of dropping them and rendering differently. Recipe files may carry a `version` (1 today), and a newer one is refused (#556).

### Added

- `compose { alignClock: true }` takes paused recordings: a paused input holds its last frame (with silence) through each pause so it keeps time with the others, and the result lists the filled pauses as `filledPauses` (#591).
- `screen_diff` compares two moments of a video: `aAt` and `bAt` take seconds or a marker label, and `b` defaults to `a`, so `screen_diff { a: "rec.mp4", aAt: 3.2, bAt: "Saved" }` diffs before and after a click inside one recording (#561).
- `setup` configures Windsurf (`%USERPROFILE%\.codeium\windsurf\mcp_config.json`) and Gemini CLI (`%USERPROFILE%\.gemini\settings.json`) as well, detected by their folders or chosen with `--clients windsurf,gemini-cli`, keeping what each file already holds; the connect page has a section for each (#589).
- `sample_frames`, `contact_sheet` and `read_events` take `marker` (with optional `before`/`after`, default 20 s and 10 s as in `bug_report`) to look around a marker instead of computing seconds, on a running recording too; `find_text` takes `marker` to read the frame at one (#590).
- `get_session { outputs: true }` lists what was made from the recording (edits, GIFs, reports, and what was made from those), newest first, each with the tool, when, and its `.edit.json` when it has one, so a saved edit can be found again and re-rendered with `pipeline { fromEdit }` (#565).
- The pipeline's `redact { secrets }` also reads every scene change, not only 30 evenly spaced frames, says how densely it read (`every 4s plus 3 scene change(s)`), and with `verify: true` OCRs the finished output between the scan's samples and returns `residual` (masked) with a warning when a secret is still readable (#564).
- A replay buffer can carry app logs and perf samples: `start_recording { replayBufferSec, logs, perf }` (and `record --replay` with `--log`/`--perf`) is no longer refused, and `save_replay` and `stop_recording { saveReplay: true }` write `<clip>.logs.jsonl` and `<clip>.perf.jsonl` for the clip's window, timed from its start. Perf samples are kept only for the buffer's length (#563).
- `pipeline { exports: [...] }` makes more deliverables from the same render: each `export_gif` or `export_preset` item (with its own `output`) runs from the finished mp4, or from the master of an `export_gif` tail, and the result lists them as `outputs`, so one call gives the polished mp4 and its GIF without editing twice (#562).

### Deprecated

- `duration` on `assemble_highlights` and `xfade_transition`, and `transition` (seconds) on pipeline overlay layers: use `transitionSec`. The old names still work, the tools add a warning when they are used, and they will be removed in a later minor release (#583).

## [0.71.2] - 2026-12-13

### Upgrade notes

- `delete_recording` now also deletes what tools made from the recording under `SCREENCAST_HOME` (edits, transcripts, translations, and the files `bug_report` and `step_guide` wrote), and names them in its confirmation. Pass `includeDerived: false` to keep them. Bulk clean-up by age leaves them alone.
- An edit no longer replaces a file that appeared at its output while it ran unless the call passed `overwrite: true`; the finished edit is kept as its `.partial` file and the error says where.
- `xfade_transition` renders at the first clip's size and frame rate by default, not 1920x1080 at 30 fps; pass `width`, `height` and `fps` for a fixed size.

### Fixed

- An edit no longer replaces a file that appeared at its output while it ran unless the call passed `overwrite: true` (checked again when the edit finishes); the finished edit is kept as its partial file and the error says where.
- A `start_recording` call still waiting (on consent or checks) when the server begins to shut down no longer starts its capture afterwards.
- A bulk `delete_recording` removes exactly the folder files its question counted, each only if unchanged; a file written or aged while the user was being asked stays and is listed under `skipped`.
- When a client changes its roots twice quickly, the server keeps the newest list: a slower reply to the earlier `roots/list` request no longer replaces it.
- Stopping or pausing a recorder that does not quit in time ends the process this server started, by its own handle, rather than the process id stored in the session registry.
- `start_recording { stopWhen }` no longer captures and reads the screen while the recording is paused, so text that shows only during a pause does not stop it.
- `bug_report` writes the Environment table (the recorded target and window title) as plain text, and report and guide text no longer turns bare web addresses or e-mail addresses into links.
- `step_guide` captions a click on a word of a long line as `[REDACTED]` when the whole line masks that word, as its screenshot does; it judged the lone word, which lost the label that marks it.
- `screencast-mcp record --discard-on-success` removes the recording's log, event and perf sidecars along with the recording when the command passes.
- `export_gif` names its size-budget attempts with a random tag (`<name>.try.<tag>.<n>.gif`), so files next to the output named `<name>.try0.gif` and so on are no longer replaced or removed.
- `delete_recording` removes only the files `bug_report` or `step_guide` wrote in their folder, and the folder only once it is empty; an output name reused by a later call, or a file changed since, stays with its newer owner.
- A cancelled `save_replay` (or an auto-save stopped by the end of its recording) no longer leaves a truncated, unplayable mp4 at its output that blocks a retry: the clip is cut to a partial file and moved into place only when complete (#633).
- A server shutdown no longer deletes an edit that had finished and was only waiting to be moved onto an output another program held open: it is kept as its `.partial` file, as the error says (#635).
- A server shutdown while `pause_recording` was measuring the paused part now waits for the pause and stops the recording; before, that recording was skipped and left paused, never joined (#631).
- Edits retention no longer deletes an output that an edit rewrote while the clean-up was checking it: the file is checked again just before it is removed (#630).
- A delete no longer drops lines another server instance adds to the derived-file log at the same moment: appends and rewrites of `derived.jsonl` share a lock (#627).
- Two server instances (or the CLI `mark` command and a client) adding markers to the same recording at once keep both: a marker is now added to the registry's current list under its lock, instead of a list read before (#628).
- A recording deleted by one server instance is no longer written back to the registry by another instance's late update to it (#629).
- The event log keeps a typing burst that starts in the first half-second of a recording or just before a resume: the helper stamps bursts on a 0.5 s grid, so such a burst was stamped before the video and dropped. It now starts at 0 (or at the resume) with the part that was typed in the video (#611).
- A missed-input gap whose input came back while the recording was paused now ends where that stretch of video ended, instead of running to the end of the recording (#612).
- `xfade_transition` renders at the first video's size and frame rate (rounded to even sizes) instead of always 1920x1080 at 30 fps, and takes `width`, `height` and `fps` like `assemble_highlights` (#616).
- A paused or resumed recording that the server reaps at its next start (the earlier server exited before joining its parts) now answers `stop_recording` with its length and a preview, instead of "segments are still being joined" on every call; its error still says the parts were not joined (#620).
- A bulk `delete_recording` with `keepLast` keeps that many recordings that still have their file: a failed or hand-deleted session no longer takes one of the places (#621).
- `screencast-mcp call <tool> @file.json` with a missing or unreadable file is a usage error (exit 2) naming the file, instead of "Fatal error" and exit 1 (#622).

### Changed

- `delete_recording` also deletes what tools made from the recording under `SCREENCAST_HOME`: edits, transcripts written to `edits/`, their translations, and bug report and step guide folders, and what was made from those in turn. Each tool call that reads a file and writes one is noted in `SCREENCAST_HOME/derived.jsonl`; the confirmation names what will go, and `includeDerived: false` keeps them. Bulk clean-up by age leaves them alone (#574).
- Looking at a running recording (`contact_sheet` or `sample_frames` with a running `sessionId`) copies only what the look needs: the file's header and the fragments from the start of the window on, read range by range, instead of the whole recording. A look at the last 30 s of an hour-long recording copies about 30 s of video. Reported times stay on the recording's clock; a poster, a thumbnail and explicit timestamps still copy the whole file (#572).

### Security

- Security hardening.

## [0.71.1] - 2026-12-12

### Upgrade notes

- `SCREENCAST_CONFIRM_CAPTURE` now reads any value other than `auto` or an off word (`0`, `false`, `no`, `off`, `never`) as `always`: every capture asks first, and a client that cannot ask captures nothing. A misspelled value used to mean `auto`. The server warns about such a value on stderr at startup.
- `bug_report` leaves the recording's sound out of its clip unless `keepAudio: true`.
- `record --secret-pattern` (Action input `secret-pattern`) now covers the default secrets as well as the given pattern, everywhere record scans or masks.
- `record` on/off options given a value (`--discard-on-success=false`) now honour it, and refuse values other than true/false, 1/0, yes/no, on/off.

### Added

- A pipeline `overlay` layer with `avoid: true` gets out of the way of clicks: with the recording's event log (or the step's `events`), a webcam bubble moves to a free corner 0.2 s before a logged click lands under it and goes back after 2 s with no click there, so it never covers the button being clicked and does not bounce during a burst of clicks (#435). Clicks are followed through earlier trims, cuts and speed changes; the layer takes no x, y or width keyframes of its own, and must come before a zoom, reframe, backdrop, transform or stabilize.

### Fixed

- Looking at a running recording (`contact_sheet` or `sample_frames` with a running `sessionId`) copies its file without blocking the server, so other calls keep answering while a long recording is copied (#572).
- An unexpected error in a tool (a bug, not a refusal) is written to the server log (stderr) with its stack and the tool's name, and sent as an MCP log message, instead of reaching the client as a bare message with nothing kept (#569).
- When screencast-mcp itself fails in the Action (a usage error, a crash) and writes no evidence.json, the Action says so instead of reporting "the recorded command failed", and the new `recorder-failed` output is `true`. `exit-code` is documented as the CLI's code, which is the command's when it ran (#582).
- `record` (and the Action) keeps the command's exit code and writes `evidence.json` when deleting the recording fails (a scanner holding the fresh mp4 under `--discard-on-success`, or after a failed secret scan): it retries, then warns instead of exiting 1 with no evidence (#578).
- With `SCREENCAST_EDITS_RETENTION_DAYS`, an edit that is kept because it is still worked on keeps all its files: its `.edit.json`, event, log and perf files and its `.srt` were deleted by their own age, so `fromEdit` and click-driven steps stopped working on it. `delete_recording` bulk clean-up of edits follows the same rule (#579).
- `bug_report` leaves the recording's sound out of its clip by default, since sound is not scanned or redacted; `keepAudio: true` keeps it, and report.md says which (#575).
- Saved recipes, `.edit.json` and `.timeline.json` specs, and `screencast-mcp call ... @file` arguments saved with a UTF-8 byte order mark (as Windows PowerShell 5.1 writes them) are read instead of refused as invalid JSON (#595).
- `record` on/off options given a value now honour it: `--discard-on-success=false` used to turn the option on and delete the recording. `true`/`false` (and `1`/`0`, `yes`/`no`, `on`/`off`) are accepted; other values are refused (#584).
- A very large `SCREENCAST_JOB_TIMEOUT_MS` or `SCREENCAST_PS_TIMEOUT_MS` (meant as "no limit"), or editing a source longer than about six days, no longer kills every job at once: Node fires a timer past 2^31 ms after 1 ms, so the timeouts are capped there (#602).
- A finished edit or a pause/resume join whose output is held open (a player, the indexer) no longer freezes the server while it waits up to 10 s to move onto it: other calls, progress and cancellation keep working (#580).
- `setup --install` finds winget again. 0.71.0 looks programs up by full path, and winget (an App Execution Alias in WindowsApps) could not be opened by that check, so setup said winget was missing (#573).
- `screencast-mcp call`, `record` (and so the Action) and `review` no longer give up on a tool call after 60 s: an edit of a long recording, `--redact-secrets`, `--bug-report` and `--ocr-errors` used to fail with "Request timed out" and throw the work away. Calls now wait up to 6 hours, and the wait restarts while a job reports progress (#555).
- A pipeline with a `redact { secrets: true }` that finds nothing, before a `zoom` that follows or rings clicks (or an overlay layer with `avoid`), no longer fails with "Internal: missing clicks" after the scan; the clicks stay with their step when the empty redact is dropped (#554).
- A title card or `backdrop` with a gradient now draws the same gradient every time, top to bottom (or corner to corner). Its end point sat one pixel past the edge, so ffmpeg picked a random one on each render, and now and then drew the card in the first colour only (#553).

### Security

- Security hardening.

## [0.71.0] - 2026-12-12

### Upgrade notes

- `audio.device` must now name a loopback device, such as Stereo Mix or a virtual cable; a microphone name is refused (microphone capture is not supported). The CLI's `--audio` picks a loopback device as before. If your loopback driver has a name the server does not recognise, list it in the new `SCREENCAST_LOOPBACK_DEVICES` setting.
- The GitHub Action now passes its record options with the new `record --args-env` option. A workflow that pins the Action's `package:` input to a CLI older than 0.71.0 must update that pin.
- With `--redact-secrets`, the kept `recording.mp4` is now the redacted copy (solid boxes instead of blur). If the scan fails, the recording is left out and no GIF or contact sheet is made.
- Compiled PowerShell helpers are now cached in `%LOCALAPPDATA%\screencast-mcp\shim-cache`. The old `cache` folder under `SCREENCAST_HOME` is no longer used and can be deleted.

### Added

- `SCREENCAST_LOOPBACK_DEVICES` (also in the Claude Desktop bundle settings and the MCP Registry listing): extra device names to accept as system audio.
- `screencast-mcp record --args-env <NAME>` reads further record options from an environment variable holding a JSON array of strings.

### Changed

- `transcribe` writes only `.srt` files.
- `read_events` reads a `.jsonl` file only when it is a recording's `<name>.events.jsonl`, and returns only the known event fields.
- Playlist and stream-list files (`.m3u8`, `.m3u`, `.hls`, `.mpd`, `.sdp`, `.ffconcat`) are refused as inputs.
- Saved edit and timeline specs are checked with the same rules as the matching tool call, and an error names the field.
- An armed `start_recording` (`when`) names everything it will capture in its consent question: screen, system audio device, webcam and event log.
- Files written next to an output (subtitles, markers, preview sheets, a recording's webcam file and parts folder) and `bug_report` and `step_guide` files follow the output's `overwrite` setting.
- With `--redact-secrets`, the command line in `evidence.json` and the strings in the log and event files are masked too.
- Helper programs (PowerShell, `tasklist`, `taskkill`, `where`, `explorer`, `rundll32`) are started by their full system path, and ffmpeg is found only on `PATH` or at `FFMPEG_PATH` / `FFPROBE_PATH`, never in the current folder.
- The Action edits only its own PR comment.
- Bug report steps quote on-screen names as plain text.
- Retention cleanup no longer follows links.

### Fixed

- Re-timing long `.ass` subtitle lines and reading fonts with very large tables no longer takes excessive time.

### Security

- Security hardening.

## [0.70.0] - 2026-12-11

### Added

- `contact_sheet` and `sample_frames` take a `sessionId`, and with it, like `read_events`, can look at a recording while it is still running (#527). An agent supervising a long run can check the last minute without stopping the recording, which used to end the evidence. A running session's file (fragmented MP4) is copied to a temporary folder and read from there, so the recorder is not disturbed. A look covers its last 30 s unless `start`/`end` say otherwise, and the result carries `live` with the seconds recorded so far. `read_events` converts the events logged so far, as `stop_recording` will. After a pause, only the part since the last resume is in the running file; replay-buffer sessions are refused with a pointer to `save_replay`. Editing tools still refuse running sessions.
- `pipeline` has a `narrate` step: offline Windows voiceover lines (`t` or `marker`, `voice`, `rate`, `duck`) whose times are the source's, carried through the earlier trims, cuts, `cut_idle` and speed changes like markers, in the same single encode (#524). Narrating before a cut no longer chops lines, and narrating after one no longer needs times worked out by hand. `fit: "freeze"` holds the frame where a line would run into the next one or past the end, so the video waits for it; the default only warns, as the `narrate` tool does. Timing steps after it are refused, since they would cut or stretch the voice. A dry run plans with estimated line lengths and speaks nothing.
- `compose` inputs can name a stopped session (`sessionId`) instead of a path, and `alignClock: true` lines recordings made at the same time up by when each one started, from the first-frame time each session stored (#525). Before, two recordings started by separate `start_recording` calls came out a second or more apart unless both carried the same marker. The input that started last begins at 0 and the result lists each input's `skipSec`. A file given by path is matched to the session that recorded it; a file no session recorded, or a recording that was paused (its clock has gaps), is refused with a pointer to `alignMarker`.
- `wait_for_change` mode `window` waits until a `window:` target opens, or with `gone: true` closes, instead of polling `list_targets` or guessing a sleep after launching an app or opening a dialog (#526). It returns the matched title and a ready `window:hwnd=` target (`windowTarget`). It only lists windows and captures nothing, so it does not ask for consent; a minimized window counts as open.
- `screencast-mcp record --mark <regex|preset>` (Action input `mark`) turns the command's output lines that match, or a `vitest`, `jest`, `playwright` or `mocha` preset for failing tests, into live markers on the recording, listed in `evidence.json` as `marks` (#523). When the command fails, the GIF, the OCR'd errors and the `--bug-report` clip cover the first match (`focus`) instead of the last `--last` seconds, so an early failure in a long suite is what the evidence shows. The output is still echoed, through a pipe with `FORCE_COLOR=1`; without `--mark` the command keeps the terminal as before.
- The capture consent prompt for a screenshot, live `find_text` or `wait_for_change` can allow the same window or screen area for 5 minutes or for the rest of the session, so the screenshot, `wait_for_change`, `find_text` verify loop no longer asks for the same window every few seconds (#522). Grants are keyed on the window handle or the screen rectangle, not on the model's query, live only in memory, and `doctor` lists them under `consent`. Recordings still ask every time, and `SCREENCAST_CONFIRM_CAPTURE=1` still asks every time with no grants.

### Fixed

- `record --mark` warns once when the server refuses its markers, instead of once per matching line (#547).
- `compose` with `alignClock` refuses recordings that do not overlap in time, naming the input that ended before the last one started, instead of composing an input with nothing left to show (#546).
- The event log keeps track of the app in front across a pause and at the start of a saved replay (#551). A switch made while paused now shows at the resume, and a `save_replay` clip's log starts with the app that was in front at its first frame, so `step_guide` and `bug_report` no longer leave out the "Switch to ..." step.
- A frame asked for between the last frame and the end of the video (9.99 s on a 10 s, 30 fps clip) now gives the last frame: `sample_frames` no longer skips it as "past the end", and a `contact_sheet` thumbnail there no longer fails with ENOENT (#550). `find_text` with a `timestamp` at or past the end, and `export_gif` with a `start` after the last frame, now say where the video ends instead of failing inside ffmpeg.
- A pipeline `freeze` placed inside the last frame's interval (for example at 9.95 s on a 10 s, 10 fps clip) now lengthens the video, not only the audio, and the reported length is right (#549). It is treated as a freeze at the end, since there is no later frame to split at.
- A pipeline `freeze` at the end of the video after an earlier freeze now lengthens the picture as well as the sound (#539). ffmpeg's start padding leaves the stream's end time behind, so the end hold's padding added nothing: two freezes of 3 s and 2 s on a 6 s clip gave 9 s of video under 11 s of audio, and the reported length was wrong. The end hold now pads and cuts at the planned length.

### Security

- Security hardening.

## [0.69.1] - 2026-12-11

### Fixed

- A paused recording whose parts differ in size (a window resized or maximized while paused, or a display mode change) is now joined into one file at the first part's size, re-encoded like `concat` does for mixed inputs (#528). Before, the parts were joined by stream copy: the file declared the first part's size while the later parts kept theirs, which players that trust the header show garbled and later edits trip over. The stop result says why when it re-encodes. Parts of the same size are still joined by stream copy.
- `alwaysOnTop` works when the user profile path contains a typographic apostrophe (for example `O’Brien`): the window pin's PowerShell script treated it as the end of a string and failed to start (#533).
- `screencast-mcp review` now ends after an hour without use even while its page stays open: the page's heartbeat no longer counts as activity (#532).
- `timeline` no longer leaves a stepped clip's event log, app-log, perf or caption files behind in `edits/` after deleting the clip's temporary render (#531).
- `stop_recording` from a second server instance no longer stops a paused or resumed `backend: "wgc"` recording that another live instance owns; it refuses, as it does for gdigrab and ddagrab, instead of both instances joining the parts (#529). A wgc recording that was never paused can still be stopped from another instance through its stop file.

## [0.69.0] - 2026-12-10

### Added

- `pause_recording` and `resume_recording` work on `backend: "wgc"` window recordings (#316), as they do on gdigrab and ddagrab. A pause finalizes the current part; a resume starts a new window recorder on the same window, with the same frame rate, encoder, cursor and system-audio settings, for the next part, and stop_recording joins the parts. A wgc recording started before this version still cannot pause. A replay buffer and a webcam are still gdigrab/ddagrab only.

### Changed

- The tool list a client loads at the start of each session is 5% smaller: 121,501 bytes instead of 127,845 with every toolset on (#497). Each input and output schema carried the JSON Schema dialect line (`"$schema": "http://json-schema.org/draft-07/schema#"`, 122 copies). Without it MCP reads a schema as JSON Schema 2020-12, which validates these schemas exactly as draft-07 does, since none uses a keyword whose meaning changed between the two.

### Internal

- The pipeline planner shares its bookkeeping: one helper for steps that change the clock (speed, cut, cut_idle, freeze, reverse), one for extra inputs (counted from the `-i` arguments themselves), and per-op tables for the file checks and asset preparation; a test keeps the pipeline description's op list in step with the planner. The planned ffmpeg arguments are byte-identical for all 301 recorded planner calls (#478).
- A session's in-flight state lives on its session store: the end-of-capture promises and the sidecar finalizers join the op in flight, the paused flag and the quit reason, instead of process-wide maps keyed by id (#483). `resolveSession` takes the store, so no module in `src/utils` imports the server layer (#501).
- Tool scaffolding: temp folders come from one `withWorkDir` helper in every tool but `wait_for_change`; probed sizes from `requireSize`; the missing-libass error from `requireFilter`; and the tools are registered from one list, `src/tools/index.ts`, which a test holds to `TOOLSETS` (#500).
- The long-running PowerShell helpers (perf sampler, window pin, repaint nudge) start through one launcher with an encoded script; the input hook's C# moved to `assets/hooks/*.cs`, which the package now ships, and compiles from byte-identical text; 286 exports nothing imported lost their `export`, and the unused synchronous ffmpeg probes were deleted (#501).
- CI: a dispatch-only `ffmpeg-stress.yml` loops the vidstab passes on `windows-latest` with the pinned FFmpeg and keeps a minidump of any crash; the vidstab integration test retries once only on an ffmpeg access violation and leaves a warning on the run (#519). Two tests that wait on real timers got room for runner stalls.

## [0.68.1] - 2026-12-09

### Fixed

- `wait_for_change` no longer leaves a `screencast-wait-*` folder in the temp directory when it fails before the wait starts, for example on a target with no area (#500).

### Changed

- A rounded overlay layer, and the border plate behind a rounded or circle one, draw their shape once instead of testing every pixel of every frame (#498). 60 s of 1080p with a 400 px rounded, bordered layer rendered in 29.9 s and now takes 11.4 s, with the same pixels.
- A zoom costs render time only where the picture is zoomed (#475). `zoom` and the pipeline's zoom step used to upscale and resample every frame of the video, zoomed or not; now only the zoomed stretches go through that, and the frames between them pass through untouched. 60 s of 1080p30 with one four-second zoom rendered in 13.6 s and now takes 8.2 s, the same as with no zoom. The zoomed frames are identical to before, and the others are now the source's own frames instead of a resampled copy. Stretches of less than 2 s between zooms are not cut out, and a video with more than 16 separate zooms is handled as before.

## [0.68.0] - 2026-12-09

### Changed

- One color check for every tool and pipeline step. A color is a name ffmpeg knows, or a hex value (`#RRGGBB`, `#RRGGBBAA`, or the same with `0x`), each optionally with `@alpha` (`white@0.5`). Before, the same string could work in one step and be refused in another.
  - `fade`, and an overlay layer's `border`, now take `0x` hex and `@alpha`, as callouts, redaction, title cards, backdrops, keystroke badges and click rings already did.
  - Those others now refuse a color ffmpeg would not accept (an unknown name, `#FFF`, an alpha above 1) before any work starts, with the reason, instead of failing inside ffmpeg mid-render. `grey` gets a hint: ffmpeg spells it `gray`.
  - An overlay layer's `key` color still takes no `@alpha`: it is matched, not drawn.
- A `.webp` image is a still image to every tool. `callout` and `redact_region` used to treat `shot.webp` as a video and write an `.mp4`; they now write one image, as `backdrop` and overlay layers already did. A `.webp` output name is allowed for a still, and a `%` in it is kept. (An animated WebP is not readable as input; ffmpeg cannot decode one.)
- `backdrop` on an image writes under `SCREENCAST_HOME/edits` by default, like `callout` and `redact_region`, not under `screenshots`. A given `output` path is used as before.

## [0.67.0] - 2026-12-09

### Added

- A `pipeline` zoom step can ring the logged clicks, as the `zoom` tool does: `highlightClicks: true`, with `highlightColor` for the ring (default `#FF4545`). It works with `follow: "clicks"` and with your own `keyframes`, reads the input's event log, and moves the clicks through earlier trims, crops and speed changes first; like `follow`, it must come before a reframe, backdrop, transform, stabilize or another zoom (#499).
- A `pipeline` title_card step takes `bold` (default true), as the `title_card` tool does; `bold: false` sets the card in the regular weight (#499).

### Fixed

- A thumbnail (`contact_sheet` with `thumbnail`) whose output name has a `%` in it is written under that name. ffmpeg read the `%` as a sequence pattern, so `50%done.png` came out under another name or failed; the other still-image tools already guarded against this (#238, #501).

### Changed

- `find_text` declares `matches` and `redactRegions` in its output schema, and `stop_recording` declares `endReason`. The tools already returned them and `screencast-mcp record` reads them; now a client can rely on them too (#501).
- A pipeline redact step with `secrets` reports "Covered N on-screen secret region(s)" instead of "Blurred N": the default style is a solid box, not a blur.

## [0.66.1] - 2026-12-09

### Fixed

- Sidecar files of the wrong shape no longer break the tool that reads them (#502). A recording index whose segment has no `ocr` list made `search_recording` fail with "s.ocr is not iterable"; now the list reads as empty. One non-record entry in `sessions.json` made the whole registry count as corrupt; now only that entry is skipped. Rows of the wrong shape in a perf track, a log sidecar, or a caller-written event log are skipped or trimmed at the read, as a torn line already was, instead of showing up later as `NaN` in a summary.

## [0.66.0] - 2026-12-09

### Added

- `screencast-mcp review <video|session>` opens the review player in your browser, for clients that cannot show MCP Apps: scrub, trim, draw redaction boxes, scan for secrets, leave notes and export, as in an Apps client. When you close the tab, the command prints the notes and the export for your agent. It is the project's only listener, and you start it yourself: 127.0.0.1 only, a one-time token in the link, the exact Host and Origin checked, only the four tools the player uses, and it exits when the page closes. `review_recording` points to it in clients without Apps (#467).
- Saved pipeline recipes, so a team's demos look the same: put `{ "description": "...", "steps": [...] }` in `SCREENCAST_HOME/recipes/<name>.json` and call `pipeline { recipe: "<name>" }`. Steps are checked against the pipeline's schema; the call's own steps are laid over them as for a built-in recipe, which wins a name clash. The new `screencast://recipes` resource lists the built-in and saved recipes, and says what is wrong with any file it skipped (#496).
- `delete_recording` cleans up in bulk. Without `sessionId` or `input`, `olderThanDays` and/or `keepLast` pick finished recordings from the registry (with their sidecars), and `include` adds old files in `edits`, `frames` and `screenshots` under SCREENCAST_HOME, by the same rules retention uses. It is a dry run unless `dryRun: false`, listing what would go and the bytes it would free; a real run asks once, naming the totals. Live recordings are never touched (#465).

## [0.65.3] - 2026-12-09

### Changed

- `contact_sheet` with `thumbnail` and no `at` scores its 24 candidate frames a few at a time instead of one after another: on 60 s of 1080p, 4.1–4.7 s became 2.8–3.0 s, picking the same frame and writing the same bytes (#497).
- `step_guide` with `format: "html"` encodes the page's screenshots a few at a time on each size rung: a 25-step guide from 1080p went from 40–44 s to about 35 s, with the same page (#497).
- `bug_report` with a custom `secretPattern` masks every step in one pass instead of one per step (each pass of a custom pattern sets up its own sandbox): 2,000 steps went from 1.2 s to 8 ms, with the same text (#497).
- `stop_recording` checks whether a session belongs to another running server instance, and whether a pid is still the recorder it started, without blocking the server (those checks run PowerShell and tasklist); `save_replay` copies the buffer's segments a few at a time (#497).
- `search_recording` without an input (a library search) keeps the indexes it has cached instead of cycling them: once the library's indexes passed the 64 MB cache, every search re-read and re-parsed all of them, because each scan evicted exactly the files the next one read first. Now the ones that fit stay cached across searches (#497).
- `doctor` runs its ffmpeg, ffprobe, `where` and devices probes at once and off the event loop: other tool calls' progress no longer freezes for the call; the longest stall went from about 540 ms to 145 ms (#497).

### Documentation

- A new demo clip at the top of the README and the docs site, made by the project itself: `npm run demo` drives a made-up app with no one at the mouse, records its window, and polishes the take with one `pipeline` call (drawn cursor, zoom toward clicks, keystroke badges, backdrop, captions). The scripted-demo workflow links to it as a complete driver.

## [0.65.2] - 2026-12-08

### Fixed

- A `timeline` render removes each clip's temporary edit spec (`timeline-part-….mp4.edit.json`) with the clip. It looked for the spec under another name, so the file stayed in edits/ until age-based pruning removed it. Sidecar names now come from one place (#482).
- `delete_recording` also removes the file's edit spec (`demo.mp4.edit.json`) and timeline spec (`demo.timeline.json`); before, it left them behind. The timeline spec is stem-keyed, so like the other stem-keyed sidecars it stays when another media file shares the base name (#482).
- `index_recording` treats a `.webp` with the same base name as a rival for `demo.srt`, as `delete_recording` already did, so the two no longer disagree about whose transcript it is (#482).

## [0.65.1] - 2026-12-08

### Changed

- Which pipeline steps change the clock or move the picture now comes from one table, where five hand-kept lists used to disagree (#479). Visible effects:
  - After `enhance` with `stabilize`, a `cursor` step or a `zoom` with `follow: "clicks"` is refused, as after a zoom, and the input's event log is not carried over. Stabilizing shifts each frame by its own amount, so logged positions no longer match.
  - Retargeting an edit spec (`fromEdit`) keeps checking step times against the new take after an `fps` step, which doesn't move time. It stops checking boxes after a stabilize, as it already did after a zoom.

## [0.65.0] - 2026-12-08

### Added

- `add_marker` lists, renames, moves and removes markers: `action: "list"` numbers them in time order, and `rename`, `move` (`at`) and `remove` pick one by that `index`, so duplicate labels are no problem. On a session the record and the sidecar change together, so they keep agreeing. A stray hotkey mark or a mistyped label no longer means hand-editing `<video>.markers.json` (#466).

### Changed

- `narrate` and `music_bed` take the video as `input`, as every other edit tool does; `video` still works. `transcribe` and `clip` declare the `outputPath` they already returned. Missing files and silent inputs fail with one wording everywhere: "Subtitle file not found: …", "Background image not found: …", "Input has no audio stream: …" (#489).
- Files an edit writes only for its next stage (each `timeline` clip with steps, the mp4 before a pipeline's `export_gif`) are encoded with x264 `veryfast` at CRF 14 instead of the `high` preset (`medium`, CRF 18). On 60 s of 1080p60 that stage went from 37 s to 16 s, and the whole two-stage render from 57 s to 30 s. The final output matches the source as closely as before (SSIM 0.987 either way, 0.991 against the old output). The temp files are about 1.4× larger. A redaction in a final output still gets `high` (#498).
- `startWhen`, `stopWhen` and `saveWhen` text watchers run OCR only when the capture changed since the last poll; on a static screen each 1.5 s poll is one still (about 0.38 s here) instead of a still plus OCR (about 1.2 s, with a PowerShell run and upscaled temp images). The check is exact, so even a few changed pixels are read (#470).
- The GitHub Action (`install-ffmpeg: true`, the default) downloads the same FFmpeg 8.1.2 build CI tests against when ffmpeg is not on PATH, and checks its SHA-256 before using it, instead of `choco install ffmpeg` with no version or checksum. It extracts with 7-Zip, or with Windows' own `tar` where 7-Zip is missing (#491).

## [0.64.0] - 2026-12-08

### Changed

- Motion-tracked redaction (`redact_region` and a pipeline `redact` step with `track: "motion"`) matches each analysis frame as ffmpeg streams it instead of keeping all of them until the decode ends, and regions whose time windows overlap share one decode. Two tracked regions over an 11-minute 720p recording peaked at 75 MB instead of 844 MB (it grew with the recording) and produced the same paths (#474).
- A pipeline `preview` drops the video to 15 fps before the steps run instead of after them, so zoom, blur and overlays filter a quarter of the frames of a 60 fps source: a zoom preview of 60 s of 1080p60 went from 9.3 s to 5.5 s. A `previewRange` seeks the input when every step only changes the picture's space (crop, scale, reframe, transform, a fixed color grade, an untimed redact), after at most a leading trim, so ffmpeg decodes only the range: 10 s at the 10-minute mark went from 4.7 s to 0.5 s, with the same frames. After a timed or clock-changing step the range is still cut on the output side (#477).
- A timed blur redaction (`redact_region { style: "blur" }`, a pipeline `redact` step with `start`/`end`) blurs only inside its window; it blurred every frame and laid the result on only in the window. A 3-second blur on 60 s of 1080p60 went from 48.4 s to 26.8 s, with the same bytes (#498).
- `cut_by_transcript` plans filler cuts and re-times the transcript without scanning every word for every cue and every cut for every word: on a word-level transcript of a 2-hour recording (14,474 cues, 2,371 filler cuts) that went from 1.75 s to 71 ms, with the same result (#498).
- Arrow callouts read their PNG once and let the overlay hold it, instead of looping the image so ffmpeg decoded it again for every frame of the video, and the arrow images are drawn a few at a time instead of one after another. Five arrows over 60 s of 1080p60 went from 16.3 s to 11.6 s, with the same bytes (#498).
- `encode: { encoder: "auto" }` (and a named hardware encoder) tries its trial encodes without blocking the server, and tries NVENC, Quick Sync and AMF at once, keeping that order of preference. Each trial ran synchronously with a 20 s timeout, so a machine whose driver hangs froze every other tool call for up to a minute; here the longest stall went from 403 ms to 37 ms (#498).
- A circle overlay or layer (`overlay { shape: "circle" }`, a webcam bubble, a `compose`/`timeline` layer with `shape: "circle"`) draws its mask once and holds it, instead of computing it for every pixel of every frame. A 720 px bubble over 60 s of 1080p60 went from 23.8 s to 13.2 s, with the same bytes. A layer whose size animates (width keyframes, pop) still masks each frame (#498).

## [0.63.0] - 2026-12-08

### Added

- `transcribe`, captions, `cut_by_transcript` and `index_recording { transcript: "whisper" }` find a Whisper model on their own: when no `model` argument or `SCREENCAST_WHISPER_MODEL` names one, they use the first `ggml-*.bin` in `SCREENCAST_HOME/models`. `screencast-mcp setup --whisper-model <tiny.en|tiny|base.en|base|small.en|small>` downloads one into that folder from the whisper.cpp repository on Hugging Face and checks it against a pinned SHA-256 and size (deleting it on a mismatch); `--dry-run` shows the URL and size. It runs in `setup` only; the server never downloads anything. `doctor` reports a `whisper` block (filter, model, where it came from, the models folder) and, with no model, a note with the command, not a problem (#463).
- `stop_recording` and `get_session` report the capture's frame counts as `captureStats: { frames, dropped, duplicated }` (summed over the parts of a paused recording), and `stop_recording` adds a warning when more than 2% of frames were dropped, naming what to change: a lower fps, `quality: "draft"`, `backend: "ddagrab"`, or a smaller target. ffmpeg printed the counts all along, but they only reached a log notification most clients never show the model. The WGC recorder prints none, so its recordings have no counts (#464).

## [0.62.0] - 2026-12-08

### Changed

- Whole-clip OCR (`bug_report` redaction, a pipeline step with `secrets`, `find_text` with `scanEverySec`, `index_recording`, `step_guide`) writes far less scratch: frames are read 8 at a time, each batch's upscaled pass images are deleted before the next, and they are written with light PNG compression, which OCR reads as fast with the same text. On 20 frames of a 1080p screen the peak went from 2,380 MB to 60 MB at about the same speed (26.1 s, now 27.3 s), so a long scan no longer fills a small system drive (#471).
- GIF export (`export_gif`, a pipeline `export_gif` step, `bug_report`'s GIF, and `convert { format: "gif" }`) builds its palette in a first pass and encodes onto it in a second. Building both in one command made ffmpeg hold every frame in memory until the palette was ready: 2,355 MB for 90 s of 1080p, growing with the clip, enough to run a long recording out of memory. Two passes peak near 200 MB, write the same bytes, and take about the same time (#473).
- A pipeline `trim` that is not the first step becomes an input seek when every step before it only changes the picture's space (crop, scale, reframe, transform, a fixed color grade, an untimed redact), so ffmpeg decodes only the kept range. A crop then a 5-second trim near the end of a 10-minute 1080p recording went from 8.1 s to 0.4 s, and the gap grows with the recording. After any other step the trim stays a filter, and the dry-run summary now says that the video is decoded from 0 and that trimming first would seek (#476).

### Added

- Sponsorship: the repository shows a Sponsor button (`.github/FUNDING.yml`), `npm fund` lists the project through the new `funding` field in `package.json`, and the README and the docs site footer link to GitHub Sponsors (#201).

## [0.61.1] - 2026-12-07

### Fixed

- 0.61.0 was tagged but never published to npm: the publish job runs the tests without ffmpeg, and the transcribe progress tests needed it. 0.61.1 ships the 0.61.0 changes below; the tests no longer need ffmpeg.

## [0.61.0] - 2026-12-07

### Added

- CLI: `screencast-mcp tools` lists every tool with a one-line description, `screencast-mcp call <tool> --help` lists a tool's arguments (required first, with types), and `screencast-mcp doctor [--json]` prints the problems it finds and exits 1 when there are any, so a CI job can gate on "this runner can record" (#495).

### Changed

- `transcribe`, `index_recording { transcript: "whisper" }` and a pipeline `burn_subtitles { transcribe: true }` report progress while whisper runs, so a client that resets its timeout on progress no longer times out a long transcription. In the other two tools, whisper takes half of the progress range. The whisper pass is also stopped and run once more if it stalls, and cancelled by a server shutdown (#494).
- `transcribe` and `clip` also return `outputPath`, as the other tools name their file: the SRT for `transcribe` (beside `srtPath`), the first clip for `clip` (beside `outputs`) (#489).
- The poster frame (`stop_recording { preview: "poster" }`, `contact_sheet { poster: true }`) of a video 2 minutes or longer is picked from keyframes only, instead of decoding every frame. On a 4-minute 1080p30 clip it went from 3.3 s to 0.5 s, and the saving grows with length: an hour-long capture no longer holds up the stop result for a minute or more. Shorter videos are decoded in full as before (#469).
- The monitor query (run for every `monitor:`, `region:` and `full` target, at most every 5 s) and the DXGI output query (ddagrab) now load their C# helper from the compiled-shim cache instead of compiling it in every PowerShell process, as the window helpers already do. About 150 ms less per query on the test machine (#472).
- The input-event helper (`start_recording { events: true }` and the options that turn it on) loads its C# from the same cache, so a recording with an event log starts sooner: on the test machine the helper was ready in 1.05 s instead of 1.5 s, and with `elements: true` in 1.15 s instead of 2.1 s. The helper's script now runs from a temporary file, deleted once it is ready, because with the cache code it no longer fits on the Windows command line (#472).
- `sample_frames` in fps mode grabs each frame with its own seek when the frames are 4 s or more apart (`fps` 0.25 or lower, or a higher rate clamped by `maxFrames` on a long video), instead of decoding every frame of the video. On a 5-minute 1080p30 clip, `fps: 0.1` went from 4.3 s to 1.8 s, and the saving grows with length. File names and frame count are the same; the frames are now the ones at `start + i / fps`, the first at `start`, where the filter took the last frame before the midpoint of each step. `dedupe: true` keeps the old path (#468).

### Fixed

- A WGC window recording whose capture ends with an error (a graphics device reset, the capture process killed) now ends as `crashed`, not `window_closed`. The video up to that point is still finalized and kept. gfxcapture exits cleanly when its window closes, so only a clean exit counts as the window closing (#489).
- `start_recording { startWhen }` handles the recorded window itself. `startWhen.window` counts a minimized window as open (it timed out). Arming no longer fails when the target window is not open yet, as when the window waited for is the target. A text condition reads the target through the backend the start will use, WGC for a window, so a covered window is read, not what covers it. A text condition on a minimized target is refused at arm time instead of timing out (#485).
- A WGC window recording keeps wall-clock time when the encoder falls behind (a large window at a high frame rate, or a busy CPU). The recorder skipped the frames it could not write, and since the encoder times its input by frame count, the video came out shorter than the recording and played fast, out of step with the event log, markers, perf and log sidecars and system audio. The frames owed are now written once the encoder catches up, and any still owed at the stop are written before the file is finalized (#446).
- The `file-bug-report` and `document-steps` prompts and the bug-repro skill start the recording with `keys: "shortcuts"`, so the shortcuts they promise are in the log; `events: true` alone logs only typing bursts. The CLI help, the Action's input descriptions and the CI and workflow pages name the 0.60.0 sidecar files (`recording.mp4.events.jsonl`). The home page lists all nine recipes and the workflows page all six prompts (#493).
- Tool reference: the "minimal call" on 20 tool pages and in `llms-full.txt` (`trim`, `speed`, `scale`, `convert`, `pipeline`, `chapters`, `bug_report` and others) was rejected when run, because the tool needs one of several arguments that its schema cannot require; those tools now show a call that works. Five tools added since 0.49.0 showed "since next release" instead of their version. A removed workflow recipe's page is now cleaned up too (#462).
- Two server instances writing the session registry at the same moment no longer lose a session record. Taking over a stale registry lock briefly moved a live lock aside, so a third instance could take it in between and two writers held it at once; that could also leave a dead lock behind that made the next write fail as "busy". A stale lock is now deleted only after re-reading it, under a separate guard file (#513).
- The server starts with an unusable `SCREENCAST_HOME` (a file, a missing or read-only drive) instead of exiting before the client's `initialize`. Resource change notifications subscribe once the client is initialized, a failure there is reported on stderr, and a closed server's listener is removed (#489).
- `clip` checks every segment against the video's length before writing any, like `trim`. A segment starting past the end is refused by number, and an end past it is clamped. If a later segment fails, the error names the clips already written (#489).
- `extract_audio` refuses a video with no audio for every format, not only `copy`; mp3, aac and wav ended in an ffmpeg error. It also probes the input once (#489).
- `burn_subtitles` keeps the punctuation of a word-level SRT ("demo" then "."), as `transcribe` does. It dropped zero-length punctuation cues before folding them into their word (#489).
- `assemble_highlights` and a re-encoding `concat` refuse a clip whose length cannot be read, as `xfade_transition` does. Counted as 0 s, it gave a misleading "must be longer than the transition" error (#489).
- `denoise` fails when its noise-floor scan fails, instead of falling back to the default setting. `redact_region` refuses `track` when it cannot read the frame size, instead of leaving the region in place silently (#489).
- Tools say when an argument they were given does not apply, instead of ignoring it silently. Each case adds a warning: `fps`/`width` with `convert` to mp4, webm or `encode`; `factor` with `cut_idle`'s default `action: "cut"`; `start`, `end`, `count` or `mode` with `contact_sheet { poster: true }`; and `output` with a several-segment `clip` (#489).
- `speed` and `convert` say which mistake was made when given both or neither of their two options (#489).
- `sample_frames` is no longer annotated read-only. It writes into the caller's `outputDir` and replaces a frame file already there, so clients now treat it like `contact_sheet` (#489).
- `screencast-mcp record --last` above 600 with `--bug-report` no longer loses the package: the bug report's clip is capped at its 600 s limit instead of failing its schema (#489).
- `get_session` and `list_sessions` agree on `alive` for a paused session: whether the server holding it is running (#489).
- `screencast-mcp setup` on Windows no longer prints Node 24's DEP0190 deprecation warning. The Claude Desktop bundle script quotes its paths, so it also builds from a folder with a space in its name (#489).
- The WGC window recorder exits with a message when it cannot start ffmpeg, instead of crashing with an unhandled error. When the capture ends with an error, its log gives the exit code and error lines instead of saying the window closed (#489).
- `pause_recording` no longer marks a session paused while its recorder is still running. Like `stop_recording`, it now says the process is still running and leaves the session recording (#488).
- Stopping or pausing a recorder that exited a moment earlier no longer shuts the server down. The failed "q" write was an uncaught pipe error (#488).
- A relative or space-padded `SCREENCAST_HOME` is trimmed and made absolute, so default outputs, the session registry and stored paths no longer depend on the folder the server was started from (#488).
- Converting a long session's event log (with no end time) and summarizing a long performance track no longer fail with "Maximum call stack size exceeded" (#488).
- The pipeline's extra passes, a `stabilize` step's motion scan and a size target's first pass, now run like the final encode. They report progress (each pass gets its share, so a two-pass export no longer sits at 0% for its first half), a pass that stalls is stopped and run once more, and a server shutdown cancels them. `processes` in the result counts the first pass (#487).
- A title card with a subtitle or an animation keeps a named, `0x` or `@alpha` `fontColor` (`red`, `0xFFD400`, `white@0.8`). It was drawn white without a warning; a name it cannot convert is now refused with the forms it takes (#487).
- `retarget` no longer refuses an edit whose overlay layers hang off the frame or whose Ken Burns crops are larger than the new take: those are in the layer's own pixels, not boxes in the frame. Their times are still checked (#487).
- ProRes exports pick the profile from `pixFmt`: `yuv444p` writes ProRes 4444 (it wrote a 4:4:4 stream labelled 422 HQ), `yuv420p` is refused (ffmpeg silently wrote 4:2:2), and `crf`, `bitrate` and `maxBytes` are refused instead of being ignored while the summary reported a bitrate (#487).
- The pipeline says when a sidecar (subtitles, markers, event log, logs, perf) or the edit spec could not be written beside the output, instead of leaving it out silently. A loudness measurement that fails for any reason other than a silent track is an error, not a "the audio is silent" warning (#487).
- `color { lut, lutStrength: 0 }` with no other change is refused as "color changes nothing" instead of building an empty filter that broke the pipeline's graph; with other adjustments, the LUT is left out (#487).
- Text read from ffmpeg and ffprobe (chapter titles, OCR'd and transcribed text in their output) no longer gets a U+FFFD where a non-ASCII character was split across two pipe reads (#487).
- `compose { alignMarker }` finds the marker the way `trim` and `narrate` do: case and outer spaces ignored, and from the file's embedded chapters when it has no marker sidecar (#487).
- The pipeline plans on the video stream's length, like `timeline` and `concat`, not the container's. On a clip whose audio runs longer than the picture, `fade { out }` now fades the picture's end instead of starting after it, and trims, freeze, reverse, the outro card and chapters use the picture's end too (#487).
- `sample_frames` in fps mode takes frame i from `start + i / fps` at every rate, so the first frame is the opening frame. Dense rates (the fps filter) took the last frame before the midpoint of each step, half a step later than sparse rates and than documented (#512).
- A `start_recording` call the client cancels while the capture is starting (a user interrupt or a request timeout) no longer leaves a recording running that the caller was never told about. The capture is stopped and no session is registered, and an unset backend no longer falls back from WGC to gdigrab after the cancel (#445).
- Pipeline and timeline overlay layers no longer change how long the result is. A still layer that starts late (or has `start` and `end` adding up to more than the video's length) and a video layer longer than the footage made the output run past the end, holding the last frame with no audio; a video layer with `loop: true` never ended, so the encode ran into the job timeout. Each layer is now read for its own window, holds its last frame, and the overlay ends with the footage (#444).
- The secret scan behind `bug_report` and `step_guide` boxes every line a secret is on. When two lines on screen had the same text (the same command run twice, a token in an editor and in a diff pane), only the first was boxed and the second stayed readable (#449).
- `contact_sheet { thumbnail }` with an output over 2 MB that is not a PNG or JPEG (a `.bmp`, for example) no longer deletes its own result: the JPEG fallback is now named after the output with any extension replaced by `.jpg`. That `.jpg` also gets the existing-file check, so a file already there is not replaced unless `overwrite: true` is passed (#448).
- The default secret pattern (used by `bug_report`, `step_guide`, `index_recording`, the pipeline `redact { secrets: true }` step, the review player's scan and the CLI) now covers the value in more shapes: after an auth scheme (`Authorization: Bearer <value>`, `Basic <value>`), after a quoted key (`"password": "<value>"`), and after a longer key name (`aws_secret_access_key = <value>`, `token_value=<value>`). Before, the mask ended one word early and left the value readable. It also matches `user:password@` in a URL and a private key header (#450).
- A replay recording started with `events: true` and saved with `stop_recording { save: true }` now has its event log on the session, so `read_events`, `step_guide`, `bug_report` and `index_recording` find it by `sessionId`. Before, `read_events { sessionId }` failed with "was recorded without an event log" although the log was written beside the saved file (#451).
- The perf track stops reporting a process once it is gone. When the recorded window's process exited or crashed mid-recording, every later row of `.perf.jsonl` repeated its last CPU and memory, so the summary could show the CPU pinned until the end of the recording. A process reading is now dropped when the reader ends or the reading is more than about two intervals old (#452).
- `convert` to mp4 (with `format: "mp4"` or `encode`) works on a source with an odd width or height, which GIFs often have, `export_gif`'s own included: the size is rounded down to even. Before, it failed with ffmpeg's "not divisible by 2" (#455).
- `pipeline { preview: "frames" }` with an `output` that is not `.mp4` (`.mkv`, `.mov`) no longer writes its contact sheet over the preview video: the sheet is `<name>.sheet.png` whatever the output's extension. An existing sheet beside a path the caller chose is only replaced with `overwrite: true` (#454).
- An edit that changes the clock no longer carries the source's embedded chapters over at their old times. A `pipeline` with a trim, cut, speed change, freeze or intro card (when `chapters: true` is not set), `speed`, `cut_idle` and `cut_by_transcript` now write no chapters; before, the marks pointed at pre-edit times, some past the end of the file, and later tools read them back as markers. A pipeline that leaves the clock alone keeps the chapters, and `chapters: true` still re-times them (#453).
- `SCREENCAST_TOOLSETS=core` now loads only the core tools. It loaded every tool, with no warning, because the "no known toolset named" fallback counted the always-on `core` as nothing chosen; `core,typo` did the same. A name such as `constructor` is now reported as unknown too (#504).
- A pipeline `audio` step with `add` or `replace` now works on a video with no audio track, such as a screen recording made without an audio device: the files are laid over silence of the video's length, and later steps (speed, cuts, a title card, music) treat the result as the video's audio. Before, the step was skipped and the render came out silent. Options that shape or measure existing audio (`normalize`, `denoise`, `volume` and so on) are still skipped for such a source, and the step's summary names them (#456).
- `screencast-mcp call start_recording` is refused with a message pointing at `screencast-mcp record`. `call` runs one tool and exits, so the capture it started kept recording the screen with no owner until the duration cap, and nothing could finalize the file (#447).
- The server instructions sent at initialize name only tools that are loaded. With `SCREENCAST_TOOLSETS` set to a subset (`capture`, for example), they told the agent to redact secrets with `find_text` and `redact_region` and mentioned `zoom`, `burn_subtitles` and `cut_by_transcript`, none of which it could call. The secrets line now names the redaction tools that are there, or just says to redact (#506).
- `stop_recording { preview }` on a recording that already ended (at its `maxDurationSec` cap, or a repeated stop) returns the preview once its paused segments or webcam part are joined. Before, a recording that had been paused or had a webcam answered "segments are still being joined" forever and skipped its duration probe, because a finished join keeps its list of parts; the join is now marked done on the session (#505).
- A session registry write no longer drops records when `sessions.json` cannot be read at that moment. A file held open or otherwise unreadable now fails the write and keeps the change pending, as a busy lock does. A corrupt file is still copied to `.bak`, but the write now starts from the server's last good view. Before, both cases rewrote the registry with only the records being changed, so live recordings vanished from `list_sessions` and `stop_recording` (#457).
- A finished edit is no longer thrown away when its final rename hits a Windows sharing error (the new file being scanned, or `overwrite: true` on a file open in a player). The rename is retried for up to 10 seconds. If it still fails, the call reports where the finished file was kept instead of deleting it. Joining a paused recording's segments retries the same way; if the move still fails, the session records the error and the parts are kept, instead of the stop throwing and leaving the session "recording". The recording index and chapter sidecar writes also retry (#458).
- `translate_subtitles` resolves a relative `output` under SCREENCAST_HOME and creates its folder, like every other tool, instead of writing relative to the server's working directory; `outputPath` is now absolute. A spaced slash that is part of a cue's text ("and / or", "Ctrl / Cmd") no longer becomes a line break: only as many " / " markers as the source cue had line breaks are turned back into breaks (#486).

## [0.60.0] - 2026-12-03

### Added

- `screencast-mcp record --replay <sec>` (Action input `replay-seconds`): keep only the last 4 to 3600 seconds in a rolling replay buffer with no cap instead of recording the whole run, and save them as `recording.mp4` when the command fails (or on every run with `--artifacts always`) before the GIF, contact sheet and bug report are made. A multi-hour suite no longer has to choose between hitting the 3600 s cap and writing the whole run to disk. `--replay` must be at least `--last`, needs backend gdigrab or ddagrab (not wgc), and cannot be combined with `--perf` or `--log`; all of that is checked when the arguments are parsed. `record` also takes `--backend <auto|gdigrab|ddagrab|wgc>`, `--quality <draft|standard|high>`, `--audio` and `--elements` (Action inputs `backend`, `quality`, `audio`, `elements`), passed to `start_recording`, and the `--target` help lists `window:exe=` and `window:hwnd=` (#401).
- The review player takes notes for the agent: **Add note** (or `N`) opens a one-line field at the playhead. Saving it stores the note as a marker through `add_marker`, so it is on the timeline at the next load and becomes a chapter, and tells the agent on its next turn: every note with its timecode and the frame the person was looking at (frames for the last 8 notes). An export and the notes now go in one context update, since a host keeps only the latest. A saved note cannot be edited or deleted from the player yet (#376).
- The review player has a **Scan for secrets** button. It runs the OCR secret scan (`find_text` with `redact: true` and the server's shared secret pattern, up to 60 sampled frames) and adds each hit as a suggested redaction box with its time window, for the person to check before exporting. A suggested box is dashed amber and named by the kind of secret (GitHub token, password, JWT and so on), never by the text it covers; one secret seen on several frames becomes one box. Suggested boxes are removed like drawn ones and export as ordinary regions, a new scan replaces the last one's suggestions, and the status line reports "N suggested boxes" or "No secrets found" (#374).
- The review player shows what happened, when the recording has the sidecars for it. With an event log, each mouse press is a tick in a row under the timeline: activating one seeks to it, and hovering or focusing it shows a crosshair where the click landed, named with the button and the UI element when the log has it. With an SRT beside the video, the caption for the current frame shows under the stage (and in the frame's alt text), and a list of the lines seeks on activation. Each track has a toggle, and each row or list is one tab stop moved through with the arrow keys. `player_frames` sends at most 300 clicks (thinned evenly, with the total) and 300 caption lines, so a 10 000-click log adds under 20 KB; a recording without sidecars gets the same result and the same player as before (#378).
- `wait_for_change` and `screen_diff` take `ignoreRegions` (up to 8 rectangles, as in `cut_idle`), so a taskbar clock, a blinking caret, a spinner or a live log pane no longer makes `settle` wait forever, `change` return at once, or a before/after diff report noise. In `wait_for_change` they are in screenshot pixels and also drop text-mode matches inside them; in `screen_diff` they are in b's pixels, and `ssim` still covers the whole image (#400).
- Choose the OCR language: `find_text` and `index_recording` take `language` (a tag such as `de-DE` or `ja`), and `SCREENCAST_OCR_LANGUAGE` sets the default for every OCR tool, including `wait_for_change` text mode, `bug_report` and the pipeline secret scan. Without either, the Windows profile languages are used as before. A language that is not installed fails with the list of installed ones (`doctor` lists them too), and an index built in another language is read again instead of reused (#379).
- Better stabilizing: the pipeline `enhance { stabilize: true }` step now uses two-pass vidstab when the ffmpeg build has it (`vidstabdetect` and `vidstabtransform`, from libvidstab), which handles handheld phone footage and webcam shake much better than single-pass `deshake`. A first pass measures the motion into a temporary file, which is removed with the rest of the run's temporary files; the result's `stabilize` field and step summary say which stabilizer ran, and `processes` counts the extra pass. Without vidstab it uses `deshake` as before; `method: "deshake"` or `"vidstab"` picks one (asking for vidstab on a build without it fails with a hint). `doctor` lists both filters and the default `stabilizer`, and does not count a missing vidstab as a problem (#432).
- QR codes on end cards: `title_card` and the pipeline `title_card` step (intro or outro) take `qr: { text, size?, position? }` and draw a QR code of the text, usually a URL, on the card. It is made in the server by a small encoder of its own (byte mode, error correction level M), with no network call and no new dependency. The code keeps the standard four-module quiet zone and is never drawn with modules under 3 px (a `size` too small for the text is refused with the size it needs). Contrast is checked against the background: on a light color, or a gradient that stays light, the black modules sit on the card itself; on a dark color, a gradient that gets dark, an unrecognised color name or any image, it gets a white plate. `size` is the side in pixels with the quiet zone (default about 30% of the card's short side), `position` a corner or edge (default `bottom-right`). The tool's result reports the QR's version, size and whether it has a plate (#434).

### Changed

- A recording's event log, markers, perf track and app log are now named after its whole file name, as the index already is: `demo.mp4` gets `demo.mp4.events.jsonl`, `demo.mp4.markers.json`, `demo.mp4.perf.jsonl` and `demo.mp4.logs.jsonl` (before: `demo.events.jsonl` and so on). `demo.mp4` and `demo.mkv` in one folder no longer share them, so a pipeline output named like its input now gets its own re-timed event log, markers, logs and perf instead of going without, and `delete_recording` always removes a file's full-name sidecars. Nothing needs renaming: every tool still reads the earlier name when the new file is not there (older recordings, and an event log a caller wrote as `<name>.events.jsonl`), and `add_marker` on such a recording keeps writing to the file it has. The transcript stays `demo.srt` (#394).
- OCR scans of long videos are much faster: when samples are 4 s or more apart (`find_text { scanEverySec }`, bug_report's secret scan, pipeline `redact { secrets: true }`), each sample is grabbed with its own seek instead of decoding every frame of the video. 30 samples from a 20-minute 1080p30 file went from 17.7 s to 1.5 s of decoding. A pipeline secret scan after a leading `trim` now reads only the part the trim keeps (#391).

### Fixed

- A pipeline `redact { secrets: true }` after a `cut` step now blurs at the right times: each hit the scan finds is moved through the cut ranges (and any trim after them) onto the redact step's clock, shortened where a cut removes part of it, and dropped when it is only on screen in removed time. Before, the blur came late by the length of the cuts before it, so the secret stayed readable. A tracked region (`track: "motion"`) after a `cut` is mapped the same way (#442).
- A pipeline output with its input's base name in the same folder (`demo.mp4` to `demo.mkv`) no longer replaces the input's event log, markers, app logs, perf track or transcript with retimed copies; it leaves them alone and says so in the warnings. `delete_recording` on a file that shares its base name with another video or GIF in the folder (an export next to its source) no longer deletes those shared sidecars, and lists them as `keptShared`. Every stem-keyed sidecar name now comes from one helper (#394).

### Internal

- Server boot reconciliation and shutdown moved out of the entry module into `src/serverLifecycle.ts`, with injectable dependencies and tests for the shutdown order (abort edits, settle starts, disarm triggers, stop recordings, exit), idempotence, and each boot step running when an earlier one fails. Shutdown now also exits when cancelling edit jobs rejects (#396).
- Tests for the window pin lifecycle (`pinWindow` on pinned, already, error, exit and timeout; `sweepStalePins` touching only dead servers' flags; `holdPin`), and the server's minimized-window cases now fake the restore instead of running PowerShell against a made-up window handle (#397).
- A tool-layer sweep calls every tool that takes `output` or `outputDir` with a path outside the allowed directories and expects a refusal that wrote nothing (plus `add_marker`'s sidecar next to an outside input); `translate_subtitles` gets write, refusal and cue-timing tests; and the client-roots tests cover a client whose `roots/list` fails (the first read fails closed, a refresh keeps the previous roots) and one without the roots capability (#398).

## [0.59.0] - 2026-12-01

### Added

- Scripted demos with no one at the mouse: event logs written by a caller's own driver now work everywhere the input hook's do (`cursor`, `zoom` following clicks, `keystroke_overlay`, `read_events`, and their pipeline steps). Only `t`, `type`, and `x`/`y` on pointer events are required; `inFrame` defaults to true, and a line the tools cannot use is skipped instead of silently giving no clicks. A new workflow page, "A scripted demo with no one at the mouse", shows driving an Electron or Chromium app over its DevTools port and writing that log (#437).
- `timeline` still image clips take `steps`, so a card made from a brand image can get its version line or date inside the timeline: the image becomes a silent video of its `duration` first. Steps that draw, frame or grade apply (text, callout, overlay, color, fade, crop, scale, reframe, backdrop, zoom, transform, enhance, redact, title_card); ones that need motion, sound or an event log are refused by name (#438).
- The pipeline `text` step takes `fontFile` (a path, or a font's file name in `C:\Windows\Fonts`), like `callout` and `title_card`, so captions and lower thirds can use a brand font. Characters the font lacks still fall back to a system font that has them (#439).

### Fixed

- A window recording with `backend` left unset no longer fails when Windows Graphics Capture gets no first frame from the window (an idle Electron or Chromium app may not repaint for WGC): it starts again with gdigrab, the window pinned on top, and `backendNote` in the result says so. With `backend: "wgc"` asked for explicitly it still fails, now with a hint to use gdigrab. The WGC repaint helper also loads its cached shim, so its first repaint comes about 0.9 s sooner (#436).
- An `output` path in a folder that does not exist yet now works: the folder is created (once the path passes the allowed-folders check) instead of ffmpeg failing with "Could not open file". This applies to every tool that takes `output`, including `screenshot` and `start_recording` (#440).

## [0.58.0] - 2026-12-01

### Added

- Cut stretches out of the middle of a recording: the pipeline `cut` op takes `ranges` (`[{ start, end }]`, in seconds on that step's input; unsorted and overlapping ranges are merged) and removes them from video and audio together, with the same short audio dip at each join as `cut_idle`; markers, the event log and the edit spec are re-timed. In the review player, set IN and OUT around a mistake and press **Cut selection** (or `X`): the range is shaded on the timeline and listed, can be undone from the list (or with Delete), and the export sends one `cut` step after the redaction and before the trim (#375).
- Re-apply a saved edit to a new take: `pipeline { fromEdit, input, retarget }` uses an `.edit.json` on a different recording. `retarget: "all"` copies every step, then checks the times and boxes that still refer to the source against the new take's length and frame and fails with the step that does not fit; given `steps` replace the spec's same-op steps first, so they can fix it. `retarget: "style"` keeps only the house style and leaves out the steps tied to the first take (trims, cuts, callouts, boxed redactions, keyframed zooms, freezes, reverses, text, timed fades and speed ranges), and says which. Without `retarget`, a spec for another file is refused with a pointer to it (#403).
- Clip by marker: `trim` and `export_gif` take `startMarker` and `endMarker` (a marker's label, case ignored) in place of plain seconds, and `bug_report` takes `marker` with `before` and `after` seconds (default 20 and 10). With no window given, `bug_report` clips around the recording's only marker, such as one stamped with the marker hotkey when the bug happened, and says so in its warnings; with several, it keeps the last 30 s as before. A label that is not there is refused with the labels that are (#402).

### Changed

- `window:` targets are faster: the C# helpers used to list, restore and pin windows are compiled once and cached as DLLs under `SCREENCAST_HOME/cache`, instead of being compiled on every call, and the window list reads every process name in one query. Listing windows went from a median of 443 ms to 344 ms on a test machine; the rest is PowerShell's own start-up (#393).

## [0.57.0] - 2026-12-01

### Added

- `timeline` tool: several clips edited as one, in one render. The main track is a list of `clips` (videos with `in`/`out`, or stills with a `duration`), each with an optional `transition` into it (any xfade name, or a cut), its own `steps` (pipeline steps, rendered first), `gain` or `mute`; `overlays` are pipeline overlay layers on upper tracks, timed on the result; `audio` tracks are laid in `at` a time, trimmed with `in`/`out`, with a `gain`, and `duck`ed under the main audio if asked. The frame size and rate follow the first video unless given; `quality` or `encode` set the encoding. Markers from every clip land at their place in the result, and the `.timeline.json` written beside it re-renders with `fromSpec` (given fields replace the spec's) (#417).
- Tracked redaction: a `redact_region` region (or a pipeline `redact` region) with `track: "motion"` follows its content as it scrolls or is dragged, from its `start` on, so the box, blur or pixelation moves with the secret instead of needing dozens of short boxes. Tracking matches the region's pixels frame to frame (10 fps, on a small gray copy); where the match is lost, the box stays where it was last seen and is drawn larger, so the secret is never uncovered. In a pipeline, a tracked redact must come before speed, cut_idle, freeze and reverse, like the secret scan (#427).
- `contact_sheet { thumbnail }` makes a titled thumbnail instead of a sheet: the frame at `at`, or picked automatically as the sharpest, most detailed of two dozen candidates (skipping black, blank and mid-fade frames; within `start`/`end` when given), optionally zoomed to a `focus` region, filled to `size` (`youtube` 1280x720, `square`, `vertical`), with a `title` and `subtitle` in a `style` (`bold` outlined text, `clean` on a dark band, `split` on a dark half panel). It is returned inline; a PNG over YouTube's 2 MB limit is written as a JPEG instead (#429).
- `pipeline { preview: true }` renders a quick look instead of the result: at most 480 px tall and 15 fps, draft quality, any `export_gif`/`export_preset` left out, named `preview-*.mp4`, with the render time in `renderSec`; `previewRange { start, end }` writes only part of it (every edit's timing still holds). `preview: "frames"` also returns a contact sheet inline, its frames taken where edits begin or change (zoom keyframes, callouts, text, overlays, cut joins, freezes, fade dips). The preview's result lists those moments, on the result's clock, as `marks` (#430).
- `encode` on `pipeline` and `convert` chooses how the result is encoded: `codec` (`h264`, `hevc`, `av1`, `vp9`, `prores`), `encoder` (`cpu`, a hardware `nvenc`/`qsv`/`amf`, or `auto`: the first that passes a trial encode, else the CPU), `crf` or `bitrate`, `maxBytes` (a size target: two-pass on libx264 and VP9, capped single-pass elsewhere), `container` (`mp4`, `mov`, `mkv`, `webm`), `audioCodec` (`aac`, `opus`, `pcm`) and `audioBitrate`, and `pixFmt` (including 10-bit). ProRes defaults to 422 HQ in a .mov with PCM audio; VP9 to a .webm with Opus. The result reports what ran, `pipeline`'s `.edit.json` keeps the settings, and `doctor` lists the encoders this ffmpeg has per codec (#428).
- `pipeline` step `text { items }` draws timed, animated text over the video: each item has `text`, an optional `subtitle` line, `from`/`to`, a `preset` (`lower_third` (name and role on a box, bottom left), `caption_bar`, `badge` (top right), `big_center`, `plain`), an `animation` (`fade`, `slide_up`, `slide_left`, `pop`, `typewriter`, `word_by_word`, `none`), and optional `x`/`y`, `color`, `bg` (box color with opacity, or `none`) and `size`. It renders through libass in the same pass (#423).
- `title_card` (the tool and the pipeline step) takes a `subtitle`, an `animation` (as for text), and a background beyond a flat color: `bgTo` for a top-to-bottom gradient from `bg`, or `bgImage` to fill the card with an image. A card with a subtitle or animation is drawn by libass; a plain one is unchanged (#423).
- Webcam framing for `overlay` layers: `key { color, similarity, blend }` removes a green (or any) screen behind the presenter, with green or blue spill cleaned off the edges; `shape: "rounded"` with a corner `radius`; a `border { width, color }` around a rect, rounded or circle layer; and a soft drop `shadow` (true, or a strength 0-1) that follows the shape, or the keyed silhouette. The picture stays at the layer's x, y; the border and shadow grow outward. Background blur without a green screen is not included: it needs a segmentation model this package does not ship (#425).
- `pipeline` step `overlay { layers }` lays up to 8 images and videos over the footage in the same render (the `overlay` tool takes one and re-encodes). Each layer has a position and size, `start`/`end`, `opacity`, a `circle` shape, and `loop` for a short video; `keyframes` animate `x`, `y`, `width` and `opacity` over time, each change eased (`linear`, `in`, `out`, `inOut`) from the keyframe before; `enter`/`exit` animate it in and out (`fade`, `slide_left`, `slide_right`, `slide_up`, `slide_down`, `pop`) over `transition` seconds; `blend` (`multiply`, `screen`, `overlay`, `darken`, `lighten`, `difference`) mixes a still rectangular layer into the frame; and `kenBurns { from, to }` pans and zooms across a still image between two crops of it (#422).
- Word-by-word captions. `burn_subtitles` and the pipeline's `burn_subtitles` step take the styles `karaoke` (the line shown, each word filling with the highlight color as it is spoken), `pop` (the spoken word colored and popping in), `box` (the spoken word on a colored pill), and `word` (one big word at a time), with `maxWords` per line (default 3, broken at pauses and sentence ends), `position` (`bottom`, `middle`, `top`), `highlightColor`, and `uppercase`. Word timing comes from `transcribe { words: true }`; a line-level .srt is split into words timed by their length. A pipeline step that transcribes for a word style asks whisper for word timing itself, and the .srt it leaves beside the result holds the caption lines. The `social_reel` recipe now uses `pop` (#424).
- The `pipeline` `audio` step mixes and repairs sound, not only `normalize` and `denoise`: `channels` (`left`/`right` copies a one-sided mic to both ears, `mix` folds to centre), `offset` (seconds; shifts the audio against the picture to fix A/V sync, keeping its length), `enhance: "voice"` (high-pass, EQ, de-esser, compression), `mute` ranges, `volume` keyframes in dB ramped between, `add` (files laid in at a time, each with a gain), and `replace` (a file in place of the audio for a range, such as a re-recorded line). Files are mixed in after the step's denoise and normalize, so a later step that measures the audio must come first (#426).
- Speed ramps and smooth slow motion. A `speed` range (in `speed` and `pipeline`) takes `ease`: seconds over which the rate ramps from normal to its factor and back, instead of jumping; markers, events and captions follow the eased timing exactly. `speed { factor < 1, interpolate: "blend" | "motion" }` fills slow motion with blended or motion-synthesized frames at the source's frame rate instead of stretching it. The new `pipeline` step `fps { fps, method }` converts the frame rate by dropping/repeating, blending, or motion interpolation (motion is capped at 120 s of output) (#421).
- `pipeline` steps `transform` and `enhance`. `transform` rotates by 90, 180 or 270 degrees clockwise (width and height swap), mirrors with `flipH`/`flipV`, and `straighten`s by up to 45 degrees, zoomed in just enough that no corner shows. `enhance` deinterlaces, `stabilize`s (one-pass deshake), denoises the picture (`light`, `medium`, `strong`), and `sharpen`s. Click-following zoom, cursor and secret scans must come before a `transform`, and a fixed `redact` must come before a stabilize, as with `zoom` (#419).
- `pipeline` step `color` corrects and grades: `exposure`, `contrast`, `saturation`, `gamma`, white balance as a color `temperature` in Kelvin, a `.cube`/`.3dl` `lut` at a `lutStrength`, `auto: "levels"`, and a `vignette`, or a `preset` (`vivid`, `warm`, `cool`, `bw`, `high_contrast_text`) whose values given options override. `start`/`end` limit it to a time range. A missing or malformed LUT is refused before any work (#418).
- `pipeline` steps `fade`, `freeze` and `reverse`. `fade { in, out }` fades the start and end of the video (and its audio, unless `audio: false`) from and to a color; `fade { at, duration }` dips to the color and back mid-video. `freeze { at, duration }` holds the frame at `at` with silence under it, and moves later markers, events and captions by the held time. `reverse { start, end }` plays a range backwards in place, or forwards then backwards with `mode: "boomerang"` (up to 30 s at a time) (#420).
- `SCREENCAST_EDITS_RETENTION_DAYS` (off by default, separate from captures so no finished work goes by surprise) deletes files in `edits/` older than that many days, keeping any output whose `.edit.json` or markers sidecar was touched since. Both retention settings now also run once a day while the server is up, not only at startup, so a server left running for days keeps pruning. Recordings are never deleted (#413).
- `stop_recording` takes `preview: "poster" | "sheet"` and returns that image of the finished file inline, with its path under `frames/`: one representative frame, or a 6-frame contact sheet. Start, act, stop, and look is now one call fewer. The default stays `none`, so a stop is no slower unless asked, and a preview that cannot be made is reported in `preview.error` without failing the stop (#414).

### Changed

- Cuts (`cut_idle`, `cut_by_transcript`, and the pipeline's `cut_idle`) dip the audio to silence for 20 ms at each join, so the pieces no longer click where they meet (#426).

### Fixed

- A registry write that finds the session lock held unchanged now gives up after 2 s instead of 15 s. The wait blocks the whole server, so a lock left by a crashed instance whose pid was recycled stalled every request; the failed write keeps its changes for the next one. A lock that keeps changing hands (several servers writing) is still waited on for up to 15 s. A lock whose content cannot be written (a full disk) is now closed and removed instead of left empty, where it blocked every registry write for 30 s (#409).
- `read_events`, `chapters`, and `review_recording` given a `sessionId` now wait for the session's sidecars (event log, app logs, perf samples) to finish converting and check the recording exists, as `bug_report`, `step_guide`, `index_recording`, and `search_recording` already did. Called right after a recording ends on its own (max duration, closed window, `stopWhen`, a hotkey), they could read a missing or partial event log. All seven now share one resolver and the same error wording; `review_recording` takes exactly one of `input` or `sessionId` (#395).

## [0.56.0] - 2026-11-29

### Added

- `contact_sheet` and `sample_frames` (modes `fps` and `scenes`) take `start` and `end` (seconds) to look at one window of a long recording, such as the minutes around a `search_recording` hit. The window is checked like a trim (end clamped to the video), tiles and scene frames keep source-clock times, and the result reports `window` (#399).

### Fixed

- `pipeline` `redact { secrets: true }` after a `crop` or `scale` now blurs where the text is in the output: the boxes the scan finds in source pixels are mapped through the earlier crops and scales, clipped to the frame, and dropped when cropped away. After a `reframe`, `zoom` or `backdrop` the call is refused with a clear error instead of blurring the wrong place. A dry run keeps a secrets-only redact in the plan (with a placeholder region), so its steps and quality match the render and `[redact {secrets: true}]` alone no longer fails in a dry run (#384).
- Review player: the **Playhead** button beside a box's **TO** field takes the end of the current frame, not its start, so the frame on screen stays redacted and clicking both buttons on one frame gives a valid one-frame window (#386).
- Edit jobs write to a partial file with a random name (`<name>.partial.<8 hex>.<ext>`), created exclusively, instead of the fixed `<name>.partial.<ext>`. An existing file at the old name is no longer overwritten and then deleted or renamed without `overwrite`, a leftover partial can be edited to its final name without being deleted, and two jobs writing the same output no longer share a partial (#389).
- `speed` `segments` (and the pipeline `speed` step) clamp a range that runs past the end of the video, so `savedSec`, the pipeline's running length, and the steps that depend on it (a later `music` bed or `trim`, chapters, re-timed sidecars) count only the part that exists (#408).
- `start_recording` `stopWhen` on a window recorded through WGC (the default for window targets) reads its text through WGC too, so it sees the window the video shows even when it is covered, restored behind other windows, or on another virtual desktop. Before, it OCR'd the screen rectangle, so it never fired or fired on a covering window's text (#388).
- `start_recording` `startWhen` accepts a minimized window target, as an immediate start does (the start restores it). Restoring one of two minimized matches no longer fails because the other minimized match is now above it: the restored window is selected (#404).
- A minimized window target is restored only after the capture is approved: the consent prompt asks first and says the window will be restored, so declining leaves the desktop unchanged. The window is minimized again when the screenshot, OCR read, wait or recording ends (`screenshot`, `find_text`, `wait_for_change`, `start_recording`) (#387).
- `search_recording` across the library stays fast past 64 indexes: the parsed-index cache is least-recently-used and bounded by total size (64 MB) instead of 64 entries, so a repeated library search no longer re-reads, re-parses and re-masks every index (#392).
- `search_recording` `images` grabs its thumbnails a few at a time, each grabbed and scaled in one ffmpeg run, instead of one grab after another followed by a second ffmpeg per image (#405).

### Changed

- Release workflow: the `.mcpb` bundle is built (`npm ci`, build, `build-mcpb.mjs`) in a job with a read-only token and no persisted credential, and a separate job with `contents: write` only downloads it and uploads it to the release. The job that pushes tags and dispatches `publish.yml` no longer installs dependencies (#390).
- Internals: the default secret and error patterns, `MASK` and `maskSecrets` moved from `bugReport.ts` to `src/utils/secrets.ts`, so the index, step guide, pipeline redaction and CLI no longer load the bug-report module. Each new `startWhen` arm forgets arms that ended over a day ago (`pruneArms` had no caller) (#406).

## [0.55.0] - 2026-11-29

### Added

- The review player has keyboard shortcuts: Space or K plays and pauses, J/L (or `,`/`.`) step a frame, I/O set IN/OUT at the playhead, D toggles draw mode, Delete removes the focused box, Esc cancels a draft box, and `?` lists them. They are ignored while typing in a field, with Ctrl/Cmd/Alt held, and Space still presses a focused button (#380).
- The review player can limit a redaction box to a time window. The box form has optional **FROM** and **TO** fields (seconds of the original video, with a **Playhead** button beside each to take the current time); leave both blank for the whole video. The box list shows each window (`01:10.0–01:13.5`), the stage draws a box only while the playhead is inside its window, and the export sends `start`/`end` for that region to the `pipeline` `redact` step, which already supported them. Before, a box covered the whole kept range (#377).
- Window targets choose their capture backend when `backend` is unset. `start_recording` records a window through Windows Graphics Capture (WGC), so you can keep working over it and the video stays clean. `screenshot`, `find_text` and `wait_for_change` keep the fast screen grab unless something covers the window, then use WGC. Where WGC can't be used (no `gfxcapture` in ffmpeg, a replay buffer or a webcam), the screen is captured and the window is kept on top (`HWND_TOPMOST`) until the capture ends, then released. Windows a crashed server left pinned are released at the next start. Results report `alwaysOnTop`, `restoredWindow` and a `captureNote`.
- `alwaysOnTop` on `start_recording`, `screenshot`, `find_text` and `wait_for_change`: `true` keeps the window on top and captures the screen; `false` never pins it.
- A minimized window target is restored without taking focus, behind your other windows, instead of being refused. If you minimize the window during a WGC recording, it is restored the same way, the last frame is held until then, and a "Window restored from minimized" marker is added.
- `pipeline` has a `title_card` step: an intro (default) or outro card (`text`, `at`, `duration`, `bg`, `fontColor`, `fontSize`, `fontFile`) rendered in the same ffmpeg pass as the edits, at the frame size and rate the footage has at that point, with silence under it. It goes after the edits; only another `title_card`, `music`, or an export may follow, so `music` lays over the cards too. An intro moves markers (as chapters, with an "Intro" chapter in front), caption sidecars and the re-timed event log later by its length. A recipe takes one as an override and puts it before its export, ahead of any `music` (#367).

### Changed

- A WGC recording (now the default for window targets) cannot pause yet; `pause_recording` says to start with `backend: "gdigrab"` for that. An explicit `backend` behaves exactly as before.
- Release workflow: `publish.yml` installs, builds, tests, and packs in a job without the OIDC permission, and a separate job with `id-token: write` only publishes the packed tarball and lists it in the MCP Registry. Dependency install scripts and test code no longer run where a publish token can be minted (#363).
- Internals: the video clock (`parseCaptureStart`, `videoTimeSec`) and the sidecar finalizers (`trackFinalizer`, `whenFinalized`) moved out of `events.ts` into `src/utils/clock.ts` and `src/utils/finalizers.ts`, so perf and log sidecars and the stop paths no longer load the input-hook module (#360).
- Internals: `sessions.ts` is split. Pid metadata (`isAlive`, `processInfo`, `killPid`) moved to `src/utils/processes.ts`, the ownership and orphan rules to `src/utils/orphans.ts`, and the registry lockfile to `src/utils/fileLock.ts`. `sessions.ts` re-exports them (#360).
- Internals: the encode helpers (`resolveQuality`, `aacArgs`, `FASTSTART`, `encodeTail`) moved from the capture-target module to `src/utils/encode.ts`. The pipeline, `callout`, `cursor`, `keystroke_overlay`, `burn_subtitles`, `zoom`, `backdrop` and `export_preset` builders now use `encodeTail` instead of assembling their own; their ffmpeg arguments are unchanged (#360).

## [0.54.0] - 2026-11-17

### Added

- `pipeline` has a `music` step with `music_bed`'s options (`music`, `musicVolume`, `fadeIn`, `fadeOut`, `duck`). The music is looped or cut to the result's length and mixed into the same render, so a polished edit with music takes one encode instead of two. It goes last, before an optional `export_preset`. On a video with no sound, the music becomes its audio (#367).

### Fixed

- `trim` refuses a start past the end of the video instead of running ffmpeg into an empty file, and clamps an end beyond it, as a `pipeline` trim step already did. Both now use one shared rule (#360).

### Changed

- The `overwrite` option reads "Replace an existing output." in every tool (the default is still false). The shorter text is repeated in about 40 tools and makes room in the tools/list size budget.
- `pipeline` internals: the step types are derived from the step schema, so the two cannot drift, and the handler is split into phases in `src/utils/pipelineRun.ts`, each with its own tests. A missing `backdrop` image is now reported before a secret scan runs instead of after it (#368).
- The server answers `initialize` before reconciling interrupted recordings and leftover replay buffers. It used to wait up to 10 s per other running instance on a PowerShell process check. Only records and buffers that existed at startup are reconciled, so a recording started meanwhile is never treated as an orphan (#358).

## [0.53.0] - 2026-11-17

### Added

- `start_recording` checks free space on the output drive first: it refuses below 500 MB, so a capture no longer fails partway with a write error, and returns a `diskNote` below 2 GB (#354).
- `pipeline` writes the input's `.events.jsonl`, `.logs.jsonl` and `.perf.jsonl` beside the output, moved through its trims, speed changes and cuts (and crops and scales, for event positions), so `step_guide`, `read_events`, `zoom` and `bug_report` work on the edited file. After a zoom, reframe or backdrop the event log is left out, with a warning (#352).
- `cut_idle` (and the pipeline `cut_idle` step) take `sensitivity` (`strict`, the old behaviour, `normal` or `loose`, so a blinking caret or spinner still counts as idle), `ignoreRegions` (rectangles masked out of the freeze check, such as a clock), and `basis`: `events` finds idle time from the `.events.jsonl` (no clicks, wheel or typing), `both` needs a frozen screen and no input (#353).
- `start_recording { replayBufferSec, saveWhen: { text } }` saves the buffer on its own when the text shows on screen (OCR): it waits `postRollSec` (default 3) so the clip holds what followed, writes the last `lastSec` to `recordings/`, adds a marker, lists the clip under the session's `autoSaves` (so resource subscribers hear about it), and re-arms once the text goes, up to `maxSaves` (default 5) (#356).
- `record --bug-report` (Action input `bug-report: true`): when the command fails, the recording is packaged with `bug_report` into `bug-report/` in the output folder, and `evidence.json`, the job summary and the PR comment point at its `report.md` (#355).
- `start_recording` takes an optional `label`, shown in `list_sessions`, whose new `query` matches label, id, target or output path. A paused session's `alive` now says whether the server that can resume it is still running (#366).

## [0.52.0] - 2026-11-17

### Added

- `pipeline`'s `redact` step takes `secrets: true` (or a regex): it OCRs the source for on-screen secrets (API keys, tokens, `password:` values) and blurs each hit for the time it is on screen, in the same render. With a recipe, pass `steps: [{ "op": "redact", "secrets": true }]` and it runs before the recipe's cuts and zoom. Needs Windows OCR (#341).
- `doctor` reports `storage.freeBytes` on the drive holding SCREENCAST_HOME and the bytes used by `recordings/`, `edits/`, `screenshots/` and `frames/`, and lists a problem when less than 2 GB is free (#354).
- `screencast-mcp record` takes `--events`, `--perf` and a repeatable `--log <path>`, and the Action takes `events`, `perf` and `logs` inputs, so a CI recording keeps the input-event log, CPU and memory samples, and app log lines on the video's clock (#355).

### Changed

- `list_sessions` returns a short summary of each session, newest first (id, status, target, output path, times, duration, end reason, the error's first line, alive), instead of every full record; `full: true` gives the whole records, as `get_session` does for one. New `status` and `limit` filters (#366).

## [0.51.2] - 2026-11-17

### Fixed

- `delete_recording` deletes only a recording file (a video or GIF) and its sidecars. It refuses folders, other file types, and an allowed directory itself, and removes only the recording's `.parts` folder as a tree. Without a confirmation from the client, a file outside SCREENCAST_HOME is deleted only when it is a recording this server made (pass its `sessionId`).
- The per-call path check now also covers `compose` `inputs[].path`, `start_recording` `logs[].path`, `chapters` `subtitleTracks[].file`, `perf_overlay` `perf`, `pipeline` `fromEdit`, and the source and step files inside a loaded `.edit.json`. A test fails if any tool adds a path field the check does not cover.
- Stopping a triggered recording (`startWhen`) while its start is under way now waits for the start and stops that recording, instead of reporting "nothing was recorded" while it went on recording (#342).
- `pause_recording` and `resume_recording` called while the other one is still finishing now return "a pause/resume of it is in progress; retry" instead of "Already recording/paused", which was wrong by the time the first call finished (#343).
- A recording that ends on its own (its `maxDurationSec` cap, or the window closing) now gets its `durationSec`, so `stop_recording` reports it and the CLI's `--last` window works on a capped run (#344).
- A paused-and-resumed recording whose server exited before its segments were joined (for example, a slow join cut off at shutdown) is no longer reported as a clean stop: at the next start it gets `endReason: "shutdown"` and an error listing the unjoined parts (#345).
- Masking secrets with the built-in pattern no longer shares the 1 s regex budget across every line, so `index_recording` and `search_recording` no longer fail on a recording with a large app log, with an error blaming a regex the caller never wrote (#347). Caller-supplied regexes keep the budget.
- `search_recording` is much cheaper on large indexes: a multi-word query no longer copies a segment's item list per item (quadratic), the masked and normalized text is computed once per index, and a library search reuses parsed index files until they change (#346).
- An edit job whose ffmpeg keeps reporting progress but never produces a frame is now stopped after 90 s and retried once, instead of running until the job timeout. Seen on the Windows arm64 runner (#281).
- `doctor` lists settings it cannot use as written under `problems` (for example `SCREENCAST_RETENTION_DAYS=7d`, `SCREENCAST_JOB_TIMEOUT_MS=10m`, or a misspelled `SCREENCAST_CONFIRM_CAPTURE`), saying what happens instead, and reports `SCREENCAST_DEBUG_JOBS`. `FFMPEG_PATH`/`FFPROBE_PATH` are trimmed the same way everywhere (#361).
- `screencast-mcp record -- "C:\Program Files\...\app.exe" ...` quotes the program path on Windows, so cmd no longer splits it at the space (#357, thanks @bfs2021 in #369).

## [0.51.1] - 2026-11-16

### Fixed

- `clip` could hang until its job timeout on some Windows machines: the segment seek was done after decoding (`-i input -ss start`), and ffmpeg sometimes never produced a frame. It now seeks on the input, giving the same frames (checked frame by frame) without that hang (#281).

## [0.51.0] - 2026-11-16

### Added

- `start_recording` `backend: "wgc"` now records system audio (`audio: { source: "system" }`), from the same dshow loopback device gdigrab captures use. It starts with the window's first frame and ends with the video (#316).

- `perf_overlay` tool: draws a recording's performance track (`start_recording perf: true`) on the video as a small chart in a corner, with a playhead that moves with the video and stretches pinned at 90%+ CPU in red. It shows the app's CPU by default, or `sysCpu`, `rssMB`, `sysMem`. `index_recording` now also indexes CPU spikes ("cpu pinned 97% for 12 s"), so `search_recording` finds them (#335).

### Fixed

- A `start_recording` that failed after its input event logger started (but before the session was registered) could leave the logger, its raw log, a replay buffer folder or webcam parts behind; every failure after the first resource is taken now goes through one cleanup (#307).

### Internal

- `start_recording`'s handler is split from 464 lines to about 100: option checks, the consent prompt, the session record and the result are pure functions in `src/utils/startPlan.ts` with their own tests, and arming, launching, sidecars and controls are named functions (#307).

## [0.50.0] - 2026-11-15

### Added

- `start_recording` `perf: true` records a performance track: the machine's CPU and memory every second and, for a `window:` target, its app's CPU share and working set. They go on the video clock into `<recording>.perf.jsonl`, and the session gets a summary (peaks, memory growth, stretches pinned at 90%+ CPU). `bug_report` adds a "Resource usage" section for the clip ("CPU pinned (>= 90%) from 0:12.0 to 0:31.0"), and `delete_recording` removes the sidecar. Resolved windows now also report their process id and exe (#335).
- CLI `record --redact-secrets` (Action input `redact-secrets: true`, with `--secret-pattern` / `secret-pattern` for your own regex) OCRs the recording for secrets (API keys, tokens, `password:` values by default) and makes the GIF and contact sheet from a blurred copy, so a token printed during a failing test does not end up in an uploaded artifact or PR comment. If the scan fails, the GIF and contact sheet are skipped rather than made unblurred; `evidence.json` records how many regions were blurred (#322).
- Triggered recording: `start_recording { startWhen: { window, text, timeoutSec } }` arms instead of starting and returns an `arm-...` id at once. A watcher checks every 1.5 s for the window (a `window:` target) to exist and/or the text to be on the target (OCR), then starts the recording with the same arguments. `get_session` on the arm id says what it became (and its recording's id), `list_sessions` lists arms, and `stop_recording` disarms one (or stops the recording it started). Consent is asked when arming, describing the trigger. `stopWhen: { text }` stops a running recording once its text is on the target (#336).
- `start_recording` `logs: [{ path, label }]` follows up to 5 app log files while recording, from their current end (through rotation and truncation), and writes the new lines on the video clock to `<recording>.logs.jsonl`, with paused stretches cut out and error and warning lines flagged. `index_recording` makes them searchable (secret-masked), `bug_report` quotes the lines around the clip in an "App logs" section, and `delete_recording` removes the sidecar (#334).
- Re-renderable edits: every `pipeline` result gets `<output>.edit.json` (its source with size and modified time, the expanded steps, recipe, quality and chapters), returned as `editSpecPath`. `pipeline { fromEdit }` renders it again from the original source, and any `steps` given replace its same-op steps (as with a recipe), so "gentler zoom" or "now a 9:16 version" never re-encodes an encoded result. A source that changed or is gone is refused. The spec also shows which trims and redactions a clip went through (#340).
- One recording, many languages: `chapters` takes `subtitleTracks: [{ file, language, title, default }]` (up to 8) and muxes one soft subtitle track per file, each tagged with its language and name; the old single `subtitles` still works. The new `translate_subtitles` tool keeps translation in step with the timing: called with an .srt it returns the numbered cues to translate, and called again with `language` and one string per cue it writes `<input>.<language>.srt` with the original timings, rejecting a count that does not match or an empty line (#339).
- `compose` tool: lays 2-9 videos out side by side, stacked, or in a grid for before/after clips, an app next to its terminal, or two runs of one flow. Every input is letterboxed into the same cell (sized from the first, at most 1080 px tall and 3840 px across), brought to one frame rate, and optionally labelled; `alignMarker` lines inputs up on a shared `add_marker` label, shorter inputs hold their last frame (or `endWith: "shortest"`), and `audio` keeps one input's track, mixes them, or drops audio (#338).
- Fast-forward instead of cut: `speed` takes `segments: [{ start, end, factor }]` to speed up only those ranges, and `cut_idle` (tool and pipeline step) takes `action: "speed"` with `factor` (default 8) to fast-forward idle stretches instead of removing them; the pipeline `speed` step takes `segments` too. It is one linear filter pass that stays in step on variable-frame-rate video, and the result keeps the source's frame rate. Audio inside a sped-up range keeps its first part at normal pitch, cut to the range's new length. Markers, events, captions and later steps follow the new timing (#320).
- `wait_for_change` `mode: "text"` waits until `text` (or a `regex`) shows up on screen, or with `gone: true` until it disappears, in one call instead of an agent polling `find_text`. The screen is read once at the start and then only after its pixels change, so a still screen costs one OCR pass; the result has the match boxes and `ocrReads` (#318).
- `wait_for_change` `backend: "wgc"` watches a window through Windows Graphics Capture, so a build window behind other windows can be waited on. Each check is a WGC still (1-2 s), so `intervalMs` defaults to 1000 with it (#317).
- `start_recording` `hotkeys: true` lets the person at the keyboard steer a live recording: Ctrl+Alt+Shift+M adds a marker labelled "hotkey" at that moment (the same as `add_marker`, so it shows up in the session resource, chapters and `bug_report`), and Ctrl+Alt+Shift+S stops it. The keys are registered only while that recording's event log runs (`hotkeys` implies `events`), and the result says if another app already holds one (#337).
- `start_recording` `elements: true` records which UI element each click lands on (control type, accessible name, app) through UI Automation, looked up on a worker thread so the input hook never waits. Steps read `Click the "Save" button in notepad.exe` instead of coordinates in `step_guide` (which also uses the name as the step's label) and `bug_report`, and `search_recording` finds clicks by control name. Password fields never contribute a name, and UI Automation is only loaded when asked for (#333).
- `start_recording` `focus: "app"` logs which app is in front as `focus` events in the input event log (implies `events`), checked every 250 ms; `focus: "title"` also logs window titles. The app in front when the video starts is logged at 0 s. `step_guide` and `bug_report` show them as "Switch to ..." steps (secret-masked), `index_recording` makes them searchable, and `read_events` filters them with `types: ["focus"]` (#323).
- `search_recording` without `input` or `sessionId` searches every indexed recording under `SCREENCAST_HOME` (`recordings/`, `edits/`, `edits/indexes/`): the best hits overall, each naming its video, plus the matching recordings ranked by their best hit. When a video has several indexes, only the newest is used. Recordings whose file is gone are flagged `missing` (#325).

### Changed

- **Capture consent is on by default.** In a client that supports MCP elicitation, every recording, screenshot, live `find_text`, and `wait_for_change` now asks you first. `SCREENCAST_CONFIRM_CAPTURE` is now a mode: `auto` (default; ask when the client can), `1`/`always` (ask, and refuse captures in clients that cannot, as before), `0`/`off` (never ask). If you relied on unset meaning "never ask", set it to `0`. The Claude Desktop bundle's "Confirm each capture" option is now a text field defaulting to `auto` (#266).

- The npm package ships two minified, bundled files from `dist/` (`index.js`, `wgcRecorder.js`) instead of 120+ compiled modules: 391.6 kB → 313.9 kB packed, 1.1 MB → 762 kB unpacked, 142 → 11 files. Assets and `package.json` are now found from the package root instead of relative paths, so they resolve the same from the bundle, `dist/` and `src/` (#265).

### Fixed

- An edit job whose ffmpeg writes nothing at all (not even its progress lines, which normally come every half second) for 90 s is now treated as hung: it is stopped and run once more instead of waiting out the whole job timeout, and the stall is logged (#281).
- Short ffmpeg and ffprobe jobs (edits, probes, frame reads, device listing) now start with no stdin instead of an open pipe nothing writes to, which could leave a job waiting until its timeout (#281).

### Internal

- The H.264/AAC/faststart encode tail lives in one helper, `encodeTail` in `src/utils/targets.ts`, used by every edit builder. ffmpeg arguments are unchanged; the deliberate audio bitrate differences (192k for music beds and audio export, 128k for compress, ffmpeg's default for trim, clip and speed) are now explicit parameters (#312).
- File-writing tools share one scaffold, `requireInput` and `editOutput` in `src/utils/editTool.ts`, instead of each pasting the input check, the #187 container check and the default output name; a guard test keeps new tools on it (#308).

## [0.49.1] - 2026-11-10

### Changed

- `wait_for_change` runs one screen capture for the whole wait instead of starting ffmpeg for every check: a 10-minute wait no longer spawns 1000+ processes, and checks now land on the requested interval instead of ~200 ms later. Cancel and timeout still stop the capture (#292).
- `normalize_audio`'s `target` now advertises the LUFS range it accepts (-70 to -5) in its schema, as the pipeline's `audio` step already did; a value outside it is rejected as invalid arguments instead of by the tool. A pipeline `burn_subtitles` step rejects an empty `subtitles` path like the tool does (#309).

## [0.49.0] - 2026-11-09

### Added

- Resource subscriptions: a client can subscribe to `screencast://sessions` or `screencast://sessions/{id}` and gets `resources/updated` when it changes, so a recording that ended on its own (`maxDurationSec`, window closed) is noticed without polling (#324).
- `redact_region` and `callout` accept a still image (png, jpg, bmp, tiff) and write an image: scrub a secret from a screenshot, using the rectangles `find_text` returns, without a video round trip. Time ranges are ignored for an image; a jpg stays a jpg (#319).
- `delete_recording { sessionId | input }` (#321): deletes a finished recording with its sidecars (event logs, webcam file, transcript, index with its OCR'd screen text, markers, pause parts) and its registry entries, and reports the bytes freed. It asks the user through elicitation when the client supports it (and refuses without it when `SCREENCAST_CONFIRM_CAPTURE` is on), refuses a recording that is still running, and only deletes inside `SCREENCAST_HOME` or the allowed directories. Edits made from the recording are kept.

### Changed

- Frame extraction runs several ffmpeg processes at once (a quarter of the cores, 2 to 4) instead of one at a time: `sample_frames` with timestamps or scenes, `index_recording` keyframes, `step_guide` shots, `contact_sheet` tiles, and inline image encoding. 40 frames from a 720p clip took 5.5 s instead of 14.8 s on a 12-core machine. Output order and file names are unchanged (#290).
- OCR frame prep for `find_text` scans, `bug_report`, `index_recording` and `step_guide` is faster: frames sampled from one video are probed once instead of each, both upscale passes come from one ffmpeg run written as uncompressed scratch PNGs, and frames run a few at a time instead of up to 120 probes at once. 20 frames at 1080p took 7.2 s instead of 17.8 s (#291).
- `save_replay` streams the buffer's segments into its snapshot instead of reading each into memory and writing it synchronously, so saving a long buffer no longer stalls the server (other tool calls, progress, recorder events) for seconds (#293).

## [0.48.2] - 2026-11-09

### Fixed

- WGC window recordings no longer copy the partial frame on every pipe chunk: chunks are collected and joined once per frame, so large windows (1440p, 4K) keep up instead of dropping frames and pinning a core (#282).
- `sample_frames` in fps mode no longer overwrites and drops an earlier run's frames when `outputDir` is reused: a folder that already holds `frame_NNNNN.png` gets a per-run file prefix, and both runs return their full frame sets (#283).
- A client that disconnects while `start_recording` is still starting no longer leaves ffmpeg capturing the screen after the server exits: shutdown waits (up to 10 s) for in-flight starts to register their session and then stops it, and new starts are refused once shutdown begins (#285).
- Orphan reaping at startup and a cross-restart `stop_recording` no longer kill an unrelated process that reused a recorder's pid: records store when the recorder was spawned, and a pid whose process started later is left alone (#284).
- `stop_recording` refuses, with a clear message, to stop a gdigrab or ddagrab recording that another running server instance owns, instead of force-killing it and racing that instance to finalize and join its segments. WGC recordings are still handed over through their stop file (#286).
- CLI commands (`record`, `call`, `setup`) no longer build an unused stdio server or install the server's exit handlers: an unknown `SCREENCAST_TOOLSETS` entry no longer warns twice, and output piped into a command that closes early (`| head`) keeps the CLI's own exit code (#289).
- `stop_recording` waits for a force-killed capture's process handle to close before joining or probing the file, as `pause_recording` already did, so a slow quit no longer risks a busy-file error (#310).

### Changed

- With `SCREENCAST_RETENTION_DAYS` set, the startup prune now runs after the transport connects and walks folders asynchronously, so a large `frames/` folder no longer delays the client's initialize; a failure is logged (#294).

## [0.48.1] - 2026-11-09

### Fixed

- `formatTimecode` now rounds seconds to tenths before splitting into minutes and hours, avoiding `m:60.0` at minute boundaries (#288).
- `xfade_transition`, `assemble_highlights`, `title_card`, `export_preset` and `pipeline` now refuse a `.webm` or `.gif` output with a clear message, like the other H.264/AAC edit tools, instead of failing inside ffmpeg (#287).

## [0.48.0]

### Security

- Network and device paths are refused in every path argument: a UNC (`\\host\share`), `//host/share`, WebDAV (`\\host@SSL@443\...`), `\\?\UNC\` or `\\.\` path is rejected before anything opens it, because opening one sends the user's NTLM credentials to that host. The check runs once per tool call, before the handler, including paths nested in `pipeline` steps.
- Input paths are confined like outputs: once the client sends workspace roots or `SCREENCAST_ALLOWED_DIRS` is set, files to read must sit inside `SCREENCAST_HOME`, the roots, or those folders (a whisper model and a font file are exempt).
- A client whose `roots/list` request fails now gets `SCREENCAST_HOME` and `SCREENCAST_ALLOWED_DIRS` only, instead of no confinement.
- With no confinement configured, replacing an existing file outside `SCREENCAST_HOME` is refused even with `overwrite: true`; list its folder in `SCREENCAST_ALLOWED_DIRS` to allow it.
- `index_recording` masks secret-shaped screen text before writing the index, and `search_recording` matches the masked text, so hit counts cannot confirm a secret. Retention also removes old `*.index.json` sidecars under `SCREENCAST_HOME` (#266).

### Added

- `screencast-mcp setup` (#267): one command for first-run setup. It runs the `doctor` checks as a checklist, offers `winget install Gyan.FFmpeg` when FFmpeg 8 is missing, and merges the server into Claude Desktop, Cursor, and VS Code configs (each backed up first) and Claude Code (`claude mcp add`). `--dry-run` prints the changes, `--yes` skips prompts, `--test` records a 3 s GIF.
- The GitHub Action (#268): `comment: true` keeps one sticky PR comment per job with the exit code, how the recording ended, OCR'd error lines, and a link to the evidence artifact. The CLI gains `--ocr-errors`.
- The Action gains `max-duration`, `end-reason`, `artifact-name`, and `artifact-url`; the CLI gains `--command-env NAME` (#257).

### Fixed

- `redact_region` and `pipeline` `style: "blur"` failed on FFmpeg 8.1.3 and newer for small or thin regions (a 4x4 box, a 16 px text line): boxblur now requires a radius strictly under half the region's side, and the radius is chosen that way.

- `pipeline` recipes: `redact`, `crop`, and `cursor` overrides now run first (after any trim), in source pixels and time. Before, a redact added to `social_reel` landed after the cut and the 9:16 reframe and missed the secret, and on the other recipes a redact or cursor override failed to plan (#251).
- Overlapping `pause_recording`, `resume_recording`, and `stop_recording` calls on one session now run one at a time: a second resume no longer starts an untracked ffmpeg, a stop during a pause no longer force-kills the segment it is finalizing, and a segment ffprobe cannot read is kept with an estimated length instead of dropped (#252).
- `encoder: "auto"` skips hardware encoders the frame is too large for (NVENC 4096 px, QSV/AMF 4096x2304), and a hardware encoder that fails at start is retried once with x264, with an `encoderNote` (#253).
- `narrate` and OCR batches pass their data through a temp file instead of the command line, so long scripts no longer fail with ENAMETOOLONG (#254).
- `index_recording` rebuilds an index made without OCR once OCR is available; sidecars are named after the full file name (`demo.mp4.index.json`, reading the old name only when it belongs to the same recording); `search_recording` refuses an index of another recording and queries with no letters or digits (#255).
- `pipeline` and `narrate` no longer overwrite an existing `.srt` without `overwrite: true`, and the pipeline's sidecar is re-timed through speed and cut steps after the captions (#256).
- The CLI and Action: `evidence.json` records `status` and `endReason` and the run warns when the recording ended before the command; `--max-duration` must be a whole number in range; commands with quotes and `&` survive cmd.exe; the default artifact name is unique per job and matrix leg; and the Action runs the npm version it was released with instead of `@latest` (#257).
- The replay buffer's event log rotates, and `save_replay` reads only the window it needs, so a long-running buffer stays bounded; the `replayBufferSec` description now says ddagrab works too (#258).
- `cut_by_transcript` `remove` numbers match the .srt's own cue numbers (0-based and unsorted files included) and every removed piece is reported; `step_guide` HTML embeds JPEGs within a 10 MB budget, and `overwrite` removes the other format's files (#259).

### Changed

- The bundled Inter fonts are subset (Latin, Greek, Cyrillic, symbols), cutting the npm package from 571 kB to 370 kB; characters outside the subset fall back to a system font as before (#265).
- The README is shorter, with reference material moved to the docs site and CONTRIBUTING.md; the Action is documented as `@v0` (#263, #264). ROADMAP.md lists only open work (#262).
- CI: Ubuntu legs use a SHA-pinned FFmpeg 8 build, capture smoke tests check ffprobe timestamps instead of wall time (with one retry on hosted runners), every tool is exercised through the MCP layer, and coverage is reported on the Windows leg (#260, #261).

## [0.47.0]

### Added

- `start_recording` `backend: "ddagrab"`: GPU screen capture (Desktop Duplication) for one display, region, or window, matched to its DXGI output by geometry. With NVENC, frames go straight from capture to the encoder: a 1080p60 recording took 0.5% CPU against 12.7% for gdigrab + x264, with no dropped frames (#199).
- `start_recording` `encoder: "auto" | "x264" | "nvenc" | "qsv" | "amf"`: hardware H.264 encoding with draft/standard/high mapped to each encoder's constant quality. `auto` (the default with ddagrab) runs a one-time trial encode and falls back to libx264 on machines without a GPU encoder. `doctor` lists ddagrab and the encoders that work (#199).
- `pause_recording` / `resume_recording`: leave setup (logging in, loading fixtures) out of a recording. Paused stretches are absent from the final file, the event log, and markers; `stop_recording` joins the segments with a stream copy. Sessions gain a `paused` status, and shutdown finalizes paused sessions (#200).
- `list_video_devices` and `start_recording { webcam: { device, corner, size, shape } }`: records a camera beside the screen into `<output>.webcam.mp4`, aligned frame for frame with the recording (across pauses too); `stop_recording` returns a ready `overlay` call, and `overlay` gains `shape: "circle"` (#200).
- `cursor` (#170): record with `start_recording` `cursor: "events"` (the OS cursor left out, the event log on), then draw a cursor from the log, smoothed by a critically damped spring timed to arrive on time, scaled, hidden after `hideAfterSec` idle, with a ripple at each click and an optional `spotlight`. Positions drive the overlays through a sendcmd script, so a long recording costs no more per frame than a short one. Also a `pipeline` step that follows earlier trims, speed changes, cuts, crops, and scales.
- `narrate` (#175): offline voiceover. Each of `lines` (`{ t | marker, text }`) is spoken by the built-in Windows voices (no download or API key), placed at its second or at a marker, and mixed over the original audio, which is ducked under the voice by default. A matching `.srt` is written beside the output, and lines that run into the next one or past the end are reported in `warnings`. The text never leaves the machine; `doctor` lists the installed voices.
- A generated tool reference (#202): `npm run docs` builds the server, reads its live tool list and schemas, and writes a page per tool under `docs/tools/`, the README and home-page tool tables, `mcp-tools.json`, `docs/llms.txt` and `docs/llms-full.txt`, and the sitemap. The docs test regenerates them and fails on a stale copy; `npm run docs:check` checks without writing.
- A Claude Code plugin (#177): `/plugin install screencast --marketplace TMHSDigital/screencast-mcp` installs the server plus `bug-repro`, `readme-demo`, and `verify-ui` skills. A test keeps every tool and recipe the skills name in step with the server.
- A headless CLI and GitHub Action (#179): `screencast-mcp record -- <command>` records the screen while a test command runs, exits with its code, and on failure writes a GIF of the last 30 s, a contact sheet, and `evidence.json`; `screencast-mcp call <tool> '<json>'` runs any tool. No arguments still starts the MCP server. The composite action in `action.yml` runs it on `windows-latest` and uploads the evidence.

### Changed

- `mcp-tools.json` is generated and carries each tool's full input schema as the server reports it; the README's per-tool descriptions are each tool's own description, linked to its reference page (#202).
- The tools/list size budget test is raised to 99 KB for this release's new tools and options (about 97.6 KB by default).

## [0.46.0]

### Added

- `pipeline` polish steps (#244): `cut_idle` (finds frozen, silent stretches and cuts them in the same pass, re-timing chapters, keystroke badges, clicks, and subtitles after it), `audio` (two-pass `normalize` and measured `denoise`, applied to the audio as it reaches the step), `burn_subtitles` (an .srt/.ass re-timed onto the edited timeline, or `transcribe: true`), and `zoom` with `follow: "clicks"` planned from the event log.
- `pipeline` recipes (#244): `recipe: "pr_demo"` (cut idle, click zoom, GIF under 10 MB), `"tutorial"` (plus denoise/normalize and captions, 1080p mp4) and `"social_reel"` (9:16 with big captions). A recipe expands to ordinary steps that `dryRun` shows; your own `steps` replace its step of the same op, and steps the input can't support are left out with a note.
- `index_recording` and `search_recording` (#245): a searchable text timeline per recording, so an agent can find "when did the error dialog appear?" as text instead of sampling frames. `index_recording` cuts the video at scene changes (no stretch over 10 s goes unread), OCRs one keyframe per segment, and attaches input events, markers, and transcript cues, writing `<video>.index.json` (or under `SCREENCAST_HOME/edits/indexes` when that folder is outside the allowed output dirs); a re-run on an unchanged file reuses the OCR. `search_recording` returns timecoded hits, tolerant of OCR misreads or with `regex: true`, with secrets masked in snippets and thumbnails only when asked. The index keeps the raw screen text, so treat it like the video.
- `step_guide` (#172): turn a recording and its event log into a step-by-step how-to. Each click, shortcut, typing burst, and scroll becomes a numbered step with the frame just before it, the click ringed, and a caption from OCR of the text under the click ("Click **Save**"); markers become section headings. Writes `guide.md` with images and/or one self-contained `guide.html`. Secrets are boxed out of screenshots and masked in captions; typed text is never logged, so it never appears. A new `document-steps` prompt drives it.
- `cut_by_transcript` (#173): edit a narrated recording by its transcript. Quote the lines to drop (or cue numbers) and/or pass `fillers: true` to remove um/uh/erm; the cuts run in one pass that keeps audio and video in sync, and a re-timed `.srt` is written beside the video. `dryRun` returns the edited text first. Timing is as fine as the transcript; a quote inside a sentence cue is estimated and flagged `exact: false`.
- `transcribe` `words: true`: one word per cue with whisper's word timestamps, for word-accurate transcript edits (#173).

### Changed

- `cut_idle` cuts audio in 256-sample chunks instead of whole AAC frames, so long edits keep audio within a few milliseconds of the video (#244).
- The event-log step builder behind `bug_report` is a shared helper, also used by `step_guide`; `bug_report` output is unchanged (#172).
- The tools/list size budget test is raised to 92 KB for the five new tools and the recipes (about 91 KB by default).

## [0.45.0]

### Added

- Instant replay (#197). `start_recording { "replayBufferSec": 60 }` keeps a rolling buffer of the last N seconds as a ring of 2 s segments under `SCREENCAST_HOME/replay`, so disk use stays at about the buffer length however long it runs. `save_replay` writes the last `lastSec` seconds to an mp4 without stopping the buffer, so an agent can keep the half minute before a flaky failure after it happens; it is a stream copy that returns in about a second, and `reencode: true` gives a frame-exact file. With `events: true` the event log is sliced to match. `stop_recording` discards the buffer unless `save: true`. Buffers left by a crash are deleted at startup.
- `bug_report` (#198): one call turns a recording (path or `sessionId`) into a paste-ready repro folder: a trimmed clip and a GIF under 10 MB, a timecoded contact sheet, numbered steps rebuilt from the input event log, OCR'd error and dialog text, environment details, and a `report.md` (plus `report.json`) ready for `gh issue create --body-file`. Before anything is encoded, a whole-clip OCR secret scan boxes API keys, tokens, and `password:` values out of every output and masks them in the quoted text; without Windows OCR it refuses unless `redact: false`. A new `file-bug-report` prompt drives the flow.
- `backdrop` (#171): frame a recording or screenshot on a gradient, solid color, or wallpaper with padding, rounded corners, and a soft drop shadow, optionally on a 16:9, 9:16, 1:1, or 4:5 canvas, with presets in the project's palette. The clip keeps its own timing. Also a `pipeline` step.
- `keystroke_overlay` (#169): keycast-style badges ("Ctrl + Shift + P", "Double click", "Typing…") burned in from the input event log, one at a time, with repeats merged. It only shows what the log holds: never typed text. As a `pipeline` step, badges are re-timed through earlier trims and speed changes.
- Markers and chapters (#174). `add_marker` stamps a labelled moment on a running recording's video clock (timed from its first captured frame), or on any file with `at`. Markers live in the session record and a `<video>.markers.json` sidecar, and the review player shows them as timeline ticks. `chapters` writes chapters into an mp4/mkv/mov copy without re-encoding, from markers, scene changes, transcript sections, or an explicit list, returns YouTube chapter text with any rule it breaks, and can mux an SRT as a soft subtitle track. `pipeline` `chapters: true` carries markers into the result, re-timed through trims and speed changes.

### Changed

- The tools/list size budget test is raised from 74 KB to 86 KB for the six new tools (about 84.4 KB by default); `SCREENCAST_TOOLSETS` still trims it per client.

## [0.44.2]

### Fixed

- Long filter graphs (many zoom keyframes, rings, or idle cuts) work with ffmpeg builds older than 7.0, such as Ubuntu's apt ffmpeg: those builds get the legacy `-filter_script` / `-filter_complex_script` options instead of the `-/vf file` form they cannot parse. This had failed the Linux CI legs since 0.40.0, so 0.40.0 to 0.44.1 were never released (#225).
- CLAUDE.md carries its `standards-version` marker again, which the ecosystem drift check requires (#193).

## [0.44.1]

### Added

- Windows on ARM64 in CI (#246). A `windows-11-arm` job runs the unit and ffmpeg integration suites and the gdigrab capture smoke test on arm64 Node, against BtbN's FFmpeg 8.1 `winarm64-gpl-shared` build (pinned by SHA-256; gyan.dev ships no arm64 build). That build has `gdigrab`, `gfxcapture` and `drawtext` but no whisper or libvpx, so `transcribe` and `.webm` output need another build; the README lists the gaps. The job does not block releases until it has passed on the hosted runner. `doctor` reports `arch`, and `scripts/platform-probe.mjs` reports what works on a machine (doctor, an OCR round trip, and with `--capture` gdigrab and WGC screenshots).
- Agent eval harness (#223). `npm run eval` drives the built server over MCP through scripted tasks (repro GIF under 2 MB, cut dead air, redact a key, verify a button turned green, and more) against fixtures generated with ffmpeg at run time, and scores tool selection, argument validity, and outcome checks. The default oracle mode needs no model or network; `--agent anthropic` scores a real model (`EVAL_MODEL`, default `claude-sonnet-5-5`). Live-capture tools are always blocked.

### Changed

- The tests are type-checked: `npm run typecheck` (and so CI) also compiles `src/__tests__`, and `noUncheckedIndexedAccess` is on, with index reads guarded or narrowed instead of asserted. ESLint adds a type-aware layer on `src/` and `evals/` (`no-floating-promises`, `no-misused-promises`, `await-thenable`) (#220).
- The `.webm` integration case skips when ffmpeg lacks libvpx, instead of failing (#246).

## [0.44.0]

### Security

- Output paths are confined (#221). A relative `output` (or `sample_frames` `outputDir`) resolves under the tool's `SCREENCAST_HOME` subfolder instead of the server's working directory. When the client sends workspace roots, or the new `SCREENCAST_ALLOWED_DIRS` (`;`-separated) is set, an explicit output outside `SCREENCAST_HOME`, those roots, and those folders is refused with an error naming the allowed folders; roots are re-read on `roots/list_changed`, and junctions or `..` cannot step outside. With neither, any writable path is still accepted. `doctor` reports the folders in effect as `storage.allowedOutputDirs`.

### Added

- Opt-in capture consent (#222). With `SCREENCAST_CONFIRM_CAPTURE=1`, `start_recording`, `screenshot`, `find_text` on a live target, and `wait_for_change` first ask the user through MCP elicitation, showing the matched window, duration, audio source, and output path. Declining, cancelling, or no answer within 5 minutes captures nothing, and a client without elicitation is refused rather than captured silently.
- ffmpeg warnings as MCP log messages (#222). The server declares the `logging` capability: a recording's ffmpeg warnings (each distinct line once), dropped-frame counts (at most every 10 s), warnings from edit jobs that still succeeded, and a recording that ends on its own arrive as `notifications/message`, filtered by the client's `logging/setLevel`.
- Server `instructions` with the record, look, edit workflow and a redact-before-sharing note, sent once at initialize so tool descriptions can stay short (#214).
- `SCREENCAST_TOOLSETS` loads only the tool groups an agent needs (`capture`, `watch`, `edit`, `produce`, `audio`; `doctor` and `get_media_info` are always on). Unset or `all` keeps every tool; unknown names are ignored and reported by `doctor`, which also lists the enabled toolsets (#214).

### Changed

- Tool and parameter descriptions are trimmed: the default `tools/list` drops from about 83 KB to about 71 KB, and `capture` alone is about 16 KB. A test fails if the default list grows past 74 KB (#214).
- Overlapping tools point to each other (`trim`/`clip`/`pipeline`, `convert`/`export_gif`/`compress`/`export_preset`, `concat`/`xfade_transition`/`assemble_highlights`); `clip` no longer claims `trim` stream-copies by default. `mcp-tools.json` lists each tool's toolset, and its descriptions match the server again (#214).
- The new settings are exposed in the Claude Desktop bundle and `server.json`, and listed by `doctor` (#214, #221, #222).

## [0.43.0]

### Added

- `list_targets`: the desktop, each monitor (bounds, DPI scale, primary), and each visible window (title, exe, pid, hwnd, bounds, minimized, cloaked, and whether gdigrab and `wgc` can capture it), topmost first, each with a `target` string (`window:hwnd=<handle>` for windows) that `screenshot` and `start_recording` accept as-is. Filter with `exe`, `titleContains`, or `capturableOnly` (#213).
- `doctor`: the ffmpeg and ffprobe in use (path, version, whether it is FFmpeg 8+), the filters that gate tools, the `gdigrab` and `dshow` devices, Windows OCR, `SCREENCAST_HOME`, and the settings in effect, with a `problems` list naming each fix (#195).
- The Claude Desktop bundle and the MCP Registry entry expose every documented environment variable (Whisper model, recording cap, job timeout, retention, PowerShell timeout). The bundle has an icon, and each release attaches an unversioned `screencast-mcp.mcpb`, so `releases/latest/download/screencast-mcp.mcpb` is a stable link (#216).
- Issue forms, a PR checklist, and CODEOWNERS (#194). Who it's for, a "Why not just OBS / Playwright / a screenshot MCP" comparison, and a visible license in the README and on the docs site (#196). A release policy and a Path to 1.0 in CONTRIBUTING and ROADMAP (#219).

### Changed

- Every tool registers with `registerTool` and carries a title and annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), so clients can auto-approve read-only tools and confirm ones that can overwrite a file. Tools with a JSON result declare an `outputSchema` and return `structuredContent` alongside the JSON text; `mcp-tools.json` mirrors the titles and annotations (#212).
- The README states the FFmpeg 8 requirement up front (#195). The npm package ships only `dist/**/*.js`, without type declarations, source maps, or comments (1.82 MB to 1.18 MB unpacked, 334 to 96 files) (#195).
- GitHub Release notes are the version's CHANGELOG section. Docs, CI, and chore-only changes no longer bump the version or publish (#219).
- AGENTS.md describes the real layout and is the source CLAUDE.md and `.cursorrules` point to; the ROADMAP is regrouped as Shipped / Now / Next / Not planned (#193).

### Fixed

- The VS Code install command on the Connect page works in cmd.exe and Windows PowerShell 5.1 as well as PowerShell 7, and there is a one-click install link (#217).
- The docs hero no longer floods screen readers while scrubbing, workflow GIFs show a still frame under reduced motion, and the site accent matches the REC identity (#224).
- The Code of Conduct points to a working reporting channel, and agent docs no longer reference a nonexistent `src/providers` (#193, #194).

## [0.42.0]

### Added

- `callout`, `title_card` and the pipeline `callout` step take an optional `fontFile` (a path, or a file name in `C:\Windows\Fonts`). Results list `fallbackFonts` and `warnings` (#231).
- `player_frames` returns `intervalSec` and `sceneFrames`; the player shows the sampling interval and marks scene-change frames on the timeline (#232).

### Changed

- The review player script moved to `assets/ui/player.js` (inlined when served) and is now linted and tested in jsdom, alongside ffmpeg-backed `player_frames` tests (#243).

### Fixed

- `callout`, `title_card` and pipeline callouts no longer draw CJK, emoji, Arabic, Indic and other non-Latin text as blank boxes while reporting success. Text is checked against the font's character map, and characters the bundled Inter lacks fall back to a Windows system font that covers them (Yu Gothic, Microsoft YaHei, Malgun Gothic, Nirmala UI, Segoe UI, Segoe UI Emoji, ...); any character no font can draw comes back in `warnings` (#231).
- Review player frames are labelled with their real timestamps instead of half an interval late, and scene-change frames are sampled on top of the even grid, so a brief dialog or pasted token in a long recording shows up (#232).
- The review player works by keyboard and screen reader: the timeline and trim handles are sliders (arrows, Page Up/Down, Home/End, announced timecodes), redaction boxes can be typed as x/y/w/h, focus is visible, and a cancelled pointer drag no longer leaves a draft box (#243).
- `start_recording` with `events: true` honours `overwrite` for the `.events.jsonl` and `.events.raw` siblings instead of replacing or appending to an existing log (#185).
- A crashed server whose pid was reused by another process no longer leaves its recording "recording" forever: records store the server's start time and image name, and boot-time reaping checks both (#185).
- Session registry lock: a stale lock that cannot be moved is waited on instead of retried in a tight loop, and a holder only ever deletes its own lock (#185).
- `find_text` caps the query at 500 characters and runs regex queries with a 1 s budget, so a catastrophic pattern such as `(a+)+$` fails the call instead of freezing the server (#185).

## [0.41.0]

### Changed

- `convert` to WebM encodes VP9 with `-deadline good -cpu-used 4` instead of libvpx's slowest default, several times faster (#189).
- GIF and WebP exports never upscale: a clip narrower than the requested width keeps its own width (#189).
- `burn_subtitles` keeps an `.ass`/`.ssa` file's own styling unless a `style` is passed (#189).

### Fixed

- Video and audio stay the same length on variable-frame-rate input (#186). `zoom` (and `pipeline` zoom) makes the input constant-rate at the source fps before zoompan, so a sped-up pipeline stream or a VFR recording no longer comes out the wrong length; `cut_idle` shifts each kept frame back by the cut time before it instead of renumbering frames at a constant rate; and `speed` writes its last atempo stage to six decimals, which removes ~0.9 s of drift over 10 minutes at 1/3 speed. An integration test covers a VFR fixture through all three.
- Edit-job lifecycle (#237): passes that decode a whole input (sample_frames fps mode, find_text clip scans, speed, cut_idle, pipeline) size their timeout from the input, not a fixed 5 to 10 minutes or the output's length, and every ffmpeg pass in the tools (transcribe, normalize and denoise measuring, cut_idle and scene scans, zoom analysis, frame grabs) stops when its request is cancelled.
- A server shutdown cancels running edits and deletes their `.partial` files before exiting, instead of leaving invalid partials behind (#237).
- The session registry no longer writes without its lock when another server instance holds it: a write waits up to 15 s with backoff, then fails with a clear error, and a stale lock is taken over only from a dead owner (or after 30 s, for recycled pids), by renaming it aside and re-checking. The cross-process registry test no longer flakes (#235).
- `get_session`, `list_sessions`, `read_events` and the session resources see recordings started or stopped by another server instance, and an update writes only the fields it changed, so a stale copy can no longer overwrite a newer `endReason` or events summary (#235).

## [0.40.0]

### Changed

- `stop_recording` no longer opens the review player in MCP Apps hosts, so stopping a recording never decodes the whole file for a review nobody asked for. Pass the stopped session's id to `review_recording` to open it (#242).
- `player_frames` is listed only to clients that advertise MCP Apps (the `io.modelcontextprotocol/ui` extension). Other clients ignored its app-only visibility and could pull up to 300 images into the model (#242).

### Fixed

- `zoom`, `pipeline` zoom, and `cut_idle` no longer fail past ffmpeg's expression limits (#225). Zoom built one nested `if()` per keyframe and failed from about 50 keyframes, which clicks mode reached with 25 clicks; `cut_idle` failed from 100 cuts. Both now build grouped sums that parse at any length, and a filter graph longer than 8,000 characters is passed to ffmpeg in a file (`-/vf`, FFmpeg 7+), so 100 keyframes or 200 rings no longer exceed Windows' 32,767-character command line. An integration test renders 300 keyframes, 200 rings, a 100+ keyframe clicks plan, and 200 cuts.
- `zoom` auto planning streams the analysis frames and keeps only the previous one, instead of buffering the whole decode (about 1.6 GB for an hour) (#241).

## [0.39.0]

### Added

- Tool-layer tests that drive the server through a real MCP client over an in-memory transport (#192). They check that the registered tools match `mcp-tools.json` (now in every CI run, so a tool missing from the manifest fails CI), that every tool answers invalid arguments with an `isError` result, and that `screenshot`, `start_recording`, `find_text`, and `wait_for_change` report missing, minimized, cloaked, and off-desktop targets cleanly. A handler test also checks that `start_recording` kills its capture when the session registry cannot be written (#207).
- The Windows CI leg runs the ffmpeg integration suite against FFmpeg 8 (a pinned, checksum-verified gyan.dev build, cached), runs the `transcribe` whisper test with a cached model, and runs a capture smoke test: a full-desktop `screenshot` and a 2 s gdigrab recording (#192).
- CodeQL code scanning for JavaScript/TypeScript on pushes, PRs, and weekly (#191).
- A `main protection` ruleset blocks force pushes and deletion of `main`; `.github/workflows/README.md` records the workflows and repository rules (#218).

### Changed

- Releases wait for CI. `release.yml` runs only after a green CI run on `main` and tags exactly the commit CI tested, and `publish.yml` builds that tag rather than whatever `main` is by then, so every tag's npm package and registry entry come from the tag's own commit. A late release of an older version no longer moves the floating tags, the GitHub "latest" release, or npm's `latest` tag (#190).
- Workflow hardening (#191): every action is pinned to a commit SHA, npm in the publish job is pinned to major 11, and each workflow grants permissions per job. The leftover label-sync workflow, which labeled paths that do not exist and failed on fork PRs, is replaced by `actions/labeler` on `pull_request_target`, which never checks out PR code.
- Tool registration moved from `src/index.ts` to `src/server.ts` (`createServer()`), so tests can build the server without stdio.

## [0.38.0]

### Added

- `find_text` `scanEverySec` (with `maxFrames`) reads a frame every N seconds across a whole video, so a secret shown at any moment is found. Each match carries its time, and `redactRegions` carry a `start`/`end` window spanning the samples on either side. The `bug-repro-clip` prompt now scans the whole clip instead of one frame (#204).
- `SCREENCAST_RETENTION_DAYS` deletes screenshots, frames, and leftover raw event logs older than that many days when the server starts. Recordings and edits are never deleted automatically (#209).
- `find_text` and `wait_for_change` take `keep: true` to keep their capture on disk and return its path (#209).
- A Privacy section in the README covers what is stored and where, what the event log records in each mode, and how to delete it (#215).

### Changed

- **The event log no longer records per-key timing.** Typing is logged as `typing` bursts, a start and a length on a 0.5 s grid, in both modes; `key` events now only name shortcuts in `keys: "shortcuts"` mode. The `read_events` summary counts `shortcuts` and `typingBursts` instead of `keys` (#210).
- `find_text`, `wait_for_change`, and `screen_diff` no longer leave their captures on disk by default. `find_text` and `wait_for_change` return `screenshotPath` only with `keep: true` (#209).
- The privacy claim is now precise in the README, the docs site, and the `.mcpb` description: the server makes no network requests, and what a tool returns to your agent goes to your model provider (#215).

### Fixed

- Redaction no longer under-covers silently (#204):
  - Media info reports the displayed size of a rotated video, so redact, crop, and pipeline coordinates match the frame ffmpeg actually filters.
  - Blur uses a radius of at least 8 px (where the region allows it), applied three times, and pixelate uses blocks of at least 16 px; a thin text line used to get a readable radius-4 blur or 4 px blocks.
  - `pipeline` refuses a `redact` step after `zoom`, which moves content out from under a fixed box, and encodes a redacting pipeline at high quality, like `redact_region`.
  - Integration tests now check blur, pixelate, and box strength, per-region time windows, and a rotated input on real output pixels.
- `find_text` regex queries also match through `_`/`-` misreads, so the documented `sk-|ghp_|api.?key` pattern finds a `ghp_` token that OCR read as `ghp-` (#236).
- The event log helper no longer writes to disk inside its input hooks, which could make Windows silently remove them. It now releases keys whose key-up went to the lock screen or an elevated window, and treats Ctrl+Alt+key that types a character on AltGr layouts as typing. It also writes out its buffer on stop instead of being killed. Gaps (a removed hook, input it could not see, or a stalled or stopped helper) become `gap` events, and `read_events` reports them with `truncated: true` (#210).

## [0.37.0]

### Added

- `wait_for_change` and live-target `find_text` return `origin`, the desktop position of the returned screenshot, so its boxes can be converted to screen coordinates (#233).
- `SCREENCAST_PS_TIMEOUT_MS` overrides the PowerShell helper timeouts (#183).

### Changed

- `wait_for_change` `regions` are now in the screenshot's pixels, matching `find_text` and `screen_diff`. They used to be desktop coordinates, so a box drawn on the returned screenshot missed whenever the target wasn't at (0,0). Add `origin` to get the old values (#233).
- `screen_diff` and `wait_for_change` analyse frames at about a quarter of the source width (320 to 1600 px) instead of a fixed 320 px. A small change such as a 100x16 label is now detected on 4K monitors and multi-monitor `full` targets too (#234).

### Fixed

- `window:` targets no longer match cloaked windows (a suspended Settings app, a window on another virtual desktop) for screen capture. A visible match always wins; a cloaked-only match fails with a clear error, and `backend: "wgc"` can still capture it, with a warning (#227).
- `screenshot` and `find_text` with `backend: "wgc"` repaint the window while they wait, so an idle or covered window returns a frame in about a second instead of failing after 20 s (#228).
- The PowerShell helpers that list monitors and windows and run OCR now time out (20 s, or 60 s for OCR) with a clear error instead of hanging the tool, and each OCR WinRT call has a finite wait (#183).
- Settle mode in `wait_for_change` also compares each frame with the start of the quiet stretch, so slow progress such as a creeping progress bar no longer reads as settled (#234).
- `screen_diff` maps boxes onto `b` per axis, so they land on the change when the two images have different aspect ratios (#211).

## [0.36.0]

### Added

- `endReason: "window_closed"`: a `backend: "wgc"` recording that ends because
  the window closed is now reported as such, instead of as hitting its
  `maxDurationSec` cap. A clean exit counts as `max_duration` only once the
  cap could have been reached (#240).

### Changed

- `maxDurationSec` and `SCREENCAST_MAX_RECORDING_SEC` are capped at 604800
  (7 days); use 0 for no cap. A larger value overflowed Node's timer, so a
  WGC recording stopped almost at once (#184).

### Fixed

- A second `stop_recording` for the same session (an agent retry, or
  shutdown racing a stop) force-killed ffmpeg while it was finalizing,
  leaving a truncated file. It now waits for the first stop and returns the
  same result (#181).
- Stopping a WGC recording from another server instance (or reaping it at
  boot) marked it stopped while it kept recording, because only `ffmpeg.exe`
  was accepted as the recorder process. Sessions record their process image,
  WGC recordings finalize gracefully through a stop file, and a stop that
  leaves the process running reports an error (#182).
- The WGC recorder left its ffmpeg and the repaint PowerShell running when
  it failed. Every exit path now kills all of its children, and the repaint
  loop also exits when the recorder is gone (#208).
- A failed session-registry write (a full disk, a locked `sessions.json`)
  inside a recording's exit handler or event-log finalizer could crash the
  server. Those writes are now logged instead. If the session record cannot
  be created at all, the capture is stopped rather than left unreachable.
  An uncaught exception now stops every recording before the server exits
  (#207).
- Shutdown after a client disconnect could crash on a stdout `EPIPE` from a
  resource-list notification, leaving ffmpeg running. Notifications stop once
  shutdown starts, and stdout errors are handled (#229).

## [0.35.0]

### Changed

- `concat` probes its inputs. Inputs that differ in codec, size, pixel format,
  frame rate or audio layout used to give a broken file that still exited 0.
  They are now re-encoded with hard cuts, at the first input's size and frame
  rate (#206). So are inputs that hold frames hidden behind an edit list,
  which a stream copy would carry into the joined file (#203). Matching inputs
  are still stream-copied. The result reports `mode` (`copy` or `reencode`)
  and the `reason`.
- `get_media_info` also reports `videoDurationSec`, `pixFmt`, `videoFrames`,
  `sampleRate` and `channels`.

### Fixed

- `xfade_transition` and `assemble_highlights` took each clip's length from
  the container, which is its longest stream. When a clip's audio ran longer
  than its video, the next clip's video was dropped or later audio drifted.
  Offsets now use the video stream's length, and each audio track is padded or
  trimmed to match (#205).
- Edit tools failed on `.webm` input with "Nothing was written into output
  file", because they wrote H.264/AAC into WebM. The default output is now
  `.mp4` for any container that cannot hold those codecs, and an explicit
  `.webm` or `.gif` output path is refused with a clear message (#187).
- `normalize_audio` and `denoise` to an audio-only output (`.wav`, `.mp3`,
  `.m4a`) from a video input failed. They now drop the video (#187).
- `overlay` took the overlay's audio and length when it had more channels or
  ran longer. It now keeps the base video's audio and length (#188).
- `overlay` with a video and a `start` time showed a frozen last frame. The
  overlay's clock now starts at `start`, so it plays from its first frame
  (#230).
- `xfade_transition` dropped all audio when only one clip had a track. The
  silent clip now gets matching silence (#188).
- The `vertical_reel` export wrote 96 kHz audio. Exports now always resample
  to 48 kHz after loudness normalization (#188).
- A `blur` redaction of a region smaller than 8 px failed in libx264. The
  chroma plane now gets its own, smaller blur radius (#188).

## [0.34.0]

### Changed

- `trim` re-encodes by default, so the cut is frame-exact and nothing from
  before `start` stays in the file (#203). A stream copy kept the whole GOP
  before `start`, hidden only behind an MP4 edit list, so players and tools
  that ignore edit lists still showed the "removed" content. Pass
  `exact: false` for the old fast stream copy. A re-encoded `.webm` input is
  written as `.mp4`.
- Recordings get a keyframe every 2 seconds (`-g`), so a stream-copy cut snaps
  close to the cut point (#203).

### Fixed

- `wait_for_change` with `target: "full"` failed every time with "No monitors
  found." The `full` target now resolves with the live monitor list (#180).
- Recording `full` on a virtual desktop with an odd width or height (offset
  monitors) failed immediately. It now records an even-sized region of the
  desktop (#226).
- `compress` with an odd `maxWidth` failed with a libx264 "not divisible by 2"
  error. The width cap now rounds down to even (#239).
- A `%` in an output directory or file name was read as an image-sequence
  pattern, so ffmpeg failed or the returned path did not exist. Sequence
  patterns escape it, and single-image outputs pass `-update 1` (#238).

## [0.33.2]

### Changed

- Docs home page:
  - **Viewfinder in the hero.** Real frames from the REC 06 recording, made with
    `sample_frames` and packed into one sprite per version.
    - Drag along the strip (or use the arrow keys) to scrub. The
      `sample_frames` call for that frame updates underneath.
    - Markers show where `mode: "scenes"` picks a frame (3.2 s) and where
      `read_events` logged the click (3.18 s). A toggle switches to the
      `zoom` output.
    - The first time it comes into view, the playhead runs up to the click
      once; not with reduced motion.
  - **Tool finder.** A search box over the 41 tools that filters the tables as
    you type.
  - The all-caps eyebrow and the arrows on the hero links are gone.
- Every page: the HUD timecode follows the scroll position, landing on each
  chapter's own timecode mark, and a track under the HUD fills as you scroll,
  with a tick at each chapter.

## [0.33.1]

### Changed

- README, ready for first-time visitors:
  - a Quick start right under the demo (requirements, one line per client, a
    first prompt to try);
  - a highlights list, and a configuration table of the environment variables;
  - the `window:exe=` / `window:hwnd=` targets, links to all seven workflows,
    an updated project structure, and a plain-language license note;
  - npm and MCP Registry badges.
- Docs site:
  - the home page hero leads with the Claude Code command, links to the other
    clients and the workflows, and shows the click-zoom demo;
  - fonts are self-hosted (SIL OFL) and preloaded, removing the layout shift on
    load and the request to Google Fonts;
  - a 1200x630 social card (`og:image`, `summary_large_image`) on every page,
    structured data on the home page, a sitemap, and a 404 page;
  - client tabs no longer flash every panel before the script runs.
- npm: `package.json` description, homepage (the docs site), and keywords; the
  MCP Registry description matches.
- `scripts/build-docs-pages.mjs` (the recipe and Connect page generator) is now
  in the repo.

### Added

- Tests that the README states the real tool count and documents every tool,
  and that the sitemap lists every page.

## [0.33.0]

### Added

- Review player, an MCP Apps view (#128). In clients that support MCP Apps,
  `stop_recording` and the new `review_recording` show an inline player:
  - scrub the recording frame by frame, or play it as a flipbook;
  - drag trim handles;
  - draw redaction boxes over anything secret.

  Export runs the person's choices as one `pipeline` call (redact, then trim)
  and tells the agent what was exported through `ui/update-model-context`.
  "Review the result" opens the exported file in the player.
  - The player is the `ui://screencast/player` resource
    (`text/html;profile=mcp-app`), a self-contained ASCII page in
    `assets/ui/`. It uses the site's REC look, follows the host's light or dark
    theme, and loads nothing from outside, as the host's CSP requires.
  - Frames arrive as JPEGs from `player_frames`, a tool visible only to the
    app. No local web server is started, so output stays local.
  - Clients without MCP Apps see the same results as before;
    `review_recording` returns the video's details there.

## [0.32.0]

### Added

- `start_recording` `backend: "wgc"` (#113) records one window's own surface
  through Windows Graphics Capture (FFmpeg 8+ `gfxcapture`, by window handle).
  The window keeps being recorded while it is covered by other windows, moved,
  or in the background. The frame is its client area.
  - `gfxcapture` only emits a frame when the window presents, and ffmpeg holds
    the newest frame back until another arrives. A static window therefore gave
    no frames at all and ignored the graceful stop. A small recorder process
    (`dist/wgcRecorder.js`) now:
    - repaints a 1x1 pixel area of the window every 200 ms (with erase, which
      covered windows need);
    - keeps the latest frame and writes it to the encoder at the requested fps;
    - stops on `q` like ffmpeg, so `stop_recording`, `maxDurationSec`, crash
      detection, and the input event log work unchanged.
  - Results and sessions report `backend`. Audio is not supported with `wgc`
    yet; gdigrab stays the default.
- Window enumeration reports each window's client-area origin, which maps the
  input event log onto a `wgc` recording.

## [0.31.0]

### Added

- Game-Systems media-layer spec (#107):
  - `export_preset` `steam_trailer`: 1920x1080, H.264 High, padded 5.5 Mbps CBR
    (stays above Steam's 5 Mbps floor), AAC 48 kHz stereo normalised to -14 LUFS,
    faststart.
  - `export_preset` `vertical_reel`: 1080x1920 with the footage centred over a
    blurred, filled copy of itself, audio normalised to -14 LUFS.
  - Both work as `pipeline` export steps too.
- Window targets that don't rely on the title (#107, #113):
  `window:exe=Code.exe` picks that app's topmost window, and
  `window:hwnd=0x1A2B` one exact window, for every tool that takes a target.
  Window enumeration now reports each window's executable.
- An escaping fixture for UNC paths, completing the spec's escape table.

## [0.30.1]

### Added

- A demo in the README and on the docs home page (#90): the REC 06 click-zoom
  GIF, made with the tool. The README image uses an absolute URL so it also
  renders on npmjs.com.

### Changed

- The README header lists the current tool count (thirty-nine). The note no
  longer promises cross-platform capture.

## [0.30.0]

### Added

- `pipeline` (#125): run several edits as one ffmpeg process. `steps` take the
  same options as their tools (`trim`, `crop`, `scale`, `speed`, `redact`,
  `callout`, `reframe`, `zoom` with keyframes), optionally ending in
  `export_preset` or `export_gif`. That means one re-encode instead of one per
  edit, no intermediate files, and a JSON recipe that can be saved and re-run.
  - Frame size, fps, and duration are tracked through the chain, so each step
    is validated against the frame it actually receives; times in a step are
    on the timeline as it is at that step.
  - A leading `trim` becomes an input seek; a later one uses trim/atrim. Audio
    follows trims and speed changes.
  - An `export_gif` tail renders a high-quality mp4 stage, then runs the
    size-budget ladder.
  - `dryRun` returns what each step became and the fused ffmpeg command.
- Workflows recipe REC 07, "The whole edit in one call": the REC 01 bug-repro
  chain as one pipeline call.

### Changed

- The crop, scale, redact, callout, zoom, and export_preset builders now expose
  their filter fragments, and `export_gif`'s size ladder is a shared utility,
  so `pipeline` and the standalone tools share one implementation. The
  standalone tools' output is unchanged.

## [0.29.0]

### Added

- `zoom` follows clicks (#119). Without keyframes, `follow: "clicks"` plans zooms
  from the recording's input event log (#118). It is the default (`auto`) when
  the log has in-frame clicks. The camera arrives on each click as it happens,
  pans between clicks less than `holdSec` apart (skipping clicks already well
  inside the view), and zooms back out `holdSec` after the last one.
  `follow: "changes"` keeps the screen-change planner; `events` points at a log
  explicitly.
- `highlightClicks` draws an expanding, fading ring at each click
  (`highlightColor`, default `#FF4545`). Rings are drawn before the zoom, so
  they move with it.
- Workflows recipe REC 06, "Zoom toward every click", with a before/after GIF
  from a real run.

## [0.28.2]

### Fixed

- Publishing: the "already in the MCP Registry" check uses the per-name
  versions endpoint. Registry search misses names containing a slash, so a
  re-run would have tried to publish a duplicate version.

## [0.28.1]

### Fixed

- Publishing: npm releases now go out through npm trusted publishing (GitHub
  OIDC, with provenance). The MCP Registry step waits until npm serves the new
  version, and runs whenever the registry lacks the version, so a re-run also
  repairs a release whose listing failed. 0.28.0 was published to npm but not
  listed because the registry checked npm too early.

## [0.28.0]

### Added

- Input event log (#118). `start_recording { events: true }` writes
  `<recording>.events.jsonl` beside the video: mouse clicks (down/up per button),
  scroll, cursor positions sampled every 33 ms, and key presses. Each event
  carries its time on the video's clock (aligned to gdigrab's first-frame
  timestamp; a click shows up within about a frame) and its position in video
  pixels, flagged `inFrame` when the cursor was inside the recorded area.
- `read_events`: read a slice of the log by session or path, filtered by time
  range, type, and `inFrameOnly`. For example, `types: ["down"]` lists the clicks
  to sample frames at or zoom toward.
- Keys are never logged as text. `keys: "masked"` (default) records only that a
  key went down; `keys: "shortcuts"` also names Ctrl/Alt/Win chords such as
  `Ctrl+S`. Plain typing, Shift+letter, and AltGr characters stay masked. The
  hook helper runs only for that recording and exits with it or with the server.
  The threat model covers the log.

## [0.27.3]

### Added

- Workflows on the docs site (#129): five recipe pages (bug-repro clip for a PR,
  README demo GIF, agent UI verification loop, social clip, reviewing a long
  recording), each with an example prompt, the tool calls it makes, and the real
  output from an end-to-end run. Plus a Connect page with setup for Claude Code,
  Claude Desktop, Cursor, and VS Code. Linked from the README and the home page.
- A docs test that every relative link and image on the site resolves, and that
  recipes name only registered tools.

### Changed

- The site's styles and script moved into shared `docs/site.css` and
  `docs/site.js`.

## [0.27.2]

### Fixed

- `window:<title>` captures the window's visible frame. Bounds came from
  `GetWindowRect`, which on Windows 10/11 includes an invisible resize border of
  about 8 px a side, so every window capture was edged with a strip of whatever
  was behind the window. Bounds now come from `DWMWA_EXTENDED_FRAME_BOUNDS`.

## [0.27.1]

### Fixed

- PowerShell output is now read as UTF-8. It used to come back in the console's
  OEM code page, so a window title with "é" or "—" no longer matched
  `window:<title>`, and `find_text` failed with "Bad control character" when the
  screen showed symbols such as "•" or "→".

## [0.27.0]

### Added

- **`zoom` tool** (#119). It adds smooth Screen Studio-style zoom-and-pan.
  Keyframes are source rectangles reached by a time (or `full: true` to
  zoom out). Between keyframes the view holds, then eases into the next over
  `transitionSec` (smoothstep). Without keyframes, it plans them from where
  the screen changed, using the same cell-grid differ as `screen_diff`: it
  zooms into localised changes (up to `maxZoom`, default 2.5×), stays for
  `holdSec` after activity stops, and treats a whole-screen change as a cue
  to zoom out rather than in. `dryRun` returns the plan to adjust and pass
  back. Rendering uses `zoompan` on a 2× upscale (sources up to 1920 wide),
  so positions don't judder. A `scale` + `crop` chain cannot animate this:
  `crop` reads its input size once, so a per-frame `scale` leaves it
  cropping the top-left corner.

## [0.26.1]

### Changed

- **The publish workflow supports npm trusted publishing.** With the
  repository variable `NPM_TRUSTED_PUBLISHING=true` (after configuring trusted
  publishing for this repo and `publish.yml` on npmjs.com), npm authenticates
  with GitHub OIDC: no token to expire, no one-time password. Publishing has
  failed since 0.11.0, first with an expired token (`E404`) and then with a
  2FA-protected token (`EOTP`, which CI cannot answer). An `EOTP` failure now
  prints exactly what to configure. The token path still works when the
  variable is unset.

## [0.26.0]

### Added

- **`cut_idle` tool** (#122). It removes dead air: stretches where the
  screen is frozen (`freezedetect`) and, when there is audio, also silent
  (`silencedetect`). Only stretches of at least `minIdleSec` (default 2) are
  cut, with `keepSec` (default 0.4) kept at each edge, in one
  `select`/`aselect` pass with regenerated timestamps. Speech over a still
  screen is kept unless `useAudio: false`. `dryRun` reports the cuts and the
  time saved without writing anything. Measured: a 4 s frozen, silent gap in
  an 8 s clip became 4.8 s, with audio and video ending within one frame.

## [0.25.0]

### Added

- **`transcribe` tool** (#120). It transcribes a recording's speech to an
  SRT file locally with FFmpeg 8's `whisper` filter (whisper.cpp; nothing
  leaves the machine). Pass a whisper.cpp model file as `model` or set
  `SCREENCAST_WHISPER_MODEL`; no model is bundled. Whisper's raw SRT numbers
  cues from 0 and lets them overlap, so cues are renumbered from 1, sorted,
  and clipped to end when the next begins. Builds without `whisper`, a missing
  model, and silent input each get a clear message with what to do.
- **`burn_subtitles` tool** (#120). It burns an SRT or ASS file into the video
  with libass and the bundled Inter font. Styles: `clean` (an outlined line)
  and `social` (large bold text on a dark box, raised clear of app UI).

### Changed

- Internal: `hasFilter()` probes once whether ffmpeg has a filter (`whisper`,
  `subtitles`), so tools can explain a missing capability up front.
- Tests: the integration helper `regionLuma` now takes a true average. Its
  1×1 downscale used ffmpeg's default scaler, which samples sparsely and
  missed thin text.

## [0.24.0]

### Added

- **One-click Claude Desktop bundle** (#127). Each GitHub release now has a
  `screencast-mcp-<version>.mcpb` attached. Open it, or drag it into Claude
  Desktop's Settings > Extensions, to install with no JSON editing.
  `scripts/build-mcpb.mjs` stages the same files the npm package ships plus
  production dependencies, generates `manifest.json` (MCPB spec 0.3) from
  `package.json` and `mcp-tools.json`, and packs it with a pinned
  `@anthropic-ai/mcpb`. Optional settings: output folder, `ffmpeg.exe`, and
  `ffprobe.exe` (if they are not on PATH). A missing ffmpeg already returns an
  install hint (`winget install Gyan.FFmpeg`). The bundle is attached by the
  release workflow and doesn't depend on npm publishing. CI builds it on every
  PR.

## [0.23.0]

### Added

- **MCP prompts** (#126). Four ready-made workflows that clients show as slash
  commands: `bug-repro-clip`, `demo-gif`, `verify-ui-change`, and
  `review-recording`. Each spells out the tool sequence for the job (for
  example: wait for the screen to settle before diffing). A test checks that
  every tool a prompt names exists.
- **MCP resources** (#126). `screencast://sessions`,
  `screencast://sessions/{id}`, and `screencast://sessions/{id}/poster` (a
  JPEG frame from the middle of the recording), so clients can list, read,
  and attach recordings without a filesystem tool. The session store now
  notifies listeners after each write, and the server sends
  `resources/list_changed` when a recording starts or stops.

## [0.22.0]

### Added

- **`normalize_audio` tool** (#123). It brings a recording's loudness to a
  delivery target with two-pass EBU R128 `loudnorm` (measure, then a linear
  correction from the measurement): `youtube` (−14 LUFS, default), `podcast`
  (−16), `broadcast` (−23), or any LUFS value. Video is stream-copied, and
  the output codec follows the container (PCM for `.wav`, MP3 for `.mp3`,
  else AAC at 48 kHz). The result reports loudness before and after; in
  testing every target was hit within 0.05 LU. Silent or audio-less inputs
  get a clear error.
- **`denoise` tool** (#123). It reduces steady background noise (fan, hum,
  hiss) with `afftdn` at `light` / `medium` / `strong`. afftdn only removes
  noise it thinks is below its noise floor, so a fixed floor left real noise
  untouched (white noise at −25 dBFS: no change). The tool measures the
  file's floor first (10th-percentile RMS of 100 ms windows) and sets afftdn
  5 dB above it. Measured: steady noise cut 12–20 dB, a tone mixed with noise
  kept within 0.3 dB. Larger offsets removed a little more pink noise but
  started eating the wanted signal.

## [0.21.0]

### Added

- **`callout` tool** (#121). It draws timed annotations over a video: boxes
  (outlined or filled), text labels (bundled font, optional dark panel), and
  arrows at any angle, each shown between `from` and `to` seconds, with later
  items on top. ffmpeg cannot draw lines, so each arrow is rendered as a
  transparent shaft-plus-head image (`geq`), rotated to its angle, and
  overlaid centred on its midpoint.

### Fixed

- **`title_card` drew a blank card when the text contained `%`.**
  `drawtext` treats `%` as the start of an expansion sequence (`%{…}`); a
  stray one made it draw nothing at all, with only a warning. All user text
  (title cards, callout labels, contact-sheet timecodes) now renders with
  `expansion=none`. The #87 title-card test checked only the output's size
  even though its text contained `100%`; it now checks that text is actually
  drawn, and fails without this fix.

## [0.20.0]

### Added

- **`backend: "wgc"` for window stills** (#113). `screenshot` and
  `find_text` can capture a `window:` target's own surface through Windows
  Graphics Capture (FFmpeg 8+ `gfxcapture`), selected by window handle, so a
  window covered by another one still comes out as itself. (Tested: a
  window fully covered by another came out as its own colour with `wgc`, and
  as the cover with gdigrab.) The window enumeration now records each
  window's handle. Without `gfxcapture`, the call fails with a clear message.

### Notes

- Recordings and `wait_for_change` stay on gdigrab. `gfxcapture` only emits
  a frame when the window repaints. On a static window, a recording stalls:
  ffmpeg ignores the graceful-stop `q` and the file comes out empty. Stills
  are also slower (1-2 s against ~0.2 s), which is why `wgc` is opt-in.

## [0.19.0]

### Added

- **`find_text` tool** (#117). It reads text on screen (`target`) or in an
  image or video frame (`input`, `timestamp`) with the OCR engine built into
  Windows (`Windows.Media.Ocr`), with nothing to install. It returns every
  line with its bounding box, and with a `query` (plain or `regex`), each
  match boxed and the image inline with the matches outlined.
  `redact: true` adds padded rectangles to pass straight to `redact_region`.
  In testing, it found both secrets in a frame, `redact_region` covered them,
  and a re-check found nothing.
- Recognition runs two passes (2× and 4× upscales, capped at the engine's
  10,000 px limit) in one PowerShell process and merges them. Testing showed
  Windows OCR drops ALL_CAPS words joined by underscores (e.g.
  `OPENAI_API_KEY=sk-…`) at normal sizes and only reads them at 4×. Plain
  queries also tolerate the engine's usual misreads (`_` read as `-`, `I` as
  `l`, `O` as `0`), so `OPENAI_API_KEY` still matches `OPENAI-APl-KEY`.
- The threat model now points to `find_text` as an aid for finding secrets,
  and says plainly that OCR is best-effort.

## [0.18.0]

### Added

- **`wait_for_change` tool** (#116). Instead of guessing a sleep, an agent
  can wait until a target changes (`mode: "change"`: a dialog opened, a page
  responded) or stops changing (`mode: "settle"`: a build finished, a page
  finished loading). Each check is a ~0.2 s low-resolution grab, compared cell
  by cell. The result reports the outcome (`changed` / `settled` / `timeout` /
  `cancelled`), elapsed time, and the changed regions in screen coordinates,
  plus a screenshot of the final state inline. A timeout is a normal result,
  not an error, and cancelling the request stops the wait.
- **`screen_diff` tool** (#116). It compares two screenshots or frames and
  returns an SSIM score, the share of the image that changed, and bounding
  boxes of the changed areas in `b`'s pixel coordinates, plus `b` inline with
  those areas outlined in red. Useful for checking that a UI change happened,
  and only where expected.

## [0.17.0]

### Added

- **`export_gif` tool** (#124). It exports an animated GIF or WebP that fits
  a file-size budget (`maxBytes`, default 10,000,000 bytes, under GitHub's
  10 MB image limit), for PRs, issues, and READMEs. GIF uses a two-stage
  palette tuned for screen content (`stats_mode=diff`, sierra dithering,
  rectangle diff mode); WebP uses `libwebp_anim`. If an attempt is over
  budget, fps, width, and palette size / quality step down, skipping ahead
  in proportion to how far over it was (at most 5 encodes, never past the
  smallest step). The result reports the settings used and every attempt's
  size. If nothing fits, the smallest attempt is kept with a note.
  `start` / `duration` export just part of the video.

## [0.16.0]

### Added

- **`contact_sheet` tool** (#115). It tiles N timestamped frames of a video
  into one image, so an agent can see a whole recording in a single image read
  instead of N. Frames are spread evenly (`mode: "even"`, default 12) or taken
  at the scene changes (`mode: "scenes"`, reusing #114's scan). Each tile is an
  accurate seek, scaled to `tileWidth` (default 320) and labelled with its
  timecode in the bundled font. The sheet comes back inline. `poster: true`
  writes a single representative frame instead: ffmpeg's `thumbnail` filter
  picks it from 30 candidates spread across the video.

## [0.15.0]

### Added

- **Scene-change sampling** (#114). `sample_frames { mode: "scenes" }` returns
  only the frames where the screen changed, plus the opening frame, so an agent
  can review a mostly static recording without paging through identical frames.
  A fast pass on a 320 px copy scores every frame (`select='gt(scene,T)'`); the
  strongest changes, up to `maxFrames`, are then grabbed at full resolution and
  reported with their `frameTimes`. `sceneThreshold` (default 0.1, tuned for UI
  content) sets how big a change counts, and a `capNote` explains when changes
  were left out.
- **`dedupe` for fps sampling** (#114). `dedupe: true` runs `mpdecimate` so
  frames nearly identical to the previous one are dropped.
- `sample_frames` accepts an explicit `mode` (`fps` / `timestamps` /
  `scenes`). It defaults to whichever of `fps` or `timestamps` is given, so
  existing calls are unchanged.

## [0.14.3]

### Fixed

- **One server instance could undo another's session updates** (#55).
  `persist()` merged with the registry on disk, but every record in memory
  won, including other instances' records loaded at boot and never touched
  since. So if instance A had loaded B's live recording, and B then stopped
  it, A's next unrelated write flipped it back to "recording". Only records
  this instance created or changed now override the disk copy; everything
  else is taken from disk, and the in-memory view is refreshed after each
  write.
- **Registry writes are now locked across processes** (#55). Read-merge-write
  runs under an `O_EXCL` lockfile (`sessions.json.lock`, holding the owner's
  pid and a timestamp). A stale lock (dead owner, or older than 10 s) is taken
  over, and after 2 s of contention the write goes ahead with a warning rather
  than failing a recording. A test runs six processes writing 25 records each
  to one registry and checks none are lost.
- **Windows: registry writes could crash with `EPERM`.** Renaming the temp
  file over `sessions.json` failed while another process had it open. Reads
  now also take the lock, and the rename retries briefly on
  `EPERM`/`EBUSY`/`EACCES` (antivirus and indexers can hold the file
  momentarily). Re-creating a lock that is still "delete pending" (`EPERM`) is
  treated as busy rather than as a reason to write unlocked.

## [0.14.2]

### Fixed

- **`screenshot` is about 10x faster** (#88). A repeat screenshot went from
  about 2.6 s to about 0.25 s. Most of the time was not the PowerShell shim the
  issue suspected but gdigrab itself: stills were grabbed at `-framerate 1`,
  which makes ffmpeg wait about two frame intervals (~2 s) before writing the
  single frame. Stills now grab at 30 fps, which is pixel-identical and takes
  ~0.2 s.
- **Target resolution no longer blocks the server** (#88). The monitor and
  window queries ran PowerShell synchronously, so no other MCP message
  (including a cancellation or `list_sessions`) was handled meanwhile. They now
  run asynchronously; a `list_sessions` sent during a screenshot returns in
  ~1 ms instead of waiting. The monitor layout is also cached for 5 s
  (concurrent callers share one query; failures are not cached). Window
  positions are always queried fresh.

## [0.14.1]

### Added

- **MCP Registry listing** (#90). A `server.json` describes the server for the
  official MCP Registry, `package.json` gains the matching `mcpName`
  (`io.github.TMHSDigital/screencast-mcp`), and the publish workflow lists each
  new release in the registry right after the npm publish. It authenticates
  with GitHub OIDC (no secret) and uses a pinned, checksum-verified
  `mcp-publisher`. A test keeps `server.json` and `package.json` in sync.

## [0.14.0]

### Added

- **`exactTitle` for window targets** (#89). `screenshot` and
  `start_recording` accept `exactTitle: true`, which matches only a window
  whose title equals the given title (case-insensitive) and never falls back
  to a substring match. When nothing matches exactly, the error lists the
  windows that contain the title.

### Fixed

- **`start_recording` now reports which window it is recording** (#89). It
  used to drop the match, so an agent recording `window:Code` never learned it
  had matched, say, a chat window titled "Code review". Both capture tools now
  return `matchedWindow`, `matchCount`, `matchKind` (`exact` / `substring`),
  and the captured `region`, and add a `windowWarning` listing the candidate
  titles when the match was only a substring or several windows matched. The
  session record keeps `matchedWindow`, so `get_session` shows it too.

### Changed

- `screenshot`'s `region` for a window target is now just the rectangle
  (`x`, `y`, `width`, `height`); the match details moved to the top-level
  fields above.

## [0.13.0]

### Added

- **Progress notifications and cancellation for edit jobs** (#81). Every edit
  and produce tool now runs ffmpeg with `-progress pipe:1`. When the request
  carries a `progressToken`, progress is sent as MCP `notifications/progress`
  (0-100, whole-percent steps). Cancelling the request stops ffmpeg.

### Fixed

- **Long edits no longer hit a fixed timeout** (#81). Jobs used a hardcoded
  5-20 minute limit, so compressing or exporting a long recording could fail
  partway. The timeout now scales with the media's length (at least 10
  minutes, or 4x the duration; 30 minutes when the length is unknown), and
  `SCREENCAST_JOB_TIMEOUT_MS` overrides it.
- **A failed edit no longer leaves a truncated file behind** (#81). ffmpeg
  now writes `<name>.partial.<ext>`, which is renamed onto the output only on
  success and deleted on any failure, timeout, or cancellation. Before, the
  leftover file also made a retry to the same path fail with "Output already
  exists".
- **A killed ffmpeg is waited on before the call returns.** On a timeout or
  cancellation, `runCapture` rejected as soon as it sent the kill; on Windows
  the dying process still held its output open, so cleanup failed with
  `EPERM`. It now settles after the process exits (5 s grace).

## [0.12.0]

### Changed

- **Node.js 22 or newer is now required** (#86). Node 20 reached end of life
  on 2026-04-30. `engines.node` is now `>=22`, and CI tests Node 22 and 24
  (previously 20 and 22).
- **zod 4 and MCP SDK 1.32.2** (#86). zod 3 had a high-severity advisory
  (GHSA-mrhx-c7xc-m3w5, memory exhaustion validating oversized constrained
  collections) that is fixed only in zod 4.6.6+, and zod validates every
  tool's input here. Each tool's published `inputSchema` was diffed before and
  after the upgrade. Two things changed, and neither changes which arguments
  are accepted: integer fields now list `maximum: 9007199254740991`, and
  objects no longer state `additionalProperties: false` (unknown keys were and
  still are stripped, not rejected). `npm audit` is now clean; the remaining
  transitive advisories (`body-parser`, `fast-uri`, `ip-address`) were in the
  SDK's HTTP transports, which this stdio server does not use.

### Added

- A non-blocking `npm audit --omit=dev --audit-level=high` step in CI.

## [0.11.1]

### Fixed

- **`sample_frames` can no longer write an unbounded number of frames** (#80).
  `fps: 30` on a 1-hour recording used to write about 108,000 full-resolution
  PNGs and list every path in one response. A new `maxFrames` limit (default
  100, max 1000) now applies. In `fps` mode the video is probed first; when the
  rate would exceed the cap, it is lowered so the frames still span the whole
  video, and the result reports `requestedFps` and a `capNote`. ffmpeg also
  gets `-frames:v <maxFrames>` as a backstop for videos whose length cannot be
  probed. In `timestamps` mode, more timestamps than `maxFrames` is rejected
  with a clear error.

## [0.11.0]

### Added

- **Frames come back inline as images** (#79). `screenshot` and
  `sample_frames` now append MCP `image` blocks after the JSON result, so a
  client shows the frames to the model directly and no filesystem or
  image-reading tool is needed. Inline images are downscaled JPEGs
  (`maxImageWidth`, default 1280). `sample_frames` embeds at most
  `maxInlineImages` frames (default 8, max 20) and says how many it left out;
  every frame is still written to disk at full resolution and listed by path.
  Pass `returnImage: false` / `returnImages: false` to get paths only. The JSON
  result reports the embedded count as `inlineImages`.

## [0.10.0]

### Fixed

- **A recording no longer keeps capturing after the MCP client disconnects**
  (#76). The server had no shutdown path. The ffmpeg child's pipes kept the
  event loop alive, so on a client disconnect both the server and ffmpeg kept
  running and the screen kept being recorded. The next server start also
  skipped reaping it, because the old server still looked alive. The server now
  finalizes every active recording (a graceful `q`, falling back to a kill)
  and exits when stdin ends, the transport closes, or it receives SIGINT,
  SIGTERM, or SIGHUP. The whole pass is capped at 10 s.

### Added

- **`start_recording` `maxDurationSec`** (#82). This is an auto-stop cap
  passed to ffmpeg as `-t`, so the file finalizes cleanly. The default is 3600 s
  (override with `SCREENCAST_MAX_RECORDING_SEC`); `0` disables it.
- Session records carry `endReason` (`stopped` | `max_duration` | `crashed`
  | `shutdown`), shown by `get_session`, `list_sessions`, and
  `stop_recording`.

### Changed

- Recordings are now capped at one hour by default. Pass `maxDurationSec: 0`
  (or set `SCREENCAST_MAX_RECORDING_SEC=0`) to restore unlimited capture.
- The graceful-stop sequence moved from `stop_recording` into
  `src/utils/lifecycle.ts` (`stopSession` / `stopAll`) and is shared with
  server shutdown.

## [0.9.1]

### Fixed

- **`trim` with `end` now produces `end - start` seconds** (#75). The builder
  put `-ss` before the input and `-to <end>` after it. Input-side seeking resets
  output timestamps, so `-to` was read as a duration: `start: 10, end: 15` gave
  a 15 s clip. It now emits `-t <end - start>`.
- **`music_bed` no longer makes the original audio about 6 dB quieter** (#77).
  `amix` scales each input by 1/N by default; both mix paths now pass
  `normalize=0`, so the original stays at unity and `musicVolume` alone sets
  the music level.
- **`title_card` works when the temp or install path contains `'`, `,`, `;`,
  `[` or `]`** (#87). `escapeFilterPath` only escaped `\` and `:`, so a Windows
  username like `O'Brien` broke drawtext's font or text-file path.

### Added

- An ffmpeg-backed integration suite (`src/__tests__/integration`) that runs
  the real edit and produce builders against lavfi-generated fixtures and
  checks the probed output: durations, dimensions, streams, loudness, and
  redaction pixels (#78). CI installs ffmpeg on the Linux job and requires the
  suite there (`REQUIRE_FFMPEG=1`); elsewhere it skips when ffmpeg is missing.
- ESLint (flat config, typescript-eslint recommended) with a `lint` script, run
  in CI (#23). Tooling only; not part of the published package.

## [0.9.0]

### Changed

- **Tools no longer silently overwrite an existing file at a caller-supplied
  `output` path** (#37). Every tool with an `output` parameter now refuses an
  existing path with a clear error unless the new optional `overwrite: true`
  is passed. Auto-generated default paths (unique names under
  `SCREENCAST_HOME`) are unaffected.

### Fixed

- **`extract_audio` with `format: "copy"` picks a container that matches the
  source codec** (#36). The blanket `.m4a` broke for opus/vorbis/etc; the
  source is now probed and mapped (aac/alac → m4a, mp3 → mp3, opus/vorbis →
  ogg, flac → flac, pcm → wav, anything else → mka), and an input with no
  audio stream errors up front. The response includes `sourceAudioCodec`.
- **Odd output dimensions are rejected with a clear error in the re-encode
  tools** (#47). `scale`, `crop`, `xfade_transition`, `assemble_highlights`,
  and `title_card` now reject an explicit odd `width`/`height` (H.264 +
  yuv420p cannot encode them) instead of failing with a cryptic
  "not divisible by 2" encoder tail.

## [0.8.13]

### Fixed

- **A recording whose ffmpeg crashes mid-run is now recorded as `failed`** with
  the last lines of encoder stderr, instead of an indistinguishable clean
  `stopped`. A deliberate `stop_recording` still finishes as `stopped`.
- **`concat` works with relative input paths.** The concat demuxer resolves
  relative list entries against the list file's directory (the OS temp dir),
  not the server cwd; inputs are now made absolute before the list is written.
- **The server advertises its real version.** `src/index.ts` reads the version
  from `package.json` at runtime instead of a hardcoded string that had fallen
  behind (it said 0.8.0 while the package was at 0.8.12).
- **A corrupt `sessions.json` is backed up to `sessions.json.bak`** before the
  registry starts fresh, instead of being silently discarded along with any
  live-recording entries it held.
- **`stop_recording` no longer sleeps a blind 400 ms** before probing the
  finalized file; it polls for process exit (kill paths) or probes immediately
  (graceful path).

### Changed

- CLAUDE.md no longer references a `src/providers/` layer that does not exist
  in this codebase.

## [0.8.12]

### Fixed

- **Off-desktop region offsets are rejected with a clear error** (#41). A
  `region:` whose rectangle fell outside the virtual desktop (a negative offset
  before the leftmost monitor, or one running past the right/bottom edge) was
  accepted by `parseTarget` and then failed in gdigrab with a cryptic libav
  error. The region is now validated against the live virtual-desktop bounds (the
  bounding box of all monitors) before capture. Negative offsets remain valid
  when a monitor sits left of or above the primary, since the check uses the real
  desktop origin rather than a blanket `>= 0`.

## [0.8.11]

### Fixed

- **`sample_frames` (timestamps) no longer returns paths for frames past the end
  of the video** (#35). A timestamp beyond the video length makes ffmpeg exit 0
  without writing a file, but the tool still reported that (nonexistent) path.
  It now returns only frames that actually exist on disk and lists any
  out-of-range timestamps under `skippedTimestamps` with a note. Mirrors the
  fps-mode fix in #20.

## [0.8.10]

### Fixed

- **Audio device enumeration no longer hangs for 30s with a misleading timeout**
  (#40). The dshow `-list_devices` probe can block on some setups (a misbehaving
  audio driver), and `list_audio_devices` / system-audio recording surfaced the
  raw `ffmpeg timed out after 30s` text. Enumeration now uses a 12s cap, closes
  the child's stdin (a known hang cause), and returns a clear "could not
  enumerate audio devices" message with a fix hint. A successful result is cached
  for the process so an audio recording does not re-pay the probe; the
  `list_audio_devices` tool forces a fresh probe so a newly enabled device still
  shows up.

## [0.8.9]

### Fixed

- **Odd-sized region recordings no longer fail with a cryptic encoder error**
  (#34). libx264 with `yuv420p` requires even width and height, but a raw
  `region:<x>,<y>,<w>,<h>` could pass odd dimensions straight to the encoder
  (`start_recording { "target": "region:0,0,101,101" }` failed with a "width
  not divisible by 2" ffmpeg tail). The recording path now rounds capture
  width/height down to even, matching what `selectWindow` already does for
  window targets; a region too small to record after rounding returns a clear
  error. Screenshots (PNG) still capture the exact requested rectangle.

## [0.8.8]

### Fixed

- **`monitor:<index>` capture is correct on DPI-scaled displays** (#39). Monitor
  enumeration is now per-monitor-DPI-aware, so it reads physical pixel bounds
  instead of DPI-scaled logical ones. Previously, on a display scaled above 100%
  (e.g. 150%), `monitor:0` captured only a cropped top-left slice (1280x800 of a
  1920x1200 screen). Verified live: `monitor:0` now matches the full physical
  resolution. A gated regression test guards it.

## [0.8.7]

### Changed

- **String filter parameters are validated up front** (#22). A transition name
  (`xfade_transition`, `assemble_highlights`) must be a lowercase xfade name, and
  a color (`title_card` `bg`/`fontColor`, `redact_region` `color`) may not
  contain filtergraph metacharacters. An invalid value now returns a clear error
  instead of a cryptic ffmpeg filtergraph parse failure. This is a usability fix,
  not a security boundary (args are passed without a shell).

## [0.8.6]

### Changed

- **Short-lived working files no longer land in the edits dir** (#24). The
  `concat` list file and the `title_card` drawtext text file are now written to
  the OS temp dir via a new `tempPath()` helper, so a hard crash before cleanup
  leaves them where the OS reaps them instead of next to real outputs.

## [0.8.5]

### Fixed

- **`assemble_highlights` no longer drops audio when only some clips have a
  track** (#19). A clip lacking audio now gets a matching length of generated
  silence (`anullsrc`), so mixing an audio-bearing clip with a video-only one
  keeps the audio instead of silencing the whole result. If no clip has audio
  the output stays video-only, as before. A video-only clip with an unknown
  duration is rejected with a clear error (silence cannot be sized).

## [0.8.4]

### Changed

- **Session registry is now concurrency-aware and bounded** (#17). `persist()`
  reads the file and merges before writing, so a concurrent server instance's
  records are no longer clobbered (record ids are unique, so the merge is a
  union). The file is written atomically (temp + rename) so a kill mid-write
  cannot corrupt it. Finished records are pruned to the most recent
  `MAX_FINISHED_RECORDS` (100) on load and persist, keeping every active
  recording, so the registry stays bounded. This reduces but does not fully
  eliminate the read-modify-write race; cross-process file locking remains out
  of scope.

## [0.8.3]

### Fixed

- **`sample_frames` (fps mode) no longer returns stale frames from a reused
  `outputDir`** (#20). It snapshots the PNGs already present before sampling and
  returns only the frames written by this run, so a directory that already
  contained images does not contaminate the result.

## [0.8.2]

### Fixed

- **`assemble_highlights` now validates clip durations against the transition**
  (#18). With an xfade transition, a clip not longer than the transition (or one
  whose duration could not be probed) is rejected with a clear error naming the
  offending clip, instead of producing overlapping/garbled cuts or a cryptic
  ffmpeg failure.

## [0.8.1]

### Fixed

- **A second server instance no longer kills another instance's active
  recording** (#16). Records are now tagged with the owning server's process id
  (`serverPid`), and orphan reaping skips any `recording` record owned by a
  different, still-live server. A genuine orphan (owning server dead) is still
  reaped; older records without `serverPid` keep the previous behavior.

## [0.8.0]

### Added

- **Aspect variants and platform export complete Phase 3.**
  - `reframe` re-aspects a video to `16:9`, `9:16`, `1:1`, or `4:5` with `pad`
    (letterbox, no content lost) or `crop` (fill, trims the overflow).
  - `export_preset` encodes a platform-ready file for `youtube`,
    `instagram_reel`, `tiktok`, `x`, or `square`: reframes to the platform
    aspect, caps fps, and encodes H.264 at the platform bitrate with faststart.

## [0.7.0]

### Added

- **Title cards and music bed.**
  - `title_card` generates a standalone title clip: centered text on a solid
    background, plus a silent stereo track so it composes with audio-bearing
    clips. Text is written to a temp file and rendered via `drawtext=textfile`,
    so arbitrary content (quotes, colons, percent signs) needs no escaping.
  - `music_bed` lays a music track under a video: looped/trimmed to the video
    length, faded in/out, leveled, and mixed with any existing audio, optionally
    ducked under the original via a sidechain.
- **Bundled font.** The package now ships two Inter weights (SIL Open Font
  License) under `assets/fonts/`, so `title_card` works without a system font.
  `assets` is added to the published package `files`.

## [0.6.0]

### Added

- **Phase 3 produce layer begins: transitions and assembly.**
  - `xfade_transition` crossfades two videos into one with an xfade transition
    (`fade`, `wipeleft`, `slideup`, ...), crossfading audio when both have a track.
  - `assemble_highlights` stitches N clips into one with hard cuts or an xfade
    transition between each.
- Both auto-normalize every input to a common resolution, fps, SAR, and audio
  rate before stitching, so heterogeneous clips compose cleanly. The xfade chain
  computes cumulative offsets from each clip's probed duration. New pure builders
  live in `src/utils/produce.js`, unit tested without ffmpeg.

## [0.5.0]

### Added

- **System audio capture.** `start_recording` accepts an `audio` option; set
  `audio.source` to `system` to capture loopback audio from a separate dshow
  input alongside the gdigrab video. The loopback device is auto-detected or
  named explicitly via `audio.device`.
- **`list_audio_devices`** enumerates the DirectShow audio devices ffmpeg can
  see and flags a likely loopback device.
- A missing loopback device fails before ffmpeg starts, with an install hint
  (Stereo Mix, `virtual-audio-capturer`, or VB-CABLE).

### Notes

- Windows has no native loopback, so system audio needs a virtual-audio device.
  Microphone capture is intentionally not supported. This implements the
  `buildAudioInputArgs()` seam that Phase 1 deliberately left unwired.

## [0.4.0]

### Added

- **`redact_region` safety redaction.** Cover declared rectangles in a video so
  on-screen secrets are hidden. The default `box` style draws a solid,
  irreversible fill; `blur` and `pixelate` are offered for non-secret content.
  Each region can be limited to a time window and expanded with `pad`.
- Regions are bounds-checked against the real frame (probed first), so an
  off-frame request is rejected rather than silently leaving the secret visible.

### Security

- Documented the redaction guarantee in `SECURITY.md` and the README threat
  model: redaction covers declared regions only and is not automatic secret
  detection; prefer the irreversible `box` style for real secrets.

## [0.3.0]

### Added

- **Phase 2 edit surface.** Seven re-encoding edit tools that reuse the
  `draft`/`standard`/`high` quality presets: `crop`, `scale`, `speed`, `overlay`,
  `compress`, `extract_audio`, and `clip`.
- `crop` rejects a rectangle that runs off the source frame rather than letting
  ffmpeg silently clamp it, so an out-of-bounds request fails loudly.
- `clip` extracts one or more frame-accurate sub-segments to separate files. It
  re-encodes (output `-ss` + `-t`) so cuts land exactly on the given times, which
  covers the roadmap's "re-encode trim option"; `trim` stays the fast
  stream-copy single cut.

### Changed

- Factored a shared `probeMedia()` helper into `src/utils/ffmpeg.js`; `crop`,
  `speed`, and `get_media_info` now reuse it instead of each running ffprobe.

## [0.2.2]

### Changed

- First release published to npm by CI with build provenance (`--provenance`).
  Earlier versions were published manually; the automated release pipeline
  (`release.yml` → `publish.yml`, gated on `NPM_TOKEN`) is now wired and verified.
- Refreshed the stale "tokenless" comment in `publish.yml` now that the
  `NPM_TOKEN` secret is provisioned.

## [0.2.1]

### Fixed

- **Window capture** now grabs the on-screen rectangle a window occupies instead
  of `gdigrab`'s `title=` surface, which returned blank frames for GPU- or
  DirectComposition-composited windows (Chrome, Electron, UWP). Resolved via a
  per-monitor-DPI-aware window-bounds shim routed through the region path; both
  `screenshot` and `start_recording` are fixed. Minimized windows are rejected
  with a clear error.

### Changed

- Published under the correct npm scope **`@tmhs/screencast-mcp`** (the prior
  `@tmhsdigital` name was the GitHub org, not the npm scope, and could not
  publish).
- Added `publishConfig.access: public` for correct scoped first publish.
- README restyled to the house standard and corrected to the working install.

## [0.2.0]

### Added

- Phase 1 tool surface: capture (`start_recording`, `stop_recording`,
  `list_sessions`, `get_session`, `screenshot`), watch (`sample_frames`,
  `get_media_info`), and minimal edits (`trim`, `concat`, `convert`).
- Crash-safe recording sessions with orphan reaping on startup.

## [0.1.0]

### Added

- Initial project scaffold
- CI/CD workflows (ci, release, publish, drift-check, pages, stale, label-sync)
- GitHub Pages documentation site
