'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');

async function safetyTrace(createTracker, severity, createToolbar) {
  const make = (delayed = false) => {
    const snapshots = [], writes = [], diagnostics = [];
    let release, restoreKey;
    const tracker = createTracker({
      getStorage: () => ({ get(keys, callback) { restoreKey = keys[0]; delayed ? release = callback : callback({}); },
        set(value, callback) { writes.push(JSON.parse(JSON.stringify(value))); callback?.(); } }),
      getLastError: () => null, storageChanges: null,
      collectCurrentIdsAndSeverity: severity.collectCurrentIdsAndSeverity,
      normalizeChildren: value => value == null ? [] : Array.isArray(value) ? value : [value],
      getChildStableKey: severity.needAckStableKey, getGroupStableKey: severity.needAckGroupStableKey,
      hasNoteFromActions: actions => actions.some(action => action?.Type === 'Note'),
      onChange: value => snapshots.push(JSON.parse(JSON.stringify(value))),
      reportDiagnostics: name => diagnostics.push(name)
    });
    return { tracker, snapshots, writes, diagnostics, release: () => release({ [restoreKey]: {
      version: 1, alerts: [{ id: 'id:1', severity: 'critical', detectedAt: Date.now() }]
    } }) };
  };
  const child = (id, status = 'warning', note = false) => ({ Subject: 'same subject',
    State: { Id: id, CurrentStatus: status, Actions: note ? [{ Type: 'Note' }] : [] } });
  const payload = children => ({ Groups: { NeedAck: [{ Subject: 'same group', Children: children }] } });
  const partial = [];
  for (const value of [null, {}, { Groups: {} }, { Groups: { Acknowledged: [] } },
    { Groups: { NeedAck: {} } }, { Groups: { NeedAck: [null] } },
    payload([null]), { Groups: { NeedAck: [{ Children: 'truncated' }] } }]) {
    const h = make(); await h.tracker.start(); await h.tracker.add(['id:1'], new Map([['id:1', 'warning']]));
    const before = h.writes.length;
    await h.tracker.reconcile(value);
    partial.push({ total: h.snapshots.at(-1).total, writes: h.writes.length - before,
      status: h.snapshots.at(-1).status }); h.tracker.destroy();
  }
  const duplicate = make(); await duplicate.tracker.start();
  await duplicate.tracker.add(['id:1'], new Map([['id:1', 'warning']]));
  await duplicate.tracker.reconcile(payload([child(1), child(1, 'warning', true)]));
  const ambiguousTotal = duplicate.snapshots.at(-1).total; duplicate.tracker.destroy();

  const race = make(true), starting = race.tracker.start();
  const older = race.tracker.reconcile({ Groups: { NeedAck: [] } });
  const newer = race.tracker.reconcile(payload([child(1, 'normal')]));
  race.release(); await starting; await Promise.all([older, newer]);
  const afterRace = race.snapshots.at(-1); race.tracker.destroy();

  const live = make(); await live.tracker.start();
  await live.tracker.add(['id:1'], new Map([['id:1', 'critical']]));
  const recovery = [];
  for (const status of ['Warning', 'Critical', 'Normal', 'OK', 'unknown']) {
    await live.tracker.reconcile(payload([child(1, status)])); recovery.push(live.snapshots.at(-1));
  }
  const beforeRepeat = live.writes.length;
  await live.tracker.reconcile(payload([child(1, 'unknown')]));
  const unchangedWrites = live.writes.length - beforeRepeat;
  await live.tracker.reconcile(payload([child(1, 'normal', true)])); const afterNote = live.snapshots.at(-1).total;
  await live.tracker.add(['id:2'], new Map([['id:2', 'warning']]));
  await live.tracker.reconcile({ Groups: { NeedAck: [] } }); const explicitEmpty = live.snapshots.at(-1).total;
  live.tracker.destroy();

  const many = make(); await many.tracker.start();
  const rows = Array.from({ length: 48 }, (_, i) => child(i + 1, i % 2 ? 'normal' : 'warning', i % 3 === 0));
  await many.tracker.add(rows.map(row => 'id:' + row.State.Id), new Map(rows.map(row => ['id:' + row.State.Id, 'warning'])));
  await many.tracker.reconcile(payload(rows.slice().reverse())); const large = many.snapshots.at(-1); many.tracker.destroy();

  const notice = { textContent: '', hidden: true, classList: { toggle() {} } };
  const dataStatus = { textContent: '', hidden: true };
  const viewState = { newAlertNoticeCounts: { normal: 2 }, newAlertNoticeStatus: 'observed' };
  const view = createToolbar({ state: viewState,
    document: { getElementById: id => id === 'notice' ? notice : dataStatus }, NEW_ALERT_NOTICE_ID: 'notice', isFeatureEnabled: () => true });
  view.updateNewAlertNotice();
  const normalNotice = { text: notice.textContent, hidden: notice.hidden };
  viewState.newAlertNoticeCounts = {};
  viewState.newAlertNoticeStatus = 'incomplete';
  view.updateNewAlertNotice();
  const incompleteNotice = { text: notice.textContent, hidden: notice.hidden, status: dataStatus.textContent, statusHidden: dataStatus.hidden };
  viewState.newAlertNoticeStatus = 'unverified';
  view.updateNewAlertNotice();
  const unverifiedNotice = { text: notice.textContent, hidden: notice.hidden, status: dataStatus.textContent };
  viewState.newAlertNoticeCounts = { warning: 1, critical: 2, unknown: 3, normal: 4 };
  const statuses = [];
  for (const status of ['observed', 'incomplete', 'unverified', 'loading', 'error', 'observed']) {
    viewState.newAlertNoticeStatus = status;
    view.updateNewAlertNotice();
    statuses.push({ text: notice.textContent, hidden: notice.hidden, status: dataStatus.textContent, statusHidden: dataStatus.hidden });
  }
  viewState.newAlertNoticeCounts = {};
  viewState.newAlertNoticeStatus = 'observed';
  view.updateNewAlertNotice();
  const emptyNotice = { text: notice.textContent, hidden: notice.hidden, status: dataStatus.textContent, statusHidden: dataStatus.hidden };
  return { partial, ambiguousTotal, afterRace, recovery, unchangedWrites, afterNote, explicitEmpty, large,
    normalNotice, incompleteNotice, unverifiedNotice, statuses, emptyNotice };
}

