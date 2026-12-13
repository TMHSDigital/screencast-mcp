/**
 * The doctor tool's report schema (#600).
 *
 * doctor publishes it as its output schema and setup types what it reads
 * from the report with the inferred type, so a field renamed in one place
 * fails to compile or fails a schema test in the other instead of silently
 * blanking a setup checklist line.
 */
import { z } from "zod";
import { looseOutput } from "./toolSpec.js";

const binary = z.looseObject({
  found: z.boolean(),
  path: z.string().nullable(),
  version: z.string().nullable(),
  major: z.number().nullable(),
});

export const doctorOutputSchema = looseOutput({
  ok: z.boolean(),
  problems: z.array(z.string()),
  server: z.looseObject({ version: z.string(), node: z.string(), platform: z.string(), arch: z.string(), windowsBuild: z.number().nullable().optional() }),
  ffmpeg: binary.extend({ meetsFfmpeg8: z.boolean().nullable() }),
  ffprobe: binary,
  filters: z.record(z.string(), z.boolean()),
  devices: z.looseObject({ gdigrab: z.boolean(), dshow: z.boolean() }),
  wgc: z.looseObject({ available: z.boolean() }),
  ocr: z.looseObject({ available: z.boolean(), language: z.string().nullable(), languages: z.array(z.string()) }),
  // What enhance { stabilize: true } uses unless a method is given (#432).
  stabilizer: z.enum(["vidstab", "deshake"]).optional(),
  // GPU capture (#199): ddagrab and the hardware encoders that passed a trial encode.
  gpu: z.looseObject({ ddagrab: z.boolean(), encoders: z.record(z.string(), z.boolean()) }).optional(),
  // Encoders per codec for edits' encode option (#428).
  exportEncoders: z.record(z.string(), z.array(z.string())).optional(),
  // Which model transcribe and captions would use (#463).
  whisper: z.looseObject({
    filter: z.boolean(),
    model: z.string().nullable(),
    source: z.string().nullable(),
    modelsFolder: z.string(),
    note: z.string().optional(),
  }),
  // Installed Windows voices for narrate (#175).
  tts: z.looseObject({ available: z.boolean(), voices: z.array(z.string()), error: z.string().optional() }),
  storage: z.looseObject({ home: z.string(), homeExists: z.boolean() }),
  env: z.record(z.string(), z.string().nullable()),
});

export type DoctorReport = z.infer<typeof doctorOutputSchema>;
