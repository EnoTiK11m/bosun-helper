'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const context = vm.createContext({ Date, Map, Set });
for (const name of ['alerts-data', 'note-action-state', 'alert-note-state']) {
  vm.runInContext(fs.readFileSync(path.join(root, 'src/bosun/' + name + '.js'), 'utf8'), context);
}
const data = context.BosunSilenceHiderAlertsData.createAlertsData({ oldNoNoteMinutes: 0 });
const copy = value => JSON.parse(JSON.stringify(value));
const note = (time = '2026-01-01T00:00:00.123456789Z', cancelled = false) =>
  ({ Type: 'Note', Time: time, Cancelled: cancelled, User: 'synthetic-user', Message: 'synthetic note' });
const row = (actions = [], id = 1, key = 'synthetic.note{host=node-1}') =>
  ({ AlertKey: key, State: { Id: id, AlertKey: key, CurrentStatus: 'Warning', Actions: actions } });
const history = value => data.getNoteActionHistory(value, { completeResponse: true });
assert.deepEqual(copy(data.getNoteActionIdentity(row())), { id: '1', key: 'synthetic.note{host=node-1}' });
for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '01', '1e2', null, {}, true]) {
  assert.equal(data.getNoteActionIdentity(row([], id)), null);
}
const mismatch = row(); mismatch.State.AlertKey = 'synthetic.other{}';
assert.equal(data.getNoteActionIdentity(mismatch), null);
assert.equal(data.getNoteActionIdentity(row([], 1, ' ')), null);
assert.equal(history(row([null])).known, false);
assert.equal(history(row([{ Type: 'future-action' }])).known, false);
assert.equal(history(row([{ Type: ['Note'], Time: '2026-01-01T00:00:00Z' }])).known, false,
  'Non-scalar action type must not become persisted Note proof through String coercion');
assert.equal(history(row([{ Type: 'Note', Cancelled: 'false' }])).known, false);
assert.equal(history(row(Array(4097).fill(note()))).known, false);
assert.equal(data.getNoteActionHistory(row()).known, false);
assert.equal(history(row()).known, true);
assert.equal(history(row(null)).active, 0);
const omitted = row(); delete omitted.State.Actions; omitted.State.LastAction = note();
assert.equal(history(omitted).active, 0, 'LastAction is not a persisted new Note proof');
const precision = history(row([note(), note(), note('2026-01-01T00:00:00.123456788Z', true)]));
assert.equal(precision.total, 3); assert.equal(precision.active, 2);
assert.deepEqual(copy(precision.maxAll), [Date.parse('2026-01-01T00:00:00.123Z'), 456789, 2]);
assert.equal(history(row([{ Type: 'Note' }])).timesKnown, false);
assert.ok(Object.isFrozen(precision)); assert.ok(Object.isFrozen(precision.maxAll));
assert.ok(!JSON.stringify(precision).includes('synthetic note'));

