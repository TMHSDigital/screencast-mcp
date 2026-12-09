/**
 * Option fields a standalone tool and its pipeline step share (#499): one
 * definition, so a bound changed here changes in both. The fields carry no
 * descriptions, because a step leaves them out to keep tools/list small
 * (#214); the tool adds its own with `.describe()`, the way cut_idle does
 * with idle.ts's `idleOptionFields`.
 */
import { z } from "zod";
import { MAX_RANGE_FACTOR, speedRangeSchema } from "./idle.js";
import { ASPECTS, PLATFORMS, REFRAME_FITS } from "./produce.js";
import { MAX_ZOOM } from "./zoom.js";

/** trim. The step always starts somewhere; the tool may start at a marker,
 * so it takes `start` as optional. */
export const trimFields = {
  start: z.number().nonnegative(),
  end: z.number().positive().optional(),
  duration: z.number().positive().optional(),
};

/** crop: a pixel rectangle. */
export const cropFields = {
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
};

/** scale: one side keeps the aspect ratio, both set an exact size. */
export const scaleFields = {
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
};

/** music (the music_bed tool). */
export const musicFields = {
  music: z.string().min(1),
  musicVolume: z.number().nonnegative().optional(),
  fadeIn: z.number().nonnegative().optional(),
  fadeOut: z.number().nonnegative().optional(),
  duck: z.boolean().optional(),
};

/** export_gif: the size budget and where the search for it starts. */
export const exportGifFields = {
  format: z.enum(["gif", "webp"]).optional(),
  maxBytes: z.number().int().min(10_000).optional(),
  fps: z.number().positive().max(30).optional(),
  width: z.number().int().min(64).max(1920).optional(),
};

/** speed: the whole clip by `factor`, or only `segments`. */
export const speedFields = {
  factor: z.number().positive().optional(),
  segments: z.array(speedRangeSchema).min(1).optional(),
  interpolate: z.enum(["blend", "motion"]).optional(),
};

/** How a frame is fitted to a new aspect; reframe and export_preset share it. */
const fit = z.enum(REFRAME_FITS).optional();

/** reframe. */
export const reframeFields = { aspect: z.enum(ASPECTS), fit };

/** export_preset. */
export const exportPresetFields = { platform: z.enum(PLATFORMS), fit };

/** zoom: how a planned zoom behaves. `keyframes` and `follow` are not here:
 * the step takes a narrower form of each (see schemaParity.test.ts). */
export const zoomFields = {
  maxZoom: z.number().min(1).max(MAX_ZOOM).optional(),
  holdSec: z.number().positive().max(30).optional(),
  transitionSec: z.number().positive().max(5).optional(),
  highlightClicks: z.boolean().optional(),
  highlightColor: z.string().optional(),
};

/** cut_idle: which still stretches go, and whether they are cut or sped up.
 * The freeze-check options both sides also share are idle.ts's
 * `idleOptionFields`. */
export const cutIdleFields = {
  minIdleSec: z.number().positive().optional(),
  keepSec: z.number().min(0).optional(),
  action: z.enum(["cut", "speed"]).optional(),
  factor: z.number().gt(1).max(MAX_RANGE_FACTOR).optional(),
};

/** title_card: the card's text and plain look. Its animation, logo and QR
 * options are textScene.ts's `titleCardExtras`, shared the same way. */
export const titleCardFields = {
  text: z.string().min(1),
  duration: z.number().positive().optional(),
  bg: z.string().optional(),
  fontColor: z.string().optional(),
  fontSize: z.number().int().positive().optional(),
  bold: z.boolean().optional(),
};
