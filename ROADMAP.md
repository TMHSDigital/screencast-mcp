<!-- standards-version: 1.10.0 -->

# Roadmap

**Current:** see `package.json` and the [CHANGELOG](CHANGELOG.md). The
[issue tracker](https://github.com/TMHSDigital/screencast-mcp/issues) is the
source of truth for open work; this page groups it.

Versions below are npm versions. Tags 0.11.0 to 0.27.3 (and 0.1.0, 0.2.0,
0.8.13) never reached npm (#190); everything they carried first shipped on npm
in 0.33.0.

## Shipped

**Capture, watch, minimal edit.** stdio server; ffmpeg/ffprobe detection with an
install hint; `start_recording`, `stop_recording`, `list_sessions`,
`get_session`, `screenshot`; a locked, cross-process session registry with orphan
reaping; multi-monitor, region, and window targets (by title, `exe=`, `hwnd=`),
DPI-aware; `sample_frames` returning image content; `get_media_info`; `trim`,
`concat`, `convert`; quality presets.

**Full edit surface and audio.** `crop`, `scale`, `speed`, `overlay`,
`compress`, `clip`, `extract_audio`, `redact_region` (solid box by default),
system-audio capture and `list_audio_devices`.

**Produce.** `assemble_highlights`, `xfade_transition`, `title_card`,
`music_bed`, `reframe`, `export_preset`, `export_gif`, `contact_sheet`, and
`pipeline` (several edits as one ffmpeg process).

**Captions, annotation, audio polish** (0.33.0). `transcribe` (FFmpeg 8
whisper) and `burn_subtitles` (#120); `zoom`, including zoom toward clicks and
click rings (#119); the input event log and `read_events` (#118); `callout`
(#121); `cut_idle` (#122); `normalize_audio` and `denoise` (#123).

**Agent loop.** `wait_for_change`, `screen_diff`, `find_text` (Windows OCR,
whole-clip scans), the review player MCP App with `review_recording` and
`player_frames` (#128), MCP prompts and resources (#126), and the Windows
Graphics Capture backend for covered windows (`backend: "wgc"`, #113).

**Distribution and hardening.** npm with provenance, the MCP Registry listing
(#90), a one-click Claude Desktop bundle (#127), the docs site with workflow
recipes (#129), ffmpeg-backed integration and tool-layer tests on Windows with
FFmpeg 8 (#78, #192), CodeQL, releases gated on green CI (#190), and several
correctness rounds (A/V sync, job timeouts and cancellation, privacy and
retention, see CHANGELOG).

**Typed metadata, setup, and docs** (0.43.0). `registerTool` with titles,
annotations, and output schemas (#212); FFmpeg 8 up front, `doctor`, and a
slimmer tarball (#195); `list_targets` (#213); docs, positioning, and release
process (#193, #194, #196, #216, #217, #219, #224).

**Smaller tool surface and safety** (0.44.0 to 0.44.2). Server instructions,
opt-in toolsets, and merged tools (#214); output paths confined to MCP roots or
`SCREENCAST_ALLOWED_DIRS` (#221); opt-in capture consent through elicitation
(#222); typed tests and stricter TypeScript (#220); an agent eval harness
(#223).

**Agent workflows** (0.45.0). `bug_report` (#198), instant replay with
`save_replay` (#197), `keystroke_overlay` (#169), `backdrop` (#171), and
markers and chapters (#174).

**Pipeline polish and search** (0.46.0). Pipeline ops for `cut_idle`, audio,
subtitles, and click zoom, plus named recipes (#244); `index_recording` /
`search_recording` (#245); `step_guide` (#172); transcript-based editing
(#173).

**GPU capture and reach** (0.47.0). `ddagrab` and hardware encoders (#199);
`pause_recording` / `resume_recording` and webcam picture-in-picture (#200);
a re-rendered cursor with spotlight (#170); `narrate` voiceover (#175); a
Claude Code plugin (#177); a headless CLI and GitHub Action (#179); generated
tool reference pages and `llms.txt` (#202).

**Hardening and onboarding** (0.48.0). Network paths refused and input paths
confined; recipe overrides in source space (#251); pause/resume/stop serialized
(#252); encoder size limits and x264 retry (#253); `narrate` and OCR past the
command-line limit (#254); index and search fixes (#255); `.srt` sidecars
(#256); CLI and Action robustness (#257); bounded replay event log (#258);
transcript cue numbers and `step_guide` size (#259); FFmpeg 8 on every CI leg
and timestamp-based smoke tests (#260); every tool tested through MCP, with
coverage (#261); `screencast-mcp setup` (#267); the Action's sticky PR comment
(#268).

**Sessions you can follow** (0.49.0). Resource subscriptions for sessions
(#324); `redact_region` and `callout` on still images (#319);
`delete_recording` (#321); parallel frame extraction and faster OCR prep
(#290, #291); one capture per `wait_for_change` (#292).

**Recordings with context** (0.50.0). Capture consent on by default where the
client supports elicitation (#266); triggered recording with `startWhen`
(#336); app logs (#334), performance tracks (#335), hotkeys (#337), clicked UI
elements (#333) and app focus (#323) recorded alongside the video;
re-renderable edits (#340); `compose` (#338); fast-forward ranges (#320);
`wait_for_change` text mode and WGC (#318, #317); multi-language subtitle
tracks (#339); a bundled npm package (#265).

**WGC and reliability** (0.51.x). WGC system audio (#316); a Windows on ARM64 CI leg (#246); `perf_overlay`
(#335); start cleanup on failure (#307); hung edit jobs stopped and retried
(#281); start/stop and pause/resume races (#342, #343); search and masking
cost (#346, #347).

**Unattended capture** (0.52.0, 0.53.0). Pipeline secret redaction (#341);
free-space checks (#354); CLI and Action events, perf, logs and bug reports
(#355); `saveWhen` replay saves (#356); `cut_idle` sensitivity (#353);
sidecars moved through pipeline edits (#352); session labels and search
(#366).

**Pipeline music and titles** (0.54.0, 0.55.0). `pipeline` `music` (#367) and
`title_card` (#367) steps; a faster `initialize` (#358); window targets record
through WGC by default, restore a minimized window, and pin when WGC can't be
used; review-player redaction windows and keyboard shortcuts (#377, #380); a
publish job that runs no dependency code (#363).

**A full editor** (0.57.0). A `timeline` tool for multi-clip edits with
transitions, upper-track overlays and ducked audio (#417); color grading and
LUTs (#418); transform and enhance (#419); fades, freeze frames and reverse
(#420); eased speed ramps, interpolated slow motion and fps conversion
(#421); keyframed overlay layers with enter/exit and blend modes (#422);
animated text and richer title cards (#423); word-by-word captions (#424);
chroma key and webcam framing (#425); audio mixing and click-free cuts
(#426); motion-tracked redaction (#427); codec, GPU and size-target export
control (#428); titled thumbnails (#429); preview renders (#430).

**Editing follow-ups** (0.58.0). A pipeline `cut` op and Cut selection in
the review player (#375); `retarget` to apply a saved edit to a new take
(#403); clipping by marker in `trim`, `export_gif` and `bug_report` (#402);
cached window shims for faster `window:` targets (#393).

**From a demo session** (0.59.0). WGC falls back to gdigrab when an idle window gives
no first frame (#436); caller-written event logs and a scripted-demo workflow
(#437); steps on timeline still clips (#438); `fontFile` on the text step
(#439); output folders created as needed (#440).

**Replay, notes and secrets** (0.60.0). `record --replay` keeps only the last
seconds of a long CI run (#401); notes and a secret scan in the review player
(#376, #374), with clicks and captions on its timeline (#378); `ignoreRegions`
for `wait_for_change` and `screen_diff` (#400); an OCR language setting (#379);
sidecars named after the whole file (#394); faster OCR scans of long videos
(#391); two-pass vidstab stabilizing (#432); QR codes on end cards (#434).

**CLI and capture health** (0.61.0 to 0.63.0). `screencast-mcp tools` and
`call <tool> --help` (#495); a Sponsor button and `npm fund`; frame counts
(`captureStats`) in `stop_recording` and `get_session` (#464); Whisper models
found without configuration.

**Markers, review and clean-up** (0.65.0 to 0.67.0). `add_marker` lists,
renames, moves and removes markers (#466); `screencast-mcp review` opens the
review player in a browser (#467); saved pipeline recipes (#496); bulk
`delete_recording` by age or count (#465); click rings and `bold` on pipeline
zoom and title_card steps (#499).

**Agents at the wheel** (0.69.0 to 0.71.1). Pause and resume on `wgc` window
recordings (#316); capture grants for a window or area (#522); `record --mark`
turns test output into markers (#523); a pipeline `narrate` step (#524);
`compose alignClock` for recordings made together (#525); waiting for a window
to open or close (#526); looking at a recording while it runs (#527); extra
loopback devices and `record --args-env`; a webcam bubble that moves out of
the way of clicks (#435).

**More from one take** (0.72.0). `pipeline` exports several deliverables from
one render (#562); replay buffers carry app logs and perf samples (#563); the
secret scan reads every scene change and can verify its output (#564);
`get_session` lists what was made from a recording (#565); `screen_diff`
compares two moments (#561); look tools take a marker (#590); `compose
alignClock` takes paused recordings (#591); `setup` adds Windsurf and Gemini
CLI (#589).

## Now

- Publish the Action to GitHub Marketplace (#264)

## Next

- An opt-in input tool to click and type into the recorded window (#441)
- Editing follow-ups: webcam background blur (#431), OCR-tracked redaction and callouts (#433)
- Visual baseline assertions ("golden flows") for desktop-app regression tests in CI (#269)
- Scheduled agent evals and a tool-selection scoreboard (#270)
- Directory listings and install badges (#178)
- Sharing via S3-compatible storage and YouTube upload (#176)
- A commercial-use path for the NC license (#201)
- Launch and community: Discussions, a gallery, a launch video (#271)

Bigger bets, not yet scheduled:

- A flight recorder for computer-use agents (#272)
- Remote Windows capture over Streamable HTTP (#273)

## Not planned

- **Cross-platform capture** (x11grab / avfoundation, #15). Capture stays
  Windows-only. The edit and produce tools, frame sampling and diffing already
  run on any OS with ffmpeg; OCR (`find_text`, `index_recording` text,
  `wait_for_change` text mode, `bug_report` / `step_guide` redaction and
  captions) and `narrate` need Windows.
- **Microphone capture.** System audio only.

## Path to 1.0

1.0 is a promise about the tool interface, not a feature milestone.

**What freezes at 1.0**

- Tool names, and the names, types, and meaning of existing parameters and
  result fields.
- Environment variable names and the default output layout under
  `SCREENCAST_HOME`.
- Prompt and resource names.

Adding a tool, an optional parameter, or a result field stays a minor release.

**Deprecation policy (from 1.0)**

- A tool or parameter to be removed is first marked deprecated in its
  description and in the CHANGELOG, and keeps working for at least one minor
  release.
- Removal or an incompatible change only happens in a major release.

**Criteria for 1.0**

- Tool metadata settled (#212) and the tool surface consolidated (#214), since
  both rename or merge tools. Met in 0.43.0 and 0.44.0.
- Tool-layer tests cover every tool through an MCP client. Met in 0.48.0 (#261):
  a guard test fails when a registered tool has no case.
- No open `bug` issues at high priority.
- Release hygiene: curated, dated release notes and no docs-only releases
  (#219). Met in 0.43.0.
