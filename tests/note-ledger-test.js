'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const context = vm.createContext({ Date, Map, Set, URL, setTimeout, clearTimeout });
vm.runInContext(fs.readFileSync(path.join(root, 'src/shared/note-ledger.js'), 'utf8'), context);
const api = context.BosunHelperNoteLedger;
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
}
storeCases().then(clientCases).then(workerCases).then(() => console.log('Note ledger tests passed (serialized receipts, budgets/TTL, restart, sender/schema, stale clients, coalescing and errors).'))
  .catch(error => { console.error(error); process.exitCode = 1; });
