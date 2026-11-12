(() => {
  'use strict';
  const KEY = 'bosunAlertNoteLedgerV1';
  const TTL = 10 * 60 * 1000;
  const MAX_RAW = 512 * 1024;
  const MAX_ORIGINS = 4;
  const PROTOCOL = 'bosun-note-ledger-v1';
  const ACTION_KEY = 'bosunNoteActionsV1';
  const ACTION_PROTOCOL = 'bosun-note-actions-v1';
  const ACTION_STORAGE_LIMIT = MAX_RAW * 2 + 4096;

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
  function createActionStore({ read, write, createState, now = () => Date.now() }) {
    let queue = Promise.resolve(), pending = 0;
    function decode(origin, raw, persisted = false) {
      if (typeof raw !== 'string' || raw.length > MAX_RAW) return null;
      let value;
      try { value = JSON.parse(raw); } catch (_) { return null; }
      if (persisted && value?.version !== 2) throw Error('unsupported-action-version');
      const state = createState({ origin, now });
      return state.mergeLedger(raw, { live: true }) ? state : null;
    }
    async function load() {
      const value = await read(ACTION_KEY), entries = [];
      if (value && value.version !== 1) throw Error('unsupported-action-store-version');
      if (value && JSON.stringify(value).length > ACTION_STORAGE_LIMIT) throw Error('action-store-capacity');
      if (!value || !Array.isArray(value.entries) || value.entries.length > MAX_ORIGINS ||
        Object.keys(value).some(key => !['version', 'entries'].includes(key))) return { entries, dirty: Boolean(value) };
      let dirty = false;
      for (const entry of value.entries) {
        if (typeof entry?.origin !== 'string' || entry.origin.length > 500 ||
          Object.keys(entry).some(key => !['origin', 'raw'].includes(key)) || entries.some(item => item.origin === entry.origin)) continue;
        const state = decode(entry.origin, entry.raw, true), cache = state?.exportLedger();
        if (cache) {
          entries.push({ origin: entry.origin, raw: JSON.stringify(cache) });
          if (cache.actions.length !== JSON.parse(entry.raw).actions.length) dirty = true;
        }
      }
      return { entries, dirty: dirty || entries.length !== value.entries.length };
    }
    function request(origin, raw) {
      if (typeof origin !== 'string' || origin.length > 500 || !/^https:\/\/[^/?#@\s]+$/.test(origin)) return Promise.resolve({ ok: false, reason: 'origin' });
      if (raw !== undefined && (typeof raw !== 'string' || raw.length > MAX_RAW)) return Promise.resolve({ ok: false, reason: 'schema' });
      if (pending >= 16) return Promise.resolve({ ok: false, reason: 'busy' });
      pending++;
      const task = queue.then(async () => {
        const { entries, dirty } = await load(), current = entries.find(entry => entry.origin === origin);
        if (raw === undefined) {
          if (dirty) await write(ACTION_KEY, { version: 1, entries });
          return { ok: true, raw: current?.raw || null };
        }
        const candidate = decode(origin, raw);
        if (!candidate) return { ok: false, reason: 'schema' };
        const state = current ? decode(origin, current.raw) : createState({ origin, now });
        if (!state) return { ok: false, reason: 'expired' };
        const before = state.exportLedger()?.actions || [], incoming = candidate.exportLedger().actions;
        const previous = new Map(before.map(row => [row[0] + '\0' + row[1], row]));
        const identities = new Set(before.map(row => row[0] + '\0' + row[1]));
        for (const row of incoming) {
          identities.add(row[0] + '\0' + row[1]);
          const prior = previous.get(row[0] + '\0' + row[1]);
          if (prior && prior[4] === row[4] && prior[5] === row[5] && [2, 3, 6, 7].some(index => prior[index] !== row[index])) return { ok: false, reason: 'schema' };
        }
        if (identities.size > 2000) return { ok: false, reason: 'capacity' };
        state.mergeLedger(raw, { live: true });
        const cache = state.exportLedger();
        if (!cache || cache.actions.length !== identities.size) return { ok: false, reason: 'capacity' };
        if (current && JSON.stringify(before) === JSON.stringify(cache.actions)) return { ok: true, changed: false };
        const next = entries.filter(entry => entry.origin !== origin);
        next.push({ origin, raw: JSON.stringify(cache) });
        const latest = entry => Math.max(...JSON.parse(entry.raw).actions.map(row => Math.max(row[7], row[13])));
        next.sort((a, b) => latest(b) - latest(a) || (a.origin < b.origin ? -1 : 1));
        const bounded = next.slice(0, MAX_ORIGINS);
        while (bounded.length > 1 && JSON.stringify({ version: 1, entries: bounded }).length > ACTION_STORAGE_LIMIT) bounded.pop();
        if (!bounded.some(entry => entry.origin === origin) || JSON.stringify({ version: 1, entries: bounded }).length > ACTION_STORAGE_LIMIT) {
          return { ok: false, reason: 'capacity' };
        }
        await write(ACTION_KEY, { version: 1, entries: bounded });
        return { ok: true, changed: true };
      }).catch(() => ({ ok: false, reason: 'storage' }));
      queue = task.then(() => { pending--; });
      return task;
    }
    return Object.freeze({ request });
  }

  function createActionClient({ getRuntime, getChanges, getOrigin, createState, canRun, restore, now = () => Date.now(), reportDiagnostics = () => {} }) {
    let started = false, generation = 0, startedAt = 0, queued = null, writing = false, writes = 0;
    let reading = false, readAgain = false, event = null, listener = null;
    const fail = reason => { try { reportDiagnostics('note-action-ledger-failed', reason); } catch (_) {} };
    const allowed = () => { try { return canRun() === true; } catch (_) { fail('guard'); return false; } };
    const send = message => new Promise(resolve => {
      try {
        const runtime = getRuntime();
        if (!runtime?.sendMessage) { fail('transport'); resolve(null); return; }
        runtime.sendMessage({ protocol: ACTION_PROTOCOL, ...message }, response => {
          try {
            const error = runtime.lastError;
            if (error || !response?.ok) fail(error ? 'transport' : ['busy', 'storage', 'origin', 'schema', 'expired', 'sender', 'capacity'].includes(response?.reason) ? response.reason : 'response');
            resolve(error ? null : response);
          } catch (_) { fail('transport'); resolve(null); }
        });
      } catch (_) { fail('transport'); resolve(null); }
    });
    const deliver = (raw, live, expected) => {
      if (!started || generation !== expected || !allowed() || typeof raw !== 'string' || raw.length > MAX_RAW) return;
      try { restore(raw, { live }); } catch (_) { fail('restore'); }
    };
    function changed(changes, area, expected) {
      if (area !== 'local' || !started || expected !== generation || !allowed() || !changes?.[ACTION_KEY]) return;
      try {
        const origin = getOrigin(), pick = value => value?.version === 1 && Array.isArray(value.entries) && value.entries.length <= MAX_ORIGINS
          ? value.entries.find(entry => entry?.origin === origin)?.raw : null;
        const raw = pick(changes[ACTION_KEY].newValue), beforeRaw = pick(changes[ACTION_KEY].oldValue);
        if (typeof raw !== 'string' || raw.length > MAX_RAW || beforeRaw?.length > MAX_RAW) return;
        const value = JSON.parse(raw);
        let before = [];
        try {
          const old = beforeRaw ? JSON.parse(beforeRaw) : null;
          if (old?.version === 2 && Array.isArray(old.actions) && old.actions.length <= 2000) before = old.actions.filter(row =>
            Array.isArray(row) && row.length === 18 && typeof row[0] === 'string' && typeof row[1] === 'string');
        } catch (_) { fail('event'); }
        if (value.version !== 2 || !Array.isArray(value.actions) || value.actions.length > 2000) return;
        if (!createState({ origin, now }).mergeLedger(raw)) { fail('event'); return; }
        const previous = new Map(before.map(row => [row[0] + '\0' + row[1], JSON.stringify(row)]));
        const cold = [], live = [], current = now();
        for (const row of value.actions) {
          if (!Array.isArray(row) || row.length !== 18) return;
          if (previous.get(row[0] + '\0' + row[1]) === JSON.stringify(row)) continue;
          // Новая запись ключа или savedAt не превращает давний pending в новое native событие.
          const fresh = row[8] === 'pending' ? row[7] >= startedAt && row[7] <= current && current - row[7] <= 30000
            : row[13] >= startedAt && row[13] <= current;
          (fresh ? live : cold).push(row);
        }
        if (cold.length) deliver(JSON.stringify({ ...value, actions: cold }), false, expected);
        if (live.length) deliver(JSON.stringify({ ...value, actions: live }), true, expected);
      } catch (_) { fail('event'); }
    }
    async function readLatest() {
      if (reading) { readAgain = true; return; }
      reading = true;
      const expected = generation, response = await send({ operation: 'read' });
      reading = false;
      if (response?.ok) deliver(response.raw, false, expected);
      if (started && readAgain) { readAgain = false; void readLatest(); }
    }
    async function flush() {
      if (!started || writing || writes >= 16 || !queued || !allowed()) return;
      const raw = queued; queued = null; writing = true; writes++;
      await send({ operation: 'write', raw }); writing = false; writes--;
      if (started && queued) void flush();
    }
    function publish(raw, { urgent = false } = {}) {
      if (!started || !allowed() || typeof raw !== 'string') return;
      if (raw.length > MAX_RAW) { fail('capacity'); return; }
      if (urgent) {
        if (writes >= 16) { fail('busy'); return; }
        writes++;
        // Native запись отправляется до pagehide; закрытие ответа не отменяет запись worker.
        void send({ operation: 'write', raw }).then(() => { writes--; if (started && queued) void flush(); });
      } else { queued = raw; void flush(); }
    }
    function start() {
      if (started || !allowed()) return;
      started = true; generation++; startedAt = now();
      const expected = generation;
      try {
        event = getChanges(); listener = (changes, area) => changed(changes, area, expected);
        if (event?.addListener) event.addListener(listener); else { event = null; listener = null; fail('subscription'); }
      } catch (_) { event = null; listener = null; fail('subscription'); }
      return readLatest();
    }
    function stop() {
      started = false; generation++; queued = null; readAgain = false;
      try { if (listener) event?.removeListener?.(listener); } catch (_) { fail('cleanup'); }
      event = null; listener = null;
    }
    return Object.freeze({ start, stop, publish });
  }
  globalThis.BosunHelperNoteLedger = Object.freeze({ createStore, createClient, createActionStore, createActionClient,
    KEY, PROTOCOL, MAX_RAW, ACTION_KEY, ACTION_PROTOCOL, ACTION_STORAGE_LIMIT });
})();
