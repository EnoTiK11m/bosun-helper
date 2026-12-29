const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.resolve(__dirname, '..');
const bosunScripts = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')).content_scripts[0].js;
assert.strictEqual(bosunScripts.filter((file) => file === 'src/bosun/priority-alerts.js').length, 1);
assert.ok(
  bosunScripts.indexOf('src/bosun/priority-alerts.js') < bosunScripts.indexOf('src/bosun/content.js'),
  'Priority classifier must load before Bosun content script'
);

const listeners = {};
const documentStub = {
  readyState: 'loading',
  head: { appendChild() {} },
  body: { querySelector() { return null; } },
  documentElement: {},
  createElement(tag) {
    const children = [];
    const elementListeners = {};
    return {
      tagName: String(tag).toUpperCase(),
      style: {},
      dataset: {},
      className: '',
      innerHTML: '',
      textContent: '',
      value: '',
      children,
      parentElement: null,
      nextElementSibling: null,
      appendChild(child) {
        child.parentElement = this;
        children.push(child);
        return child;
      },
      remove() {},
      focus() {},
      setSelectionRange() {},
      dispatchEvent() {},
      addEventListener(name, fn) {
        (elementListeners[name] ||= []).push(fn);
      },
      __listeners: elementListeners,
      setAttribute() {},
      querySelector() { return null; },
      querySelectorAll() { return []; }
    };
  },
  getElementById() { return null; },
  querySelector() { return null; },
  querySelectorAll() { return []; },
  addEventListener(name, fn) { listeners[name] = fn; }
};

const context = {
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  URL,
  URLSearchParams,
  Map,
  Set,
  WeakMap,
  Date,
  JSON,
  Math,
  Number,
  String,
  Boolean,
  RegExp,
  Array,
  Object,
  Promise,
  document: documentStub,
  window: {
    location: { href: 'https://bosun.example.com/', pathname: '/', search: '', origin: 'https://bosun.example.com' },
    addEventListener() {},
    removeEventListener() {},
    getSelection() { return { toString() { return ''; } }; },
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} }
  },
  chrome: { storage: { local: { get(_keys, cb) { cb({}); }, set() {} } }, runtime: { getURL: (x) => x } },
  fetch: async () => ({ ok: true, json: async () => ({ Groups: { NeedAck: [] } }) }),
  XMLHttpRequest: function () { this.open=()=>{}; this.setRequestHeader=()=>{}; this.send=()=>{ this.status=200; this.responseText='{"Groups":{"NeedAck":[]}}'; this.onload && this.onload(); }; },
  MutationObserver: function () { this.observe=()=>{}; this.disconnect=()=>{}; },
  Event: function(name, init){ this.type=name; Object.assign(this, init||{}); },
  InputEvent: function(name, init){ this.type=name; Object.assign(this, init||{}); },
  navigator: { clipboard: { writeText: async () => {} } },
  requestAnimationFrame: (fn) => { if (typeof fn === 'function') fn(); return 1; },
};
context.globalThis = context;
context.window.window = context.window;
context.window.document = context.document;
context.window.chrome = context.chrome;
context.window.fetch = context.fetch;
context.window.XMLHttpRequest = context.XMLHttpRequest;
context.window.MutationObserver = context.MutationObserver;
context.window.Event = context.Event;
context.window.InputEvent = context.InputEvent;
context.window.navigator = context.navigator;
context.window.requestAnimationFrame = context.requestAnimationFrame;

for (const file of [
  'config.js',
  'src/shared/shared-utils.js',
  'src/settings/settings.js',
  'src/settings/settings-compat.js',
  'src/settings/settings-ui.js',
  'src/shared/diagnostics.js',
  'src/shared/sound.js',
  'src/bosun/alerts-data.js',

  'src/bosun/alert-note-state.js',
  'src/shared/note-ledger.js',
  'src/bosun/single-alert-age.js',
  'src/bosun/needack-baseline.js',
  'src/bosun/needack-severity.js',
  'src/grafana/promql.js',
  'src/grafana/rule-graph-parser.js',
  'src/grafana/bosun-rule-graph.js',
  'src/bosun/page-utils.js',
  'src/shared/styles.js',
  'src/bosun/activity.js',
  'src/bosun/action-templates.js',
  'src/grafana/grafana-handoff.js',
  'src/bosun/new-alert-tracker.js',
  'src/shared/refresh-coordinator.js',
  'src/bosun/priority-alerts.js',
  'src/bosun/last-action.js',
  'src/bosun/copy.js',
  'src/bosun/toolbar-status.js',
  'src/bosun/snapshot-index.js',
  'src/bosun/snapshot-state.js',
  'src/bosun/alert-marker-cache.js',
  'src/bosun/dom-observers.js',
  'src/bosun/acknowledged-compact.js',
  'src/bosun/priority-ui.js',
  'src/bosun/toolbar.js',
  'src/bosun/content.js'
]) {
  const code = fs.readFileSync(path.join(root, file), 'utf8');
  vm.runInNewContext(code, context, { filename: file });
}

const checks = [
  ['shared-utils', !!context.BosunSilenceHiderSharedUtils],
  ['settings', !!context.BosunHelperSettings],
  ['settings-ui', !!context.BosunHelperSettingsUi],
  ['diagnostics', !!context.BosunSilenceHiderDiagnostics],
  ['sound', !!context.BosunSilenceHiderSound],
  ['alerts-data', !!context.BosunSilenceHiderAlertsData],
  ['single-alert-age', !!context.BosunHelperSingleAlertAge],
  ['needack-baseline', !!context.BosunSilenceHiderNeedAckBaseline],
  ['needack-severity', !!context.BosunSilenceHiderNeedAckSeverity],
  ['promql', !!context.BosunHelperPromQL],
  ['page-utils', !!context.BosunSilenceHiderPageUtils],
  ['styles', !!context.BosunSilenceHiderStyles],
  ['activity', !!context.BosunSilenceHiderActivity],
  ['action-templates', !!context.BosunHelperActionTemplates],
  ['grafana-handoff', !!context.BosunHelperGrafanaHandoff],
  ['new-alert-tracker', !!context.BosunHelperNewAlertTracker],
  ['priority-alerts', !!context.BosunHelperPriorityAlerts],
  ['refresh-coordinator', !!context.BosunHelperRefreshCoordinator],
];

const failed = checks.filter(([, ok]) => !ok);
if (failed.length) {
  console.error('FAILED', failed);
  process.exit(1);
}

{
  const fixedNow = Date.parse('2026-08-20T12:00:00Z');
  assert.strictEqual(
    context.BosunHelperSingleAlertAge.SINGLE_ALERT_AGE_DEBUG,
    false,
    'Production single-alert-age diagnostics must be disabled'
  );
  const ageApi = context.BosunHelperSingleAlertAge.createSingleAlertAge({ now: () => fixedNow });
  assert.strictEqual(ageApi.formatAge('2026-08-20T11:17:00Z'), '43m-ago');
  assert.strictEqual(ageApi.formatAge('2026-08-20T10:00:00Z'), '2h-ago');
  assert.strictEqual(ageApi.formatAge('2026-08-18T12:00:00Z'), '2d-ago');
  assert.strictEqual(ageApi.formatAge('invalid'), null);
  assert.strictEqual(ageApi.formatAge('2026-08-20T11:59:15Z'), '1m-ago');
  assert.strictEqual(ageApi.formatAge('2026-08-19T14:00:00Z'), '1d-ago');

  let disabledDebugCalls = 0;
  const quietAgeApi = context.BosunHelperSingleAlertAge.createSingleAlertAge({
    debug: false,
    debugLogger() { disabledDebugCalls += 1; }
  });
  quietAgeApi.update({ Groups: { NeedAck: [], Acknowledged: [] } });
  quietAgeApi.refresh();
  assert.strictEqual(disabledDebugCalls, 0, 'Disabled single-alert-age diagnostics must stay silent');

  const throwingLoggerApi = context.BosunHelperSingleAlertAge.createSingleAlertAge({
    debug: true,
    debugLogger() { throw new Error('simulated diagnostics failure'); }
  });
  assert.doesNotThrow(() => {
    throwingLoggerApi.update({ Groups: { NeedAck: [], Acknowledged: [] } });
    throwingLoggerApi.refresh();
  }, 'Diagnostics failures must not affect single-alert-age behavior');
}

