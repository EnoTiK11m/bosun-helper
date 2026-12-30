'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const selectNativeAction = require('./harness/native-action-selection');
const { CdpClient } = require('./harness/cdp-client');
const { CONFIG, buildSyntheticExtension } = require('./harness/synthetic-extension');
const { safetyTrace, checkTrace } = require('../alert-notes-test');
const { cacheMaps } = require('../snapshot-state-test');
const runNoteLedgerLifecycle = require('./note-ledger-lifecycle');
const runNoteReactionRoute = require('./note-reaction-route');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function bosunModel() {
  const group = { Subject: 'synthetic group', Children: [{ State: { Id: 123 }, AlertKey: 'synthetic.alert{site=example}' }] };
  globalThis.__fixtureBosunGroup = group;
  globalThis.angular = { element(node) { return { scope: () => ({ group }),
    isolateScope: () => ({ groups: node.getAttribute('ts-ack-group') === 'schedule.Groups.NeedAck' ? [group] : [] }) }; } };
}
function grafanaModel() {
  let text = 'up', version = 1;
  globalThis.__fixtureRunClicks = 0;
  const model = { getValue: () => text, getVersionId: () => version, setValue(next) {
    text = next; version++; document.querySelector('#editor textarea').value = next;
  } };
  document.querySelector('#editor textarea').value = text;
  const editor = { getModel: () => model, getDomNode: () => document.getElementById('editor') };
  globalThis.monaco = { editor: { getEditors: () => [editor], getModels: () => [model] } };
  globalThis.__fixtureQuery = () => text;
  document.getElementById('run').addEventListener('click', () => { __fixtureRunClicks++; });
}
const BOSUN_HTML = '<!doctype html><script>window.__fixtureForgery=false;' +
  'window.addEventListener("bosun-helper-group-identity-result-v1",e=>{if(e.detail==="synthetic-untrusted")window.__fixtureForgery=true},true);' +
  'window.dispatchEvent(new CustomEvent("bosun-helper-group-identity-result-v1",{detail:"synthetic-untrusted"}));</script>' +
  '<nav class="navbar navbar-default navbar-static-top"><div class="container-fluid"></div></nav>' +
  '<section ts-ack-group="schedule.Groups.NeedAck"><div class="panel-group"><div class="panel" id="fixture-group">' +
  '<div class="panel-heading"><h4 class="panel-title"><span ng-bind="group.Subject">synthetic group</span>' +
  '<span class="pull-right ng-binding">1 alert</span></h4></div></div></div></section>' +
  '<section ts-ack-group="schedule.Groups.Acknowledged"><div class="panel-group"></div></section>' +
  '<script>(' + bosunModel.toString() + ')();</script>';
const GRAFANA_HTML = '<!doctype html><div class="query-row"><button>Code</button>' +
  '<div id="editor" class="monaco-editor" style="display:block;width:320px;height:48px">' +
  '<textarea class="inputarea monaco-mouse-cursor-text" role="textbox" style="width:300px;height:32px"></textarea></div>' +
  '<button id="run">Run queries</button></div><script>(' + grafanaModel.toString() + ')();</script>';

async function waitFor(test, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { const result = await test(); if (result) return result; await delay(40); }
  throw Error('Synthetic MV3 timeout: ' + label);
}
async function value(client, expression, contextId) {
  let response;
  try { response = await client.send('Runtime.evaluate', { expression, contextId, awaitPromise: true, returnByValue: true }); }
  catch (error) { throw Error(`Synthetic MV3 evaluation context ${contextId}: ${expression.slice(0, 100)}`, { cause: error }); }
  assert.ok(!response.exceptionDetails, 'Synthetic MV3 evaluation failed');
  return response.result?.value;
}

