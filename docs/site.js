(function () {
  document.documentElement.classList.add("js");
  var reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var pad = function (n) { return String(n).padStart(2, "0"); };

  var timecode = function (s) {
    return pad(Math.floor(s / 3600)) + ":" + pad(Math.floor(s / 60) % 60) + ":" +
      pad(Math.floor(s) % 60) + ";" + pad(Math.floor((s % 1) * 30));
  };

  // The page is a recording: scrolling scrubs it. The HUD timecode reads the
  // scroll position against each chapter's own timecode mark, and a track
  // along the HUD fills as you go, with a chapter marker at every chapter:
  // click one (or Tab to it) to jump there, like a marker on a timeline.
  var tc = document.getElementById("tc");
  var hud = document.querySelector(".hud");
  if (tc && hud) {
    var marks = Array.prototype.slice.call(document.querySelectorAll(".tc-mark .tc")).map(function (el) {
      var p = el.textContent.trim().split(":").map(Number);
      var label = el.nextElementSibling ? el.nextElementSibling.textContent.trim() : "";
      return { el: el.closest("section") || el, t: p[0] * 60 + p[1], tc: el.textContent.trim(), label: label };
    }).filter(function (m) { return !isNaN(m.t); });
    var track = document.createElement("nav");
    track.className = "hud-track";
    track.setAttribute("aria-label", "Chapters");
    track.innerHTML = '<span class="hud-fill" aria-hidden="true"></span>';
    hud.appendChild(track);
    var chapter = document.createElement("span");
    chapter.className = "hud-chapter";
    chapter.setAttribute("aria-hidden", "true");
    tc.insertAdjacentElement("afterend", chapter);
    var anchors = [];
    var measure = function () {
      var max = Math.max(1, document.documentElement.scrollHeight - innerHeight);
      // Chapters hidden by the tool finder have no box; leave them out.
      var visible = marks.filter(function (m) { return m.el.getClientRects().length > 0; });
      anchors = [{ y: 0, t: 0 }].concat(visible.map(function (m) {
        return { y: Math.min(max, m.el.getBoundingClientRect().top + scrollY - innerHeight * 0.3), t: m.t, mark: m };
      }));
      var last = anchors[anchors.length - 1];
      anchors.push({ y: max, t: last.t + 4 });
      track.querySelectorAll(".hud-tick").forEach(function (t) { t.remove(); });
      anchors.slice(1, -1).forEach(function (a) {
        var m = a.mark;
        var tick = document.createElement(m.el.id ? "a" : "span");
        tick.className = "hud-tick";
        tick.style.left = (Math.max(0, a.y) / max) * 100 + "%";
        if (m.el.id) {
          tick.href = "#" + m.el.id;
          tick.setAttribute("aria-label", m.label + " (" + m.tc + ")");
          tick.setAttribute("data-label", m.tc + " " + m.label);
        }
        track.appendChild(tick);
      });
      return max;
    };
    var max = measure();
    var pending = false;
    var update = function () {
      pending = false;
      var y = scrollY, t = 0;
      for (var i = 1; i < anchors.length; i++) {
        var a = anchors[i - 1], b = anchors[i];
        if (y <= b.y || i === anchors.length - 1) {
          t = a.t + (b.t - a.t) * Math.min(1, Math.max(0, (y - a.y) / Math.max(1, b.y - a.y)));
          break;
        }
      }
      tc.textContent = timecode(t);
      track.style.setProperty("--progress", Math.min(1, y / max));
      var current = "", at = null;
      for (var j = 1; j < anchors.length - 1; j++) if (y >= anchors[j].y - 1) { current = anchors[j].mark.label; at = anchors[j].mark; }
      chapter.textContent = current;
      here = at;
      marks.forEach(function (m) {
        if (!m.row) return;
        if (m === at) m.row.setAttribute("aria-current", "true"); else m.row.removeAttribute("aria-current");
      });
    };
    // The aspect switch: 4:3 is the reading column. 16:9 widens the frame and
    // opens a markers panel in the left margin, the way an editor lists a
    // timeline's markers beside it. Wide screens only (the CSS hides both
    // below 1280px); the choice is kept, and applied in <head> before paint.
    var root = document.documentElement;
    var here = null;
    var main = document.getElementById("main");
    var nav = hud.querySelector(".hud-right");
    if (main && nav && marks.length > 0 && !main.classList.contains("plain")) {
      var rail = document.createElement("nav");
      rail.className = "rail";
      rail.setAttribute("aria-label", "Markers");
      var list = document.createElement("ol");
      marks.forEach(function (m) {
        var li = document.createElement("li");
        var row = document.createElement(m.el.id ? "a" : "button");
        if (m.el.id) row.href = "#" + m.el.id;
        else {
          row.type = "button";
          row.addEventListener("click", function () { m.el.scrollIntoView({ behavior: reduced ? "auto" : "smooth" }); });
        }
        var t = document.createElement("span");
        t.className = "tc";
        t.textContent = m.tc;
        row.appendChild(t);
        // "CHAPTER 1 / CAPTURE" reads as "CAPTURE" in a narrow panel.
        row.appendChild(document.createTextNode(m.label.split(" / ").pop()));
        m.row = row;
        li.appendChild(row);
        list.appendChild(li);
      });
      rail.appendChild(list);
      main.insertBefore(rail, main.firstChild);
    }
    // A page with no chapters (the 404) has one layout, so no switch.
    if (main && nav && !main.classList.contains("plain")) {
      var aspect = document.createElement("button");
      aspect.type = "button";
      aspect.className = "aspect";
      aspect.title = "Layout: reading column or wide";
      aspect.setAttribute("aria-label", "Wide layout");
      aspect.innerHTML = '<span aria-hidden="true">4:3</span><span aria-hidden="true">16:9</span>';
      var setAspect = function (wide, keep) {
        if (wide) root.setAttribute("data-aspect", "wide"); else root.removeAttribute("data-aspect");
        aspect.setAttribute("aria-pressed", wide ? "true" : "false");
        if (keep) { try { window.localStorage.setItem("sc-aspect", wide ? "16:9" : "4:3"); } catch { /* storage is blocked: the choice lasts for this page */ } }
      };
      setAspect(root.getAttribute("data-aspect") === "wide", false);
      aspect.addEventListener("click", function () {
        // Keep the reader's place: the layout reflows, the chapter stays put.
        var ref = here ? here.el : main;
        var before = ref.getBoundingClientRect().top;
        setAspect(root.getAttribute("data-aspect") !== "wide", true);
        window.scrollBy({ top: ref.getBoundingClientRect().top - before, behavior: "instant" });
        max = measure();
        update();
      });
      nav.insertBefore(aspect, nav.firstChild);
    }
    // The timecode rewinds: click it (or Enter/Space on it) to go back to 00:00.
    tc.setAttribute("role", "button");
    tc.tabIndex = 0;
    tc.title = "Rewind to the top";
    tc.setAttribute("aria-label", "Rewind to the top of the page");
    var rewind = function () { window.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" }); };
    tc.addEventListener("click", rewind);
    tc.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); rewind(); }
    });
    addEventListener("scroll", function () { if (!pending) { pending = true; requestAnimationFrame(update); } }, { passive: true });
    addEventListener("resize", function () { max = measure(); update(); });
    addEventListener("load", function () { max = measure(); update(); });
    update();
  }

  var flash = function (button, label) {
    button.textContent = label;
    setTimeout(function () { button.textContent = "copy"; }, 1800);
  };
  // No clipboard API (an insecure context) or a refused write: select the
  // text so Ctrl+C copies it, and say so on the button.
  var selectFor = function (button) {
    var target = button.closest("pre, .install-cmd");
    var code = target && target.querySelector("code, #cmd");
    if (code) document.getSelection().selectAllChildren(code);
    flash(button, "press Ctrl+C");
  };
  var copyText = function (button, text) {
    if (!navigator.clipboard) { selectFor(button); return; }
    navigator.clipboard.writeText(text).then(function () { flash(button, "copied"); }, function () { selectFor(button); });
  };

  // Hero install command.
  var copy = document.getElementById("copy");
  var cmd = document.getElementById("cmd");
  if (copy && cmd) {
    copy.addEventListener("click", function () { copyText(copy, cmd.textContent); });
    // Switch between the Claude Code command and the setup wizard (any client).
    var sw = document.querySelector(".install-switch");
    var installNote = document.getElementById("install-note");
    if (sw) {
      var opts = Array.prototype.slice.call(sw.querySelectorAll("button"));
      opts.forEach(function (b, i) {
        b.addEventListener("click", function () {
          opts.forEach(function (o) { o.setAttribute("aria-pressed", o === b ? "true" : "false"); });
          cmd.textContent = b.getAttribute("data-cmd");
          cmd.scrollLeft = 0;
          copy.setAttribute("aria-label", "Copy " + b.getAttribute("data-label"));
          if (installNote) installNote.hidden = i === 0;
        });
      });
      sw.hidden = false;
    }
  }

  // Any <pre class="copyable"> gets a copy button.
  document.querySelectorAll("pre.copyable").forEach(function (pre) {
    var b = document.createElement("button");
    b.type = "button";
    b.textContent = "copy";
    b.setAttribute("aria-label", "Copy snippet");
    b.addEventListener("click", function () { copyText(b, pre.querySelector("code").textContent); });
    pre.appendChild(b);
  });

  // Tabs: [role=tablist] buttons control panels by aria-controls; the hash picks one.
  document.querySelectorAll("[role=tablist]").forEach(function (list) {
    var tabs = Array.prototype.slice.call(list.querySelectorAll("[role=tab]"));
    var show = function (tab, focus) {
      tabs.forEach(function (t) {
        var on = t === tab;
        t.setAttribute("aria-selected", on ? "true" : "false");
        t.tabIndex = on ? 0 : -1;
        var panel = document.getElementById(t.getAttribute("aria-controls"));
        panel.hidden = !on;
        panel.classList.toggle("active", on);
      });
      if (focus) tab.focus();
    };
    tabs.forEach(function (t, i) {
      t.addEventListener("click", function () {
        show(t);
        history.replaceState(null, "", "#" + t.getAttribute("aria-controls"));
      });
      t.addEventListener("keydown", function (e) {
        var d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
        if (d) show(tabs[(i + d + tabs.length) % tabs.length], true);
      });
    });
    var fromHash = tabs.filter(function (t) { return "#" + t.getAttribute("aria-controls") === location.hash; })[0];
    show(fromHash || tabs[0]);
  });

  // Hero viewfinder: frames sampled from a real recording, one sprite per
  // version. Scrubbing shows the frame and the sample_frames call that returns it.
  var vf = document.getElementById("vf");
  if (vf) {
    var n = Number(vf.dataset.frames), fps = Number(vf.dataset.fps);
    var frame = vf.querySelector(".vf-frame"), range = vf.querySelector(".vf-range");
    var thumbs = vf.querySelector(".vf-thumbs"), vtc = document.getElementById("vf-tc");
    var call = document.getElementById("vf-call"), note = document.getElementById("vf-note");
    var intro = note.innerHTML, version = "before", touched = false, current = 0;
    // The visible note changes on every frame, so it is not a live region.
    // A hidden one speaks the note once scrubbing pauses, and never during the
    // intro animation (#224).
    var live = document.getElementById("vf-live"), liveTimer = 0;
    var announce = function () {
      if (!live) return;
      clearTimeout(liveTimer);
      liveTimer = setTimeout(function () {
        live.textContent = (current / fps).toFixed(2) + " seconds. " + note.textContent;
      }, 600);
    };
    var pos = function (i) { return (i / (n - 1)) * 100 + "%"; };
    // A readable strip: one thumbnail per second (every fourth frame).
    var per = 4;
    for (var k = 0; k < n; k += per) {
      var s = document.createElement("span");
      s.style.backgroundPositionX = pos(k);
      thumbs.appendChild(s);
    }
    var cells = thumbs.children;
    // What each stretch of the recording shows, per version.
    var noteFor = function (i) {
      var t = i / fps;
      if (version === "after") {
        if (t >= 2.5 && t < 5.25) return "<code>zoom</code> planned this from the click <code>read_events</code> logged at 3.18 s: it glides in to arrive with the click, rings it, and eases out 2 s later. Scenes mode would return only the opening frame of this version, because a smooth zoom never jumps.";
        return t < 2.5 ? "The zoomed version, before the click. The camera is about to move." : "Back out to the full window after the hold.";
      }
      if (t >= 3 && t < 3.5) return "3.2 s: Save is clicked and the screen changes. <code>sample_frames { mode: \"scenes\" }</code> returns this frame, and <code>read_events</code> logged the click at 3.18 s. An agent looking at two frames, not 104, sees the whole story.";
      if (t >= 3.5) return "After the click, the Saved banner holds. Nothing changes, so scenes mode skips all of it.";
      return intro;
    };
    var show = function (i) {
      current = i;
      var t = i / fps;
      frame.style.backgroundPositionX = pos(i);
      vf.querySelector(".vf-head-line").style.setProperty("--p", (i + 0.5) / n);
      for (var c = 0; c < cells.length; c++) cells[c].classList.toggle("past", c * per <= i);
      vtc.textContent = timecode(t);
      range.value = String(i);
      range.setAttribute("aria-valuetext", t.toFixed(2) + " seconds");
      frame.setAttribute("aria-label", "Frame at " + t.toFixed(2) + " seconds of a " +
        (version === "after" ? "zoomed " : "") + "recording of a settings window");
      call.textContent = 'sample_frames { "input": "' + (version === "after" ? "zoom.mp4" : "rec.mp4") + '", "timestamps": [' + t.toFixed(2) + "] }";
      note.innerHTML = noteFor(i);
    };
    range.addEventListener("input", function () { touched = true; show(Number(range.value)); announce(); });
    vf.querySelectorAll(".vf-toggle button").forEach(function (b) {
      b.addEventListener("click", function () {
        touched = true;
        version = b.dataset.version;
        vf.dataset.version = version;
        vf.querySelectorAll(".vf-toggle button").forEach(function (o) { o.setAttribute("aria-pressed", String(o === b)); });
        show(current);
        announce();
      });
    });
    show(0);
    // One orchestrated moment: the first time the viewfinder is on screen, the
    // playhead runs up to the click and stops there.
    if (!reduced && "IntersectionObserver" in window) {
      var io = new IntersectionObserver(function (entries) {
        if (!entries[0].isIntersecting) return;
        io.disconnect();
        var target = 13, t0 = performance.now(), dur = 2200;
        var step = function (now) {
          if (touched) return;
          var f = Math.min(1, (now - t0) / dur);
          var eased = 1 - Math.pow(1 - f, 3);
          show(Math.round(eased * target));
          if (f < 1) requestAnimationFrame(step);
        };
        setTimeout(function () { requestAnimationFrame(step); }, 400);
      }, { threshold: 0.6 });
      io.observe(vf);
    }
  }

  // Chapter links: a "#link" on each chapter's timecode line. Clicking it
  // moves to the chapter and copies its URL, so a section can be shared.
  Array.prototype.slice.call(document.querySelectorAll(".chapter[id] > .tc-mark")).forEach(function (mark) {
    var id = mark.parentElement.id;
    var name = mark.lastElementChild ? mark.lastElementChild.textContent.trim().toLowerCase() : id;
    var link = document.createElement("a");
    link.className = "tc-link";
    link.href = "#" + id;
    link.textContent = "#link";
    link.setAttribute("aria-label", "Copy a link to " + name);
    link.addEventListener("click", function () {
      if (!navigator.clipboard) return;
      var url = location.href.split("#")[0] + "#" + id;
      navigator.clipboard.writeText(url).then(function () {
        link.textContent = "copied";
        link.classList.add("copied");
        setTimeout(function () { link.textContent = "#link"; link.classList.remove("copied"); }, 1500);
      }, function () { /* clipboard blocked: the jump still happens */ });
    });
    mark.appendChild(link);
  });

  // 404: suggest the closest page by name (a mistyped tool, an old URL), read
  // from the tools and workflows indexes, plus a tool search for the word.
  var nearest = document.getElementById("nearest");
  if (nearest && window.fetch && window.DOMParser) {
    var base = "/screencast-mcp/";
    var slug = decodeURIComponent(location.pathname.replace(/\/+$/, "").split("/").pop() || "")
      .replace(/\.html?$/i, "").toLowerCase();
    var distance = function (a, b) {
      var row = [];
      for (var j = 0; j <= b.length; j++) row[j] = j;
      for (var i = 1; i <= a.length; i++) {
        var prev = row[0];
        row[0] = i;
        for (var k = 1; k <= b.length; k++) {
          var tmp = row[k];
          row[k] = Math.min(row[k] + 1, row[k - 1] + 1, prev + (a[i - 1] === b[k - 1] ? 0 : 1));
          prev = tmp;
        }
      }
      return row[b.length];
    };
    var pages = function (dir) {
      return window.fetch(base + dir).then(function (r) { return r.ok ? r.text() : ""; }).then(function (html) {
        var doc = new window.DOMParser().parseFromString(html, "text/html");
        return Array.prototype.slice.call(doc.querySelectorAll("main a[href$='.html']")).map(function (a) {
          var href = a.getAttribute("href");
          return { name: href.replace(/^.*\//, "").replace(/\.html$/, ""), url: base + dir + href, text: a.textContent.trim() };
        }).filter(function (p) { return !/^(index|\.\.)/.test(p.name); });
      }, function () { return []; });
    };
    if (slug && slug !== "screencast-mcp") {
      Promise.all([pages("tools/"), pages("workflows/")]).then(function (lists) {
        var best = null;
        lists[0].concat(lists[1]).forEach(function (p) {
          var d = distance(slug, p.name.toLowerCase());
          if (!best || d < best.d) best = { d: d, p: p };
        });
        var link = function (href, text) {
          var a = document.createElement("a");
          a.href = href;
          a.textContent = text;
          return a;
        };
        nearest.textContent = "";
        if (best && best.d <= Math.max(2, Math.floor(slug.length / 3))) {
          nearest.append("Looking for ", link(best.p.url, best.p.name.indexOf("_") >= 0 ? best.p.name : best.p.text), "? ");
        }
        var word = slug.replace(/[-_]+/g, " ").trim();
        if (word) nearest.append("Or ", link(base + "tools/?q=" + encodeURIComponent(word), "search the tools for “" + word + "”"), ".");
        nearest.hidden = !nearest.textContent;
      });
    }
  }

  // Tool finder: filter the tool tables as you type.
  var q = document.getElementById("tool-q");
  if (q) {
    var rows = Array.prototype.slice.call(document.querySelectorAll("#tools tbody tr"));
    var chapters = Array.prototype.slice.call(document.querySelectorAll("#tools .chapter"));
    var count = document.getElementById("tool-count"), empty = document.getElementById("tool-empty");
    var run = function () {
      var terms = q.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
      var shown = 0;
      rows.forEach(function (r) {
        var raw = (r.getAttribute("data-search") || r.textContent).toLowerCase();
        var text = raw.replace(/_/g, " ") + " " + raw;
        var ok = terms.every(function (t) { return text.indexOf(t) >= 0; });
        r.hidden = !ok;
        if (ok) shown++;
      });
      chapters.forEach(function (c) { c.hidden = terms.length > 0 && !c.querySelector("tbody tr:not([hidden])"); });
      count.textContent = terms.length ? shown + " of " + rows.length + " tools" : rows.length + " tools";
      empty.hidden = shown > 0;
      empty.textContent = shown ? "" : "No tool matches “" + q.value.trim() + "”. Try a word like trim, OCR, GIF, or zoom.";
      // Keep the query in the URL so a filtered list can be shared, and let
      // the HUD re-measure its chapter markers for the new page height.
      try {
        var url = new URL(location.href);
        if (q.value.trim()) url.searchParams.set("q", q.value.trim()); else url.searchParams.delete("q");
        history.replaceState(null, "", url);
      } catch { /* file:// or old browser: the filter still works */ }
      dispatchEvent(new Event("resize"));
    };
    q.addEventListener("input", run);
    // "/" jumps to the finder from anywhere on the page; Escape clears it.
    addEventListener("keydown", function (e) {
      var t = e.target, typing = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
      if (e.key === "/" && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        q.focus();
        q.select();
      } else if (e.key === "Escape" && t === q && q.value) {
        q.value = "";
        run();
      }
    });
    var initial = new URLSearchParams(location.search).get("q");
    if (initial) q.value = initial;
    run();
  }

  // The tool tables are laid out as a two-column index (site.css), which can
  // cost a table its semantics in some browsers; say them explicitly.
  document.querySelectorAll("#tools table").forEach(function (t) {
    t.setAttribute("role", "table");
    t.querySelectorAll("thead, tbody").forEach(function (g) { g.setAttribute("role", "rowgroup"); });
    t.querySelectorAll("tr").forEach(function (r) { r.setAttribute("role", "row"); });
    t.querySelectorAll("th").forEach(function (c) { c.setAttribute("role", "columnheader"); });
    t.querySelectorAll("td").forEach(function (c) { c.setAttribute("role", "cell"); });
  });

  // The reel: a frame plays its animated output from the top while it is
  // pointed at or focused, and goes back to the still after. Nothing plays
  // on its own, and nothing plays under reduced motion.
  var calm = window.matchMedia("(prefers-reduced-motion: reduce)");
  document.querySelectorAll(".reel .plays").forEach(function (frame) {
    var img = frame.querySelector("img"), link = frame.closest("a");
    var still = img.getAttribute("src"), motion = img.getAttribute("data-motion");
    var play = function () {
      if (calm.matches || frame.classList.contains("is-playing")) return;
      img.src = motion;
      frame.classList.add("is-playing");
    };
    var stop = function () {
      img.src = still;
      frame.classList.remove("is-playing");
    };
    link.addEventListener("pointerenter", play);
    link.addEventListener("pointerleave", stop);
    link.addEventListener("focus", play);
    link.addEventListener("blur", stop);
  });
})();

/* The finished cut (#demo): it loops on its own, so it can be paused with a
 * click or Space/Enter, and it does not autoplay for reduced motion. */
(() => {
  const video = document.querySelector(".cut-video");
  if (!video) return;
  video.tabIndex = 0;
  video.setAttribute("role", "button");
  const label = video.getAttribute("aria-label") || "";
  const sync = () => video.setAttribute("aria-label", `${label} ${video.paused ? "Paused: press to play." : "Playing: press to pause."}`);
  const toggle = () => {
    if (video.paused) void video.play();
    else video.pause();
  };
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    video.removeAttribute("autoplay");
    video.pause();
  }
  video.addEventListener("click", toggle);
  video.addEventListener("keydown", (e) => {
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      toggle();
    }
  });
  video.addEventListener("play", sync);
  video.addEventListener("pause", sync);
  sync();
})();