{
  function createAgeHistoryHarness() {
    let currentNow = Date.parse('2026-08-20T12:00:00Z');
    const roots = {
      NeedAck: { panels: [] },
      Acknowledged: { panels: [] }
    };
    const api = context.BosunHelperSingleAlertAge.createSingleAlertAge({
      now: () => currentNow,
      debug: false,
      normalizeChildren: (value) => Array.isArray(value) ? value : [],
      buildGroupKeyFromData: (group) => group.Key || null,
      buildGroupKeyFromDom: (panel) => panel.key || null,
      getRoots: () => [
        { type: 'NeedAck', root: roots.NeedAck },
        { type: 'Acknowledged', root: roots.Acknowledged }
      ],
      getGroupPanels: (root) => root.panels,
      getGroupSubject: (panel) => panel.subject,
      getGroupCountNode: (panel) => panel.countNode,
      getDomChildCount: (panel) => panel.domChildCount || 0,
      hasStrongDomIdentity: (panel) => panel.strong === true
    });
    return {
      api,
      roots,
      setNow(value) { currentNow = value; },
      panel(subject, key = null) {
        return { subject, key, countNode: { textContent: '1 alerts', dataset: {} } };
      },
      group(subject, ago, children = 1, key = null) {
        return {
          Subject: subject,
          Key: key,
          Children: Array.from({ length: children }, (_, index) => ({
            Ago: index === 0 ? ago : '2026-08-20T10:00:00Z'
          }))
        };
      },
      apply(needAck = [], acknowledged = []) {
        api.update({ Groups: { NeedAck: needAck, Acknowledged: acknowledged } });
        api.refresh();
      }
    };
  }

  const history = createAgeHistoryHarness();
  const stable = history.panel('stable');
  history.roots.NeedAck.panels = [stable];
  history.apply([history.group('stable', '2026-08-20T11:17:00Z')]);
  assert.strictEqual(stable.countNode.textContent, '43m-ago');
  assert.strictEqual(history.api.getHistoryStats().entries, 1);

  history.setNow(Date.parse('2026-08-20T12:00:05Z'));
  history.apply([]);
  assert.strictEqual(stable.countNode.textContent, '43m-ago', 'Missing candidate must use the cached timestamp during grace');
  assert.strictEqual(stable.countNode.dataset.bosunSingleAlertAgeDecision, 'preserve-last-valid-match');
  for (let index = 0; index < 25; index += 1) history.api.refresh();
  assert.strictEqual(history.api.getHistoryStats().entries, 1, 'Repeated missing snapshots must not grow history');

  history.apply([]);
  assert.strictEqual(stable.countNode.textContent, '43m-ago', 'Second missing snapshot must remain inside grace');
  history.apply([]);
  assert.strictEqual(stable.countNode.textContent, '1 alerts', 'Expired snapshot grace must restore the counter');
  assert.strictEqual(history.api.getHistoryStats().entries, 0, 'Expired snapshot grace must clear history');

  history.apply([history.group('stable', '2026-08-20T10:00:00Z')]);
  assert.strictEqual(stable.countNode.textContent, '2h-ago', 'Recovered snapshot must replace cached age');

  history.roots.NeedAck.panels = [];
  history.api.refresh();
  assert.strictEqual(history.api.getHistoryStats().entries, 0, 'Removed panels must clear history');
  history.roots.NeedAck.panels = [stable];
  history.apply([]);
  assert.strictEqual(stable.countNode.textContent, '1 alerts', 'Removed panel history must not be restored');

  const fresh = history.panel('stable');
  history.roots.NeedAck.panels = [fresh];
  history.apply([]);
  assert.strictEqual(fresh.countNode.textContent, '1 alerts', 'History must not transfer to a new panel');

  const multiHistory = createAgeHistoryHarness();
  const changingCount = multiHistory.panel('changing count');
  multiHistory.roots.NeedAck.panels = [changingCount];
  multiHistory.apply([multiHistory.group('changing count', '2026-08-20T11:17:00Z')]);
  multiHistory.apply([multiHistory.group('changing count', '2026-08-20T11:17:00Z', 2)]);
  assert.strictEqual(changingCount.countNode.textContent, '2 alerts');
  assert.strictEqual(multiHistory.api.getHistoryStats().entries, 0, 'Multi-alert groups must clear single history');
  multiHistory.apply([]);
  assert.strictEqual(changingCount.countNode.textContent, '2 alerts', 'Cleared single history must not return');

  const ambiguousHistory = createAgeHistoryHarness();
  const ambiguousPanel = ambiguousHistory.panel('duplicate');
  ambiguousHistory.roots.Acknowledged.panels = [ambiguousPanel];
  ambiguousHistory.apply([], [ambiguousHistory.group('duplicate', '2026-08-20T11:17:00Z')]);
  ambiguousHistory.apply([], [
    ambiguousHistory.group('duplicate', '2026-08-20T11:17:00Z'),
    ambiguousHistory.group('duplicate', '2026-08-20T10:00:00Z')
  ]);
  assert.strictEqual(ambiguousPanel.countNode.textContent, '1 alerts');
  assert.strictEqual(ambiguousHistory.api.getHistoryStats().entries, 0, 'Ambiguous match must clear history');
  ambiguousHistory.apply([], []);
  assert.strictEqual(ambiguousPanel.countNode.textContent, '1 alerts');

  const identityHistory = createAgeHistoryHarness();
  const reusedPanel = identityHistory.panel('old identity');
  identityHistory.roots.NeedAck.panels = [reusedPanel];
  identityHistory.apply([identityHistory.group('old identity', '2026-08-20T11:17:00Z')]);
  reusedPanel.subject = 'new identity';
  identityHistory.apply([]);
  assert.strictEqual(reusedPanel.countNode.textContent, '1 alerts', 'History must not survive a panel identity change');
  assert.strictEqual(identityHistory.api.getHistoryStats().entries, 0);

  const strongIdentityHistory = createAgeHistoryHarness();
  const strongPanel = strongIdentityHistory.panel('same subject', 'key-a');
  strongPanel.strong = true;
  strongIdentityHistory.roots.NeedAck.panels = [strongPanel];
  strongIdentityHistory.apply([
    strongIdentityHistory.group('same subject', '2026-08-20T11:17:00Z', 1, 'key-a')
  ]);
  strongPanel.key = 'key-b';
  strongIdentityHistory.apply([]);
  assert.strictEqual(strongPanel.countNode.textContent, '1 alerts', 'Strong identity changes must invalidate history');
  assert.strictEqual(strongIdentityHistory.api.getHistoryStats().entries, 0);

  const timedHistory = createAgeHistoryHarness();
  const timedPanel = timedHistory.panel('timed grace');
  timedHistory.roots.NeedAck.panels = [timedPanel];
  timedHistory.apply([timedHistory.group('timed grace', '2026-08-20T11:17:00Z')]);
  timedHistory.setNow(Date.parse('2026-08-20T12:00:16Z'));
  timedHistory.apply([]);
  assert.strictEqual(timedPanel.countNode.textContent, '1 alerts', 'Expired time grace must restore the counter');
}

assert.ok(context.BosunHelperActionTemplates.DEFAULT_TEMPLATES.note.length > 0);
assert.ok(context.BosunHelperActionTemplates.DEFAULT_TEMPLATES.ack.length > 0);
assert.strictEqual(context.BosunHelperActionTemplates.DEFAULT_TEMPLATES.note.at(-1), 'сдано в ');
assert.deepStrictEqual(Array.from(context.BosunHelperActionTemplates.DEFAULT_TEMPLATES.close), []);
assert.strictEqual(context.BosunHelperActionTemplates.MAX_TEMPLATES_PER_TYPE, 50);
assert.strictEqual(context.BosunHelperActionTemplates.MAX_TEMPLATE_LENGTH, 500);

