// Descriptions for output fields, shown on the docs site's tool pages only.
// The output schemas stay undescribed to keep tools/list small; this is where
// a reader learns what a field holds. src/__tests__/toolDocs.test.ts fails
// when a field has no entry here or an entry names a field that is gone.

/** Fields that mean the same thing in every tool that returns them. */
export const COMMON_OUTPUT_DOCS = {
  outputPath: "Path of the file written.",
  sessionId: "Id of the recording session.",
  recordedSec: "Seconds recorded so far, with paused time left out.",
  inlineImages: "Number of images returned inline with the result.",
};

/** Per-tool fields, and per-tool wording where the common one does not fit. */
export const OUTPUT_DOCS = {
  start_recording: {
    sessionId: "Id of the new session, or an `arm-` id when the start waits on a trigger.",
    status: "`recording`, or `armed` when the start waits on a trigger.",
    backend: "Capture backend: `gdigrab`, `wgc` or `ddagrab`; `auto` for an armed start with none chosen.",
    outputPath: "Path the recording is written to; empty while armed.",
  },
  stop_recording: {
    status:
      "`stopped`; a session that had already ended keeps its status (`failed`, `orphaned`); an arm id gives `cancelled`, `timeout` or `failed`.",
    outputPath: "Path of the recording; empty when an armed start never recorded.",
    durationSec: "Length of the recording in seconds; null when nothing was recorded or it could not be read.",
    endReason:
      "For a session that had already ended, why: `max_duration`, `window_closed`, `crashed`, `shutdown` or `stopped`; null when unknown.",
    error: "For a session that had already ended in a failure, the capture's own error (the end of ffmpeg's output); an unstarted arm's error.",
  },
  pause_recording: {
    status: "Always `paused`.",
  },
  resume_recording: {
    status: "Always `recording`.",
  },
  save_replay: {
    durationSec: "Length of the saved clip in seconds; can be less than asked when the buffer is young.",
  },
  list_sessions: {
    count: "Number of sessions returned, after the filters and limit.",
    sessions: "The sessions, newest first.",
    "sessions[].id": "Session id, as the other session tools take it.",
    "sessions[].status": "`recording`, `paused`, `stopped`, `failed` or `orphaned`.",
    "sessions[].outputPath": "Path of the session's recording file.",
    "sessions[].alive": "True while the capture process runs, or for a paused session the server holding it.",
  },
  get_session: {
    id: "The session id, or the `arm-` id of an armed start.",
    status:
      "`recording`, `paused`, `stopped`, `failed` or `orphaned`; an arm id gives `armed`, `starting`, `started`, `timeout`, `cancelled` or `failed`.",
    outputPath: "Path of the session's recording file; empty for an arm id.",
    alive: "True while the capture process runs, or for a paused session the server holding it.",
    fileExists: "Whether the recording file is on disk.",
  },
  read_events: {
    eventsPath: "Path of the event log (`.jsonl`) that was read.",
    total: "Number of events in the log.",
    matched: "Number of events that passed the filters.",
    returned: "Number of events in this result, after `limit`.",
    summary:
      "Count per kind over the whole log: `clicks`, `moves`, `shortcuts`, `typingBursts`, `scrolls`, `gaps`, `appSwitches`.",
  },
  add_marker: {
    count: "Number of markers on the recording after this call.",
    markersPath: "Path of the markers sidecar file (`markers.json`).",
  },
  review_recording: {
    input: "Path of the recording being reviewed.",
    durationSec: "Length in seconds; null when the file does not report one.",
    width: "Frame width in pixels; null when there is no video stream.",
    height: "Frame height in pixels; null when there is no video stream.",
    fps: "Frames per second; null when it could not be read.",
    hasAudio: "Whether the file has an audio stream.",
  },
  screenshot: {
    target: "The target string the call asked for.",
    backend: "Capture backend used: `gdigrab` or `wgc`.",
  },
  sample_frames: {
    frameDir: "Folder the frames were written to.",
    frameCount: "Number of frames this call wrote.",
    frames: "Paths of the PNG frames this call wrote.",
    mode: "How frames were picked, with its setting: `fps=<n>`, `timestamps=[...]` or `scenes (threshold <n>)`.",
  },
  screen_diff: {
    identical: "True when no changed region was found.",
    ssim: "ffmpeg's overall SSIM score for the pair; null when it could not be read.",
    meanDiff: "Mean absolute brightness difference, 0 (identical) to 1.",
    changedFraction: "Share of the comparison grid's cells that changed, 0 to 1.",
    regions: "Boxes around changed areas (`x`, `y`, `width`, `height`) in b's pixels, largest first, at most 20.",
  },
  wait_for_change: {
    outcome: "`changed`, `settled`, `matched` (mode text), `timeout` or `cancelled`.",
    mode: "The mode that ran: `change`, `settle` or `text`.",
    elapsedSec: "Seconds waited until the outcome.",
    regions: "Boxes (`x`, `y`, `width`, `height`) of what changed, or of the matched text, in screenshot pixels.",
    origin: "The target's top-left corner on the desktop; add it to a region for desktop pixels.",
    "origin.x": "Desktop x of the target's left edge, in pixels.",
    "origin.y": "Desktop y of the target's top edge, in pixels.",
  },
  find_text: {
    imageSize: "Size of the image or frame that was read; match boxes are in its pixels.",
    "imageSize.width": "Width in pixels.",
    "imageSize.height": "Height in pixels.",
    matches: "With `query`: what matched, each with its text and its box in image pixels.",
    redactRegions: "With `redact`: one padded rectangle per match, ready to pass to redact_region.",
  },
  index_recording: {
    indexPath: "Path of the index file written (`.index.json`).",
    segments: "Number of time segments in the index.",
  },
  search_recording: {
    total: "Number of matches, before `limit`.",
    hits: "The matches, best first: `start`, `end` and `t` in seconds, `score`, and the matched text.",
  },
  get_media_info: {
    input: "Path of the file probed.",
    durationSec: "Length in seconds; null when the file does not report one.",
    width: "Frame width in pixels, after rotation; null when there is no video stream.",
    height: "Frame height in pixels, after rotation; null when there is no video stream.",
    fps: "Frames per second; null when it could not be read.",
    videoCodec: "Codec name of the video stream, e.g. `h264`; null when there is none.",
    audioCodec: "Codec name of the audio stream, e.g. `aac`; null when there is none.",
  },
  keystroke_overlay: {
    badges: "Number of badges (clicks, shortcuts, typing) planned or drawn; 0 writes nothing.",
  },
  cursor: {
    segments: "Number of points in the cursor path that was drawn.",
  },
  backdrop: {
    width: "Width of the finished canvas in pixels.",
    height: "Height of the finished canvas in pixels.",
  },
  transcribe: {
    outputPath: "Path of the SRT file written.",
    srtPath: "The same path as `outputPath`, under its older name.",
    cues: "Number of subtitle cues written; 0 when no speech was recognised.",
    text: "The transcript as plain text, cut off after 4000 characters.",
  },
  chapters: {
    chapters: "The chapters, in order.",
    "chapters[].start": "Where the chapter starts, in seconds.",
    "chapters[].end": "Where the chapter ends, in seconds.",
    "chapters[].title": "The chapter's title.",
    youtube: "Chapter list for a YouTube description: one `timestamp title` line per chapter.",
  },
  clip: {
    outputPath: "Path of the first clip written.",
    outputs: "Paths of every clip written, in segment order.",
    count: "Number of clips written.",
  },
  cut_by_transcript: {
    cuts: "The spans removed: `start` and `end` in seconds, `text`, and `exact` (false when an edge was estimated).",
    removedSec: "Total seconds removed.",
  },
  list_audio_devices: {
    devices: "Names of the DirectShow audio devices.",
    loopbackDevice: "The device that likely captures system audio; null when none was found.",
    note: "How to use the loopback device, or what to do when there is none.",
  },
  list_video_devices: {
    devices: "Names of the DirectShow cameras.",
  },
  list_targets: {
    full: "The whole desktop, across every monitor.",
    "full.target": "Always `full`.",
    "full.bounds": "The desktop's rectangle in pixels: `x`, `y`, `width`, `height`.",
    monitors: "One entry per monitor.",
    "monitors[].target": "Target string to pass to capture tools, `monitor:<index>`.",
    "monitors[].index": "The monitor's number, as used in its target string; 0 is the primary.",
    "monitors[].primary": "Whether this is the primary monitor.",
    "monitors[].bounds": "The monitor's rectangle on the desktop in pixels: `x`, `y`, `width`, `height`.",
    "monitors[].dpi": "Effective DPI (96 is 100% scaling); null when Windows did not report it.",
    "monitors[].scale": "Display scaling factor (dpi / 96), e.g. 1.5 for 150%; null when the DPI is unknown.",
    windows: "The visible windows, topmost first.",
    "windows[].target": "Target string to pass to capture tools: `window:hwnd=<n>`, or `window:<title>` without a handle.",
    "windows[].title": "The window's title.",
    "windows[].exe": "Executable name of the owning process; null when unknown.",
    "windows[].pid": "Id of the owning process; null when unknown.",
    "windows[].hwnd": "The window handle, valid until the app closes the window; null when unknown.",
    "windows[].bounds": "The window's visible frame on the desktop in physical pixels: `x`, `y`, `width`, `height`.",
    "windows[].minimized": "Whether the window is minimized.",
    "windows[].cloaked": "True when Windows hides it though it counts as visible, e.g. on another virtual desktop.",
    "windows[].capturable": "Whether the default backend (`gdigrab`) can capture it.",
    "windows[].wgcCapturable": "Whether backend `wgc` can capture it.",
    wgcAvailable: "Whether this ffmpeg has the `wgc` backend (FFmpeg 8+ on Windows).",
    note: "Reminders on using the target strings.",
  },
  doctor: {
    ok: "True when `problems` is empty.",
    problems: "What is missing or misconfigured, each with how to fix it.",
    server: "The running server.",
    "server.version": "Version of screencast-mcp.",
    "server.node": "Node.js version, e.g. `v22.11.0`.",
    "server.platform": "Operating system as Node names it, e.g. `win32`.",
    "server.arch": "CPU architecture, e.g. `x64`.",
    "server.windowsBuild": "Windows build number (null elsewhere); below 19041 window targets use gdigrab instead of WGC.",
    ffmpeg: "The ffmpeg binary the server uses.",
    "ffmpeg.found": "Whether ffmpeg ran.",
    "ffmpeg.path": "Where the binary is; null when it was not found.",
    "ffmpeg.version": "Its version string; null when it could not be read.",
    "ffmpeg.major": "Major release number; null when it could not be read.",
    "ffmpeg.meetsFfmpeg8": "Whether it is FFmpeg 8 or newer; null when the version is unknown.",
    ffprobe: "The ffprobe binary the server uses.",
    "ffprobe.found": "Whether ffprobe ran.",
    "ffprobe.path": "Where the binary is; null when it was not found.",
    "ffprobe.version": "Its version string; null when it could not be read.",
    "ffprobe.major": "Major release number; null when it could not be read.",
    filters: "Optional ffmpeg filters by name, true when this build has them.",
    devices: "Capture devices this ffmpeg has.",
    "devices.gdigrab": "Whether the `gdigrab` screen capture device is present.",
    "devices.dshow": "Whether the DirectShow device (microphones, cameras) is present.",
    wgc: "The Windows Graphics Capture backend.",
    "wgc.available": "Whether backend `wgc` can be used (the `gfxcapture` filter is present).",
    ocr: "The Windows OCR engine that find_text uses.",
    "ocr.available": "Whether the OCR engine works here.",
    "ocr.language": "Language tag the engine reads by default; null when OCR is unavailable.",
    "ocr.languages": "Language tags of every installed OCR language.",
    storage: "Where outputs are kept.",
    "storage.home": "The SCREENCAST_HOME folder.",
    "storage.homeExists": "Whether that folder exists yet.",
    env: "Environment variables the server reads, each with its value or null when unset.",
  },
  zoom: {
    keyframes: "The zoom plan: at `t` seconds, the rectangle (`x`, `y`, `width`, `height`) to fill the frame, or `full`.",
  },
  pipeline: {
    processes: "Number of ffmpeg runs the pipeline needs.",
    steps: "One line per step, saying what it does.",
  },
  timeline: {
    durationSec: "Length of the finished video in seconds.",
    clips: "The main-track clips, in order, as placed.",
    "clips[].file": "The clip's file, as given.",
    "clips[].start": "Where the clip starts in the result, in seconds.",
    "clips[].length": "How long the clip runs, in seconds.",
  },
  bug_report: {
    outputDir: "Folder holding the report's files.",
    reportPath: "Path of the Markdown report (`report.md`).",
    jsonPath: "Path of the same report as data (`report.json`).",
    clipPath: "Path of the trimmed, redacted video (`clip.mp4`).",
  },
  step_guide: {
    outputDir: "Folder holding the guide and its screenshots.",
  },
};