function create(initial = row(), options = {}) {
  let clock = 300;
  const owner = context.BosunHelperNoteActionState.createNoteActionState({
    getIdentity: data.getNoteActionIdentity, readHistory: data.getNoteActionHistory,
    normalizeChildren: value => value || [], now: () => clock, origin: 'https://bosun.example.test', ...options
  });
  const capture = (rows = [initial], more = {}) => owner.capture({ Groups: {
    NeedAck: [{ Children: rows }], Acknowledged: []
  } }, { observedAt: 100, sourceComplete: true, isCurrent: () => true,
    get: entity => data.getEntityNoteEvidence(entity, { completeResponse: true }), ...more });
  const receipt = (more = {}) => ({ type: 'note', source: 'synthetic-source', sequence: 1,
    keys: [initial.AlertKey], ids: [initial.State.Id], startedAt: 200, completedAt: 250, ...more });
  const describe = (value = initial, more = {}, section = 'NeedAck') => owner.describe(value, section,
    data.getEntityNoteEvidence(value, { completeResponse: true }),
    { sourceComplete: true, requestStartedAt: 260, observedAt: 280, sourceVersion: 1, ...more });
  return { owner, capture, receipt, describe, clock: value => clock = value };
}
{
  const producer = create(row([note()]));
  const baseline = history(row([note()]));
  producer.capture([row([note()])], { requestStartedAt: 90,
    get: () => ({ note: 'absent', historicalNote: 'present', requiresReaction: true, epochHistory: baseline }) });
  const packet = copy(producer.owner.exportContextLedger());
  assert.equal(packet.version, 2, 'Trusted context lost the reaction epoch during serialization');
  assert.deepEqual(packet.contexts[0][4], { section: 'NeedAck', history: copy(baseline) });
  const cold = create(); assert.equal(cold.owner.mergeContextLedger(JSON.stringify(packet)), true);
  const identity = data.getNoteActionIdentity(row());
  assert.deepEqual(copy(cold.owner.getReactionContext(identity)), { section: 'NeedAck', history: copy(baseline), observedAt: 100, requestStartedAt: 90 });
  assert.equal(cold.owner.getReactionContext({ ...identity, key: 'synthetic.other{}' }), null);
  assert.equal(cold.owner.getReactionContext({ ...identity, id: '2' }), null);
  assert.equal(cold.owner.hasPending(identity.id), false, 'Reaction context fabricated a native action');
  assert.equal(cold.owner.mergeContextLedger(JSON.stringify(packet)), false);
  for (const mutate of [p => p.version = 4, p => p.contexts[0].pop(), p => p.contexts[0][4].extra = true,
    p => p.contexts[0][4].section = 'Other', p => p.contexts[0][4].history.maxAll[1] = 1000000,
    p => p.contexts[0][4].history.private = 'synthetic', p => p.contexts[0][4].section = 'Acknowledged']) {
    const malformed = copy(packet); mutate(malformed);
    // Acknowledged использует историю строки и не принимает второй, противоречивый baseline.
    if (malformed.contexts[0][4]?.section === 'Acknowledged') malformed.contexts[0][4].history = null;
    const target = create(); assert.equal(target.owner.mergeContextLedger(JSON.stringify(malformed)), false);
    assert.equal(target.owner.getCacheRevision(), 0);
  }
  const unknown = copy(packet); unknown.contexts[0][4].history = null;
  const uncertain = create(); assert.equal(uncertain.owner.mergeContextLedger(JSON.stringify(unknown)), true);
  assert.equal(uncertain.owner.getReactionContext(identity).history, null);
  const cached = create(); assert.equal(cached.owner.restoreCache(JSON.stringify(producer.owner.exportCache())), true);
  assert.equal(cached.owner.getReactionContext(identity), null, 'Page-writable cache acquired trusted reaction proof');
  cold.clock(600101); assert.equal(cold.owner.getReactionContext(identity), null);
  cold.clock(99); assert.equal(cold.owner.getReactionContext(identity), null);
  cold.owner.clear(); assert.equal(cold.owner.getReactionContext(identity), null);
  const acknowledged = create(row([note()]));
  acknowledged.owner.capture({ Groups: { NeedAck: [], Acknowledged: [{ Children: [row([note()])] }] } },
    { observedAt: 100, requestStartedAt: 90, sourceComplete: true, isCurrent: () => true,
      get: entity => data.getEntityNoteEvidence(entity, { completeResponse: true }) });
  assert.equal(acknowledged.owner.exportContextLedger().contexts[0][4].section, 'Acknowledged');
  assert.deepEqual(copy(acknowledged.owner.getReactionContext(identity).history), copy(baseline));
  const conflict = copy(packet); conflict.contexts[0][4].history = null;
  const conflicted = create(); conflicted.owner.mergeContextLedger(JSON.stringify(packet));
  assert.equal(conflicted.owner.mergeContextLedger(JSON.stringify(conflict)), true);
  assert.equal(conflicted.owner.exportContextLedger().conflicted, true);
  assert.equal(conflicted.owner.getReactionContext(identity), null, 'A same-window conflict selected an arbitrary reaction proof');
  const later = copy(packet); later.requestStartedAt = 140; later.observedAt = 150; later.contexts[0][4] = null;
  assert.equal(conflicted.owner.mergeContextLedger(JSON.stringify(later)), true);
  assert.equal(conflicted.owner.getReactionContext(identity), null);
  assert.equal(conflicted.owner.mergeContextLedger(JSON.stringify(packet)), false, 'Older epoch replaced a newer window');
  const legacy = copy(packet); legacy.version = 1; legacy.contexts[0].pop();
  const old = create(); assert.equal(old.owner.mergeContextLedger(JSON.stringify(legacy)), true);
  assert.equal(old.owner.getReactionContext(identity), null, 'Legacy context invented a reaction epoch');
  const wrongOrigin = copy(packet); wrongOrigin.origin = 'https://other.example.test';
  assert.equal(create().owner.mergeContextLedger(JSON.stringify(wrongOrigin)), false);
  const missing = copy(packet); missing.contexts = []; missing.truncated = true;
  const fragments = create(); fragments.owner.mergeContextLedger(JSON.stringify(missing));
  assert.equal(fragments.owner.mergeContextLedger(JSON.stringify(packet)), true);
  assert.equal(fragments.owner.getReactionContext(identity).section, 'NeedAck');
  packet.contexts[0][4].history.maxAll[0]++;
  assert.deepEqual(copy(producer.owner.getReactionContext(identity).history), copy(baseline), 'Export retained a mutable proof alias');
  const bounded = create(row([note()]));
  bounded.capture(Array.from({ length: 2000 }, (_, i) => row([note()], i + 1, 'synthetic.reaction.' + i)), {
    requestStartedAt: 90, get: () => ({ historicalNote: 'present', requiresReaction: true, epochHistory: baseline }) });
  const boundedRaw = JSON.stringify(bounded.owner.exportContextLedger());
  assert.ok(boundedRaw.length <= context.BosunHelperNoteActionState.MAX_CACHE_RAW);
  const boundedPacket = JSON.parse(boundedRaw);
  assert.equal(boundedPacket.truncated, true); assert.ok(boundedPacket.contexts.length > 0);
  assert.equal(create().owner.mergeContextLedger(boundedRaw), true);
  const acknowledgedRows = Array.from({ length: 2000 }, (_, i) => row([note()], i + 1, 'synthetic.reaction.' + i));
  const acknowledgedBounded = create();
  acknowledgedBounded.owner.capture({ Groups: { NeedAck: [], Acknowledged: [{ Children: acknowledgedRows }] } },
    { observedAt: 100, requestStartedAt: 90, sourceComplete: true, isCurrent: () => true,
      get: entity => data.getEntityNoteEvidence(entity, { completeResponse: true }) });
  assert.equal(acknowledgedBounded.owner.exportContextLedger().contexts.length, 2000,
    'Duplicated Acknowledged history unnecessarily truncated the context');
  const sectionConflict = copy(acknowledged.owner.exportContextLedger()); sectionConflict.contexts[0][4].section = 'NeedAck';
  sectionConflict.contexts[0][4].history = copy(baseline);
  assert.equal(acknowledged.owner.mergeContextLedger(JSON.stringify(sectionConflict)), true);
  assert.equal(acknowledged.owner.getReactionContext(identity), null);
}
{
  const producer = create(); producer.capture([row()], { requestStartedAt: 90 });
  const packet = producer.owner.exportContextLedger();
  assert.equal(packet.version, 1); assert.equal(packet.contexts.length, 1);
  const cold = create();
  assert.equal(cold.owner.mergeContextLedger(JSON.stringify(packet)), true);
  assert.equal(cold.owner.hasPending('1'), false, 'Context import alone must not create a native action');
  assert.equal(cold.owner.accept(cold.receipt()), 1);
  assert.equal(cold.describe(row([note()])).status, 'confirmed');
  assert.equal(cold.owner.exportLedger().actions.length, 1);
  const cached = create(); assert.equal(cached.owner.restoreCache(JSON.stringify(producer.owner.exportCache())), true);
  assert.equal(cached.owner.exportContextLedger(), null, 'Page-writable context must not acquire trusted provenance');
  const legacy = create(); legacy.capture();
  assert.equal(legacy.owner.exportContextLedger(), null, 'Shared context requires the start of the actual API request');
  const serialize = owner => JSON.stringify(owner.exportContextLedger());
  const raw = serialize(producer.owner), revision = producer.owner.getCacheRevision();
  assert.equal(producer.owner.mergeContextLedger(raw), false); assert.equal(producer.owner.getCacheRevision(), revision);
  assert.equal(serialize(producer.owner), raw, 'Repeated trusted context must be idempotent');
  assert.ok(!raw.includes('synthetic-user')); assert.ok(!raw.includes('synthetic note'));
  const newer = create(row([note()])); newer.capture(undefined, { requestStartedAt: 140, observedAt: 150 });
  const newerRaw = serialize(newer.owner), guarded = create();
  assert.equal(guarded.owner.mergeContextLedger(newerRaw), true);
  assert.equal(guarded.owner.mergeContextLedger(raw), false);
  guarded.capture([row()], { requestStartedAt: 90, observedAt: 100 });
  assert.equal(serialize(guarded.owner), newerRaw, 'Older local capture must not erase imported evidence');
  assert.equal(guarded.owner.accept(guarded.receipt()), 1);
  assert.equal(guarded.describe(row([note()])).status, 'absent', 'Older empty history falsely confirmed an old Note');
  const conflicting = create(row([note()])); conflicting.capture(undefined, { requestStartedAt: 90 });
  const conflictRaw = serialize(conflicting.owner), ambiguous = create();
  assert.equal(ambiguous.owner.mergeContextLedger(raw), true); assert.equal(ambiguous.owner.mergeContextLedger(conflictRaw), true);
  assert.equal(ambiguous.owner.exportContextLedger().conflicted, true);
  assert.equal(ambiguous.owner.accept(ambiguous.receipt()), 0);
  assert.equal(ambiguous.owner.mergeContextLedger(raw), false); assert.equal(ambiguous.owner.mergeContextLedger(conflictRaw), false);
  assert.equal(ambiguous.owner.mergeContextLedger(newerRaw), true); assert.equal(ambiguous.owner.accept(ambiguous.receipt()), 1);
  const empty = create(); empty.capture([], { requestStartedAt: 170, observedAt: 180 });
  assert.equal(guarded.owner.mergeContextLedger(serialize(empty.owner)), true);
  assert.equal(guarded.owner.exportContextLedger().contexts.length, 0);
  assert.equal(guarded.owner.mergeContextLedger(newerRaw), false, 'Old snapshot resurrected a removed identity');
  assert.equal(guarded.owner.accept(guarded.receipt({ sequence: 2 })), 0);
  for (const mutate of [x => x.version = 2, x => x.extra = true, x => x.origin = 'https://other.example.test',
    x => x.requestStartedAt = null, x => x.requestStartedAt = 101, x => x.observedAt = 301, x => x.conflicted = 1,
    x => x.conflicted = true, x => x.truncated = 'true', x => x.contexts.push(copy(x.contexts[0])), x => x.contexts[0].push(1),
    x => x.contexts[0][0] = '01', x => x.contexts[0][2] = 'unknown', x => x.contexts[0][3] = { known: false, extra: 1 },
    x => x.contexts[0][3] = { known: true }]) {
    const bad = copy(packet); mutate(bad); const target = create();
    target.owner.mergeContextLedger(newerRaw); const before = serialize(target.owner), rev = target.owner.getCacheRevision();
    assert.equal(target.owner.mergeContextLedger(JSON.stringify(bad)), false);
    assert.equal(serialize(target.owner), before); assert.equal(target.owner.getCacheRevision(), rev);
  }
  const delayed = create(); delayed.clock(600100); assert.equal(delayed.owner.mergeContextLedger(raw), true);
  delayed.clock(600101); assert.equal(delayed.owner.exportContextLedger(), null);
  assert.equal(delayed.owner.accept(delayed.receipt({ startedAt: 600050, completedAt: 600100 })), 0);
  assert.equal(delayed.owner.mergeContextLedger(raw), false);
  const rollback = create(undefined, { now: (() => { let count = 0; return () => ++count === 1 ? 300 : 99; })() });
  assert.equal(rollback.owner.mergeContextLedger(raw), false); assert.equal(rollback.owner.getCacheRevision(), 0);
  const oversized = create(); oversized.capture(Array.from({ length: 2000 }, (_, i) => row([], i + 1, 'synthetic.' + 'x'.repeat(2025) + i)), { requestStartedAt: 90 });
  const bounded = serialize(oversized.owner); assert.ok(bounded.length <= context.BosunHelperNoteActionState.MAX_CACHE_RAW);
  assert.ok(oversized.owner.exportContextLedger().contexts.length > 0 && oversized.owner.exportContextLedger().contexts.length < 2000);
  oversized.owner.mergeContextLedger(bounded);
  assert.equal(oversized.owner.exportContextLedger().conflicted, false, 'Own bounded echo must preserve full local context');
  assert.equal(oversized.owner.exportContextLedger().truncated, true);
  const boundedTarget = create(); assert.equal(boundedTarget.owner.mergeContextLedger(bounded), true);
  boundedTarget.owner.clear(); assert.equal(boundedTarget.owner.exportContextLedger(), null);
  assert.equal(boundedTarget.owner.accept(boundedTarget.receipt()), 0);
  const third = create(row([note(), note('2026-01-01T00:00:01Z')])); third.capture(undefined, { requestStartedAt: 90 });
  const thirdRaw = serialize(third.owner), packets = [raw, conflictRaw, thirdRaw];
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const target = create(); for (const index of order) target.owner.mergeContextLedger(packets[index]);
    assert.equal(target.owner.exportContextLedger().conflicted, true);
    assert.equal(target.owner.exportContextLedger().contexts.length, 0);
    assert.equal(target.owner.accept(target.receipt()), 0);
  }
  const postAction = create(row([note()])); postAction.capture(undefined, { requestStartedAt: 260, observedAt: 270 });
  const postActionRaw = serialize(postAction.owner);
  const inFlight = create(); inFlight.capture([row()], { requestStartedAt: 90 }); inFlight.owner.accept(inFlight.receipt());
  const fence = JSON.stringify(inFlight.owner.exportLedger()); inFlight.owner.mergeContextLedger(postActionRaw);
  assert.equal(JSON.stringify(inFlight.owner.exportLedger()), fence, 'Context import rewrote an in-flight native fence');
  assert.equal(inFlight.owner.hasPending('1'), true);
  assert.equal(inFlight.describe(row([note()])).status, 'confirmed');
  const delayedOldRequest = copy(packet); delayedOldRequest.requestStartedAt = 80; delayedOldRequest.observedAt = 190;
  const windowGuard = create(); windowGuard.owner.mergeContextLedger(newerRaw);
  assert.equal(windowGuard.owner.mergeContextLedger(JSON.stringify(delayedOldRequest)), false);
  assert.equal(serialize(windowGuard.owner), newerRaw, 'Later receipt from an older request replaced a newer context');
  let brokenClock = false;
  const broken = create(undefined, { now: () => { if (brokenClock) throw Error('synthetic clock'); return 300; } });
  broken.capture([row()], { requestStartedAt: 90 }); brokenClock = true;
  assert.equal(broken.owner.exportContextLedger(), null); assert.equal(broken.owner.mergeContextLedger(raw), false);
  const partialA = copy(packet), partialB = copy(packet);
  partialA.truncated = true; partialB.truncated = true;
  partialB.contexts[0][0] = '2'; partialB.contexts[0][1] = 'synthetic.other{}';
  const partialOwner = create();
  assert.equal(partialOwner.owner.mergeContextLedger(JSON.stringify(partialA)), true);
  assert.equal(partialOwner.owner.mergeContextLedger(JSON.stringify(partialB)), true);
  assert.equal(partialOwner.owner.exportContextLedger().contexts.length, 2);
  const conflictPartial = copy(partialB); conflictPartial.contexts[0][3] = history(row([note()]));
  assert.equal(partialOwner.owner.mergeContextLedger(JSON.stringify(conflictPartial)), true);
  assert.equal(partialOwner.owner.exportContextLedger().conflicted, true, 'Partial packets must not relax conflicting proof guards');
  const partialOwnerReverse = create(); partialOwnerReverse.owner.mergeContextLedger(JSON.stringify(partialB));
  partialOwnerReverse.owner.mergeContextLedger(JSON.stringify(partialA));
  const completeUnion = copy(packet); completeUnion.contexts.push(copy(partialB.contexts[0]));
  assert.equal(partialOwnerReverse.owner.mergeContextLedger(JSON.stringify(completeUnion)), true);
  assert.equal(partialOwnerReverse.owner.exportContextLedger().truncated, false);
  assert.equal(partialOwnerReverse.owner.exportContextLedger().contexts.length, 2);
  for (const advance of [false, true]) {
    const target = create(); target.capture([row()], { requestStartedAt: 90 }); target.owner.accept(target.receipt());
    assert.equal(target.describe(row([note()])).status, 'confirmed');
    if (advance) target.owner.mergeContextLedger(postActionRaw);
    assert.equal(target.owner.mergeContextLedger(conflictRaw), true);
    assert.equal(target.owner.status('1', row().AlertKey).status, 'unverified', 'Conflicting pre-action proof must invalidate its native confirmation');
    assert.equal(target.owner.exportLedger().actions[0][11], null);
  }
  const refined = create(); refined.capture([row()], { requestStartedAt: 90 }); refined.owner.accept(refined.receipt());
  assert.equal(refined.describe(row([note()])).status, 'confirmed');
  const beforeRefine = refined.owner.exportLedger().actions[0];
  assert.equal(refined.owner.mergeContextLedger(newerRaw), true);
  assert.equal(refined.owner.status('1', row().AlertKey).status, 'absent', 'Later delivered pre-POST context must prevent confirmation by an already existing Note');
  const afterRefine = refined.owner.exportLedger().actions[0];
  for (const index of [0, 1, 2, 3, 4, 5, 6, 7]) assert.equal(afterRefine[index], beforeRefine[index], 'Context refinement changed immutable native metadata');
  assert.equal(afterRefine[15], 140); assert.equal(afterRefine[16], 150);
  const setConflict = create(); setConflict.capture([row()], { requestStartedAt: 90 }); setConflict.owner.accept(setConflict.receipt());
  setConflict.describe(row([note()])); setConflict.owner.mergeContextLedger(JSON.stringify(partialB));
  assert.equal(setConflict.owner.status('1', row().AlertKey).status, 'unverified', 'Whole-window contradiction left a native baseline trusted');
  const source = create(); source.capture([row()], { requestStartedAt: 90 }); source.owner.accept(source.receipt());
  source.describe(row([note()])); const nativeRaw = JSON.stringify(source.owner.exportLedger());
  const contextFirst = create(); contextFirst.owner.mergeContextLedger(newerRaw);
  assert.equal(contextFirst.owner.mergeLedger(nativeRaw, { live: true }), true);
  assert.equal(contextFirst.owner.status('1', row().AlertKey).status, 'absent', 'Context/action arrival order bypassed baseline refinement');
  const conflictFirst = create(); conflictFirst.owner.mergeContextLedger(raw); conflictFirst.owner.mergeContextLedger(conflictRaw);
  conflictFirst.owner.mergeLedger(nativeRaw, { live: true });
  assert.equal(conflictFirst.owner.status('1', row().AlertKey).status, 'unverified', 'Late native fence ignored a retained context conflict');
}
{
  const actions = create();
  const notes = context.BosunHelperAlertNoteState.createAlertNoteState({ actionState: actions.owner,
    getIdentity: data.getNoteActionIdentity, readHistory: data.getNoteActionHistory, readEvidence: data.getEntityNoteEvidence,
    normalizeChildren: x => x || [], getChildStableKey: x => 'id:' + x.State.Id, getGroupStableKey: x => 'id:' + x.State.Id,
    getSeverity: () => 'warning', getGroupSeverity: () => 'warning', now: () => 300 });
  const entity = row([note()]), group = { Children: [entity] };
  notes.update({ Groups: { NeedAck: [], Acknowledged: [group] } }, { completeResponse: true, observedAt: 100, requestStartedAt: 90 });
  const reopened = notes.update({ Groups: { NeedAck: [group], Acknowledged: [] } }, { completeResponse: true, observedAt: 150, requestStartedAt: 140 });
  assert.equal(reopened.getById('id:1').note, 'absent');
  assert.equal(reopened.getById('id:1').historicalNote, 'present', 'Current reaction requirement must not replace historical API evidence');
  notes.captureActionContext(); assert.equal(actions.owner.exportContextLedger().contexts[0][2], 'present');
}
{
  const origin = 'https://bosun.example.test', oldNote = note('2026-01-01T00:00:00Z');
  const newerNote = note('2026-01-01T00:00:01Z');
  const key = row().AlertKey, before = history(row([oldNote]));
  const packet = section => JSON.stringify({ version: 2, origin, requestStartedAt: 90, observedAt: 100,
    conflicted: false, truncated: false, contexts: [['1', key, 'present', before,
      section === 'Acknowledged' ? { section } : { section, history: before }]] });
  const make = (section, wrap = state => state) => {
    const actions = create(); assert.equal(actions.owner.mergeContextLedger(packet(section)), true);
    const notes = context.BosunHelperAlertNoteState.createAlertNoteState({ actionState: wrap(actions.owner),
      getIdentity: data.getNoteActionIdentity, readHistory: data.getNoteActionHistory, readEvidence: data.getEntityNoteEvidence,
      normalizeChildren: x => x || [], getChildStableKey: x => 'id:' + x.State.Id, getGroupStableKey: x => 'id:' + x.State.Id,
      getSeverity: () => 'warning', getGroupSeverity: () => 'warning', now: () => 300 });
    const read = (list, more = {}) => notes.update({ Groups: { NeedAck: [{ Children: [row(list)] }], Acknowledged: [] } },
      { completeResponse: true, requestStartedAt: 140, observedAt: 150, ...more }).getById('id:1');
    return { actions, notes, read };
  };
  for (const section of ['Acknowledged', 'NeedAck']) {
    const cold = make(section), old = cold.read([oldNote]);
    assert.equal(old.note, 'absent', 'A cold Note owner ignored trusted reaction evidence');
    assert.equal(old.requiresReaction, true); assert.equal(old.historicalNote, 'present');
    assert.equal(cold.read([oldNote]).note, 'absent');
    assert.equal(cold.read([oldNote, newerNote]).note, 'present');
    assert.equal(cold.read([oldNote, newerNote]).requiresReaction, false);
    const partial = make(section); assert.equal(partial.read([oldNote], { completeResponse: false }).note, 'unknown');
    assert.equal(partial.read([oldNote]).note, 'absent');
    for (const bad of [{ requestStartedAt: undefined }, { requestStartedAt: 95 }, { requestStartedAt: 151 }]) {
      const unordered = make(section); assert.equal(unordered.read([oldNote], bad).note, 'unknown');
      assert.equal(unordered.read([oldNote]).note, 'absent', 'An unordered first read lost the trusted epoch');
    }
    const different = make(section);
    const other = different.notes.update({ Groups: { NeedAck: [{ Children: [row([oldNote], 2, 'synthetic.other{}')] }], Acknowledged: [] } },
      { completeResponse: true, requestStartedAt: 140, observedAt: 150 }).getById('id:2');
    assert.equal(other.note, 'present', 'Trusted epoch crossed the strong identity boundary');
    assert.equal(make(section).read([oldNote], { requestStartedAt: 90, observedAt: 100 }).note,
      section === 'NeedAck' ? 'absent' : 'unknown', 'Only a same-window NeedAck proof may establish the current epoch');
    const unknown = make(section), raw = JSON.parse(packet('NeedAck'));
    raw.requestStartedAt = 110; raw.observedAt = 120; raw.contexts[0][4].history = null;
    assert.equal(unknown.actions.owner.mergeContextLedger(JSON.stringify(raw)), true);
    assert.equal(unknown.read([oldNote, newerNote]).note, 'unknown', 'An unknown reaction baseline confirmed a Note');
    assert.equal(unknown.read([oldNote, newerNote]).note, 'unknown', 'Unchanged history converted uncertainty into absence');
    unknown.notes.captureActionContext();
    const recovered = JSON.stringify(unknown.actions.owner.exportContextLedger());
    assert.equal(JSON.parse(recovered).version, 3, 'Trusted context lost the uncertain baseline provenance');
    assert.equal(JSON.parse(recovered).contexts[0][4].uncertain, true);
    for (const mutate of [p => p.version = 4, p => p.version = 2, p => p.contexts[0][4].uncertain = false,
      p => p.contexts[0][4].uncertain = 'true', p => p.contexts[0][4].section = 'Acknowledged',
      p => p.contexts[0][4].extra = true]) {
      const malformed = JSON.parse(recovered); mutate(malformed);
      const target = create(); assert.equal(target.owner.mergeContextLedger(JSON.stringify(malformed)), false);
      assert.equal(target.owner.getCacheRevision(), 0);
    }
    assert.equal(create().owner.restoreCache(recovered), false, 'Trusted reaction schema was accepted as page-writable cache');
    const conflicted = create(); assert.equal(conflicted.owner.mergeContextLedger(recovered), true);
    const downgraded = JSON.parse(recovered); downgraded.version = 2; delete downgraded.contexts[0][4].uncertain;
    assert.equal(conflicted.owner.mergeContextLedger(JSON.stringify(downgraded)), true);
    assert.equal(conflicted.owner.exportContextLedger().conflicted, true, 'Same-window replay erased uncertainty');
    const resumed = make(section);
    assert.equal(resumed.actions.owner.mergeContextLedger(recovered), true);
    assert.equal(resumed.read([oldNote, newerNote], { requestStartedAt: 160, observedAt: 170 }).note, 'unknown',
      'A restored uncertain baseline converted an existing Note into a definite negative');
    assert.equal(resumed.read([oldNote, newerNote, note('2026-01-01T00:00:02Z')],
      { requestStartedAt: 160, observedAt: 170 }).note, 'present');
    assert.equal(unknown.read([oldNote, newerNote, note('2026-01-01T00:00:02Z')]).note, 'present',
      'A new Note could never close an epoch after its history recovered');
    assert.equal(unknown.read([oldNote, newerNote, note('2026-01-01T00:00:02Z')]).epochUncertain, undefined);
    const partialUnknown = make(section);
    assert.equal(partialUnknown.actions.owner.mergeContextLedger(JSON.stringify(raw)), true);
    const partialUncertain = partialUnknown.read([oldNote], { completeResponse: false });
    assert.equal(partialUncertain.note, 'unknown'); assert.equal(partialUncertain.epochHistory, null);
    const missing = partialUnknown.read([]);
    assert.equal(missing.note, 'absent', 'A full absence was mistaken for an unconfirmed Note');
    assert.equal(partialUnknown.read([newerNote]).note, 'present');
    const untimed = make(section), untimedRaw = JSON.parse(packet('NeedAck'));
    untimedRaw.requestStartedAt = 110; untimedRaw.observedAt = 120;
    untimedRaw.contexts[0][4].history = history(row([{ Type: 'Note' }]));
    assert.equal(untimed.actions.owner.mergeContextLedger(JSON.stringify(untimedRaw)), true);
    assert.equal(untimed.read([oldNote]).note, 'unknown');
    assert.equal(untimed.read([oldNote, newerNote]).note, 'present', 'A recovered timestamp proof remained permanently unknown');
  }
  let throws = true, calls = 0;
  const failing = make('NeedAck', state => ({ ...state, getReactionContext(identity) {
    calls++; if (throws) throw Error('synthetic private failure'); return state.getReactionContext(identity);
  } }));
  assert.equal(failing.read([oldNote]).note, 'unknown');
  throws = false; assert.equal(failing.read([oldNote]).note, 'absent');
  assert.equal(failing.read([oldNote, newerNote]).note, 'present');
  const settledCalls = calls;
  assert.equal(failing.read([oldNote, newerNote]).note, 'present'); assert.equal(calls, settledCalls);
  throws = true;
  assert.equal(failing.read({}).displayNote, 'present', 'Context transport uncertainty erased a previously confirmed display');
  const native = create();
  native.capture([row([oldNote, newerNote])], { observedAt: 180, requestStartedAt: 170 });
  assert.equal(native.owner.accept(native.receipt()), 1);
  const coldNative = make('NeedAck');
  assert.equal(coldNative.actions.owner.mergeLedger(JSON.stringify(native.owner.exportLedger()), { live: true }), true);
  const pending = coldNative.read([oldNote, newerNote], { requestStartedAt: 190, observedAt: 280 });
  assert.equal(pending.note, 'unknown'); assert.equal(pending.reactionStatus, 'pending');
  const negative = coldNative.read([oldNote, newerNote], { requestStartedAt: 260, observedAt: 280 });
  assert.equal(negative.note, 'absent'); assert.equal(negative.reactionStatus, 'absent');
}
{
  const first = note('2026-01-01T00:00:00Z'), between = note('2026-01-01T00:00:01Z');
  const final = note('2026-01-01T00:00:02Z');
  for (const [requestStartedAt, completeResponse, expected, uncertainBaseline] of [
    [260, true, 'absent'], [190, true, 'unknown'], [260, false, 'unknown'], [260, true, 'unknown', true]
  ]) {
    const actions = create();
    const notes = context.BosunHelperAlertNoteState.createAlertNoteState({ actionState: actions.owner,
      getIdentity: data.getNoteActionIdentity, readHistory: data.getNoteActionHistory, readEvidence: data.getEntityNoteEvidence,
      normalizeChildren: x => x || [], getChildStableKey: x => 'id:' + x.State.Id, getGroupStableKey: x => 'id:' + x.State.Id,
      getSeverity: () => 'warning', getGroupSeverity: () => 'warning', now: () => 300 });
    const payload = (section, list) => ({ Groups: { NeedAck: section === 'NeedAck' ? [{ Children: [row(list)] }] : [],
      Acknowledged: section === 'Acknowledged' ? [{ Children: [row(list)] }] : [] } });
    notes.update(payload('Acknowledged', [first]), { completeResponse: true, observedAt: 100, requestStartedAt: 90 });
    notes.update(payload('NeedAck', [first]), { completeResponse: true, observedAt: 150, requestStartedAt: 140 });
    actions.capture([row([first, uncertainBaseline ? { Type: 'Note' } : between])], { observedAt: 180, requestStartedAt: 170 });
    assert.equal(actions.owner.accept(actions.receipt()), 1);
    const record = notes.update(payload('NeedAck', [first, between]), { completeResponse, observedAt: 280,
      requestStartedAt, sourceVersion: 1 }).getById('id:1');
    assert.equal(record.note, expected, 'Epoch proof bypassed the newer native Note confirmation fence');
    assert.equal(record.requiresReaction, !completeResponse, 'Only a complete newer Note proof may close the previous Ack episode');
    assert.equal(record.reactionStatus, !completeResponse || requestStartedAt <= 250 ? 'pending' : uncertainBaseline ? 'unverified' : 'absent');
    if (uncertainBaseline) {
      actions.capture([row([first, between])], { observedAt: 280, requestStartedAt: 260 });
      assert.equal(actions.owner.accept(actions.receipt({ sequence: 2, startedAt: 285, completedAt: 286 })), 1);
    }
    const confirmed = notes.update(payload('NeedAck', [first, between, final]), { completeResponse: true,
      observedAt: 300, requestStartedAt: 290, sourceVersion: 2 }).getById('id:1');
    assert.equal(confirmed.note, 'present'); assert.equal(confirmed.reactionStatus, 'confirmed');
  }
}
{
  const h = create(); assert.equal(h.capture(), 1); assert.equal(h.owner.accept(h.receipt()), 1);
  assert.equal(h.describe().status, 'absent'); assert.equal(h.describe().note, 'absent');
  assert.equal(h.describe(row([note()]), { sourceVersion: 2, requestStartedAt: 290, observedAt: 300 }).status, 'confirmed');
  assert.equal(h.describe(row(), { sourceVersion: 3, requestStartedAt: 270, observedAt: 295 }).status, 'confirmed',
    'Older request overwrote a newer persisted Note');
  assert.equal(h.describe(row(), { sourceVersion: 4, requestStartedAt: 301, observedAt: 302 }).status, 'absent');
  assert.equal(h.owner.accept(h.receipt()), 0, 'Replay accepted');
  h.owner.clear(); assert.equal(h.describe(), null); assert.equal(h.owner.accept(h.receipt()), 0);
}
for (const metadata of [{ sourceComplete: false }, { requestStartedAt: undefined }, { requestStartedAt: null },
  { requestStartedAt: 250 }, { requestStartedAt: 200 }, { requestStartedAt: 300 }, { observedAt: NaN }]) {
  const h = create(row([note()])); h.capture(); h.owner.accept(h.receipt());
  assert.equal(h.describe(undefined, metadata).status, 'pending', JSON.stringify(metadata));
}
{
  const h = create(row([note()])); h.capture(); h.owner.accept(h.receipt());
  assert.equal(h.describe().status, 'absent', 'Historical Note confirmed a new write');
  assert.equal(h.describe(row([note(), note('2026-01-01T00:00:00.123456790Z')]),
    { sourceVersion: 2, requestStartedAt: 290, observedAt: 300 }).status, 'confirmed', 'Nanoseconds were truncated');
}
{
  const h = create(row([note(undefined, true)])); h.capture(); h.owner.accept(h.receipt());
  assert.equal(h.describe(row([note()])).status, 'absent', 'Uncancelled old Note counted as a new Note');
}
{
  const h = create(row([note()])); h.capture(); h.owner.accept(h.receipt());
  assert.equal(h.describe(row([note(), note()])).status, 'confirmed', 'Equal-time additional action lost');
}
{
  const h = create(row([note(), note('2026-01-01T00:00:00.123456790Z')])); h.capture(); h.owner.accept(h.receipt());
  assert.equal(h.describe(row([note()])).status, 'unverified', 'Truncated history treated as a negative confirmation');
  assert.equal(h.describe().note, 'unknown');
}
{
  const h = create(); h.capture(); h.owner.accept(h.receipt());
  assert.equal(h.describe(row([{ Type: 'future-action' }])).status, 'unverified');
  assert.equal(h.describe(row([note()]), { sourceVersion: 2, requestStartedAt: 290, observedAt: 300 }).status, 'confirmed');
  assert.equal(h.describe(row([], 2)), null, 'New State.Id inherited old action');
  assert.equal(h.describe(row([], 1, 'synthetic.other{}')), null, 'Different AlertKey inherited old action');
}
{
  const h = create(); h.capture(); h.owner.accept(h.receipt({ type: 'ack' }));
  assert.equal(h.describe(undefined, { requestStartedAt: 200 }).status, 'pending');
  assert.equal(h.describe(undefined, {}, 'Acknowledged').status, 'confirmed');
  assert.equal(h.describe(undefined, { sourceVersion: 2, requestStartedAt: 290, observedAt: 300 }).status, 'absent');
  assert.equal(Object.hasOwn(h.describe(), 'note'), false, 'Ack altered Note facts');
  h.clock(400); h.owner.accept(h.receipt({ sequence: 2, startedAt: 310, completedAt: 320 }));
  assert.equal(h.describe(row([note()]), { sourceVersion: 3, requestStartedAt: 330, observedAt: 340 }).status, 'confirmed',
    'A subsequent Note lost the qualified baseline captured during Ack verification');
}
{
  const h = create(); assert.equal(h.capture([row(), row()]), 0);
  assert.equal(h.owner.accept(h.receipt()), 0);
  assert.equal(h.capture([row(), row([], 2), row([], 2, 'synthetic.other{}')]), 0);
  assert.equal(h.capture(undefined, { sourceComplete: false }), 0);
  assert.equal(h.capture(undefined, { isCurrent: () => false }), 0);
  h.capture(); h.clock(601000); assert.equal(h.owner.accept(h.receipt({ completedAt: 600999 })), 0);
}
{
  const h = create(); h.capture(); h.owner.accept(h.receipt({ sequence: 2 }));
  assert.equal(h.owner.accept(h.receipt()), 0);
  assert.equal(h.owner.accept(h.receipt({ source: 'other', startedAt: 190 })), 0);
  assert.equal(h.owner.accept(h.receipt({ source: 'other', startedAt: 201 })), 1);
}
{
  const h = create(); h.capture(); h.owner.accept(h.receipt());
  h.describe(row([note()])); h.clock(400);
  assert.equal(h.owner.accept(h.receipt({ sequence: 2, startedAt: 290, completedAt: 300 })), 1);
  assert.equal(h.describe(row([note()]), { sourceVersion: 2, requestStartedAt: 310, observedAt: 320 }).status, 'absent',
    'Second Note reused the first action as persistence proof');
}
{
  const h = create(); h.capture(); h.owner.accept(h.receipt()); h.clock(400);
  h.owner.accept(h.receipt({ sequence: 2, startedAt: 240, completedAt: 300 }));
  assert.equal(h.describe(row([note()]), { sourceVersion: 2, requestStartedAt: 310, observedAt: 320 }).status, 'unverified',
    'Overlapping actions without a new baseline must remain unverified');
}
{
  const h = create();
  const owner = context.BosunHelperAlertNoteState.createAlertNoteState({ actionState: h.owner,
    readEvidence: data.getEntityNoteEvidence, normalizeChildren: value => value || [],
    getChildStableKey: entity => 'id:' + entity.State.Id, getGroupStableKey: entity => 'id:' + entity.State.Id,
    getSeverity: () => 'warning', getGroupSeverity: () => 'warning', now: () => 300 });
  const body = actions => ({ Groups: { NeedAck: [{ Children: [row(actions)] }], Acknowledged: [] } });
  const metadata = { sourceVersion: 1, observedAt: 100, requestStartedAt: 50, completeResponse: true };
  owner.update(body([]), metadata); assert.equal(owner.captureActionContext(), 1);
  owner.clear({ preserveActionContext: true }); h.owner.accept(h.receipt());
  let view = owner.update(body([]), { ...metadata, sourceVersion: 2 });
  assert.equal(view.getById('id:1').reactionStatus, 'pending'); assert.equal(view.total, 1);
  view = owner.update(body([note()]), { ...metadata, sourceVersion: 3, requestStartedAt: 260, observedAt: 280 });
  assert.equal(view.getById('id:1').reactionStatus, 'confirmed'); assert.equal(view.total, 0);
  assert.equal(view.getById('id:1').historicalNote, 'present');
  owner.markReadError();
  view = owner.update(body([]), { ...metadata, sourceVersion: 4, requestStartedAt: 60 });
  assert.equal(view.getById('id:1').note, 'present', 'Old read overrode the action fence');
  assert.equal(owner.getReadStatus(), 'error');
  view = owner.update(body([]), { ...metadata, sourceVersion: 5, requestStartedAt: 310, observedAt: 320 });
  assert.equal(view.getById('id:1').note, 'absent'); assert.equal(view.total, 1);
  owner.clear(); assert.equal(h.owner.hasPending('1'), false); assert.equal(h.owner.status('1', row().AlertKey), null);
}
{
  const h = create(row(), { limit: 2 });
  assert.equal(h.capture([row(), row([], 2, 'synthetic.other{}'), row([], 3, 'synthetic.third{}')]), 2);
  assert.equal(h.owner.accept(h.receipt({ keys: [row().AlertKey, 'synthetic.other{}'], ids: [1, 2] })), 2);
  assert.equal(h.owner.accept(h.receipt({ keys: [row().AlertKey, row().AlertKey] })), 0);
  h.capture([row([], 4, 'synthetic.fourth{}')]);
  assert.equal(h.owner.accept(h.receipt({ keys: ['synthetic.fourth{}'] })), 0);
}
for (const type of ['note', 'ack']) {
  const a = row([], 1), b = row([], 2);
  const h = create(a);
  h.capture([b]);
  assert.equal(h.owner.accept(h.receipt({ type })), 0, 'Pre-POST snapshot must not rebind A to B');
  assert.equal(h.owner.status('2', b.AlertKey), null);
  assert.equal(h.owner.accept(h.receipt({ type, ids: undefined })), 0, 'ID-less selection must not create a fence');
  assert.equal(h.owner.accept(h.receipt({ type, ids: [2] })), 1, 'Explicit selection of B still works');
  assert.equal(h.owner.status('1', a.AlertKey), null);
}
{
  const h = create();
  const owner = context.BosunHelperAlertNoteState.createAlertNoteState({ actionState: h.owner,
    readEvidence: data.getEntityNoteEvidence, normalizeChildren: value => value || [],
    getChildStableKey: entity => 'id:' + entity.State.Id, getGroupStableKey: entity => 'id:' + entity.State.Id,
    getSeverity: () => 'warning', getGroupSeverity: () => 'warning', now: () => 300 });
  const groups = { NeedAck: [{ Children: [row()] }], Acknowledged: [] };
  owner.update({ Groups: groups }, { observedAt: 100, sourceVersion: 1, completeResponse: true });
  owner.captureActionContext(); h.owner.accept(h.receipt());
  groups.NeedAck[0].Children[0].State.Actions = [note()]; groups.Acknowledged.push({ Children: [row()] });
  let view = owner.update({ Groups: groups }, { observedAt: 280, requestStartedAt: 260, sourceVersion: 2, completeResponse: true });
  assert.equal(view.getById('id:1').note, 'unknown', 'Contradictory section membership confirmed a Note');
  assert.equal(view.getById('id:1').reason, 'ambiguous-identity'); assert.equal(view.complete, false);
  assert.equal(h.owner.status('1', row().AlertKey).status, 'pending');
  groups.Acknowledged = [];
  view = owner.update({ Groups: groups }, { observedAt: 300, requestStartedAt: 290, sourceVersion: 3, completeResponse: true });
  assert.equal(view.getById('id:1').note, 'present'); assert.equal(view.complete, true);
}
{
  const window = new EventTarget(), seen = [];
  const isolated = vm.createContext({ window, document: { readyState: 'loading' }, CustomEvent, Object,
    Array, Set, Number, JSON, globalThis: null });
  vm.runInContext('globalThis = this;', isolated);
  vm.runInContext(fs.readFileSync(path.join(root, 'src/bosun/note-action-observer.js'), 'utf8'), isolated);
  isolated.BosunHelperNoteActionObserver.start(value => seen.push(value));
  window.dispatchEvent(new CustomEvent('bosun-helper-note-action-result-v1', { detail: JSON.stringify({
    version: 2, ids: [1], type: 'note', source: 'a'.repeat(32), sequence: 1, keys: ['synthetic.note{}'], startedAt: 1, completedAt: 2
  }) }));
  assert.equal(seen.length, 0, 'Missing MAIN guard must not accept a forged receipt');
  isolated.BosunHelperNoteActionObserver.stop();
}
{
  const h = create(); h.capture(); h.owner.accept(h.receipt()); h.clock(400);
  h.describe(row([note()]), { requestStartedAt: 260, observedAt: 350 });
  assert.equal(h.owner.accept(h.receipt({ sequence: 2, startedAt: 300, completedAt: 360 })), 1);
  assert.equal(h.describe(row([note()]), { sourceVersion: 2, requestStartedAt: 370, observedAt: 390 }).status, 'unverified',
    'A response completed after the second POST began became its pre-action baseline');
}
{
  const h = create(); h.capture(); h.owner.accept(h.receipt({ sequence: 2, startedAt: 220, completedAt: 250 }));
  assert.equal(h.describe(row([note()])).status, 'confirmed');
  const before = h.owner.getCacheRevision();
  assert.equal(h.owner.accept(h.receipt({ sequence: 1, startedAt: 200, completedAt: 290 })), 0,
    'A late older native receipt was counted as the new action');
  assert.ok(h.owner.getCacheRevision() > before, 'A late older native receipt did not update the causal floor');
  assert.equal(h.owner.status('1', row().AlertKey).status, 'unverified', 'Late native completion preserved a premature confirmation');
  assert.equal(h.owner.exportLedger().actions[0][5], 2, 'Late native completion replaced the newer action');
  assert.equal(h.owner.accept(h.receipt({ sequence: 1, startedAt: 200, completedAt: 290 })), 0, 'Old native completion was not idempotent');
  assert.equal(h.describe(row(), { sourceVersion: 2, requestStartedAt: 291, observedAt: 300 }).status, 'absent');
}
{
  const h = create(); h.capture(); h.owner.accept(h.receipt()); h.clock(400);
  h.describe(row([note()]), { requestStartedAt: 260, observedAt: 280 });
  const beforeSecond = row([note(), note('2026-01-01T00:00:01Z')]);
  h.capture([beforeSecond], { observedAt: 290, requestStartedAt: 285 });
  h.owner.accept(h.receipt({ sequence: 2, startedAt: 300, completedAt: 310 }));
  assert.equal(h.describe(beforeSecond, { sourceVersion: 2, requestStartedAt: 320, observedAt: 330 }).status, 'absent',
    'A newer pre-action context was replaced by an older read from the previous action');
}
{
  const original = create(row([note()])); original.capture();
  const emptyProof = copy(history(row()));
  const contextsOnly = copy(original.owner.exportCache());
  contextsOnly.contexts[0][2] = 'absent'; contextsOnly.contexts[0][4] = emptyProof;
  const forgedContext = create();
  assert.equal(forgedContext.owner.restoreCache(JSON.stringify(contextsOnly)), true);
  assert.equal(forgedContext.owner.accept(forgedContext.receipt()), 1);
  assert.equal(forgedContext.owner.hasPending('1'), true, 'A real native success lost provisional UI after session restore');
  assert.equal(forgedContext.owner.status('1', row().AlertKey).status, 'pending');
  assert.equal(forgedContext.describe(row([note()])).note, 'unknown',
    'Page-writable cached baseline turned an old Note into confirmation of a new native POST');
  original.owner.accept(original.receipt());
  const forgedFence = copy(original.owner.exportCache()); forgedFence.actions[0][11] = emptyProof;
  const forgedAction = create(); assert.equal(forgedAction.owner.restoreCache(JSON.stringify(forgedFence)), true);
  assert.equal(forgedAction.describe(row([note()])).note, 'unknown',
    'Page-writable action history authorized a fake new Note on a real API read');
  const staleRead = copy(original.owner.exportCache());
  staleRead.actions[0].splice(8, 7, 'absent', 'absent', false, emptyProof, 260, 280, emptyProof);
  const cachedRead = create(); assert.equal(cachedRead.owner.restoreCache(JSON.stringify(staleRead)), true);
  assert.equal(cachedRead.owner.accept(cachedRead.receipt({ sequence: 2, startedAt: 290, completedAt: 295 })), 1);
  assert.equal(cachedRead.describe(row([note()]), { requestStartedAt: 296, observedAt: 300 }).note, 'unknown',
    'A restored lastHistory was treated as a trusted baseline before a new native action');
}
{
  const h = create(row([note()])); h.capture(); h.owner.accept(h.receipt());
  const cache = copy(h.owner.exportCache()), raw = JSON.stringify(cache), restored = create();
  const untrustedPageCache = create(); assert.equal(untrustedPageCache.owner.restoreCache(raw), true);
  assert.equal(untrustedPageCache.owner.hasPending('1'), false,
    'Page-writable session data alone authorized the provisional grey marker without a native receipt');
  assert.equal(cache.origin, 'https://bosun.example.test'); assert.equal(cache.contexts.length, 1); assert.equal(cache.actions.length, 1);
  assert.ok(!/Message|User|synthetic note|RawRuleConf/.test(raw), 'Cache retained raw action fields');
  assert.equal(restored.owner.restoreCache(raw), true); assert.equal(restored.owner.hasPending('1'), false);
  assert.equal(restored.owner.status('1', row().AlertKey).status, 'unverified');
  assert.equal(restored.owner.restoreCache(raw), false, 'Repeated restore replaced current state');
  const cleared = create(); cleared.owner.clear();
  assert.equal(cleared.owner.restoreCache(raw), false, 'Late restore revived cleaned action state');
  assert.equal(restored.owner.accept(h.receipt()), 0, 'Reload allowed receipt replay');
  assert.equal(restored.describe(row([note()])).status, 'unverified', 'Cached pending accepted a historical Note');
  assert.equal(restored.describe(row([note(), note('2026-01-01T00:00:01Z')]),
    { sourceVersion: 2, requestStartedAt: 290, observedAt: 300 }).status, 'unverified',
    'An API Note authorized cached pre-action history without a trusted baseline');
  const again = create(); assert.equal(again.owner.restoreCache(JSON.stringify(restored.owner.exportCache())), true);
  const cachedPositive = again.describe(row(), { sourceVersion: 2, requestStartedAt: 200, observedAt: 280 });
  assert.equal(cachedPositive.note, 'unknown', 'Cached confirmation hid SLA without a new qualifying read');
  assert.equal(cachedPositive.status, 'unverified');
  again.clock(400);
  assert.equal(again.describe(row(), { sourceVersion: 2, requestStartedAt: 310, observedAt: 320 }).status, 'absent',
    'Local sourceVersion reuse after reload suppressed real revalidation');
  restored.clock(400);
  assert.equal(restored.owner.accept(restored.receipt({ sequence: 2, startedAt: 310, completedAt: 320 })), 1);
  assert.equal(restored.describe(row([note(), note('2026-01-01T00:00:01Z')]),
    { sourceVersion: 3, requestStartedAt: 330, observedAt: 340 }).status, 'absent',
    'A trusted new baseline accepted an old Note for the next native action');
  assert.equal(restored.describe(row([note(), note('2026-01-01T00:00:01Z'), note('2026-01-01T00:00:02Z')]),
    { sourceVersion: 4, requestStartedAt: 350, observedAt: 360 }).status, 'confirmed',
    'A new server history did not restore confirmation for a subsequent native action');
  assert.equal(create(row(), { origin: 'https://other.example.test' }).owner.restoreCache(raw), false);
  assert.equal(create(row(), { origin: null }).owner.exportCache(), null);
  const before = create(); before.capture();
  const withContext = create(); assert.equal(withContext.owner.restoreCache(JSON.stringify(before.owner.exportCache())), true);
  assert.equal(withContext.owner.accept(withContext.receipt()), 1, 'Reload lost a valid pre-action identity context');
  assert.equal(withContext.owner.hasPending('1'), true);
  assert.equal(withContext.describe(row([note()]), { requestStartedAt: 240, observedAt: 280 }).status, 'pending',
    'An early API read suppressed a real native action after session restore');
  assert.equal(withContext.describe(row([note()])).status, 'unverified',
    'Restored identity context authorized old history as a new Note');
  withContext.capture();
  withContext.clock(400);
  assert.equal(withContext.owner.accept(withContext.receipt({ sequence: 2, startedAt: 310, completedAt: 320 })), 1);
  assert.equal(withContext.describe(row([note(), note('2026-01-01T00:00:01Z')]),
    { sourceVersion: 2, requestStartedAt: 330, observedAt: 340 }).status, 'confirmed');
  const atBoundary = create(); atBoundary.clock(600250);
  assert.equal(atBoundary.owner.restoreCache(raw), true); assert.equal(atBoundary.owner.status('1', row().AlertKey).status, 'unverified');
  assert.equal(atBoundary.owner.exportCache().contexts.length, 0, 'New serialization extended context TTL');
  atBoundary.clock(600251); assert.equal(atBoundary.owner.exportCache(), null, 'Save extended action TTL');
  const expired = create(); expired.clock(600301); assert.equal(expired.owner.restoreCache(raw), false);
  for (const change of [c => c.version = 2, c => c.savedAt = 301, c => c.RawRuleConf = 'synthetic forbidden',
    c => c.contexts.push(c.contexts[0]), c => c.actions.push(c.actions[0]), c => c.actions[0].push('extra'),
    c => c.contexts[0][1] = ' ', c => c.actions[0][9] = 'present', c => c.actions[0][12] = 270,
    c => c.actions[0][4] = '', c => c.contexts[0][4].maxActive[2] = 2,
    c => c.contexts[0][4].RawRuleConf = 'synthetic forbidden', c => c.contexts[0][4].maxAll[1] = 1000000]) {
    const value = copy(cache); change(value); const fresh = create();
    assert.equal(fresh.owner.restoreCache(JSON.stringify(value)), false, change.toString());
    assert.equal(fresh.owner.hasPending('1'), false, 'Invalid cache was applied partially');
  }
  assert.equal(create().owner.restoreCache('x'.repeat(context.BosunHelperNoteActionState.MAX_CACHE_RAW + 1)), false);
  const rev = h.owner.getCacheRevision(); h.describe(row([note()]), { sourceVersion: 1 });
  assert.ok(h.owner.getCacheRevision() > rev);
  const sameRevision = h.owner.getCacheRevision(); h.describe(row([note()]), { sourceVersion: 2, requestStartedAt: 290, observedAt: 300 });
  assert.equal(h.owner.getCacheRevision(), sameRevision, 'Unchanged history/status caused another persistence write');
}
{
  const h = create();
  const rows = Array.from({ length: 2000 }, (_, i) => row([], i + 1, 'synthetic.cache{node=' + i + ',pad=' + 'x'.repeat(1800) + '}'));
  h.capture(rows);
  assert.equal(h.owner.accept(h.receipt({ keys: rows.map(row => row.AlertKey), ids: rows.map(row => row.State.Id) })), 2000);
  const cache = h.owner.exportCache(), raw = JSON.stringify(cache);
  assert.ok(raw.length <= context.BosunHelperNoteActionState.MAX_CACHE_RAW);
  assert.ok(cache.actions.length > 0 && cache.actions.length < 2000);
  assert.equal(create().owner.restoreCache(raw), true, 'Bounded cache did not round-trip');
  const sharedRaw = JSON.stringify(h.owner.exportLedger());
  assert.ok(sharedRaw.length <= context.BosunHelperNoteActionState.MAX_CACHE_RAW);
  assert.equal(create().owner.mergeLedger(sharedRaw), true, 'Bounded causal ledger did not round-trip');
}
{
  const h = create(); h.capture(); h.owner.accept(h.receipt());
  const ledger = h.owner.exportLedger(), raw = JSON.stringify(ledger);
  const nativeRevision = h.owner.getCacheRevision();
  assert.equal(h.owner.mergeLedger(raw, { live: true }), false, 'Worker echo changed its own native pending fence');
  assert.equal(h.owner.getCacheRevision(), nativeRevision);
  assert.equal(h.owner.status('1', row().AlertKey).status, 'pending');
  for (const live of ['true', 1, {}, null]) assert.equal(create().owner.mergeLedger(raw, { live }), false,
    'A non-boolean live flag authenticated cached provisional UI');
  assert.equal(ledger.version, 2); assert.equal(ledger.actions[0].length, 18); assert.equal(ledger.contexts.length, 0);
  assert.equal(ledger.actions[0][16], 100); assert.equal(ledger.actions[0][17], -1);
  const coldPending = create(); coldPending.owner.mergeLedger(raw);
  assert.equal(coldPending.owner.mergeLedger(raw, { live: true }), false);
  assert.equal(coldPending.owner.hasPending('1'), false, 'Replayed live packet promoted a restored pending receipt');
  const restored = create(); assert.equal(restored.owner.mergeLedger(raw), true);
  assert.equal(restored.owner.status('1', row().AlertKey).status, 'unverified'); assert.equal(restored.owner.hasPending('1'), false);
  assert.equal(restored.describe(row([note()])).status, 'confirmed', 'Trusted baseline could not revalidate a restored native receipt');
  const equalRead = create(); equalRead.owner.mergeLedger(JSON.stringify(restored.owner.exportLedger()));
  assert.equal(equalRead.describe(row([note()])).status, 'confirmed',
    'A current full response matching the persisted read window could not revalidate a trusted fence');
  const times = [300, 270];
  const rollback = create(row(), { now: () => times.shift() ?? 270 });
  assert.equal(rollback.owner.mergeLedger(JSON.stringify(restored.owner.exportLedger()), { live: true }), false,
    'Clock rollback during validation accepted a future read proof');
  const replay = restored.owner.getCacheRevision(); assert.equal(restored.owner.mergeLedger(raw, { live: true }), false);
  assert.equal(restored.owner.getCacheRevision(), replay, 'Stale pending packet changed a verified native action');
  const session = create(); assert.equal(session.owner.restoreCache(JSON.stringify(h.owner.exportCache())), true);
  assert.equal(session.owner.exportLedger(), null, 'Page-writable session fences entered the trusted export');
  session.describe(row()); assert.equal(session.owner.exportLedger(), null, 'An API read authenticated a cached native receipt');
  assert.equal(session.owner.accept(session.receipt({ sequence: 2, startedAt: 290, completedAt: 295 })), 1);
  const sanitized = session.owner.exportLedger(); assert.equal(sanitized.contexts.length, 0);
  assert.equal(sanitized.actions[0][11].known, true, 'New qualified lastHistory was not retained');
  const contaminated = create(); contaminated.owner.restoreCache(JSON.stringify(h.owner.exportCache()));
  contaminated.owner.accept(contaminated.receipt({ sequence: 2, startedAt: 290, completedAt: 295 }));
  const withoutProof = contaminated.owner.exportLedger();
  assert.equal(withoutProof.actions[0][11], null); assert.equal(withoutProof.actions[0][16], null);
  const upgraded = create(); upgraded.owner.restoreCache(JSON.stringify(h.owner.exportCache()));
  assert.equal(upgraded.owner.mergeLedger(raw, { live: true }), true);
  assert.equal(upgraded.owner.hasPending('1'), true, 'Authenticated native receipt did not replace the page cache');
  const second = create(row([], 2, 'synthetic.note{host=node-2}')); second.capture(); second.owner.accept(second.receipt());
  const combined = create(); combined.owner.mergeLedger(raw, { live: true });
  assert.equal(combined.owner.mergeLedger(JSON.stringify(second.owner.exportLedger()), { live: true }), true);
  assert.equal(combined.owner.hasPending('1'), true); assert.equal(combined.owner.hasPending('2'), true);
  assert.equal(combined.owner.exportLedger().actions.length, 2, 'A disjoint alert replaced the whole envelope');
  const saved = JSON.stringify(combined.owner.exportLedger()), revision = combined.owner.getCacheRevision();
  for (const mutate of [v => v.version = 3, v => v.origin = 'https://other.example.test', v => v.RawRuleConf = 'synthetic forbidden',
    v => v.actions[0][16] = 201, v => v.actions[0][15] = 101, v => v.actions[0][17] = 301,
    v => v.actions[0].pop(), v => v.contexts.push(['1', row().AlertKey, 'absent', 100, null])]) {
    const changed = copy(ledger); mutate(changed);
    assert.equal(combined.owner.mergeLedger(JSON.stringify(changed), { live: true }), false, mutate.toString());
    assert.equal(combined.owner.getCacheRevision(), revision); assert.equal(JSON.stringify(combined.owner.exportLedger()), saved);
  }
  const expired = create(); expired.clock(600301); assert.equal(expired.owner.mergeLedger(raw), false);
  assert.equal(create(row(), { limit: 1 }).owner.mergeLedger(saved), false, 'Over-capacity merge was applied partially');
}
{
  const a = create(); a.capture(); a.owner.accept(a.receipt({ source: 'source-a' }));
  a.describe(row([note()]));
  const b = create(); b.capture(); b.owner.accept(b.receipt({ source: 'source-b', startedAt: 220, completedAt: 260 }));
  b.describe(row([note()]), { requestStartedAt: 270, observedAt: 290 });
  const packets = [a.owner.exportLedger(), b.owner.exportLedger()];
  const states = [];
  for (const order of [packets, [...packets].reverse()]) {
    const receiver = create();
    for (const packet of order) assert.equal(receiver.owner.mergeLedger(JSON.stringify(packet), { live: true }), true);
    assert.equal(receiver.owner.status('1', row().AlertKey).status, 'unverified', 'Concurrent POST reused another action baseline');
    const revision = receiver.owner.getCacheRevision();
    for (const packet of order) assert.equal(receiver.owner.mergeLedger(JSON.stringify(packet), { live: true }), false);
    assert.equal(receiver.owner.getCacheRevision(), revision);
    states.push(copy(receiver.owner.exportLedger()).actions);
  }
  assert.deepEqual(states[0], states[1], 'Concurrent receipt order changed the final causal state');
  const later = create(row([note()])); later.capture(undefined, { observedAt: 270, requestStartedAt: 260 });
  later.owner.accept(later.receipt({ source: 'source-c', startedAt: 290, completedAt: 295 }));
  later.describe(undefined, { requestStartedAt: 296, observedAt: 300 });
  const target = create(); target.owner.mergeLedger(JSON.stringify(packets[0]), { live: true });
  assert.equal(target.owner.mergeLedger(JSON.stringify(later.owner.exportLedger()), { live: true }), true);
  assert.equal(target.owner.status('1', row().AlertKey).status, 'absent', 'Sequential native action confirmed an earlier Note');
  later.clock(400); later.describe(row([note(), note('2026-01-01T00:00:01Z')]), { sourceVersion: 2, requestStartedAt: 310, observedAt: 320 });
  target.clock(400);
  assert.equal(target.owner.mergeLedger(JSON.stringify(later.owner.exportLedger()), { live: true }), true);
  assert.equal(target.owner.status('1', row().AlertKey).status, 'confirmed');
  assert.equal(target.owner.mergeLedger(JSON.stringify(packets[0]), { live: true }), false);
  assert.equal(target.describe(row(), { sourceVersion: 3, requestStartedAt: 296, observedAt: 300 }).status, 'confirmed');
}
{
  const packets = [];
  for (const [source, startedAt, completedAt] of [['source-a', 200, 250], ['source-b', 220, 260], ['source-c', 230, 270]]) {
    const h = create(); h.capture(); h.owner.accept(h.receipt({ source, startedAt, completedAt }));
    h.describe(row([note()]), { requestStartedAt: 280, observedAt: 290 }); packets.push(h.owner.exportLedger());
  }
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]], results = [];
  for (const order of orders) {
    const h = create(); for (const index of order) h.owner.mergeLedger(JSON.stringify(packets[index]), { live: true });
    assert.equal(h.owner.status('1', row().AlertKey).status, 'unverified');
    results.push(copy(h.owner.exportLedger()).actions);
  }
  for (const result of results) assert.deepEqual(result, results[0], 'Three concurrent writers did not converge');
  const h = create(); h.capture(); h.owner.accept(h.receipt());
  h.describe(row([note()]));
  const positive = h.owner.exportLedger(), negativeOwner = create(); negativeOwner.capture(); negativeOwner.owner.accept(negativeOwner.receipt());
  negativeOwner.describe(row()); const negative = negativeOwner.owner.exportLedger();
  const conflict = create(); conflict.owner.mergeLedger(JSON.stringify(positive), { live: true });
  conflict.owner.mergeLedger(JSON.stringify(negative), { live: true });
  assert.equal(conflict.owner.status('1', row().AlertKey).status, 'unverified', 'Contradictory same-window API histories chose a positive result');
  const revision = conflict.owner.getCacheRevision();
  assert.equal(conflict.owner.mergeLedger(JSON.stringify(positive), { live: true }), false);
  assert.equal(conflict.owner.getCacheRevision(), revision, 'A repeated conflicting history restored a positive result');
  assert.equal(conflict.describe(row([note()]), { sourceVersion: 2, requestStartedAt: 290, observedAt: 300 }).status, 'confirmed');
}
{
  const slow = create(); slow.capture(); slow.owner.accept(slow.receipt({ source: 'source-slow', startedAt: 200, completedAt: 290 }));
  const fast = create(); fast.capture(); fast.owner.accept(fast.receipt({ source: 'source-fast', startedAt: 220, completedAt: 250 }));
  fast.describe(row(), { requestStartedAt: 260, observedAt: 280 });
  const packets = [slow.owner.exportLedger(), fast.owner.exportLedger()];
  for (const order of [packets, [...packets].reverse()]) {
    const target = create(); for (const packet of order) target.owner.mergeLedger(JSON.stringify(packet), { live: true });
    assert.equal(target.owner.status('1', row().AlertKey).status, 'unverified', 'An API read before an overlapping POST completed confirmed absence');
    assert.equal(target.describe(row(), { requestStartedAt: 270, observedAt: 300 }).status, 'unverified');
    assert.equal(target.describe(row(), { sourceVersion: 2, requestStartedAt: 291, observedAt: 300 }).status, 'absent');
  }
}
{
  const packets = [];
  for (const [start, end, notes] of [[260, 280, []], [290, 300, [note()]], [310, 320, []]]) {
    const h = create(); h.clock(400); h.capture(); h.owner.accept(h.receipt());
    h.describe(row(notes), { requestStartedAt: start, observedAt: end }); packets.push(h.owner.exportLedger());
  }
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const target = create(); target.clock(400);
    for (const index of order) target.owner.mergeLedger(JSON.stringify(packets[index]), { live: true });
    assert.equal(target.owner.status('1', row().AlertKey).status, 'absent', 'An earlier API read replaced the newest read window');
  }
}
function earlyObserverHarness() {
  class GuardedWindow extends EventTarget {
    dispatchEvent(event) { return event.detail === 'guard-probe' ? true : super.dispatchEvent(event); }
  }
  const window = new GuardedWindow(), calls = [], warnings = [], seen = [];
  const runtime = { lastError: null, sendMessage: (message, callback) => calls.push({ message, callback }) };
  const isolated = vm.createContext({ window, document: { readyState: 'loading' }, CustomEvent,
    chrome: { runtime }, console: { warn: (...args) => warnings.push(args) } });
  vm.runInContext(fs.readFileSync(path.join(root, 'src/bosun/note-action-observer.js'), 'utf8'), isolated);
  const packet = sequence => ({ version: 2, ids: [1], type: 'note', source: 'a'.repeat(32), sequence,
    keys: ['synthetic.early{}'], startedAt: 1, completedAt: 2 });
  return { window, calls, warnings, seen, runtime, observer: isolated.BosunHelperNoteActionObserver, packet,
    emit: value => window.dispatchEvent(new CustomEvent('bosun-helper-note-action-result-v1', { detail: JSON.stringify(value) })),
    reply: index => calls[index].callback({ ok: true, changed: true, accepted: 0, pending: 1, raw: null, live: true }) };
}
for (const type of ['note', 'ack']) {
  const h = earlyObserverHarness(), packet = { ...h.packet(1), type };
  h.emit(packet);
  assert.equal(h.calls.length, 1, 'A guarded native receipt waited for the document_end consumer');
  assert.equal(h.calls[0].message.protocol, 'bosun-note-actions-v1');
  assert.equal(h.calls[0].message.operation, 'receipt'); assert.equal(h.calls[0].message.raw, JSON.stringify(packet));
  h.observer.start(value => h.seen.push(value));
  assert.equal(h.calls.length, 1, 'Startup duplicated an in-flight early receipt');
  assert.equal(h.seen.length, 0, 'Early relay created a second local native fence');
  h.reply(0); h.observer.start(value => h.seen.push(value));
  assert.equal(h.calls.length, 1, 'Startup replayed an already persisted receipt');
  h.emit(h.packet(2)); assert.equal(h.seen.length, 1); assert.equal(h.calls.length, 1, 'Active consumer received a duplicate relay');
}
{
  const h = earlyObserverHarness(); h.emit(h.packet(1));
  h.calls[0].callback({ ok: false, reason: 'synthetic-secret-value' });
  assert.equal(h.warnings.length, 1); assert.ok(!JSON.stringify(h.warnings).includes('synthetic-secret-value'));
  h.observer.start(value => h.seen.push(value));
  assert.equal(h.calls.length, 2, 'Startup did not retry a failed early storage receipt'); assert.equal(h.seen.length, 0);
  h.reply(1); h.observer.start(value => h.seen.push(value)); assert.equal(h.calls.length, 2);
}
{
  const h = earlyObserverHarness();
  h.emit({ ...h.packet(1), Message: 'synthetic-secret-value' }); assert.equal(h.calls.length, 0);
  for (let i = 1; i <= 17; i++) h.emit(h.packet(i));
  assert.equal(h.calls.length, 16, 'Early relay exceeded its bounded queue'); assert.equal(h.warnings.length, 1);
  const hidden = new Event('pagehide'); hidden.persisted = true; h.window.dispatchEvent(hidden);
  let lastErrorReads = 0;
  Object.defineProperty(h.runtime, 'lastError', { get() { lastErrorReads++; return { message: 'synthetic-secret-value' }; } });
  h.reply(0); assert.equal(lastErrorReads, 1, 'Detached callback left runtime.lastError unchecked');
  h.emit(h.packet(18)); assert.equal(h.calls.length, 16);
  h.observer.start(value => h.seen.push(value)); assert.equal(h.calls.length, 16);
  const shown = new Event('pageshow'); shown.persisted = true; h.window.dispatchEvent(shown);
  h.emit(h.packet(19)); assert.equal(h.seen.length, 1);
  h.observer.stop(); h.emit(h.packet(20)); assert.equal(h.calls.length, 16); assert.equal(h.seen.length, 1);
}
{
  const h = earlyObserverHarness();
  for (let i = 1; i <= 16; i++) h.emit(h.packet(i));
  const hidden = new Event('pagehide'); hidden.persisted = true; h.window.dispatchEvent(hidden);
  const shown = new Event('pageshow'); shown.persisted = true; h.window.dispatchEvent(shown);
  h.emit(h.packet(17)); assert.equal(h.calls.length, 16, 'Lifecycle reset bypassed the in-flight relay limit');
  h.reply(0); h.observer.start(value => h.seen.push(value));
  assert.equal(h.calls.length, 17); assert.equal(h.seen.length, 0);
}
for (const malformed of [{ ok: 1 }, { ok: true },
  { ok: true, changed: true, accepted: 2, pending: 0, raw: null, live: true }]) {
  const h = earlyObserverHarness(); h.emit(h.packet(1)); h.calls[0].callback(malformed);
  assert.equal(h.warnings.length, 1); h.observer.start(value => h.seen.push(value));
  assert.equal(h.calls.length, 2, 'Invalid storage success discarded an early receipt');
}
{
  const h = earlyObserverHarness(); h.runtime.sendMessage = () => { throw Error('synthetic-secret-value'); };
  h.emit(h.packet(1)); assert.equal(h.warnings.length, 1); assert.equal(h.calls.length, 0);
  h.runtime.sendMessage = (message, callback) => h.calls.push({ message, callback });
  h.observer.start(value => h.seen.push(value)); assert.equal(h.calls.length, 1);
  h.reply(0); assert.equal(h.seen.length, 0); assert.ok(!JSON.stringify(h.warnings).includes('synthetic-secret-value'));
}
console.log('Note action state passed (identity/history, native receipt fences, session/causal ledger codecs, provenance, concurrent merge, stale reads, early guarded relay and cleanup).');
