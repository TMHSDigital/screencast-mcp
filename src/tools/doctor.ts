import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { activeGrants, confirmCaptureMode } from "../utils/consent.js";
import { errorResponse, okResponse } from "../utils/errors.js";
import { packageVersion } from "../utils/packageRoot.js";
import { READ_ONLY, looseOutput } from "../utils/toolSpec.js";
import { detectFfmpeg, ffmpegBinaries, hasFilter, wgcAvailable, windowsBuild, WGC_MIN_BUILD, type FfmpegTools } from "../utils/ffmpeg.js";
import { allowedOutputDirs, envAllowedDirs, homeRoot } from "../utils/paths.js";
import {
  FFMPEG_FEATURE_MAJOR,
  KEY_FILTERS,
  devicesTextAsync,
  envSettings,
  settingProblems,
  locateAsync,
  ocrStatus,
  ocrLanguageProblem,
  parseDevices,
  parseFfmpegVersion,
  stabilizerFor,
  versionTextAsync,
} from "../utils/capabilities.js";
import { parseToolsets, SELECTABLE_TOOLSETS } from "../utils/toolsets.js";
import { formatBytes, freeBytes, LOW_FREE_BYTES, storageUsage } from "../utils/storage.js";
import { ttsStatus } from "../utils/narrate.js";
import { probeHwEncoders } from "../utils/gpu.js";
import { exportEncoderList } from "../utils/export.js";
import { findWhisperModel, whisperModelDir } from "../utils/captions.js";

const serverVersion = packageVersion();

const binary = z.looseObject({
  found: z.boolean(),
  path: z.string().nullable(),
  version: z.string().nullable(),
  major: z.number().nullable(),
});

const outputSchema = looseOutput({
  ok: z.boolean(),
  problems: z.array(z.string()),
  server: z.looseObject({ version: z.string(), node: z.string(), platform: z.string(), arch: z.string(), windowsBuild: z.number().nullable().optional() }),
  ffmpeg: binary.extend({ meetsFfmpeg8: z.boolean().nullable() }),
  ffprobe: binary,
  filters: z.record(z.string(), z.boolean()),
  devices: z.looseObject({ gdigrab: z.boolean(), dshow: z.boolean() }),
  wgc: z.looseObject({ available: z.boolean() }),
  ocr: z.looseObject({ available: z.boolean(), language: z.string().nullable(), languages: z.array(z.string()) }),
  storage: z.looseObject({ home: z.string(), homeExists: z.boolean() }),
  env: z.record(z.string(), z.string().nullable()),
});

/** An error's message and hint on one line. */
function errorText(err: unknown): string {
  const first = errorResponse(err).content[0];
  return first?.type === "text" ? first.text.replace(/\s*\n+\s*/g, " ") : String(err);
}

async function describeBinary(bin: string | null) {
  // Not found on PATH: nothing to run (a bare name would be looked up in the
  // current directory first).
  if (bin === null) return { found: false, path: null, version: null, major: null };
  const [text, path] = await Promise.all([versionTextAsync(bin), locateAsync(bin)]);
  const parsed = parseFfmpegVersion(text ?? "");
  return {
    found: text !== null,
    path: text !== null ? path : null,
    version: parsed.version,
    major: parsed.major,
    ...(parsed.inferred ? { majorInferred: true } : {}),
  };
}

