(() => {
  'use strict';

  const MAX_HASH_LENGTH = 512;
  const DEFAULT_TIMEOUT_MS = 10000;
  const DEFAULT_HASH_CHECK_INTERVAL_MS = 15000;
  const DEFAULT_FAILURE_RETRY_MS = 60000;
  const MAX_CONFIG_STABILITY_ATTEMPTS = 2;
  const parser = globalThis.BosunHelperRuleGraphParser.createRuleGraphParser({
    promqlApi: globalThis.BosunHelperPromQL || null
  });
  const {
    MAX_CONFIG_LENGTH,
    MAX_ALERT_BLOCK_LENGTH,
    MAX_ASSIGNMENTS,
    MAX_RESOLVE_DEPTH,
    extractAlertBlock,
    extractAlertBlocks,
    extractAssignments,
    resolveAlertGraph,
    resolveAlertGraphs,
    result,
    buildAlertResolutionIndex,
    normalizeAlertNames
  } = parser;

  async function readBoundedResponseText(response, maxBytes) {
    const reader = response?.body?.getReader?.();
    if (!reader) {
      const text = await response.text();
      if (typeof text !== 'string' || text.length > maxBytes) throw new Error('response_too_large');
      return text;
    }
    const decoder = new TextDecoder();
    const chunks = [];
    let receivedBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      receivedBytes += Number(value?.byteLength || 0);
      if (receivedBytes > maxBytes) {
        try { await reader.cancel(); } catch (_) {}
        throw new Error('response_too_large');
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    const text = chunks.join('');
    if (receivedBytes > maxBytes) throw new Error('response_too_large');
    return text;
  }

  function createRuleGraphResolver(options = {}) {
    const fetchImpl = options.fetchImpl || globalThis.fetch?.bind(globalThis);
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const timeoutMs = Number.isFinite(options.timeoutMs)
      ? Math.max(100, Number(options.timeoutMs))
      : DEFAULT_TIMEOUT_MS;
    const hashCheckIntervalMs = Number.isFinite(options.hashCheckIntervalMs)
      ? Math.max(0, Number(options.hashCheckIntervalMs))
      : DEFAULT_HASH_CHECK_INTERVAL_MS;
    const failureRetryMs = Number.isFinite(options.failureRetryMs)
      ? Math.max(0, Number(options.failureRetryMs))
      : DEFAULT_FAILURE_RETRY_MS;
    const hashUrl = options.hashUrl || '/api/config/running_hash';
    const configUrl = options.configUrl || '/api/config';
    const onInvalidate = typeof options.onInvalidate === 'function' ? options.onInvalidate : () => {};
    let generation = 0;
    let stopGeneration = 0;
    let currentHash = '';
    let rejectedHash = '';
    let loaded = false;
    let verified = false;
    let loading = false;
    let failureReason = 'not_loaded';
    let nextRetryAt = -Infinity;
    let lastHashCheckAt = -Infinity;
    let resolutions = new Map();
    let activeController = null;
    let inFlight = null;
    let destroyed = false;

    function notifyInvalidate(reason) {
      try { onInvalidate(reason); } catch (_) {}
    }

    function clearCache() {
      currentHash = '';
      rejectedHash = '';
      loaded = false;
      verified = false;
      loading = false;
      failureReason = 'not_loaded';
      nextRetryAt = -Infinity;
      lastHashCheckAt = -Infinity;
      resolutions = new Map();
    }

    function snapshot(available, reason = '') {
      const unavailableReason = reason || failureReason || (loading ? 'loading' : 'not_loaded');
      return {
        available,
        reason: available ? '' : unavailableReason,
        hash: available ? currentHash : '',
        count: available ? resolutions.size : 0
      };
    }

    async function fetchHash(controller) {
      const response = await fetchImpl(hashUrl, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        signal: controller.signal
      });
      if (!response?.ok) {
        const error = new Error('hash_unavailable');
        error.status = Number(response?.status || 0);
        throw error;
      }
      const length = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(length) && length > 4096) {
        throw new Error('hash_unavailable');
      }
      let data;
      try {
        data = JSON.parse(await readBoundedResponseText(response, 4096));
      } catch (_) {
        throw new Error('hash_unavailable');
      }
      const hash = typeof data?.Hash === 'string' ? data.Hash.trim() : '';
      if (!hash || hash.length > MAX_HASH_LENGTH || /[\u0000-\u001f]/.test(hash)) {
        throw new Error('hash_unavailable');
      }
      return hash;
    }

    async function fetchConfig(controller) {
      const response = await fetchImpl(`${configUrl}?hash=`, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'text/plain' },
        signal: controller.signal
      });
      if (!response?.ok) {
        const error = new Error('config_unavailable');
        error.status = Number(response?.status || 0);
        throw error;
      }
      const length = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(length) && length > MAX_CONFIG_LENGTH) {
        throw new Error('config_unavailable');
      }
      const text = await readBoundedResponseText(response, MAX_CONFIG_LENGTH);
      if (typeof text !== 'string' || !text || text.length > MAX_CONFIG_LENGTH) {
        throw new Error('config_unavailable');
      }
      return text;
    }

    async function runRefresh(refreshOptions, token, controller) {
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        let hash = await fetchHash(controller);
        if (token !== generation || destroyed) return snapshot(false, 'stale_result');
        lastHashCheckAt = now();

        if (
          hash === currentHash &&
          loaded &&
          verified &&
          refreshOptions.force !== true
        ) {
          loading = false;
          failureReason = '';
          nextRetryAt = -Infinity;
          return snapshot(true);
        }

        if (
          hash === rejectedHash &&
          !loaded &&
          refreshOptions.force !== true
        ) {
          loading = false;
          verified = false;
          failureReason = 'rule_index_unavailable';
          nextRetryAt = now() + failureRetryMs;
          return snapshot(false, failureReason);
        }

        if (hash !== currentHash) {
          loaded = false;
          verified = false;
          loading = true;
          failureReason = '';
          notifyInvalidate('hash_changed');
        }

        for (let attempt = 0; attempt < MAX_CONFIG_STABILITY_ATTEMPTS; attempt += 1) {
          const configHash = hash;
          const fetchedConfig = await fetchConfig(controller);
          if (token !== generation || destroyed) {
            return snapshot(false, 'stale_result');
          }

          const confirmedHash = await fetchHash(controller);
          if (token !== generation || destroyed) {
            return snapshot(false, 'stale_result');
          }
          lastHashCheckAt = now();
          if (confirmedHash !== configHash) {
            loaded = false;
            verified = false;
            loading = true;
            failureReason = '';
            if (confirmedHash !== currentHash) notifyInvalidate('hash_changed');
            hash = confirmedHash;
            if (attempt + 1 < MAX_CONFIG_STABILITY_ATTEMPTS) continue;
            throw new Error('config_unavailable');
          }

          const builtIndex = buildAlertResolutionIndex(fetchedConfig);
          if (!(builtIndex instanceof Map)) {
            rejectedHash = configHash;
            throw new Error('rule_index_unavailable');
          }
          if (token !== generation || destroyed) {
            return snapshot(false, 'stale_result');
          }
          currentHash = configHash;
          rejectedHash = '';
          resolutions = builtIndex;
          loaded = true;
          verified = true;
          loading = false;
          failureReason = '';
          nextRetryAt = -Infinity;
          return snapshot(true);
        }
        throw new Error('config_unavailable');
      } catch (error) {
        if (token !== generation || destroyed) return snapshot(false, 'stale_result');
        resolutions = new Map();
        loaded = false;
        verified = false;
        loading = false;
        const reason = error?.message === 'hash_unavailable'
          ? 'hash_unavailable'
          : (error?.message === 'rule_index_unavailable'
              ? 'rule_index_unavailable'
              : 'config_unavailable');
        failureReason = reason;
        nextRetryAt = now() + failureRetryMs;
        notifyInvalidate(reason);
        return snapshot(false, reason);
      } finally {
        clearTimeout(timer);
      }
    }

    function refresh(alertNames, refreshOptions = {}) {
      if (destroyed || typeof fetchImpl !== 'function') {
        failureReason = 'config_unavailable';
        return Promise.resolve(snapshot(false, failureReason));
      }
      const names = normalizeAlertNames(alertNames);
      if (!names.length) {
        return Promise.resolve(snapshot(loaded && verified));
      }
      if (refreshOptions.force !== true && failureReason && now() < nextRetryAt) {
        loading = false;
        verified = false;
        return Promise.resolve(snapshot(false, failureReason));
      }
      if (inFlight && refreshOptions.force !== true) {
        return inFlight;
      }
      if (inFlight && refreshOptions.force === true) {
        const queuedStopGeneration = stopGeneration;
        const pending = inFlight;
        return pending.then(() => {
          if (destroyed || queuedStopGeneration !== stopGeneration) {
            return snapshot(false, 'stale_result');
          }
          return refresh(names, { force: true });
        });
      }
      const hashCheckDue = !currentHash || now() - lastHashCheckAt >= hashCheckIntervalMs;
      if (
        refreshOptions.force !== true &&
        refreshOptions.verify !== true &&
        loaded &&
        verified &&
        !hashCheckDue
      ) return Promise.resolve(snapshot(true));

      loading = true;
      const keepVerifiedDuringScheduledCheck = refreshOptions.force !== true &&
        refreshOptions.verify !== true &&
        loaded &&
        verified;
      if (!keepVerifiedDuringScheduledCheck) verified = false;
      failureReason = '';
      if (refreshOptions.verify === true) notifyInvalidate('refresh_started');
      if (refreshOptions.force === true) {
        loaded = false;
        notifyInvalidate('refresh_started');
      }
      const token = ++generation;
      const controller = new AbortController();
      activeController = controller;
      const promise = runRefresh(refreshOptions, token, controller);
      inFlight = promise;
      promise.finally(() => {
        if (inFlight === promise) inFlight = null;
        if (activeController === controller) activeController = null;
      });
      return promise;
    }

    function stop() {
      generation += 1;
      stopGeneration += 1;
      activeController?.abort?.();
      activeController = null;
      inFlight = null;
      clearCache();
      failureReason = 'stopped';
    }

    function destroy() {
      stop();
      destroyed = true;
    }

    function getResolution(alertName) {
      const name = typeof alertName === 'string' ? alertName.trim() : '';
      return loaded && verified && name && resolutions.has(name) ? resolutions.get(name) : null;
    }

    return {
      refresh,
      getResolution,
      getSnapshot: () => snapshot(loaded && verified),
      stop,
      destroy
    };
  }

  globalThis.BosunHelperRuleGraph = {
    MAX_CONFIG_LENGTH,
    MAX_ALERT_BLOCK_LENGTH,
    MAX_ASSIGNMENTS,
    MAX_RESOLVE_DEPTH,
    extractAlertBlock,
    extractAlertBlocks,
    extractAssignments,
    resolveAlertGraph,
    resolveAlertGraphs,
    createRuleGraphResolver
  };
})();
