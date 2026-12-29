'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const context = vm.createContext({ Date, Map, Set });
for (const name of ['alerts-data', 'needack-severity', 'alert-note-state']) {
  vm.runInContext(fs.readFileSync(path.join(root, 'src/bosun/' + name + '.js'), 'utf8'), context);
}
const data = context.BosunSilenceHiderAlertsData.createAlertsData({ oldNoNoteMinutes: 0 });
const severity = context.BosunSilenceHiderNeedAckSeverity.createNeedAckSeverity({
  normalizeNeedAckChildren: value => value == null ? [] : Array.isArray(value) ? value : [value]
});
const child = (id, actions, status = 'warning') => ({ Subject: 'same synthetic subject', Ago: '2026-01-01T00:00:00Z',
  AlertKey: 'synthetic.note{host=node-' + id + '}', State: { Id: id, CurrentStatus: status,
    ...(actions === undefined ? {} : { Actions: actions }) } });
const payload = rows => ({ Groups: { NeedAck: [{ Subject: 'synthetic group', Children: rows }], Acknowledged: [] } });

{
  const state = context.BosunHelperAlertNoteState.createAlertNoteState({
    readEvidence: data.getEntityNoteEvidence, normalizeChildren: children => children || [],
    getChildStableKey: entity => 'id:' + entity.State.Id, getSeverity: () => 'warning',
    actionState: { describe: () => null }, now: () => 1000
  });
  const envelope = Groups => ({ Groups, TimeAndDate: null, FailingAlerts: 0, UnclosedErrors: 0 });
  const metadata = { completeResponse: true, requestStartedAt: 900, observedAt: 1000 };
  const row = { AlertKey: 'synthetic.signal{}', State: {
    Id: 41, AlertKey: 'synthetic.signal{}', CurrentStatus: 'warning',
    Open: true, NeedAck: true, Events: [{ Status: 'warning' }]
  } };
  const group = { Children: [row] };
  for (const body of [envelope({}), envelope({ NeedAck: [] }), envelope({ Acknowledged: [] }),
    envelope({ NeedAck: [], Acknowledged: [] }), envelope({ NeedAck: [group] })]) {
    const view = state.update(body, metadata);
    assert.equal(view.sourceComplete, true);
    assert.equal(view.complete, true);
  }
  for (const body of [envelope({ NeedAck: null }), envelope({ Acknowledged: null }), envelope({ NeedAck: {} }),
    envelope(null), envelope(undefined), { Groups: {} }, null, { Groups: { NeedAck: [group] } },
    envelope({ NeedAck: [{ Children: [null] }] }),
    envelope({ NeedAck: [{ Children: [{ ...row, State: { ...row.State, Events: undefined } }] }] }),
    envelope({ NeedAck: [{ Children: [{ ...row, State: { ...row.State, Actions: null } }] }] })]) {
    assert.equal(state.update(body, metadata).sourceComplete, false);
  }
  const ambiguous = state.update(envelope({ NeedAck: [group] }), { ...metadata, completeResponse: false });
  assert.equal(ambiguous.sourceComplete, false, 'A detached or filtered response must not prove omission');
  assert.equal(ambiguous.getById('id:41').note, 'unknown');
  const ackOnly = envelope({ Acknowledged: [{ Children: [{ ...row, State: { ...row.State, NeedAck: false } }] }] });
  assert.equal(state.update(ackOnly, metadata).sourceComplete, true);
  const misplaced = { ...row, Actions: [{ Type: 'Note' }], State: { ...row.State, LastAction: { Type: 'Note' } } };
  assert.equal(state.update(envelope({ NeedAck: [{ Children: [misplaced] }] }), metadata).getById('id:41').note, 'absent',
    'Wrapper history and derived LastAction must not confirm Note for the canonical incident');
  assert.equal(state.update(envelope({}), metadata).total, 0);
  console.log('Snapshot completeness passed (omission, explicit empty, null, projection, provenance and last Ack/close).');
}
const helpers = { buildChildMarkerKeyFromData: row => 'id:' + row.State.Id,
  buildGroupMarkerKeyFromData: () => 'synthetic group', hasStrongChildMarkerIdentityFromData: () => true,
  normalizeNeedAckChildren: value => value || [], getNoteEvidence: row => data.getEntityNoteEvidence?.(row) };
assert.equal(data.rebuildAlertDataIndex(payload([child(1)]), helpers).childOldNoNoteById.get('1'), false,
  'Missing Actions was treated as confirmed absence of Note');

