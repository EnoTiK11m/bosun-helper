'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHarness } = require('./snapshot-state-test');
const root = path.resolve(__dirname, '..');
const fields = ['showSilenced', 'autoRefreshEnabled', 'autoRefreshIdleSeconds', 'userCommentFilterEnabled',
  'acknowledgedCollapseEnabled', 'soundAlertsEnabled', 'diagnosticsEnabled'];
const effects = ['clearToolbarStatus', 'setToolbarStatus', 'applySettingsSnapshot', 'reportDiagnostics',
  'scheduleAutoRefreshReEnable', 'applyVisibility', 'clearAutoRefreshReEnableTimer', 'updateAutoRefreshControls',
  'applyUserCommentFilter', 'updateUserCommentFilterControl', 'applyAcknowledgedCollapse', 'updateAcknowledgedCollapseControl',
  'updateSoundAlertsControl', 'updateDiagnosticsControl'];
const plain = value => JSON.parse(JSON.stringify(value));
const drain = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

function bridgeHarness(source, options = {}) {
  const trace = [], listeners = [], subscribers = [];
  let context, delivery, resolve, reject, faulted = false, snapshot = { schemaVersion: 42, features: {}, preferences: {} };
  const pending = new Promise((yes, no) => { resolve = yes; reject = no; });
  const store = { start() { if (options.startThrows) throw Error('synthetic start'); return pending; },
    getSnapshot: () => snapshot, subscribe: fn => subscribers.push(fn) };
  const record = (name, args = []) => {
    trace.push({ name, args: plain(args.map(value => value?.message ? { error: value.message } : value)),
      state: context?.__settingsBridge ? plain(context.__settingsBridge.read()) : null });
    if (name === options.fault && !faulted) { faulted = true; throw Error('synthetic ' + name); }
  };
  const anchor = "  if (document.readyState === 'loading')";
  assert.equal(source.split(anchor).length, 2);
  source = source.replace(anchor, effects.map(name => `    ${name} = (...args) => __settingsEffect(${JSON.stringify(name)}, args);`).join('\n') + `
    globalThis.__settingsBridge = {
      loadState, installStorageChangeTracking,
      read: () => ({ ${fields.join(', ')} }),
      snapshot: () => settingsSnapshot,
      store: () => settingsStore,
      replaceSnapshot: value => { settingsSnapshot = value; }
    };
  ` + anchor);
  createHarness(source, { configureContext(ctx) {
    context = ctx; ctx.__settingsEffect = record;
    ctx.console.warn = (...args) => record('warn', args);
    const storage = { get(keys, callback) {
      record('get', [keys]);
      if (options.getThrows) throw Error('synthetic get');
      if (options.delayed) delivery = callback;
      else callback(options.values || {});
    }, set(values, callback) { record('set', [values]); if (options.setThrows) throw Error('synthetic set'); callback?.(); } };
    ctx.chrome = { runtime: { lastError: options.lastError ? { message: 'synthetic read' } : null },
      storage: { local: options.noStorage ? null : storage, onChanged: { addListener(fn) { record('add'); listeners.push(fn); } } } };
    if (options.realSchema) vm.runInNewContext(fs.readFileSync(path.join(root, 'src/settings/settings.js'), 'utf8'), ctx);
    else if (options.primary) ctx.BosunHelperSettings = { DEFAULTS: snapshot, createSettingsStore: () => store };
  } });
  trace.length = 0;
  return { trace, listeners, subscribers, api: context.__settingsBridge, store,
    load: () => context.__settingsBridge.loadState(() => record('callback')),
    deliver: value => delivery(value), settle: async failed => { if (failed) reject(Error('synthetic start')); else resolve(); await drain(); },
    emit: (changes, area = 'local') => { for (const fn of listeners) fn(changes, area); },
    setSnapshot(value) { snapshot = value; }, context };
}

