(() => {
  'use strict';

  function createRefreshCoordinator(options) {
    const {
      fetchSnapshot,
      getSnapshotFetchedAt = () => Date.now(),
      getSnapshotRequestStartedAt = () => null,
      applySnapshot,
      getSnapshotExtensionData,
      onDeferredSnapshot,
      onLeaderExtensionUpdate,
      isVisible = () => document.visibilityState !== 'hidden',
      reportDiagnostics = () => {},
      visiblePollMs = 6000,
      hiddenPollMs = 30000,
      leaseMs = 12000,
      heartbeatMs = 3500,
      deferFollowerSnapshotsWhileHidden = true,
      shouldRun = () => true,
      storageKeyPrefix = 'bosunAlertsCoordinatorV1'
    } = options;

    const storage = globalThis.chrome?.storage?.local;
    const storageChanges = globalThis.chrome?.storage?.onChanged;
    const runtime = globalThis.chrome?.runtime;
    const origin = globalThis.location?.origin || globalThis.window?.location?.origin || 'unknown-origin';
    const leaseKey = `${storageKeyPrefix}:lease:${origin}`;
    const tokenKey = `${storageKeyPrefix}:token:${origin}`;
    const tabId = globalThis.crypto?.randomUUID?.() ||
      `${Date.now()}-${Math.random().toString(16).slice(2)}`;

    let started = false;
    let stopped = true;
    let channel = null;
    let term = '';
    let role = 'stopped';
    let sequence = 0;
    let lastAcceptedTerm = '';
    let lastAcceptedSequence = 0;
    let lastAcceptedSnapshotAt = null;
    let lastSnapshot = null;
    let lastReadError = null;
    let lastSnapshotGeneration = -1;
    let heartbeatTimer = null;
    let pollTimer = null;
    let refreshTimer = null;
    let fetchInFlight = false;
    let refreshQueued = false;
    let visibilityListener = null;
    let pageHideListener = null;
    let fallbackMode = false;
    let lifecycleGeneration = 0;
    let channelMessageQueue = Promise.resolve();
    let rejoinTimer = null;
    let rejoinAttempts = 0;
    let currentChannelToken = '';
    let storageChangeListener = null;
    let pageShowListener = null;
    let deferredFollowerSnapshot = null;
    let activeFetchController = null;
    let activeRefreshContext = null;

    function readTimingMetadata(snapshot) {
      const value = snapshot?.requestStartedAt;
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 &&
        typeof snapshot.fetchedAt === 'number' && Number.isFinite(snapshot.fetchedAt) && value <= snapshot.fetchedAt
        ? { requestStartedAt: value } : {};
    }

    function coordination(snapshot) {
      return Object.freeze({ term: snapshot.term, seq: snapshot.seq,
        leaderTabId: snapshot.leaderTabId, fetchedAt: snapshot.fetchedAt });
    }

    function snapshotMetadata(snapshot) {
      return getSnapshotExtensionData || onLeaderExtensionUpdate || onDeferredSnapshot
        ? { ...readTimingMetadata(snapshot), coordination: coordination(snapshot),
          ...(snapshot.extensionData !== undefined ? { extensionData: snapshot.extensionData } : {}) }
        : readTimingMetadata(snapshot);
    }

    function postSnapshot(snapshot) {
      let extensionData;
      try { extensionData = getSnapshotExtensionData?.(snapshot.payload, coordination(snapshot)); }
      catch (_) { reportDiagnostics('refresh-extension-snapshot-failed'); }
      return post(extensionData === undefined ? snapshot : { ...snapshot, extensionData });
    }

    function ownsCoordinatedGeneration(generation) {
      return !stopped && !fallbackMode && Boolean(channel && generation && lastSnapshot) &&
        role === 'leader' && generation.leaderTabId === tabId && generation.term === term &&
        generation.seq === sequence && lastSnapshotGeneration === lifecycleGeneration &&
        generation.fetchedAt === lastSnapshot.fetchedAt && lastSnapshot.seq === sequence;
    }

    async function publishLeaderUpdate(data, generation) {
      if (!onLeaderExtensionUpdate || !ownsCoordinatedGeneration(generation)) return false;
      const context = { generation: lifecycleGeneration, term };
      try {
        if (!(await stillOwnsLease(context)) || !ownsCoordinatedGeneration(generation)) return false;
        return post({ type: 'snapshot-extension', ...generation, extensionData: data });
      } catch (_) {
        return false;
      }
    }

    async function withLeaderRead(generation, incidentId, read) {
      if (!ownsCoordinatedGeneration(generation) || !/^[1-9]\d{0,18}$/.test(incidentId)) return { accepted: false };
      const context = { generation: lifecycleGeneration, term };
      const execute = async lock => {
        if (!lock || !ownsCoordinatedGeneration(generation) || !(await stillOwnsLease(context)) ||
          !ownsCoordinatedGeneration(generation)) return { accepted: false };
        return { accepted: true, value: await read() };
      };
      // Блокировка одного ID не переживает вкладку. Источник результата
      // всё равно повторно проверяется по lease и подтверждённому снимку.
      const locks = globalThis.navigator?.locks;
      return locks?.request
        ? locks.request(`${storageKeyPrefix}:detail:${incidentId}`, { ifAvailable: true }, execute)
        : execute(true);
    }
    function abortActiveFetch() {
      try { activeFetchController?.abort?.(); } catch (_) {}
      activeFetchController = null;
      activeRefreshContext = null;
      fetchInFlight = false;
      refreshQueued = false;
    }

    async function applyDeferredFollowerSnapshot() {
      const snapshot = deferredFollowerSnapshot;
      deferredFollowerSnapshot = null;
      if (!snapshot || !isVisible()) return false;
      const fetchedAt = Number(snapshot.fetchedAt);
      if (!Number.isFinite(fetchedAt) || Date.now() - fetchedAt > Math.max(hiddenPollMs * 2, 60000)) {
        return false;
      }
      const lease = await readLease();
      if (
        stopped ||
        role !== 'follower' ||
        !isVisible() ||
        !validLease(lease) ||
        lease.tabId !== snapshot.leaderTabId ||
        lease.term !== snapshot.term ||
        snapshot.term !== lastAcceptedTerm ||
        (snapshot.seq !== lastAcceptedSequence && !(lastReadError?.term === snapshot.term &&
          lastReadError.seq === lastAcceptedSequence && lastReadError.seq > snapshot.seq))
      ) return false;
      applySnapshot(snapshot.payload, {
        source: 'follower',
        reason: 'visibility-buffer',
        fetchedAt,
        ...snapshotMetadata(snapshot)
      });
      if (lastReadError) reportDiagnostics('refresh-coordinator-peer-fetch-failed', 'snapshot-unavailable');
      return true;
    }

    function getLastError() {
      return runtime?.lastError || null;
    }

    function storageGet(keys) {
      return new Promise((resolve, reject) => {
        if (!storage?.get) {
          reject(new Error('chrome.storage.local.get unavailable'));
          return;
        }
        storage.get(keys, (items) => {
          const error = getLastError();
          if (error) reject(new Error(error.message || String(error)));
          else resolve(items || {});
        });
      });
    }

    function storageSet(values) {
      return new Promise((resolve, reject) => {
        if (!storage?.set) {
          reject(new Error('chrome.storage.local.set unavailable'));
          return;
        }
        storage.set(values, () => {
          const error = getLastError();
          if (error) reject(new Error(error.message || String(error)));
          else resolve();
        });
      });
    }

    function storageRemove(keys) {
      return new Promise((resolve) => {
        if (!storage?.remove) {
          resolve();
          return;
        }
        storage.remove(keys, () => resolve());
      });
    }

    function validLease(lease, now = Date.now()) {
      return lease &&
        lease.version === 1 &&
        typeof lease.tabId === 'string' &&
        typeof lease.term === 'string' &&
        Number.isFinite(Number(lease.expiresAt)) &&
        Number(lease.expiresAt) > now;
    }

    async function readLease() {
      const items = await storageGet([leaseKey]);
      return items[leaseKey] || null;
    }

    function isCurrentOperation(context) {
      return !stopped && context.generation === lifecycleGeneration && context.term === term;
    }

    async function stillOwnsLease(context) {
      if (!context.term || !isCurrentOperation(context)) return false;
      const lease = await readLease();
      return isCurrentOperation(context) && validLease(lease) &&
        lease.tabId === tabId && lease.term === context.term;
    }

    function clearTimer(name) {
      const value = name === 'heartbeat' ? heartbeatTimer :
        name === 'poll' ? pollTimer : refreshTimer;
      if (value) clearTimeout(value);
      if (name === 'heartbeat') heartbeatTimer = null;
      else if (name === 'poll') pollTimer = null;
      else refreshTimer = null;
    }

    function clearRejoinTimer() {
      if (rejoinTimer) clearTimeout(rejoinTimer);
      rejoinTimer = null;
    }

    function post(message) {
      try {
        channel?.postMessage?.({ version: 1, ...message });
        return Boolean(channel);
      } catch (error) {
        reportDiagnostics('refresh-channel-send-failed', error?.message || 'unknown-error');
        return false;
      }
    }

    function schedulePoll(delayMs) {
      clearTimer('poll');
      if (stopped || role !== 'leader') return;
      pollTimer = setTimeout(() => {
        pollTimer = null;
        performRefresh('poll');
      }, Math.max(0, delayMs));
    }

    async function performRefresh(reason, expectedGeneration = lifecycleGeneration) {
      if (stopped || role !== 'leader' || expectedGeneration !== lifecycleGeneration) return;
      if (fetchInFlight) {
        refreshQueued = true;
        return;
      }
      const context = Object.freeze({ generation: expectedGeneration, term });
      fetchInFlight = true;
      activeRefreshContext = context;
      const refreshController = typeof AbortController === 'function'
        ? new AbortController()
        : null;
      activeFetchController = refreshController;
      try {
        if (!fallbackMode) {
          const ownsLease = await stillOwnsLease(context);
          if (!isCurrentOperation(context) || role !== 'leader') return;
          if (!ownsLease) {
            becomeFollower('lease-lost-before-fetch');
            return;
          }
        }
        if (!isCurrentOperation(context) || role !== 'leader') return;
        const payload = await fetchSnapshot({
          signal: refreshController?.signal,
          reason,
          generation: expectedGeneration
        });
        if (!isCurrentOperation(context) || role !== 'leader') return;
        if (!fallbackMode) {
          const ownsLease = await stillOwnsLease(context);
          if (!isCurrentOperation(context) || role !== 'leader') return;
          if (!ownsLease) {
            becomeFollower('lease-lost-after-fetch');
            return;
          }
        }
        sequence += 1;
        lastReadError = null;
        lastAcceptedSequence = sequence;
        lastSnapshot = {
          type: 'snapshot',
          leaderTabId: tabId,
          term,
          seq: sequence,
          fetchedAt: getSnapshotFetchedAt(payload),
          payload
        };
        const requestStartedAt = getSnapshotRequestStartedAt(payload);
        if (typeof lastSnapshot.fetchedAt === 'number' && Number.isFinite(lastSnapshot.fetchedAt) &&
          typeof requestStartedAt === 'number' && Number.isFinite(requestStartedAt) &&
          requestStartedAt >= 0 && requestStartedAt <= lastSnapshot.fetchedAt) lastSnapshot.requestStartedAt = requestStartedAt;
        lastSnapshotGeneration = expectedGeneration;
        applySnapshot(payload, { source: 'leader', reason, fetchedAt: lastSnapshot.fetchedAt, ...snapshotMetadata(lastSnapshot) });
        if (!fallbackMode && !postSnapshot(lastSnapshot)) {
          enterFallback(new Error('refresh snapshot channel unavailable'));
          return;
        }
      } catch (error) {
        if (!isCurrentOperation(context) || role !== 'leader') return;
        if (
          error?.name === 'AbortError' &&
          (refreshController?.signal?.aborted || stopped || expectedGeneration !== lifecycleGeneration || role !== 'leader')
        ) return;
        sequence += 1;
        lastAcceptedSequence = sequence;
        lastReadError = { type: 'snapshot-error', leaderTabId: tabId, term, seq: sequence, fetchedAt: Date.now() };
        if (!fallbackMode) post(lastReadError);
        reportDiagnostics('refresh-coordinator-fetch-failed', error?.message || 'unknown-error');
      } finally {
        if (!isCurrentOperation(context) || activeRefreshContext !== context) return;
        activeRefreshContext = null;
        if (activeFetchController === refreshController) activeFetchController = null;
        fetchInFlight = false;
        const queued = refreshQueued;
        refreshQueued = false;
        if (!stopped && role === 'leader') {
          schedulePoll(queued ? 50 : (isVisible() ? visiblePollMs : hiddenPollMs));
        }
      }
    }

    function scheduleHeartbeat() {
      clearTimer('heartbeat');
      if (stopped || fallbackMode) return;
      const expectedGeneration = lifecycleGeneration;
      const context = Object.freeze({ generation: expectedGeneration, term });
      heartbeatTimer = setTimeout(async () => {
        if (!isCurrentOperation(context)) return;
        heartbeatTimer = null;
        try {
          if (role === 'leader') {
            const ownsLease = await stillOwnsLease(context);
            if (!isCurrentOperation(context) || role !== 'leader') return;
            if (!ownsLease) {
              becomeFollower('lease-lost');
            } else {
              await storageSet({
                [leaseKey]: {
                  version: 1,
                  tabId,
                  term: context.term,
                  visible: Boolean(isVisible()),
                  expiresAt: Date.now() + leaseMs
                }
              });
              if (!isCurrentOperation(context)) return;
            }
          } else {
            const lease = await readLease();
            if (!isCurrentOperation(context)) return;
            if (!validLease(lease)) await tryBecomeLeader(expectedGeneration);
          }
        } catch (error) {
          if (!isCurrentOperation(context)) return;
          enterFallback(error);
          return;
        }
        if (isCurrentOperation(context)) scheduleHeartbeat();
      }, heartbeatMs);
    }

    function becomeFollower(reason) {
      if (stopped || fallbackMode) return;
      if (role === 'leader') abortActiveFetch();
      role = 'follower';
      term = '';
      clearTimer('poll');
      reportDiagnostics('refresh-role', `follower:${reason}`);
      scheduleHeartbeat();
      post({ type: 'snapshot-request', tabId });
    }

    async function tryBecomeLeader(expectedGeneration = lifecycleGeneration) {
      if (stopped || fallbackMode || expectedGeneration !== lifecycleGeneration) return false;
      const existing = await readLease();
      if (stopped || expectedGeneration !== lifecycleGeneration) return false;
      if (validLease(existing) && existing.tabId !== tabId) {
        becomeFollower('active-peer');
        return false;
      }

      const candidateTerm = globalThis.crypto?.randomUUID?.() ||
        `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const candidate = {
        version: 1,
        tabId,
        term: candidateTerm,
        visible: Boolean(isVisible()),
        expiresAt: Date.now() + leaseMs
      };
      await storageSet({ [leaseKey]: candidate });
      const confirmed = await readLease();
      if (stopped || expectedGeneration !== lifecycleGeneration) return false;
      if (confirmed?.tabId !== tabId || confirmed?.term !== candidateTerm) {
        becomeFollower('election-lost');
        return false;
      }

      abortActiveFetch();
      role = 'leader';
      deferredFollowerSnapshot = null;
      term = candidateTerm;
      sequence = 0;
      lastReadError = null;
      lastAcceptedTerm = candidateTerm;
      lastAcceptedSequence = 0;
      reportDiagnostics('refresh-role', 'leader');
      post({ type: 'leader', tabId, term, expiresAt: candidate.expiresAt });
      scheduleHeartbeat();
      performRefresh('leader-start', expectedGeneration);
      return true;
    }

    async function validateSnapshot(message, type = 'snapshot') {
      if (!message || message.type !== type || message.version !== 1) return false;
      if (type === 'snapshot-error' && (typeof message.fetchedAt !== 'number' || !Number.isSafeInteger(message.seq))) return false;
      if (typeof message.term !== 'string' || !message.term) return false;
      if (!Number.isInteger(message.seq) || message.seq <= 0) return false;
      const fetchedAt = Number(message.fetchedAt);
      if (!Number.isFinite(fetchedAt) || fetchedAt > Date.now() + 5000) return false;
      if (Object.prototype.hasOwnProperty.call(message, 'requestStartedAt') &&
        (type !== 'snapshot' || typeof message.fetchedAt !== 'number' ||
          typeof message.requestStartedAt !== 'number' || !Number.isFinite(message.requestStartedAt) ||
          message.requestStartedAt < 0 || message.requestStartedAt > fetchedAt)) return false;
      if (Date.now() - fetchedAt > Math.max(hiddenPollMs * 2, 60000)) return false;
      const lease = await readLease();
      return validLease(lease) &&
        lease.tabId === message.leaderTabId &&
        lease.term === message.term;
    }

    async function handleChannelMessage(event, expectedGeneration) {
      const message = event?.data;
      if (
        !message ||
        message.version !== 1 ||
        stopped ||
        expectedGeneration !== lifecycleGeneration
      ) return;
      try {
        if (message.type === 'snapshot' || message.type === 'snapshot-error') {
          if (role === 'leader' || !(await validateSnapshot(message, message.type))) return;
          if (stopped || expectedGeneration !== lifecycleGeneration || role === 'leader') return;
          if (
            message.term === lastAcceptedTerm &&
            message.seq <= lastAcceptedSequence
          ) return;
          lastAcceptedTerm = message.term;
          lastAcceptedSequence = message.seq;
          lastAcceptedSnapshotAt = message.type === 'snapshot' ? message.fetchedAt : null;
          if (message.type === 'snapshot-error') {
            lastReadError = message;
            reportDiagnostics('refresh-coordinator-peer-fetch-failed', 'snapshot-unavailable');
            return;
          }
          lastReadError = null;
          const metadata = { source: 'follower', fetchedAt: message.fetchedAt, ...snapshotMetadata(message) };
          if (deferFollowerSnapshotsWhileHidden && !isVisible()) {
            deferredFollowerSnapshot = message;
            onDeferredSnapshot?.(message.payload, metadata);
            return;
          }
          deferredFollowerSnapshot = null;
          applySnapshot(message.payload, metadata);
          return;
        }
        if (message.type === 'snapshot-extension' && onLeaderExtensionUpdate) {
          if (message.term !== lastAcceptedTerm || message.seq !== lastAcceptedSequence ||
            message.fetchedAt !== lastAcceptedSnapshotAt || lastReadError ||
            role === 'leader' || !(await validateSnapshot(message, message.type))) return;
          if (!stopped && expectedGeneration === lifecycleGeneration && role !== 'leader' &&
            message.term === lastAcceptedTerm && message.seq === lastAcceptedSequence &&
            message.fetchedAt === lastAcceptedSnapshotAt && !lastReadError) {
            onLeaderExtensionUpdate(message.extensionData, coordination(message));
          }
          return;
        }
        if (message.type === 'refresh-request' && role === 'leader') {
          requestRefresh(message.reason || 'peer');
          return;
        }
        if (message.type === 'snapshot-request' && role === 'leader' && (lastSnapshot || lastReadError)) {
          if (lastSnapshot && lastSnapshot.term === term && !postSnapshot(lastSnapshot)) { enterFallback(new Error('refresh snapshot channel unavailable')); return; }
          if (lastReadError) post(lastReadError);
          return;
        }
        if (message.type === 'hello') {
          if (role === 'leader' && !isVisible() && message.visible) {
            await releaseLease();
            if (stopped || expectedGeneration !== lifecycleGeneration || role !== 'leader') return;
            post({ type: 'leader-yielded', tabId });
            becomeFollower('visible-peer');
          } else if (role === 'follower' && isVisible() && message.visible === false) {
            // Лидер, только что перешедший в скрытое состояние, сообщает о себе. Отвечаем, чтобы
            // он сразу уступил лидерство вместо сохранения интервала в 30 секунд.
            post({ type: 'hello', tabId, visible: true });
          }
          return;
        }
        if (message.type === 'leader-yielded' && role === 'follower' && isVisible()) {
          await tryBecomeLeader(expectedGeneration);
        }
      } catch (error) {
        reportDiagnostics('refresh-channel-message-failed', error?.message || 'unknown-error');
      }
    }

    function onChannelMessage(event) {
      const expectedGeneration = lifecycleGeneration;
      channelMessageQueue = channelMessageQueue
        .catch(() => undefined)
        .then(() => handleChannelMessage(event, expectedGeneration));
    }

    async function getOrCreateChannelToken() {
      let items = await storageGet([tokenKey]);
      let token = typeof items[tokenKey] === 'string' ? items[tokenKey] : '';
      if (!token) {
        token = globalThis.crypto?.randomUUID?.() ||
          `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        await storageSet({ [tokenKey]: token });
        items = await storageGet([tokenKey]);
        token = typeof items[tokenKey] === 'string' ? items[tokenKey] : '';
      }
      if (!token) throw new Error('refresh coordination token unavailable');
      return token;
    }

    function scheduleRejoin() {
      if (stopped || !fallbackMode || rejoinTimer || rejoinAttempts >= 5) return;
      const delay = Math.min(60000, 5000 * (2 ** rejoinAttempts));
      rejoinTimer = setTimeout(() => {
        rejoinTimer = null;
        attemptRejoin();
      }, delay);
    }

    async function attemptRejoin() {
      if (stopped || !fallbackMode || rejoinAttempts >= 5) return;
      const expectedGeneration = lifecycleGeneration;
      rejoinAttempts += 1;
      try {
        if (typeof globalThis.BroadcastChannel !== 'function') {
          throw new Error('BroadcastChannel unavailable');
        }
        const token = await getOrCreateChannelToken();
        if (stopped || expectedGeneration !== lifecycleGeneration || !fallbackMode) return;
        const nextChannel = new globalThis.BroadcastChannel(`bosun-helper-alerts:${token}`);
        nextChannel.addEventListener('message', onChannelMessage);
        channel = nextChannel;
        currentChannelToken = token;
        fallbackMode = false;
        role = 'starting';
        term = '';
        clearTimer('poll');
        post({ type: 'hello', tabId, visible: Boolean(isVisible()) });
        await tryBecomeLeader(expectedGeneration);
        if (stopped || expectedGeneration !== lifecycleGeneration) return;
        rejoinAttempts = 0;
        reportDiagnostics('refresh-coordinator-rejoined', 'coordination-restored');
      } catch (error) {
        try { channel?.removeEventListener?.('message', onChannelMessage); } catch (_) {}
        try { channel?.close?.(); } catch (_) {}
        channel = null;
        fallbackMode = false;
        enterFallback(error);
      }
    }

    function enterFallback(error) {
      if (stopped) return;
      if (fallbackMode) {
        scheduleRejoin();
        return;
      }
      abortActiveFetch();
      fallbackMode = true;
      role = 'leader';
      deferredFollowerSnapshot = null;
      term = `fallback:${tabId}`;
      lastReadError = null;
      try { channel?.close?.(); } catch (_) {}
      channel = null;
      clearTimer('heartbeat');
      reportDiagnostics('refresh-coordinator-fallback', error?.message || 'coordination-unavailable');
      performRefresh('fallback-start');
      scheduleRejoin();
    }

    async function initialize(expectedGeneration) {
      try {
        if (typeof globalThis.BroadcastChannel !== 'function') {
          throw new Error('BroadcastChannel unavailable');
        }
        const token = await getOrCreateChannelToken();
        if (stopped || expectedGeneration !== lifecycleGeneration) return;
        currentChannelToken = token;
        channel = new globalThis.BroadcastChannel(`bosun-helper-alerts:${token}`);
        channel.addEventListener('message', onChannelMessage);
        post({ type: 'hello', tabId, visible: Boolean(isVisible()) });
        await tryBecomeLeader(expectedGeneration);
      } catch (error) {
        if (stopped || expectedGeneration !== lifecycleGeneration) return;
        enterFallback(error);
      }
    }

    function requestRefresh(reason = 'manual') {
      if (stopped) return;
      if (role === 'leader') {
        if (refreshTimer) return;
        refreshTimer = setTimeout(() => {
          refreshTimer = null;
          performRefresh(reason);
        }, 100);
      } else {
        post({ type: 'refresh-request', tabId, reason });
      }
    }

    async function releaseLease(ownedTerm = term) {
      if (fallbackMode || !ownedTerm) return;
      try {
        const lease = await readLease();
        if (lease?.tabId === tabId && lease?.term === ownedTerm) {
          await storageRemove([leaseKey]);
        }
      } catch (_) {}
    }

    function start() {
      if (started && !stopped) return;
      if (!shouldRun()) return;
      started = true;
      stopped = false;
      lifecycleGeneration += 1;
      const expectedGeneration = lifecycleGeneration;
      channelMessageQueue = Promise.resolve();
      lastAcceptedTerm = '';
      lastAcceptedSequence = 0;
      lastAcceptedSnapshotAt = null;
      rejoinAttempts = 0;
      clearRejoinTimer();
      fallbackMode = false;
      role = 'starting';
      deferredFollowerSnapshot = null;

      visibilityListener = async () => {
        post({ type: 'hello', tabId, visible: Boolean(isVisible()) });
        if (isVisible()) {
          try {
            await applyDeferredFollowerSnapshot();
          } catch (error) {
            reportDiagnostics('refresh-buffer-apply-failed', error?.message || 'unknown-error');
          } finally {
            requestRefresh('visibility');
          }
        }
      };
      pageShowListener ||= (event) => {
        if (event?.persisted && stopped && shouldRun()) start();
      };
      pageHideListener = (event) => {
        const resumeFromCache = event?.persisted === true;
        stop();
        if (resumeFromCache) {
          globalThis.addEventListener?.('pageshow', pageShowListener, { once: true });
        }
      };
      storageChangeListener = (changes, areaName) => {
        if (stopped || areaName !== 'local' || !changes?.[tokenKey]) return;
        const nextToken = typeof changes[tokenKey].newValue === 'string'
          ? changes[tokenKey].newValue
          : '';
        if (!currentChannelToken || nextToken === currentChannelToken) return;
        // Создание токена намеренно допускает гонки: если другая вкладка выполнила
        // последнюю запись, перезапускаемся с этим общим значением.
        setTimeout(() => {
          if (stopped) return;
          stop();
          start();
        }, 0);
      };
      document?.addEventListener?.('visibilitychange', visibilityListener, { passive: true });
      globalThis.addEventListener?.('pagehide', pageHideListener, { once: true });
      globalThis.addEventListener?.('pageshow', pageShowListener);
      storageChanges?.addListener?.(storageChangeListener);
      initialize(expectedGeneration);
    }

    function stop() {
      if (stopped) return;
      stopped = true;
      lastReadError = null;
      lifecycleGeneration += 1;
      abortActiveFetch();
      clearTimer('heartbeat');
      clearTimer('poll');
      clearTimer('refresh');
      clearRejoinTimer();
      document?.removeEventListener?.('visibilitychange', visibilityListener);
      globalThis.removeEventListener?.('pagehide', pageHideListener);
      globalThis.removeEventListener?.('pageshow', pageShowListener);
      storageChanges?.removeListener?.(storageChangeListener);
      try { channel?.removeEventListener?.('message', onChannelMessage); } catch (_) {}
      try { channel?.close?.(); } catch (_) {}
      channel = null;
      currentChannelToken = '';
      deferredFollowerSnapshot = null;
      void releaseLease(term);
      role = 'stopped';
      term = '';
      fetchInFlight = false;
      refreshQueued = false;
    }

    return {
      start,
      stop,
      requestRefresh,
      // Достоверен только последний полученный снимок текущего периода лидерства и жизненного цикла.
      ownsSnapshot: (payload) => !stopped && role === 'leader' &&
        lastSnapshotGeneration === lifecycleGeneration &&
        Boolean(lastSnapshot) && lastSnapshot.payload === payload && lastSnapshot.term === term &&
        lastSnapshot.seq === sequence,
      ownsCoordinatedSnapshot: payload => !fallbackMode && Boolean(lastSnapshot) &&
        lastSnapshot.payload === payload && ownsCoordinatedGeneration(coordination(lastSnapshot)),
      withLeaderRead,
      publishLeaderUpdate,
      getRole: () => role,
      getTabId: () => tabId
    };
  }

  globalThis.BosunHelperRefreshCoordinator = {
    createRefreshCoordinator
  };
})();
