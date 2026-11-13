'use strict';
const assert = require('node:assert/strict');

module.exports = async function runNoteReactionRoute({ config, storage, extensionId, createPage, closePage, isolated, value, waitFor }) {
  const actionKey = 'bosunNoteActionsV1', leaseKey = 'bosunAlertsCoordinatorV1:lease:https://' + config.bosunHosts[0];
  await value(storage.client, `chrome.storage.local.remove(${JSON.stringify([actionKey, leaseKey])}).then(()=>true)`);
  const oldNote = { Type: 'Note', Time: '2026-01-01T00:00:00Z', User: 'synthetic-duty', Message: 'synthetic note' };
  const row = { AlertKey: 'synthetic.alert{site=example}', State: { Id: 123,
    AlertKey: 'synthetic.alert{site=example}', CurrentStatus: 'Warning', Actions: [oldNote] } };
  const group = { Subject: 'synthetic group', Children: [row] };
  const options = { nativeActions: true, payload: { Groups: { NeedAck: [], Acknowledged: [group] } } };
  const actor = await createPage(`https://${config.bosunHosts[0]}/?reaction-route=1`, true, options);
  const context = await isolated(actor, extensionId), originalDocument = await value(actor.client, '__bosunMv3Probe.id', context);
  await waitFor(() => value(storage.client,
    'chrome.storage.local.get("bosunNoteActionsV1").then(v=>v.bosunNoteActionsV1?.entries?.[0]?.history?.some(raw=>JSON.parse(raw).contexts.some(row=>row[0]==="123")))'),
    'authoritative Acknowledged baseline for reaction route');
  assert.equal(await value(storage.client,
    'chrome.storage.local.get("bosunNoteActionsV1").then(v=>v.bosunNoteActionsV1.entries[0].history.some(raw=>{const p=JSON.parse(raw);return p.version===2&&p.contexts.some(row=>row[0]==="123"&&row[4]?.section==="Acknowledged")}))'), true,
    'Actual worker storage lost Acknowledged reaction context');
  options.payload.Groups.NeedAck = [group]; options.payload.Groups.Acknowledged = [];
  const warning = () => value(actor.client, 'Boolean(document.querySelector("#native-child .bosun-old-no-note-icon:not([data-note-freshness])"))');
  const confirmed = () => value(actor.client, 'Boolean(document.querySelector("#native-child .bosun-has-note-icon:not([data-note-freshness])"))');
  await waitFor(warning, 'old Note must not close the reopened episode', 20000);
  await waitFor(() => value(storage.client,
    'chrome.storage.local.get("bosunNoteActionsV1").then(v=>v.bosunNoteActionsV1?.entries?.[0]?.history?.some(raw=>{const p=JSON.parse(raw);return p.version===2&&p.contexts.some(row=>row[0]==="123"&&row[4]?.section==="NeedAck"&&row[4]?.history?.active===1)}))'),
    'worker persisted the reopened reaction epoch');
  const contextTime = () => value(storage.client,
    'chrome.storage.local.get("bosunNoteActionsV1").then(v=>Math.max(0,...(v.bosunNoteActionsV1?.entries?.[0]?.history||[]).map(raw=>JSON.parse(raw).observedAt)))');
  async function roundTrip() {
    const before = await contextTime();
    // Angular убирает корни dashboard при уходе на action; lease подтверждает реальный cleanup root.
    await value(actor.client, `globalThis.__routeRoot=document.getElementById('fixture-group').closest('[ts-ack-group]');
      history.pushState({},'', '/action?type=Note');__routeRoot.remove();true`);
    await waitFor(() => value(storage.client, `chrome.storage.local.get(${JSON.stringify(leaseKey)}).then(v=>!v[${JSON.stringify(leaseKey)}])`),
      'route cleanup released the dashboard lease');
    await value(actor.client, `history.pushState({},'', '/?reaction-return=1');document.body.appendChild(__routeRoot);true`);
    await waitFor(async () => await contextTime() > before, 'authoritative API applied after route return', 20000);
  }
  for (let i = 0; i < 2; i++) {
    await roundTrip();
    await waitFor(warning, 'return from Note page must preserve the known reaction epoch', 20000);
  }
  row.State.Actions = [oldNote, { ...oldNote, Time: '2026-01-01T00:00:01Z', Message: 'synthetic newer note' }];
  await waitFor(confirmed, 'new active Note must close the reopened episode', 20000);
  await roundTrip();
  await waitFor(confirmed, 'handled episode must remain handled after another route cycle', 20000);
  assert.equal(await value(actor.client, '__bosunMv3Probe.id', await isolated(actor, extensionId)), originalDocument);
  assert.equal(actor.nativePosts || 0, 0, 'Route continuity sent a server-side action');
  assert.deepEqual(actor.errors, []);
  await waitFor(() => value(storage.client,
    'chrome.storage.local.get("bosunNoteActionsV1").then(v=>v.bosunNoteActionsV1?.entries?.[0]?.history?.some(raw=>JSON.parse(raw).contexts.some(row=>row[0]==="123"&&row[3]?.total===2)))'),
    'settled context before route fixture disposal');
  await closePage(actor);
  await value(storage.client, `chrome.storage.local.remove(${JSON.stringify([actionKey, leaseKey])}).then(()=>true)`);
  console.log('Note reaction SPA passed (three real route cycles, old Note stays unhandled, newer Note clears guard, zero server writes).');
};
