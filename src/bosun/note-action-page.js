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
  const mapGet = Map.prototype.get;
  const mapClear = Map.prototype.clear, mapSize = descriptor(Map.prototype, 'size').get, deref = WeakRef.prototype.deref;
  const random = new Uint8Array(16); crypto.getRandomValues(random);
  let source = '';
  for (let i = 0; i < random.length; i++) source += ('0' + random[i].toString(16)).slice(-2);
  let records = new WeakMapConstructor(), enabled = true, generation = 0, sequence = 0, openSequence = 0, authorized = null;
  const active = new MapConstructor();
  const own = (object, key) => object && descriptor(object, key)?.value;
  let selection = null, rootScope = null;

  function rememberSelection(event) {
    if (!event.isTrusted || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const link = event.target?.closest?.('a');
    if (!link || link.target && link.target !== '_self') return;
    const expression = /^multiaction\(['"](note|ack)['"]\)$/.exec(link.getAttribute('ng-click') || '');
    const href = link.hasAttribute('href') ? new URLConstructor(link.href, origin) : null;
    if (!expression && href?.pathname !== '/action') return;
    selection = null;
    const angular = window.angular;
    if (location.pathname === '/action' || typeof angular?.element !== 'function') return;
    const targets = new MapConstructor();
    const collect = (key, state) => {
      const id = own(state, 'Id');
      if (typeof key !== 'string' || !key || key.length > 2048 || own(state, 'AlertKey') !== key ||
        !Number.isSafeInteger(id) || id < 1 || targets.has(key) || targets.size >= 2000) throw Error('identity');
      targets.set(key, id);
    };
    let type, scope;
    if (expression) {
      type = expression[1];
      const root = link.closest('[ts-ack-group]');
      if (!root) return;
      scope = angular.element(root).isolateScope();
      if (!isArray(scope?.groups)) return;
      for (const group of scope.groups) {
        if (group?.checked !== true) continue;
        if (group.AlertKey) collect(group.AlertKey, group.State);
        if (group.Children != null && !isArray(group.Children)) return;
        for (const child of group.Children || []) collect(child?.AlertKey, child?.State);
      }
    } else {
      if (href.origin !== origin) return;
      type = href.searchParams.get('type')?.toLowerCase();
      const keys = href.searchParams.getAll('key');
      if (!['note', 'ack'].includes(type) || keys.length !== 1 || !link.closest('ts-' + type)) return;
      scope = angular.element(link).scope();
      collect(keys[0], scope?.state);
    }
    if (!targets.size || !scope?.$root?.$on) return;
    if (rootScope !== scope.$root) {
      rootScope = scope.$root;
      rootScope.$on('$locationChangeSuccess', (_event, destination) => {
        if (new URLConstructor(destination, origin).pathname !== '/action') selection = null;
      });
    }
    selection = { type, targets };
  }
  apply(add, window, ['click', event => { try { rememberSelection(event); } catch (_) { selection = null; } }, true]);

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
    selection = null;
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
      const detail = '{"version":2,"source":' + stringify(source) + ',"sequence":' + record.sequence +
        ',"type":' + stringify(record.type) + ',"keys":[' + record.keys + '],"ids":[' + record.ids + '],"startedAt":' + record.startedAt +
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
    const chosen = selection;
    if (chosen?.type !== normalized || apply(mapSize, chosen.targets, []) !== keys.length || own(data, 'Ids') != null) return;
    let encoded = '', ids = '';
    const seen = new MapConstructor();
    for (let i = 0; i < keys.length; i++) {
      const key = own(keys, i);
      const id = apply(mapGet, chosen.targets, [key]);
      if (id === undefined) return;
      if (typeof key !== 'string' || !key || key.length > 2048) return;
      const before = apply(mapSize, seen, []); apply(mapSet, seen, [key, true]);
      if (apply(mapSize, seen, []) === before) return;
      encoded += (i ? ',' : '') + stringify(key);
      ids += (i ? ',' : '') + id;
    }
    apply(mapEach, active, [(ref, id) => { if (!apply(deref, ref, [])) apply(mapDrop, active, [id]); }]);
    if (apply(mapSize, active, []) >= 16) return;
    record.startedAt = now(); record.type = normalized; record.keys = encoded; record.ids = ids; record.sequence = ++sequence;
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
