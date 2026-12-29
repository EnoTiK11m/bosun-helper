'use strict';

const assert = require('node:assert/strict');
const { prepareIncident, projectIncident, evaluateIncident, identityKey, aggregateGroup } = require('../src/bosun/sla-core');

const origin = 'https://bosun.example.invalid';
const alertKey = 'synthetic{host=sample}';
const base = Date.parse('2026-01-01T12:00:00Z');
const iso = seconds => new Date(base + seconds * 1000).toISOString();
const event = (Status, seconds) => ({ Status, Time: iso(seconds) });
const action = (Type, seconds, User = 'operator-a') => ({ Type, Time: iso(seconds), User });
const actorPolicy = user => ['operator-a', 'operator-b'].includes(user) ? 'operator' :
  user === 'service-account' ? 'system' : 'unknown';
const ranks = ['none', 'normal', 'warning', 'critical', 'unknown'];

function fixture({
  id = 1, events = [event('warning', -0.02)], actions, ack = true, end,
  now = 5000, uncertaintyMs = 0, ...options
} = {}) {
  const ordered = [...events].sort((a, b) => Date.parse(a.Time) - Date.parse(b.Time));
  const worst = Math.max(...events.map(item => ranks.indexOf(item.Status)));
  return { origin, incidentId: id, alertKey, historyComplete: true, source: 'dashboard',
    freshness: 'observed', profile: 'bosun-public', actorPolicy,
    clock: now === null ? null : { nowMs: base + now * 1000, uncertaintyMs },
    state: { Id: id, AlertKey: alertKey, Start: iso(0), Open: end === undefined,
      End: end === undefined ? null : iso(end), NeedAck: ack, Events: events,
      CurrentStatus: ordered.at(-1)?.Status, WorstStatus: ranks[worst],
      LastAbnormalStatus: ordered.filter(item => ranks.indexOf(item.Status) > 1).at(-1)?.Status,
      ...(actions === undefined ? {} : { Actions: actions }) }, ...options };
}

function check(input, expectedReaction, expectedSla, expectedMs, expectedEpisodes = 1) {
  const result = evaluateIncident(input);
  assert.equal(result.episodes.length, expectedEpisodes, result.uncertainty);
  assert.equal(result.current.reaction, expectedReaction, result.uncertainty);
  assert.equal(result.current.sla, expectedSla, result.uncertainty);
  assert.equal(result.current.reactionMs, expectedMs);
  return result;
}

const warning = event('warning', -0.02);
const critical = event('critical', 600);
const unknown = event('unknown', 600);

check(fixture({ actions: [action('Note', 120)] }), 'REACTED', 'EXCELLENT', 120000);
check(fixture({ actions: [action('Acknowledged', 240)], ack: false }), 'REACTED', 'ACCEPTABLE', 240000);
check(fixture({ events: [event('critical', -0.02)], actions: [action('Note', 420)] }), 'REACTED', 'BREACHED', 420000);
check(fixture({ events: [warning, critical], actions: [action('Note', 120)] }), 'REACTED', 'EXCELLENT', 120000);
const escalation = check(fixture({ events: [warning, critical],
  actions: [action('Acknowledged', 60), action('Note', 720)] }), 'REACTED', 'EXCELLENT', 120000, 2);
assert.equal(escalation.episodes[0].reactionMs, 60000);
assert.equal(escalation.current.evidence, 'PUBLIC_HISTORY_REPLAY');
assert.equal(escalation.current.startReason, 'WARNING_TO_CRITICAL_REACK');
check(fixture({ events: [warning, event('critical', 300)],
  actions: [action('Acknowledged', 420)], ack: false }), 'REACTED', 'BREACHED', 420000);
check(fixture({ events: [event('critical', -0.02), event('warning', 600)],
  actions: [action('Note', 120)] }), 'REACTED', 'EXCELLENT', 120000);
const reUnknown = check(fixture({ events: [warning, unknown], now: 700,
  actions: [action('Acknowledged', 120)] }), 'REQUIRED', 'EXCELLENT', null, 2);
