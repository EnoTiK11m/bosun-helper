(() => {
  'use strict';
  const KEY = 'bosunAlertNoteLedgerV1';
  const TTL = 10 * 60 * 1000;
  const MAX_RAW = 512 * 1024;
  const MAX_ORIGINS = 4;
  const PROTOCOL = 'bosun-note-ledger-v1';
  const ACTION_KEY = 'bosunNoteActionsV1';
  const ACTION_PROTOCOL = 'bosun-note-actions-v1';
  const CONTEXT_PROTOCOL = 'bosun-note-context-v1';
  const MAX_CONTEXT_WINDOWS = 8;
  const ACTION_STORAGE_LIMIT = MAX_RAW * 2 + 4096;

  function validNativeReceipt(value) {
    const fields = ['version', 'source', 'sequence', 'type', 'keys', 'ids', 'startedAt', 'completedAt'];
    return value && Object.keys(value).length === fields.length && Object.keys(value).every(key => fields.includes(key)) &&
      value.version === 2 && typeof value.source === 'string' && /^[a-f0-9]{32}$/.test(value.source) &&
      Number.isSafeInteger(value.sequence) && value.sequence >= 1 && ['note', 'ack'].includes(value.type) &&
      Array.isArray(value.keys) && value.keys.length > 0 && value.keys.length <= 2000 &&
      value.keys.every(key => typeof key === 'string' && key.length > 0 && key.length <= 2048) &&
      Array.isArray(value.ids) && value.ids.length === value.keys.length &&
      value.ids.every(id => Number.isSafeInteger(id) && id > 0) && new Set(value.ids).size === value.ids.length &&
      new Set(value.keys).size === value.keys.length && Number.isFinite(value.startedAt) &&
      Number.isFinite(value.completedAt) && value.startedAt >= 0 && value.completedAt >= value.startedAt;
  }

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

  function createCausalStore(options) {
    const { read, write, createState, now = () => Date.now(),
      afterClockTick = () => new Promise(resolve => setTimeout(resolve, 1)) } = options;
    let queue = Promise.resolve(), pending = 0, snapshot;
    const legacy = createActionStore({ ...options, read: async () => snapshot,
      write: async (key, value) => { await write(key, value); snapshot = value; } });
    const originValid = origin => typeof origin === 'string' && origin.length <= 500 && /^https:\/\/[^/?#@\s]+$/.test(origin);
    const order = (a, b) => a.requestStartedAt - b.requestStartedAt || a.observedAt - b.observedAt;
    const parse = raw => { if (typeof raw !== 'string' || raw.length > MAX_RAW) throw Error('schema'); return JSON.parse(raw); };
    function contextPacket(origin, raw, clock = now()) {
      const value = parse(raw);
      if (![1, 2, 3].includes(value?.version)) throw Error('unsupported-context-version');
      const validator = createState({ origin, now: () => clock });
      if (!validator.mergeContextLedger(raw)) throw Error('context-schema');
      return validator.exportContextLedger();
    }
    function receiptPacket(raw, clock, admittedAt) {
      const value = parse(raw);
      if (!validNativeReceipt(value) ||
        !Number.isFinite(admittedAt) || admittedAt < value.completedAt || admittedAt > clock) throw Error('receipt-schema');
      if (admittedAt - value.completedAt > 30000) throw Error('receipt-expired');
      return { version: 2, source: value.source, sequence: value.sequence, type: value.type, ids: value.ids, keys: value.keys,
        startedAt: value.startedAt, completedAt: value.completedAt };
    }
    function contextBefore(entry, beforeAt) {
      for (let i = (entry?.history.length || 0) - 1; i >= 0; i--) {
        if (beforeAt === undefined || parse(entry.history[i]).observedAt <= beforeAt) return entry.history[i];
      }
      return null;
    }
    function lose(entry, frame) {
      const a = entry.lost, newer = !a || frame.requestStartedAt > a[1] || frame.requestStartedAt === a[1] && frame.observedAt > a[2];
      entry.lost = [Math.min(a?.[0] ?? Infinity, frame.observedAt), newer ? frame.requestStartedAt : a[1],
        newer ? frame.observedAt : a[2], Math.max(a?.[3] ?? -Infinity, frame.observedAt)];
    }
    function replay(entry) { for (const raw of entry.history) entry.state.mergeContextLedger(raw); }
    function normalizeRaw(entry) {
      const cache = entry.state.exportLedger();
      if (!cache) { entry.raw = null; return; }
      if (!entry.raw || JSON.stringify(parse(entry.raw).actions) !== JSON.stringify(cache.actions)) entry.raw = JSON.stringify(cache);
    }
    function encode(entries) {
      return { version: snapshot?.version === 3 || entries.some(entry => entry.receipts.length) ? 3 : 2, entries: entries.map(entry => ({ origin: entry.origin, raw: entry.raw,
        ...(entry.history.length ? { history: entry.history } : {}), ...(entry.lost ? { lost: entry.lost } : {}),
        ...(entry.guarded.length ? { guarded: entry.guarded } : {}),
        ...(entry.receipts.length ? { receipts: entry.receipts.map(({ raw, admittedAt, remaining }) => ({ raw, admittedAt, remaining })) } : {}) })) };
    }
    function load(value, clock) {
      if (value && ![1, 2, 3].includes(value.version)) throw Error('unsupported-causal-version');
      if (value && (JSON.stringify(value).length > ACTION_STORAGE_LIMIT || !Array.isArray(value.entries) ||
        value.entries.length > MAX_ORIGINS || Object.keys(value).some(key => !['version', 'entries'].includes(key)))) throw Error('store-schema');
      const entries = [];
      if (!Number.isFinite(clock) || clock < 0) throw Error('clock');
      for (const item of value?.entries || []) {
        if (!originValid(item?.origin) || entries.some(entry => entry.origin === item.origin) ||
          Object.keys(item).some(key => !['origin', 'raw', 'history', 'lost', 'guarded', 'receipts'].includes(key)) ||
          item.receipts !== undefined && (value.version !== 3 || !Array.isArray(item.receipts) || item.receipts.length > 16) ||
          item.history !== undefined && (!Array.isArray(item.history) || item.history.length > MAX_CONTEXT_WINDOWS)) throw Error('entry-schema');
        const entry = { origin: item.origin, raw: item.raw ?? null, history: [], lost: item.lost || null, guarded: (item.guarded || []).map(row => Array.isArray(row) ? row.slice() : row),
          receipts: [], aware: Boolean(item.history || item.lost || item.guarded || item.receipts),
          state: createState({ origin: item.origin, now: () => clock }) };
        const operations = new Set();
        for (const saved of item.receipts || []) {
          if (!saved || Object.keys(saved).length !== 3 || Object.keys(saved).some(key => !['raw', 'admittedAt', 'remaining'].includes(key))) throw Error('receipt-store-schema');
          // Legacy unresolved receipts have no selected ID. Keep the existing action ledger and discard these receipts.
          if (typeof saved.raw === 'string' && saved.raw.length <= MAX_RAW && parse(saved.raw)?.version === 1) continue;
          const packet = receiptPacket(saved.raw, clock, saved.admittedAt), name = packet.source + ':' + packet.sequence;
          if (operations.has(name) || !Array.isArray(saved.remaining) || !saved.remaining.length || saved.remaining.length > packet.keys.length ||
            saved.remaining.some((index, i) => !Number.isSafeInteger(index) || index < 0 || index >= packet.keys.length || i > 0 && index <= saved.remaining[i - 1])) throw Error('receipt-store-schema');
          operations.add(name);
          if (clock - packet.completedAt <= TTL) entry.receipts.push({ raw: JSON.stringify(packet), admittedAt: saved.admittedAt,
            remaining: saved.remaining.slice(), packet });
        }
        if (!Array.isArray(entry.guarded) || entry.guarded.length > 2000 || entry.guarded.some(row =>
          !Array.isArray(row) || row.length !== 5 || typeof row[0] !== 'string' || !/^[1-9]\d{0,15}$/.test(row[0]) ||
          typeof row[1] !== 'string' || !/^[A-Za-z0-9:_-]{1,80}$/.test(row[1]) || !Number.isSafeInteger(row[2]) || row[2] < 1 ||
          !Number.isFinite(row[3]) || row[3] < 0 || !Number.isFinite(row[4]) || row[4] < row[3] || row[4] > clock)) throw Error('guard-schema');
        if (entry.lost && (!Array.isArray(entry.lost) || entry.lost.length !== 4 ||
          entry.lost.some(time => !Number.isFinite(time) || time < 0) || entry.lost[0] > entry.lost[2] ||
          entry.lost[1] > entry.lost[2] || entry.lost[2] > entry.lost[3] || clock < entry.lost[3])) throw Error('loss-schema');
        if (entry.lost && clock - entry.lost[3] > TTL * 3) entry.lost = null;
        if (entry.raw !== null) {
          const action = parse(entry.raw);
          if (action?.version !== 2) throw Error('unsupported-action-version');
          const original = createState({ origin: entry.origin, now: () => action.savedAt });
          if (!original.mergeLedger(entry.raw, { live: true }) || clock < action.savedAt) throw Error('action-schema');
          entry.state.mergeLedger(entry.raw, { live: true });
        }
        for (const raw of item.history || []) {
          const frame = parse(raw), valid = contextPacket(entry.origin, raw, frame.observedAt);
          if (clock < valid.observedAt) throw Error('clock');
          if (clock - valid.observedAt > TTL) { if (clock - valid.observedAt <= TTL * 3) lose(entry, valid); }
          else entry.history.push(JSON.stringify(valid));
        }
        entry.history.sort((a, b) => order(parse(a), parse(b)));
        replay(entry); enforceGuards(entry); normalizeRaw(entry);
        if (entry.raw || entry.history.length || entry.lost || entry.receipts.length) entries.push(entry);
      }
      if (entries.reduce((count, entry) => count + entry.receipts.length, 0) > 16) throw Error('receipt-store-capacity');
      return entries;
    }
    function trim(entries, protectedOrigin) {
      for (const entry of entries) while (entry.history.length > MAX_CONTEXT_WINDOWS) lose(entry, parse(entry.history.shift()));
      while (entries.length > MAX_ORIGINS) {
        const index = entries.findIndex(entry => entry.origin !== protectedOrigin && !entry.history.length && !entry.lost && !entry.receipts.length);
        if (index < 0) return false;
        entries.splice(index, 1);
      }
      while (JSON.stringify(encode(entries)).length > ACTION_STORAGE_LIMIT) {
        const oldest = entries.filter(entry => entry.history.length).sort((a, b) => order(parse(a.history[0]), parse(b.history[0])))[0];
        if (oldest) { lose(oldest, parse(oldest.history.shift())); continue; }
        const candidate = entries.find(entry => entry.origin !== protectedOrigin && entry.raw);
        if (!candidate) return false;
        for (const guard of candidate.guarded) {
          const row = parse(candidate.raw).actions.find(row => row[0] === guard[0] && row[4] === guard[1] && row[5] === guard[2]);
          if (!row) continue;
          lose(candidate, { requestStartedAt: guard[3], observedAt: guard[4] });
          candidate.lost[3] = Math.max(candidate.lost[3], row[7]);
        }
        candidate.guarded = [];
        candidate.raw = null;
        if (!candidate.lost && !candidate.receipts.length) entries.splice(entries.indexOf(candidate), 1);
      }
      return true;
    }
    function maskLost(entry, before) {
      if (!entry.aware) return;
      const cache = entry.state.exportLedger();
      for (const row of cache?.actions || []) {
        const prior = before.get(row[0] + '\0' + row[1]);
        if (prior && prior[4] === row[4] && prior[5] === row[5]) continue;
        const start = row[15] ?? -1, end = row[16] ?? -1;
        const lost = entry.lost && entry.lost[0] <= row[6] && (start < entry.lost[1] || start === entry.lost[1] && end <= entry.lost[2]);
        if (!lost && proofFresh(row)) continue;
        if (!entry.guarded.some(guard => guard[0] === row[0] && guard[1] === row[4] && guard[2] === row[5])) {
          entry.guarded.push([row[0], row[4], row[5], lost ? entry.lost[1] : Math.max(0, start), lost ? entry.lost[2] : Math.max(0, end)]);
        }
      }
      enforceGuards(entry);
    }
    function proofFresh(row) {
      return row[15] !== null && row[16] !== null && row[16] - row[15] <= TTL && row[7] - row[16] <= TTL;
    }
    function enforceGuards(entry) {
      const cache = entry.state.exportLedger(); let masked = false;
      entry.guarded = entry.guarded.filter(guard => {
        let needed = false;
        for (const row of cache?.actions || []) {
          if (guard[0] !== row[0] || guard[1] !== row[4] || guard[2] !== row[5]) continue;
          const start = row[15] ?? -1, end = row[16] ?? -1;
          if (proofFresh(row) && (start > guard[3] || start === guard[3] && end > guard[4])) continue;
          // Guard остаётся привязанным к операции, а не растёт при каждом последующем eviction.
          needed = true; row[11] = null; row[10] = false;
          if (row[8] !== 'pending') row[8] = row[3] === 'note' && row[14]?.known && row[14].active === 0 && row[12] > row[17] ? 'absent' : 'unverified';
          row[9] = row[8] === 'absent' ? 'absent' : 'unknown'; masked = true;
        }
        return needed;
      });
      if (masked) entry.state.mergeLedger(JSON.stringify(cache), { live: true });
    }
    function mergeActions(entry, raw, clock) {
      const candidate = createState({ origin: entry.origin, now: () => clock });
      if (!candidate.mergeLedger(raw, { live: true })) return 'schema';
      const before = new Map((entry.state.exportLedger()?.actions || []).map(row => [row[0] + '\0' + row[1], row]));
      const identities = new Set(before.keys());
      for (const row of candidate.exportLedger().actions) {
        const prior = before.get(row[0] + '\0' + row[1]); identities.add(row[0] + '\0' + row[1]);
        if (prior && prior[4] === row[4] && prior[5] === row[5] && [2, 3, 6, 7].some(index => prior[index] !== row[index])) return 'schema';
      }
      if (identities.size > 2000) return 'capacity';
      entry.state.mergeLedger(raw, { live: true }); replay(entry); maskLost(entry, before);
      if (entry.state.exportLedger()?.actions.length !== identities.size) return 'capacity';
      return null;
    }
    function resolveReceipts(entry, clock, counts) {
      if (!entry.receipts.length) return null;
      const waiting = [];
      let actions = entry.state.exportLedger()?.actions || [];
      let history;
      for (const saved of entry.receipts) {
        const packet = saved.packet, requested = new Map(packet.keys.map((key, index) => [key, String(packet.ids[index])]));
        const matching = actions.filter(row => row[4] === packet.source && row[5] === packet.sequence && requested.get(row[1]) === row[0]);
        if (matching.some(row => row[3] !== packet.type || row[6] !== packet.startedAt || row[7] !== packet.completedAt)) return 'schema';
        const handled = new Set(matching.map(row => row[1]));
        saved.remaining = saved.remaining.filter(index => !handled.has(packet.keys[index]));
        if (!saved.remaining.length) continue;
        if (!history) history = entry.history.map(raw => ({ raw, frame: parse(raw) }));
        let selected;
        for (let i = history.length - 1; i >= 0; i--) {
          if (history[i].frame.observedAt <= packet.startedAt) { selected = history[i]; break; }
        }
        const raw = selected?.raw, frame = selected?.frame;
        // Потерянное более новое pre-окно могло содержать другую identity: старое не подставляем.
        const lost = frame && entry.lost && entry.lost[0] <= packet.startedAt &&
          order(frame, { requestStartedAt: entry.lost[1], observedAt: entry.lost[2] }) <= 0;
        if (!frame || lost) { waiting.push(saved); continue; }
        if (!selected.identities) selected.identities = new Map(frame.contexts.map(row => [row[1], row[0]]));
        const indices = saved.remaining.filter(index => selected.identities.get(packet.keys[index]) === requested.get(packet.keys[index]));
        if (!indices.length) { waiting.push(saved); continue; }
        // Admission уже доказан при получении события; поздний context не продлевает его время/TTL.
        const shadow = createState({ origin: entry.origin, now: () => saved.admittedAt });
        if (!shadow.mergeContextLedger(raw)) return 'schema';
        const accepted = shadow.accept({ ...packet, keys: indices.map(index => packet.keys[index]), ids: indices.map(index => packet.ids[index]) });
        const native = shadow.exportLedger();
        if (accepted !== indices.length || native?.actions.length !== accepted) return 'capacity';
        const error = mergeActions(entry, JSON.stringify(native), clock);
        if (error) return error;
        actions = entry.state.exportLedger()?.actions || [];
        const resolved = new Set(indices);
        saved.remaining = saved.remaining.filter(index => !resolved.has(index));
        const name = packet.source + ':' + packet.sequence;
        counts?.set(name, (counts.get(name) || 0) + accepted);
        if (saved.remaining.length) waiting.push(saved);
      }
      entry.receipts = waiting;
      return null;
    }
    function request(origin, raw, kind = 'actions', beforeAt, resolvedRaw) {
      if (!originValid(origin)) return Promise.resolve({ ok: false, reason: 'origin' });
      const stateRead = kind === 'context-state';
      if (stateRead) {
        if (raw !== undefined || beforeAt !== undefined || resolvedRaw !== undefined) return Promise.resolve({ ok: false, reason: 'schema' });
        kind = 'context';
      }
      if (!['actions', 'context', 'receipt'].includes(kind) || kind === 'receipt' && raw === undefined ||
        raw !== undefined && (typeof raw !== 'string' || raw.length > MAX_RAW)) return Promise.resolve({ ok: false, reason: 'schema' });
      if (beforeAt !== undefined && (kind !== 'context' || raw !== undefined || !Number.isFinite(beforeAt) || beforeAt < 0)) return Promise.resolve({ ok: false, reason: 'schema' });
      if (resolvedRaw !== undefined && (!(kind === 'receipt' || kind === 'context' && raw !== undefined && beforeAt === undefined) ||
        typeof resolvedRaw !== 'string' || resolvedRaw.length > MAX_RAW)) return Promise.resolve({ ok: false, reason: 'schema' });
      if (pending >= 16) return Promise.resolve({ ok: false, reason: 'busy' });
      let receiptAdmission;
      if (kind === 'receipt') {
        try {
          receiptAdmission = now();
          if (!Number.isFinite(receiptAdmission) || receiptAdmission < 0) return Promise.resolve({ ok: false, reason: 'storage' });
        } catch (_) { return Promise.resolve({ ok: false, reason: 'storage' }); }
      }
      pending++;
      const task = queue.then(async () => {
        snapshot = await read(ACTION_KEY);
        if (kind === 'actions' && (!snapshot || snapshot.version === 1 && Array.isArray(snapshot.entries) &&
          Object.keys(snapshot).every(key => ['version', 'entries'].includes(key)) &&
          snapshot.entries.every(entry => entry && Object.keys(entry).every(key => ['origin', 'raw'].includes(key))))) {
          return legacy.request(origin, raw);
        }
        let clock = now(), receiptValue;
        if (kind === 'receipt') {
          let savedAt;
          try {
            receiptValue = parse(raw);
            if (!validNativeReceipt(receiptValue)) return { ok: false, reason: 'schema' };
            savedAt = resolvedRaw === undefined ? null : parse(resolvedRaw)?.savedAt;
          } catch (_) { return { ok: false, reason: 'schema' }; }
          const requiredTime = Math.max(receiptValue.completedAt, Number.isFinite(savedAt) ? savedAt : 0);
          // Дожидаемся одного смежного отсчёта только перед проверкой метки из renderer.
          // Если время не достигнуто, штатная проверка отклонит пакет.
          if (receiptValue.completedAt <= receiptAdmission + 1 && requiredTime === clock + 1) {
            await afterClockTick();
            clock = now();
          }
        }
        // Один срез времени для проверки и replay, чтобы proof не исчез на границе TTL.
        if (beforeAt !== undefined && beforeAt > clock) return { ok: false, reason: 'schema' };
        const entries = load(snapshot, clock); let entry = entries.find(item => item.origin === origin);
        let nativeReceipt;
        const receiptCounts = kind === 'receipt' ? new Map() : null;
        if (raw !== undefined) {
          if (!entry) { entry = { origin, raw: null, history: [], lost: null, guarded: [], receipts: [], aware: kind !== 'actions', state: createState({ origin, now: () => clock }) }; entries.push(entry); }
          if (kind === 'receipt') {
            try {
              const value = receiptValue, prior = entry.receipts.find(item => item.packet.source === value.source && item.packet.sequence === value.sequence);
              // Соседние миллисекундные отсчёты renderer и worker могут отличаться.
              // Приём выравниваем только после того, как часы транзакции достигли completedAt.
              const aligned = value.completedAt === receiptAdmission + 1 && value.completedAt <= clock;
              const admittedAt = prior?.admittedAt ?? (aligned ? value.completedAt : receiptAdmission);
              nativeReceipt = receiptPacket(raw, clock, admittedAt);
              const canonical = JSON.stringify(nativeReceipt);
              if (prior && canonical !== prior.raw) return { ok: false, reason: 'schema' };
              // Локально разрешённые fences сохраняются первыми: их исходные identity/observedAt неизменяемы.
              if (resolvedRaw !== undefined) {
                const resolved = parse(resolvedRaw);
                const expected = new Map(nativeReceipt.keys.map((key, index) => [key, String(nativeReceipt.ids[index])]));
                if (!Array.isArray(resolved?.actions) || resolved.actions.some(row =>
                  Array.isArray(row) && row[4] === nativeReceipt.source && row[5] === nativeReceipt.sequence &&
                  (expected.get(row[1]) !== row[0] || row[3] !== nativeReceipt.type ||
                    row[6] !== nativeReceipt.startedAt || row[7] !== nativeReceipt.completedAt))) return { ok: false, reason: 'schema' };
                const error = mergeActions(entry, resolvedRaw, clock);
                if (error) return { ok: false, reason: error };
              }
              if (!prior) entry.receipts.push({ raw: canonical, packet: nativeReceipt, admittedAt,
                remaining: nativeReceipt.keys.map((_key, index) => index) });
            } catch (error) { return { ok: false, reason: error.message === 'receipt-expired' ? 'expired' : 'schema' }; }
            raw = undefined;
          } else if (kind === 'context') {
            entry.aware = true;
            let frame;
            try { frame = contextPacket(origin, raw, clock); } catch (_) { return { ok: false, reason: 'schema' }; }
            entry.state.mergeContextLedger(raw);
            const index = entry.history.findIndex(item => order(parse(item), frame) === 0);
            // Новое окно уже нормализовано валидатором; объединение нужно только для частей одного окна.
            let normalized = frame;
            if (index >= 0) {
              const merged = createState({ origin, now: () => clock });
              merged.mergeContextLedger(entry.history[index]);
              merged.mergeContextLedger(raw); normalized = merged.exportContextLedger();
            }
            const normalizedRaw = JSON.stringify(normalized);
            entry.state.mergeContextLedger(normalizedRaw);
            if (index >= 0) entry.history.splice(index, 1);
            entry.history.push(normalizedRaw); entry.history.sort((a, b) => order(parse(a), parse(b)));
            if (resolvedRaw !== undefined) {
              const error = mergeActions(entry, resolvedRaw, clock);
              if (error) return { ok: false, reason: error };
            }
          } else {
            const error = mergeActions(entry, raw, clock);
            if (error) return { ok: false, reason: error };
          }
        }
        for (const item of entries) {
          const error = resolveReceipts(item, clock, receiptCounts);
          if (error) return { ok: false, reason: error };
          enforceGuards(item); normalizeRaw(item);
        }
        if (entries.reduce((count, item) => count + item.receipts.length, 0) > 16) return { ok: false, reason: 'capacity' };
        if (!trim(entries, origin)) return { ok: false, reason: 'capacity' };
        const next = encode(entries), changed = JSON.stringify(next) !== JSON.stringify(snapshot);
        // Пустое context-чтение не мигрирует legacy storage без необходимости.
        if (![2, 3].includes(snapshot?.version) && raw === undefined && !entries.some(item => item.receipts.length) &&
          !snapshot?.entries?.some(item => ['history', 'lost', 'guarded'].some(key => Object.hasOwn(item, key)))) next.version = snapshot?.version || 1;
        if (JSON.stringify(next) !== JSON.stringify(snapshot || { version: 1, entries: [] })) await write(ACTION_KEY, next);
        if (nativeReceipt) {
          const targets = new Map(nativeReceipt.keys.map((key, index) => [key, String(nativeReceipt.ids[index])]));
          const cache = entry.state.exportLedger();
          const actions = (cache?.actions || []).filter(row => targets.get(row[1]) === row[0] &&
            row[4] === nativeReceipt.source && row[5] === nativeReceipt.sequence);
          // Freshness ответа проверяется после записи; сбой часов не отменяет уже сохранённое событие.
          let emittedAt;
          try { emittedAt = now(); } catch (_) {}
          return { ok: true, changed, accepted: receiptCounts.get(nativeReceipt.source + ':' + nativeReceipt.sequence) || 0,
            pending: entry.receipts.find(item => item.packet.source === nativeReceipt.source && item.packet.sequence === nativeReceipt.sequence)?.remaining.length || 0,
            raw: actions.length ? JSON.stringify({ ...cache, actions }) : null,
            live: Number.isFinite(emittedAt) && emittedAt >= nativeReceipt.completedAt && emittedAt - nativeReceipt.completedAt <= 30000 };
        }
        if (raw === undefined) {
          if (kind === 'actions') return { ok: true, raw: entry?.raw || null };
          // Для cold native receipt подходит только окно, завершившееся до начала POST.
          const context = contextBefore(entry, beforeAt);
          return { ok: true, raw: context, actions: entry?.raw || null,
            ...(stateRead ? { unavailable: Boolean(!context && entry?.lost), observedAt: clock,
              pending: (entry?.receipts || []).map(saved => ({ ...saved.packet,
                keys: saved.remaining.map(index => saved.packet.keys[index]), ids: saved.remaining.map(index => saved.packet.ids[index]) })) } : null) };
        }
        return { ok: true, changed };
      }).catch(() => ({ ok: false, reason: 'storage' }));
      queue = task.then(() => { snapshot = undefined; pending--; });
      return task;
    }
    return Object.freeze({ request });
  }
  function createActionClient({ getRuntime, getChanges, getOrigin, createState, canRun, restore, restoreContext,
    contextFailed = () => {}, now = () => Date.now(), reportDiagnostics = () => {} }) {
    let started = false, generation = 0, startedAt = 0, queued = null, writing = false, writes = 0;
    let reading = false, readAgain = false, event = null, listener = null;
    let contextActive = null, contextReads = 0, contextSerial = 0, contextAgain = false;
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
        if (typeof restoreContext === 'function') {
          const entry = value => [1, 2, 3].includes(value?.version) && Array.isArray(value.entries) && value.entries.length <= MAX_ORIGINS
            ? value.entries.find(row => row?.origin === getOrigin()) : null;
          const after = entry(changes[ACTION_KEY].newValue), before = entry(changes[ACTION_KEY].oldValue);
          const same = (a, b, cap) => a === b || Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
            a.length <= cap && a.every((value, index) => value === b[index]);
          if (after?.raw !== before?.raw || !same(after?.history, before?.history, MAX_CONTEXT_WINDOWS) ||
            !same(after?.lost, before?.lost, 4) || JSON.stringify(after?.receipts) !== JSON.stringify(before?.receipts)) {
            if (contextActive) contextActive.invalidated = true;
            void refreshContext();
          }
        }
        const origin = getOrigin(), pick = value => [1, 2, 3].includes(value?.version) && Array.isArray(value.entries) && value.entries.length <= MAX_ORIGINS
          ? value.entries.find(entry => entry?.origin === origin)?.raw : null;
        const raw = pick(changes[ACTION_KEY].newValue), beforeRaw = pick(changes[ACTION_KEY].oldValue);
        if (typeof raw !== 'string' || raw.length > MAX_RAW || beforeRaw?.length > MAX_RAW) return;
        if (raw === beforeRaw) return;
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
      } catch (_) {
        if (typeof restoreContext === 'function') {
          if (contextActive) { contextActive.invalidated = true; contextAgain = true; }
          contextFailure(expected, 'event');
        } else fail('event');
      }
    }
    async function readLatest() {
      if (reading) { readAgain = true; return; }
      reading = true;
      const expected = generation, response = await send({ operation: 'read' });
      reading = false;
      if (response?.ok) deliver(response.raw, false, expected);
      if (started && readAgain) { readAgain = false; void readLatest(); }
    }
    function contextFailure(expected, reason) {
      if (!started || generation !== expected || !allowed()) return;
      fail(reason);
      try { contextFailed(); } catch (_) { fail('restore'); }
    }
    function refreshContext() {
      if (!started || typeof restoreContext !== 'function' || !allowed()) return Promise.resolve(false);
      if (contextActive) { contextAgain = true; return contextActive.promise; }
      const expected = generation;
      if (contextReads >= 16) { contextFailure(expected, 'busy'); return Promise.resolve(false); }
      let beganAt;
      try { beganAt = now(); } catch (_) { contextFailure(expected, 'clock'); return Promise.resolve(false); }
      if (!Number.isFinite(beganAt) || beganAt < 0) { contextFailure(expected, 'clock'); return Promise.resolve(false); }
      if (!Number.isFinite(startedAt)) startedAt = beganAt;
      const id = ++contextSerial; contextReads++;
      const promise = (async () => {
        const response = await send({ protocol: CONTEXT_PROTOCOL, operation: 'read-state' });
        if (!started || generation !== expected || !allowed()) return false;
        if (contextActive?.id === id && contextActive.invalidated) return false;
        try {
          const current = now();
          if (response?.ok !== true || Object.keys(response).some(key => !['ok', 'raw', 'actions', 'unavailable', 'observedAt', 'pending'].includes(key)) ||
            !Number.isFinite(beganAt) || !Number.isFinite(current) || !Number.isFinite(response.observedAt) ||
            response.observedAt < beganAt || response.observedAt > current || current - response.observedAt > TTL ||
            typeof response.unavailable !== 'boolean' || response.unavailable && response.raw !== null ||
            ![response.raw, response.actions].every(value => value === null || typeof value === 'string' && value.length <= MAX_RAW)) throw Error('response');
          if (!Array.isArray(response.pending) || response.pending.length > 16) throw Error('response');
          const operations = new Set(); let size = 2;
          const pending = response.pending.map(packet => {
            if (!validNativeReceipt(packet) || packet.completedAt > response.observedAt ||
              response.observedAt - packet.completedAt > TTL || operations.has(packet.source + ':' + packet.sequence) ||
              packet.keys.reduce((sum, key) => sum + key.length, 0) > ACTION_STORAGE_LIMIT) throw Error('response');
            operations.add(packet.source + ':' + packet.sequence);
            const length = JSON.stringify(packet).length; size += length + 1;
            if (size > ACTION_STORAGE_LIMIT) throw Error('response');
            // Неразрешённый key не получает State.Id или положительное подтверждение действия.
            return Object.freeze({ ...packet, keys: Object.freeze(packet.keys.slice()), ids: Object.freeze(packet.ids.slice()) });
          });
          const validator = createState({ origin: getOrigin(), now });
          if (response.raw !== null && !validator.mergeContextLedger(response.raw) ||
            response.actions !== null && !validator.mergeLedger(response.actions)) throw Error('response');
          if (!started || generation !== expected || !allowed()) return false;
          try { restoreContext(response.raw, { actions: response.actions, unavailable: response.unavailable,
            pending: Object.freeze(pending) }); }
          catch (_) { contextFailure(expected, 'restore'); return false; }
          return true;
        } catch (_) { contextFailure(expected, 'response'); return false; }
      })().finally(() => {
        contextReads--;
        if (contextActive?.id === id) {
          contextActive = null;
          if (contextAgain) { contextAgain = false; if (started) void refreshContext(); }
        }
      });
      contextActive = { id, promise, invalidated: false }; return promise;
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
    async function publishContext(raw, resolved) {
      if (!started || !allowed() || typeof raw !== 'string') return false;
      if (raw.length > MAX_RAW || resolved !== undefined && (typeof resolved !== 'string' || resolved.length > MAX_RAW)) { fail('capacity'); return false; }
      if (writes >= 16) { fail('busy'); return false; }
      writes++;
      try {
        // Каждое окно отправляется отдельно: coalescing мог бы потерять необходимый pre-action proof.
        const response = await send({ protocol: CONTEXT_PROTOCOL, operation: 'write', raw, ...(resolved !== undefined ? { resolved } : {}) });
        if (response?.ok !== true) { if (response?.ok) fail('response'); return false; }
        if (typeof response.changed !== 'boolean') { fail('response'); return false; }
        return true;
      } finally { writes--; if (started && queued) void flush(); }
    }
    async function receiveReceipt(raw, resolved) {
      if (!started || !allowed() || typeof raw !== 'string') return false;
      if (raw.length > MAX_RAW || resolved !== undefined && (typeof resolved !== 'string' || resolved.length > MAX_RAW)) { fail('capacity'); return false; }
      let packet;
      try {
        packet = JSON.parse(raw);
        if (!validNativeReceipt(packet)) throw Error('schema');
      } catch (_) { fail('schema'); return false; }
      if (writes >= 16) { fail('busy'); return false; }
      const expected = generation; writes++;
      try {
        const response = await send({ operation: 'receipt', raw, ...(resolved !== undefined ? { resolved } : {}) });
        if (response?.ok !== true) { if (response?.ok) fail('response'); return false; }
        if (!started || expected !== generation || !allowed()) return false;
        const fields = ['ok', 'changed', 'accepted', 'pending', 'raw', 'live'];
        if (Object.keys(response).some(key => !fields.includes(key)) || typeof response.changed !== 'boolean' || typeof response.live !== 'boolean' ||
          !Number.isSafeInteger(response.accepted) || response.accepted < 0 || response.accepted > packet.keys.length ||
          !Number.isSafeInteger(response.pending) || response.pending < 0 || response.pending > packet.keys.length ||
          response.raw !== null && (typeof response.raw !== 'string' || response.raw.length > MAX_RAW)) throw Error('response');
        if (response.raw !== null) {
          const value = JSON.parse(response.raw), seen = new Set(), origin = getOrigin();
          const requested = new Map(packet.keys.map((key, index) => [key, String(packet.ids[index])]));
          if (value?.version !== 2 || value.origin !== origin || !Array.isArray(value.actions) || value.actions.length > packet.keys.length ||
            value.actions.some(row => {
              if (!Array.isArray(row) || row.length !== 18 || requested.get(row[1]) !== row[0] || seen.has(row[1]) || row[3] !== packet.type ||
                row[4] !== packet.source || row[5] !== packet.sequence || row[6] !== packet.startedAt || row[7] !== packet.completedAt) return true;
              seen.add(row[1]); return false;
            }) || !createState({ origin, now }).mergeLedger(response.raw)) throw Error('response');
          const current = now(), live = response.live && Number.isFinite(current) && current >= packet.completedAt && current - packet.completedAt <= 30000;
          deliver(response.raw, live, expected);
        }
        return true;
      } catch (_) { fail('response'); return false; }
      finally { writes--; if (started && queued) void flush(); }
    }
    function start() {
      if (started || !allowed()) return;
      started = true; generation++;
      if (typeof restoreContext === 'function') {
        try { startedAt = now(); } catch (_) { startedAt = NaN; }
      } else startedAt = now();
      const expected = generation;
      try {
        event = getChanges(); listener = (changes, area) => changed(changes, area, expected);
        if (event?.addListener) event.addListener(listener); else { event = null; listener = null; fail('subscription'); }
      } catch (_) { event = null; listener = null; fail('subscription'); }
      return typeof restoreContext === 'function' ? refreshContext() : readLatest();
    }
    function stop() {
      started = false; generation++; queued = null; readAgain = false;
      contextActive = null; contextAgain = false;
      try { if (listener) event?.removeListener?.(listener); } catch (_) { fail('cleanup'); }
      event = null; listener = null;
    }
    return Object.freeze({ start, stop, publish, publishContext, receiveReceipt, refreshContext });
  }
  globalThis.BosunHelperNoteLedger = Object.freeze({ createStore, createClient, createActionStore, createCausalStore, createActionClient,
    KEY, PROTOCOL, MAX_RAW, ACTION_KEY, ACTION_PROTOCOL, ACTION_STORAGE_LIMIT, CONTEXT_PROTOCOL, MAX_CONTEXT_WINDOWS });
})();
