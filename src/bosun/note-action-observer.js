(() => {
  'use strict';
  const RESPONSE = 'bosun-helper-note-action-result-v1';
  const detailOf = Object.getOwnPropertyDescriptor(CustomEvent.prototype, 'detail').get;
  let guarded = false, consumer = null, buffered = [], enabled = true, stopped = false;
  let inFlight = 0;
  if (document.readyState === 'loading') {
    const probe = new CustomEvent(RESPONSE, { detail: 'guard-probe' });
    let observed = false;
    const observe = event => { if (event === probe) observed = true; };
    window.addEventListener(RESPONSE, observe, true);
    try { window.dispatchEvent(probe); guarded = !observed; }
    finally { window.removeEventListener(RESPONSE, observe, true); }
  }
  function deliver(value) { try { consumer?.(value); } catch (_) { /* Сбой расширения не вмешивается в штатный обработчик Bosun. */ } }
  function warn(reason) {
    const safe = ['busy', 'storage', 'origin', 'schema', 'expired', 'sender', 'capacity', 'transport'].includes(reason) ? reason : 'response';
    try { console.warn('[Bosun Helper] Сохранение раннего события Note/Ack не подтверждено.', safe); } catch (_) {}
  }
  function relay(record) {
    if (!enabled || stopped || record.inflight || !buffered.includes(record)) return;
    if (inFlight >= 16) { warn('busy'); return; }
    record.inflight = true; inFlight++;
    try {
      const runtime = globalThis.chrome?.runtime;
      if (!runtime?.sendMessage) throw Error('transport');
      runtime.sendMessage({ protocol: 'bosun-note-actions-v1', operation: 'receipt', raw: record.raw }, response => {
        let transportFailed;
        try { transportFailed = Boolean(runtime.lastError); } catch (_) { transportFailed = true; }
        if (!record.inflight) return;
        record.inflight = false; inFlight--;
        if (!buffered.includes(record)) return;
        try {
          if (transportFailed) { warn('transport'); return; }
          if (response?.ok !== true) { warn(response?.reason); return; }
          if (Object.keys(response).some(key => !['ok', 'changed', 'accepted', 'pending', 'raw', 'live'].includes(key)) ||
            typeof response.changed !== 'boolean' || typeof response.live !== 'boolean' ||
            !Number.isSafeInteger(response.accepted) || response.accepted < 0 ||
            !Number.isSafeInteger(response.pending) || response.pending < 0 ||
            response.accepted + response.pending > record.count ||
            response.raw !== null && (typeof response.raw !== 'string' || response.raw.length > 512 * 1024)) { warn('response'); return; }
          buffered.splice(buffered.indexOf(record), 1);
        } catch (_) { warn('transport'); }
      });
    } catch (_) {
      if (record.inflight) { record.inflight = false; inFlight--; }
      if (buffered.includes(record)) warn('transport');
    }
  }
  window.addEventListener(RESPONSE, event => {
    if (!guarded || !enabled || stopped || event.target !== window) return;
    try {
      const raw = detailOf.call(event);
      if (typeof raw !== 'string' || raw.length > 512 * 1024) return;
      const value = JSON.parse(raw);
      if (!value || Object.keys(value).length !== 8 || Object.keys(value).some(key =>
        !['version', 'source', 'sequence', 'type', 'keys', 'ids', 'startedAt', 'completedAt'].includes(key))) return;
      if (value.version !== 2 || typeof value.source !== 'string' || !/^[a-f0-9]{32}$/.test(value.source) ||
        !Number.isSafeInteger(value.sequence) || value.sequence < 1 || !['note', 'ack'].includes(value.type) ||
        !Array.isArray(value.keys) || !value.keys.length || value.keys.length > 2000 ||
        !Array.isArray(value.ids) || value.ids.length !== value.keys.length ||
        value.ids.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(value.ids).size !== value.ids.length ||
        value.keys.some(key => typeof key !== 'string' || !key || key.length > 2048) ||
        new Set(value.keys).size !== value.keys.length || !Number.isFinite(value.startedAt) ||
        !Number.isFinite(value.completedAt) || value.startedAt < 0 || value.startedAt > value.completedAt) return;
      Object.freeze(value.keys); Object.freeze(value.ids); Object.freeze(value);
      if (consumer) deliver(value);
      else if (buffered.length < 16) {
        // document_end может ещё не наступить: identity и запись принадлежат существующему worker.
        const record = { raw, count: value.keys.length, inflight: false };
        buffered.push(record); relay(record);
      } else warn('capacity');
    } catch (_) { /* Некорректные сообщения не являются подтверждением записи. */ }
  }, true);
  window.addEventListener('pagehide', () => { enabled = false; buffered = []; }, true);
  window.addEventListener('pageshow', event => { if (event.persisted) enabled = true; }, true);
  function start(callback) {
    consumer = callback; stopped = false;
    // Повторяем только неудавшийся storage IPC; HTTP Note/Ack и локальные fences не создаём.
    for (const record of buffered.slice()) relay(record);
  }
  function stop() { consumer = null; stopped = true; buffered = []; }
  globalThis.BosunHelperNoteActionObserver = Object.freeze({ start, stop });
})();