{
  const originalSearch = context.window.location.search;
  const originalQuerySelector = documentStub.querySelector;
  const originalQuerySelectorAll = documentStub.querySelectorAll;
  let currentTextarea = documentStub.createElement('textarea');
  let templateWrap = null;
  const textareaParent = {
    insertBefore(node, textarea) {
      templateWrap = node;
      node.parentElement = this;
      node.nextElementSibling = textarea;
    }
  };
  currentTextarea.parentElement = textareaParent;
  currentTextarea.offsetParent = {};
  context.window.location.search = '?type=note';
  documentStub.querySelector = (selector) => selector === '.bosun-action-templates' ? templateWrap : null;
  documentStub.querySelectorAll = (selector) => selector === 'textarea' ? [currentTextarea] : [];

  const templates = context.BosunHelperActionTemplates.createActionTemplates({
    isActionPage: () => true,
    templatesByType: { note: ['template'] }
  });
  templates.refresh();
  const button = templateWrap.children[1].children[0];
  const detachedTextarea = currentTextarea;
  currentTextarea = documentStub.createElement('textarea');
  currentTextarea.parentElement = textareaParent;
  currentTextarea.offsetParent = {};
  templateWrap.nextElementSibling = currentTextarea;
  button.__listeners.click[0]({ preventDefault() {}, stopPropagation() {} });

  assert.strictEqual(detachedTextarea.value, '', 'Detached action textarea must not be updated');
  assert.strictEqual(currentTextarea.value, 'template', 'Template must target the current action textarea');

  context.window.location.search = originalSearch;
  documentStub.querySelector = originalQuerySelector;
  documentStub.querySelectorAll = originalQuerySelectorAll;
}

{
  const originalSearch = context.window.location.search;
  const originalQuerySelector = documentStub.querySelector;
  const originalQuerySelectorAll = documentStub.querySelectorAll;
  let currentTextarea = documentStub.createElement('textarea');
  let templateWrap = null;
  let storageGets = 0;
  let storedNoteTemplates = ['a|b', 'c'];
  const textareaParent = {
    insertBefore(node, textarea) {
      templateWrap = node;
      node.parentElement = this;
      node.nextElementSibling = textarea;
    }
  };
  currentTextarea.parentElement = textareaParent;
  currentTextarea.offsetParent = {};
  context.window.location.search = '?type=note';
  documentStub.querySelector = (selector) => selector === '.bosun-action-templates' ? templateWrap : null;
  documentStub.querySelectorAll = (selector) => selector === 'textarea' ? [currentTextarea] : [];

  const templates = context.BosunHelperActionTemplates.createActionTemplates({
    isActionPage: () => true,
    getStorage: () => ({
      get(_keys, callback) {
        storageGets += 1;
        callback({ bosunActionTemplatesV1: undefined, 'bosunActionTemplatesV1:note': storedNoteTemplates });
      }
    })
  });
  const normalized = templates.normalizeTemplates([
    ...Array.from({ length: 55 }, (_, index) => `template-${index}`),
    'template-0',
    'x'.repeat(context.BosunHelperActionTemplates.MAX_TEMPLATE_LENGTH + 1)
  ]);
  assert.ok(normalized.length <= context.BosunHelperActionTemplates.MAX_TEMPLATES_PER_TYPE);
  assert.ok(normalized.every((item) => item.length <= context.BosunHelperActionTemplates.MAX_TEMPLATE_LENGTH));
  assert.ok(
    normalized.reduce((total, item) => total + item.length, 0) <=
      context.BosunHelperActionTemplates.MAX_TOTAL_TEMPLATE_TEXT_LENGTH
  );
  const totalLimited = templates.normalizeTemplates(
    Array.from({ length: 30 }, (_, index) => `${String(index).padStart(3, '0')}${'x'.repeat(397)}`)
  );
  assert.ok(totalLimited.length < 30, 'Template normalization must enforce the total text limit');
  assert.ok(
    totalLimited.reduce((total, item) => total + item.length, 0) <=
      context.BosunHelperActionTemplates.MAX_TOTAL_TEMPLATE_TEXT_LENGTH
  );

  templates.refresh();
  const firstSignature = templateWrap.dataset.templateSignature;
  templates.destroy();
  storedNoteTemplates = ['a', 'b|c'];
  templates.refresh();
  const secondSignature = templateWrap.dataset.templateSignature;
  assert.strictEqual(storageGets, 2, 'Action templates must reload storage after destroy/SPA return');
  assert.notStrictEqual(firstSignature, secondSignature, 'Template signature must not collide on pipe characters');

  templates.destroy();
  context.window.location.search = originalSearch;
  documentStub.querySelector = originalQuerySelector;
  documentStub.querySelectorAll = originalQuerySelectorAll;
}

{
  let removedKeys = [];
  const now = Date.now();
  const storageItems = {
    bosunGrafanaPendingQueryV1: { query: 'legacy' },
    'bosunGrafanaPendingQueryV2:expired': { query: 'old', createdAt: now - 121000 },
    'bosunGrafanaPendingQueryV2:active': { query: 'current', createdAt: now },
    unrelated: { createdAt: 0 }
  };
  const handoff = context.BosunHelperGrafanaHandoff.createGrafanaHandoff({
    config: {
      grafanaHost: 'grafana.example.com:8443',
      grafanaPanelUrl: 'https://grafana.example.com:8443/d/test?editPanel=1'
    },
    getStorage: () => ({
      get(_keys, callback) { callback(storageItems); },
      remove(keys) { removedKeys = keys; }
    })
  });

  const panelUrl = new URL(handoff.buildPanelUrl('request-id'));
  assert.strictEqual(panelUrl.host, 'grafana.example.com:8443');
  assert.strictEqual(panelUrl.searchParams.get('bosunHelperRequest'), 'request-id');
  handoff.cleanupExpired();
  assert.deepStrictEqual(
    removedKeys.slice().sort(),
    ['bosunGrafanaPendingQueryV1', 'bosunGrafanaPendingQueryV2:expired'].sort(),
    'Grafana cleanup must remove only legacy and expired handoff records'
  );
  handoff.destroy();
}

const alertsDataApi = context.BosunSilenceHiderAlertsData.createAlertsData({
  oldNoNoteMinutes: 0
});

