// screencast-mcp review player script (#128). Kept out of player.html so ESLint
// sees it (#243); reviewRecording.ts inlines it into the page when served, as
// the host's CSP allows no separate fetch.
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const PROTOCOL = "2026-01-26";

  // --- JSON-RPC over postMessage with the host ---------------------------
  let nextId = 1;
  const pending = new Map();
  const send = (msg) => window.parent.postMessage({ jsonrpc: "2.0", ...msg }, "*");
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });
  const notify = (method, params) => send({ method, params });

  window.addEventListener("message", (e) => {
    if (e.source !== window.parent) return;
    const m = e.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.id !== undefined && !m.method) {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message || "request failed"));
      else p.resolve(m.result);
      return;
    }
    if (m.id !== undefined) {
      // A request from the host.
      if (m.method === "ui/resource-teardown" || m.method === "ping") send({ id: m.id, result: {} });
      else send({ id: m.id, error: { code: -32601, message: `Unsupported: ${m.method}` } });
      return;
    }
    if (m.method === "ui/notifications/tool-input") onToolInput(m.params?.arguments || {});
    else if (m.method === "ui/notifications/tool-result") onToolResult(m.params || {});
    else if (m.method === "ui/notifications/host-context-changed") applyHostContext(m.params || {});
    else if (m.method === "ui/notifications/tool-cancelled") setEmpty("The tool call was cancelled.");
  });

  const applyHostContext = (ctx) => {
    if (ctx && (ctx.theme === "light" || ctx.theme === "dark")) document.documentElement.dataset.theme = ctx.theme;
  };
  const callTool = async (name, args) => {
    const r = await request("tools/call", { name, arguments: args });
    if (r && r.isError) throw new Error((r.content || []).map((c) => c.text).filter(Boolean).join(" ") || `${name} failed`);
    return r;
  };
  const resultJson = (r) => {
    const t = (r?.content || []).find((c) => c.type === "text");
    try { return t ? JSON.parse(t.text) : null; } catch { return null; }
  };

  // --- state ---------------------------------------------------------------
  // Frames sit at their real times (#232): an even grid plus scene changes,
  // so frame i shows [times[i], end(i)) and the timeline maps by time.
  const S = { input: null, duration: 0, W: 0, H: 0, frames: [], times: [], scene: new Set(), i: 0, inI: 0, outI: 0, boxes: [], cuts: [], marks: [], notes: [], exported: null, secretScan: null, clicks: [], captions: [], captionI: -1, cross: null, showClicks: true, showCaptions: true, drawing: false, playing: null, result: null };
  const fmt = (t) => { const m = Math.floor(t / 60), s = t - m * 60; return `${String(m).padStart(2, "0")}:${s.toFixed(1).padStart(4, "0")}`; };
  const end = (i) => (i + 1 < S.times.length ? S.times[i + 1] : S.duration);
  const pct = (t) => (S.duration > 0 ? Math.max(0, Math.min(100, (t / S.duration) * 100)) : 0);
  /** The frame showing time t: the last one starting at or before it. */
  const frameAt = (t) => {
    let i = 0;
    while (i + 1 < S.times.length && S.times[i + 1] <= t) i++;
    return i;
  };
  const setEmpty = (text) => { $("empty").textContent = text; $("empty").hidden = false; };
  const status = (text, kind) => { const s = $("status"); s.textContent = text; s.className = kind || ""; };

  function onToolInput(args) {
    if (args.input) $("file").textContent = args.input;
  }
  function onToolResult(result) {
    if (result.isError) return setEmpty((result.content || []).map((c) => c.text).join(" ") || "The tool failed.");
    const j = resultJson(result);
    const input = j && (j.outputPath || j.input);
    if (!input) return setEmpty("No video in this result.");
    load(input);
  }

  async function load(input) {
    stop();
    closeNote(false);
    S.input = input;
    S.boxes = [];
    S.cuts = [];
    $("bs").value = $("be").value = "";
    $("file").textContent = input.split(/[\\/]/).pop();
    $("file").title = input;
    setEmpty("Loading frames...");
    status("");
    let meta;
    try {
      const r = await callTool("player_frames", { input });
      meta = resultJson(r);
      S.frames = (r.content || []).filter((c) => c.type === "image").map((c) => `data:${c.mimeType};base64,${c.data}`);
      if (!meta || S.frames.length === 0) throw new Error("No frames came back.");
      Object.assign(S, {
        duration: meta.durationSec, W: meta.width, H: meta.height, times: meta.frameTimes,
        scene: new Set(meta.sceneFrames || []), i: 0, inI: 0, outI: S.frames.length - 1,
      });
    } catch (err) {
      return setEmpty(`Could not load the recording: ${err.message}`);
    }
    $("empty").hidden = true;
    $("frame").hidden = false;
    // A strip of up to 40 thumbnails, evenly spaced in time.
    const strip = $("strip");
    strip.replaceChildren();
    const n = Math.min(40, S.frames.length);
    for (let k = 0; k < n; k++) {
      const img = document.createElement("img");
      img.alt = "";
      img.src = S.frames[frameAt(((k + 0.5) * S.duration) / n)];
      strip.appendChild(img);
    }
    // Scene-change frames get a tick, so a person sees where the extras are.
    $("ticks").replaceChildren(...[...S.scene].map((i) => {
      const t = document.createElement("i");
      t.style.left = `${pct(S.times[i])}%`;
      return t;
    }));
    // Markers (#174). A note made here (#376) comes back as a marker on a
    // reload; it stays a note, so it is not listed twice.
    S.marks = (Array.isArray(meta.markers) ? meta.markers : [])
      .filter((m) => m && typeof m.t === "number" && m.t <= S.duration)
      .filter((m) => !S.notes.some((n) => n.input === input && n.t === m.t && n.label === m.label));
    renderMarks();
    renderTracks(meta);
    const every = meta.intervalSec ?? S.duration / S.frames.length;
    $("sampling").textContent = `1 frame / ${every.toFixed(1)}s` + (S.scene.size ? `, +${S.scene.size} at scene changes` : "");
    ["play", "draw", "cut", "note"].forEach((id) => ($(id).disabled = false));
    // The scan needs the server's secret pattern (#374); an older server sends none.
    S.secretScan = meta.secretScan && typeof meta.secretScan.query === "string" ? meta.secretScan : null;
    $("scan").disabled = !S.secretScan;
    $("boxFields").disabled = false;
    for (const id of ["seek", "hIn", "hOut"]) $(id).removeAttribute("aria-disabled");
    show(0);
    render();
  }

  function show(i) {
    S.i = Math.max(0, Math.min(S.frames.length - 1, i));
    const t = S.times[S.i] || 0;
    $("frame").src = S.frames[S.i];
    $("frame").alt = `Frame at ${fmt(t)}`;
    $("tc").textContent = `${fmt(t)} / ${fmt(S.duration)}`;
    $("head").style.left = `${pct(t)}%`;
    setSlider($("seek"), t, `${fmt(t)} of ${fmt(S.duration)}`);
    placeBoxes(); // the stage shows only the boxes active at this frame (#377)
    showCaption();
  }

  function setSlider(el, t, text) {
    el.setAttribute("aria-valuemax", String(Math.round(S.duration * 10) / 10));
    el.setAttribute("aria-valuenow", String(Math.round(t * 10) / 10));
    el.setAttribute("aria-valuetext", text);
  }

  function render() {
    const tin = S.times[S.inI] || 0, tout = end(S.outI);
    const a = pct(tin), b = pct(tout);
    $("hIn").style.left = `${a}%`;
    $("hOut").style.left = `${b}%`;
    $("shadeIn").style.cssText = `left:0;width:${a}%`;
    $("shadeOut").style.cssText = `left:${b}%;right:0`;
    $("inT").textContent = `${tin.toFixed(1)}s`;
    $("outT").textContent = `${tout.toFixed(1)}s`;
    const cutInside = S.cuts.reduce((n, c) => n + Math.max(0, Math.min(c.end, tout) - Math.max(c.start, tin)), 0);
    $("lenT").textContent = `${(tout - tin - cutInside).toFixed(1)}s kept`;
    setSlider($("hIn"), tin, `Trim start ${fmt(tin)}`);
    setSlider($("hOut"), tout, `Trim end ${fmt(tout)}`);
    renderBoxes();
    renderCuts();
    $("apply").disabled = !S.input || (!trimmed() && S.boxes.length === 0 && S.cuts.length === 0);
  }
  const trimmed = () => S.inI > 0 || S.outI < S.frames.length - 1;

  // --- timeline: seek and trim handles ----------------------------------
  const tl = $("timeline");
  const indexAt = (clientX) => {
    const r = tl.getBoundingClientRect();
    return frameAt(((clientX - r.left) / r.width) * S.duration);
  };
  let dragging = null;
  tl.addEventListener("pointerdown", (e) => {
    if (!S.frames.length) return;
    dragging = e.target === $("hIn") ? "in" : e.target === $("hOut") ? "out" : "seek";
    tl.setPointerCapture(e.pointerId);
    move(e);
  });
  tl.addEventListener("pointermove", (e) => {
    if (dragging) move(e);
  });
  // An interrupted drag (touch scroll, alt-tab) ends like a release (#243).
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) tl.addEventListener(type, () => (dragging = null));
  function move(e) {
    const i = indexAt(e.clientX);
    if (dragging === "in") S.inI = Math.min(i, S.outI);
    else if (dragging === "out") S.outI = Math.max(i, S.inI);
    show(dragging === "in" ? S.inI : dragging === "out" ? S.outI : i);
    render();
  }

  /** Where a slider key moves frame index i: arrows one frame, Page keys a
   * tenth of the recording, Home/End the ends. null for other keys. */
  function keyTarget(key, i) {
    const n = S.frames.length;
    if (key === "ArrowLeft" || key === "ArrowDown") return i - 1;
    if (key === "ArrowRight" || key === "ArrowUp") return i + 1;
    if (key === "PageDown") return Math.min(i - 1, frameAt(S.times[i] - S.duration / 10));
    if (key === "PageUp") return Math.max(i + 1, frameAt(S.times[i] + S.duration / 10));
    if (key === "Home") return 0;
    if (key === "End") return n - 1;
    return null;
  }
  $("seek").addEventListener("keydown", (e) => {
    const to = S.frames.length ? keyTarget(e.key, S.i) : null;
    if (to === null) return;
    e.preventDefault();
    show(to);
  });
  for (const [id, key] of [["hIn", "inI"], ["hOut", "outI"]]) {
    $(id).addEventListener("keydown", (e) => {
      const to = S.frames.length ? keyTarget(e.key, S[key]) : null;
      if (to === null) return;
      e.preventDefault();
      if (key === "inI") S.inI = Math.max(0, Math.min(to, S.outI));
      else S.outI = Math.min(S.frames.length - 1, Math.max(to, S.inI));
      show(S[key]);
      render();
    });
  }

  // --- playback: a flipbook over the kept range, at the frames' real times ---
  $("play").addEventListener("click", () => {
    if (S.playing) return stop();
    $("play").textContent = "Pause";
    let i = S.i < S.inI || S.i >= S.outI ? S.inI : S.i;
    const tick = () => {
      show(i);
      const ms = Math.max(40, (end(i) - S.times[i]) * 1000);
      i = i >= S.outI ? S.inI : i + 1;
      S.playing = setTimeout(tick, ms);
    };
    tick();
  });
  function stop() {
    clearTimeout(S.playing);
    S.playing = null;
    $("play").textContent = "Play";
  }

  // --- redaction boxes, in video pixels -----------------------------------
  const stage = $("stage"), img = $("frame");
  $("draw").addEventListener("click", () => {
    S.drawing = !S.drawing;
    $("draw").setAttribute("aria-pressed", String(S.drawing));
    stage.classList.toggle("drawing", S.drawing);
  });
  const toVideo = (clientX, clientY) => {
    const r = img.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(S.W, ((clientX - r.left) / r.width) * S.W)),
      y: Math.max(0, Math.min(S.H, ((clientY - r.top) / r.height) * S.H)),
    };
  };
  let start = null, draft = null;
  stage.addEventListener("pointerdown", (e) => {
    if (!S.drawing || !S.frames.length) return;
    start = toVideo(e.clientX, e.clientY);
    stage.setPointerCapture(e.pointerId);
    draft = document.createElement("div");
    draft.className = "box draft";
    stage.appendChild(draft);
  });
  stage.addEventListener("pointermove", (e) => {
    if (!start) return;
    placeBox(draft, rectOf(start, toVideo(e.clientX, e.clientY)));
  });
  stage.addEventListener("pointerup", (e) => {
    if (!start) return;
    const r = rectOf(start, toVideo(e.clientX, e.clientY));
    dropDraft();
    if (r.width >= 4 && r.height >= 4) {
      const win = readWindow();
      if (win) S.boxes.push({ ...r, ...win });
    }
    render();
  });
  // A cancelled drag adds nothing and leaves no dashed box behind (#243).
  for (const type of ["pointercancel", "lostpointercapture"]) stage.addEventListener(type, dropDraft);
  function dropDraft() {
    start = null;
    draft?.remove();
    draft = null;
  }
  const rectOf = (a, b) => {
    const x = Math.floor(Math.min(a.x, b.x)), y = Math.floor(Math.min(a.y, b.y));
    return { x, y, width: Math.ceil(Math.max(a.x, b.x)) - x, height: Math.ceil(Math.max(a.y, b.y)) - y };
  };

  // The keyboard path: type a box in video pixels (#243).
  $("boxForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const [x, y, w, h] = ["bx", "by", "bw", "bh"].map((id) => Math.round(Number($(id).value)));
    if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || x >= S.W || y >= S.H) {
      return status(`A box needs x 0-${S.W - 1} and y 0-${S.H - 1}.`, "err");
    }
    const r = { x, y, width: Math.min(w, S.W - x), height: Math.min(h, S.H - y) };
    if (r.width < 4 || r.height < 4) return status("A box needs to be at least 4 px wide and tall inside the video.", "err");
    const win = readWindow();
    if (!win) return;
    S.boxes.push({ ...r, ...win });
    render();
    status(`Added box ${S.boxes.length}: ${r.width}\u00d7${r.height} at ${r.x},${r.y}${windowText(S.boxes.at(-1)) ? `, visible ${windowText(S.boxes.at(-1))}` : ""}.`);
  });

  // The optional time window (#377). Blank fields mean the video's start / end,
  // and both blank means the whole video, which sends no start/end at all.
  /** {start?, end?} in seconds from the FROM / TO fields, or null (after a status message) when invalid. */
  function readWindow() {
    const [start, end] = ["bs", "be"].map((id) => ($(id).value.trim() === "" ? undefined : Math.round(Number($(id).value) * 1000) / 1000));
    if ([start, end].some((v) => v !== undefined && !(v >= 0 && v <= S.duration))) {
      status(`A window time needs to be within 0-${S.duration.toFixed(1)}s.`, "err");
      return null;
    }
    if (end !== undefined && end <= (start ?? 0)) {
      status("A window needs to end after it starts.", "err");
      return null;
    }
    return { ...(start !== undefined && { start }), ...(end !== undefined && { end }) };
  }
  // Frame i shows [times[i], end(i)) (#386): FROM takes its start, TO its end,
  // so a window set on one frame covers that whole frame.
  for (const [btn, field, at] of [["bsNow", "bs", (i) => S.times[i]], ["beNow", "be", end]]) {
    $(btn).addEventListener("click", () => {
      $(field).value = String(Math.round((at(S.i) || 0) * 1000) / 1000);
    });
  }

  function placeBox(el, r) {
    const ir = img.getBoundingClientRect(), sr = stage.getBoundingClientRect();
    const k = ir.width / S.W;
    el.style.left = `${ir.left - sr.left + r.x * k}px`;
    el.style.top = `${ir.top - sr.top + r.y * k}px`;
    el.style.width = `${r.width * k}px`;
    el.style.height = `${r.height * k}px`;
  }
  /** Whether box r covers time t. A missing start/end is the video's edge;
   * both ends are inclusive, as in the ffmpeg between() the export uses. */
  const activeAt = (r, t) => (r.start === undefined || t >= r.start) && (r.end === undefined || t <= r.end);
  /** "01:10.0-01:13.5" for a limited box, "" for one that covers the whole video. */
  const windowText = (r) => (r.start === undefined && r.end === undefined ? "" : `${fmt(r.start ?? 0)}\u2013${r.end === undefined ? "end" : fmt(r.end)}`);
  /** Draws the boxes active at the current frame on the stage (#377). */
  function placeBoxes() {
    stage.querySelectorAll(".box:not(.draft)").forEach((b) => b.remove());
    const t = S.times[S.i] || 0;
    S.boxes.forEach((r, n) => {
      if (!activeAt(r, t)) return;
      const el = document.createElement("div");
      el.className = r.suggested ? "box suggested" : "box";
      const tag = document.createElement("span");
      tag.textContent = r.suggested ? `${n + 1} ${r.kind}` : String(n + 1);
      el.appendChild(tag);
      stage.appendChild(el);
      placeBox(el, r);
    });
    placeCross(); // it follows the image through a resize too
  }
  function renderBoxes() {
    placeBoxes();
    const list = $("boxList");
    list.replaceChildren();
    S.boxes.forEach((r, n) => {
      const li = document.createElement("li");
      // A suggested box (#374) is named by its kind of secret, never by the text under it.
      li.textContent = `#${n + 1} ${r.suggested ? `suggested: ${r.kind}, ` : ""}${r.width}\u00d7${r.height} at ${r.x},${r.y}`;
      if (windowText(r)) li.textContent += ` ${windowText(r)}`;
      if (r.suggested) li.className = "suggested";
      const rm = document.createElement("button");
      rm.type = "button";
      rm.textContent = "\u2715";
      rm.setAttribute("aria-label", r.suggested ? `Remove suggested box ${n + 1} (${r.kind})` : `Remove box ${n + 1}`);
      rm.addEventListener("click", () => {
        S.boxes.splice(n, 1);
        render();
        status(`Removed box ${n + 1}.`);
        // Keep keyboard focus in the list (or on the form when it empties).
        const next = list.querySelectorAll("button")[Math.min(n, S.boxes.length - 1)];
        (next || $("bx")).focus();
      });
      li.appendChild(rm);
      list.appendChild(li);
    });
  }
  // --- scan for secrets (#374): OCR suggests boxes, the person checks them ---
  /** Frames the scan reads at most (about a second each), and boxes it adds at most. */
  const SCAN_MAX_FRAMES = 60, SCAN_MAX_BOXES = 60;
  /** The kind of secret a matched text is, by the server's list; "secret" when none names it. Pure. */
  function secretKind(text, kinds) {
    const variants = [text, text.replace(/-/g, "_"), text.replace(/_/g, "-")];
    for (const k of kinds || []) {
      let re;
      try { re = new RegExp(k.pattern, "i"); } catch { continue; }
      if (variants.some((v) => re.test(v))) return String(k.kind);
    }
    return "secret";
  }
  /** One box per secret: the scan reports a hit on every sampled frame, so the
   * same kind at the same place over touching windows becomes one box. Pure. */
  function mergeSuggested(boxes) {
    const near = (a, b) => ["x", "y", "width", "height"].every((f) => Math.abs(a[f] - b[f]) <= 6);
    const out = [];
    for (const b of [...boxes].sort((p, q) => p.start - q.start)) {
      const prev = out.find((o) => o.kind === b.kind && near(o, b) && b.start <= o.end + 0.001);
      if (!prev) { out.push({ ...b }); continue; }
      const x = Math.min(prev.x, b.x), y = Math.min(prev.y, b.y);
      prev.width = Math.max(prev.x + prev.width, b.x + b.width) - x;
      prev.height = Math.max(prev.y + prev.height, b.y + b.height) - y;
      prev.x = x;
      prev.y = y;
      prev.end = Math.max(prev.end, b.end);
    }
    return out;
  }
  $("scan").addEventListener("click", async () => {
    const input = S.input, scan = S.secretScan;
    if (!input || !scan) return;
    $("scan").disabled = true;
    $("scan").setAttribute("aria-busy", "true");
    status("Scanning for secrets (this reads the frames with OCR and can take a minute)...");
    try {
      const j = resultJson(await callTool("find_text", {
        input, scanEverySec: 1, maxFrames: SCAN_MAX_FRAMES, query: scan.query, regex: true, redact: true, returnImage: false,
      })) || {};
      if (S.input !== input) return; // another recording was opened meanwhile
      const matches = Array.isArray(j.matches) ? j.matches : [];
      // redactRegions[i] is the padded, timed box of matches[i]; only the kind of the text is kept.
      const found = (Array.isArray(j.redactRegions) ? j.redactRegions : [])
        .filter((r) => r && [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.width >= 1 && r.height >= 1)
        .map((r, i) => ({
          x: r.x, y: r.y, width: r.width, height: r.height,
          start: Number.isFinite(r.start) ? r.start : 0, end: Number.isFinite(r.end) ? r.end : S.duration,
          suggested: true, kind: secretKind(String(matches[i]?.text ?? ""), scan.kinds),
        }));
      const merged = mergeSuggested(found);
      const boxes = merged.slice(0, SCAN_MAX_BOXES);
      // A new scan replaces the last one's suggestions; drawn and typed boxes stay.
      S.boxes = [...S.boxes.filter((b) => !b.suggested), ...boxes];
      render();
      const frames = j.scan?.framesScanned ? ` in ${j.scan.framesScanned} frames` : "";
      const more = merged.length > boxes.length ? ` (the first ${boxes.length} of ${merged.length})` : "";
      if (boxes.length === 0) status(`No secrets found${frames}. OCR can miss small or brief text: look before sharing.`);
      else status(`${boxes.length} suggested box${boxes.length === 1 ? "" : "es"}${more}${frames}. Check them, and remove any that are wrong, before exporting.`, "ok");
    } catch (err) {
      if (S.input === input) status(`The secret scan failed: ${err.message}`, "err");
    } finally {
      $("scan").removeAttribute("aria-busy");
      $("scan").disabled = !S.secretScan;
    }
  });

  img.addEventListener("load", placeBoxes);
  new ResizeObserver(placeBoxes).observe(stage);

  // --- cut ranges (#375): stretches removed from the middle -------------
  const r3 = (t) => Math.round(t * 1000) / 1000;
  /** Sorted, with overlapping or touching ranges merged. Pure. */
  function mergeCuts(cuts) {
    const out = [];
    for (const c of [...cuts].sort((a, b) => a.start - b.start)) {
      const last = out[out.length - 1];
      if (last && c.start <= last.end) last.end = Math.max(last.end, c.end);
      else out.push({ ...c });
    }
    return out;
  }
  /** Cut the IN-OUT selection, then reset IN and OUT to the whole video. */
  function cutSelection() {
    if (!S.frames.length) return;
    if (!trimmed()) {
      status("Set IN and OUT around the part to cut first.", "err");
      return;
    }
    const range = { start: r3(S.times[S.inI] || 0), end: r3(Math.min(end(S.outI), S.duration)) };
    S.cuts = mergeCuts([...S.cuts, range]);
    S.inI = 0;
    S.outI = S.frames.length - 1;
    render();
    status(`Cut ${range.start}-${range.end}s.`);
  }
  $("cut").addEventListener("click", cutSelection);
  function renderCuts() {
    const shades = $("cutShades");
    shades.replaceChildren();
    const list = $("cutList");
    list.replaceChildren();
    S.cuts.forEach((c, n) => {
      const sh = document.createElement("div");
      sh.className = "cut-shade";
      sh.style.cssText = `left:${pct(c.start)}%;width:${pct(c.end) - pct(c.start)}%`;
      shades.appendChild(sh);
      const li = document.createElement("li");
      li.textContent = `cut ${c.start.toFixed(1)}-${c.end.toFixed(1)}s`;
      const rm = document.createElement("button");
      rm.type = "button";
      rm.textContent = "\u2715";
      rm.setAttribute("aria-label", `Undo cut ${n + 1}`);
      rm.addEventListener("click", () => {
        S.cuts.splice(n, 1);
        render();
        status(`Undid cut ${n + 1}.`);
        const next = list.querySelectorAll("button")[Math.min(n, S.cuts.length - 1)];
        (next || $("cut")).focus();
      });
      li.appendChild(rm);
      list.appendChild(li);
    });
  }

  // --- clicks and captions (#378): what happened, on the timeline ---------
  /** One tab stop for a row or list of buttons: the given keys (and Home/End)
   * move focus between them, and the button last focused keeps the tab stop. */
  function roving(container, prevKeys, nextKeys) {
    container.addEventListener("keydown", (e) => {
      const items = [...container.querySelectorAll("button")];
      const at = items.indexOf(document.activeElement);
      if (at < 0) return;
      const to = prevKeys.includes(e.key) ? at - 1 : nextKeys.includes(e.key) ? at + 1 : e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : null;
      if (to === null) return;
      e.preventDefault();
      items[Math.max(0, Math.min(items.length - 1, to))].focus();
    });
    container.addEventListener("focusin", (e) => {
      for (const b of container.querySelectorAll("button")) b.tabIndex = b === e.target ? 0 : -1;
    });
  }
  roving($("clickRow"), ["ArrowLeft", "ArrowUp"], ["ArrowRight", "ArrowDown"]);
  roving($("capList"), ["ArrowUp", "ArrowLeft"], ["ArrowDown", "ArrowRight"]);

  /** "left click at 00:03.2 on Save": a tick's name for a screen reader and its tooltip. */
  const clickLabel = (c) => `${c.button || "left"} click at ${fmt(c.t)}${c.name ? ` on ${c.name}` : ""}`;
  /** The crosshair marks where the hovered or focused click landed, in video pixels. */
  function placeCross() {
    const c = S.cross, el = $("cross");
    el.hidden = !c || !S.showClicks;
    if (el.hidden) return;
    const ir = img.getBoundingClientRect(), sr = stage.getBoundingClientRect();
    const k = S.W ? ir.width / S.W : 0;
    el.style.left = `${ir.left - sr.left + c.x * k}px`;
    el.style.top = `${ir.top - sr.top + c.y * k}px`;
  }
  const setCross = (c) => { S.cross = c && Number.isFinite(c.x) && Number.isFinite(c.y) ? c : null; placeCross(); };

  /** The caption on screen at frame i: the line covering its start, else the first inside it. */
  function captionAt(i) {
    const t = S.times[i] || 0, to = end(i);
    const covering = S.captions.findIndex((c) => c.t <= t && t < c.end);
    return covering >= 0 ? covering : S.captions.findIndex((c) => c.t >= t && c.t < to);
  }
  function showCaption() {
    if (!S.captions.length) return;
    const at = captionAt(S.i);
    const line = at >= 0 ? S.captions[at].text : "";
    $("caption").textContent = line;
    if (line && S.showCaptions) $("frame").alt += `. Caption: ${line}`;
    if (at === S.captionI) return;
    const items = $("capList").children;
    items[S.captionI]?.firstChild.removeAttribute("aria-current");
    items[at]?.firstChild.setAttribute("aria-current", "true");
    S.captionI = at;
    // Keep the current line in view inside the list (never scrolling the page),
    // unless the person is moving through the list themselves.
    const list = $("capList");
    if (items[at] && !list.contains(document.activeElement)) list.scrollTop = items[at].offsetTop - (list.clientHeight - items[at].offsetHeight) / 2;
  }

  /** Builds both tracks for a loaded recording; without them nothing is shown. */
  function renderTracks(meta) {
    const within = (v) => v && typeof v.t === "number" && v.t >= 0 && v.t <= S.duration;
    S.clicks = (Array.isArray(meta.clicks) ? meta.clicks : []).filter(within);
    S.captions = (Array.isArray(meta.captions) ? meta.captions : []).filter((c) => within(c) && typeof c.end === "number" && typeof c.text === "string");
    S.captionI = -1;
    setCross(null);
    $("clickRow").replaceChildren(...S.clicks.map((c, n) => {
      const b = document.createElement("button");
      b.type = "button";
      b.tabIndex = n === 0 ? 0 : -1;
      b.style.left = `${pct(c.t)}%`;
      b.title = clickLabel(c);
      b.setAttribute("aria-label", clickLabel(c));
      b.addEventListener("click", () => seekTo(c.t));
      // Hovering or focusing a tick shows where on the frame the click landed.
      for (const type of ["mouseenter", "focus"]) b.addEventListener(type, () => setCross(c));
      for (const type of ["mouseleave", "blur"]) b.addEventListener(type, () => setCross(null));
      return b;
    }));
    $("capList").replaceChildren(...S.captions.map((c, n) => {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.type = "button";
      b.tabIndex = n === 0 ? 0 : -1;
      const tc = document.createElement("span");
      tc.textContent = fmt(c.t);
      b.append(tc, c.text);
      b.setAttribute("aria-label", `Go to caption at ${fmt(c.t)}: ${c.text}`);
      b.addEventListener("click", () => seekTo(c.t));
      li.appendChild(b);
      return li;
    }));
    const note = [
      meta.clicksTotal > S.clicks.length ? `${S.clicks.length} of ${meta.clicksTotal} clicks shown` : "",
      meta.captionsTotal > S.captions.length ? `the first ${S.captions.length} of ${meta.captionsTotal} captions shown` : "",
    ].filter(Boolean).join(", ");
    $("trackNote").textContent = note;
    $("tClicks").hidden = S.clicks.length === 0;
    $("tCaptions").hidden = S.captions.length === 0;
    $("tracks").hidden = S.clicks.length === 0 && S.captions.length === 0;
    applyTracks();
  }
  /** Shows or hides each track by its toggle; a track the recording lacks stays hidden. */
  function applyTracks() {
    $("tClicks").setAttribute("aria-pressed", String(S.showClicks));
    $("tCaptions").setAttribute("aria-pressed", String(S.showCaptions));
    $("clickRow").hidden = !S.showClicks || S.clicks.length === 0;
    $("caption").hidden = $("capList").hidden = !S.showCaptions || S.captions.length === 0;
    placeCross();
  }
  for (const [id, flag, name] of [["tClicks", "showClicks", "Clicks"], ["tCaptions", "showCaptions", "Captions"]]) {
    $(id).addEventListener("click", () => {
      S[flag] = !S[flag];
      applyTracks();
      if (S.frames.length) show(S.i);
      status(`${name} ${S[flag] ? "shown" : "hidden"}.`);
    });
  }

  // --- markers, and notes for the agent (#174, #376) ----------------------
  const baseName = (p) => String(p).split(/[\\/]/).pop();
  const seekTo = (t) => { stop(); show(frameAt(t)); render(); };
  /** Timeline ticks and the list under it: the recording's markers, plus the
   * notes made here. */
  function renderMarks() {
    const notes = S.notes.filter((n) => n.input === S.input);
    const all = [...S.marks.map((m) => ({ m, note: false })), ...notes.map((m) => ({ m, note: true }))].sort((a, b) => a.m.t - b.m.t);
    $("marks").replaceChildren(...all.map(({ m, note }) => {
      const b = document.createElement("b");
      b.style.left = `${pct(m.t)}%`;
      if (note) b.className = "note";
      return b;
    }));
    $("markList").replaceChildren(...all.map(({ m, note }) => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      const tc = document.createElement("span");
      tc.textContent = fmt(m.t);
      btn.append(tc, String(m.label || "Marker"));
      btn.setAttribute("aria-label", `Go to ${note ? "note" : "marker"} ${m.label || ""} at ${fmt(m.t)}`);
      btn.addEventListener("click", () => seekTo(m.t));
      li.appendChild(btn);
      if (note) li.className = "note";
      return li;
    }));
    $("markList").hidden = all.length === 0;
  }

  // The note form: one line, pinned to the frame the playhead was on when it opened.
  let noteDraft = null; // { t, frame } while the form is open
  function openNote() {
    if (!S.frames.length) return;
    stop();
    noteDraft = { t: r3(S.times[S.i] || 0), frame: S.frames[S.i] };
    $("noteAt").textContent = `NOTE at ${fmt(noteDraft.t)}`;
    $("noteText").value = "";
    $("noteForm").hidden = false;
    $("noteText").focus();
  }
  function closeNote(refocus = true) {
    if ($("noteForm").hidden) return;
    noteDraft = null;
    $("noteForm").hidden = true;
    if (refocus) $("note").focus();
  }
  $("note").addEventListener("click", () => openNote());
  $("noteCancel").addEventListener("click", () => closeNote());
  // Typing keeps its keys (isEditableTarget), so Esc is handled on the form.
  $("noteForm").addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    closeNote();
  });
  $("noteForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const draft = noteDraft;
    const label = $("noteText").value.replace(/\s+/g, " ").trim();
    if (!draft) return;
    if (!label) return status("A note needs some text.", "err");
    $("noteSave").disabled = true;
    try {
      // Saved as a marker (#174), so it is on the timeline at the next load and in chapters.
      const r = resultJson(await callTool("add_marker", { input: S.input, at: draft.t, label }));
      S.notes.push({ input: S.input, t: r?.marker?.t ?? draft.t, label: r?.marker?.label ?? label, frame: draft.frame });
      closeNote();
      renderMarks();
      pushContext();
      status(`Note saved at ${fmt(draft.t)}; the agent sees it on its next turn.`, "ok");
    } catch (err) {
      status(`Could not save the note: ${err.message}`, "err");
    } finally {
      $("noteSave").disabled = false;
    }
  });

  // --- what the agent is told (#376) --------------------------------------
  /** Notes whose frame is sent as an image; older ones go as text only, so
   * the context stays a bounded size. */
  const MAX_NOTE_FRAMES = 8;
  /** The host keeps only the latest ui/update-model-context, so each update
   * carries everything: the export, and every note with its timecode, plus
   * the frame the person was looking at. */
  function pushContext() {
    const lines = [];
    if (S.exported) lines.push(S.exported.text);
    const framed = S.notes.slice(-MAX_NOTE_FRAMES);
    if (S.notes.length) {
      lines.push(`In the review player the user left ${S.notes.length} note(s), saved as markers:`);
      S.notes.forEach((n, k) => lines.push(`${k + 1}. [${fmt(n.t)}] (${n.t}s in ${baseName(n.input)}) ${n.label}`));
      lines.push(framed.length === S.notes.length ? "The frame at each note follows, in order." : `The frames at the last ${framed.length} notes follow, in order.`);
    }
    const images = framed.flatMap((n) => {
      const m = /^data:([^;]+);base64,(.*)$/.exec(n.frame || "");
      return m ? [{ type: "image", mimeType: m[1], data: m[2] }] : [];
    });
    request("ui/update-model-context", {
      content: [{ type: "text", text: lines.join("\n") }, ...images],
      structuredContent: {
        ...(S.exported ? S.exported.data : {}),
        notes: S.notes.map((n) => ({ input: n.input, t: n.t, timecode: fmt(n.t), note: n.label })),
      },
    }).catch(() => {});
  }

  // --- player-wide shortcuts (#380) ---------------------------------------
  /** The player action a key triggers. A pure map, null for other keys; the
   * slider keys (arrows, Page Up/Down, Home/End) stay on the sliders, whose
   * focus keeps its own meaning. */
  function shortcutForKey(key) {
    switch (key) {
      case " ": case "k": case "K": return "play-pause";
      case "j": case "J": case ",": return "step-back";
      case "l": case "L": case ".": return "step-forward";
      case "i": case "I": return "set-in";
      case "o": case "O": return "set-out";
      case "d": case "D": return "toggle-draw";
      case "x": case "X": return "cut-selection";
      case "n": case "N": return "add-note";
      case "Delete": case "Backspace": return "delete-box";
      case "Escape": return "cancel";
      case "?": return "help";
      default: return null;
    }
  }
  /** Typing in a field keeps its keys; shortcuts fire anywhere else. */
  const isEditableTarget = (t) => t instanceof Element && t.closest("input, textarea, select, [contenteditable]") !== null;

  let helpReturnFocus = null;
  const shortcutsPanel = () => $("shortcuts");
  function openHelp() {
    helpReturnFocus = document.activeElement;
    shortcutsPanel().hidden = false;
    $("shortcutsClose").focus();
  }
  function closeHelp() {
    shortcutsPanel().hidden = true;
    (helpReturnFocus || $("play")).focus();
    helpReturnFocus = null;
  }
  $("shortcutsClose").addEventListener("click", closeHelp);

  document.addEventListener("keydown", (e) => {
    // Ctrl/Cmd/Alt combinations stay with the browser (Ctrl+L, Ctrl+D, ...).
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isEditableTarget(e.target)) return;
    // Space on a focused button presses that button, as it does everywhere.
    if (e.key === " " && e.target instanceof Element && e.target.closest("button")) return;
    const action = shortcutForKey(e.key);
    if (!action) return;
    // While the shortcut list is open it keeps the keys; Esc closes it.
    if (!shortcutsPanel().hidden) {
      if (action === "cancel" || action === "help") {
        e.preventDefault();
        closeHelp();
      }
      return;
    }
    switch (action) {
      case "help":
        e.preventDefault();
        openHelp();
        return;
      case "play-pause":
        e.preventDefault();
        $("play").click();
        return;
      case "step-back":
      case "step-forward":
        if (!S.frames.length) return;
        e.preventDefault();
        show(S.i + (action === "step-back" ? -1 : 1));
        return;
      case "set-in":
        if (!S.frames.length) return;
        e.preventDefault();
        S.inI = Math.min(S.i, S.outI);
        render();
        return;
      case "set-out":
        if (!S.frames.length) return;
        e.preventDefault();
        S.outI = Math.max(S.i, S.inI);
        render();
        return;
      case "cut-selection":
        if (!S.frames.length) return;
        e.preventDefault();
        cutSelection();
        return;
      case "add-note":
        if (!S.frames.length) return;
        e.preventDefault(); // or the N would be typed into the note
        openNote();
        return;
      case "toggle-draw":
        e.preventDefault();
        $("draw").click();
        return;
      case "delete-box": {
        const focused = document.activeElement;
        if (focused instanceof HTMLButtonElement && focused.closest("#boxList, #cutList")) {
          e.preventDefault();
          focused.click();
        }
        return;
      }
      case "cancel":
        if (draft) {
          e.preventDefault();
          dropDraft();
        }
        return;
    }
  });

  // --- export: one pipeline call -----------------------------------------
  $("apply").addEventListener("click", async () => {
    stop();
    const steps = [];
    // Redact first, so a box covers every frame of the kept range. That also
    // keeps a box's start/end in the original video's time, not the trimmed copy's.
    // A suggested box goes out as an ordinary region: its kind stays in the player.
    if (S.boxes.length) steps.push({ op: "redact", regions: S.boxes.map(({ suggested: _s, kind: _k, ...region }) => region) });
    // Cuts are in the original video's time too, so they go before the trim.
    if (S.cuts.length) steps.push({ op: "cut", ranges: S.cuts.map((c) => ({ ...c })) });
    const tin = Math.round((S.times[S.inI] || 0) * 1000) / 1000, tout = Math.round(end(S.outI) * 1000) / 1000;
    if (trimmed()) steps.push({ op: "trim", start: tin, end: Math.min(tout, S.duration) });
    $("apply").disabled = true;
    status("Exporting...");
    try {
      const out = resultJson(await callTool("pipeline", { input: S.input, steps }));
      S.result = out.outputPath;
      status(`Saved ${S.result}`, "ok");
      $("openResult").hidden = false;
      const what = [steps.some((s) => s.op === "trim") ? `trimmed to ${tin}-${tout}s` : "", S.cuts.length ? `${S.cuts.length} range(s) cut` : "", S.boxes.length ? `${S.boxes.length} region(s) redacted` : ""].filter(Boolean).join(", ");
      // Tell the agent what the person did; the host includes it on the next turn.
      S.exported = { text: `In the review player the user exported ${S.input}, ${what}, to ${S.result}.`, data: { input: S.input, output: S.result, steps } };
      pushContext();
    } catch (err) {
      status(`Export failed: ${err.message}`, "err");
    } finally {
      render();
    }
  });
  $("openResult").addEventListener("click", () => {
    $("openResult").hidden = true;
    load(S.result);
  });

  // --- start ---------------------------------------------------------------
  new ResizeObserver(() => notify("ui/notifications/size-changed", { height: Math.ceil(document.documentElement.scrollHeight) })).observe(document.body);
  request("ui/initialize", { appInfo: { name: "screencast-review-player", version: "1.0.0" }, appCapabilities: {}, protocolVersion: PROTOCOL })
    .then((r) => {
      applyHostContext(r && r.hostContext);
      notify("ui/notifications/initialized", {});
    })
    .catch((err) => setEmpty(`The host did not start the player: ${err.message}`));
})();
