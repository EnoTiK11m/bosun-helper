(() => {
  'use strict';

  const PROFILE = 'bosun-public';
  const MAX_ACTIVE = 2000;
  const MAX_RECENT = 128;
  const MAX_DETAIL_QUEUE = 8;
  const MAX_DETAIL_REQUESTS = 20;
  const DETAIL_WINDOW_MS = 60_000;
  const MAX_DETAIL_BYTES = 8 * 1024 * 1024;
  const ACTIVE_TTL_MS = 30_000;
  const RECENT_TTL_MS = 10 * 60_000;
  const MAX_TRANSPORT_MS = 5000;
  const PEER_CLOCK_TOLERANCE_MS = 1000;
  const SECTIONS = ['NeedAck', 'Acknowledged'];
  const isObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

  function readConfig(value) {
    if (!isObject(value) || value.profile !== PROFILE || !Array.isArray(value.operators)) return null;
    const users = list => new Set(Array.isArray(list)
      ? list.slice(0, 1000).filter(user => typeof user === 'string' && user.length > 0 && user.length <= 256)
      : []);
    const operators = users(value.operators);
    const system = users(value.systemUsers);
    system.add('bosun');
    return Object.freeze({
      profile: PROFILE,
      trustHttpDate: value.trustHttpDate === true,
      actorPolicy: user => system.has(user) ? 'system' : operators.has(user) ? 'operator' : 'unknown'
    });
  }

  function createClockReader({ monotonic = () => performance.now(), wall = Date.now,
    timelineOrigin = performance.timeOrigin } = {}) {
    const start = () => ({ monotonicMs: monotonic(), wallMs: wall() });
    function elapsed(since, until = start()) {
      if (!since || !Number.isFinite(since.monotonicMs) || !Number.isFinite(since.wallMs)) return null;
      const duration = until.monotonicMs - since.monotonicMs;
      return Number.isFinite(duration) && duration >= 0 &&
        Math.abs(until.wallMs - since.wallMs - duration) <= 1000 ? duration : null;
    }
    function sample(since, dateHeader, ageHeader) {
      const received = start();
      const transit = elapsed(since, received);
      const serverTime = typeof dateHeader === 'string' &&
        /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(dateHeader)
        ? Date.parse(dateHeader) : NaN;
      if (transit === null || transit > MAX_TRANSPORT_MS || !Number.isFinite(serverTime) ||
        new Date(serverTime).toUTCString() !== dateHeader || ageHeader != null && ageHeader !== '0') return null;
      // Date округлён вниз до секунды и может быть сформирован после чтения состояния.
      // Нижняя граница учитывает длительность всего запроса, верхняя — точность Date.
      const transportMs = Math.ceil(transit);
      const nowMs = serverTime - transportMs + Math.floor((1000 + transportMs) / 2);
      return Object.freeze({ ...received, nowMs, uncertaintyMs: Math.ceil((1000 + transportMs) / 2), transportMs });
    }
    function current(sampled) {
      const duration = elapsed(sampled);
      if (duration === null || duration > ACTIVE_TTL_MS) return undefined;
      // Оценка относится к моменту чтения истории. Между снимками уже могла появиться реакция.
      return { nowMs: sampled.nowMs, uncertaintyMs: sampled.uncertaintyMs };
    }
    function exportStamp(stamp) {
      return stamp && Number.isSafeInteger(stamp.wallMs) && Number.isFinite(stamp.monotonicMs)
        ? [stamp.wallMs, Math.floor(timelineOrigin + stamp.monotonicMs)] : null;
    }

    function importStamp(stamp, ttlMs) {
      if (!Array.isArray(stamp) || stamp.length !== 2 || !stamp.every(Number.isSafeInteger)) return null;
      const received = start();
      const elapsedMs = Math.floor(timelineOrigin + received.monotonicMs) - stamp[1];
      if (elapsedMs < 0 || elapsedMs > ttlMs || Math.abs(received.wallMs - stamp[0] - elapsedMs) > PEER_CLOCK_TOLERANCE_MS) {
        return null;
      }
      return { wallMs: stamp[0], monotonicMs: received.monotonicMs - elapsedMs };
    }

    function exportSample(sampled) {
      const stamp = exportStamp(sampled);
      return stamp && current(sampled)
        ? ['http-date', stamp, sampled.nowMs, sampled.uncertaintyMs, sampled.transportMs] : null;
    }

    function importSample(wire, { started, observed }) {
      if (!Array.isArray(wire) || wire.length !== 5 || wire[0] !== 'http-date') return null;
      const [, stamp, nowMs, uncertaintyMs, transportMs] = wire;
      if (!Number.isSafeInteger(nowMs) || nowMs <= 0 ||
          !Number.isSafeInteger(transportMs) || transportMs < 0 || transportMs > MAX_TRANSPORT_MS ||
          uncertaintyMs !== Math.ceil((1000 + transportMs) / 2) ||
          (nowMs + transportMs - Math.floor((1000 + transportMs) / 2)) % 1000 !== 0) return null;
      const received = importStamp(stamp, ACTIVE_TTL_MS);
      if (!received || received.wallMs < started || received.wallMs > observed) return null;
      return { ...received, nowMs, uncertaintyMs, transportMs };
    }

    function display(sampled) {
      const fixed = current(sampled);
      if (!fixed) return undefined;
      // Это только проекция ожидания для UI. Классификация остаётся привязана к снимку.
      const duration = elapsed(sampled);
      return duration === null ? undefined : { nowMs: fixed.nowMs + Math.floor(duration), uncertaintyMs: fixed.uncertaintyMs + 1 };
    }
    return Object.freeze({ start, sample, current, elapsed, exportStamp, importStamp, exportSample, importSample, display });
  }

  function nativeEnvelope(payload) {
    return isObject(payload?.Groups) &&
      (payload.TimeAndDate === null || Array.isArray(payload.TimeAndDate) &&
        payload.TimeAndDate.every(Number.isSafeInteger)) &&
      Number.isSafeInteger(payload.FailingAlerts) && payload.FailingAlerts >= 0 &&
      Number.isSafeInteger(payload.UnclosedErrors) && payload.UnclosedErrors >= 0;
  }

  const stateFields = ['Id', 'AlertKey', 'Start', 'End', 'Open', 'NeedAck', 'CurrentStatus', 'WorstStatus', 'LastAbnormalStatus'];
  const eventFields = ['Time', 'Status', 'Unevaluated'];
  const actionFields = ['Time', 'Type', 'User'];
  const severityValues = ['none', 'normal', 'warning', 'critical', 'unknown'];
  const reactionValues = ['REQUIRED', 'PENDING', 'REACTED', 'AMBIGUOUS'];
  const actionValues = ['ACKNOWLEDGE', 'NOTE', 'CLOSE', 'FORCE_CLOSE'];
  const slaValues = ['EXCELLENT', 'ACCEPTABLE', 'BREACHED', 'UNKNOWN'];
  const timeWire = value => typeof value === 'string' && value.length <= 31 &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value) && Number.isFinite(Date.parse(value));
  const codeWire = value => value === null || typeof value === 'string' && /^[A-Z_]{1,60}$/.test(value);
  const durationWire = value => value === null || Number.isFinite(value) && value >= 0;

  function historyRecords(state) {
    return Array.isArray(state.Events) && (state.Actions === undefined || Array.isArray(state.Actions))
      ? state.Events.length + (state.Actions?.length ?? 0) : Infinity;
  }

  function cacheState(state) {
    return [
      stateFields.map(field => state[field]),
      state.Events.map(event => eventFields.map(field => event?.[field])),
      state.Actions?.map(action => actionFields.map(field => action?.[field]))
    ];
  }

  function matchesState([summary, events, actions], state) {
    return stateFields.every((field, index) => summary[index] === state[field]) &&
      Array.isArray(state.Events) && events.length === state.Events.length &&
      events.every((row, i) => eventFields.every((field, fieldIndex) => row[fieldIndex] === state.Events[i]?.[field])) &&
      (actions === undefined ? state.Actions === undefined :
        Array.isArray(state.Actions) && actions.length === state.Actions.length &&
        actions.every((row, i) => actionFields.every((field, fieldIndex) => row[fieldIndex] === state.Actions[i]?.[field])));
  }

  function episodePacket(episode) {
    return [episode.start, episode.startReason, episode.evidence, episode.initialSeverity,
      episode.reaction, episode.firstReaction?.type ?? null, episode.firstReaction?.time ?? null,
      episode.reactionMs, episode.waitingMs, episode.waitingRangeMs, episode.sla, episode.breached, episode.uncertainty];
  }

  function readEpisode(packet, identity) {
    if (!Array.isArray(packet) || packet.length !== 13) return null;
    const [start, startReason, evidence, initialSeverity, reaction, type, time, reactionMs, waitingMs,
      waitingRangeMs, sla, breached, uncertainty] = packet;
    if (!timeWire(start) || !startReason || !codeWire(startReason) || !evidence || !codeWire(evidence) ||
        !severityValues.includes(initialSeverity) || !reactionValues.includes(reaction) || !slaValues.includes(sla) ||
        !durationWire(reactionMs) || !durationWire(waitingMs) || !codeWire(uncertainty) ||
        breached !== (sla === 'UNKNOWN' ? null : sla === 'BREACHED') ||
        (waitingRangeMs !== null && (!Array.isArray(waitingRangeMs) || waitingRangeMs.length !== 2 ||
          waitingRangeMs.some(value => value === null || !durationWire(value)) || waitingRangeMs[0] > waitingRangeMs[1]))) return null;
    if (reaction === 'REACTED' ? (!actionValues.includes(type) || !timeWire(time) || reactionMs === null || Date.parse(time) < Date.parse(start)) :
      (type !== null || time !== null || reactionMs !== null)) return null;
    return Object.freeze({ id: JSON.stringify([identity, start]), start, startReason, evidence, initialSeverity, reaction,
      firstReaction: type ? Object.freeze({ type, time }) : null,
      reactionMs, waitingMs, waitingRangeMs: waitingRangeMs && Object.freeze([...waitingRangeMs]), sla, breached, uncertainty });
  }
  async function readBosunIncident(origin, incidentId, signal) {
    const endpoint = new URL('/api/incidents/events', origin);
    endpoint.searchParams.set('id', incidentId);
    const response = await fetch(endpoint.href, { method: 'GET', signal, credentials: 'same-origin',
      cache: 'no-store', redirect: 'error', headers: { Accept: 'application/json' } });
    if (!response.ok || response.url !== endpoint.href ||
      Number(response.headers.get('content-length')) > MAX_DETAIL_BYTES || !response.body?.getReader) {
      throw new Error('Не удалось прочитать историю инцидента');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '', size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return JSON.parse(text + decoder.decode());
        size += value.byteLength;
        if (size > MAX_DETAIL_BYTES) throw new Error('История инцидента превышает лимит');
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      try { await reader.cancel(); } catch (_) {}
      reader.releaseLock();
    }
  }

  function createSlaRuntime({ origin, config, core = globalThis.BosunHelperSlaCore,
    getExactIdentity, isPending = () => false, clockReader = createClockReader(),
    readIncident = readBosunIncident, canReadDetails = () => false,
    publishLeaderUpdate, withLeaderRead }) {
    if (!config || !core || typeof origin !== 'string' || typeof getExactIdentity !== 'function') return null;
    let active = new Map(), inventory = new Map(), recent = new Map();
    let groups = Object.freeze([]), stamp = null, version = 0, status = 'unverified', source = null;
    let readWindow = null, previousPayload = null, canScheduleDetails = false, currentByAlertKey = new Map();
    let acceptedGeneration = null, activeClock = null;
    let queue = [], attemptTimes = [];
    let requests = 0, skipped = 0;
    const inFlight = new Map();
    const sameWindow = (a, b) => a && b && a.started === b.started && a.observed === b.observed;
    const keyOf = identity => identity && core.identityKey(identity);
    const scoped = exact => exact ? Object.freeze({ origin, incidentId: exact.id, alertKey: exact.key }) : null;
    const sameGeneration = (a, b) => a && b && a.term === b.term && a.seq === b.seq &&
      a.leaderTabId === b.leaderTabId && a.fetchedAt === b.fetchedAt;
    const pending = identity => Boolean(identity && isPending(identity.incidentId, identity.alertKey));
    const detailsAllowed = () => currentStatus() === 'observed' && canScheduleDetails && canReadDetails();

    function evaluate(identity, state, metadata, priorCache, cache) {
      const input = {
        origin, incidentId: identity?.incidentId, alertKey: identity?.alertKey, state,
        profile: config.profile, actorPolicy: config.actorPolicy, ...metadata
      };
      if (!core.prepareIncident || !core.projectIncident) return { result: core.evaluateIncident(input), cache: null };
      const retained = cache && metadata.historyComplete && !metadata.conflict && !metadata.historyConflict;
      const previous = retained && priorCache && matchesState(priorCache.state, state) ? priorCache : null;
      const prepared = previous?.prepared ?? core.prepareIncident(input);
      return {
        result: core.projectIncident(prepared, { clock: metadata.clock, pending: metadata.pending }),
        cache: retained ? previous ?? { prepared, state: cacheState(state) } : null,
        prepared
      };
    }

    function retainsReactions(result, settled) {
      return (settled || []).every(prior => prior.reaction !== 'REACTED' ||
        result.episodes.some(episode => episode.id === prior.id && episode.reaction === 'REACTED' &&
          episode.firstReaction.type === prior.firstReaction.type && episode.firstReaction.time === prior.firstReaction.time));
    }
    function reconcileHistory(identity, state, metadata, settled, previousCache, cache = false) {
      const evaluated = evaluate(identity, state, metadata, previousCache, cache);
      const answer = evaluated.result;
      if (evaluated.cache && evaluated.cache === previousCache && settled?.length) return { ...evaluated, settled };
      if (answer.uncertainty !== 'CLOCK_HISTORY_CONFLICT' && settled?.length && metadata.historyComplete &&
          !metadata.conflict && !retainsReactions(answer, settled)) {
        return {
          result: evaluate(identity, state, { ...metadata, historyConflict: true }).result,
          settled
        };
      }
      const confirmed = answer.episodes.filter(episode => episode.reaction === 'REACTED');
      return { ...evaluated, settled: confirmed.length ? confirmed : settled };
    }

    function recentPacket(record) {
      const result = record.result;
      const stamp = clockReader.exportStamp(record.completed);
      if (!stamp || record.status !== 'read' || result?.confidence !== 'CONFIRMED' ||
          result.current?.reaction !== 'REACTED' || result.episodes.length > 3) return null;
      return [String(record.identity.incidentId), record.identity.alertKey, stamp, result.incidentStart,
        result.currentSeverity, result.needAck, result.episodes.map(episodePacket)];
    }

    function getSnapshotExtensionData(sampled) {
      pruneRecent();
      return { version: 1, complete: currentStatus() === 'observed', clock: config.trustHttpDate ? clockReader.exportSample(sampled) : null,
        recent: [...recent.values()].map(recentPacket).filter(Boolean) };
    }

    function readPeerResult(packet) {
      if (!Array.isArray(packet) || packet.length !== 7) return null;
      const [incidentId, alertKey, stamp, incidentStart, currentSeverity, needAck, episodesWire] = packet;
      if (typeof alertKey !== 'string' || alertKey.length > 2048 || typeof incidentId !== 'string' ||
          !timeWire(incidentStart) || !severityValues.includes(currentSeverity) || typeof needAck !== 'boolean' ||
          !Array.isArray(episodesWire) || !episodesWire.length || episodesWire.length > 3) return null;
      const identity = Object.freeze({ origin, incidentId, alertKey });
      const key = keyOf(identity);
      const completed = clockReader.importStamp(stamp, RECENT_TTL_MS);
      if (!key || !completed || active.has(key)) return null;
      const episodes = episodesWire.map(episode => readEpisode(episode, key));
      const current = episodes.at(-1);
      if (episodes.some(episode => !episode) || current.reaction !== 'REACTED' || episodes[0].start !== incidentStart) return null;
      const result = Object.freeze({ ...identity, identity: key, incidentStart, currentSeverity, needAck,
        source: 'incident', freshness: 'observed', dataAsOfMs: null, confidence: 'CONFIRMED',
        uncertainty: null, episodes: Object.freeze(episodes), current });
      return { key, record: { identity, completed, status: 'read', result } };
    }

    function applyRecent(data) {
      if (data?.version !== 1 || !Array.isArray(data.recent) || data.recent.length > MAX_RECENT) return;
      pruneRecent();
      for (const packet of data.recent) {
        const accepted = readPeerResult(packet);
        if (!accepted) continue;
        const { key, record } = accepted;
        const prior = recent.get(key);
        if (prior?.conflict || (prior?.completed && prior.completed.wallMs >= record.completed.wallMs) ||
            !retainsReactions(record.result, prior?.settled ?? prior?.result?.episodes)) continue;
        if (!prior && !reserveRecent()) continue;
        inFlight.get(key)?.abort();
        recent.set(key, record);
        version++;
      }
    }

    function applyLeaderExtensionUpdate(data, generation) {
      if (source !== 'follower' || currentStatus() !== 'observed' || !sameGeneration(acceptedGeneration, generation)) return false;
      applyRecent(data);
      return true;
    }

    function completedRecent(record, status, result = null) {
      record.status = status;
      record.result = result;
      record.completed = clockReader.start();
      version++;
      const packet = recentPacket(record);
      if (packet && acceptedGeneration && publishLeaderUpdate && source === 'leader') {
        void Promise.resolve(publishLeaderUpdate({ version: 1, recent: [packet] }, acceptedGeneration)).catch(() => undefined);
      }
    }

    function pruneRecent() {
      for (const [key, record] of recent) {
        const age = clockReader.elapsed(record.completed || record.observed);
        if (!inFlight.has(key) && (age === null || age > RECENT_TTL_MS)) recent.delete(key);
      }
    }

    function reserveRecent() {
      if (recent.size < MAX_RECENT) return true;
      const replace = [...recent].find(([key, row]) => row.status !== 'pending' && !inFlight.has(key));
      return Boolean(replace && recent.delete(replace[0]));
    }

    function recordDisappearance(key, item, conflict) {
      if (recent.has(key)) return;
      if (!reserveRecent()) { skipped++; return; }
      recent.set(key, { identity: item.identity, status: 'awaiting-leader', result: null, conflict,
        settled: item.settled, observed: clockReader.start() });
    }

    function enqueueDisappeared() {
      for (const [key, record] of recent) {
        if (record.status !== 'awaiting-leader' || inFlight.has(key)) continue;
        if (queue.length < MAX_DETAIL_QUEUE) {
          record.status = 'pending';
          queue.push([key, record]);
        } else {
          skipped++;
          completedRecent(record, 'budget-exhausted');
        }
      }
    }

    async function readClosure(key, record, controller, attempt) {
      let requested = false;
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(4500)]);
        const read = () => {
          if (signal.aborted || recent.get(key) !== record || !detailsAllowed()) return undefined;
          requested = true;
          requests++;
          return readIncident(origin, record.identity.incidentId, signal);
        };
        const obtained = withLeaderRead
          ? await withLeaderRead(acceptedGeneration, String(record.identity.incidentId), read)
          : { accepted: true, value: await read() };
        if (controller.signal.aborted || recent.get(key) !== record || active.has(key)) return;
        if (signal.aborted) { completedRecent(record, 'detail-unavailable'); return; }
        if (!obtained?.accepted || !requested || !detailsAllowed()) {
          record.status = 'awaiting-leader';
          return;
        }
        const state = obtained.value;
        const identity = scoped(getExactIdentity({ State: state }));
        if (keyOf(identity) !== key || state.AlertKey !== record.identity.alertKey) {
          completedRecent(record, 'identity-conflict');
        } else if (state.Open !== false || !state.End) {
          completedRecent(record, 'closure-unconfirmed');
        } else {
          const linked = currentByAlertKey.get(record.identity.alertKey);
          const conflict = record.conflict || Boolean(linked && linked.incidentId !== identity.incidentId && pending(identity));
          const { result } = reconcileHistory(identity, state, {
            source: 'incident', freshness: 'observed', historyComplete: true, conflict, pending: pending(identity)
          }, record.settled);
          completedRecent(record, 'read', result);
        }
      } catch (_) {
        if (!controller.signal.aborted && recent.get(key) === record) completedRecent(record, 'detail-unavailable');
      } finally {
        if (!requested) attemptTimes = attemptTimes.filter(mark => mark !== attempt);
        if (inFlight.get(key) === controller) inFlight.delete(key);
        drain();
      }
    }

    function drain() {
      if (!detailsAllowed()) return;
      while (queue.length && inFlight.size < 2) {
        const [key, record] = queue.shift();
        if (recent.get(key) !== record || record.status !== 'pending' || active.has(key)) continue;
        const age = clockReader.elapsed(record.observed);
        if (age === null || age > ACTIVE_TTL_MS) { completedRecent(record, 'not-current'); continue; }
        // Системные часы не участвуют в ограничении частоты запросов.
        const tick = clockReader.start().monotonicMs;
        attemptTimes = attemptTimes.filter(mark => tick - mark.tick < DETAIL_WINDOW_MS);
        if (!Number.isFinite(tick) || attemptTimes.length >= MAX_DETAIL_REQUESTS) {
          skipped++; completedRecent(record, 'budget-exhausted'); continue;
        }
        const attempt = { tick };
        attemptTimes.push(attempt);
        const controller = new AbortController();
        inFlight.set(key, controller);
        void readClosure(key, record, controller, attempt);
      }
    }
    function update(payload, metadata) {
      const delivery = metadata?.source;
      const started = metadata?.requestStartedAt, observed = metadata?.observedAt;
      if (!['leader', 'follower', 'direct', 'prime'].includes(delivery) ||
        !Number.isFinite(started) || !Number.isFinite(observed) || started < 0 || started > observed) return;
      if (delivery === 'prime' && source && source !== 'prime') return;
      const generation = metadata.coordination;
      const now = clockReader.start();
      const elapsedMs = now.wallMs - observed;
      if (generation && (generation.fetchedAt !== observed || elapsedMs < 0 || elapsedMs > ACTIVE_TTL_MS)) return;
      // После скачка системных часов меняется клиентская временная шкала.
      // Доказательства истории остаются, ограждение порядка начинается заново со свежего поколения.
      if (stamp && generation && clockReader.elapsed(stamp, now) === null) readWindow = null;
      const nextWindow = { started, observed };
      if (readWindow && (started < readWindow.started || started === readWindow.started && observed < readWindow.observed)) return;
      if (sameWindow(readWindow, nextWindow) && !(source === 'prime' && delivery !== 'prime')) {
        if (payload !== previousPayload) markUnavailable('conflicting');
        return;
      }

      let complete = metadata.sourceComplete === true && nativeEnvelope(payload) &&
        SECTIONS.every(section => !Object.hasOwn(payload.Groups, section) || Array.isArray(payload.Groups[section]));
      const rows = [], entriesById = new Map(), entriesByAlertKey = new Map();
      let count = 0;
      snapshot: for (const section of SECTIONS) {
        for (const group of Array.isArray(payload?.Groups?.[section]) ? payload.Groups[section] : []) {
          const members = Array.isArray(group?.Children) ? group.Children : group?.State && group.Children === undefined ? [group] : [];
          if (!members.length) complete = false;
          const groupRows = { section, entries: [] };
          rows.push(groupRows);
          if (!members.length && ++count > MAX_ACTIVE) { complete = false; break snapshot; }
          for (const entity of members) {
            if (++count > MAX_ACTIVE) { complete = false; break snapshot; }
            const exact = getExactIdentity(entity);
            const state = entity?.State;
            const identity = scoped(exact);
            const item = { identity, key: keyOf(identity), state, conflict: false, silenced: entity?.Silenced === true };
            groupRows.entries.push(item);
            if (!item.key || state?.AlertKey !== identity.alertKey || state.Open !== true ||
              state.NeedAck !== (section === 'NeedAck') || !Array.isArray(state.Events) || !state.Events.length ||
              (state.Actions !== undefined && !Array.isArray(state.Actions))) {
              complete = false;
              continue;
            }
            const duplicateId = entriesById.get(identity.incidentId);
            const duplicateKey = entriesByAlertKey.get(identity.alertKey);
            if (duplicateId || duplicateKey) {
              item.conflict = true;
              if (duplicateId) duplicateId.conflict = true;
              if (duplicateKey) duplicateKey.conflict = true;
              complete = false;
            }
            entriesById.set(identity.incidentId, item);
            entriesByAlertKey.set(identity.alertKey, item);
          }
        }
      }
      const previousByKey = new Map([...inventory.values()].map(item => [item.identity.alertKey, item]));
      const next = new Map();
      const clockSample = config.trustHttpDate && (delivery === 'follower'
        ? generation && clockReader.importSample(metadata.extensionData?.clock, nextWindow)
        : metadata.serverClock);
      const sourceClock = clockReader.current(clockSample);
      let remainingHistoryRecords = 32000;
      const nextGroups = rows.map(({ section, entries }) => {
        const members = entries.map(item => {
          const key = item.key, old = item.identity && previousByKey.get(item.identity.alertKey);
          const changedTarget = old && old.identity.incidentId !== item.identity.incidentId &&
            (old.pending || pending(old.identity));
          const prior = key && inventory.get(key);
          const conflict = Boolean(item.conflict || changedTarget || prior?.conflict);
          const pendingAction = pending(item.identity);
          const records = item.state ? historyRecords(item.state) : Infinity;
          const keepHistory = records <= 512 && records <= remainingHistoryRecords;
          if (keepHistory) remainingHistoryRecords -= records;
          const { result, settled, cache, prepared } = reconcileHistory(item.identity, item.state, {
            historyComplete: complete, conflict, pending: pendingAction, clock: sourceClock,
            freshness: complete ? 'observed' : 'partial', source: 'dashboard'
          }, prior?.settled, prior?.cache, keepHistory);
          const member = Object.freeze({ identity: item.identity, silenced: item.silenced, result });
          if (key && !item.conflict && item.state.AlertKey === item.identity.alertKey) {
            next.set(key, { identity: item.identity, pending: pendingAction, conflict, member, settled, cache, prepared });
          }
          return member;
        });
        const exactGroup = members.length && members.every(member => member.result.identity);
        const groupKey = exactGroup ? JSON.stringify([section, members.map(member => member.result.identity).sort()]) : null;
        return Object.freeze({ groupKey, section, members: Object.freeze(members),
          aggregate: core.aggregateGroup(members.map(member => member.result)) });
      });
      const previousInventory = inventory;
      active = next;
      currentByAlertKey = new Map([...next.values()].map(item => [item.identity.alertKey, item.identity]));
      stamp = generation ? { wallMs: observed, monotonicMs: now.monotonicMs - elapsedMs } : now;
      acceptedGeneration = generation ?? null;
      activeClock = clockSample || null;
      readWindow = nextWindow;
      previousPayload = payload;
      groups = Object.freeze(nextGroups);
      source = delivery;
      status = complete ? 'observed' : 'partial';
      canScheduleDetails = complete && (delivery === 'leader' || delivery === 'direct');
      version++;
      for (const key of active.keys()) {
        recent.delete(key);
        inFlight.get(key)?.abort();
      }
      if (complete) inventory = next;
      pruneRecent();
      if (complete && delivery !== 'prime') {
        for (const [key, item] of previousInventory) {
          if (next.has(key)) continue;
          const linked = currentByAlertKey.get(item.identity.alertKey);
          recordDisappearance(key, item, item.conflict || Boolean(linked && (item.pending || pending(item.identity))));
        }
        if (delivery === 'follower' && generation) applyRecent(metadata.extensionData);
        if (detailsAllowed()) { enqueueDisappeared(); drain(); }
      }
    }

    function markUnavailable(reason = 'stale') {
      status = reason;
      for (const [key, controller] of inFlight) {
        const record = recent.get(key);
        if (record?.status === 'pending') record.status = 'awaiting-leader';
        controller.abort();
      }
      for (const [, record] of queue) record.status = 'awaiting-leader';
      queue = [];
    }

    function clear() {
      markUnavailable('unverified');
      stamp = readWindow = source = previousPayload = acceptedGeneration = activeClock = null;
      canScheduleDetails = false; currentByAlertKey = new Map();
      active = new Map();
      inventory = new Map();
      recent = new Map();
      groups = Object.freeze([]);
      version++;
    }

    function currentStatus() {
      const age = clockReader.elapsed(stamp);
      return stamp && (age === null || age > ACTIVE_TTL_MS) ? 'stale' : status;
    }

    const readRecent = record => Object.freeze({
      identity: record.identity, status: record.status, result: record.result
    });
    function getSnapshot() {
      const state = currentStatus();
      pruneRecent();
      return Object.freeze({ version, status: state, source,
        groups: state === 'observed' || state === 'partial' ? groups : Object.freeze([]),
        recent: Object.freeze([...recent.values()].map(readRecent)),
        requests: Object.freeze({ incidentReads: requests, skipped })
      });
    }
    function getIncident(identity) {
      const key = keyOf(identity);
      if (!key || identity.origin !== origin) return null;
      const state = currentStatus();
      if (state === 'observed' || state === 'partial') {
        const item = active.get(key);
        if (item) return item.member;
      }
      pruneRecent();
      const record = recent.get(key);
      return record ? readRecent(record) : null;
    }

    function getWaiting(identity) {
      if (currentStatus() !== 'observed') return null;
      const item = active.get(keyOf(identity));
      const saved = item?.member.result.current;
      if (!saved) return null;
      if (!item.prepared || !activeClock || !['REQUIRED', 'PENDING'].includes(saved.reaction)) return saved;
      return core.projectIncident(item.prepared, { clock: clockReader.current(activeClock),
        displayClock: clockReader.display(activeClock), pending: pending(identity) }).current;
    }

    return Object.freeze({ update, clear, markUnavailable, getSnapshotExtensionData, applyLeaderExtensionUpdate,
      view: Object.freeze({ getSnapshot, getGroups: () => getSnapshot().groups, getIncident, getWaiting }) });
  }

  const api = Object.freeze({ createSlaRuntime, readConfig, createClockReader });
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.BosunHelperSlaRuntime = api;
})();