assert.strictEqual(
  alertsDataApi.hasUserComment({ State: { LastAction: { Type: 'Ack', Message: 'ack text', User: 'operator' } } }),
  false
);
assert.strictEqual(
  alertsDataApi.hasUserComment({ State: { LastAction: { Type: 'Note', Message: '   ', User: 'operator' } } }),
  false
);
assert.strictEqual(
  alertsDataApi.hasUserComment({ State: { LastAction: { Type: 'Note', Message: 'user text', User: 'operator', Cancelled: true } } }),
  false
);
assert.strictEqual(
  alertsDataApi.hasUserComment({ State: { LastAction: { Type: 'Note', Message: 'user text', User: 'system' } } }),
  false
);
assert.strictEqual(
  alertsDataApi.hasUserComment({ State: { LastAction: { Type: 'Note', Message: 'user text', User: 'operator' } } }),
  true
);
assert.strictEqual(
  alertsDataApi.hasUserComment({ State: { LastAction: 'Note by akharyunina at 2026/06/08-20:50:36 MSK (1h19m51s ago) : migration note' } }),
  true
);
assert.strictEqual(
  alertsDataApi.hasUserComment({
    State: {
      LastAction: { Type: 'Ack', Message: 'ack', User: 'operator' },
      Actions: [{ Type: 'note', Message: 'earlier user note', User: 'operator' }]
    }
  }),
  true
);
assert.strictEqual(
  alertsDataApi.hasUserComment({
    State: {
      Actions: [{ Type: 'Note', Message: 'automated note', User: 'system' }]
    }
  }),
  false
);
assert.strictEqual(
  alertsDataApi.hasNoteFromActions([
    { type: 'note', message: 'active', user: 'system' }
  ]),
  true
);
assert.strictEqual(
  alertsDataApi.hasNoteFromActions([
    { Type: 'Note', Message: '', User: 'operator' }
  ]),
  true,
  'Bosun Note action must count even when Notify is disabled and Message is empty'
);
assert.strictEqual(
  alertsDataApi.hasNoteFromActions([
    { ActionType: 6, Text: 'legacy Bosun note', User: 'operator' }
  ]),
  true,
  'Numeric ActionNote from older/custom Bosun responses was not recognized'
);
assert.strictEqual(
  alertsDataApi.hasNoteFromActions([
    'Commented On by operator at (2026-01-01): checked'
  ]),
  true,
  'Human-readable Commented On action was not recognized'
);
assert.strictEqual(
  alertsDataApi.hasNoteFromActions([
    { type: 'note', message: 'cancelled', user: 'operator', cancelled: true }
  ]),
  false
);
assert.strictEqual(alertsDataApi.isRetryableError({ status: 503 }), true);
assert.strictEqual(alertsDataApi.isRetryableError({ status: 429 }), true);
assert.strictEqual(alertsDataApi.isRetryableError({ status: 404 }), false);
assert.strictEqual(alertsDataApi.isRetryableError({ code: 'ETIMEDOUT' }), true);

const lastActionNoteIndex = alertsDataApi.rebuildAlertDataIndex({
  Groups: {
    NeedAck: [{
      Subject: 'last-action-note',
      Children: [{
        Ago: '2020-01-01T00:00:00Z',
        State: {
          Id: 777,
          Actions: [],
          LastAction: 'Note by operator at (2026-01-01): checked after reload'
        }
      }]
    }]
  }
}, {
  buildChildMarkerKeyFromData: (child) => `id:${child.State.Id}`,
  buildGroupMarkerKeyFromData: (group) => group.Subject,
  normalizeNeedAckChildren: (children) => children || []
});
assert.strictEqual(lastActionNoteIndex.childHasNoteById.get('777'), true);
assert.strictEqual(lastActionNoteIndex.childOldNoNoteById.get('777'), false);

const emptyLastActionNoteIndex = alertsDataApi.rebuildAlertDataIndex({
  Groups: {
    NeedAck: [{
      Subject: 'empty-last-action-note',
      Children: [{
        Ago: '2020-01-01T00:00:00Z',
        State: {
          Id: 778,
          Actions: [],
          LastAction: 'Note by operator at (2026-01-01):'
        }
      }]
    }]
  }
}, {
  buildChildMarkerKeyFromData: (child) => `id:${child.State.Id}`,
  buildGroupMarkerKeyFromData: (group) => group.Subject,
  normalizeNeedAckChildren: (children) => children || []
});
assert.strictEqual(emptyLastActionNoteIndex.childHasNoteById.get('778'), true);
assert.strictEqual(emptyLastActionNoteIndex.childOldNoNoteById.get('778'), false);

const commentIndex = alertsDataApi.rebuildAlertDataIndex({
  Groups: {
    NeedAck: [
      {
        Subject: 'commented group',
        Children: [
          { Subject: 'without comment', State: { Id: 101, LastAction: { Type: 'Ack', Message: 'ack', User: 'operator' }, Actions: [] } },
          { Subject: 'with comment', State: { Id: 102, LastAction: { Type: 'Note', Message: 'looking', User: 'operator' }, Actions: [{ Type: 'Note', Message: 'looking' }] } }
        ]
      }
    ]
  }
}, {
  buildChildMarkerKeyFromData(child, group) {
    return `g:${group.Subject}|c:${child.Subject}`;
  },
  buildGroupMarkerKeyFromData(group) {
    return `group:${group.Subject}`;
  },
  normalizeNeedAckChildren(raw) {
    if (raw == null) return [];
    return Array.isArray(raw) ? raw : [raw];
  }
});

assert.strictEqual(commentIndex.childHasUserCommentById.get('101'), false);
assert.strictEqual(commentIndex.childHasUserCommentById.get('102'), true);
assert.strictEqual(commentIndex.childHasUserCommentByKey.get('g:commented group|c:without comment'), false);
assert.strictEqual(commentIndex.childHasUserCommentByKey.get('g:commented group|c:with comment'), true);
assert.strictEqual(commentIndex.groupHasAnyUserCommentByKey.get('group:commented group'), true);
assert.strictEqual(commentIndex.groupCountBySubject.get('commented group'), 1);

const severityApi = context.BosunSilenceHiderNeedAckSeverity.createNeedAckSeverity({
  normalizeNeedAckChildren(raw) {
    if (raw == null) return [];
    return Array.isArray(raw) ? raw : [raw];
  }
});

assert.strictEqual(severityApi.parseNeedAckStatusToBucket('Critical'), 'critical');
assert.strictEqual(severityApi.parseNeedAckStatusToBucket('warning-high'), 'warning');
assert.strictEqual(severityApi.parseNeedAckStatusToBucket('normal'), 'normal');
assert.strictEqual(
  severityApi.needAckStableKey({ State: { Id: '42' } }, {}),
  'id:42'
);
assert.strictEqual(
  severityApi.needAckStableKey(
    { AlertKey: 'cpu.high', State: { Tags: 'host=db01' } },
    {}
  ),
  'ak:cpu.high|tags:host=db01'
);
assert.strictEqual(
  severityApi.needAckStableKey(
    { State: { AlertKey: 'cpu.high', Tags: { zone: 'a', host: 'db01' } } },
    {}
  ),
  'ak:cpu.high|tags:host=db01,zone=a'
);
assert.strictEqual(
  severityApi.needAckStableKey(
    { Subject: 'child alert', Ago: '2026-04-23T00:00:00Z' },
    { Subject: 'group alert' }
  ),
  'g:group alert|c:child alert|ago:2026-04-23T00:00:00Z'
);

