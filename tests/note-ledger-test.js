'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const context = vm.createContext({ Date, Map, Set, URL, setTimeout, clearTimeout });
vm.runInContext(fs.readFileSync(path.join(root, 'src/shared/note-ledger.js'), 'utf8'), context);
const api = context.BosunHelperNoteLedger;
vm.runInContext(fs.readFileSync(path.join(root, 'src/bosun/note-action-state.js'), 'utf8'), context);
const createState = options => context.BosunHelperNoteActionState.createNoteActionState(options);
function actionRaw(clock, id = 1, origin = 'https://bosun.example.test', status = 'pending', readOffset = 90) {
  const empty = { known: true, total: 0, active: 0, timesKnown: true, maxAll: null, maxActive: null };
  const positive = { known: true, total: 1, active: 1, timesKnown: true, maxAll: [0, 0, 1], maxActive: [0, 0, 1] };
  return JSON.stringify({ version: 2, origin, savedAt: clock, contexts: [], actions: [[String(id), 'synthetic.action{node=' + id + '}',
    clock - 300, 'note', 'source-' + id, 1, clock - 200, clock - 100, status, status === 'confirmed' ? 'present' : 'absent', status === 'confirmed',
    empty, status === 'pending' ? -1 : clock - readOffset, status === 'pending' ? -1 : clock - readOffset + 10,
    status === 'pending' ? null : status === 'confirmed' ? positive : empty, clock - 350, clock - 300, -1]] });
}
const makeRaw = observedAt => JSON.stringify({ version: 2, noteState: { version: 1, observedAt }, maps: {} });
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

async function storeCases() {
  let value, clock = 1000000, writes = 0, fail = false;
  const options = { now: () => clock, validate: v => v.version === 2,
    read: async () => value, write: async (_key, next) => { if (fail) throw Error('synthetic write'); value = next; writes++; } };
  const store = api.createStore(options);
  assert.equal((await store.request('https://a.example.test', makeRaw(clock))).changed, true);
  assert.equal((await store.request('https://a.example.test', makeRaw(clock - 1))).changed, false);
  assert.equal(writes, 1, 'Late old writer must not overwrite the newer observation');
  const newest = makeRaw(++clock), newer = store.request('https://a.example.test', newest);
  const older = store.request('https://a.example.test', makeRaw(clock - 1));
  await Promise.all([newer, older]);
  assert.equal((await store.request('https://a.example.test')).raw, newest);
  const restarted = api.createStore(options);
  assert.equal((await restarted.request('https://a.example.test')).raw, newest, 'Worker restart must recover persisted state');
  const incomplete = JSON.parse(makeRaw(++clock)); incomplete.noteState.truncated = true;
  assert.equal((await store.request('https://a.example.test', JSON.stringify(incomplete))).reason, 'incomplete');
  assert.equal((await store.request('https://a.example.test')).raw, newest, 'Partial replacement must not erase known expectations');
  for (let i = 0; i < 6; i++) await store.request('https://site' + i + '.example.test', makeRaw(++clock));
  assert.equal(value.entries.length, 4); assert.equal((await store.request('https://a.example.test')).raw, null);
  assert.equal((await store.request('https://x.example.test', 'x'.repeat(api.MAX_RAW + 1))).ok, false);
  assert.equal((await store.request('https://x.example.test', makeRaw(clock + 1))).ok, false);
  fail = true; assert.equal((await store.request('https://x.example.test', makeRaw(++clock))).ok, false);
  fail = false; assert.equal((await store.request('https://x.example.test', makeRaw(++clock))).ok, true);
  const supported = value; value = { version: 2, entries: [] };
  assert.equal((await store.request('https://x.example.test', makeRaw(clock))).ok, false);
  assert.equal(value.version, 2, 'An older worker must not reset a future storage schema'); value = supported;
  clock += 600001; assert.equal((await store.request('https://x.example.test')).raw, null); assert.equal(value.entries.length, 0);
  let release;
  const blocked = api.createStore({ ...options, read: () => new Promise(resolve => { release = resolve; }) });
  const pending = Array.from({ length: 16 }, () => blocked.request('https://x.example.test'));
  await settle(); assert.equal((await blocked.request('https://x.example.test')).reason, 'busy');
  // Каждый запрос завершает чтение до допуска следующего; память очереди ограничена.
  for (let i = 0; i < 16; i++) { release(null); await settle(); }
  await Promise.all(pending);
}

async function clientCases() {
  const calls = [], restored = [], errors = [];
  let run = true, owner = true;
  const runtime = { lastError: null, sendMessage(message, callback) { calls.push({ message, callback }); } };
  const client = api.createClient({ getRuntime: () => runtime, canRun: () => run, canPublish: () => owner,
    restore: value => restored.push(value), reportDiagnostics: (...args) => errors.push(args) });
  assert.equal(calls.length, 0); client.publish('before start'); assert.equal(calls.length, 0);
  const first = client.start(); client.stop(); const second = client.start();
  calls[0].callback({ ok: true, raw: 'old' }); await first; assert.equal(restored.length, 0);
  calls[1].callback({ ok: true, raw: 'new' }); await second; assert.deepEqual(restored, ['new']);
  client.publish('a'); client.publish('b'); client.publish('c'); assert.equal(calls.length, 3);
  calls[2].callback({ ok: true }); await settle(); assert.equal(calls[3].message.raw, 'c');
  client.publish('late'); owner = false; calls[3].callback({ ok: true }); await settle(); assert.equal(calls.length, 4);
  owner = true; client.publish('d'); runtime.lastError = { message: 'synthetic private error' };
  calls[4].callback(); runtime.lastError = null; await settle(); assert.equal(errors.length, 1);
  assert.equal(JSON.stringify(errors).includes('private'), false);
  client.stop(); run = false; await client.start(); assert.equal(calls.length, 5);
  const unavailable = api.createClient({ getRuntime() { throw Error('synthetic'); }, canRun: () => true,
    canPublish: () => true, restore() { throw Error('Unexpected restore'); } });
  await unavailable.start(); unavailable.stop();
  const broken = api.createClient({ getRuntime: () => runtime, canRun() { throw Error('synthetic'); },
    canPublish: () => true, restore() { throw Error('Unexpected restore'); } });
  await broken.start(); broken.stop();
  const burst = []; let automaticReads = false;
  const bounded = api.createClient({ getRuntime: () => ({ sendMessage(message, callback) {
    burst.push({ message, callback }); if (automaticReads && message.operation === 'read') callback({ ok: true, raw: null });
  } }), canRun: () => true, canPublish: () => true, restore() {} });
  void bounded.start();
  for (let i = 0; i < 10; i++) { bounded.stop(); void bounded.start(); }
  assert.equal(burst.filter(v => v.message.operation === 'read').length, 1, 'Lifecycle changes must not accumulate native reads');
  burst[0].callback({ ok: true, raw: null }); await settle();
  assert.equal(burst.length, 2); burst[1].callback({ ok: true, raw: null }); await settle();
  automaticReads = true; bounded.publish('first');
  for (let i = 0; i < 10; i++) { bounded.stop(); void bounded.start(); bounded.publish('latest-' + i); }
  assert.equal(burst.filter(v => v.message.operation === 'write').length, 1, 'Lifecycle changes must not accumulate native writes');
  burst.find(v => v.message.operation === 'write').callback({ ok: true }); await settle();
  assert.equal(burst.filter(v => v.message.operation === 'write').length, 2);
  assert.equal(burst.filter(v => v.message.operation === 'write')[1].message.raw, 'latest-9');
  burst.filter(v => v.message.operation === 'write')[1].callback({ ok: true }); await settle(); bounded.stop();
}