assert.equal(reUnknown.current.startReason, 'ENTER_UNKNOWN_REACK');
check(fixture({ events: [warning, unknown], actions: [action('Note', 120)] }), 'REACTED', 'EXCELLENT', 120000);
check(fixture({ events: [warning, event('normal', 240), event('warning', 600)],
  actions: [action('Acknowledged', 120)], ack: false }), 'REACTED', 'EXCELLENT', 120000);
check(fixture({ events: [event('unknown', -0.02)], now: 0 }), 'REQUIRED', 'EXCELLENT', null);

const old = check(fixture({ id: 8, actions: [action('Note', 120)] }), 'REACTED', 'EXCELLENT', 120000);
const replacement = check(fixture({ id: 9, now: 10 }), 'REQUIRED', 'EXCELLENT', null);
assert.notEqual(old.identity, replacement.identity);
assert.equal(old.alertKey, replacement.alertKey);
assert.equal(evaluateIncident({ ...fixture({ id: 9 }), state: fixture({ id: 8 }).state }).uncertainty, 'INCIDENT_IDENTITY_CONFLICT');
const silenced = fixture({ now: 361 });
silenced.state.Silenced = true;
check(silenced, 'REQUIRED', 'BREACHED', null);
check(fixture({ actions: [{ ...action('Note', 120, 'operator-b'), Message: '' }] }), 'REACTED', 'EXCELLENT', 120000);
// Транспортный отказ оставил историю пустой. Повтор найден только в серверной истории.
check(fixture({ pending: true, now: 60 }), 'PENDING', 'EXCELLENT', null);
check(fixture({ actions: [action('Note', 240)] }), 'REACTED', 'ACCEPTABLE', 240000);

const regularClose = fixture({ events: [warning, event('normal', 30)], actions: [action('Closed', 60)], ack: false, end: 60 });
assert.equal(check(regularClose, 'REACTED', 'EXCELLENT', 60000).current.firstReaction.type, 'CLOSE');
const forceClose = fixture({ actions: [action('ForceClosed', 60), action('Note', 70)], ack: true, end: 60 });
assert.equal(check(forceClose, 'REACTED', 'EXCELLENT', 60000).current.firstReaction.type, 'FORCE_CLOSE');
const delayedClose = fixture({ events: [warning, event('normal', 90)], actions: [action('DelayedClose', 60), action('Closed', 90, 'bosun')],
  ack: false, end: 90 });
assert.equal(check(delayedClose, 'REACTED', 'EXCELLENT', 60000).current.firstReaction.type, 'CLOSE');
assert.equal(check(fixture({ events: [warning, event('normal', 90)], actions: [action('Closed', 90, 'bosun')],
  ack: false, end: 90 }), 'AMBIGUOUS', 'UNKNOWN', null).uncertainty, 'AUTOMATIC_CLOSURE_WITHOUT_REACTION');
assert.equal(check(fixture({ actions: [action('ForceClosed', 60, 'bosun'), action('Note', 60)], end: 60 }),
  'AMBIGUOUS', 'UNKNOWN', null).uncertainty, 'CLOSURE_ACTION_ORDER_UNKNOWN');
const group = aggregateGroup([old, check(regularClose, 'REACTED', 'EXCELLENT', 60000),
  evaluateIncident(fixture({ id: 2, now: 400 })), evaluateIncident(fixture({ id: 3, now: 60 })),
  evaluateIncident(fixture({ id: 4, historyComplete: false })), old]);
assert.deepEqual(group, { total: 5, required: 2, reacted: 2, pending: 0, breached: 1, ambiguous: 1, maxWaitingMs: 400000 });