const promqlApi = context.BosunHelperPromQL;
assert.strictEqual(
  promqlApi.extractPromrasQuery("promras('''metric{label=\"a  b\"}\n  + other''')"),
  'metric{label="a  b"}\n  + other'
);
assert.strictEqual(
  promqlApi.extractPromrasQuery(
    "promras('''sum(rate(http_requests_total[5m])) by (service)''', \"2m\", \"2h\", \"\")"
  ),
  'sum(rate(http_requests_total[5m])) by (service)',
  'Canonical four-argument Bosun promras calls must expose their PromQL'
);
{
  const nativeQuery = 'sum by (host,zone) (synthetic_signal{kind="a b"})';
  const nativeExpr = 'avg(promras(' + JSON.stringify(nativeQuery) + ', "1s", "4s", "")) >= 1';
  assert.equal(promqlApi.extractPromrasQuery(nativeExpr), nativeQuery, 'Public Bosun serializes the first argument with double quotes');
  assert.equal(promqlApi.extractPromrasQuery('promras("up")'), '', 'Double-quoted literals require the actual Bosun arity');
  assert.equal(promqlApi.extractPromrasQuery('promras("up\\q", "1s", "4s", "")'), '', 'Unknown escape sequences do not produce a query');
}
assert.strictEqual(
  promqlApi.extractPromrasQuery(
    "promras('''up''', $step, duration(\"2h\", 1), \"\")"
  ),
  'up',
  'Promras duration arguments may contain variables and balanced nested calls'
);
for (const malformedPromras of [
  "promras('''up''', \"2m\", \"2h\")",
  "promras('''up''', \"2m\", , \"\")",
  "promras('''up''', \"2m\", \"2h\", \"\", \"extra\")",
  "promras('''up''', duration(\"2m\", 1), \"2h\", \"\""
]) {
  assert.strictEqual(
    promqlApi.extractPromrasQuery(malformedPromras),
    '',
    'Malformed or wrong-arity promras tails must fail closed'
  );
}
assert.deepStrictEqual(
  Array.from(promqlApi.parseAlertTags('host="db,primary",env="prod"'), (tag) => ({ ...tag })),
  [
    { name: 'host', value: 'db,primary' },
    { name: 'env', value: 'prod' }
  ]
);
function assertPromOutputFilter(query, tags, rawTags = tags) {
  const transformed = promqlApi.applyAlertTagsToPromQuery(query, rawTags);
  const originalStart = transformed.indexOf(query);
  assert.ok(originalStart >= 0, `Output filtering must preserve the complete original expression: ${query}`);
  assert.strictEqual(transformed.slice(0, originalStart).trim(), '(', 'The original expression must be the complete left operand');
  const suffix = transformed.slice(originalStart + query.length);
  assert.ok(/^\s*\n\s*\)/.test(suffix), 'Wrapper must terminate a possible trailing comment');
  const match = suffix.match(/^\s*\)\s+and\s+on\s*\(([^)]*)\)\s*([\s\S]+)$/);
  assert.ok(match, 'The completed result must be intersected using explicit matching labels');
  assert.deepStrictEqual(match[1].split(',').map(value => value.trim()).sort(), Object.keys(tags).sort());
  assert.ok(match[2].includes('vector(1)'), 'Output filter must use a constant vector');
  for (const [name, value] of Object.entries(tags)) {
    const replacement = String(value).replace(/\$/g, '$$$$');
    assert.ok(match[2].includes(`"${name}", "${promqlApi.escapePromLabelValue(replacement)}"`),
      'Output filter must carry the exact escaped alert value');
  }
  assert.ok(transformed.length <= 16 * 1024, 'Output filter must remain within the handoff limit');
}
for (const [query, tags] of [
  ['metric{host!="db"}', { host: 'web', env: 'prod' }],
  ['sum by (host) (rate(cpu_total[5m]))', { host: 'db' }],
  ['rate(http_requests_total[5m])', { env: 'prod' }],
  ['label_replace(up, "cluster", "prod", "job", ".*")', { cluster: 'prod' }],
  ['label_replace(up, "cluster", "$1", "instance", "(.*)")', { cluster: 'prod' }],
  ['label_join(up, "cluster", "-", "region", "zone")', { cluster: 'prod' }],
  ['sum by (cluster) (label_replace(rate(foo_total[5m]), "cluster", "$1", "instance", "(.*)"))', { cluster: 'prod' }],
  ['label_replace(up, "cluster", "prod", "job", ".*")', { env: 'prod', cluster: 'prod' }],
  ['# label_replace(fake, "env", "x", "source", ".*")\nlabel_replace(up, "cluster", "prod", "job", ".*")', { env: 'prod' }],
  ['count_values("sample_value", temperature)', { sample_value: '7' }],
  ['count_values by (host) ("sample_value", temperature)', { sample_value: '7', host: 'synthetic-host' }],
  ['count_values without (zone) ("sample_value", temperature)', { sample_value: '7', host: 'synthetic-host' }],
  ['count_values("sample_value", temperature) by (host)', { sample_value: '7', host: 'synthetic-host' }],
  ["count_values ( 'sample_value', (temperature + humidity) )", { sample_value: '7' }],
  ['count_values(`sample_value`, temperature)', { sample_value: '7' }],
  ['count_values # output label\n  ( # first argument\n    "sample_value" # destination\n    , rate(temperature{note="escaped \\\"quote\\\""}[5m])\n  )', { sample_value: '7' }],
  ['sum by # grouping comment\n  (host) (up)', { host: 'synthetic-host' }],
  ['sum without # grouping comment\n  (instance) (up)', { host: 'synthetic-host', env: 'prod' }],
  ['sum by \t# first\r\n \t# second\n (host, env) (up)', { host: 'synthetic-host', env: 'prod' }],
  ['sum by # outer\n(host)(max without # inner\n(env)(up))', { host: 'synthetic-host' }],
  ['sum(up) by # postfix\n(host)', { host: 'synthetic-host' }],
  ['sum(up) without # postfix\n(instance)', { host: 'synthetic-host' }],
  ['sum # before grouping\n by # before list\n(host)(up)', { host: 'synthetic-host' }],
  ['sum by(host # inside list\n,env)(up # after selector\n)', { host: 'synthetic-host', env: 'prod' }],
  ['up{note="by without # comment", quoted="escaped \\\"by\\\""}', { host: 'synthetic-host', env: 'prod' }],
  ['label_join(up, "note", "by without # comment", "job")', { host: 'synthetic-host', env: 'prod' }],
  ['count_values by # grouping comment\n(host)("sample_value", up)', { host: 'synthetic-host' }],
  ['count_values without # grouping comment\n(env)("sample_value", up)', { host: 'synthetic-host' }],
  ['sum by(zone,name)(synthetic_success_percent)', { name: 'channel-one', zone: 'zone-one' }],
  ['left_metric / on(host) group_left(zone) right_metric offset 5m', { host: 'db' }],
  ['metric{pattern=~"a,b|c",host!="db"} # metric_in_comment\n+ other', { host: 'web', zone: 'a' }],
  ['left_metric atan2 right_metric', { host: 'web' }],
  ['clamp(metric, -Inf, +Inf) + NaN', { host: 'web' }],
  ['left_metric + label_replace(right_metric, "dst", `raw\\` , "src", "x") + tail_metric', { host: 'web' }]
]) assertPromOutputFilter(query, tags);
for (const [query, tags] of [
  ['sum($metric)', { host: 'db' }],
  ['rate($metric[$__rate_interval])', { host: 'db' }],
  ['sum(label_join(label_replace(rate(foo_total[5m]), "derived", "$1", "instance", "(.*)"), "cluster", "-", "region", "zone"))', { derived: 'prod' }],
  ['sum(count_values("sample_value", temperature))', { sample_value: '7' }],
  ['count_values("sample_value", temperature)', { host: 'synthetic-host' }],
  ['sum by(host)(up)', { host: 'synthetic-host', env: 'prod' }],
  ['sum without(host)(up)', { host: 'synthetic-host' }],
  ['sum # comment ending in by\n(up)', { host: 'synthetic-host' }],
  ['sum by # missing closing list\n(host (up)', { host: 'synthetic-host' }],
  ['sum without # unterminated string\n(host)(up{note="broken})', { host: 'synthetic-host' }]
]) assert.strictEqual(promqlApi.applyAlertTagsToPromQuery(query, tags), '', 'Unproven output label availability must fail closed');
for (const query of [
  'count_values(sample_value, temperature)',
  'count_values("sample-value", temperature)',
  'count_values("sample_\\x76alue", temperature)',
  'count_values("sample_\\\"value", temperature)',
  'count_values("sample_value" + "suffix", temperature)',
  'count_values("sample_value")',
  'count_values("sample_value", temperature, humidity)',
  'count_values("sample_value", # missing expression\n)'
]) assert.strictEqual(promqlApi.applyAlertTagsToPromQuery(query, { host: 'synthetic-host' }), '',
  'Malformed or unproven count_values arguments must fail closed');
