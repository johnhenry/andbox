// andbox#54: evaluations that hit a wasm-mode limit inside an async function
// (after an `await`), which is where QuickJS leaves objects behind and its
// runtime teardown asserts. Prints one line per result on stdout; the parent
// test reads stderr.
import { createSandbox } from '../../src/index.mjs';

const MiB = 1024 * 1024;
const cases = [
  ['memory', { memoryBytes: 8 * MiB }, 'const a = []; while (true) { a.push(new Array(1000).fill(1)); if (a.length % 100 === 0) await null; }'],
  ['fuel', { fuel: 50 }, 'await null; const a = []; while (true) a.push([1]);'],
  ['deadline', { deadlineMs: 150 }, 'await null; const a = []; while (true) { a.push([1]); if (a.length > 1000) a.length = 0; }'],
];
const sb = await createSandbox({ mode: 'wasm' });
for (const [label, limits, code] of cases) {
  let outcome;
  try { outcome = await sb.evaluate(code, { timeoutMs: 10_000, ...limits }); } catch (e) { outcome = e.code; }
  console.log(label, outcome, await sb.evaluate('return 6 * 7'));
}
await sb.dispose();