const evidence = row => JSON.parse(JSON.stringify(data.getEntityNoteEvidence(row)));
function testContextReadiness() {
  let ready = false, captures = 0, throwReady = false, clears = 0;
  const diagnostics = [];
  const owner = context.BosunHelperAlertNoteState.createAlertNoteState({
    readEvidence: data.getEntityNoteEvidence, normalizeChildren: value => value || [],
    getChildStableKey: severity.needAckStableKey, getGroupStableKey: severity.needAckGroupStableKey,
    getSeverity: severity.getNeedAckSeverityBucket, getGroupSeverity: severity.getNeedAckSeverityFromGroupOnly,
    getIdentity: data.getNoteActionIdentity, readHistory: data.getNoteActionHistory, now: () => 1000,
    isReactionContextReady: () => { if (throwReady) throw Error('synthetic private readiness failure'); return ready; },
    actionState: { describe: () => null, capture: () => ++captures, clear: () => clears++ }, reportDiagnostics: (...args) => diagnostics.push(args) });
  const note = { Type: 'Note', Time: '2026-01-01T00:00:00Z' }, newer = { ...note, Time: '2026-01-01T00:00:01Z' };
  const body = payload([child(101, [note])]), metadata = { completeResponse: true, requestStartedAt: 900, observedAt: 1000 };
  const initial = owner.update(body, metadata);
  assert.equal(initial.getById('id:101').note, 'unknown', 'Startup confirmed Note before trusted context was ready');
  assert.equal(initial.complete, false); assert.equal(initial.sourceComplete, true);
  assert.equal(owner.captureActionContext(), 0); assert.equal(captures, 0);
  ready = true;
  assert.equal(owner.update(body, metadata).getById('id:101').note, 'present');
  assert.equal(owner.captureActionContext(), 1);
  ready = false;
  const unavailable = owner.update(body, metadata).getById('id:101');
  assert.equal(unavailable.note, 'unknown'); assert.equal(unavailable.displayNote, 'present');
  throwReady = true;
  assert.equal(owner.update(body, metadata).getById('id:101').displayNote, 'present');
  assert.equal(owner.captureActionContext(), 0); assert.equal(captures, 1);
  assert.ok(!JSON.stringify(diagnostics).includes('private'));
  throwReady = false; ready = true;
  owner.update({ Groups: { NeedAck: [], Acknowledged: body.Groups.NeedAck } }, metadata);
  const epoch = owner.update(body, metadata).getById('id:101');
  assert.equal(epoch.requiresReaction, true);
  ready = false;
  const pending = owner.update(payload([child(101, [note, newer])]), metadata).getById('id:101');
  assert.equal(pending.note, 'unknown'); assert.equal(pending.requiresReaction, true);
  assert.equal(pending.epochHistory, epoch.epochHistory, 'Unavailable context advanced the epoch baseline');
  ready = true;
  const confirmed = owner.update(payload([child(101, [note, newer])]), metadata).getById('id:101');
  assert.equal(confirmed.note, 'present'); assert.equal(confirmed.requiresReaction, false);
  ready = false;
  assert.equal(owner.update({ Groups: { NeedAck: [] }, TimeAndDate: null, FailingAlerts: 0, UnclosedErrors: 0 }, metadata).complete, true, 'Pending context made a valid empty section incomplete');
  owner.clear(); assert.equal(clears, 1); assert.equal(owner.captureActionContext(), 0);
}
testContextReadiness();
function testOmittedActions() {
  const row = status => { const value = child(101, undefined, status); value.State.AlertKey = value.AlertKey; return value; };
  const create = () => context.BosunHelperAlertNoteState.createAlertNoteState({ readEvidence: data.getEntityNoteEvidence,
    normalizeChildren: value => value == null ? [] : Array.isArray(value) ? value : [value],
    getChildStableKey: severity.needAckStableKey, getGroupStableKey: severity.needAckGroupStableKey,
    getSeverity: severity.getNeedAckSeverityBucket, getGroupSeverity: severity.getNeedAckSeverityFromGroupOnly,
    now: () => 1234 });
  for (const status of ['Warning', 'Critical', 'Unknown', 'Normal', 'OK']) {
    const value = row(status);
    assert.equal(data.getEntityNoteEvidence(value).note, 'unknown');
    assert.equal(data.getEntityNoteEvidence(value, { completeResponse: 'true' }).note, 'unknown');
    assert.equal(data.getEntityNoteEvidence(value, { completeResponse: true }).note, 'absent', status);
    const owner = create();
    assert.equal(owner.update(payload([value])).getById('id:101').note, 'unknown');
    const full = owner.update(payload([value]), { completeResponse: true });
    assert.equal(full.getById('id:101').note, 'absent'); assert.equal(full.complete, true); assert.equal(full.total, 1);
    assert.equal(full.counts[status === 'Normal' || status === 'OK' ? 'normal' : status.toLowerCase()], 1);
    const partial = owner.update({ Groups: { NeedAck: [{ Children: [value, null] }] } }, { completeResponse: true });
    assert.equal(partial.getById('id:101').note, 'unknown'); assert.equal(partial.complete, false);
    const malformedSection = owner.update({ Groups: { NeedAck: [{ Children: [value] }], Acknowledged: {} } }, { completeResponse: true });
    assert.equal(malformedSection.getById('id:101').note, 'unknown');
    assert.equal(owner.update(payload([value, value]), { completeResponse: true }).getById('id:101').note, 'unknown');
    assert.equal(owner.update({ Groups: { NeedAck: [] }, TimeAndDate: null, FailingAlerts: 0, UnclosedErrors: 0 }, { completeResponse: true }).complete, true);
  }
  for (const change of [value => value.State.Actions = {}, value => value.State.Actions = [null],
    value => value.State.Actions = [{ Type: 'future-action' }], value => value.State.AlertKey = 'synthetic.other{}',
    value => delete value.State.Id, value => delete value.State.CurrentStatus]) {
    const value = row('Warning'); change(value);
    assert.equal(data.getEntityNoteEvidence(value, { completeResponse: true }).note, 'unknown');
  }
  const rich = row('Warning'); Object.assign(rich.State, { Start: '2026-01-01T00:00:00Z', Events: [{ Status: 'warning' }], NeedAck: true, Open: true });
  assert.equal(data.getEntityNoteEvidence(rich).note, 'unknown', 'Rich fields alone do not prove a full server response');
  const historicalAck = row('Warning'); historicalAck.State.LastAction = { Type: 'Ack' };
  assert.equal(data.getEntityNoteEvidence(historicalAck, { completeResponse: true }).note, 'absent');
  for (const actions of [[], null, [{ Type: 'Note' }], [{ Type: 'Note', Cancelled: true }]]) {
    const value = row('Warning'); value.State.Actions = actions;
    assert.equal(data.getEntityNoteEvidence(value, { completeResponse: true }).note, data.getEntityNoteEvidence(value).note);
  }
  console.log('Omitted Actions passed (explicit full read, recovered severity, partial/error/identity guards and empty NeedAck).');
}
testOmittedActions();
{
  const make = () => context.BosunHelperAlertNoteState.createAlertNoteState({ readEvidence: data.getEntityNoteEvidence,
    getIdentity: data.getNoteActionIdentity, readHistory: data.getNoteActionHistory,
    normalizeChildren: value => value || [], getChildStableKey: severity.needAckStableKey,
    getGroupStableKey: severity.needAckGroupStableKey, getSeverity: severity.getNeedAckSeverityBucket,
    getGroupSeverity: severity.getNeedAckSeverityFromGroupOnly, now: () => 1000 });
  const row = (actions, key = 'synthetic.continuity{}') => { const x = child(501, actions); x.AlertKey = key; x.State.AlertKey = key; return x; };
  const note = { Type: 'Note', Time: '2026-01-01T00:00:00Z' };
  const owner = make();
  owner.update(payload([row([note])]), { completeResponse: true });
  const uncertain = owner.update(payload([row({})]), { completeResponse: true });
  assert.equal(uncertain.getById('id:501').note, 'unknown');
  assert.equal(uncertain.getById('id:501').displayNote, 'present', 'Temporary uncertainty must preserve a confirmed icon for the exact same alert');
  assert.equal(uncertain.complete, false); assert.equal(uncertain.total, 0);
  const repeated = owner.update(payload([row({})]), { completeResponse: true });
  assert.equal(repeated.getById('id:501').displayNote, 'present');
  owner.markReadError(); assert.equal(owner.getReadStatus(), 'error');
  const partial = payload([row([])]); partial.Groups.Acknowledged = {};
  const partialView = owner.update(partial, { completeResponse: true });
  assert.equal(partialView.getById('id:501').note, 'unknown');
  assert.equal(partialView.getById('id:501').displayNote, 'present');
  assert.equal(owner.update(payload([row([])]), { completeResponse: true }).getById('id:501').note, 'absent');
  owner.update(payload([row([note])]), { completeResponse: true });
  assert.notEqual(owner.update(payload([row({}, 'synthetic.changed{}')]), { completeResponse: true }).getById('id:501').displayNote, 'present');
  owner.update(payload([row([note])]), { completeResponse: true });
  assert.notEqual(owner.update(payload([row({}), row({})]), { completeResponse: true }).getById('id:501').displayNote, 'present');
  const epoch = make(), acknowledged = { Groups: { NeedAck: [], Acknowledged: [{ Children: [row([note])] }] } };
  epoch.update(acknowledged, { completeResponse: true });
  const reopened = epoch.update(payload([row([note])]), { completeResponse: true });
  assert.equal(reopened.getById('id:501').note, 'absent', 'Acknowledged to NeedAck must require a new reaction even with unchanged State.Id');
  assert.equal(epoch.update(payload([row([note])]), { completeResponse: true }).total, 1);
  epoch.clear({ preserveActionContext: true });
  epoch.update({ Groups: {} }, { completeResponse: false });
  epoch.clear({ preserveActionContext: true });
  assert.equal(epoch.getSnapshot(null), null, 'Paused continuity exposed a current snapshot');
  assert.equal(epoch.update(payload([row([note])]), { completeResponse: true }).getById('id:501').note, 'absent',
    'Route cleanup forgot the known reaction epoch');
  epoch.clear({ preserveActionContext: true });
  const partialEpoch = payload([row([note])]); partialEpoch.Groups.Acknowledged = {};
  assert.equal(epoch.update(partialEpoch, { completeResponse: true }).getById('id:501').note, 'unknown');
  epoch.clear({ preserveActionContext: true });
  assert.equal(epoch.update(payload([row([note])]), { completeResponse: true }).getById('id:501').note, 'absent');
  epoch.clear({ preserveActionContext: true });
  epoch.update(payload([row([note]), row([note])]), { completeResponse: true });
  assert.equal(epoch.update(payload([row([note])]), { completeResponse: true }).getById('id:501').note, 'absent',
    'An ambiguous intermediate response erased the route checkpoint');
  assert.equal(epoch.update(payload([row([note, { Type: 'Note', Time: '2026-01-01T00:00:01Z' }])]), { completeResponse: true }).getById('id:501').note, 'present');
  epoch.clear({ preserveActionContext: true });
  assert.equal(epoch.update(payload([row([note, { Type: 'Note', Time: '2026-01-01T00:00:01Z' }])]), { completeResponse: true }).getById('id:501').note, 'present');
  const pausedAck = make(); pausedAck.update(acknowledged, { completeResponse: true });
  pausedAck.clear({ preserveActionContext: true }); pausedAck.clear({ preserveActionContext: true });
  pausedAck.update(payload([row([note]), row([note])]), { completeResponse: true });
  assert.equal(pausedAck.update(payload([row([note])]), { completeResponse: true }).getById('id:501').requiresReaction, true);
  pausedAck.clear();
  assert.equal(pausedAck.update(payload([row([note])]), { completeResponse: true }).getById('id:501').requiresReaction, false,
    'Final cleanup retained document continuity');
  const wrongPair = make(); wrongPair.update(acknowledged, { completeResponse: true });
  wrongPair.clear({ preserveActionContext: true });
  assert.equal(wrongPair.update(payload([row([note], 'synthetic.other-pair{}')]), { completeResponse: true }).getById('id:501').requiresReaction, false);
  const pausedConfirmed = make(); pausedConfirmed.update(payload([row([note])]), { completeResponse: true });
  pausedConfirmed.clear({ preserveActionContext: true });
  assert.equal(pausedConfirmed.update(payload([row({})]), { completeResponse: true }).getById('id:501').displayNote, 'unknown',
    'Reaction checkpoint must not restore display confirmation after cleanup');
  const changed = row([note]); changed.State.CurrentStatus = 'critical';
  const uninterrupted = make(); uninterrupted.update(payload([row([note])]), { completeResponse: true });
  assert.equal(uninterrupted.update(payload([changed]), { completeResponse: true }).getById('id:501').note, 'present');
  console.log('Note continuity passed (uncertainty, exact identity, negative proof, duplicates and reopened reaction).');
  const acknowledgedOwner = make();
  let previousRecord = null;
  for (const actions of [[note], [note, note], [{ ...note, Time: '2026-01-01T00:00:00.000000001Z' }],
    [{ ...note, Cancelled: true }], [{ ...note, Time: 'unparseable synthetic time' }]]) {
    const value = () => ({ Groups: { NeedAck: [], Acknowledged: [{ Children: [row(JSON.parse(JSON.stringify(actions)))] }] } });
    const first = acknowledgedOwner.update(value(), { completeResponse: true }).getById('id:501', 'Acknowledged');
    if (previousRecord) assert.notStrictEqual(first, previousRecord, 'Changed scalar proof must create a new record');
    const second = acknowledgedOwner.update(value(), { completeResponse: true }).getById('id:501', 'Acknowledged');
    assert.strictEqual(first, second, 'Equal scalar proof must reuse the record');
    previousRecord = second;
  }
  const proofActions = [[], [note], [note, note], [{ ...note, Time: '2026-01-01T00:00:00.000000001Z' }],
    [{ ...note, Cancelled: true }], [note, { ...note, Time: '2026-01-01T00:00:01Z', Cancelled: true }],
    [{ ...note, Time: 'unparseable synthetic time' }]];
  const proofs = proofActions.map(actions => data.getNoteActionHistory(row(actions), { completeResponse: true }));
  for (const before of proofs) for (const after of proofs) {
    let proof = before;
    const owner = context.BosunHelperAlertNoteState.createAlertNoteState({ readEvidence: data.getEntityNoteEvidence,
      getIdentity: data.getNoteActionIdentity, readHistory: () => proof, normalizeChildren: x => x || [],
      getChildStableKey: severity.needAckStableKey, getGroupStableKey: severity.needAckGroupStableKey,
      getSeverity: severity.getNeedAckSeverityBucket, getGroupSeverity: severity.getNeedAckSeverityFromGroupOnly, now: () => 1000 });
    const value = () => ({ Groups: { NeedAck: [], Acknowledged: [{ Children: [row([note])] }] } });
    const first = owner.update(value(), { completeResponse: true }).getById('id:501', 'Acknowledged'); proof = after;
    const second = owner.update(value(), { completeResponse: true }).getById('id:501', 'Acknowledged');
    assert.equal(first === second, JSON.stringify(before) === JSON.stringify(after), 'Scalar proof equality must match canonical JSON equality');
  }
}
{
  const owner = context.BosunHelperAlertNoteState.createAlertNoteState({ readEvidence: data.getEntityNoteEvidence,
    normalizeChildren: value => value || [], getChildStableKey: severity.needAckStableKey,
    getGroupStableKey: severity.needAckGroupStableKey, getSeverity: severity.getNeedAckSeverityBucket,
    getGroupSeverity: severity.getNeedAckSeverityFromGroupOnly, now: () => 200 });
  const value = payload([child(1, [])]);
  const first = owner.update(value, { sourceVersion: 1, observedAt: 100, requestStartedAt: 50 });
  assert.strictEqual(first.requestStartedAt, 50);
  const rebuilt = owner.update(value, { sourceVersion: 1 });
  assert.strictEqual(rebuilt.requestStartedAt, 50); assert.strictEqual(rebuilt.observedAt, 100);
  assert.strictEqual(rebuilt.getById('id:1'), first.getById('id:1'));
  assert.strictEqual(Object.hasOwn(owner.update(value, { sourceVersion: 2 }), 'requestStartedAt'), false);
  assert.strictEqual(Object.hasOwn(owner.update(payload([child(1, [])]), { sourceVersion: 2 }), 'requestStartedAt'), false);
  for (const requestStartedAt of [null, '50', -1, 201, NaN, Infinity]) {
    assert.strictEqual(Object.hasOwn(owner.update(value, { observedAt: 200, requestStartedAt }), 'requestStartedAt'), false);
  }
  owner.clear(); assert.strictEqual(first.isCurrent(), false);
}
for (const [row, note] of [[child(1), 'unknown'], [child(1, []), 'absent'], [child(1, null), 'absent'],
  [child(1, [{ Type: 'Note' }]), 'present'], [child(1, [{ Type: 6 }]), 'present'],
  [child(1, [{ Type: 'Note', Cancelled: true }]), 'absent'], [child(1, [{}]), 'unknown'],
  [child(1, [{ Type: 'future-action' }]), 'unknown'], [child(1, [{ Type: 'Note', Cancelled: 'true' }]), 'unknown']]) {
  assert.equal(evidence(row).note, note);
}
const ackOnly = child(1); ackOnly.State.LastAction = { Type: 'Ack', Message: 'Note: incidental' };
assert.equal(evidence(ackOnly).note, 'unknown');
const lastNote = child(1); lastNote.State.LastAction = 'Note by synthetic at (2026-01-01): checked';
assert.equal(evidence(lastNote).note, 'present'); assert.equal(evidence(lastNote).hasUserComment, true);
for (const actions of [[], [{ Type: 'Ack' }], [{ Type: 'Note' }], [{ Type: 6, User: 'synthetic', Message: 'checked' }],
  [{ Type: 'Note', User: 'system', Message: 'synthetic service note' }], [{ Type: 'Note', Cancelled: true }],
  ['Note by synthetic at (2026-01-01): checked']]) {
  const row = child(1, actions), result = evidence(row);
  assert.equal(result.note === 'present', data.hasNoteFromActions(actions));
  assert.equal(result.hasUserComment, data.hasUserComment(row));
}