export function register(server: McpServer): void {
  server.registerTool(
    "doctor",
    {
      title: "Check Setup",
      description:
        `Check the setup: ffmpeg/ffprobe (FFmpeg ${FFMPEG_FEATURE_MAJOR}+?), optional filters, capture ` +
        "devices, Windows OCR, settings, and enabled toolsets; `problems` says what is missing and how to " +
        "fix it. Call on first use or when a tool reports a missing feature.",
      inputSchema: {},
      outputSchema,
      annotations: READ_ONLY,
    },
    async () => {
      const problems: string[] = [];
      let tools: FfmpegTools | null = null;
      try {
        tools = detectFfmpeg();
      } catch (err) {
        // Names the missing binary and carries the install hint.
        problems.push(errorText(err));
      }
      // The version, where and devices probes run at once and off the event
      // loop (#497), so a doctor call does not stall other tools' progress.
      const [ffmpeg, ffprobe, devicesOut] = await Promise.all([
        describeBinary(tools?.ffmpeg ?? ffmpegBinaries().ffmpeg),
        describeBinary(tools?.ffprobe ?? ffmpegBinaries().ffprobe),
        tools ? devicesTextAsync(tools.ffmpeg) : Promise.resolve(null),
      ]);
      const meetsFfmpeg8 = ffmpeg.major === null ? null : ffmpeg.major >= FFMPEG_FEATURE_MAJOR;
      if (tools && meetsFfmpeg8 === false) {
        problems.push(
          `FFmpeg ${ffmpeg.version} is older than ${FFMPEG_FEATURE_MAJOR}: transcribe and backend "wgc" need FFmpeg ${FFMPEG_FEATURE_MAJOR}+. ` +
            "Windows: `winget install Gyan.FFmpeg`.",
        );
      }

      const filters: Record<string, boolean> = {};
      let devices = { gdigrab: false, dshow: false };
      if (tools) {
        for (const f of KEY_FILTERS) {
          filters[f.filter] = f.filter === "gfxcapture" ? wgcAvailable() : hasFilter(f.filter);
          if (!filters[f.filter] && !f.fallback && !(f.filter === "gfxcapture" && process.platform !== "win32")) {
            problems.push(`No ${f.filter} filter: ${f.tools} unavailable (needs ${f.why}).`);
          }
        }
        const names = parseDevices(devicesOut ?? "");
        devices = { gdigrab: names.includes("gdigrab"), dshow: names.includes("dshow") };
        if (process.platform === "win32" && !devices.gdigrab) {
          problems.push("This ffmpeg has no gdigrab device: screenshot and start_recording cannot capture the screen.");
        }
      }
      if (process.platform !== "win32") {
        problems.push("Not Windows: capture (screenshot, start_recording, list_targets) and OCR are unavailable; the watch and edit tools work.");
      }

      // GPU capture (#199): ddagrab and which hardware encoders pass a
      // trial encode (synthetic frames; nothing is captured). Optional, so
      // a missing one is not a problem: auto falls back to libx264.
      const gpu = tools
        ? {
            ddagrab: process.platform === "win32" && hasFilter("ddagrab"),
            encoders: await probeHwEncoders(tools.ffmpeg),
          }
        : null;

      // Window capture through WGC needs Windows 10 2004 or later (#597).
      const build = windowsBuild();
      if (build !== null && build < WGC_MIN_BUILD) {
        problems.push(`Windows build ${build} is older than ${WGC_MIN_BUILD} (Windows 10 2004): window: targets use gdigrab instead of Windows Graphics Capture, so a covered window is captured with what covers it.`);
      }
      const [ocr, tts] = await Promise.all([ocrStatus(), ttsStatus()]);
      if (process.platform === "win32" && !ocr.available) {
        problems.push(`Windows OCR unavailable: find_text cannot read the screen. ${ocr.error ?? "Install an OCR language (Settings > Time & language > Language)."}`);
      }
      const ocrLang = process.platform === "win32" ? ocrLanguageProblem(process.env, ocr.languages) : null;
      if (ocrLang) problems.push(ocrLang);
      if (process.platform === "win32" && !tts.available) {
        problems.push(`Windows speech unavailable: narrate cannot speak. ${tts.error ?? ""} Install a voice (Settings > Time & language > Speech).`.replace(/\s+/g, " "));
      }

      const env = envSettings();
      const model = env.SCREENCAST_WHISPER_MODEL;
      if (model && !existsSync(model)) problems.push(`SCREENCAST_WHISPER_MODEL points at a missing file: ${model}`);
      // Which model transcribe and captions would use (#463). No model is
      // not a problem (most work needs none), but it gets a note with the fix.
      const whisperChoice = findWhisperModel(undefined);
      const whisper = {
        filter: filters.whisper === true,
        model: whisperChoice?.path ?? null,
        source: whisperChoice?.source ?? null,
        modelsFolder: whisperModelDir(),
        ...(whisperChoice
          ? {}
          : { note: "No Whisper model: transcribe, captions and cut_by_transcript need one. Run `npx -y @tmhs/screencast-mcp setup --whisper-model base.en`, or put a ggml-*.bin model in the models folder." }),
      };
      const home = homeRoot();
      for (const dir of envAllowedDirs()) {
        if (!existsSync(dir)) problems.push(`SCREENCAST_ALLOWED_DIRS names a missing folder: ${dir}`);
      }
      const toolsets = parseToolsets(env.SCREENCAST_TOOLSETS ?? undefined);
      if (toolsets.unknown.length > 0) {
        problems.push(`SCREENCAST_TOOLSETS names unknown toolsets (ignored): ${toolsets.unknown.join(", ")}.`);
      }
      problems.push(...settingProblems());
      // Free space and what the store uses (#354): recordings and edits are
      // never pruned automatically, so the store can fill a drive unseen.
      const usage = existsSync(home) ? await storageUsage(home) : { freeBytes: await freeBytes(dirname(home)), bytes: null };
      if (usage.freeBytes !== null && usage.freeBytes < LOW_FREE_BYTES) {
        problems.push(
          `Only ${formatBytes(usage.freeBytes)} free on the drive holding SCREENCAST_HOME: a long recording can fail partway. Delete old recordings (delete_recording) or set SCREENCAST_HOME on a bigger drive.`,
        );
      }

      return okResponse({
        ok: problems.length === 0,
        problems,
        server: { version: serverVersion, node: process.version, platform: process.platform, arch: process.arch, windowsBuild: windowsBuild() },
        ffmpeg: { ...ffmpeg, meetsFfmpeg8 },
        ffprobe,
        filters,
        // What enhance { stabilize: true } uses unless a method is given (#432).
        ...(tools ? { stabilizer: stabilizerFor(filters) } : {}),
        devices,
        wgc: { available: filters.gfxcapture === true },
        ...(gpu ? { gpu } : {}),
        // Encoders per codec for edits' encode option (#428); built in, not trial-run.
        ...(tools ? { exportEncoders: exportEncoderList() } : {}),
        ocr,
        whisper,
        // Installed Windows voices for narrate (#175).
        tts,
        storage: {
          home,
          homeExists: existsSync(home),
          freeBytes: usage.freeBytes,
          ...(usage.bytes ? { bytes: usage.bytes } : {}),
          recordings: join(home, "recordings"),
          screenshots: join(home, "screenshots"),
          edits: join(home, "edits"),
          // Where caller-chosen outputs may go; null means unconfined (#221).
          allowedOutputDirs: allowedOutputDirs(),
        },
        env,
        // Which tool groups this server lists (SCREENCAST_TOOLSETS, #214).
        toolsets: { enabled: toolsets.enabled, available: ["all", ...SELECTABLE_TOOLSETS] },
        // Capture consent: the mode, and the still-capture grants the user gave this session (#522).
        consent: { mode: confirmCaptureMode(), grants: activeGrants(server) },
      });
    },
  );
}
