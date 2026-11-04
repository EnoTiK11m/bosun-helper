(() => {
  'use strict';
  const RESPONSE = 'bosun-helper-note-action-result-v1';
  const detailOf = Object.getOwnPropertyDescriptor(CustomEvent.prototype, 'detail').get;
  let guarded = false, consumer = null, buffered = [], enabled = true;
  if (document.readyState === 'loading') {
    const probe = new CustomEvent(RESPONSE, { detail: 'guard-probe' });
    let observed = false;
    const observe = event => { if (event === probe) observed = true; };
    window.addEventListener(RESPONSE, observe, true);
    try { window.dispatchEvent(probe); guarded = !observed; }
    finally { window.removeEventListener(RESPONSE, observe, true); }
  }
  function deliver(value) { try { consumer?.(value); } catch (_) { /* Сбой расширения не вмешивается в штатный обработчик Bosun. */ } }
  window.addEventListener(RESPONSE, event => {
    if (!guarded || !enabled || event.target !== window) return;
    try {
      const raw = detailOf.call(event);
      if (typeof raw !== 'string' || raw.length > 512 * 1024) return;
      const value = JSON.parse(raw);
      if (value?.version !== 1 || typeof value.source !== 'string' || !/^[a-f0-9]{32}$/.test(value.source) ||
        !Number.isSafeInteger(value.sequence) || value.sequence < 1 || !['note', 'ack'].includes(value.type) ||
        !Array.isArray(value.keys) || !value.keys.length || value.keys.length > 2000 ||
        value.keys.some(key => typeof key !== 'string' || !key || key.length > 2048) ||
        new Set(value.keys).size !== value.keys.length || !Number.isFinite(value.startedAt) ||
        !Number.isFinite(value.completedAt) || value.startedAt < 0 || value.startedAt > value.completedAt) return;
      Object.freeze(value.keys); Object.freeze(value);
      if (consumer) deliver(value);
      else if (buffered.length < 16) buffered.push(value);
    } catch (_) { /* Некорректные сообщения не являются подтверждением записи. */ }
  }, true);
  window.addEventListener('pagehide', () => { enabled = false; buffered = []; }, true);
  window.addEventListener('pageshow', event => { if (event.persisted) enabled = true; }, true);
  function start(callback) {
    consumer = callback;
    const pending = buffered; buffered = [];
    for (const value of pending) deliver(value);
  }
  function stop() { consumer = null; buffered = []; }
  globalThis.BosunHelperNoteActionObserver = Object.freeze({ start, stop });
})();
