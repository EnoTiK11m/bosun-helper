'use strict';
const assert = require('node:assert/strict');
const { evaluate } = require('./harness/cdp-client');

module.exports = async function runDomObserverAssertions({ client, readTestScript }) {
  const source = readTestScript('src/bosun/dom-observers.js');
  const result = await evaluate(client, `(${(async function(source) {
    const frame = document.createElement('iframe'); frame.src = '/';
    await new Promise(resolve => { frame.onload = resolve; document.body.appendChild(frame); });
    try {
      const win = frame.contentWindow, doc = frame.contentDocument;
      win.eval(source);
      doc.body.innerHTML = '<section id="need"><h2>NeedAck</h2></section><section id="ack"><h2>Acknowledged</h2></section>';
      const active = new Set();
      class Observer extends win.MutationObserver {
        observe(...args) { super.observe(...args); active.add(this); }
        disconnect() { super.disconnect(); active.delete(this); }
      }
      let desired = new Map([['NeedAck', doc.getElementById('need')], ['Acknowledged', doc.getElementById('ack')]]);
      const batches = [], roots = [], counts = [];
      let discovery = 0;
      const owner = win.BosunHelperDomObservers.createDomObserverOwner({ Map, MutationObserver: Observer,
        getDesiredRoots: () => desired,
        processMutations: mutations => batches.push(mutations.map(m => ({ type: m.type, attr: m.attributeName, old: m.oldValue }))),
        onRootObserved: root => roots.push(root.id) });
      owner.observeDiscovery(() => doc.body, () => { discovery++; owner.sync(); });
      owner.sync();
      const wait = () => new Promise(resolve => win.setTimeout(resolve, 40));
      const firstNeed = doc.getElementById('need');
      firstNeed.className = 'changed';
      await wait();
      const attribute = batches.flat().some(m => m.type === 'attributes' && m.attr === 'class' && m.old === null);
      counts.push(active.size);
      for (let cycle = 0; cycle < 3; cycle++) {
        const old = desired.get('NeedAck');
        const replacement = old.cloneNode(true);
        desired = new Map([['NeedAck', replacement], ['Acknowledged', desired.get('Acknowledged')]]);
        old.replaceWith(replacement);
        await wait();
        counts.push(active.size);
        const beforeDetached = batches.length;
        old.classList.toggle('detached');
        await wait();
        if (batches.length !== beforeDetached) throw Error('Detached replaced root still observed');
        const beforeSync = roots.length;
        owner.sync(); owner.sync();
        if (roots.length !== beforeSync) throw Error('Repeated sync re-registered stable roots');
      }
      desired = new Map();
      owner.sync();
      counts.push(active.size);
      const beforeIdle = batches.length;
      await wait(); await wait();
      const idle = batches.length === beforeIdle;
      // Discovery намеренно остаётся документным ресурсом, как в исходном content.
      return { counts, attribute, idle, roots, discovery };
    } finally { frame.remove(); }
  }).toString()})(${JSON.stringify(source)})`);
  assert.deepEqual(result.counts, [3, 3, 3, 3, 1]);
  assert.equal(result.attribute, true);
  assert.equal(result.idle, true);
  assert.deepEqual(result.roots, ['need', 'ack', 'need', 'need', 'need']);
  assert.ok(result.discovery >= 3);
  console.log('DOM observer browser regressions passed (native mutations, remount, detached roots, repeated sync and idle).');
};