for (const [options, reason] of [
  [{ historyComplete: false, actions: [action('Note', 120)] }, 'HISTORY_INCOMPLETE'],
  [{ freshness: 'restored', actions: [action('Note', 120)] }, 'STALE_HISTORY'],
  [{ freshness: 'stale', actions: [action('Note', 120)] }, 'STALE_HISTORY'],
  [{ freshness: 'partial' }, 'UNVERIFIED_HISTORY'],
  [{ conflict: true, actions: [action('Note', 120)] }, 'INCIDENT_IDENTITY_CONFLICT'],
  [{ historyConflict: true, actions: [action('Note', 120)] }, 'HISTORY_REVISION_CONFLICT'],
  [{ actions: [action('Note', 120, 'anonymous')] }, 'OPERATOR_UNVERIFIED'],
  [{ actions: [action('Note', 120, 'unlisted'), action('Note', 180)] }, 'OPERATOR_UNVERIFIED'],
  [{ actions: [action('Note', -1)] }, 'ACTION_BEFORE_INCIDENT'],
  [{ actions: [{ Type: 'ack', Time: iso(120) }] }, 'INVALID_ACTION'],
  [{ actions: [], ack: false }, 'NEED_ACK_HISTORY_CONFLICT'],
  [{ actions: null }, 'HISTORY_INCOMPLETE'],
  [{ events: [] }, 'INVALID_INCIDENT_STATE']
]) {
  const result = check(fixture(options), 'AMBIGUOUS', 'UNKNOWN', null, reason === 'OPERATOR_UNVERIFIED' ? 1 : 0);
  assert.equal(result.uncertainty, reason);
}

const tied = check(fixture({ events: [warning, critical],
  actions: [action('Acknowledged', 60), action('Note', 600)] }), 'AMBIGUOUS', 'UNKNOWN', null, 2);
assert.equal(tied.uncertainty, 'EVENT_ACTION_ORDER_UNKNOWN');
assert.equal(tied.episodes[0].reactionMs, 60000);
assert.equal(check(fixture({
  actions: [action('Acknowledged', 60), action('Note', 60, 'operator-b')], ack: false
}), 'AMBIGUOUS', 'UNKNOWN', null).uncertainty, 'FIRST_ACTION_ORDER_UNKNOWN');
check(fixture({ actions: [action('Note', 60, 'operator-b'), action('Note', 60)] }), 'REACTED', 'EXCELLENT', 60000);
check(fixture({ actions: [action('Note', 60), action('Note', 70, 'unlisted')] }), 'REACTED', 'EXCELLENT', 60000);
check(fixture({ actions: [{ ...action('none', 30), Message: 'текст без реакции' }, action('Note', 120)] }), 'REACTED', 'EXCELLENT', 120000);
check(fixture({ events: [critical, warning], actions: [action('Note', 800), action('Note', 120), action('Note', 120)] }),
  'REACTED', 'EXCELLENT', 120000);
check(fixture({ actions: [action('Note', 60, 'service-account'), action('Note', 120, 'operator-b')] }), 'REACTED', 'EXCELLENT', 120000);

const repeated = fixture({ events: [warning, critical, event('unknown', 900)],
  actions: [action('Acknowledged', 60), action('Acknowledged', 720), action('Note', 1020)] });
assert.deepEqual(check(repeated, 'REACTED', 'EXCELLENT', 120000, 3).episodes.map(episode => episode.reactionMs), [60000, 120000, 120000]);
const activeMax = fixture({ events: [event('critical', -0.02), event('warning', 200), critical], ack: false,
  actions: [action('Acknowledged', 60)] });
check(activeMax, 'REACTED', 'EXCELLENT', 60000);
const possibleBoundary = fixture({ events: [warning, critical], actions: [action('DelayedClose', 650)], ack: false });
check(possibleBoundary, 'REACTED', 'BREACHED', 650000);
const witnessed = check(fixture({ events: [warning, critical], actions: [action('Acknowledged', 60), action('Note', 720)],
  transitions: [{ time: iso(600), fromStatus: 'warning', toStatus: 'critical', fromNeedAck: false, toNeedAck: true }] }),
'REACTED', 'EXCELLENT', 120000, 2);
assert.equal(witnessed.current.evidence, 'OBSERVED_TRANSITION');
const unagreed = fixture({ events: [warning, event('normal', 200), critical], actions: [action('Acknowledged', 60)] });
assert.equal(check(unagreed, 'AMBIGUOUS', 'UNKNOWN', null, 0).uncertainty, 'UNAGREED_TRANSITION');

