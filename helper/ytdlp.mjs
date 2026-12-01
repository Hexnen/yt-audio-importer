// yt-dlp install / pin / update for the helper (owner decision D7 = C, 2026-12-01).
//   * Pinned by default: first run installs exactly PIN (version + sha256 below), verified before it replaces anything.
//   * "Update yt-dlp" (GM button in the module) -> update(): latest GitHub release, exe checked against that release's
//     SHA2-256SUMS, atomic swap, run check, accepted version + hash remembered in <home>/yt-dlp.json for later starts.
//   * No self-update: the helper never runs `yt-dlp -U`.
// Every failure leaves the previous working exe in place. B9 (audit 2026-12-01) stays: download to "*.part.exe", size check,
// run check, then rename.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

/**
 * The pinned yt-dlp. `sha256` / `bytes` MUST be the official `yt-dlp.exe` asset of release `version`
 * (the "yt-dlp.exe" line of https://github.com/yt-dlp/yt-dlp/releases/download/<version>/SHA2-256SUMS).
 * PLACEHOLDER (2026-12-01): sha256/bytes are null because the official asset could not be proven without a download.
 * While they are null, the pinned install is checked against the SHA2-256SUMS of that same pinned release instead.
 * Candidate from this PC (NOT proven official): 2026.08.19, 17840399 bytes,
 * sha256 66674953fe251b89f4d08c5f0e35e0728679bd67ab3d7d05c0562af101dd3e7a - fill in only after comparing with the release SUMS.
 */
export const PIN = Object.freeze({ version: "2026.08.19", sha256: null, bytes: null });

export const ASSET = "yt-dlp.exe";
const HEX64 = /^[0-9a-f]{64}$/;
const VERSION_RE = /^[0-9][0-9A-Za-z._-]{0,40}$/;   // yt-dlp tags: 2026.08.19, 2026.08.19.1 (also keeps a tag safe in a URL path)

export const sha256File = path => new Promise((resolve, reject) => {
  const h = createHash("sha256");
  createReadStream(path).on("error", reject).on("data", d => h.update(d)).on("end", () => resolve(h.digest("hex")));
});

