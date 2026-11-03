'use strict';
const assert = require('node:assert/strict');
const { evaluate } = require('./harness/cdp-client');

module.exports = async function runNoteMarkers({ client, readTestScript, contentSource }) {
  const sources = ['src/settings/settings.js', 'src/bosun/alerts-data.js', 'src/bosun/needack-severity.js',
    'src/bosun/group-identity.js'].map(readTestScript);
  const result = await evaluate(client, `(${async function (sources, content) {
    const frame = document.createElement('iframe'); frame.src = '/';
    await new Promise(resolve => { frame.onload = resolve; document.body.appendChild(frame); });
    const win = frame.contentWindow, doc = frame.contentDocument;
    try {
      let requests = 0, next = 0, rejected = false, throwing = false, unavailable = false, model;
      win.fetch = () => { requests++; throw Error('Unexpected request'); };
      win.setTimeout = () => ++next; win.clearTimeout = () => {};
      for (const source of sources) win.eval(source);
      win.BosunHelperGroupIdentity.read = () => {
        if (throwing) throw Error('synthetic');
        if (unavailable) return null;
        return rejected ? { rejected: true } : { section: 'NeedAck',
          children: model.Children.map(row => ({ id: String(row.State.Id), key: row.AlertKey })) };
      };
      win.BosunHelperLocalConfig = { bosunHosts: ['not-current.invalid'] };
      doc.body.innerHTML = '<section ts-ack-group="schedule.Groups.NeedAck"><div class="panel-group">' +
        '<div class="panel"><div class="panel-heading"><h4 class="panel-title">' +
        '<span ng-bind="group.Subject">synthetic markers</span></h4></div></div></div></section>' +
        '<section ts-ack-group="schedule.Groups.Acknowledged"><div class="panel-group"><div class="panel">' +
        '<div class="panel-heading"><h4 class="panel-title"><span class="bosun-has-note-icon"></span></h4></div></div></div></section>';
      win.eval(content); const hooks = win.__BosunHelperBrowserTest;
      const panel = doc.querySelector('[ts-ack-group="schedule.Groups.NeedAck"] .panel');
      const rows = Array.from({ length: 48 }, (_, i) => ({ Subject: 'same synthetic name',
        AlertKey: 'synthetic.markers{node=n' + i + '}', State: { Id: i + 1, CurrentStatus: 'warning', Actions: [{ Type: 'Note' }] } }));
      model = { Subject: 'synthetic markers', Children: rows };
      const data = { Groups: { NeedAck: [model], Acknowledged: [] } };
      const paint = () => { hooks.applyAlertsPayload(data, { source: 'follower' }); return hooks.resolveGroupState(panel); };
      delete rows[47].State.Actions;
      const unknownCollapsed = paint();
      const body = doc.createElement('div'); body.className = 'panel-body';
      const child = doc.createElement('div'); child.className = 'panel'; child.setAttribute('ng-repeat', 'child in group.Children');
      child.innerHTML = '<div class="panel-heading" ng-click="toggle()"><h4 class="panel-title">' +
        '<span ng-show="state.Id">#1</span><span ng-bind="child.Subject || child.AlertKey">same synthetic name</span></h4></div>';
      body.appendChild(child); panel.appendChild(body);
      const partialDom = paint();
      rows[47].State.Actions = [];
      const absentExpanded = paint(); body.remove(); const absentCollapsed = paint();
      const recovered = ['Warning', 'Critical', 'Unknown', 'Normal', 'OK'].map(status => {
        rows[47].State.CurrentStatus = status; return paint();
      });
      rows[47].State.Actions = [{ Type: 'Note' }]; rows.reverse();
      const allNoted = paint(); panel.appendChild(body); const allExpanded = paint();
      rejected = true; const rejectedModel = paint(); rejected = false;
      throwing = true; const thrownModel = hooks.resolveGroupState(panel); throwing = false;
      rows[0].State.Id = rows[1].State.Id; const duplicate = paint();
      unavailable = true;
      model.Children = [{ Subject: 'same synthetic name', AlertKey: 'synthetic.markers{node=n0}',
        State: { Id: 1, AlertKey: 'synthetic.conflict{node=n0}', CurrentStatus: 'warning', Actions: [{ Type: 'Note' }] } }];
      const unavailableConflict = paint();
      model.Children[0].State.AlertKey = model.Children[0].AlertKey;
      const unavailableFullDom = paint();
      const icons = doc.querySelectorAll('.bosun-unknown-note-icon, .fa-question-circle').length;
      const ack = doc.querySelector('[ts-ack-group="schedule.Groups.Acknowledged"]');
      const ackNotes = ack.querySelectorAll('.bosun-has-note-icon, .bosun-old-no-note-icon').length;
      return { unknownCollapsed, partialDom, absentExpanded, absentCollapsed, allNoted, allExpanded,
        rejectedModel, thrownModel, duplicate, unavailableConflict, unavailableFullDom, recovered, icons, ackNotes, requests };
    } finally { frame.remove(); }
  }.toString()})(${JSON.stringify(sources)}, ${JSON.stringify(contentSource)})`);
  for (const key of ['unknownCollapsed', 'partialDom', 'absentExpanded', 'absentCollapsed', 'rejectedModel', 'thrownModel', 'duplicate', 'unavailableConflict']) {
    assert.equal(result[key], 'warning', key + ': incomplete reaction must not become a grey group');
  }
  assert.equal(result.allNoted, 'note'); assert.equal(result.allExpanded, 'note');
  assert.equal(result.unavailableFullDom, 'note');
  assert.deepEqual(result.recovered, Array(5).fill('warning'));
  assert.equal(result.icons, 0); assert.equal(result.ackNotes, 0); assert.equal(result.requests, 0);
  console.log('Note marker groups passed (48 shuffled identities, partial/collapsed DOM, unknown/absent/all Note, rejected model and Ack cleanup).');
};
