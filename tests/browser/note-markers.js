'use strict';
const assert = require('node:assert/strict');
const { evaluate } = require('./harness/cdp-client');

module.exports = async function runNoteMarkers({ client, readTestScript, contentSource }) {
  const sources = ['src/settings/settings.js', 'src/bosun/alerts-data.js', 'src/bosun/needack-severity.js',
    'src/bosun/group-identity.js'].map(readTestScript);
  const result = await evaluate(client, `(${async function (sources, content) {
    const frame = document.createElement('iframe'); frame.src = '/';
    await new Promise(resolve => { frame.onload = resolve; document.body.appendChild(frame); });
    const win = frame.contentWindow, doc = frame.contentDocument;
    try {
      let requests = 0, next = 0, rejected = false, throwing = false, unavailable = false, model; const groupModels = new WeakMap();
      win.fetch = () => { requests++; throw Error('Unexpected request'); };
      win.setTimeout = () => ++next; win.clearTimeout = () => {};
      for (const source of sources) win.eval(source);
      win.BosunHelperGroupIdentity.read = panel => {
        if (throwing) throw Error('synthetic');
        if (unavailable) return null;
        return rejected ? { rejected: true } : { section: 'NeedAck',
          children: (groupModels.get(panel) || model).Children.map(row => ({ id: String(row.State.Id), key: row.AlertKey })) };
      };
      win.BosunHelperLocalConfig = { bosunHosts: ['not-current.invalid'] };
      doc.body.innerHTML = '<section ts-ack-group="schedule.Groups.NeedAck"><div class="panel-group">' +
        '<div class="panel"><div class="panel-heading"><h4 class="panel-title">' +
        '<span ng-bind="group.Subject">synthetic markers</span></h4></div></div></div></section>' +
        '<section ts-ack-group="schedule.Groups.Acknowledged"><div class="panel-group"><div class="panel">' +
        '<div class="panel-heading"><h4 class="panel-title"><span class="bosun-has-note-icon"></span></h4></div></div></div></section>';
      win.eval(content); const hooks = win.__BosunHelperBrowserTest;
      const panel = doc.querySelector('[ts-ack-group="schedule.Groups.NeedAck"] .panel');
      const rows = Array.from({ length: 48 }, (_, i) => ({ Subject: 'same synthetic name',
        AlertKey: 'synthetic.markers{node=n' + i + '}', State: { Id: i + 1, CurrentStatus: 'warning', Actions: [{ Type: 'Note' }] } }));
      model = { Subject: 'synthetic markers', Children: rows };
      const data = { Groups: { NeedAck: [model], Acknowledged: [] } };
      let receipt = win.Date.now() - 10000;
      const paint = () => { hooks.applyAlertsPayload(data, { source: 'follower', fetchedAt: ++receipt, requestStartedAt: receipt - 1 }); return hooks.resolveGroupState(panel); };
      delete rows[47].State.Actions;
      const unknownCollapsed = paint();
      const body = doc.createElement('div'); body.className = 'panel-body';
      const child = doc.createElement('div'); child.className = 'panel'; child.setAttribute('ng-repeat', 'child in group.Children');
      child.innerHTML = '<div class="panel-heading" ng-click="toggle()"><h4 class="panel-title">' +
        '<span ng-show="state.Id">#1</span><span ng-bind="child.Subject || child.AlertKey">same synthetic name</span></h4></div>';
      body.appendChild(child); panel.appendChild(body);
      const partialDom = paint();
      rows[47].State.Actions = [];
      const absentExpanded = paint(); body.remove(); const absentCollapsed = paint();
      const recovered = ['Warning', 'Critical', 'Unknown', 'Normal', 'OK'].map(status => {
        rows[47].State.CurrentStatus = status; return paint();
      });
      rows[47].State.Actions = [{ Type: 'Note' }]; rows.reverse();
      const allNoted = paint(); panel.appendChild(body); const allExpanded = paint();
      rejected = true; const rejectedModel = paint(); rejected = false;
      throwing = true; const thrownModel = hooks.resolveGroupState(panel); throwing = false;
      rows[0].State.Id = rows[1].State.Id; const duplicate = paint();
      unavailable = true;
      model.Children = [{ Subject: 'same synthetic name', AlertKey: 'synthetic.markers{node=n0}',
        State: { Id: 1, AlertKey: 'synthetic.conflict{node=n0}', CurrentStatus: 'warning', Actions: [{ Type: 'Note' }] } }];
      const unavailableConflict = paint();
      model.Children[0].State.AlertKey = model.Children[0].AlertKey;
      const unavailableFullDom = paint();
      unavailable = false;
      const reactionRow = model.Children[0]; reactionRow.State.Actions = [];
      // Родительский suite может сдвигать свои часы; transport и owner принадлежат этому iframe.
      const beforeAction = win.Date.now() - 50;
      hooks.applyAlertsPayload(data, { source: 'follower', fetchedAt: beforeAction, requestStartedAt: beforeAction - 10 });
      const captured = hooks.captureNoteActionContextForTest();
      const accepted = hooks.noteActionsForTest().accept({ type: 'note', source: 'synthetic', sequence: 1, keys: [reactionRow.AlertKey], ids: [reactionRow.State.Id],
        startedAt: beforeAction + 5, completedAt: beforeAction + 10 });
      hooks.rebuildAlertDataIndex(data, { skipGrafanaQueryIndex: true }); hooks.applyNeedsAckMarkersFromData();
      const pending = { child: hooks.resolveChildState(child, panel), group: hooks.resolveGroupState(panel),
        grey: Boolean(child.querySelector('.bosun-has-note-icon[data-note-reaction="pending"]')),
        maps: hooks.snapshotStateForTest().childHasNoteById.get('1') };
      rejected = true; const pendingRejected = hooks.resolveChildState(child, panel); rejected = false;
      hooks.applyAlertsPayload(data, { source: 'follower', fetchedAt: beforeAction + 30, requestStartedAt: beforeAction + 20 });
      const negative = { child: hooks.resolveChildState(child, panel), group: hooks.resolveGroupState(panel),
        grey: Boolean(child.querySelector('.bosun-has-note-icon')) };
      reactionRow.State.Actions = [{ Type: 'Note', Time: '2026-01-01T00:00:00.123456789Z' }];
      hooks.applyAlertsPayload(data, { source: 'follower', fetchedAt: beforeAction + 45, requestStartedAt: beforeAction + 35 });
      const confirmed = { child: hooks.resolveChildState(child, panel), group: hooks.resolveGroupState(panel),
        pending: Boolean(child.querySelector('[data-note-reaction="pending"]')) };
      hooks.noteActionsForTest().accept({ type: 'note', source: 'synthetic', sequence: 2, keys: [reactionRow.AlertKey], ids: [reactionRow.State.Id],
        startedAt: beforeAction + 46, completedAt: beforeAction + 47 });
      reactionRow.State.Actions.push({ Type: 'Note', Time: '2026-01-01T00:00:01.123456789Z' });
      data.Groups.Acknowledged = [{ Children: [JSON.parse(JSON.stringify(reactionRow))] }];
      hooks.applyAlertsPayload(data, { source: 'follower', fetchedAt: beforeAction + 49, requestStartedAt: beforeAction + 48 });
      const contradictory = { child: hooks.resolveChildState(child, panel), group: hooks.resolveGroupState(panel),
        grey: Boolean(child.querySelector('.bosun-has-note-icon')),
        note: hooks.alertNoteSnapshotForTest().getById('id:1').note };
      data.Groups.Acknowledged = [];
      hooks.applyAlertsPayload(data, { source: 'follower', fetchedAt: beforeAction + 51, requestStartedAt: beforeAction + 50 });
      reactionRow.State.Actions = {};
      hooks.applyAlertsPayload(data, { source: 'follower', fetchedAt: beforeAction + 54, requestStartedAt: beforeAction + 53 });
      const uncertain = { child: hooks.resolveChildState(child, panel), group: hooks.resolveGroupState(panel),
        note: hooks.alertNoteSnapshotForTest().getById('id:1').note,
        freshness: child.querySelector('.bosun-has-note-icon')?.dataset.noteFreshness };
      reactionRow.State.Actions = [];
      data.Groups.NeedAck = [{ Subject: 'synthetic markers', Children: [reactionRow] }];
      hooks.applyAlertsPayload(data, { source: 'follower', fetchedAt: beforeAction + 59, requestStartedAt: beforeAction + 58 });
      const negativeAfterUncertainty = { child: hooks.resolveChildState(child, panel), group: hooks.resolveGroupState(panel) };
      const epochRow = { Subject: 'synthetic episode', AlertKey: 'synthetic.episode{}', State: { Id: 702,
        AlertKey: 'synthetic.episode{}', CurrentStatus: 'warning', Actions: [{ Type: 'Note', Time: '2026-01-01T00:00:00Z' }] } };
      model.Children = [epochRow]; child.querySelector('[ng-show="state.Id"]').textContent = '#702';
      const applyEpoch = (offset, ack = false) => hooks.applyAlertsPayload({ Groups: {
        NeedAck: ack ? [] : [model], Acknowledged: ack ? [{ Children: [epochRow] }] : []
      } }, { source: 'follower', fetchedAt: beforeAction + offset, requestStartedAt: beforeAction + offset - 1 });
      applyEpoch(70, true); applyEpoch(80);
      const reopened = { child: hooks.resolveChildState(child, panel), group: hooks.resolveGroupState(panel) };
      epochRow.State.Actions.push({ Type: 'Note', Time: '2026-01-01T00:00:01Z' }); applyEpoch(90);
      const reacted = { child: hooks.resolveChildState(child, panel), group: hooks.resolveGroupState(panel) };
      epochRow.State.CurrentStatus = 'critical'; applyEpoch(100);
      const escalation = hooks.resolveChildState(child, panel);
      model.Children.push({ AlertKey: 'synthetic.new{}', State: { Id: 703, AlertKey: 'synthetic.new{}', CurrentStatus: 'warning' } });
      applyEpoch(110); const mixedNew = hooks.resolveGroupState(panel);
      const twinPanel = panel.cloneNode(true);
      twinPanel.querySelector('.panel-body')?.remove();
      panel.querySelector('.panel-body')?.remove();
      panel.parentElement.appendChild(twinPanel);
      const member = (id, status, Actions) => ({
        AlertKey: 'synthetic.twins{node=n' + id + '}', Subject: 'same child label',
        State: { Id: id, CurrentStatus: status, ...(Actions ? { Actions } : {}) }
      });
      const named = Children => ({ Subject: 'synthetic markers', Children });
      const active = named([member(810, 'critical', [{Type:'Note'}]), member(811, 'critical', [{Type:'Note'}])]);
      const recoveredTwin = named([member(812, 'normal', [{Type:'Note'}])]);
      groupModels.set(panel, active); groupModels.set(twinPanel, recoveredTwin);
      const twins = { Groups: { NeedAck: [recoveredTwin, active], Acknowledged: [] } };
      const inspect = row => ({
        state: hooks.resolveGroupState(row),
        warning: Boolean(row.querySelector('.bosun-parent-marker.fa-exclamation-triangle')),
        uncertain: Boolean(row.querySelector('.bosun-parent-marker.fa-question[data-note-freshness="unverified"]'))
      });
      const paintTwins = (offset, start = offset - 1) => {
        hooks.applyAlertsPayload(twins, { source: 'follower', fetchedAt: beforeAction + offset, requestStartedAt: beforeAction + start });
        return [inspect(panel), inspect(twinPanel)];
      };
      active.Children[1].State.Actions = [];
      const actualMissing = paintTwins(120);
      const twinEvidence = hooks.alertNoteSnapshotForTest().getById('id:811');
      active.Children[1].State.Actions = [{Type:'Note'}];
      const bothNoted = paintTwins(130);
      delete active.Children[1].State.Actions;
      const partialTwins = paintTwins(140);
      twins.Groups.NeedAck.reverse();
      active.Children[1].State.Actions = [{Type:'Note'}];
      const reordered = paintTwins(150);
      const lateTwins = paintTwins(155, 100);
      recoveredTwin.Children[0].State.Id = 813;
      recoveredTwin.Children[0].State.Actions = [];
      const sameKeyNewIncident = paintTwins(160);
      const icons = doc.querySelectorAll('.bosun-unknown-note-icon, .fa-question-circle').length;
      const ack = doc.querySelector('[ts-ack-group="schedule.Groups.Acknowledged"]');
      const ackNotes = ack.querySelectorAll('.bosun-has-note-icon, .bosun-old-no-note-icon').length;
      return { unknownCollapsed, partialDom, absentExpanded, absentCollapsed, allNoted, allExpanded,
        rejectedModel, thrownModel, duplicate, unavailableConflict, unavailableFullDom, recovered, icons, ackNotes, requests,
        pending, pendingRejected, negative, confirmed, contradictory, uncertain, negativeAfterUncertainty,
        reopened, reacted, escalation, mixedNew, bothNoted, actualMissing, partialTwins, reordered, lateTwins, sameKeyNewIncident,
        actionDiagnostics: { twinEvidence, captured, accepted, parentClock: Date.now(), frameClock: win.Date.now(), beforeAction } };
    } finally { frame.remove(); }
  }.toString()})(${JSON.stringify(sources)}, ${JSON.stringify(contentSource)})`);
  for (const key of ['unknownCollapsed', 'partialDom', 'rejectedModel', 'thrownModel', 'duplicate', 'unavailableConflict']) {
    assert.equal(result[key], 'unknown', key + ': incomplete reaction must stay uncertain');
  }
  const note = {state:'note', warning:false, uncertain:false};
  const missing = {state:'warning', warning:true, uncertain:false};
  const unknown = {state:'unknown', warning:false, uncertain:true};
  assert.deepEqual(result.bothNoted, [note, note]);
  assert.deepEqual(result.actualMissing, [missing, note], JSON.stringify(result.actionDiagnostics));
  assert.deepEqual(result.partialTwins, [unknown, note]);
  assert.deepEqual(result.reordered, [note, note]);
  assert.deepEqual(result.lateTwins, [unknown, unknown]);
  assert.deepEqual(result.sameKeyNewIncident, [note, missing]);
  assert.equal(result.absentExpanded, 'warning'); assert.equal(result.absentCollapsed, 'warning');
  assert.equal(result.allNoted, 'note'); assert.equal(result.allExpanded, 'note');
  assert.equal(result.unavailableFullDom, 'note');
  assert.deepEqual(result.recovered, Array(5).fill('warning'));
  assert.equal(result.icons, 0); assert.equal(result.ackNotes, 0); assert.equal(result.requests, 0);
  assert.equal(result.actionDiagnostics.captured, 1); assert.equal(result.actionDiagnostics.accepted, 1);
  assert.deepEqual(result.pending, { child: 'pending', group: 'unknown', grey: true, maps: false }, JSON.stringify(result.actionDiagnostics));
  assert.equal(result.pendingRejected, 'warning');
  assert.deepEqual(result.negative, { child: 'warning', group: 'warning', grey: false });
  assert.deepEqual(result.confirmed, { child: 'note', group: 'note', pending: false });
  assert.deepEqual(result.contradictory, { child: 'warning', group: 'unknown', grey: false, note: 'unknown' });
  assert.deepEqual(result.uncertain, { child: 'note', group: 'unknown', note: 'unknown', freshness: 'unverified' });
  assert.deepEqual(result.negativeAfterUncertainty, { child: 'warning', group: 'warning' });
  assert.deepEqual(result.reopened, { child: 'warning', group: 'warning' });
  assert.deepEqual(result.reacted, { child: 'note', group: 'note' });
  assert.equal(result.escalation, 'note'); assert.equal(result.mixedNew, 'warning');
  console.log('Note marker groups passed (48 shuffled identities, partial/collapsed DOM, unknown/absent/all Note, rejected model and Ack cleanup).');
};
