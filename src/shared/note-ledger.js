(() => {
  'use strict';
  const KEY = 'bosunAlertNoteLedgerV1';
  const TTL = 10 * 60 * 1000;
  const MAX_RAW = 512 * 1024;
  const MAX_ORIGINS = 4;
  const PROTOCOL = 'bosun-note-ledger-v1';

  function createStore({ read, write, validate, now = () => Date.now() }) {
    let queue = Promise.resolve(), pending = 0;
    function run(operation) {
      if (pending >= 16) return Promise.resolve({ ok: false, reason: 'busy' });
      pending++;
      const task = queue.then(operation).catch(() => ({ ok: false, reason: 'storage' }));
      queue = task.then(() => { pending--; });
      return task;
    }
    function decode(raw) {
      if (typeof raw !== 'string' || raw.length > MAX_RAW) return null;
      try {
        const value = JSON.parse(raw), observedAt = value?.noteState?.observedAt;
        const age = now() - observedAt;
        if (!Number.isFinite(observedAt) || !Number.isFinite(age) || age < 0 || age > TTL || !validate(value)) return null;
        return { raw, observedAt };
      } catch (_) { return null; }
    }
    async function load() {
      const value = await read(KEY), entries = [];
      if (value && value.version !== 1) throw Error('unsupported-ledger-version');
      if (value?.version !== 1 || !Array.isArray(value.entries) || value.entries.length > MAX_ORIGINS) return entries;
      for (const entry of value.entries) {
        if (typeof entry?.origin !== 'string' || entry.origin.length > 500 || entries.some(v => v.origin === entry.origin)) continue;
        const decoded = decode(entry.raw);
        if (decoded) entries.push({ origin: entry.origin, ...decoded });
      }
      if (entries.length !== value.entries.length) await write(KEY, { version: 1, entries });
      return entries;
    }
    function request(origin, raw) {
      if (typeof origin !== 'string' || origin.length > 500) return Promise.resolve({ ok: false, reason: 'origin' });
      const candidate = raw === undefined ? null : decode(raw);
      if (raw !== undefined && !candidate) return Promise.resolve({ ok: false, reason: 'schema' });
      return run(async () => {
        const entries = await load(), current = entries.find(entry => entry.origin === origin);
        if (raw === undefined) return { ok: true, raw: current?.raw || null };
        // Очередь проверяет сохранённую серверную метку после завершения предшествующих записей.
        if (!decode(raw)) return { ok: false, reason: 'expired' };
        if (current && current.observedAt >= candidate.observedAt) return { ok: true, changed: false };
        if (current && JSON.parse(raw).noteState.truncated) return { ok: false, reason: 'incomplete' };
        const next = entries.filter(entry => entry.origin !== origin);
        next.push({ origin, ...candidate });
        next.sort((a, b) => b.observedAt - a.observedAt);
        const bounded = next.slice(0, MAX_ORIGINS);
        if (!bounded.some(entry => entry.origin === origin)) return { ok: false, reason: 'capacity' };
        await write(KEY, { version: 1, entries: bounded });
        return { ok: true, changed: true };
      });
    }
    return Object.freeze({ request });
  }

  function createClient({ getRuntime, canRun, canPublish, restore, reportDiagnostics = () => {} }) {
    let started = false, generation = 0, queued = null, inFlight = false, reading = false, readAgain = false;
    const allowed = guard => {
      try { return guard() === true; }
      catch (_) { reportDiagnostics('note-ledger-operation-failed', 'guard'); return false; }
    };
    const send = message => new Promise(resolve => {
      try {
        const runtime = getRuntime();
        if (!runtime?.sendMessage) { resolve(null); return; }
        runtime.sendMessage({ protocol: PROTOCOL, ...message }, response => {
          const error = runtime.lastError;
          if (error || !response?.ok) {
            const reason = error ? 'transport' : ['busy', 'storage', 'origin', 'schema', 'expired', 'sender', 'capacity', 'incomplete'].includes(response?.reason) ? response.reason : 'response';
            reportDiagnostics('note-ledger-operation-failed', `${message.operation}:${reason}`);
          }
          resolve(error ? null : response);
        });
      } catch (_) { reportDiagnostics('note-ledger-operation-failed', message.operation); resolve(null); }
    });
    async function flush() {
      if (!started || inFlight || !queued) return;
      if (!allowed(canPublish)) { queued = null; return; }
      const raw = queued;
      queued = null; inFlight = true;
      await send({ operation: 'write', raw });
      inFlight = false;
      if (started && queued) void flush();
    }
    async function readLatest() {
      if (reading) { readAgain = true; return; }
      reading = true;
      const expected = generation;
      const response = await send({ operation: 'read' });
      reading = false;
      if (started && generation === expected && allowed(canRun) && typeof response?.raw === 'string' && response.raw.length <= MAX_RAW) {
        try { restore(response.raw); } catch (_) { reportDiagnostics('note-ledger-restore-failed'); }
      }
      if (started && readAgain) { readAgain = false; void readLatest(); }
    }
    function start() {
      if (started || !allowed(canRun)) return;
      started = true; generation++;
      return readLatest();
    }
    function publish(raw) {
      if (!started || !allowed(canPublish) || typeof raw !== 'string') return;
      if (raw.length > MAX_RAW) { reportDiagnostics('note-ledger-operation-failed', 'write:capacity'); return; }
      queued = raw;
      void flush();
    }
    function stop() { started = false; generation++; queued = null; readAgain = false; }
    return Object.freeze({ start, stop, publish });
  }
  globalThis.BosunHelperNoteLedger = Object.freeze({ createStore, createClient, KEY, PROTOCOL, MAX_RAW });
})();
