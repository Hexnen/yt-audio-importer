// Preloaded into the helper in the end-to-end test (node --import): any fetch that is not loopback throws, so a test can
// never reach GitHub or YouTube, whatever the helper is configured with.
const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
  if (!/^(127\.0\.0\.1|localhost|\[::1\])$/i.test(url.hostname)) {
    console.log(`OFFLINE-GUARD blocked ${url.href}`);
    return Promise.reject(new Error(`offline guard: blocked ${url.hostname}`));
  }
  return real(input, init);
};
