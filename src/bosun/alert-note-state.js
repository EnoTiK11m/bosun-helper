(() => {
  'use strict';

  const CACHE_TTL_MS = 10 * 60 * 1000;
  const CACHE_LIMIT = 2000;
  const strongCacheIdentity = value => typeof value === 'string' && value.length <= 1000 && /^(?:id:|ak:|grp-ak:).+/.test(value);
  const sameTuple = (a, b) => a === b || Boolean(a && b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2]);
  // Proof содержит только счётчики и временные tuples; сериализация для сравнения не требуется.
  const sameHistory = (a, b) => a === b || Boolean(a && b && a.known === b.known && (!a.known ||
    a.total === b.total && a.active === b.active && a.timesKnown === b.timesKnown &&
    sameTuple(a.maxAll, b.maxAll) && sameTuple(a.maxActive, b.maxActive)));

  function createRestoredView(fields, records, isCurrent) {
    return Object.freeze({ ...fields, status: 'unverified', freshness: 'restored', complete: false,
      counts: Object.freeze(fields.counts), getById: identity => records.get(identity) || null,
      records: () => records.values(), isCurrent: () => isCurrent(fields.generation) });
  }

  function createView(fields, records, byEntity, ids, unknown, isCurrent) {
    // Замыкания view не должны разделять контекст временных кандидатов с исходными объектами DOM/API.
    return Object.freeze({ ...fields,
      has: identity => ids.has(identity),
      getById: (identity, section = 'NeedAck') => records[section]?.get(identity) || null,
      get: (entity, section = 'NeedAck') => byEntity[section]?.get(entity) || unknown,
      records: (section = 'NeedAck') => (records[section] || new Map()).values(),
      isCurrent: () => isCurrent(fields.generation) });
  }

  function createAlertNoteState({ readEvidence, normalizeChildren, getChildStableKey, getGroupStableKey,
    getSeverity, getGroupSeverity, now = () => Date.now(), reportDiagnostics = () => {}, actionState = null,
    getIdentity = () => null, readHistory = () => null, isReactionContextReady = () => true }) {
    let generation = 0, revision = 0, latest = null, latestPayload = null, restored = null;
    let continuityView = null;
    let responseWindow = null;
    let readErrorAt = null;
    const unknown = Object.freeze({ note: 'unknown', hasUserComment: false, reason: 'missing-evidence' });
    const isCurrent = value => value === generation;

    function update(payload, metadata = {}) {
      const currentGeneration = ++generation;
      restored = null;
      const previous = latest;
      const observedAt = Number.isFinite(metadata.observedAt) ? metadata.observedAt
        : previous && payload === latestPayload && previous.sourceVersion === metadata.sourceVersion ? previous.observedAt : now();
      let requestStartedAt = metadata.requestStartedAt;
      if (requestStartedAt === undefined && previous && payload === latestPayload && previous.sourceVersion === metadata.sourceVersion) {
        requestStartedAt = previous.requestStartedAt;
      }
      const candidates = { __proto__: null, NeedAck: new Map(), Acknowledged: new Map() }, rawEvidence = new WeakMap();
      const errors = {};
      const object = value => value && typeof value === 'object' && !Array.isArray(value);
      const groupsEnvelope = payload?.Groups;
      // Контракт omitempty применим к штатному снимку без фильтра.
      const emptyByOmission = metadata.completeResponse === true && object(groupsEnvelope) &&
        (payload.TimeAndDate === null || Array.isArray(payload.TimeAndDate) && payload.TimeAndDate.every(Number.isSafeInteger)) &&
        Number.isSafeInteger(payload.FailingAlerts) && payload.FailingAlerts >= 0 &&
        Number.isSafeInteger(payload.UnclosedErrors) && payload.UnclosedErrors >= 0;
      const sections = ['NeedAck', 'Acknowledged'];
      const readWindow = Number.isFinite(requestStartedAt) && requestStartedAt >= 0 &&
        Number.isFinite(observedAt) && requestStartedAt <= observedAt ? { requestStartedAt, observedAt } : null;
      const stale = Boolean(readWindow && responseWindow &&
        (readWindow.requestStartedAt < responseWindow.requestStartedAt ||
          readWindow.requestStartedAt === responseWindow.requestStartedAt && readWindow.observedAt < responseWindow.observedAt));
      let complete = Boolean(!stale && object(groupsEnvelope) && sections.every(section => Object.hasOwn(groupsEnvelope, section)
        ? Array.isArray(groupsEnvelope[section]) : emptyByOmission));
      const evidenceContext = Object.freeze({ completeResponse: complete && metadata.completeResponse === true,
        nativeSnapshot: emptyByOmission });
      const failed = code => { complete = false; errors[code] = (errors[code] || 0) + 1; };
      if (!Number.isFinite(observedAt)) failed('clock');
      function add(entity, group, section, singleton) {
        if (!object(entity)) { complete = false; return; }
        const state = entity.State;
        const keyConflict = typeof entity.AlertKey === 'string' && typeof state?.AlertKey === 'string' &&
          entity.AlertKey !== state.AlertKey;
        if (keyConflict) failed('conflicting-key');
        if (emptyByOmission) {
          // MarshalGroups использует Last().Time открытого IncidentState.
          if (!Number.isSafeInteger(state?.Id) || state.Id < 1 || state.Open !== true ||
            state.NeedAck !== (section === 'NeedAck') || !Array.isArray(state.Events) || !state.Events.length ||
            Object.hasOwn(state, 'Actions') && !Array.isArray(state.Actions)) failed('projected-state');
        }
        let identity, severity = 'unknown', evidence;
        try { identity = singleton ? getGroupStableKey(entity) : getChildStableKey(entity, group); }
        catch (_) { failed('identity'); return; }
        try {
          evidence = rawEvidence.get(entity);
          if (!evidence) { evidence = readEvidence(entity, evidenceContext); rawEvidence.set(entity, evidence || unknown); }
        } catch (_) { evidence = { ...unknown, reason: 'read-error' }; failed('evidence'); }
        try { severity = singleton ? getGroupSeverity(entity) : getSeverity(entity, group); }
        catch (_) { failed('severity'); }
        if (typeof identity !== 'string' || !identity) { complete = false; return; }
        const item = { entity, section, evidence: evidence || unknown, severity, keyConflict };
        const members = candidates[section].get(identity);
        if (members) members.push(item);
        else candidates[section].set(identity, [item]);
      }
      for (const section of ['NeedAck', 'Acknowledged']) {
        const groups = payload?.Groups?.[section];
        if (groups != null && !Array.isArray(groups)) { complete = false; continue; }
        for (const group of Array.isArray(groups) ? groups : []) {
          if (!object(group)) { complete = false; continue; }
          let children;
          try {
            if (Object.hasOwn(group, 'Children') && (group.Children === null || typeof group.Children !== 'object' ||
              emptyByOmission && !Array.isArray(group.Children))) { complete = false; continue; }
            children = normalizeChildren(group.Children);
            if (!Array.isArray(children)) { complete = false; continue; }
          } catch (_) { failed('children'); continue; }
          if (!children.length) add(group, group, section, true);
          else for (const child of children) add(child, group, section, false);
        }
      }
      for (const [identity, members] of candidates.NeedAck) {
        if (members.length > 1 || candidates.Acknowledged.has(identity)) failed('ambiguous-identity');
      }
      for (const members of candidates.Acknowledged.values()) {
        if (members.length > 1) failed('ambiguous-identity');
      }
      const responseComplete = complete;
      if (readWindow && !stale && metadata.completeResponse === true) responseWindow = readWindow;
      let contextReady = true;
      if (candidates.NeedAck.size) {
        try { contextReady = isReactionContextReady() === true; }
        catch (_) { contextReady = false; failed('reaction-context-ready'); }
      }
      const records = { __proto__: null, NeedAck: new Map(), Acknowledged: new Map() };
      const byEntity = { __proto__: null, NeedAck: new WeakMap(), Acknowledged: new WeakMap() }, ids = new Set();
      const counts = { warning: 0, critical: 0, unknown: 0 };
      let unknownCount = 0, total = 0, hasDisplayNote = false;
      for (const section of ['NeedAck', 'Acknowledged']) for (const [identity, members] of candidates[section]) {
        const first = members[0], ambiguous = first.keyConflict || members.length !== 1 ||
          candidates[section === 'NeedAck' ? 'Acknowledged' : 'NeedAck'].has(identity);
        const evidence = ambiguous ? { ...unknown, reason: 'ambiguous-identity' }
          : stale ? { ...unknown, reason: 'stale-response' }
            : first.evidence.note === 'absent' && !responseComplete ? { ...unknown, reason: 'partial-response' } : first.evidence;
        const historicalNote = ['present', 'absent'].includes(evidence.note) ? evidence.note : 'unknown';
        let reaction = null;
        if (!ambiguous && actionState) {
          try { reaction = actionState.describe(first.entity, section, evidence, {
            sourceComplete: responseComplete && metadata.completeResponse === true,
            identityUnique: !candidates[section === 'NeedAck' ? 'Acknowledged' : 'NeedAck'].has(identity),
            requestStartedAt, observedAt, sourceVersion: metadata.sourceVersion
          }); } catch (_) { failed('action'); reaction = { type: 'note', status: 'pending', note: 'unknown' }; }
        }
        let note = reaction?.type === 'note' && (!stale || reaction.status === 'confirmed') ? reaction.note : historicalNote;
        const prior = previous?.getById(identity, section);
        let exactIdentity = null;
        try { exactIdentity = !ambiguous && !candidates[section === 'NeedAck' ? 'Acknowledged' : 'NeedAck'].has(identity) && getIdentity(first.entity); }
        catch (_) { failed('identity'); }
        const alertKey = exactIdentity?.key;
        const sameAlert = Boolean(alertKey && prior?.alertKey === alertKey);
        const retained = continuityView !== previous ? continuityView?.getById(identity, section) : null;
        const epochPrior = sameAlert ? prior : alertKey && retained?.alertKey === alertKey ? retained : null;
        let acknowledged = section === 'NeedAck' && !epochPrior
          ? previous?.getById(identity, 'Acknowledged') || (continuityView !== previous ? continuityView?.getById(identity, 'Acknowledged') : null) : null;
        if (continuityView !== previous && section === 'NeedAck' && !epochPrior && alertKey && acknowledged?.alertKey !== alertKey) {
          const retained = continuityView?.getById(identity, 'Acknowledged');
          if (retained?.alertKey === alertKey) acknowledged = retained;
        }
        let requiresReaction = epochPrior?.requiresReaction === true || Boolean(alertKey && acknowledged?.alertKey === alertKey);
        let epochHistory = requiresReaction ? epochPrior ? epochPrior.epochHistory : acknowledged?.actionHistory : null;
        let epochUncertain = requiresReaction && epochPrior?.epochUncertain === true;
        if (!stale && contextReady && section === 'NeedAck' && exactIdentity && !requiresReaction &&
          (!epochPrior || epochPrior.note === 'unknown' && epochPrior.displayNote !== 'present')) {
          try {
            const shared = actionState?.getReactionContext?.(exactIdentity);
            if (shared && (shared.section === 'Acknowledged' || shared.section === 'NeedAck')) {
              const ordered = Number.isFinite(requestStartedAt) && requestStartedAt >= 0 && requestStartedAt <= observedAt &&
                (shared.observedAt <= requestStartedAt || shared.section === 'NeedAck' &&
                  shared.observedAt === observedAt && shared.requestStartedAt === requestStartedAt);
              if (ordered) { requiresReaction = true; epochHistory = shared.history; epochUncertain = shared.uncertain === true; }
              else note = 'unknown';
            }
          } catch (_) { failed('reaction-context'); note = 'unknown'; }
        }
        let actionHistory = null;
        if (!stale && alertKey && (section === 'Acknowledged' || requiresReaction)) {
          try { actionHistory = readHistory(first.entity, { completeResponse: responseComplete && metadata.completeResponse === true }); }
          catch (_) { failed('history'); }
        }
        if (!stale && requiresReaction && contextReady) {
          // Старый Note не закрывает новый эпизод NeedAck; требуется доказуемо более новый активный Note.
          const before = epochHistory, after = actionHistory;
          const a = after?.maxActive, b = before?.maxAll;
          const newNote = before?.known && after?.known && after.active > 0 &&
            (before.total === 0 || before.timesKnown && after.timesKnown && a && b &&
              (a[0] > b[0] || a[0] === b[0] && (a[1] > b[1] || a[1] === b[1] && a[2] > b[2])));
          if ((!before?.known || before.total > 0 && !before.timesKnown) && after?.known &&
            responseComplete && metadata.completeResponse === true && (after.total === 0 || after.timesKnown)) {
            // Полный read задаёт будущую точку сравнения, но не подтверждает уже существующий Note.
            epochHistory = after; epochUncertain = true; note = after.active === 0 ? 'absent' : 'unknown';
          } else if (newNote) {
            requiresReaction = false; epochHistory = null; epochUncertain = false;
            note = reaction?.type === 'note' ? reaction.note : 'present';
          } else note = after?.known && (after.active === 0 || !epochUncertain && before?.known &&
            after.timesKnown && before.timesKnown && sameHistory(after, before)) ? 'absent' : 'unknown';
        }
        if (section === 'Acknowledged' && !actionHistory?.known && epochPrior) actionHistory = epochPrior.actionHistory;
        // До trusted restore API не подтверждает обработку и не закрывает известный эпизод.
        if (section === 'NeedAck' && !contextReady) note = 'unknown';
        if (section !== 'Acknowledged') actionHistory = null;
        const severity = ['warning', 'critical', 'normal'].includes(first.severity) ? first.severity : 'unknown';
        const hasUserComment = note === 'present' && (reaction?.type === 'note' ? reaction.hasUserComment === true : evidence.hasUserComment === true);
        const reason = note === 'unknown' ? reaction?.reason || evidence.reason || 'missing-evidence' : '';
        // Неизвестность не отменяет подтверждённый факт, но не становится подтверждением для SLA.
        const displayNote = note === 'unknown' && !requiresReaction && sameAlert &&
          (prior.note === 'present' || prior.displayNote === 'present') ? 'present' : note;
        const record = prior && prior.note === note && prior.severity === severity &&
          prior.alertKey === alertKey && prior.displayNote === displayNote &&
          prior.requiresReaction === requiresReaction && sameHistory(prior.epochHistory, epochHistory) &&
          (prior.epochUncertain === true) === epochUncertain &&
          sameHistory(prior.actionHistory, actionHistory) &&
          prior.hasUserComment === hasUserComment && prior.reason === reason && prior.section === first.section &&
          prior.historicalNote === historicalNote &&
          (!actionState || prior.reactionStatus === reaction?.status && prior.reactionType === reaction?.type)
          ? prior : Object.freeze({ identity, section: first.section, note, displayNote, alertKey, requiresReaction, epochHistory,
            actionHistory, severity, hasUserComment, reason, historicalNote, revision: ++revision,
            ...(epochUncertain ? { epochUncertain: true } : null),
            ...(reaction ? { reactionStatus: reaction.status, reactionType: reaction.type } : {}) });
        records[section].set(identity, record);
        for (const member of members) byEntity[section].set(member.entity, record);
        if (section === 'NeedAck') {
          ids.add(identity);
          if (displayNote === 'present') hasDisplayNote = true;
          if (note === 'unknown') { complete = false; unknownCount++; }
          if (note === 'absent') { total++; counts[severity] = (counts[severity] || 0) + 1; }
        }
      }
      const frozenCounts = Object.freeze(counts);
      if (Object.keys(errors).length) reportDiagnostics('note-state-read-failed',
        Object.entries(errors).map(([code, count]) => `${code}:${count}`).join(','));
      const fields = { generation: currentGeneration, sourceVersion: metadata.sourceVersion,
        markerGeneration: metadata.markerGeneration, observedAt, complete, unknownCount, total, hasDisplayNote,
        freshness: stale ? 'stale' : metadata.completeResponse !== true ? 'unverified' : responseComplete ? 'observed' : 'partial',
        structuralComplete: responseComplete, errors: Object.freeze(errors), counts: frozenCounts };
      if (actionState) fields.sourceComplete = responseComplete && metadata.completeResponse === true;
      if (typeof requestStartedAt === 'number' && Number.isFinite(requestStartedAt) && requestStartedAt >= 0 && requestStartedAt <= observedAt) {
        fields.requestStartedAt = requestStartedAt;
      }
      const view = createView(fields, records, byEntity, ids, unknown, isCurrent);
      if (!stale && readErrorAt !== null && Number.isFinite(metadata.observedAt) && observedAt > readErrorAt) readErrorAt = null;
      latest = view; latestPayload = payload;
      // Один scalar view сохраняет непрерывность через route cleanup, не удерживая API payload.
      if (responseComplete && metadata.completeResponse === true && view.complete) continuityView = view;
      return view;
    }

    function getSnapshot(payload, sourceVersion, markerGeneration) {
      return latest && payload === latestPayload && latest.sourceVersion === sourceVersion &&
        latest.markerGeneration === markerGeneration && latest.isCurrent() ? latest : null;
    }

    function exportCache() {
      if (!latest?.isCurrent() || !Number.isFinite(latest.observedAt) ||
        now() < latest.observedAt || now() - latest.observedAt > CACHE_TTL_MS) return null;
      const absent = [], present = [];
      let truncated = !latest.complete;
      for (const record of latest.records()) {
        if (!strongCacheIdentity(record.identity) || !['present', 'absent'].includes(record.note)) { truncated = true; continue; }
        const rows = record.note === 'absent' ? absent : present;
        if (rows.length < CACHE_LIMIT) rows.push([record.identity, record.note, record.severity]);
        else truncated = true;
      }
      const entries = absent.concat(present);
      if (entries.length > CACHE_LIMIT) truncated = true;
      return { version: 1, observedAt: latest.observedAt, truncated, entries: entries.slice(0, CACHE_LIMIT) };
    }

    function restoreCache(cache) {
      if (latest) return false;
      try {
        const age = now() - cache?.observedAt;
        if (cache?.version !== 1 || !Number.isFinite(cache.observedAt) || !Number.isFinite(age) || age < 0 ||
          age > CACHE_TTL_MS || typeof cache.truncated !== 'boolean' || !Array.isArray(cache.entries) ||
          cache.entries.length > CACHE_LIMIT) return false;
        const records = new Map(), counts = { warning: 0, critical: 0, unknown: 0 };
        let total = 0, unknownCount = 0;
        for (const row of cache.entries) {
          if (!Array.isArray(row) || row.length !== 3 || !strongCacheIdentity(row[0]) || records.has(row[0]) ||
            !['present', 'absent'].includes(row[1]) || !['warning', 'critical', 'normal', 'unknown'].includes(row[2])) return false;
          const [identity, lastKnownNote, severity] = row;
          records.set(identity, Object.freeze({ identity, note: 'unknown', lastKnownNote, severity }));
          if (lastKnownNote === 'absent') { total++; counts[severity] = (counts[severity] || 0) + 1; }
          else unknownCount++;
        }
        restored = createRestoredView({ generation: ++generation, observedAt: cache.observedAt,
          counts, total, unknownCount, truncated: cache.truncated }, records, isCurrent);
        return true;
      } catch (_) { reportDiagnostics('note-cache-invalid'); return false; }
    }

    function getRestoredSnapshot() {
      if (restored && (!Number.isFinite(now()) || now() < restored.observedAt || now() - restored.observedAt > CACHE_TTL_MS)) {
        generation++; restored = null;
      }
      return restored?.isCurrent() ? restored : null;
    }

    function markReadError() {
      try { const failedAt = now(); readErrorAt = Number.isFinite(failedAt) ? Math.max(readErrorAt ?? -Infinity, failedAt) : Infinity; }
      catch (_) { readErrorAt = Infinity; }
    }
    function getReadStatus() { return readErrorAt !== null ? 'error' : latest ? 'observed' : restored ? 'unverified' : 'loading'; }
    function captureActionContext() {
      try { return isReactionContextReady() === true ? actionState?.capture(latestPayload, latest) || 0 : 0; }
      catch (_) { reportDiagnostics('note-action-context-failed'); return 0; }
    }
    function clear(options) {
      generation++; latest = null; latestPayload = null; restored = null;
      if (options?.preserveReadError !== true) readErrorAt = null;
      if (options?.preserveActionContext !== true) { continuityView = null; responseWindow = null; actionState?.clear(); }
    }
    return Object.freeze({ update, getSnapshot, clear, exportCache, restoreCache, getRestoredSnapshot, markReadError, getReadStatus, captureActionContext });
  }

  globalThis.BosunHelperAlertNoteState = Object.freeze({ createAlertNoteState });
})();
