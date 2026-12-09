#!/usr/bin/env node
// Make the README and site demo with screencast-mcp itself: open a small
// made-up app (demo/app) in Edge, record its window, drive it over the
// DevTools protocol (no one at the mouse), then polish the take with the
// pipeline tool: a smoothed cursor, zoom toward each click, keystroke badges,
// a backdrop and captions. The scripted-demo workflow on the site
// (docs/workflows/scripted-demo.html) explains each part.
//
//   npm run build && node demo/make-demo.mjs
//
// Writes docs/media/demo-hero.mp4, demo-hero.webp and demo-hero-poster.webp.
// Windows only (Edge, WGC capture). It opens one Edge window for about 20 s and
// records only that window; your own mouse is left out of the video. The Edge
// profile is a throwaway guest profile, deleted at the end.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const work = join(root, "demo", "out");
const media = join(root, "docs", "media");
mkdirSync(work, { recursive: true });
// Everything the server writes stays under demo/out (git-ignored).
process.env.SCREENCAST_HOME = work;

const EDGE = process.env.DEMO_EDGE ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const PORT = 9333;
const TITLE = "Tasklight demo - [Guest]";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// The app window

const profile = mkdtempSync(join(tmpdir(), "tasklight-profile-"));
const edge = spawn(
  EDGE,
  [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    // A guest profile with sign-in and sync off: nothing of yours is loaded.
    "--guest",
    "--disable-sync",
    "--disable-features=msImplicitSignin,msEdgeSyncConsent,EdgeSignIn,CalculateNativeWinOcclusion",
    // WGC records the window even when other windows cover it, but Edge stops
    // painting a window it thinks is hidden: keep it painting, on time.
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--no-first-run",
    "--no-default-browser-check",
    "--force-device-scale-factor=1",
    "--window-position=60,60",
    "--window-size=1280,760",
    `--app=${pathToFileURL(join(root, "demo", "app", "index.html")).href}`,
  ],
  { stdio: "ignore" },
);

/** A DevTools protocol connection to the app's page. */
async function connect() {
  for (let k = 0; k < 50; k++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page = targets.find((t) => t.type === "page" && t.url.includes("demo/app/index.html"));
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((r, j) => {
          ws.addEventListener("open", r, { once: true });
          ws.addEventListener("error", j, { once: true });
        });
        let id = 0;
        const pending = new Map();
        ws.addEventListener("message", (e) => {
          const m = JSON.parse(e.data);
          pending.get(m.id)?.(m);
          pending.delete(m.id);
        });
        const send = (method, params = {}) =>
          new Promise((r) => {
            const i = ++id;
            pending.set(i, r);
            ws.send(JSON.stringify({ id: i, method, params }));
          });
        const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result.result.value;
        return { ws, send, evaluate };
      }
    } catch {
      // Edge is still starting.
    }
    await wait(200);
  }
  throw new Error("The demo app's page did not appear in Edge.");
}

// ---------------------------------------------------------------------------
// The screencast-mcp server, in this process (as the CLI runs it)

const { createServer } = await import(pathToFileURL(join(root, "dist", "server.js")).href);
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
await createServer({ toolsets: "all" }).connect(serverSide);
const client = new Client({ name: "make-demo", version: "1.0.0" });
await client.connect(clientSide);

async function call(name, args) {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  const text = res.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  if (res.isError) throw new Error(`${name}: ${text}`);
  return res.structuredContent ?? JSON.parse(text);
}

