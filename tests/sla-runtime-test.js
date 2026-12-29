'use strict';

const assert = require('node:assert/strict');
const core = require('../src/bosun/sla-core');
const { createSlaRuntime, readConfig, createClockReader } = require('../src/bosun/sla-runtime');

const origin = 'http://example.test';
const timeOrigin = Date.parse('2026-01-15T12:00:00Z');
const time = seconds => new Date(timeOrigin + seconds * 1000).toISOString();
const action = (Type, seconds, User = 'test-operator-b') => ({ Type, Time: time(seconds), User, Message: 'синтетический текст' });
const identifier = id => ({ origin, incidentId: String(id), alertKey: 'fixture{scope=' + id + '}' });

function row(id, options = {}) {
  const identity = identifier(id);
  const state = {
    Id: id, AlertKey: options.key || identity.alertKey, Start: time(0),
    End: options.open === false ? time(options.ended ?? 240) : null,
    NeedAck: options.needAck ?? true, Open: options.open ?? true,
    CurrentStatus: 'warning', LastAbnormalStatus: 'warning', WorstStatus: 'warning',
    Events: [{ Time: time(0), Status: 'warning' }]
  };
  if (options.actions) state.Actions = options.actions;
  return { State: state, AlertKey: state.AlertKey, Silenced: options.silenced === true };
}
const group = (...Children) => ({ Subject: 'Одинаковый заголовок', Children });
const dashboard = (need, acknowledged) => ({
  Groups: { ...(need ? { NeedAck: need } : {}), ...(acknowledged ? { Acknowledged: acknowledged } : {}) },
  TimeAndDate: null, FailingAlerts: 0, UnclosedErrors: 0
});
const getExactIdentity = entity => entity?.State?.Id && entity.AlertKey !== 'conflicting'
  ? { id: String(entity.State.Id), key: entity.State.AlertKey }
  : null;

function setup({ initialMonotonicMs = 100, initialWallMs = timeOrigin + 420 * 1000,
  timelineOrigin = timeOrigin, ...options } = {}) {
  let monotonicMs = initialMonotonicMs;
  let wallMs = initialWallMs;
  let requestNo = 0;
  const clockReader = createClockReader({ monotonic: () => monotonicMs, wall: () => wallMs, timelineOrigin });
  const consume = createSlaRuntime({ origin, core, clockReader, getExactIdentity,
    config: readConfig({ profile: 'bosun-public', trustHttpDate: true, operators: ['test-operator-a', 'test-operator-b'] }),
    ...options });
  function add(payload, { source = 'leader', sourceComplete = true, request = ++requestNo, clock } = {}) {
    consume.update(payload, { source, sourceComplete, requestStartedAt: timeOrigin + request * 10,
      observedAt: timeOrigin + request * 10 + 3, serverClock: clock });
    return consume.view.getSnapshot();
  }
  function advance(ms, wall = ms) { monotonicMs += ms; wallMs += wall; }
  return { ...consume, add, advance, clockReader, wallMs: () => wallMs };
}

const turn = () => new Promise(resolve => setImmediate(resolve));
const latest = (view, id) => view.getIncident(identifier(id))?.result;

