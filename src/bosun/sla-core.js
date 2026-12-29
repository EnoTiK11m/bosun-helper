(function () {
  'use strict';

  const NS_PER_MS = 1_000_000n;
  const EXCELLENT = 180_000n * NS_PER_MS;
  const ACCEPTABLE = 360_000n * NS_PER_MS;
  const MAX_RECORDS = 4096;
  const preparedIncidents = new WeakMap();
  const noProofs = new Map();
  const severity = new Map(['none', 'normal', 'warning', 'critical', 'unknown'].map((name, rank) => [name, rank]));
  const actionTypes = new Map([
    ['none', { id: 0 }],
    ['Acknowledged', { id: 1, reaction: 'ACKNOWLEDGE', clears: true, requiresAck: true }],
    ['Closed', { id: 2, reaction: 'CLOSE', clears: true, closes: true }],
    ['Forgotten', { id: 3 }],
    ['ForceClosed', { id: 4, reaction: 'FORCE_CLOSE', closes: true }],
    ['Purged', { id: 5 }],
    ['Note', { id: 6, reaction: 'NOTE' }],
    ['DelayedClose', { id: 7, reaction: 'CLOSE', clears: true }],
    ['CancelClose', { id: 8 }]
  ]);
  const byTime = (left, right) => left.at < right.at ? -1 : Number(left.at > right.at);
  const milliseconds = nanos => Number(nanos) / Number(NS_PER_MS);

  function timestamp(value) {
    if (typeof value !== 'string') return null;
    const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
    if (!match) return null;
    const [, seconds, fraction = '', zone] = match;
    const nominal = Date.parse(seconds + 'Z');
    const base = zone === 'Z' ? nominal : Date.parse(seconds + zone);
    if (!Number.isFinite(base) || !Number.isFinite(nominal) ||
        new Date(nominal).toISOString().slice(0, 19) !== seconds || base <= 0) return null;
    return BigInt(base) * NS_PER_MS + BigInt(fraction.padEnd(9, '0'));
  }

  function utc(at) {
    const seconds = at / 1_000_000_000n;
    const fraction = String(at % 1_000_000_000n).padStart(9, '0').replace(/0+$/, '');
    return new Date(Number(seconds) * 1000).toISOString().slice(0, 19) + (fraction ? '.' + fraction : '') + 'Z';
  }

  function grade(elapsed) {
    if (elapsed < 0n) return 'UNKNOWN';
    if (elapsed <= EXCELLENT) return 'EXCELLENT';
    return elapsed <= ACCEPTABLE ? 'ACCEPTABLE' : 'BREACHED';
  }

  function identityKey(input) {
    const { origin, incidentId, alertKey } = input ?? {};
    const id = typeof incidentId === 'number' && Number.isSafeInteger(incidentId) ? String(incidentId) : incidentId;
    if (typeof id !== 'string' || !/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n ||
        typeof alertKey !== 'string' || !alertKey || typeof origin !== 'string') return null;
    try {
      const url = new URL(origin);
      if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin) return null;
    } catch {
      return null;
    }
    return JSON.stringify([origin, id, alertKey]);
  }

  function normalize(state, start, end) {
    if (!Array.isArray(state.Events) || !state.Events.length ||
        (state.Actions !== undefined && !Array.isArray(state.Actions))) return { error: 'HISTORY_INCOMPLETE' };
    if (state.Events.length + (state.Actions?.length ?? 0) > MAX_RECORDS) return { error: 'HISTORY_LIMIT' };

    const events = [];
    let eventsOrdered = true;
    for (const raw of state.Events) {
      const at = timestamp(raw?.Time);
      const status = raw?.Status;
      if (at === null || !severity.has(status) || raw.Unevaluated === true) return { error: 'INVALID_EVENT' };
      if (eventsOrdered && events.length && at < events.at(-1).at) eventsOrdered = false;
      events.push({ at, status, clears: [] });
    }
    if (!eventsOrdered) events.sort(byTime);
    let eventCount = 1;
    for (let index = 1; index < events.length; index++) {
      const event = events[index], previous = events[eventCount - 1];
      if (event.at === previous.at) {
        if (event.status !== previous.status) return { error: 'EVENT_ORDER_UNKNOWN' };
      } else events[eventCount++] = event;
    }
    events.length = eventCount;
    const first = events[0];
    const current = events.at(-1);
    let lastAbnormal, worst = 0, beforeStart = false;
    for (let index = 0; index < events.length; index++) {
      const event = events[index];
      const rank = severity.get(event.status);
      if (index && event.at < start) beforeStart = true;
      if (rank > severity.get('normal')) {
        lastAbnormal = event.status;
        if (rank > worst) worst = rank;
      }
    }
    if (first.at > start || severity.get(first.status) <= severity.get('normal') ||
        beforeStart || (end !== null && current.at > end) ||
        current.status !== state.CurrentStatus || worst !== severity.get(state.WorstStatus) ||
        lastAbnormal !== state.LastAbnormalStatus) return { error: 'EVENT_STATE_CONFLICT' };

    const actions = [];
    let actionsOrdered = true;
    for (const raw of state.Actions ?? []) {
      const at = timestamp(raw?.Time);
      const wireType = raw?.Type;
      const type = actionTypes.get(wireType);
      if (at === null || !type) return { error: 'INVALID_ACTION' };
      if (at < start) return { error: 'ACTION_BEFORE_INCIDENT' };
      const user = typeof raw.User === 'string' ? raw.User : '';
      if (actionsOrdered && actions.length && at < actions.at(-1).at) actionsOrdered = false;
      actions.push({ at, wireType, type, user });
    }
    if (!actionsOrdered) actions.sort(byTime);
    let sameTimeKeys = null, actionCount = 0;
    for (const action of actions) {
      const previous = actions[actionCount - 1];
      if (action.at === previous?.at) {
        sameTimeKeys ??= new Set([previous.wireType + '\0' + previous.user]);
        const key = action.wireType + '\0' + action.user;
        if (sameTimeKeys.has(key)) continue;
        sameTimeKeys.add(key);
      } else sameTimeKeys = null;
      actions[actionCount++] = action;
    }
    actions.length = actionCount;

    // Event.Time — начало оценки. До следующей оценки действие той же фазы
    // могло попасть по любую сторону записи перехода новой максимальной тяжести.
    let index = 0;
    for (const action of actions) {
      if (!action.type.clears) continue;
      while (index + 1 < events.length && events[index + 1].at <= action.at) index++;
      events[index].clears.push(action);
    }
    return { events, actions };
  }

  function transitionProofs(transitions, events) {
    if (transitions === undefined) return noProofs;
    if (!Array.isArray(transitions) || transitions.length > events.length) return null;
    const byTimestamp = new Map(events.slice(1).map((event, index) => [event.at, [events[index].status, event.status]]));
    const proofs = new Map();
    for (const item of transitions) {
      const at = timestamp(item?.time);
      const pair = byTimestamp.get(at);
      if (!pair || pair[0] !== item.fromStatus || pair[1] !== item.toStatus ||
          typeof item.fromNeedAck !== 'boolean' || typeof item.toNeedAck !== 'boolean') return null;
      const previous = proofs.get(at);
      if (previous && (previous.fromNeedAck !== item.fromNeedAck || previous.toNeedAck !== item.toNeedAck)) return null;
      proofs.set(at, item);
    }
    return proofs;
  }

  function applyClear(needAck, action) {
    if (needAck === null || (!needAck && action.type.requiresAck)) return null;
    return false;
  }

  function episodeFor(from, to) {
    if (from === 'warning' && to === 'critical') return 'WARNING_TO_CRITICAL_REACK';
    if (from !== 'unknown' && to === 'unknown') return 'ENTER_UNKNOWN_REACK';
    return null;
  }

  function mergePath(paths, key, path) {
    const existing = paths.get(key);
    if (!existing) {
      paths.set(key, path);
      return;
    }
    const episodes = existing.episodes.map((episode, index) => {
      if (!episode.boundary) return episode;
      const incoming = path.episodes[index].boundary;
      const earliest = Math.min(episode.boundary.earliest, incoming.earliest);
      const latest = Math.max(episode.boundary.latest, incoming.latest);
      return earliest === episode.boundary.earliest && latest === episode.boundary.latest
        ? episode : { ...episode, boundary: { ...episode.boundary, earliest, latest } };
    });
    paths.set(key, { ...existing, episodes });
  }

  function replay(events, start, needAck, proofs) {
    const initial = { at: start, status: events[0].status, reason: 'NEW_INCIDENT', evidence: 'SERVER_START' };
    let paths = [{ needAck: true, episodes: [initial], signature: '', unsupported: false }];
    let worst = severity.get(initial.status);
    for (const [index, event] of events.entries()) {
      if (event.clears.some((action, i, list) => i > 0 && action.at === list[i - 1].at &&
          (action.type.requiresAck || list[i - 1].type.requiresAck))) return { error: 'ACTION_ORDER_UNKNOWN' };

      const rank = severity.get(event.status);
      const increase = index > 0 && rank > worst;
      worst = Math.max(worst, rank);
      const proof = proofs.get(event.at);
      const possibilities = new Map();
      for (const path of paths) {
        if (!increase && !proof) {
          const after = event.clears.reduce(applyClear, path.needAck);
          if (after !== null) mergePath(possibilities, Number(after) + ':' + Number(path.unsupported) + path.signature,
            { ...path, needAck: after });
          continue;
        }

        // Для каждого разреза заранее считаем эффект суффикса действий.
        const afterFalse = [false];
        const afterTrue = [true];
        for (let cursor = event.clears.length - 1; cursor >= 0; cursor--) {
          const action = event.clears[cursor];
          afterTrue.push(afterFalse.at(-1));
          afterFalse.push(action.type.requiresAck ? null : afterFalse.at(-1));
        }
        let before = path.needAck;
        for (let cursor = 0; cursor <= event.clears.length && before !== null; cursor++) {
          const afterTransition = proof ? proof.toNeedAck : true;
          if (!proof || proof.fromNeedAck === before) {
            const remaining = event.clears.length - cursor;
            const after = (afterTransition ? afterTrue : afterFalse)[remaining];
            if (after !== null) {
              const reason = !before && afterTransition ? episodeFor(events[index - 1].status, event.status) : null;
              const unsupported = path.unsupported || (!before && afterTransition && !reason);
              const episodes = reason ? [...path.episodes, { at: event.at, status: event.status, reason,
                evidence: proof ? 'OBSERVED_TRANSITION' : 'PUBLIC_HISTORY_REPLAY',
                boundary: { clears: event.clears, earliest: cursor, latest: cursor, nextAt: events[index + 1]?.at } }] : path.episodes;
              const signature = reason ? path.signature + ':' + event.at : path.signature;
              const key = Number(after) + ':' + Number(unsupported) + signature;
              mergePath(possibilities, key, { needAck: after, episodes, signature, unsupported });
            }
          }
          if (cursor < event.clears.length) before = applyClear(before, event.clears[cursor]);
        }
      }
      paths = [...possibilities.values()];
    }

    const compatible = paths.filter(path => path.needAck === needAck);
    if (!compatible.length) return { error: 'NEED_ACK_HISTORY_CONFLICT' };
    if (compatible.some(path => path.unsupported)) return { error: 'UNAGREED_TRANSITION' };
    if (compatible.length !== 1) return { error: 'NEED_ACK_TRANSITION_UNKNOWN' };
    return compatible[0];
  }

  function actor(action, actorPolicy) {
    if (action.user === 'bosun') return 'system';
    if (!action.user || action.user === 'unknown' || action.user === 'anonymous') return 'unknown';
    try {
      return actorPolicy?.(action.user) ?? 'unknown';
    } catch {
      return 'unknown';
    }
  }

  function eventSide(action, episode) {
    if (action.at < episode.at) return -1;
    const { boundary } = episode;
    const certainBefore = boundary.clears[boundary.earliest - 1];
    if (certainBefore && (action.at < certainBefore.at || action === certainBefore)) return -1;
    if (action.at === episode.at) return 0;
    if (boundary.latest === 0) return 1;
    // Начало оценки и изменение NeedAck не атомарны. Действия до найденного
    // разреза относятся к прежнему эпизоду даже при более поздней метке.
    const certainAfter = boundary.clears[boundary.latest];
    if (certainAfter && (action.at > certainAfter.at || action === certainAfter)) return 1;
    if (boundary.nextAt !== undefined && action.at >= boundary.nextAt) return 1;
    return 0;
  }

  function firstReaction(actions, episode, upper, actorPolicy) {
    let candidate = null;
    for (const action of actions) {
      if (!action.type.reaction) continue;
      if (candidate && action.at > candidate.at) break;
      const lowerSide = episode.boundary ? eventSide(action, episode) : action.at < episode.at ? -1 : 1;
      const upperSide = upper?.transition ? eventSide(action, upper.transition) :
        upper?.closure && action.at > upper.at ? 1 : -1;
      if (lowerSide < 0 || upperSide > 0) continue;
      const role = actor(action, actorPolicy);
      if (role === 'system') continue;
      if (lowerSide === 0 || upperSide === 0) return { error: 'EVENT_ACTION_ORDER_UNKNOWN' };
      if (upper?.closure && action.at === upper.at && !action.type.closes) {
        return { error: 'CLOSURE_ACTION_ORDER_UNKNOWN' };
      }
      if (role !== 'operator') return { error: 'OPERATOR_UNVERIFIED' };
      if (candidate && candidate.type.reaction !== action.type.reaction) return { error: 'FIRST_ACTION_ORDER_UNKNOWN' };
      candidate = action;
    }
    return { candidate };
  }

  function clockBounds(clock) {
    if (!Number.isSafeInteger(clock?.nowMs) || !Number.isSafeInteger(clock?.uncertaintyMs) || clock.uncertaintyMs < 0) return null;
    const now = BigInt(clock.nowMs) * NS_PER_MS;
    const uncertainty = BigInt(clock.uncertaintyMs) * NS_PER_MS;
    return { low: now - uncertainty, high: now + uncertainty };
  }

  function waiting(bounds, start, newest) {
    if (!bounds) return { reason: 'CLOCK_UNVERIFIED' };
    if (bounds.high < newest) return { reason: 'CLOCK_CONFLICT' };
    // Снимок уже содержит эти факты. Серверное чтение произошло после их времени.
    const low = (bounds.low < newest ? newest : bounds.low) - start;
    const high = bounds.high - start;
    const lowGrade = grade(low);
    const sla = lowGrade === grade(high) ? lowGrade : 'UNKNOWN';
    return { sla, waitingMs: high === low ? milliseconds(low) : null,
      waitingRangeMs: Object.freeze([milliseconds(low), milliseconds(high)]),
      reason: sla === 'UNKNOWN' ? 'CLOCK_THRESHOLD_UNCERTAIN' : null };
  }

  function prepareIncident(input = {}) {
    const identity = identityKey(input);
    const state = input.state;
    const id = identity && JSON.parse(identity)[1];
    const latest = severity.has(state?.CurrentStatus) ? state.CurrentStatus : null;
    const nativeNeedAck = typeof state?.NeedAck === 'boolean' ? state.NeedAck : null;
    const start = timestamp(state?.Start);
    const result = {
      identity, origin: identity ? input.origin : null, incidentId: id,
      alertKey: identity ? input.alertKey : null,
      incidentStart: start === null ? null : utc(start),
      currentSeverity: latest, needAck: nativeNeedAck,
      source: input.source === 'incident' || input.source === 'dashboard' ? input.source : null,
      freshness: input.freshness ?? 'unverified',
      confidence: 'CONFIRMED', uncertainty: null,
      current: null, episodes: Object.freeze([])
    };
    const empty = { id: null, start: null, startReason: null, evidence: null, initialSeverity: null,
      reaction: 'AMBIGUOUS', firstReaction: null, reactionMs: null, waitingMs: null, waitingRangeMs: null,
      sla: 'UNKNOWN', breached: null, uncertainty: null };
    const prepared = Object.freeze({});
    const store = (view, timing = null) => {
      preparedIncidents.set(prepared, { view, timing });
      return prepared;
    };
    const ambiguous = (uncertainty, confidence = 'CONFLICTING') => store({
      ...result, confidence, uncertainty, current: Object.freeze({ ...empty, uncertainty })
    });

    if (input.conflict || !identity || !state ||
        identity !== identityKey({ origin: input.origin, incidentId: state.Id, alertKey: state.AlertKey })) {
      return ambiguous('INCIDENT_IDENTITY_CONFLICT');
    }
    if (input.historyConflict === true) return ambiguous('HISTORY_REVISION_CONFLICT');
    if (input.freshness === 'stale' || input.freshness === 'restored') return ambiguous('STALE_HISTORY', 'STALE');
    if (input.freshness !== 'observed' || !result.source) return ambiguous('UNVERIFIED_HISTORY', 'PRELIMINARY');
    if (!input.historyComplete) return ambiguous('HISTORY_INCOMPLETE', 'INCOMPLETE');
    if (input.profile !== 'bosun-public') return ambiguous('PROFILE_UNVERIFIED', 'PRELIMINARY');
    const end = state.End == null ? null : timestamp(state.End);
    if (start === null || !latest || nativeNeedAck === null || typeof state.Open !== 'boolean' ||
        (state.Open ? state.End != null : end === null || end < start)) return ambiguous('INVALID_INCIDENT_STATE', 'INCOMPLETE');

    const history = normalize(state, start, end);
    if (history.error) {
      const incomplete = ['HISTORY_INCOMPLETE', 'HISTORY_LIMIT', 'INVALID_EVENT', 'INVALID_ACTION'].includes(history.error);
      return ambiguous(history.error, incomplete ? 'INCOMPLETE' : 'CONFLICTING');
    }
    const proofs = transitionProofs(input.transitions, history.events);
    if (proofs === null) return ambiguous('TRANSITION_EVIDENCE_CONFLICT');
    const path = replay(history.events, start, nativeNeedAck, proofs);
    if (path.error) return ambiguous(path.error, path.error.endsWith('CONFLICT') ? 'CONFLICTING' : 'INCOMPLETE');

    // End может измениться при повторном Close. Действия после первого
    // окончательного закрытия не считаются первой реакцией.
    const closingAction = history.actions.find(action => action.type.closes);
    const closure = closingAction?.at ?? null;
    const lastClosure = history.actions.findLast(action => action.type.closes)?.at ?? null;
    if (state.Open ? closure !== null : closure === null || lastClosure !== end ||
        history.events.at(-1).at > closure || history.actions.some(action => action.type.requiresAck && action.at > closure)) {
      return ambiguous('CLOSURE_HISTORY_CONFLICT');
    }
    const lastActionAt = history.actions.at(-1)?.at ?? start;
    const lastEventAt = history.events.at(-1).at;
    const newest = lastActionAt > lastEventAt ? lastActionAt : lastEventAt;
    let openEpisodeAt = null;
    const episodes = path.episodes.map((episode, index) => {
      const next = path.episodes[index + 1];
      const upper = next ? { at: next.at, transition: next } : closure === null ? null : { at: closure, closure: true };
      const episodeStart = utc(episode.at);
      const event = { ...empty, id: JSON.stringify([identity, episodeStart]), start: episodeStart,
        startReason: episode.reason, evidence: episode.evidence, initialSeverity: episode.status };
      const { candidate, error } = firstReaction(history.actions, episode, upper, input.actorPolicy);
      if (error) return Object.freeze({ ...event, uncertainty: error });
      if (candidate) {
        const elapsed = candidate.at - episode.at;
        const sla = grade(elapsed);
        return Object.freeze({ ...event, reaction: 'REACTED', reactionMs: milliseconds(elapsed),
          firstReaction: Object.freeze({ type: candidate.type.reaction, time: utc(candidate.at) }),
          sla, breached: sla === 'BREACHED' });
      }

      if (upper?.closure && actor(closingAction, input.actorPolicy) === 'system') {
        return Object.freeze({ ...event, uncertainty: 'AUTOMATIC_CLOSURE_WITHOUT_REACTION' });
      }

      if (!upper) {
        openEpisodeAt = episode.at;
        return Object.freeze({ ...event, reaction: 'REQUIRED' });
      }

      const elapsed = upper.at - episode.at;
      const duration = milliseconds(elapsed);
      const sla = grade(elapsed);
      return Object.freeze({ ...event, reaction: 'REQUIRED', sla, breached: sla === 'BREACHED',
        waitingMs: duration, waitingRangeMs: Object.freeze([duration, duration]) });
    });
    const current = episodes.at(-1);
    return store({ ...result, episodes: Object.freeze(episodes), current,
      uncertainty: current.uncertainty, confidence: current.reaction === 'AMBIGUOUS' ? 'INCOMPLETE' : 'CONFIRMED' },
    { openEpisodeAt, newest, evidenceAfterStart: history.actions.length > 0 || history.events.length > 1 });
  }

  function projectIncident(prepared, { clock, pending = false, displayClock } = {}) {
    const record = preparedIncidents.get(prepared);
    if (!record) return null;
    const { view, timing } = record;
    const bounds = clockBounds(clock);
    const dataAsOfMs = bounds ? clock.nowMs : null;
    if (!timing) return Object.freeze({ ...view, dataAsOfMs });
    const { newest, openEpisodeAt, evidenceAfterStart } = timing;
    if (bounds && bounds.high < newest && evidenceAfterStart) {
      const uncertainty = 'CLOCK_HISTORY_CONFLICT';
      const current = Object.freeze({ id: null, start: null, startReason: null, evidence: null, initialSeverity: null,
        reaction: 'AMBIGUOUS', firstReaction: null, reactionMs: null, waitingMs: null, waitingRangeMs: null,
        sla: 'UNKNOWN', breached: null, uncertainty });
      return Object.freeze({ ...view, dataAsOfMs, confidence: 'CONFLICTING', uncertainty,
        current, episodes: Object.freeze([]) });
    }
    if (openEpisodeAt === null) return Object.freeze({ ...view, dataAsOfMs });

    const time = waiting(bounds, openEpisodeAt, newest);
    const display = clockBounds(displayClock);
    // Время отображения не доказывает отсутствие действия после серверного снимка.
    const duration = bounds && display && display.low >= bounds.low && display.high >= bounds.high
      ? waiting(display, openEpisodeAt, newest) : time;
    const sla = time.sla ?? 'UNKNOWN';
    const current = Object.freeze({ ...view.current, reaction: pending ? 'PENDING' : 'REQUIRED',
      sla, breached: sla === 'UNKNOWN' ? null : sla === 'BREACHED',
      waitingMs: duration.waitingMs ?? null, waitingRangeMs: duration.waitingRangeMs ?? null,
      uncertainty: time.reason ?? null });
    return Object.freeze({ ...view, dataAsOfMs, episodes: Object.freeze([...view.episodes.slice(0, -1), current]),
      current, uncertainty: current.uncertainty, confidence: pending || current.uncertainty ? 'PRELIMINARY' : 'CONFIRMED' });
  }

  function evaluateIncident(input = {}) {
    return projectIncident(prepareIncident(input), input);
  }

  function aggregateGroup(results) {
    const counts = { total: 0, required: 0, reacted: 0, pending: 0, breached: 0, ambiguous: 0, maxWaitingMs: null };
    const unique = new Set();
    for (const result of results) {
      if (!result?.current || (result.identity && unique.has(result.identity))) continue;
      if (result.identity) unique.add(result.identity);
      counts.total++;
      const current = result.current;
      if (current.reaction === 'REQUIRED') counts.required++;
      if (current.reaction === 'REACTED') counts.reacted++;
      if (current.reaction === 'PENDING') counts.pending++;
      if (current.breached === true) counts.breached++;
      if (current.reaction === 'AMBIGUOUS' || current.sla === 'UNKNOWN') counts.ambiguous++;
      const lower = current.waitingRangeMs?.[0];
      if (lower != null) counts.maxWaitingMs = Math.max(counts.maxWaitingMs ?? 0, lower);
    }
    return Object.freeze(counts);
  }

  const api = Object.freeze({ prepareIncident, projectIncident, evaluateIncident, aggregateGroup, identityKey });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.BosunHelperSlaCore = api;
})();
