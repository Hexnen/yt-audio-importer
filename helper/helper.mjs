// YouTube Audio Helper - single exe (Node SEA). Keeps a small local server for the Foundry module.
// Downloads yt-dlp/ffmpeg into %LOCALAPPDATA%\yt-audio-helper on first use. Close the window to stop it.
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, basename, extname, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { resolveYouTube, resolvePlaylist, parseSpotify } from "./yt-url.mjs";
import { createYtdlp, download, PIN } from "./ytdlp.mjs";

const VERSION = typeof __VERSION__ !== "undefined" ? __VERSION__ : "dev";
const PORT = Number(process.env.YTA_PORT ?? 30077);
const DIR = process.env.YTA_HOME ?? join(process.env.LOCALAPPDATA ?? tmpdir(), "yt-audio-helper");
const BIN = join(DIR, "bin");
const FFMPEG_URL = "https://github.com/yt-dlp/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-win64-gpl.zip";

mkdirSync(BIN, { recursive: true });
const log = m => console.log(`[${new Date().toLocaleTimeString()}] ${m}`);
process.on("unhandledRejection", e => log("unhandled: " + (e?.message ?? e)));
process.on("uncaughtException", e => log("uncaught: " + (e?.message ?? e)));

// ---------- dependencies ----------
// yt-dlp: pinned version + sha256, GM "Update yt-dlp" button, never `-U` (decision D7 = C, see ytdlp.mjs).
// ffmpeg: still the rolling "latest" build, downloaded once (unchanged; pin plan in dev notes / D7 report).
// B9: every download goes to "<dest>.part" first and is checked before it replaces anything (download() in ytdlp.mjs).
/** YTA_GH_API / YTA_GH_DL: test mocks only. Must be loopback; anything else stops the helper (never a silent fall-back to GitHub). */
const mockBase = name => {
  const v = process.env[name];
  if (!v) return undefined;
  if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/\S*)?$/i.test(v)) throw new Error(`${name} must be a loopback http:// URL (test mocks only)`);
  return v.replace(/\/+$/, "");
};
const ytdlp = createYtdlp({ home: DIR, bin: BIN, api: mockBase("YTA_GH_API"), dl: mockBase("YTA_GH_DL"), log });
const YTDLP = ytdlp.exe;
let ytdlpInfo = null;   // { version, sha256, source, verified } of the yt-dlp in use
const has = exe => spawnSync("where", [exe], { windowsHide: true }).status === 0;
let ffmpegDir = null;

async function ensureDeps() {
  ytdlpInfo = await ytdlp.ensure();
  log(`yt-dlp ${ytdlpInfo.version} (${ytdlpInfo.source}${ytdlpInfo.verified ? ", verified" : ", NOT verified"}; pinned ${PIN.version})`);
  if (existsSync(join(BIN, "ffmpeg.exe"))) ffmpegDir = BIN;
  else if (has("ffmpeg") && has("ffprobe")) ffmpegDir = null;
  else {
    const zip = join(DIR, "ffmpeg.zip"), tmp = join(DIR, "ffmpeg-x");
    await download(FFMPEG_URL, zip, { log });
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    if (spawnSync(join(process.env.SystemRoot ?? "C:/Windows", "System32", "tar.exe"), ["-xf", zip, "-C", tmp], { windowsHide: true }).status !== 0) throw new Error("Could not unpack ffmpeg");
    const root = readdirSync(tmp)[0];
    for (const f of ["ffmpeg.exe", "ffprobe.exe"]) renameSync(join(tmp, root, "bin", f), join(BIN, f));
    rmSync(tmp, { recursive: true, force: true });
    rmSync(zip, { force: true });
    ffmpegDir = BIN;
  }
  log("ready");
}
let deps = null;
let updating = null;   // a running "Update yt-dlp": new jobs wait for it
const ready = async () => {
  while (updating) await updating.catch(() => {});
  return (deps ??= ensureDeps().catch(e => { deps = null; throw e; }));
};