let reads = 0;
const owner = context.BosunHelperAlertNoteState.createAlertNoteState({
  readEvidence(row) { reads++; return data.getEntityNoteEvidence(row); },
  normalizeChildren: value => value == null ? [] : Array.isArray(value) ? value : [value],
  getChildStableKey: severity.needAckStableKey, getGroupStableKey: severity.needAckGroupStableKey,
  getSeverity: severity.getNeedAckSeverityBucket, getGroupSeverity: severity.getNeedAckSeverityFromGroupOnly, now: () => 1234
});
assert.equal(reads, 0, 'Factory must be inert');
const rows = [child(1, []), child(2, [{ Type: 'Note' }]), child(3, [], 'normal')], p = payload(rows);
const first = owner.update(p, { sourceVersion: 2, markerGeneration: 7 });
assert.equal(reads, 3); assert.equal(first.complete, true); assert.equal(first.total, 2);
assert.equal(first.counts.warning, 1); assert.equal(first.counts.normal, 1);
assert.equal(first.get(rows[1]), first.getById('id:2'));
assert.equal(owner.getSnapshot(p, 2, 7), first);
assert.equal(owner.getSnapshot(p, 3, 7), null); assert.equal(owner.getSnapshot(p, 2, 8), null);
assert.equal(owner.getSnapshot(payload(rows), 2, 7), null);
assert(Object.isFrozen(first)); assert(Object.isFrozen(first.counts)); assert(Object.isFrozen(first.get(rows[0])));
assert.equal(first.getById('id:1', '__proto__'), null);
assert.equal(first.get(rows[0], '__proto__').note, 'unknown');
assert.equal([...first.records('__proto__')].length, 0);
const repeated = owner.update(p, { sourceVersion: 2, markerGeneration: 8 });
assert.equal(first.isCurrent(), false); assert.equal(repeated.getById('id:1'), first.getById('id:1'));
rows[0].State.Actions.push({ Type: 'Note' });
const changed = owner.update(p, { sourceVersion: 3, markerGeneration: 9 });
assert.equal(changed.total, 1); assert.equal(changed.getById('id:1').note, 'present');
assert.notEqual(changed.getById('id:1'), repeated.getById('id:1'));
assert.equal(changed.getById('id:3'), repeated.getById('id:3'));
const duplicate = owner.update(payload([child(1, []), child(1, [{ Type: 'Note' }])]));
assert.equal(duplicate.getById('id:1').note, 'unknown'); assert.equal(duplicate.complete, false);
const many = owner.update(payload(Array.from({ length: 48 }, (_, i) => child(i + 1, i % 2 ? [] : [{ Type: 'Note' }])).reverse()));
assert.equal(many.total, 24); assert.equal([...many.records()].length, 48);
const unknown = owner.update(payload([child(1)])); assert.equal(unknown.total, 0); assert.equal(unknown.unknownCount, 1);
owner.clear(); assert.equal(unknown.isCurrent(), false); assert.equal(owner.getSnapshot(null), null);
assert.equal(owner.update(null).complete, false);
const bad = child(1, []); Object.defineProperty(bad.State, 'Actions', { get() { throw Error('Synthetic evidence read error'); } });
const failed = owner.update(payload([bad]));
assert.equal(failed.getById('id:1').note, 'unknown'); assert.equal(failed.getById('id:1').reason, 'read-error');
assert.equal(failed.complete, false);
assert.equal(failed.errors.evidence, 1); assert(Object.isFrozen(failed.errors));
const needRow = child(1, [{ Type: 'Note' }]), ackRow = child(1, []);
const sectionView = owner.update({ Groups: { NeedAck: [{ Children: [needRow] }], Acknowledged: [{ Children: [ackRow] }] } });
assert.equal(sectionView.getById('id:1').note, 'unknown');
assert.equal(sectionView.getById('id:1', 'Acknowledged').note, 'unknown');
assert.equal(sectionView.get(ackRow, 'Acknowledged').reason, 'ambiguous-identity');
const otherAck = child(2, []);
const independent = owner.update({ Groups: { NeedAck: [{ Children: [needRow] }], Acknowledged: [{ Children: [otherAck] }] } });
assert.equal(independent.get(needRow).note, 'present');
assert.equal(independent.get(otherAck, 'Acknowledged').note, 'absent');
console.log('Alert Note state tests passed (unknown evidence, shared views/references, generations, mutation, duplicates and 48 alerts).');

