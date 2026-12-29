'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.resolve(__dirname, '../src/shared/refresh-coordinator.js'), 'utf8');
const flush = async () => { for (let turn = 0; turn < 4; turn++) await new Promise(resolve => setImmediate(resolve)); };

async function main() {
  const origin = 'https://bosun.example.invalid';
  const storage = {}, channels = new Set(), locks = new Set(), timers = new Map(), events = [];
  let tick = 1700000000000, nextId = 0;
  const advance = async milliseconds => {
    tick += milliseconds;
    for (const [id, timer] of timers) {
      if (timer.at > tick) continue;
      timers.delete(id);
      timer.callback();
    }
    await flush();
  };
  class BroadcastChannel {
    constructor(name) { this.name = name; channels.add(this); }
    addEventListener(_name, listener) { this.listener = listener; }
    removeEventListener() { this.listener = null; }
    close() { channels.delete(this); }
    postMessage(data) {
      for (const receiver of channels) if (receiver !== this && receiver.name === this.name) {
        queueMicrotask(() => receiver.listener?.({ data: structuredClone(data) }));
      }
    }
  }
  const storageApi = {
    get(keys, done) { queueMicrotask(() => done(Object.fromEntries(keys.map(key => [key, structuredClone(storage[key])])))); },
    set(values, done) { queueMicrotask(() => { Object.assign(storage, values); done(); }); },
    remove(keys, done) { queueMicrotask(() => { keys.forEach(key => delete storage[key]); done(); }); }
  };
  const sharedLocks = {
    async request(name, options, execute) {
      assert.equal(options.ifAvailable, true);
      if (locks.has(name)) return execute(null);
      locks.add(name);
      try { return await execute({ name }); }
      finally { locks.delete(name); }
    }
  };

  function makeTab(id, visible = true) {
    const snapshots = [], deferred = [], updates = [];
    let dashboardReads = 0;
    let active = true;
    const context = {
      location: { origin }, AbortController, BroadcastChannel,
      Date: { now: () => tick }, navigator: { locks: sharedLocks },
      crypto: { randomUUID: () => 'random-' + (++nextId) },
      chrome: { storage: { local: storageApi }, runtime: {} },
      setTimeout: (callback, delay) => { const timerId = ++nextId; timers.set(timerId, { at: tick + delay, callback }); return timerId; },
      clearTimeout: timerId => timers.delete(timerId),
      document: { addEventListener() {}, removeEventListener() {} },
      addEventListener() {}, removeEventListener() {}
    };
    vm.createContext(context);
    vm.runInContext(source, context);
    const coordinator = context.BosunHelperRefreshCoordinator.createRefreshCoordinator({
      isVisible: () => visible, shouldRun: () => active, heartbeatMs: 2000, visiblePollMs: 6000,
      fetchSnapshot: async () => { dashboardReads++; return { id }; },
      getSnapshotFetchedAt: () => tick, getSnapshotRequestStartedAt: () => tick - 30,
      applySnapshot: (payload, metadata) => snapshots.push({ payload, metadata }),
      getSnapshotExtensionData: (_payload, generation) => ({ marker: 'snapshot-' + generation.seq }),
      onDeferredSnapshot: (payload, metadata) => deferred.push({ payload, metadata }),
      onLeaderExtensionUpdate: (data, generation) => updates.push({ data, generation }),
      reportDiagnostics: event => events.push(event)
    });
    return { coordinator, snapshots, deferred, updates, get dashboardReads() { return dashboardReads; },
      close: () => { active = false; coordinator.stop(); } };
  }

  const owner = makeTab('leader');
  owner.coordinator.start();
  await flush();
  assert.equal(owner.coordinator.getRole(), 'leader');
  const followers = [makeTab('a'), makeTab('b'), makeTab('c', false), makeTab('d', false)];
  for (const tab of followers) { tab.coordinator.start(); await flush(); }
  const generation = owner.snapshots[0].metadata.coordination;
  assert.equal(owner.dashboardReads, 1);
  assert.deepEqual(followers.map(tab => tab.dashboardReads), [0, 0, 0, 0]);
  for (const tab of followers) {
    const item = (tab.snapshots.length ? tab.snapshots : tab.deferred)[0];
    assert.equal(item.metadata.extensionData.marker, 'snapshot-1');
    assert.equal(item.metadata.coordination.term, generation.term);
    assert.equal(item.metadata.requestStartedAt, tick - 30);
  }
  assert.equal(followers[2].snapshots.length, 0);
  assert.equal(followers[2].deferred.length, 1);
  assert.equal(await owner.coordinator.publishLeaderUpdate({ result: 'CLOSE' }, generation), true);
  await flush();
  assert.deepEqual(followers.map(tab => tab.updates.length), [1, 1, 1, 1]);
  assert.equal(await owner.coordinator.publishLeaderUpdate({}, { ...generation, seq: 4 }), false);
  assert.equal(await followers[0].coordinator.publishLeaderUpdate({}, generation), false);

  const inject = [...channels][0];
  inject.postMessage({ type: 'snapshot-extension', version: 1, ...generation, fetchedAt: generation.fetchedAt - 1, extensionData: { result: 'WRONG' } });
  inject.postMessage({ type: 'snapshot-extension', version: 1, ...generation, leaderTabId: 'wrong', extensionData: { result: 'WRONG' } });
  inject.postMessage({ type: 'snapshot-extension', version: 1, ...generation, seq: 2, extensionData: { result: 'WRONG' } });
  await flush();
  assert.deepEqual(followers.map(tab => tab.updates.length), [1, 1, 1, 1]);

  let releaseRead, originalReads = 0, successorReads = 0;
  const originalRead = owner.coordinator.withLeaderRead(generation, '10', async () => {
    originalReads++;
    return new Promise(resolve => { releaseRead = resolve; });
  });
  await flush();
  assert.equal(originalReads, 1);
  owner.close();
  await flush();
  await advance(2100);
  const successor = followers.find(tab => tab.coordinator.getRole() === 'leader');
  assert.ok(successor, 'Нужен новый подтверждённый лидер');
  const next = successor.snapshots.at(-1).metadata.coordination;
  assert.notEqual(next.term, generation.term);
  const performSuccessorRead = () => successor.coordinator.withLeaderRead(next, '10', async () => {
    successorReads++;
    return 'confirmed incident';
  });
  const denied = await performSuccessorRead();
  assert.equal(denied.accepted, false);
  assert.equal(successorReads, 0);
  assert.equal(await owner.coordinator.publishLeaderUpdate({ result: 'WRONG' }, generation), false);
  releaseRead('observed by old leader');
  assert.equal((await originalRead).value, 'observed by old leader');
  assert.equal((await performSuccessorRead()).value, 'confirmed incident');
  assert.equal(successorReads, 1);
  assert.equal(events.filter(event => event === 'refresh-extension-snapshot-failed').length, 0);
  for (const follower of followers) follower.close();
  await flush();
  assert.equal(channels.size, 0);
  assert.equal(timers.size, 0);
  console.log('SLA coordinator passed (5 вкладок, поколение, hidden, подмена пакета, lease, Web Locks, takeover).');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
