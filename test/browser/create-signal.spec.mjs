// andbox#48: createSandbox({ signal }) in real browsers. Aborting while the
// sandbox is still starting rejects with an AbortError and leaves nothing the
// start made: no Worker or frame, no handshake `message` listener on the
// page, no startup timer, no listener on the signal. Aborting after the
// sandbox is ready does nothing. test/create-signal.test.mjs covers the
// shared host logic and Node's worker threads.
import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  page.on('pageerror', (e) => console.error(`[${test.info().project.name}] pageerror:`, e.message));
  await page.goto('/test/browser/fixture.html');
  await page.waitForFunction(() => window.ready === true);
});

/**
 * Run `fn(create, probe)` in the host page while counting what andbox
 * registers on it. `probe()` reports what is still there.
 */
function host(page, fn, arg) {
  return page.evaluate(
    async ([src, a]) => {
      const messageListeners = new Set();
      const timers = new Set();
      const workers = [];
      const signalListeners = new Set();
      const real = {
        add: window.addEventListener, remove: window.removeEventListener,
        setTimeout: window.setTimeout, clearTimeout: window.clearTimeout,
        Worker: window.Worker,
      };
      window.addEventListener = function (type, f, ...rest) {
        if (type === 'message') messageListeners.add(f);
        return real.add.call(this, type, f, ...rest);
      };
      window.removeEventListener = function (type, f, ...rest) {
        if (type === 'message') messageListeners.delete(f);
        return real.remove.call(this, type, f, ...rest);
      };
      window.setTimeout = function (f, ms, ...rest) {
        const id = real.setTimeout.call(window, (...x) => { timers.delete(id); f(...x); }, ms, ...rest);
        timers.add(id);
        return id;
      };
      window.clearTimeout = function (id) {
        timers.delete(id);
        return real.clearTimeout.call(window, id);
      };
      window.Worker = class extends real.Worker {
        constructor(...args) { super(...args); this.terminated = 0; workers.push(this); }
        terminate() { this.terminated++; return super.terminate(); }
      };
      /** An AbortController whose signal's `abort` listeners are counted. */
      const controller = () => {
        const ac = new AbortController();
        const add = ac.signal.addEventListener.bind(ac.signal);
        const remove = ac.signal.removeEventListener.bind(ac.signal);
        ac.signal.addEventListener = (type, f, ...rest) => { if (type === 'abort') signalListeners.add(f); return add(type, f, ...rest); };
        ac.signal.removeEventListener = (type, f, ...rest) => { if (type === 'abort') signalListeners.delete(f); return remove(type, f, ...rest); };
        return ac;
      };
      const frames = () => document.querySelectorAll('iframe').length;
      const framesBefore = frames();
      const probe = () => ({
        messageListeners: messageListeners.size,
        timers: timers.size,
        frames: frames() - framesBefore,
        workers: workers.length,
        workersTerminated: workers.filter((w) => w.terminated > 0).length,
        signalListeners: signalListeners.size,
      });
      const settle = async (p) => {
        try { return { ok: true, value: await p }; } catch (e) {
          return { ok: false, name: e?.name, message: e?.message, isDOMException: e instanceof DOMException };
        }
      };
      try {
        return await (0, eval)(`(${src})`)({ create: window.andbox.createSandbox, controller, probe, settle }, a);
      } finally {
        window.addEventListener = real.add;
        window.removeEventListener = real.remove;
        window.setTimeout = real.setTimeout;
        window.clearTimeout = real.clearTimeout;
        window.Worker = real.Worker;
      }
    },
    [fn.toString(), arg],
  );
}

const ABORTED = { ok: false, name: 'AbortError', isDOMException: true };
const NOTHING = { messageListeners: 0, timers: 0, frames: 0, signalListeners: 0 };

const MODES = [
  ['worker', {}],
  ['iframe', {}],
  ['iframe', { frameSrc: [] }],
];

for (const [mode, extra] of MODES) {
  const label = `mode: '${mode}'${extra.frameSrc ? ' with frameSrc' : ''}`;

  test.describe(`createSandbox({ signal }), ${label}`, () => {
    test('an already aborted signal makes nothing', async ({ page }) => {
      const r = await host(page, async ({ create, probe, settle }, opts) => {
        const failed = await settle(create({ ...opts, signal: AbortSignal.abort() }));
        return { failed, left: probe() };
      }, { mode, ...extra });
      expect(r.failed).toMatchObject(ABORTED);
      expect(r.left).toMatchObject({ ...NOTHING, workers: 0 });
    });

    test('aborting right after the call cancels the start and leaves nothing behind', async ({ page }) => {
      const r = await host(page, async ({ create, controller, probe, settle }, opts) => {
        const ac = controller();
        const creating = settle(create({ ...opts, signal: ac.signal, defaultTimeoutMs: 8000 }));
        const during = probe();
        const t0 = performance.now();
        ac.abort();
        const failed = await creating;
        return { failed, during, left: probe(), elapsed: performance.now() - t0 };
      }, { mode, ...extra });
      // The start had made its Worker or frame, and was listening to the signal.
      expect(r.during.signalListeners).toBe(1);
      if (mode === 'iframe') expect(r.during).toMatchObject({ frames: 1, messageListeners: 1, timers: 1 });
      else expect(r.during).toMatchObject({ workers: 1, workersTerminated: 0 });
      expect(r.failed).toMatchObject(ABORTED);
      expect(r.elapsed).toBeLessThan(2000);
      expect(r.left).toMatchObject(NOTHING);
      if (mode === 'worker') expect(r.left).toMatchObject({ workers: 1, workersTerminated: 1 });
    });

    test('aborting after the sandbox is ready does nothing', async ({ page }) => {
      const r = await host(page, async ({ create, controller, probe }, opts) => {
        const ac = controller();
        const sb = await create({ ...opts, signal: ac.signal });
        const ready = probe();
        ac.abort();
        await new Promise((resolve) => setTimeout(resolve, 50));
        const value = await sb.evaluate('return 6 * 7');
        const disposed = sb.isDisposed();
        await sb.dispose();
        return { ready, value, disposed, left: probe() };
      }, { mode, ...extra });
      expect(r.ready.signalListeners).toBe(0);
      expect(r.value).toBe(42);
      expect(r.disposed).toBe(false);
      expect(r.left).toMatchObject({ messageListeners: 0, frames: 0 });
    });
  });
}

test("mode: 'iframe': aborting at the frame's first load (mid-handshake) cancels the start", async ({ page }) => {
  const r = await host(page, async ({ create, controller, probe, settle }) => {
    const ac = controller();
    let loads = 0;
    const failed = await settle(create({
      mode: 'iframe',
      signal: ac.signal,
      defaultTimeoutMs: 8000,
      onFrame(frame) { frame.addEventListener('load', () => { loads++; ac.abort(); }, { once: true }); },
    }));
    return { failed, loads, left: probe() };
  });
  // The handshake can win the race with `load`; either way nothing is left
  // once the sandbox (if it was made) is gone.
  test.skip(r.failed.ok, 'the sandbox was ready before the frame reported load');
  expect(r.loads).toBe(1);
  expect(r.failed).toMatchObject(ABORTED);
  expect(r.left).toMatchObject(NOTHING);
});
