import { z } from "zod";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { release, version as osVersion } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { okResponse, ScreencastError } from "../utils/errors.js";
import { packageVersion } from "../utils/packageRoot.js";
import { WRITES_FILE, looseOutput } from "../utils/toolSpec.js";
import { requireFfmpeg, probeMedia } from "../utils/ffmpeg.js";
import { runEditJob } from "../utils/jobs.js";
import { planPipeline, type PipelineStep } from "../utils/pipeline.js";
import { exportAnimation } from "../utils/animExport.js";
import { DEFAULT_MAX_BYTES, type AnimFormat } from "../utils/anim.js";
import { markersOrChapters } from "../utils/chapters.js";
import { evenTimes, DEFAULT_SHEET_COUNT, DEFAULT_TILE_WIDTH, renderContactSheet } from "../utils/sheet.js";
import { scanVideoFrames, secretRegions, type VideoScan, SECRET_SCAN_FRAMES, MAX_SCAN_FRAMES } from "../utils/ocrScan.js";
import { parseEventsJsonl } from "../utils/events.js";
import { ocrStatus, parseFfmpegVersion, versionTextAsync } from "../utils/capabilities.js";
import { getMonitors } from "../utils/monitors.js";
import { assertReplaceAllowed, resolveOutputDir, subdir, stamp, rand } from "../utils/paths.js";
import { encodeInlineImages, DEFAULT_MAX_IMAGE_WIDTH } from "../utils/images.js";
import {
  DEFAULT_CLIP_SEC,
  DEFAULT_SCAN_EVERY_SEC,
  MAX_CLIP_SEC,
  MAX_STEPS,
  REPORT_FILES,
  buildReportMarkdown,
  clipWindow,
  markerWindow,
  DEFAULT_MARKER_AFTER_SEC,
  DEFAULT_MARKER_BEFORE_SEC,
  errorFindings,
  logExcerpt,
  perfLines,
  reconstructSteps,
  type BugReportData,
} from "../utils/bugReport.js";
import { DEFAULT_ERROR_PATTERN, DEFAULT_SECRET_PATTERN, maskSecrets } from "../utils/secrets.js";
import { resolveSessionMedia } from "../utils/sessionSource.js";
import { getStore } from "../context.js";
import { logsPath, parseLogsJsonl } from "../utils/logTail.js";
import { parsePerfJsonl, perfPath } from "../utils/perf.js";
import { redactRegionSchema } from "../utils/redact.js";
import { r3 } from "../utils/num.js";
import { requireSize, withWorkDir } from "../utils/editTool.js";

const serverVersion = packageVersion();

const inputSchema = {
  input: z.string().min(1).optional().describe("Recording path (uses its .events.jsonl)."),
  sessionId: z.string().min(1).optional().describe("Or a stopped session's id."),
  title: z.string().max(200).optional().describe("Issue title."),
  actual: z.string().max(4000).optional().describe("What happened."),
  expected: z.string().max(4000).optional().describe("What should happen."),
  start: z.number().nonnegative().optional().describe("Clip start s (default: end - clipSec)."),
  end: z.number().positive().optional().describe("Clip end s (default: recording end)."),
  clipSec: z.number().positive().max(MAX_CLIP_SEC).optional().describe(`Clip length without start (default ${DEFAULT_CLIP_SEC}).`),
  marker: z.string().min(1).optional().describe("Clip around this marker (default: the only one)."),
  before: z.number().nonnegative().optional().describe(`s before it (default ${DEFAULT_MARKER_BEFORE_SEC}).`),
  after: z.number().nonnegative().optional().describe(`s after it (default ${DEFAULT_MARKER_AFTER_SEC}).`),
  redact: z.boolean().optional().describe("Box out OCR-found secrets in every output (default true; needs Windows OCR)."),
  secretPattern: z.string().optional().describe("Secret regex (default: API keys, tokens, password: values)."),
  regions: z.array(redactRegionSchema).optional().describe("Extra boxes (video px; start/end on the clip clock)."),
  errorPattern: z.string().optional().describe("Error-line regex."),
  scanEverySec: z.number().positive().optional().describe(`OCR every N s (default ${DEFAULT_SCAN_EVERY_SEC}).`),
  maxFrames: z.number().int().min(1).max(MAX_SCAN_FRAMES).optional().describe(`Scan frame cap (default ${SECRET_SCAN_FRAMES}).`),
  gif: z.boolean().optional().describe("Also export a GIF (default true)."),
  keepAudio: z.boolean().optional().describe("Keep the recording's sound in the clip (default false: sound is not scanned or redacted)."),
  maxBytes: z.number().int().min(10_000).optional().describe(`GIF size budget (default ${DEFAULT_MAX_BYTES}).`),
  outputDir: z.string().optional().describe("Package folder (default: a new one in SCREENCAST_HOME/edits)."),
  overwrite: z.boolean().optional().describe("Replace a report already in outputDir."),
};