function checkTrace(result) {
  assert.deepEqual(result.partial, Array(8).fill({ total: 1, writes: 0, status: 'incomplete' }), 'Partial response cleared awaiting Note state');
  assert.equal(result.ambiguousTotal, 1, 'A duplicate identity supplied an unrelated Note');
  assert.equal(result.afterRace.total, 1, 'Older async reconciliation removed a newer alert');
  assert.equal(result.afterRace.counts.normal, 1, 'Recovered alert was classified Unknown');
  assert.deepEqual(result.recovery.map(value => value.total), [1, 1, 1, 1, 1]);
  assert.deepEqual(result.recovery.map(value => Object.keys(value.counts).filter(key => value.counts[key])),
    [['warning'], ['critical'], ['normal'], ['normal'], ['unknown']]);
  assert.equal(result.unchangedWrites, 0); assert.equal(result.afterNote, 0); assert.equal(result.explicitEmpty, 0);
  assert.equal(result.large.total, 32); assert.equal(result.large.counts.normal, 16); assert.equal(result.large.counts.warning, 16);
  assert.equal(result.normalNotice.hidden, false); assert.ok(result.normalNotice.text.includes('OK: 2'));
  assert.ok(!result.normalNotice.text.includes('Unk'));
  assert.equal(result.incompleteNotice.hidden, true); assert.equal(result.incompleteNotice.text, '');
  assert.equal(result.incompleteNotice.statusHidden, false); assert.ok(result.incompleteNotice.status.includes('данные неполные'));
  assert.equal(result.unverifiedNotice.hidden, true); assert.ok(result.unverifiedNotice.status.includes('не проверено'));
  for (const row of result.statuses) {
    assert.equal(row.text, 'Новые алерты: Warn: 1, Crit: 2, Unk: 3, OK: 4');
    assert.equal(row.hidden, false);
  }
  assert.deepEqual(result.statuses.map(row => row.statusHidden), [true, false, false, false, false, true]);
  assert.ok(result.statuses[4].status.includes('ошибка обновления'));
  assert.deepEqual(result.emptyNotice, { text: '', hidden: true, status: '', statusHidden: true });
}

async function main() {
  const context = vm.createContext({ Date, Map, Set, Promise, JSON });
  for (const file of ['new-alert-tracker', 'needack-severity', 'toolbar']) {
    vm.runInContext(fs.readFileSync(path.join(root, 'src/bosun', file + '.js'), 'utf8'), context);
  }
  const severity = context.BosunSilenceHiderNeedAckSeverity.createNeedAckSeverity({
    normalizeNeedAckChildren: value => value == null ? [] : Array.isArray(value) ? value : [value]
  });
  const result = await safetyTrace(context.BosunHelperNewAlertTracker.createNewAlertTracker, severity,
    context.BosunHelperToolbar.createToolbar);
  checkTrace(result); console.log('Alert Note safety tests passed (partial/duplicate/stale, recovered status, 48 shuffled alerts and notice).');
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { safetyTrace, checkTrace };
