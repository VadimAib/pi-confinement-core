// tests/index.mjs — runs every test file. Headless, no Pi, no tokens.
// A failing assert throws and exits non-zero.
// tests/index.mjs — runs every test file. Headless, no Pi, no tokens.
// A failing assert throws and exits non-zero.
// Modules are awaited sequentially so their shared global registry is not
// interleaved by top-level awaits.
for (const mod of [
  "./none.test.mjs",
  "./policy.test.mjs",
  "./registry.test.mjs",
  "./seam.test.mjs",
  "./load-policy.test.mjs",
  "./srt.test.mjs",
  "./srt-wrap.test.mjs",
  "./dispose.test.mjs",
  "./probe-policy.test.mjs",
  "./wrap-spawn.test.mjs",
]) {
  await import(mod);
}
console.log("all tests passed");
