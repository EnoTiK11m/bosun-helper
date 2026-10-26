'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const context = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/bosun/priority-ui.js'), 'utf8'), context);
const create = context.BosunHelperPriorityUi.createPriorityUi;
const plain = value => JSON.parse(JSON.stringify(value));
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function fixture() {
  const h = { buttons: [], writes: [], errors: [], trace: [], starts: 0, connected: true, section: 'NeedAck',
    name: 'synthetic.alert', subjectPresent: true, enabled: true, renderFault: false, groups: [] };
  h.snapshot = { preferences: { priorityRuleAction: true }, priorityRules: { exactAlertNames: [] } };
  h.stored = h.snapshot;
  h.index = { alertDataIndexReady: true, acknowledgedPriorityIndex: {} };
  const element = tag => ({ tag, dataset: {}, attributes: {}, listeners: {}, textContent: '',
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener(name, callback) { this.listeners[name] = callback; },
    remove() { h.buttons = h.buttons.filter(button => button !== this); } });
  h.title = { markers: [], closest: () => h.heading, get firstChild() { return this.markers[0] || null; },
    querySelectorAll() { return [...this.markers]; },
    insertBefore(node) { this.markers.unshift(node); node.remove = () => { this.markers = this.markers.filter(item => item !== node); }; } };
  h.heading = { querySelectorAll: () => [...h.buttons], querySelector: () => h.title };
  h.panel = { heading: h.heading };
  h.root = { contains: panel => h.connected && panel === h.panel };
  h.subject = { parentElement: { querySelector: () => null }, insertAdjacentElement(position, button) {
    assert.equal(position, 'afterend'); h.buttons.push(button);
  } };
  const store = { async start() { h.starts++; if (h.startError) throw h.startError; if (h.startGate) await h.startGate.promise; },
    getSnapshot: () => h.stored,
    async update(patch) { h.writes.push(plain(patch)); if (h.updateError) throw h.updateError;
      if (h.updateGate) await h.updateGate.promise;
      h.stored = h.snapshot = { ...h.stored, priorityRules: { exactAlertNames: patch['priorityRules.exactAlertNames'] } };
    } };
  h.api = create({ document: { createElement: tag => { h.trace.push(['create', tag]); return element(tag); } }, Map,
    snapshotState: h.index, settingsStore: store, state: { get settingsSnapshot() { return h.snapshot; } },
    PRIORITY_ACTION_CLASS: 'priority-action', PRIORITY_ROW_CLASS: 'priority-row', PRIORITY_MARKER_CLASS: 'priority-marker',
    NO_SELECT_CLASS: 'no-select', GRAFANA_QUERY_BUTTON_CLASS: 'grafana', COPY_BUTTON_CLASS: 'copy',
    setExtensionClass: (...args) => h.trace.push(['class', ...args]),
    getNeedsAckRoot: () => h.section === 'NeedAck' ? h.root : null,
    getAcknowledgedRoot: () => h.section === 'Acknowledged' ? h.root : null,
    getChildAlertPanels(root) { if (h.renderFault) throw Error('synthetic render failure'); return root === h.root ? [h.panel] : []; },
    getPanelIdFromHeading: () => '1', getChildHeading: panel => panel.heading,
    resolvePriorityActionName: (panel, root, section, counts) => h.connected && root === h.root && counts.get('1') === 1 ? h.name : '',
    clearToolbarStatus(source) { h.trace.push(['clear', source]); if (h.failFinally) h.renderFault = true; },
    handleSettingsWriteError: (key, error) => h.errors.push([key, error.message]),
    clearOwnedElements(selector) { h.trace.push(['cleanup', selector]); h.buttons = []; },
    getGroupPanels: () => h.groups, getPanelHeading: group => group.heading,
    getChildSubjectNode: () => h.subjectPresent ? h.subject : null, isFeatureEnabled: () => h.enabled,
    resolveChildIndexedState: () => ({ priority: true }), resolveGroupPriority: () => true,
    applyAcknowledgedCollapse: () => h.trace.push(['compact']) });
  assert.deepEqual(h.trace, [], 'Factory must remain inert');
  h.element = element;
  return h;
}

