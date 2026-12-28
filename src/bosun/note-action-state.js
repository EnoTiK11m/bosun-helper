(() => {
  'use strict';

  const MAX_CACHE_RAW = 512 * 1024;
  function createNoteActionState({ getIdentity, readHistory, normalizeChildren, origin = null,
    now = () => Date.now(), limit = 2000, contextTtlMs = 600000 }) {
    let revision = 0;
    let contexts = new Map();
    let contextWindow = null, contextSynchronized = false;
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
      let truncated = false;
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
          if (next.size >= limit) { truncated = true; continue; }
          const history = readHistory(entity, { completeResponse: true });
          const reaction = section === 'Acknowledged' ? Object.freeze({ section, history: history ?? null })
            : record.requiresReaction === true ? Object.freeze({ section, history: copyProof(record.epochHistory ?? null),
              ...(record.epochUncertain === true ? { uncertain: true } : null) }) : null;
          next.set(identity.key, Object.freeze({ id: identity.id, key: identity.key, note: record.historicalNote ?? record.note,
            history, reaction, observedAt: view.observedAt,
            requestStartedAt: Number.isFinite(view.requestStartedAt) && view.requestStartedAt >= 0 && view.requestStartedAt <= view.observedAt ? view.requestStartedAt : null }));
          ids.set(identity.id, identity.key);
        }
      }
      for (const key of rejected) next.delete(key);
      const window = Number.isFinite(view.requestStartedAt) && view.requestStartedAt >= 0 && view.requestStartedAt <= view.observedAt
        ? { observedAt: view.observedAt, requestStartedAt: view.requestStartedAt, conflicted: false, truncated } : null;
      if (contextSynchronized) {
        if (!window) return 0;
        reconcileContextBaselines(next, window); applyContextSnapshot(next, window); return contexts.size;
      }
      contexts = next;
      contextWindow = window;
      revision++;
      return contexts.size;
    }

    function accept(receipt) {
      const current = now();
      if (!receipt || !['note', 'ack'].includes(receipt.type) || !validSource(receipt.source) ||
        !Number.isSafeInteger(receipt.sequence) || receipt.sequence < 1 || !Number.isFinite(receipt.startedAt) ||
        !Number.isFinite(receipt.completedAt) || receipt.startedAt < 0 || receipt.completedAt < receipt.startedAt ||
        !Number.isFinite(current) || current < receipt.completedAt || current - receipt.completedAt > 30000 ||
        !Array.isArray(receipt.keys) || !receipt.keys.length || receipt.keys.length > limit || new Set(receipt.keys).size !== receipt.keys.length ||
        !Array.isArray(receipt.ids) || receipt.ids.length !== receipt.keys.length ||
        receipt.ids.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(receipt.ids).size !== receipt.ids.length) return 0;
      let accepted = 0, causalChanged = false;
      for (const [index, key] of receipt.keys.entries()) {
        if (typeof key !== 'string') continue;
        const context = contexts.get(key);
        if (!context || context.id !== String(receipt.ids[index]) ||
          context.observedAt > receipt.startedAt || current - context.observedAt > contextTtlMs) continue;
        const name = pair(context.id, key), previous = actions.get(name);
        if (previous && (previous.source === receipt.source ? previous.sequence >= receipt.sequence : previous.startedAt >= receipt.startedAt)) {
          if (!previous.nativeProof || previous.source === receipt.source && previous.sequence === receipt.sequence ||
            receipt.completedAt <= (previous.floor ?? -1)) continue;
          // Поздний ответ старой операции не заменяет новую, но может опровергнуть её baseline/read.
          previous.floor = receipt.completedAt;
          if (previous.lastReadStart > previous.completedAt) {
            if (previous.type === 'note') {
              const found = previous.lastReadStart <= previous.floor ? null : isNewNote(validBaseline(previous) ? previous.history : null, previous.lastHistory);
              previous.status = found === null ? 'unverified' : found ? 'confirmed' : 'absent';
              previous.note = found === null ? 'unknown' : found ? 'present' : 'absent';
              previous.hasUserComment = found === true && previous.hasUserComment;
            } else if (previous.lastReadStart <= previous.floor) previous.status = 'unverified';
          }
          causalChanged = true; continue;
        }
        if (!previous && actions.size >= limit) continue;
        // Session-кеш доступен странице: его history не доказывает состояние до native POST.
        const floor = previous ? Math.max(previous.floor ?? -1, previous.completedAt) : -1;
        const priorRead = previous && !previous.restored && previous.lastReadStart > floor && previous.lastReadEnd <= receipt.startedAt;
        const currentContext = !context.restored && (floor < 0 || context.requestStartedAt !== null && context.requestStartedAt > floor);
        const useContext = currentContext && (!priorRead || context.observedAt > previous.lastReadEnd);
        let history = useContext ? context.history : priorRead ? previous.lastHistory : null;
        const baselineAt = useContext ? context.observedAt : priorRead ? previous.lastReadEnd : null;
        const baselineStart = useContext ? context.requestStartedAt : priorRead ? previous.lastReadStart : null;
        if (currentContext && priorRead && context.observedAt === previous.lastReadEnd && !sameHistory(context.history, previous.lastHistory)) history = null;
        actions.set(name, { ...context, history: history ?? null, type: receipt.type, source: receipt.source, sequence: receipt.sequence,
          startedAt: receipt.startedAt, completedAt: receipt.completedAt, status: 'pending', restored: false,
          nativeProof: true, baselineAt, baselineStart, floor,
          note: context.note === 'absent' ? 'absent' : 'unknown', lastRead: null, lastReadStart: -1, lastReadEnd: -1, lastHistory: null, hasUserComment: false });
        byId.set(context.id, actions.get(name));
        accepted++;
      }
      if (accepted || causalChanged) revision++;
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
        start > Math.max(action.completedAt, action.floor ?? -1) && start <= end &&
        (start > action.lastReadStart || start === action.lastReadStart && (end > action.lastReadEnd || action.restored && end === action.lastReadEnd)) &&
        (metadata.sourceVersion === undefined || action.lastRead !== metadata.sourceVersion)) {
        const previousStatus = action.status, previousNote = action.note, previousUser = action.hasUserComment, previousHistory = action.lastHistory;
        if (action.type === 'ack') {
          action.status = section === 'Acknowledged' ? 'confirmed' : 'absent';
          action.lastHistory = readHistory(entity, { completeResponse: true });
        }
        else {
          const history = readHistory(entity, { completeResponse: true });
          const found = isNewNote(action.historyTrusted === false ||
            action.baselineAt !== undefined && !validBaseline(action) ? null : action.history, history);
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
    function clear() { contexts = new Map(); contextWindow = null; contextSynchronized = false; actions.clear(); byId.clear(); revision++; }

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
    const sameReaction = (a, b) => a === b || Boolean(a && b && a.section === b.section && sameHistory(a.history, b.history) &&
      (a.uncertain === true) === (b.uncertain === true));
    function getReactionContext(identity) {
      if (!validOrigin()) return null;
      const context = validIdentity(identity) && contexts.get(identity.key);
      if (!context || context.id !== identity.id || context.restored || !context.reaction || !contextWindow || contextWindow.conflicted) return null;
      try {
        const current = now();
        if (!Number.isFinite(current) || current < context.observedAt || current - context.observedAt > contextTtlMs) return null;
        return Object.freeze({ ...context.reaction, observedAt: context.observedAt, requestStartedAt: context.requestStartedAt });
      } catch (_) { return null; }
    }
    const validBaseline = action => action.baselineAt !== null && action.baselineAt > (action.floor ?? -1) &&
      ((action.floor ?? -1) < 0 || action.baselineStart !== null && action.baselineStart > action.floor);
    function reconcileContextBaselines(next, window) {
      let changed = false;
      for (const action of actions.values()) {
        const sameWindow = action.baselineAt === window.observedAt && action.baselineStart === window.requestStartedAt;
        const newer = window.requestStartedAt - (action.baselineStart ?? -1) || window.observedAt - (action.baselineAt ?? -1);
        const incoming = next.get(action.key), identityConflict = window.conflicted ||
          (!incoming ? !window.truncated : incoming.id !== action.id);
        const contradiction = sameWindow && (identityConflict || incoming && action.type === 'note' && !sameHistory(action.history, incoming.history));
        const refine = action.nativeProof && newer > 0 && window.observedAt <= action.startedAt &&
          window.requestStartedAt > (action.floor ?? -1) && window.observedAt > (action.floor ?? -1) && (incoming || !window.truncated);
        if (!contradiction && !refine) continue;
        const before = { history: action.history, baselineStart: action.baselineStart, baselineAt: action.baselineAt,
          historyTrusted: action.historyTrusted, status: action.status, note: action.note, hasUserComment: action.hasUserComment };
        if (contradiction) action.history = null;
        else {
          action.history = identityConflict ? null : copyProof(incoming.history);
          action.baselineStart = window.requestStartedAt; action.baselineAt = window.observedAt; action.historyTrusted = true;
        }
        if (action.type === 'note' && action.lastReadStart > action.completedAt) {
          const found = action.lastReadStart <= (action.floor ?? -1) ? null : isNewNote(validBaseline(action) ? action.history : null, action.lastHistory);
          action.status = found === null ? 'unverified' : found ? 'confirmed' : 'absent';
          action.note = found === null ? 'unknown' : found ? 'present' : 'absent';
          action.hasUserComment = found === true && action.hasUserComment;
        } else if (action.type === 'note') action.note = !contradiction && !identityConflict && incoming.note === 'absent' ? 'absent' : 'unknown';
        else if (identityConflict && action.status !== 'pending') action.status = 'unverified';
        if (!sameHistory(before.history, action.history) || ['baselineStart', 'baselineAt', 'historyTrusted', 'status', 'note', 'hasUserComment']
          .some(key => before[key] !== action[key])) changed = true;
      }
      if (changed) revision++;
      return changed;
    }
    function applyContextSnapshot(next, window) {
      const order = contextWindow ? window.requestStartedAt - contextWindow.requestStartedAt || window.observedAt - contextWindow.observedAt : 1;
      if (order < 0 || order === 0 && contextWindow.conflicted) return false;
      if (order === 0) {
        const combined = new Map(contexts), ids = new Map([...contexts].map(([key, value]) => [value.id, key]));
        let conflict = window.conflicted || !window.truncated && [...contexts.keys()].some(key => !next.has(key));
        for (const [key, value] of next) {
          const prior = contexts.get(key);
          if (prior ? prior.id !== value.id || prior.note !== value.note || !sameHistory(prior.history, value.history) || !sameReaction(prior.reaction ?? null, value.reaction ?? null)
            : !contextWindow.truncated || ids.has(value.id)) conflict = true;
          combined.set(key, value); ids.set(value.id, key);
        }
        if (conflict) {
          // Противоречие одного API-окна не разрешается повтором одного из прежних пакетов.
          contexts = new Map(); contextWindow = Object.freeze({ observedAt: window.observedAt,
            requestStartedAt: window.requestStartedAt, conflicted: true, truncated: false });
          reconcileContextBaselines(contexts, contextWindow); revision++; return true;
        }
        if (!contextWindow.truncated || combined.size > limit || combined.size === contexts.size && window.truncated) return false;
        next = combined;
      }
      contexts = next; contextWindow = Object.freeze({ observedAt: window.observedAt,
        requestStartedAt: window.requestStartedAt, conflicted: window.conflicted, truncated: window.truncated }); revision++; return true;
    }
    function exportContextLedger() {
      let current;
      try { current = now(); } catch (_) { return null; }
      if (!validOrigin() || !contextWindow || !Number.isFinite(current) || current < contextWindow.observedAt ||
        current - contextWindow.observedAt > contextTtlMs) return null;
      let version = 1;
      for (const context of contexts.values()) if (!context.restored && context.reaction) {
        if (context.reaction.uncertain === true) { version = 3; break; }
        version = 2;
      }
      const value = { version, origin, observedAt: contextWindow.observedAt,
        requestStartedAt: contextWindow.requestStartedAt, conflicted: contextWindow.conflicted, truncated: contextWindow.truncated, contexts: [] };
      let size = JSON.stringify(value).length;
      for (const context of [...contexts.values()].sort((a, b) => Number(a.id) - Number(b.id))) {
        if (context.restored) { value.truncated = true; continue; }
        const row = [context.id, context.key, context.note, copyProof(context.history ?? null)];
        if (version >= 2) row.push(!context.reaction ? null : context.reaction.section === 'Acknowledged'
          ? { section: 'Acknowledged' } : { section: 'NeedAck', history: copyProof(context.reaction.history),
            ...(context.reaction.uncertain === true ? { uncertain: true } : null) });
        const length = JSON.stringify(row).length + 1;
        if (size + length > MAX_CACHE_RAW) { value.truncated = true; continue; }
        value.contexts.push(row); size += length;
      }
      return value;
    }
    function mergeContextLedger(raw) {
      // Только authenticated extension transport; sessionStorage остаётся отдельной недоверенной схемой.
      if (!validOrigin() || typeof raw !== 'string' || raw.length > MAX_CACHE_RAW) return false;
      try {
        const value = JSON.parse(raw), current = now();
        const fresh = clock => Number.isFinite(clock) && clock >= value.observedAt && clock - value.observedAt <= contextTtlMs;
        if (!keysOnly(value, ['version', 'origin', 'observedAt', 'requestStartedAt', 'conflicted', 'truncated', 'contexts']) ||
          ![1, 2, 3].includes(value.version) || value.origin !== origin || !Number.isFinite(value.observedAt) || value.observedAt < 0 ||
          !Number.isFinite(value.requestStartedAt) || value.requestStartedAt < 0 || value.requestStartedAt > value.observedAt ||
          !fresh(current) || typeof value.conflicted !== 'boolean' || typeof value.truncated !== 'boolean' || !Array.isArray(value.contexts) ||
          value.contexts.length > limit || value.conflicted && (value.contexts.length !== 0 || value.truncated)) return false;
        const next = new Map(), ids = new Set();
        for (const row of value.contexts) {
          if (!Array.isArray(row) || row.length !== (value.version >= 2 ? 5 : 4)) return false;
          const [id, key, note, history, reaction = null] = row;
          if (!validIdentity({ id, key }) || !['present', 'absent'].includes(note) || !validProof(history) || ids.has(id) || next.has(key)) return false;
          if (reaction !== null && (reaction?.section === 'Acknowledged' ? !keysOnly(reaction, ['section'])
            : reaction?.section !== 'NeedAck' || !keysOnly(reaction, value.version === 3 && reaction.uncertain === true
              ? ['section', 'history', 'uncertain'] : ['section', 'history']) || !validProof(reaction.history))) return false;
          const proof = copyProof(history);
          ids.add(id); next.set(key, Object.freeze({ id, key, note, history: proof,
            reaction: reaction && Object.freeze({ section: reaction.section,
              history: reaction.section === 'Acknowledged' ? proof : copyProof(reaction.history),
              ...(reaction.uncertain === true ? { uncertain: true } : null) }), observedAt: value.observedAt,
            requestStartedAt: value.requestStartedAt }));
        }
        if (!fresh(now())) return false;
        // Даже старый context packet может опровергнуть baseline уже подтверждённой native операции.
        const invalidated = reconcileContextBaselines(next, value), changed = applyContextSnapshot(next, value);
        contextSynchronized = true;
        return changed || invalidated;
      } catch (_) { return false; }
    }
    function exportState(shared) {
      const current = now();
      if (!validOrigin() || !Number.isFinite(current) || current < 0) return null;
      const cache = { version: shared ? 2 : 1, origin, savedAt: current, contexts: [], actions: [] };
      let size = JSON.stringify(cache).length;
      const fresh = at => Number.isFinite(at) && at >= 0 && at <= current && current - at <= contextTtlMs;
      const add = (list, row) => { const length = JSON.stringify(row).length + 1;
        if (size + length > MAX_CACHE_RAW) return; list.push(row); size += length; };
      const rank = { pending: 0, unverified: 1, absent: 2, confirmed: 3 };
      for (const action of [...actions.values()].sort((a, b) => rank[a.status] - rank[b.status] || b.completedAt - a.completedAt)) {
        if (!fresh(action.completedAt) || action.lastReadEnd > current || shared && !action.nativeProof) continue;
        const row = [action.id, action.key, action.observedAt, action.type, action.source, action.sequence,
          action.startedAt, action.completedAt, action.status, action.note, action.hasUserComment,
          copyProof(shared && action.historyTrusted === false ? null : action.history ?? null),
          action.lastReadStart, action.lastReadEnd, copyProof(action.lastHistory ?? null)];
        if (shared) row.push(action.baselineStart ?? null, action.baselineAt ?? null, action.floor ?? -1);
        add(cache.actions, row);
      }
      // Ledger переносит только authenticated action fences; общий cold-tab context требует отдельного протокола.
      for (const context of contexts.values()) if (!shared && fresh(context.observedAt)) {
        const row = [context.id, context.key, context.note, context.observedAt, copyProof(context.history ?? null)];
        add(cache.contexts, row);
      }
      return cache.contexts.length || cache.actions.length ? cache : null;
    }
    function mergeLedger(raw, { live = false } = {}) {
      // Только доверенный extension transport может вызывать этот путь; sessionStorage использует restoreCache.
      if (typeof live !== 'boolean' || !validOrigin() || typeof raw !== 'string' || raw.length > MAX_CACHE_RAW) return false;
      try {
        const value = JSON.parse(raw);
        if (!keysOnly(value, ['version', 'origin', 'savedAt', 'contexts', 'actions']) || value.version !== 2 ||
          !Array.isArray(value.contexts) || value.contexts.length !== 0 ||
          !Array.isArray(value.actions) || value.actions.length > limit || value.actions.some(row => !Array.isArray(row) || row.length !== 18 ||
            !(row[16] === null || Number.isFinite(row[16]) && row[16] >= 0 && row[16] <= row[6]) ||
            !(row[15] === null || row[16] !== null && Number.isFinite(row[15]) && row[15] >= 0 && row[15] <= row[16]) ||
            !Number.isFinite(row[17]) || row[17] !== -1 && row[17] < 0 || row[17] > value.savedAt)) return false;
        const validator = createNoteActionState({ origin, now, limit, contextTtlMs });
        if (!validator.restoreCache(JSON.stringify({ ...value, version: 1,
          actions: value.actions.map(row => row.slice(0, 15)) }))) return false;
        const current = now(), fresh = at => at <= current && current - at <= contextTtlMs;
        if (!Number.isFinite(current) || current < value.savedAt || current - value.savedAt > contextTtlMs) return false;
        const nextActions = new Map(actions);
        let changed = false;
        for (const row of value.actions) {
          const [id, key, observedAt, type, source, sequence, startedAt, completedAt, status, note, hasUserComment,
            history, lastReadStart, lastReadEnd, lastHistory, baselineStart, baselineAt, floor] = row;
          if (!fresh(completedAt)) continue;
          const name = pair(id, key), prior = nextActions.get(name);
          const incoming = { id, key, observedAt, type, source, sequence, startedAt, completedAt, status, note, hasUserComment,
            history: copyProof(history), lastReadStart, lastReadEnd, lastHistory: copyProof(lastHistory), baselineStart, baselineAt, floor,
            lastRead: null, historyTrusted: true, nativeProof: true, restored: !live };
          if (baselineAt === null && history !== null) return false;
          if (type === 'note' && lastReadStart > completedAt) {
            const found = lastReadStart <= floor ? null : isNewNote(validBaseline(incoming) ? incoming.history : null, incoming.lastHistory);
            if (status !== (found === null ? 'unverified' : found ? 'confirmed' : 'absent')) return false;
          }
          if (type === 'ack' && lastReadStart > completedAt && lastReadStart <= floor && status !== 'unverified') return false;
          if (!prior?.nativeProof) { nextActions.set(name, incoming); changed = true; continue; }
          const sameAction = prior.source === source && prior.sequence === sequence;
          if (sameAction && (prior.startedAt !== startedAt || prior.completedAt !== completedAt || prior.type !== type || prior.observedAt !== observedAt)) return false;
          const order = prior.source === source ? sequence - prior.sequence
            : startedAt - prior.startedAt || completedAt - prior.completedAt || (source < prior.source ? -1 : source > prior.source ? 1 : 0);
          let merged;
          if (!sameAction) {
            const winner = order > 0 ? incoming : prior, older = order > 0 ? prior : incoming;
            merged = { ...winner, floor: Math.max(winner.floor ?? -1, older.floor ?? -1, older.completedAt) };
          } else {
            merged = { ...prior, floor: Math.max(prior.floor ?? -1, floor) };
            const baselineOrder = (baselineStart ?? -1) - (prior.baselineStart ?? -1) || (baselineAt ?? -1) - (prior.baselineAt ?? -1);
            if (baselineOrder > 0) {
              merged.history = incoming.history; merged.baselineAt = baselineAt; merged.baselineStart = baselineStart;
            } else if (baselineOrder === 0 && !sameHistory(prior.history, incoming.history)) merged.history = null;
            const readOrder = lastReadStart - prior.lastReadStart || lastReadEnd - prior.lastReadEnd;
            if (readOrder > 0) Object.assign(merged, { lastReadStart, lastReadEnd, lastHistory: incoming.lastHistory,
              lastRead: null, status, note, hasUserComment, restored: !live });
            else if (readOrder === 0 && (!sameHistory(prior.lastHistory, incoming.lastHistory) || prior.type === 'ack' && prior.status !== status)) {
              merged.lastHistory = Object.freeze({ known: false }); merged.status = 'unverified'; merged.note = 'unknown'; merged.hasUserComment = false;
            }
            else if (readOrder === 0) merged.hasUserComment = prior.hasUserComment && hasUserComment;
          }
          if (merged.type === 'note' && merged.lastReadStart > merged.completedAt) {
            const found = merged.lastReadStart <= merged.floor ? null : isNewNote(validBaseline(merged) ? merged.history : null, merged.lastHistory);
            merged.status = found === null ? 'unverified' : found ? 'confirmed' : 'absent';
            merged.note = found === null ? 'unknown' : found ? 'present' : 'absent';
            merged.hasUserComment = found === true && merged.hasUserComment;
          }
          if (merged.type === 'ack' && merged.lastReadStart > merged.completedAt && merged.lastReadStart <= merged.floor) merged.status = 'unverified';
          if (!sameLedgerAction(prior, merged)) { nextActions.set(name, merged); changed = true; }
        }
        // Переполнение отклоняется до публикации, не вытесняя известные fences произвольным порядком пакетов.
        if (nextActions.size > limit) return false;
        if (!changed) return false;
        actions.clear(); byId.clear();
        for (const [name, action] of nextActions) {
          actions.set(name, action);
          const prior = byId.get(action.id);
          if (!prior || prior.startedAt < action.startedAt || prior.source === action.source && prior.sequence < action.sequence) byId.set(action.id, action);
        }
        if (contextSynchronized && contextWindow) reconcileContextBaselines(contexts, contextWindow);
        revision++;
        return true;
      } catch (_) { return false; }
    }
    function sameLedgerAction(a, b) {
      return ['id', 'key', 'observedAt', 'type', 'source', 'sequence', 'startedAt', 'completedAt', 'status', 'note',
        'hasUserComment', 'lastReadStart', 'lastReadEnd', 'baselineStart', 'baselineAt', 'floor', 'restored'].every(key => a[key] === b[key]) &&
        sameHistory(a.history, b.history) && sameHistory(a.lastHistory, b.lastHistory);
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
            (status === 'pending' ? !noRead || lastHistory !== null : noRead) ||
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
    return Object.freeze({ capture, accept, describe, status, hasPending, clear, exportCache: () => exportState(false), restoreCache,
      exportLedger: () => exportState(true), mergeLedger, exportContextLedger, mergeContextLedger, getReactionContext, getCacheRevision: () => revision });
  }

  globalThis.BosunHelperNoteActionState = Object.freeze({ createNoteActionState, MAX_CACHE_RAW });
})();