async function workerCases() {
  const data = {}, listeners = [];
  const worker = vm.createContext({ Date, Map, Set, URL, setTimeout, clearTimeout, chrome: {
    runtime: { id: 'synthetic-extension', lastError: null, onMessage: { addListener: fn => listeners.push(fn) } },
    storage: { local: { get(keys, callback) { callback(Object.fromEntries(keys.map(k => [k, data[k]]))); },
      set(values, callback) { Object.assign(data, values); callback(); } } }
  } });
  const imports = [];
  worker.importScripts = (...files) => { for (const file of files) {
    imports.push(path.posix.normalize(path.posix.join('src/background', file)));
    if (file === '../../config.js') worker.BosunHelperLocalConfig = { bosunHosts: ['bosun.example.test'] };
    else vm.runInContext(fs.readFileSync(path.resolve(root, 'src/background', file), 'utf8'), worker);
  } };
  vm.runInContext(fs.readFileSync(path.join(root, 'src/background/note-ledger-worker.js'), 'utf8'), worker);
  assert.deepEqual(imports, [...require('../scripts/manifest-contract').LEDGER_IMPORTS]);
  assert.equal(listeners.length, 1);
  const sender = { id: 'synthetic-extension', frameId: 0, tab: { id: 1 }, url: 'https://bosun.example.test/' };
  const invoke = (message, source = sender) => new Promise(resolve => listeners[0](message, source, resolve));
  const protocol = api.PROTOCOL;
  for (const source of [{ ...sender, id: 'other' }, { ...sender, frameId: 1 }, { ...sender, tab: null },
    { ...sender, url: 'https://grafana.example.test/' }, { ...sender, url: 'http://bosun.example.test/' }]) {
    assert.equal((await invoke({ protocol, operation: 'read' }, source)).ok, false);
  }
  assert.equal(Object.keys(data).length, 0, 'Rejected senders must not touch storage');
  const maps = Object.fromEntries(require('./snapshot-state-test').cacheMaps.map(name => [name, []]));
  const raw = JSON.stringify({ version: 2, savedAt: Date.now(), maps,
    noteState: { version: 1, observedAt: Date.now(), truncated: false, entries: [['id:1', 'absent', 'warning']] } });
  assert.equal((await invoke({ protocol, operation: 'write', raw })).ok, true);
  assert.equal((await invoke({ protocol, operation: 'read' })).raw, raw);
  for (const patch of [{ RawRuleConf: 'synthetic forbidden content' }, { noteState: { version: 2 } }, { maps: { ...maps, unexpected: [] } }]) {
    assert.equal((await invoke({ protocol, operation: 'write', raw: JSON.stringify({ ...JSON.parse(raw), ...patch }) })).ok, false);
  }
  assert.equal((await invoke({ protocol, operation: 'write' })).ok, false);
  assert.equal((await invoke({ protocol, operation: 'read' })).raw, raw);
  listeners[0]({ protocol, operation: 'read' }, sender, () => { throw Error('synthetic closed channel'); });
  await settle();
  const actionProtocol = api.ACTION_PROTOCOL, action = actionRaw(Date.now());
  assert.equal((await invoke({ protocol: actionProtocol, operation: 'write', raw: action })).ok, true);
  assert.equal(JSON.parse((await invoke({ protocol: actionProtocol, operation: 'read' })).raw).actions.length, 1);
  assert.equal((await invoke({ protocol: actionProtocol, operation: 'read', raw: action })).ok, false);
  assert.equal((await invoke({ protocol: actionProtocol, operation: 'read' }, { ...sender, frameId: 1 })).ok, false);
  assert.equal((await invoke({ protocol: actionProtocol, operation: 'write', raw: actionRaw(Date.now(), 2, 'https://other.example.test') })).ok, false);
  const contextProtocol = api.CONTEXT_PROTOCOL;
  const contextRaw = JSON.stringify({ version: 1, origin: 'https://bosun.example.test', observedAt: Date.now(),
    requestStartedAt: Date.now() - 10, conflicted: false, truncated: false, contexts: [] });
  assert.equal((await invoke({ protocol: contextProtocol, operation: 'write', raw: contextRaw })).ok, true);
  assert.equal((await invoke({ protocol: contextProtocol, operation: 'write', raw: contextRaw, resolved: action })).ok, true);
  const pairedSnapshot = JSON.stringify(data);
  assert.equal((await invoke({ protocol: contextProtocol, operation: 'write', raw: contextRaw, resolved: '{"version":3}' })).ok, false);
  assert.equal(JSON.stringify(data), pairedSnapshot, 'Invalid combined write changed worker storage');
  for (const message of [
    { protocol: contextProtocol, operation: 'read', resolved: action },
    { protocol: actionProtocol, operation: 'write', raw: action, resolved: action },
    { protocol: contextProtocol, operation: 'write', raw: contextRaw, resolved: null }
  ]) assert.equal((await invoke(message)).ok, false);
  assert.equal(JSON.parse((await invoke({ protocol: contextProtocol, operation: 'read' })).raw).version, 1);
  const stateRead = await invoke({ protocol: contextProtocol, operation: 'read-state' });
  assert.equal(stateRead.ok, true, 'Worker rejected the atomic startup state read');
  assert.equal(stateRead.unavailable, false);
  assert.equal(stateRead.raw, (await invoke({ protocol: contextProtocol, operation: 'read' })).raw);
  assert.equal(typeof stateRead.actions, 'string');
  for (const message of [
    { protocol: actionProtocol, operation: 'read-state' },
    { protocol: contextProtocol, operation: 'read-state', raw: contextRaw },
    { protocol: contextProtocol, operation: 'read-state', startedAt: 0 },
    { protocol: contextProtocol, operation: 'read-state', pending: [] },
    { protocol: contextProtocol, operation: 'read-state', resolved: action }
  ]) assert.equal((await invoke(message)).ok, false, 'Invalid startup read bypassed sender/schema validation');
  const contextAt = JSON.parse(contextRaw).observedAt;
  const earlier = await invoke({ protocol: contextProtocol, operation: 'read-before', startedAt: contextAt });
  assert.equal(earlier.ok, true);
  assert.equal(JSON.parse(earlier.raw).observedAt, contextAt);
  for (const message of [
    { protocol: contextProtocol, operation: 'read-before' },
    { protocol: contextProtocol, operation: 'read-before', startedAt: contextAt, raw: contextRaw },
    { protocol: contextProtocol, operation: 'read-before', startedAt: -1 },
    { protocol: contextProtocol, operation: 'read-before', startedAt: '1' },
    { protocol: actionProtocol, operation: 'read-before', startedAt: contextAt },
    { protocol: contextProtocol, operation: 'read', startedAt: contextAt }
  ]) assert.equal((await invoke(message)).ok, false);
  assert.equal((await invoke({ protocol: contextProtocol, operation: 'read-before', startedAt: contextAt }, { ...sender, frameId: 1 })).ok, false);
  assert.equal(JSON.parse((await invoke({ protocol: actionProtocol, operation: 'read' })).raw).actions.length, 1);
  assert.equal((await invoke({ protocol: contextProtocol, operation: 'read', raw: contextRaw })).ok, false);
  assert.equal((await invoke({ protocol: contextProtocol, operation: 'read' }, { ...sender, frameId: 1 })).ok, false);
  assert.equal((await invoke({ protocol: contextProtocol, operation: 'write', raw: contextRaw.replace('bosun.example.test', 'other.example.test') })).ok, false);
  const receiptAt = Date.now(), receipt = JSON.stringify({ version: 2, source: 'c'.repeat(32), sequence: 1, type: 'note',
    ids: [2], keys: ['synthetic.cold{}'], startedAt: receiptAt - 2, completedAt: receiptAt - 1 });
  const pending = await invoke({ protocol: actionProtocol, operation: 'receipt', raw: receipt });
  assert.equal(pending.ok, true); assert.equal(pending.pending, 1); assert.equal(data[api.ACTION_KEY].version, 3);
  const resolved = createState({ origin: 'https://bosun.example.test', now: () => receiptAt });
  resolved.mergeContextLedger(JSON.stringify({ version: 1, origin: 'https://bosun.example.test', observedAt: receiptAt - 10,
    requestStartedAt: receiptAt - 20, conflicted: false, truncated: false, contexts: [['2', 'synthetic.cold{}', 'absent',
      { known: true, total: 0, active: 0, timesKnown: true, maxAll: null, maxActive: null }]] }));
  resolved.accept(JSON.parse(receipt));
  const routed = await invoke({ protocol: actionProtocol, operation: 'receipt', raw: receipt, resolved: JSON.stringify(resolved.exportLedger()) });
  assert.equal(routed.ok, true); assert.equal(routed.pending, 0);
  assert.equal(JSON.parse(routed.raw).actions[0][2], receiptAt - 10, 'Worker did not forward the resolved native ledger atomically');
  for (const message of [
    { protocol: contextProtocol, operation: 'receipt', raw: receipt },
    { protocol: actionProtocol, operation: 'receipt' },
    { protocol: actionProtocol, operation: 'receipt', raw: receipt, extra: true },
    { protocol: actionProtocol, operation: 'receipt', raw: receipt, resolved: null }
  ]) assert.equal((await invoke(message)).ok, false);
  assert.equal((await invoke({ protocol: actionProtocol, operation: 'receipt', raw: receipt }, { ...sender, frameId: 1 })).ok, false);
  assert.equal((await invoke({ protocol, operation: 'read' })).raw, raw, 'Action storage changed the original marker ledger');
}
async function actionStoreCases() {
  let clock = 1000000, value, writes = 0, fail = false;
  const options = { createState, now: () => clock, read: async key => { assert.equal(key, api.ACTION_KEY); return value; },
    write: async (key, data) => { assert.equal(key, api.ACTION_KEY); if (fail) throw Error('synthetic secret error'); value = data; writes++; } };
  let store = api.createActionStore(options);
  const origin = 'https://bosun.example.test', first = actionRaw(clock), second = actionRaw(clock, 2);
  await Promise.all([store.request(origin, first), store.request(origin, second)]);
  assert.equal(JSON.parse((await store.request(origin)).raw).actions.length, 2, 'Two writers lost a disjoint native fence');
  const before = writes; assert.equal((await store.request(origin, first)).changed, false); assert.equal(writes, before);
  assert.equal((await store.request(origin, actionRaw(clock, 1, origin, 'confirmed'))).ok, true);
  assert.equal((await store.request(origin, actionRaw(clock, 1, origin, 'absent', 50))).ok, true);
  assert.equal((await store.request(origin, actionRaw(clock, 1, origin, 'confirmed', 70))).changed, false, 'An old positive overwrote a later read watermark');
  assert.equal(JSON.parse((await store.request(origin)).raw).actions.find(row => row[0] === '1')[8], 'absent');
  store = api.createActionStore(options);
  assert.equal(JSON.parse((await store.request(origin)).raw).actions.length, 2, 'Worker restart lost native fences');
  const preserved = JSON.stringify(value);
  assert.equal((await store.request(origin, actionRaw(clock, 1, 'https://other.example.test'))).ok, false);
  assert.equal((await store.request(origin, 'x'.repeat(api.MAX_RAW + 1))).ok, false);
  assert.equal(JSON.stringify(value), preserved);
  fail = true; assert.equal((await store.request(origin, actionRaw(clock, 3))).ok, false);
  fail = false; assert.equal((await store.request(origin, actionRaw(clock, 3))).ok, true);
  const supported = value; value = { version: 2, entries: [] };
  assert.equal((await store.request(origin)).ok, false); assert.equal(value.version, 2);
  value = { version: 1, entries: [{ origin, raw: JSON.stringify({ version: 3 }) }] };
  assert.equal((await store.request(origin)).ok, false); assert.equal(JSON.parse(value.entries[0].raw).version, 3);
  value = supported; clock += 600001;
  assert.equal((await store.request(origin)).raw, null); assert.equal(value.entries.length, 0, 'Expired fences were retained in storage');
  for (let i = 0; i < 6; i++) {
    const site = 'https://site' + i + '.example.test'; clock++;
    assert.equal((await store.request(site, actionRaw(clock, 1, site))).ok, true);
  }
  assert.equal(value.entries.length, 4); assert.ok(JSON.stringify(value).length <= api.ACTION_STORAGE_LIMIT);
  value = undefined;
  const many = JSON.parse(actionRaw(clock));
  many.actions = Array.from({ length: 2000 }, (_, index) => {
    const row = JSON.parse(actionRaw(clock, index + 1)).actions[0];
    row[1] = 's{n=' + index + '}'; row[4] = 'a'; row[11] = null; row[15] = null; row[16] = null; return row;
  });
  assert.ok(JSON.stringify(many).length <= api.MAX_RAW);
  assert.equal((await store.request(origin, JSON.stringify(many))).ok, true);
  assert.equal(JSON.parse((await store.request(origin)).raw).actions.length, 2000);
  const full = JSON.stringify(value);
  assert.equal((await store.request(origin, actionRaw(clock, 2001))).reason, 'capacity');
  assert.equal(JSON.stringify(value), full, 'Capacity overflow erased existing fences');
  let release;
  const blocked = api.createActionStore({ ...options, read: () => new Promise(resolve => { release = resolve; }) });
  const requests = Array.from({ length: 16 }, () => blocked.request(origin)); await settle();
  assert.equal((await blocked.request(origin)).reason, 'busy');
  for (let i = 0; i < 16; i++) { release(null); await settle(); }
  await Promise.all(requests);
}
async function startupContextClientCases() {
  const calls = [], restored = [], failures = [], listeners = new Set();
  const runtime = { lastError: null, sendMessage(message, callback) { calls.push({ message, callback }); } };
  const event = { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) };
  const client = api.createActionClient({ getRuntime: () => runtime, getChanges: () => event,
    getOrigin: () => 'https://bosun.example.test', createState, now: () => 1000,
    canRun: () => true, restore() { throw Error('Unpaired startup restore'); },
    restoreContext: (raw, meta) => restored.push({ raw, ...meta }), contextFailed: () => failures.push(true) });
  const starting = client.start();
  assert.equal(calls[0].message.protocol, api.CONTEXT_PROTOCOL, 'Startup still read only the Native ledger');
  assert.equal(calls[0].message.operation, 'read-state');
  calls[0].callback({ ok: true, raw: null, actions: null, unavailable: false, observedAt: 1000, pending: [] }); await starting;
  assert.deepEqual(JSON.parse(JSON.stringify(restored)), [{ raw: null, actions: null, unavailable: false, pending: [] }]);
  const refresh = client.refreshContext();
  const frame = JSON.stringify({ version: 3, origin: 'https://bosun.example.test', observedAt: 100, requestStartedAt: 90,
    conflicted: false, truncated: false, contexts: [] });
  calls.at(-1).callback({ ok: true, raw: frame, actions: null, unavailable: false, observedAt: 1000, pending: [] }); await refresh;
  assert.equal(restored.at(-1).raw, frame);
  const pairedActions = actionRaw(1000), pairedRead = client.refreshContext();
  calls.at(-1).callback({ ok: true, raw: frame, actions: pairedActions, unavailable: false, observedAt: 1000, pending: [] }); await pairedRead;
  assert.equal(restored.at(-1).actions, pairedActions, 'Context/actions were not delivered as one validated snapshot');
  const packet = { version: 2, source: 'a'.repeat(32), sequence: 1, type: 'note', ids: [1], keys: ['synthetic.pending{}'],
    startedAt: 900, completedAt: 950 };
  const withPending = client.refreshContext();
  calls.at(-1).callback({ ok: true, raw: frame, actions: pairedActions, unavailable: false, observedAt: 1000, pending: [packet] });
  assert.equal(await withPending, true);
  assert.equal(JSON.stringify(restored.at(-1).pending), JSON.stringify([packet]));
  assert.ok(Object.isFrozen(restored.at(-1).pending) && Object.isFrozen(restored.at(-1).pending[0]) &&
    Object.isFrozen(restored.at(-1).pending[0].keys), 'Consumer can mutate the unresolved receipt snapshot');
  assert.notEqual(restored.at(-1).pending[0].keys, packet.keys);
  for (const pending of [undefined, null, {}, [packet, packet], [{ ...packet, extra: true }],
    [{ ...packet, source: 'invalid' }], [{ ...packet, keys: [] }], [{ ...packet, keys: ['x', 'x'] }],
    [{ ...packet, keys: Array.from({ length: 2001 }, (_, i) => 'key' + i) }], [{ ...packet, completedAt: 1001 }],
    Array.from({ length: 17 }, (_, i) => ({ ...packet, sequence: i + 1 })),
    Array.from({ length: 16 }, (_, i) => ({ ...packet, sequence: i + 1,
      ids: Array.from({ length: 48 }, (_, i) => i + 1), keys: Array.from({ length: 48 }, (_, j) => String(j) + 'x'.repeat(2000)) })),
    [{ ...packet, keys: Array.from({ length: 2000 }, (_, i) => String(i) + 'x'.repeat(600)) }]]) {
    const before = restored.length, task = client.refreshContext();
    calls.at(-1).callback({ ok: true, raw: frame, actions: pairedActions, unavailable: false, observedAt: 1000, pending });
    assert.equal(await task, false); assert.equal(restored.length, before);
  }
  for (const bad of [{ ok: 1, raw: null, actions: null, unavailable: false }, { ok: true, raw: null, actions: null },
    { ok: true, raw: frame, actions: null, unavailable: true }, { ok: true, raw: '{invalid', actions: null, unavailable: false },
    { ok: true, raw: frame, actions: '{invalid', unavailable: false },
    { ok: true, raw: null, actions: null, unavailable: false, observedAt: 999 },
    { ok: true, raw: null, actions: null, unavailable: false, observedAt: 1001 }]) {
    const before = restored.length, failuresBefore = failures.length, task = client.refreshContext();
    calls.at(-1).callback({ observedAt: 1000, pending: [], ...bad }); await task;
    assert.equal(restored.length, before); assert.equal(failures.length, failuresBefore + 1);
  }
  const old = client.refreshContext(), oldCall = calls.at(-1); client.stop();
  const next = client.start(), newCall = calls.at(-1);
  assert.notEqual(newCall, oldCall, 'A detached context read blocked the restored generation');
  const beforeLate = restored.length;
  oldCall.callback({ ok: true, raw: null, actions: null, unavailable: false, observedAt: 1000, pending: [] }); await old;
  assert.equal(restored.length, beforeLate);
  newCall.callback({ ok: true, raw: null, actions: null, unavailable: true, observedAt: 1000, pending: [] }); await next;
  assert.equal(restored.at(-1).unavailable, true);
  const invalidated = client.refreshContext(), firstRead = calls.at(-1), beforeInvalidated = restored.length;
  const storageValue = { version: 2, entries: [{ origin: 'https://bosun.example.test', raw: null, history: [frame] }] };
  [...listeners][0]({ [api.ACTION_KEY]: { newValue: storageValue } }, 'local');
  firstRead.callback({ ok: true, raw: null, actions: null, unavailable: false, observedAt: 1000, pending: [] }); await invalidated;
  assert.equal(restored.length, beforeInvalidated, 'An invalidated startup read exposed an older empty snapshot');
  assert.notEqual(calls.at(-1), firstRead);
  calls.at(-1).callback({ ok: true, raw: frame, actions: null, unavailable: false, observedAt: 1000, pending: [] }); await settle();
  assert.equal(restored.at(-1).raw, frame);
  const noChange = calls.length;
  [...listeners][0]({ [api.ACTION_KEY]: { newValue: storageValue, oldValue: storageValue } }, 'local');
  assert.equal(calls.length, noChange, 'An unchanged context event caused another read');
  client.stop(); assert.equal(listeners.size, 0);
  const pending = [], callbacks = [], beforeCapacity = calls.length;
  for (let i = 0; i < 16; i++) { pending.push(client.start()); callbacks.push(calls.at(-1).callback); client.stop(); }
  assert.equal(await client.start(), false); assert.equal(calls.length, beforeCapacity + 16, 'Pagehide reset the context IPC budget');
  for (const callback of callbacks) callback({ ok: true, raw: null, actions: null, unavailable: false, observedAt: 1000, pending: [] });
  await Promise.all(pending);
  const recovered = client.refreshContext();
  calls.at(-1).callback({ ok: true, raw: null, actions: null, unavailable: false, observedAt: 1000, pending: [] });
  assert.equal(await recovered, true); client.stop(); assert.equal(listeners.size, 0);
  let brokenClock = true, clockFailures = 0;
  const clockClient = api.createActionClient({ getRuntime: () => runtime, getChanges: () => event,
    getOrigin: () => 'https://bosun.example.test', createState, canRun: () => true,
    now: () => { if (brokenClock) throw Error('synthetic private clock'); return 1000; },
    restoreContext() {}, contextFailed: () => clockFailures++ });
  assert.equal(await clockClient.start(), false); assert.equal(clockFailures, 1);
  brokenClock = false; const clockRecovery = clockClient.refreshContext();
  calls.at(-1).callback({ ok: true, raw: null, actions: null, unavailable: false, observedAt: 1000, pending: [] });
  assert.equal(await clockRecovery, true); clockClient.stop(); assert.equal(listeners.size, 0);
  const ttlRestores = [], ttlClient = api.createActionClient({ getRuntime: () => runtime, getChanges: () => event,
    getOrigin: () => 'https://bosun.example.test', createState, canRun: () => true, now: () => 700001,
    restoreContext: (_raw, metadata) => ttlRestores.push(metadata) });
  const expired = ttlClient.start();
  calls.at(-1).callback({ ok: true, raw: null, actions: null, unavailable: false, observedAt: 700001,
    pending: [{ ...packet, startedAt: 99999, completedAt: 100000 }] });
  assert.equal(await expired, false); assert.equal(ttlRestores.length, 0);
  const boundary = ttlClient.refreshContext();
  calls.at(-1).callback({ ok: true, raw: null, actions: null, unavailable: false, observedAt: 700001,
    pending: [{ ...packet, type: 'ack', startedAt: 100000, completedAt: 100001 }] });
  assert.equal(await boundary, true); assert.equal(ttlRestores[0].pending[0].type, 'ack');
  ttlClient.stop(); assert.equal(listeners.size, 0);
}
async function actionClientCases() {
  let clock = 1000000, run = true, validations = 0;
  const calls = [], restored = [], errors = [], active = new Set();
  const runtime = { lastError: null, sendMessage(message, callback) { calls.push({ message, callback }); } };
  const event = { addListener: fn => active.add(fn), removeListener: fn => active.delete(fn) };
  const client = api.createActionClient({ getRuntime: () => runtime, getChanges: () => event,
    getOrigin: () => 'https://bosun.example.test', createState: options => { validations++; return createState(options); }, canRun: () => run, now: () => clock,
    restore: (raw, metadata) => restored.push({ raw, live: metadata.live }), reportDiagnostics: (...args) => errors.push(args) });
  const packet = raw => ({ version: 1, entries: [{ origin: 'https://bosun.example.test', raw }] });
  const emit = (raw, oldRaw, listener = [...active][0]) => listener({ [api.ACTION_KEY]: {
    newValue: packet(raw), ...(oldRaw ? { oldValue: packet(oldRaw) } : {}) } }, 'local');
  client.publish(actionRaw(clock)); assert.equal(calls.length, 0);
  const first = client.start(), oldListener = [...active][0]; assert.equal(active.size, 1);
  client.stop(); const second = client.start(); assert.equal(active.size, 1); assert.equal(calls.length, 1);
  calls[0].callback({ ok: true, raw: actionRaw(clock) }); await first; await settle();
  assert.equal(restored.length, 0); assert.equal(calls.length, 2);
  calls[1].callback({ ok: true, raw: actionRaw(clock) }); await second; await settle();
  assert.equal(restored[0].live, false);
  emit(actionRaw(clock), null, oldListener); assert.equal(restored.length, 1, 'A detached subscription delivered into a new generation');
  clock += 300; const liveRaw = actionRaw(clock);
  emit(liveRaw); assert.equal(restored.at(-1).live, true);
  const validationsBeforeContext = validations;
  emit(liveRaw, liveRaw);
  assert.equal(validations, validationsBeforeContext, 'Context-only storage update rescanned an unchanged native ledger');
  const before = restored.length, renewed = JSON.parse(liveRaw); renewed.savedAt = ++clock;
  emit(JSON.stringify(renewed), liveRaw); assert.equal(restored.length, before, 'savedAt renewal created a fake native action');
  emit(actionRaw(clock - 500)); assert.equal(restored.at(-1).live, false, 'An old pending fence was promoted by a new storage key');
  const forged = JSON.parse(liveRaw); forged.Message = 'synthetic private value';
  emit(JSON.stringify(forged)); assert.equal(restored.length, before + 1);
  const beforeCorrupt = restored.length;
  [...active][0]({ [api.ACTION_KEY]: { newValue: packet(actionRaw(clock, 2)), oldValue: packet('malformed old value') } }, 'local');
  assert.equal(restored.length, beforeCorrupt + 1, 'Corrupt old storage blocked a fully validated new native fence');
  [...active][0]({ [api.ACTION_KEY]: { newValue: { version: 2, entries: [{ origin: 'https://bosun.example.test', raw: actionRaw(++clock, 3) }] } } }, 'local');
  assert.equal(restored.length, beforeCorrupt + 2, 'Causal wrapper did not deliver its native delta');
  [...active][0]({ [api.ACTION_KEY]: { newValue: { version: 3, entries: [{ origin: 'https://bosun.example.test', raw: actionRaw(++clock, 4) }] } } }, 'local');
  assert.equal(restored.length, beforeCorrupt + 3, 'Receipt wrapper did not deliver its native delta');
  [...active][0]({ [api.ACTION_KEY]: { newValue: { version: 4, entries: [{ origin: 'https://bosun.example.test', raw: actionRaw(++clock, 5) }] } } }, 'local');
  assert.equal(restored.length, beforeCorrupt + 3, 'Unknown wrapper was accepted');
  assert.ok(errors.length > 0); assert.equal(JSON.stringify(errors).includes('private'), false);
  const readsBefore = calls.filter(call => call.message.operation === 'read').length;
  client.publish(liveRaw); client.publish(actionRaw(clock, 2));
  const writesBeforeUrgent = calls.filter(call => call.message.operation === 'write').length;
  client.publish(actionRaw(clock, 3), { urgent: true });
  assert.equal(calls.filter(call => call.message.operation === 'write').length, writesBeforeUrgent + 1,
    'Native persistence waited behind an API update');
  client.stop(); assert.equal(active.size, 0);
  for (const call of calls.filter(call => call.message.operation === 'write')) call.callback({ ok: true });
  await settle(); assert.equal(calls.filter(call => call.message.operation === 'write').length, 2, 'Stop sent a stale queued update');
  assert.equal(calls.filter(call => call.message.operation === 'read').length, readsBefore);
  run = false; client.start(); client.publish(liveRaw, { urgent: true }); assert.equal(active.size, 0);
  run = true; void client.start(); calls.at(-1).callback({ ok: true, raw: null }); await settle();
  const writeStart = calls.length;
  for (let i = 0; i < 20; i++) client.publish(actionRaw(clock, i + 1), { urgent: true });
  assert.equal(calls.length - writeStart, 16, 'Native writes were not bounded');
  client.stop(); for (const call of calls.slice(writeStart)) call.callback({ ok: true }); await settle();
  const unavailable = api.createActionClient({ getRuntime() { throw Error('synthetic private'); }, getChanges: () => event,
    getOrigin: () => '', createState, canRun: () => true, restore() { throw Error('unexpected'); }, reportDiagnostics: (...args) => errors.push(args) });
  await unavailable.start(); unavailable.stop(); assert.equal(active.size, 0);
  const broken = api.createActionClient({ getRuntime: () => ({ get lastError() { throw Error('synthetic private'); },
    sendMessage(_message, callback) { callback({ ok: true, raw: null }); } }), getChanges: () => event,
    getOrigin: () => '', createState, canRun: () => true, restore() { throw Error('unexpected'); }, reportDiagnostics() { throw Error('synthetic private'); } });
  await broken.start(); broken.stop(); assert.equal(active.size, 0);
  assert.equal(JSON.stringify(errors).includes('private'), false);
}
async function reactionContextStoreCases() {
  const origin = 'https://bosun.example.test';
  let clock = 1000000, value, writes = 0;
  const proof = { known: true, total: 1, active: 1, timesKnown: true, maxAll: [0, 0, 1], maxActive: [0, 0, 1] };
  const packet = (section, at) => JSON.stringify({ version: 2, origin, observedAt: at, requestStartedAt: at - 10,
    conflicted: false, truncated: false, contexts: [['1', 'synthetic.reaction{}', 'present', proof,
      section === 'Acknowledged' ? { section } : { section, history: proof }]] });
  const options = { createState, now: () => clock, read: async () => value,
    write: async (_key, next) => { value = JSON.parse(JSON.stringify(next)); writes++; } };
  const store = api.createCausalStore(options), acknowledged = packet('Acknowledged', clock - 100);
  assert.equal((await store.request(origin, acknowledged, 'context')).ok, true);
  const before = packet('NeedAck', clock - 20);
  assert.equal((await store.request(origin, before, 'context')).ok, true);
  const restarted = api.createCausalStore(options), read = await restarted.request(origin, undefined, 'context');
  assert.deepEqual(JSON.parse(read.raw).contexts[0][4], { section: 'NeedAck', history: proof });
  const earlier = await restarted.request(origin, undefined, 'context', clock - 50);
  assert.equal(JSON.parse(earlier.raw).contexts[0][4].section, 'Acknowledged');
  const writeCount = writes; await restarted.request(origin, before, 'context');
  assert.equal(writes, writeCount, 'Repeated epoch context caused redundant storage writes');
  const saved = JSON.stringify(value), malformed = JSON.parse(before); malformed.contexts[0][4].history.extra = 'synthetic';
  assert.equal((await restarted.request(origin, JSON.stringify(malformed), 'context')).reason, 'schema');
  assert.equal(JSON.stringify(value), saved);
  const target = createState({ origin, now: () => clock });
  assert.equal(target.mergeContextLedger(read.raw), true);
  assert.equal(target.getReactionContext({ id: '1', key: 'synthetic.reaction{}' }).section, 'NeedAck');
  assert.equal(target.exportLedger(), null, 'Worker reaction proof created a native Note fence');
  const uncertain = JSON.parse(before); uncertain.version = 3; uncertain.requestStartedAt = clock - 5;
  uncertain.observedAt = clock - 1; uncertain.contexts[0][4].uncertain = true;
  assert.equal((await restarted.request(origin, JSON.stringify(uncertain), 'context')).ok, true);
  const restored = await api.createCausalStore(options).request(origin, undefined, 'context');
  assert.equal(JSON.parse(restored.raw).contexts[0][4].uncertain, true, 'Worker restart lost uncertain reaction provenance');
  const restoredState = createState({ origin, now: () => clock });
  assert.equal(restoredState.mergeContextLedger(restored.raw), true);
  assert.equal(restoredState.getReactionContext({ id: '1', key: 'synthetic.reaction{}' }).uncertain, true);
  const stable = JSON.stringify(value), bad = JSON.parse(restored.raw); bad.contexts[0][4].uncertain = false;
  assert.equal((await restarted.request(origin, JSON.stringify(bad), 'context')).reason, 'schema');
  assert.equal(JSON.stringify(value), stable);
  clock += 600001;
  assert.equal((await restarted.request(origin, undefined, 'context')).raw, null);
  const unavailable = await restarted.request(origin, undefined, 'context-state');
  assert.equal(unavailable.ok, true); assert.equal(unavailable.raw, null); assert.equal(unavailable.unavailable, true);
  assert.equal((await restarted.request(origin, 'unexpected', 'context-state')).reason, 'schema');
  assert.equal((await restarted.request(origin, undefined, 'context-state', 0)).reason, 'schema');
  const emptyState = await api.createCausalStore({ ...options, read: async () => undefined }).request(origin, undefined, 'context-state');
  assert.equal(emptyState.unavailable, false, 'An empty initial store was confused with lost history');
}
async function causalStoreCases() {
  let value, clock = 1000000, fail = false;
  const origin = 'https://bosun.example.test';
  const options = { createState, now: () => clock, read: async () => value, write: async (_key, next) => { if (fail) throw Error('synthetic private'); value = next; } };
  const store = api.createCausalStore(options);
  let readCount = 0, writeCount = 0, nativeValue;
  const nativeOnly = api.createCausalStore({ ...options, read: async () => { readCount++; return nativeValue; },
    write: async (_key, next) => { writeCount++; nativeValue = next; } });
  assert.equal((await nativeOnly.request(origin, actionRaw(clock))).ok, true);
  assert.equal(readCount, 1); assert.equal(writeCount, 1); assert.equal(nativeValue.version, 1);
  await nativeOnly.request(origin); assert.equal(readCount, 2); assert.equal(writeCount, 1, 'Legacy delegation added storage I/O');
  const frame = (start, end, active = 0) => JSON.stringify({ version: 1, origin, observedAt: end, requestStartedAt: start,
    conflicted: false, truncated: false, contexts: [['1', 'synthetic.action{node=1}', active ? 'present' : 'absent',
      { known: true, total: active, active, timesKnown: true, maxAll: active ? [0, 0, 1] : null, maxActive: active ? [0, 0, 1] : null }]] });
  const before = frame(clock - 250, clock - 240, 1), after = frame(clock - 80, clock - 70, 1);
  let pairedValue;
  const pairedStore = api.createCausalStore({ ...options, read: async () => pairedValue,
    write: async (_key, next) => { pairedValue = next; } });
  assert.equal((await pairedStore.request(origin, before, 'context', undefined, actionRaw(clock, 1, origin, 'confirmed'))).ok, true);
  assert.equal(JSON.parse((await pairedStore.request(origin)).raw).actions[0][8], 'absent', 'Combined publication skipped stronger pre-action evidence');
  let separateValue;
  const separateStore = api.createCausalStore({ ...options, read: async () => separateValue,
    write: async (_key, next) => { separateValue = next; } });
  await separateStore.request(origin, before, 'context');
  await separateStore.request(origin, actionRaw(clock, 1, origin, 'confirmed'));
  assert.equal(JSON.stringify(pairedValue), JSON.stringify(separateValue), 'Atomic publication changed the resulting context/actions state');
  const combinedSnapshot = JSON.stringify(pairedValue);
  assert.equal((await pairedStore.request(origin, after, 'context', undefined, '{"version":3}')).ok, false);
  assert.equal(JSON.stringify(pairedValue), combinedSnapshot, 'Failed combined publication partially saved context');
  for (const [raw, kind, beforeAt] of [[undefined, 'context', undefined], [undefined, 'context', clock - 200],
    [actionRaw(clock), 'actions', undefined]]) {
    assert.equal((await pairedStore.request(origin, raw, kind, beforeAt, actionRaw(clock))).ok, false);
    assert.equal(JSON.stringify(pairedValue), combinedSnapshot);
  }
  let queryValue, queryClock = clock;
  const queryOptions = { ...options, now: () => queryClock, read: async () => queryValue,
    write: async (_key, next) => { queryValue = next; } };
  const queryStore = api.createCausalStore(queryOptions);
  await queryStore.request(origin, after, 'context'); await queryStore.request(origin, before, 'context');
  await queryStore.request(origin, actionRaw(clock, 1, origin, 'confirmed'));
  const preAction = await queryStore.request(origin, undefined, 'context', clock - 200);
  assert.equal(preAction.raw, before, 'Cold receipt received a post-action window instead of retained pre-action proof');
  assert.equal(JSON.parse(preAction.actions).actions[0][8], 'absent', 'Pre-action query lost the atomic native ledger');
  assert.equal((await queryStore.request(origin, undefined, 'context', clock - 240)).raw, before);
  assert.equal((await queryStore.request(origin, undefined, 'context', clock - 241)).raw, null);
  assert.equal((await queryStore.request(origin, undefined, 'context')).raw, after, 'Historical query replaced the latest context');
  const [, serialQuery] = await Promise.all([
    queryStore.request(origin, actionRaw(clock, 2)),
    queryStore.request(origin, undefined, 'context', clock - 200),
    queryStore.request(origin, actionRaw(clock, 3))
  ]);
  assert.deepEqual(JSON.parse(serialQuery.actions).actions.map(row => row[0]).sort(), ['1', '2'], 'Historical query crossed a later queued native write');
  assert.equal(JSON.parse((await queryStore.request(origin)).raw).actions.length, 3);
  const queryPreserved = JSON.stringify(queryValue);
  for (const at of [NaN, Infinity, null, -1, '1', clock + 1]) {
    assert.equal((await queryStore.request(origin, undefined, 'context', at)).ok, false);
    assert.equal(JSON.stringify(queryValue), queryPreserved);
  }
  assert.equal((await queryStore.request(origin, undefined, 'actions', clock)).ok, false);
  assert.equal((await queryStore.request(origin, before, 'context', clock)).ok, false);
  for (let i = 0; i < 8; i++) await queryStore.request(origin, frame(clock - 190 + i * 10, clock - 189 + i * 10, 1), 'context');
  assert.equal((await queryStore.request(origin, undefined, 'context', clock - 200)).raw, null, 'Eviction substituted a later window for missing history');
  queryClock += 600001;
  assert.equal((await api.createCausalStore(queryOptions).request(origin, undefined, 'context', clock)).raw, null, 'Expired proof survived restart');
  let normalizedValue, owners = 0;
  const normalizedStore = api.createCausalStore({ ...options, read: async () => normalizedValue,
    write: async (_key, next) => { normalizedValue = next; }, createState: settings => { owners++; return createState(settings); } });
  const unsorted = JSON.parse(before);
  unsorted.contexts.unshift(['2', 'synthetic.action{node=2}', 'absent', JSON.parse(frame(clock - 250, clock - 240)).contexts[0][3]]);
  const canonical = createState({ origin, now: () => clock });
  assert.equal(canonical.mergeContextLedger(JSON.stringify(unsorted)), true);
  assert.equal((await normalizedStore.request(origin, JSON.stringify(unsorted), 'context')).ok, true);
  assert.equal(normalizedValue.entries[0].history[0], JSON.stringify(canonical.exportContextLedger()), 'A new window changed canonical history');
  assert.equal(owners, 2, 'A new window allocated another owner after validation already produced its canonical packet');
  const fragment = JSON.parse(before); fragment.truncated = true;
  assert.equal((await normalizedStore.request(origin, JSON.stringify(fragment), 'context')).ok, true);
  assert.equal(normalizedValue.entries[0].history[0], JSON.stringify(canonical.exportContextLedger()), 'Same-window fragment erased complete history');
  fragment.contexts[0][3].maxActive = [1, 0, 1]; fragment.contexts[0][3].maxAll = [1, 0, 1];
  assert.equal((await normalizedStore.request(origin, JSON.stringify(fragment), 'context')).ok, true);
  assert.equal(JSON.parse(normalizedValue.entries[0].history[0]).conflicted, true, 'A same-window conflict was bypassed');
  const preservedNormalization = JSON.stringify(normalizedValue), invalidFrame = JSON.parse(after);
  invalidFrame.contexts[0][3].active = -1;
  assert.equal((await normalizedStore.request(origin, JSON.stringify(invalidFrame), 'context')).reason, 'schema');
  assert.equal(JSON.stringify(normalizedValue), preservedNormalization, 'Invalid proof changed stored history');
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    value = undefined;
    const operations = [() => store.request(origin, actionRaw(clock, 1, origin, 'confirmed')),
      () => store.request(origin, before, 'context'), () => store.request(origin, after, 'context')];
    for (const i of order) assert.equal((await operations[i]()).ok, true);
    const raw = (await api.createCausalStore(options).request(origin)).raw;
    assert.equal(JSON.parse(raw).actions[0][8], 'absent', 'Worker lost a retained pre-POST proof on restart or arrival order');
    assert.equal(value.version, 2);
  }
  value = undefined;
  await store.request(origin, before, 'context');
  for (let i = 0; i < 8; i++) await store.request(origin, frame(clock - 190 + i * 10, clock - 189 + i * 10, 1), 'context');
  assert.ok(value.entries[0].lost); assert.equal(value.entries[0].history.length, 8);
  await store.request(origin, actionRaw(clock, 1, origin, 'confirmed'));
  assert.equal(JSON.parse((await store.request(origin)).raw).actions[0][8], 'unverified', 'Lost pre-history confirmed an unverified operation');
  const beforeFailure = JSON.stringify(value); fail = true;
  assert.equal((await store.request(origin, actionRaw(clock, 2, origin, 'confirmed'))).reason, 'storage');
  assert.equal(JSON.stringify(value), beforeFailure, 'Failed atomic write mutated its loaded guard array'); fail = false;
  await store.request(origin, frame(clock - 260, clock - 250), 'context');
  assert.equal(JSON.parse((await api.createCausalStore(options).request(origin)).raw).actions[0][8], 'unverified', 'Older retained proof bypassed loss guard');
  await store.request(origin, frame(clock - 240, clock - 230), 'context');
  assert.equal(JSON.parse((await api.createCausalStore(options).request(origin)).raw).actions[0][8], 'confirmed', 'A stronger real pre-POST proof did not resolve the guard');
  value = undefined;
  await store.request(origin, actionRaw(clock, 1, origin, 'confirmed'));
  for (let i = 0; i < 12; i++) await store.request(origin, frame(clock - 90 + i, clock - 89 + i, 1), 'context');
  assert.equal(JSON.parse((await api.createCausalStore(options).request(origin)).raw).actions[0][8], 'confirmed', 'Eviction cancelled an already verified Note');
  assert.equal((await api.createActionStore(options).request(origin)).reason, 'storage', 'An old worker must not erase causal fields');
  let preserved = JSON.stringify(value);
  assert.equal((await store.request(origin, 'x'.repeat(api.MAX_RAW + 1), 'context')).reason, 'schema');
  assert.equal((await store.request(origin, frame(clock + 1, clock + 2), 'context')).reason, 'schema');
  assert.equal(JSON.stringify(value), preserved);
  const saved = value; value = { version: 4, entries: [] };
  assert.equal((await store.request(origin)).reason, 'storage'); assert.equal(value.version, 4);
  value = JSON.parse(JSON.stringify(saved)); value.entries[0].history[0] = JSON.stringify({ version: 2 }); preserved = JSON.stringify(value);
  assert.equal((await store.request(origin)).reason, 'storage'); assert.equal(JSON.stringify(value), preserved); value = saved;
  clock += 600001;
  assert.equal((await store.request(origin)).raw, null); assert.ok(value.entries[0].lost, 'Lost-window metadata vanished before possible delayed fences expired');
  clock += 1200001;
  assert.equal((await store.request(origin, undefined, 'context')).raw, null); assert.equal(value.entries.length, 0);
  for (let i = 0; i < 4; i++) {
    const site = 'https://causal' + i + '.example.test', packet = JSON.parse(frame(clock - 10, clock - 5)); packet.origin = site;
    assert.equal((await store.request(site, JSON.stringify(packet), 'context')).ok, true);
  }
  const fifth = JSON.parse(frame(clock - 10, clock - 5)); fifth.origin = 'https://fifth.example.test'; preserved = JSON.stringify(value);
  assert.equal((await store.request(fifth.origin, JSON.stringify(fifth), 'context')).reason, 'capacity');
  assert.equal(JSON.stringify(value), preserved, 'Origin capacity erased uncertainty metadata');
  value = undefined;
  for (let i = 0; i < 10; i++) {
    const large = JSON.parse(frame(clock - 90 + i, clock - 89 + i));
    large.contexts = Array.from({ length: 300 }, (_, j) => [String(j + 1), 'synthetic.' + 'x'.repeat(1200) + j, 'absent', large.contexts[0][3]]);
    assert.ok(JSON.stringify(large).length <= api.MAX_RAW);
    assert.equal((await store.request(origin, JSON.stringify(large), 'context')).ok, true);
    assert.ok(JSON.stringify(value).length <= api.ACTION_STORAGE_LIMIT);
  }
  assert.ok(value.entries[0].lost); assert.ok(value.entries[0].history.length < 8);
  let release;
  const blocked = api.createCausalStore({ ...options, read: () => new Promise(resolve => { release = resolve; }) });
  const queued = Array.from({ length: 16 }, (_, i) => blocked.request(origin, undefined, i % 2 ? 'context' : 'actions'));
  await settle(); assert.equal((await blocked.request(origin)).reason, 'busy');
  assert.equal((await blocked.request(origin, undefined, 'context', clock)).reason, 'busy', 'Historical reads bypassed the common queue limit');
  for (let i = 0; i < 16; i++) { release(undefined); await settle(); }
  await Promise.all(queued);
  let edgeValue = { version: 2, entries: [{ origin, raw: null, history: [frame(90, 100, 1)] }] }, ticks = 0;
  const edgeRaw = JSON.parse(actionRaw(600100, 1, origin, 'confirmed')), edge = edgeRaw.actions[0];
  edge[2] = 85; edge[6] = 500000; edge[7] = 500100; edge[12] = 500110; edge[13] = 500120; edge[15] = 80; edge[16] = 85;
  const edgeStore = api.createCausalStore({ createState, now: () => 600100 + ticks++, read: async () => edgeValue,
    write: async (_key, next) => { edgeValue = next; } });
  assert.equal((await edgeStore.request(origin, JSON.stringify(edgeRaw))).ok, true);
  assert.equal(JSON.parse(edgeValue.entries[0].raw).actions[0][8], 'absent', 'TTL crossing during decode silently discarded a required pre-action proof');
}
async function nativeReceiptCases() {
  let value, clock = 1000000, fail = false, writes = 0;
  const origin = 'https://bosun.example.test', key = 'synthetic.receipt{}';
  const options = { createState, now: () => clock, read: async () => value,
    write: async (_key, next) => { if (fail) throw Error('synthetic storage failure'); value = next; writes++; } };
  const store = api.createCausalStore(options), source = 'a'.repeat(32);
  const proof = count => ({ known: true, total: count, active: count, timesKnown: true,
    maxAll: count ? [0, 0, count] : null, maxActive: count ? [0, 0, count] : null });
  const frame = (start, end, count = 1) => JSON.stringify({ version: 1, origin, observedAt: end, requestStartedAt: start,
    conflicted: false, truncated: false, contexts: [['1', key, count ? 'present' : 'absent', proof(count)]] });
  const packet = { version: 2, source, sequence: 1, type: 'note', ids: [1], keys: [key], startedAt: clock - 200, completedAt: clock - 100 };
  await store.request(origin, frame(clock - 90, clock - 80), 'context');
  const admitted = await store.request(origin, JSON.stringify(packet), 'receipt');
  assert.equal(admitted.ok, true); assert.equal(admitted.pending, 1); assert.equal(admitted.raw, null);
  assert.equal(value.version, 3);
  assert.equal(JSON.parse((await store.request(origin)).raw || 'null'), null, 'Unknown identity created a native fence');
  const unresolved = await store.request(origin, undefined, 'context-state');
  assert.deepEqual(JSON.parse(JSON.stringify(unresolved.pending)), [packet], 'Cold read omitted an unresolved native receipt');
  const beforeReadWrites = writes;
  assert.equal((await store.request('https://other.example.test', undefined, 'context-state')).pending.length, 0);
  unresolved.pending[0].keys.push('synthetic.mutated{}');
  assert.equal(JSON.stringify((await store.request(origin, undefined, 'context-state')).pending), JSON.stringify([packet]));
  assert.equal(writes, beforeReadWrites, 'Unchanged cold reads rewrote pending receipt storage');
  const admission = value.entries[0].receipts[0].admittedAt;
  clock += 31000;
  const restarted = api.createCausalStore(options);
  assert.equal((await restarted.request(origin, frame(999790, 999795), 'context')).ok, true);
  const native = JSON.parse((await restarted.request(origin)).raw), row = native.actions[0];
  assert.equal(row[0], '1'); assert.equal(row[1], key); assert.equal(row[4], source); assert.equal(row[8], 'pending');
  assert.equal(row[6], packet.startedAt); assert.equal(row[7], packet.completedAt);
  assert.equal(row[15], 999790); assert.equal(row[16], 999795);
  assert.equal(admission, 1000000, 'Delayed resolution renewed admission time');
  assert.equal(value.entries[0].receipts, undefined);
  assert.equal((await restarted.request(origin, undefined, 'context-state')).pending.length, 0);
  const prior = JSON.stringify(value), beforeWrites = writes;
  assert.equal((await restarted.request(origin, JSON.stringify(packet), 'receipt')).ok, false, 'An expired new admission was accepted');
  assert.equal(JSON.stringify(value), prior); assert.equal(writes, beforeWrites);
  clock = packet.completedAt + 600001;
  assert.equal((await restarted.request(origin)).raw, null, 'Native TTL was extended by delayed resolution');
  assert.equal((await restarted.request(origin, JSON.stringify({ ...packet, source: 'bad' }), 'receipt')).ok, false);
  fail = true;
  const fresh = { ...packet, sequence: 2, startedAt: clock - 20, completedAt: clock - 10 };
  const failedSnapshot = JSON.stringify(value);
  assert.equal((await restarted.request(origin, JSON.stringify(fresh), 'receipt')).reason, 'storage');
  assert.equal(JSON.stringify(value), failedSnapshot);
  fail = false; clock = 2000000; value = undefined;
  const current = { ...packet, startedAt: clock - 200, completedAt: clock - 100 };
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    value = undefined;
    const operations = [() => store.request(origin, JSON.stringify(current), 'receipt'),
      () => store.request(origin, frame(clock - 250, clock - 240), 'context'),
      () => store.request(origin, frame(clock - 90, clock - 80), 'context')];
    for (const index of order) assert.equal((await operations[index]()).ok, true);
    const rows = JSON.parse((await api.createCausalStore(options).request(origin)).raw).actions;
    assert.equal(rows.length, 1); assert.equal(rows[0][8], 'pending'); assert.equal(rows[0][16], clock - 240);
  }
  const observed = createState({ origin, now: () => clock, getIdentity: () => ({ id: '1', key }), readHistory: () => proof(1) });
  observed.mergeLedger((await store.request(origin)).raw, { live: true });
  assert.equal(observed.describe({}, 'NeedAck', { hasUserComment: true }, { sourceComplete: true, identityUnique: true,
    requestStartedAt: clock - 70, observedAt: clock - 60 }).status, 'absent', 'A previously existing Note confirmed the new receipt');
  await store.request(origin, JSON.stringify(observed.exportLedger()));
  const negativeSnapshot = JSON.stringify(value), writesBeforeReplay = writes;
  const duplicate = await store.request(origin, JSON.stringify(current), 'receipt');
  assert.equal(duplicate.accepted, 0); assert.equal(duplicate.pending, 0);
  assert.equal(JSON.parse(duplicate.raw).actions[0][8], 'absent', 'Replay reset a confirmed negative read to pending');
  assert.equal(JSON.stringify(value), negativeSnapshot); assert.equal(writes, writesBeforeReplay);
  for (const patch of [{ type: 'ack' }, { completedAt: clock - 99 }, { extra: true }, { source: 'invalid' },
    { version: 1 }, { keys: [key, key] }, { keys: ['x'.repeat(2049)] }, { completedAt: clock + 1 }]) {
    assert.equal((await store.request(origin, JSON.stringify({ ...current, ...patch }), 'receipt')).ok, false);
    assert.equal(JSON.stringify(value), negativeSnapshot);
  }
  const ack = { ...current, sequence: 2, type: 'ack', startedAt: clock - 50, completedAt: clock - 40 };
  assert.equal((await store.request(origin, JSON.stringify(ack), 'receipt')).accepted, 1);
  const late = { ...current, source: 'b'.repeat(32), startedAt: clock - 170, completedAt: clock - 30 };
  assert.equal((await store.request(origin, JSON.stringify(late), 'receipt')).ok, true);
  const winner = JSON.parse((await store.request(origin)).raw).actions[0];
  assert.equal(winner[3], 'ack'); assert.equal(winner[5], 2); assert.equal(winner[17], late.completedAt, 'Late receipt failed to advance the winning floor');

  value = undefined;
  await store.request(origin, frame(clock - 350, clock - 340), 'context');
  const warm = createState({ origin, now: () => clock });
  warm.mergeContextLedger(frame(clock - 250, clock - 240)); warm.accept(current);
  const warmRaw = JSON.stringify(warm.exportLedger());
  const atomicWarm = await store.request(origin, JSON.stringify(current), 'receipt', undefined, warmRaw);
  assert.equal(atomicWarm.ok, true); assert.equal(atomicWarm.pending, 0);
  assert.equal(JSON.parse(atomicWarm.raw).actions[0][2], clock - 240, 'Worker replaced the locally resolved immutable observedAt with older context');
  assert.equal((await store.request(origin, warmRaw)).ok, true, 'Atomic receipt made later warm ledger updates incompatible');
  const warmSnapshot = JSON.stringify(value);
  for (const resolved of [null, '{}', 'x'.repeat(api.MAX_RAW + 1)]) {
    assert.equal((await store.request(origin, JSON.stringify(current), 'receipt', undefined, resolved)).ok, false);
    assert.equal(JSON.stringify(value), warmSnapshot);
  }

  value = undefined; clock = 3000000;
  const bulk = { ...current, ids: Array.from({ length: 48 }, (_, i) => i + 1), keys: Array.from({ length: 48 }, (_, i) => 'synthetic.bulk{node=' + i + '}'),
    startedAt: clock - 200, completedAt: clock - 100 };
  const fragment = (start, end) => JSON.stringify({ version: 1, origin, requestStartedAt: clock - 250, observedAt: clock - 240,
    conflicted: false, truncated: true, contexts: bulk.keys.slice(start, end).map((key, i) => [String(start + i + 1), key, 'absent', proof(0)]) });
  await store.request(origin, fragment(0, 24), 'context');
  const partial = await store.request(origin, JSON.stringify(bulk), 'receipt');
  assert.equal(partial.accepted, 24); assert.equal(partial.pending, 24);
  const partialRead = await api.createCausalStore(options).request(origin, undefined, 'context-state');
  assert.equal(JSON.stringify(partialRead.pending), JSON.stringify([{ ...bulk, keys: bulk.keys.slice(24), ids: bulk.ids.slice(24) }]),
    'Cold read repeated resolved keys or changed the remaining receipt provenance');
  const firstRows = JSON.parse(partial.raw).actions;
  const partialSnapshot = JSON.stringify(value), firstAdmission = value.entries[0].receipts[0].admittedAt;
  // Части принадлежат исходному API-окну, а не новому времени получения сообщения.
  const missing = fragment(24, 48);
  fail = true; clock += 31000;
  assert.equal((await store.request(origin, missing, 'context')).reason, 'storage');
  assert.equal(JSON.stringify(value), partialSnapshot, 'Failed replay mutated stored remaining indices'); fail = false;
  assert.equal((await api.createCausalStore(options).request(origin, missing, 'context')).ok, true);
  const allRows = JSON.parse((await store.request(origin)).raw).actions;
  assert.equal(allRows.length, 48); assert.equal(value.entries[0].receipts, undefined);
  assert.equal((await store.request(origin, undefined, 'context-state')).pending.length, 0);
  assert.deepEqual(allRows.filter(row => Number(row[0]) <= 24), firstRows, 'Late partial replay changed already resolved identities');
  assert.equal(firstAdmission, 3000000);

  value = undefined; clock = 3500000;
  const identityFrame = (start, end, id) => {
    const value = JSON.parse(frame(start, end)); value.contexts[0][0] = id; return JSON.stringify(value);
  };
  const ambiguous = { ...current, ids: [2], startedAt: clock - 200, completedAt: clock - 100 };
  await store.request(origin, identityFrame(clock - 250, clock - 240, '2'), 'context');
  for (let i = 0; i < 8; i++) await store.request(origin, identityFrame(clock - 190 + i * 10, clock - 189 + i * 10, '2'), 'context');
  assert.equal((await store.request(origin, JSON.stringify(ambiguous), 'receipt')).pending, 1);
  await store.request(origin, identityFrame(clock - 260, clock - 255, '1'), 'context');
  assert.equal((await store.request(origin)).raw, null, 'Lost newer proof allowed an older State.Id to claim the native receipt');
  await store.request(origin, identityFrame(clock - 245, clock - 235, '2'), 'context');
  assert.equal(JSON.parse((await store.request(origin)).raw).actions[0][0], '2');

  value = undefined; clock = 3600000;
  const member = 'synthetic.member{}';
  const selectedGroup = { ...current, ids: [1, 3], keys: [key, member],
    startedAt: clock - 200, completedAt: clock - 100 };
  const replacedGroup = JSON.parse(identityFrame(clock - 250, clock - 240, '2'));
  replacedGroup.contexts.push(['3', member, 'absent', proof(0)]);
  assert.equal((await store.request(origin, JSON.stringify(replacedGroup), 'context')).ok, true);
  const guardedGroup = await store.request(origin, JSON.stringify(selectedGroup), 'receipt');
  assert.equal(guardedGroup.accepted, 1);
  assert.deepEqual(JSON.parse(guardedGroup.raw).actions.map(row => row.slice(0, 2)), [['3', member]]);
  const pendingGroup = await api.createCausalStore(options).request(origin, undefined, 'context-state');
  assert.deepEqual(JSON.parse(JSON.stringify(pendingGroup.pending[0].keys)), [key]);
  assert.deepEqual(JSON.parse(JSON.stringify(pendingGroup.pending[0].ids)), [1]);
  // A cached v1 packet cannot be resolved anew, while the other incident's existing fence survives migration.
  const saved = value.entries[0].receipts[0], legacyPacket = JSON.parse(saved.raw);
  delete legacyPacket.ids; legacyPacket.version = 1; saved.raw = JSON.stringify(legacyPacket);
  const upgraded = await api.createCausalStore(options).request(origin, undefined, 'context-state');
  assert.equal(upgraded.pending.length, 0);
  assert.equal(JSON.parse(upgraded.actions).actions[0][0], '3');

  value = undefined; clock = 4000000;
  const orphan = index => JSON.stringify({ ...current, sequence: index, keys: ['synthetic.orphan{node=' + index + '}'],
    startedAt: clock - 20, completedAt: clock - 10 });
  for (let i = 1; i <= 16; i++) assert.equal((await store.request(origin, orphan(i), 'receipt')).pending, 1);
  const fullQueue = JSON.stringify(value);
  assert.equal((await store.request(origin, orphan(17), 'receipt')).reason, 'capacity'); assert.equal(JSON.stringify(value), fullQueue);
  for (const mutate of [saved => { saved.remaining = [1]; }, saved => { saved.admittedAt = clock + 1; },
    saved => { saved.raw = JSON.stringify({ ...JSON.parse(saved.raw), version: 3 }); }]) {
    value = JSON.parse(fullQueue); mutate(value.entries[0].receipts[0]); const bad = JSON.stringify(value);
    assert.equal((await store.request(origin)).reason, 'storage'); assert.equal(JSON.stringify(value), bad);
  }
  value = JSON.parse(fullQueue); clock += 600001;
  assert.equal((await store.request(origin)).raw, null); assert.equal(value.entries.length, 0, 'Expired unresolved receipts were retained');
  assert.equal((await store.request(origin, undefined, 'context-state')).pending.length, 0);

  value = undefined; clock = 5000000;
  for (let i = 0; i < 4; i++) assert.equal((await store.request('https://receipt' + i + '.example.test', orphan(1), 'receipt')).ok, true);
  const originSnapshot = JSON.stringify(value);
  assert.equal((await store.request('https://fifth.example.test', orphan(1), 'receipt')).reason, 'capacity');
  assert.equal(JSON.stringify(value), originSnapshot, 'Origin pressure evicted an unresolved native operation');
  value = undefined;
  const bigKeys = Array.from({ length: 500 }, (_, i) => 'synthetic.' + 'x'.repeat(900) + i);
  for (let i = 1; i <= 2; i++) {
    const large = JSON.stringify({ ...JSON.parse(orphan(i)), keys: bigKeys, ids: bigKeys.map((_, i) => i + 1) }); assert.ok(large.length <= api.MAX_RAW);
    assert.equal((await store.request(origin, large, 'receipt')).ok, true); assert.ok(JSON.stringify(value).length <= api.ACTION_STORAGE_LIMIT);
  }
  const bounded = JSON.stringify(value);
  assert.equal((await store.request(origin, JSON.stringify({ ...JSON.parse(orphan(3)), keys: bigKeys, ids: bigKeys.map((_, i) => i + 1) }), 'receipt')).reason, 'capacity');
  assert.equal(JSON.stringify(value), bounded);
  const largeRead = await store.request(origin, undefined, 'context-state'), delivered = [];
  const client = api.createActionClient({ createState, now: () => clock, canRun: () => true,
    getOrigin: () => origin, getChanges: () => ({ addListener() {}, removeListener() {} }),
    getRuntime: () => ({ sendMessage: (_message, callback) => callback(largeRead) }),
    restoreContext: (_raw, metadata) => delivered.push(metadata.pending) });
  assert.equal(await client.start(), true, 'A valid near-budget backend snapshot was rejected by the client');
  assert.equal(JSON.stringify(delivered[0]), JSON.stringify(largeRead.pending)); client.stop();
}
async function nativeReceiptPairCases() {
  const origin = 'https://bosun.example.test', key = 'synthetic.native-pair{}', source = 'd'.repeat(32);
  const emptyHistory = { known: true, total: 0, active: 0, timesKnown: true, maxAll: null, maxActive: null };
  const frame = JSON.stringify({ version: 1, origin, observedAt: 90, requestStartedAt: 80, conflicted: false,
    truncated: false, contexts: [['1', key, 'absent', emptyHistory]] });
  let cases = 0;
  for (const types of [['note', 'note'], ['note', 'ack'], ['ack', 'note'], ['ack', 'ack']]) {
    for (const order of [[0, 1], [1, 0]]) {
      for (const statuses of [[200, 200], [200, 500], [500, 200], [500, 500], [0, 200], [200, 0]]) {
        for (const equal of [false, true]) {
          let persisted, clock = 95;
          const options = { createState, now: () => clock, read: async () => persisted,
            write: async (_key, value) => { persisted = value; } };
          const store = api.createCausalStore(options);
          await store.request(origin, frame, 'context');
          const receipts = types.map((type, i) => ({ version: 2, type, source, sequence: i + 1,
            ids: [1], keys: [key], startedAt: equal ? 100 : 100 + i, completedAt: equal ? 120 : 120 + order.indexOf(i) }));
          const delivered = [];
          for (const i of order) {
            clock = receipts[i].completedAt;
            // Failed, lost and aborted XHR do not yield a successful native receipt.
            if (statuses[i] !== 200) continue;
            assert.equal((await store.request(origin, JSON.stringify(receipts[i]), 'receipt')).ok, true);
            delivered.push(receipts[i]);
          }
          const restarted = api.createCausalStore(options);
          const saved = (await restarted.request(origin)).raw;
          const label = JSON.stringify({ types, order, statuses, equal });
          if (!delivered.length) assert.equal(saved, null, label);
          else {
            const newest = delivered.find(item => item.sequence === 2) || delivered[0];
            const older = delivered.find(item => item.sequence < newest.sequence);
            const [action] = JSON.parse(saved).actions;
            assert.deepEqual([action[0], action[1], action[3], action[5], action[8], action[17]],
              ['1', key, newest.type, newest.sequence, 'pending', older?.completedAt ?? -1], label);
            const owner = createState({ origin, now: () => clock, getIdentity: entity => entity,
              readHistory: () => emptyHistory });
            assert.equal(owner.mergeLedger(saved, { live: true }), true, label);
            assert.equal(owner.describe({ id: '2', key }, 'NeedAck', {}, { sourceComplete: true }), null, label);
            assert.equal(owner.describe({ id: '1', key }, 'NeedAck', {}, { identityUnique: true, sourceComplete: true,
              requestStartedAt: Math.max(action[7], action[17]), observedAt: clock }).status, 'pending', label);
          }
          cases++;
        }
      }
    }
  }
  let persisted, clock = 95, releaseFirstWrite;
  const options = { createState, now: () => clock, read: async () => persisted, write: async (_key, value) => { persisted = value; } };
  await api.createCausalStore(options).request(origin, frame, 'context');
  const store = api.createCausalStore({ ...options, write: async (_key, value) => {
    if (!releaseFirstWrite) await new Promise(resolve => { releaseFirstWrite = resolve; });
    persisted = value;
  } });
  const send = (sequence, type, completedAt) => store.request(origin,
    JSON.stringify({ version: 2, source, sequence, type, ids: [1], keys: [key], startedAt: 100, completedAt }), 'receipt');
  clock = 120;
  const newest = send(3, 'note', clock);
  await settle();
  assert.equal(typeof releaseFirstWrite, 'function');
  clock = 121; const first = send(1, 'note', clock);
  clock = 122; const middle = send(2, 'ack', clock);
  releaseFirstWrite();
  for (const result of await Promise.all([newest, first, middle])) assert.equal(result.ok, true);
  const refreshed = api.createCausalStore(options);
  const [action] = JSON.parse((await refreshed.request(origin)).raw).actions;
  assert.deepEqual([action[3], action[5], action[8], action[17]], ['note', 3, 'pending', 122],
    'Queued completions during the storage write lost the newest sequence or latest completion');
  console.log(`Native receipt order matrix passed (${cases} pairs, persistent restart and stale history).`);
}

