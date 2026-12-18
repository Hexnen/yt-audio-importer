// node --test tests/*.test.mjs
// A window closed and reopened during an import shows that import's progress and can cancel it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/** A form stub: one child per selector, replaceWith swaps it in the parent. */
function el(extra = {}) {
  const kids = new Map(), listeners = {};
  const node = {
    hidden: true, disabled: false, value: "", textContent: "", style: {}, listeners, ...extra,
    classList: { toggle: () => {} },
    addEventListener: (name, fn) => { listeners[name] = fn; },
    dispatchEvent: () => {},
    removeAttribute: () => {},
    querySelector(sel) {
      if (!kids.has(sel)) {
        const kid = el();
        kid.replaceWith = (other) => kids.set(sel, other);
        kids.set(sel, kid);
      }
      return kids.get(sel);
    },
    querySelectorAll(sel) { return [this.querySelector(`${sel}#0`), this.querySelector(`${sel}#1`)]; }
  };
  return node;
}

function form() {
  const f = el();
  f.elements = Object.fromEntries(["url", "folder", "format", "playlist"].map((k) => [k, el()]));
  return f;
}

test("reopened window keeps the running playlist import's progress and Cancel", async () => {
  const src = readFileSync(new URL("../scripts/module.mjs", import.meta.url), "utf8");
  globalThis.foundry = { applications: { api: { ApplicationV2: class {} }, apps: {} } };
  globalThis.Hooks = { once: () => {}, on: () => {} };
  globalThis.game = {
    settings: { set: async () => {}, get: () => "" },
    i18n: { localize: (k) => k, format: (k) => k }
  };
  let opts, finish;
  globalThis.__list = (url, o) => { opts = o; return new Promise((r) => { finish = r; }); };
  const patched = src.replace("export async function importPlaylist(", "async function realImportPlaylist(")
    + "\nconst importPlaylist = globalThis.__list; export { YtImporter };";
  const { YtImporter } = await import(`data:text/javascript,${encodeURIComponent(patched)}`);
  globalThis.fetch = async () => ({ ok: false });

  const app = new YtImporter();
  const first = form();
  app._replaceHTML(first, { replaceChildren: () => {} });
  first.elements.url.value = "https://www.youtube.com/playlist?list=PL0123456789";
  const go = first.querySelectorAll(".yta-go")[1];
  go.dataset = { mode: "playlist" };
  go.disabled = false;
  first.listeners.click({ target: { closest: (s) => (s === ".yta-go" ? go : null) } });
  await new Promise((r) => setImmediate(r));
  opts.onItem(1, 3, "one");

  const second = form();
  app._replaceHTML(second, { replaceChildren: () => {} });
  const box = second.querySelector(".yta-progress");
  assert.equal(box.hidden, false, "progress is visible");
  opts.onItem(2, 3, "two");
  assert.equal(box.querySelector(".yta-title").textContent, "2/3 - two");
  assert.equal(second.querySelector(".yta-cancel").hidden, false, "Cancel is offered");
  second.listeners.click({ target: { closest: (s) => (s === ".yta-cancel" ? {} : null) } });
  assert.equal(opts.isCancelled(), true);

  finish({ ok: 1, total: 3, failed: [], skipped: 0, playlist: { name: "p" } });
  await new Promise((r) => setImmediate(r));
  assert.equal(second.querySelector(".yta-cancel").hidden, true);
  assert.equal(box.querySelector(".yta-status").textContent, "YTA.PlaylistDone");
});