/** "Update yt-dlp" (GM button): refused while jobs run, so no import loses its exe mid-way. */
async function updateYtdlp() {
  if (updating) throw Object.assign(new Error("An update of yt-dlp is already running"), { status: 409 });
  if ([...jobs.values()].some(j => j.last.stage !== "done" && j.last.stage !== "error")) {
    throw Object.assign(new Error("Imports are running - update yt-dlp when they are done"), { status: 409 });
  }
  updating = (async () => {
    await deps?.catch(() => {});   // let the start-up check finish first
    log("updating yt-dlp to the latest release (GM button)");
    return ytdlp.update();
  })();
  try {
    const r = await updating;
    if (r.updated || !ytdlpInfo?.verified) ytdlpInfo = { version: r.version, sha256: r.sha256, source: r.updated ? "update" : (ytdlp.readState()?.source ?? "update"), verified: true };
    log(r.updated ? `yt-dlp updated ${r.previous ?? "?"} -> ${r.version}` : `yt-dlp ${r.version} is already the latest`);
    return r;
  } catch (e) {
    log("yt-dlp update failed, the previous yt-dlp stays: " + e.message);
    throw Object.assign(e, { status: 502 });
  } finally { updating = null; }
}
ready().catch(e => log("setup failed: " + e.message));

// ---------- Spotify (metadata only; the audio always comes from a matching YouTube video) ----------
const SPOTIFY_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

async function spotifyEntity(type, id) {
  const r = await fetch(`https://open.spotify.com/embed/${type}/${id}`, { headers: { "User-Agent": SPOTIFY_UA }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Spotify answered ${r.status} (private or removed ${type}?)`);
  const m = (await r.text()).match(/<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/s);
  let e = null;
  try { e = JSON.parse(m[1]).props.pageProps.state.data.entity; } catch { /* handled below */ }
  if (!e) throw new Error("Could not read this Spotify link (the Spotify page format may have changed)");
  return e;
}

async function spotifyCover(type, id) {
  try {
    const r = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/${type}/${id}`)}`, { signal: AbortSignal.timeout(10000) });
    return (await r.json()).thumbnail_url ?? null;
  } catch { return null; }
}

/** yt-dlp flat JSON for a search/playlist query. */
const ytJson = query => new Promise((resolve, reject) => {
  const p = spawn(YTDLP, ["--flat-playlist", "--dump-single-json", "--no-warnings", "--", query], { windowsHide: true });
  let o = "", e = "";
  p.stdout.on("data", d => (o += d));
  p.stderr.on("data", d => (e += d));
  p.on("error", reject);
  p.on("close", c => { try { c === 0 ? resolve(JSON.parse(o)) : reject(new Error(lastError(e) ?? `yt-dlp exit ${c}`)); } catch (x) { reject(x); } });
});

const BAD_VERSION = /\b(live|cover|karaoke|instrumental|remix|slowed|sped up|reverb|8d|nightcore|reaction|tutorial)\b/;

/** Best YouTube video for a Spotify track: duration must match first, then title/channel/version hints. */
async function matchYouTube({ title, artists, durationMs }) {
  const j = await ytJson(`ytsearch10:${artists.join(" ")} ${title}`);
  const wanted = title.toLowerCase();
  const core = wanted.split(/ [-(\[]/)[0].trim();
  let best = null;
  for (const e of j.entries ?? []) {
    if (!e?.id || !/^[\w-]{11}$/.test(e.id)) continue;
    let score = 0;
    const secs = Number(e.duration);
    if (durationMs && secs) { const d = Math.abs(secs * 1000 - durationMs) / 1000; score += d <= 4 ? d : 40 + d; } else score += 25;
    const yt = (e.title ?? "").toLowerCase();
    if (core.length >= 3 && !yt.includes(core)) score += 50;
    const bad = yt.match(BAD_VERSION);
    if (bad && !wanted.includes(bad[0])) score += 30;
    const ch = (e.channel ?? e.uploader ?? "").toLowerCase();
    if (/- topic$/.test(ch) || artists.some(a => a && ch.includes(a.toLowerCase()))) score -= 3;
    if (!best || score < best.score) best = { id: e.id, score };
  }
  if (!best) throw new Error("No matching video found on YouTube");
  return { ...best, approx: best.score >= 40 };
}

async function resolveSpotifyTrack(sp) {
  const [e, cover] = await Promise.all([spotifyEntity("track", sp.id), spotifyCover("track", sp.id)]);
  const title = e.title ?? e.name;
  if (!title) throw new Error("Could not read the track name from Spotify");
  const artists = (e.artists ?? []).map(a => a.name).filter(Boolean);
  const m = await matchYouTube({ title, artists: artists.length ? artists : [""], durationMs: e.duration });
  log(`spotify ${sp.id}: "${artists.join(", ")} - ${title}" -> youtube ${m.id} (score ${m.score.toFixed(1)})`);
  return {
    target: new URL(`https://www.youtube.com/watch?v=${m.id}`),
    info: { label: artists.length ? `${artists.join(", ")} - ${title}` : title, title, artists, cover, url: `https://open.spotify.com/track/${sp.id}`, approx: m.approx }
  };
}

