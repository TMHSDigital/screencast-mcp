<div align="center">

<a href="https://tmhsdigital.github.io/screencast-mcp/"><img src="https://tmhsdigital.github.io/screencast-mcp/media/readme-banner.svg" width="100%" alt="Screencast MCP: a recording banner with a red REC dot and a running timecode. Inside a dashed capture marquee: Give your agent eyes on the screen. A timeline below marks RECORD, WATCH and EDIT." /></a>

# Screencast MCP

**An MCP server that lets your agent record the Windows screen, look at the footage, and edit it, all through <!--tool-count-->63<!--/tool-count--> typed tools.**<br />
Local ffmpeg over stdio. No cloud service, no telemetry. Free for non-commercial use.

[![npm](https://img.shields.io/npm/v/@tmhs/screencast-mcp?color=CB3837&logo=npm)](https://www.npmjs.com/package/@tmhs/screencast-mcp)
[![MCP Registry](https://img.shields.io/badge/MCP_Registry-listed-6E56CF)](https://registry.modelcontextprotocol.io/v0/servers?search=screencast-mcp)
[![CI](https://github.com/TMHSDigital/screencast-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/TMHSDigital/screencast-mcp/actions/workflows/ci.yml)
[![License: CC BY-NC-ND 4.0](https://img.shields.io/badge/license-CC--BY--NC--ND--4.0-green)](LICENSE)
[![Sponsor](https://img.shields.io/badge/sponsor-TMHSDigital-EA4AAA?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/TMHSDigital)
[![Install in VS Code](https://img.shields.io/badge/VS_Code-install-0098FF?logo=visualstudiocode&logoColor=white)](https://insiders.vscode.dev/redirect/mcp/install?name=screencast&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40tmhs%2Fscreencast-mcp%22%5D%7D)
[![Add to Cursor](https://img.shields.io/badge/Cursor-add-000000?logo=cursor&logoColor=white)](https://cursor.com/en/install-mcp?name=screencast&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkB0bWhzL3NjcmVlbmNhc3QtbWNwIl19)

[**Quick start**](#quick-start) · [Workflows](#workflows) · [Tools](#tools) · [Configuration](#configuration) · [Troubleshooting](#troubleshooting) · [**Docs site**](https://tmhsdigital.github.io/screencast-mcp/)

<img src="https://raw.githubusercontent.com/TMHSDigital/screencast-mcp/main/docs/media/demo-hero.webp" width="100%" alt="A finished demo clip of a task app: a drawn cursor glides to the input, the view eases in while a task is typed and added with Ctrl+Enter, a box is checked, then Share shows Link copied. Captions and keystroke badges explain each step." /><br />
<sub>Made by screencast-mcp itself, with no one at the mouse: a script drove a demo app and logged its clicks, then one <code>pipeline</code> call drew the cursor, zoomed toward each click, and added keystroke badges, a backdrop and captions. <a href="demo/make-demo.mjs">The script</a> remakes it from scratch.</sub>

</div>

## Record, watch, edit

Most screen tools hand a human a video file. This one hands your agent the footage: it records a window, **looks at what happened** in frames it can actually see, and edits the result into something you can paste into a PR. Bug repros, checks of its own UI changes, and demo clips, without you at the controls.

<table>
<tr>
<td width="50%" valign="top"><b><code>● REC</code></b> &nbsp;the raw take<br /><sub><code>start_recording { "target": "window:Demo Settings", "events": true }</code></sub></td>
<td width="50%" valign="top"><b><code>■ EDIT</code></b> &nbsp;the same take, zoomed toward the click<br /><sub><code>zoom { "highlightClicks": true }</code> → <code>export_gif</code></sub></td>
</tr>
<tr>
<td><img src="https://raw.githubusercontent.com/TMHSDigital/screencast-mcp/main/docs/media/zoom-before.gif" width="100%" alt="The raw recording: a settings window, the cursor clicks Save, and a green Saved banner appears." /></td>
<td><img src="https://raw.githubusercontent.com/TMHSDigital/screencast-mcp/main/docs/media/zoom-after.gif" width="100%" alt="The edited recording: the view glides in on the Save button as it is clicked, a red ring marks the click, then eases back out as the Saved banner appears." /></td>
</tr>
<tr>
<td colspan="2"><b><code>◆ WATCH</code></b> &nbsp;what the agent sees in between: the whole take as one image, each tile stamped with its time, so it can check what happened before it edits<br /><sub><code>contact_sheet { "input": "rec-….mp4", "count": 6, "columns": 3 }</code></sub><br /><br /><img src="https://raw.githubusercontent.com/TMHSDigital/screencast-mcp/main/docs/media/contact-sheet.png" width="100%" alt="A contact sheet of six frames from the recording, each stamped with its time, from 0:00.6 to 0:06.5: the progress bar fills, then the Saved banner appears." /></td>
</tr>
</table>

<sub>Every image here is real output, from the calls shown. <a href="https://tmhsdigital.github.io/screencast-mcp/workflows/zoom-clicks.html">How the zoom was made</a>.</sub>

### One prompt, the calls it becomes

> Record the Demo Settings window while I click Save. Then hide the API key, trim it to the save, put a box on the Save button saying it hangs, and give me a GIF for the PR.

<table>
<tr>
<td width="56%" valign="top">

```text
start_recording  window:Demo Settings, fps 15
 → matched "exact", 602×352
stop_recording
 → 7.07 s, finalized
find_text        regex "sk-[\w-]+", redact
 → 1 match at 152,121 196×22
redact_region    that rectangle, whole clip
find_text        "sk-"
 → 0 matches: the key is gone
trim             0.5 → 5 s
callout          box + "Save hangs for 2.5 s"
export_gif       480 px, 10 fps, ≤ 2 MB
 → 71,206 bytes, within budget
```

</td>
<td width="44%" valign="top"><img src="https://raw.githubusercontent.com/TMHSDigital/screencast-mcp/main/docs/media/bug-repro.gif" width="100%" alt="The resulting GIF: the settings window with the API key covered by a black box, and a red box labelled Save hangs for 2.5 s around the Save button until the Saved banner appears." /><br /><sub>The GIF those calls produced, 70 KB. <a href="https://tmhsdigital.github.io/screencast-mcp/workflows/bug-repro.html">Full walkthrough</a>.</sub></td>
</tr>
</table>

Or let one `pipeline` call do the whole edit: redact, trim, callout and export, planned together. The edit side goes well past GIFs: cuts by transcript, redaction that follows scrolling text, word-by-word captions, color, audio mixing, multi-clip timelines, and export presets per platform. See [Tools](#tools).

## Quick start

**You need** Windows 11, or Windows 10 version 2004 (build 19041) or later, [Node.js](https://nodejs.org) 22+, and FFmpeg on `PATH`: the full build, version 8 (`winget install Gyan.FFmpeg`). Capture, OCR, and `narrate` are Windows-only; the edit and produce tools, frame sampling, and diffing work anywhere ffmpeg runs.

**1. Run setup.** It checks FFmpeg, OCR, and speech, offers to install FFmpeg when it is missing, and asks before adding the server to each client it finds (Claude Desktop, Claude Code, Cursor, VS Code), backing up each config:

```sh
npx -y @tmhs/screencast-mcp setup
```

`--dry-run` shows the changes first, `--yes` writes them without asking, `--clients cursor,vscode` picks the clients, `--whisper-model base.en` downloads a model for transcription and captions, and `--test` records a 3-second GIF to prove it works.

**2. Ask your agent:**

> Record my VS Code window for five seconds while I reproduce the bug, then show me the frames where something changed.

Every capture tool takes one `target`: `full`, `monitor:<index>`, `window:<title>`, `window:exe=<app.exe>`, `window:hwnd=<handle>`, or `region:<x>,<y>,<w>,<h>`; `list_targets` returns ready-made ones. More prompts in [Workflows](#workflows).

### Or add it by hand

| Client | How |
| --- | --- |
| Claude Code | `claude mcp add screencast -- cmd /c npx -y @tmhs/screencast-mcp` |
| Claude Code plugin | The server plus bug-repro, README-demo, and UI-verify skills: `/plugin marketplace add TMHSDigital/screencast-mcp`, then `/plugin install screencast@screencast-mcp` |
| Claude Desktop | Download [`screencast-mcp.mcpb`](https://github.com/TMHSDigital/screencast-mcp/releases/latest/download/screencast-mcp.mcpb) from the latest release and open it |
| Cursor, Windsurf, Gemini CLI | `npx -y @tmhs/screencast-mcp setup --clients cursor,windsurf,gemini-cli` writes the entry below into each config (it keeps what is there) |
| Others | `{ "mcpServers": { "screencast": { "command": "npx", "args": ["-y", "@tmhs/screencast-mcp"] } } }` |
| VS Code (`mcp.json`) | `{ "servers": { "screencast": { "type": "stdio", "command": "npx", "args": ["-y", "@tmhs/screencast-mcp"] } } }` |

Step by step for each client: [Connect your client](https://tmhsdigital.github.io/screencast-mcp/connect.html). If something is missing, see [Troubleshooting](#troubleshooting).

## Workflows

Nine recipes, each a real run with every tool call and its output on the [docs site](https://tmhsdigital.github.io/screencast-mcp/workflows/):

| | Recipe | The calls |
| --- | --- | --- |
| <code>REC&nbsp;01</code> | [Bug-repro clip for a PR](https://tmhsdigital.github.io/screencast-mcp/workflows/bug-repro.html) | `start_recording` → `find_text` → `redact_region` → `trim` → `callout` → `export_gif` |
| <code>REC&nbsp;02</code> | [README demo GIF](https://tmhsdigital.github.io/screencast-mcp/workflows/demo-gif.html) | `start_recording` → `contact_sheet` → `export_gif` (WebP) |
| <code>REC&nbsp;03</code> | [Agent UI verification loop](https://tmhsdigital.github.io/screencast-mcp/workflows/verify-ui.html) | `screenshot` → `wait_for_change` → `screen_diff` → `find_text` |
| <code>REC&nbsp;04</code> | [Social clip](https://tmhsdigital.github.io/screencast-mcp/workflows/social-clip.html) | `reframe` → `title_card` → `assemble_highlights` → `music_bed` → `export_preset` |
| <code>REC&nbsp;05</code> | [Review a long recording cheaply](https://tmhsdigital.github.io/screencast-mcp/workflows/review-recording.html) | `contact_sheet` → `sample_frames` (scenes) → `cut_idle` |
| <code>REC&nbsp;06</code> | [Zoom toward every click](https://tmhsdigital.github.io/screencast-mcp/workflows/zoom-clicks.html) | `start_recording` (events) → `read_events` → `zoom` → `export_gif` |
| <code>REC&nbsp;07</code> | [The whole edit in one call](https://tmhsdigital.github.io/screencast-mcp/workflows/pipeline.html) | `find_text` → `pipeline` (redact → trim → callout → export) |
| <code>REC&nbsp;08</code> | [Edit by the transcript](https://tmhsdigital.github.io/screencast-mcp/workflows/edit-by-transcript.html) | `transcribe` → `cut_by_transcript` → `burn_subtitles` |
| <code>REC&nbsp;09</code> | [A scripted demo, no one at the mouse](https://tmhsdigital.github.io/screencast-mcp/workflows/scripted-demo.html) | your DevTools driver → `pipeline` (cursor → zoom → keystroke_overlay) |

## Why not just...

| Instead of | The difference |
| --- | --- |
| OBS, ShareX, Game Bar | Built for a person at the controls. Here the agent starts and stops the recording, looks at the frames, and makes the edits through typed tools, with no GUI step. |
| Playwright or Puppeteer video | Browser pages only, and the video is a file the model never sees. Here: any window or monitor, frames returned to the model, plus `wait_for_change`, `find_text`, and `screen_diff` for checking what happened. |
| A screenshot-only MCP server | Single stills. Here: video over time, an input event log, scene-change sampling, redaction, and export, so the agent can show a sequence, not one moment. |

## Tools

<!-- tools:start -->
63 tools in 6 toolsets, generated from the server's own schemas by `npm run docs` (do not edit between the markers). Each name links to its reference page with every parameter, an example call, and what it returns; [`mcp-tools.json`](mcp-tools.json) is the same list as JSON, and [`llms-full.txt`](https://tmhsdigital.github.io/screencast-mcp/llms-full.txt) all of it in one file.

### Core

Always loaded, whatever `SCREENCAST_TOOLSETS` selects.

<details open><summary><code>get_media_info</code>, <code>doctor</code> (2)</summary>

| Tool | What it does |
| --- | --- |
| [`get_media_info`](https://tmhsdigital.github.io/screencast-mcp/tools/get_media_info.html) | Probe a media file with ffprobe and return duration, resolution, frame rate, codecs, container format, and size. |
| [`doctor`](https://tmhsdigital.github.io/screencast-mcp/tools/doctor.html) | Check the setup: ffmpeg/ffprobe (FFmpeg 8+?), optional filters, capture devices, Windows OCR, settings, and enabled toolsets; `problems` says what is missing and how to fix it. Call on first use or when a tool reports a missing feature. |

</details>

### Capture

Record or screenshot the desktop, a monitor, a window, or a region. Every capture is an explicit tool call: nothing records on its own.

<details><summary><code>start_recording</code>, <code>stop_recording</code>, <code>delete_recording</code>, <code>pause_recording</code>, <code>resume_recording</code>, <code>save_replay</code>, <code>list_sessions</code>, <code>get_session</code>, <code>read_events</code>, <code>add_marker</code>, <code>screenshot</code>, <code>list_audio_devices</code>, <code>list_video_devices</code>, <code>list_targets</code> (14)</summary>

| Tool | What it does |
| --- | --- |
| [`start_recording`](https://tmhsdigital.github.io/screencast-mcp/tools/start_recording.html) | Start a background screen recording. Returns a session id; finalize it with stop_recording. Never auto-starts. |
| [`stop_recording`](https://tmhsdigital.github.io/screencast-mcp/tools/stop_recording.html) | Stop a recording gracefully so the file is finalized; returns the path and duration. |
| [`delete_recording`](https://tmhsdigital.github.io/screencast-mcp/tools/delete_recording.html) | Delete a finished recording with its sidecars (event log, webcam, transcript, index, markers, pause parts, specs) and registry entries; reports bytes freed. Asks the user first when the client supports it. Without sessionId/input: bulk cleanup of old recordings and edits/frames/screenshots, a dry run unless dryRun: false. |
| [`pause_recording`](https://tmhsdigital.github.io/screencast-mcp/tools/pause_recording.html) | Pause a recording; until resume_recording nothing is captured, and the gap is left out of the file, events, and markers. |
| [`resume_recording`](https://tmhsdigital.github.io/screencast-mcp/tools/resume_recording.html) | Resume a paused recording (same target and settings). |
| [`save_replay`](https://tmhsdigital.github.io/screencast-mcp/tools/save_replay.html) | Save the last N seconds of a replay buffer (start_recording replayBufferSec) to an mp4; the buffer keeps running. |
| [`list_sessions`](https://tmhsdigital.github.io/screencast-mcp/tools/list_sessions.html) | List recording sessions, newest first: id, status, target, output path, duration, and whether the recorder is alive. A summary each unless full; get_session gives one in full. |
| [`get_session`](https://tmhsdigital.github.io/screencast-mcp/tools/get_session.html) | Inspect a single recording session by id, including live status and whether its output file exists on disk. |
| [`read_events`](https://tmhsdigital.github.io/screencast-mcp/tools/read_events.html) | Read the input events (clicks, scroll, cursor, shortcuts, typing bursts) of a recording made with events: true, in video seconds and pixels; e.g. types: ['down'], then sample_frames there. |
| [`add_marker`](https://tmhsdigital.github.io/screencast-mcp/tools/add_marker.html) | Mark a labelled moment on a recording, live or at a second; or list, rename, move or remove markers. Kept in the session and a sidecar; chapters and pipeline turn markers into chapters. |
| [`screenshot`](https://tmhsdigital.github.io/screencast-mcp/tools/screenshot.html) | Capture one PNG of the screen, a monitor, a window, or a region, returned inline and by path. |
| [`list_audio_devices`](https://tmhsdigital.github.io/screencast-mcp/tools/list_audio_devices.html) | List DirectShow audio devices and flag a likely loopback (Stereo Mix or a virtual-audio driver), for start_recording's audio.device. |
| [`list_video_devices`](https://tmhsdigital.github.io/screencast-mcp/tools/list_video_devices.html) | List DirectShow cameras for start_recording's webcam.device. |
| [`list_targets`](https://tmhsdigital.github.io/screencast-mcp/tools/list_targets.html) | List the desktop, monitors, and visible windows (topmost first, with capturability per backend). Each entry has a `target` string to pass as-is to capture tools; use it instead of guessing a title. |

</details>

### Watch

Turn footage into something a model can read: frames, contact sheets, diffs, OCR, and a searchable text timeline.

<details><summary><code>review_recording</code>, <code>player_frames</code>, <code>sample_frames</code>, <code>contact_sheet</code>, <code>screen_diff</code>, <code>wait_for_change</code>, <code>find_text</code>, <code>index_recording</code>, <code>search_recording</code> (9)</summary>

| Tool | What it does |
| --- | --- |
| [`review_recording`](https://tmhsdigital.github.io/screencast-mcp/tools/review_recording.html) | Open a recording for a person to review: in MCP Apps clients an inline player to scrub, trim, and redact, then export; elsewhere just the video's details. |
| [`player_frames`](https://tmhsdigital.github.io/screencast-mcp/tools/player_frames.html) | Preview frames for the review player: JPEGs on an even grid over the video plus frames at scene changes, with their real times. Used by the inline player; agents should use sample_frames or contact_sheet instead. *(app-only: called by the review player, not the agent)* |
| [`sample_frames`](https://tmhsdigital.github.io/screencast-mcp/tools/sample_frames.html) | Sample PNG frames from a video (by fps, timestamps, or scene changes) and return the first few inline so the model can see what happened. |
| [`contact_sheet`](https://tmhsdigital.github.io/screencast-mcp/tools/contact_sheet.html) | Tile timestamped frames of a video into one image to see a whole recording at a glance (the cheapest first look), or make a titled thumbnail from its best frame. |
| [`screen_diff`](https://tmhsdigital.github.io/screencast-mcp/tools/screen_diff.html) | Compare two screenshots or frames: SSIM score, changed share, and changed boxes in b's pixels, to check a UI change happened only where expected. |
| [`wait_for_change`](https://tmhsdigital.github.io/screencast-mcp/tools/wait_for_change.html) | Wait until part of the screen changes, settles, or shows (or loses) some text, or a window opens or closes, instead of guessing a sleep. Returns the elapsed time, changed regions (screenshot pixels; add `origin` for desktop), and the final state. |
| [`find_text`](https://tmhsdigital.github.io/screencast-mcp/tools/find_text.html) | OCR (built into Windows) on the screen, an image, or video frames, with line and match boxes in image pixels (add `origin` for desktop coordinates). Locate UI text or secrets (e.g. regex 'sk-\|ghp_\|api.?key') to redact. Best-effort: review results. |
| [`index_recording`](https://tmhsdigital.github.io/screencast-mcp/tools/index_recording.html) | Build a recording's text timeline (<video>.index.json: OCR per scene, events, markers, transcript) for search_recording. |
| [`search_recording`](https://tmhsdigital.github.io/screencast-mcp/tools/search_recording.html) | Search an index_recording timeline (screen text, events, markers, transcript): timecoded hits, best first, secrets masked. No frames unless asked. No input: search all indexes. |

</details>

### Edit

Cut, convert, compress, and redact. A tool that writes a file refuses to replace an existing `output` unless `overwrite: true`; default output paths are always unique. A pipeline `cut` step removes stretches from the middle (in the review player: set IN and OUT, press `X`); each render saves an `.edit.json` that `pipeline { fromEdit, input, retarget }` applies to a new take; `trim`, `export_gif` and `bug_report` can clip by marker.

<details><summary><code>trim</code>, <code>concat</code>, <code>convert</code>, <code>export_gif</code>, <code>crop</code>, <code>scale</code>, <code>speed</code>, <code>compress</code>, <code>clip</code>, <code>cut_idle</code>, <code>cut_by_transcript</code>, <code>redact_region</code>, <code>pipeline</code>, <code>timeline</code> (14)</summary>

| Tool | What it does |
| --- | --- |
| [`trim`](https://tmhsdigital.github.io/screencast-mcp/tools/trim.html) | Cut a video down to one sub-clip by start + (end or duration), or between markers. For several segments use clip; to combine with other edits use pipeline. |
| [`concat`](https://tmhsdigital.github.io/screencast-mcp/tools/concat.html) | Join videos end to end with hard cuts: stream copy when they match, else a re-encode (`mode` says which). For transitions use xfade_transition or assemble_highlights. |
| [`convert`](https://tmhsdigital.github.io/screencast-mcp/tools/convert.html) | Convert media to mp4, webm, or gif, or re-encode with encode (HEVC, AV1, ProRes, a size target, a GPU encoder). For a size-bounded GIF/WebP prefer export_gif. |
| [`export_gif`](https://tmhsdigital.github.io/screencast-mcp/tools/export_gif.html) | Export an animated GIF or WebP that fits a size budget (for PRs, issues, READMEs), stepping fps, width, and quality down until it fits. |
| [`crop`](https://tmhsdigital.github.io/screencast-mcp/tools/crop.html) | Crop a video to a pixel rectangle; one running off the frame is rejected. |
| [`scale`](https://tmhsdigital.github.io/screencast-mcp/tools/scale.html) | Resize a video to a target width and/or height and re-encode. Provide one side to keep the aspect ratio, or both to set an exact size. |
| [`speed`](https://tmhsdigital.github.io/screencast-mcp/tools/speed.html) | Change playback speed, or fast-forward ranges, and re-encode. Audio is retempo'd to match. |
| [`compress`](https://tmhsdigital.github.io/screencast-mcp/tools/compress.html) | Re-encode a video smaller (H.264 CRF ladder, optional width cap). For a platform target use export_preset. |
| [`clip`](https://tmhsdigital.github.io/screencast-mcp/tools/clip.html) | Extract several frame-exact segments, each to its own file. For one segment, trim does the same. |
| [`cut_idle`](https://tmhsdigital.github.io/screencast-mcp/tools/cut_idle.html) | Remove dead air: cut stretches where the screen is frozen (and silent), keeping a short pad. Returns the time saved. |
| [`cut_by_transcript`](https://tmhsdigital.github.io/screencast-mcp/tools/cut_by_transcript.html) | Edit a video by its transcript: cut quoted text, cue numbers, or fillers. Also writes the re-timed .srt. |
| [`redact_region`](https://tmhsdigital.github.io/screencast-mcp/tools/redact_region.html) | Cover given rectangles in a video or screenshot (e.g. secrets on screen). Not automatic detection: find them with find_text redact: true. Off-frame regions are rejected. |
| [`pipeline`](https://tmhsdigital.github.io/screencast-mcp/tools/pipeline.html) | Run several edits (trim, cut, crop, scale, speed, cut_idle, redact, callout, keystroke_overlay, cursor, reframe, zoom, backdrop, audio, narrate, burn_subtitles, title_card, music, fade, freeze, reverse, color, transform, enhance, fps, overlay, text, then optionally export_preset or export_gif) in one ffmpeg pass: one re-encode, no intermediate files. Prefer it over chaining edit tools; a recipe does the usual polish in one call. |
| [`timeline`](https://tmhsdigital.github.io/screencast-mcp/tools/timeline.html) | Edit several clips as one timeline in one render: a main track of videos and stills (in/out points, per-clip pipeline steps, a transition into each), overlay layers on upper tracks, and audio tracks at times (ducked if asked). Saves a .timeline.json to re-render with fromSpec. |

</details>

### Produce

Annotate, frame, and assemble a finished piece. Tools that combine clips normalize each input to a common resolution, fps, and audio rate first.

<details><summary><code>overlay</code>, <code>compose</code>, <code>perf_overlay</code>, <code>translate_subtitles</code>, <code>callout</code>, <code>keystroke_overlay</code>, <code>cursor</code>, <code>backdrop</code>, <code>burn_subtitles</code>, <code>chapters</code>, <code>xfade_transition</code>, <code>assemble_highlights</code>, <code>title_card</code>, <code>reframe</code>, <code>zoom</code>, <code>export_preset</code>, <code>bug_report</code>, <code>step_guide</code> (18)</summary>

| Tool | What it does |
| --- | --- |
| [`overlay`](https://tmhsdigital.github.io/screencast-mcp/tools/overlay.html) | Composite an image or video (logo, watermark, picture-in-picture) onto a video at a pixel position, optionally scaled and time-limited; keeps the base's audio and length. |
| [`compose`](https://tmhsdigital.github.io/screencast-mcp/tools/compose.html) | Lay 2-9 videos out side by side, stacked, or in a grid (before/after, app and terminal), labelled and in sync. |
| [`perf_overlay`](https://tmhsdigital.github.io/screencast-mcp/tools/perf_overlay.html) | Draw a recording's CPU or memory track as a small chart with a moving playhead (spikes in red). |
| [`translate_subtitles`](https://tmhsdigital.github.io/screencast-mcp/tools/translate_subtitles.html) | Translate an SRT without breaking its timing: call once for the numbered cues, translate them, then call with translations to write <input>.<language>.srt for chapters' subtitleTracks. |
| [`callout`](https://tmhsdigital.github.io/screencast-mcp/tools/callout.html) | Annotate a video or screenshot with timed boxes, text labels, and arrows. Fallback fonts used are listed in fallbackFonts; characters no font covers are reported in warnings. |
| [`keystroke_overlay`](https://tmhsdigital.github.io/screencast-mcp/tools/keystroke_overlay.html) | Burn keycast-style badges for shortcuts, clicks, and typing from the recording's input event log (start_recording events: true). Never shows typed text: the log has none. |
| [`cursor`](https://tmhsdigital.github.io/screencast-mcp/tools/cursor.html) | Draw a smoothed, scaled cursor that hides when idle from the event log of a start_recording cursor: "events" recording (no OS cursor in the video), with click ripples and an optional spotlight. |
| [`backdrop`](https://tmhsdigital.github.io/screencast-mcp/tools/backdrop.html) | Frame a video or screenshot on a gradient, color, or wallpaper with padding, rounded corners, and a drop shadow, optionally on a 16:9/1:1/9:16/4:5 canvas. |
| [`burn_subtitles`](https://tmhsdigital.github.io/screencast-mcp/tools/burn_subtitles.html) | Burn SRT/ASS subtitles (e.g. from transcribe) into a video in the bundled font, as lines or word by word. |
| [`chapters`](https://tmhsdigital.github.io/screencast-mcp/tools/chapters.html) | Write chapters (markers, scene changes, transcript, or a list) into an mp4/mkv/mov copy without re-encoding; returns YouTube chapter text. Can mux an SRT as soft subtitles. |
| [`xfade_transition`](https://tmhsdigital.github.io/screencast-mcp/tools/xfade_transition.html) | Join two videos with an xfade transition (audio crossfaded) at the first one's size and fps; they need not match in size, fps, or audio. For more clips use assemble_highlights. |
| [`assemble_highlights`](https://tmhsdigital.github.io/screencast-mcp/tools/assemble_highlights.html) | Stitch clips (including title cards) into one video with cuts or xfade transitions; they need not match in size, fps, or audio. |
| [`title_card`](https://tmhsdigital.github.io/screencast-mcp/tools/title_card.html) | Generate a title card clip (centered text, optional subtitle, animation and QR code, on a color, gradient or image; silent audio track) to stitch in with assemble_highlights. Uncoverable characters are reported in warnings. |
| [`reframe`](https://tmhsdigital.github.io/screencast-mcp/tools/reframe.html) | Re-aspect a video to 16:9, 9:16, 1:1, or 4:5 by padding or cropping. |
| [`zoom`](https://tmhsdigital.github.io/screencast-mcp/tools/zoom.html) | Smooth animated zoom-and-pan into the action and back out, from keyframes or planned from logged clicks or screen changes. |
| [`export_preset`](https://tmhsdigital.github.io/screencast-mcp/tools/export_preset.html) | Encode a platform-ready H.264 file (aspect, fps, bitrate, faststart) for a named platform. |
| [`bug_report`](https://tmhsdigital.github.io/screencast-mcp/tools/bug_report.html) | Package a recording as a paste-ready repro folder: secret-scanned, redacted clip and GIF, contact sheet, steps from the event log, OCR'd errors, environment, report.md for gh issue create --body-file. |
| [`step_guide`](https://tmhsdigital.github.io/screencast-mcp/tools/step_guide.html) | Turn a recording's event log into a numbered how-to: a ringed screenshot and caption per step, marker headings; Markdown and/or one HTML file. Never includes typed text. |

</details>

### Audio

Extract, clean up, level, transcribe, and score the soundtrack.

<details><summary><code>extract_audio</code>, <code>normalize_audio</code>, <code>denoise</code>, <code>transcribe</code>, <code>music_bed</code>, <code>narrate</code> (6)</summary>

| Tool | What it does |
| --- | --- |
| [`extract_audio`](https://tmhsdigital.github.io/screencast-mcp/tools/extract_audio.html) | Extract the audio track of a media file to its own file (mp3, aac, wav, or copy). Returns the output path. |
| [`normalize_audio`](https://tmhsdigital.github.io/screencast-mcp/tools/normalize_audio.html) | Normalize loudness to a delivery target (two-pass EBU R128 loudnorm); video is copied. Reports loudness before and after. |
| [`denoise`](https://tmhsdigital.github.io/screencast-mcp/tools/denoise.html) | Reduce steady background noise (fan, hum, hiss) in a recording's audio with an adaptive FFT denoiser. Video is copied untouched. Returns the output path. |
| [`transcribe`](https://tmhsdigital.github.io/screencast-mcp/tools/transcribe.html) | Transcribe a recording's speech to an SRT subtitle file, locally, with FFmpeg 8's whisper filter (needs a whisper.cpp model file). Returns the SRT path and the text. Pair with burn_subtitles to caption the video. |
| [`music_bed`](https://tmhsdigital.github.io/screencast-mcp/tools/music_bed.html) | Lay music under a video: looped or trimmed to length, faded, leveled, and mixed with any existing audio. Video is stream-copied. |
| [`narrate`](https://tmhsdigital.github.io/screencast-mcp/tools/narrate.html) | Offline voiceover with the built-in Windows voices: speaks each line at its time or marker over the audio, plus an SRT. |

</details>
<!-- tools:end -->

> [!IMPORTANT]
> `redact_region` covers only the rectangles **you** declare; it is not automatic secret detection (use `find_text` with `redact: true` to locate them). Prefer the default `box` style for real secrets: it is a solid, irreversible fill, while `blur` and `pixelate` can be partially recovered.

A window target records through Windows Graphics Capture by default, so other windows can cover it; a minimized one is restored without focus once the capture is approved, and minimized again after. Details in the [Windows notes](https://tmhsdigital.github.io/screencast-mcp/#windows-notes).

## Configuration

`ffmpeg` and `ffprobe` must be on `PATH`, or set `FFMPEG_PATH` / `FFPROBE_PATH`. All settings are optional environment variables, set in the server's `env` in your client config, for example `"env": { "SCREENCAST_HOME": "D:\\captures" }`; `doctor` reports the ones in effect.

| Variable | Default | Purpose |
| --- | --- | --- |
| `SCREENCAST_HOME` | `<homedir>/.screencast-mcp` | Where recordings, frames, screenshots, and edits are written |
| `SCREENCAST_ALLOWED_DIRS` | none | `;`-separated (`:` on macOS/Linux) extra folders tools may read and write. When set (or when the client sends roots), other paths are refused; see [File access](SECURITY.md#file-access) |
| `SCREENCAST_MAX_RECORDING_SEC` | `3600` | Default recording cap (`0` disables it) |
| `SCREENCAST_JOB_TIMEOUT_MS` | scales with length | Override the edit job timeout |
| `SCREENCAST_WHISPER_MODEL` | the first `ggml-*.bin` in `SCREENCAST_HOME/models` | whisper.cpp model for `transcribe` and captions; `setup --whisper-model base.en` downloads one into that folder |
| `SCREENCAST_RETENTION_DAYS` | off | Delete screenshots, frames, leftover raw event logs, and `index_recording` indexes older than this many days, at startup and daily (never recordings or edits; an index is rebuilt by running `index_recording` again) |
| `SCREENCAST_EDITS_RETENTION_DAYS` | off | Delete files in `edits/` older than this many days, at startup and daily, keeping any whose `.edit.json` or markers were touched since (never recordings) |
| `SCREENCAST_PS_TIMEOUT_MS` | 20000 (OCR 60000) | Limit for the PowerShell helpers that list monitors and windows and run OCR |
| `SCREENCAST_OCR_LANGUAGE` | Windows profile languages | OCR recognizer language for every OCR tool, as a tag such as `de-DE` or `ja` (an installed OCR language; `doctor` lists them). `find_text` and `index_recording` also take `language` per call |
| `SCREENCAST_CONFIRM_CAPTURE` | `auto` | Asks you to confirm each live capture through MCP elicitation. `auto`: ask when the client supports elicitation. `1`/`always`: ask every time (no grants), and refuse captures in clients that cannot. `0`/`off`: never ask. Any other value counts as `always` |
| `SCREENCAST_TOOLSETS` | `all` | Comma-separated toolsets to expose; the rest are not loaded, which shrinks the tool list the agent pays for on every turn (`core` is always on) |
| `SCREENCAST_LOOPBACK_DEVICES` | none | `;`-separated exact names of system-audio loopback devices whose names are not recognized (Stereo Mix, virtual-audio-capturer, VB-CABLE and Voicemeeter outputs are); `audio.device` only takes a loopback device |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `PATH` lookup | Explicit ffmpeg / ffprobe binaries |
| `SCREENCAST_DEBUG_JOBS` | off | `1` traces each edit job on stderr: start, a heartbeat every 30 s (bytes written, seconds since ffmpeg's last output), and the end |

<!-- toolsets:start -->
| `SCREENCAST_TOOLSETS` value | Tools |
| --- | --- |
| `capture` | [Capture (14)](#capture) |
| `watch` | [Watch (9)](#watch) |
| `edit` | [Edit (14)](#edit) |
| `produce` | [Produce (18)](#produce) |
| `audio` | [Audio (6)](#audio) |
| `core` (always on) | [Core (2)](#core) |
<!-- toolsets:end -->

## Troubleshooting

Start by asking your agent to run **`doctor`**: it reports the ffmpeg version and architecture, the filters and capture devices it found, OCR, the settings in effect, and under `problems` what is missing and how to fix it.

- **A tool says a filter is missing.** Older FFmpeg builds run most tools, but `transcribe` (the `whisper` filter) and `backend: "wgc"` (`gfxcapture`) need FFmpeg 8, and "essentials" or distro builds can lack them (on Linux, Ubuntu LTS `apt install ffmpeg` gives 6.x). Install the full build: `winget install Gyan.FFmpeg`.
- **An edit seems stuck.** Add `"SCREENCAST_DEBUG_JOBS": "1"` to the server's `env`: each edit job then logs its progress to stderr (your client's MCP log), so you can see whether ffmpeg is still working.
- **ffmpeg is installed but not found.** Put it on `PATH`, or set `FFMPEG_PATH` / `FFPROBE_PATH` in the server's `env` (see [Configuration](#configuration)).
- **Captures are refused or never start.** By default each capture asks you to confirm it through your client; see `SCREENCAST_CONFIRM_CAPTURE` under [Configuration](#configuration).

<details>
<summary><b>Windows on ARM64</b></summary>

Supported ([#246](https://github.com/TMHSDigital/screencast-mcp/issues/246)): CI builds and runs the full test suite on `windows-11-arm`. gyan.dev ships no arm64 FFmpeg, so use BtbN's `winarm64-gpl` FFmpeg 8 build; it has `gdigrab`, `gfxcapture` and `drawtext` but no `whisper` or libvpx, so `transcribe` and `.webm` output need another build. `doctor` reports `arch` and what is missing.

</details>

## More docs

- **Reference:** each tool's parameters, an example call, and what it returns are on its [reference page](https://tmhsdigital.github.io/screencast-mcp/tools/).
- **Command line and CI:** the same package is a headless CLI (`npx -y @tmhs/screencast-mcp record -- npm run test:e2e`, `... call doctor`, and `... review rec.mp4`, which opens the review player in your browser when your client cannot show it), and a GitHub Action records your test run on `windows-latest` and uploads the evidence on failure. See the [CI page](https://tmhsdigital.github.io/screencast-mcp/ci.html):

  ```yaml
  - uses: TMHSDigital/screencast-mcp@v0
    with:
      command: npm run test:e2e
  ```
  The CLI prints the server's warnings and errors on stderr (a capture that crashed, dropped frames); set `SCREENCAST_CLI_VERBOSE=1` for every log message.
- **Prompts and resources:** the server also ships MCP prompts that clients show as slash commands (`bug-repro-clip`, `file-bug-report`, `document-steps`, `demo-gif`, `verify-ui-change`, `review-recording`) and `screencast://sessions` resources for attaching recordings without a filesystem tool. A client can subscribe to the list or one session and is notified when it changes, such as a recording that stopped at its cap.
- **Threat model and Windows notes:** what capture can expose, and how window, monitor, WGC, and system-audio capture behave, are on the [docs home page](https://tmhsdigital.github.io/screencast-mcp/#threat-model).

## Privacy

- **No network requests, no telemetry.** The MCP server runs ffmpeg, ffprobe, and PowerShell locally and talks to your client over stdio. `setup` downloads only what you ask it for: a whisper model from Hugging Face with `--whisper-model`, and FFmpeg through winget if you accept its offer. OCR (`find_text`) and speech (`narrate`) use the engines built into Windows. The one listener is `screencast-mcp review`, which you run yourself to open the review player in a browser: it answers only on 127.0.0.1, only to its own page (a one-time token in the link, the exact Host and Origin checked), relays only the four tools the player uses, and exits when the page closes.
- **What a tool returns goes to your model provider.** Inline frames, OCR text, and event summaries reach your agent like any tool result; files on disk stay on disk unless a tool returns them or you share them. `list_targets` returns the titles of all visible windows (mail subjects, chat names, page titles) without asking; pass `exe` or `titleContains` to list only the windows you mean.
- **Everything is stored under `SCREENCAST_HOME`** (`recordings/`, `screenshots/`, `frames/`, `edits/`, `sessions.json`) unless a call names another path (compiled helper programs are cached in `%LOCALAPPDATA%\screencast-mcp\shim-cache`). `find_text` and `wait_for_change` delete their captures after the call by default (`keep: true` keeps them); `screen_diff` compares existing images and captures nothing.
- **You confirm captures.** By default, every recording, screenshot, live `find_text`, and `wait_for_change` first asks you, through your client, what will be captured (`wait_for_change` mode `window` only lists windows and does not ask). The model cannot answer that prompt for you. For a screenshot, `find_text` or `wait_for_change`, the prompt also lets you allow that window or screen area for 5 minutes or for the rest of the session, so a verify loop stops asking; recordings always ask, and `doctor` lists what you allowed. Grants stay in memory only. Clients without MCP elicitation get no prompt unless `SCREENCAST_CONFIRM_CAPTURE=1`, which asks every time with no grants and refuses captures in clients that cannot ask.
- **Search runs on masked text.** `index_recording` masks secret-pattern matches before writing the index, and `search_recording` (including regex queries) only sees that masked text.
- **The event log never records typed text.** Only with `start_recording` `events: true` (or `cursor: "events"`), and only while that recording runs: clicks, scrolls, and cursor positions system-wide, and typing as bursts on a 0.5 s grid with no key names (`keys: "shortcuts"` also names Ctrl/Alt/Win chords). `focus: "app"` also logs which app is in front (its exe name); only `focus: "title"` logs window titles. `elements: true` also logs the accessible name of the control each click lands on (a button's "Save", a list item's text), never for password fields. There is no microphone capture; system audio only with `audio.source` = `system`.
- **Camera and process data only when asked.** `webcam` records a camera (video only, no sound) to `<output>.webcam.mp4`. `perf: true` samples system CPU and memory, plus the recorded window's app (its process id, exe name, CPU and memory), to `<recording>.perf.jsonl`.
- **App logs only when you name them.** `start_recording` `logs` reads just the files you list, and only lines written while it records; they are stored next to the recording and masked for secrets before they reach an index or a bug report.
- **Deleting data.** `delete_recording` removes a recording with its sidecars (event log, webcam, a transcript saved next to it as `<video>.srt`, index with its screen text, markers) and registry entry, asking you first when the client supports it. What tools made from it under `SCREENCAST_HOME` goes too: edits, a transcript written to `edits/` (the `transcribe` default), its translations, and `bug_report` and `step_guide` folders, as noted in `derived.jsonl` when they were made (`includeDerived: false` keeps them). Files a call wrote outside `SCREENCAST_HOME` stay. Otherwise delete files under `SCREENCAST_HOME`, or set `SCREENCAST_RETENTION_DAYS` (and `SCREENCAST_EDITS_RETENTION_DAYS` for edits); recordings are never deleted automatically.

## Sponsor

Screencast MCP is built in the open by TMHSDigital. If it records, checks, or demos your work, [sponsoring on GitHub](https://github.com/sponsors/TMHSDigital) keeps it maintained: new FFmpeg and Windows releases, the CI that tests every release on x64 and ARM64, and the next tools on the [roadmap](ROADMAP.md). `npm fund` in a project that uses it links here too.

Sponsoring does not change the license; for commercial use see [License](#license).

## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) (development setup and project structure) and the [Code of Conduct](CODE_OF_CONDUCT.md). Security reports go through [SECURITY.md](SECURITY.md).

## License

Released under the [CC-BY-NC-ND-4.0](LICENSE) license: free to use and share for non-commercial purposes, with attribution and without modification. For other uses, [open an issue](https://github.com/TMHSDigital/screencast-mcp/issues).

**Can I use it at work?** Only for non-commercial purposes under this license. If your use is commercial (inside a paid product or service, or work done mainly for commercial advantage), or you are not sure, [open an issue](https://github.com/TMHSDigital/screencast-mcp/issues) to ask about a commercial license. The licensing model is described in the [TMHSDigital licensing standard](https://github.com/TMHSDigital/Developer-Tools-Directory/blob/main/standards/licensing.md).

<div align="center">
<br />

[**Documentation**](https://tmhsdigital.github.io/screencast-mcp/) · [**Sponsor**](https://github.com/sponsors/TMHSDigital) · [**Roadmap**](ROADMAP.md) · [**Report an issue**](https://github.com/TMHSDigital/screencast-mcp/issues) · [**License**](LICENSE)

<sub>Built by <a href="https://github.com/TMHSDigital">TMHSDigital</a> · <a href="#screencast-mcp">Back to top ↑</a></sub>

</div>
