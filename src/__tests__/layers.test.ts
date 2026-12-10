/** #422: keyframed overlay layers. */
import { describe, it, expect } from "vitest";
import { decorParts, easeExpr, keyframeExpr, layerSize, layerSteps, isStillPath, roundedMask, roundedMaskOnce, type Layer, type LayerMedia } from "../utils/layers.js";
import { planPipeline } from "../utils/pipeline.js";

const FRAME = { width: 1280, height: 720, fps: 30 };
const IMG: LayerMedia = { width: 400, height: 200, still: true };
const VID: LayerMedia = { width: 640, height: 480, still: false };
const plan = (layers: Layer[], media: LayerMedia[]) => layerSteps(layers, media, FRAME, 10, "[0:v]", 1, "p0");

describe("keyframe expressions", () => {
  it("eases each change across the gap from the keyframe before", () => {
    expect(easeExpr("linear", "s")).toBe("s");
    expect(easeExpr("inOut", "s")).toBe("s*s*(3-2*s)");
    expect(keyframeExpr([{ t: 2, v: 100 }, { t: 0, v: 0, ease: "in" }, { t: 4, v: 100 }])).toBe("0+(100)*(clip((t-0)/2,0,1)*clip((t-0)/2,0,1)*(3-2*clip((t-0)/2,0,1)))");
  });
});

describe("layerSize", () => {
  it("keeps the aspect when one side is given, and evens sizes", () => {
    expect(layerSize({ file: "a.png", width: 201 }, IMG)).toEqual({ w: 202, h: 100 });
    expect(layerSize({ file: "a.png" }, IMG)).toEqual({ w: 400, h: 200 });
    expect(layerSize({ file: "a.png", height: 100, kenBurns: { from: { x: 0, y: 0, width: 200, height: 200 }, to: { x: 0, y: 0, width: 100, height: 100 } } }, IMG)).toEqual({ w: 100, h: 100 });
  });
  it("knows stills by extension", () => {
    expect(isStillPath("C:/x/logo.PNG")).toBe(true);
    expect(isStillPath("cam.mp4")).toBe(false);
    expect(isStillPath("logo.webp")).toBe(true);
  });
});