assert.strictEqual(
  promqlApi.extractPromrasQuery(
    "promras('''first_metric''')\npromras('''second_metric''')"
  ),
  '',
  'Distinct promras calls must be rejected as ambiguous'
);
assert.strictEqual(
  promqlApi.extractPromrasQuery(
    "promras('''same_metric''')\npromras('''same_metric''')"
  ),
  'same_metric',
  'Identical promras calls may deduplicate to one query'
);
assert.strictEqual(
  promqlApi.extractPromrasQuery(
    "# promras('''comment_metric''')\n$message = \"promras('''string_metric''')\"\npromras('''real_metric''')"
  ),
  'real_metric',
  'Comment and quoted-string text must not create promras candidates'
);
assert.strictEqual(
  promqlApi.extractPromrasQuery("promras('''unclosed_metric'''") ,
  '',
  'Malformed promras calls must be rejected'
);
assert.strictEqual(
  promqlApi.applyAlertTagsToPromQuery(
    '{__name__=~"http_.*",job="api"}',
    { host: 'web' }
  ),
  '',
  'Naked selectors must fail closed until they are safely supported'
);
for (const malformedQuery of [
  'metric{host="web"',
  'metric{host="web}',
  'sum(metric',
  'metric)'
]) {
  assert.strictEqual(
    promqlApi.applyAlertTagsToPromQuery(malformedQuery, { env: 'prod' }),
    '',
    `Malformed PromQL must fail closed: ${malformedQuery}`
  );
}
for (const malformedTags of [
  'host="a" "b"',
  'host="a"x',
  'host="a""b"',
  'host="a"trailing',
  'host="a" "b" "c"',
  'host="a"b"c"',
  'host="unterminated',
  'host="a"  garbage',
  'host="a""b""c"',
  "host='a' 'b'",
  'host="a" "b",env=test',
  'env=test,host="a" "b"',
  'host=web-1,host=web-2',
  'host=web-1,broken,env=prod',
  'host="web-1'
]) {
  assert.deepStrictEqual(Array.from(promqlApi.parseAlertTags(malformedTags)), [],
    `Malformed tag list must be rejected entirely: ${malformedTags}`);
  assert.strictEqual(
    promqlApi.applyAlertTagsToPromQuery('up', malformedTags),
    '',
    `Malformed or conflicting tags must fail closed: ${malformedTags}`
  );
  assert.strictEqual(promqlApi.applyAlertTagsToPromQuery('up', malformedTags, 'synthetic.alert{host=safe}'), '',
    'Malformed tags must not fall back to AlertKey');
}
assertPromOutputFilter('up', { host: 'web-1' }, 'host=web-1,host=web-1');
for (const [source, expectedTags] of [
  ['host="a,b",env=test', [{ name: 'host', value: 'a,b' }, { name: 'env', value: 'test' }]],
  [String.raw`host="a\"b"`, [{ name: 'host', value: 'a"b' }]],
  [String.raw`host="a\\b"`, [{ name: 'host', value: 'a\\b' }]],
  [String.raw`host="a\,b"`, [{ name: 'host', value: 'a,b' }]],
  [String.raw`host='a\'b'`, [{ name: 'host', value: "a'b" }]],
  [String.raw`host="a\qb"`, [{ name: 'host', value: 'aqb' }]],
  [' host = "a"  , env = test ', [{ name: 'host', value: 'a' }, { name: 'env', value: 'test' }]],
  ['host="a",host=a', [{ name: 'host', value: 'a' }]]
]) {
  assert.deepStrictEqual(Array.from(promqlApi.parseAlertTags(source), (tag) => ({ ...tag })), expectedTags,
    `Existing tag decoding must remain unchanged: ${source}`);
  assertPromOutputFilter('up', Object.fromEntries(expectedTags.map(({ name, value }) => [name, value])), source);
}
assert.strictEqual(promqlApi.applyAlertTagsToPromQuery('up', 'host="a",host="b"'), '',
  'Conflicting quoted duplicates must still fail closed');
for (const source of ['host="a",,env=test', 'host="a",', ',host="a"', String.raw`host=a\,b`]) {
  assert.strictEqual(promqlApi.applyAlertTagsToPromQuery('up', source), '', 'Malformed separators must fail closed');
}
assert.strictEqual(
  promqlApi.extractPromrasQuery(`promras('''${'m'.repeat(16 * 1024 + 1)}''')`),
  '',
  'Oversized extracted PromQL must fail closed'
);
assert.strictEqual(
  promqlApi.applyAlertTagsToPromQuery('up', `host=${'x'.repeat(1025)}`),
  '',
  'Oversized tag values must fail closed'
);
assert.strictEqual(
  promqlApi.applyAlertTagsToPromQuery('up', `${'n'.repeat(129)}=value`),
  '',
  'Oversized tag names must fail closed'
);
assert.strictEqual(
  promqlApi.applyAlertTagsToPromQuery(
    'up',
    Array.from({ length: 65 }, (_unused, index) => `tag_${index}=x`).join(',')
  ),
  '',
  'Excessive tag counts must fail closed'
);
assert.strictEqual(
  promqlApi.applyAlertTagsToPromQuery('m'.repeat(16 * 1024 + 1), { host: 'web' }),
  '',
  'Oversized source PromQL must fail closed'
);
const boundedTags = Array.from({ length: 64 }, (_unused, index) => {
  return `tag_${index}=${'x'.repeat(90)}`;
}).join(',');
const expandingQuery = `up${' '.repeat(15 * 1024)}`;
assert.ok(expandingQuery.length < 16 * 1024, 'Synthetic expansion input unexpectedly exceeds source bound');
assert.strictEqual(
  promqlApi.applyAlertTagsToPromQuery(expandingQuery, boundedTags),
  '',
  'A final output filter beyond the handoff limit must fail closed without partial publication'
);

function createBaselineHarness(options = {}) {
  const events = [];
  const api = context.BosunSilenceHiderNeedAckBaseline.createNeedAckBaseline({
    sessionKey: 'test-baseline',
    isSoundEnabled: () => options.soundEnabled !== false,
    reportDiagnostics(event, details) {
      events.push({ event, details });
    },
    playNeedAckChime(kind) {
      events.push({ event: 'chime', details: kind });
    },
    onNewAlerts(details) {
      events.push({
        event: 'visible-new-alerts',
        details: {
          newIds: Array.from(details.newIds),
          total: details.total,
          source: details.source
        }
      });
    },
    collectCurrentIdsAndSeverity(payload) {
      const ids = Array.isArray(payload.ids) ? payload.ids : [];
      return {
        currentIds: new Set(ids),
        idToSeverity: new Map(ids.map((id) => [id, payload.severity || 'critical']))
      };
    }
  });
  return { api, events };
}

{
  const listeners = new Map(), intervals = new Map();
  const document = { visibilityState: 'visible', activeElement: null,
    addEventListener: (type, cb) => listeners.set(type, cb),
    removeEventListener: type => listeners.delete(type) };
  let time = 0, lastActive = 0, reloads = 0, next = 0, selected = '', enabled = true;
  const window = { location: { href: 'https://localhost/', reload: () => { reloads++; } },
    getSelection: () => selected,
    addEventListener: document.addEventListener, removeEventListener: document.removeEventListener };
  const scope = vm.createContext({ window, document, Date: { now: () => time },
    setInterval: callback => { intervals.set(++next, callback); return next; },
    clearInterval: id => intervals.delete(id) });
  vm.runInContext(fs.readFileSync(path.join(root, 'src/bosun/activity.js'), 'utf8'), scope);
  const tracker = scope.BosunSilenceHiderActivity.createActivityTracker({
    pageUtils: { isDashboardHome: () => true },
    getAutoRefreshEnabled: () => enabled, getAutoRefreshIdleSeconds: () => 10,
    getLastUserActivityTs: () => lastActive, setLastUserActivityTs: ts => { lastActive = ts; },
    getLastKnownUrl: () => window.location.href
  });
  tracker.installUserActivityTracking();
  tracker.startAutoRefreshLoop(() => {});
  const tick = () => { for (const action of intervals.values()) action(); };
  document.visibilityState = 'hidden';
  listeners.get('visibilitychange')();
  assert.equal(intervals.size, 0);
  time += 3600_000; // Скачок часов после приостановки вкладки.
  tick();
  document.visibilityState = 'visible';
  listeners.get('visibilitychange')();
  tracker.startAutoRefreshLoop();
  tick(); assert.equal(reloads, 0); assert.equal(intervals.size, 1);
  time += 10_000; selected = 'operator selection';
  tick(); assert.equal(reloads, 0); assert.equal(lastActive, time);
  time += 10_000; selected = ''; document.activeElement = { matches: () => true };
  tick(); assert.equal(reloads, 0);
  time += 10_000; document.activeElement = null; enabled = false;
  tick(); assert.equal(reloads, 0);
  enabled = true; tick(); assert.equal(reloads, 1);
  tracker.destroy();
  assert.equal(intervals.size, 0); assert.equal(listeners.size, 0);
}

