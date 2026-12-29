'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../src/bosun/dom-observers.js'), 'utf8');
const context = {};
vm.runInNewContext(source, context);
const create = context.BosunHelperDomObservers.createDomObserverOwner;
const calls = [], observers = [];
let desired = new Map(), failObserve = null, failRoot = null, failGet = false;
class Observer {
  constructor(callback) { this.callback = callback; this.id = observers.length; observers.push(this); }
  observe(root, options) {
    calls.push(['observe', this.id, root.id, JSON.parse(JSON.stringify(options))]);
    if (root === failObserve) throw Error('synthetic observe failure');
    this.root = root;
  }
  disconnect() { calls.push(['disconnect', this.id, this.root.id]); this.root = null; }
}
const batches = [];
const processMutations = (...args) => { batches.push(args); if (args[0] === 'fail') throw Error('synthetic callback failure'); };
const owner = create({ Map, MutationObserver: Observer,
  getDesiredRoots() { if (failGet) throw Error('synthetic getter failure'); return desired; },
  processMutations, onRootObserved(root) { calls.push(['root', root.id]); if (root === failRoot) throw Error('synthetic root failure'); } });
assert.equal(observers.length, 0, 'Factory must remain inert');
const body = { id: 'body' }, a = { id: 'a' }, b = { id: 'b' }, c = { id: 'c' };
let discoveries = 0;
owner.observeDiscovery(() => {
  assert.equal(observers.length, 1, 'Discovery root must be read after observer construction');
  return body;
}, () => { discoveries++; });
assert.deepEqual(calls[0], ['observe', 0, 'body', { childList: true, subtree: true }]);
observers[0].callback([]);
assert.equal(discoveries, 1);
desired = new Map([['NeedAck', a], ['Acknowledged', b]]);
owner.sync();
assert.deepEqual(calls.filter(c => c[0] === 'root'), [['root', 'a'], ['root', 'b']]);
assert.deepEqual(calls[1][3], { childList: true, characterData: true, subtree: true, attributes: true,
  attributeOldValue: true, attributeFilter: ['class', 'ts-ack-group', 'ts-ack-item'] });
const beforeRepeat = calls.length;
owner.sync();
assert.equal(calls.length, beforeRepeat, 'Repeated sync must preserve observer instances');
assert.equal(observers[1].callback, processMutations);
const batch = [{ type: 'attributes' }];
observers[1].callback(batch, observers[1]);
assert.equal(batches[0][0], batch);
assert.equal(batches[0][1], observers[1]);
assert.throws(() => observers[1].callback('fail'), /synthetic callback/);
desired = new Map([['NeedAck', c], ['Acknowledged', b]]);
owner.sync();
assert.deepEqual(calls.slice(beforeRepeat, beforeRepeat + 2).map(c => c.slice(0, 3)),
  [['disconnect', 1, 'a'], ['observe', 3, 'c']]);
assert.equal(observers[2].root, b, 'Unchanged root must retain its observer');
failGet = true;
assert.throws(owner.sync, /synthetic getter/);
assert.equal(observers[3].root, c, 'Getter failure must preserve existing registrations');
failGet = false;
failObserve = a;
desired = new Map([['NeedAck', a], ['Acknowledged', b]]);
assert.throws(owner.sync, /synthetic observe/);
assert.equal(observers[3].root, null, 'Replacement disconnect must precede failing observe');
failObserve = null;
owner.sync();
assert.equal(observers[5].root, a, 'Failed registration must be retried');
failRoot = c;
desired = new Map([['NeedAck', c], ['Acknowledged', b]]);
assert.throws(owner.sync, /synthetic root/);
const countAfterRootFailure = observers.length;
owner.sync();
assert.equal(observers.length, countAfterRootFailure, 'Registration survives post-observe hook failure');
failRoot = null;
desired = new Map();
owner.sync();
assert.equal(observers.filter(o => o.root && o.root !== body).length, 0, 'Route leave disconnects scoped roots');
assert.equal(observers[0].root, body, 'Discovery remains document-owned');
desired = new Map([['NeedAck', a], ['Acknowledged', a]]);
owner.sync();
assert.equal(observers.filter(o => o.root === a).length, 2, 'Section keys must remain independent even for the same root');
const other = create({ Map, MutationObserver: Observer, getDesiredRoots: () => new Map(), processMutations,
  onRootObserved() {} });
