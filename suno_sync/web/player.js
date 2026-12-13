/* Shared song player: SunoPlayer.mount(rootEl, {song, audio_url, cover_url, download_url, share_url})
 * song = info json (see app/songinfo.py): title, artist, created_at, tags, duration, lyrics, timing, lines
 */
(function () {
  "use strict";

  const ICON = {
    play: '<svg viewBox="0 0 24 24"><path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14z"/></svg>',
    pause: '<svg viewBox="0 0 24 24"><path d="M7 4h3.5v16H7zM13.5 4H17v16h-3.5z"/></svg>',
    share: '<svg viewBox="0 0 24 24"><path d="M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11A2.99 2.99 0 1 0 15 5c0 .24.04.47.09.7L8.04 9.81a3 3 0 1 0 0 4.38l7.12 4.16c-.05.21-.08.43-.08.65a2.92 2.92 0 1 0 2.92-2.92z"/></svg>',
    download: '<svg viewBox="0 0 24 24"><path d="M5 20h14v-2H5v2zm7-18-1.4 1.4L15.2 8H13v8h-2V8H8.8l4.6-4.6zM11 4v11.17l-3.59-3.58L6 13l6 6 6-6-1.41-1.41L13 15.17V4z"/></svg>',
  };

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = (t) => {
    if (!isFinite(t) || t < 0) t = 0;
    const m = Math.floor(t / 60), s = Math.floor(t % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
  };
  const fmtDate = (iso) => {
    if (!iso) return "";
    const d = new Date(iso.length === 19 ? iso + "Z" : iso);
    if (isNaN(d)) return iso.slice(0, 10);
    return d.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
  };
  const isRTL = (s) => /[֐-׿؀-ۿ]/.test(s);
  const SECTION = /^\s*[\[(].*[\])]\s*$/;

  /* Keep the cover's hue but force a lightness/saturation that reads well on the dark page. */
  function readableAccent([r, g, b]) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    let h = 0;
    if (d) h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h = Math.round(h * 60 + 360) % 360;
    const l = (max + min) / 2, s = d ? d / (1 - Math.abs(2 * l - 1)) : 0;
    return `hsl(${h} ${Math.round(Math.max(s, 0.6) * 100)}% ${Math.round(Math.min(Math.max(l, 0.55), 0.65) * 100)}%)`;
  }

  /* Lines from plain lyrics, with estimated timing (used when Suno gave no alignment). */
  function estimateLines(lyrics, duration) {
    const raw = String(lyrics || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const lines = raw.map((text) => ({ text, section: SECTION.test(text), t: null }));
    const sung = lines.filter((l) => !l.section);
    if (!sung.length || !duration) return lines;
    const start = Math.min(Math.max(duration * 0.06, 4), 20);
    const end = duration * 0.93;
    const weights = sung.map((l) => l.text.length + 12);
    const total = weights.reduce((a, b) => a + b, 0);
    let acc = start;
    sung.forEach((l, i) => { l.t = acc; acc += ((end - start) * weights[i]) / total; l.e = acc; });
    // section headers take the time of the next sung line
    for (let i = lines.length - 1, next = null; i >= 0; i--) {
      if (lines[i].section) lines[i].t = next; else next = lines[i].t;
    }
    return lines;
  }

  const PLACEHOLDER = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3b2a5c"/><stop offset="1" stop-color="#c2410c"/></linearGradient></defs><rect width="400" height="400" fill="url(#g)"/><text x="200" y="235" font-size="120" text-anchor="middle" fill="rgba(255,255,255,.55)" font-family="sans-serif">\u266B</text></svg>');

  function mount(root, opts) {
    opts = Object.assign({}, opts, { cover_url: opts.cover_url || PLACEHOLDER });
    const song = opts.song || {};
    const aligned = song.timing === "aligned" && Array.isArray(song.lines) && song.lines.length;
    const hasLyrics = aligned || (song.lyrics && song.lyrics.trim());
    const tags = String(song.tags || "").split(",").map((t) => t.trim()).filter(Boolean).slice(0, 8);
    const created = fmtDate(song.created_at);
    const title = song.title || "Untitled";

    document.title = `${title}${song.artist ? " · " + song.artist : ""}`;
    document.body.insertAdjacentHTML("afterbegin", `<div class="sp-backdrop" style="background-image:url('${esc(opts.cover_url)}')"></div>`);

    root.innerHTML = `
      <div class="sp">
        <aside class="sp-side">
          <img class="sp-cover" src="${esc(opts.cover_url)}" alt="Cover art for ${esc(title)}" crossorigin="anonymous">
          <h1 class="sp-title" dir="auto">${esc(title)}</h1>
          ${song.artist ? `<div class="sp-artist" dir="auto">${esc(song.artist)}</div>` : ""}
          <div class="sp-meta">${created ? `Created ${esc(created)}` : ""}${song.duration ? ` · ${fmt(song.duration)}` : ""}</div>
          ${tags.length ? `<div class="sp-tags">${tags.map((t) => `<span class="sp-tag" dir="auto">${esc(t)}</span>`).join("")}</div>` : ""}
          <div class="sp-controls">
            <div class="sp-row">
              <button class="sp-play" type="button" aria-label="Play">${ICON.play}</button>
              <span class="sp-time sp-cur">0:00</span>
              <div class="sp-seek"><input class="sp-range" type="range" min="0" max="1000" value="0" step="1" aria-label="Seek"></div>
              <span class="sp-time sp-dur">${fmt(song.duration)}</span>
            </div>
          </div>
          <div class="sp-actions">
            <button class="sp-btn sp-share" type="button">${ICON.share}Share</button>
            ${opts.download_url ? `<a class="sp-btn" href="${esc(opts.download_url)}" download>${ICON.download}Download</a>` : ""}
          </div>
          <div class="sp-foot">Made with Suno AI</div>
        </aside>
        <section class="sp-lyrics-wrap">
          <div class="sp-lyrics-head"><span>Lyrics</span>${hasLyrics && !aligned ? "<small>timing is approximate</small>" : ""}</div>
          <div class="sp-lyrics${hasLyrics ? "" : " plain"}" tabindex="-1"></div>
        </section>
      </div>
      <div class="sp-toast" role="status"></div>
      <audio class="sp-audio" preload="metadata" src="${esc(opts.audio_url)}"></audio>`;

    const $ = (sel) => root.querySelector(sel);
    const audio = $(".sp-audio"), playBtn = $(".sp-play"), range = $(".sp-range");
    const curEl = $(".sp-cur"), durEl = $(".sp-dur"), lyricsEl = $(".sp-lyrics"), toast = $(".sp-toast");

    /* ----- lyrics ----- */
    let lines = [];
    function renderLyrics() {
      if (!hasLyrics) { lyricsEl.innerHTML = '<p class="sp-empty">Instrumental — no lyrics.</p>'; return; }
      lines = aligned ? song.lines : estimateLines(song.lyrics, audio.duration || song.duration);
      lyricsEl.innerHTML = lines.map((l, i) => {
        const dir = isRTL(l.text) ? "rtl" : "ltr";
        if (l.section) return `<div class="sp-line section" dir="${dir}">${esc(l.text.replace(/^[\[(]|[\])]$/g, ""))}</div>`;
        const body = aligned && l.words && l.words.length
          ? l.words.map((w, j) => `<span class="sp-w" data-w="${j}">${esc(w.w)}</span>`).join("")
          : esc(l.text);
        return `<div class="sp-line" data-i="${i}" dir="${dir}">${body}</div>`;
      }).join("");
      lyricsEl.querySelectorAll(".sp-line[data-i]").forEach((el) => {
        el.addEventListener("click", () => {
          const l = lines[+el.dataset.i];
          if (l && l.t != null) { audio.currentTime = Math.max(0, l.t - 0.15); if (audio.paused) audio.play(); }
        });
      });
      active = -1;
    }

    let active = -1, userScrollUntil = 0;
    const pauseAutoScroll = () => { userScrollUntil = Date.now() + 4000; };
    ["wheel", "touchmove"].forEach((ev) => { lyricsEl.addEventListener(ev, pauseAutoScroll, { passive: true }); window.addEventListener(ev, pauseAutoScroll, { passive: true }); });

    function syncLyrics(t) {
      if (!lines.length) return;
      let idx = -1;
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        if (l.section || l.t == null) continue;
        if (l.t <= t + 0.05) idx = i; else break;
      }
      const els = lyricsEl.querySelectorAll(".sp-line[data-i]");
      if (idx !== active) {
        els.forEach((el) => {
          const i = +el.dataset.i;
          el.classList.toggle("active", i === idx);
          el.classList.toggle("past", i < idx);
        });
        active = idx;
        const el = idx >= 0 ? lyricsEl.querySelector(`.sp-line[data-i="${idx}"]`) : null;
        if (el && Date.now() > userScrollUntil && !audio.paused) el.scrollIntoView({ block: "center", behavior: "smooth" });
      }
      if (aligned && idx >= 0) {
        const l = lines[idx], el = lyricsEl.querySelector(`.sp-line[data-i="${idx}"]`);
        if (el && l.words) el.querySelectorAll(".sp-w").forEach((w) => w.classList.toggle("sung", l.words[+w.dataset.w].t <= t));
      }
    }

    /* ----- player ----- */
    let seeking = false;
    function paint() {
      const d = audio.duration || song.duration || 0, t = audio.currentTime;
      if (!seeking) {
        range.value = d ? Math.round((t / d) * 1000) : 0;
        range.style.setProperty("--p", (range.value / 10) + "%");
        curEl.textContent = fmt(t);
      }
      syncLyrics(t);
    }
    let raf = 0;
    const loop = () => { paint(); raf = requestAnimationFrame(loop); };

    playBtn.addEventListener("click", () => (audio.paused ? audio.play() : audio.pause()));
    audio.addEventListener("play", () => { playBtn.innerHTML = ICON.pause; playBtn.setAttribute("aria-label", "Pause"); cancelAnimationFrame(raf); loop(); });
    audio.addEventListener("pause", () => { playBtn.innerHTML = ICON.play; playBtn.setAttribute("aria-label", "Play"); cancelAnimationFrame(raf); paint(); });
    audio.addEventListener("ended", () => { audio.currentTime = 0; paint(); });
    audio.addEventListener("loadedmetadata", () => {
      durEl.textContent = fmt(audio.duration);
      if (!aligned && hasLyrics && !song.duration) renderLyrics();
    });
    audio.addEventListener("error", () => showToast("Couldn't load the audio"));
    range.addEventListener("input", () => {
      seeking = true;
      const d = audio.duration || song.duration || 0;
      range.style.setProperty("--p", (range.value / 10) + "%");
      curEl.textContent = fmt((range.value / 1000) * d);
    });
    range.addEventListener("change", () => {
      const d = audio.duration || song.duration || 0;
      audio.currentTime = (range.value / 1000) * d;
      seeking = false;
      userScrollUntil = 0;
      paint();
    });
    document.addEventListener("keydown", (e) => {
      if (e.target.closest("input, textarea, button, a")) return;
      if (e.code === "Space") { e.preventDefault(); audio.paused ? audio.play() : audio.pause(); }
      if (e.code === "ArrowRight") audio.currentTime += 5;
      if (e.code === "ArrowLeft") audio.currentTime -= 5;
    });

    /* ----- share ----- */
    function showToast(msg) {
      toast.textContent = msg; toast.classList.add("show");
      clearTimeout(showToast.t); showToast.t = setTimeout(() => toast.classList.remove("show"), 2200);
    }
    $(".sp-share").addEventListener("click", async () => {
      const url = opts.share_url || location.href;
      if (navigator.share) {
        try { await navigator.share({ title, text: `${title}${song.artist ? " by " + song.artist : ""}`, url }); return; } catch (e) { if (e.name === "AbortError") return; }
      }
      try { await navigator.clipboard.writeText(url); showToast("Link copied"); } catch { showToast("Copy this page's address to share it"); }
    });

    /* ----- accent colour from cover ----- */
    const img = $(".sp-cover");
    img.addEventListener("load", () => {
      try {
        const c = document.createElement("canvas"); c.width = c.height = 24;
        const x = c.getContext("2d"); x.drawImage(img, 0, 0, 24, 24);
        const px = x.getImageData(0, 0, 24, 24).data;
        let best = null, bestScore = -1;
        for (let i = 0; i < px.length; i += 4) {
          const [r, g, b] = [px[i], px[i + 1], px[i + 2]];
          const max = Math.max(r, g, b), min = Math.min(r, g, b);
          const sat = max ? (max - min) / max : 0, lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
          const score = sat * (1 - Math.abs(lum - 0.55));
          if (score > bestScore) { bestScore = score; best = [r, g, b]; }
        }
        if (best && bestScore > 0.15) document.documentElement.style.setProperty("--accent", readableAccent(best));
      } catch (_) { /* cross-origin cover without CORS: keep default accent */ }
    });
    img.addEventListener("error", () => { img.removeAttribute("crossorigin"); img.src = opts.cover_url; }, { once: true });

    /* ----- lock-screen / notification controls ----- */
    if ("mediaSession" in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title, artist: song.artist || "", album: song.album || "",
        artwork: [{ src: new URL(opts.cover_url, location.href).href, sizes: "512x512", type: "image/jpeg" }],
      });
      navigator.mediaSession.setActionHandler("play", () => audio.play());
      navigator.mediaSession.setActionHandler("pause", () => audio.pause());
      navigator.mediaSession.setActionHandler("seekto", (d) => { audio.currentTime = d.seekTime; });
    }

    renderLyrics();
    paint();
  }

  function message(root, heading, text) {
    root.innerHTML = `<div class="sp-message"><h1>${esc(heading)}</h1><p>${esc(text)}</p></div>`;
  }

  window.SunoPlayer = { mount, message, estimateLines };
})();
