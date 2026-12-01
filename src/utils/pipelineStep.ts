/**
 * The pipeline step schema (#368): one definition, used by the tool's input
 * schema and, through z.infer, by the planner's types, so the two cannot
 * drift apart.
 */
import { z } from "zod";
import { redactRegionSchema, REDACT_STYLES, type RedactRegion } from "./media.js";
import { PLATFORMS, ASPECTS, REFRAME_FITS } from "./produce.js";
import { calloutItemSchema, fontFileSchema } from "./callout.js";
import { MAX_ZOOM, zoomKeyframeSchema } from "./zoom.js";
import { idleOptionFields, speedRangeSchema, MAX_CUTS, MAX_RANGE_FACTOR } from "./idle.js";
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

const aspect = z.enum(ASPECTS);
const fit = z.enum(REFRAME_FITS).optional();

export const pipelineStepSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("trim"),
    start: z.number().nonnegative(),
    end: z.number().positive().optional(),
    duration: z.number().positive().optional(),
  }),
  z.object({
    op: z.literal("crop"),
    x: z.number().int().nonnegative(),
    y: z.number().int().nonnegative(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
  z.object({ op: z.literal("scale"), width: z.number().int().positive().optional(), height: z.number().int().positive().optional() }),
  z.object({
    op: z.literal("speed"),
    factor: z.number().positive().optional(),
    segments: z.array(speedRangeSchema).min(1).optional(),
    interpolate: z.enum(["blend", "motion"]).optional(),
  }),
  z.object({ op: z.literal("fps"), fps: z.number().positive().max(240), method: z.enum(FPS_METHODS).optional() }),
  z.object({
    op: z.literal("redact"),
    regions: z.array(redactRegionSchema).min(1).optional(),
    secrets: z.union([z.boolean(), z.string().min(1).max(500)]).optional().describe("OCR for on-screen secrets: true or a regex."),
    style: z.enum(REDACT_STYLES).optional(),
    pad: z.number().int().nonnegative().optional(),
    color: z.string().optional(),
  }),
  z.object({ op: z.literal("callout"), items: z.array(calloutItemSchema).min(1).max(50), fontFile: fontFileSchema }),
  z.object({ op: z.literal("reframe"), aspect, fit }),
  z.object({
    op: z.literal("zoom"),
    keyframes: z.array(zoomKeyframeSchema).min(1).max(100).optional(),
    follow: z.literal("clicks").optional(),
    maxZoom: z.number().min(1).max(MAX_ZOOM).optional(),
    holdSec: z.number().positive().max(30).optional(),
    transitionSec: z.number().positive().max(5).optional(),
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
    minIdleSec: z.number().positive().optional(),
    keepSec: z.number().min(0).optional(),
    action: z.enum(["cut", "speed"]).optional(),
    factor: z.number().gt(1).max(MAX_RANGE_FACTOR).optional(),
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
    text: z.string().min(1),
    at: z.enum(["intro", "outro"]).optional(),
    duration: z.number().positive().optional(),
    bg: z.string().optional(),
    fontColor: z.string().optional(),
    fontSize: z.number().int().positive().optional(),
    fontFile: fontFileSchema,
    ...titleCardExtras,
  }),
  z.object({ op: z.literal("text"), items: z.array(textItemSchema).min(1).max(MAX_TEXT_ITEMS), fontFile: fontFileSchema }),
  z.object({
    op: z.literal("music"),
    music: z.string().min(1),
    musicVolume: z.number().nonnegative().optional(),
    fadeIn: z.number().nonnegative().optional(),
    fadeOut: z.number().nonnegative().optional(),
    duck: z.boolean().optional(),
  }),
  z.object({ op: z.literal("color"), ...colorOptionsSchema }),
  z.object({ op: z.literal("overlay"), layers: z.array(layerSchema).min(1).max(MAX_LAYERS) }),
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
    op: z.literal("reverse"),
    start: z.number().nonnegative(),
    end: z.number().positive(),
    mode: z.enum(["replace", "boomerang"]).optional(),
  }),
  z.object({ op: z.literal("export_preset"), platform: z.enum(PLATFORMS), fit }),
  z.object({
    op: z.literal("export_gif"),
    format: z.enum(["gif", "webp"]).optional(),
    maxBytes: z.number().int().min(10_000).optional(),
    fps: z.number().positive().max(30).optional(),
    width: z.number().int().min(64).max(1920).optional(),
  }),
]);

/** A step as asked: what the tool accepts, recipes produce, and an edit
 * spec keeps (a redact may name no regions and ask for a secret scan). */
export type PipelineStepInput = z.infer<typeof pipelineStepSchema>;

type RedactInput = Extract<PipelineStepInput, { op: "redact" }>;

/** A step as planned: a redact's regions are resolved (the secret scan's
 * hits added) before planning. */
export type PipelineStep = Exclude<PipelineStepInput, { op: "redact" }> | (Omit<RedactInput, "regions"> & { regions: RedactRegion[] });