module.exports = async function runSyntheticMv3({ browserVersion, root }) {
  const browser = new CdpClient(browserVersion.webSocketDebuggerUrl);
  const debugOrigin = 'http://' + new URL(browserVersion.webSocketDebuggerUrl).host;
  const fixtures = [], pages = new Set(), installed = new Set();
  async function createPage(url, intercept = true, fixtureOptions = {}) {
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
    const target = await waitFor(async () => (await (await fetch(debugOrigin + '/json/list')).json()).find(item => item.id === targetId), 'target');
    const page = { targetId, client: new CdpClient(target.webSocketDebuggerUrl), contexts: new Map(), errors: [], tasks: new Set(), closed: false,
      alertsRequests: 0, alertsReceivedAt: null, pausedActions: new Map() };
    pages.add(page);
    const { client } = page;
    client.events.set('Runtime.executionContextCreated', [event => page.contexts.set(event.context.id, event.context)]);
    client.events.set('Runtime.executionContextDestroyed', [event => page.contexts.delete(event.executionContextId)]);
    client.events.set('Runtime.executionContextsCleared', [() => page.contexts.clear()]);
    client.events.set('Runtime.exceptionThrown', [() => page.errors.push('page exception')]);
    await client.send('Runtime.enable'); await client.send('Page.enable');
    if (intercept) {
      client.events.set('Fetch.requestPaused', [event => {
        const operation = (async () => {
          const address = new URL(event.request.url);
          assert.ok([CONFIG.bosunHosts[0], CONFIG.grafanaHost].includes(address.hostname));
          if (fixtureOptions.deferStartup && address.pathname === '/synthetic-init-delay.js') {
            page.startupScriptPaused = true;
            await waitFor(() => fixtureOptions.releaseStartup || page.closed, 'released deferred startup', 30000);
            if (page.closed) return;
            await client.send('Fetch.fulfillRequest', { requestId: event.requestId, responseCode: 200,
              responseHeaders: [{ name: 'Content-Type', value: 'application/javascript' }], body: Buffer.from('void 0;').toString('base64') });
            return;
          }
          if (event.request.method === 'POST' && fixtureOptions.nativeActions === true) {
            assert.equal(address.pathname, '/api/action');
            page.nativePosts = (page.nativePosts || 0) + 1;
            const action = Object.entries(event.request.headers).find(([key]) => key.toLowerCase() === 'x-synthetic-action')?.[1];
            if (fixtureOptions.manualActions && action !== undefined) {
              assert.ok(['1', '2'].includes(action) && !page.pausedActions.has(action));
              page.pausedActions.set(action, event.requestId);
              return;
            }
            const requestedDelay = Number(Object.entries(event.request.headers).find(([key]) => key.toLowerCase() === 'x-synthetic-delay')?.[1] || 60);
            assert.ok([60, 220].includes(requestedDelay)); await delay(requestedDelay);
            await client.send('Fetch.fulfillRequest', { requestId: event.requestId, responseCode: 200,
              responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from('{}').toString('base64') });
            return;
          }
          assert.equal(event.request.method, 'GET', 'Fixture must not perform server-side actions');
          const api = address.pathname.startsWith('/api/');
          const alerts = address.pathname === '/api/alerts';
          if (alerts) {
            page.alertsRequests++;
            if (page.failAlerts) {
              page.failedAlerts = (page.failedAlerts || 0) + 1;
              await client.send('Fetch.fulfillRequest', { requestId: event.requestId, responseCode: 503,
                responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from('{}').toString('base64') });
              return;
            }
            if (fixtureOptions.delayMs && page.alertsRequests === 1) await delay(fixtureOptions.delayMs);
            if (fixtureOptions.holdFirstAlert && page.alertsRequests === 1) {
              await waitFor(() => !fixtureOptions.holdFirstAlert || page.closed, 'released initial API response');
              if (page.closed) return;
            }
            if (fixtureOptions.holdUpdates && page.alertsRequests > 1) {
              await waitFor(async () => !fixtureOptions.holdUpdates || page.closed, 'released synthetic API update');
              if (page.closed) return;
            }
            page.alertsReceivedAt = Date.now();
          }
          const body = api ? JSON.stringify(alerts && fixtureOptions.payload || { Groups: { NeedAck: [], Acknowledged: [] } })
            : address.hostname === CONFIG.grafanaHost ? GRAFANA_HTML : BOSUN_HTML + (fixtureOptions.nativeActions === true ?
              '<script>document.getElementById("fixture-group").insertAdjacentHTML("beforeend",' +
              JSON.stringify('<div class="panel-body"><div class="panel" ng-repeat="child in group.Children" id="native-child"><div class="panel-heading"><h4 class="panel-title"><span ng-show="state.Id">#123</span><span ng-bind="child.Subject || child.AlertKey">synthetic child</span></h4></div></div></div>') + ');</script>' : '');
          await client.send('Fetch.fulfillRequest', { requestId: event.requestId, responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: api ? 'application/json' : 'text/html; charset=utf-8' }],
            body: Buffer.from(body + (!api && fixtureOptions.deferStartup ? '<script defer src="/synthetic-init-delay.js"></script>' : '')).toString('base64') });
        })();
        page.tasks.add(operation);
        operation.catch(() => { if (!page.closed) page.errors.push('interception failure'); }).finally(() => page.tasks.delete(operation));
      }]);
      await client.send('Fetch.enable', { patterns: ['bosun', 'grafana'].map(host => ({ urlPattern: `https://${host}.example.test/*` })) });
    }
    const loaded = fixtureOptions.deferStartup ? null : client.once('Page.loadEventFired');
    await client.send('Page.navigate', { url });
    if (fixtureOptions.deferStartup) await waitFor(() => page.startupScriptPaused, 'deferred resource requested');
    else await loaded;
    return page;
  }
  async function closePage(page) {
    if (page.closed) return;
    page.closed = true; page.client.events.clear();
    await Promise.allSettled([...page.tasks]);
    await browser.send('Target.closeTarget', { targetId: page.targetId });
    await waitFor(async () => !(await browser.send('Target.getTargets')).targetInfos.some(target => target.targetId === page.targetId), 'closed target disposal');
    page.client.close(); pages.delete(page);
  }
  async function isolated(page, id) {
    return waitFor(async () => {
      for (const context of page.contexts.values()) {
        const found = await value(page.client, `globalThis.chrome?.runtime?.id === ${JSON.stringify(id)}`, context.id);
        if (found) { assert.equal(context.auxData.isDefault, false); return context.id; }
      }
      return null;
    }, 'native isolated context');
  }
  const load = async fixture => {
    const result = await browser.send('Extensions.loadUnpacked', { path: fixture.directory });
    assert.match(result.id, /^[a-p]{32}$/); installed.add(result.id); return result.id;
  };
  try {
    const fixture = buildSyntheticExtension(root); fixtures.push(fixture);
    const id = await load(fixture);
    const storage = await createPage(`chrome-extension://${id}/mv3-host.html`, false);
    await waitFor(() => value(storage.client, 'Boolean(globalThis.chrome?.storage?.local)'), 'native storage host');
    const settings = {};
    vm.runInNewContext(fs.readFileSync(path.join(root, 'src/settings/settings.js'), 'utf8'), settings);
    const api = settings.BosunHelperSettings;
    const seed = { bosunSettingsSchemaVersion: api.SCHEMA_VERSION };
    for (const item of api.SCHEMA) seed[item.storageKey] = item.path.startsWith('features.') ? false
      : item.path === 'priorityRules.exactAlertNames' ? [] : item.defaultValue;
    await value(storage.client, `chrome.storage.local.set(${JSON.stringify(seed)}).then(()=>true)`);
    const a = await createPage(`https://${CONFIG.bosunHosts[0]}/`);
    const contextA = await isolated(a, id);
    await waitFor(() => value(a.client, 'Boolean(globalThis.BosunHelperDomObservers && __bosunMv3Probe.listeners())', contextA), 'Bosun startup');
    assert.equal(await value(a.client, 'typeof globalThis.BosunHelperSettings'), 'undefined', 'MAIN must not see isolated providers');
    assert.equal(await value(a.client, 'window.__fixtureForgery'), false, 'Early MAIN guard must precede page handlers');
    const identity = await value(a.client, 'BosunHelperGroupIdentity.read(document.getElementById("fixture-group"))', contextA);
    assert.deepEqual(identity, { section: 'NeedAck', children: [{ id: '123', key: 'synthetic.alert{site=example}' }] });
    const noteSafety = await value(a.client, `(${safetyTrace.toString()})(
      BosunHelperNewAlertTracker.createNewAlertTracker,
      BosunSilenceHiderNeedAckSeverity.createNeedAckSeverity({
        normalizeNeedAckChildren: value => value == null ? [] : Array.isArray(value) ? value : [value]
      }), BosunHelperToolbar.createToolbar)`, contextA);
    checkTrace(noteSafety);
    const docA = await value(a.client, '__bosunMv3Probe.id', contextA);
    async function signal() {
      const nonce = crypto.randomUUID();
      await value(storage.client, `chrome.storage.local.set({__mv3_probe_request:${JSON.stringify(nonce)}}).then(()=>true)`);
      await delay(150);
      return value(storage.client, `chrome.storage.local.get(null).then(data=>Object.keys(data).filter(key=>key.startsWith(${JSON.stringify('__mv3_probe_reply:' + nonce + ':')})))`);
    }
    assert.ok((await signal()).some(key => key.includes(':' + docA + ':')), 'Live native callback positive control');
    const request = 'native-mv3-query';
    await value(storage.client, `chrome.storage.local.set({${JSON.stringify('bosunGrafanaPendingQueryV2:' + request)}:{query:'sum(up)',run:false,createdAt:Date.now()}}).then(()=>true)`);
    const grafana = await createPage(CONFIG.grafanaPanelUrl + '&bosunHelperRequest=' + request);
    await isolated(grafana, id);
    await waitFor(() => value(grafana.client, 'globalThis.__fixtureQuery?.() === "sum(up)"'), 'native Grafana MAIN bridge');
    assert.equal(await value(grafana.client, '__fixtureRunClicks'), 0, 'Insert-only handoff must never run queries');
    assert.equal(await value(grafana.client, 'window.__bosunHelperGrafanaBridgeInstalledV2'), true);
    await waitFor(() => value(grafana.client, '!new URL(location.href).searchParams.has("bosunHelperRequest")'), 'consume-once URL cleanup');
    const pending = await value(storage.client, `chrome.storage.local.get(${JSON.stringify('bosunGrafanaPendingQueryV2:' + request)}).then(data=>Object.keys(data).length)`);
    assert.equal(pending, 0);
    await closePage(a);
    assert.ok(!(await browser.send('Target.getTargets')).targetInfos.some(target => target.targetId === a.targetId));
    const b = await createPage(`https://${CONFIG.bosunHosts[0]}/?generation=second`);
    const contextB = await isolated(b, id);
    await waitFor(() => value(b.client, '__bosunMv3Probe.listeners() > 0', contextB), 'replacement native listeners');
    const docB = await value(b.client, '__bosunMv3Probe.id', contextB); assert.notEqual(docA, docB);
    const replies = await signal();
    assert.ok(replies.some(key => key.includes(':' + docB + ':')), 'Replacement callback positive control');
    assert.ok(replies.every(key => !key.includes(':' + docA + ':')), 'Closed target must not receive native storage callbacks');
    for (const page of [b, grafana]) assert.deepEqual(page.errors, []);
    assert.deepEqual(a.errors, []);
    await closePage(b); await closePage(grafana); await closePage(storage);
    await browser.send('Extensions.uninstall', { id }); installed.delete(id);
    const slowFixture = buildSyntheticExtension(root); fixtures.push(slowFixture);
    const slowId = await load(slowFixture);
    const slowStorage = await createPage(`chrome-extension://${slowId}/mv3-host.html`, false);
    const leaseKey = 'bosunAlertsCoordinatorV1:lease:https://' + CONFIG.bosunHosts[0];
    const lease = { version: 1, tabId: 'synthetic-foreign-owner', term: 'synthetic-foreign-term', expiresAt: Date.now() + 60000 };
    const visualKey = api.SCHEMA.find(item => item.path === 'features.visualNewAlertNotifications').storageKey;
    await value(slowStorage.client, `chrome.storage.local.set(${JSON.stringify({ ...seed, [visualKey]: true, [leaseKey]: lease })}).then(()=>true)`);
    const slowPayload = { Groups: { NeedAck: [{ Subject: 'synthetic group', Children: [{
      AlertKey: 'synthetic.alert{site=example}', Subject: 'synthetic child', Ago: new Date(Date.now() - 60000).toISOString(),
      State: { Id: 123, AlertKey: 'synthetic.alert{site=example}', CurrentStatus: 'warning', Actions: [] }
    }] }], Acknowledged: [] } };
    const slowOptions = { delayMs: 4050, payload: slowPayload };
    const slow = await createPage(`https://${CONFIG.bosunHosts[0]}/?slow-prime=1`, true, slowOptions);
    await isolated(slow, slowId);
    await waitFor(async () => slow.alertsReceivedAt !== null && await value(slow.client, 'Boolean(document.querySelector(".bosun-parent-marker.fa-question[data-note-freshness=unverified]"))'),
      'uncertain group marker before foreign lease expires');
    assert.equal(slow.alertsRequests, 1, 'Native MV3 slow prime must not trigger duplicate fetch');
    assert.equal(await value(slow.client, 'document.querySelector("#bosun-new-alerts-notice")?.textContent'), 'Новые алерты: Warn: 1',
      'Native MV3 banner must use the same fresh prime as the group marker');
    assert.ok(Date.now() - slow.alertsReceivedAt < 2000, 'Marker must follow receipt, not a later poll');
    assert.deepEqual(await value(slowStorage.client, `chrome.storage.local.get(${JSON.stringify(leaseKey)}).then(data=>data[${JSON.stringify(leaseKey)}])`), lease,
      'Prime presentation must not change a foreign lease');
    assert.deepEqual(slow.errors, []);
    const trackerKey = 'bosunNewAlertsAwaitingNoteV1:https://' + CONFIG.bosunHosts[0];
    assert.equal(await value(slowStorage.client, `chrome.storage.local.get(${JSON.stringify(trackerKey)}).then(data=>Object.keys(data).length)`), 0,
      'Read-only prime presentation must not publish tracker state');
    const cachedAt = Date.now();
    const cachedMaps = Object.fromEntries(cacheMaps.map(name => [name, []]));
    cachedMaps.groupCountBySubject = [['synthetic group', 1]];
    cachedMaps.groupHasOldNoNoteBySubject = [['synthetic group', true]];
    cachedMaps.groupHasAnyNoteBySubject = [['synthetic group', true]];
    const cachedNote = { version: 2, savedAt: cachedAt, maps: cachedMaps,
      noteState: { version: 1, observedAt: cachedAt, truncated: false, entries: [['id:123', 'absent', 'warning']] } };
    await value(slow.client, `sessionStorage.setItem('bosunAlertMarkerCacheV1', ${JSON.stringify(JSON.stringify(cachedNote))})`);
    slow.alertsRequests = 0; slow.alertsReceivedAt = 0;
    slowOptions.delayMs = 0; slowOptions.holdFirstAlert = true;
    const reloaded = slow.client.once('Page.loadEventFired'); await slow.client.send('Page.reload'); await reloaded;
    await isolated(slow, slowId);
    await waitFor(() => value(slow.client, 'Boolean(document.querySelector(".bosun-old-no-note-icon[data-note-freshness=unverified]"))'),
      'native F5 restored warning before the delayed response');
    assert.equal(slow.alertsReceivedAt, 0, 'Restored display must precede the fresh HTTP response');
    assert.equal(await value(slow.client, 'document.querySelector("#bosun-new-alerts-notice")?.textContent'), 'Новые алерты: Warn: 1');
    assert.ok((await value(slow.client, 'document.querySelector("#bosun-new-alerts-notice-data-status")?.textContent')).includes('состояние не проверено'));
    assert.equal(await value(slow.client, 'document.querySelectorAll(".bosun-has-note-icon").length'), 0);
    slowOptions.holdFirstAlert = false;
    await waitFor(() => value(slow.client, 'document.querySelector("#bosun-new-alerts-notice")?.textContent === "Новые алерты: Warn: 1" && document.querySelector("#bosun-new-alerts-notice-data-status")?.hidden === true && !document.querySelector(".bosun-parent-marker.fa-exclamation-triangle")'),
      'native F5 replaces the provisional banner without inventing a confirmed group match');
    assert.equal(slow.alertsRequests, 1, 'F5 cache restoration must not add polling');
    assert.deepEqual(slow.errors, []); await closePage(slow);
    const timing = await createPage(`https://${CONFIG.bosunHosts[0]}/action?type=note`, true, { payload: slowPayload, delayMs: 50 });
    const timingContext = await isolated(timing, slowId);
    const readWindows = await value(timing.client, `(async () => {
      const api = BosunSilenceHiderAlertsData.createAlertsData({ oldNoNoteMinutes: 0 }), results = [];
      for (const method of ['fetchAlertsDataViaFetch', 'fetchAlertsDataViaXHR']) {
        const before = Date.now(), body = await api[method](), receipt = api.getReadTiming(body), after = Date.now();
        results.push({ before, after, ...receipt, frozen: Object.isFrozen(receipt) });
      }
      return results;
    })()`, timingContext);
    for (const window of readWindows) {
      assert.ok(window.before <= window.requestStartedAt && window.requestStartedAt <= window.receivedAt && window.receivedAt <= window.after);
      assert.equal(window.frozen, true);
    }
    assert.equal(timing.alertsRequests, 2, 'Only the two explicit transport checks may read the API on an action page');
    assert.deepEqual(timing.errors, []); await closePage(timing);
    const actionlessPayload = JSON.parse(JSON.stringify(slowPayload));
    delete actionlessPayload.Groups.NeedAck[0].Children[0].State.Actions;
    actionlessPayload.Groups.NeedAck[0].Children[0].State.CurrentStatus = 'Normal';
    const actionless = await createPage(`https://${CONFIG.bosunHosts[0]}/?actionless-note=1`, true, { payload: actionlessPayload });
    await isolated(actionless, slowId);
    await waitFor(() => value(actionless.client, 'document.querySelector("#bosun-new-alerts-notice")?.textContent === "Новые алерты: OK: 1" && document.querySelector("#bosun-new-alerts-notice-data-status")?.hidden === true'),
      'A complete native API response without Actions must keep a recovered alert awaiting reaction');
    assert.ok(actionless.alertsReceivedAt !== null);
    assert.equal(await value(actionless.client, 'Boolean(document.querySelector(".bosun-parent-marker.fa-exclamation-triangle"))'), false);
    assert.equal(actionless.alertsRequests, 1, 'Missing Actions must not add requests');
    assert.deepEqual(actionless.errors, []); await closePage(actionless);
    const unknownPayload = JSON.parse(JSON.stringify(slowPayload)); unknownPayload.Groups.NeedAck[0].Children[0].State.Actions = {};
    const unknown = await createPage(`https://${CONFIG.bosunHosts[0]}/?unknown-note=1`, true, { payload: unknownPayload });
    await isolated(unknown, slowId);
    await waitFor(() => value(unknown.client, 'document.querySelector("#bosun-new-alerts-notice-data-status")?.textContent.includes("данные неполные")'),
      'Native unknown Note must not display all processed');
    assert.equal(await value(unknown.client, 'Boolean(document.querySelector(".bosun-has-note-icon"))'), false);
    assert.equal(await value(unknown.client, 'Boolean(document.querySelector(".bosun-old-no-note-icon"))'), true);
    assert.deepEqual(unknown.errors, []);
    await closePage(unknown);
    const empty = await createPage(`https://${CONFIG.bosunHosts[0]}/?empty-note=1`, true, { payload: { Groups: { NeedAck: [], Acknowledged: [] } } });
    await isolated(empty, slowId);
    await waitFor(() => value(empty.client, 'document.querySelector("#bosun-new-alerts-notice")?.hidden === true && document.querySelector("#bosun-new-alerts-notice-data-status")?.hidden === true'),
      'Explicit empty NeedAck must not report incomplete data');
    assert.ok(empty.alertsReceivedAt !== null); assert.deepEqual(empty.errors, []); await closePage(empty);
    await closePage(slowStorage);
    await browser.send('Extensions.uninstall', { id: slowId }); installed.delete(slowId);
    const ledgerFixture = buildSyntheticExtension(root); fixtures.push(ledgerFixture);
    const ledgerPayload = JSON.parse(JSON.stringify(slowPayload));
    delete ledgerPayload.Groups.NeedAck[0].Children[0].State.Actions;
    const ledgerId = await load(ledgerFixture);
    const ledgerStorage = await createPage(`chrome-extension://${ledgerId}/mv3-host.html`, false);
    const versions = new Map(), workerErrors = [];
    ledgerStorage.client.events.set('ServiceWorker.workerVersionUpdated', [event => {
      for (const version of event.versions) versions.set(version.versionId, version);
    }]);
    ledgerStorage.client.events.set('ServiceWorker.workerErrorReported', [event => workerErrors.push({
      message: String(event.errorMessage?.errorMessage || 'worker-error').slice(0, 300),
      ledger: String(event.errorMessage?.sourceURL || '').startsWith(`chrome-extension://${ledgerId}/`),
      line: event.errorMessage?.lineNumber, column: event.errorMessage?.columnNumber
    })]);
    await ledgerStorage.client.send('ServiceWorker.enable');
    await value(ledgerStorage.client, `chrome.storage.local.set(${JSON.stringify({ ...seed, [visualKey]: true })}).then(()=>true)`);
    const ledgerProducer = await createPage(`https://${CONFIG.bosunHosts[0]}/?ledger-producer=1`, true, { payload: ledgerPayload });
    await isolated(ledgerProducer, ledgerId);
    const ledgerKey = 'bosunAlertNoteLedgerV1';
    await waitFor(() => value(ledgerStorage.client, `chrome.storage.local.get(${JSON.stringify(ledgerKey)}).then(v=>Boolean(v[${JSON.stringify(ledgerKey)}]?.entries?.length))`),
      'native owner must publish the bounded Note ledger');
    const persisted = await value(ledgerStorage.client, `chrome.storage.local.get(${JSON.stringify(ledgerKey)}).then(v=>v[${JSON.stringify(ledgerKey)}].entries[0])`);
    assert.deepEqual(JSON.parse(persisted.raw).noteState.entries, [['id:123', 'absent', 'warning']]);
    await closePage(ledgerProducer);
    const worker = await waitFor(async () => [...versions.values()].find(v => v.scriptURL?.includes(ledgerId) && v.runningStatus === 'running'), 'running ledger worker');
    await ledgerStorage.client.send('ServiceWorker.stopWorker', { versionId: worker.versionId });
    await waitFor(async () => versions.get(worker.versionId)?.runningStatus === 'stopped', 'stopped ledger worker');
    const ledgerReaderOptions = { holdFirstAlert: true, payload: ledgerPayload };
    const ledgerReader = await createPage(`https://${CONFIG.bosunHosts[0]}/?ledger-reader=1`, true, ledgerReaderOptions);
    const ledgerContext = await isolated(ledgerReader, ledgerId);
    await waitFor(() => value(ledgerReader.client, 'Boolean(document.querySelector(".bosun-old-no-note-icon[data-note-freshness=unverified]")) && document.querySelector("#bosun-new-alerts-notice")?.textContent.includes("Warn: 1")'),
      'cold tab must restore the ledger after worker restart');
    assert.equal(ledgerReader.alertsReceivedAt, null, 'Ledger restore must precede the first HTTP receipt');
    assert.ok((await value(ledgerReader.client, 'document.querySelector("#bosun-new-alerts-notice")?.textContent')).includes('Warn: 1'));
    ledgerReaderOptions.holdFirstAlert = false;
    const older = JSON.parse(persisted.raw); older.noteState.observedAt -= 1;
    const rejectedOld = await value(ledgerReader.client, `chrome.runtime.sendMessage(${JSON.stringify({ protocol: 'bosun-note-ledger-v1', operation: 'write', raw: JSON.stringify(older) })})`, ledgerContext);
    assert.equal(rejectedOld.changed, false, 'Restarted worker must reject a late older writer');
    const rejectedOrigin = await value(ledgerStorage.client, 'chrome.runtime.sendMessage({protocol:"bosun-note-ledger-v1",operation:"read"})');
    assert.equal(rejectedOrigin.ok, false, 'An extension page must not impersonate a Bosun sender');
    await waitFor(async () => ledgerReader.alertsReceivedAt !== null && await value(ledgerReader.client,
      'document.querySelector("#bosun-new-alerts-notice")?.textContent === "Новые алерты: Warn: 1" && document.querySelector("#bosun-new-alerts-notice-data-status")?.hidden === true'), 'fresh ledger reader before navigation');
    const nativeDocument = await value(ledgerReader.client, '__bosunMv3Probe.id', ledgerContext);
    const nativeListeners = await value(ledgerReader.client, '__bosunMv3Probe.listeners()', ledgerContext);
    const history = await ledgerReader.client.send('Page.getNavigationHistory');
    const entry = history.entries[history.currentIndex];
    for (let cycle = 0; cycle < 2; cycle++) {
      const awayLoaded = ledgerReader.client.once('Page.loadEventFired');
      await ledgerReader.client.send('Page.navigate', { url: `https://${CONFIG.bosunHosts[0]}/away-ledger` }); await awayLoaded;
      await ledgerReader.client.send('Page.navigateToHistoryEntry', { entryId: entry.id });
      await waitFor(() => value(ledgerReader.client, 'location.pathname === "/" && document.readyState === "complete"'), 'ledger Back restore');
      const restoredContext = await isolated(ledgerReader, ledgerId);
      assert.equal(await value(ledgerReader.client, '__bosunMv3Probe.id', restoredContext), nativeDocument,
        'Ledger messaging must retain the actual document through BFCache');
      await waitFor(async () => await value(ledgerReader.client, '__bosunMv3Probe.listeners()', restoredContext) === nativeListeners,
        'ledger listener resources after resume');
    }
    const ledgerPeer = await createPage(`https://${CONFIG.bosunHosts[0]}/?ledger-peer=1`, true, { payload: ledgerPayload });
    await isolated(ledgerPeer, ledgerId);
    await waitFor(() => value(ledgerPeer.client, 'document.querySelector("#bosun-new-alerts-notice")?.textContent === "Новые алерты: Warn: 1" && document.querySelector("#bosun-new-alerts-notice-data-status")?.hidden === true'), 'peer snapshot before failure');
    ledgerReader.failAlerts = true; ledgerPeer.failAlerts = true;
    await ledgerReader.client.send('Page.bringToFront');
    // После BFCache допускаем штатные lease 12s, poll 4s и retries; частоту запросов не меняем.
    try {
      await waitFor(() => value(ledgerReader.client, 'document.querySelector("#bosun-new-alerts-notice-data-status")?.textContent.includes("ошибка обновления")'),
        'a real failed poll must invalidate Note freshness without new polling', 20000);
      await waitFor(() => value(ledgerPeer.client, 'document.querySelector("#bosun-new-alerts-notice-data-status")?.textContent.includes("ошибка обновления")'),
        'native BroadcastChannel must invalidate follower freshness', 20000);
    } catch (error) {
      throw Error(error.message + JSON.stringify({ requests: ledgerReader.alertsRequests, failed: ledgerReader.failedAlerts || 0,
        state: await value(ledgerReader.client, '({visibility:document.visibilityState,notice:document.querySelector("#bosun-new-alerts-notice")?.textContent})') }));
    }
    assert.ok(await value(ledgerReader.client, 'Boolean(document.querySelector(".bosun-old-no-note-icon[data-note-freshness=unverified]"))'));
    assert.ok((ledgerReader.failedAlerts || 0) + (ledgerPeer.failedAlerts || 0) >= 3, 'Freshness must follow the real failed retry sequence');
    assert.ok(!ledgerReader.failedAlerts || !ledgerPeer.failedAlerts, 'The follower must learn the failure without its own failed polling');
    for (const tab of [ledgerReader, ledgerPeer]) {
      assert.equal(await value(tab.client, 'document.querySelector("#bosun-new-alerts-notice")?.textContent'), 'Новые алерты: Warn: 1');
    }
    ledgerReader.failAlerts = false; ledgerPeer.failAlerts = false;
    const recoveryStarted = Date.now();
    try {
      await waitFor(() => value(ledgerReader.client, 'document.querySelector("#bosun-new-alerts-notice")?.textContent === "Новые алерты: Warn: 1" && document.querySelector("#bosun-new-alerts-notice-data-status")?.hidden === true'),
        'a new successful receipt must restore observed status', 20000);
    } catch (error) {
      const diagnostics = await Promise.all([ledgerReader, ledgerPeer].map(async tab => ({ requests: tab.alertsRequests,
        failed: tab.failedAlerts || 0, receivedAt: tab.alertsReceivedAt, elapsed: Date.now() - recoveryStarted,
        state: await value(tab.client, '({visibility:document.visibilityState,status:document.querySelector("#bosun-new-alerts-notice-data-status")?.textContent,hidden:document.querySelector("#bosun-new-alerts-notice-data-status")?.hidden})') })));
      throw Error(error.message + JSON.stringify(diagnostics));
    }
    assert.ok(Math.max(ledgerReader.alertsReceivedAt || 0, ledgerPeer.alertsReceivedAt || 0) >= recoveryStarted,
      'Recovery must follow an actual successful HTTP response after the failure');
    assert.equal(await value(ledgerReader.client, 'Boolean(document.querySelector(".bosun-old-no-note-icon:not(.bosun-parent-marker)[data-note-freshness=unverified]"))'), false);
    await ledgerPeer.client.send('Page.bringToFront');
    await waitFor(() => value(ledgerPeer.client, 'document.querySelector("#bosun-new-alerts-notice")?.textContent === "Новые алерты: Warn: 1" && document.querySelector("#bosun-new-alerts-notice-data-status")?.hidden === true'), 'peer recovery when visible');
    assert.deepEqual(ledgerPeer.errors, []); await closePage(ledgerPeer);
    // Следующий сценарий моделирует другой серверный snapshot того же origin.
    // Предыдущий координатор не должен транслировать ему ответ из независимой fixture.
    assert.deepEqual(ledgerReader.errors, []); await closePage(ledgerReader);
    assert.ok(ledgerReader.closed && ledgerPeer.closed && ledgerProducer.closed);
    await value(ledgerStorage.client, `chrome.storage.local.remove(${JSON.stringify(leaseKey)}).then(()=>true)`);
    const markerRows = Array.from({ length: 48 }, (_, i) => ({ Subject: 'same synthetic name',
      AlertKey: 'synthetic.native{node=n' + i + '}', State: { Id: i + 1, CurrentStatus: 'warning', Actions: i === 47 ? [] : [{ Type: 'Note' }] } }));
    const markerOptions = { delayMs: 1000, payload: { Groups: { NeedAck: [{ Subject: 'synthetic group', Children: markerRows }], Acknowledged: [] } } };
    const markers = await createPage(`https://${CONFIG.bosunHosts[0]}/?markers=1`, true, markerOptions);
    await value(markers.client, `__fixtureBosunGroup.Children = ${JSON.stringify(markerRows)};true`);
    await markers.client.send('Page.bringToFront');
    await waitFor(async () => markers.alertsReceivedAt !== null && await value(markers.client, 'Boolean(document.querySelector(".bosun-old-no-note-icon.bosun-parent-marker:not([data-note-freshness])"))'), '48-child native collapsed warning');
    markerRows[47].State.Actions = [{ Type: 'Note' }];
    await waitFor(() => value(markers.client, 'Boolean(document.querySelector(".bosun-has-note-icon.bosun-parent-marker"))'), '48-child native all-Note group', 20000);
    delete markerRows[47].State.Actions;
    await waitFor(() => value(markers.client, 'Boolean(document.querySelector(".bosun-parent-marker.fa-question[data-note-freshness=unverified]")) && document.querySelector("#bosun-new-alerts-notice-data-status")?.textContent.includes("данные неполные")'), '48-child native partial history must be uncertain', 20000);
    markerRows[47].State.Actions = [{ Type: 'Note' }];
    await waitFor(() => value(markers.client, 'Boolean(document.querySelector(".bosun-has-note-icon.bosun-parent-marker:not([data-note-freshness])"))'), '48-child recovered Note before failed read', 20000);
    markers.failAlerts = true;
    await waitFor(() => value(markers.client, 'Boolean(document.querySelector(".bosun-parent-marker.fa-question[data-note-freshness=unverified]")) && document.querySelector("#bosun-new-alerts-notice-data-status")?.textContent.includes("ошибка обновления")'), 'native failed read must mark the group uncertain', 20000);
    assert.equal(await value(markers.client, 'Boolean(document.querySelector(".bosun-parent-marker.fa-exclamation-triangle"))'), false);
    markerRows[47].State.Actions = []; markers.failAlerts = false;
    await waitFor(() => value(markers.client, 'Boolean(document.querySelector(".bosun-old-no-note-icon.bosun-parent-marker:not([data-note-freshness])"))'), '48-child successful negative response must restore warning', 20000);
    assert.equal(await value(markers.client, 'document.querySelectorAll(".bosun-unknown-note-icon").length'), 0);
    assert.deepEqual(markers.errors, []); await closePage(markers);
    await value(ledgerStorage.client, `chrome.storage.local.remove(${JSON.stringify([leaseKey, 'bosunNoteActionsV1'])}).then(()=>true)`);
    const actionRow = { AlertKey: 'synthetic.alert{site=example}',
      State: { Id: 123, AlertKey: 'synthetic.alert{site=example}', CurrentStatus: 'Warning', Actions: [] } };
    const actionPayload = { Groups: { NeedAck: [{ Subject: 'synthetic group', Children: [actionRow] }], Acknowledged: [] } };
    const actionOptions = { nativeActions: true, payload: actionPayload };
    const actor = await createPage(`https://${CONFIG.bosunHosts[0]}/?action-actor=1`, true, actionOptions);
    const peer = await createPage(`https://${CONFIG.bosunHosts[0]}/?action-peer=1`, true, actionOptions);
    await isolated(actor, ledgerId); await isolated(peer, ledgerId);
    for (const tab of [actor, peer]) await waitFor(() => value(tab.client, 'Boolean(document.querySelector("#native-child .bosun-old-no-note-icon:not([data-note-freshness])"))'),
      'native action baseline before SPA route');
    await selectNativeAction(actor.client);
    await waitFor(() => value(actor.client, 'JSON.parse(sessionStorage.getItem("bosunNoteActionStateV1")||"null")?.contexts?.length>0'), 'production context capture on action route');
    // Pending проверяется до разрешённого немедленного отрицательного ответа следующего API-read.
    actionOptions.holdUpdates = true;
    await value(actor.client, `(() => {const button=document.createElement('button');button.id='native-send';button.textContent='Send synthetic Note';
      button.style.cssText='position:fixed;left:10px;top:10px;width:160px;height:40px;z-index:2147483647';
      button.onclick=()=>{const request=new XMLHttpRequest();request.open('POST','/api/action',true);request.setRequestHeader('Content-Type','application/json');
        request.send(JSON.stringify({Type:'Note',Keys:['synthetic.alert{site=example}'],Message:'synthetic note'}));};document.body.appendChild(button);return true;})()`);
    await actor.client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 25, y: 25, button: 'left', clickCount: 1 });
    await actor.client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 25, y: 25, button: 'left', clickCount: 1 });
    await waitFor(() => value(peer.client, 'Boolean(document.querySelector("#native-child .bosun-has-note-icon[data-note-reaction=pending]"))'),
      'a production native POST must reach the other tab through the worker');
    actionOptions.holdUpdates = false;
    assert.equal(actor.nativePosts, 1, 'Native action was resent');
    const actionStatus = async () => value(ledgerStorage.client,
      'chrome.storage.local.get("bosunNoteActionsV1").then(v=>v.bosunNoteActionsV1?.entries?.[0]?.raw&&JSON.parse(v.bosunNoteActionsV1.entries[0].raw).actions[0][8])');
    await closePage(actor);
    await peer.client.send('Page.bringToFront');
    try {
      await waitFor(async () => await actionStatus() === 'absent', 'normal API read must reject a missing persisted Note', 20000);
    } catch (error) {
      const state = await value(ledgerStorage.client,
        'chrome.storage.local.get("bosunNoteActionsV1").then(v=>v.bosunNoteActionsV1)');
      throw Error(error.message + JSON.stringify({ state, requests: peer.alertsRequests,
        session: await value(peer.client, 'JSON.parse(sessionStorage.getItem("bosunNoteActionStateV1")||"null")') }));
    }
    assert.ok(await value(peer.client, 'Boolean(document.querySelector("#native-child .bosun-old-no-note-icon"))'));
    actionRow.State.Actions = [{ Type: 'Note', Time: '2026-01-01T00:00:00Z', User: 'synthetic-user', Message: 'synthetic note' }];
    await waitFor(async () => await actionStatus() === 'confirmed' && await value(peer.client,
      'Boolean(document.querySelector("#native-child .bosun-has-note-icon:not([data-note-reaction=pending])"))'),
      'normal API read must confirm a new Note and persist the new watermark', 20000);
    assert.deepEqual(actor.errors, []); assert.deepEqual(peer.errors, []); await closePage(peer);
    const actionWorker = await waitFor(async () => [...versions.values()].find(v => v.scriptURL?.includes(ledgerId) && v.runningStatus === 'running'), 'action worker before restart');
    await ledgerStorage.client.send('ServiceWorker.stopWorker', { versionId: actionWorker.versionId });
    await waitFor(async () => versions.get(actionWorker.versionId)?.runningStatus === 'stopped', 'stopped action worker');
    const coldOptions = { ...actionOptions, holdFirstAlert: true, manualActions: true };
    const cold = await createPage(`https://${CONFIG.bosunHosts[0]}/?action-cold=1`, true, coldOptions);
    const coldContext = await isolated(cold, ledgerId);
    await waitFor(() => value(cold.client, 'Boolean(document.querySelector("#native-child .bosun-old-no-note-icon[data-note-freshness=unverified]"))'),
      'cold action ledger must not authenticate a cached Note before a real response');
    assert.equal(cold.alertsReceivedAt, null);
    coldOptions.holdFirstAlert = false;
    await waitFor(() => value(cold.client, 'Boolean(document.querySelector("#native-child .bosun-has-note-icon:not([data-note-reaction=pending])"))'),
      'a fresh response must use the trusted restored baseline without another poll', 10000);
    const coldDocument = await value(cold.client, '__bosunMv3Probe.id', coldContext), coldListeners = await value(cold.client, '__bosunMv3Probe.listeners()', coldContext);
    const coldHistory = await cold.client.send('Page.getNavigationHistory'), coldEntry = coldHistory.entries[coldHistory.currentIndex];
    const away = cold.client.once('Page.loadEventFired');
    await cold.client.send('Page.navigate', { url: `https://${CONFIG.bosunHosts[0]}/away-action-ledger` }); await away;
    await cold.client.send('Page.navigateToHistoryEntry', { entryId: coldEntry.id });
    await waitFor(() => value(cold.client, 'location.pathname==="/"'), 'action ledger BFCache location');
    const backContext = await isolated(cold, ledgerId);
    assert.equal(await value(cold.client, '__bosunMv3Probe.id', backContext), coldDocument);
    await waitFor(async () => await value(cold.client, '__bosunMv3Probe.listeners()', backContext) === coldListeners, 'action ledger listener cleanup/resume');
    await selectNativeAction(cold.client);
    await waitFor(() => value(cold.client, 'JSON.parse(sessionStorage.getItem("bosunNoteActionStateV1")||"null")?.contexts?.length>0'), 'post-BFCache native context');
    await value(cold.client, `(() => {
      globalThis.__pairReceipts = [];
      window.addEventListener('bosun-helper-note-action-result-v1', event => __pairReceipts.push(JSON.parse(event.detail)));
      return true;
    })()`, backContext);
    await value(cold.client, `(() => {globalThis.__nativeRequests=[];globalThis.__nativeCompleted=[];
      const button=document.createElement('button');button.id='native-two';button.textContent='Send concurrent synthetic Notes';
      button.style.cssText='position:fixed;left:10px;top:10px;width:180px;height:40px;z-index:2147483647';
      button.onclick=()=>{for(const index of [1,2]){const request=new XMLHttpRequest();request.open('POST','/api/action',true);
        __nativeRequests.push(request);request.onloadend=event=>{if(event.isTrusted)__nativeCompleted.push([index,request.status]);};
        request.setRequestHeader('X-Synthetic-Action',String(index));request.send(JSON.stringify({Type:'Note',Keys:['synthetic.alert{site=example}'],Message:'synthetic concurrent note'}));}};
      document.body.appendChild(button);return true;})()`);
    await cold.client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 25, y: 25, button: 'left', clickCount: 1 });
    await cold.client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 25, y: 25, button: 'left', clickCount: 1 });
    await waitFor(() => cold.pausedActions.size === 2, 'both concurrent POSTs before either response');
    const releaseAction = index => cold.client.send('Fetch.fulfillRequest', {
      requestId: cold.pausedActions.get(index), responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: 'e30='
    });
    const readFence = () => value(ledgerStorage.client, 'chrome.storage.local.get("bosunNoteActionsV1").then(v=>{const row=JSON.parse(v.bosunNoteActionsV1.entries[0].raw).actions[0];return {source:row[4],sequence:row[5],completed:row[7],floor:row[17],status:row[8]};})');
    await releaseAction('2');
    const beforeLateReply = await waitFor(async () => {
      const newest = await value(cold.client, '__pairReceipts[0]', backContext);
      if (!newest) return null;
      assert.equal(newest.sequence, 2);
      const fence = await readFence();
      return fence.source === newest.source && fence.sequence === 2 && fence.completed === newest.completedAt && fence;
    }, 'newest native receipt persisted before releasing the older request');
    assert.equal(beforeLateReply.status, 'pending');
    await releaseAction('1');
    await waitFor(() => value(cold.client, '__nativeCompleted.length===2'), 'both app-owned native XHR completions');
    assert.deepEqual(await value(cold.client, '__nativeCompleted'), [[2, 200], [1, 200]]);
    const receipts = await waitFor(async () => {
      const seen = await value(cold.client, '__pairReceipts', backContext);
      return seen.length === 2 && seen;
    }, 'both trusted Note receipts');
    const [newest, late] = receipts;
    assert.equal(late.source, newest.source);
    assert.equal(late.sequence, 1);
    assert.ok(late.completedAt >= newest.completedAt);
    assert.ok(late.completedAt > beforeLateReply.floor);
    try {
      const afterLateReply = await waitFor(async () => {
        const fence = await readFence();
        return fence.source === newest.source && fence.sequence === 2 && fence.completed === newest.completedAt &&
          fence.floor === late.completedAt && fence;
      }, 'late earlier native completion must raise the newest fence floor');
      assert.equal(afterLateReply.status, 'pending');
    } catch (error) {
      const state = await value(ledgerStorage.client, 'chrome.storage.local.get("bosunNoteActionsV1").then(v=>v.bosunNoteActionsV1)');
      const local = await value(cold.client, 'JSON.parse(sessionStorage.getItem("bosunNoteActionStateV1")||"null")');
      throw Error(error.message + JSON.stringify({ posts: cold.nativePosts, beforeLateReply, receipts, state, local }));
    }
    assert.equal(cold.nativePosts, 2, 'Concurrent native actions were resent');
    await value(cold.client, `history.pushState({},'', '/');document.body.appendChild(document.createElement('div'));true`);
    await cold.client.send('Page.bringToFront');
    await waitFor(async () => await actionStatus() === 'unverified' && await value(cold.client,
      'Boolean(document.querySelector("#native-child .bosun-old-no-note-icon"))'), 'old Note must not confirm overlapping native writes', 20000);
    assert.deepEqual(cold.errors, []); await closePage(cold);
    await value(ledgerStorage.client, `chrome.storage.local.remove(${JSON.stringify([leaseKey, 'bosunNoteActionsV1'])}).then(()=>true)`);
    const rootRow = { AlertKey: 'synthetic.alert{site=example}',
      State: { Id: 123, AlertKey: 'synthetic.alert{site=example}', CurrentStatus: 'Warning', Actions: [] } };
    const rootOptions = { nativeActions: true,
      payload: { Groups: { NeedAck: [{ Subject: 'synthetic group', Children: [rootRow] }], Acknowledged: [] } } };
    const rootOwner = await createPage(`https://${CONFIG.bosunHosts[0]}/?root-owner=1`, true, rootOptions);
    await isolated(rootOwner, ledgerId);
    await waitFor(() => value(rootOwner.client, 'Boolean(document.querySelector("#native-child .bosun-old-no-note-icon:not([data-note-freshness])"))'),
      'authoritative root baseline');
    try {
      await waitFor(() => value(ledgerStorage.client,
        'chrome.storage.local.get("bosunNoteActionsV1").then(v=>v.bosunNoteActionsV1?.entries?.some(e=>e.history?.some(raw=>JSON.parse(raw).contexts.some(row=>row[0]==="123"))))'),
        'authoritative root must publish pre-action context');
    } catch (error) {
      throw Error(error.message + JSON.stringify({ requests: rootOwner.alertsRequests,
        state: await value(ledgerStorage.client, `chrome.storage.local.get(${JSON.stringify([leaseKey, 'bosunNoteActionsV1'])})`),
        session: await value(rootOwner.client, 'JSON.parse(sessionStorage.getItem("bosunNoteActionStateV1")||"null")') }));
    }
    rootOptions.holdUpdates = true;
    const rootActor = await createPage(`https://${CONFIG.bosunHosts[0]}/action?type=Note&root-cold=1`, true, rootOptions);
    await isolated(rootActor, ledgerId);
    assert.equal(rootActor.alertsRequests || 0, 0, 'Cold action page fetched alerts');
    assert.equal(await value(rootActor.client, 'JSON.parse(sessionStorage.getItem("bosunNoteActionStateV1")||"null")?.contexts?.length||0'), 0,
      'Cold action page unexpectedly inherited dashboard context');
    const rootWorkerTarget = await waitFor(async () => (await (await fetch(debugOrigin + '/json/list')).json()).find(target =>
      target.type === 'service_worker' && target.url.includes(ledgerId)), 'cold root worker target');
    const rootWorkerClient = new CdpClient(rootWorkerTarget.webSocketDebuggerUrl); await rootWorkerClient.send('Runtime.enable');
    // Задерживаем только fixture storage: native источник закрывается до записи и IPC-ответа.
    await value(rootWorkerClient, `globalThis.__rootOriginalSet=chrome.storage.local.set;
      globalThis.__rootCounters={contexts:0,receipts:0};
      globalThis.__rootMessageCounter=message=>{
        if(message.protocol==='bosun-note-context-v1'&&message.operation==='write')__rootCounters.contexts++;
        if(message.protocol==='bosun-note-actions-v1'&&message.operation==='receipt')__rootCounters.receipts++;
      };chrome.runtime.onMessage.addListener(__rootMessageCounter);
      chrome.storage.local.set=function(data,callback){if(data.bosunNoteActionsV1?.entries?.some(entry=>entry.raw&&
        JSON.parse(entry.raw).actions?.some(row=>row[0]==='123'&&row[8]==='pending'))){
        globalThis.__rootHeldWrite=()=>globalThis.__rootOriginalSet.call(chrome.storage.local,data,callback);
      }else globalThis.__rootOriginalSet.call(chrome.storage.local,data,callback);};true`);
    await value(rootActor.client, `(() => {const button=document.createElement('button');button.textContent='Synthetic native Note';
      button.style.cssText='position:fixed;left:10px;top:10px;width:180px;height:40px;z-index:2147483647';
      button.onclick=()=>{const request=new XMLHttpRequest();request.open('POST','/api/action',true);
        request.send(JSON.stringify({Type:'Note',Keys:['synthetic.alert{site=example}'],Message:'synthetic note'}));};
      document.body.appendChild(button);return true;})()`);
    await selectNativeAction(rootActor.client);
    await rootActor.client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 25, y: 25, button: 'left', clickCount: 1 });
    await rootActor.client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 25, y: 25, button: 'left', clickCount: 1 });
    await waitFor(() => value(rootWorkerClient, 'Boolean(globalThis.__rootHeldWrite)'), 'cold root receipt before storage commit');
    assert.equal(rootActor.nativePosts, 1, 'Cold native action was resent');
    await closePage(rootActor);
    await value(rootWorkerClient, 'chrome.storage.local.set=globalThis.__rootOriginalSet;globalThis.__rootHeldWrite();globalThis.__rootHeldWrite=null;true');
    await waitFor(() => value(rootOwner.client, 'Boolean(document.querySelector("#native-child .bosun-has-note-icon[data-note-reaction=pending]"))'),
      'cold native receipt must survive source closure before storage commit');
    rootOptions.holdUpdates = false;
    await rootOwner.client.send('Page.bringToFront');
    await waitFor(async () => await actionStatus() === 'absent' && await value(rootOwner.client,
      'Boolean(document.querySelector("#native-child .bosun-old-no-note-icon:not([data-note-freshness])"))'),
      'cold native receipt must await a real negative API read', 20000);
    await delay(300);
    const rootCounters = await value(rootWorkerClient, '({...__rootCounters})');
    assert.equal(rootCounters.receipts, 1, 'Root receipt was resent');
    assert.ok(rootCounters.contexts <= rootOwner.alertsRequests + 2, 'Context echo created an unbounded publication loop');
    assert.equal(rootActor.alertsRequests || 0, 0, 'Native receipt introduced action-page polling');
    rootOptions.holdUpdates = true;
    for (const closeEarly of [false, true]) {
      const earlyOptions = { nativeActions: true, deferStartup: true };
      const earlyPage = await createPage(`https://${CONFIG.bosunHosts[0]}/action?type=Note&early-close=${closeEarly}`, true, earlyOptions);
      await isolated(earlyPage, ledgerId);
      await value(earlyPage.client, `globalThis.__earlyDomReady=false;globalThis.__earlyDone=false;
        document.addEventListener('DOMContentLoaded',()=>__earlyDomReady=true);
        const button=document.createElement('button');button.textContent='Synthetic early Note';
        button.style.cssText='position:fixed;left:10px;top:10px;width:180px;height:40px;z-index:2147483647';
        button.onclick=()=>{const request=new XMLHttpRequest();request.open('POST','/api/action');
          request.onloadend=event=>{__earlyDone=event.isTrusted&&request.status===200;};
          request.send(JSON.stringify({Type:'Note',Keys:['synthetic.alert{site=example}'],Message:'synthetic early note'}));};
        document.body.appendChild(button);true`);
      const earlyStamp = Date.now();
      await selectNativeAction(earlyPage.client);
      await earlyPage.client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 25, y: 25, button: 'left', clickCount: 1 });
      await earlyPage.client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 25, y: 25, button: 'left', clickCount: 1 });
      await waitFor(() => value(earlyPage.client, '__earlyDone'), 'early trusted native XHR');
      await waitFor(() => value(ledgerStorage.client,
        `chrome.storage.local.get('bosunNoteActionsV1').then(v=>JSON.parse(v.bosunNoteActionsV1.entries[0].raw).actions[0][6]>=${earlyStamp})`),
        'early native receipt must reach worker before DOMContentLoaded');
      assert.equal(await value(earlyPage.client, '__earlyDomReady'), false);
      assert.equal(earlyPage.nativePosts, 1); assert.equal(earlyPage.alertsRequests, 0);
      if (!closeEarly) {
        earlyOptions.releaseStartup = true;
        await waitFor(() => value(earlyPage.client, '__earlyDomReady'), 'ordinary startup after early receipt');
      }
      assert.deepEqual(earlyPage.errors, []); await closePage(earlyPage);
      await waitFor(() => value(rootOwner.client, 'Boolean(document.querySelector("#native-child .bosun-has-note-icon[data-note-reaction=pending]"))'),
        'early native receipt must survive source closure');
    }
    assert.equal(await value(rootWorkerClient, '__rootCounters.receipts'), rootCounters.receipts + 2,
      'Ordinary startup replayed an early native receipt');
    await runNoteLedgerLifecycle({ config: CONFIG, worker: rootWorkerClient, storage: ledgerStorage, extensionId: ledgerId,
      owner: rootOwner, ownerOptions: rootOptions, createPage, closePage, isolated, value, waitFor });
    assert.equal(await value(rootWorkerClient, '__rootCounters.receipts'), rootCounters.receipts + 6,
      'BFCache replayed a native receipt');
    await value(rootWorkerClient, 'chrome.runtime.onMessage.removeListener(__rootMessageCounter);true');
    rootWorkerClient.close();
    rootOptions.holdUpdates = false;
    assert.deepEqual(rootOwner.errors, []); assert.deepEqual(rootActor.errors, []);
    await closePage(rootOwner);
    await value(ledgerStorage.client, 'chrome.storage.local.remove("bosunNoteActionsV1").then(()=>true)');
    await runNoteReactionRoute({ config: CONFIG, storage: ledgerStorage, extensionId: ledgerId, createPage, closePage, isolated, value, waitFor });
    const causalProbe = await createPage(`https://${CONFIG.bosunHosts[0]}/action?type=Note&causal-probe=1`);
    const causalContext = await isolated(causalProbe, ledgerId), stamp = Date.now() - 1000;
    const causalOrigin = `https://${CONFIG.bosunHosts[0]}`, emptyProof = { known: true, total: 0, active: 0, timesKnown: true, maxAll: null, maxActive: null };
    const positiveProof = { known: true, total: 1, active: 1, timesKnown: true, maxAll: [0, 0, 1], maxActive: [0, 0, 1] };
    const contextPacket = (start, end) => JSON.stringify({ version: 1, origin: causalOrigin, requestStartedAt: start,
      observedAt: end, conflicted: false, truncated: false, contexts: [['909', 'synthetic.causal{}', 'present', positiveProof]] });
    const causalNative = JSON.stringify({ version: 2, origin: causalOrigin, savedAt: stamp, contexts: [], actions: [
      ['909', 'synthetic.causal{}', stamp - 300, 'note', 'synthetic-causal', 1, stamp - 200, stamp - 100,
        'confirmed', 'present', true, emptyProof, stamp - 90, stamp - 80, positiveProof, stamp - 350, stamp - 300, -1] ] });
    const causalSend = message => value(causalProbe.client, `chrome.runtime.sendMessage(${JSON.stringify(message)})`, causalContext);
    for (const raw of [contextPacket(stamp - 250, stamp - 240), contextPacket(stamp - 80, stamp - 70)]) {
      assert.equal((await causalSend({ protocol: 'bosun-note-context-v1', operation: 'write', raw })).ok, true);
    }
    assert.equal((await causalSend({ protocol: 'bosun-note-actions-v1', operation: 'write', raw: causalNative })).ok, true);
    const causalRead = await causalSend({ protocol: 'bosun-note-actions-v1', operation: 'read' });
    assert.equal(JSON.parse(causalRead.raw).actions[0][8], 'absent', 'Real worker discarded the pre-action context in favour of a later snapshot');
    assert.equal(await value(ledgerStorage.client, 'chrome.storage.local.get("bosunNoteActionsV1").then(v=>v.bosunNoteActionsV1.version)'), 2);
    const causalWorker = await waitFor(async () => [...versions.values()].find(v => v.scriptURL?.includes(ledgerId) && v.runningStatus === 'running'), 'causal worker before restart');
    await ledgerStorage.client.send('ServiceWorker.stopWorker', { versionId: causalWorker.versionId });
    await waitFor(async () => versions.get(causalWorker.versionId)?.runningStatus === 'stopped', 'stopped causal worker');
    const paired = await causalSend({ protocol: 'bosun-note-context-v1', operation: 'read' });
    assert.equal(JSON.parse(paired.raw).requestStartedAt, stamp - 80);
    assert.equal(JSON.parse(paired.actions).actions[0][8], 'absent', 'Restart lost atomic context/action state');
    const uncertainContext = JSON.parse(contextPacket(stamp - 40, stamp - 30)); uncertainContext.version = 3;
    uncertainContext.contexts[0].push({ section: 'NeedAck', history: positiveProof, uncertain: true });
    assert.equal((await causalSend({ protocol: 'bosun-note-context-v1', operation: 'write', raw: JSON.stringify(uncertainContext) })).ok, true);
    const uncertainWorker = await waitFor(async () => [...versions.values()].find(v => v.scriptURL?.includes(ledgerId) &&
      v.runningStatus === 'running'), 'uncertain context worker before restart');
    await ledgerStorage.client.send('ServiceWorker.stopWorker', { versionId: uncertainWorker.versionId });
    await waitFor(async () => versions.get(uncertainWorker.versionId)?.runningStatus === 'stopped', 'stopped uncertain context worker');
    const uncertainRead = await causalSend({ protocol: 'bosun-note-context-v1', operation: 'read' });
    assert.equal(JSON.parse(uncertainRead.raw).version, 3);
    assert.equal(JSON.parse(uncertainRead.raw).contexts[0][4].uncertain, true, 'Real worker restart erased uncertain reaction provenance');
    assert.equal(JSON.parse(uncertainRead.actions).actions[0][8], 'absent', 'Reaction metadata overrode a native Note fence');
    const startupTransport = await value(causalProbe.client, `(${async function () {
      const queued = [], waiting = [], restored = [], errors = [], listeners = new Set(); let lastError = null;
      const runtime = { get lastError() { return lastError; }, sendMessage(message, callback) {
        chrome.runtime.sendMessage(message, response => {
          const error = chrome.runtime.lastError;
          queued.push(() => { lastError = error; try { callback(response); } finally { lastError = null; } });
          waiting.splice(0).forEach(resolve => resolve());
        });
      } };
      const event = { addListener(fn) { listeners.add(fn); chrome.storage.onChanged.addListener(fn); },
        removeListener(fn) { listeners.delete(fn); chrome.storage.onChanged.removeListener(fn); } };
      const client = BosunHelperNoteLedger.createActionClient({ getRuntime: () => runtime, getChanges: () => event,
        getOrigin: () => location.origin, createState: options => BosunHelperNoteActionState.createNoteActionState(options),
        canRun: () => true, restore() {}, restoreContext: (raw, metadata) => restored.push({ raw, ...metadata }),
        reportDiagnostics: (_type, reason) => errors.push(reason) });
      const wait = async count => { while (queued.length < count) await new Promise(resolve => waiting.push(resolve)); };
      const first = client.start(); await wait(1); client.stop();
      const second = client.start(); await wait(2); queued[0](); const detached = await first;
      const beforeCurrent = restored.length; queued[1](); const applied = await second;
      const packet = restored[0]; client.stop();
      return { detached, beforeCurrent, applied, callbacks: restored.length, version: JSON.parse(packet.raw).version,
        uncertain: JSON.parse(packet.raw).contexts[0][4].uncertain,
        native: JSON.parse(packet.actions).actions[0][8], unavailable: packet.unavailable, pending: packet.pending.length,
        listeners: listeners.size, errors };
    }.toString()})()`, causalContext);
    assert.deepEqual(startupTransport, { detached: false, beforeCurrent: 0, applied: true, callbacks: 1, version: 3,
      uncertain: true, native: 'absent', unavailable: false, pending: 0, listeners: 0, errors: [] },
    'Real startup context transport accepted a detached reply or split the context/action snapshot');
    const historical = await causalSend({ protocol: 'bosun-note-context-v1', operation: 'read-before', startedAt: stamp - 200 });
    assert.equal(historical.ok, true);
    assert.deepEqual(JSON.parse(historical.raw), JSON.parse(contextPacket(stamp - 250, stamp - 240)), 'Cold native query used post-action evidence');
    assert.equal(historical.actions, paired.actions, 'Historical context was not paired with the same native ledger');
    assert.equal((await causalSend({ protocol: 'bosun-note-context-v1', operation: 'read-before', startedAt: stamp - 241 })).raw, null);
    assert.equal((await causalSend({ protocol: 'bosun-note-context-v1', operation: 'read-before', startedAt: Date.now() + 60000 })).ok, false);
    assert.equal((await causalSend({ protocol: 'bosun-note-context-v1', operation: 'read-before', startedAt: stamp, raw: paired.raw })).ok, false);
    assert.equal((await causalSend({ protocol: 'bosun-note-actions-v1', operation: 'read-before', startedAt: stamp })).ok, false);
    assert.equal((await value(ledgerStorage.client, `chrome.runtime.sendMessage({protocol:"bosun-note-context-v1",operation:"read-before",startedAt:${stamp}})`)).ok, false);
    assert.equal((await causalSend({ protocol: 'bosun-note-context-v1', operation: 'read', raw: paired.raw })).ok, false);
    assert.equal((await value(ledgerStorage.client, 'chrome.runtime.sendMessage({protocol:"bosun-note-context-v1",operation:"read"})')).ok, false);
    assert.equal(causalProbe.alertsRequests, 0, 'Context/action storage added API polling to the action page');
    assert.deepEqual(causalProbe.errors, []); await closePage(causalProbe);
    const receiptPage = await createPage(`https://${CONFIG.bosunHosts[0]}/action?type=Note&receipt-close=1`);
    const receiptContext = await isolated(receiptPage, ledgerId), receiptStamp = Date.now();
    const receiptPacket = { version: 2, source: 'd'.repeat(32), sequence: 1, type: 'note', ids: [1010], keys: ['synthetic.cold{}'],
      startedAt: receiptStamp - 20, completedAt: receiptStamp - 10 };
    const receiptTarget = await waitFor(async () => (await (await fetch(debugOrigin + '/json/list')).json()).find(target =>
      target.type === 'service_worker' && target.url.includes(ledgerId)), 'receipt worker target');
    const receiptWorkerClient = new CdpClient(receiptTarget.webSocketDebuggerUrl); await receiptWorkerClient.send('Runtime.enable');
    // Задержка существует только в fixture: вкладка закрывается до реальной записи и ответа worker.
    await value(receiptWorkerClient, `globalThis.__receiptOriginalSet=chrome.storage.local.set;
      chrome.storage.local.set=function(data,callback){if(data.bosunNoteActionsV1?.entries?.some(entry=>entry.receipts?.length)){
        globalThis.__receiptHeldWrite=()=>globalThis.__receiptOriginalSet.call(chrome.storage.local,data,callback);
      }else globalThis.__receiptOriginalSet.call(chrome.storage.local,data,callback);};true`);
    await value(receiptPage.client, `void chrome.runtime.sendMessage(${JSON.stringify({ protocol: 'bosun-note-actions-v1', operation: 'receipt', raw: JSON.stringify(receiptPacket) })}).catch(()=>{})`, receiptContext);
    await waitFor(async () => value(receiptWorkerClient, 'Boolean(globalThis.__receiptHeldWrite)'), 'receipt write gate');
    await closePage(receiptPage);
    await value(receiptWorkerClient, 'chrome.storage.local.set=globalThis.__receiptOriginalSet;globalThis.__receiptHeldWrite();globalThis.__receiptHeldWrite=null;true');
    await waitFor(async () => value(ledgerStorage.client, 'chrome.storage.local.get("bosunNoteActionsV1").then(v=>v.bosunNoteActionsV1.entries.some(entry=>entry.receipts?.length===1))'), 'receipt persisted after source close');
    assert.equal(await value(ledgerStorage.client, 'chrome.storage.local.get("bosunNoteActionsV1").then(v=>v.bosunNoteActionsV1.version)'), 3);
    receiptWorkerClient.close();
    const receiptWorkerVersion = await waitFor(async () => [...versions.values()].find(v => v.scriptURL?.includes(ledgerId) && v.runningStatus === 'running'), 'receipt worker before restart');
    await ledgerStorage.client.send('ServiceWorker.stopWorker', { versionId: receiptWorkerVersion.versionId });
    await waitFor(async () => versions.get(receiptWorkerVersion.versionId)?.runningStatus === 'stopped', 'receipt worker stopped');
    const receiptResolver = await createPage(`https://${CONFIG.bosunHosts[0]}/action?type=Note&receipt-resolve=1`);
    const resolverContext = await isolated(receiptResolver, ledgerId);
    const receiptSend = message => value(receiptResolver.client, `chrome.runtime.sendMessage(${JSON.stringify(message)})`, resolverContext);
    const receiptFrame = (start, end) => JSON.stringify({ version: 1, origin: causalOrigin, requestStartedAt: start, observedAt: end,
      conflicted: false, truncated: false, contexts: [['1010', 'synthetic.cold{}', 'absent', emptyProof]] });
    const unresolvedStartup = await value(receiptResolver.client, `(async()=>{
      const restored=[], errors=[];
      const client=BosunHelperNoteLedger.createActionClient({getRuntime:()=>chrome.runtime,getChanges:()=>chrome.storage.onChanged,
        getOrigin:()=>location.origin,createState:options=>BosunHelperNoteActionState.createNoteActionState(options),canRun:()=>true,
        restoreContext:(raw,metadata)=>restored.push({raw,...metadata}),reportDiagnostics:(_kind,reason)=>errors.push(reason)});
      try { const applied=await client.start(); return {applied,pending:restored[0]?.pending,errors}; }
      finally {client.stop();}
    })()`, resolverContext);
    assert.deepEqual(unresolvedStartup, { applied: true, pending: [receiptPacket], errors: [] },
      'Real worker restart omitted an unresolved receipt from the atomic startup snapshot');
    assert.equal((await receiptSend({ protocol: 'bosun-note-context-v1', operation: 'write', raw: receiptFrame(receiptStamp, receiptStamp + 1) })).ok, true);
    assert.deepEqual((await receiptSend({ protocol: 'bosun-note-context-v1', operation: 'read-state' })).pending, [receiptPacket],
      'Post-action context silently removed the unresolved receipt');
    assert.equal(JSON.parse((await receiptSend({ protocol: 'bosun-note-actions-v1', operation: 'read' })).raw).actions.some(row => row[0] === '1010'), false, 'Post-action context resolved an unknown identity');
    assert.equal((await receiptSend({ protocol: 'bosun-note-context-v1', operation: 'write', raw: receiptFrame(receiptStamp - 40, receiptStamp - 30) })).ok, true);
    const receiptNative = JSON.parse((await receiptSend({ protocol: 'bosun-note-actions-v1', operation: 'read' })).raw).actions.find(row => row[0] === '1010');
    assert.equal(receiptNative[4], receiptPacket.source); assert.equal(receiptNative[8], 'pending');
    assert.equal(receiptNative[6], receiptPacket.startedAt); assert.equal(receiptNative[7], receiptPacket.completedAt);
    assert.equal(receiptNative[16], receiptStamp - 30);
    assert.deepEqual((await receiptSend({ protocol: 'bosun-note-context-v1', operation: 'read-state' })).pending, [],
      'Resolved native identity remained in the unresolved startup list');
    assert.equal((await receiptSend({ protocol: 'bosun-note-actions-v1', operation: 'receipt', raw: JSON.stringify(receiptPacket) })).accepted, 0);
    assert.equal((await receiptSend({ protocol: 'bosun-note-actions-v1', operation: 'receipt', raw: JSON.stringify(receiptPacket), extra: true })).ok, false);
    assert.equal((await receiptSend({ protocol: 'bosun-note-context-v1', operation: 'receipt', raw: JSON.stringify(receiptPacket) })).ok, false);
    assert.equal((await value(ledgerStorage.client, `chrome.runtime.sendMessage(${JSON.stringify({ protocol: 'bosun-note-actions-v1', operation: 'receipt', raw: JSON.stringify(receiptPacket) })})`)).ok, false);
    const transport = await value(receiptResolver.client, `(async()=>{
      const restored=[], errors=[], before=__bosunMv3Probe.listeners();
      const createState=options=>BosunHelperNoteActionState.createNoteActionState(options);
      const client=BosunHelperNoteLedger.createActionClient({getRuntime:()=>chrome.runtime,getChanges:()=>chrome.storage.onChanged,
        getOrigin:()=>location.origin,createState,canRun:()=>true,restore:(raw,meta)=>restored.push({raw,...meta}),
        reportDiagnostics:(...args)=>errors.push(args)});
      try {
        await client.start(); restored.length=0;
        const stamp=Date.now(), proof={known:true,total:0,active:0,timesKnown:true,maxAll:null,maxActive:null};
        const frame=JSON.stringify({version:1,origin:location.origin,requestStartedAt:stamp-2,observedAt:stamp-1,
          conflicted:false,truncated:false,contexts:[['2020','synthetic.transport{}','absent',proof]]});
        const published=await client.publishContext(frame), completedAt=Date.now();
        const packet={version:2,source:'9'.repeat(32),sequence:1,type:'note',ids:[2020],keys:['synthetic.transport{}'],startedAt:completedAt,completedAt};
        const local=createState({origin:location.origin}); local.mergeContextLedger(frame); local.accept(packet);
        const received=await client.receiveReceipt(JSON.stringify(packet),JSON.stringify(local.exportLedger()));
        const own=restored.filter(item=>JSON.parse(item.raw).actions.some(row=>row[4]===packet.source));
        return {published,received,own:own.length,live:own.every(item=>item.live),errors,
          extraListeners:__bosunMv3Probe.listeners()-before};
      } finally {client.stop();globalThis.__transportListenersAfter=__bosunMv3Probe.listeners()-before;}
    })()`, resolverContext);
    assert.equal(transport.published, true); assert.equal(transport.received, true);
    assert.ok(transport.own > 0); assert.equal(transport.live, true); assert.equal(transport.extraListeners, 1);
    assert.deepEqual(transport.errors, []);
    assert.equal(await value(receiptResolver.client, '__transportListenersAfter', resolverContext), 0, 'Transport client leaked its subscription');
    assert.equal(receiptPage.alertsRequests + receiptResolver.alertsRequests, 0, 'Receipt persistence added API polling');
    assert.deepEqual(receiptResolver.errors, []); await closePage(receiptResolver);
    assert.deepEqual(workerErrors, []);
    await closePage(ledgerStorage);
    await browser.send('Extensions.uninstall', { id: ledgerId }); installed.delete(ledgerId);
    const missing = buildSyntheticExtension(root); fixtures.push(missing);
    fs.unlinkSync(path.join(missing.directory, 'src/shared/sound.js'));
    await assert.rejects(async () => {
      const result = await browser.send('Extensions.loadUnpacked', { path: missing.directory });
      if (result.id) installed.add(result.id);
    }, error => /src[\\/]shared[\\/]sound\.js/.test(error.message), 'Chrome must reject the missing manifest script, not a CDP timeout');
    const unguarded = buildSyntheticExtension(root); fixtures.push(unguarded);
    fs.writeFileSync(path.join(unguarded.directory, 'src/bosun/group-identity-page.js'), '(() => {})();\n');
    const badId = await load(unguarded);
    const bad = await createPage(`https://${CONFIG.bosunHosts[0]}/`);
    const badContext = await isolated(bad, badId);
    await waitFor(() => value(bad.client, 'Boolean(globalThis.BosunHelperGroupIdentity)', badContext), 'unguarded isolated delivery');
    assert.equal(await value(bad.client, 'BosunHelperGroupIdentity.read(document.getElementById("fixture-group"))', badContext), null,
      'Missing MAIN guard must fail closed');
    assert.deepEqual(bad.errors, []);
    await closePage(bad);
    console.log(`Synthetic MV3 passed (${browserVersion.Browser}: native worlds/identity/storage/Grafana/disposal, slow prime and negative fixtures).`);
  } finally {
    for (const page of [...pages]) await closePage(page);
    for (const id of installed) await browser.send('Extensions.uninstall', { id });
    browser.close();
    for (const fixture of fixtures) fixture.cleanup();
  }
};