async function main() {
  assert.equal(readConfig(undefined), null);
  assert.equal(readConfig({ profile: 'other', operators: [] }), null);
  assert.equal(readConfig({ profile: 'bosun-public' }), null);
  const actors = readConfig({ profile: 'bosun-public', operators: ['test-operator-a', 'bosun'], systemUsers: ['automation'] });
  assert.equal(actors.actorPolicy('test-operator-a'), 'operator');
  assert.equal(actors.actorPolicy('bosun'), 'system');
  assert.equal(actors.actorPolicy('automation'), 'system');
  assert.equal(actors.actorPolicy('anonymous'), 'unknown');

  const alpha = row(1, { actions: [action('Note', 120)], silenced: true });
  const beta = row(2, { actions: [action('Acknowledged', 240)], needAck: false });
  const gamma = row(3);
  const tabs = [setup(), setup()];
  const snap = dashboard([group(alpha, gamma)], [group(beta)]);
  tabs[0].add(snap);
  tabs[1].add(structuredClone(snap), { source: 'follower' });
  for (const { view } of tabs) {
    assert.equal(latest(view, 1).current.reaction, 'REACTED');
    assert.equal(latest(view, 1).current.reactionMs, 120_000);
    assert.equal(latest(view, 2).current.sla, 'ACCEPTABLE');
    assert.equal(view.getIncident(identifier(1)).silenced, true);
    assert.equal(view.getIncident({ ...identifier(1), origin: 'http://another.example.test' }), null);
    assert.equal(view.getSnapshot().requests.incidentReads, 0);
    assert.deepEqual(view.getGroups()[0].aggregate,
      { total: 2, required: 1, reacted: 1, pending: 0, breached: 0, ambiguous: 1, maxWaitingMs: null });
    assert.ok(Object.isFrozen(view.getGroups()[0].members));
  }
  const originalGroup = tabs[0].view.getGroups()[0].groupKey;
  tabs[0].add(dashboard([group(gamma, alpha)], [group(beta)]));
  assert.equal(tabs[0].view.getGroups()[0].groupKey, originalGroup);
  tabs[0].add(dashboard([group(alpha), group(gamma)], [group(beta)]));
  assert.notEqual(tabs[0].view.getGroups()[0].groupKey, originalGroup);
  assert.equal(latest(tabs[0].view, 1).current.reactionMs, 120_000);

  const changedHistory = setup();
  changedHistory.add(dashboard([group(alpha)]));
  changedHistory.add(dashboard([group(row(1, { actions: [action('Note', 120), action('Note', 300)] }))]));
  assert.equal(latest(changedHistory.view, 1).current.reactionMs, 120_000);
  changedHistory.add(dashboard([group(row(1, { actions: [action('Note', 60), action('Note', 120)] }))]));
  assert.equal(latest(changedHistory.view, 1).uncertainty, 'HISTORY_REVISION_CONFLICT');
  changedHistory.add(dashboard([group(row(1, { actions: [action('Note', 300)] }))]));
  assert.equal(latest(changedHistory.view, 1).current.reaction, 'AMBIGUOUS');
  changedHistory.add(dashboard([group(alpha)]), { sourceComplete: false });
  assert.equal(latest(changedHistory.view, 1).freshness, 'partial');
  assert.equal(latest(changedHistory.view, 1).current.reaction, 'AMBIGUOUS');
  changedHistory.add(dashboard([group(alpha)]));
  assert.equal(latest(changedHistory.view, 1).current.reactionMs, 120_000);
  changedHistory.add(dashboard(), { request: 1 });
  assert.equal(latest(changedHistory.view, 1).current.reactionMs, 120_000);
  changedHistory.markUnavailable();
  assert.equal(changedHistory.view.getSnapshot().status, 'stale');
  assert.equal(changedHistory.view.getIncident(identifier(1)), null);
  changedHistory.clear();
  changedHistory.add(dashboard([group(alpha)]));
  assert.equal(latest(changedHistory.view, 1).current.reactionMs, 120_000);

  const dup = setup();
  const result = dup.add(dashboard([group(alpha, { ...alpha })], [group(beta)]));
  assert.equal(result.status, 'partial');
  assert.equal(result.groups[0].aggregate.ambiguous, 1);
  assert.equal(result.groups[1].members[0].result.current.reaction, 'AMBIGUOUS');

  const clocked = setup();
  const sent = clocked.clockReader.start();
  clocked.advance(20);
  const proof = clocked.clockReader.sample(sent, new Date(clocked.wallMs()).toUTCString(), '0');
  assert.ok(proof);
  clocked.add(dashboard([group(gamma)]), { clock: proof });
  assert.equal(latest(clocked.view, 3).current.sla, 'BREACHED');
  assert.equal(clocked.clockReader.sample(sent, 'invalid', '0'), null);
  assert.equal(clocked.clockReader.sample(sent, new Date(clocked.wallMs()).toUTCString(), '20'), null);
  clocked.advance(30, 30_000);
  assert.equal(clocked.view.getSnapshot().status, 'stale');

  const coordinated = (tab, payload, generation, metadata = {}) => {
    tab.update(payload, { source: 'follower', sourceComplete: true, requestStartedAt: generation.fetchedAt - 90,
      observedAt: generation.fetchedAt, coordination: generation, ...metadata });
  };
  const leaderAt = (tab, seq, term = 'generation-a') => ({
    term, seq, leaderTabId: 'owner-' + term, fetchedAt: tab.wallMs()
  });
  const leader = setup({ initialWallMs: timeOrigin + 180_000 });
  const replica = setup({ initialWallMs: leader.wallMs(), initialMonotonicMs: 65, timelineOrigin: timeOrigin + 35 });
  const sourceProofStarted = leader.clockReader.start();
  leader.advance(50);
  replica.advance(50);
  const proofAtThreshold = leader.clockReader.sample(sourceProofStarted, time(180).replace(/./, 'X'), '0');
  assert.equal(proofAtThreshold, null);
  const peerClock = leader.clockReader.sample(sourceProofStarted, new Date(leader.wallMs()).toUTCString(), null);
  assert.ok(peerClock);
  const near = dashboard([group(row(3))]);
  const firstFrame = leaderAt(leader, 1);
  coordinated(leader, near, firstFrame, { source: 'leader', serverClock: peerClock });
  const thresholdExtension = leader.getSnapshotExtensionData(peerClock);
  coordinated(replica, structuredClone(near), firstFrame, { extensionData: structuredClone(thresholdExtension) });
  assert.equal(latest(leader.view, 3).uncertainty, 'CLOCK_THRESHOLD_UNCERTAIN');
  assert.deepEqual(latest(replica.view, 3), latest(leader.view, 3));
  replica.advance(200_000, 20);
  assert.equal(replica.view.getSnapshot().status, 'stale');
  const late = setup({ initialWallMs: firstFrame.fetchedAt + 31_000, initialMonotonicMs: 31_150 });
  coordinated(late, near, firstFrame, { extensionData: thresholdExtension });
  assert.equal(late.view.getSnapshot().status, 'unverified');
  const invalidInterval = setup({ initialWallMs: firstFrame.fetchedAt, initialMonotonicMs: 150 });
  const forgedClock = structuredClone(thresholdExtension);
  forgedClock.clock[3] = 0;
  coordinated(invalidInterval, near, firstFrame, { extensionData: forgedClock });
  assert.equal(latest(invalidInterval.view, 3).current.sla, 'UNKNOWN');
  assert.equal(latest(invalidInterval.view, 3).uncertainty, 'CLOCK_UNVERIFIED');

  const standalonePrime = setup();
  const initialPayload = dashboard([group(row(3))]);
  standalonePrime.add(initialPayload, { source: 'prime' });
  assert.equal(standalonePrime.view.getSnapshot().source, 'prime');
  standalonePrime.add(structuredClone(initialPayload), { source: 'leader', request: 1 });
  assert.equal(standalonePrime.view.getSnapshot().source, 'leader');
  standalonePrime.add(dashboard(), { source: 'prime' });
  assert.equal(standalonePrime.view.getSnapshot().source, 'leader');
  standalonePrime.add(dashboard([group({ ...row(3), State: { ...row(3).State, Events: [] } })]), { source: 'leader' });
  assert.equal(standalonePrime.view.getSnapshot().status, 'partial');

  const beforeTimer = setup({ initialWallMs: timeOrigin + 175_000 });
  const sentForTimer = beforeTimer.clockReader.start();
  beforeTimer.advance(20);
  const measuredTimer = beforeTimer.clockReader.sample(sentForTimer, new Date(beforeTimer.wallMs()).toUTCString(), null);
  coordinated(beforeTimer, near, leaderAt(beforeTimer, 1), { source: 'leader', serverClock: measuredTimer });
  const firstDisplay = beforeTimer.view.getWaiting(identifier(3));
  beforeTimer.advance(10_000);
  const laterDisplay = beforeTimer.view.getWaiting(identifier(3));
  assert.equal(firstDisplay.sla, 'EXCELLENT');
  assert.equal(laterDisplay.sla, 'EXCELLENT');
  assert.equal(laterDisplay.breached, false);
  assert.ok(laterDisplay.waitingRangeMs[0] - firstDisplay.waitingRangeMs[0] > 9998);
  const closures = [];
  const closeStates = new Map([
    ['1', row(1, { actions: [action('Closed', 240)], open: false, needAck: false }).State],
    ['2', row(2, { actions: [action('ForceClosed', 240)], open: false, needAck: true }).State]
  ]);
  const closed = setup({ canReadDetails: () => true, readIncident: async (targetOrigin, id, signal) => {
    assert.equal(targetOrigin, origin);
    assert.equal(signal.aborted, false);
    closures.push(id);
    return closeStates.get(id);
  } });
  closed.add(dashboard([group(row(1), row(2))]));
  closed.add(dashboard(), { sourceComplete: false });
  await turn();
  assert.deepEqual(closures, []);
  closed.add(dashboard());
  await turn();
  assert.deepEqual(closures, ['1', '2']);
  assert.equal(latest(closed.view, 1).current.firstReaction.type, 'CLOSE');
  assert.equal(latest(closed.view, 2).current.firstReaction.type, 'FORCE_CLOSE');
  assert.equal(latest(closed.view, 2).current.reactionMs, 240_000);
  closed.add(dashboard());
  assert.equal(closed.view.getSnapshot().requests.incidentReads, 2);
  assert.equal(closed.view.getGroups().length, 0);

  const follower = setup({ canReadDetails: () => true, readIncident: async () => { throw Error('Follower must never read incident detail'); } });
  follower.add(dashboard([group(alpha, beta)]), { source: 'follower' });
  follower.add(dashboard(), { source: 'follower' });
  assert.equal(follower.view.getSnapshot().requests.incidentReads, 0);

  const relayed = [];
  const leaderClose = setup({ canReadDetails: () => true,
    readIncident: async (_origin, id) => closeStates.get(id),
    withLeaderRead: async (_generation, _id, read) => ({ accepted: true, value: await read() }),
    publishLeaderUpdate: (data, generation) => relayed.push([structuredClone(data), generation]) });
  const receivers = [setup(), setup(), setup(), setup()];
  const withOne = dashboard([group(row(1))]);
  const closeFirstFrame = leaderAt(leaderClose, 1);
  coordinated(leaderClose, withOne, closeFirstFrame, { source: 'leader' });
  for (const receiver of receivers) coordinated(receiver, structuredClone(withOne), closeFirstFrame);
  leaderClose.advance(100);
  const nextCloseFrame = leaderAt(leaderClose, 2);
  coordinated(leaderClose, dashboard(), nextCloseFrame, { source: 'leader' });
  for (const receiver of receivers) {
    receiver.advance(100);
    coordinated(receiver, dashboard(), nextCloseFrame);
  }
  await turn();
  assert.equal(relayed.length, 1);
  const [closurePacket, closureGeneration] = relayed[0];
  const wireText = JSON.stringify(closurePacket);
  assert.ok(!wireText.includes('test-operator-b') && !wireText.includes('синтетический текст'));
  assert.ok(!receivers[0].applyLeaderExtensionUpdate(closurePacket, { ...closureGeneration, fetchedAt: closureGeneration.fetchedAt - 1 }));
  for (const receiver of receivers) {
    assert.equal(receiver.applyLeaderExtensionUpdate(closurePacket, closureGeneration), true);
    assert.deepEqual(receiver.view.getIncident(identifier(1)), leaderClose.view.getIncident(identifier(1)));
    assert.equal(receiver.view.getSnapshot().requests.incidentReads, 0);
  }
  assert.equal(leaderClose.view.getSnapshot().requests.incidentReads, 1);
  const newLeader = receivers[0];
  newLeader.advance(90);
  const successorFrame = leaderAt(newLeader, 1, 'generation-b');
  coordinated(newLeader, dashboard(), successorFrame, { source: 'leader' });
  const newTab = setup({ initialWallMs: newLeader.wallMs(), initialMonotonicMs: 290 });
  coordinated(newTab, dashboard(), successorFrame, { extensionData: newLeader.getSnapshotExtensionData() });
  assert.equal(latest(newTab.view, 1).current.firstReaction.type, 'CLOSE');
  assert.ok(!newTab.applyLeaderExtensionUpdate(closurePacket, closureGeneration));
  newTab.advance(601_000);
  assert.equal(newTab.view.getIncident(identifier(1)), null);

  const agreedEarlier = setup();
  coordinated(agreedEarlier, dashboard([group(alpha)]), closeFirstFrame);
  agreedEarlier.advance(100);
  coordinated(agreedEarlier, dashboard(), nextCloseFrame, { extensionData: { ...closurePacket } });
  assert.equal(agreedEarlier.view.getIncident(identifier(1)).status, 'awaiting-leader');
  assert.equal(agreedEarlier.applyLeaderExtensionUpdate(closurePacket, closureGeneration), true);
  assert.equal(agreedEarlier.view.getIncident(identifier(1)).status, 'awaiting-leader');
  assert.equal(agreedEarlier.view.getIncident(identifier(1)).result, null);

  const takeover = setup({ canReadDetails: () => true, readIncident: async (_origin, id) => closeStates.get(id) });
  coordinated(takeover, withOne, closeFirstFrame);
  takeover.advance(100);
  coordinated(takeover, dashboard(), nextCloseFrame);
  assert.equal(takeover.view.getSnapshot().requests.incidentReads, 0);
  takeover.advance(90);
  coordinated(takeover, dashboard(), successorFrame, { source: 'leader' });
  await turn();
  assert.equal(takeover.view.getSnapshot().requests.incidentReads, 1);
  assert.equal(latest(takeover.view, 1).current.firstReaction.type, 'CLOSE');
  let pending = true;
  const reused = setup({ isPending: id => id === '1' && pending });
  reused.add(dashboard([group(row(1))]));
  assert.equal(latest(reused.view, 1).current.reaction, 'PENDING');
  pending = false;
  const replacement = row(4, { key: identifier(1).alertKey, actions: [action('Note', 120)] });
  const replacementId = { ...identifier(4), alertKey: replacement.AlertKey };
  reused.add(dashboard([group(replacement)]));
  assert.equal(reused.view.getIncident(replacementId).result.uncertainty, 'INCIDENT_IDENTITY_CONFLICT');
  reused.add(dashboard([group(replacement)]));
  assert.equal(reused.view.getIncident(replacementId).result.current.reaction, 'AMBIGUOUS');

  let finish;
  let abort;
  const navigated = setup({ canReadDetails: () => true, readIncident: (_origin, _id, signal) => {
    abort = signal;
    return new Promise(resolve => { finish = resolve; });
  } });
  navigated.add(dashboard([group(alpha)]));
  navigated.add(dashboard());
  navigated.clear();
  assert.equal(abort.aborted, true);
  finish(closeStates.get('1'));
  await turn();
  assert.equal(navigated.view.getSnapshot().recent.length, 0);

  let currentlyReading = 0, peak = 0;
  const budget = setup({ canReadDetails: () => true, readIncident: async (_origin, id) => {
    peak = Math.max(peak, ++currentlyReading);
    await turn();
    currentlyReading--;
    return closeStates.get(id);
  } });
  budget.add(dashboard([group(...Array.from({ length: 14 }, (_, offset) => row(offset + 1)))]));
  budget.add(dashboard());
  for (let round = 0; round < 8; round++) await turn();
  assert.ok(peak <= 2);
  assert.deepEqual(budget.view.getSnapshot().requests, { incidentReads: 8, skipped: 6 });

  console.log('SLA snapshot integration passed (изоляция, actor, группы, partial/stale, часы, Close/Force Close, гонки и лимиты).');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