{
  const oldStorage = context.window.localStorage;
  const stored = [];
  context.window.localStorage = {
    getItem: () => JSON.stringify([{ time: '2026-01-01 01:02:03', event: 'refresh-failed',
      details: 'legacy diagnostic has a synthetic-secret' }]),
    setItem: (_key, value) => stored.push(JSON.parse(value))
  };
  const log = context.BosunSilenceHiderDiagnostics.createDiagnostics({ maxEntries: 4, getEnabled: () => true });
  log.restoreLogFromStorage();
  const syntheticCredentialUrl = ['https:', '', 'localhost', '?token=synthetic-secret'].join('/');
  log.appendLog('refresh-failed', 'Failure at ' + syntheticCredentialUrl);
  log.appendLog('refresh-failed', 'token=1234');
  log.appendLog('new-alerts', 'new=3, total=100');
  log.saveLogToStorage();
  assert.deepEqual(stored.at(-1).map(entry => entry.details), ['', '', '', 'new=3, total=100']);
  context.window.localStorage = oldStorage;
}

{
  const { api, events } = createBaselineHarness();
  const effects = () => events.filter(({ event }) => event === 'chime' || event === 'visible-new-alerts');
  const initial = { Groups: { NeedAck: [] }, ids: ['existing'] };
  api.process({ Groups: {} }, { complete: false });
  api.process(initial, { complete: true });
  assert.equal(effects().length, 0, 'First verified read must initialize without replaying existing alerts');
  api.process({ Groups: {} }, { complete: true });
  api.process({ Groups: { NeedAck: null } }, { complete: false });
  api.process({ Groups: {} }, { complete: true });
  api.process(initial, { complete: true });
  assert.equal(effects().length, 0, 'An intervening partial read must invalidate the empty-snapshot streak');
  const two = { ...initial, ids: ['existing', 'follower-seen'] };
  api.process(two, { complete: true, notify: false });
  api.process(two, { complete: true, notify: true });
  assert.equal(effects().length, 0, 'Follower must learn the baseline without duplicating effects after takeover');
  api.process({ Groups: {} }, { complete: true });
  api.process({ Groups: {} }, { complete: true });
  api.process(initial, { complete: true });
  assert.deepEqual(effects().map(({ event }) => event), ['chime', 'visible-new-alerts']);
}

{
  const originalSessionStorage = context.window.sessionStorage;
  const writes = [];
  context.window.sessionStorage = {
    getItem() { return null; },
    setItem(key, value) { writes.push({ key, value }); },
    removeItem() {}
  };
  const { api } = createBaselineHarness();
  const payload = { Groups: { NeedAck: [] }, ids: ['same-a', 'same-b'] };
  api.process({ ...payload, ids: payload.ids.slice().reverse() });
  api.process(payload);
  assert.strictEqual(writes.length, 1, 'Unchanged NeedAck baseline must not be written twice');
  context.window.sessionStorage = originalSessionStorage;
}

{
  const originalSessionStorage = context.window.sessionStorage;
  const maxIds = context.BosunSilenceHiderNeedAckBaseline.MAX_RESTORED_IDS;
  const oversizedIds = Array.from({ length: maxIds + 1 }, (_, index) => `restored-${index}`);
  const writes = [];
  context.window.sessionStorage = {
    getItem() {
      return JSON.stringify({ ready: true, ids: oversizedIds, size: oversizedIds.length });
    },
    setItem(key, value) { writes.push({ key, value }); },
    removeItem() {}
  };
  const { api, events } = createBaselineHarness();
  api.restoreFromSession();
  events.length = 0;
  api.process({ Groups: { NeedAck: [] }, ids: oversizedIds });
  assert.ok(!events.some((entry) => entry.event === 'chime'), 'Truncated restore must establish a fresh baseline silently');
  const saved = JSON.parse(writes.at(-1).value);
  assert.strictEqual(saved.ids.length, maxIds, 'Persisted baseline must respect the restore limit');
  context.window.sessionStorage = originalSessionStorage;
}

{
  const { api, events } = createBaselineHarness({ soundEnabled: false });
  api.process({ Groups: { NeedAck: [] }, ids: ['existing'], severity: 'critical' });
  events.length = 0;
  api.process({
    Groups: { NeedAck: [] },
    ids: ['existing', 'new-critical'],
    severity: 'critical'
  });

  assert.ok(!events.some((entry) => entry.event === 'chime'));
  assert.deepStrictEqual(
    events.find((entry) => entry.event === 'visible-new-alerts')?.details,
    {
      newIds: ['new-critical'],
      total: 2,
      source: 'refresh'
    }
  );

  events.length = 0;
  api.process({
    Groups: { NeedAck: [] },
    ids: ['existing', 'new-critical'],
    severity: 'critical'
  });
  assert.ok(!events.some((entry) => entry.event === 'visible-new-alerts'));
}

{
  const { api, events } = createBaselineHarness();
  api.process({ Groups: { NeedAck: [] }, ids: ['a', 'b', 'c', 'd', 'e'] });
  events.length = 0;
  api.process({
    Groups: { NeedAck: [] },
    ids: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k']
  });
  assert.ok(events.some((entry) => entry.event === 'chime' && entry.details === 'alert'));
  assert.ok(events.some((entry) => entry.event === 'new-alerts'));
}

{
  const { api, events } = createBaselineHarness();
  api.process({ Groups: { NeedAck: [] }, ids: ['a', 'b'], severity: 'warning' });
  events.length = 0;
  api.process({ Groups: { NeedAck: [] }, ids: [], severity: 'warning' });
  api.process({ Groups: { NeedAck: [] }, ids: ['a', 'b'], severity: 'warning' });
  assert.ok(events.some((entry) => entry.event === 'empty-snapshot-pending'));
  assert.ok(!events.some((entry) => entry.event === 'chime'));
}