other.sync();
assert.equal(observers.filter(o => o.root === a).length, 2, 'Owners must not share state');
owner.observeDiscovery(() => { throw Error('repeated discovery attached'); }, () => {});
owner.disconnect();
owner.disconnect();
assert.equal(observers.filter(o => o.root).length, 0, 'Suspend detaches discovery and both sections');
owner.observeDiscovery(() => body, () => { discoveries++; });
owner.sync();
assert.equal(observers.filter(o => o.root).length, 3, 'Resume registers one observer per active root');
owner.disconnect();
console.log('DOM observer owner tests passed (live roots, identity, order, independent owners and partial errors).');

function processorFixture() {
  const h = { trace: [], dashboard: true, action: false, fail: '', error: Error('synthetic processor failure'),
    window: { location: { href: 'https://fixture.invalid/' } }, state: { lastKnownUrl: 'https://fixture.invalid/' },
    features: new Set(['checkboxImprovements', 'singleAlertAge']), expected: new WeakMap(), nodes: new Set(),
    mount: { root: null }, controls: null, problem: {}, onCapture() {} };
  const record = name => { h.trace.push(name); if (h.fail === name) throw h.error; };
  const node = kind => {
    const classes = new Set(); classes.contains = classes.has.bind(classes);
    return { nodeType: 1, id: kind, classList: classes, closest: () => null,
      matches: selector => selector === '.panel' ? kind === 'panel' : selector.startsWith('.container, .panel'),
      querySelector: () => null };
  };
  h.panel = node('panel'); h.list = node('list'); h.root = node('root');
  h.root.contains = target => target === h.panel || target === h.list;
  h.root.querySelector = selector => selector === ':scope > .panel-group' ? h.list : null;
  const constants = Object.fromEntries(['ACKNOWLEDGED_CONTROLS_ID', 'TOP_BAR_ID', 'TOGGLE_ID', 'OLD_NO_NOTE_ICON_CLASS',
    'HAS_NOTE_ICON_CLASS', 'PRIORITY_MARKER_CLASS', 'SILENCED_BADGE_CLASS', 'COPY_BUTTON_CLASS', 'COPY_ALL_BUTTON_CLASS',
    'COPY_LAST_ACTION_BUTTON_CLASS', 'LAST_ACTION_LINK_CLASS', 'LAST_ACTION_TIME_TEXT_CLASS', 'GRAFANA_QUERY_BUTTON_CLASS',
    'PRIORITY_ACTION_CLASS'].map(name => [name, name.toLowerCase()]));
  h.api = context.BosunHelperDomObservers.createMutationProcessor({ ...constants,
    window: h.window, document: { body: {}, getElementById: () => h.controls }, Set, state: h.state,
    expectedExtensionClassStates: h.expected, expectedExtensionClassNodes: h.nodes,
    singleAlertAgeApi: { isSynchronizedMutationNode: () => false, isManagedNode: () => false, isDebugEnabled: () => true,
      diagnostics: { repaint: phase => record('repaint:' + phase) }, refresh: () => record('age'),
      captureAgeReset(mutation, details) { record('capture'); h.onCapture(); h.captureDetails = details; return h.problem; },
      completeAgeReset(problem, repaint) { assert.equal(problem, h.problem); assert.equal(repaint, true); record('complete'); } },
    pageUtils: { ensureDashboardGroupCheckboxHitAreaGuards: () => record('guard') },
    uniqueNodes: nodes => [...new Set(nodes.filter(Boolean))],
    isDashboardEnhancementsPage: () => h.dashboard, isActionPage: () => h.action,
    isFeatureEnabled: name => h.features.has(name),
    markUserActivity: () => record('activity'), resetNeedAckSoundBaseline: () => record('baseline'),
    handleRouteChange: () => record('route'), getNeedsAckRoot: () => { record('root'); return h.root; },
    scheduleRefresh(options) { assert.equal(options.skipSingleAlertAge, true); record('ui'); },
    scheduleAlertsDataRefresh: () => record('data'), syncScopedDomObservers: () => record('sync'),
    getAcknowledgedControlsMount: () => { record('mount'); return h.mount; } });
  assert.deepEqual(h.trace, [], 'Processor construction must not call its live dependencies');
  h.mutation = { type: 'childList', target: h.list, addedNodes: [h.panel], removedNodes: [] };
  return h;
}
let p = processorFixture();
p.api.processMutations([p.mutation]);
assert.deepEqual(p.trace, ['guard', 'root', 'capture', 'repaint:start', 'age', 'repaint:end', 'ui', 'complete', 'data']);
assert.deepEqual({ ...p.captureDetails }, { consideredOwn: false, repaint: true });
p.trace.length = 0;
p.api.processMutations([p.mutation]);
assert.equal(p.trace.filter(value => value === 'data').length, 1, 'Sequential batches must preserve independent decisions');
p = processorFixture();
p.panel.classList.add('owned'); p.expected.set(p.panel, new Map([['owned', true]])); p.nodes.add(p.panel);
p.api.processMutations([{ type: 'attributes', attributeName: 'class', oldValue: '', target: p.panel }]);
assert.deepEqual(p.trace, ['root'], 'Own class changes must not request UI/data/debug work');
assert.equal(p.nodes.size, 0); assert.equal(p.expected.has(p.panel), false);
p = processorFixture();
p.window.location.href += '?changed'; p.fail = 'route';
p.expected.set(p.panel, new Map()); p.nodes.add(p.panel);
assert.throws(() => p.api.processMutations([]), error => error === p.error);
assert.equal(p.state.lastKnownUrl, p.window.location.href, 'URL write must precede route callback failure');
assert.deepEqual(p.trace, ['activity', 'baseline', 'route']);
assert.equal(p.nodes.size, 1, 'Route failure must preserve previous partial cleanup contract');
p.fail = ''; p.trace.length = 0; p.api.processMutations([]);
assert.equal(p.nodes.size, 0, 'A following batch can perform cleanup');
p = processorFixture(); p.fail = 'capture'; p.expected.set(p.panel, new Map()); p.nodes.add(p.panel);
assert.throws(() => p.api.processMutations([p.mutation]), error => error === p.error);
assert.equal(p.nodes.size, 1); assert.equal(p.trace.includes('ui'), false); assert.equal(p.trace.includes('data'), false);
p = processorFixture(); p.onCapture = () => p.features.delete('singleAlertAge');
p.api.processMutations([p.mutation]);
assert.equal(p.trace.includes('age'), false, 'Feature change during callback must remain live');
assert.equal(p.trace.includes('ui'), true);
p = processorFixture(); p.dashboard = false;
p.expected.set(p.panel, new Map()); p.nodes.add(p.panel); p.api.processMutations([p.mutation]);
assert.equal(p.nodes.size, 0); assert.deepEqual(p.trace, [], 'Unsupported route only clears expected state');
p = processorFixture(); p.api.processDiscoveryMutations([]);
assert.deepEqual(p.trace, ['sync', 'mount']);
p.trace.length = 0; p.mount = { root: p.root, parent: {}, bound: false };
p.api.processDiscoveryMutations([]);
assert.deepEqual(p.trace, ['sync', 'mount', 'ui'], 'Header drift must repaint without fetching');
p.trace.length = 0; p.controls = { parentElement: p.mount.parent };
p.api.processDiscoveryMutations([]);
assert.deepEqual(p.trace, ['sync', 'mount'], 'A current header must remain idle');
p.trace.length = 0; p.window.location.href += '?discovery';
p.api.processDiscoveryMutations([]);
assert.deepEqual(p.trace, ['activity', 'baseline', 'route', 'mount']);
assert.equal(p.state.lastKnownUrl, p.window.location.href);
p.trace.length = 0; p.state.lastKnownUrl = p.window.location.href;
p.api.processMutations([]);
assert.deepEqual(p.trace, ['root'], 'External URL synchronization must not trigger duplicate route handling');
console.log('Mutation processor tests passed (callback order, live route/features, shared class state, discovery drift and partial errors).');
