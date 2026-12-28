'use strict';
const assert = require('node:assert/strict');
const selectNativeAction = require('./harness/native-action-selection');
const { CdpClient } = require('./harness/cdp-client');
const { CONFIG, buildSyntheticExtension } = require('./harness/synthetic-extension');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(test, label) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) { const result = await test(); if (result) return result; await delay(30); }
  throw Error('Native Note action timeout: ' + label);
}
async function value(client, expression, contextId) {
  const result = await client.send('Runtime.evaluate', { expression, contextId, awaitPromise: true, returnByValue: true });
  assert.ok(!result.exceptionDetails, result.exceptionDetails?.exception?.description || 'Native Note evaluation failed');
  return result.result?.value;
}
function pageCode() {
  globalThis.__nativeDone = 0; globalThis.__nativeMode = 'success'; globalThis.__nativeType = 'Note';
  globalThis.__restore = () => {};
  globalThis.__nativeDocument = crypto.randomUUID(); globalThis.__nativeShows = [];
  window.addEventListener('pageshow', event => __nativeShows.push(event.persisted));
  window.addEventListener('bosun-helper-note-action-result-v1', event => { globalThis.__lastReceipt = event; });
  document.getElementById('send').onclick = () => {
    const body = JSON.stringify({ Type: __nativeType, Keys: ['synthetic.note{host=node-1}'], Message: 'synthetic note', Notify: false });
    const xhr = globalThis.__nativeXhr = new XMLHttpRequest();
    xhr.onloadend = event => { if (event.isTrusted) __nativeDone++; };
    const changes = [];
    const change = (object, key, replacement) => {
      const old = Object.getOwnPropertyDescriptor(object, key); changes.push([object, key, old]);
      Object.defineProperty(object, key, replacement);
    };
    if (__nativeMode === 'url') change(URL.prototype, 'origin', { configurable: true, get: () => location.origin });
    xhr.open('POST', __nativeMode === 'url' ? 'https://other.example.test/api/action' : '/api/action', true);
    xhr.setRequestHeader('X-Synthetic-Mode', __nativeMode);
    if (__nativeMode === 'prototype') {
      change(Array.prototype, 'toJSON', { configurable: true, value: () => ['forged'] });
      for (const [object, keys] of [[WeakMap.prototype, ['get', 'set', 'delete']], [Map.prototype, ['set', 'delete', 'forEach']],
        [WeakRef.prototype, ['deref']]]) for (const key of keys) change(object, key, { configurable: true, value: () => { throw Error('poisoned primitive'); } });
      change(Event.prototype, 'type', { configurable: true, get: () => 'loadend' });
    }
    globalThis.__restore = () => {
      for (const [object, key, old] of changes) old ? Object.defineProperty(object, key, old) : delete object[key];
    };
    xhr.send(body);
    xhr.dispatchEvent(new Event('readystatechange')); xhr.dispatchEvent(new Event('loadend'));
    if (__nativeMode === 'abort') xhr.abort();
  };
}
module.exports = async function runNoteActionNative({ browserVersion, root }) {
  const browser = new CdpClient(browserVersion.webSocketDebuggerUrl), fixture = buildSyntheticExtension(root);
  const debugOrigin = 'http://' + new URL(browserVersion.webSocketDebuggerUrl).host;
  let extension, targetId, client, notes = [], postCount = 0, alertsReads = 0, incidentId = 1, releaseOld;
  const contexts = new Map(), errors = [], tasks = new Set();
  try {
    extension = await browser.send('Extensions.loadUnpacked', { path: fixture.directory });
    ({ targetId } = await browser.send('Target.createTarget', { url: 'about:blank' }));
    const target = await waitFor(async () => (await (await fetch(debugOrigin + '/json/list')).json()).find(row => row.id === targetId), 'target');
    client = new CdpClient(target.webSocketDebuggerUrl);
    client.events.set('Runtime.executionContextCreated', [event => contexts.set(event.context.id, event.context)]);
    client.events.set('Runtime.executionContextDestroyed', [event => contexts.delete(event.executionContextId)]);
    client.events.set('Runtime.executionContextsCleared', [() => contexts.clear()]);
    client.events.set('Runtime.exceptionThrown', [event => errors.push(event.exceptionDetails.exception?.description?.slice(0, 300) || 'page exception')]);
    await client.send('Runtime.enable'); await client.send('Page.enable');
    client.events.set('Fetch.requestPaused', [event => {
      const task = (async () => {
        const url = new URL(event.request.url), post = event.request.method === 'POST';
        assert.ok([CONFIG.bosunHosts[0], 'other.example.test'].includes(url.hostname));
        if (post) { assert.equal(url.pathname, '/api/action'); postCount++; await delay(60); }
        if (url.pathname === '/api/alerts') alertsReads++;
        const mode = Object.entries(event.request.headers).find(([key]) => key.toLowerCase() === 'x-synthetic-mode')?.[1];
        if (post && mode === 'hold-old') await new Promise(resolve => { releaseOld = resolve; });
        const api = url.pathname.startsWith('/api/');
        const body = api ? JSON.stringify({ Groups: { NeedAck: [{ Children: [{ AlertKey: 'synthetic.note{host=node-1}',
          State: { Id: incidentId, AlertKey: 'synthetic.note{host=node-1}', CurrentStatus: 'Warning', Actions: notes } }] }], Acknowledged: [] } })
          : '<!doctype html><button id="send" style="width:150px;height:40px">Send synthetic action</button><script>(' + pageCode.toString() + ')();</script>';
        try { await client.send('Fetch.fulfillRequest', { requestId: event.requestId, responseCode: mode === 'failure' ? 503 : 200,
          responseHeaders: [{ name: 'Content-Type', value: api ? 'application/json' : 'text/html; charset=utf-8' },
            { name: 'Access-Control-Allow-Origin', value: `https://${CONFIG.bosunHosts[0]}` },
            { name: 'Access-Control-Allow-Headers', value: 'X-Synthetic-Mode' }, { name: 'Access-Control-Allow-Methods', value: 'POST, OPTIONS' }],
          body: Buffer.from(body).toString('base64') }); } catch (error) { if (mode !== 'abort') throw error; }
      })(); tasks.add(task); task.catch(error => errors.push(error.message)).finally(() => tasks.delete(task));
    }]);
    await client.send('Fetch.enable', { patterns: [{ urlPattern: 'https://*.example.test/*' }] });
    const loaded = client.once('Page.loadEventFired');
    await client.send('Page.navigate', { url: `https://${CONFIG.bosunHosts[0]}/action?type=note` }); await loaded;
    const findIsolated = () => waitFor(async () => {
      for (const context of contexts.values()) if (await value(client, `globalThis.chrome?.runtime?.id===${JSON.stringify(extension.id)}`, context.id)) return context.id;
      return null;
    }, 'isolated world');
    let isolated = await findIsolated();
    const setupSource = `(() => {
      const data = BosunSilenceHiderAlertsData.createAlertsData({oldNoNoteMinutes:0});
      const actions = BosunHelperNoteActionState.createNoteActionState({getIdentity:data.getNoteActionIdentity,
        readHistory:data.getNoteActionHistory,normalizeChildren:v=>v||[],origin:location.origin});
      const saved = sessionStorage.getItem('bosunNoteActionStateV1'); if (saved) actions.restoreCache(saved);
      const state = BosunHelperAlertNoteState.createAlertNoteState({actionState:actions,readEvidence:data.getEntityNoteEvidence,
        normalizeChildren:v=>v||[], getChildStableKey:r=>'id:'+r.State.Id, getGroupStableKey:r=>'id:'+r.State.Id,
        getSeverity:()=> 'warning',getGroupSeverity:()=> 'warning'});
      let version=0;
      globalThis.__noteNative={receipts:[],actions,state,async read(){const body=await data.fetchAlertsDataViaFetch();
        const timing=data.getReadTiming(body);const view=state.update(body,{completeResponse:true,sourceVersion:++version,
          requestStartedAt:timing.requestStartedAt,observedAt:timing.receivedAt});
        state.captureActionContext();return view.getById('id:1');}};
      BosunHelperNoteActionObserver.start(receipt=>{__noteNative.receipts.push(receipt);actions.accept(receipt);});
    })()`;
    await value(client, setupSource, isolated);
    const count = () => value(client, '__noteNative.receipts.length', isolated);
    await value(client, '__noteNative.read()', isolated);
    async function click(mode, expected, type = 'Note') {
      await value(client, `__restore?.(); __nativeMode=${JSON.stringify(mode)}; __nativeType=${JSON.stringify(type)};__nativeDone=0`);
      await selectNativeAction(client, type.toLowerCase(), 'synthetic.note{host=node-1}', 1);
      await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 25, y: 25, button: 'left', clickCount: 1 });
      await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 25, y: 25, button: 'left', clickCount: 1 });
      await waitFor(() => value(client, '__nativeDone>0'), 'native DONE');
      await value(client, '__restore?.()');
      assert.equal(await count(), expected);
    }
    await click('success', 1);
    assert.equal(await value(client, '__noteNative.actions.status("1","synthetic.note{host=node-1}").status', isolated), 'pending');
    await value(client, 'window.dispatchEvent(__lastReceipt);window.dispatchEvent(new CustomEvent("bosun-helper-note-action-result-v1",{detail:"{}"}));');
    assert.equal(await count(), 1);
    assert.equal((await value(client, '__noteNative.read()', isolated)).reactionStatus, 'absent');
    await click('failure', 1); await click('abort', 1); await click('url', 1);
    await click('prototype', 2);
    notes = [{ Type: 'Note', Time: '2026-01-01T00:00:00.123456789Z', User: 'synthetic-user', Message: 'synthetic note' }];
    assert.equal((await value(client, '__noteNative.read()', isolated)).reactionStatus, 'confirmed');
    await click('success', 3);
    assert.equal((await value(client, '__noteNative.read()', isolated)).reactionStatus, 'absent', 'Historical action confirmed the second Note');
    await click('success', 4, 'Ack');
    assert.equal(await value(client, '__noteNative.actions.status("1","synthetic.note{host=node-1}").status', isolated), 'pending');
    assert.equal((await value(client, '__noteNative.read()', isolated)).reactionStatus, 'absent');
    const documentId = await value(client, '__nativeDocument');
    const navigation = await client.send('Page.getNavigationHistory');
    const awayLoaded = client.once('Page.loadEventFired');
    await client.send('Page.navigate', { url: `https://${CONFIG.bosunHosts[0]}/away` }); await awayLoaded;
    await client.send('Page.navigateToHistoryEntry', { entryId: navigation.entries[navigation.currentIndex].id });
    await waitFor(() => value(client, '__nativeDocument===' + JSON.stringify(documentId)), 'BFCache original document');
    assert.equal(await value(client, '__nativeShows.includes(true)'), true);
    await click('success', 5);
    await value(client, `sessionStorage.setItem('bosunNoteActionStateV1',JSON.stringify(__noteNative.actions.exportCache()));true`, isolated);
    // MAIN имеет доступ к sessionStorage, но не должен подменять baseline подтверждения в ISOLATED.
    await value(client, `(() => { const key='bosunNoteActionStateV1', cached=JSON.parse(sessionStorage.getItem(key));
      const empty={known:true,total:0,active:0,timesKnown:true,maxAll:null,maxActive:null};
      cached.contexts[0][2]='absent';cached.contexts[0][4]=empty;cached.actions[0][11]=empty;
      sessionStorage.setItem(key,JSON.stringify(cached));return true;})()`);
    const beforeReload = await value(client, '__nativeDocument');
    const reloaded = client.once('Page.loadEventFired'); await client.send('Page.reload', { ignoreCache: true }); await reloaded;
    isolated = await findIsolated(); await value(client, setupSource, isolated);
    assert.notEqual(await value(client, '__nativeDocument'), beforeReload, 'Reload reused the old document');
    assert.equal(await value(client, '__noteNative.actions.status("1","synthetic.note{host=node-1}").status', isolated), 'unverified');
    assert.equal((await value(client, '__noteNative.read()', isolated)).reactionStatus, 'unverified',
      'F5 trusted page-writable pre-action history for an old Note');
    await click('success', 1);
    notes.push({ Type: 'Note', Time: '2026-01-01T00:00:01.123456789Z', User: 'synthetic-user', Message: 'synthetic second note' });
    assert.equal((await value(client, '__noteNative.read()', isolated)).reactionStatus, 'confirmed');
    assert.equal(alertsReads, 7, 'Session restore added an independent API read');
    assert.ok(postCount >= 6); assert.deepEqual(errors, []);
    const key = 'synthetic.note{host=node-1}';
    const readCount = alertsReads, originalPostCount = postCount;
    for (let iteration = 0; iteration < 20; iteration++) {
      const type = iteration % 2 ? 'Ack' : 'Note';
      incidentId = 100 + iteration * 2;
      notes = [];
      await value(client, '__noteNative.actions.clear();__noteNative.receipts.length=0;__noteNative.read()', isolated);
      await selectNativeAction(client, type.toLowerCase(), key, incidentId - 1);
      releaseOld = undefined;
      await value(client, `__nativeType=${JSON.stringify(type)};__nativeMode='hold-old';document.querySelector('#send').click();true`);
      await waitFor(() => Boolean(releaseOld), 'parked old native response');
      await selectNativeAction(client, type.toLowerCase(), key, incidentId);
      await value(client, "__nativeMode='success';document.querySelector('#send').click();true");
      await waitFor(async () => await count() === 1, 'new incident native response first');
      const signature = `JSON.stringify(__noteNative.actions.exportLedger().actions)`;
      const before = await value(client, signature, isolated);
      assert.deepEqual(JSON.parse(before).map(row => [row[0], row[3], row[8]]), [[String(incidentId), type.toLowerCase(), 'pending']]);
      releaseOld(); releaseOld = undefined;
      await waitFor(async () => await count() === 2, 'old incident native response second');
      assert.equal(await value(client, signature, isolated), before, 'Late A result changed B or its causal floor');
      assert.deepEqual(await value(client, '__noteNative.receipts.map(receipt=>receipt.ids[0])', isolated), [incidentId, incidentId - 1]);
    }
    assert.equal(postCount - originalPostCount, 40);
    assert.equal(alertsReads - readCount, 20, 'Only explicit fixture baseline reads are allowed');
    assert.deepEqual(errors, []);
    console.log(`Incident identity races passed (${browserVersion.Browser}: 20 reverse responses, 10 pairs per type, exactly 40 POST and 20 explicit GET).`);
    console.log(`Native Note action contracts passed (${browserVersion.Browser}: production MAIN/ISOLATED, real XHR, pending/confirmation, old Note, replay, HTTP/abort and prototype guards).`);
  } finally {
    releaseOld?.();
    await Promise.allSettled([...tasks]);
    if (targetId) await browser.send('Target.closeTarget', { targetId });
    client?.close();
    if (extension) await browser.send('Extensions.uninstall', { id: extension.id });
    browser.close(); fixture.cleanup();
  }
};
