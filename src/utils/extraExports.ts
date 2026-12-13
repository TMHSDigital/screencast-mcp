/**
 * More deliverables from one pipeline render (#562): `exports` runs each
 * export_gif or export_preset item from the finished master, so one call
 * gives the polished mp4 and the GIF (and a platform file) without editing
 * twice.
 */
import { z } from "zod";
import { exportGifFields, exportPresetFields } from "./stepFields.js";
import { exportAnimation } from "./animExport.js";
import { DEFAULT_MAX_BYTES, type AnimFormat } from "./anim.js";
import { buildExportPresetArgs, type Platform, type ReframeFit } from "./produce.js";
import { probeDuration, runEditJob, type ToolExtra } from "./jobs.js";
import { editOutput, editOutputField, overwriteField } from "./editTool.js";

export const extraExportSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("export_gif"), ...exportGifFields, output: editOutputField, overwrite: overwriteField }),
  z.object({ op: z.literal("export_preset"), ...exportPresetFields, output: editOutputField, overwrite: overwriteField }),
]);
export type ExtraExport = z.infer<typeof extraExportSchema>;

/** Run each export from `master`; the files written, in order. */
export async function runExtraExports(master: string, items: readonly ExtraExport[], extra: ToolExtra): Promise<Array<{ op: string; outputPath: string }>> {
  const out: Array<{ op: string; outputPath: string }> = [];
  for (const item of items) {
    if (item.op === "export_gif") {
      const format: AnimFormat = item.format ?? "gif";
      const output = editOutput(item.output, "anim", `.${format}`, { overwrite: item.overwrite, anyContainer: true });
      const r = await exportAnimation(master, output, { format, maxBytes: item.maxBytes ?? DEFAULT_MAX_BYTES, fps: item.fps, width: item.width }, extra);
      out.push({ op: item.op, outputPath: String((r as { outputPath?: string }).outputPath ?? output) });
    } else {
      const platform = item.platform as Platform;
      const output = editOutput(item.output, platform, ".mp4", { overwrite: item.overwrite });
      await runEditJob(buildExportPresetArgs(master, output, platform, (item.fit as ReframeFit | undefined) ?? "pad"), {
        output,
        durationSec: await probeDuration(master),
        extra,
      });
      out.push({ op: item.op, outputPath: output });
    }
  }
  return out;
}
