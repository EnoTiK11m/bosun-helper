importScripts('../../config.js', '../bosun/note-action-state.js', '../bosun/alert-note-state.js', '../bosun/snapshot-state.js',
  '../bosun/alert-marker-cache.js', '../shared/note-ledger.js');

(() => {
  'use strict';
  const api = globalThis.BosunHelperNoteLedger;
  const storage = chrome.storage.local;
  function call(method, argument) {
    return new Promise((resolve, reject) => {
      storage[method](argument, value => {
        if (chrome.runtime.lastError) reject(Error('storage'));
        else resolve(value);
      });
    });
  }
  function validate(value) {
    if (!value || Object.keys(value).some(key => !['version', 'savedAt', 'maps', 'noteState'].includes(key)) ||
      !value.noteState || Object.keys(value.noteState).some(key => !['version', 'observedAt', 'entries', 'truncated'].includes(key))) return false;
    const state = BosunHelperSnapshotState.createSnapshotState({ Map, Set });
    const maps = BosunHelperSnapshotState.getAlertMarkerCacheMaps(state);
    if (!value.maps || Object.keys(value.maps).length !== Object.keys(maps).length ||
      Object.keys(value.maps).some(key => !(key in maps) || !Array.isArray(value.maps[key]) || value.maps[key].length > 2000)) return false;
    const notes = BosunHelperAlertNoteState.createAlertNoteState({});
    const raw = JSON.stringify(value);
    const validator = BosunHelperAlertMarkerCache.createAlertMarkerCache({
      window: { sessionStorage: { getItem: () => raw, removeItem() {} } }, Date,
      setTimeout, clearTimeout, getAlertMarkerCacheMaps: () => maps,
      restoreNoteCache: cache => notes.restoreCache(cache), onRestored() {}, reportDiagnostics() {}
    });
    return validator.restoreAlertMarkerCacheFromSession();
  }
  const store = api.createStore({ read: async key => (await call('get', [key]))[key],
    write: (key, value) => call('set', { [key]: value }), validate });
  const actionStore = api.createCausalStore({ read: async key => (await call('get', [key]))[key],
    write: (key, value) => call('set', { [key]: value }),
    createState: options => BosunHelperNoteActionState.createNoteActionState(options) });
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (![api.PROTOCOL, api.ACTION_PROTOCOL, api.CONTEXT_PROTOCOL].includes(message?.protocol)) return;
    // Вкладка могла закрыться до ответа; это не отменяет уже завершённую запись.
    const respond = value => { try { reply(value); } catch (_) {} };
    let origin;
    try {
      const url = new URL(sender.url);
      const readBefore = message.protocol === api.CONTEXT_PROTOCOL && message.operation === 'read-before';
      const readState = message.protocol === api.CONTEXT_PROTOCOL && message.operation === 'read-state';
      const receiptWrite = message.protocol === api.ACTION_PROTOCOL && message.operation === 'receipt';
      const contextWrite = message.protocol === api.CONTEXT_PROTOCOL && message.operation === 'write';
      if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id) ||
        url.protocol !== 'https:' || !globalThis.BosunHelperLocalConfig?.bosunHosts?.some(host => typeof host === 'string' && host.trim().toLowerCase() === url.host) ||
        (typeof sender.origin === 'string' && sender.origin !== url.origin) ||
        !['read', 'write'].includes(message.operation) && !readBefore && !receiptWrite && !readState ||
        readBefore && (!Number.isFinite(message.startedAt) || message.startedAt < 0) ||
        (receiptWrite || contextWrite) && message.resolved !== undefined && typeof message.resolved !== 'string' ||
        ((message.operation === 'write' || receiptWrite) && typeof message.raw !== 'string')) throw Error('sender');
      origin = url.origin;
      if ([api.ACTION_PROTOCOL, api.CONTEXT_PROTOCOL].includes(message.protocol) && Object.keys(message).some(key =>
        !(receiptWrite || contextWrite ? ['protocol', 'operation', 'raw', 'resolved'] : message.operation === 'write' ? ['protocol', 'operation', 'raw'] : readBefore ? ['protocol', 'operation', 'startedAt'] : ['protocol', 'operation']).includes(key))) throw Error('sender');
    } catch (_) { respond({ ok: false, reason: 'sender' }); return; }
    const selected = [api.ACTION_PROTOCOL, api.CONTEXT_PROTOCOL].includes(message.protocol) ? actionStore : store;
    void selected.request(origin, ['write', 'receipt'].includes(message.operation) ? message.raw : undefined,
      message.operation === 'receipt' ? 'receipt' : message.protocol === api.CONTEXT_PROTOCOL
        ? message.operation === 'read-state' ? 'context-state' : 'context' : 'actions',
      message.operation === 'read-before' ? message.startedAt : undefined,
      message.operation === 'receipt' || message.protocol === api.CONTEXT_PROTOCOL && message.operation === 'write' ? message.resolved : undefined).then(respond, () => respond({ ok: false, reason: 'storage' }));
    return true;
  });
})();
