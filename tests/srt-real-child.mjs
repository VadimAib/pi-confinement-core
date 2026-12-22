// tests/srt-real-child.mjs — process B for the dispose() fact check.
// Probes the real backend and prints how long initialize() took. Spawned by
// tests/srt-real.mjs right after process A disposed, to show that B does not hang.
import { SrtProvider } from "../src/backends/srt.ts";

const started = Date.now();
const provider = new SrtProvider();
const probe = await provider.probe();
const elapsed = Date.now() - started;
console.log(JSON.stringify({ probe, elapsed }));
await provider.dispose();