for (const [duration, label] of [
  [0, 'EXCELLENT'], [179999, 'EXCELLENT'], [180000, 'EXCELLENT'], [180001, 'ACCEPTABLE'],
  [359999, 'ACCEPTABLE'], [360000, 'ACCEPTABLE'], [360001, 'BREACHED']
]) {
  check(fixture({ actions: [action('Note', duration / 1000)] }), 'REACTED', label, duration);
  check(fixture({ now: duration / 1000 }), 'REQUIRED', label, null);
}
assert.equal(check(fixture({ actions: [{ Type: 'Note', User: 'operator-a', Time: '2026-01-01T14:03:00.000000001+02:00' }] }),
  'REACTED', 'ACCEPTABLE', 180000.000001).current.firstReaction.time, '2026-01-01T12:03:00.000000001Z');
check(fixture({ actions: [{ Type: 'Note', User: 'operator-a', Time: '2026-01-01T12:06:00.000000001Z' }] }),
  'REACTED', 'BREACHED', 360000.000001);
assert.equal(check(fixture({ now: 360, uncertaintyMs: 1000 }), 'REQUIRED', 'UNKNOWN', null).uncertainty, 'CLOCK_THRESHOLD_UNCERTAIN');
assert.equal(check(fixture({ now: -20 }), 'REQUIRED', 'UNKNOWN', null).uncertainty, 'CLOCK_CONFLICT');
assert.equal(check(fixture({ now: null }), 'REQUIRED', 'UNKNOWN', null).uncertainty, 'CLOCK_UNVERIFIED');
assert.equal(check(fixture({ now: -20, actions: [action('Note', 120)] }), 'AMBIGUOUS', 'UNKNOWN', null, 0).uncertainty, 'CLOCK_HISTORY_CONFLICT');
check(fixture({ now: null, actions: [action('Note', 120)] }), 'REACTED', 'EXCELLENT', 120000);

const serialized = JSON.stringify(repeated);
const restarted = JSON.parse(serialized);
restarted.actorPolicy = actorPolicy;
assert.deepEqual(evaluateIncident(restarted), evaluateIncident(repeated));
assert.ok(Object.isFrozen(escalation.current.firstReaction));
assert.equal(identityKey({ origin, incidentId: 9007199254740992, alertKey }), null);
assert.ok(identityKey({ origin, incidentId: '9007199254740992', alertKey }));


// Две сохранённые квитанции Ack вынуждают разрез между ними: в одной
// непрерывной фазе Bosun отклоняет повторный Ack после сброса NeedAck.
const straddlingAcks = fixture({ events: [warning, critical],
  actions: [action('Acknowledged', 610), action('Acknowledged', 650)], ack: false });
const forcedCut = check(straddlingAcks, 'REACTED', 'EXCELLENT', 50000, 2);
assert.deepEqual(forcedCut.episodes.map(episode => episode.reactionMs), [610000, 50000]);
assert.equal(forcedCut.episodes[0].breached, true);
const unplacedNote = fixture({ events: [warning, critical],
  actions: [action('Acknowledged', 610), action('Note', 630), action('Acknowledged', 650)], ack: false });
const forcedCutWithNote = check(unplacedNote, 'AMBIGUOUS', 'UNKNOWN', null, 2);
assert.equal(forcedCutWithNote.current.uncertainty, 'EVENT_ACTION_ORDER_UNKNOWN');
assert.equal(forcedCutWithNote.episodes[0].reactionMs, 610000);

for (const input of [
  fixture({ actions: [action('ForceClosed', 60)], end: 70 }),
  fixture({ actions: [action('ForceClosed', 60), action('Acknowledged', 70)], ack: false, end: 60 }),
  fixture({ events: [warning, event('normal', 70)], actions: [action('ForceClosed', 60), action('Closed', 80)],
    ack: false, end: 80 })
]) {
  assert.equal(check(input, 'AMBIGUOUS', 'UNKNOWN', null, 0).uncertainty, 'CLOSURE_HISTORY_CONFLICT');
}
const repeatClose = check(fixture({ actions: [action('ForceClosed', 60), action('ForceClosed', 70)], end: 70 }),
  'REACTED', 'EXCELLENT', 60000);
