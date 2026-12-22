// tests/index.mjs — runs every test file. Headless, no Pi, no tokens.
// A failing assert throws and exits non-zero.
import "./none.test.mjs";
import "./policy.test.mjs";
import "./registry.test.mjs";
import "./seam.test.mjs";
import "./load-policy.test.mjs";
import "./srt.test.mjs";
import "./srt-wrap.test.mjs";
console.log("all tests passed");
