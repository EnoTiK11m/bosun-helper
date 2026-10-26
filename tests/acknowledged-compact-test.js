'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const context = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/bosun/acknowledged-compact.js'), 'utf8'), context);
const create = context.BosunHelperAcknowledgedCompact.createAcknowledgedCompact;

function fixture() {
  const trace = [];
  const root = { isConnected: true }, heading = {}, panel = { isConnected: true, closest: () => h.root };
  const children = [{ heading: { id: '1' }, name: 'priority', priority: true },
    { heading: { id: '2' }, name: 'ordinary', priority: false }];
  const record = { children: [{ id: '1', key: 'k1' }, { id: '2', key: 'k2' }] };
  const snapshot = { alertDataIndexReady: true, acknowledgedPriorityIndex: {}, latestAlertsPayload: {},
    priorityRuleIdentityIndex: { childrenBySection: new Map([['Acknowledged', new Map([
      ['1', { name: 'priority' }], ['2', { name: 'ordinary' }]])]]) },
    modelGroupSnapshotIndexes: { Acknowledged: new Map([['1,2', record]]) },
    alertsPayloadApplyVersion: 1, alertMarkerIndexGeneration: 2 };
  const h = { root, heading, panel, children, settings: { version: 1 }, collapsed: true, enabled: true,
    roots: [root], snapshot, record, identity: { section: 'Acknowledged', children: record.children },
    beforeClassify() {}, onResolve() {}, onRead() {}, parent: panel };
  const options = { document: { querySelectorAll(selector) { trace.push(['query', selector]); return h.roots; } },
    Map, Set, state: { get settingsSnapshot() { return h.settings; }, get acknowledgedCollapseEnabled() { return h.collapsed; } },
    snapshotState: snapshot, priorityApi: { classify(identity, settings) {
      assert.equal(settings, h.capturedSettings || h.settings); h.beforeClassify(); return { priority: identity.alertName === 'priority' };
    } }, groupIdentityApi: { read() { h.onRead(); return h.identity; } },
    getAcknowledgedRoot: () => h.root, getPanelHeading: () => h.heading, getGroupChildPanels: () => h.children,
    findParentGroupPanelForChild: () => h.parent,
    resolvePriorityActionName(child) { h.onResolve(); return child.name; },
    resolveChildIndexedState: child => ({ priority: child.priority }), getPanelIdFromHeading: heading => heading.id,
    getChildHeading: child => child.heading, isFeatureEnabled: () => h.enabled,
    isDashboardEnhancementsPage: () => false,
    ACKNOWLEDGED_COLLAPSED_CLASS: 'compact', ACKNOWLEDGED_CONTROLS_ID: 'controls', ACKNOWLEDGED_HEADER_ROW_CLASS: 'header',
    HIDDEN_CLASS: 'silenced', setExtensionClass: (...args) => trace.push(['class', ...args]),
    clearOwnedElements: selector => trace.push(['elements', selector]), clearOwnedClass: name => trace.push(['clear', name]) };
  h.options = options;
  h.api = create(options);
  assert.deepEqual(trace, [], 'Factory must remain inert');
  h.trace = trace;
  return h;
}
let h = fixture();
let result = h.api.readAcknowledgedCompactState(h.panel, new Map());
assert.equal(result.record, h.record);
assert.equal(result.children, h.children);
assert.deepEqual(Array.from(result.priorities), [true, false]);
for (const [count, expected] of [[1, '1 приоритетный'], [2, '2 приоритетных'], [11, '11 приоритетных'], [21, '21 приоритетный'], [111, '111 приоритетных']]) {
  assert.equal(h.api.formatAcknowledgedPriorityCount(count), expected);
}
let rejected = 0;
function rejects(change) {
  const h = fixture(); change(h);
  assert.equal(h.api.readAcknowledgedCompactState(h.panel, new Map()), null);
  rejected++;
}
rejects(h => { h.snapshot.alertDataIndexReady = false; });
for (const name of ['acknowledgedPriorityIndex', 'modelGroupSnapshotIndexes', 'priorityRuleIdentityIndex']) {
  rejects(h => { h.snapshot[name] = null; });
}
rejects(h => { h.enabled = false; });
rejects(h => { h.root.isConnected = false; });
rejects(h => { h.panel.isConnected = false; });
rejects(h => { h.roots.push({}); });
rejects(h => { h.parent = {}; });
rejects(h => { h.children[0].name = ''; });
rejects(h => { h.children[0].heading.id = ''; });
rejects(h => { h.children[0].priority = false; });
rejects(h => { h.snapshot.modelGroupSnapshotIndexes.Acknowledged.clear(); });
for (const mutate of [
  h => { h.snapshot.latestAlertsPayload = {}; }, h => { h.settings = {}; },
  h => { h.snapshot.alertsPayloadApplyVersion++; }, h => { h.snapshot.alertMarkerIndexGeneration++; },
  h => { h.snapshot.modelGroupSnapshotIndexes = {}; }, h => { h.root = { isConnected: true }; },
  h => { h.heading = {}; }, h => { h.roots.push({}); }
]) rejects(h => {
  h.capturedSettings = h.settings;
  let once = false;
  h.beforeClassify = () => { if (!once) { once = true; mutate(h); } };
});
h = fixture(); h.children = [];
result = h.api.readAcknowledgedCompactState(h.panel, new Map());
assert.equal(result.record, h.record);
assert.deepEqual(Array.from(result.priorities), [true, false]);
for (const change of [
  h => { h.identity = null; }, h => { h.identity.rejected = true; },
  h => { h.identity.section = 'NeedAck'; }, h => { h.identity.children = []; },
  h => { h.identity.children = [{ id: 1, key: 'k1' }]; },
  h => { h.identity.children = [{ id: '1', key: 1 }]; },
  h => { h.identity.children = [{ id: '1', key: 'wrong' }, { id: '2', key: 'k2' }]; },
  h => { h.onRead = () => { throw Error('synthetic model failure'); }; },
  h => { h.onRead = () => { h.children = [{ heading: { id: '1' } }]; }; },
  h => { h.snapshot.priorityRuleIdentityIndex.childrenBySection.clear(); }
]) rejects(h => { h.children = []; change(h); });
h = fixture();
h.beforeClassify = () => { throw Error('synthetic classify failure'); };
assert.throws(() => h.api.readAcknowledgedCompactState(h.panel, new Map()), /synthetic classify/);
h = fixture(); h.roots = [];
assert.equal(h.api.applyAcknowledgedCollapse(), undefined);
assert.deepEqual(h.trace.slice(-3), [['elements', '#controls'], ['clear', 'header'], ['clear', 'compact']]);
console.log(`Acknowledged compact tests passed (${rejected} fail-open cases, live state/generations, references, model errors and cleanup).`);
