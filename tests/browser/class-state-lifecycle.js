'use strict';
const assert = require('node:assert/strict');
const { evaluate } = require('./harness/cdp-client');

module.exports = async function runClassStateAssertions({ client, readTestScript }) {
  const manifest = JSON.parse(readTestScript('manifest.json'));
  const sources = manifest.content_scripts[0].js.filter(file => file.startsWith('src/')).map(file => {
    let source = readTestScript(file);
    if (file === 'src/bosun/content.js') {
      const anchor = "  if (document.readyState === 'loading')";
      assert.equal(source.split(anchor).length, 2);
      source = source.replace(anchor, `
        let classTestRefreshes = 0;
        const classTestSchedule = scheduleRefresh;
        scheduleRefresh = (...args) => { classTestRefreshes++; return classTestSchedule(...args); };
        globalThis.__classTest = { ready: () => startupLifecycle.completed,
          count: () => expectedExtensionClassNodes.size, pass: runDomRefreshPass, set: setExtensionClass,
          reset: () => { classTestRefreshes = 0; }, refreshes: () => classTestRefreshes };
      ` + anchor);
    }
    return [file, source];
  });
  await evaluate(client, `(${(async function(sources) {
    const frame = document.createElement('iframe'); frame.id = 'class-state-frame'; frame.src = '/';
    await new Promise(resolve => { frame.onload = resolve; document.body.appendChild(frame); });
    const win = frame.contentWindow, doc = frame.contentDocument;
    doc.body.innerHTML = '<nav class="navbar"><div class="container-fluid"></div></nav>' +
      '<section ts-ack-group="schedule.Groups.NeedAck"><div class="panel-group"></div><div class="container"><span id="own-target"></span></div></section>' +
      '<section ts-ack-group="schedule.Groups.Acknowledged"><div class="panel-group"></div></section><aside id="outside"></aside>';
    let armed = false;
    const external = new win.MutationObserver(() => {
      if (!armed) return;
      armed = false;
      win.__classTest.set(doc.getElementById('own-target'), 'bosun-no-select', true);
    });
    external.observe(doc.body, { childList: true, subtree: true });
    const stored = {}, listeners = new Set();
    win.chrome = { runtime: { lastError: null, getURL: file => win.location.origin + '/' + file }, storage: {
      local: { get(keys, cb) { cb(Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(key => [key, stored[key]]))); },
        set(values, cb) { Object.assign(stored, values); cb?.(); }, remove(keys, cb) { keys.forEach(key => delete stored[key]); cb?.(); } },
      onChanged: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) } } };
    win.BosunHelperLocalConfig = { bosunHosts: [win.location.host] };
    let requests = 0;
    win.fetch = async () => { requests++; return new win.Response(JSON.stringify({ Groups: { NeedAck: [], Acknowledged: [] } }), { status: 200 }); };
    for (const [file, source] of sources) {
      win.eval(source);
      if (file === 'src/settings/settings.js') {
        stored.bosunSettingsSchemaVersion = win.BosunHelperSettings.SCHEMA_VERSION;
        for (const item of win.BosunHelperSettings.SCHEMA) stored[item.storageKey] = item.path.startsWith('features.') ? false : item.defaultValue;
      }
      if (file === 'src/shared/refresh-coordinator.js') win.BosunHelperRefreshCoordinator = {
        createRefreshCoordinator: () => ({ start() {}, stop() {}, requestRefresh() {} }) };
    }
    await new Promise(resolve => win.setTimeout(resolve, 1300));
    if (!win.__classTest.ready()) throw Error('Class fixture startup incomplete');
    globalThis.__classFixture = { frame, win, weak: [], external, arm() { armed = true; }, requests: () => requests };
  }).toString()})(${JSON.stringify(sources)})`);
  const collect = async () => {
    await evaluate(client, 'new Promise(resolve => setTimeout(resolve, 200))');
    for (let i = 0; i < 3; i++) await client.send('HeapProfiler.collectGarbage');
  };
  try {
    for (const scope of ['inside', 'outside']) {
      await evaluate(client, `(() => {
        const f = __classFixture, doc = f.win.document;
        const host = ${scope === 'inside' ? 'doc.querySelector(\'[ts-ack-group="schedule.Groups.NeedAck"]\')' : 'doc.getElementById("outside")'};
        f.weak = [];
        for (let i = 0; i < 100; i++) {
          const panel = doc.createElement('div'); panel.className = 'panel-title';
          const span = doc.createElement('span'); span.setAttribute('ng-show', 'state.Id'); span.textContent = '#123:';
          panel.appendChild(span); host.appendChild(panel); f.win.__classTest.pass();
          f.weak.push(new f.win.WeakRef(span)); panel.remove();
        }
      })()`);
      await collect();
      const state = await evaluate(client, '({ pending: __classFixture.win.__classTest.count(), retained: __classFixture.weak.filter(ref => ref.deref()).length })');
      assert.deepEqual(state, { pending: 0, retained: 0 }, scope + ': detached tracked nodes must be released');
    }
    await evaluate(client, `(() => {
      const f = __classFixture, doc = f.win.document;
      f.win.__classTest.reset(); f.arm();
      const outside = doc.getElementById('outside');
      const span = doc.createElement('span'); outside.appendChild(span);
      f.win.__classTest.set(span, 'bosun-no-select', true);
    })()`);
    await collect();
    assert.equal(await evaluate(client, '__classFixture.win.__classTest.refreshes()'), 0,
      'Reentrant observer mutation must retain its own-class proof until its delivery');
    await evaluate(client, `(() => {
      const f = __classFixture, span = f.win.document.createElement('span');
      f.win.document.getElementById('outside').appendChild(span); f.weak = [new f.win.WeakRef(span)];
      const error = Error('synthetic class toggle'); span.classList.toggle = () => { throw error; };
      let caught; try { f.win.__classTest.set(span, 'bosun-no-select', true); } catch (value) { caught = value; }
      if (caught !== error) throw Error('Toggle error was swallowed'); span.remove();
    })()`);
    await collect();
    assert.equal(await evaluate(client, '__classFixture.weak.filter(ref => ref.deref()).length'), 0);
    assert.equal(await evaluate(client, '__classFixture.requests()'), 1, 'Class cleanup must not fetch beyond startup prime');
    console.log('Class state browser regressions passed (inside/outside GC, reentrant observer proof, toggle errors and no polling).');
  } finally {
    await evaluate(client, '__classFixture.external.disconnect(); __classFixture.frame.remove(); delete globalThis.__classFixture;');
  }
};