let finished = false;
try {
  const page = await connect();
  await wait(800);
  // Page CSS pixels -> video pixels. WGC captures the window without its
  // invisible resize borders, so the page starts below the title bar.
  const m = JSON.parse(await page.evaluate("JSON.stringify({ iw: innerWidth, ih: innerHeight, ow: outerWidth, oh: outerHeight })"));
  const border = (m.ow - m.iw) / 2;
  const ORIGIN = { x: 0, y: m.oh - m.ih - border };
  const at = (x, y) => ({ x: Math.round(ORIGIN.x + x), y: Math.round(ORIGIN.y + y) });
  /** A point in the element: `fx` of the way across (0.5 is the center). */
  const pointIn = async (selector, fx = 0.5) => JSON.parse(await page.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width * ${fx}, y: r.y + r.height / 2 }); })()`));

  const take = join(work, "take.mp4");
  const rec = await call("start_recording", {
    target: `window:${TITLE}`,
    exactTitle: true,
    backend: "wgc",
    fps: 30,
    // Leave the real mouse out; the drawn cursor comes from the driver's log.
    cursor: "events",
    output: take,
    overwrite: true,
  });

  // -------------------------------------------------------------------------
  // The driver: clicks and types like a person would, and logs each step on
  // its own clock (lined up with the video below).
  const t0 = performance.now();
  const now = () => Math.round(performance.now() - t0) / 1000;
  const log = [];
  const sent = [];
  let pointer = { x: 640, y: 420 };
  async function moveTo(x, y, ms = 650) {
    // A few intermediate points, so the drawn cursor glides.
    const steps = 6;
    const from = pointer;
    for (let k = 1; k <= steps; k++) {
      const p = { x: from.x + ((x - from.x) * k) / steps, y: from.y + ((y - from.y) * k) / steps };
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
      log.push({ t: now(), type: "move", ...at(p.x, p.y) });
      await wait(ms / steps);
    }
    pointer = { x, y };
  }
  async function click(selector, fx = 0.5) {
    const c = await pointIn(selector, fx);
    await moveTo(c.x, c.y);
    await wait(250);
    log.push({ t: now(), type: "down", ...at(c.x, c.y), button: "left" });
    sent.push({ selector, at: Date.now() });
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: c.x, y: c.y, button: "left", clickCount: 1 });
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: c.x, y: c.y, button: "left", clickCount: 1 });
    log.push({ t: now(), type: "up", ...at(c.x, c.y), button: "left" });
  }
  async function type(text) {
    log.push({ t: now(), type: "typing", ...at(pointer.x, pointer.y), durationSec: Math.round(text.length * 0.07 * 1000) / 1000 });
    for (const ch of text) {
      await page.send("Input.insertText", { text: ch });
      await wait(70);
    }
  }
  async function chord(key, code, modifiers) {
    log.push({ t: now(), type: "key", ...at(pointer.x, pointer.y), keys: `Ctrl+${key}` });
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, modifiers, windowsVirtualKeyCode: 13 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, modifiers, windowsVirtualKeyCode: 13 });
  }

  // The sync flash: one known moment on both clocks. Late and long enough
  // that WGC is delivering frames by then (its first frame can take ~1 s).
  await wait(1500);
  const flashAt = now();
  await page.evaluate("document.getElementById('sync').classList.add('on')");
  await wait(400);
  await page.evaluate("document.getElementById('sync').classList.remove('on')");

  const beats = {};
  await wait(700);
  beats.add = now();
  // Near the left of the field, where the text appears, so the zoom frames it.
  await click("#new", 0.18);
  await wait(300);
  await type("Write the release notes");
  await wait(350);
  await chord("Enter", "Enter", 2);
  await wait(1400);
  beats.done = now();
  await click('#list li[data-id="3"] .box');
  await wait(1500);
  beats.share = now();
  await click("#share");
  await wait(2200);
  beats.end = now();

  // The page notes when it handled each action; each should follow its click
  // within a frame or two, or the video and the log disagree.
  const acted = JSON.parse(await page.evaluate("JSON.stringify(window.__acted)")).filter((x) => x.what !== "add");
  const lags = sent.slice(1).map((x, k) => (acted[k] ? acted[k].at - x.at : Infinity));
  if (lags.some((l) => l > 200)) throw new Error(`The page fell behind the driver (ms per click: ${lags.join(", ")}).`);
  const stopped = await call("stop_recording", { sessionId: rec.sessionId });
  console.log(`recorded ${stopped.durationSec}s to ${take}`);

  // -------------------------------------------------------------------------
  // Line the driver's clock up with the video: find the frame where the sync
  // square turned magenta.
  const frames = await new Promise((r, j) => {
    const ff = spawn("ffmpeg", ["-v", "error", "-i", take, "-vf", `crop=6:6:0:${ORIGIN.y},format=rgb24`, "-f", "rawvideo", "-"], { stdio: ["ignore", "pipe", "inherit"] });
    const chunks = [];
    ff.stdout.on("data", (c) => chunks.push(c));
    ff.on("exit", (code) => (code === 0 ? r(Buffer.concat(chunks)) : j(new Error(`ffmpeg exited ${code}`))));
  });
  const FRAME = 6 * 6 * 3;
  let flashFrame = -1;
  for (let k = 0; k * FRAME < frames.length; k++) {
    const [rr, g, b] = frames.subarray(k * FRAME + (3 * 6 + 3) * 3, k * FRAME + (3 * 6 + 3) * 3 + 3);
    if (rr > 180 && g < 100 && b > 180) {
      flashFrame = k;
      break;
    }
  }
  if (flashFrame < 0) throw new Error("The sync flash is not in the recording; is the window covered by a minimized state?");
  // The first frame is not at 0 (the container starts at its first pts).
  const startTime = Number(
    await new Promise((r) => {
      const fp = spawn("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=start_time", "-of", "csv=p=0", take]);
      let out = "";
      fp.stdout.on("data", (d) => (out += d));
      fp.on("exit", () => r(out.trim() || "0"));
    }),
  );
  const shift = startTime + flashFrame / 30 - flashAt;
  console.log(`sync flash at frame ${flashFrame}: driver clock + ${shift.toFixed(3)}s = video time`);
  const r3 = (t) => Math.round(t * 1000) / 1000;
  const events = log.map((e) => ({ ...e, t: r3(e.t + shift) }));
  // Replace the log start_recording kept (the real mouse) with the driver's.
  writeFileSync(`${take}.events.jsonl`, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const v = (t) => r3(t + shift);
  // The clip starts LEAD seconds before the first beat; captions use its clock.
  const LEAD = 0.6;
  const rel = (t) => r3(t - beats.add + LEAD);

  // -------------------------------------------------------------------------
  // Polish: one pipeline call, then a WebP for the README and a poster.
  const hero = join(work, "demo-hero.mp4");
  await call("pipeline", {
    input: take,
    output: hero,
    overwrite: true,
    quality: "high",
    steps: [
      // Drop the title bar (it says "[Guest]") and the sync square.
      { op: "crop", x: 0, y: ORIGIN.y + 8, width: m.iw, height: (m.ih - 8) & ~1 },
      { op: "trim", start: v(beats.add) - LEAD, end: v(beats.end) },
      { op: "cursor", size: 1.3 },
      // A gentle push-in keeps the rest of the app in view.
      { op: "zoom", follow: "clicks", maxZoom: 1.4, transitionSec: 0.7, holdSec: 1.2 },
      // Bottom left: the app's own toasts use the bottom right.
      { op: "keystroke_overlay", position: "bottom-left" },
      { op: "backdrop", preset: "desktop", padding: 56, radius: 14, shadow: 40, aspect: "16:9" },
      {
        op: "text",
        items: [
          { text: "The agent adds a task", preset: "caption_bar", size: 44, from: 0, to: rel(beats.done), animation: "fade" },
          { text: "…checks one off", preset: "caption_bar", size: 44, from: rel(beats.done) + 0.2, to: rel(beats.share), animation: "fade" },
          { text: "…and shares it. No one touched the mouse.", preset: "caption_bar", size: 44, from: rel(beats.share) + 0.2, to: rel(beats.end), animation: "fade" },
        ],
      },
    ],
  });
  const webp = join(work, "demo-hero.webp");
  await call("export_gif", { input: hero, format: "webp", width: 960, maxBytes: 2_500_000, output: webp, overwrite: true });
  const posterDir = join(work, "poster");
  rmSync(posterDir, { recursive: true, force: true });
  const sampled = await call("sample_frames", { input: hero, mode: "timestamps", timestamps: [rel(beats.share) + 1.2], outputDir: posterDir, returnImages: false });
  const posterPng = sampled.frames?.[0];
  if (!posterPng) throw new Error("sample_frames returned no poster frame.");
  const poster = join(work, "demo-hero-poster.webp");
  await new Promise((r, j) =>
    spawn("ffmpeg", ["-v", "error", "-y", "-i", posterPng, "-vf", "scale=960:-2", "-quality", "82", poster], { stdio: "inherit" }).on("exit", (c) => (c === 0 ? r() : j(new Error("poster")))),
  );

  for (const f of ["demo-hero.mp4", "demo-hero.webp", "demo-hero-poster.webp"]) {
    copyFileSync(join(work, f), join(media, f));
    console.log(`docs/media/${f}: ${(statSync(join(media, f)).size / 1024).toFixed(0)} KB`);
  }
  finished = true;
} finally {
  await client.close();
  // Close Edge over the protocol (the launcher process may already be gone).
  try {
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
    const ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener("open", r, { once: true }));
    ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
  } catch {
    edge.kill();
  }
  await wait(1500);
  // Any Edge process still on the throwaway profile is ours: stop it.
  spawnSync("powershell", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*${basename(profile)}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`], { stdio: "ignore" });
  // Edge lets go of its profile a moment after it closes.
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  } catch (err) {
    console.error(`Could not delete the temporary Edge profile ${profile}: ${err.message}`);
  }
  if (!finished) process.exitCode = 1;
}
