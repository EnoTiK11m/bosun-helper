(() => {
  'use strict';

  function createNoteActionState({ getIdentity, readHistory, normalizeChildren, now = () => Date.now(), limit = 2000, contextTtlMs = 600000 }) {
    let contexts = new Map();
    const actions = new Map();
    const byId = new Map();
    const pair = (id, key) => id + '\0' + key;
    const validIdentity = identity => identity && typeof identity.id === 'string' && /^[1-9]\d{0,15}$/.test(identity.id) &&
      Number.isSafeInteger(Number(identity.id)) && typeof identity.key === 'string' && identity.key.length > 0 && identity.key.length <= 2048;
    const compare = (a, b) => !a ? (!b ? 0 : -1) : !b ? 1 : a[0] - b[0] || a[1] - b[1];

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
      return contexts.size;
    }

    function accept(receipt) {
      const current = now();
      if (!receipt || !['note', 'ack'].includes(receipt.type) || typeof receipt.source !== 'string' || !receipt.source.length || receipt.source.length > 80 ||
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
        const history = previous ? previous.lastReadStart > previous.completedAt && previous.lastReadStart <= receipt.startedAt
          ? previous.lastHistory : null : context.history;
        actions.set(name, { ...context, history, type: receipt.type, source: receipt.source, sequence: receipt.sequence,
          startedAt: receipt.startedAt, completedAt: receipt.completedAt, status: 'pending',
          note: context.note === 'absent' ? 'absent' : 'unknown', lastRead: null, lastReadStart: -1, lastReadEnd: -1, hasUserComment: false });
        byId.set(context.id, actions.get(name));
        accepted++;
      }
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
        if (action.type === 'ack') {
          action.status = section === 'Acknowledged' ? 'confirmed' : 'absent';
          action.lastHistory = readHistory(entity, { completeResponse: true });
        }
        else {
          const history = readHistory(entity, { completeResponse: true });
          const found = isNewNote(action.history, history);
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
      }
      return Object.freeze({ status: action.status, type: action.type,
        ...(action.type === 'note' ? { note: action.note, hasUserComment: action.hasUserComment } : {}) });
    }

    function status(id, key) {
      const value = actions.get(pair(id, key));
      return value ? Object.freeze({ type: value.type, status: value.status }) : null;
    }
    function hasPending(id) { return byId.get(id)?.status === 'pending'; }
    function clear() { contexts = new Map(); actions.clear(); byId.clear(); }
    return Object.freeze({ capture, accept, describe, status, hasPending, clear });
  }

  globalThis.BosunHelperNoteActionState = Object.freeze({ createNoteActionState });
})();