/** "1920x1080 @150% (primary)" per display, best-effort (Windows only). */
async function displayRows(): Promise<string | null> {
  if (process.platform !== "win32") return null;
  try {
    const monitors = await getMonitors();
    return monitors
      .map((m) => `${m.width}x${m.height}${m.dpi ? ` @${Math.round((m.dpi / 96) * 100)}%` : ""}${m.primary ? " (primary)" : ""}`)
      .join(", ");
  } catch {
    return null;
  }
}

export function register(server: McpServer): void {
  server.registerTool(
    "bug_report",
    {
      title: "Bug Report Package",
      description:
        "Package a recording as a paste-ready repro folder: secret-scanned, redacted clip and GIF, contact " +
        "sheet, steps from the event log, OCR'd errors, environment, report.md for gh issue create --body-file.",
      inputSchema,
      outputSchema: looseOutput({
        outputDir: z.string(),
        reportPath: z.string(),
        jsonPath: z.string(),
        clipPath: z.string(),
      }),
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      let createdDir: string | null = null;
      const written: string[] = [];
      try {
        if ((args.input === undefined) === (args.sessionId === undefined)) {
          throw new ScreencastError("Provide exactly one of: input (a recording path) or sessionId.");
        }
        const { ffmpeg } = requireFfmpeg();
        const source = await resolveSessionMedia(getStore(), args);
        const info = await probeMedia(source.path);
        const { width, height } = requireSize(info, source.path);
        const duration = info.videoDurationSec ?? info.durationSec;
        if (duration === null) throw new ScreencastError(`Could not read the duration of ${source.path}.`);
        const needMarkers = args.marker !== undefined || (args.start === undefined && args.end === undefined && args.clipSec === undefined);
        const marked = needMarkers ? markerWindow((await markersOrChapters(source.path, extra.signal)).markers, args) : null;
        const window = clipWindow(duration, marked ?? args);
        const clipLen = r3(window.end - window.start);
        const redact = args.redact !== false;
        const secretPattern = args.secretPattern ?? DEFAULT_SECRET_PATTERN;
        // Fail on a bad pattern before any work.
        maskSecrets(["x"], secretPattern);
        if (args.errorPattern !== undefined) maskSecrets(["x"], args.errorPattern);

        // The package folder: fixed names inside it, so refuse to clobber
        // an earlier report unless asked.
        const format: AnimFormat = "gif";
        const dir = resolveOutputDir(args.outputDir, subdir("edits")) ?? join(subdir("edits"), `bug-report-${stamp()}-${rand()}`);
        const paths = {
          markdown: join(dir, REPORT_FILES.markdown),
          json: join(dir, REPORT_FILES.json),
          clip: join(dir, REPORT_FILES.clip),
          gif: join(dir, REPORT_FILES.gif(format)),
          sheet: join(dir, REPORT_FILES.contactSheet),
        };
        const clash = Object.values(paths).filter((p) => existsSync(p));
        if (clash.length > 0 && !args.overwrite) {
          throw new ScreencastError(
            `The folder already holds a report: ${clash.join(", ")}. Pass overwrite: true to replace it, or choose another outputDir.`,
          );
        }
        // Replaced only where a single output could be (#256).
        for (const p of clash) assertReplaceAllowed(p, true);
        if (!existsSync(dir)) {
          mkdirSync(dir, { recursive: true });
          createdDir = dir;
        }
        const warnings: string[] = [];
        if (marked?.note) warnings.push(marked.note);

        return await withWorkDir("bug", async (work) => {
          // 1. One OCR scan of the clip window, for both the secret scan and
          //    the error text: nothing is encoded before redaction is known.
          let ocr: BugReportData["ocr"] = "unavailable";
          let scan: VideoScan | null = null;
          const status = await ocrStatus();
          if (status.available) {
            scan = await scanVideoFrames(
              source.path,
              {
                everySec: args.scanEverySec ?? DEFAULT_SCAN_EVERY_SEC,
                maxFrames: args.maxFrames ?? SECRET_SCAN_FRAMES,
                range: { start: window.start, duration: clipLen },
              },
              work,
              extra.signal,
            );
            ocr = "read";
          } else if (redact) {
            throw new ScreencastError(
              `The secret scan needs Windows OCR, which is unavailable here${status.error ? ` (${status.error})` : ""}.`,
              "Pass redact: false to package without it (then check the clip yourself before sharing), or run doctor.",
            );
          } else {
            warnings.push("Windows OCR is unavailable, so no error text was read.");
          }
          // The same boxes the pipeline and the CLI cover (#576).
          const found = scan && redact ? secretRegions(scan, secretPattern) : [];
          const regions = [...found, ...(args.regions ?? [])];
          const errors = scan ? errorFindings(scan.frames, args.errorPattern ?? DEFAULT_ERROR_PATTERN, redact ? secretPattern : null) : [];
          extra.signal.throwIfAborted();

          // 2. The clip: trim and redact fused into one encode (pipeline).
          const steps: PipelineStep[] = [
            { op: "trim", start: window.start, end: window.end },
            ...(regions.length > 0 ? [{ op: "redact" as const, regions, style: "box" as const }] : []),
          ];
          const plan = planPipeline(source.path, paths.clip, steps, {
            width,
            height,
            fps: info.fps ?? 30,
            durationSec: info.durationSec,
            // Sound is not scanned for secrets, so the clip leaves it out unless asked (#575).
            hasAudio: args.keepAudio === true && info.audioCodec !== null,
          });
          await runEditJob(plan.args, { output: paths.clip, durationSec: plan.durationSec, inputDurationSec: clipLen, extra });
          written.push(paths.clip);

          // 3. GIF and contact sheet, both from the redacted clip.
          let anim: Awaited<ReturnType<typeof exportAnimation>> | null = null;
          if (args.gif !== false) {
            anim = await exportAnimation(paths.clip, paths.gif, { format, maxBytes: args.maxBytes ?? DEFAULT_MAX_BYTES }, extra);
            written.push(paths.gif);
            if (anim.note) warnings.push(anim.note);
          }
          await renderContactSheet(paths.clip, evenTimes(clipLen, DEFAULT_SHEET_COUNT), paths.sheet, { tileWidth: DEFAULT_TILE_WIDTH }, extra.signal);
          written.push(paths.sheet);

          // 4. Steps from the event log.
          // Window titles from focus events (#323) can show a secret: mask steps like error text.
          // One masking pass for all the steps (#497): a custom pattern runs in
          // its own V8 context, which costs one setup per call, not per text.
          const rawSteps = source.eventsPath ? reconstructSteps(parseEventsJsonl(readFileSync(source.eventsPath, "utf8"))) : [];
          const maskedTexts = redact ? maskSecrets(rawSteps.map((s) => s.text), secretPattern) : null;
          const allSteps = maskedTexts ? rawSteps.map((s, k) => ({ ...s, text: maskedTexts[k] ?? s.text })) : rawSteps;
          const stepsNote = source.eventsPath
            ? allSteps.length === 0
              ? "The event log has no clicks, shortcuts, typing, or scrolls."
              : undefined
            : "The recording has no input event log (record with start_recording events: true).";

          // 4b. App logs around the clip (#334).
          const logFile = logsPath(source.path);
          const logs = existsSync(logFile)
            ? logExcerpt(parseLogsJsonl(readFileSync(logFile, "utf8")), window, redact ? secretPattern : null)
            : undefined;

          // 4c. Resource usage during the clip (#335).
          const perfFile = perfPath(source.path);
          const perf = existsSync(perfFile) ? perfLines(parsePerfJsonl(readFileSync(perfFile, "utf8")), window, source.record?.perf?.summary?.process) : [];

          // 5. Environment.
          const ff = parseFfmpegVersion((await versionTextAsync(ffmpeg)) ?? "");
          const displays = await displayRows();
          const record = source.record;
          const mask = (s: string) => (redact ? (maskSecrets([s], secretPattern)[0] ?? s) : s);
          const environment: Array<[string, string]> = [
            ["OS", `${osVersion()} (${release()}), ${process.arch}`],
            ...(displays ? [["Displays", displays] as [string, string]] : []),
            ...(record ? [["Recorded target", mask(record.target)] as [string, string]] : []),
            ...(record?.matchedWindow ? [["Window", mask(record.matchedWindow)] as [string, string]] : []),
            ...(record?.backend ? [["Capture backend", record.backend] as [string, string]] : []),
            [
              "Recording",
              `${width}x${height}${info.fps ? ` @ ${Math.round(info.fps * 100) / 100} fps` : ""}, ` +
                `${r3(duration)} s${info.videoCodec ? `, ${info.videoCodec}` : ""}`,
            ],
            ["ffmpeg", ff.version ?? "unknown"],
            ["screencast-mcp", `${serverVersion} (Node ${process.version})`],
          ];

          // 6. report.md and report.json.
          const data: BugReportData = {
            title: args.title?.trim() || "Bug report",
            ...(args.expected ? { expected: args.expected } : {}),
            ...(args.actual ? { actual: args.actual } : {}),
            createdAt: new Date().toISOString(),
            clip: { start: window.start, end: window.end, recordingDurationSec: r3(duration), width, height },
            files: {
              clip: REPORT_FILES.clip,
              ...(anim ? { gif: REPORT_FILES.gif(format) } : {}),
              contactSheet: REPORT_FILES.contactSheet,
            },
            ...(anim ? { gif: { format, sizeBytes: anim.sizeBytes, withinBudget: anim.withinBudget } } : {}),
            steps: allSteps.slice(0, MAX_STEPS),
            ...(allSteps.length > MAX_STEPS ? { stepsOmitted: allSteps.length - MAX_STEPS } : {}),
            ...(stepsNote ? { stepsNote } : {}),
            errors,
            ...(logs ? { logs } : {}),
            ...(perf.length ? { perf } : {}),
            ocr,
            redaction: {
              scanned: scan !== null && redact,
              ...(scan && redact ? { everySec: r3(scan.step), framesScanned: scan.frames.length } : {}),
              found: found.length,
              manual: args.regions?.length ?? 0,
              audio: info.audioCodec === null ? "none" : args.keepAudio === true ? "kept" : "dropped",
            },
            environment,
          };
          writeFileSync(paths.markdown, buildReportMarkdown(data));
          written.push(paths.markdown);
          writeFileSync(
            paths.json,
            JSON.stringify({ ...data, steps: allSteps, redaction: { ...data.redaction, regions } }, null, 2) + "\n",
          );
          written.push(paths.json);

          if (scan?.clamped) {
            warnings.push(`The scan interval was widened to ${r3(scan.step)} s to fit maxFrames.`);
          }
          const { images } = await encodeInlineImages([paths.sheet], DEFAULT_MAX_IMAGE_WIDTH, 1);
          return okResponse(
            {
              outputDir: dir,
              reportPath: paths.markdown,
              jsonPath: paths.json,
              clipPath: paths.clip,
              ...(anim ? { gifPath: paths.gif, gifSizeBytes: anim.sizeBytes, gifWithinBudget: anim.withinBudget } : {}),
              contactSheetPath: paths.sheet,
              clip: { start: window.start, end: window.end },
              steps: allSteps.length,
              errors: errors.map((e) => e.text),
              ocr,
              redaction: data.redaction,
              ...(warnings.length > 0 ? { warnings } : {}),
              next:
                `Review the clip and report.md, then: gh issue create --title ${JSON.stringify(data.title)} ` +
                `--body-file ${JSON.stringify(paths.markdown)} and drag the GIF into the issue.`,
              note: "Redaction is OCR-based and best-effort: look at the clip before posting it anywhere public.",
            },
            images,
          );
        });
      } catch (error) {
        // Never leave half a package behind.
        if (createdDir) rmSync(createdDir, { recursive: true, force: true });
        else for (const p of written) rmSync(p, { force: true });
        // The server's wrapper turns it into the error result (#500).
        throw error;
      }
    },
  );
}
