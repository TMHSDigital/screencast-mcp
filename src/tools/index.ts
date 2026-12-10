/**
 * Every tool's register function, in the order tools/list shows them (#500).
 * A new tool is its file, one line here, and an entry in TOOLSETS
 * (src/utils/toolsets.ts); the server registers this list in order.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { register as registerStartRecording } from "./startRecording.js";
import { register as registerStopRecording } from "./stopRecording.js";
import { register as registerDeleteRecording } from "./deleteRecording.js";
import { register as registerPauseRecording } from "./pauseRecording.js";
import { register as registerResumeRecording } from "./resumeRecording.js";
import { register as registerSaveReplay } from "./saveReplay.js";
import { register as registerListSessions } from "./listSessions.js";
import { register as registerGetSession } from "./getSession.js";
import { register as registerReadEvents } from "./readEvents.js";
import { register as registerAddMarker } from "./addMarker.js";
import { register as registerReviewRecording } from "./reviewRecording.js";
import { register as registerScreenshot } from "./screenshot.js";
import { register as registerSampleFrames } from "./sampleFrames.js";
import { register as registerContactSheet } from "./contactSheet.js";
import { register as registerScreenDiff } from "./screenDiff.js";
import { register as registerWaitForChange } from "./waitForChange.js";
import { register as registerFindText } from "./findText.js";
import { register as registerIndexRecording } from "./indexRecording.js";
import { register as registerSearchRecording } from "./searchRecording.js";
import { register as registerGetMediaInfo } from "./getMediaInfo.js";
import { register as registerTrim } from "./trim.js";
import { register as registerConcat } from "./concat.js";
import { register as registerConvert } from "./convert.js";
import { register as registerExportGif } from "./exportGif.js";
import { register as registerCrop } from "./crop.js";
import { register as registerScale } from "./scale.js";
import { register as registerSpeed } from "./speed.js";
import { register as registerOverlay } from "./overlay.js";
import { register as registerCompose } from "./compose.js";
import { register as registerPerfOverlay } from "./perfOverlay.js";
import { register as registerTranslateSubtitles } from "./translateSubtitles.js";
import { register as registerCallout } from "./callout.js";
import { register as registerKeystrokeOverlay } from "./keystrokeOverlay.js";
import { register as registerCursor } from "./cursor.js";
import { register as registerBackdrop } from "./backdrop.js";
import { register as registerCompress } from "./compress.js";
import { register as registerExtractAudio } from "./extractAudio.js";
import { register as registerNormalizeAudio } from "./normalizeAudio.js";
import { register as registerDenoise } from "./denoise.js";
import { register as registerTranscribe } from "./transcribe.js";
import { register as registerBurnSubtitles } from "./burnSubtitles.js";
import { register as registerChapters } from "./chapters.js";
import { register as registerClip } from "./clip.js";
import { register as registerCutIdle } from "./cutIdle.js";
import { register as registerCutByTranscript } from "./cutByTranscript.js";
import { register as registerRedactRegion } from "./redactRegion.js";
import { register as registerListAudioDevices } from "./listAudioDevices.js";
import { register as registerListVideoDevices } from "./listVideoDevices.js";
import { register as registerListTargets } from "./listTargets.js";
import { register as registerDoctor } from "./doctor.js";
import { register as registerXfadeTransition } from "./xfadeTransition.js";
import { register as registerAssembleHighlights } from "./assembleHighlights.js";
import { register as registerTitleCard } from "./titleCard.js";
import { register as registerMusicBed } from "./musicBed.js";
import { register as registerNarrate } from "./narrate.js";
import { register as registerReframe } from "./reframe.js";
import { register as registerZoom } from "./zoom.js";
import { register as registerPipeline } from "./pipeline.js";
import { register as registerTimeline } from "./timeline.js";
import { register as registerExportPreset } from "./exportPreset.js";
import { register as registerBugReport } from "./bugReport.js";
import { register as registerStepGuide } from "./stepGuide.js";

export const TOOL_REGISTRARS: ReadonlyArray<(server: McpServer) => void> = [
  registerStartRecording,
  registerStopRecording,
  registerDeleteRecording,
  registerPauseRecording,
  registerResumeRecording,
  registerSaveReplay,
  registerListSessions,
  registerGetSession,
  registerReadEvents,
  registerAddMarker,
  registerReviewRecording,
  registerScreenshot,
  registerSampleFrames,
  registerContactSheet,
  registerScreenDiff,
  registerWaitForChange,
  registerFindText,
  registerIndexRecording,
  registerSearchRecording,
  registerGetMediaInfo,
  registerTrim,
  registerConcat,
  registerConvert,
  registerExportGif,
  registerCrop,
  registerScale,
  registerSpeed,
  registerOverlay,
  registerCompose,
  registerPerfOverlay,
  registerTranslateSubtitles,
  registerCallout,
  registerKeystrokeOverlay,
  registerCursor,
  registerBackdrop,
  registerCompress,
  registerExtractAudio,
  registerNormalizeAudio,
  registerDenoise,
  registerTranscribe,
  registerBurnSubtitles,
  registerChapters,
  registerClip,
  registerCutIdle,
  registerCutByTranscript,
  registerRedactRegion,
  registerListAudioDevices,
  registerListVideoDevices,
  registerListTargets,
  registerDoctor,
  registerXfadeTransition,
  registerAssembleHighlights,
  registerTitleCard,
  registerMusicBed,
  registerNarrate,
  registerReframe,
  registerZoom,
  registerPipeline,
  registerTimeline,
  registerExportPreset,
  registerBugReport,
  registerStepGuide,
];
