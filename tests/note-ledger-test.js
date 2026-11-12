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
async function actionClientCases() {
  let clock = 1000000, run = true;
  const calls = [], restored = [], errors = [], active = new Set();
  const runtime = { lastError: null, sendMessage(message, callback) { calls.push({ message, callback }); } };
  const event = { addListener: fn => active.add(fn), removeListener: fn => active.delete(fn) };
  const client = api.createActionClient({ getRuntime: () => runtime, getChanges: () => event,
    getOrigin: () => 'https://bosun.example.test', createState, canRun: () => run, now: () => clock,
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
  const before = restored.length, renewed = JSON.parse(liveRaw); renewed.savedAt = ++clock;
  emit(JSON.stringify(renewed), liveRaw); assert.equal(restored.length, before, 'savedAt renewal created a fake native action');
  emit(actionRaw(clock - 500)); assert.equal(restored.at(-1).live, false, 'An old pending fence was promoted by a new storage key');
  const forged = JSON.parse(liveRaw); forged.Message = 'synthetic private value';
  emit(JSON.stringify(forged)); assert.equal(restored.length, before + 1);
  const beforeCorrupt = restored.length;
  [...active][0]({ [api.ACTION_KEY]: { newValue: packet(actionRaw(clock, 2)), oldValue: packet('malformed old value') } }, 'local');
  assert.equal(restored.length, beforeCorrupt + 1, 'Corrupt old storage blocked a fully validated new native fence');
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
storeCases().then(clientCases).then(workerCases).then(actionStoreCases).then(actionClientCases).then(() => console.log('Note ledger tests passed (serialized receipts, action merge/watermarks, budgets/TTL, restart, sender/schema, stale clients, coalescing and errors).'))
  .catch(error => { console.error(error); process.exitCode = 1; });