{
  const state = context.BosunHelperAlertNoteState.createAlertNoteState({
    readEvidence: data.getEntityNoteEvidence, normalizeChildren: children => children || [],
    getChildStableKey: severity.needAckStableKey, getGroupStableKey: severity.needAckGroupStableKey,
    getSeverity: severity.getNeedAckSeverityBucket, getGroupSeverity: severity.getNeedAckSeverityFromGroupOnly,
    getIdentity: data.getNoteActionIdentity, now: () => 1100
  });
  const at = (start, end) => ({ completeResponse: true, requestStartedAt: start, observedAt: end });
  const good = state.update(payload([child(3, [{ Type: 'Note' }])]), at(900, 1000));
  assert.equal(good.getById('id:3').note, 'present');
  state.markReadError();
  const stale = state.update(payload([child(3, []), child(4, [{ Type: 'Note' }])]), at(800, 1150));
  assert.equal(stale.freshness, 'stale');
  assert.equal(stale.structuralComplete, false);
  assert.equal(stale.getById('id:3').displayNote, 'present');
  assert.equal(stale.getById('id:4').reason, 'stale-response');
  assert.equal(stale.getById('id:4').note, 'unknown');
  assert.equal(state.getReadStatus(), 'error');
  const fresh = state.update(payload([child(3, [])]), at(1151, 1200));
  assert.equal(fresh.getById('id:3').note, 'absent');
  assert.equal(state.getReadStatus(), 'observed');
  const conflict = child(3, [{ Type: 'Note' }]);
  conflict.State.AlertKey = 'synthetic.conflicting{}';
  const inconsistent = state.update(payload([conflict]), at(1201, 1300));
  assert.equal(inconsistent.getById('id:3').note, 'unknown');
  assert.equal(inconsistent.getById('id:3').reason, 'ambiguous-identity');
  assert.equal(inconsistent.freshness, 'partial');
}

