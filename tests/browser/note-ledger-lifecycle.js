'use strict';
const assert = require('node:assert/strict');
const selectNativeAction = require('./harness/native-action-selection');

async function countDomListeners(client, contextId) {
  const counts = {}, handles = new Set();
  try {
    for (const expression of ['window', 'document']) {
      const object = await client.send('Runtime.evaluate', { expression, contextId, objectGroup: 'note-bfcache-listeners' });
      handles.add(object.result.objectId);
      const result = await client.send('DOMDebugger.getEventListeners', { objectId: object.result.objectId });
      counts[expression] = result.listeners.length;
      for (const item of result.listeners) for (const name of ['handler', 'originalHandler']) {
        if (item[name]?.objectId) handles.add(item[name].objectId);
      }
    }
  } finally {
    for (const objectId of handles) await client.send('Runtime.releaseObject', { objectId });
  }
  return counts;
}

module.exports = async function runNoteLedgerLifecycle({ config, worker, storage, extensionId, owner, ownerOptions,
  createPage, closePage, isolated, value, waitFor }) {
  const read = () => value(storage.client,
    'chrome.storage.local.get("bosunNoteActionsV1").then(v=>v.bosunNoteActionsV1?.entries?.[0]?.raw&&JSON.parse(v.bosunNoteActionsV1.entries[0].raw).actions[0])');
  ownerOptions.holdUpdates = false;
  await waitFor(async () => (await read())?.[8] === 'absent', 'baseline before in-flight BFCache', 20000);
  let cycles = 0;
  for (const releaseAway of [false, true]) {
    const actor = await createPage(`https://${config.bosunHosts[0]}/action?type=Note&pending-case=${releaseAway}`, true, { nativeActions: true });
    const context = await isolated(actor, extensionId);
    // Два settings subscribers и один action client; на action page не запускается alerts polling.
    await waitFor(() => value(actor.client, '__bosunMv3Probe.listeners()===3', context), 'action lifecycle subscriptions');
    const originalDocument = await value(actor.client, '__bosunMv3Probe.id', context);
    const domBefore = await countDomListeners(actor.client, context);
    const history = await actor.client.send('Page.getNavigationHistory'), entry = history.entries[history.currentIndex];
    const reasons = [];
    actor.client.events.set('Page.backForwardCacheNotUsed', [event => {
      const walk = node => { for (const item of node.explanations || []) reasons.push(item.reason); for (const child of node.children || []) walk(child); };
      for (const item of event.notRestoredExplanations || []) reasons.push(item.reason);
      if (event.notRestoredExplanationsTree) walk(event.notRestoredExplanationsTree);
    }]);
    await value(actor.client, `(() => {const button=document.createElement('button');button.textContent='Synthetic pending Note';
      button.style.cssText='position:fixed;left:10px;top:10px;width:180px;height:40px;z-index:2147483647';
      button.onclick=()=>{const request=new XMLHttpRequest();request.open('POST','/api/action');
        request.send(JSON.stringify({Type:'Note',Keys:['synthetic.alert{site=example}'],Message:'synthetic note'}));};
      document.body.appendChild(button);return true;})()`);
    for (let iteration = 1; iteration <= 2; iteration++) {
      ownerOptions.holdUpdates = true;
      await actor.client.send('Page.bringToFront');
      const stamp = Date.now();
      // Только fixture задерживает storage.write; native HTTP к этому моменту успешно завершён.
      await value(worker, `globalThis.__bfOriginalSet=chrome.storage.local.set;globalThis.__bfHeld=null;
        chrome.storage.local.set=function(data,callback){if(data.bosunNoteActionsV1?.entries?.some(e=>e.raw&&
          JSON.parse(e.raw).actions?.some(r=>r[0]==='123'&&r[8]==='pending'&&r[6]>=${stamp}))){
          __bfHeld=()=>__bfOriginalSet.call(chrome.storage.local,data,callback);
        }else __bfOriginalSet.call(chrome.storage.local,data,callback);};true`);
      await selectNativeAction(actor.client);
      await actor.client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 25, y: 25, button: 'left', clickCount: 1 });
      await actor.client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 25, y: 25, button: 'left', clickCount: 1 });
      await waitFor(() => value(worker, 'Boolean(__bfHeld)'), 'pending receipt storage write');
      const away = actor.client.once('Page.loadEventFired');
      await actor.client.send('Page.navigate', { url: `https://${config.bosunHosts[0]}/away-pending-receipt` }); await away;
      const release = () => value(worker, 'chrome.storage.local.set=__bfOriginalSet;__bfHeld();__bfHeld=null;true');
      if (releaseAway) {
        await release();
        await waitFor(async () => (await read())?.[6] >= stamp, 'receipt completed while source was away');
      }
      await actor.client.send('Page.navigateToHistoryEntry', { entryId: entry.id });
      await waitFor(() => value(actor.client, 'location.pathname==="/action"'), 'in-flight receipt Back navigation');
      const backContext = await isolated(actor, extensionId);
      assert.equal(await value(actor.client, '__bosunMv3Probe.id', backContext), originalDocument,
        'Pending receipt must retain the real BFCache document: ' + [...new Set(reasons)].join(','));
      if (!releaseAway) await release();
      await waitFor(async () => { const row = await read(); return row?.[6] >= stamp && row[8] === 'pending'; },
        'receipt survived in-flight BFCache');
      await waitFor(() => value(actor.client, '__bosunMv3Probe.listeners()===3', backContext), 'BFCache subscription cleanup');
      assert.deepEqual(await countDomListeners(actor.client, backContext), domBefore, 'BFCache accumulated DOM listeners');
      assert.equal(actor.nativePosts, iteration, 'BFCache resent a native HTTP action');
      assert.equal(actor.alertsRequests, 0, 'BFCache added action-page alerts polling');
      await waitFor(() => value(owner.client, 'Boolean(document.querySelector("#native-child .bosun-has-note-icon[data-note-reaction=pending]"))'),
        'peer received the pending native fence');
      ownerOptions.holdUpdates = false;
      await owner.client.send('Page.bringToFront');
      await waitFor(async () => (await read())?.[8] === 'absent', 'post-BFCache negative API read', 20000);
      cycles++;
    }
    assert.deepEqual(actor.errors, []); await closePage(actor);
  }
  console.log(`Native Note ledger BFCache passed (${cycles} real cycles, in-flight/away replies, stable DOM/storage listeners, one POST per action).`);
};
