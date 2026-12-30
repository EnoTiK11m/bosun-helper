'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { validateManifestContract, LEDGER_WORKER, LEDGER_IMPORTS, validateLedgerWorker } = require('../../../scripts/manifest-contract');
const { buildConfigSource } = require('../../../scripts/config-sync');

const CONFIG = Object.freeze({ bosunHosts: Object.freeze(['bosun.example.test']), grafanaHost: 'grafana.example.test',
  grafanaPanelUrl: 'https://grafana.example.test/d/synthetic/panel?orgId=1&editPanel=1' });
function nativeProbe() {
  const id = crypto.randomUUID(), callbacks = new WeakMap(), active = new Set();
  const event = chrome.storage.onChanged;
  const add = event.addListener.bind(event), remove = event.removeListener.bind(event);
  let sequence = 0;
  event.addListener = listener => {
    if (callbacks.has(listener)) return;
    const number = ++sequence;
    const wrapper = (changes, area) => {
      const nonce = changes.__mv3_probe_request?.newValue;
      if (area === 'local' && typeof nonce === 'string') {
        chrome.storage.local.set({ ['__mv3_probe_reply:' + nonce + ':' + id + ':' + number]: true });
      }
      listener(changes, area);
    };
    callbacks.set(listener, wrapper); active.add(listener); add(wrapper);
  };
  event.removeListener = listener => {
    const wrapper = callbacks.get(listener);
    if (wrapper) { remove(wrapper); callbacks.delete(listener); active.delete(listener); }
  };
  globalThis.__bosunMv3Probe = { id, listeners: () => active.size };
}

function collectSyntheticRuntime(root, input) {
  if (!input) {
    try { input = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')); }
    catch (_) { throw Error('Cannot read source manifest for synthetic fixture'); }
  }
  try { validateManifestContract(input); } catch (_) { throw Error('Synthetic fixture manifest contract failed'); }
  assert.ok(input.permissions?.length === 1 && input.permissions[0] === 'storage', 'Review synthetic fixture permissions');
  assert.ok(input.web_accessible_resources?.length === 2 &&
    input.web_accessible_resources[1].resources?.includes('src/grafana/grafana-page.js'), 'Unexpected synthetic resource groups');
  const manifest = { manifest_version: 3, name: 'Bosun Helper synthetic MV3', version: '0.0.1', permissions: ['storage'],
    background: { service_worker: LEDGER_WORKER },
    content_scripts: input.content_scripts.map((entry, i) => ({ js: [...entry.js], ...(entry.css ? {css: [...entry.css]} : {}), run_at: entry.run_at,
      ...(entry.world ? { world: entry.world } : {}), matches: [`https://${i === 1 ? CONFIG.grafanaHost : CONFIG.bosunHosts[0]}/*`] })),
    web_accessible_resources: input.web_accessible_resources.map((entry, i) => ({ resources: [...entry.resources],
      matches: [`https://${i === 1 ? CONFIG.grafanaHost : CONFIG.bosunHosts[0]}/*`] })) };
  // Observe storage subscriptions before the early theme entry and Grafana startup.
  const theme = manifest.content_scripts.find(entry => entry.js.includes('src/settings/theme.js'));
  for (const entry of [theme, manifest.content_scripts[1]]) entry.js.unshift('mv3-probe.js');
  validateManifestContract({ ...manifest, content_scripts: manifest.content_scripts.map(entry =>
    ({ ...entry, js: entry.js.filter(file => file !== 'mv3-probe.js') })) });
  const files = new Map([['config.js', Buffer.from(buildConfigSource(CONFIG))],
    ['mv3-probe.js', Buffer.from('(' + nativeProbe.toString() + ')();\n')],
    ['mv3-host.html', Buffer.from('<!doctype html><title>MV3 fixture storage host</title>')]]);
  const required = new Set(['LICENSE', ...manifest.content_scripts.flatMap(entry => [...entry.js, ...entry.css || []]),
    ...manifest.web_accessible_resources.flatMap(entry => entry.resources), LEDGER_WORKER, ...LEDGER_IMPORTS]);
  for (const file of required) {
    if (files.has(file)) continue;
    assert.ok(typeof file === 'string' && (file === 'src/settings/dark-theme.css' || /^(?:src\/[a-z0-9/-]+\.js|assets\/[a-z0-9/_-]+\.wav|LICENSE)$/.test(file)), 'Unsafe synthetic runtime path');
    const resolved = fs.realpathSync(path.resolve(root, file));
    assert.ok(resolved.startsWith(fs.realpathSync(root) + path.sep), 'Synthetic runtime must stay inside source root');
    files.set(file, fs.readFileSync(resolved));
  }
  validateLedgerWorker(files.get(LEDGER_WORKER).toString('utf8'));
  files.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
  return { manifest, files };
}

function buildSyntheticExtension(root, input) {
  const result = collectSyntheticRuntime(root, input);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-helper-mv3-'));
  const cleanup = () => {
    const real = fs.realpathSync(directory), temp = fs.realpathSync(os.tmpdir());
    assert.ok(real.startsWith(temp + path.sep) && path.basename(real).startsWith('bosun-helper-mv3-'), 'Unsafe synthetic cleanup path');
    fs.rmSync(real, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  try {
    for (const [file, contents] of result.files) {
      const destination = path.join(directory, file);
      fs.mkdirSync(path.dirname(destination), { recursive: true }); fs.writeFileSync(destination, contents);
    }
    return { ...result, directory, cleanup };
  } catch (error) { cleanup(); throw error; }
}

module.exports = { CONFIG, collectSyntheticRuntime, buildSyntheticExtension };
