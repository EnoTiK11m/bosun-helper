'use strict';
const { safetyTrace, checkTrace } = require('../alert-notes-test');
const { evaluate } = require('./harness/cdp-client');

module.exports = async function runAlertNoteSafety({ client, readTestScript }) {
  const sources = ['new-alert-tracker', 'needack-severity', 'toolbar'].map(name =>
    readTestScript('src/bosun/' + name + '.js'));
  const result = await evaluate(client, `(${async function (sources, trace) {
    const frame = document.createElement('iframe');
    frame.src = '/action?type=note';
    await new Promise(resolve => { frame.onload = resolve; document.body.appendChild(frame); });
    try {
      const win = frame.contentWindow;
      for (const source of sources) win.eval(source);
      const severity = win.BosunSilenceHiderNeedAckSeverity.createNeedAckSeverity({
        normalizeNeedAckChildren: value => value == null ? [] : Array.isArray(value) ? value : [value]
      });
      return await win.eval('(' + trace + ')')(win.BosunHelperNewAlertTracker.createNewAlertTracker,
        severity, win.BosunHelperToolbar.createToolbar);
    } finally { frame.remove(); }
  }.toString()})(${JSON.stringify(sources)}, ${JSON.stringify(safetyTrace.toString())})`);
  checkTrace(result);
  console.log('Alert Note Chromium safety passed (partial/duplicate/stale, recovered status and 48 shuffled alerts).');
};
