(() => {
  'use strict';

  const VERSION = 1;
  const MAX_TRACKED_ALERTS = 500;

  function createNewAlertTracker(options = {}) {
    const {
      storageKey = 'bosunNewAlertsAwaitingNoteV1',
      getStorage = () => globalThis.chrome?.storage?.local || null,
      getLastError = () => globalThis.chrome?.runtime?.lastError || null,
      storageChanges = globalThis.chrome?.storage?.onChanged,
      collectCurrentIdsAndSeverity = () => ({ currentIds: new Set(), idToSeverity: new Map() }),
      normalizeChildren = (value) => value == null ? [] : (Array.isArray(value) ? value : [value]),
      getChildStableKey = () => null,
      getGroupStableKey = () => null,
      hasNoteFromActions = () => false,
      getNoteSnapshot = null,
      getRestoredNoteSnapshot = null,
      getNoteReadStatus = () => null,
      onChange = () => {},
      reportDiagnostics = () => {}
    } = options;

    const tracked = new Map();
    let started = false;
    let readyPromise = null;
    let storageListener = null;
    let lastSerialized = '';
    let storageRevision = 0;
    let writeInFlight = false;
    let queuedSerialized = '';
    let lifecycleGeneration = 0;
    let reconcileRevision = 0;
    let snapshotStatus = 'loading';

    function normalizeSeverity(value) {
      const severity = String(value || '').toLowerCase();
      if (severity === 'warning' || severity === 'critical' || severity === 'normal') return severity;
      return 'unknown';
    }

    function serialize() {
      return JSON.stringify({
        version: VERSION,
        alerts: Array.from(tracked, ([id, value]) => ({
          id,
          severity: value.severity,
          detectedAt: value.detectedAt
        }))
      });
    }

    function notify() {
      const snapshot = getNoteSnapshot?.();
      if (snapshot?.isCurrent()) {
        let unknownNotes = snapshot.unknownCount;
        // Более позднее межвкладочное обнаружение не опровергается старым локальным снимком.
        for (const [identity, value] of tracked) {
          if (value.detectedAt >= snapshot.observedAt &&
            (!snapshot.has(identity) || snapshot.getById(identity)?.note === 'present')) unknownNotes++;
        }
        onChange({ counts: snapshot.counts, total: snapshot.total, unknownNotes,
          status: getNoteReadStatus() === 'error' ? 'error' : snapshot.complete && !unknownNotes ? 'observed' : 'incomplete' });
        return;
      }
      const cached = getRestoredNoteSnapshot?.();
      if (cached?.isCurrent()) {
        const counts = { ...cached.counts };
        let total = cached.total;
        // Непроверенный кеш не опровергает ожидания другой вкладки, даже при ранее сохранённом Note.
        for (const [identity, value] of tracked) {
          if (cached.getById(identity)?.lastKnownNote === 'absent') continue;
          const severity = normalizeSeverity(value.severity);
          counts[severity] = (counts[severity] || 0) + 1;
          total++;
        }
        onChange({ counts, total, unknownNotes: cached.unknownCount, status: getNoteReadStatus() === 'error' ? 'error' : 'unverified' });
        return;
      }
      const counts = { warning: 0, critical: 0, unknown: 0 };
      for (const value of tracked.values()) {
        const severity = normalizeSeverity(value.severity);
        counts[severity] = (counts[severity] || 0) + 1;
      }
      onChange({ counts, total: tracked.size, status: getNoteReadStatus() === 'error' ? 'error' : getNoteSnapshot && snapshotStatus === 'observed' ? 'unverified' : snapshotStatus });
    }

    function applyStoredValue(value) {
      const alerts = value?.version === VERSION && Array.isArray(value.alerts)
        ? value.alerts.slice(0, MAX_TRACKED_ALERTS)
        : [];
      tracked.clear();
      snapshotStatus = 'unverified';
      for (const item of alerts) {
        const id = typeof item?.id === 'string' ? item.id.trim() : '';
        if (!id || id.length > 500) continue;
        tracked.set(id, {
          severity: normalizeSeverity(item.severity),
          detectedAt: Number.isFinite(Number(item.detectedAt))
            ? Number(item.detectedAt)
            : Date.now()
        });
      }
      lastSerialized = serialize();
      notify();
    }

    function restore(expectedRevision, generation) {
      return new Promise((resolve) => {
        const storage = getStorage();
        if (!storage?.get) {
          applyStoredValue(null);
          resolve();
          return;
        }
        try {
          storage.get([storageKey], (items) => {
            if (!started || generation !== lifecycleGeneration) {
              resolve();
              return;
            }
            const error = getLastError();
            if (error) {
              reportDiagnostics('new-alert-tracker-restore-failed', error.message || 'unknown-error');
              if (storageRevision === expectedRevision) applyStoredValue(null);
            } else {
              if (storageRevision === expectedRevision) applyStoredValue(items?.[storageKey]);
            }
            resolve();
          });
        } catch (error) {
          if (!started || generation !== lifecycleGeneration) {
            resolve();
            return;
          }
          reportDiagnostics('new-alert-tracker-restore-failed', error?.message || 'unknown-error');
          if (storageRevision === expectedRevision) applyStoredValue(null);
          resolve();
        }
      });
    }

    function flushPersistQueue() {
      if (!started) return;
      if (writeInFlight || !queuedSerialized) return;
      const storage = getStorage();
      if (!storage?.set) {
        queuedSerialized = '';
        return;
      }
      const serialized = queuedSerialized;
      const generation = lifecycleGeneration;
      queuedSerialized = '';
      writeInFlight = true;
      try {
        storage.set({ [storageKey]: JSON.parse(serialized) }, () => {
          if (!started || generation !== lifecycleGeneration) return;
          const error = getLastError();
          writeInFlight = false;
          if (error) {
            reportDiagnostics('new-alert-tracker-save-failed', error.message || 'unknown-error');
            return;
          }
          lastSerialized = serialized;
          const current = serialize();
          if (current !== lastSerialized) queuedSerialized = current;
          flushPersistQueue();
        });
      } catch (error) {
        writeInFlight = false;
        reportDiagnostics('new-alert-tracker-save-failed', error?.message || 'unknown-error');
      }
    }

    function persist() {
      if (!started) return;
      const serialized = serialize();
      if (serialized === lastSerialized || serialized === queuedSerialized) return;
      queuedSerialized = serialized;
      flushPersistQueue();
    }

    function getEntityActions(entity) {
      const state = entity?.State || {};
      const actions = [
        ...(Array.isArray(state.Actions) ? state.Actions : []),
        ...(Array.isArray(state.actions) ? state.actions : []),
        ...(Array.isArray(entity?.Actions) ? entity.Actions : []),
        ...(Array.isArray(entity?.actions) ? entity.actions : [])
      ];
      const lastAction = state.LastAction ?? state.lastAction ?? entity?.LastAction ?? entity?.lastAction;
      if (lastAction != null) actions.push(lastAction);
      return actions;
    }

    function entityHasNote(entity) {
      return hasNoteFromActions(getEntityActions(entity));
    }

    function collectIdsWithNote(payload) {
      const result = new Set();
      const counts = new Map();
      const record = (key, entity) => {
        counts.set(key, (counts.get(key) || 0) + 1);
        if (entityHasNote(entity)) result.add(key);
      };
      const groups = payload?.Groups?.NeedAck;
      if (!Array.isArray(groups)) return result;

      for (const group of groups) {
        const children = normalizeChildren(group?.Children);
        if (!children.length) {
          const key = getGroupStableKey(group);
          if (key) record(key, group);
          continue;
        }

        let childKeyFound = false;
        for (const child of children) {
          const key = getChildStableKey(child, group);
          if (!key) continue;
          childKeyFound = true;
          record(key, child);
        }
        if (!childKeyFound) {
          const key = getGroupStableKey(group);
          if (key) record(key, group);
        }
      }
      // Note одного экземпляра не подтверждает обработку другого с тем же ID.
      for (const [key, count] of counts) if (count !== 1) result.delete(key);
      return result;
    }

    function hasReconcileStructure(payload) {
      const groups = payload?.Groups?.NeedAck;
      const entity = value => value && typeof value === 'object' && !Array.isArray(value);
      if (!Array.isArray(groups)) return false;
      return groups.every(group => entity(group) &&
        (group.Children == null || (typeof group.Children === 'object' &&
          normalizeChildren(group.Children).every(entity))));
    }

    async function add(newIds, idToSeverity) {
      const generation = lifecycleGeneration;
      await (readyPromise || Promise.resolve());
      if (!started || generation !== lifecycleGeneration) return;
      let changed = false;
      const shared = getNoteSnapshot?.();
      for (const rawId of Array.isArray(newIds) ? newIds : []) {
        const id = typeof rawId === 'string' ? rawId.trim() : '';
        if (!id || tracked.has(id) || tracked.size >= MAX_TRACKED_ALERTS) continue;
        if (shared && (!shared.has(id) || shared.getById(id)?.note === 'present')) continue;
        tracked.set(id, {
          severity: normalizeSeverity(shared?.getById(id)?.severity ?? idToSeverity?.get?.(id)),
          detectedAt: Date.now()
        });
        changed = true;
      }
      persist();
      if (changed) notify();
    }

    async function reconcile(payload, canReconcile = () => true) {
      const generation = lifecycleGeneration;
      const revision = ++reconcileRevision;
      await (readyPromise || Promise.resolve());
      if (!started || generation !== lifecycleGeneration || revision !== reconcileRevision) return;
      // Восстановление может завершиться после потери владения или смены снимка, разрешившего этот вызов.
      if (!canReconcile()) return;
      if (getNoteReadStatus() === 'error') { notify(); return; }
      const shared = getNoteSnapshot?.(payload);
      // Отсутствующий NeedAck может быть omitempty или неполным ответом: это не доказательство пустого списка.
      if ((getNoteSnapshot && !shared) || (!shared && !hasReconcileStructure(payload))) {
        reportDiagnostics('new-alert-tracker-incomplete-snapshot');
        if (snapshotStatus !== 'incomplete') {
          snapshotStatus = 'incomplete';
          notify();
        }
        return;
      }
      const legacy = shared ? null : collectCurrentIdsAndSeverity(payload);
      const notedIds = shared ? null : collectIdsWithNote(payload);
      const status = shared && !shared.complete ? 'incomplete' : 'observed';
      let changed = snapshotStatus !== status;
      snapshotStatus = status;

      for (const [id, value] of tracked) {
        const record = shared?.getById(id);
        const newerDetection = shared && value.detectedAt >= shared.observedAt;
        if (shared ? !newerDetection && (record?.note === 'present' || (!shared.has(id) && shared.complete))
          : !legacy.currentIds.has(id) || notedIds.has(id)) {
          tracked.delete(id);
          changed = true;
          continue;
        }
        if (shared && (!record || record.note === 'unknown')) continue;
        const severity = normalizeSeverity(shared ? record?.severity : legacy.idToSeverity.get(id));
        if (severity !== value.severity) {
          value.severity = severity;
          changed = true;
        }
      }
      persist();
      if (changed) notify();
    }

    function start() {
      if (started) return readyPromise;
      started = true;
      const generation = ++lifecycleGeneration;
      storageListener = (changes, areaName) => {
        if (!started || generation !== lifecycleGeneration) return;
        if (areaName !== 'local' || !changes?.[storageKey]) return;
        storageRevision += 1;
        const next = changes[storageKey].newValue;
        const nextSerialized = JSON.stringify(next || null);
        if (nextSerialized === lastSerialized) return;
        if (nextSerialized === serialize()) {
          lastSerialized = nextSerialized;
          return;
        }
        applyStoredValue(next);
      };
      storageChanges?.addListener?.(storageListener);
      readyPromise = restore(storageRevision, generation);
      return readyPromise;
    }

    function destroy() {
      lifecycleGeneration += 1;
      storageChanges?.removeListener?.(storageListener);
      storageListener = null;
      started = false;
      readyPromise = null;
      writeInFlight = false;
      queuedSerialized = '';
    }

    return { start, destroy, add, reconcile, refreshPresentation: () => { if (started) notify(); } };
  }

  globalThis.BosunHelperNewAlertTracker = { createNewAlertTracker };
})();