/** Album / playlist -> the same shape as the YouTube /playlist endpoint (entries carry their own url). */
async function spotifyList(sp) {
  const e = await spotifyEntity(sp.type, sp.id);
  const entries = (e.trackList ?? []).map(x => {
    const id = String(x.uri ?? "").split(":")[2];
    return id && /^[A-Za-z0-9]{22}$/.test(id)
      ? { id, title: `${x.subtitle ? `${x.subtitle} - ` : ""}${x.title}`, url: `https://open.spotify.com/track/${id}` } : null;
  }).filter(Boolean);
  return { title: e.name || e.title || "Spotify", channel: null, entries, truncated: false, spotify: true };
}

// ---------- server ----------
const FORMATS = { mp3: "mp3", ogg: "vorbis", m4a: "m4a", opus: "opus" };
const MIME = { mp3: "audio/mpeg", ogg: "audio/ogg", m4a: "audio/mp4", opus: "audio/ogg" };
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Private-Network": "true",
  "Access-Control-Expose-Headers": "X-Filename"
};
const jobs = new Map();

function emit(job, ev) {
  job.last = ev;
  for (const r of job.clients) r.write(`data: ${JSON.stringify(ev)}\n\n`);
  if (ev.stage === "done" || ev.stage === "error") {
    for (const r of job.clients) r.end();
    clearTimeout(job.timer);
    job.timer = setTimeout(() => cleanup(job), 15 * 60 * 1000);   // keep the result 15 min after it is ready
    job.timer.unref();
    if (ev.stage === "error" && job.dir) {   // nothing to fetch: drop partial downloads now, keep only the message for late SSE clients
      rm(job.dir, { recursive: true, force: true }).catch(() => {});
      job.dir = null;
    }
  }
}