(async () => {
  let h = fixture();
  h.api.ensurePriorityActions();
  assert.equal(h.buttons.length, 1);
  assert.equal(h.buttons[0].dataset.alertName, h.name);
  h.buttons.push(h.element('button'));
  h.api.ensurePriorityActions();
  assert.equal(h.buttons.length, 1, 'Duplicate actions must be removed');
  h.api.ensurePriorityMarker(h.title, false, true);
  assert.equal(h.title.markers.length, 1);
  assert.equal(h.title.markers[0].attributes.role, 'img');
  assert.equal(h.title.markers[0].textContent, '⚑');
  h.api.ensurePriorityMarker(h.title, false, true);
  assert.equal(h.title.markers.length, 1);
  h.api.ensurePriorityMarker(h.title, false, false);
  assert.equal(h.title.markers.length, 0);
  h.api.applyPriorityMarkers();
  assert.equal(h.title.markers.length, 1);
  assert.deepEqual(h.trace.at(-1), ['compact'], 'Compact must reconcile after all Priority rendering');
  h.enabled = false;
  h.api.applyPriorityMarkers();
  assert.equal(h.title.markers.length, 0);
  assert.equal(h.buttons.length, 1, 'Action preference remains independent of Priority feature');
  h.snapshot.preferences.priorityRuleAction = false;
  h.api.ensurePriorityActions();
  assert.equal(h.buttons.length, 0);

  h = fixture(); h.startGate = deferred(); h.api.ensurePriorityActions();
  const pending = h.api.updatePriorityRuleFromRow(h.panel, h.name, false);
  assert.equal(h.buttons[0].disabled, true);
  await h.api.updatePriorityRuleFromRow(h.panel, h.name, false);
  assert.equal(h.starts, 1, 'Concurrent commands must not start another operation');
  h.startGate.resolve(); await pending;
  assert.deepEqual(h.writes, [{ 'priorityRules.exactAlertNames': ['synthetic.alert'] }]);
  assert.equal(h.buttons[0].disabled, false);
  await h.api.updatePriorityRuleFromRow(h.panel, h.name, false);
  assert.equal(h.writes.length, 1, 'Existing rule must not cause a redundant write');
  await h.api.updatePriorityRuleFromRow(h.panel, h.name, true);
  assert.deepEqual(h.writes.at(-1), { 'priorityRules.exactAlertNames': [] });

  for (const change of [h => { h.connected = false; }, h => { h.name = 'changed.alert'; },
    h => { h.stored = { ...h.stored, preferences: { priorityRuleAction: false } }; }]) {
    h = fixture(); h.startGate = deferred();
    const pending = h.api.updatePriorityRuleFromRow(h.panel, h.name, false);
    change(h); h.startGate.resolve(); await pending;
    assert.equal(h.writes.length, 0, 'Context/preference must be rechecked after await');
  }
  for (const key of ['startError', 'updateError']) {
    h = fixture(); h[key] = Error('synthetic storage failure');
    await h.api.updatePriorityRuleFromRow(h.panel, h.name, false);
    assert.deepEqual(h.errors, [['priorityRules.exactAlertNames', 'synthetic storage failure']]);
    h[key] = null;
    await h.api.updatePriorityRuleFromRow(h.panel, h.name, false);
    assert.equal(h.buttons[0].disabled, false, 'Storage failure must release pending guard');
  }
  h = fixture(); h.updateGate = deferred();
  const first = h.api.updatePriorityRuleFromRow(h.panel, h.name, false);
  await Promise.resolve(); await Promise.resolve();
  const other = fixture();
  await other.api.updatePriorityRuleFromRow(other.panel, other.name, false);
  assert.equal(other.writes.length, 1, 'Factories must not share pending state');
  h.updateGate.resolve(); await first;

  // Характеризация прежнего fault path: initial repaint находится до try/finally.
  h = fixture(); h.renderFault = true;
  await assert.rejects(h.api.updatePriorityRuleFromRow(h.panel, h.name, false), /synthetic render/);
  h.renderFault = false;
  await h.api.updatePriorityRuleFromRow(h.panel, h.name, false);
  assert.equal(h.starts, 0, 'Mechanical move must preserve the pre-existing initial-render lock');
  h = fixture(); h.failFinally = true;
  await assert.rejects(h.api.updatePriorityRuleFromRow(h.panel, h.name, false), /synthetic render/);
  h.failFinally = false; h.renderFault = false;
  await h.api.updatePriorityRuleFromRow(h.panel, h.name, false);
  assert.equal(h.starts, 2, 'Finally repaint failure must not leave the guard locked');
  console.log('Priority UI tests passed (DOM/marker order, async concurrency, stale context, storage errors, independent owners and preserved render faults).');
})().catch(error => { console.error(error); process.exitCode = 1; });