function testSessionNoteCache() {
  let clock = 1000000;
  const make = () => context.BosunHelperAlertNoteState.createAlertNoteState({
    readEvidence: data.getEntityNoteEvidence, normalizeChildren: value => value || [],
    getChildStableKey: severity.needAckStableKey, getGroupStableKey: severity.needAckGroupStableKey,
    getSeverity: severity.getNeedAckSeverityBucket, getGroupSeverity: severity.getNeedAckSeverityFromGroupOnly,
    now: () => clock
  });
  const source = make(), restored = make();
  source.update(payload([child(1, []), child(2, [{ Type: 'Note', Message: 'synthetic private message' }]), child(3)]),
    { sourceVersion: 1, markerGeneration: 1, observedAt: clock });
  const cache = source.exportCache();
  assert.equal(cache.version, 1); assert.equal(cache.observedAt, clock);
  assert.equal(cache.entries.length, 2); assert.equal(cache.truncated, true);
  assert.equal(JSON.stringify(cache).includes('Message'), false);
  assert.equal(JSON.stringify(cache).includes('synthetic private message'), false);
  assert.equal(restored.restoreCache(cache), true);
  const view = restored.getRestoredSnapshot();
  assert.equal(view.status, 'unverified'); assert.equal(view.total, 1); assert.equal(view.unknownCount, 1);
  assert.equal(view.getById('id:1').note, 'unknown'); assert.equal(view.getById('id:1').lastKnownNote, 'absent');
  assert.equal(view.getById('id:2').lastKnownNote, 'present');
  assert.equal(restored.getSnapshot(null), null, 'Cache must never become authoritative');
  assert(Object.isFrozen(view)); assert(Object.isFrozen(view.getById('id:1')));
  clock += 600000; assert.equal(restored.getRestoredSnapshot(), view);
  clock++; assert.equal(restored.getRestoredSnapshot(), null); assert.equal(view.isCurrent(), false);
  assert.equal(restored.restoreCache(cache), false, 'SavedAt must not renew observation TTL');
  clock = 1000000;
  for (const invalid of [{ ...cache, observedAt: clock + 1 }, { ...cache, observedAt: '1000000' },
    { ...cache, version: 2 }, { ...cache, entries: [['c:weak subject', 'absent', 'warning']] },
    { ...cache, entries: [['id:1', 'unknown', 'warning']] }, { ...cache, entries: [['id:1', 'absent', 'bad']] },
    { ...cache, entries: [['id:1', 'absent', 'warning'], ['id:1', 'present', 'critical']] },
    { ...cache, entries: Array(2001).fill(['id:1', 'absent', 'warning']) }]) {
    assert.equal(make().restoreCache(invalid), false);
  }
  assert.equal(restored.restoreCache(cache), true);
  const old = restored.getRestoredSnapshot();
  const current = payload([child(1, [{ Type: 'Note' }])]);
  restored.update(current, { sourceVersion: 2, markerGeneration: 2 });
  assert.equal(old.isCurrent(), false); assert.equal(restored.getRestoredSnapshot(), null);
  assert.equal(restored.restoreCache(cache), false, 'Late restore must not replace live evidence');
  restored.clear(); assert.equal(restored.restoreCache(cache), true);
  restored.clear(); assert.equal(restored.getRestoredSnapshot(), null);
  source.update(payload(Array.from({ length: 2100 }, (_, i) => child(i + 1, i < 2000 ? [{ Type: 'Note' }] : []))));
  const bounded = source.exportCache(); assert.equal(bounded.entries.length, 2000); assert.equal(bounded.truncated, true);
  assert.equal(bounded.entries.filter(row => row[1] === 'absent').length, 100, 'Known violations must have cache priority');
  console.log('Session Note codec passed (bounded strong identity, TTL/clock, unknown restore, priority, stale restore and cleanup).');
}
testSessionNoteCache();

