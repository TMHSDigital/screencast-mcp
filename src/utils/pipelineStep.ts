/**
 * The pipeline step schema (#368): one definition, used by the tool's input
 * schema and, through z.infer, by the planner's types, so the two cannot
 * drift apart.
 */
import { z } from "zod";
import { redactRegionSchema, REDACT_STYLES, type RedactRegion } from "./redact.js";
import { calloutItemSchema, fontFileSchema } from "./callout.js";
import { zoomKeyframeSchema } from "./zoom.js";
import { idleOptionFields, MAX_CUTS } from "./idle.js";
import { DENOISE_STRENGTHS, loudnessTargetSchema } from "./audio.js";
import { BURN_STYLE_NAMES } from "./captions.js";
import { wordCaptionFields } from "./wordCaptions.js";
import { backdropOptionsSchema } from "./backdrop.js";
import { keystrokeOptionsSchema } from "./keystrokes.js";
import { cursorOptionsSchema } from "./cursor.js";
import { FPS_METHODS, MAX_FREEZE_SEC } from "./effects.js";
import { colorOptionsSchema } from "./color.js";
import { audioMixFields } from "./mix.js";
import { layerSchema, MAX_LAYERS } from "./layers.js";
import { MAX_TEXT_ITEMS, textItemSchema, titleCardExtras } from "./textScene.js";
import { enhanceOptionsSchema, transformOptionsSchema } from "./transform.js";
import { MAX_RATE, MIN_RATE } from "./narrate.js";
import { cropFields, cutIdleFields, exportGifFields, exportPresetFields, musicFields, reframeFields, scaleFields, speedFields, titleCardFields, trimFields, zoomFields } from "./stepFields.js";

export const pipelineStepSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("trim"), ...trimFields }),
  z.object({ op: z.literal("crop"), ...cropFields }),
  z.object({ op: z.literal("scale"), ...scaleFields }),
  z.object({ op: z.literal("speed"), ...speedFields }),
  z.object({ op: z.literal("fps"), fps: z.number().positive().max(240), method: z.enum(FPS_METHODS).optional() }),
  z.object({
    op: z.literal("redact"),
    regions: z.array(redactRegionSchema).min(1).optional(),
    secrets: z.union([z.boolean(), z.string().min(1).max(2000)]).optional().describe("OCR for on-screen secrets: true or a regex."),
    verify: z.boolean().optional().describe("With secrets: OCR the result between the scan's samples and report what is still readable."),
    style: z.enum(REDACT_STYLES).optional(),
    pad: z.number().int().nonnegative().optional(),
    color: z.string().optional(),
  }),
  z.object({ op: z.literal("callout"), items: z.array(calloutItemSchema).min(1).max(50), fontFile: fontFileSchema }),
  z.object({ op: z.literal("reframe"), ...reframeFields }),
  z.object({
    op: z.literal("zoom"),
    keyframes: z.array(zoomKeyframeSchema).min(1).max(100).optional(),
    follow: z.literal("clicks").optional(),
    ...zoomFields,
  }),
  z.object({
    op: z.literal("cut"),
    ranges: z
      .array(z.object({ start: z.number().nonnegative(), end: z.number().positive() }))
      .min(1)
      .max(MAX_CUTS)
      .describe("Seconds to remove; overlaps merge."),
  }),
  z.object({
    op: z.literal("cut_idle"),
    ...cutIdleFields,
    ...idleOptionFields,
  }),
  z.object({
    op: z.literal("audio"),
    normalize: loudnessTargetSchema.optional(),
    denoise: z.enum(DENOISE_STRENGTHS).optional(),
    ...audioMixFields,
  }),
  z.object({
    op: z.literal("burn_subtitles"),
    subtitles: z.string().min(1).optional(),
    transcribe: z.boolean().optional(),
    style: z.enum(BURN_STYLE_NAMES).optional(),
    ...wordCaptionFields,
  }),
  z.object({ op: z.literal("backdrop"), ...backdropOptionsSchema }),
  z.object({ op: z.literal("keystroke_overlay"), ...keystrokeOptionsSchema }),
  z.object({ op: z.literal("cursor"), ...cursorOptionsSchema }),
  z.object({
    op: z.literal("title_card"),
    text: titleCardFields.text,
    at: z.enum(["intro", "outro"]).optional(),
    duration: titleCardFields.duration,
    bg: titleCardFields.bg,
    fontColor: titleCardFields.fontColor,
    fontSize: titleCardFields.fontSize,
    bold: titleCardFields.bold,
    fontFile: fontFileSchema,
    ...titleCardExtras,
  }),
  z.object({ op: z.literal("text"), items: z.array(textItemSchema).min(1).max(MAX_TEXT_ITEMS), fontFile: fontFileSchema }),
  z.object({ op: z.literal("music"), ...musicFields }),
  z.object({ op: z.literal("color"), ...colorOptionsSchema }),
  z.object({
    op: z.literal("overlay"),
    layers: z
      .array(
        layerSchema.extend({
          avoid: z.boolean().optional().describe("Move to a free corner before a logged click lands under it (webcam bubble); needs the event log."),
        }),
      )
      .min(1)
      .max(MAX_LAYERS),
    events: z.string().optional().describe("Event log for avoid. Default: the input's .events.jsonl."),
  }),
  z.object({ op: z.literal("transform"), ...transformOptionsSchema }),
  z.object({ op: z.literal("enhance"), ...enhanceOptionsSchema }),
  z.object({
    op: z.literal("fade"),
    in: z.number().nonnegative().optional(),
    out: z.number().nonnegative().optional(),
    at: z.number().nonnegative().optional(),
    duration: z.number().positive().optional(),
    color: z.string().optional(),
    audio: z.boolean().optional(),
  }),
  z.object({ op: z.literal("freeze"), at: z.number().nonnegative(), duration: z.number().positive().max(MAX_FREEZE_SEC) }),
  z.object({
    op: z.literal("narrate"),
    lines: z.array(z.object({ t: z.number().nonnegative().optional(), marker: z.string().optional(), text: z.string().min(1) })).min(1),
    voice: z.string().optional(),
    rate: z.number().min(MIN_RATE).max(MAX_RATE).optional(),
    duck: z.boolean().optional(),
    fit: z.enum(["warn", "freeze"]).optional(),
  }),
  z.object({
    op: z.literal("reverse"),
    start: z.number().nonnegative(),
    end: z.number().positive(),
    mode: z.enum(["replace", "boomerang"]).optional(),
  }),
  z.object({ op: z.literal("export_preset"), ...exportPresetFields }),
  z.object({ op: z.literal("export_gif"), ...exportGifFields }),
]);

/** A step as asked: what the tool accepts, recipes produce, and an edit
 * spec keeps (a redact may name no regions and ask for a secret scan). */
export type PipelineStepInput = z.infer<typeof pipelineStepSchema>;

type RedactInput = Extract<PipelineStepInput, { op: "redact" }>;

/** A step as planned: a redact's regions are resolved (the secret scan's
 * hits added) before planning. */
export type PipelineStep = Exclude<PipelineStepInput, { op: "redact" }> | (Omit<RedactInput, "regions"> & { regions: RedactRegion[] });
