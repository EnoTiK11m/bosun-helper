'use strict';
const assert = require('node:assert/strict');
const { evaluate } = require('./harness/cdp-client');

module.exports = async function runNoteCache({ client, readTestScript, contentSource }) {
  const sources = ['src/settings/settings.js', 'src/bosun/alerts-data.js', 'src/bosun/needack-severity.js',
    'src/bosun/new-alert-tracker.js', 'src/shared/refresh-coordinator.js'].map(readTestScript);
  const result = await evaluate(client, `(${async function (sources, content) {
    const key = 'bosunAlertMarkerCacheV1', previous = sessionStorage.getItem(key);
    let clock = 1000000, requests = 0, writes = 0;
    const frames = [];
    const payload = noted => ({ Groups: { NeedAck: [{ Subject: 'synthetic cache group', Children:
      [1, 2].map(id => ({ Subject: 'same synthetic name', AlertKey: 'synthetic.cache{host=node-' + id + '}',
        State: { Id: id, CurrentStatus: 'warning', Actions: noted === id ? [{ Type: 'Note' }] : [] } }))
    }], Acknowledged: [] } });
    const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
    async function create(start, ledgerRead = false) {
      const frame = document.createElement('iframe'); frame.src = '/';
      await new Promise(resolve => { frame.onload = resolve; document.body.appendChild(frame); }); frames.push(frame);
      const win = frame.contentWindow, timers = new Map(); let next = 0;
      const ledgerCallbacks = [];
      win.Date.now = () => clock;
      win.setTimeout = (fn, delay) => { timers.set(++next, { fn, delay }); return next; };
      win.clearTimeout = id => timers.delete(id);
      win.fetch = () => { requests++; return new Promise(() => {}); };
      for (const source of sources) win.eval(source);
      let coordinatorOptions;
      const createCoordinator = win.BosunHelperRefreshCoordinator.createRefreshCoordinator;
      win.BosunHelperRefreshCoordinator.createRefreshCoordinator = options => {
        coordinatorOptions = options;
        return createCoordinator(options);
      };
      const seed = Object.fromEntries(win.BosunHelperSettings.SCHEMA.filter(item => item.path.startsWith('features.'))
        .map(item => [item.storageKey, item.path === 'features.visualNewAlertNotifications']));
      win.chrome = { runtime: { lastError: null, ...(ledgerRead ? {
        sendMessage(message, callback) { ledgerCallbacks.push({ message, callback }); }
      } : {}) }, storage: { local: {
        get(keys, callback) { callback(Object.fromEntries(keys.map(name => [name, seed[name]]))); },
        set(values, callback) { if (Object.keys(values).some(name => name.startsWith('bosunNewAlertsAwaitingNoteV1:'))) writes++; callback?.(); }
      }, onChanged: { addListener() {}, removeListener() {} } } };
      win.BosunHelperLocalConfig = { bosunHosts: [start ? win.location.host : 'not-current.invalid'] };
      win.document.body.innerHTML = '<nav class="navbar navbar-default navbar-static-top"></nav>' +
        '<section ts-ack-group="schedule.Groups.NeedAck"><div class="panel-group"><div class="panel" ng-repeat="group in groups">' +
        '<div class="panel-heading"><h4 class="panel-title"><span ng-bind="group.Subject">synthetic cache group</span></h4></div>' +
        '<div class="panel-body">' + [1, 2].map(id => '<div class="panel" ng-repeat="child in group.Children">' +
          '<div class="panel-heading" ng-click="toggle()"><h4 class="panel-title"><span ng-show="state.Id">#' + id +
          '</span><span ng-bind="child.Subject || child.AlertKey">same synthetic name</span></h4></div></div>').join('') +
        '</div></div></div></section>';
      win.eval(content); await settle();
      const hooks = win.__BosunHelperBrowserTest;
      const facts = () => ({ notice: win.document.querySelector('#bosun-new-alerts-notice')?.textContent || '',
        dataStatus: win.document.querySelector('#bosun-new-alerts-notice-data-status')?.textContent || '',
        note: win.document.querySelectorAll('.bosun-has-note-icon').length,
        warning: win.document.querySelectorAll('.bosun-old-no-note-icon:not(.bosun-parent-marker)').length,
        provisional: win.document.querySelectorAll('[data-note-freshness="unverified"]').length,
        labelsUnverified: [...win.document.querySelectorAll('.bosun-old-no-note-icon')].every(icon => icon.title.includes('не проверено')),
        ready: hooks.startupState().ready });
      return { win, hooks, timers, facts, ledgerCallbacks,
        failRefresh: () => coordinatorOptions.reportDiagnostics('refresh-coordinator-fetch-failed', 'synthetic') };
    }
    try {
      sessionStorage.removeItem(key);
      const first = await create(false); first.hooks.applyAlertsPayload(payload(2), { source: 'follower' });
      const timer = [...first.timers].find(([, value]) => value.delay === 5000);
      first.timers.delete(timer[0]); timer[1].fn();
      const saved = sessionStorage.getItem(key), blob = JSON.parse(saved);
      const restored = await create(true), before = restored.facts();
      const maps = restored.hooks.markerCacheMaps();
      const positiveCleared = ![...maps.childHasNoteById.values(), ...maps.childHasUserCommentById.values()].some(Boolean);
      restored.win.history.pushState({}, '', '/action?type=note'); restored.hooks.handleRouteChange();
      restored.win.history.pushState({}, '', '/'); restored.hooks.handleRouteChange(); await settle();
      const routeRestored = restored.facts();
      restored.hooks.applyAlertsPayload(payload(1), { source: 'follower' });
      const fresh = restored.facts(), lateRestoreRejected = restored.hooks.restoreMarkerCache().restored === false;
      const allNoted = payload(1);
      for (const row of allNoted.Groups.NeedAck[0].Children) row.State.Actions = [{ Type: 'Note', User: 'synthetic', Message: 'checked' }];
      restored.hooks.applyAlertsPayload(allNoted, { source: 'follower' });
      const beforeFailure = restored.facts();
      // Вызывается тот же callback, которым координатор сообщает только актуальную ошибку операции.
      restored.failRefresh(); const afterFailure = restored.facts();
      clock++; restored.hooks.applyAlertsPayload(payload(1), { source: 'follower', fetchedAt: clock });
      const recoveredFailure = restored.facts();
      sessionStorage.removeItem(key);
      const late = await create(true, true);
      late.hooks.applyAlertsPayload(payload(1), { source: 'follower' }); const beforeLate = late.facts();
      late.ledgerCallbacks[0].callback({ ok: true, raw: saved }); await settle();
      const lateResponseIgnored = JSON.stringify(beforeLate) === JSON.stringify(late.facts());
      const suspended = await create(true, true);
      suspended.win.dispatchEvent(new suspended.win.PageTransitionEvent('pagehide', { persisted: true }));
      suspended.win.dispatchEvent(new suspended.win.PageTransitionEvent('pageshow', { persisted: true }));
      const beforeOld = suspended.facts();
      suspended.ledgerCallbacks[0].callback({ ok: true, raw: saved }); await settle();
      const oldGenerationIgnored = JSON.stringify(beforeOld) === JSON.stringify(suspended.facts());
      suspended.ledgerCallbacks[1].callback({ ok: true, raw: saved }); await settle();
      const resumedLedger = suspended.facts();
      sessionStorage.setItem(key, saved);
      const expiring = await create(true); clock += 600001;
      expiring.failRefresh();
      expiring.hooks.runDomRefreshPass({ preserveExistingOnNone: true });
      const expired = expiring.facts();
      first.hooks.scheduleMarkerCache();
      const lateTimer = [...first.timers].find(([, value]) => value.delay >= 5000);
      first.timers.delete(lateTimer[0]); lateTimer[1].fn();
      const staleWritten = JSON.parse(sessionStorage.getItem(key));
      // Свежая дата записи blob не продлевает возраст исходного серверного наблюдения.
      sessionStorage.setItem(key, JSON.stringify({ ...staleWritten, savedAt: clock }));
      const expiredAtStartup = await create(true);
      return { before, routeRestored, fresh, expired, expiredAtStartup: expiredAtStartup.facts(), positiveCleared, lateRestoreRejected,
        lateResponseIgnored, oldGenerationIgnored, resumedLedger,
        beforeFailure, afterFailure, recoveredFailure,
        identity: Object.entries(maps).every(([name, map]) => restored.hooks.markerCacheMaps()[name] === map),
        observedAt: blob.noteState.observedAt, lateObservedAt: staleWritten.noteState?.observedAt ?? null,
        entries: blob.noteState.entries.length, writes, requests };
    } finally {
      for (const frame of frames) { frame.contentWindow.dispatchEvent(new frame.contentWindow.PageTransitionEvent('pagehide', { persisted: false })); frame.remove(); }
      if (previous === null) sessionStorage.removeItem(key); else sessionStorage.setItem(key, previous);
    }
  }.toString()})(${JSON.stringify(sources)}, ${JSON.stringify(contentSource)})`);
  assert.equal(result.observedAt, 1000000); assert.equal(result.entries, 2);
  assert.equal(result.lateObservedAt, 1000000, 'A delayed writer must not downgrade expired Note metadata to legacy freshness');
  assert.equal(result.before.warning, 2); assert.equal(result.before.note, 0);
  assert.equal(result.before.provisional, 3); assert.equal(result.before.labelsUnverified, true);
  assert.equal(result.before.notice, 'Новые алерты: Warn: 1'); assert.ok(result.before.dataStatus.includes('состояние не проверено'));
  assert.deepEqual(result.routeRestored, result.before, 'Route cleanup must release the empty rebuild view before cache restore');
  assert.equal(result.fresh.warning, 1); assert.equal(result.fresh.note, 1); assert.equal(result.fresh.provisional, 1, 'Свежие дети подтверждены, родитель без точной идентичности остаётся неопределённым');
  assert.equal(result.fresh.notice, 'Новые алерты: Warn: 1');
  for (const row of [result.expired, result.expiredAtStartup]) {
    assert.equal(row.note, 0); assert.equal(row.warning, 2); assert.equal(row.ready, false);
    assert.equal(row.labelsUnverified, true);
    assert.ok(row.dataStatus.includes('не проверено'));
  }
  assert.equal(result.positiveCleared, true); assert.equal(result.lateRestoreRejected, true); assert.equal(result.identity, true);
  assert.equal(result.beforeFailure.notice, '');
  assert.ok(result.expired.dataStatus.includes('ошибка'), 'Cache expiry must not clear an outstanding read error');
  assert.equal(result.afterFailure.notice, '');
  assert.ok(result.afterFailure.dataStatus.includes('ошибка'), 'Failed refresh must not leave a hidden all-processed notice');
  assert.ok(result.afterFailure.provisional > 0, 'Previous Note facts must be visibly unverified after a read error');
  assert.equal(result.afterFailure.note, result.beforeFailure.note, 'Read error must preserve confirmed grey Note icons');
  assert.equal(result.afterFailure.warning, 0, 'Read error must not invent alerts without Note');
  assert.equal(result.recoveredFailure.notice, 'Новые алерты: Warn: 1');
  assert.equal(result.lateResponseIgnored, true); assert.equal(result.oldGenerationIgnored, true);
  assert.equal(result.resumedLedger.warning, 2); assert.ok(result.resumedLedger.dataStatus.includes('состояние не проверено'));
  assert.equal(result.writes, 0, 'Restored presentation must not publish tracker data');
  console.log('Session Note cache Chromium passed (new document, provisional markers/banner, receipt TTL, fresh override, stale restore and cleanup).');
};