describe("layerSteps", () => {
  it("draws a fixed-size circle once, and per frame only when its size moves (#498)", () => {
    const fixed = plan([{ file: "c.mp4", width: 320, shape: "circle" }], [VID]).steps[0]!;
    expect(fixed).toContain("split[p0l0mc][p0l0mm];[p0l0mm]trim=end_frame=1");
    expect(fixed).not.toContain("p(X,Y)");
    const popping = plan([{ file: "c.mp4", width: 320, shape: "circle", enter: "pop" }], [VID]).steps[0]!;
    expect(popping).toContain("geq=lum='p(X,Y)'");
    expect(popping).not.toContain("alphamerge");
  });
  it("places a still at a fixed spot with opacity and fades", () => {
    const p = plan([{ file: "logo.png", x: 40, y: 30, width: 200, opacity: 0.5, start: 1, end: 5, enter: "fade", exit: "fade" }], [IMG]);
    expect(p.inputs).toEqual(["-loop", "1", "-framerate", "30", "-t", "4", "-i", "logo.png"]);
    expect(p.steps[0]).toBe(
      "[1:v]setpts=PTS-STARTPTS+1/TB,scale=200:100,format=rgba,colorchannelmixer=aa=0.5,fade=t=in:st=1:d=0.4:alpha=1,fade=t=out:st=4.6:d=0.4:alpha=1,tpad=stop=-1:stop_mode=clone[p0l0]",
    );
    expect(p.steps[1]).toBe("[0:v][p0l0]overlay=x='40':y='30':eval=frame:shortest=1:enable='between(t,1,5)'[p0o0]");
    expect(p.out).toBe("[p0o0]");
  });
  it("animates position and width from keyframes and slides in", () => {
    const p = plan([{ file: "cam.mp4", width: 320, x: 900, y: 500, keyframes: [{ t: 4, x: 900 }, { t: 5, x: 40, ease: "out" }], enter: "slide_right" }], [VID]);
    expect(p.inputs).toEqual(["-i", "cam.mp4"]);
    expect(p.steps[0]).toContain("scale=320:240");
    expect(p.steps[1]).toContain("overlay=x='900+(-860)*(clip((t-4)/1,0,1)*(2-clip((t-4)/1,0,1)))+(W-(900+(-860)");
  });
  it("scales a pop from half size, kept centred", () => {
    const p = plan([{ file: "badge.png", x: 100, y: 100, enter: "pop" }], [IMG]);
    expect(p.steps[0]).toContain("scale=w='max(2,trunc(((400)*(0.5+0.5*");
    expect(p.steps[1]).toContain("x='100+(400-w)/2'");
  });
  it("pans and zooms a still with zoompan before the time shift", () => {
    const p = plan([{ file: "shot.png", start: 2, end: 6, kenBurns: { from: { x: 0, y: 0, width: 400, height: 200 }, to: { x: 100, y: 50, width: 200, height: 100 } } }], [IMG]);
    expect(p.steps[0]).toMatch(/^\[1:v\]scale=800:400,zoompan=z='400\/\(400\+\(-200\)\*.*:s=400x200:fps=30,setpts=PTS-STARTPTS\+2\/TB/);
    expect(() => plan([{ file: "a.mp4", kenBurns: { from: { x: 0, y: 0, width: 10, height: 10 }, to: { x: 0, y: 0, width: 10, height: 10 } } }], [VID])).toThrow(/still images/);
    expect(() => plan([{ file: "a.png", kenBurns: { from: { x: 300, y: 0, width: 200, height: 10 }, to: { x: 0, y: 0, width: 10, height: 10 } } }], [IMG])).toThrow(/outside the 400x200/);
  });
  it("blends a still rectangle in RGB, and refuses blends on animated layers", () => {
    const p = plan([{ file: "tex.png", x: 10, y: 20, width: 100, blend: "multiply" }], [IMG]);
    expect(p.steps.at(-1)).toBe(
      "[p0d0][p0c0]blend=all_expr='if(between(X,10,109)*between(Y,20,69)*between(T,0,10),A*B/255,A)',format=yuv420p[p0o0]",
    );
    expect(() => plan([{ file: "a.png", blend: "screen", enter: "fade" }], [IMG])).toThrow(/blend modes/);
  });
  it("chains several layers and limits how many", () => {
    const p = plan([{ file: "a.png" }, { file: "b.mp4", loop: true }], [IMG, VID]);
    expect(p.inputs).toContain("-stream_loop");
    // #444: an endless layer gets no pad, and neither a still's window nor a video sets the output's length.
    expect(p.inputs.slice(0, 7)).toEqual(["-loop", "1", "-framerate", "30", "-t", "10", "-i"]);
    expect(p.steps[0]).toMatch(/tpad=stop=-1:stop_mode=clone\[p0l0\]$/);
    expect(p.steps[2]).not.toContain("tpad");
    expect(layerSteps([{ file: "a.png", start: 2 }], [IMG], FRAME, null, "[0:v]", 1, "p0").inputs).toEqual(["-loop", "1", "-framerate", "30", "-i", "a.png"]);
    expect(p.steps.at(-1)).toMatch(/^\[p0o0\]\[p0l1\]overlay/);
    expect(() => plan(Array.from({ length: 9 }, () => ({ file: "a.png" })), Array(9).fill(IMG))).toThrow(/At most 8/);
  });
  it("is a pipeline step that adds one input per layer", () => {
    const p = planPipeline("in.mp4", "out.mp4", [{ op: "overlay", layers: [{ file: "logo.png", x: 10, y: 10 }] }, { op: "scale", width: 640 }],
      { width: 1280, height: 720, fps: 30, durationSec: 10, hasAudio: false }, {}, "standard", { layers: { 0: [IMG] } });
    expect(p.args.filter((a) => a === "-i")).toHaveLength(2);
    expect(p.summary[0]).toBe("overlay image 400x200");
  });

  it("numbers each extra input after the ones before it: two layers, then music (#478)", () => {
    const p = planPipeline(
      "in.mp4",
      "out.mp4",
      [{ op: "overlay", layers: [{ file: "logo.png", x: 10, y: 10 }, { file: "cam.mp4", x: 20, y: 20 }] }, { op: "music", music: "bed.mp3" }],
      { width: 1280, height: 720, fps: 30, durationSec: 10, hasAudio: true },
      {},
      "standard",
      { layers: { 0: [IMG, VID] } },
    );
    const inputs = p.args.flatMap((a, i) => (a === "-i" ? [p.args[i + 1]] : []));
    expect(inputs).toEqual(["in.mp4", "logo.png", "cam.mp4", "bed.mp3"]);
    const graph = p.args[p.args.indexOf("-filter_complex") + 1]!;
    for (const ref of ["[1:v]", "[2:v]", "[3:a]"]) expect(graph).toContain(ref);
    expect(graph).not.toMatch(/\[4:/);
  });
});

describe("webcam framing (#425)", () => {
  it("a border may be see-through; a key color may not carry an alpha (#501)", () => {
    expect(decorParts({ file: "cam.mp4", border: { width: 4, color: "white@0.5" } }, 320, 240, "t").fragment).toContain("color=c=white@0.5:s=328x248");
    expect(decorParts({ file: "cam.mp4", key: { color: "0x00FF00" } }, 320, 240, "t").fragment).toContain("colorkey=color=0x00FF00");
    expect(() => decorParts({ file: "cam.mp4", key: { color: "green@0.5" } }, 320, 240, "t")).toThrow(/key color "green@0.5": this color takes no @alpha/);
    expect(() => decorParts({ file: "cam.mp4", border: { width: 4, color: "blurple" } }, 320, 240, "t")).toThrow(/border color/);
  });
  it("keys a green screen and despills it", () => {
    const d = decorParts({ file: "cam.mp4", key: { color: "#00ff00" } }, 320, 240, "t");
    expect(d.fragment).toBe("colorkey=color=0x00ff00:similarity=0.3:blend=0.1,despill=type=green");
    expect(d.outset).toBe(0);
  });
  it("rounds corners, puts a border plate behind, and grows for a shadow", () => {
    const d = decorParts({ file: "cam.mp4", shape: "rounded", radius: 20, border: { width: 4, color: "#ffffff" }, shadow: true }, 320, 240, "t");
    // The corner test is drawn once per shape (#498): the picture's own alpha
    // is multiplied by it, and the plate behind is made solid inside it.
    const inside = (r: number) => `lum='if(lte(hypot(max(0,abs(X-W/2)-(W/2-${r})),max(0,abs(Y-H/2)-(H/2-${r}))),${r}),255,0)'`;
    expect(d.fragment).toContain(`[trmm]trim=end_frame=1,format=gray,geq=${inside(20)}[trmk]`);
    expect(d.fragment).toContain("[trma]alphaextract[trms];[trms][trmk]blend=all_mode=multiply[trmn];[trmc][trmn]alphamerge");
    expect(d.fragment).toContain(`color=c=0xffffff:s=328x248,format=rgba,split[tpmc][tpmm];[tpmm]trim=end_frame=1,format=gray,geq=${inside(24)}[tpmk];[tpmc][tpmk]alphamerge`);
    // No geq is left that runs on every frame.
    expect(d.fragment.match(/geq=/g)).toHaveLength(2);
    expect(d.fragment).not.toMatch(/geq=r=/);
    expect(d.fragment).toContain("[tbp][tbc]overlay=4:4:shortest=1");
    expect(d.fragment).toContain("colorchannelmixer=rr=0:gg=0:bb=0:aa=0.5,pad=iw+60:ih+60:30:38:color=black@0,boxblur=15:1");
    expect(d.outset).toBe(34);
    expect([d.w, d.h]).toEqual([388, 308]);
  });
  it("draws a rounded mask once, keeping the source's alpha or making the inside solid", () => {
    expect(roundedMaskOnce(12, "x", "opaque")).toBe(
      "split[xc][xm];[xm]trim=end_frame=1,format=gray,geq=lum='if(lte(hypot(max(0,abs(X-W/2)-(W/2-12)),max(0,abs(Y-H/2)-(H/2-12))),12),255,0)'[xk];[xc][xk]alphamerge",
    );
    expect(roundedMaskOnce(12, "x", "source").startsWith("split=3[xc][xa][xm];[xm]trim=end_frame=1,format=gray,geq=lum=")).toBe(true);
    // The per-frame form stays as the reference, with the same test.
    expect(roundedMask(12)).toContain("a='if(lte(hypot(max(0,abs(X-W/2)-(W/2-12)),max(0,abs(Y-H/2)-(H/2-12))),12),alpha(X,Y),0)'");
  });
  it("crops a circle to its centre square", () => {
    const d = decorParts({ file: "cam.mp4", shape: "circle", border: { width: 2 } }, 320, 240, "t");
    expect(d.fragment).toMatch(/^crop=240:240,split=3\[trmc\]\[trma\]\[trmm\];/);
    expect([d.w, d.h]).toEqual([244, 244]);
  });
  it("refuses a border on a keyed layer, and decorations on a changing size", () => {
    expect(() => decorParts({ file: "c.mp4", key: { color: "green" }, border: { width: 2 } }, 100, 100, "t")).toThrow(/border does not combine with key/);
    expect(() => layerSteps([{ file: "c.mp4", shadow: true, enter: "pop" }], [VID], FRAME, 10, "[0:v]", 1, "p0")).toThrow(/fixed size/);
  });
  it("moves the layer out by the border and shadow so the picture stays put", () => {
    const p = layerSteps([{ file: "c.mp4", x: 100, y: 50, width: 320, border: { width: 4 } }], [VID], FRAME, 10, "[0:v]", 1, "p0");
    expect(p.steps[1]).toContain("overlay=x='100-4':y='50-4'");
  });
});
