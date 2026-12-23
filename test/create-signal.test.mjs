/**
 * andbox#48: createSandbox({ signal }) cancels a sandbox that is still
 * starting. The promise rejects with an AbortError and nothing the start
 * made is left: no Worker, no message listener, no listener on the signal.
 * Aborting after the sandbox is ready does nothing.
 *
 * Node covers the shared host logic with a scripted Worker and with real
 * worker threads ('worker' picks node:worker_threads here, 'node-worker'
 * forces it, 'wasm' adds the engine). test/browser/create-signal.spec.mjs
 * covers a real browser Worker and mode: 'iframe'.
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { createSandbox, createNodeWorkerFactory } from '../src/index.mjs';

const open = [];
afterEach(async () => {
  while (open.length) await open.pop().dispose();
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isAbortError = (e) => e instanceof DOMException && e.name === 'AbortError';

/** A Worker that never answers `configure`, and records what is done to it. */
function silentWorkerFactory() {
  const made = [];
  const factory = () => {
    const w = {
      listeners: new Set(),
      posted: [],
      terminated: 0,
      onmessage: null,
      onerror: null,
      postMessage(m) { this.posted.push(m); },
      addEventListener(type, fn) { if (type === 'message') this.listeners.add(fn); },
      removeEventListener(type, fn) { if (type === 'message') this.listeners.delete(fn); },
      terminate() { this.terminated++; },
    };
    made.push(w);
    return w;
  };
  return { made, factory };
}

/** The real Node worker factory, recording each thread's terminate() calls. */
async function countingNodeFactory() {
  const real = await createNodeWorkerFactory();
  const made = [];
  const factory = (source) => {
    const w = real(source);
    const entry = { worker: w, terminated: 0 };
    const terminate = w.terminate.bind(w);
    w.terminate = () => { entry.terminated++; return terminate(); };
    made.push(entry);
    return w;
  };
  return { made, factory };
}

describe('createSandbox({ signal }) (andbox#48)', () => {
  it('an already aborted signal rejects with an AbortError before any Worker is made', async () => {
    const { made, factory } = silentWorkerFactory();
    await assert.rejects(() => createSandbox({ workerFactory: factory, signal: AbortSignal.abort() }), isAbortError);
    assert.equal(made.length, 0);
    for (const mode of ['worker', 'node-worker', 'wasm']) {
      await assert.rejects(() => createSandbox({ mode, signal: AbortSignal.abort() }), isAbortError, mode);
    }
  });

  it('aborting while the Worker is starting rejects with an AbortError and leaves nothing behind', async () => {
    const { made, factory } = silentWorkerFactory();
    const ac = new AbortController();
    const creating = createSandbox({ workerFactory: factory, signal: ac.signal });
    creating.catch(() => {});
    await sleep(20);
    assert.equal(made.length, 1);
    assert.equal(made[0].posted[0]?.type, 'configure');
    assert.equal(made[0].listeners.size, 1, 'the configure listener is attached while starting');
    assert.equal(getEventListeners(ac.signal, 'abort').length, 1);

    ac.abort();
    await assert.rejects(() => creating, isAbortError);
    assert.equal(made[0].terminated, 1);
    assert.equal(made[0].listeners.size, 0);
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
    assert.equal(made.length, 1, 'no replacement Worker is started');
  });

  it('the capability signal of the cancelled Worker is aborted too (its bridge session and lifetime end)', async () => {
    const { made, factory } = silentWorkerFactory();
    const ac = new AbortController();
    let capabilitySignal;
    const creating = createSandbox({
      workerFactory: factory,
      signal: ac.signal,
      capabilities: { hang: function () { capabilitySignal = this.signal; return new Promise(() => {}); } },
    });
    creating.catch(() => {});
    await sleep(20);
    // A Worker may call a capability before it reports `configured`.
    made[0].onmessage({ data: { type: 'capabilityCall', id: 'c1', name: 'hang', args: [] } });
    await sleep(0);
    assert.equal(capabilitySignal.aborted, false);
    ac.abort();
    await assert.rejects(() => creating, isAbortError);
    assert.equal(capabilitySignal.aborted, true);
  });

  for (const mode of ['worker', 'node-worker', 'wasm']) {
    it(`mode: '${mode}': a real thread that is still starting is terminated`, async () => {
      const { made, factory } = await countingNodeFactory();
      const ac = new AbortController();
      // Abort in the same turn the thread is made: it cannot have started yet.
      const creating = createSandbox({
        mode,
        workerFactory: (source) => { const w = factory(source); queueMicrotask(() => ac.abort()); return w; },
        signal: ac.signal,
      });
      await assert.rejects(() => creating, isAbortError);
      assert.equal(made.length, 1);
      assert.equal(made[0].terminated, 1);
      assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
      // The thread really exits.
      for (let i = 0; i < 200 && !made[0].worker.dead; i++) await sleep(10);
      assert.equal(made[0].worker.dead, true);
    });

    it(`mode: '${mode}': aborting after the sandbox is ready does nothing`, async () => {
      const { made, factory } = await countingNodeFactory();
      const ac = new AbortController();
      const sb = await createSandbox({ mode, workerFactory: factory, signal: ac.signal });
      open.push(sb);
      assert.equal(getEventListeners(ac.signal, 'abort').length, 0, 'no listener is kept on the signal');
      ac.abort();
      await sleep(20);
      assert.equal(await sb.evaluate('return 6 * 7'), 42);
      assert.equal(sb.isDisposed(), false);
      assert.equal(made.length, 1);
      assert.equal(made[0].terminated, 0);
    });
  }

  it('untrusted: true passes the AbortError through unchanged', async () => {
    await assert.rejects(() => createSandbox({ untrusted: true, signal: AbortSignal.abort() }), isAbortError);
  });

  it('rejects a signal that is not an AbortSignal', async () => {
    await assert.rejects(() => createSandbox({ signal: {} }), /signal must be an AbortSignal/);
    await assert.rejects(() => createSandbox({ signal: 'now' }), /signal must be an AbortSignal/);
  });

  it('throws in the modes that have no start to cancel, instead of ignoring it', () => {
    const signal = new AbortController().signal;
    for (const mode of ['inline', 'data-uri', 'service-worker']) {
      assert.throws(() => createSandbox({ mode, signal }), /The signal option applies to mode: 'worker'/, mode);
    }
  });
});