function startJob(target, fmt, spotify = null) {
  const job = { id: randomUUID(), clients: new Set(), last: { stage: "starting", percent: 0 }, dir: null, file: null, fmt };
  jobs.set(job.id, job);
  (async () => {
    try {
      emit(job, { stage: "setup" });
      await ready();
      if (!jobs.has(job.id)) return;
      if (spotify) {                       // Spotify track: find the matching YouTube video first
        emit(job, { stage: "resolve" });
        const r = await resolveSpotifyTrack(spotify);
        job.spotify = r.info;
        target = r.target;
      }
      job.dir = await mkdtemp(join(tmpdir(), "yta-"));
      const esc = p => p.replace(/%/g, "%%");   // yt-dlp treats the path as an output template
      const args = ["--no-playlist", "--playlist-items", "1", "--newline", "-x", "--audio-format", FORMATS[fmt], "--audio-quality", fmt === "ogg" ? "5" : "0",
        "--print-to-file", "%(.{title,channel,uploader,channel_url,uploader_url,thumbnail,webpage_url,id})j", esc(join(job.dir, "meta.json")),
        ...(ffmpegDir ? ["--ffmpeg-location", ffmpegDir] : []),
        "-o", `${esc(job.dir)}${sep}%(title).120B.%(ext)s`, "--", target.href];
      log(`job ${target.href} -> ${fmt}`);
      const p = spawn(YTDLP, args, { windowsHide: true });
      job.proc = p;
      let title = "", err = "", buf = "";
      const onLine = line => {
        let m;
        if ((m = line.match(/\[download\] Destination: (.+)$/))) title = basename(m[1], extname(m[1]));
        else if ((m = line.match(/\[download\]\s+([\d.]+)%/))) emit(job, { stage: "download", percent: Number(m[1]), title });
        else if (/^\[(ExtractAudio|VideoConvertor|Fixup)/.test(line)) emit(job, { stage: "convert", percent: null, title });
      };
      p.stdout.on("data", d => { buf += d; const l = buf.split(/\r?\n/); buf = l.pop(); l.forEach(onLine); });
      p.stderr.on("data", d => (err += d));
      const code = await new Promise((res, rej) => { p.on("error", rej); p.on("close", res); });
      if (code !== 0) throw new Error(lastError(err) ?? `yt-dlp exit ${code}`);
      const file = (await readdir(job.dir)).find(f => f !== "meta.json");
      if (!file) throw new Error("No output file");
      job.file = file;
      let meta = {};
      try { meta = JSON.parse(await readFile(join(job.dir, "meta.json"), "utf8")); } catch { /* optional */ }
      job.metaId = meta.id;
      const yt = {
        title: meta.title, channel: meta.channel ?? meta.uploader, channelUrl: meta.channel_url ?? meta.uploader_url,
        thumbnail: meta.thumbnail ?? (meta.id ? `https://i.ytimg.com/vi/${meta.id}/hqdefault.jpg` : null), url: meta.webpage_url
      };
      const sp = job.spotify;
      emit(job, { stage: "done", percent: 100, title: sp?.label ?? title, meta: sp
        ? { title: sp.label, channel: sp.artists.join(", ") || null, channelUrl: null, thumbnail: sp.cover ?? yt.thumbnail, url: sp.url, matchedUrl: yt.url, approx: sp.approx }
        : yt });
    } catch (e) {
      log("job failed: " + e.message);
      emit(job, { stage: "error", message: String(e.message ?? e) });
    }
  })();
  job.timer = setTimeout(() => cleanup(job), 3 * 3600 * 1000);   // safety net for stuck jobs
  job.timer.unref();
  return job;
}

/** The ERROR line from yt-dlp stderr (warnings are noise), else the last non-empty line. */
const lastError = err => {
  const lines = err.split("\n").map(l => l.trim()).filter(Boolean);
  return lines.filter(l => /^ERROR/i.test(l)).pop() ?? lines.pop();
};

function cleanup(job) {
  jobs.delete(job.id);
  clearTimeout(job.timer);
  try { job.proc?.kill(); } catch { /* already gone */ }
  if (job.dir) rm(job.dir, { recursive: true, force: true }).catch(() => {});
}

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const handle = async (req, res) => {
  if (!LOCAL_HOST.test(req.headers.host ?? "")) { res.writeHead(403); return res.end("Forbidden host"); }   // blocks DNS rebinding
  if (req.method === "OPTIONS") {
    res.writeHead(204, { ...cors, "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET,POST" });
    return res.end();
  }
  let u;
  try { u = new URL(String(req.url).replace(/^\/{2,}/, "/"), "http://x"); } catch { res.writeHead(400, cors); return res.end("Bad request"); }
  const parts = u.pathname.split("/").filter(Boolean);

  if (u.pathname === "/" || u.pathname === "/health") {
    res.writeHead(200, { ...cors, "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true, name: "yt-audio-helper", version: VERSION }));
  }

  if (u.pathname === "/ytdlp" && req.method === "GET") {
    res.writeHead(200, { ...cors, "Content-Type": "application/json" });
    const st = ytdlp.readState();
    return res.end(JSON.stringify({ version: ytdlpInfo?.version ?? st?.version ?? null, source: ytdlpInfo?.source ?? st?.source ?? null,
      verified: ytdlpInfo?.verified ?? false, pinned: PIN.version, updating: !!updating }));
  }

  if (u.pathname === "/ytdlp/update" && req.method === "POST") {
    try {
      const r = await updateYtdlp();
      res.writeHead(200, { ...cors, "Content-Type": "application/json" });
      return res.end(JSON.stringify(r));
    } catch (e) {
      res.writeHead(e.status ?? 500, { ...cors, "Content-Type": "text/plain; charset=utf-8" });
      return res.end(String(e.message ?? e));
    }
  }

  if (u.pathname === "/playlist") {
    try {
      const sp = parseSpotify(u.searchParams.get("url"));
      if (sp) {
        if (sp.type === "track") throw new Error("This is a single Spotify track - use Import sound");
        res.writeHead(200, { ...cors, "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify(await spotifyList(sp)));
      }
      const target = resolvePlaylist(u.searchParams.get("url"));
      await ready();
      const out = await new Promise((resolve, reject) => {
        const p = spawn(YTDLP, ["--flat-playlist", "--dump-single-json", "--no-warnings", "--playlist-end", "300", "--", target.href], { windowsHide: true });
        let o = "", e = "";
        p.stdout.on("data", d => (o += d));
        p.stderr.on("data", d => (e += d));
        p.on("error", reject);
        p.on("close", c => (c === 0 ? resolve(o) : reject(new Error(e.split("\n").filter(Boolean).pop() ?? `yt-dlp exit ${c}`))));
      });
      const j = JSON.parse(out);
      const entries = (j.entries ?? []).filter(x => x?.id && /^[\w-]{11}$/.test(x.id)).map(x => ({ id: x.id, title: x.title ?? x.id }));
      res.writeHead(200, { ...cors, "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ title: j.title || "YouTube playlist", channel: j.channel ?? j.uploader ?? null, entries, truncated: Number(j.playlist_count) > 300 }));
    } catch (e) {
      res.writeHead(400, { ...cors, "Content-Type": "text/plain; charset=utf-8" });
      return res.end(String(e.message));
    }
  }

  if (req.method === "POST" && u.pathname === "/jobs") {
    try {
      const rawUrl = u.searchParams.get("url");
      const sp = parseSpotify(rawUrl);
      if (sp && sp.type !== "track") throw new Error("Spotify albums and playlists: use Import playlist");
      const target = sp ? null : resolveYouTube(rawUrl);
      const fmt = u.searchParams.get("format") ?? "opus";
      if (!FORMATS[fmt]) throw new Error("Bad format");
      const live = [...jobs.values()].filter(j => j.last.stage !== "error");   // failed jobs hold no file: they must not fill the cap (a playlist with 25+ unavailable videos)
      const running = live.filter(j => j.last.stage !== "done").length;
      if (running >= 3 || live.length >= 25) { res.writeHead(429, { ...cors, "Content-Type": "text/plain; charset=utf-8" }); return res.end("Helper is busy - try again in a moment"); }
      const job = startJob(target, fmt, sp);
      res.writeHead(200, { ...cors, "Content-Type": "application/json" });
      return res.end(JSON.stringify({ id: job.id }));
    } catch (e) {
      res.writeHead(400, { ...cors, "Content-Type": "text/plain; charset=utf-8" });
      return res.end(String(e.message));
    }
  }

  const job = parts[0] === "jobs" ? jobs.get(parts[1]) : null;
  if (!job) { res.writeHead(404, cors); return res.end("Unknown job"); }

  if (parts[2] === "events") {
    res.writeHead(200, { ...cors, "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    res.write(`data: ${JSON.stringify(job.last)}\n\n`);
    if (job.last.stage === "done" || job.last.stage === "error") return res.end();
    job.clients.add(res);
    req.on("close", () => job.clients.delete(res));
    return;
  }

  if (parts[2] === "file" && job.file) {
    const data = await readFile(join(job.dir, job.file));
    let safe = (job.spotify ? `${job.spotify.label.slice(0, 120)}${extname(job.file)}` : job.file).replace(/[^\p{L}\p{N}._ \-()\[\]',!&]+/gu, "_");
    if (!/[\p{L}\p{N}]/u.test(safe.replace(/\.[^.]*$/, ""))) safe = `${job.metaId ?? "audio"}${extname(job.file)}`;   // emoji-only titles
    res.once("finish", () => cleanup(job));
    res.writeHead(200, { ...cors, "Content-Type": MIME[job.fmt], "Content-Length": data.length, "X-Filename": encodeURIComponent(safe) });
    res.end(data);
    return;
  }
  res.writeHead(409, cors);
  res.end("Not ready");
};

const server = http.createServer((req, res) => {
  handle(req, res).catch(e => {
    log("request failed: " + (e?.message ?? e));
    try { if (!res.headersSent) res.writeHead(500, cors); res.end("Internal error"); } catch { /* socket gone */ }
  });
});

server.on("error", e => {
  log(e.code === "EADDRINUSE" ? "Helper is already running on this port." : "server: " + e.message);
  setTimeout(() => process.exit(e.code === "EADDRINUSE" ? 0 : 1), 3000);
});
server.listen(PORT, "127.0.0.1", () => log(`YouTube Audio Helper ${VERSION} running on http://localhost:${PORT} - keep this window open, close it to stop.`));
