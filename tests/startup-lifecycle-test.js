'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createHarness } = require('./snapshot-state-test');
const root = path.resolve(__dirname, '..');

function createStartupHarness({ reject = false, fault = '', coordinator = true } = {}) {
  let resolveSettings, rejectSettings, context;
  const pending = new Promise((resolve, rejectRead) => { resolveSettings = resolve; rejectSettings = rejectRead; });
  const events = new Map(), calls = [], timers = new Map();
  let sequence = 0, observerCount = 0, loopCount = 0, warned = 0, failed = false;
  const api = {
    call(name) { calls.push(name); if (name === fault && !failed) { failed = true; throw Error('synthetic startup fault'); } },
    observer() { if (!observerCount) observerCount++; },
    loop() { if (!loopCount) loopCount++; }
  };
  let source = fs.readFileSync(path.join(root, 'src/bosun/content.js'), 'utf8');
  const anchor = "  if (document.readyState === 'loading')";
  assert.strictEqual(source.split(anchor).length, 2, 'Startup injection anchor must be unique');
  source = source.replace(anchor, `
    injectStyles = () => __startup.call('styles');
    restoreNeedAckSoundBaselineFromSession = () => {};
    restoreAlertMarkerCacheFromSession = () => {};
    primeAlertsPayload = () => __startup.call('prime');
    applySettingsSnapshot = () => { markerSettingsReady = true; __startup.call('settings'); };
    markUserActivity = () => __startup.call('activity');
    runDomRefreshPass = () => __startup.call('dom');
    startObserver = () => { __startup.call('observer'); __startup.observer(); observerStarted = true; };
    startDataRefreshLoop = () => { __startup.call('data'); __startup.loop(); };
    refreshAlertsData = () => __startup.call('fetch-fallback');
    startAutoRefreshLoop = () => __startup.call('auto');
    globalThis.__startupInit = init;
  ` + anchor);
  createHarness(source, { configureContext(ctx) {
    context = ctx; ctx.__startup = api;
    ctx.BosunHelperLocalConfig = { bosunHosts: ['unused.invalid'] };
    ctx.BosunHelperSettings = { createSettingsStore: () => ({
      start: () => pending, getSnapshot: () => ({}), subscribe() { calls.push('subscribe'); return () => {}; }
    }) };
    if (coordinator) ctx.BosunHelperRefreshCoordinator = { createRefreshCoordinator: () => ({}) };
    ctx.console.warn = () => { warned++; };
    ctx.window.addEventListener = (name, callback, options) => {
      if (!events.has(name)) events.set(name, []);
      events.get(name).push({ callback, once: !!options?.once });
    };
    ctx.window.removeEventListener = (name, callback) => events.set(name, (events.get(name) || []).filter(e => e.callback !== callback));
    ctx.document.addEventListener = () => {};
    ctx.Date = class extends Date { static now() { return 1000; } };
    ctx.setTimeout = (callback, delay) => { const id = ++sequence; timers.set(id, { callback, delay }); return id; };
    ctx.clearTimeout = id => timers.delete(id);
  } });
  warned = 0;
  return {
    calls, timers, init: () => context.__startupInit(),
    settle: async () => { if (reject) rejectSettings(Error('synthetic storage failure')); else resolveSettings(); for (let i = 0; i < 5; i++) await Promise.resolve(); },
    fire(name, persisted) {
      for (const e of [...(events.get(name) || [])]) {
        if (e.once) context.window.removeEventListener(name, e.callback);
        e.callback({ persisted });
      }
    },
    runTimer() { const item = [...timers][0]; assert.ok(item, 'Expected follow-up timer'); timers.delete(item[0]); item[1].callback(); },
    get observers() { return observerCount; }, get loops() { return loopCount; }, get warned() { return warned; }
  };
}

async function run() {
  for (const timing of ['ready', 'before-resume', 'after-resume']) for (const reject of [false, true]) {
    const h = createStartupHarness({ reject }); h.init();
    if (timing === 'ready') await h.settle();
    h.fire('pagehide', true);
    assert.strictEqual(h.timers.size, 0, 'Suspension must cancel the startup follow-up timer');
    if (timing === 'before-resume') await h.settle();
    if (timing !== 'ready') assert.strictEqual(h.observers, 0, 'Suspended pending startup must not run');
    h.fire('pageshow', true);
    if (timing === 'after-resume') await h.settle();
    assert.strictEqual(h.observers, 1, timing + ': restored startup must create observers');
    assert.strictEqual(h.loops, 1, timing + ': restored startup must start the data loop');
    assert.strictEqual(h.calls.filter(x => x === 'prime').length, 1);
    assert.strictEqual(h.calls.filter(x => x === 'subscribe').length, 1);
    for (let i = 0; i < 2; i++) { h.fire('pagehide', true); h.fire('pageshow', true); }
    assert.strictEqual(h.calls.filter(x => x === 'observer').length, 1, 'Resume must not repeat completed startup');
    assert.strictEqual(h.timers.size, 1, 'Exactly one pending startup follow-up');
    h.runTimer(); assert.strictEqual(h.timers.size, 0);
    h.fire('pagehide', true); h.fire('pageshow', true); assert.strictEqual(h.timers.size, 0);
    assert.strictEqual(h.warned, reject ? 1 : 0);
  }
  for (const beforeSettings of [true, false]) {
    const h = createStartupHarness(); h.init();
    if (!beforeSettings) await h.settle();
    h.fire('pagehide', false); await h.settle(); h.fire('pageshow', true);
    assert.strictEqual(h.observers, beforeSettings ? 0 : 1);
    assert.strictEqual(h.timers.size, 0, 'Destroyed document must not retain follow-up');
  }
  const retry = createStartupHarness({ fault: 'dom' }); retry.init(); await retry.settle();
  assert.strictEqual(retry.observers, 1, 'Existing loadState fallback must recover a partial startup error');
  assert.strictEqual(retry.calls.filter(x => x === 'prime').length, 1);
  const fallback = createStartupHarness({ coordinator: false }); fallback.init(); fallback.fire('pagehide', true); fallback.fire('pageshow', true); await fallback.settle();
  assert.strictEqual(fallback.calls.filter(x => x === 'fetch-fallback').length, 1);
  const resumeError = createStartupHarness({ fault: 'dom' }); resumeError.init(); resumeError.fire('pagehide', true); await resumeError.settle();
  assert.throws(() => resumeError.fire('pageshow', true), /synthetic startup fault/);
  assert.strictEqual(resumeError.observers, 0, 'Failed resume must not be marked completed');
  resumeError.fire('pageshow', true); assert.strictEqual(resumeError.observers, 1);
  resumeError.init(); assert.strictEqual(resumeError.calls.filter(x => x === 'subscribe').length, 1, 'init must not duplicate subscriptions');
  const stale = createStartupHarness(); stale.init(); await stale.settle();
  const oldTimer = [...stale.timers.values()][0].callback;
  stale.fire('pagehide', true); stale.fire('pageshow', true);
  const beforeLate = stale.calls.filter(x => x === 'dom').length;
  oldTimer();
  assert.strictEqual(stale.calls.filter(x => x === 'dom').length, beforeLate, 'Cancelled timer must not act after a later resume');
  stale.runTimer(); assert.strictEqual(stale.calls.filter(x => x === 'dom').length, beforeLate + 1);
  console.log('Startup lifecycle tests passed (delayed settings, rejection, repeat resume, final leave, follow-up and partial errors).');
}
module.exports = { createStartupHarness, run };
if (require.main === module) run().catch(error => { console.error(error); process.exitCode = 1; });
