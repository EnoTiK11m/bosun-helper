'use strict';
const assert = require('node:assert/strict');
const { evaluate } = require('./harness/cdp-client');

module.exports = async function runSharedNoteState({ client, readTestScript, contentSource }) {
  const sources = ['src/settings/settings.js', 'src/bosun/alerts-data.js', 'src/bosun/needack-severity.js',
    'src/bosun/new-alert-tracker.js'].map(readTestScript);
  const result = await evaluate(client, `(${async function (sources, content) {
    const frame = document.createElement('iframe'); frame.src = '/';
    await new Promise(resolve => { frame.onload = resolve; document.body.appendChild(frame); });
    const win = frame.contentWindow, doc = frame.contentDocument;
    try {
      let reads = 0, legacyReads = 0, writes = 0, requests = 0;
      const timers = new Map(); let nextTimer = 0;
      win.setTimeout = (fn, delay) => { timers.set(++nextTimer, { fn, delay }); return nextTimer; };
      win.clearTimeout = id => timers.delete(id);
      win.fetch = () => { requests++; throw Error('Shared Note state must not fetch independently'); };
      win.chrome = { runtime: { lastError: null }, storage: { local: {
        get(_keys, callback) { callback({}); }, set(_value, callback) { writes++; callback?.(); }
      }, onChanged: { addListener() {}, removeListener() {} } } };
      for (const source of sources) win.eval(source);
      const original = win.BosunSilenceHiderAlertsData.createAlertsData;
      win.BosunSilenceHiderAlertsData = { createAlertsData(options) {
        const api = original(options);
        return { ...api, getEntityNoteEvidence(row, context) { reads++; return api.getEntityNoteEvidence(row, context); },
          hasNoteFromActions() { legacyReads++; throw Error('Independent tracker Note scan'); } };
      } };
      win.BosunHelperLocalConfig = { bosunHosts: ['not-current.invalid'] };
      doc.body.innerHTML = '<nav class="navbar navbar-default navbar-static-top"></nav><section ts-ack-group="schedule.Groups.NeedAck">' +
        '<div class="panel-group"><div class="panel" ng-repeat="group in groups"><div class="panel-heading">' +
        '<h4 class="panel-title"><span ng-bind="group.Subject">synthetic group</span></h4></div><div class="panel-body"></div>' +
        '</div></div></section>';
      const rows = Array.from({ length: 48 }, (_, i) => ({ Subject: 'same synthetic child',
        AlertKey: 'synthetic.note{host=node-' + i + '}',
        State: { Id: i + 1, CurrentStatus: 'warning',
          ...(i % 3 === 2 ? {} : { Actions: i % 3 === 1 ? [{ Type: 'Note' }] : [] }) } }));
      const body = doc.querySelector('.panel-body');
      for (const row of rows) {
        const panel = doc.createElement('div'); panel.className = 'panel'; panel.setAttribute('ng-repeat', 'child in group.Children');
        panel.innerHTML = '<div class="panel-heading" ng-click="toggle()"><h4 class="panel-title">' +
          '<span ng-show="state.Id">#' + row.State.Id + '</span><span ng-bind="child.Subject || child.AlertKey">same synthetic child</span></h4></div>';
        body.appendChild(panel);
      }
      win.eval(content);
      const hooks = win.__BosunHelperBrowserTest;
      for (const name of ['priorityAlerts', 'grafanaIntegration', 'singleAlertAge', 'copyButtons', 'lastActionEnhancements', 'soundNotifications']) hooks.setFeature(name, false);
      hooks.setFeature('visualNewAlertNotifications', false); hooks.setFeature('visualNewAlertNotifications', true);
      for (let i = 0; i < 12; i++) await Promise.resolve();
      const payload = { Groups: { NeedAck: [{ Subject: 'synthetic group', Children: rows }], Acknowledged: [] } };
      const facts = () => ({ notice: doc.querySelector('#bosun-new-alerts-notice')?.textContent,
        dataStatus: doc.querySelector('#bosun-new-alerts-notice-data-status')?.textContent,
        warning: doc.querySelectorAll('.bosun-old-no-note-icon:not(.bosun-parent-marker)').length,
        note: doc.querySelectorAll('.bosun-has-note-icon:not(.bosun-parent-marker)').length });
      hooks.applyAlertsPayload(payload, { source: 'follower' });
      for (let i = 0; i < 5; i++) hooks.applyNeedsAckMarkersFromData();
      const first = hooks.alertNoteSnapshotForTest(), firstFacts = facts(), firstReads = reads;
      const maps = hooks.markerCacheMaps();
      rows[0].State.Actions = [{ Type: 'Note' }]; rows[1].State.Actions = []; rows.reverse();
      hooks.applyAlertsPayload(payload, { source: 'follower' });
      const second = hooks.alertNoteSnapshotForTest(), secondFacts = facts();
      const references = Object.entries(maps).every(([key, map]) => hooks.markerCacheMaps()[key] === map);
      const stableRecord = first.getById('id:3') === second.getById('id:3');
      hooks.applyAlertsPayload({ Groups: {} }, { source: 'follower' });
      const partial = facts(), partialView = hooks.alertNoteSnapshotForTest();
      const readsBeforeFull = reads;
      const fullPayload = JSON.parse(JSON.stringify(payload));
      for (const row of fullPayload.Groups.NeedAck[0].Children) row.State.AlertKey = row.AlertKey;
      const requestStartedAt = win.Date.now() - 10;
      hooks.applyAlertsPayload(fullPayload, { source: 'follower', fetchedAt: win.Date.now(), requestStartedAt });
      const full = { ...facts(), complete: hooks.alertNoteSnapshotForTest().complete, reads: reads - readsBeforeFull };
      hooks.rebuildAlertDataIndex(fullPayload);
      const localReadStart = hooks.alertNoteSnapshotForTest().requestStartedAt === requestStartedAt;
      const localRebuild = hooks.alertNoteSnapshotForTest().getById('id:3').note;
      const incompletePayload = JSON.parse(JSON.stringify(fullPayload)); incompletePayload.Groups.NeedAck.push(null);
      hooks.applyAlertsPayload(incompletePayload, { source: 'follower', fetchedAt: win.Date.now() });
      const structuralPartial = hooks.alertNoteSnapshotForTest().getById('id:3').note;
      hooks.applyAlertsPayload({ Groups: { NeedAck: [], Acknowledged: [] } }, { source: 'follower', fetchedAt: win.Date.now() });
      const empty = facts();
      win.history.pushState({}, '', '/action?type=note'); hooks.handleRouteChange();
      return { firstFacts, secondFacts, partial, firstReads, reads: readsBeforeFull, legacyReads, writes, requests,
        full, localRebuild, localReadStart, structuralPartial, empty,
        references, stableRecord, stale: !first.isCurrent(), partialComplete: partialView.complete,
        cleared: hooks.alertNoteSnapshotForTest() === null };
    } finally { frame.remove(); }
  }.toString()})(${JSON.stringify(sources)}, ${JSON.stringify(contentSource)})`);
  assert.equal(result.firstReads, 48); assert.equal(result.reads, 96); assert.equal(result.legacyReads, 0);
  assert.equal(result.writes, 0); assert.equal(result.requests, 0);
  for (const facts of [result.firstFacts, result.secondFacts]) {
    assert.equal(facts.warning, 32); assert.equal(facts.note, 16);
    assert.equal(facts.notice, 'Новые алерты: Warn: 16'); assert.ok(facts.dataStatus.includes('данные неполные'));
  }
  assert.ok(result.partial.dataStatus.includes('данные неполные'));
  assert.equal(result.partial.warning, 48); assert.equal(result.partial.note, 0);
  for (const key of ['references', 'stableRecord', 'stale', 'cleared']) assert.equal(result[key], true, key);
  assert.equal(result.partialComplete, false);
  assert.equal(result.full.complete, true); assert.equal(result.full.reads, 48);
  assert.equal(result.full.notice, 'Новые алерты: Warn: 32'); assert.equal(result.full.dataStatus, '');
  assert.equal(result.full.warning, 32); assert.equal(result.full.note, 16);
  assert.equal(result.localRebuild, 'absent'); assert.equal(result.structuralPartial, 'unknown');
  assert.equal(result.localReadStart, true);
  assert.equal(result.empty.notice, ''); assert.equal(result.empty.dataStatus, '');
  const gcSources = ['src/bosun/alerts-data.js', 'src/bosun/needack-severity.js', 'src/bosun/alert-note-state.js', 'src/bosun/note-action-state.js', 'src/shared/note-ledger.js'].map(readTestScript);
  const setupGc = function () {
      const data = BosunSilenceHiderAlertsData.createAlertsData({ oldNoNoteMinutes: 0 });
      const severity = BosunSilenceHiderNeedAckSeverity.createNeedAckSeverity({ normalizeNeedAckChildren: value => value || [] });
      const owner = BosunHelperAlertNoteState.createAlertNoteState({ readEvidence: data.getEntityNoteEvidence,
        normalizeChildren: value => value || [], getChildStableKey: severity.needAckStableKey,
        getGroupStableKey: severity.needAckGroupStableKey, getSeverity: severity.getNeedAckSeverityBucket,
        getGroupSeverity: severity.getNeedAckSeverityFromGroupOnly });
      const refs = [], heldViews = []; let pinned;
      class SyntheticNoteGeneration {
        constructor() { this.Groups = { NeedAck: [{ Subject: 'synthetic GC group', Children: [{
          State: { Id: 1, Actions: [] }, AlertKey: 'synthetic.gc{host=node}'
        }] }], Acknowledged: [] }; }
      }
      for (let i = 0; i < 5; i++) {
        const payload = new SyntheticNoteGeneration();
        refs.push({ payload: new WeakRef(payload), child: new WeakRef(payload.Groups.NeedAck[0].Children[0]) });
        heldViews.push(owner.update(payload, { sourceVersion: i, markerGeneration: i }));
        if (i === 1) pinned = payload;
      }
      globalThis.__noteGc = { owner, refs, heldViews, pinned };
  };
  await evaluate(client, `(${async function (sources, setup) {
    const frame = document.createElement('iframe'); frame.src = '/';
    await new Promise(resolve => { frame.onload = resolve; document.body.appendChild(frame); }); frame.onload = null;
    const win = frame.contentWindow;
    for (const source of sources) win.eval(source);
    win.eval('(' + setup + ')()');
    globalThis.__noteGcFrame = frame;
  }.toString()})(${JSON.stringify(gcSources)}, ${JSON.stringify(setupGc.toString())})`);
  try {
    const readiness = await evaluate(client, `__noteGcFrame.contentWindow.eval('(' + ${JSON.stringify((function () {
      const data = BosunSilenceHiderAlertsData.createAlertsData({ oldNoNoteMinutes: 0 });
      const actions = BosunHelperNoteActionState.createNoteActionState({ origin: 'https://bosun.example.test', now: () => 1000,
        getIdentity: data.getNoteActionIdentity, readHistory: data.getNoteActionHistory, normalizeChildren: x => x || [] });
      let ready = false;
      const owner = BosunHelperAlertNoteState.createAlertNoteState({ actionState: actions, getIdentity: data.getNoteActionIdentity,
        readHistory: data.getNoteActionHistory, readEvidence: data.getEntityNoteEvidence, normalizeChildren: x => x || [],
        getChildStableKey: x => 'id:' + x.State.Id, getGroupStableKey: x => 'id:' + x.State.Id,
        getSeverity: () => 'warning', getGroupSeverity: () => 'warning', now: () => 1000, isReactionContextReady: () => ready });
      const note = n => ({ Type: 'Note', Time: '2026-01-01T00:00:0' + n + 'Z' });
      const row = list => ({ AlertKey: 'synthetic.readiness{}', State: { Id: 1, Actions: list } });
      const body = (ack, list) => ({ Groups: { NeedAck: ack ? [] : [{ Children: [row(list)] }],
        Acknowledged: ack ? [{ Children: [row(list)] }] : [] } });
      const meta = { completeResponse: true, requestStartedAt: 900, observedAt: 1000 };
      const first = owner.update(body(false, [note(0)]), meta).getById('id:1').note;
      const blockedCapture = owner.captureActionContext(), initialContext = actions.exportContextLedger();
      ready = true;
      const confirmed = owner.update(body(false, [note(0)]), meta).getById('id:1').note;
      const captured = owner.captureActionContext(), saved = JSON.stringify(actions.exportContextLedger());
      ready = false;
      const held = owner.update(body(false, [note(0)]), meta).getById('id:1');
      const blockedAgain = owner.captureActionContext(), unchanged = saved === JSON.stringify(actions.exportContextLedger());
      ready = true;
      owner.update(body(true, [note(0)]), meta); owner.update(body(false, [note(0)]), meta);
      ready = false;
      const pending = owner.update(body(false, [note(0), note(1)]), meta).getById('id:1');
      ready = true;
      const current = owner.update(body(false, [note(0), note(1)]), meta).getById('id:1');
      ready = false;
      const empty = owner.update({ Groups: { NeedAck: [], Acknowledged: [] } }, meta).complete;
      owner.clear();
      return { first, blockedCapture, initialContext, confirmed, captured, held: [held.note, held.displayNote], blockedAgain,
        unchanged, pending: [pending.note, pending.requiresReaction], current: [current.note, current.requiresReaction], empty };
    }).toString())} + ')()')`);
    assert.deepEqual(readiness, { first: 'unknown', blockedCapture: 0, initialContext: null, confirmed: 'present', captured: 1,
      held: ['unknown', 'present'], blockedAgain: 0, unchanged: true, pending: ['unknown', true], current: ['present', false], empty: true },
    'Chromium Note owner confirmed or captured state before trusted restore readiness');
    const nativeEpoch = await evaluate(client, `__noteGcFrame.contentWindow.eval('(' + ${JSON.stringify((function () {
      const data = BosunSilenceHiderAlertsData.createAlertsData({ oldNoNoteMinutes: 0 });
      const note = seconds => ({ Type: 'Note', Time: '2026-01-01T00:00:0' + seconds + 'Z' });
      const row = list => ({ AlertKey: 'synthetic.epoch-native{}', State: { Id: 1, Actions: list } });
      const result = [];
      for (const [requestStart, uncertainBaseline] of [[190, false], [260, false], [260, true]]) {
        const actions = BosunHelperNoteActionState.createNoteActionState({ origin: 'https://bosun.example.test', now: () => 300,
          getIdentity: data.getNoteActionIdentity, readHistory: data.getNoteActionHistory, normalizeChildren: x => x || [] });
        const owner = BosunHelperAlertNoteState.createAlertNoteState({ actionState: actions, getIdentity: data.getNoteActionIdentity,
          readHistory: data.getNoteActionHistory, readEvidence: data.getEntityNoteEvidence, normalizeChildren: x => x || [],
          getChildStableKey: x => 'id:' + x.State.Id, getGroupStableKey: x => 'id:' + x.State.Id,
          getSeverity: () => 'warning', getGroupSeverity: () => 'warning', now: () => 300 });
        const payload = (ack, list) => ({ Groups: { NeedAck: ack ? [] : [{ Children: [row(list)] }],
          Acknowledged: ack ? [{ Children: [row(list)] }] : [] } });
        owner.update(payload(true, [note(0)]), { completeResponse: true, requestStartedAt: 90, observedAt: 100 });
        owner.update(payload(false, [note(0)]), { completeResponse: true, requestStartedAt: 140, observedAt: 150 });
        const body = payload(false, [note(0), note(1)]);
        actions.capture(payload(false, [note(0), uncertainBaseline ? { Type: 'Note' } : note(1)]),
          { sourceComplete: true, requestStartedAt: 170, observedAt: 180, isCurrent: () => true,
          get: entity => data.getEntityNoteEvidence(entity, { completeResponse: true }) });
        if (actions.accept({ type: 'note', source: 'synthetic', sequence: 1, startedAt: 200, completedAt: 250,
          keys: ['synthetic.epoch-native{}'], ids: [1] }) !== 1) throw Error('Missing native epoch fixture');
        const pending = owner.update(body, { completeResponse: true, requestStartedAt: requestStart, observedAt: 280, sourceVersion: 1 }).getById('id:1');
        if (uncertainBaseline) {
          actions.capture(body, { sourceComplete: true, requestStartedAt: 260, observedAt: 280, isCurrent: () => true,
            get: entity => data.getEntityNoteEvidence(entity, { completeResponse: true }) });
          if (actions.accept({ type: 'note', source: 'synthetic', sequence: 2, startedAt: 285, completedAt: 286,
            keys: ['synthetic.epoch-native{}'], ids: [1] }) !== 1) throw Error('Missing explicit recovery action');
        }
        const confirmed = owner.update(payload(false, [note(0), note(1), note(2)]),
          { completeResponse: true, requestStartedAt: 290, observedAt: 300, sourceVersion: 2 }).getById('id:1');
        result.push({ note: pending.note, display: pending.displayNote, status: pending.reactionStatus,
          requiresReaction: pending.requiresReaction, confirmed: confirmed.note });
        owner.clear(); if (actions.exportContextLedger() !== null || actions.hasPending('1')) throw Error('Native epoch cleanup failed');
      }
      return result;
    }).toString())} + ')()')`);
    assert.deepEqual(nativeEpoch, [
      { note: 'unknown', display: 'unknown', status: 'pending', requiresReaction: false, confirmed: 'present' },
      { note: 'absent', display: 'absent', status: 'absent', requiresReaction: false, confirmed: 'present' },
      { note: 'unknown', display: 'unknown', status: 'unverified', requiresReaction: false, confirmed: 'present' }
    ], 'A newer Note relative to Ack must not bypass the next native operation');
    const coldEpoch = await evaluate(client, `__noteGcFrame.contentWindow.eval('(' + ${JSON.stringify((function () {
      const data = BosunSilenceHiderAlertsData.createAlertsData({ oldNoNoteMinutes: 0 });
      const key = 'synthetic.cold-epoch{}', note = t => ({ Type: 'Note', Time: '2026-01-01T00:00:0' + t + 'Z' });
      const row = list => ({ AlertKey: key, State: { Id: 1, Actions: list } });
      const baseline = data.getNoteActionHistory(row([note(0)]), { completeResponse: true });
      const results = [];
      for (const section of ['Acknowledged', 'NeedAck']) {
        const actions = BosunHelperNoteActionState.createNoteActionState({ origin: 'https://bosun.example.test', now: () => 300,
          getIdentity: data.getNoteActionIdentity, readHistory: data.getNoteActionHistory, normalizeChildren: x => x || [] });
        if (!actions.mergeContextLedger(JSON.stringify({ version: 2, origin: 'https://bosun.example.test', requestStartedAt: 90,
          observedAt: 100, conflicted: false, truncated: false, contexts: [['1', key, 'present', baseline,
            section === 'Acknowledged' ? { section } : { section, history: baseline }]] }))) throw Error('Cold epoch import failed');
        const owner = BosunHelperAlertNoteState.createAlertNoteState({ actionState: actions, getIdentity: data.getNoteActionIdentity,
          readHistory: data.getNoteActionHistory, readEvidence: data.getEntityNoteEvidence, normalizeChildren: x => x || [],
          getChildStableKey: x => 'id:' + x.State.Id, getGroupStableKey: x => 'id:' + x.State.Id,
          getSeverity: () => 'warning', getGroupSeverity: () => 'warning', now: () => 300 });
        const read = (list, start) => owner.update({ Groups: { NeedAck: [{ Children: [row(list)] }], Acknowledged: [] } },
          { completeResponse: true, requestStartedAt: start, observedAt: 150 }).getById('id:1');
        const unordered = read([note(0)], 95).note;
        const old = read([note(0)], 140), repeated = read([note(0)], 140);
        const updated = read([note(0), note(1)], 140);
        owner.clear();
        if (!actions.mergeContextLedger(JSON.stringify({ version: 2, origin: 'https://bosun.example.test', requestStartedAt: 90,
          observedAt: 100, conflicted: false, truncated: false, contexts: [['1', key, 'present', baseline,
            { section: 'NeedAck', history: null }]] }))) throw Error('Missing uncertain context fixture');
        const uncertain = read([note(0)], 140), unchanged = read([note(0)], 140);
        owner.captureActionContext(); const saved = JSON.stringify(actions.exportContextLedger());
        owner.clear(); if (!actions.mergeContextLedger(saved)) throw Error('Uncertain context restore failed');
        const restored = read([note(0)], 140), recovered = read([note(0), note(1)], 140);
        results.push({ section, unordered, old: old.note, repeated: repeated.note, requires: old.requiresReaction,
          historical: old.historicalNote, updated: updated.note, uncertain: uncertain.note, unchanged: unchanged.note,
          restored: restored.note, recovery: recovered.note, schema: JSON.parse(saved).version });
        owner.clear(); if (actions.exportContextLedger() !== null) throw Error('Cold epoch cleanup failed');
      }
      return results;
    }).toString())} + ')()')`);
    assert.deepEqual(coldEpoch, ['Acknowledged', 'NeedAck'].map(section => ({ section, unordered: 'unknown',
      old: 'absent', repeated: 'absent', requires: true, historical: 'present', updated: 'present',
      uncertain: 'unknown', unchanged: 'unknown', restored: 'unknown', recovery: 'present', schema: 3 })),
    'A fresh Note owner must consume trusted reaction history before confirming an old Note');
    await client.send('HeapProfiler.enable');
    const collect = async () => { await client.send('HeapProfiler.collectGarbage'); await client.send('HeapProfiler.collectGarbage'); };
    const alive = () => evaluate(client, '__noteGcFrame.contentWindow.__noteGc.refs.map(row => ({ payload: Boolean(row.payload.deref()), child: Boolean(row.child.deref()) }))');
    await collect();
    assert.deepEqual(await alive(), [false, true, false, false, true].map(value => ({ payload: value, child: value })), 'Only pinned/current raw generations may remain');
    await evaluate(client, '__noteGcFrame.contentWindow.__noteGc.pinned = null; void 0'); await collect();
    assert.deepEqual(await alive(), [false, false, false, false, true].map(value => ({ payload: value, child: value })));
    await evaluate(client, '__noteGcFrame.contentWindow.__noteGc.owner.clear()'); await collect();
    assert.deepEqual(await alive(), Array(5).fill({ payload: false, child: false }), 'Old views must not retain raw payloads after cleanup');
    await evaluate(client, `__noteGcFrame.contentWindow.eval('(' + ${JSON.stringify((function () {
      const data = BosunSilenceHiderAlertsData.createAlertsData({ oldNoNoteMinutes: 0 });
      const owner = BosunHelperAlertNoteState.createAlertNoteState({ readEvidence: data.getEntityNoteEvidence,
        getIdentity: data.getNoteActionIdentity, readHistory: data.getNoteActionHistory, normalizeChildren: value => value || [],
        getChildStableKey: row => 'id:' + row.State.Id, getGroupStableKey: row => 'id:' + row.State.Id,
        getSeverity: () => 'warning', getGroupSeverity: () => 'warning' });
      function capture() {
        const row = { AlertKey: 'synthetic.route-gc{}', State: { Id: 1, AlertKey: 'synthetic.route-gc{}', CurrentStatus: 'Warning',
          Actions: [{ Type: 'Note', Time: '2026-01-01T00:00:00Z', User: 'synthetic', Message: 'synthetic private text' }] } };
        owner.update({ Groups: { NeedAck: [], Acknowledged: [{ Children: [row] }] } }, { completeResponse: true });
        const body = { Groups: { NeedAck: [{ Children: [row] }], Acknowledged: [] } };
        const view = owner.update(body, { completeResponse: true });
        if (!view.getById('id:1').requiresReaction) throw Error('Missing route GC epoch');
        globalThis.__routeGc = { owner, refs: [new WeakRef(body), new WeakRef(row), new WeakRef(row.State.Actions), new WeakRef(row.State.Actions[0])],
          view: new WeakRef(view), record: new WeakRef(view.getById('id:1')), pin: row.State.Actions[0] };
        owner.clear({ preserveActionContext: true });
      }
      capture();
    }).toString())} + ')()')`);
    const routeAlive = () => evaluate(client, '__noteGcFrame.contentWindow.__routeGc.refs.map(ref=>Boolean(ref.deref()))');
    await collect(); assert.deepEqual(await routeAlive(), [false, false, false, true], 'Route checkpoint retained an API payload or raw Note history');
    assert.equal(await evaluate(client, 'Boolean(__noteGcFrame.contentWindow.__routeGc.view.deref())'), true);
    await evaluate(client, '__noteGcFrame.contentWindow.__routeGc.pin=null;void 0'); await collect();
    assert.deepEqual(await routeAlive(), [false, false, false, false]);
    await evaluate(client, `(()=>{const owner=__noteGcFrame.contentWindow.__routeGc.owner;
      const row={AlertKey:'synthetic.route-gc{}',State:{Id:1,AlertKey:'synthetic.route-gc{}',CurrentStatus:'Warning',
        Actions:[{Type:'Note',Time:'2026-01-01T00:00:00Z'}]}};
      const view=owner.update({Groups:{NeedAck:[{Children:[row]}],Acknowledged:[]}},{completeResponse:true});
      if(!view.getById('id:1').requiresReaction)throw Error('Route GC update lost epoch');return true;})()`);
    await collect();
    assert.equal(await evaluate(client, 'Boolean(__noteGcFrame.contentWindow.__routeGc.view.deref())'), false,
      'A newer complete view retained the old checkpoint generation');
    await evaluate(client, '__noteGcFrame.contentWindow.__routeGc.owner.clear();void 0'); await collect();
    assert.equal(await evaluate(client, 'Boolean(__noteGcFrame.contentWindow.__routeGc.record.deref())'), false,
      'Final cleanup retained the scalar checkpoint record');
    await evaluate(client, `__noteGcFrame.contentWindow.eval('(' + ${JSON.stringify((async function () {
      const api = BosunSilenceHiderAlertsData.createAlertsData({ oldNoNoteMinutes: 0 }), refs = [];
      let sequence = 0;
      globalThis.fetch = async () => ({ ok: true, headers: { get: () => null }, json: async () => ({ synthetic: sequence++ }) });
      globalThis.__readTimingGc = { api, refs, pinned: null };
      async function one(index) {
        const body = await api.fetchAlertsDataViaFetch();
        if (!api.getReadTiming(body)) throw Error('Missing real read timing');
        refs.push(new WeakRef(body)); if (index === 1) __readTimingGc.pinned = body;
      }
      for (let index = 0; index < 4; index++) await one(index);
    }).toString())} + ')()')`);
    const timingAlive = () => evaluate(client, '__noteGcFrame.contentWindow.__readTimingGc.refs.map(ref => Boolean(ref.deref()))');
    await collect(); assert.deepEqual(await timingAlive(), [false, true, false, false]);
    await evaluate(client, '__noteGcFrame.contentWindow.__readTimingGc.pinned = null; void 0');
    await collect(); assert.deepEqual(await timingAlive(), [false, false, false, false], 'Read timing owner must not retain completed response payloads');
    await evaluate(client, `__noteGcFrame.contentWindow.eval('(' + ${JSON.stringify((function () {
      const data = BosunSilenceHiderAlertsData.createAlertsData({ oldNoNoteMinutes: 0 });
      const actions = BosunHelperNoteActionState.createNoteActionState({ getIdentity: data.getNoteActionIdentity,
        readHistory: data.getNoteActionHistory, normalizeChildren: value => value || [], origin: 'https://bosun.example.test' });
      const owner = BosunHelperAlertNoteState.createAlertNoteState({ actionState: actions,
        readEvidence: data.getEntityNoteEvidence, normalizeChildren: value => value || [],
        getChildStableKey: row => 'id:' + row.State.Id, getGroupStableKey: row => 'id:' + row.State.Id,
        getSeverity: () => 'warning', getGroupSeverity: () => 'warning' });
      const refs = [];
      function capture() {
        const row = { AlertKey: 'synthetic.action.gc{}', State: { Id: 1, Actions: [{ Type: 'Note',
          Time: '2026-01-01T00:00:00.123456789Z', Message: 'synthetic private text' }] } };
        const body = { Groups: { NeedAck: [{ Children: [row] }], Acknowledged: [] } };
        const now = Date.now();
        const view = owner.update(body, { observedAt: now - 10, requestStartedAt: now - 20, completeResponse: true, sourceVersion: 1 });
        if (owner.captureActionContext() !== 1) throw Error('Missing action GC context');
        const raw = JSON.stringify(actions.exportContextLedger()), parsedRefs = [];
        const imported = BosunHelperNoteActionState.createNoteActionState({ origin: 'https://bosun.example.test' });
        const originalParse = JSON.parse; let parsedPin;
        JSON.parse = function (text) {
          const value = originalParse(text);
          if (text === raw) {
            parsedRefs.push(new WeakRef(value), new WeakRef(value.contexts), new WeakRef(value.contexts[0]), new WeakRef(value.contexts[0][3]));
            parsedPin = value.contexts[0][3];
          }
          return value;
        };
        try { if (!imported.mergeContextLedger(raw)) throw Error('Missing trusted context import'); }
        finally { JSON.parse = originalParse; }
        actions.accept({ type: 'note', source: 'synthetic', sequence: 1, keys: [row.AlertKey], ids: [row.State.Id], startedAt: now - 5, completedAt: now - 1 });
        refs.push(new WeakRef(body), new WeakRef(row), new WeakRef(row.State.Actions), new WeakRef(row.State.Actions[0]));
        globalThis.__actionGc = { owner, actions, refs, view, pinned: row.State.Actions[0], imported, parsedRefs, parsedPin };
        owner.clear({ preserveActionContext: true });
      }
      capture();
    }).toString())} + ')()')`);
    const actionAlive = () => evaluate(client, '__noteGcFrame.contentWindow.__actionGc.refs.map(ref => Boolean(ref.deref()))');
    await collect(); assert.deepEqual(await actionAlive(), [false, false, false, true], 'Only the explicit positive GC control may retain raw action data');
    await evaluate(client, '__noteGcFrame.contentWindow.__actionGc.pinned = null; void 0'); await collect();
    assert.deepEqual(await actionAlive(), [false, false, false, false], 'Pending action context retained raw body/history/message objects');
    assert.equal(await evaluate(client, '__noteGcFrame.contentWindow.__actionGc.actions.hasPending("1")'), true);
    const parsedAlive = () => evaluate(client, '__noteGcFrame.contentWindow.__actionGc.parsedRefs.map(ref => Boolean(ref.deref()))');
    await collect(); assert.deepEqual(await parsedAlive(), [false, false, false, true], 'Imported context must retain copied scalar proof only');
    await evaluate(client, '__noteGcFrame.contentWindow.__actionGc.parsedPin = null; void 0'); await collect();
    assert.deepEqual(await parsedAlive(), [false, false, false, false], 'Context watermark retained the decoded packet rows');
    assert.equal(await evaluate(client, '__noteGcFrame.contentWindow.__actionGc.imported.hasPending("1")'), false);
    assert.equal(await evaluate(client, '(()=>{const owner=__noteGcFrame.contentWindow.__actionGc.imported;owner.clear();return owner.exportContextLedger()===null})()'), true);
    await evaluate(client, `__noteGcFrame.contentWindow.eval('(' + ${JSON.stringify((function () {
      const proof = { known: true, total: 1, active: 1, timesKnown: true, maxAll: [0, 0, 1], maxActive: [0, 0, 1] };
      const stamp = Date.now();
      const raw = JSON.stringify({ version: 2, origin: 'https://bosun.example.test', observedAt: stamp - 10, requestStartedAt: stamp - 20,
        conflicted: false, truncated: false, contexts: [['1', 'synthetic.reaction.gc{}', 'present', proof, { section: 'NeedAck', history: proof }]] });
      const owner = BosunHelperNoteActionState.createNoteActionState({ origin: 'https://bosun.example.test', now: Date.now });
      const refs = [], parse = JSON.parse; let pin;
      JSON.parse = function (text) {
        const value = parse(text);
        if (text === raw) {
          const reaction = value.contexts[0][4]; pin = reaction.history.maxAll;
          refs.push(new WeakRef(value), new WeakRef(reaction), new WeakRef(reaction.history), new WeakRef(pin));
        }
        return value;
      };
      try { if (!owner.mergeContextLedger(raw)) throw Error('Reaction context import failed'); }
      finally { JSON.parse = parse; }
      globalThis.__reactionGc = { owner, refs, pin };
    }).toString())} + ')()')`);
    const reactionAlive = () => evaluate(client, '__noteGcFrame.contentWindow.__reactionGc.refs.map(ref=>Boolean(ref.deref()))');
    await collect(); assert.deepEqual(await reactionAlive(), [false, false, false, true], 'Reaction codec retained its decoded packet');
    assert.equal(await evaluate(client, '__noteGcFrame.contentWindow.__reactionGc.owner.getReactionContext({id:"1",key:"synthetic.reaction.gc{}"}).history.active'), 1);
    await evaluate(client, '__noteGcFrame.contentWindow.__reactionGc.pin=null;void 0'); await collect();
    assert.deepEqual(await reactionAlive(), [false, false, false, false], 'Reaction proof retained a mutable decoded tuple');
    await evaluate(client, `__noteGcFrame.contentWindow.eval('(' + ${JSON.stringify((async function () {
      const refs = []; let value = { version: 2, entries: [] };
      const store = BosunHelperNoteLedger.createCausalStore({
        read: async () => { const snapshot = structuredClone(value); refs.push(new WeakRef(snapshot)); return snapshot; },
        write: async (_key, next) => { value = next; }, createState: options => BosunHelperNoteActionState.createNoteActionState(options)
      });
      globalThis.__causalGc = { store, refs, pin: structuredClone(value) };
      refs.push(new WeakRef(globalThis.__causalGc.pin));
      if (!(await store.request('https://bosun.example.test', undefined, 'context')).ok) throw Error('Causal GC read failed');
    }).toString())} + ')()')`);
    const storageAlive = () => evaluate(client, '__noteGcFrame.contentWindow.__causalGc.refs.map(ref => Boolean(ref.deref()))');
    await collect(); assert.deepEqual(await storageAlive(), [true, false], 'Idle causal queue retained its storage read snapshot');
    await evaluate(client, '__noteGcFrame.contentWindow.__causalGc.pin = null; void 0'); await collect();
    assert.deepEqual(await storageAlive(), [false, false], 'Causal storage GC positive control did not release');
  } finally { await evaluate(client, '__noteGcFrame.remove(); delete globalThis.__noteGcFrame'); }
  console.log('Shared Note state Chromium passed (48 rows/unknown, same view, one scan, follower read-only, mutation/reorder and cleanup).');
};
