'use strict';
const assert = require('node:assert/strict');
const { evaluate } = require('./harness/cdp-client');

module.exports = async function runPriorityUiErrorAssertions({ client, readTestScript }) {
  const source = readTestScript('src/bosun/priority-ui.js');
  const result = await evaluate(client, `(${(async function(source) {
    const frame = document.createElement('iframe'); frame.src = '/';
    await new Promise(resolve => { frame.onload = resolve; document.body.appendChild(frame); });
    try {
      const win = frame.contentWindow, doc = frame.contentDocument;
      win.eval(source);
      doc.body.innerHTML = '<main><div class="row" data-id="1" data-name="one.alert"><span>one</span></div>' +
        '<div class="row" data-id="2" data-name="two.alert"><span>two</span></div></main>';
      const root = doc.querySelector('main'), rows = [...root.children];
      const h = { mode: '', starts: 0, writes: [], errors: [], requests: 0, nativeClicks: 0 };
      let snapshot = { preferences: { priorityRuleAction: true }, priorityRules: { exactAlertNames: [] } };
      const initialError = Error('synthetic initial repaint'), finalError = Error('synthetic final repaint');
      const rollbackError = Error('synthetic rollback');
      win.addEventListener('unhandledrejection', event => { h.errors.push(String(event.reason)); event.preventDefault(); });
      win.fetch = () => { h.requests++; throw Error('No network allowed'); };
      root.addEventListener('click', () => { h.nativeClicks++; });
      const nativeQuery = doc.querySelectorAll.bind(doc);
      doc.querySelectorAll = selector => {
        if (selector === '.priority-action' && h.rollbackFault) throw rollbackError;
        return nativeQuery(selector);
      };
      const store = { async start() { h.starts++; if (h.gate) await h.gate; }, getSnapshot: () => snapshot,
        async update(patch) { h.writes.push(patch); snapshot = { ...snapshot,
          priorityRules: { exactAlertNames: patch['priorityRules.exactAlertNames'] } }; } };
      const api = win.BosunHelperPriorityUi.createPriorityUi({ document: doc, Map,
        snapshotState: { alertDataIndexReady: true }, settingsStore: store,
        state: { get settingsSnapshot() { return snapshot; } }, PRIORITY_ACTION_CLASS: 'priority-action',
        getNeedsAckRoot: () => root, getAcknowledgedRoot: () => null,
        getGroupPanels: () => [], getChildAlertPanels: section => section ? [...section.children] : [],
        getChildHeading: panel => panel, getChildSubjectNode: panel => panel.querySelector('span'),
        getPanelIdFromHeading: panel => panel.dataset.id,
        resolvePriorityActionName(panel, section, name, counts) {
          if (panel === rows[1] && h.mode) throw h.mode === 'initial' ? initialError : finalError;
          return section.contains(panel) && counts.get(panel.dataset.id) === 1 ? panel.dataset.name : '';
        }, clearToolbarStatus() { if (h.armFinal) { h.mode = 'final'; h.armFinal = false; } },
        handleSettingsWriteError: (key, error) => h.errors.push(error.message) });
      const buttons = () => [...doc.querySelectorAll('.priority-action')];
      const wait = () => new Promise(resolve => win.setTimeout(resolve, 30));
      api.ensurePriorityActions();
      h.mode = 'initial';
      let observed;
      try { await api.updatePriorityRuleFromRow(rows[0], 'one.alert', false); } catch (error) { observed = error; }
      if (observed !== initialError) throw Error('Initial error must remain observable');
      if (buttons().some(button => button.disabled)) throw Error('Initial repaint left controls disabled');
      if (h.starts || h.writes.length) throw Error('Initial repaint must not start storage');
      h.mode = '';
      buttons()[0].click(); await wait();
      if (h.writes.length !== 1) throw Error('Native click did not recover');
      let release;
      h.gate = new Promise(resolve => { release = resolve; });
      buttons()[1].click();
      if (!buttons().every(button => button.disabled)) throw Error('Pending operation did not disable controls');
      buttons()[0].click();
      rows[1].dataset.name = 'changed.alert'; release(); await wait(); h.gate = null;
      if (h.writes.length !== 1) throw Error('Stale context wrote rules');
      rows[1].dataset.name = 'two.alert'; api.ensurePriorityActions();
      h.armFinal = true; observed = null;
      try { await api.updatePriorityRuleFromRow(rows[0], 'one.alert', true); } catch (error) { observed = error; }
      if (observed !== finalError || buttons().some(button => button.disabled)) throw Error('Final repaint recovery failed');
      if (h.writes.length !== 2) throw Error('Final repaint must not repeat the successful write');
      h.mode = ''; api.ensurePriorityActions();
      h.mode = 'initial'; h.rollbackFault = true; observed = null;
      try { await api.updatePriorityRuleFromRow(rows[0], 'one.alert', false); } catch (error) { observed = error; }
      if (observed?.name !== 'AggregateError' || observed.errors[0] !== initialError || observed.errors[1] !== rollbackError) {
        throw Error('Both repaint and rollback errors must remain observable');
      }
      h.rollbackFault = false; h.mode = ''; api.ensurePriorityActions();
      buttons()[0].click(); await wait();
      if (h.writes.length !== 3 || buttons().some(button => button.disabled)) throw Error('Rollback failure left the guard locked');
      return { writes: h.writes.length, requests: h.requests, nativeClicks: h.nativeClicks, errors: h.errors,
        rules: snapshot.priorityRules.exactAlertNames };
    } finally { frame.remove(); }
  }).toString()})(${JSON.stringify(source)})`);
  assert.equal(result.writes, 3);
  assert.equal(result.requests, 0);
  assert.equal(result.nativeClicks, 0);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.rules, ['one.alert']);
  console.log('Priority UI browser error regressions passed (partial initial/final repaint, native retry, stale context and dual faults).');
};