/** Write JSON to dest through "<dest>.tmp" + rename (a crash never leaves half a file). */
export function writeJsonAtomic(dest, data) {
  const tmp = `${dest}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2));
  renameSync(tmp, dest);
}

/** Run an exe -> { code, out } (code null when it could not start or timed out). */
export const runExe = (exe, args, timeout = 60000) => new Promise(resolve => {
  let p;
  try { p = spawn(exe, args, { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }); } catch { return resolve({ code: null, out: "" }); }
  let out = "";
  const timer = setTimeout(() => p.kill(), timeout);
  p.stdout.on("data", d => { if (out.length < 4096) out += d; });
  p.on("error", () => { clearTimeout(timer); resolve({ code: null, out }); });
  p.on("close", code => { clearTimeout(timer); resolve({ code, out: out.trim() }); });
});

/** Compare yt-dlp versions ("2026.08.19" < "2026.08.19.1" < "2026.10.02"). */
export function cmpVersion(a, b) {
  const x = String(a).split(".").map(n => parseInt(n, 10) || 0), y = String(b).split(".").map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
}

/** "yt-dlp.exe" -> "yt-dlp.part.exe" (an exe keeps its extension so the run check can start it). */
const partOf = dest => (/\.exe$/i.test(dest) ? dest.replace(/\.exe$/i, ".part.exe") : `${dest}.part`);

/**
 * Download url -> dest. Written to the .part file first; checks (in this order): HTTP ok, byte count against
 * Content-Length and `expect.bytes`, sha256 against `expect.sha256`, then `check(part)`; only then dest is replaced.
 * `swap` replaces dest (default: remove + rename). On any failure the .part file is removed and dest is untouched.
 */
export async function download(url, dest, { expect = {}, check = null, swap = null, log = () => {}, fetchImpl = fetch, timeout = 600000 } = {}) {
  log(`downloading ${url}`);
  const part = partOf(dest);
  rmSync(part, { force: true });
  try {
    const r = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(timeout) });
    if (!r.ok || !r.body) throw new Error(`Download failed (${r.status}): ${url}`);
    const h = createHash("sha256");
    await pipeline(Readable.fromWeb(r.body), new Transform({ transform(c, _e, cb) { h.update(c); cb(null, c); } }), createWriteStream(part));
    const sha = h.digest("hex");
    const want = r.headers.get("content-encoding") ? 0 : Number(r.headers.get("content-length")) || 0, got = statSync(part).size;
    if (!got || (want && got !== want)) throw new Error(`Download incomplete (${got} of ${want || "?"} bytes): ${url}`);
    if (expect.bytes && got !== expect.bytes) throw new Error(`Download has the wrong size (${got}, expected ${expect.bytes}): ${url}`);
    if (expect.sha256 && sha !== expect.sha256) throw new Error(`Download has the wrong sha256 (${sha}, expected ${expect.sha256}): ${url}`);
    if (check && !(await check(part))) throw new Error(`Downloaded file does not work: ${url}`);
    if (swap) swap(part, dest);
    else { rmSync(dest, { force: true }); renameSync(part, dest); }
    return { sha256: sha, bytes: got };
  } finally { rmSync(part, { force: true }); }
}

/** The "yt-dlp.exe" hash out of a SHA2-256SUMS text ("<hex>  yt-dlp.exe" or "<hex> *yt-dlp.exe" per line). */
export function sumFor(text, asset = ASSET) {
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m && m[2].trim() === asset) return m[1].toLowerCase();
  }
  return null;
}

/**
 * @param {object} o
 * @param {string} o.home  state dir (yt-dlp.json lives here)
 * @param {string} o.bin   dir that holds yt-dlp.exe
 * @param {string} [o.api] GitHub API base (tests: a local mock)
 * @param {string} [o.dl]  release download base (tests: a local mock)
 * @param {{version:string, sha256:string|null, bytes:number|null}} [o.pin]
 */
export function createYtdlp({ home, bin, api = "https://api.github.com", dl = "https://github.com", pin = PIN, log = () => {}, fetchImpl = fetch } = {}) {
  const exe = join(bin, ASSET);
  const stateFile = join(home, "yt-dlp.json");
  const old = join(bin, "yt-dlp.old.exe");
  const releaseUrl = (tag, file) => `${dl}/yt-dlp/yt-dlp/releases/download/${encodeURIComponent(tag)}/${file}`;

  /** The accepted version from yt-dlp.json, or null (missing, unreadable or malformed). */
  function readState() {
    try {
      const s = JSON.parse(readFileSync(stateFile, "utf8"));
      return s && VERSION_RE.test(s.version) && HEX64.test(s.sha256) ? s : null;
    } catch { return null; }
  }

  /** Does this exe start and print `version` (any version when null)? */
  async function works(path, version = null) {
    const { code, out } = await runExe(path, ["--version"]);
    return code === 0 && (!version || out.split(/\s+/)[0] === version);
  }

  /** Replace exe by part even while a running yt-dlp holds it: exe -> .old.exe, part -> exe, roll back when that fails. */
  function swap(part, dest) {
    rmSync(old, { force: true });   // fails (EBUSY) only if an old one still runs; then the rename below fails and we stop
    const had = existsSync(dest);
    if (had) renameSync(dest, old);
    try { renameSync(part, dest); } catch (e) { if (had) renameSync(old, dest); throw e; }
    try { rmSync(old, { force: true }); } catch { /* still running: removed on the next start */ }
  }

  async function getText(url) {
    const r = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(30000), headers: { Accept: "application/vnd.github+json", "User-Agent": "yt-audio-helper" } });
    if (!r.ok) throw new Error(`${url} answered ${r.status}`);
    return r.text();
  }

  /** sha256 of yt-dlp.exe from the SHA2-256SUMS of release `tag`. */
  async function releaseSum(tag) {
    const sum = sumFor(await getText(releaseUrl(tag, "SHA2-256SUMS")));
    if (!sum) throw new Error(`SHA2-256SUMS of yt-dlp ${tag} has no ${ASSET} line`);
    return sum;
  }

  /** Download release `version`, verify, swap in, remember. `want` = { sha256, bytes? } (all verified before the swap). */
  async function install(version, want, source) {
    const got = await download(releaseUrl(version, ASSET), exe, { expect: want, check: p => works(p, version), swap, log, fetchImpl });
    const state = { version, sha256: got.sha256, bytes: got.bytes, source, acceptedAt: new Date().toISOString() };
    writeJsonAtomic(stateFile, state);
    log(`yt-dlp ${version} installed (${source}, sha256 ${got.sha256})`);
    return state;
  }

  /**
   * Start-up: make sure yt-dlp.exe is the accepted version (yt-dlp.json) or, with none accepted yet, the pin.
   * A missing / changed / non-starting exe is (re)installed from that exact release and verified. If that fails but the
   * present exe still starts, it is kept (logged), so an offline PC keeps working. Never runs `-U`.
   * @returns {Promise<{version:string, sha256:string, source:string, verified:boolean}>}
   */
  async function ensure() {
    try { rmSync(old, { force: true }); } catch { /* still running */ }
    const state = readState();
    const pinned = { version: pin.version, sha256: pin.sha256 && pin.sha256.toLowerCase(), bytes: pin.bytes, source: "pinned" };
    // A newer helper with a newer pin moves an older accepted version forward; a GM update newer than the pin is kept.
    const want = state && !(state.source === "pinned" && state.version !== pin.version) && cmpVersion(state.version, pin.version) >= 0 ? state : pinned;
    const present = existsSync(exe) ? await sha256File(exe) : null;
    if (present && want.sha256 && present === want.sha256) {
      if (await works(exe)) return { ...want, verified: true };
      log("yt-dlp does not start although its hash matches, fetching it again");
    }
    try {
      let sha256 = want.sha256;
      if (!sha256) {   // pin placeholder: trust the pinned release's own SUMS
        sha256 = await releaseSum(want.version);
        log(`yt-dlp pin ${want.version} has no sha256 in the code; using the release SHA2-256SUMS (${sha256})`);
        if (present === sha256 && await works(exe, want.version)) {
          const s = { version: want.version, sha256, bytes: statSync(exe).size, source: "pinned", acceptedAt: new Date().toISOString() };
          writeJsonAtomic(stateFile, s);
          return { ...s, verified: true };
        }
      }
      if (present) log(`yt-dlp.exe is not the accepted ${want.version} (sha256 ${present}), installing ${want.version}`);
      return { ...(await install(want.version, { sha256, bytes: want.bytes ?? undefined }, want.source ?? "pinned")), verified: true };
    } catch (e) {
      if (present && await works(exe)) {
        log(`could not install yt-dlp ${want.version} (${e.message}); keeping the present yt-dlp.exe`);
        return { version: (await runExe(exe, ["--version"])).out.split(/\s+/)[0] || "?", sha256: present, source: "unverified", verified: false };
      }
      throw e;
    }
  }

  /**
   * "Update yt-dlp": latest release -> its SHA2-256SUMS -> exe verified against it -> starts and reports that version ->
   * atomic swap -> remembered. Throws on any failure; the previous exe stays.
   * @returns {Promise<{updated:boolean, version:string, previous:string|null, sha256:string}>}
   */
  async function update() {
    let tag;
    try { tag = JSON.parse(await getText(`${api}/repos/yt-dlp/yt-dlp/releases/latest`)).tag_name; } catch (e) { throw new Error(`Could not ask GitHub for the latest yt-dlp: ${e.message}`); }
    if (!VERSION_RE.test(String(tag ?? ""))) throw new Error(`GitHub gave an unexpected yt-dlp tag: ${String(tag).slice(0, 60)}`);
    const sum = await releaseSum(tag);
    const prev = readState();
    const present = existsSync(exe) ? await sha256File(exe) : null;
    if (present === sum && await works(exe, tag)) {
      if (prev?.sha256 !== sum) writeJsonAtomic(stateFile, { version: tag, sha256: sum, bytes: statSync(exe).size, source: "update", acceptedAt: new Date().toISOString() });
      return { updated: false, version: tag, previous: prev?.version ?? null, sha256: sum };
    }
    const s = await install(tag, { sha256: sum }, "update");
    return { updated: true, version: tag, previous: prev?.version ?? null, sha256: s.sha256 };
  }

  return { exe, stateFile, ensure, update, readState, works };
}
