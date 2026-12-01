// node --test helper/test   (offline: a local mock GitHub serves the yt-dlp.exe already installed on this PC)
// Needs %LOCALAPPDATA%\yt-audio-helper\bin\yt-dlp.exe (a real, runnable yt-dlp) - the tests skip when it is missing.
import "./offline-guard.mjs";   // first: no fetch in this process may leave loopback
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createYtdlp, download, sumFor, cmpVersion, PIN } from "../ytdlp.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REAL = join(process.env.LOCALAPPDATA ?? "", "yt-audio-helper", "bin", "yt-dlp.exe");
const skip = !existsSync(REAL) && "no installed yt-dlp.exe to serve";
const sha = b => createHash("sha256").update(b).digest("hex");

let real, realSha, realVer, nodeExe, nodeSha, srv, base;
const scenario = { tag: null, files: {}, mode: {}, hits: [] };   // files[tag] = { exe: Buffer, sums: string }

before(async () => {
  if (skip) return;
  real = readFileSync(REAL);
  realSha = sha(real);
  realVer = await new Promise(r => { const p = spawn(REAL, ["--version"]); let o = ""; p.stdout.on("data", d => (o += d)); p.on("close", () => r(o.trim())); });
  nodeExe = readFileSync(process.execPath);   // a runnable "older yt-dlp" (node --version exits 0)
  nodeSha = sha(nodeExe);
  srv = http.createServer((req, res) => {
    scenario.hits.push(req.url);
    const m = req.url.match(/^\/dl\/yt-dlp\/yt-dlp\/releases\/download\/([^/]+)\/(.+)$/);
    if (req.url === "/api/repos/yt-dlp/yt-dlp/releases/latest") {
      if (scenario.mode.api === "500") { res.writeHead(500); return res.end("boom"); }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ tag_name: scenario.tag }));
    }
    const f = m && scenario.files[decodeURIComponent(m[1])];
    if (!f) { res.writeHead(404); return res.end("nope"); }
    if (m[2] === "SHA2-256SUMS") { res.writeHead(200); return res.end(f.sums); }
    if (m[2] === "yt-dlp.exe") {
      if (scenario.mode.exe === "truncate") {   // promises the whole file, sends half, drops the connection
        res.writeHead(200, { "Content-Length": f.exe.length });
        res.write(f.exe.subarray(0, f.exe.length >> 1), () => res.destroy());
        return;
      }
      res.writeHead(200, { "Content-Length": f.exe.length });
      return res.end(f.exe);
    }
    res.writeHead(404); res.end();
  });
  await new Promise(r => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
const homes = [];
after(() => { srv?.close(); for (const h of homes) rmSync(h, { recursive: true, force: true }); });

const sums = (h, extra = "") => `${"0".repeat(64)}  yt-dlp_linux\n${h}  yt-dlp.exe\n${"1".repeat(64)}  yt-dlp_macos\n${extra}`;
function fresh(pin, { api, dl } = {}) {
  const home = mkdtempSync(join(tmpdir(), "yta-test-"));
  homes.push(home);
  const bin = join(home, "bin");
  mkdirSync(bin);
  const logs = [];
  const y = createYtdlp({ home, bin, api: api ?? `${base}/api`, dl: dl ?? `${base}/dl`, pin, log: m => logs.push(m) });
  return { home, bin, y, logs };
}
const reset = () => { scenario.tag = null; scenario.files = {}; scenario.mode = {}; scenario.hits = []; };
const binFiles = bin => readdirSync(bin).sort();
const DEAD = "http://127.0.0.1:1";   // nothing listens: connection refused

test("sumFor / cmpVersion", () => {
  assert.equal(sumFor(sums("a".repeat(64))), "a".repeat(64));
  assert.equal(sumFor(`${"B".repeat(64)} *yt-dlp.exe`), "b".repeat(64));
  assert.equal(sumFor("garbage\n"), null);
  assert.equal(sumFor(`${"c".repeat(64)}  yt-dlp.exe.zip`), null);
  assert.ok(cmpVersion("2026.08.19", "2026.08.19.1") < 0);
  assert.ok(cmpVersion("2026.10.02", "2026.08.19") > 0);
  assert.equal(cmpVersion("2026.08.19", "2026.08.19"), 0);
});

test("the pin is either a real hash or the marked placeholder", () => {
  assert.match(PIN.version, /^\d{4}\.\d{2}\.\d{2}/);
  assert.ok(PIN.sha256 === null || /^[0-9a-f]{64}$/.test(PIN.sha256));
  assert.ok(PIN.bytes === null || Number.isInteger(PIN.bytes));
});

test("first install of the pin: good", { skip }, async () => {
  reset();
  scenario.files[realVer] = { exe: real, sums: sums(realSha) };
  const { y, bin, home } = fresh({ version: realVer, sha256: realSha, bytes: real.length });
  const r = await y.ensure();
  assert.deepEqual([r.version, r.sha256, r.source, r.verified], [realVer, realSha, "pinned", true]);
  assert.equal(sha(readFileSync(join(bin, "yt-dlp.exe"))), realSha);
  assert.deepEqual(binFiles(bin), ["yt-dlp.exe"]);
  const st = JSON.parse(readFileSync(join(home, "yt-dlp.json"), "utf8"));
  assert.deepEqual([st.version, st.sha256, st.bytes, st.source], [realVer, realSha, real.length, "pinned"]);
  assert.ok(!scenario.hits.some(h => h.includes("SHA2-256SUMS")), "a pin with a hash does not need the SUMS");
  // second start: hash matches, nothing downloaded
  scenario.hits = [];
  const r2 = await y.ensure();
  assert.equal(r2.verified, true);
  assert.deepEqual(scenario.hits, []);
});

test("first install of the pin: truncated download leaves nothing", { skip }, async () => {
  reset();
  scenario.files[realVer] = { exe: real, sums: sums(realSha) };
  scenario.mode.exe = "truncate";
  const { y, bin, home } = fresh({ version: realVer, sha256: realSha, bytes: real.length });
  await assert.rejects(y.ensure());
  assert.deepEqual(binFiles(bin), []);
  assert.ok(!existsSync(join(home, "yt-dlp.json")));
});

test("first install of the pin: wrong hash leaves nothing", { skip }, async () => {
  reset();
  const evil = Buffer.from(real); evil[1000] ^= 0xff;   // same size, other bytes
  scenario.files[realVer] = { exe: evil, sums: sums(sha(evil)) };
  const { y, bin, home } = fresh({ version: realVer, sha256: realSha, bytes: real.length });
  await assert.rejects(y.ensure(), /wrong sha256/);
  assert.deepEqual(binFiles(bin), []);
  assert.ok(!existsSync(join(home, "yt-dlp.json")));
});

test("first install of the pin: wrong size is refused before hashing matters", { skip }, async () => {
  reset();
  scenario.files[realVer] = { exe: real, sums: sums(realSha) };
  const { y, bin } = fresh({ version: realVer, sha256: realSha, bytes: real.length + 1 });
  await assert.rejects(y.ensure(), /wrong size/);
  assert.deepEqual(binFiles(bin), []);
});

test("placeholder pin (sha256 null): verified against the pinned release's SUMS", { skip }, async () => {
  reset();
  scenario.files[realVer] = { exe: real, sums: sums(realSha) };
  const { y, home, logs } = fresh({ version: realVer, sha256: null, bytes: null });
  const r = await y.ensure();
  assert.equal(r.sha256, realSha);
  assert.ok(logs.some(l => /no sha256 in the code/.test(l)));
  assert.equal(JSON.parse(readFileSync(join(home, "yt-dlp.json"), "utf8")).sha256, realSha);
  // placeholder + SUMS that disagree with the served exe -> refused
  reset();
  scenario.files[realVer] = { exe: real, sums: sums("d".repeat(64)) };
  const b = fresh({ version: realVer, sha256: null, bytes: null });
  await assert.rejects(b.y.ensure(), /wrong sha256/);
  assert.deepEqual(binFiles(b.bin), []);
});

test("an existing unknown yt-dlp is replaced by the pin; offline it is kept (not verified)", { skip }, async () => {
  reset();
  scenario.files[realVer] = { exe: real, sums: sums(realSha) };
  const a = fresh({ version: realVer, sha256: realSha, bytes: real.length });
  writeFileSync(join(a.bin, "yt-dlp.exe"), nodeExe);
  assert.equal((await a.y.ensure()).sha256, realSha);
  assert.equal(sha(readFileSync(join(a.bin, "yt-dlp.exe"))), realSha);
  assert.deepEqual(binFiles(a.bin), ["yt-dlp.exe"]);

  const b = fresh({ version: realVer, sha256: realSha, bytes: real.length }, { api: DEAD, dl: DEAD });
  writeFileSync(join(b.bin, "yt-dlp.exe"), nodeExe);
  const r = await b.y.ensure();
  assert.deepEqual([r.verified, r.source, r.sha256], [false, "unverified", nodeSha]);
  assert.equal(sha(readFileSync(join(b.bin, "yt-dlp.exe"))), nodeSha);
});

/** A home with an older accepted yt-dlp (node.exe as a runnable stand-in) remembered from a past update. */
function withOld() {
  const h = fresh({ version: "2020.01.01", sha256: "e".repeat(64), bytes: 1 });
  writeFileSync(join(h.bin, "yt-dlp.exe"), nodeExe);
  writeFileSync(join(h.home, "yt-dlp.json"), JSON.stringify({ version: "2025.01.01", sha256: nodeSha, bytes: nodeExe.length, source: "update" }));
  return h;
}
async function assertOldStays(h) {
  assert.equal(sha(readFileSync(join(h.bin, "yt-dlp.exe"))), nodeSha);
  assert.deepEqual(binFiles(h.bin), ["yt-dlp.exe"]);
  assert.equal(JSON.parse(readFileSync(join(h.home, "yt-dlp.json"), "utf8")).version, "2025.01.01");
  assert.equal(await h.y.works(join(h.bin, "yt-dlp.exe")), true);
}

test("update: good -> installed, remembered, and the remembered version persists over a restart", { skip }, async () => {
  reset();
  scenario.tag = realVer;
  scenario.files[realVer] = { exe: real, sums: sums(realSha) };
  const h = withOld();
  const r = await h.y.update();
  assert.deepEqual([r.updated, r.version, r.previous, r.sha256], [true, realVer, "2025.01.01", realSha]);
  assert.equal(sha(readFileSync(join(h.bin, "yt-dlp.exe"))), realSha);
  assert.deepEqual(binFiles(h.bin), ["yt-dlp.exe"]);
  const st = JSON.parse(readFileSync(join(h.home, "yt-dlp.json"), "utf8"));
  assert.deepEqual([st.version, st.sha256, st.source], [realVer, realSha, "update"]);
  // "restart": a new instance, GitHub unreachable, pin older -> keeps the updated version, verified by its remembered hash
  const again = createYtdlp({ home: h.home, bin: h.bin, api: DEAD, dl: DEAD, pin: { version: "2020.01.01", sha256: "e".repeat(64), bytes: 1 } });
  const e = await again.ensure();
  assert.deepEqual([e.version, e.source, e.verified], [realVer, "update", true]);
  // pressing it again: already the latest
  scenario.hits = [];
  const r2 = await h.y.update();
  assert.equal(r2.updated, false);
  assert.ok(!scenario.hits.some(x => x.endsWith("/yt-dlp.exe")), "no exe download when already current");
});

test("update: SUMS mismatch -> refused, old exe stays", { skip }, async () => {
  reset();
  scenario.tag = realVer;
  scenario.files[realVer] = { exe: real, sums: sums("f".repeat(64)) };
  const h = withOld();
  await assert.rejects(h.y.update(), /wrong sha256/);
  await assertOldStays(h);
});

test("update: SUMS without a yt-dlp.exe line -> refused, old exe stays", { skip }, async () => {
  reset();
  scenario.tag = realVer;
  scenario.files[realVer] = { exe: real, sums: `${realSha}  yt-dlp_x86.exe\n` };
  const h = withOld();
  await assert.rejects(h.y.update(), /no yt-dlp\.exe line/);
  await assertOldStays(h);
});

test("update: exe that does not run (hash matches the SUMS) -> refused, old exe stays", { skip }, async () => {
  reset();
  const junk = Buffer.alloc(300000, 0x41);
  scenario.tag = "2026.12.01";
  scenario.files["2026.12.01"] = { exe: junk, sums: sums(sha(junk)) };
  const h = withOld();
  await assert.rejects(h.y.update(), /does not work/);
  await assertOldStays(h);
});

test("update: exe runs but reports another version -> refused, old exe stays", { skip }, async () => {
  reset();
  scenario.tag = "2026.12.01";   // the real exe answers realVer, not this tag
  scenario.files["2026.12.01"] = { exe: real, sums: sums(realSha) };
  const h = withOld();
  await assert.rejects(h.y.update(), /does not work/);
  await assertOldStays(h);
});

test("update: network failures -> refused, old exe stays", { skip }, async () => {
  reset();
  const dead = withOld();
  const y = createYtdlp({ home: dead.home, bin: dead.bin, api: DEAD, dl: DEAD });
  await assert.rejects(y.update(), /Could not ask GitHub/);
  await assertOldStays(dead);

  reset();
  scenario.mode.api = "500";
  const h = withOld();
  await assert.rejects(h.y.update(), /Could not ask GitHub/);
  await assertOldStays(h);

  reset();   // dropped mid-download
  scenario.tag = realVer;
  scenario.files[realVer] = { exe: real, sums: sums(realSha) };
  scenario.mode.exe = "truncate";
  const t = withOld();
  await assert.rejects(t.y.update());
  await assertOldStays(t);

  reset();   // release has no SUMS (404)
  scenario.tag = realVer;
  const n = withOld();
  await assert.rejects(n.y.update(), /404/);
  await assertOldStays(n);
});

test("update: a bad tag from the API is refused", { skip }, async () => {
  reset();
  scenario.tag = "../../evil";
  const h = withOld();
  await assert.rejects(h.y.update(), /unexpected yt-dlp tag/);
  await assertOldStays(h);
});

test("a newer pin moves an older pinned state forward; a corrupted remembered exe is re-fetched", { skip }, async () => {
  reset();
  scenario.files[realVer] = { exe: real, sums: sums(realSha) };
  const h = fresh({ version: realVer, sha256: realSha, bytes: real.length });
  writeFileSync(join(h.bin, "yt-dlp.exe"), nodeExe);
  writeFileSync(join(h.home, "yt-dlp.json"), JSON.stringify({ version: "2025.01.01", sha256: nodeSha, source: "pinned" }));
  assert.equal((await h.y.ensure()).version, realVer);
  assert.equal(sha(readFileSync(join(h.bin, "yt-dlp.exe"))), realSha);
  // corrupt the accepted exe -> the accepted version is fetched again and checked against the remembered hash
  const cut = readFileSync(join(h.bin, "yt-dlp.exe")).subarray(0, 5000);
  writeFileSync(join(h.bin, "yt-dlp.exe"), cut);
  assert.equal((await h.y.ensure()).sha256, realSha);
  assert.equal(sha(readFileSync(join(h.bin, "yt-dlp.exe"))), realSha);
});

test("download(): B9 .part file is gone after a failure, dest untouched", { skip }, async () => {
  reset();
  scenario.files.x = { exe: real, sums: "" };
  scenario.mode.exe = "truncate";
  const dir = mkdtempSync(join(tmpdir(), "yta-dl-"));
  const dest = join(dir, "yt-dlp.exe");
  writeFileSync(dest, "old");
  await assert.rejects(download(`${base}/dl/yt-dlp/yt-dlp/releases/download/x/yt-dlp.exe`, dest));
  assert.deepEqual(readdirSync(dir), ["yt-dlp.exe"]);
  assert.equal(readFileSync(dest, "utf8"), "old");
  rmSync(dir, { recursive: true, force: true });
});

test("no self-update: -U is gone from the helper sources (and the built bundle, when present)", () => {
  const files = [join(HERE, "..", "helper.mjs"), join(HERE, "..", "ytdlp.mjs"), join(HERE, "..", "dist", "helper.cjs")].filter(existsSync);
  for (const f of files) {
    const src = readFileSync(f, "utf8").split("\n").filter(l => !/^\s*(\/\/|\*)/.test(l)).join("\n");   // code only
    assert.doesNotMatch(src, /["'`]-U["'`]/, f);
    assert.doesNotMatch(src, /--update\b/, f);
    assert.doesNotMatch(src, /releases\/latest\/download\/yt-dlp\.exe/, f);
  }
});

test("helper.mjs end to end: pinned start, GET /ytdlp, POST /ytdlp/update, never spawns -U", { skip, timeout: 120000 }, async () => {
  reset();
  scenario.tag = realVer;
  scenario.files[realVer] = { exe: real, sums: sums(realSha) };
  const home = mkdtempSync(join(tmpdir(), "yta-e2e-"));
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "ffmpeg.exe"), "");   // present -> no ffmpeg download in this test
  copyFileSync(process.execPath, join(bin, "yt-dlp.exe"));   // unknown exe, no state: the start installs the pin
  const port = 30900 + Math.floor(Math.random() * 90);
  const guard = new URL("./offline-guard.mjs", import.meta.url).href;
  // YTA_TEST_EXE=<built helper exe>: the same test against the SEA build (no fetch guard possible there; the helper itself
  // refuses a non-loopback YTA_GH_* and the mock-hit assertion below fails if it went elsewhere).
  const cmd = process.env.YTA_TEST_EXE ? [process.env.YTA_TEST_EXE, []] : [process.execPath, ["--import", guard, join(HERE, "..", "helper.mjs")]];
  const p = spawn(cmd[0], cmd[1], { env: { ...process.env, YTA_HOME: home, YTA_PORT: String(port), YTA_GH_API: `${base}/api`, YTA_GH_DL: `${base}/dl` } });
  let out = "";
  p.stdout.on("data", d => (out += d));
  try {
    const url = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 200 && !/ready|setup failed/.test(out); i++) await new Promise(r => setTimeout(r, 100));
    assert.match(out, /ready/, out);
    assert.doesNotMatch(out, /OFFLINE-GUARD/, out);
    assert.ok(scenario.hits.some(h => h.startsWith("/dl/")), "the helper must have used the mock");
    const st = await (await fetch(`${url}/ytdlp`)).json();
    assert.equal(st.pinned, PIN.version);
    // PIN in the code is the placeholder or another version than this PC's exe, so the start either installed realVer via SUMS
    // (pin == realVer) or kept the present exe offline-style; either way the update below must land realVer.
    const u = await fetch(`${url}/ytdlp/update`, { method: "POST" });
    assert.equal(u.status, 200, await u.clone().text());
    const r = await u.json();
    assert.equal(r.version, realVer);
    assert.equal(sha(readFileSync(join(bin, "yt-dlp.exe"))), realSha);
    const st2 = await (await fetch(`${url}/ytdlp`)).json();
    assert.deepEqual([st2.version, st2.verified], [realVer, true]);
    // a failing update answers 502 and keeps the exe
    scenario.files[realVer].sums = sums("f".repeat(64));
    const bad = await fetch(`${url}/ytdlp/update`, { method: "POST" });
    assert.equal(bad.status, 502);
    assert.match(await bad.text(), /wrong sha256/);
    assert.equal(sha(readFileSync(join(bin, "yt-dlp.exe"))), realSha);
    assert.doesNotMatch(out, /-U\b/);
    assert.doesNotMatch(out, /OFFLINE-GUARD/, out);
  } finally {
    p.kill();
    await new Promise(r => setTimeout(r, 300));
    rmSync(home, { recursive: true, force: true });
  }
});