async function nativeReceiptTimingCases() {
  const origin = 'https://bosun.example.test', source = 'f'.repeat(32);
  const raw = clock => JSON.stringify({ version: 2, source, sequence: 1, type: 'note', ids: [1], keys: ['synthetic.timing{}'],
    startedAt: clock - 2, completedAt: clock - 1 });
  const names = ['receipt admission before slow read', 'live flag after slow write', 'clock failure after committed write'];
  const results = await Promise.allSettled([
    (async () => {
      let clock = 8000000, release, value;
      const store = api.createCausalStore({ createState, now: () => clock,
        read: () => new Promise(resolve => { release = resolve; }), write: async (_key, next) => { value = next; } });
      const pending = store.request(origin, raw(clock), 'receipt'); await settle();
      clock += 31000; release(undefined);
      const response = await pending;
      assert.equal(response.ok, true, 'A fresh received event expired while waiting for storage');
      assert.equal(value.entries[0].receipts[0].admittedAt, 8000000);
      assert.equal(response.live, false);
    })(),
    (async () => {
      let clock = 9000000;
      const store = api.createCausalStore({ createState, now: () => clock, read: async () => undefined,
        write: async () => { clock += 31000; } });
      const response = await store.request(origin, raw(clock), 'receipt');
      assert.equal(response.ok, true); assert.equal(response.live, false, 'A delayed reply retained a stale live flag');
    })(),
    (async () => {
      let calls = 0, saved = false;
      const store = api.createCausalStore({ createState, now: () => { if (++calls === 3) throw Error('synthetic clock failure'); return 10000000; },
        read: async () => undefined, write: async () => { saved = true; } });
      const response = await store.request(origin, raw(10000000), 'receipt');
      assert.equal(saved, true); assert.equal(response.ok, true); assert.equal(response.live, false);
    })()
  ]);
  assert.deepEqual(results.flatMap((result, index) => result.status === 'rejected' ? [names[index] + ': ' + result.reason.message] : []), []);
}
async function nativeReceiptAdmissionClockCase() {
  const origin = 'https://bosun.example.test', source = 'c'.repeat(32), key = 'synthetic.clock-alignment{}';
  let state, clock = 100;
  const options = { createState, now: () => clock, read: async () => state,
    write: async (_key, value) => { state = value; } };
  const store = api.createCausalStore(options);
  const context = { version: 1, origin, observedAt: 90, requestStartedAt: 80, conflicted: false,
    truncated: false, contexts: [['1', key, 'absent', { known: true, total: 0, active: 0, timesKnown: true,
      maxAll: null, maxActive: null }]] };
  assert.equal((await store.request(origin, JSON.stringify(context), 'context')).ok, true);
  const second = { version: 2, source, sequence: 2, type: 'note', ids: [1], keys: [key], startedAt: 100, completedAt: 110 };
  const first = { ...second, sequence: 1, completedAt: 120 };
  let producerClock = 120;
  const producer = createState({ origin, now: () => producerClock });
  assert.equal(producer.mergeContextLedger(JSON.stringify(context)), true);
  assert.equal(producer.accept(second), 1);
  clock = 110;
  assert.equal((await store.request(origin, JSON.stringify(second), 'receipt')).ok, true);
  assert.equal(producer.accept(first), 0);
  const resolved = JSON.stringify(producer.exportLedger());

  clock = 119;
  // The same packet is still a future timestamp when the transaction clock has not caught up.
  assert.equal((await store.request(origin, JSON.stringify(first), 'receipt', undefined, resolved)).ok, false);
  const advancing = api.createCausalStore({ ...options, read: async () => { clock = 120; return state; } });
  const aligned = await advancing.request(origin, JSON.stringify(first), 'receipt', undefined, resolved);
  assert.equal(aligned.ok, true, 'A one-millisecond clock mismatch that cleared before processing lost the late receipt');
  const restarted = api.createCausalStore(options);
  const [winning] = JSON.parse((await restarted.request(origin)).raw).actions;
  assert.deepEqual([winning[5], winning[7], winning[8], winning[17]], [2, 110, 'pending', 120]);
  // The correction does not cover a difference larger than the native clock resolution.
  clock = 118;
  const later = { ...first, sequence: 3 };
  assert.equal((await advancing.request(origin, JSON.stringify(later), 'receipt')).ok, false);

  state = undefined;
  clock = 119;
  const orphan = await advancing.request(origin, JSON.stringify(first), 'receipt');
  assert.equal(orphan.pending, 1);
  assert.equal(state.entries[0].receipts[0].admittedAt, first.completedAt);
  const coldReader = api.createCausalStore(options);
  assert.equal((await coldReader.request(origin, undefined, 'context-state')).pending.length, 1,
    'Reloading storage rejected a clock-aligned unresolved receipt');

  // The renderer can export the fence on the tick after completing the request.
  state = undefined;
  clock = 110;
  await store.request(origin, JSON.stringify(context), 'context');
  await store.request(origin, JSON.stringify(second), 'receipt');
  producerClock = 121;
  const laterSnapshot = JSON.stringify(producer.exportLedger());
  let checks = 0;
  const resampling = api.createCausalStore({ ...options, read: async () => { clock = 120; return state; },
    afterClockTick: async () => { checks++; clock = 121; } });
  clock = 119;
  const result = await resampling.request(origin, JSON.stringify(first), 'receipt', undefined, laterSnapshot);
  assert.equal(result.ok, true, 'An adjacent snapshot timestamp discarded a valid late receipt');
  assert.equal(checks, 1);
  assert.equal(JSON.parse((await coldReader.request(origin)).raw).actions[0][17], 120);
}
async function receiptClientCases() {
  let clock = 1000000, run = true;
  const calls = [], restored = [], errors = [], listeners = new Set(), origin = 'https://bosun.example.test';
  const runtime = { lastError: null, sendMessage: (message, callback) => calls.push({ message, callback }) };
  const client = api.createActionClient({ getRuntime: () => runtime,
    getChanges: () => ({ addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) }),
    getOrigin: () => origin, createState, now: () => clock, canRun: () => run,
    restore: (raw, metadata) => restored.push({ raw, ...metadata }), reportDiagnostics: (...args) => errors.push(args) });
  const packet = () => ({ version: 2, source: 'a'.repeat(32), sequence: 1, type: 'note', ids: [1], keys: ['synthetic.client{}'],
    startedAt: clock - 20, completedAt: clock - 10 });
  const ledger = receipt => {
    const value = JSON.parse(actionRaw(clock)); const row = value.actions[0];
    row[1] = receipt.keys[0]; row[2] = receipt.startedAt - 10; row[3] = receipt.type; row[4] = receipt.source; row[5] = receipt.sequence;
    row[6] = receipt.startedAt; row[7] = receipt.completedAt; row[15] = receipt.startedAt - 20; row[16] = receipt.startedAt - 10;
    return JSON.stringify(value);
  };
  const response = raw => ({ ok: true, changed: true, accepted: 1, pending: 0, raw, live: true });
  const start = client.start(); calls.at(-1).callback({ ok: true, raw: null }); await start;
  const firstContext = client.publishContext('context-1'), secondContext = client.publishContext('context-2');
  assert.deepEqual(JSON.parse(JSON.stringify(calls.slice(-2).map(item => item.message))), [
    { protocol: api.CONTEXT_PROTOCOL, operation: 'write', raw: 'context-1' },
    { protocol: api.CONTEXT_PROTOCOL, operation: 'write', raw: 'context-2' }
  ], 'Context windows were coalesced or sent through the native protocol');
  calls.at(-2).callback({ ok: true, changed: true }); calls.at(-1).callback({ ok: true, changed: true });
  assert.deepEqual(await Promise.all([firstContext, secondContext]), [true, true]);
  const combined = client.publishContext('paired-context', 'paired-actions');
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1).message)),
    { protocol: api.CONTEXT_PROTOCOL, operation: 'write', raw: 'paired-context', resolved: 'paired-actions' });
  calls.at(-1).callback({ ok: true, changed: true }); assert.equal(await combined, true);
  const callsBeforeInvalid = calls.length;
  for (const invalid of [null, {}, 'x'.repeat(api.MAX_RAW + 1)]) assert.equal(await client.publishContext('context', invalid), false);
  assert.equal(calls.length, callsBeforeInvalid, 'Invalid paired ledger reached the worker');
  const current = packet(), ownRaw = ledger(current), receipt = client.receiveReceipt(JSON.stringify(current), ownRaw);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1).message)), { protocol: api.ACTION_PROTOCOL, operation: 'receipt', raw: JSON.stringify(current), resolved: ownRaw });
  calls.at(-1).callback(response(ownRaw)); assert.equal(await receipt, true); assert.equal(restored.at(-1).live, true);
  const beforeStale = restored.length, stale = client.receiveReceipt(JSON.stringify(current));
  client.stop(); const restarted = client.start(); calls.at(-1).callback({ ok: true, raw: null }); await restarted;
  calls.find(item => item.message.operation === 'receipt' && item.message.resolved === undefined).callback(response(ownRaw));
  await stale; assert.equal(restored.length, beforeStale);
  const delayedPacket = packet(), delayedRaw = ledger(delayedPacket);
  const delayed = client.receiveReceipt(JSON.stringify(delayedPacket)); clock += 31000;
  calls.at(-1).callback(response(delayedRaw)); assert.equal(await delayed, true);
  assert.equal(restored.at(-1).live, false, 'Late IPC reply promoted an old pending event');
  const ack = { ...packet(), type: 'ack', sequence: 2 }, ackTask = client.receiveReceipt(JSON.stringify(ack));
  calls.at(-1).callback(response(ledger(ack))); assert.equal(await ackTask, true);
  assert.equal(JSON.parse(restored.at(-1).raw).actions[0][3], 'ack');
  for (const mutate of [value => { value.origin = 'https://other.example.test'; },
    value => { value.actions[0][4] = 'b'.repeat(32); }, value => { value.actions[0][5]++; },
    value => { value.actions[0][6]--; }, value => { value.actions[0][1] = 'synthetic.other{}'; },
    value => { value.actions.push(value.actions[0]); }, value => { value.private = 'synthetic private-value'; }]) {
    const next = packet(), value = JSON.parse(ledger(next)); mutate(value);
    const count = restored.length, task = client.receiveReceipt(JSON.stringify(next));
    calls.at(-1).callback(response(JSON.stringify(value))); assert.equal(await task, false);
    assert.equal(restored.length, count, 'Invalid receipt delta reached restore');
  }
  const oldCount = calls.length;
  assert.equal(await client.receiveReceipt('malformed'), false);
  assert.equal(await client.receiveReceipt(JSON.stringify({ ...packet(), extra: true })), false);
  assert.equal(await client.receiveReceipt(JSON.stringify(packet()), 'x'.repeat(api.MAX_RAW + 1)), false);
  assert.equal(await client.publishContext('x'.repeat(api.MAX_RAW + 1)), false); assert.equal(calls.length, oldCount);
  const heldStart = calls.length, held = Array.from({ length: 16 }, (_, i) => client.publishContext('held-' + i));
  assert.equal(calls.length - heldStart, 16);
  assert.equal(await client.receiveReceipt(JSON.stringify(packet())), false);
  assert.equal(await client.publishContext('overflow'), false); assert.equal(calls.length - heldStart, 16);
  for (const call of calls.slice(heldStart)) call.callback({ ok: true, changed: true });
  assert.equal((await Promise.all(held)).every(Boolean), true);
  const failed = client.publishContext('failed'); calls.at(-1).callback({ ok: false, reason: 'storage' });
  assert.equal(await failed, false);
  const malformed = client.publishContext('invalid-reply'); calls.at(-1).callback({ ok: true }); assert.equal(await malformed, false);
  const truthy = client.receiveReceipt(JSON.stringify(packet())), beforeTruthy = errors.length;
  calls.at(-1).callback({ ...response(ledger(packet())), ok: 1 }); assert.equal(await truthy, false);
  assert.equal(errors.length, beforeTruthy + 1, 'Invalid truthy success was silently ignored');
  run = false; const whenDisabled = calls.length;
  assert.equal(await client.receiveReceipt(JSON.stringify(packet())), false); assert.equal(await client.publishContext('disabled'), false);
  assert.equal(calls.length, whenDisabled); client.stop(); assert.equal(listeners.size, 0);
  assert.equal(JSON.stringify(errors).includes('private-value'), false);
}
storeCases().then(clientCases).then(workerCases).then(actionStoreCases).then(startupContextClientCases).then(actionClientCases).then(reactionContextStoreCases).then(causalStoreCases).then(nativeReceiptCases).then(nativeReceiptPairCases).then(nativeReceiptTimingCases).then(nativeReceiptAdmissionClockCase).then(receiptClientCases).then(() => console.log('Note ledger tests passed (serialized receipts, action merge/watermarks, budgets/TTL, restart, sender/schema, stale clients, coalescing and errors).'))
  .catch(error => { console.error(error); process.exitCode = 1; });