async function testSharedConsumers() {
  for (const name of ['snapshot-state', 'snapshot-index', 'new-alert-tracker']) {
    vm.runInContext(fs.readFileSync(path.join(root, 'src/bosun/' + name + '.js'), 'utf8'), context);
  }
  let evidenceReads = 0, writes = 0, last;
  const state = context.BosunHelperSnapshotState.createSnapshotState({ Map, Set });
  const notes = context.BosunHelperAlertNoteState.createAlertNoteState({
    readEvidence(row) { evidenceReads++; return data.getEntityNoteEvidence(row); },
    normalizeChildren: value => value || [], getChildStableKey: severity.needAckStableKey,
    getGroupStableKey: severity.needAckGroupStableKey, getSeverity: severity.getNeedAckSeverityBucket,
    getGroupSeverity: severity.getNeedAckSeverityFromGroupOnly, now: () => Date.now()
  });
  const shared = (value = state.latestAlertsPayload) => notes.getSnapshot(value, state.alertsPayloadApplyVersion, state.alertMarkerIndexGeneration);
  const tracker = context.BosunHelperNewAlertTracker.createNewAlertTracker({
    getStorage: () => ({ get(_keys, callback) { callback({}); }, set(_value, callback) { writes++; callback?.(); } }),
    storageChanges: null, getNoteSnapshot: shared, onChange: value => { last = value; },
    collectCurrentIdsAndSeverity() { throw Error('Independent identity scan'); },
    hasNoteFromActions() { throw Error('Independent Note scan'); }
  });
  await tracker.start(); assert.equal(last.status, 'unverified');
  const dependencies = { snapshotState: state, alertsDataApi: data, alertNoteStateApi: notes,
    priorityApi: null, groupIdentityApi: null, needAckSeverityApi: severity, sharedUtils: null,
    buildChildMarkerKeyFromData: helpers.buildChildMarkerKeyFromData, buildGroupMarkerKeyFromData: helpers.buildGroupMarkerKeyFromData,
    hasStrongChildMarkerIdentityFromData: () => true, isFeatureEnabled: () => false, getSettingsSnapshot: () => ({}),
    rebuildGrafanaQueryIndex() {}, Map, Set };
  const apply = value => {
    state.latestAlertsPayload = value; state.alertsPayloadApplyVersion++;
    context.BosunHelperSnapshotIndex.rebuildAlertDataIndex(value, {}, dependencies);
  };
  const rows = Array.from({ length: 48 }, (_, i) => child(i + 1, i % 2 ? [{ Type: 'Note' }] : []));
  const p = payload(rows); apply(p); tracker.refreshPresentation();
  assert.equal(last.total, 24); assert.equal(evidenceReads, 48); assert.equal(writes, 0);
  await tracker.add(rows.map(row => 'id:' + row.State.Id), new Map());
  await tracker.reconcile(p); assert.equal(evidenceReads, 48); assert.equal(writes, 1);
  const map = state.childHasNoteById, first = shared();
  rows[0].State.Actions = [{ Type: 'Note' }]; rows[1].State.Actions = [];
  apply(p); await tracker.reconcile(p); tracker.refreshPresentation();
  assert.equal(last.total, 24); assert.equal(state.childHasNoteById, map); assert.equal(map.get('1'), true);
  assert.equal(map.get('2'), false); assert.equal(first.isCurrent(), false); assert.equal(evidenceReads, 96);
  const version = state.alertMarkerIndexGeneration;
  dependencies.alertsDataApi = { rebuildAlertDataIndex() { throw Error('Synthetic index error'); } };
  assert.throws(() => apply(payload([child(50, [])])), /Synthetic index error/);
  assert.equal(state.alertMarkerIndexGeneration, version); assert.equal(shared(), null);
  tracker.refreshPresentation(); assert.equal(last.status, 'unverified');
  assert.equal(state.childHasNoteById, map); assert.equal(map.get('1'), true);
  notes.clear(); tracker.destroy(); assert.equal(shared(), null);
  console.log('Shared Note consumer tests passed (one scan, all SLA records, zero follower writes, map references and partial error).');
}
async function testNewerCrossTabDetection() {
  let clock = 100, view, writes = 0, last;
  const notes = context.BosunHelperAlertNoteState.createAlertNoteState({ readEvidence: data.getEntityNoteEvidence,
    normalizeChildren: value => value || [], getChildStableKey: severity.needAckStableKey,
    getGroupStableKey: severity.needAckGroupStableKey, getSeverity: severity.getNeedAckSeverityBucket,
    getGroupSeverity: severity.getNeedAckSeverityFromGroupOnly, now: () => clock });
  const empty = { Groups: { NeedAck: [], Acknowledged: [] } }; view = notes.update(empty, { sourceVersion: 1, markerGeneration: 1 });
  const tracker = context.BosunHelperNewAlertTracker.createNewAlertTracker({
    getStorage: () => ({ get(keys, callback) { callback({ [keys[0]]: { version: 1,
      alerts: [{ id: 'id:later', severity: 'critical', detectedAt: 200 }] } }); },
    set(_value, callback) { writes++; callback?.(); } }),
    getLastError: () => null, storageChanges: null, getNoteSnapshot: () => view,
    onChange: value => { last = value; }
  });
  await tracker.start(); assert.equal(last.status, 'incomplete'); assert.equal(last.unknownNotes, 1);
  await tracker.reconcile(empty); assert.equal(writes, 0); assert.equal(last.status, 'incomplete');
  clock = 300; view = notes.update(empty, { sourceVersion: 1, markerGeneration: 2 });
  assert.equal(view.observedAt, 100, 'Local rebuild invented a new server observation');
  await tracker.reconcile(empty); assert.equal(writes, 0);
  clock = 400; view = notes.update(empty, { sourceVersion: 2, markerGeneration: 3, observedAt: 300 });
  assert.equal(view.observedAt, 300, 'Observation time must come from receipt, not rebuild');
  await tracker.reconcile(empty); assert.equal(writes, 1); assert.equal(last.status, 'observed');
  tracker.destroy(); notes.clear();
  console.log('Shared Note cross-tab chronology passed (later detection survives older local snapshot).');
}
async function testCachedFallbackUnion() {
  const notes = context.BosunHelperAlertNoteState.createAlertNoteState({ now: () => 1000000 });
  assert.equal(notes.restoreCache({ version: 1, observedAt: 1000000, truncated: false,
    entries: [['id:1', 'absent', 'warning'], ['id:2', 'present', 'critical']] }), true);
  let last, writes = 0;
  const tracker = context.BosunHelperNewAlertTracker.createNewAlertTracker({
    getStorage: () => ({ get(keys, callback) { callback({ [keys[0]]: { version: 1,
      alerts: [{ id: 'id:1', severity: 'warning', detectedAt: 900000 },
        { id: 'id:2', severity: 'critical', detectedAt: 1000001 },
        { id: 'id:3', severity: 'normal', detectedAt: 1000001 }] } }); },
    set(_value, callback) { writes++; callback?.(); } }), getLastError: () => null, storageChanges: null,
    getNoteSnapshot: () => null, getRestoredNoteSnapshot: notes.getRestoredSnapshot, onChange: value => { last = value; }
  });
  await tracker.start();
  assert.equal(last.status, 'unverified'); assert.equal(last.total, 3, 'Session cache hid known awaiting alerts from another tab');
  assert.equal(last.counts.warning, 1); assert.equal(last.counts.critical, 1); assert.equal(last.counts.normal, 1);
  assert.equal(writes, 0, 'Unverified restoration must remain read-only');
  tracker.destroy(); notes.clear();
  console.log('Session/legacy union passed (no duplicate counts, newer detections, recovered status and zero writes).');
}
async function testReadFreshness() {
  let clock = 1000, writes = 0, last;
  const notes = context.BosunHelperAlertNoteState.createAlertNoteState({
    readEvidence: data.getEntityNoteEvidence, normalizeChildren: value => value || [],
    getChildStableKey: severity.needAckStableKey, getGroupStableKey: severity.needAckGroupStableKey,
    getSeverity: severity.getNeedAckSeverityBucket, getGroupSeverity: severity.getNeedAckSeverityFromGroupOnly, now: () => clock
  });
  let p = null, view = null;
  const tracker = context.BosunHelperNewAlertTracker.createNewAlertTracker({
    getStorage: () => ({ get(_keys, callback) { callback({}); }, set(_value, callback) { writes++; callback(); } }),
    getLastError: () => null, storageChanges: null, getNoteSnapshot: () => view,
    getRestoredNoteSnapshot: notes.getRestoredSnapshot, getNoteReadStatus: notes.getReadStatus,
    onChange: value => { last = value; }
  });
  await tracker.start(); notes.markReadError(); tracker.refreshPresentation();
  assert.equal(last.status, 'error'); assert.equal(last.total, 0);
  clock++; p = payload([child(1, [{ Type: 'Note' }])]);
  view = notes.update(p, { observedAt: clock }); tracker.refreshPresentation();
  assert.equal(last.status, 'observed'); assert.equal(last.total, 0);
  const record = view.getById('id:1');
  clock++; notes.markReadError(); tracker.refreshPresentation();
  assert.equal(last.status, 'error'); assert.equal(view.getById('id:1'), record);
  assert.equal(view.isCurrent(), true, 'Read errors change freshness, not the identity or content of accepted facts');
  clock++; view = notes.update(p); tracker.refreshPresentation();
  assert.equal(last.status, 'error', 'A local rebuild is not a new server receipt');
  view = notes.update(p, { observedAt: 1001 }); tracker.refreshPresentation();
  assert.equal(last.status, 'error', 'An old async receipt must not clear a newer read error');
  clock = 900; notes.markReadError(); view = notes.update(p, { observedAt: 1001 }); tracker.refreshPresentation();
  assert.equal(last.status, 'error', 'A backwards clock must not lower the failure fence');
  clock = 1004; view = notes.update(payload([child(1, [])]), { observedAt: clock }); tracker.refreshPresentation();
  assert.equal(last.status, 'observed'); assert.equal(last.total, 1);
  const cached = notes.exportCache(); notes.clear(); view = null;
  assert.equal(notes.getReadStatus(), 'loading'); assert.equal(notes.restoreCache(cached), true);
  notes.markReadError(); tracker.refreshPresentation();
  assert.equal(last.status, 'error'); assert.equal(last.total, 1);
  notes.clear(); tracker.destroy(); assert.equal(writes, 0, 'Freshness presentation must not write tracker state');
  clock = 2000; p = payload([child(2, [{ Type: 'Note' }])]); view = notes.update(p, { observedAt: clock });
  const seeded = context.BosunHelperNewAlertTracker.createNewAlertTracker({
    getStorage: () => ({ get(keys, callback) { callback({ [keys[0]]: { version: 1,
      alerts: [{ id: 'id:2', severity: 'warning', detectedAt: 1 }] } }); },
    set(_value, callback) { writes++; callback(); } }), getLastError: () => null, storageChanges: null,
    getNoteSnapshot: () => view, getNoteReadStatus: notes.getReadStatus, onChange: value => { last = value; }
  });
  await seeded.start(); notes.markReadError(); await seeded.reconcile(p);
  assert.equal(writes, 0, 'A failed read must not let a local reconcile persist removal of awaiting state');
  notes.clear(); seeded.refreshPresentation(); assert.equal(last.total, 1);
  clock++; view = notes.update(p, { observedAt: clock }); await seeded.reconcile(p);
  notes.clear(); seeded.refreshPresentation(); assert.equal(last.total, 0); assert.equal(writes, 1);
  seeded.destroy();
  console.log('Note read freshness passed (empty/live/cached/error, receipt fence, backwards clock and read-only recovery).');
}

testSharedConsumers().then(testNewerCrossTabDetection).then(testCachedFallbackUnion).then(testReadFreshness).catch(error => { console.error(error); process.exitCode = 1; });
