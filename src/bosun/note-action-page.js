(() => {
  'use strict';
  if (document.readyState !== 'loading') return;
  const RESPONSE = 'bosun-helper-note-action-result-v1';
  const apply = Reflect.apply, descriptor = Object.getOwnPropertyDescriptor, define = Object.defineProperty;
  const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
  const dispatch = EventTarget.prototype.dispatchEvent, stop = Event.prototype.stopImmediatePropagation;
  const EventConstructor = CustomEvent, parse = JSON.parse, stringify = JSON.stringify;
  const lower = String.prototype.toLowerCase, isArray = Array.isArray, now = Date.now, finite = Number.isFinite;
  const URLConstructor = URL, origin = location.origin;
  const urlOrigin = descriptor(URL.prototype, 'origin').get, urlProtocol = descriptor(URL.prototype, 'protocol').get;
  const urlPath = descriptor(URL.prototype, 'pathname').get, urlSearch = descriptor(URL.prototype, 'search').get;
  const urlHash = descriptor(URL.prototype, 'hash').get, urlUser = descriptor(URL.prototype, 'username').get;
  const urlPassword = descriptor(URL.prototype, 'password').get;
  const proto = XMLHttpRequest.prototype, originalOpen = descriptor(proto, 'open'), originalSend = descriptor(proto, 'send');
  const statusOf = descriptor(proto, 'status').get, stateOf = descriptor(proto, 'readyState').get;
  const urlOf = descriptor(proto, 'responseURL').get, typeOf = descriptor(Event.prototype, 'type').get;
  const trustedOf = descriptor(new Event('probe'), 'isTrusted')?.get;
  const WeakMapConstructor = WeakMap, WeakRefConstructor = WeakRef, MapConstructor = Map;
  const get = WeakMap.prototype.get, set = WeakMap.prototype.set, drop = WeakMap.prototype.delete;
  const mapSet = Map.prototype.set, mapDrop = Map.prototype.delete, mapEach = Map.prototype.forEach;
  const mapClear = Map.prototype.clear, mapSize = descriptor(Map.prototype, 'size').get, deref = WeakRef.prototype.deref;
  const random = new Uint8Array(16); crypto.getRandomValues(random);
  let source = '';
  for (let i = 0; i < random.length; i++) source += ('0' + random[i].toString(16)).slice(-2);
  let records = new WeakMapConstructor(), enabled = true, generation = 0, sequence = 0, openSequence = 0, authorized = null;
  const active = new MapConstructor();
  const own = (object, key) => object && descriptor(object, key)?.value;

  function validUrl(value) {
    try {
      const url = new URLConstructor(value, origin);
      return apply(urlOrigin, url, []) === origin && apply(urlProtocol, url, []) === 'https:' &&
        apply(urlPath, url, []) === '/api/action' && !apply(urlSearch, url, []) && !apply(urlHash, url, []) &&
        !apply(urlUser, url, []) && !apply(urlPassword, url, []);
    } catch (_) { return false; }
  }
  // Поддельное или повторно отправленное страницей событие не достигает ISOLATED consumer.
  apply(add, window, [RESPONSE, event => { if (event !== authorized) apply(stop, event, []); }, true]);

  function cleanup(xhr, record) {
    if (record.listener) {
      apply(remove, xhr, ['readystatechange', record.listener, true]);
      apply(remove, xhr, ['loadend', record.listener, true]);
    }
    if (record.sequence) apply(mapDrop, active, [record.sequence]);
    if (apply(get, records, [xhr]) === record) apply(drop, records, [xhr]);
  }
  function pause() {
    enabled = false; generation++;
    apply(mapEach, active, [ref => {
      const xhr = apply(deref, ref, []), record = xhr && apply(get, records, [xhr]);
      if (record) cleanup(xhr, record);
    }]);
    apply(mapClear, active, []); records = new WeakMapConstructor();
  }
  // Отдельное замыкание не удерживает разобранный POST, Message и остальные данные формы.
  function listenerFor(xhr, record) {
    return event => {
      if (!(trustedOf ? apply(trustedOf, event, []) : descriptor(event, 'isTrusted')?.value === true)) return;
      const type = apply(typeOf, event, []), ready = apply(stateOf, xhr, []);
      if (type === 'readystatechange' && ready !== 4) return;
      if (!enabled || record.generation !== generation || apply(get, records, [xhr]) !== record) { cleanup(xhr, record); return; }
      const completedAt = now(), status = apply(statusOf, xhr, []);
      const accepted = ready === 4 && status >= 200 && status < 300 && validUrl(apply(urlOf, xhr, [])) &&
        finite(record.startedAt) && finite(completedAt) && record.startedAt <= completedAt;
      cleanup(xhr, record);
      if (!accepted || authorized) return;
      const detail = '{"version":1,"source":' + stringify(source) + ',"sequence":' + record.sequence +
        ',"type":' + stringify(record.type) + ',"keys":[' + record.keys + '],"startedAt":' + record.startedAt +
        ',"completedAt":' + completedAt + '}';
      authorized = new EventConstructor(RESPONSE, { __proto__: null, detail });
      try { apply(dispatch, window, [authorized]); } finally { authorized = null; }
    };
  }
  function open(method, url) {
    const ticket = ++openSequence;
    const result = apply(originalOpen.value, this, arguments);
    const previous = apply(get, records, [this]);
    if (previous) cleanup(this, previous);
    // Повторный open из синхронного callback делает цепочку неоднозначной: её не наблюдаем.
    if (ticket === openSequence && enabled && typeof method === 'string' && apply(lower, method, []) === 'post' &&
      typeof url === 'string' && validUrl(url) && (arguments.length < 3 || arguments[2] === undefined || Boolean(arguments[2])) && location.pathname === '/action') {
      apply(set, records, [this, { __proto__: null, generation }]);
    }
    return result;
  }
  function prepare(xhr, record, body) {
    if (typeof body !== 'string' || body.length > 512 * 1024) return;
    let data; try { data = parse(body); } catch (_) { return; }
    const type = own(data, 'Type'), keys = own(data, 'Keys');
    const normalized = typeof type === 'string' ? apply(lower, type, []) : '';
    if ((normalized !== 'note' && normalized !== 'ack') || !isArray(keys) || !keys.length || keys.length > 2000) return;
    let encoded = '';
    const seen = new MapConstructor();
    for (let i = 0; i < keys.length; i++) {
      const key = own(keys, i);
      if (typeof key !== 'string' || !key || key.length > 2048) return;
      const before = apply(mapSize, seen, []); apply(mapSet, seen, [key, true]);
      if (apply(mapSize, seen, []) === before) return;
      encoded += (i ? ',' : '') + stringify(key);
    }
    apply(mapEach, active, [(ref, id) => { if (!apply(deref, ref, [])) apply(mapDrop, active, [id]); }]);
    if (apply(mapSize, active, []) >= 16) return;
    record.startedAt = now(); record.type = normalized; record.keys = encoded; record.sequence = ++sequence;
    record.listener = listenerFor(xhr, record);
    apply(mapSet, active, [record.sequence, new WeakRefConstructor(xhr)]);
    apply(add, xhr, ['readystatechange', record.listener, true]);
    apply(add, xhr, ['loadend', record.listener, true]);
  }
  function send() {
    const record = apply(get, records, [this]);
    // Повторный send должен бросить исходное исключение, не снимая listener первого запроса.
    const observing = record && !record.listener && enabled;
    if (observing) {
      try { prepare(this, record, arguments[0]); } catch (_) { cleanup(this, record); }
    }
    try { return apply(originalSend.value, this, arguments); }
    catch (error) { if (observing) cleanup(this, record); throw error; }
  }
  define(open, 'length', { value: originalOpen.value.length }); define(send, 'length', { value: originalSend.value.length });
  define(proto, 'open', { ...originalOpen, value: open }); define(proto, 'send', { ...originalSend, value: send });
  apply(add, window, ['pagehide', pause, true]);
  apply(add, window, ['pageshow', event => { if (event.persisted) enabled = true; }, true]);
})();
