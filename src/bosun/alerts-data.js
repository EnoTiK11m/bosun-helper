(() => {
  'use strict';

  function createAlertsData(options) {
    const { oldNoNoteMinutes, slaClockReader } = options;
    const DEFAULT_REQUEST_TIMEOUT_MS = 4500;
    const DEFAULT_RETRY_DELAY_MS = 350;
    const DEFAULT_RETRY_ATTEMPTS = 3;
    // Крупные установки Bosun могут штатно возвращать здесь более 10 MiB.
    // Оставляем достаточный запас, ограничивая рост памяти при некорректном ответе
    // сервера и пропуская обычные снимки алертов.
    const MAX_ALERTS_RESPONSE_CHARS = 64 * 1024 * 1024;
    const ALERTS_ENDPOINT = '/api/alerts?filter=';
    const readTimings = new WeakMap();

    function checkAlertsResponseUrl(url) {
      if (url && url !== new URL(ALERTS_ENDPOINT, location.origin).href) {
        throw new Error('Unexpected alerts response URL');
      }
    }

    function readClock() {
      try { const value = Date.now(); return Number.isFinite(value) && value >= 0 ? value : null; }
      catch (_) { return null; }
    }

    function rememberReadTiming(payload, requestStartedAt, serverClock) {
      const receivedAt = readClock();
      if (payload && typeof payload === 'object' && Number.isFinite(requestStartedAt) &&
        Number.isFinite(receivedAt) && receivedAt >= requestStartedAt) {
        readTimings.set(payload, Object.freeze({ requestStartedAt, receivedAt, ...(serverClock ? { serverClock } : {}) }));
      }
      return payload;
    }

    function getReadTiming(payload) { return readTimings.get(payload) || null; }

    function isOlderThanThreshold(agoValue) {
      if (!agoValue) return false;
      const ts = Date.parse(agoValue);
      if (!Number.isFinite(ts)) return false;
      return (Date.now() - ts) >= oldNoNoteMinutes * 60 * 1000;
    }

    function isServiceUser(user) {
      if (typeof user !== 'string') return false;
      const normalized = user.trim().toLowerCase();
      return normalized === 'system' ||
        normalized === 'bosun' ||
        normalized === 'scheduler' ||
        normalized === 'service' ||
        normalized === 'auto' ||
        normalized === 'automation';
    }

    function normalizeAction(action) {
      if (!action || typeof action !== 'object') return null;
      const rawType = action.Type ?? action.type ?? action.ActionType ?? action.actionType;
      const rawTypeText = String(rawType ?? '').trim().toLowerCase();
      const type = rawTypeText === '6' || /^(?:note|comment|commented\s+on)$/.test(rawTypeText)
        ? 'note'
        : rawTypeText;
      const message = action.Message ?? action.message ?? action.Text ?? action.text ?? action.Comment ?? action.comment;
      const user = typeof action.User === 'string' ? action.User : action.user;
      const cancelled = action.Cancelled === true || action.cancelled === true;

      return {
        type,
        message: typeof message === 'string' ? message.trim() : '',
        user: typeof user === 'string' ? user.trim() : '',
        cancelled
      };
    }

    function isActiveNote(action) {
      const normalized = normalizeAction(action);
      return normalized?.type === 'note' &&
        !normalized.cancelled;
    }

    function isActiveUserNote(action) {
      const normalized = normalizeAction(action);
      return normalized?.type === 'note' &&
        Boolean(normalized.message) &&
        Boolean(normalized.user) &&
        !normalized.cancelled &&
        !isServiceUser(normalized.user);
    }

    function hasNoteFromActions(actions) {
      if (!Array.isArray(actions)) return false;
      return actions.some((action) => (
        isActiveNote(action) ||
        (typeof action === 'string' && Boolean(parseLastActionText(action)))
      ));
    }

    function hasUserNoteFromActions(actions) {
      if (!Array.isArray(actions)) return false;
      return actions.some(isActiveUserNote);
    }

    function parseLastActionText(value) {
      if (typeof value !== 'string') return null;
      const text = value.replace(/\s+/g, ' ').trim();
      const match = text.match(/^Note\s+by\s+(\S+)\s+at\s+.+?\)\s*:\s*(.*)$/i) ||
        text.match(/^(?:Note|Commented\s+On)\s+by\s+(\S+)\b.*?:\s*(.*)$/i) ||
        text.match(/^\s*(?:Note|Commented\s+On)\b\s*:\s*(.*)$/i);
      if (!match) return null;
      return {
        Type: 'Note',
        User: match.length >= 3 ? match[1] : '',
        Message: match.length >= 3 ? match[2] : match[1]
      };
    }

    function hasUserComment(alert) {
      const state = alert?.State || alert?.state || {};
      const actions = [
        ...(Array.isArray(state.Actions) ? state.Actions : []),
        ...(Array.isArray(state.actions) ? state.actions : []),
        ...(Array.isArray(alert?.Actions) ? alert.Actions : []),
        ...(Array.isArray(alert?.actions) ? alert.actions : [])
      ];
      if (hasUserNoteFromActions(actions)) return true;

      const rawAction = state.LastAction || state.lastAction || alert?.LastAction || alert?.lastAction;
      const action = typeof rawAction === 'string' ? parseLastActionText(rawAction) : rawAction;
      return isActiveUserNote(action);
    }

    function getEntityNoteEvidence(entity, options = {}) {
      const own = (value, key) => value && Object.prototype.hasOwnProperty.call(value, key);
      const state = (own(entity, 'State') ? entity.State : own(entity, 'state') ? entity.state : null) || {};
      let history = false, malformed = false, present = false, userComment = false;
      const known = /^(?:[0-8]|none|ack|acknowledge|acknowledged|close|closed|forget|forceclose|purge|delayedclose|cancelclose|note)$/;
      function inspect(action, lastAction = false) {
        if (typeof action === 'string') {
          const parsed = parseLastActionText(action);
          if (parsed) {
            present = true;
            if (lastAction) userComment ||= isActiveUserNote(parsed);
          } else if (!/^(?:Ack|Acknowledge|Acknowledged|Close|Forget|ForceClose|Purge|DelayedClose|CancelClose)\b/i.test(action.trim())) {
            if (!lastAction) malformed = true;
          }
          return;
        }
        const normalized = normalizeAction(action);
        if (!normalized || !known.test(normalized.type) ||
          ['Cancelled', 'cancelled'].some(key => own(action, key) && action[key] != null && typeof action[key] !== 'boolean')) {
          malformed = true;
          return;
        }
        if (normalized.type !== 'note' || normalized.cancelled) return;
        present = true;
        userComment ||= Boolean(normalized.message && normalized.user && !isServiceUser(normalized.user));
      }
      // В штатном StateGroup история принадлежит State, а Actions использует имя Go-поля.
      const upstream = options.nativeSnapshot === true;
      for (const source of upstream ? [state] : [state, entity]) for (const key of upstream ? ['Actions'] : ['Actions', 'actions']) {
        if (!own(source, key)) continue;
        const value = source[key];
        if (value === null) { history = true; continue; }
        if (!Array.isArray(value)) { malformed = true; continue; }
        history = true;
        for (const action of value) inspect(action);
      }
      const lastAction = state.LastAction ?? state.lastAction ?? entity?.LastAction ?? entity?.lastAction;
      if (!upstream && lastAction != null) inspect(lastAction, true);

      // Пропущенные Actions означают отсутствие Note только в полном серверном ответе.
      // Поля самого алерта не подтверждают происхождение или полноту ответа.
      const completeActionlessState = !history && !malformed && options?.completeResponse === true &&
        own(entity, 'State') && Number.isSafeInteger(state.Id) && state.Id > 0 &&
        typeof state.AlertKey === 'string' && state.AlertKey.trim().length > 0 &&
        (entity?.AlertKey == null || entity.AlertKey === state.AlertKey) &&
        typeof state.CurrentStatus === 'string' && /^(warning|critical|unknown|normal|ok)$/i.test(state.CurrentStatus);
      const note = present ? 'present' : !malformed && (history || completeActionlessState) ? 'absent' : 'unknown';
      const result = { note, hasUserComment: userComment, reason: note === 'unknown' ? malformed ? 'malformed-actions' : 'missing-history' : '' };
      if (note === 'absent' && completeActionlessState) result.omittedActions = true;
      return result;
    }

    function getNoteActionIdentity(entity) {
      const state = entity?.State;
      const id = state?.Id;
      const key = state?.AlertKey ?? entity?.AlertKey;
      if (!(typeof id === 'number' || typeof id === 'string') || !/^[1-9]\d{0,15}$/.test(String(id)) ||
        !Number.isSafeInteger(Number(id)) || typeof key !== 'string' || !key.trim() || key.length > 2048 ||
        (entity?.AlertKey != null && entity.AlertKey !== key)) return null;
      return Object.freeze({ id: String(id), key });
    }

    function getNoteActionHistory(entity, options = {}) {
      const unknown = () => Object.freeze({ known: false });
      if (options?.completeResponse !== true || !getNoteActionIdentity(entity)) return unknown();
      const state = entity.State;
      // Подтверждение записи опирается только на State.Actions, а не на LastAction или текст DOM.
      const actions = state.Actions;
      if (actions == null) {
        if (!/^(warning|critical|unknown|normal|ok)$/i.test(state.CurrentStatus || '')) return unknown();
        return Object.freeze({ known: true, total: 0, active: 0, timesKnown: true, maxAll: null, maxActive: null });
      }
      if (!Array.isArray(actions) || actions.length > 4096) return unknown();
      let total = 0, active = 0, timesKnown = true, maxAll = null, maxActive = null;
      const known = /^(?:[0-8]|none|ack|acknowledge|acknowledged|close|closed|forget|forceclose|purge|delayedclose|cancelclose|note)$/;
      const maximum = (previous, ms, nanos) => !previous || ms > previous[0] || ms === previous[0] && nanos > previous[1]
        ? [ms, nanos, 1] : ms === previous[0] && nanos === previous[1] ? [ms, nanos, previous[2] + 1] : previous;
      for (const action of actions) {
        const rawType = action?.Type ?? action?.type ?? action?.ActionType ?? action?.actionType;
        if (typeof rawType !== 'string' && typeof rawType !== 'number') return unknown();
        const normalized = normalizeAction(action);
        if (!normalized || Array.isArray(action) || !known.test(normalized.type) ||
          ['Cancelled', 'cancelled'].some(key => action[key] != null && typeof action[key] !== 'boolean')) return unknown();
        if (normalized.type !== 'note') continue;
        total++;
        if (!normalized.cancelled) active++;
        const time = action.Time;
        const match = typeof time === 'string' && time.match(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.(\d{1,9}))?(?:Z|[+-]\d\d:\d\d)$/);
        const ms = match ? Date.parse(time) : NaN;
        if (!Number.isFinite(ms)) { timesKnown = false; continue; }
        // Date.parse отбрасывает дроби меньше миллисекунды; Bosun может сохранять наносекунды.
        const nanos = Number((match[1] || '').padEnd(9, '0').slice(3));
        maxAll = maximum(maxAll, ms, nanos);
        if (!normalized.cancelled) maxActive = maximum(maxActive, ms, nanos);
      }
      return Object.freeze({ known: true, total, active, timesKnown,
        maxAll: maxAll && Object.freeze(maxAll), maxActive: maxActive && Object.freeze(maxActive) });
    }

    function rebuildAlertDataIndex(payload, helpers, section = 'NeedAck') {
      const {
        buildChildMarkerKeyFromData,
        buildGroupMarkerKeyFromData,
        hasStrongChildMarkerIdentityFromData,
        normalizeNeedAckChildren
      } = helpers;

      const nextIndex = {
        childOldNoNoteById: new Map(),
        childOldNoNoteByKey: new Map(),
        childHasNoteById: new Map(),
        childHasNoteByKey: new Map(),
        childHasUserCommentById: new Map(),
        childHasUserCommentByKey: new Map(),
        childPriorityById: new Map(),
        childPriorityByKey: new Map(),
        ambiguousChildIds: new Set(),
        ambiguousChildKeys: new Set(),
        groupHasOldNoNoteByKey: new Map(),
        groupHasAnyNoteByKey: new Map(),
        groupHasPriorityByKey: new Map(),
        groupHasAnyUserCommentByKey: new Map(),
        groupHasOldNoNoteBySubject: new Map(),
        groupHasAnyNoteBySubject: new Map(),
        groupHasPriorityBySubject: new Map(),
        groupHasAnyUserCommentBySubject: new Map(),
        groupHasStrongIdentityBySubject: new Map(),
        groupCountBySubject: new Map()
      };

      function registerChildIdentity(key, ambiguousKeys, entries) {
        if (!key || ambiguousKeys.has(key)) return;
        if (entries.some(([map]) => map.has(key))) {
          for (const [map] of entries) map.delete(key);
          ambiguousKeys.add(key);
          return;
        }
        for (const [map, value] of entries) map.set(key, value);
      }

      const groups = payload?.Groups?.[section];
      if (!Array.isArray(groups)) return nextIndex;

      const priorityGroupKeyCounts = new Map();
      for (const group of groups) {
        let groupHasOldNoNote = false;
        let groupHasAnyUserComment = false;
        let groupHasStrongIdentity = false;

        const children = typeof normalizeNeedAckChildren === 'function'
          ? normalizeNeedAckChildren(group?.Children)
          : (Array.isArray(group?.Children) ? group.Children : []);
        for (const child of children) {
          const childId = child?.State?.Id != null ? String(child.State.Id) : null;
          const childKey = buildChildMarkerKeyFromData(child, group);

          let hasNote, hasLastActionUserComment, oldNoNote;
          if (typeof helpers.getNoteEvidence === 'function') {
            const evidence = helpers.getNoteEvidence(child, group, section);
            hasNote = evidence?.note === 'present';
            hasLastActionUserComment = hasNote && evidence?.hasUserComment === true;
            oldNoNote = evidence?.note === 'absent' &&
              (Number(oldNoNoteMinutes) === 0 || isOlderThanThreshold(child?.Ago));
          } else {
            const oldEnough = isOlderThanThreshold(child?.Ago);
            const allActions = [
              ...(Array.isArray(child?.State?.Actions) ? child.State.Actions : []),
              ...(Array.isArray(child?.State?.actions) ? child.State.actions : []),
              ...(Array.isArray(child?.Actions) ? child.Actions : []),
              ...(Array.isArray(child?.actions) ? child.actions : [])
            ];
            const rawLastAction = child?.State?.LastAction ??
              child?.State?.lastAction ??
              child?.LastAction ??
              child?.lastAction;
            const lastAction = typeof rawLastAction === 'string'
              ? parseLastActionText(rawLastAction)
              : rawLastAction;
            if (lastAction) allActions.push(lastAction);
            hasNote = hasNoteFromActions(allActions);
            hasLastActionUserComment = hasUserComment(child);
            oldNoNote = oldEnough && !hasNote;
          }

          if (childId) {
            registerChildIdentity(childId, nextIndex.ambiguousChildIds, [
              [nextIndex.childOldNoNoteById, oldNoNote],
              [nextIndex.childHasNoteById, hasNote],
              [nextIndex.childHasUserCommentById, hasLastActionUserComment]
            ]);
          }
          if (childKey) {
            registerChildIdentity(childKey, nextIndex.ambiguousChildKeys, [
              [nextIndex.childOldNoNoteByKey, oldNoNote],
              [nextIndex.childHasNoteByKey, hasNote],
              [nextIndex.childHasUserCommentByKey, hasLastActionUserComment]
            ]);
          }

          if (oldNoNote) groupHasOldNoNote = true;
          if (hasLastActionUserComment) groupHasAnyUserComment = true;
          if (hasStrongChildMarkerIdentityFromData?.(child, group)) {
            groupHasStrongIdentity = true;
          }
        }

        const groupKey = buildGroupMarkerKeyFromData(group);
        if (groupKey) {
          priorityGroupKeyCounts.set(groupKey, (priorityGroupKeyCounts.get(groupKey) || 0) + 1);
          const prevOld = nextIndex.groupHasOldNoNoteByKey.get(groupKey) === true;
          const prevUserComment = nextIndex.groupHasAnyUserCommentByKey.get(groupKey) === true;
          nextIndex.groupHasOldNoNoteByKey.set(groupKey, prevOld || groupHasOldNoNote);
          nextIndex.groupHasAnyUserCommentByKey.set(groupKey, prevUserComment || groupHasAnyUserComment);
        }

        const groupSubject = typeof group?.Subject === 'string' ? group.Subject.trim() : '';
        if (groupSubject) {
          nextIndex.groupCountBySubject.set(
            groupSubject,
            (nextIndex.groupCountBySubject.get(groupSubject) || 0) + 1
          );
          const prevOldBySubject = nextIndex.groupHasOldNoNoteBySubject.get(groupSubject) === true;
          const prevUserCommentBySubject = nextIndex.groupHasAnyUserCommentBySubject.get(groupSubject) === true;
          const prevStrongIdentityBySubject = nextIndex.groupHasStrongIdentityBySubject.get(groupSubject) === true;
          nextIndex.groupHasOldNoNoteBySubject.set(groupSubject, prevOldBySubject || groupHasOldNoNote);
          nextIndex.groupHasAnyUserCommentBySubject.set(groupSubject, prevUserCommentBySubject || groupHasAnyUserComment);
          nextIndex.groupHasStrongIdentityBySubject.set(
            groupSubject,
            prevStrongIdentityBySubject || groupHasStrongIdentity
          );
        }
      }

      function readResolvedChildState(key, identityType) {
        if (!key) return null;
        const maps = identityType === 'id'
          ? [
              nextIndex.childOldNoNoteById,
              nextIndex.childHasNoteById,
              nextIndex.childHasUserCommentById
            ]
          : [
              nextIndex.childOldNoNoteByKey,
              nextIndex.childHasNoteByKey,
              nextIndex.childHasUserCommentByKey
            ];
        if (!maps.every((map) => map.has(key))) return null;
        return maps.map((map) => map.get(key) === true);
      }

      function resolvedChildHasNote(child, group) {
        const childId = child?.State?.Id != null ? String(child.State.Id) : null;
        const childKey = buildChildMarkerKeyFromData(child, group);
        if (childId) {
          if (
            nextIndex.ambiguousChildIds.has(childId) ||
            !childKey ||
            nextIndex.ambiguousChildKeys.has(childKey)
          ) return false;
          const byId = readResolvedChildState(childId, 'id');
          const byKey = readResolvedChildState(childKey, 'key');
          if (!byId || !byKey || byId.some((value, index) => value !== byKey[index])) return false;
          return byId[1] === true;
        }

        if (!childKey || nextIndex.ambiguousChildKeys.has(childKey)) return false;
        return readResolvedChildState(childKey, 'key')?.[1] === true;
      }

      function resolvedChildIdentity(child, group) {
        const childId = child?.State?.Id != null ? String(child.State.Id) : null;
        const childKey = buildChildMarkerKeyFromData(child, group);
        if (childId) {
          if (!childKey || nextIndex.ambiguousChildIds.has(childId) ||
            nextIndex.ambiguousChildKeys.has(childKey)) return null;
          const byId = readResolvedChildState(childId, 'id');
          const byKey = readResolvedChildState(childKey, 'key');
          if (!byId || !byKey || byId.some((value, index) => value !== byKey[index])) return null;
          return { childId, childKey };
        }
        return childKey && !nextIndex.ambiguousChildKeys.has(childKey) &&
          readResolvedChildState(childKey, 'key') ? { childId: null, childKey } : null;
      }

      // Групповые маркеры Note объединяют только дочерние состояния, прошедшие
      // итоговые проверки неоднозначности выше. Исходные данные действий не должны обходить
      // сопоставление дочерних элементов только потому, что строка группы свёрнута.
      nextIndex.groupHasAnyNoteByKey.clear();
      nextIndex.groupHasAnyNoteBySubject.clear();
      for (const group of groups) {
        const children = typeof normalizeNeedAckChildren === 'function'
          ? normalizeNeedAckChildren(group?.Children)
          : (Array.isArray(group?.Children) ? group.Children : []);
        const hasResolvedNote = children.some((child) => resolvedChildHasNote(child, group));
        let hasResolvedPriority = false;
        for (const child of children) {
          const identity = resolvedChildIdentity(child, group);
          if (!identity) continue;
          const priority = helpers.classifyPriorityChild?.(child, group) === true;
          if (identity.childId) nextIndex.childPriorityById.set(identity.childId, priority);
          nextIndex.childPriorityByKey.set(identity.childKey, priority);
          if (priority) hasResolvedPriority = true;
        }
        const groupKey = buildGroupMarkerKeyFromData(group);
        if (groupKey) {
          nextIndex.groupHasAnyNoteByKey.set(
            groupKey,
            nextIndex.groupHasAnyNoteByKey.get(groupKey) === true || hasResolvedNote
          );
          nextIndex.groupHasPriorityByKey.set(
            groupKey,
            nextIndex.groupHasPriorityByKey.get(groupKey) === true || hasResolvedPriority
          );
        }
        const groupSubject = typeof group?.Subject === 'string' ? group.Subject.trim() : '';
        if (groupSubject) {
          nextIndex.groupHasAnyNoteBySubject.set(
            groupSubject,
            nextIndex.groupHasAnyNoteBySubject.get(groupSubject) === true || hasResolvedNote
          );
          nextIndex.groupHasPriorityBySubject.set(
            groupSubject,
            nextIndex.groupHasPriorityBySubject.get(groupSubject) === true || hasResolvedPriority
          );
        }
      }

      // Повторяющиеся ключи групп не позволяют однозначно определить свёрнутую строку.
      for (const [key, count] of priorityGroupKeyCounts) {
        if (count > 1) nextIndex.groupHasPriorityByKey.delete(key);
      }

      return nextIndex;
    }

    function createAbortError() {
      const error = new Error('Alerts request aborted');
      error.name = 'AbortError';
      return error;
    }

    function throwIfAborted(signal) {
      if (signal?.aborted) throw createAbortError();
    }

    function delay(ms, signal) {
      return new Promise((resolve, reject) => {
        throwIfAborted(signal);
        let timer = null;
        const onAbort = () => {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener?.('abort', onAbort);
          reject(createAbortError());
        };
        timer = setTimeout(() => {
          signal?.removeEventListener?.('abort', onAbort);
          resolve();
        }, ms);
        signal?.addEventListener?.('abort', onAbort, { once: true });
      });
    }

    function ensureResponseSizeAllowed(length) {
      if (Number(length) > MAX_ALERTS_RESPONSE_CHARS) {
        throw createResponseTooLargeError();
      }
    }

    function createResponseTooLargeError() {
      const error = new Error('Alerts response is too large');
      error.code = 'ERESPONSETOOLARGE';
      return error;
    }

    async function readBoundedResponseText(response) {
      const reader = response.body?.getReader?.();
      if (!reader || typeof TextDecoder !== 'function') {
        const text = await response.text();
        ensureResponseSizeAllowed(text.length);
        return text;
      }
      const decoder = new TextDecoder();
      const chunks = [];
      let receivedBytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        receivedBytes += Number(value?.byteLength || 0);
        if (receivedBytes > MAX_ALERTS_RESPONSE_CHARS) {
          try { await reader.cancel(); } catch (_) {}
          throw createResponseTooLargeError();
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
      chunks.push(decoder.decode());
      const text = chunks.join('');
      ensureResponseSizeAllowed(text.length);
      return text;
    }

    function createTimeoutError(source, timeoutMs) {
      const error = new Error(`${source} timed out after ${timeoutMs}ms`);
      error.code = 'ETIMEDOUT';
      return error;
    }

    function createHttpError(status) {
      const error = new Error(`HTTP ${status}`);
      error.status = Number(status);
      return error;
    }

    function isRetryableError(error) {
      const status = Number(error?.status || 0);
      if (status) return status === 408 || status === 429 || status >= 500;
      return error?.code === 'ETIMEDOUT' ||
        error?.name === 'TypeError' ||
        /network|failed to fetch|load failed/i.test(String(error?.message || ''));
    }

    async function fetchAlertsDataViaFetch(options = {}) {
      const timeoutMs = Number.isFinite(Number(options.timeoutMs))
        ? Math.max(1, Number(options.timeoutMs))
        : DEFAULT_REQUEST_TIMEOUT_MS;
      const controller = typeof AbortController === 'function'
        ? new AbortController()
        : null;
      const externalSignal = options.signal;
      throwIfAborted(externalSignal);
      let timedOut = false;
      const onExternalAbort = () => controller?.abort();
      externalSignal?.addEventListener?.('abort', onExternalAbort, { once: true });
      const timeoutId = controller
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs)
        : null;

      try {
        const requestStartedAt = readClock();
        const slaStarted = slaClockReader?.start();
        const resp = await fetch(ALERTS_ENDPOINT, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          signal: controller?.signal || externalSignal
        });

        if (!resp.ok) {
          throw createHttpError(resp.status);
        }

        checkAlertsResponseUrl(resp.url);
        const received = payload => externalSignal?.aborted || timedOut ? payload : rememberReadTiming(payload, requestStartedAt,
          slaClockReader?.sample(slaStarted, resp.headers?.get?.('date'), resp.headers?.get?.('age')));
        ensureResponseSizeAllowed(resp.headers?.get?.('content-length'));
        if (typeof resp.text !== 'function') return received(await resp.json());
        const text = await readBoundedResponseText(resp);
        return received(JSON.parse(text));
      } catch (err) {
        if (err?.name === 'AbortError') {
          if (externalSignal?.aborted && !timedOut) throw createAbortError();
          throw createTimeoutError('fetch', timeoutMs);
        }
        throw err;
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
        externalSignal?.removeEventListener?.('abort', onExternalAbort);
      }
    }

    function fetchAlertsDataViaXHR(options = {}) {
      return new Promise((resolve, reject) => {
        const timeoutMs = Number.isFinite(Number(options.timeoutMs))
          ? Math.max(1, Number(options.timeoutMs))
          : DEFAULT_REQUEST_TIMEOUT_MS;
        const xhr = new XMLHttpRequest();
        const externalSignal = options.signal;
        let settled = false;
        let requestStartedAt = null;
        let slaStarted;
        const finish = (callback, value) => {
          if (settled) return;
          settled = true;
          externalSignal?.removeEventListener?.('abort', onExternalAbort);
          if (callback === resolve) rememberReadTiming(value, requestStartedAt,
            slaClockReader?.sample(slaStarted, xhr.getResponseHeader?.('Date'), xhr.getResponseHeader?.('Age')));
          callback(value);
        };
        const onExternalAbort = () => {
          try { xhr.abort(); } catch (_) {}
          finish(reject, createAbortError());
        };
        try {
          throwIfAborted(externalSignal);
        } catch (error) {
          reject(error);
          return;
        }
        externalSignal?.addEventListener?.('abort', onExternalAbort, { once: true });
        xhr.onload = function () {
          if (xhr.status < 200 || xhr.status >= 300) {
            finish(reject, createHttpError(xhr.status));
            return;
          }

          try {
            checkAlertsResponseUrl(xhr.responseURL);
            ensureResponseSizeAllowed(xhr.responseText.length);
            finish(resolve, JSON.parse(xhr.responseText));
          } catch (err) {
            finish(reject, err);
          }
        };

        xhr.onerror = function () {
          finish(reject, new Error('XMLHttpRequest network error'));
        };

        xhr.ontimeout = function () {
          finish(reject, createTimeoutError('XMLHttpRequest', timeoutMs));
        };

        xhr.onprogress = function (event) {
          if (Number(event?.loaded || 0) <= MAX_ALERTS_RESPONSE_CHARS) return;
          finish(reject, createResponseTooLargeError());
          try { xhr.abort(); } catch (_) {}
        };

        xhr.onabort = function () {
          finish(reject, createAbortError());
        };

        try {
          xhr.open('GET', ALERTS_ENDPOINT, true);
          xhr.withCredentials = true;
          xhr.timeout = timeoutMs;
          xhr.setRequestHeader('Accept', 'application/json');
          requestStartedAt = readClock();
          slaStarted = slaClockReader?.start();
          xhr.send();
        } catch (error) {
          finish(reject, error);
        }
      });
    }

    async function fetchAlertsDataWithRetry(options = {}) {
      const attempts = Number.isFinite(Number(options.attempts))
        ? Math.max(1, Math.round(Number(options.attempts)))
        : DEFAULT_RETRY_ATTEMPTS;
      const retryDelayMs = Number.isFinite(Number(options.retryDelayMs))
        ? Math.max(0, Math.round(Number(options.retryDelayMs)))
        : DEFAULT_RETRY_DELAY_MS;
      const timeoutMs = Number.isFinite(Number(options.timeoutMs))
        ? Math.max(1, Number(options.timeoutMs))
        : DEFAULT_REQUEST_TIMEOUT_MS;

      let lastError = null;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        throwIfAborted(options.signal);
        try {
          if (typeof fetch === 'function') {
            return await fetchAlertsDataViaFetch({ timeoutMs, signal: options.signal });
          }
          return await fetchAlertsDataViaXHR({ timeoutMs, signal: options.signal });
        } catch (requestError) {
          lastError = requestError;
          if (!isRetryableError(requestError)) throw requestError;
        }

        if (attempt < attempts && retryDelayMs > 0) {
          const exponentialDelay = retryDelayMs * (2 ** (attempt - 1));
          const jitter = Math.round(exponentialDelay * Math.random() * 0.25);
          await delay(exponentialDelay + jitter, options.signal);
        }
      }

      throw lastError || new Error('Failed to fetch alerts data');
    }

    return {
      getEntityNoteEvidence,
      getNoteActionIdentity,
      getNoteActionHistory,
      hasNoteFromActions,
      hasUserNoteFromActions,
      hasUserComment,
      rebuildAlertDataIndex,
      fetchAlertsDataViaFetch,
      fetchAlertsDataViaXHR,
      getReadTiming,
      isRetryableError,
      fetchAlertsDataWithRetry
    };
  }

  globalThis.BosunSilenceHiderAlertsData = {
    createAlertsData
  };
})();
