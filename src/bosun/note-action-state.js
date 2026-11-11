(() => {
  'use strict';

  const MAX_CACHE_RAW = 512 * 1024;
  function createNoteActionState({ getIdentity, readHistory, normalizeChildren, origin = null,
    now = () => Date.now(), limit = 2000, contextTtlMs = 600000 }) {
    let revision = 0;
    let contexts = new Map();
    const actions = new Map();
    const byId = new Map();
    const pair = (id, key) => id + '\0' + key;
    const validSource = value => typeof value === 'string' && /^[A-Za-z0-9:_-]{1,80}$/.test(value);
    const validIdentity = identity => identity && typeof identity.id === 'string' && /^[1-9]\d{0,15}$/.test(identity.id) &&
      Number.isSafeInteger(Number(identity.id)) && typeof identity.key === 'string' && identity.key.trim().length > 0 && identity.key.length <= 2048;
    const compare = (a, b) => !a ? (!b ? 0 : -1) : !b ? 1 : a[0] - b[0] || a[1] - b[1];
    const sameTuple = (a, b) => a === b || Boolean(a && b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2]);
    const sameHistory = (a, b) => a === b || Boolean(a && b && a.known === b.known && (!a.known ||
      a.total === b.total && a.active === b.active && a.timesKnown === b.timesKnown &&
      sameTuple(a.maxAll, b.maxAll) && sameTuple(a.maxActive, b.maxActive)));

    function capture(payload, view) {
      const current = now();
      if (!view?.isCurrent?.() || view.sourceComplete !== true || !Number.isFinite(view.observedAt) ||
        view.observedAt < 0 || !Number.isFinite(current) || current < view.observedAt || current - view.observedAt > contextTtlMs) return 0;
      const next = new Map(), ids = new Map(), rejected = new Set();
      for (const section of ['NeedAck', 'Acknowledged']) for (const group of Array.isArray(payload?.Groups?.[section]) ? payload.Groups[section] : []) {
        const children = normalizeChildren(group?.Children);
        for (const entity of children.length ? children : [group]) {
          const record = view.get(entity, section), identity = getIdentity(entity);
          if (!validIdentity(identity) || !['present', 'absent'].includes(record?.historicalNote ?? record?.note)) continue;
          if (next.has(identity.key) || ids.has(identity.id)) {
            rejected.add(identity.key);
            if (ids.has(identity.id)) rejected.add(ids.get(identity.id));
            ids.set(identity.id, identity.key);
            continue;
          }
          if (next.size >= limit) continue;
          const history = readHistory(entity, { completeResponse: true });
          next.set(identity.key, Object.freeze({ id: identity.id, key: identity.key, note: record.historicalNote ?? record.note,
            history, observedAt: view.observedAt }));
          ids.set(identity.id, identity.key);
        }
      }
      for (const key of rejected) next.delete(key);
      contexts = next;
      revision++;
      return contexts.size;
    }

    function accept(receipt) {
      const current = now();
      if (!receipt || !['note', 'ack'].includes(receipt.type) || !validSource(receipt.source) ||
        !Number.isSafeInteger(receipt.sequence) || receipt.sequence < 1 || !Number.isFinite(receipt.startedAt) ||
        !Number.isFinite(receipt.completedAt) || receipt.startedAt < 0 || receipt.completedAt < receipt.startedAt ||
        !Number.isFinite(current) || current < receipt.completedAt || current - receipt.completedAt > 30000 ||
        !Array.isArray(receipt.keys) || !receipt.keys.length || receipt.keys.length > limit || new Set(receipt.keys).size !== receipt.keys.length) return 0;
      let accepted = 0;
      for (const key of receipt.keys) {
        if (typeof key !== 'string') continue;
        const context = contexts.get(key);
        if (!context || context.observedAt > receipt.startedAt || current - context.observedAt > contextTtlMs) continue;
        const name = pair(context.id, key), previous = actions.get(name);
        if (previous && (previous.source === receipt.source ? previous.sequence >= receipt.sequence : previous.startedAt >= receipt.startedAt)) continue;
        if (!previous && actions.size >= limit) continue;
        // Session-кеш доступен странице: его history не доказывает состояние до native POST.
        const history = previous ? !previous.restored && previous.lastReadStart > previous.completedAt && previous.lastReadStart <= receipt.startedAt
          ? previous.lastHistory : null : context.restored ? null : context.history;
        actions.set(name, { ...context, history, type: receipt.type, source: receipt.source, sequence: receipt.sequence,
          startedAt: receipt.startedAt, completedAt: receipt.completedAt, status: 'pending', restored: false,
          note: context.note === 'absent' ? 'absent' : 'unknown', lastRead: null, lastReadStart: -1, lastReadEnd: -1, hasUserComment: false });
        byId.set(context.id, actions.get(name));
        accepted++;
      }
      if (accepted) revision++;
      return accepted;
    }

    function isNewNote(before, after) {
      if (!after?.known) return null;
      if (after.active === 0) return false;
      if (before?.known && before.total === 0) return true;
      if (!before?.known || !before.timesKnown || !after.timesKnown) return null;
      const order = compare(after.maxActive, before.maxAll);
      if (order > 0 || order === 0 && after.maxActive && after.maxActive[2] > before.maxAll[2]) return true;
      if (after.total !== before.total || compare(after.maxAll, before.maxAll) < 0) return null;
      return false;
    }

    function describe(entity, section, evidence, metadata) {
      if (!actions.size) return null;
      const identity = getIdentity(entity);
      if (!validIdentity(identity)) return null;
      const action = actions.get(pair(identity.id, identity.key));
      if (!action) return null;
      if (metadata.identityUnique === false) return Object.freeze({ status: 'unverified', type: action.type,
        reason: 'ambiguous-identity', ...(action.type === 'note' ? { note: 'unknown', hasUserComment: false } : {}) });
      const start = metadata.requestStartedAt, end = metadata.observedAt;
      if (metadata.sourceComplete === true && Number.isFinite(start) && Number.isFinite(end) &&
        start > action.completedAt && start <= end &&
        (start > action.lastReadStart || start === action.lastReadStart && end > action.lastReadEnd) &&
        (metadata.sourceVersion === undefined || action.lastRead !== metadata.sourceVersion)) {
        const previousStatus = action.status, previousNote = action.note, previousUser = action.hasUserComment, previousHistory = action.lastHistory;
        if (action.type === 'ack') {
          action.status = section === 'Acknowledged' ? 'confirmed' : 'absent';
          action.lastHistory = readHistory(entity, { completeResponse: true });
        }
        else {
          const history = readHistory(entity, { completeResponse: true });
          const found = isNewNote(action.historyTrusted === false ? null : action.history, history);
          action.lastHistory = history;
          if (found !== null) {
            action.status = found ? 'confirmed' : 'absent';
            action.note = found ? 'present' : 'absent';
            action.hasUserComment = found && evidence.hasUserComment === true;
          } else {
            action.status = 'unverified'; action.note = 'unknown'; action.hasUserComment = false;
          }
        }
        action.lastRead = metadata.sourceVersion;
        action.lastReadStart = start;
        action.lastReadEnd = end;
        action.restored = false;
        if (previousStatus !== action.status || previousNote !== action.note || previousUser !== action.hasUserComment ||
          !sameHistory(previousHistory, action.lastHistory)) revision++;
      }
      return Object.freeze({ status: action.restored ? 'unverified' : action.status, type: action.type,
        ...(action.type === 'note' ? { note: action.restored ? 'unknown' : action.note,
          hasUserComment: !action.restored && action.hasUserComment } : {}) });
    }

    function status(id, key) {
      const value = actions.get(pair(id, key));
      return value ? Object.freeze({ type: value.type, status: value.restored ? 'unverified' : value.status }) : null;
    }
    function hasPending(id) {
      const value = byId.get(id);
      // Доступный странице кеш не подтверждает успешный native POST в текущем документе.
      return value?.status === 'pending' && !value.restored;
    }
    function clear() { contexts = new Map(); actions.clear(); byId.clear(); revision++; }

    const validOrigin = () => typeof origin === 'string' && origin.length <= 500 && /^https:\/\/[^/?#@\s]+$/.test(origin);
    const keysOnly = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
      Object.keys(value).length === keys.length && Object.keys(value).every(key => keys.includes(key));
    function validProof(value) {
      if (value === null) return true;
      if (value?.known === false) return keysOnly(value, ['known']);
      if (!keysOnly(value, ['known', 'total', 'active', 'timesKnown', 'maxAll', 'maxActive']) || value.known !== true ||
        !Number.isInteger(value.total) || value.total < 0 || value.total > 4096 || !Number.isInteger(value.active) ||
        value.active < 0 || value.active > value.total || typeof value.timesKnown !== 'boolean') return false;
      const tuple = (row, count) => row === null ? count === 0 || !value.timesKnown
        : Array.isArray(row) && row.length === 3 && count > 0 && Number.isSafeInteger(row[0]) && Math.abs(row[0]) <= 8640000000000000 &&
          Number.isInteger(row[1]) && row[1] >= 0 && row[1] < 1000000 && Number.isInteger(row[2]) && row[2] > 0 && row[2] <= count;
      return tuple(value.maxAll, value.total) && tuple(value.maxActive, value.active) &&
        compare(value.maxActive, value.maxAll) <= 0 &&
        (compare(value.maxActive, value.maxAll) !== 0 || !value.maxActive || value.maxActive[2] <= value.maxAll[2]) &&
        (value.total !== 0 || value.timesKnown);
    }
    function copyProof(value) {
      if (value === null) return null;
      if (!validProof(value) || !value.known) return Object.freeze({ known: false });
      return Object.freeze({ known: true, total: value.total, active: value.active, timesKnown: value.timesKnown,
        maxAll: value.maxAll && Object.freeze([...value.maxAll]), maxActive: value.maxActive && Object.freeze([...value.maxActive]) });
    }
    function exportCache() {
      const current = now();
      if (!validOrigin() || !Number.isFinite(current) || current < 0) return null;
      const cache = { version: 1, origin, savedAt: current, contexts: [], actions: [] };
      let size = JSON.stringify(cache).length;
      const fresh = at => Number.isFinite(at) && at >= 0 && at <= current && current - at <= contextTtlMs;
      const add = (list, row) => { const length = JSON.stringify(row).length + 1;
        if (size + length > MAX_CACHE_RAW) return; list.push(row); size += length; };
      const rank = { pending: 0, unverified: 1, absent: 2, confirmed: 3 };
      for (const action of [...actions.values()].sort((a, b) => rank[a.status] - rank[b.status] || b.completedAt - a.completedAt)) {
        if (!fresh(action.completedAt) || action.lastReadEnd > current) continue;
        add(cache.actions, [action.id, action.key, action.observedAt, action.type, action.source, action.sequence,
          action.startedAt, action.completedAt, action.status, action.note, action.hasUserComment,
          copyProof(action.history ?? null), action.lastReadStart, action.lastReadEnd, copyProof(action.lastHistory ?? null)]);
      }
      for (const context of contexts.values()) if (fresh(context.observedAt)) {
        add(cache.contexts, [context.id, context.key, context.note, context.observedAt, copyProof(context.history ?? null)]);
      }
      return cache.contexts.length || cache.actions.length ? cache : null;
    }
    function restoreCache(raw) {
      // Restore выполняется только до live-работы: поздний или повторный кеш не заменяет новые факты.
      if (revision !== 0 || contexts.size || actions.size || !validOrigin() || typeof raw !== 'string' || raw.length > MAX_CACHE_RAW) return false;
      try {
        const value = JSON.parse(raw), current = now(), time = at => Number.isFinite(at) && at >= 0 && at <= current;
        if (!keysOnly(value, ['version', 'origin', 'savedAt', 'contexts', 'actions']) || value.version !== 1 || value.origin !== origin ||
          !Number.isFinite(current) || !time(value.savedAt) || current - value.savedAt > contextTtlMs ||
          !Array.isArray(value.contexts) || value.contexts.length > limit || !Array.isArray(value.actions) || value.actions.length > limit) return false;
        const nextContexts = new Map(), nextActions = new Map(), ids = new Set(), names = new Set(), actionNames = new Set();
        for (const row of value.contexts) {
          if (!Array.isArray(row) || row.length !== 5) return false;
          const [id, key, note, observedAt, history] = row;
          if (!validIdentity({ id, key }) || !['present', 'absent'].includes(note) || !time(observedAt) || observedAt > value.savedAt ||
            !validProof(history) || ids.has(id) || names.has(key)) return false;
          ids.add(id); names.add(key);
          if (current - observedAt <= contextTtlMs) nextContexts.set(key, Object.freeze({ id, key, note, observedAt, history: copyProof(history), restored: true }));
        }
        for (const row of value.actions) {
          if (!Array.isArray(row) || row.length !== 15) return false;
          const [id, key, observedAt, type, source, sequence, startedAt, completedAt, status, note, hasUserComment,
            history, lastReadStart, lastReadEnd, lastHistory] = row;
          const name = pair(id, key), noRead = lastReadStart === -1 && lastReadEnd === -1;
          if (!validIdentity({ id, key }) || actionNames.has(name) || !time(observedAt) || !time(startedAt) || !time(completedAt) ||
            observedAt > startedAt || startedAt > completedAt || completedAt - observedAt > contextTtlMs || completedAt > value.savedAt || !['note', 'ack'].includes(type) ||
            !validSource(source) || !Number.isSafeInteger(sequence) || sequence < 1 ||
            !['pending', 'confirmed', 'absent', 'unverified'].includes(status) || !['present', 'absent', 'unknown'].includes(note) ||
            typeof hasUserComment !== 'boolean' || hasUserComment && note !== 'present' || !validProof(history) || !validProof(lastHistory) ||
            (!noRead && (!time(lastReadStart) || !time(lastReadEnd) || lastReadStart <= completedAt || lastReadStart > lastReadEnd || lastReadEnd > value.savedAt)) ||
            (status === 'pending' ? !noRead : noRead) ||
            type === 'note' && (status === 'confirmed' ? note !== 'present' : status === 'absent' ? note !== 'absent' :
              status === 'unverified' ? note !== 'unknown' : note === 'present')) return false;
          actionNames.add(name);
          if (current - completedAt <= contextTtlMs) nextActions.set(name, { id, key, observedAt, type, source, sequence, startedAt,
            completedAt, status, note, hasUserComment, history: copyProof(history), lastReadStart, lastReadEnd,
            lastHistory: copyProof(lastHistory), lastRead: null, restored: true, historyTrusted: false });
        }
        contexts = nextContexts;
        for (const [name, action] of nextActions) {
          actions.set(name, action);
          const prior = byId.get(action.id);
          if (!prior || prior.startedAt < action.startedAt || prior.source === action.source && prior.sequence < action.sequence) byId.set(action.id, action);
        }
        revision++;
        return true;
      } catch (_) { return false; }
    }
    return Object.freeze({ capture, accept, describe, status, hasPending, clear, exportCache, restoreCache, getCacheRevision: () => revision });
  }

  globalThis.BosunHelperNoteActionState = Object.freeze({ createNoteActionState, MAX_CACHE_RAW });
})();
