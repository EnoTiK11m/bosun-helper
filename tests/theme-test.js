'use strict';

const assert = require('node:assert/strict');
const { createTheme, STORAGE_KEY, ATTRIBUTE } = require('../src/settings/theme');
require('../src/settings/settings');

function events() {
  const handlers = new Set();
  return {
    addListener: fn => handlers.add(fn), removeListener: fn => handlers.delete(fn),
    emit: (...args) => handlers.forEach(fn => fn(...args)), count: () => handlers.size
  };
}

const attribute = new Map(), storageEvents = events(), systemEvents = events();
const queued = [];
const document = {
  documentElement: {
    getAttribute: name => attribute.get(name),
    setAttribute: (name, value) => attribute.set(name, value),
    removeAttribute: name => attribute.delete(name)
  },
  removeEventListener() {}
};
const media = { matches: false, addEventListener: (_, fn) => systemEvents.addListener(fn),
  removeEventListener: (_, fn) => systemEvents.removeListener(fn) };
const source = { get(key, reply) { assert.equal(key, STORAGE_KEY); queued.push(reply); } };
const create = () => createTheme({
  document, window: { matchMedia: query => { assert.equal(query, '(prefers-color-scheme: dark)'); return media; } },
  storage: source, onChanged: storageEvents
});
const theme = create();
const notify = newValue => storageEvents.emit({ [STORAGE_KEY]: { newValue } }, 'local');

assert.equal(globalThis.BosunHelperSettings.DEFAULTS.preferences.theme, 'light');
const setting = globalThis.BosunHelperSettings.SCHEMA.find(entry => entry.path === 'preferences.theme');
assert.equal(setting.storageKey, STORAGE_KEY);
assert.equal(setting.normalize('constructor').valid, false);
theme.start();
assert.equal(attribute.size, 0);
queued.shift()({});
assert.equal(attribute.size, 0);
notify('dark');
assert.equal(attribute.get(ATTRIBUTE), 'dark');
notify('system');
assert.equal(systemEvents.count(), 1);
assert.equal(attribute.size, 0);
media.matches = true;
systemEvents.emit();
assert.equal(attribute.get(ATTRIBUTE), 'dark');
storageEvents.emit({ [STORAGE_KEY]: { newValue: 'light' } }, 'sync');
assert.equal(attribute.get(ATTRIBUTE), 'dark');
notify({ mode: 'dark' });
assert.equal(attribute.size, 0);
assert.equal(systemEvents.count(), 0);

for (let index = 0; index < 100; index++) {
  for (const mode of ['dark', 'system', 'light']) theme.preview(mode);
  assert.equal(systemEvents.count(), 0);
}
assert.equal(storageEvents.count(), 1);
theme.suspend();
assert.equal(storageEvents.count(), 0);
theme.start();
const stale = queued.shift();
notify('dark');
stale({ [STORAGE_KEY]: 'light' });
assert.equal(attribute.get(ATTRIBUTE), 'dark');
notify(undefined);
assert.equal(attribute.size, 0);
theme.suspend();

const restored = create();
restored.start();
queued.shift()({ [STORAGE_KEY]: 'dark' });
assert.equal(attribute.get(ATTRIBUTE), 'dark');
restored.suspend();
console.log('Theme tests passed (default, malformed, settings, OS, storage, stale load, 100 switches and lifecycle).');