assert.equal(repeatClose.current.firstReaction.type, 'FORCE_CLOSE');

const overlappingStart = check(fixture({ now: 0.1, uncertaintyMs: 200 }), 'REQUIRED', 'EXCELLENT', null);
assert.deepEqual(overlappingStart.current.waitingRangeMs, [0, 300]);
const overlappingHistory = check(fixture({ events: [warning, critical], now: 600, uncertaintyMs: 400,
  actions: [action('Acknowledged', 60)] }), 'REQUIRED', 'EXCELLENT', null, 2);
assert.deepEqual(overlappingHistory.current.waitingRangeMs, [0, 400]);

let authorCalls = 0;
const staticInput = fixture({ events: [warning, critical], actions: [action('Acknowledged', 60)], now: 650,
  actorPolicy(user) { authorCalls++; return actorPolicy(user); } });
const prepared = prepareIncident(staticInput);
const resolvedCalls = authorCalls;
const read = projectIncident(prepared, { clock: staticInput.clock });
assert.deepEqual(read, evaluateIncident(staticInput));
const display = projectIncident(prepared, { clock: staticInput.clock, pending: true,
  displayClock: { nowMs: base + 980000, uncertaintyMs: 100 } });
assert.equal(display.current.reaction, 'PENDING');
assert.equal(display.current.sla, 'EXCELLENT', 'Время экрана не доказывает нарушение после чтения');
assert.deepEqual(display.current.waitingRangeMs, [379900, 380100]);
assert.strictEqual(display.episodes[0], read.episodes[0], 'Завершённый эпизод повторно не строится');
const proofLater = projectIncident(prepared, { clock: { nowMs: base + 961000, uncertaintyMs: 100 } });
assert.equal(proofLater.current.sla, 'BREACHED');
assert.equal(authorCalls, resolvedCalls * 2, 'Проекция не перечитывает авторов и историю');
assert.equal(JSON.stringify(prepared), '{}');

let seed = 0x2100;
function random(max) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed % max;
}
function shuffle(values) {
  const shuffled = values.slice();
  for (let cursor = shuffled.length - 1; cursor > 0; cursor--) {
    const index = random(cursor + 1);
    [shuffled[cursor], shuffled[index]] = [shuffled[index], shuffled[cursor]];
  }
  return shuffled;
}
// Эталон хранит первый операторский ответ при постановке события, до
// сериализации в историю. Переупорядочение и точные дубликаты должны
// сохранить один и тот же вывод. Порог считает независимая таблица.
for (let run = 0; run < 128; run++) {
  const firstMs = random(660000);
  const secondMs = random(660000);
  const actionTime = tick => new Date(base + tick).toISOString();
  const episodeMs = 800000;
  const actions = [
    { Type: 'Note', User: 'operator-b', Time: actionTime(firstMs) },
    { Type: 'Acknowledged', User: 'operator-a', Time: actionTime(710000) },
    { Type: 'Note', User: 'operator-b', Time: actionTime(episodeMs + secondMs) },
    { Type: 'Note', User: 'operator-a', Time: actionTime(episodeMs + 700000) }
  ];
  const events = [warning, event('critical', episodeMs / 1000)];
  const label = ms => ms > 360000 ? 'BREACHED' : ms > 180000 ? 'ACCEPTABLE' : 'EXCELLENT';
  const baseCase = fixture({ events, actions, now: 1600 });
  const result = check(baseCase, 'REACTED', label(secondMs), secondMs, 2);
  assert.equal(result.episodes[0].reactionMs, firstMs);
  assert.equal(result.episodes[0].sla, label(firstMs));
  const shuffled = fixture({ events: shuffle([...events, events[0]]),
    actions: shuffle([...actions, actions[random(actions.length)]]), now: 1600 });
  assert.deepEqual(evaluateIncident(shuffled), result);
}

console.log('SLA core passed (replay, 128 генеративных последовательностей, наносекунды, причинный разрез, проекция, группа).');