async function runCases(source) {
  const results = [];
  const save = (name, h) => results.push({ name, trace: plain(h.trace), state: plain(h.api.read()), snapshot: plain(h.api.snapshot()) });
  for (const options of [{}, { noStorage: true }, { getThrows: true }, { lastError: true },
    { values: { bosunShowSilenced: 'truthy', bosunAutoRefreshEnabled: false, bosunAutoRefreshIdleSeconds: '5000',
      bosunNoUserCommentFilterEnabled: true, bosunAcknowledgedCollapseEnabled: true,
      bosunSoundAlertsEnabled: false, bosunDiagnosticsEnabled: true } },
    { values: { bosunDiagnosticsEnabled: true }, setThrows: true }]) {
    const h = bridgeHarness(source, options); h.load();
    assert.equal(h.trace.filter(e => e.name === 'callback').length, 1);
    if (!options.noStorage && !options.getThrows) assert.equal(h.trace.find(e => e.name === 'get').args[0].length, 7);
    save('legacy-' + results.length, h);
  }
  const delayed = bridgeHarness(source, { delayed: true }); delayed.load();
  assert.equal(delayed.trace.some(e => e.name === 'callback'), false);
  delayed.deliver({ bosunAutoRefreshEnabled: false, bosunAutoRefreshIdleSeconds: -10 });
  assert.equal(delayed.api.read().autoRefreshIdleSeconds, 10);
  assert.equal(delayed.api.read().autoRefreshEnabled, false); save('delayed', delayed);
  for (const failed of [false, true]) {
    const h = bridgeHarness(source, { primary: true }); h.api.installStorageChangeTracking(); h.load();
    assert.equal(h.listeners.length, 0); assert.equal(h.subscribers.length, 1);
    h.api.replaceSnapshot({ synthetic: 'late fallback' });
    h.setSnapshot({ synthetic: 'late store' }); await h.settle(failed);
    assert.equal(h.trace.filter(e => e.name === 'callback').length, 1);
    assert.equal(h.trace.find(e => e.name === 'applySettingsSnapshot').args[0].synthetic, failed ? 'late fallback' : 'late store');
    h.subscribers[0]({ synthetic: 'new' }, { synthetic: 'old' }, ['synthetic']); save('primary-' + failed, h);
  }
  const sync = bridgeHarness(source, { primary: true, startThrows: true });
  assert.throws(sync.load, /synthetic start/); save('sync-start-throws', sync);
  const changes = { bosunShowSilenced: { newValue: true }, bosunAutoRefreshEnabled: { newValue: false },
    bosunAutoRefreshIdleSeconds: { newValue: '125' }, bosunNoUserCommentFilterEnabled: { newValue: true },
    bosunAcknowledgedCollapseEnabled: { newValue: true }, bosunSoundAlertsEnabled: { newValue: false },
    bosunDiagnosticsEnabled: { newValue: true } };
  const h = bridgeHarness(source); h.api.installStorageChangeTracking();
  h.emit(changes, 'sync'); assert.equal(h.api.read().showSilenced, false);
  h.emit(changes); assert.equal(h.api.read().autoRefreshIdleSeconds, 125);
  assert.equal(h.api.read().diagnosticsEnabled, true, 'Legacy changed event preserves its existing policy');
  h.emit({ bosunAutoRefreshEnabled: {} }); assert.equal(h.api.read().autoRefreshEnabled, true);
  h.api.installStorageChangeTracking(); assert.equal(h.listeners.length, 2, 'Do not add new installer idempotency');
  save('legacy-changes', h);
  const partial = bridgeHarness(source, { fault: 'applyVisibility' }); partial.api.installStorageChangeTracking();
  assert.throws(() => partial.emit(changes), /synthetic applyVisibility/);
  assert.equal(partial.api.read().showSilenced, true); assert.equal(partial.api.read().autoRefreshEnabled, true);
  save('partial-change-error', partial);
  for (const noStorage of [false, true]) {
    const real = bridgeHarness(source, { realSchema: true, noStorage, values: { bosunSettingsSchemaVersion: 99 } });
    real.api.installStorageChangeTracking(); real.load();
    for (let i = 0; i < 100; i++) await Promise.resolve();
    assert.equal(real.trace.filter(e => e.name === 'callback').length, 1);
    assert.equal(real.api.snapshot().schemaVersion, real.context.BosunHelperSettings.SCHEMA_VERSION);
    assert.equal(real.trace.some(e => e.name === 'set'), false, 'Unavailable storage/future schema must not be downgraded');
    save('real-schema-' + noStorage, real); real.api.store().destroy();
  }
  return results;
}

if (require.main === module) (async () => {
  const host = {};
  for (const name of ['chrome', 'document', 'setTimeout', 'fetch']) Object.defineProperty(host, name, { get() { throw Error('Unexpected implicit dependency'); } });
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src/settings/settings-compat.js'), 'utf8'), host);
  const api = host.BosunHelperSettingsCompat;
  const first = api.createFallbackSnapshot(), second = api.createFallbackSnapshot();
  first.features.copyButtons = false; assert.equal(second.features.copyButtons, true);
  assert.equal(second.schemaVersion, 1); assert.equal(Object.keys(second.features).length, 12);
  api.createSettingsCompatibility(new Proxy({}, { get: () => undefined }));
  const results = await runCases(fs.readFileSync(path.join(root, 'src/bosun/content.js'), 'utf8'));
  console.log(`Settings compatibility tests passed (${results.length} legacy/primary/async/error traces, inert factory and isolated defaults).`);
})().catch(error => { console.error(error); process.exitCode = 1; });

module.exports = { runCases, bridgeHarness };