{
  const priorityContext = { globalThis: null };
  priorityContext.globalThis = priorityContext;
  vm.runInNewContext(
    fs.readFileSync(path.join(root, 'src/bosun/priority-alerts.js'), 'utf8'),
    priorityContext,
    { filename: 'src/bosun/priority-alerts.js' }
  );
  const classify = priorityContext.BosunHelperPriorityAlerts.classify;
  const settings = {
    features: { priorityAlerts: true },
    preferences: { priorityCritical: true },
    priorityRules: { exactAlertNames: ['synthetic.alert.priority'] }
  };
  const child = { identity: 'resolved', alertName: 'other.alert', severity: 'critical' };
  const check = (state, options = settings) => JSON.parse(JSON.stringify(classify(state, options)));
  assert.deepStrictEqual(check(child, { ...settings, features: { priorityAlerts: false } }), {
    priority: false, reasons: []
  });
  assert.deepStrictEqual(check(child), { priority: false, reasons: [] });
  assert.deepStrictEqual(check({ ...child, severity: 'warning' }), { priority: false, reasons: [] });
  assert.deepStrictEqual(check({ ...child, severity: 'warning', alertName: 'synthetic.alert.priority' }), {
    priority: true, reasons: ['exact-alert-name']
  });
  assert.deepStrictEqual(check(child, { ...settings, preferences: { priorityCritical: false } }), {
    priority: false, reasons: []
  });
  assert.deepStrictEqual(check({ ...child, alertName: 'synthetic.alert.priority' }), {
    priority: true, reasons: ['exact-alert-name']
  });
  assert.strictEqual(check({ ...child, severity: 'warning', alertName: 'synthetic.alert.priority.extra' }).priority, false);
  for (const identity of ['ambiguous', 'conflicting', 'unresolved', undefined]) {
    assert.strictEqual(check({ ...child, identity }).priority, false);
  }
  assert.strictEqual(check({ ...child, severity: 'unknown' }).priority, false);
  assert.strictEqual(check({ ...child, alertName: '' }).priority, false);
  assert.strictEqual(check({ ...child, alertName: ' SMS.CHANNEL.BOUND.BAD ', severity: 'warning' }).priority, false);
  const buildIndex = priorityContext.BosunHelperPriorityAlerts.buildRuleIdentityIndex;
  const editChild = (id, fields) => ({ State: { Id: id }, ...fields });
  const index = buildIndex({ Groups: {
    NeedAck: [{ Children: [
      editChild(1, { Alert: ' example.alert ', AlertKey: 'example.alert{host=demo}' }),
      editChild(2, { AlertKey: 'example.other{env=test}' }),
      editChild(3, { Alert: 'conflict.a', AlertKey: 'conflict.b{host=demo}' }),
      editChild(4, { Subject: 'do.not.guess{host=demo}' }),
      editChild(5, { Alert: 'duplicate.a' }), editChild(5, { Alert: 'duplicate.a' }),
      editChild(6, { Alert: 'malformed', AlertKey: 'malformed{broken' }),
      editChild(7, { Alert: 'name.a', State: { Id: 7, Alert: 'name.b' } })
    ] }],
    Acknowledged: [{ Children: editChild(1, { Alert: 'ack.alert' }) }]
  } });
  assert.strictEqual(index.childrenBySection.get('NeedAck').get('1').name, 'example.alert');
  assert.strictEqual(index.childrenBySection.get('NeedAck').get('2')?.name, 'example.other',
    'A canonical AlertKey alone must resolve the exact rule name');
  assert.strictEqual(index.childrenBySection.get('Acknowledged').get('1').name, 'ack.alert');
  assert.deepStrictEqual(Object.keys(index), ['childrenBySection'], 'Rule editing must not build group-action indexes');
  for (const id of ['3', '4', '5', '6', '7']) assert.strictEqual(index.childrenBySection.get('NeedAck').get(id), null);
  assert.strictEqual(buildIndex({ Groups: { NeedAck: {} } }).childrenBySection.get('NeedAck').size, 0);
  const ruleName = priorityContext.BosunHelperPriorityAlerts.getRuleAlertName;
  // TagSet.String записывает значения дословно; AlertKey.Group сохраняет карту ParseTags,
  // даже когда проверка символов OpenTSDB сообщает о внутреннем ASCII-пробеле.
  for (const cluster of ['two words', 'two  words', 'three separate words']) {
    const key=`example.alert{cluster=${cluster},host=node-one}`;
    assert.strictEqual(ruleName({Alert:'example.alert',AlertKey:key,
      State:{Alert:'example.alert',AlertKey:key}}),'example.alert',
    'Bosun internal ASCII spaces in tag values must not suppress Priority');
    assert.strictEqual(ruleName({AlertKey:key}),'example.alert');
    assert.strictEqual(ruleName({State:{AlertKey:key}}),'example.alert');
    assert.strictEqual(ruleName({AlertKey:key,State:{AlertKey:`example.alert{host=node-one,cluster=${cluster}}`}}),'example.alert');
  }
  assert.strictEqual(ruleName({AlertKey:'example.alert{cluster=two words,host=node-one}',
    State:{AlertKey:'example.alert{host=node-one,cluster=two  words}'}}),'', 'Internal spaces are compared exactly, not collapsed');
  for (const key of [
    'example alert{cluster=two words}', 'example.alert{cl uster=two words}',
    'example.alert{cluster =two words}', 'example.alert{cluster= two words}',
    'example.alert{cluster=two words }', 'example.alert{cluster=   }',
    'example.alert{cluster=two words, host=node-one}',
    'example.alert{cluster=two words,}', 'example.alert{cluster=two,words}',
    'example.alert{cluster=two=words}', 'example.alert{cluster="two words"}',
    'example.alert{cluster=two words,cluster=two words}'
  ]) assert.strictEqual(ruleName({Alert:'example.alert',AlertKey:key,State:{Alert:'example.alert',AlertKey:key}}),'');
  for(const control of ['\t','\n','\r','\v','\f','\0','\x1f','\x7f','\x85','\u00a0','\u2009','\u2028']) {
    const key=`example.alert{cluster=two${control}words}`;
    assert.strictEqual(ruleName({Alert:'example.alert',AlertKey:key,State:{Alert:'example.alert',AlertKey:key}}),'');
  }
  // Обработчик имён OpenTSDB в Bosun разрешает цифры, '.', '/', '-' в именах
  // тегов (opentsdb/name.go); это не идентификаторы меток PromQL.
  for (const tag of ['disk-name', 'cloud.zone', 'rack/slot', '1rack']) {
    const key = `example.alert{${tag}=synthetic,host=node-one}`;
    assert.strictEqual(ruleName({ Alert: 'example.alert', AlertKey: key,
      State: { Alert: 'example.alert', AlertKey: key } }), 'example.alert',
    'Valid Bosun AlertKey tag name must not suppress Priority: ' + tag);
    assert.strictEqual(ruleName({ AlertKey: key }), 'example.alert');
    assert.strictEqual(ruleName({ State: { AlertKey: key } }), 'example.alert');
  }
  assert.strictEqual(ruleName({AlertKey:'example.alert{disk-name=/,host=node-one}',
    State:{AlertKey:'example.alert{host=node-one,disk-name=/}'}}),'example.alert', 'Tag order does not change canonical instance identity');
  assert.strictEqual(ruleName({ Alert: ' example.alert ' }), 'example.alert');
  assert.strictEqual(ruleName({ State: { Alert: 'example.alert' } }), 'example.alert');
  assert.strictEqual(ruleName({ State: { AlertKey: 'example.alert{host=demo,env=test}' } }), 'example.alert');
  assert.strictEqual(ruleName({ AlertKey: 'cpu.high' }), 'cpu.high');
  assert.strictEqual(ruleName({ AlertKey: 'example.alert{}' }), 'example.alert');
  for (const row of [
    { Alert: 'example.one', AlertKey: 'example.two{host=demo}' },
    { Alert: 'example.one', State: { Alert: 'example.two' } },
    { AlertKey: 'example.one{host=demo}', State: { AlertKey: 'example.two{host=demo}' } },
    { Alert: 'example.alert', AlertKey: 'example.alert{host=node-one}', State: {Alert:'example.alert',AlertKey:'example.alert{host=node-two}'} },
    { AlertKey: 'example.alert{broken}' }, { AlertKey: 'example.alert{host=demo,host=other}' },
    { AlertKey: 'example.alert{host=demo} trailing' }, { AlertKey: 'example.alert{host=demo},other' },
    { AlertKey: 'example.alert{host="demo"}' }, { Subject: 'example.alert{host=demo}' }
  ]) assert.strictEqual(ruleName(row), '');

  for (const bad of [
    'secret-alert-canary{broken}',
    'secret-alert-canary{host=one,host=two}',
    'secret-alert-canary{host=one',
    'secret-alert-canary{host="one"}',
    'secret-alert-canary{host= one two}',
    'secret-alert-canary{host=one\ttwo}',
    'secret-alert-canary{host=one\u00a0two}',
    'secret-alert-canary{host=one\\two}',
    'secret-alert-canary{зона=one}'
  ]) for (const source of ['alertKey','stateAlertKey','both']) {
    const good='secret-alert-canary{disk-name=/,host=one}';
    const row={Alert:'secret-alert-canary',State:{Alert:'secret-alert-canary',AlertKey:source==='alertKey'?good:bad},
      AlertKey:source==='stateAlertKey'?good:bad};
    assert.strictEqual(ruleName(row),'','Invalid key cannot be ignored in favor of explicit names');
  }
}

console.log('Smoke test passed');
