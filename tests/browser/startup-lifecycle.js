'use strict';

const assert = require('assert');
const { evaluate } = require('./harness/cdp-client');

module.exports = async function runStartupLifecycleAssertions({ client, readTestScript }) {
  const manifest = JSON.parse(readTestScript('manifest.json'));
  const files = manifest.content_scripts.find(entry => entry.js?.includes('src/bosun/content.js')).js.filter(file => file.startsWith('src/'));
  const sources = files.map(file => {
    let source = readTestScript(file);
    if (file === 'src/bosun/content.js') {
      const anchor = "  if (document.readyState === 'loading')";
      assert.strictEqual(source.split(anchor).length, 2);
      source = source.replace(anchor, `
        const lifecycleCalls = { observer: 0, data: 0 };
        const lifecycleObserver = startObserver, lifecycleData = startDataRefreshLoop;
        startObserver = (...args) => { lifecycleCalls.observer++; return lifecycleObserver(...args); };
        startDataRefreshLoop = (...args) => { lifecycleCalls.data++; return lifecycleData(...args); };
        globalThis.__startupBrowser = () => ({ observerStarted, ready: markerSettingsReady,
          generation: markerPresentationLifecycle, role: refreshCoordinatorApi?.getRole?.(), calls: { ...lifecycleCalls } });
      ` + anchor);
    }
    return [file, source];
  });
  const results = await evaluate(client, `(${(async function (sources) {
    const results = [];
    for (const timing of ['ready', 'before-resume', 'after-resume', 'destroyed']) for (const rejected of [false, true]) {
      const frame = document.createElement('iframe'); frame.src = '/';
      await new Promise(resolve => { frame.onload = resolve; document.body.appendChild(frame); });
      const win = frame.contentWindow, doc = frame.contentDocument;
      doc.body.innerHTML = '<main><div ts-ack-group="schedule.Groups.NeedAck"><div class="panel-group"></div></div><div ts-ack-group="schedule.Groups.Acknowledged"><div class="panel-group"></div></div></main>';
      const observers = new Set();
      const NativeObserver = win.MutationObserver;
      win.MutationObserver = class extends NativeObserver {
        constructor(callback) { super(callback); this.active = false; observers.add(this); }
        observe(...args) { super.observe(...args); this.active = true; }
        disconnect() { super.disconnect(); this.active = false; }
      };
      const stored = {}, subscriptions = new Set();
      win.chrome = { runtime: { lastError: null, getURL: file => win.location.origin + '/' + file }, storage: {
        local: {
          get(keys, callback) { callback(Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(key => [key, stored[key]]))); },
          set(values, callback) { Object.assign(stored, values); callback?.(); },
          remove(keys, callback) { for (const key of Array.isArray(keys) ? keys : [keys]) delete stored[key]; callback?.(); }
        },
        onChanged: { addListener(fn) { subscriptions.add(fn); }, removeListener(fn) { subscriptions.delete(fn); } }
      } };
      win.BosunHelperLocalConfig = { bosunHosts: [win.location.host] };
      win.BroadcastChannel = class { addEventListener() {} removeEventListener() {} postMessage() {} close() {} };
      let resolveSettings, rejectSettings, requests = 0;
      const pending = new Promise((resolve, reject) => { resolveSettings = resolve; rejectSettings = reject; });
      win.fetch = async () => { requests++; return new win.Response(JSON.stringify({ Groups: { NeedAck: [], Acknowledged: [] } }), { status: 200 }); };
      for (const [file, source] of sources) {
        win.eval(source);
        if (file === 'src/settings/settings.js') {
          const api = win.BosunHelperSettings, snapshot = JSON.parse(JSON.stringify(api.DEFAULTS));
          for (const name of Object.keys(snapshot.features)) snapshot.features[name] = false;
          win.BosunHelperSettings = { ...api, DEFAULTS: snapshot, createSettingsStore: () => ({
            start: () => pending, getSnapshot: () => snapshot, subscribe: () => () => {}
          }) };
        }
      }
      const drain = () => new Promise(resolve => setTimeout(resolve, 35));
      const settle = async () => { if (rejected) rejectSettings(Error('synthetic settings failure')); else resolveSettings(); await drain(); };
      if (timing === 'ready') await settle();
      win.dispatchEvent(new win.PageTransitionEvent('pagehide', { persisted: timing !== 'destroyed' }));
      if (timing === 'before-resume') await settle();
      const suspended = win.__startupBrowser();
      const suspendedObservers = [...observers].filter(o => o.active).length;
      win.dispatchEvent(new win.PageTransitionEvent('pageshow', { persisted: true }));
      if (timing === 'after-resume' || timing === 'destroyed') await settle();
      await drain();
      const first = win.__startupBrowser();
      const firstObservers = [...observers].filter(o => o.active).length;
      for (let i = 0; i < 2; i++) {
        win.dispatchEvent(new win.PageTransitionEvent('pagehide', { persisted: true }));
        win.dispatchEvent(new win.PageTransitionEvent('pageshow', { persisted: true }));
        await drain();
      }
      results.push({ timing, rejected, suspended, first, final: win.__startupBrowser(), firstObservers,
        suspendedObservers, finalObservers: [...observers].filter(o => o.active).length, requests });
      win.dispatchEvent(new win.PageTransitionEvent('pagehide', { persisted: false }));
      results.at(-1).destroyedObservers = [...observers].filter(o => o.active).length;
      for (const observer of observers) observer.disconnect();
      frame.remove();
    }
    return results;
  }).toString()})(${JSON.stringify(sources)})`);
  for (const row of results) {
    assert.strictEqual(row.first.ready, true);
    assert.strictEqual(row.suspendedObservers, 0, 'Pagehide must disconnect DOM observers');
    assert.strictEqual(row.destroyedObservers, 0, 'Final leave must disconnect DOM observers');
    if (row.timing === 'destroyed') {
      assert.strictEqual(row.final.observerStarted, false);
      assert.strictEqual(row.final.calls.observer, 0);
    } else {
      if (row.timing !== 'ready') assert.strictEqual(row.suspended.observerStarted, false);
      assert.strictEqual(row.final.observerStarted, true);
      assert.strictEqual(row.final.calls.observer, 1);
      assert.strictEqual(row.final.calls.data, 1);
      assert.ok(row.firstObservers >= 3);
      assert.strictEqual(row.finalObservers, row.firstObservers, 'Repeated restore must not duplicate observers');
    }
  }
  console.log('Startup lifecycle browser regressions passed (settings success/failure, suspend/resume, repeated restore and final leave).');
};
