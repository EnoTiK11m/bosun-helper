'use strict';
const assert = require('node:assert/strict');
const { evaluate } = require('./harness/cdp-client');

module.exports = async function runNoteActionCache({ client, readTestScript, contentSource }) {
  assert.ok(contentSource.includes('origin: window.location.origin'));
  const content = contentSource.replace('origin: window.location.origin', 'origin: "https://bosun.example.test"');
  const sources = ['src/settings/settings.js', 'src/bosun/alerts-data.js', 'src/bosun/needack-severity.js', 'src/bosun/group-identity.js'].map(readTestScript);
  const result = await evaluate(client, `(${async function (sources, content) {
    const frames = [], saved = new Map([['unrelated', 'keep']]);
    let writes = 0, blocked = false;
    const key = 'bosunNoteActionStateV1';
    async function frame() {
      const iframe = document.createElement('iframe'); iframe.src = '/';
      await new Promise(resolve => { iframe.onload = resolve; document.body.appendChild(iframe); }); frames.push(iframe);
      const win = iframe.contentWindow, doc = iframe.contentDocument;
      win.fetch = () => { throw Error('Unexpected API request'); };
      win.setTimeout = () => 1; win.clearTimeout = () => {};
      Object.defineProperty(win, 'sessionStorage', { value: {
        getItem: name => saved.get(name) || null,
        setItem: (name, raw) => { if (blocked) throw Error('synthetic storage blocked'); saved.set(name, raw); if (name === key) writes++; },
        removeItem: name => saved.delete(name)
      } });
      for (const source of sources) win.eval(source);
      win.BosunHelperLocalConfig = { bosunHosts: ['not-current.invalid'] };
      win.BosunHelperGroupIdentity.read = () => ({ section: 'NeedAck', children: [{ id: '1', key: 'synthetic.action.cache{}' }] });
      doc.body.innerHTML = '<section ts-ack-group="schedule.Groups.NeedAck"><div class="panel-group"><div class="panel" id="group">' +
        '<div class="panel-heading"><h4 class="panel-title"><span ng-bind="group.Subject">synthetic cache group</span></h4></div>' +
        '<div class="panel-body"><div class="panel" ng-repeat="child in group.Children" id="child"><div class="panel-heading">' +
        '<h4 class="panel-title"><span ng-show="state.Id">#1</span><span ng-bind="child.Subject || child.AlertKey">synthetic child</span>' +
        '</h4></div></div></div></div></div></section>';
      win.eval(content);
      return { win, doc, hooks: win.__BosunHelperBrowserTest };
    }
    try {
      const first = await frame(), before = first.win.Date.now() - 100;
      const row = { Subject: 'synthetic child', AlertKey: 'synthetic.action.cache{}',
        State: { Id: 1, AlertKey: 'synthetic.action.cache{}', CurrentStatus: 'warning', Actions: [] } };
      const body = { Groups: { NeedAck: [{ Subject: 'synthetic cache group', Children: [row] }], Acknowledged: [] } };
      first.hooks.applyAlertsPayload(body, { source: 'follower', fetchedAt: before, requestStartedAt: before - 10 });
      first.hooks.captureNoteActionContextForTest(); first.hooks.persistNoteActionStateToSession();
      first.hooks.noteActionsForTest().accept({ type: 'note', source: 'synthetic', sequence: 1, keys: [row.AlertKey], ids: [row.State.Id],
        startedAt: before + 10, completedAt: before + 20 });
      first.hooks.persistNoteActionStateToSession();
      const afterPendingWrites = writes, raw = saved.get(key);
      const second = await frame(); second.hooks.restoreNoteActionStateFromSession();
      const restored = second.hooks.noteActionsForTest().status('1', row.AlertKey).status;
      second.hooks.applyAlertsPayload(body, { source: 'follower', fetchedAt: before + 30, requestStartedAt: before + 15 });
      const pendingGrey = Boolean(second.doc.querySelector('#child .bosun-has-note-icon[data-note-reaction="pending"]'));
      const cachedWarning = Boolean(second.doc.querySelector('#child .bosun-old-no-note-icon'));
      const groupWarning = Boolean(second.doc.querySelector('#group > .panel-heading .bosun-old-no-note-icon'));
      second.hooks.applyAlertsPayload(body, { source: 'follower', fetchedAt: before + 50, requestStartedAt: before + 40 });
      const negative = second.hooks.noteActionsForTest().status('1', row.AlertKey).status;
      const negativeGrey = Boolean(second.doc.querySelector('#child .bosun-has-note-icon'));
      const afterNegativeWrites = writes;
      second.hooks.applyAlertsPayload(body, { source: 'follower', fetchedAt: before + 70, requestStartedAt: before + 60 });
      const unchangedWrites = writes - afterNegativeWrites;
      blocked = true;
      second.hooks.noteActionsForTest().accept({ type: 'note', source: 'synthetic', sequence: 2, keys: [row.AlertKey], ids: [row.State.Id],
        startedAt: before + 75, completedAt: before + 80 });
      second.hooks.persistNoteActionStateToSession();
      const failedWrites = writes; blocked = false; second.hooks.persistNoteActionStateToSession();
      const recoveredWrite = writes - failedWrites;
      const preserved = saved.get(key); second.hooks.startupLifecycleForTest().destroyed = true;
      second.hooks.noteActionsForTest().clear(); second.hooks.persistNoteActionStateToSession(); second.hooks.restoreNoteActionStateFromSession();
      const lateCleanupPreserved = saved.get(key) === preserved && !second.hooks.noteActionsForTest().hasPending('1');
      const forged = JSON.parse(raw); forged.actions = [];
      forged.contexts[0][2] = 'absent';
      forged.contexts[0][4] = { known: true, total: 0, active: 0, timesKnown: true, maxAll: null, maxActive: null };
      saved.set(key, JSON.stringify(forged));
      const attacked = await frame(); attacked.hooks.restoreNoteActionStateFromSession();
      const nativeAccepted = attacked.hooks.noteActionsForTest().accept({ type: 'note', source: 'synthetic-native', sequence: 1,
        keys: [row.AlertKey], ids: [row.State.Id], startedAt: before + 75, completedAt: before + 80 });
      const nativePending = attacked.hooks.noteActionsForTest().hasPending('1');
      const oldNote = { ...row, State: { ...row.State, Actions: [{ Type: 'Note', Time: '2026-01-01T00:00:00Z' }] } };
      attacked.hooks.applyAlertsPayload({ Groups: { NeedAck: [{ Subject: 'synthetic cache group', Children: [oldNote] }], Acknowledged: [] } },
        { source: 'follower', fetchedAt: before + 95, requestStartedAt: before + 90 });
      const forgedBaselineStatus = attacked.hooks.noteActionsForTest().status('1', row.AlertKey).status;
      const forgedBaselineGrey = Boolean(attacked.doc.querySelector('#child .bosun-has-note-icon'));
      const forgedBaselineWarning = Boolean(attacked.doc.querySelector('#child .bosun-old-no-note-icon'));
      const malformed = JSON.parse(raw); malformed.RawRuleConf = 'synthetic forbidden'; saved.set(key, JSON.stringify(malformed));
      const third = await frame(); third.hooks.restoreNoteActionStateFromSession();
      return { restored, pendingGrey, cachedWarning, groupWarning, negative, negativeGrey, unchangedWrites, afterPendingWrites,
        recoveredWrite, lateCleanupPreserved, nativeAccepted, nativePending, forgedBaselineStatus, forgedBaselineGrey, forgedBaselineWarning,
        invalidDiscarded: !saved.has(key), unrelated: saved.get('unrelated') };
    } finally { for (const frame of frames) frame.remove(); }
  }.toString()})(${JSON.stringify(sources)}, ${JSON.stringify(content)})`);
  assert.deepEqual(result, { restored: 'unverified', pendingGrey: false, cachedWarning: true, groupWarning: true, negative: 'absent', negativeGrey: false,
    unchangedWrites: 0, afterPendingWrites: 2, recoveredWrite: 1, lateCleanupPreserved: true,
    nativeAccepted: 1, nativePending: true, forgedBaselineStatus: 'unverified', forgedBaselineGrey: false, forgedBaselineWarning: true,
    invalidDiscarded: true, unrelated: 'keep' });
  console.log('Note action session integration passed (reload owner/DOM, negative read, unchanged writes, blocked storage and late cleanup).');
};
